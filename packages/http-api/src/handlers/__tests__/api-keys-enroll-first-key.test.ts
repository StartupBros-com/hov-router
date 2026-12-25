import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { enrollClaudeCode, generateApiKey } from "@hov-router/cli-commands";
import type { DatabaseOperations } from "@hov-router/database";
import { DatabaseFactory } from "@hov-router/database";
import { createApiKeysGenerateHandler } from "../api-keys";

const ORIGIN = "https://router.example.ts.net";

// `--setup-claude-code --enroll` against the real key handler, called as the
// router calls it for a Tailscale login.
describe("enrolling Claude Code with a Tailscale login", () => {
	let dir: string;
	let settingsPath: string;
	let dbOps: DatabaseOperations;
	let requests: string[];
	let fetchImpl: typeof fetch;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "enroll-first-key-"));
		settingsPath = join(dir, "settings.json");
		DatabaseFactory.initialize(join(dir, "router.db"));
		dbOps = DatabaseFactory.getInstance();
		const handler = createApiKeysGenerateHandler(dbOps);
		requests = [];
		fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
			const request = new Request(url, init);
			requests.push(`${request.method} ${new URL(request.url).pathname}`);
			return handler(request, { byLogin: true });
		}) as typeof fetch;
	});

	afterEach(async () => {
		await DatabaseFactory.reset();
		rmSync(dir, { recursive: true, force: true });
	});

	it("passes on the refusal of a router with no keys, which names the host command, and writes nothing", async () => {
		await expect(
			enrollClaudeCode(
				{ routerUrl: ORIGIN, name: "laptop", settingsPath, env: {} },
				fetchImpl,
			),
		).rejects.toThrow(
			/did not create the key \(HTTP 403\): .*hov-router --generate-api-key <name> --admin/,
		);
		expect(requests).toEqual(["POST /api/api-keys"]);
		expect(await dbOps.countAllApiKeys()).toBe(0);
		expect(existsSync(settingsPath)).toBe(false);
	});

	it("creates an API-only key once the router has an admin key, and writes it", async () => {
		await generateApiKey(dbOps, "host-admin", "admin");
		const result = await enrollClaudeCode(
			{ routerUrl: ORIGIN, name: "laptop", settingsPath, env: {} },
			fetchImpl,
		);
		expect(requests).toEqual(["POST /api/api-keys"]);
		expect(result.role).toBe("api-only");
		expect((await dbOps.getApiKeyByName("laptop"))?.role).toBe("api-only");
		const env = JSON.parse(readFileSync(settingsPath, "utf8")).env;
		expect(env.ANTHROPIC_BASE_URL).toBe(ORIGIN);
		expect(env.ANTHROPIC_CUSTOM_HEADERS).toEndWith(result.prefixLast8);
	});
});
