import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import "@hov-router/core";
import { attemptRequest } from "../../__tests__/route-provenance.fixture";
import { BunSqlAdapter } from "../../adapters/bun-sql-adapter";
import { DatabaseOperations } from "../../database-operations";
import { ensureSchema, runMigrations } from "../../migrations";
import { RequestRepository } from "../request.repository";

const LATER = Number.MAX_SAFE_INTEGER;
const newest = '{"affinityLane":{"digest":"newest"}}';
const boundary = '{"affinityLane":{"digest":"boundary"}}';
const oldest = '{"affinityLane":{"digest":"oldest"}}';

async function insertSummary(
	adapter: BunSqlAdapter,
	id: string,
	timestamp: number,
	summary: string | null,
): Promise<void> {
	await adapter.run(
		"INSERT INTO requests (id, timestamp, method, path, routing_attempt_summary) VALUES (?, ?, 'POST', '/v1/messages', ?)",
		[id, timestamp, summary],
	);
}

function sqliteAdapter(): BunSqlAdapter {
	const db = new Database(":memory:");
	ensureSchema(db);
	runMigrations(db);
	return new BunSqlAdapter(db);
}

async function withRepository(
	verify: (repo: RequestRepository, adapter: BunSqlAdapter) => Promise<void>,
): Promise<void> {
	const adapter = sqliteAdapter();
	try {
		await verify(new RequestRepository(adapter), adapter);
	} finally {
		await adapter.close();
	}
}

test("affinity history returns only literal-key summaries saved inside the slice", async () => {
	await withRepository(async (repo, adapter) => {
		await insertSummary(adapter, "boundary", 1000, boundary);
		await insertSummary(adapter, "too-old", 999, oldest);
		await insertSummary(adapter, "newest", 3000, newest);
		await insertSummary(adapter, "null", 5000, null);
		await insertSummary(adapter, "no-block", 4000, '{"version":1}');
		await insertSummary(adapter, "unquoted", 4500, "affinityLane");
		await insertSummary(adapter, "wrong-case", 4600, '{"affinitylane":{}}');
		expect((await repo.listAffinityLaneSummaries(1000, LATER)).sort()).toEqual([
			boundary,
			newest,
		]);
		// Neighbouring slices share a boundary; a row belongs to the later one only.
		expect(await repo.listAffinityLaneSummaries(3000, LATER)).toEqual([newest]);
		expect(await repo.listAffinityLaneSummaries(1000, 3000)).toEqual([
			boundary,
		]);
		expect(await repo.listAffinityLaneSummaries(6000, LATER)).toEqual([]);
	});
});

test("affinity history returns malformed summary text containing the literal key without parsing it", async () => {
	await withRepository(async (repo, adapter) => {
		const malformed = '{"affinityLane":broken';
		await insertSummary(adapter, "malformed", 2000, malformed);
		expect(await repo.listAffinityLaneSummaries(1000, LATER)).toEqual([
			malformed,
		]);
	});
});

test("affinity history includes a request started before the TTL when save refreshes its row timestamp", async () => {
	await withRepository(async (repo, adapter) => {
		const savedAt = 1_800_000_000_000;
		const ttl = 5 * 60 * 60 * 1000;
		const startedAt = savedAt - ttl - 1000;
		// Seed the raw lane record, then exercise the real save/upsert that
		// preserves it.
		await insertSummary(adapter, attemptRequest.id, startedAt, oldest);
		expect(await repo.listAffinityLaneSummaries(savedAt - ttl, LATER)).toEqual(
			[],
		);
		const clock = spyOn(Date, "now").mockReturnValue(savedAt);
		try {
			await repo.save({
				...attemptRequest,
				responseTime: savedAt - startedAt,
			});
		} finally {
			clock.mockRestore();
		}
		expect(await repo.listAffinityLaneSummaries(savedAt - ttl, LATER)).toEqual([
			oldest,
		]);
	});
});

test("affinity history is one off-thread timestamp range read using idx_requests_timestamp", async () => {
	const adapter = sqliteAdapter();
	const read = spyOn(adapter, "queryOffThread");
	try {
		await insertSummary(adapter, "newest", 3000, newest);
		expect(
			await new RequestRepository(adapter).listAffinityLaneSummaries(
				1000,
				4000,
			),
		).toEqual([newest]);
		expect(read).toHaveBeenCalledTimes(1);
		const [sql, params] = read.mock.calls[0];
		expect(params).toEqual([1000, 4000]);
		const plan = await adapter.queryMain<{ detail: string }>(
			`EXPLAIN QUERY PLAN ${sql}`,
			params,
		);
		expect(plan.map(({ detail }) => detail)).toEqual([
			expect.stringMatching(
				/USING INDEX idx_requests_timestamp \(timestamp>\? AND timestamp<\?\)/,
			),
		]);
		expect(sql).not.toMatch(/json_extract|::jsonb|count\(/i);
	} finally {
		read.mockRestore();
		await adapter.close();
	}
});

test("DatabaseOperations delegates the affinity history read", async () => {
	const db = new DatabaseOperations(":memory:", { walMode: false });
	try {
		await insertSummary(db.getAdapter(), "oldest", 1000, oldest);
		await insertSummary(db.getAdapter(), "newest", 3000, newest);
		expect(await db.listAffinityLaneSummaries(1000, 3000)).toEqual([oldest]);
	} finally {
		await db.dispose();
	}
});
