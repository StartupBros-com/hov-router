import { randomBytes } from "node:crypto";
import {
	closeSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { DatabaseOperations } from "@hov-router/database";
import type { ApiKeyRole } from "@hov-router/types";
import { generateApiKey } from "./api-key";

/** A refusal whose message is safe to print as is: it never holds a key. */
export class ClaudeCodeSetupError extends Error {
	override name = "ClaudeCodeSetupError";
}

export interface ClaudeCodeSetupResult {
	name: string;
	role: ApiKeyRole;
	prefixLast8: string;
	baseUrl: string;
	settingsPath: string;
	removedAuthToken: boolean;
	/** Set when this key turned on API key checks for the router. */
	firstKey?: true;
}

type SettingsWriter = (input: {
	settingsPath: string;
	baseUrl: string;
	apiKey: string;
}) => { removedAuthToken: boolean };

const ENROLL_TIMEOUT_MS = 15_000;
const KEY_HEADER = "x-api-key";

export function defaultClaudeSettingsPath(
	env: Record<string, string | undefined> = process.env,
	home: string = homedir(),
): string {
	return join(env.CLAUDE_CONFIG_DIR || join(home, ".claude"), "settings.json");
}

/** The router's address as a bare origin, which is what ANTHROPIC_BASE_URL needs. */
export function parseRouterBaseUrl(
	value: string,
	{ httpsOnly = false }: { httpsOnly?: boolean } = {},
): string {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		throw new ClaudeCodeSetupError(`'${value}' is not a URL`);
	}
	const schemeOk =
		url.protocol === "https:" || (!httpsOnly && url.protocol === "http:");
	if (!schemeOk) {
		throw new ClaudeCodeSetupError(
			httpsOnly
				? `'${value}' must be an https:// address, such as the router's Tailscale dashboard address`
				: `'${value}' must start with http:// or https://`,
		);
	}
	if (
		url.username ||
		url.password ||
		url.search ||
		url.hash ||
		url.pathname !== "/"
	) {
		throw new ClaudeCodeSetupError(
			`'${value}' must be only the router's address, with no path, query or credentials`,
		);
	}
	return url.origin;
}

function isObject(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function readClaudeSettings(settingsPath: string): Record<string, unknown> {
	let stat: ReturnType<typeof lstatSync>;
	try {
		stat = lstatSync(settingsPath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw error;
	}
	if (stat.isSymbolicLink()) {
		throw new ClaudeCodeSetupError(
			`${settingsPath} is a symbolic link, so the key could land in a shared or tracked file. Pass --claude-settings with the file to write.`,
		);
	}
	if (!stat.isFile()) {
		throw new ClaudeCodeSetupError(`${settingsPath} is not a regular file`);
	}
	let data: unknown;
	try {
		data = JSON.parse(readFileSync(settingsPath, "utf8"));
	} catch {
		throw new ClaudeCodeSetupError(
			`${settingsPath} is not valid JSON; nothing was changed`,
		);
	}
	if (!isObject(data)) {
		throw new ClaudeCodeSetupError(
			`${settingsPath} does not hold a JSON object; nothing was changed`,
		);
	}
	const env = data.env;
	if (env !== undefined && !isObject(env)) {
		throw new ClaudeCodeSetupError(
			`${settingsPath} has an "env" that is not an object; nothing was changed`,
		);
	}
	if (
		env?.ANTHROPIC_CUSTOM_HEADERS !== undefined &&
		typeof env.ANTHROPIC_CUSTOM_HEADERS !== "string"
	) {
		throw new ClaudeCodeSetupError(
			`${settingsPath} has an env.ANTHROPIC_CUSTOM_HEADERS that is not a string; nothing was changed`,
		);
	}
	const conflicts = [
		data.apiKeyHelper !== undefined ? "apiKeyHelper" : null,
		env?.ANTHROPIC_API_KEY !== undefined ? "env.ANTHROPIC_API_KEY" : null,
	].filter((name): name is string => name !== null);
	if (conflicts.length > 0) {
		throw new ClaudeCodeSetupError(
			`${settingsPath} sets ${conflicts.join(" and ")}. Claude Code sends that as its own API key, which clashes with the router key. Remove it and run this again; nothing was changed.`,
		);
	}
	return data;
}

/** Throws the refusal writeClaudeCodeRouterSettings would, without writing. */
export function checkClaudeSettings(settingsPath: string): void {
	readClaudeSettings(settingsPath);
}

function headerName(line: string): string {
	return line.split(":", 1)[0].trim().toLowerCase();
}

/**
 * Replaces the file only once every byte of the new text is in a temporary
 * file beside it: writeSync may write fewer bytes than it was given.
 */
export function writeFileAtomically(
	path: string,
	text: string,
	write: typeof writeSync = writeSync,
): void {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const tmp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
	const bytes = Buffer.from(text, "utf8");
	const fd = openSync(tmp, "wx", 0o600);
	try {
		try {
			let offset = 0;
			while (offset < bytes.length) {
				const written = write(fd, bytes, offset, bytes.length - offset);
				if (!(written > 0)) {
					throw new Error(`Writing ${tmp} stopped after ${offset} bytes`);
				}
				offset += written;
			}
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
		renameSync(tmp, path);
	} catch (error) {
		try {
			unlinkSync(tmp);
		} catch {
			// Already renamed or never written.
		}
		throw error;
	}
}

function carriesRouterKey(
	settingsPath: string,
	baseUrl: string,
	apiKey: string,
): boolean {
	try {
		const env = readClaudeSettings(settingsPath).env;
		if (!isObject(env) || env.ANTHROPIC_AUTH_TOKEN !== undefined) return false;
		const headers = String(env.ANTHROPIC_CUSTOM_HEADERS ?? "").split(/\r?\n/);
		return (
			env.ANTHROPIC_BASE_URL === baseUrl &&
			headers.includes(`${KEY_HEADER}: ${apiKey}`)
		);
	} catch {
		return false;
	}
}

/**
 * Points Claude Code at the router with this key, keeping its subscription
 * login: the key goes in an x-api-key line of ANTHROPIC_CUSTOM_HEADERS, which
 * the router reads before Authorization. ANTHROPIC_AUTH_TOKEN is removed,
 * since Claude Code treats it as an auth source and turns off login features.
 * Every other setting and header line is kept. Claude Code sessions rewrite
 * this file while they run, so the write is read back and retried once.
 */
export const writeClaudeCodeRouterSettings = (
	{ settingsPath, baseUrl, apiKey }: Parameters<SettingsWriter>[0],
	writeFile: (path: string, text: string) => void = writeFileAtomically,
): ReturnType<SettingsWriter> => {
	const rewritten = `Another program kept rewriting ${settingsPath} while the key was being written. Close running Claude Code sessions and run this again.`;
	let removedAuthToken = false;
	for (let attempt = 0; attempt < 2; attempt++) {
		let data: Record<string, unknown>;
		try {
			data = readClaudeSettings(settingsPath);
		} catch (error) {
			// After this command's own write, a refusal can only come from another
			// program's rewrite, so its "nothing was changed" would be untrue.
			if (attempt === 0) throw error;
			throw new ClaudeCodeSetupError(rewritten, { cause: error });
		}
		const env = { ...((data.env as Record<string, unknown>) ?? {}) };
		if (env.ANTHROPIC_AUTH_TOKEN !== undefined) removedAuthToken = true;
		delete env.ANTHROPIC_AUTH_TOKEN;
		env.ANTHROPIC_BASE_URL = baseUrl;
		const kept = String(env.ANTHROPIC_CUSTOM_HEADERS ?? "")
			.split(/\r?\n/)
			.filter((line) => line.trim() && headerName(line) !== KEY_HEADER);
		env.ANTHROPIC_CUSTOM_HEADERS = [...kept, `${KEY_HEADER}: ${apiKey}`].join(
			"\n",
		);
		writeFile(settingsPath, `${JSON.stringify({ ...data, env }, null, 2)}\n`);
		if (carriesRouterKey(settingsPath, baseUrl, apiKey)) {
			return { removedAuthToken };
		}
	}
	throw new ClaudeCodeSetupError(rewritten);
};

/**
 * Mints a key in this router's database and writes it into Claude Code's
 * settings. The role follows --generate-api-key: API-only, except that the
 * first key is an admin key. If the write fails, the new key is deleted.
 */
export async function setupClaudeCodeLocal(
	dbOps: DatabaseOperations,
	options: {
		name: string;
		admin: boolean;
		baseUrl: string;
		settingsPath: string;
	},
	write: SettingsWriter = writeClaudeCodeRouterSettings,
): Promise<ClaudeCodeSetupResult> {
	checkClaudeSettings(options.settingsPath);
	const firstKey = (await dbOps.countActiveApiKeys()) === 0;
	const role: ApiKeyRole = options.admin || firstKey ? "admin" : "api-only";
	const key = await generateApiKey(dbOps, options.name, role);
	try {
		const { removedAuthToken } = write({
			settingsPath: options.settingsPath,
			baseUrl: options.baseUrl,
			apiKey: key.apiKey,
		});
		return {
			name: key.name,
			role: key.role,
			prefixLast8: key.prefixLast8,
			baseUrl: options.baseUrl,
			settingsPath: options.settingsPath,
			removedAuthToken,
			...(firstKey ? { firstKey: true as const } : {}),
		};
	} catch (error) {
		await dbOps.deleteApiKey(key.id);
		throw error;
	}
}

function refusalText(body: unknown): string | null {
	if (!isObject(body)) return null;
	const error = body.error;
	if (typeof error === "string") return error;
	if (isObject(error) && typeof error.message === "string") {
		return error.message;
	}
	return null;
}

/**
 * The proxy variable Bun's fetch would send this https request through, or
 * null. Bun reads https_proxy or HTTPS_PROXY, skipping a host that no_proxy
 * names (NO_PROXY when no_proxy is unset), and keeps what it read on first use.
 * Only the bypass forms measured on Bun 1.4.2 count: "*", the host, or a
 * parent domain with or without a leading dot. Any other entry is a refusal,
 * never a proxied request.
 */
export function enrollProxy(
	hostname: string,
	env: Record<string, string | undefined>,
): string | null {
	const name = ["https_proxy", "HTTPS_PROXY"].find((key) => env[key]?.trim());
	if (!name) return null;
	const bypassed = (env.no_proxy ?? env.NO_PROXY ?? "")
		.split(",")
		.map((entry) => entry.trim().toLowerCase())
		.some(
			(entry) =>
				entry === "*" ||
				entry === hostname ||
				(entry.replace(/^\./, "") !== "" &&
					hostname.endsWith(`.${entry.replace(/^\./, "")}`)),
		);
	return bypassed ? null : name;
}

function enrollRefusal(origin: string, status: number, body: unknown): string {
	const error = isObject(body) ? body.error : undefined;
	if (
		status === 403 &&
		isObject(error) &&
		error.type === "guard_dashboard_forbidden"
	) {
		return `${origin} did not accept this device's Tailscale login. It lets in only the logins on its allowed list, from a device signed in as that user. Ask whoever runs it to add yours.`;
	}
	if (status === 401) {
		return `${origin} asked for an API key, so it did not take this device's Tailscale login (HTTP 401). Check that this is the router's Tailscale dashboard address.`;
	}
	const reason = refusalText(body);
	return `${origin} did not create the key (HTTP ${status})${reason ? `: ${reason}` : ""}`;
}

/**
 * Mints a key on a router this device reaches over Tailscale, signing in with
 * the device's Tailscale login instead of a key: the guard's private ingress
 * accepts a request with no credential and a matching Origin from an allowed
 * login. Then writes the key into Claude Code's settings, deleting it on the
 * router again if the write fails. The key is API-only: a login cannot create
 * an admin key (#1084).
 */
export async function enrollClaudeCode(
	options: {
		routerUrl: string;
		name: string;
		baseUrl?: string;
		settingsPath: string;
		env?: Record<string, string | undefined>;
	},
	fetchImpl: typeof fetch = fetch,
	write: SettingsWriter = writeClaudeCodeRouterSettings,
): Promise<ClaudeCodeSetupResult> {
	const origin = parseRouterBaseUrl(options.routerUrl, { httpsOnly: true });
	const baseUrl = options.baseUrl ?? origin;
	const name = options.name.trim();
	if (!name || name.length > 100) {
		throw new ClaudeCodeSetupError("The key name must be 1 to 100 characters");
	}
	const { hostname } = new URL(origin);
	const proxy = enrollProxy(hostname, options.env ?? process.env);
	if (proxy) {
		throw new ClaudeCodeSetupError(
			`${proxy} is set, so this request would go through that proxy instead of straight to ${origin}, and the router could not see this device's Tailscale login. Nothing was sent. Run the command again with no_proxy=${hostname} and NO_PROXY=${hostname} set.`,
		);
	}
	checkClaudeSettings(options.settingsPath);

	const headers = {
		Accept: "application/json",
		"Content-Type": "application/json",
		Origin: origin,
	};
	const request = async (path: string, init: RequestInit) => {
		try {
			return await fetchImpl(`${origin}${path}`, {
				...init,
				headers,
				redirect: "manual",
				signal: AbortSignal.timeout(ENROLL_TIMEOUT_MS),
			});
		} catch (error) {
			throw new ClaudeCodeSetupError(
				`Could not reach ${origin}: ${error instanceof Error ? error.message : String(error)}`,
				{ cause: error },
			);
		}
	};
	const removeKey = async (cause: unknown): Promise<never> => {
		let removed = false;
		try {
			const response = await request(
				`/api/api-keys/${encodeURIComponent(name)}`,
				{ method: "DELETE" },
			);
			removed = response.ok;
		} catch {
			removed = false;
		}
		if (removed) throw cause;
		const reason = cause instanceof Error ? cause.message : String(cause);
		throw new ClaudeCodeSetupError(
			`${reason}. The router kept the new key '${name}'; delete it on the dashboard's API Keys page.`,
			{ cause },
		);
	};

	// A request that fails in flight may still have created the key. Deleting
	// by name could remove an older key that refused it, so only say so.
	const response = await request("/api/api-keys", {
		method: "POST",
		body: JSON.stringify({ name, role: "api-only" }),
	}).catch((error: unknown) => {
		throw new ClaudeCodeSetupError(
			`${error instanceof Error ? error.message : String(error)}. If the router created key '${name}' anyway, delete it on the dashboard's API Keys page before running this again.`,
			{ cause: error },
		);
	});
	const body: unknown = await response.json().catch(() => null);
	if (response.status !== 201) {
		throw new ClaudeCodeSetupError(
			enrollRefusal(origin, response.status, body),
		);
	}
	const data = isObject(body) ? body.data : undefined;
	if (
		!isObject(data) ||
		typeof data.apiKey !== "string" ||
		!data.apiKey.startsWith("btr-") ||
		(data.role !== "admin" && data.role !== "api-only")
	) {
		return removeKey(
			new ClaudeCodeSetupError(
				`${origin} answered without a router key, so nothing was written`,
			),
		);
	}
	try {
		const { removedAuthToken } = write({
			settingsPath: options.settingsPath,
			baseUrl,
			apiKey: data.apiKey,
		});
		return {
			name,
			role: data.role,
			prefixLast8: data.apiKey.slice(-8),
			baseUrl,
			settingsPath: options.settingsPath,
			removedAuthToken,
		};
	} catch (error) {
		return removeKey(error);
	}
}

/** What the CLI prints. It names the key and never shows it. */
export function formatClaudeCodeSetupResult(
	result: ClaudeCodeSetupResult,
): string {
	const lines = [
		`✅ Claude Code now uses API key '${result.name}' (${result.role}, ending ${result.prefixLast8}) at ${result.baseUrl}`,
		`   Written to ${result.settingsPath}: ANTHROPIC_BASE_URL, and an x-api-key line in ANTHROPIC_CUSTOM_HEADERS.`,
	];
	if (result.removedAuthToken) {
		lines.push(
			"   Removed ANTHROPIC_AUTH_TOKEN, which turns off Claude Code's subscription login features.",
		);
	}
	if (result.firstKey) {
		lines.push(
			"   This is the router's first key, so it is an admin key, and the router now asks every client for a key.",
		);
	}
	lines.push("   Start a new Claude Code session to use it.");
	return lines.join("\n");
}
