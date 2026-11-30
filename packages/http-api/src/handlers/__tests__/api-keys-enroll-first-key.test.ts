import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { enrollClaudeCode } from "@hov-router/cli-commands";
import type { DatabaseOperations } from "@hov-router/database";
import { DatabaseFactory } from "@hov-router/database";
import { createApiKeysGenerateHandler } from "../api-keys";

const ORIGIN = "https://router.example.ts.net";

// `--setup-claude-code --enroll` against the real key handler, on a router
// that has no keys yet.
describe("enrolling Claude Code on a router with no keys", () => {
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
			return handler(request);
		}) as typeof fetch;
	});

	afterEach(async () => {
		await DatabaseFactory.reset();
		rmSync(dir, { recursive: true, force: true });
	});

	it("passes on the router's refusal of an API-only first key, which names --admin, and writes nothing", async () => {
		await expect(
			enrollClaudeCode(
				{
					routerUrl: ORIGIN,
					name: "laptop",
					admin: false,
					settingsPath,
					env: {},
				},
				fetchImpl,
			),
		).rejects.toThrow(
			/did not create the key \(HTTP 500\): Cannot create an API-only key as your first key\..*--admin/,
		);
		expect(requests).toEqual(["POST /api/api-keys"]);
		expect(await dbOps.countActiveApiKeys()).toBe(0);
		expect(existsSync(settingsPath)).toBe(false);
	});

	it("creates the first key as an admin key with --admin and writes it", async () => {
		const result = await enrollClaudeCode(
			{
				routerUrl: ORIGIN,
				name: "laptop",
				admin: true,
				settingsPath,
				env: {},
			},
			fetchImpl,
		);
		expect(requests).toEqual(["POST /api/api-keys"]);
		expect(result.role).toBe("admin");
		expect((await dbOps.getApiKeyByName("laptop"))?.role).toBe("admin");
		const env = JSON.parse(readFileSync(settingsPath, "utf8")).env;
		expect(env.ANTHROPIC_BASE_URL).toBe(ORIGIN);
		expect(env.ANTHROPIC_CUSTOM_HEADERS).toEndWith(result.prefixLast8);
	});
});
