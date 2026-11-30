import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseOperations } from "@hov-router/database";
import { DatabaseFactory } from "@hov-router/database";
import { NodeCryptoUtils } from "@hov-router/types";
import { generateApiKey } from "../api-key";
import {
	ClaudeCodeSetupError,
	defaultClaudeSettingsPath,
	enrollClaudeCode,
	enrollProxy,
	formatClaudeCodeSetupResult,
	parseRouterBaseUrl,
	setupClaudeCodeLocal,
	writeClaudeCodeRouterSettings,
	writeFileAtomically,
} from "../claude-code-setup";

const KEY = "btr-0123456789abcdef0123456789abcdef";
const BASE_URL = "http://localhost:8788";
const ORIGIN = "https://router.example.ts.net";

let dir: string;
let settingsPath: string;

function readSettings(): Record<string, unknown> {
	return JSON.parse(readFileSync(settingsPath, "utf8"));
}

function envOf(): Record<string, unknown> {
	return readSettings().env as Record<string, unknown>;
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "claude-code-setup-"));
	settingsPath = join(dir, ".claude", "settings.json");
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

describe("defaultClaudeSettingsPath", () => {
	it("uses CLAUDE_CONFIG_DIR, else ~/.claude", () => {
		expect(defaultClaudeSettingsPath({ CLAUDE_CONFIG_DIR: "/cfg" }, "/h")).toBe(
			"/cfg/settings.json",
		);
		expect(defaultClaudeSettingsPath({}, "/h")).toBe(
			"/h/.claude/settings.json",
		);
	});
});

describe("parseRouterBaseUrl", () => {
	it("accepts a bare http or https origin and drops a trailing slash", () => {
		expect(parseRouterBaseUrl("http://localhost:8788")).toBe(BASE_URL);
		expect(parseRouterBaseUrl(`${ORIGIN}/`)).toBe(ORIGIN);
	});

	it("refuses a path, query, fragment, credentials or another scheme", () => {
		for (const value of [
			"localhost:8788",
			"http://localhost:8788/v1",
			"http://localhost:8788/?x=1",
			"http://localhost:8788/#x",
			"http://user:pass@localhost:8788",
			"ftp://localhost",
			"not a url",
		])
			expect(() => parseRouterBaseUrl(value)).toThrow(ClaudeCodeSetupError);
	});

	it("requires https when asked", () => {
		expect(() =>
			parseRouterBaseUrl("http://router.example.ts.net", { httpsOnly: true }),
		).toThrow(ClaudeCodeSetupError);
		expect(parseRouterBaseUrl(ORIGIN, { httpsOnly: true })).toBe(ORIGIN);
	});
});

describe("writeFileAtomically", () => {
	const original = `${JSON.stringify({ theme: "dark", env: { KEEP: "1" } }, null, 2)}\n`;
	const text = `${JSON.stringify({ env: { NEW: "é".repeat(40) } }, null, 2)}\n`;

	beforeEach(() => {
		mkdirSync(join(dir, ".claude"));
		writeFileSync(settingsPath, original);
	});

	it("keeps writing after a short write until every byte is in the file", () => {
		const calls: number[] = [];
		const shortWrite = ((
			fd: number,
			buffer: Uint8Array,
			offset: number,
			length: number,
		) => {
			const n = Math.min(length, 7);
			calls.push(n);
			return writeSync(fd, buffer, offset, n);
		}) as typeof writeSync;
		writeFileAtomically(settingsPath, text, shortWrite);
		expect(readFileSync(settingsPath, "utf8")).toBe(text);
		expect(calls.length).toBeGreaterThan(1);
		expect(readdirSync(join(dir, ".claude"))).toEqual(["settings.json"]);
	});

	it("keeps the original file when a write makes no progress", () => {
		const stalled = (() => 0) as unknown as typeof writeSync;
		expect(() => writeFileAtomically(settingsPath, text, stalled)).toThrow();
		expect(readFileSync(settingsPath, "utf8")).toBe(original);
		expect(readdirSync(join(dir, ".claude"))).toEqual(["settings.json"]);
	});

	it("keeps the original file when a write fails part way", () => {
		let written = 0;
		const failing = ((
			fd: number,
			buffer: Uint8Array,
			offset: number,
			length: number,
		) => {
			if (written > 0)
				throw Object.assign(new Error("EFBIG"), { code: "EFBIG" });
			written = writeSync(fd, buffer, offset, Math.min(length, 16));
			return written;
		}) as typeof writeSync;
		expect(() => writeFileAtomically(settingsPath, text, failing)).toThrow(
			"EFBIG",
		);
		expect(readFileSync(settingsPath, "utf8")).toBe(original);
		expect(readdirSync(join(dir, ".claude"))).toEqual(["settings.json"]);
	});
});

describe("writeClaudeCodeRouterSettings", () => {
	it("blames another program, not 'nothing was changed', when the file goes bad after its own write", () => {
		mkdirSync(join(dir, ".claude"));
		writeFileSync(settingsPath, '{ "theme": "dark" }\n');
		const writes: string[] = [];
		let error: unknown;
		try {
			writeClaudeCodeRouterSettings(
				{ settingsPath, baseUrl: BASE_URL, apiKey: KEY },
				(path, text) => {
					writes.push(text);
					writeFileSync(path, text);
					writeFileSync(path, "{ half written");
				},
			);
		} catch (caught) {
			error = caught;
		}
		expect(error).toBeInstanceOf(ClaudeCodeSetupError);
		expect((error as Error).message).toMatch(/Another program kept rewriting/);
		expect((error as Error).message).not.toMatch(/nothing was changed/);
		expect(writes).toHaveLength(1);
		expect(writes[0]).toContain(`x-api-key: ${KEY}`);
	});

	it("creates the settings file, owner-only, with the base URL and key header", () => {
		const result = writeClaudeCodeRouterSettings({
			settingsPath,
			baseUrl: BASE_URL,
			apiKey: KEY,
		});
		expect(result).toEqual({ removedAuthToken: false });
		expect(envOf()).toEqual({
			ANTHROPIC_BASE_URL: BASE_URL,
			ANTHROPIC_CUSTOM_HEADERS: `x-api-key: ${KEY}`,
		});
		expect(statSync(settingsPath).mode & 0o777).toBe(0o600);
		expect(readdirSync(join(dir, ".claude"))).toEqual(["settings.json"]);
	});

	it("keeps other settings and header lines, replaces only the key line, removes the auth token", () => {
		writeClaudeCodeRouterSettings({
			settingsPath,
			baseUrl: BASE_URL,
			apiKey: KEY,
		});
		writeFileSync(
			settingsPath,
			JSON.stringify({
				model: "opus",
				permissions: { allow: ["Bash(ls)"] },
				env: {
					ANTHROPIC_AUTH_TOKEN: "btr-old",
					ANTHROPIC_CUSTOM_HEADERS:
						"X-Team: blue\nX-API-Key: btr-old\r\nX-Trace: 1",
					OTHER: "kept",
				},
			}),
		);
		const result = writeClaudeCodeRouterSettings({
			settingsPath,
			baseUrl: ORIGIN,
			apiKey: KEY,
		});
		expect(result).toEqual({ removedAuthToken: true });
		const settings = readSettings();
		expect(settings.model).toBe("opus");
		expect(settings.permissions).toEqual({ allow: ["Bash(ls)"] });
		expect(settings.env).toEqual({
			ANTHROPIC_BASE_URL: ORIGIN,
			ANTHROPIC_CUSTOM_HEADERS: `X-Team: blue\nX-Trace: 1\nx-api-key: ${KEY}`,
			OTHER: "kept",
		});
	});

	it("refuses a symbolic link and leaves its target alone", () => {
		const target = join(dir, "tracked-settings.json");
		writeFileSync(target, "{}\n");
		mkdirSync(join(dir, ".claude"));
		symlinkSync(target, settingsPath);
		expect(() =>
			writeClaudeCodeRouterSettings({
				settingsPath,
				baseUrl: BASE_URL,
				apiKey: KEY,
			}),
		).toThrow(/symbolic link/);
		expect(readFileSync(target, "utf8")).toBe("{}\n");
	});

	it("refuses settings that send another API key, naming each", () => {
		mkdirSync(join(dir, ".claude"));
		const original = JSON.stringify({
			apiKeyHelper: "/usr/local/bin/key",
			env: { ANTHROPIC_API_KEY: "sk-other" },
		});
		writeFileSync(settingsPath, original);
		expect(() =>
			writeClaudeCodeRouterSettings({
				settingsPath,
				baseUrl: BASE_URL,
				apiKey: KEY,
			}),
		).toThrow(/apiKeyHelper and env\.ANTHROPIC_API_KEY/);
		expect(readFileSync(settingsPath, "utf8")).toBe(original);
	});

	it("refuses a file that is not a JSON object, or a non-object env, changing nothing", () => {
		mkdirSync(join(dir, ".claude"));
		for (const original of [
			"{not json",
			"[]",
			'{"env": "x"}',
			'{"env": {"ANTHROPIC_CUSTOM_HEADERS": 1}}',
		]) {
			writeFileSync(settingsPath, original);
			expect(() =>
				writeClaudeCodeRouterSettings({
					settingsPath,
					baseUrl: BASE_URL,
					apiKey: KEY,
				}),
			).toThrow(ClaudeCodeSetupError);
			expect(readFileSync(settingsPath, "utf8")).toBe(original);
		}
	});
});

describe("setupClaudeCodeLocal", () => {
	let dbPath: string;
	let dbOps: DatabaseOperations;

	beforeEach(() => {
		dbPath = join(dir, "router.db");
		DatabaseFactory.initialize(dbPath);
		dbOps = DatabaseFactory.getInstance();
	});

	afterEach(async () => {
		await DatabaseFactory.reset();
	});

	it("mints an API-only key when keys exist and writes it, never returning it", async () => {
		await generateApiKey(dbOps, "dashboard", "admin");
		const result = await setupClaudeCodeLocal(dbOps, {
			name: "laptop",
			admin: false,
			baseUrl: BASE_URL,
			settingsPath,
		});
		const stored = await dbOps.getApiKeyByName("laptop");
		expect(stored?.role).toBe("api-only");
		expect(result).toEqual({
			name: "laptop",
			role: "api-only",
			prefixLast8: stored?.prefixLast8 as string,
			baseUrl: BASE_URL,
			settingsPath,
			removedAuthToken: false,
		});
		const header = envOf().ANTHROPIC_CUSTOM_HEADERS as string;
		const written = header.replace("x-api-key: ", "");
		expect(written.endsWith(result.prefixLast8)).toBe(true);
		expect(
			await new NodeCryptoUtils().verifyApiKey(
				written,
				stored?.hashedKey as string,
			),
		).toBe(true);
		expect(JSON.stringify(result)).not.toContain(written);
		expect(formatClaudeCodeSetupResult(result)).not.toContain(written);
	});

	it("makes the first key an admin key, as --generate-api-key does", async () => {
		const result = await setupClaudeCodeLocal(dbOps, {
			name: "laptop",
			admin: false,
			baseUrl: BASE_URL,
			settingsPath,
		});
		expect(result.role).toBe("admin");
		expect(formatClaudeCodeSetupResult(result)).toContain("first key");
	});

	it("mints nothing when the settings file would be refused", async () => {
		mkdirSync(join(dir, ".claude"));
		writeFileSync(settingsPath, '{"apiKeyHelper": "x"}');
		await expect(
			setupClaudeCodeLocal(dbOps, {
				name: "laptop",
				admin: false,
				baseUrl: BASE_URL,
				settingsPath,
			}),
		).rejects.toThrow(/apiKeyHelper/);
		expect(await dbOps.getApiKeys()).toEqual([]);
	});

	it("refuses a name already in use, leaving the settings file alone", async () => {
		await generateApiKey(dbOps, "laptop", "admin");
		await expect(
			setupClaudeCodeLocal(dbOps, {
				name: "laptop",
				admin: false,
				baseUrl: BASE_URL,
				settingsPath,
			}),
		).rejects.toThrow(/already exists/);
		expect(existsSync(settingsPath)).toBe(false);
	});

	it("deletes the new key when the settings write fails", async () => {
		await generateApiKey(dbOps, "dashboard", "admin");
		await expect(
			setupClaudeCodeLocal(
				dbOps,
				{ name: "laptop", admin: false, baseUrl: BASE_URL, settingsPath },
				() => {
					throw new Error("disk full");
				},
			),
		).rejects.toThrow("disk full");
		expect(await dbOps.getApiKeyByName("laptop")).toBeNull();
	});
});

describe("enrollProxy", () => {
	const host = "router.example.ts.net";
	const proxy = "http://127.0.0.1:3128";

	it("is null without a proxy for https, which Bun takes only from https_proxy or HTTPS_PROXY", () => {
		expect(enrollProxy(host, {})).toBeNull();
		expect(enrollProxy(host, { HTTPS_PROXY: "" })).toBeNull();
		expect(enrollProxy(host, { HTTP_PROXY: proxy })).toBeNull();
		expect(enrollProxy(host, { http_proxy: proxy })).toBeNull();
		expect(enrollProxy(host, { ALL_PROXY: proxy })).toBeNull();
	});

	it("names the proxy variable when no_proxy does not cover the host", () => {
		expect(enrollProxy(host, { HTTPS_PROXY: proxy })).toBe("HTTPS_PROXY");
		expect(enrollProxy(host, { https_proxy: proxy })).toBe("https_proxy");
		expect(enrollProxy(host, { HTTPS_PROXY: "", https_proxy: proxy })).toBe(
			"https_proxy",
		);
		expect(
			enrollProxy(host, { HTTPS_PROXY: proxy, NO_PROXY: "other.test" }),
		).toBe("HTTPS_PROXY");
	});

	it("counts the bypass forms Bun 1.4.2 honours", () => {
		for (const list of [
			host,
			"ROUTER.EXAMPLE.TS.NET",
			"example.ts.net",
			".example.ts.net",
			"*",
			"other.test, router.example.ts.net",
		]) {
			expect(enrollProxy(host, { HTTPS_PROXY: proxy, NO_PROXY: list })).toBe(
				null,
			);
		}
	});

	it("refuses every other entry rather than guess that Bun would skip the proxy", () => {
		for (const list of [
			`${host}:443`,
			"*.example.ts.net",
			"other.test router.example.ts.net",
			".router.example.ts.net",
			"ample.ts.net",
			"100.64.0.0/10",
			".",
		]) {
			expect(enrollProxy(host, { HTTPS_PROXY: proxy, NO_PROXY: list })).toBe(
				"HTTPS_PROXY",
			);
		}
	});

	it("reads lowercase no_proxy before NO_PROXY, as Bun does, even when it is empty", () => {
		expect(
			enrollProxy(host, {
				HTTPS_PROXY: proxy,
				no_proxy: host,
				NO_PROXY: "other.test",
			}),
		).toBeNull();
		expect(
			enrollProxy(host, {
				HTTPS_PROXY: proxy,
				no_proxy: "other.test",
				NO_PROXY: host,
			}),
		).toBe("HTTPS_PROXY");
		expect(
			enrollProxy(host, { HTTPS_PROXY: proxy, no_proxy: "", NO_PROXY: host }),
		).toBe("HTTPS_PROXY");
	});
});

describe("enrollClaudeCode", () => {
	it("refuses before sending anything when the request would go through a proxy", async () => {
		const calls: string[] = [];
		const impl = (async (url: string | URL | Request) => {
			calls.push(String(url));
			throw new Error("unexpected request");
		}) as typeof fetch;
		await expect(
			enrollClaudeCode(
				{
					routerUrl: ORIGIN,
					name: "laptop",
					admin: false,
					settingsPath,
					env: { https_proxy: "http://127.0.0.1:3128" },
				},
				impl,
			),
		).rejects.toThrow(
			/https_proxy is set.*Nothing was sent.*no_proxy=router\.example\.ts\.net and NO_PROXY=router\.example\.ts\.net/,
		);
		expect(calls).toEqual([]);
		expect(existsSync(settingsPath)).toBe(false);
	});

	type Call = { url: string; init: RequestInit };

	function fakeFetch(responses: Response[]) {
		const calls: Call[] = [];
		const impl = (async (url: string | URL | Request, init?: RequestInit) => {
			calls.push({ url: String(url), init: init ?? {} });
			const next = responses.shift();
			if (!next) throw new Error("unexpected request");
			return next;
		}) as typeof fetch;
		return { calls, impl };
	}

	const created = () =>
		Response.json(
			{
				success: true,
				data: {
					id: "00000000-0000-4000-8000-000000000001",
					name: "laptop",
					apiKey: KEY,
					prefixLast8: KEY.slice(-8),
					createdAt: "2026-11-29T00:00:00.000Z",
					role: "api-only",
				},
			},
			{ status: 201 },
		);

	it("asks the router through its Tailscale origin with no credential and writes the key", async () => {
		const { calls, impl } = fakeFetch([created()]);
		const result = await enrollClaudeCode(
			{
				routerUrl: `${ORIGIN}/`,
				name: " laptop ",
				admin: false,
				settingsPath,
				env: {},
			},
			impl,
		);
		expect(calls).toHaveLength(1);
		const [{ url, init }] = calls;
		expect(url).toBe(`${ORIGIN}/api/api-keys`);
		expect(init.method).toBe("POST");
		expect(init.redirect).toBe("manual");
		const headers = new Headers(init.headers);
		expect(headers.get("origin")).toBe(ORIGIN);
		expect(headers.get("content-type")).toBe("application/json");
		expect(headers.has("x-api-key")).toBe(false);
		expect(headers.has("authorization")).toBe(false);
		expect(JSON.parse(init.body as string)).toEqual({
			name: "laptop",
			role: "api-only",
		});
		expect(envOf()).toEqual({
			ANTHROPIC_BASE_URL: ORIGIN,
			ANTHROPIC_CUSTOM_HEADERS: `x-api-key: ${KEY}`,
		});
		expect(result).toEqual({
			name: "laptop",
			role: "api-only",
			prefixLast8: KEY.slice(-8),
			baseUrl: ORIGIN,
			settingsPath,
			removedAuthToken: false,
		});
	});

	it("asks for an admin key only with admin, and honours a separate base URL", async () => {
		const { calls, impl } = fakeFetch([created()]);
		await enrollClaudeCode(
			{
				routerUrl: ORIGIN,
				name: "laptop",
				admin: true,
				baseUrl: "http://router.lan:8788",
				settingsPath,
				env: {},
			},
			impl,
		);
		expect(JSON.parse(calls[0].init.body as string).role).toBe("admin");
		expect(envOf().ANTHROPIC_BASE_URL).toBe("http://router.lan:8788");
	});

	it("refuses a plain-http router URL before sending anything", async () => {
		const { calls, impl } = fakeFetch([]);
		await expect(
			enrollClaudeCode(
				{
					routerUrl: "http://router.example.ts.net",
					name: "laptop",
					admin: false,
					settingsPath,
					env: {},
				},
				impl,
			),
		).rejects.toThrow(ClaudeCodeSetupError);
		expect(calls).toHaveLength(0);
	});

	it("explains the guard's refusal of this device's login and writes nothing", async () => {
		const { impl } = fakeFetch([
			Response.json(
				{
					type: "error",
					error: {
						type: "guard_dashboard_forbidden",
						message: "dashboard access denied",
					},
				},
				{ status: 403 },
			),
		]);
		await expect(
			enrollClaudeCode(
				{
					routerUrl: ORIGIN,
					name: "laptop",
					admin: false,
					settingsPath,
					env: {},
				},
				impl,
			),
		).rejects.toThrow(/allowed list/);
		expect(existsSync(settingsPath)).toBe(false);
	});

	it("reports another refusal with its status and message", async () => {
		const { impl } = fakeFetch([
			Response.json(
				{ error: "API key with name 'laptop' already exists" },
				{ status: 500 },
			),
		]);
		await expect(
			enrollClaudeCode(
				{
					routerUrl: ORIGIN,
					name: "laptop",
					admin: false,
					settingsPath,
					env: {},
				},
				impl,
			),
		).rejects.toThrow(/HTTP 500.*already exists/);
	});

	it("names the key to check, and deletes nothing, when the create request fails in flight", async () => {
		const calls: string[] = [];
		const impl = (async (_url: string | URL | Request, init?: RequestInit) => {
			calls.push(init?.method ?? "GET");
			throw new Error("connection reset");
		}) as typeof fetch;
		const attempt = enrollClaudeCode(
			{
				routerUrl: ORIGIN,
				name: "laptop",
				admin: false,
				settingsPath,
				env: {},
			},
			impl,
		);
		await expect(attempt).rejects.toThrow(ClaudeCodeSetupError);
		await expect(attempt).rejects.toThrow(
			/connection reset.*'laptop'.*API Keys page/,
		);
		expect(calls).toEqual(["POST"]);
		expect(existsSync(settingsPath)).toBe(false);
	});

	it("deletes the new key on the router when the settings write fails", async () => {
		const { calls, impl } = fakeFetch([
			created(),
			Response.json({ success: true }, { status: 200 }),
		]);
		await expect(
			enrollClaudeCode(
				{
					routerUrl: ORIGIN,
					name: "laptop",
					admin: false,
					settingsPath,
					env: {},
				},
				impl,
				() => {
					throw new Error("disk full");
				},
			),
		).rejects.toThrow("disk full");
		expect(calls[1].url).toBe(`${ORIGIN}/api/api-keys/laptop`);
		expect(calls[1].init.method).toBe("DELETE");
		const headers = new Headers(calls[1].init.headers);
		expect(headers.get("origin")).toBe(ORIGIN);
		expect(headers.has("x-api-key")).toBe(false);
	});

	it("refuses a created response without a router key, removing what it made", async () => {
		const { calls, impl } = fakeFetch([
			Response.json(
				{ success: true, data: { name: "laptop" } },
				{ status: 201 },
			),
			Response.json({ success: true }, { status: 200 }),
		]);
		await expect(
			enrollClaudeCode(
				{
					routerUrl: ORIGIN,
					name: "laptop",
					admin: false,
					settingsPath,
					env: {},
				},
				impl,
			),
		).rejects.toThrow(ClaudeCodeSetupError);
		expect(calls[1].init.method).toBe("DELETE");
		expect(existsSync(settingsPath)).toBe(false);
	});
});
