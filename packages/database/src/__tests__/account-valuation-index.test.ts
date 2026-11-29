import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { runMigrations } from "../migrations";
import {
	ACCOUNT_VALUATION_INDEX,
	buildDeferredIndexes,
	ensureAccountValuationIndex,
	REQUEST_ROW_SPAN_SQL,
	STARTUP_INDEX_BUILD_MAX_ROWS,
} from "../performance-indexes";

function hasValuationIndex(db: Database): boolean {
	return (
		db
			.query<{ n: number }, [string]>(
				"SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'index' AND name = ?",
			)
			.get(ACCOUNT_VALUATION_INDEX)?.n === 1
	);
}

function seedAtRowid(db: Database, rowid: number): void {
	db.run(
		`INSERT INTO requests (rowid, id, timestamp, method, path, account_used, status_code, success)
		 VALUES (?, ?, ?, 'POST', '/v1/messages', 'acc1', 200, 1)`,
		[rowid, `r${rowid}`, rowid],
	);
}

describe("idx_requests_account_valuation", () => {
	let db: Database;

	beforeEach(() => {
		db = new Database(":memory:");
		runMigrations(db);
	});

	it("is created by migrations on a new database", () => {
		expect(hasValuationIndex(db)).toBe(true);
	});

	it("is created at startup on a table at the startup limit", () => {
		db.run(`DROP INDEX ${ACCOUNT_VALUATION_INDEX}`);
		seedAtRowid(db, 1);
		seedAtRowid(db, STARTUP_INDEX_BUILD_MAX_ROWS);
		runMigrations(db);
		expect(hasValuationIndex(db)).toBe(true);
	});

	it("is left for --build-indexes on a table past the startup limit", () => {
		db.run(`DROP INDEX ${ACCOUNT_VALUATION_INDEX}`);
		seedAtRowid(db, 1);
		seedAtRowid(db, STARTUP_INDEX_BUILD_MAX_ROWS + 1);
		runMigrations(db);
		expect(hasValuationIndex(db)).toBe(false);
		expect(ensureAccountValuationIndex(db, STARTUP_INDEX_BUILD_MAX_ROWS)).toBe(
			"deferred",
		);

		const first = buildDeferredIndexes(db);
		expect(first.outcome).toBe("built");
		expect(hasValuationIndex(db)).toBe(true);
		expect(buildDeferredIndexes(db).outcome).toBe("present");
	});

	it("sizes the table from the two ends of the rowid b-tree, not a scan", () => {
		const plan = (
			db.query(`EXPLAIN QUERY PLAN ${REQUEST_ROW_SPAN_SQL}`).all() as Array<{
				detail: string;
			}>
		).map((row) => row.detail);
		expect(plan.filter((detail) => detail === "SEARCH requests")).toHaveLength(
			2,
		);
		expect(plan.join(" | ")).not.toContain("SCAN requests");
		// An empty table has no span.
		expect(
			db.query<{ span: number | null }, []>(REQUEST_ROW_SPAN_SQL).get()?.span ??
				0,
		).toBe(0);
	});
});
