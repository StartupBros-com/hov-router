import type { CanonicalUsageWindow, UsageSnapshotRow } from "@hov-router/types";
import { getCleanupBatchSize } from "../adapters/bun-sql-adapter";
import { type CleanupPacer, deleteInBatches } from "../cleanup-pacing";
import { BaseRepository } from "./base.repository";

interface SnapshotDbRow {
	account_id: string;
	timestamp: number;
	window_key: string;
	utilization: number;
	resets_at: number | null;
	active?: number | boolean | string | null;
}

interface FleetSnapshotDbRow extends SnapshotDbRow {
	total_series_count: number;
	total_account_count: number;
	selected_series_count: number;
	selected_account_count: number;
}

export interface GetSeriesOptions {
	accountId: string;
	windowKey?: string;
	since?: number;
	until?: number;
	/**
	 * When set, aggregate rows into fixed time buckets IN SQL (bucket-start
	 * timestamp, mean utilization, max resets_at per window_key+bucket)
	 * instead of returning every raw row. Bounds database work, memory, and
	 * payload for wide ranges — a 30d fleet read at a 10s poll interval
	 * would otherwise materialize hundreds of thousands of rows per window
	 * before any JS-side downsampling (pro-gate finding). Bucket-start
	 * timestamps are grid-aligned, so series from different accounts share
	 * row keys when merged.
	 */
	bucketMs?: number;
}

/** One active weekly reading that carries a reset time. */
export interface WeeklyReading {
	timestamp: number;
	utilization: number;
	resetsAt: number;
}

export interface AccountWeeklyReadings {
	accountId: string;
	provider: string;
	/** Oldest first. */
	readings: WeeklyReading[];
}

export interface GetFleetSeriesOptions {
	/** Every account to read in one pass. An empty list short-circuits. */
	accountIds: string[];
	windowKey?: string;
	since?: number;
	until?: number;
	bucketMs?: number;
	/**
	 * Hard ceiling on total points returned across ALL series. Whole series are
	 * dropped (never silently thinned) once it is reached, and what was dropped
	 * is reported rather than passed off as an empty fleet.
	 */
	pointBudget?: number;
}

export interface FleetSeriesResult {
	rows: UsageSnapshotRow[];
	/** True when the point budget excluded at least one series. */
	truncated: boolean;
	/** Accounts that had data in range but ended up with no series returned. */
	omittedAccountCount: number;
	omittedSeriesCount: number;
	returnedPointCount: number;
}

/** One raw snapshot row, as fed to UsageWindowLedger.observeSnapshot by the
 * historical window-rebuild CLI (issue #252, task P1.4). */
export interface RawUsageSnapshot {
	timestampMs: number;
	utilization: number;
	resetsAtMs: number | null;
}

/**
 * Default ceiling on points in one fleet read. Sized well above a normal fleet
 * (accounts x windows x ~500 bucketed points) so it only engages on genuinely
 * pathological reads, but low enough that one request cannot materialize an
 * unbounded result set.
 */
export const DEFAULT_FLEET_POINT_BUDGET = 20_000;

export class UsageHistoryRepository extends BaseRepository<UsageSnapshotRow> {
	/**
	 * Insert one row per usage window present in `usage`. One row per successful
	 * poll (NO dedup) — the prediction fit and the chart both need a faithful,
	 * near-uniform series; collapsing flat stretches to a single row makes idle
	 * windows fall out of range queries and biases the regression. Volume is
	 * bounded by retention pruning instead.
	 *
	 * `windows` is already canonical: every provider shape — Anthropic's flat
	 * windows, its `limits[]` array, NanoGPT's 0-1 fractions, Kilo's resetless
	 * credits — has been resolved by `normalizeProviderUsageWindows` before it
	 * reaches here, including scaling, reset parsing and duplicate-key
	 * suppression. This repository stays provider-agnostic on purpose: adding a
	 * provider must never mean editing persistence.
	 */
	async recordSnapshot(
		accountId: string,
		windows: CanonicalUsageWindow[],
		now: number,
		expectedCreatedAt?: number,
	): Promise<void> {
		// Build one value tuple per window, then insert them all in a SINGLE
		// statement. A multi-row INSERT is atomic (all-or-nothing) on SQLite, so a failure can no longer leave a partial snapshot the
		// way the previous await-in-loop of per-window inserts could.
		const params: unknown[] = [];
		const count = windows.length;
		for (const window of windows) {
			params.push(
				accountId,
				now,
				window.windowKey,
				window.utilization,
				window.resetsAtMs,
				window.active ? 1 : 0,
			);
		}
		if (count === 0) return;
		const rows = Array.from({ length: count }, () => "(?, ?, ?, ?, ?, ?)").join(
			", ",
		);
		if (expectedCreatedAt === undefined) {
			await this.run(
				`INSERT INTO usage_snapshots (account_id, timestamp, window_key, utilization, resets_at, active)
				 VALUES ${rows}`,
				params,
			);
			return;
		}

		// A CTE makes the generation guard one statement. Either every canonical window is inserted for the exact
		// account row, or the SELECT produces zero rows after a same-ID replacement.
		params.push(accountId, expectedCreatedAt);
		await this.run(
			`WITH snapshot_rows (account_id, timestamp, window_key, utilization, resets_at, active) AS (
				VALUES ${rows}
			)
			INSERT INTO usage_snapshots (account_id, timestamp, window_key, utilization, resets_at, active)
			SELECT account_id, timestamp, window_key, utilization, resets_at, active
			FROM snapshot_rows
			WHERE EXISTS (
				SELECT 1 FROM accounts WHERE id = ? AND created_at = ?
			)`,
			params,
		);
	}

	/**
	 * Utilization readings of one window, oldest first: the active rows of
	 * `accountId`/`windowKey` whose resets_at lies within `clusterToleranceMs`
	 * of `resetsAt` (so a reading of the next window at the close poll is
	 * excluded), taken between `fromMs` and `toMs` inclusive.
	 */
	async getWindowReadings(
		accountId: string,
		windowKey: string,
		resetsAt: number,
		fromMs: number,
		toMs: number,
		clusterToleranceMs: number,
	): Promise<number[]> {
		const rows = await this.queryOffThread<{ utilization: number }>(
			`SELECT utilization FROM usage_snapshots
			 WHERE account_id = ? AND window_key = ?
			   AND COALESCE(active, 1) = 1
			   AND resets_at IS NOT NULL
			   AND ABS(resets_at - ?) <= ?
			   AND timestamp >= ? AND timestamp <= ?
			 ORDER BY timestamp ASC, append_order ASC`,
			[accountId, windowKey, resetsAt, clusterToleranceMs, fromMs, toMs],
			"bulk",
		);
		return rows.map((row) => Number(row.utilization));
	}

	/**
	 * Active `seven_day` readings taken after `after` and up to `until`, for
	 * every account of `providers` that has any.
	 *
	 * The member-notice pass runs this every minute, so it reads on the bulk
	 * reader: a scan on the main connection stops the event loop when the disk
	 * is busy (#991).
	 */
	async listWeeklyReadings(
		providers: readonly string[],
		after: number,
		until: number,
	): Promise<AccountWeeklyReadings[]> {
		// CROSS JOIN keeps `accounts` outermost, so each account is one range of
		// the (account_id, window_key, timestamp) index.
		const rows = await this.queryOffThread<{
			account_id: string;
			provider: string;
			timestamp: number;
			utilization: number;
			resets_at: number;
		}>(
			`SELECT s.account_id, COALESCE(a.provider, 'anthropic') AS provider,
			        s.timestamp, s.utilization, s.resets_at
			 FROM accounts a
			 CROSS JOIN usage_snapshots s ON s.account_id = a.id
			 WHERE COALESCE(a.provider, 'anthropic') IN (${providers.map(() => "?").join(", ")})
			   AND s.window_key = 'seven_day'
			   AND s.timestamp > ? AND s.timestamp <= ?
			   AND COALESCE(s.active, 1) = 1
			   AND s.resets_at IS NOT NULL
			 ORDER BY s.account_id, s.timestamp, s.append_order`,
			[...providers, after, until],
			"bulk",
		);
		const accounts: AccountWeeklyReadings[] = [];
		for (const row of rows) {
			let account = accounts.at(-1);
			if (account?.accountId !== row.account_id) {
				account = {
					accountId: row.account_id,
					provider: row.provider,
					readings: [],
				};
				accounts.push(account);
			}
			account.readings.push({
				timestamp: Number(row.timestamp),
				utilization: Number(row.utilization),
				resetsAt: Number(row.resets_at),
			});
		}
		return accounts;
	}

	/**
	 * Timestamp of the oldest retained snapshot of `accountId`/`windowKey`, or
	 * null when there is none. Retention deletes oldest first, so a window that
	 * started before this has lost readings (or began before observation).
	 */
	async getOldestSnapshotTimestamp(
		accountId: string,
		windowKey: string,
	): Promise<number | null> {
		const row = await this.getOffThread<{ oldest: number | null }>(
			`SELECT MIN(timestamp) AS oldest FROM usage_snapshots
			 WHERE account_id = ? AND window_key = ?`,
			[accountId, windowKey],
			"bulk",
		);
		return row?.oldest == null ? null : Number(row.oldest);
	}

	async getSeries(opts: GetSeriesOptions): Promise<UsageSnapshotRow[]> {
		const clauses = ["account_id = ?", "COALESCE(active, 1) = 1"];
		const whereParams: unknown[] = [opts.accountId];
		if (opts.windowKey) {
			clauses.push("window_key = ?");
			whereParams.push(opts.windowKey);
		}
		if (opts.since != null) {
			clauses.push("timestamp >= ?");
			whereParams.push(opts.since);
		}
		if (opts.until != null) {
			clauses.push("timestamp <= ?");
			whereParams.push(opts.until);
		}
		const bucketMs =
			opts.bucketMs != null && opts.bucketMs > 0
				? Math.round(opts.bucketMs)
				: null;
		// The bucket expression is computed ONCE in a subquery and grouped by
		// its alias rather than repeating `timestamp / ?` in SELECT and GROUP BY.
		// Runs on the bulk off-thread reader so multi-day range scans never stall
		// live proxy streams on the main event loop.
		const rows = bucketMs
			? await this.queryOffThread<SnapshotDbRow>(
					`SELECT account_id, bucket * ? AS timestamp, window_key,
					        AVG(utilization) AS utilization, MAX(resets_at) AS resets_at
					 FROM (
					   SELECT account_id, timestamp / ? AS bucket, window_key, utilization, resets_at
					   FROM usage_snapshots
					   WHERE ${clauses.join(" AND ")}
					 ) bucketed
					 GROUP BY account_id, window_key, bucket
					 ORDER BY timestamp ASC`,
					[bucketMs, bucketMs, ...whereParams],
					"bulk",
				)
			: await this.queryOffThread<SnapshotDbRow>(
					`SELECT account_id, timestamp, window_key, utilization, resets_at
					 FROM usage_snapshots
					 WHERE ${clauses.join(" AND ")}
					 ORDER BY timestamp ASC, append_order ASC`,
					whereParams,
					"bulk",
				);
		return rows.map((r) => ({
			accountId: r.account_id,
			timestamp: Number(r.timestamp),
			windowKey: r.window_key,
			utilization: Number(r.utilization),
			resetsAt: r.resets_at == null ? null : Number(r.resets_at),
		}));
	}

	/**
	 * Read every requested account's history in ONE set-based query.
	 *
	 * The fleet view previously issued one query per account and awaited each in
	 * turn, so a 60s dashboard refresh cost O(accounts) sequential round trips
	 * and grew with the fleet. Filtering and bucketing all accounts together
	 * bounds the database work before any row leaves the DB (#137).
	 *
	 * Whatever the budget excludes is REPORTED, never silently dropped: a
	 * budgeted response and a genuinely empty fleet must not look alike to the
	 * dashboard.
	 */
	/**
	 * Ordered raw snapshot history for one account+window key, oldest first —
	 * the plain time-ordered read that feeds the historical window-rebuild CLI
	 * (issue #252, task P1.4). Deliberately just a read: the clustering /
	 * grant-type decision logic that turns this series into windows lives in
	 * UsageWindowLedger and is reused, not duplicated, by that CLI.
	 */
	async getRawSnapshots(
		accountId: string,
		windowKey: string,
		sinceMs = 0,
	): Promise<RawUsageSnapshot[]> {
		const rows = await this.queryMain<SnapshotDbRow>(
			`SELECT account_id, timestamp, window_key, utilization, resets_at
			 FROM usage_snapshots
			 WHERE account_id = ? AND window_key = ? AND timestamp >= ?
			 ORDER BY timestamp ASC, append_order ASC`,
			[accountId, windowKey, sinceMs],
		);
		return rows.map((r) => ({
			timestampMs: Number(r.timestamp),
			utilization: Number(r.utilization),
			resetsAtMs: r.resets_at == null ? null : Number(r.resets_at),
		}));
	}

	async getFleetUsageHistory(
		opts: GetFleetSeriesOptions,
	): Promise<FleetSeriesResult> {
		const accountIds = [...new Set(opts.accountIds)];
		if (accountIds.length === 0) {
			// `IN ()` is a syntax error on both dialects, and there is nothing to
			// ask for anyway.
			return {
				rows: [],
				truncated: false,
				omittedAccountCount: 0,
				omittedSeriesCount: 0,
				returnedPointCount: 0,
			};
		}

		const bucketMs =
			opts.bucketMs != null && opts.bucketMs > 0
				? Math.round(opts.bucketMs)
				: null;
		const budget =
			opts.pointBudget != null && opts.pointBudget > 0
				? Number.isFinite(opts.pointBudget)
					? Math.floor(opts.pointBudget)
					: Number.MAX_SAFE_INTEGER
				: DEFAULT_FLEET_POINT_BUDGET;
		const requestedWindow = opts.windowKey || null;
		const accountIdsJson = JSON.stringify(accountIds);
		const params: unknown[] = [accountIdsJson];
		let nextParamIndex = 2;
		const bindParam = (value: unknown): string => {
			params.push(value);
			return `?${nextParamIndex++}`;
		};
		const requestedAccountsSql =
			"SELECT DISTINCT CAST(value AS TEXT) AS account_id FROM json_each(?1)";
		// Pin text ordering to raw UTF-8 bytes explicitly, so equal-recency
		// series select the same strict prefix whatever the default collation.
		const bytewiseCollationSql = "COLLATE BINARY";
		const filterClauses = ["COALESCE(snapshots.active, 1) = 1"];
		const requestedWindowPlaceholder = requestedWindow
			? bindParam(requestedWindow)
			: null;
		if (requestedWindowPlaceholder) {
			filterClauses.push(
				`snapshots.window_key = CAST(${requestedWindowPlaceholder} AS TEXT)`,
			);
		}
		if (opts.since != null) {
			const sincePlaceholder = bindParam(opts.since);
			filterClauses.push(
				`snapshots.timestamp >= CAST(${sincePlaceholder} AS BIGINT)`,
			);
		}
		if (opts.until != null) {
			const untilPlaceholder = bindParam(opts.until);
			filterClauses.push(
				`snapshots.timestamp <= CAST(${untilPlaceholder} AS BIGINT)`,
			);
		}
		const filteredWhere =
			filterClauses.length > 0
				? `WHERE ${filterClauses.join("\n\t\t\t\tAND ")}`
				: "";
		const bucketPlaceholder = bucketMs ? bindParam(bucketMs) : null;
		const bucketExpression = bucketPlaceholder
			? `snapshots.timestamp / CAST(${bucketPlaceholder} AS BIGINT)`
			: null;
		const seriesPointStats = bucketExpression
			? `COUNT(DISTINCT ${bucketExpression}) AS point_count, MAX(${bucketExpression}) AS last_ts`
			: "COUNT(*) AS point_count, MAX(snapshots.timestamp) AS last_ts";
		const budgetPlaceholder = bindParam(budget);
		const requestedWindowOrderSql = requestedWindowPlaceholder
			? `CASE WHEN window_key = CAST(${requestedWindowPlaceholder} AS TEXT) THEN 0 ELSE 1 END ASC,`
			: "";
		// When querying all windows over a bounded time window (`since` set,
		// no specific `windowKey`), joining directly on `snapshots.account_id`
		// steers SQLite onto `idx_usage_snapshots_acct_win_time_append_order`
		// with no `window_key` constraint, scanning every historical row for
		// each account across all months. Breaking that leading-column match
		// via `snapshots.account_id || ''` lets SQLite range-scan
		// `idx_usage_snapshots_ts` (`timestamp >= ?`) instead, cutting 24h
		// fleet queries from full multi-month history scans to the target range.
		const snapshotJoinCondition =
			!requestedWindowPlaceholder && opts.since != null
				? "requested.account_id = snapshots.account_id || ''"
				: "requested.account_id = snapshots.account_id";
		const rankingCtes = `ordered_series AS (
				SELECT account_id, window_key, point_count, last_ts,
				       ROW_NUMBER() OVER (
				         ORDER BY ${requestedWindowOrderSql}
				                  last_ts DESC,
				                  account_id ${bytewiseCollationSql} ASC,
				                  window_key ${bytewiseCollationSql} ASC
				       ) AS series_rank
				FROM series_stats
			),
			running_series AS (
				SELECT account_id, window_key, point_count, series_rank,
				       SUM(point_count) OVER (
				         ORDER BY series_rank
				         ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
				       ) AS cumulative_points
				FROM ordered_series
			),
			selected_series AS (
				SELECT account_id, window_key
				FROM running_series
				WHERE series_rank = 1
				   OR cumulative_points <= CAST(${budgetPlaceholder} AS BIGINT)
			),
			fleet_summary AS (
				SELECT
				  (SELECT COUNT(*) FROM series_stats) AS total_series_count,
				  (SELECT COUNT(DISTINCT account_id) FROM series_stats) AS total_account_count,
				  (SELECT COUNT(*) FROM selected_series) AS selected_series_count,
				  (SELECT COUNT(DISTINCT account_id) FROM selected_series) AS selected_account_count
			)`;

		// Selection happens before the final row-producing SELECT. In bucketed
		// mode, `bucketed_all AS MATERIALIZED` scans `usage_snapshots` once and
		// feeds both `series_stats` and the final budgeted output instead of
		// scanning the table twice. A JSON array keeps the bind count constant
		// as the requested fleet grows.
		const fleetSql = bucketMs
			? `WITH requested_accounts(account_id) AS (
				${requestedAccountsSql}
			),
			bucketed_all AS MATERIALIZED (
				SELECT snapshots.account_id,
				       snapshots.window_key,
				       ${bucketExpression} AS bucket,
				       AVG(snapshots.utilization) AS utilization,
				       MAX(snapshots.resets_at) AS resets_at
				FROM usage_snapshots snapshots
				JOIN requested_accounts requested
				  ON ${snapshotJoinCondition}
				${filteredWhere}
				GROUP BY snapshots.account_id, snapshots.window_key, ${bucketExpression}
			),
			series_stats AS MATERIALIZED (
				SELECT account_id,
				       window_key,
				       COUNT(*) AS point_count,
				       MAX(bucket) AS last_ts
				FROM bucketed_all
				GROUP BY account_id, window_key
			),
			${rankingCtes}
				SELECT bucketed.account_id,
				       bucketed.bucket * CAST(${bucketPlaceholder} AS BIGINT) AS timestamp,
				       bucketed.window_key,
				       bucketed.utilization,
				       bucketed.resets_at,
				       summary.total_series_count,
				       summary.total_account_count,
				       summary.selected_series_count,
				       summary.selected_account_count
				FROM bucketed_all bucketed
				JOIN selected_series selected
				  ON selected.account_id = bucketed.account_id
				 AND selected.window_key = bucketed.window_key
				CROSS JOIN fleet_summary summary
				ORDER BY bucketed.account_id ${bytewiseCollationSql} ASC,
				         bucketed.window_key ${bytewiseCollationSql} ASC,
				         timestamp ASC`
			: `WITH requested_accounts(account_id) AS (
				${requestedAccountsSql}
			),
			series_stats AS MATERIALIZED (
				SELECT snapshots.account_id, snapshots.window_key,
				       ${seriesPointStats}
				FROM usage_snapshots snapshots
				JOIN requested_accounts requested
				  ON ${snapshotJoinCondition}
				${filteredWhere}
				GROUP BY snapshots.account_id, snapshots.window_key
			),
			${rankingCtes}
				SELECT snapshots.account_id,
				       snapshots.timestamp,
				       snapshots.window_key,
				       snapshots.utilization,
				       snapshots.resets_at,
				       summary.total_series_count,
				       summary.total_account_count,
				       summary.selected_series_count,
				       summary.selected_account_count
				FROM usage_snapshots snapshots
				JOIN selected_series selected
				  ON selected.account_id = snapshots.account_id
				 AND selected.window_key = snapshots.window_key
				CROSS JOIN fleet_summary summary
				${filteredWhere}
				ORDER BY snapshots.account_id ${bytewiseCollationSql} ASC,
				         snapshots.window_key ${bytewiseCollationSql} ASC,
				         snapshots.timestamp ASC,
				         snapshots.append_order ASC`;
		const dbRows = await this.queryOffThread<FleetSnapshotDbRow>(
			fleetSql,
			params,
			"bulk",
		);
		const rows = dbRows.map((r) => ({
			accountId: r.account_id,
			timestamp: Number(r.timestamp),
			windowKey: r.window_key,
			utilization: Number(r.utilization),
			resetsAt: r.resets_at == null ? null : Number(r.resets_at),
		}));
		const summary = dbRows[0];
		const totalSeriesCount = Number(summary?.total_series_count ?? 0);
		const selectedSeriesCount = Number(summary?.selected_series_count ?? 0);
		const totalAccountCount = Number(summary?.total_account_count ?? 0);
		const selectedAccountCount = Number(summary?.selected_account_count ?? 0);

		return {
			rows,
			truncated: selectedSeriesCount < totalSeriesCount,
			omittedAccountCount: totalAccountCount - selectedAccountCount,
			omittedSeriesCount: totalSeriesCount - selectedSeriesCount,
			returnedPointCount: rows.length,
		};
	}

	/**
	 * Most recent snapshot for one window of one account, or null when the
	 * account has never recorded that window. getSeries is ORDER BY timestamp
	 * ASC (the chart and the regression both need it that way), so reading "the
	 * latest value" through it would mean fetching the whole series just to take
	 * the tail. Used as the durable fallback for providers whose usage only
	 * arrives piggybacked on real traffic — Codex has no polling endpoint, so
	 * after a restart this table is the only place its weekly percentage
	 * survives (see getCachedOrPersistedCodexUsage in the accounts handler).
	 * Claude logins read it too while their usage cache is empty.
	 *
	 * It stays on the main connection on purpose. The accounts list falls back
	 * to it when the interactive reader is busy or failing, so moving it onto
	 * that reader takes the fallback down with the reader
	 * (packages/http-api/src/handlers/__tests__/off-thread-reads.test.ts;
	 * tried and closed in #903).
	 */
	async getLatestSnapshot(
		accountId: string,
		windowKey: string,
	): Promise<UsageSnapshotRow | null> {
		const rows = await this.queryMain<SnapshotDbRow>(
			`SELECT account_id, timestamp, window_key, utilization, resets_at, active
			 FROM usage_snapshots
			 WHERE account_id = ? AND window_key = ?
			 ORDER BY timestamp DESC, append_order DESC
			 LIMIT 1`,
			[accountId, windowKey],
		);
		const row = rows[0];
		if (!row || (row.active != null && Number(row.active) === 0)) return null;
		return {
			accountId: row.account_id,
			timestamp: Number(row.timestamp),
			windowKey: row.window_key,
			utilization: Number(row.utilization),
			resetsAt: row.resets_at == null ? null : Number(row.resets_at),
		};
	}

	async deleteOlderThan(
		cutoffTs: number,
		pacer?: CleanupPacer,
	): Promise<number> {
		// Batched like RequestRepository.deleteOlderThan/deletePayloadsOlderThan —
		// an unbounded DELETE here can run too long once the
		// table is large, which previously caused retention cleanup to fail
		// forever and let usage_snapshots grow unbounded (#384).
		//
		// usage_snapshots' natural key (account_id, timestamp, window_key) isn't
		// unique. Selecting that key with LIMIT would bound distinct values, not
		// rows: duplicates could make one nominal batch delete unbounded rows.
		// append_order is the durable database-generated surrogate key, so it
		// bounds the physical delete without relying on SQLite rowid storage
		// locations. The timestamp index makes the inner selection efficient.
		// Batch size is configurable via HOV_ROUTER_DB_CLEANUP_BATCH_SIZE
		// (default 200) — lower it if rows are large and batches are timing
		// out (#412).
		const BATCH_SIZE = getCleanupBatchSize();
		const appendOrderSql = `DELETE FROM usage_snapshots WHERE append_order IN (
			SELECT append_order FROM usage_snapshots WHERE timestamp < ? LIMIT ?
		)`;
		return deleteInBatches(
			"usage_snapshots",
			BATCH_SIZE,
			() => this.runWithChanges(appendOrderSql, [cutoffTs, BATCH_SIZE]),
			pacer,
		);
	}
}
