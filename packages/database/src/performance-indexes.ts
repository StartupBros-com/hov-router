import type { Database } from "bun:sqlite";
import { Logger } from "@hov-router/logger";

const log = new Logger("PerformanceIndexes");

/**
 * Add performance indexes to improve query performance
 * This migration adds indexes based on common query patterns in the application
 */
export function addPerformanceIndexes(db: Database): void {
	log.info("Adding performance indexes...");

	// 1. Composite index on requests(timestamp, account_used) for time-based account queries
	// Used in analytics for filtering by time range and account
	db.run(`
		CREATE INDEX IF NOT EXISTS idx_requests_timestamp_account 
		ON requests(timestamp DESC, account_used)
	`);
	log.info("Added index: idx_requests_timestamp_account");

	// 2. Index on requests(model, timestamp) for model analytics
	// Used in model distribution and performance queries
	db.run(`
		CREATE INDEX IF NOT EXISTS idx_requests_model_timestamp 
		ON requests(model, timestamp DESC) 
		WHERE model IS NOT NULL
	`);
	log.info("Added index: idx_requests_model_timestamp");

	// 3. Index on requests(success, timestamp) for success rate calculations
	// Used in analytics for calculating success rates over time
	db.run(`
		CREATE INDEX IF NOT EXISTS idx_requests_success_timestamp 
		ON requests(success, timestamp DESC)
	`);
	log.info("Added index: idx_requests_success_timestamp");

	// 4. Index on accounts(paused) for finding active accounts
	// Used in load balancer to quickly filter active accounts
	db.run(`
		CREATE INDEX IF NOT EXISTS idx_accounts_paused 
		ON accounts(paused) 
		WHERE paused = 0
	`);
	log.info("Added index: idx_accounts_paused");

	// 5. Index on requests(account_used, timestamp) for per-account analytics
	// Used in account performance queries
	db.run(`
		CREATE INDEX IF NOT EXISTS idx_requests_account_timestamp 
		ON requests(account_used, timestamp DESC)
	`);
	log.info("Added index: idx_requests_account_timestamp");

	// 6. Additional indexes based on observed query patterns. The cost, response
	// time and token indexes once created here are gone: no live query used
	// them, and runMigrations drops them from older databases (#762).

	// Index for account name lookups (used in analytics joins)
	db.run(`
		CREATE INDEX IF NOT EXISTS idx_accounts_name 
		ON accounts(name)
	`);
	log.info("Added index: idx_accounts_name");

	// Index for rate limit checks
	db.run(`
		CREATE INDEX IF NOT EXISTS idx_accounts_rate_limited 
		ON accounts(rate_limited_until) 
		WHERE rate_limited_until IS NOT NULL
	`);
	log.info("Added index: idx_accounts_rate_limited");

	// Index for session management
	db.run(`
		CREATE INDEX IF NOT EXISTS idx_accounts_session 
		ON accounts(session_start, session_request_count) 
		WHERE session_start IS NOT NULL
	`);
	log.info("Added index: idx_accounts_session");

	// Composite index for account ordering in load balancer
	db.run(`
		CREATE INDEX IF NOT EXISTS idx_accounts_request_count
		ON accounts(request_count DESC, last_used)
	`);
	log.info("Added index: idx_accounts_request_count");

	// Index for account priority in load balancer
	db.run(`
		CREATE INDEX IF NOT EXISTS idx_accounts_priority
		ON accounts(priority ASC, request_count DESC, last_used)
	`);
	log.info("Added index: idx_accounts_priority");

	// Index for OAuth session cleanup by account_name
	db.run(`
		CREATE INDEX IF NOT EXISTS idx_oauth_sessions_account_name
		ON oauth_sessions(account_name, expires_at)
	`);
	log.info("Added index: idx_oauth_sessions_account_name");

	// Composite index for API key analytics (filtering + time-based queries)
	db.run(`
		CREATE INDEX IF NOT EXISTS idx_requests_api_key_timestamp
		ON requests(api_key_id, timestamp DESC)
		WHERE api_key_id IS NOT NULL
	`);
	log.info("Added index: idx_requests_api_key_timestamp");

	// Composite index for project analytics (filtering + time-based queries)
	db.run(`
		CREATE INDEX IF NOT EXISTS idx_requests_project_timestamp
		ON requests(project, timestamp DESC)
		WHERE project IS NOT NULL
	`);
	log.info("Added index: idx_requests_project_timestamp");

	// 7. Covering index for DELETE cleanup operations
	// Critical for performance of deleteOlderThan() which uses:
	//   DELETE FROM requests WHERE id IN (SELECT id FROM requests WHERE timestamp < ? LIMIT ?)
	// Without this covering index, SQLite must hit the table to fetch id values after finding rows by timestamp.
	// With this covering index (timestamp ASC, id), the entire subquery is satisfied from the index alone.
	// ASC order matches the "timestamp < cutoff" comparison used in cleanup queries.
	db.run(`
		CREATE INDEX IF NOT EXISTS idx_requests_cleanup
		ON requests(timestamp ASC, id)
	`);
	log.info(
		"Added index: idx_requests_cleanup (covering index for DELETE operations)",
	);

	// 8. Covering index for request_payloads cleanup
	// Used by deletePayloadsOlderThan() which uses similar pattern:
	//   DELETE FROM request_payloads WHERE id IN (SELECT id FROM request_payloads WHERE timestamp < ? LIMIT ?)
	// Note: timestamp may be NULL for legacy rows, so we use partial index where timestamp IS NOT NULL
	db.run(`
		CREATE INDEX IF NOT EXISTS idx_request_payloads_cleanup
		ON request_payloads(timestamp, id)
		WHERE timestamp IS NOT NULL
	`);
	log.info(
		"Added index: idx_request_payloads_cleanup (covering index for payload DELETE operations)",
	);

	// 9. Covering index for the Requests tab summary query
	// Powers: SELECT r.*, a.name FROM requests r LEFT JOIN accounts a ON r.account_used = a.id
	//         ORDER BY r.timestamp DESC LIMIT ?
	// Including the most-queried scalar columns lets SQLite satisfy the query from the index
	// without a heap lookup for every row. On a 7GB database this eliminates the full table scan.
	db.run(`
		CREATE INDEX IF NOT EXISTS idx_requests_summary_covering
		ON requests(timestamp DESC, id, account_used, status_code, success,
		            response_time_ms, model, total_tokens, cost_usd,
		            input_tokens, output_tokens, billing_type, combo_name,
		            failover_attempts)
	`);
	log.info(
		"Added index: idx_requests_summary_covering (covering index for Requests tab list query)",
	);

	// 10. Covering index for analytics aggregate queries (timestamp range scans)
	// Powers the analytics handler's WHERE timestamp > ? GROUP BY ts aggregate queries.
	// Includes aggregate columns so SQLite can compute SUM/AVG/COUNT without heap lookups.
	// Column order: timestamp first (range filter), then aggregate columns.
	db.run(`
		CREATE INDEX IF NOT EXISTS idx_requests_analytics_covering
		ON requests(timestamp, success, total_tokens, cost_usd, billing_type,
		            output_tokens, input_tokens, cache_read_input_tokens,
		            cache_creation_input_tokens, output_tokens_per_second,
		            response_time_ms, account_used, model)
	`);
	log.info(
		"Added index: idx_requests_analytics_covering (covering index for analytics aggregate queries)",
	);

	// 11. Covering index for usage-window valuation; built here only on a small table.
	const valuation = ensureAccountValuationIndex(
		db,
		STARTUP_INDEX_BUILD_MAX_ROWS,
	);
	if (valuation === "deferred") {
		log.warn(
			`${ACCOUNT_VALUATION_INDEX} not built: requests is past the ${STARTUP_INDEX_BUILD_MAX_ROWS}-row startup limit. ` +
				"Window valuation reads table rows until `hov-router --build-indexes` builds it (docs/cli.md).",
		);
	}

	log.info("Performance indexes added successfully");
}

/**
 * Covering index for RequestRepository.aggregateTokensByModel (#959). Both of
 * its requests statements read only these columns, so SQLite answers them
 * without reading table rows, which average about 3.5 KB in production.
 */
export const ACCOUNT_VALUATION_INDEX = "idx_requests_account_valuation";
const ACCOUNT_VALUATION_INDEX_SQL = `CREATE INDEX IF NOT EXISTS ${ACCOUNT_VALUATION_INDEX}
	ON requests(account_used, timestamp DESC, path, billing_type, model,
	            input_tokens, cache_read_input_tokens, cache_creation_input_tokens,
	            output_tokens, advisor_usage)`;

/**
 * Startup creates the valuation index only on a table of at most this many
 * rows. CREATE INDEX reads the whole table while holding the write lock, and
 * startup runs it before the backend answers /health. The runner restarts a
 * backend that is not ready in 60 s (RUNNER_HEALTH_MAX_ATTEMPTS), which rolls
 * the build back, so a large table would never finish. On a 251,019-row copy
 * of production on 2026-11-29, nine of ten cold builds took 0.6 to 2.6 s and
 * one took 11.4 s, at most 45 µs per row, which puts this limit under 5 s.
 */
export const STARTUP_INDEX_BUILD_MAX_ROWS = 100_000;

/**
 * At least the row count. Each subquery reads one end of the rowid b-tree; a
 * single SELECT of both MAX and MIN would scan an index instead.
 */
export const REQUEST_ROW_SPAN_SQL =
	"SELECT (SELECT MAX(rowid) FROM requests) - (SELECT MIN(rowid) FROM requests) + 1 AS span";

export type IndexBuildOutcome = "present" | "built" | "deferred";

function valuationIndexExists(db: Database): boolean {
	const row = db
		.query<{ n: number }, [string]>(
			"SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'index' AND name = ?",
		)
		.get(ACCOUNT_VALUATION_INDEX);
	return (row?.n ?? 0) > 0;
}

export function ensureAccountValuationIndex(
	db: Database,
	maxRows: number,
): IndexBuildOutcome {
	if (valuationIndexExists(db)) return "present";
	const span =
		db.query<{ span: number | null }, []>(REQUEST_ROW_SPAN_SQL).get()?.span ??
		0;
	if (span > maxRows) return "deferred";
	db.run(ACCOUNT_VALUATION_INDEX_SQL);
	return "built";
}

export interface DeferredIndexBuild {
	outcome: IndexBuildOutcome;
	/** Time in CREATE INDEX, which holds the write lock throughout. */
	buildMs: number;
}

/**
 * Builds the indexes startup leaves for a large table, whatever its size.
 * Killing the process during the build rolls it back.
 */
export function buildDeferredIndexes(db: Database): DeferredIndexBuild {
	const start = performance.now();
	const outcome = ensureAccountValuationIndex(db, Number.POSITIVE_INFINITY);
	return { outcome, buildMs: performance.now() - start };
}

/**
 * Analyze current index usage and suggest optimizations
 */
export function analyzeIndexUsage(db: Database): void {
	log.info("\nAnalyzing index usage...");

	const indexes = db
		.prepare(
			`SELECT name, tbl_name, sql 
			FROM sqlite_master 
			WHERE type = 'index' AND name NOT LIKE 'sqlite_%'
			ORDER BY tbl_name, name`,
		)
		.all() as Array<{ name: string; tbl_name: string; sql: string }>;

	log.info(`\nTotal indexes: ${indexes.length}`);
	for (const index of indexes) {
		log.info(`- ${index.name} on ${index.tbl_name}`);
	}

	// Analyze table statistics
	const tables = ["accounts", "requests", "request_payloads"];
	for (const table of tables) {
		const count = db
			.prepare(`SELECT COUNT(*) as count FROM ${table}`)
			.get() as { count: number };
		log.info(`\n${table} table: ${count.count} rows`);
	}
}
