/**
 * GET /api/requests with `from`/`to`: a date range reaches history older than
 * the newest page.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import "@hov-router/core";
import type { Config } from "@hov-router/config";
import {
	BunSqlAdapter,
	type DatabaseOperations,
	ensureSchema,
	runMigrations,
} from "@hov-router/database";
import type { RequestResponse } from "@hov-router/types";
import { APIRouter } from "../router";
import type { APIContext } from "../types";

let db: Database;
let router: APIRouter;

beforeEach(() => {
	db = new Database(":memory:");
	ensureSchema(db);
	runMigrations(db);
	// Sixty requests one second apart: ids req-1 (oldest) to req-60.
	for (let i = 1; i <= 60; i++) {
		db.run(
			"INSERT INTO requests (id, timestamp, method, path, success) VALUES (?, ?, 'POST', '/v1/messages', 1)",
			[`req-${i}`, i * 1000],
		);
	}
	const adapter = new BunSqlAdapter(db);
	const dbOps = {
		getAdapter: () => adapter,
		countActiveApiKeys: async () => 0,
		getActiveApiKeys: async () => [],
	} as unknown as DatabaseOperations;
	router = new APIRouter({
		db: adapter,
		config: {} as Config,
		dbOps,
	} as unknown as APIContext);
});

afterEach(() => {
	db.close();
});

async function get(query: string) {
	const url = new URL(`http://localhost/api/requests?${query}`);
	const res = await router.handleRequest(url, new Request(url));
	if (!res) throw new Error("no response");
	return res;
}

async function ids(query: string) {
	const res = await get(query);
	expect(res.status).toBe(200);
	return ((await res.json()) as RequestResponse[]).map((r) => r.id);
}

describe("GET /api/requests date range", () => {
	it("returns a range older than the newest page, bounds included", async () => {
		expect(await ids("limit=50&from=2000&to=4000")).toEqual([
			"req-4",
			"req-3",
			"req-2",
		]);
	});

	it("takes either bound alone", async () => {
		expect(await ids("to=2000")).toEqual(["req-2", "req-1"]);
		expect(await ids("from=59000")).toEqual(["req-60", "req-59"]);
	});

	it("treats an empty bound as absent", async () => {
		expect(await ids("from=&to=")).toHaveLength(50);
	});

	it("returns the newest rows without bounds", async () => {
		const all = await ids("limit=50");
		expect(all).toHaveLength(50);
		expect(all[0]).toBe("req-60");
		expect(all.at(-1)).toBe("req-11");
	});

	it.each(["from=yesterday", "to=-1", "from=1.5"])("rejects %s", async (q) => {
		expect((await get(q)).status).toBe(400);
	});
});
