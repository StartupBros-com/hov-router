import {
	afterAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	mock,
} from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import * as os from "node:os";
import { join } from "node:path";
import type { DatabaseOperations } from "@hov-router/database";
import { DatabaseFactory } from "@hov-router/database";

type RouteHandler = (req: Request, url: URL) => Response | Promise<Response>;

// The Bedrock handler refuses a profile that is not in ~/.aws/credentials, and
// Bun resolves os.homedir() once, so pointing HOME at a scratch directory has
// no effect. Redirect homedir() to a scratch directory holding a fake
// "default" profile instead; every other os export is unchanged.
const fakeHome = mkdtempSync(join(os.tmpdir(), "hov-router-paused-home-"));
mkdirSync(join(fakeHome, ".aws"));
writeFileSync(
	join(fakeHome, ".aws", "credentials"),
	"[default]\naws_access_key_id = not-real\naws_secret_access_key = not-real\n",
);
mock.module("node:os", () => ({ ...os, default: os, homedir: () => fakeHome }));
const { APIRouter } = await import("../../router");
type APIRouter = InstanceType<typeof APIRouter>;

// Every API-key account-create route must honour `paused` in the same INSERT
// that creates the row. The routes are discovered from the router's own
// registrations, so a new POST:/api/accounts/<provider> route that is not in
// MINIMAL_BODIES (or that drops the flag) fails here.
const TEST_DB_PATH = `${process.env.TMPDIR || "/tmp"}/test-account-create-paused.db`;

const KEY = { apiKey: "test-key-not-real" };
const MINIMAL_BODIES: Record<string, Record<string, unknown>> = {
	zai: { ...KEY },
	minimax: { ...KEY },
	deepseek: { ...KEY },
	"vertex-ai": { projectId: "test-proj", region: "us-central1" },
	bedrock: { profile: "default", region: "us-east-1" },
	"alibaba-coding-plan": { ...KEY },
	kilo: { ...KEY },
	openrouter: { ...KEY },
	nanogpt: { ...KEY },
	"anthropic-compatible": { ...KEY, customEndpoint: "https://example.test" },
	ollama: { ...KEY },
	"ollama-cloud": { ...KEY },
	"openai-compatible": {
		...KEY,
		customEndpoint: "https://example.test/v1",
	},
	meta: { ...KEY },
};

function cleanupDbFiles() {
	for (const suffix of ["", "-wal", "-shm"]) {
		try {
			const p = `${TEST_DB_PATH}${suffix}`;
			if (existsSync(p)) unlinkSync(p);
		} catch {
			// best-effort cleanup
		}
	}
}

describe("API-key account create routes honour paused at creation", () => {
	let dbOps: DatabaseOperations;
	let router: APIRouter;

	beforeEach(() => {
		cleanupDbFiles();
		DatabaseFactory.initialize(TEST_DB_PATH);
		dbOps = DatabaseFactory.getInstance();
		router = new APIRouter({ dbOps, config: {} } as never);
	});

	afterAll(() => {
		rmSync(fakeHome, { recursive: true, force: true });
	});

	afterEach(async () => {
		await DatabaseFactory.reset();
		cleanupDbFiles();
	});

	function handlers() {
		return (router as unknown as { handlers: Map<string, RouteHandler> })
			.handlers;
	}

	async function create(provider: string, extra: Record<string, unknown>) {
		const url = new URL(`http://localhost/api/accounts/${provider}`);
		const handler = handlers().get(`POST:/api/accounts/${provider}`);
		if (!handler) throw new Error(`no handler for ${provider}`);
		const res = await handler(
			new Request(url, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					name: `acct-${provider}-${Math.random().toString(36).slice(2, 8)}`,
					...MINIMAL_BODIES[provider],
					...extra,
				}),
			}),
			url,
		);
		return res;
	}

	async function row(provider: string) {
		const rows = await dbOps
			.getAdapter()
			.queryMain<{ paused: number | null; pause_reason: string | null }>(
				"SELECT paused, pause_reason FROM accounts WHERE provider = ?",
				[provider],
			);
		return rows;
	}

	it("covers every registered POST:/api/accounts/<provider> create route", () => {
		const routes = [...handlers().keys()]
			.filter((k) => /^POST:\/api\/accounts\/[^/]+$/.test(k))
			.map((k) => k.slice("POST:/api/accounts/".length))
			// Not create routes: they act on an existing account or are
			// served by the OAuth/subscription flow (POST /api/accounts).
			.filter((p) => !/^(init|complete|reload|reorder)/.test(p));
		expect(routes.sort()).toEqual(Object.keys(MINIMAL_BODIES).sort());
	});

	for (const provider of Object.keys(MINIMAL_BODIES)) {
		describe(provider, () => {
			it("paused: true creates a manually paused row", async () => {
				const res = await create(provider, { paused: true });
				expect(res.status).toBeLessThan(300);
				const json = (await res.json()) as {
					account?: { paused?: boolean };
				};
				expect(json.account?.paused).toBe(true);
				const rows = await row(provider);
				expect(rows).toHaveLength(1);
				expect(rows[0].paused).toBe(1);
				expect(rows[0].pause_reason).toBe("manual");
			});

			it("omitted paused creates an unpaused row", async () => {
				const res = await create(provider, {});
				expect(res.status).toBeLessThan(300);
				const json = (await res.json()) as {
					account?: { paused?: boolean };
				};
				expect(json.account?.paused).toBe(false);
				const rows = await row(provider);
				expect(rows).toHaveLength(1);
				expect(rows[0].paused ?? 0).toBe(0);
				expect(rows[0].pause_reason).toBeNull();
			});

			it("rejects a non-boolean paused with 400 and creates nothing", async () => {
				const res = await create(provider, { paused: "maybe" });
				expect(res.status).toBe(400);
				expect(await row(provider)).toHaveLength(0);
			});
		});
	}
});
