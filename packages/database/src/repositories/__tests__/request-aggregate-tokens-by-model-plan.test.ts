/**
 * Query-plan test for RequestRepository.aggregateTokensByModel (issues #710,
 * #959).
 *
 * Both statements read one account's window. idx_requests_account_valuation
 * holds every column they read, so with it SQLite answers them without reading
 * table rows, which average about 3.5 KB in production. Startup builds that
 * index only on a small table (performance-indexes.ts), so a large database
 * runs without it until `hov-router --build-indexes`, and both statements must
 * then fall back to idx_requests_account_timestamp.
 *
 * #710: with `billing_type = 'plan'` in the WHERE clause, SQLite answered the
 * query from idx_requests_billing_type_timestamp, walking every account's
 * plan-billed rows in the window. Production's statistics left the planner
 * tied: the periodic `PRAGMA optimize` samples ~400 rows per index
 * (`analysis_limit`, incremental-vacuum-worker.ts), sees one billing_type value,
 * and records 401 rows per value. One public-value refresh read 3.9 GiB on the
 * billing_type index, against 510 MiB on the account index. Migrations have
 * dropped that index since #762; the test still pins the account-index SEARCH,
 * so a predicate change or a new low-cardinality index cannot move this query
 * onto a walk unnoticed.
 *
 * Each case plans the statements the repository sends under statistics
 * production can hold: its own rows with none yet for the new index (right
 * after a build), the sampled row `PRAGMA optimize` then records, and the full
 * counts a plain `ANALYZE` writes.
 */
import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { BunSqlAdapter } from "../../adapters/bun-sql-adapter";
import { runMigrations } from "../../migrations";
import { ACCOUNT_VALUATION_INDEX } from "../../performance-indexes";
import { RequestRepository } from "../request.repository";

/**
 * sqlite_stat1 rows for `requests`, copied from production on 2026-11-04,
 * less the rows for the indexes migrations now drop (idx_requests_account_used,
 * idx_requests_api_key, and the four unused ones from #762): DROP INDEX deletes
 * their rows.
 */
const PRODUCTION_REQUESTS_STAT1: Array<[string, string]> = [
	["idx_requests_account_timestamp", "2125429 401 1"],
	["idx_requests_analytics_covering", "2125429 1 1 1 1 1 1 1 1 1 1 1 1 1"],
	["idx_requests_api_key_timestamp", "1515834 210 1"],
	["idx_requests_cleanup", "2125429 1 1"],
	["idx_requests_model_timestamp", "2019371 201 1"],
	["idx_requests_project_timestamp", "193990 401 1"],
	["idx_requests_success_timestamp", "2125429 401 1"],
	["idx_requests_summary_covering", "2125429 1 1 1 1 1 1 1 1 1 1 1 1 1 1"],
	["idx_requests_timestamp", "2125429 1"],
	["idx_requests_timestamp_account", "2125429 1 1"],
	["sqlite_autoindex_requests_1", "2125429 1"],
];

/** The row an `analysis_limit = 400` sample records for the new index. */
const SAMPLED_VALUATION_STAT1: [string, string] = [
	ACCOUNT_VALUATION_INDEX,
	"2125429 401 1 1 1 1 1 1 1 1 1",
];

/**
 * Full counts (`ANALYZE` with no analysis_limit, as `--repair-db` runs) on a
 * 251,019-row copy of production's requests taken on 2026-11-29.
 */
const FULL_COUNT_REQUESTS_STAT1: Array<[string, string]> = [
	["idx_requests_account_timestamp", "251019 22820 1"],
	[ACCOUNT_VALUATION_INDEX, "251019 22820 1 1 1 1 1 1 1 1 1"],
	["idx_requests_analytics_covering", "251019 1 1 1 1 1 1 1 1 1 1 1 1 1"],
	["idx_requests_api_key_timestamp", "251019 83673 1"],
	["idx_requests_cleanup", "251019 1 1"],
	["idx_requests_model_timestamp", "228338 16310 1"],
	["idx_requests_success_timestamp", "251019 125510 1"],
	["idx_requests_summary_covering", "251019 1 1 1 1 1 1 1 1 1 1 1 1 1 1"],
	["idx_requests_timestamp", "251019 1"],
	["idx_requests_timestamp_account", "251019 1 1"],
	["sqlite_autoindex_requests_1", "251019 1"],
];

const COVERING_SEARCH = `SEARCH requests USING COVERING INDEX ${ACCOUNT_VALUATION_INDEX} (account_used=? AND timestamp>? AND timestamp<?)`;
const ACCOUNT_INDEX_SEARCH =
	"SEARCH requests USING INDEX idx_requests_account_timestamp (account_used=? AND timestamp>? AND timestamp<?)";

interface CapturedRead {
	sql: string;
	params: unknown[];
}

function loadStatistics(db: Database, rows: Array<[string, string]>): void {
	// ANALYZE creates sqlite_stat1; replace its requests rows and reload them
	// into the planner.
	db.run("ANALYZE");
	db.run("DELETE FROM sqlite_stat1 WHERE tbl = 'requests'");
	const insert = db.prepare(
		"INSERT INTO sqlite_stat1 (tbl, idx, stat) VALUES ('requests', ?, ?)",
	);
	for (const [idx, stat] of rows) insert.run(idx, stat);
	db.run("ANALYZE sqlite_schema");
}

function planOf(db: Database, read: CapturedRead): string {
	return (
		db
			.query(`EXPLAIN QUERY PLAN ${read.sql}`)
			.all(...(read.params as never[])) as Array<{ detail: string }>
	)
		.map((row) => row.detail)
		.join(" | ");
}

describe("RequestRepository.aggregateTokensByModel query plan", () => {
	let db: Database;
	let repo: RequestRepository;
	let reads: CapturedRead[];

	beforeEach(() => {
		db = new Database(":memory:");
		runMigrations(db);
		const adapter = new BunSqlAdapter(db);
		const queryOffThread = adapter.queryOffThread.bind(adapter);
		reads = [];
		adapter.queryOffThread = ((sql: string, params: unknown[] = [], lane) => {
			reads.push({ sql, params });
			return queryOffThread(sql, params, lane);
		}) as typeof adapter.queryOffThread;
		repo = new RequestRepository(adapter);
	});

	async function requestPlans(): Promise<string[]> {
		await repo.aggregateTokensByModel("acc1", 1_000, 2_000);
		const requestReads = reads.filter((read) =>
			/\bFROM requests\b/.test(read.sql),
		);
		// The token aggregate and the advisor-usage pass.
		expect(requestReads).toHaveLength(2);
		return requestReads.map((read) => planOf(db, read));
	}

	for (const [state, rows] of [
		[
			"production's statistics, none yet for the new index",
			PRODUCTION_REQUESTS_STAT1,
		],
		[
			"production's statistics with a sampled row for the new index",
			[...PRODUCTION_REQUESTS_STAT1, SAMPLED_VALUATION_STAT1],
		],
		["full-count statistics", FULL_COUNT_REQUESTS_STAT1],
	] as const) {
		it(`reads both statements from the covering valuation index under ${state}`, async () => {
			loadStatistics(db, [...rows]);
			for (const plan of await requestPlans()) {
				expect(plan).toContain(COVERING_SEARCH);
			}
		});
	}

	it("falls back to the account index, not a billing_type walk, while the valuation index is absent", async () => {
		db.run(`DROP INDEX ${ACCOUNT_VALUATION_INDEX}`);
		loadStatistics(db, PRODUCTION_REQUESTS_STAT1);
		for (const plan of await requestPlans()) {
			expect(plan).toContain(ACCOUNT_INDEX_SEARCH);
			// Migrations drop this index (#762); this only bites if it comes back.
			expect(plan).not.toContain("idx_requests_billing_type_timestamp");
		}
	});
});
