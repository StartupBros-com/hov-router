import { randomUUID } from "node:crypto";
import { BaseRepository } from "./base.repository";

export const USAGE_WINDOW_GRANT_TYPES = [
	"natural",
	"early_reset",
	"first_observed",
] as const;

export type UsageWindowGrantType = (typeof USAGE_WINDOW_GRANT_TYPES)[number];

const GRANT_TYPE_SET: ReadonlySet<string> = new Set(USAGE_WINDOW_GRANT_TYPES);

/** The weekly window the value ledger tracks (usage-window-ledger.ts). */
const WEEKLY_WINDOW_KEY = "seven_day";

export interface UsageWindow {
	id: string;
	accountId: string;
	windowKey: string;
	startedAt: number;
	resetsAt: number;
	closedAt: number | null;
	grantType: UsageWindowGrantType;
	peakUtilization: number;
	first100At: number | null;
	valueUsd: number | null;
	inputTokens: number | null;
	cacheReadInputTokens: number | null;
	cacheCreationInputTokens: number | null;
	outputTokens: number | null;
	requestCount: number | null;
	modelBreakdown: Record<string, unknown> | null;
	unpricedTokens: number | null;
	projectionVersion: string | null;
	/** Limit points the window consumed across its limit cycles; null = unknown. */
	pointsUsed: number | null;
	/** Times the provider zeroed the counter inside the window; null = unknown. */
	counterResets: number | null;
}

export interface OpenWindowInput {
	accountId: string;
	windowKey: string;
	startedAt: number;
	resetsAt: number;
	grantType: UsageWindowGrantType;
}

export interface CloseWindowAggregates {
	valueUsd: number | null;
	inputTokens: number | null;
	cacheReadInputTokens: number | null;
	cacheCreationInputTokens: number | null;
	outputTokens: number | null;
	requestCount: number | null;
	modelBreakdown: Record<string, unknown> | null;
	unpricedTokens: number | null;
	projectionVersion: string | null;
}

/** The fields a re-valuation rewrites on an already-closed window. */
export interface RevalueWindowInput {
	valueUsd: number | null;
	modelBreakdown: Record<string, unknown>;
	unpricedTokens: number | null;
	projectionVersion: string;
}

export interface StaleClosedWindows {
	windows: UsageWindow[];
	/** Matching rows whose stored data cannot be read (e.g. invalid
	 * model_breakdown JSON), reported instead of failing the whole listing. */
	unreadable: Array<{ id: string; reason: string }>;
}

export interface WindowLimitCycles {
	pointsUsed: number;
	counterResets: number;
}

export interface CloseWindowInput extends CloseWindowAggregates {
	closedAt: number;
	pointsUsed: number | null;
	counterResets: number | null;
}

/** A weekly window the ledger opened as an early reset, with its predecessor. */
export interface EarlyResetCandidate {
	accountId: string;
	provider: string;
	startedAt: number;
	/** When the account's previous window closed: the poll that saw the
	 * rollover. Null when the early row has no predecessor. */
	previousClosedAt: number | null;
	previousStartedAt: number | null;
}

export interface ListWindowsOptions {
	accountId?: string;
	windowKey?: string;
	sinceMs?: number;
	/** Bounded read projections may select only settled rows. */
	closedOnly?: boolean;
	limit?: number;
	startedAtOrAfter?: number;
}

interface UsageWindowRow {
	id: string;
	account_id: string;
	window_key: string;
	started_at: number;
	resets_at: number;
	closed_at: number | null;
	grant_type: string;
	peak_utilization: number;
	first_100_at: number | null;
	value_usd: number | null;
	input_tokens: number | null;
	cache_read_input_tokens: number | null;
	cache_creation_input_tokens: number | null;
	output_tokens: number | null;
	request_count: number | null;
	model_breakdown: string | null;
	unpriced_tokens: number | null;
	projection_version: string | null;
	points_used: number | null;
	counter_resets: number | null;
}

const WINDOW_COLUMNS = `
	id, account_id, window_key, started_at, resets_at, closed_at, grant_type,
	peak_utilization, first_100_at, value_usd, input_tokens,
	cache_read_input_tokens, cache_creation_input_tokens, output_tokens,
	request_count, model_breakdown, unpriced_tokens, projection_version,
	points_used, counter_resets`;

export class UsageWindowDataIntegrityError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "UsageWindowDataIntegrityError";
	}
}

function requireNonEmpty(value: string, field: string): string {
	if (typeof value !== "string" || value.length === 0) {
		throw new TypeError(`${field} must be a non-empty string`);
	}
	return value;
}

function requireTimestamp(value: number, field: string): number {
	if (!Number.isSafeInteger(value) || value < 0) {
		throw new TypeError(`${field} must be a non-negative safe integer`);
	}
	return value;
}

function requireGrantType(value: UsageWindowGrantType): UsageWindowGrantType {
	if (!GRANT_TYPE_SET.has(value)) {
		throw new TypeError(`Unsupported grant type: ${value}`);
	}
	return value;
}

function parseModelBreakdown(
	value: string | null,
): Record<string, unknown> | null {
	if (value == null) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(value);
	} catch {
		throw new UsageWindowDataIntegrityError(
			"usage window model_breakdown contains invalid JSON",
		);
	}
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new UsageWindowDataIntegrityError(
			"usage window model_breakdown must be a JSON object",
		);
	}
	return parsed as Record<string, unknown>;
}

function toUsageWindow(row: UsageWindowRow): UsageWindow {
	if (!GRANT_TYPE_SET.has(row.grant_type)) {
		throw new UsageWindowDataIntegrityError(
			`usage window ${row.id} has invalid grant_type: ${row.grant_type}`,
		);
	}
	return {
		id: row.id,
		accountId: row.account_id,
		windowKey: row.window_key,
		startedAt: Number(row.started_at),
		resetsAt: Number(row.resets_at),
		closedAt: row.closed_at == null ? null : Number(row.closed_at),
		grantType: row.grant_type as UsageWindowGrantType,
		peakUtilization: Number(row.peak_utilization),
		first100At: row.first_100_at == null ? null : Number(row.first_100_at),
		valueUsd: row.value_usd == null ? null : Number(row.value_usd),
		inputTokens: row.input_tokens == null ? null : Number(row.input_tokens),
		cacheReadInputTokens:
			row.cache_read_input_tokens == null
				? null
				: Number(row.cache_read_input_tokens),
		cacheCreationInputTokens:
			row.cache_creation_input_tokens == null
				? null
				: Number(row.cache_creation_input_tokens),
		outputTokens: row.output_tokens == null ? null : Number(row.output_tokens),
		requestCount: row.request_count == null ? null : Number(row.request_count),
		modelBreakdown: parseModelBreakdown(row.model_breakdown),
		unpricedTokens:
			row.unpriced_tokens == null ? null : Number(row.unpriced_tokens),
		projectionVersion: row.projection_version,
		pointsUsed: row.points_used == null ? null : Number(row.points_used),
		counterResets:
			row.counter_resets == null ? null : Number(row.counter_resets),
	};
}

/**
 * One row per derived provider usage window (e.g. one five_hour cycle),
 * settled with its final value/aggregates once the window rolls over.
 * Backs the Window Value Ledger feature (issue #252). See usage-history
 * repository for the sibling raw-utilization time series this is derived
 * from.
 */
export class UsageWindowsRepository extends BaseRepository<UsageWindow> {
	async getOpenWindow(
		accountId: string,
		windowKey: string,
	): Promise<UsageWindow | null> {
		requireNonEmpty(accountId, "accountId");
		requireNonEmpty(windowKey, "windowKey");
		const row = await this.getMain<UsageWindowRow>(
			`SELECT ${WINDOW_COLUMNS} FROM usage_windows
			 WHERE account_id = ? AND window_key = ? AND closed_at IS NULL
			 ORDER BY resets_at DESC LIMIT 1`,
			[accountId, windowKey],
		);
		return row ? toUsageWindow(row) : null;
	}

	/**
	 * Opens a usage window, or returns the existing one if a row already
	 * exists on the (account_id, window_key, resets_at) unique key — the
	 * idempotent backfill anchor. Mirrors DeviceSetupJobRepository's
	 * createOrGet: INSERT ... ON CONFLICT DO NOTHING, then fetch by the
	 * natural key so a losing insert (its generated id discarded) still
	 * returns the surviving row.
	 */
	async openWindow(input: OpenWindowInput): Promise<UsageWindow>;
	async openWindow(
		input: OpenWindowInput,
		expectedCreatedAt: number,
	): Promise<UsageWindow | null>;
	async openWindow(
		input: OpenWindowInput,
		expectedCreatedAt?: number,
	): Promise<UsageWindow | null> {
		const accountId = requireNonEmpty(input.accountId, "accountId");
		const windowKey = requireNonEmpty(input.windowKey, "windowKey");
		const startedAt = requireTimestamp(input.startedAt, "startedAt");
		const resetsAt = requireTimestamp(input.resetsAt, "resetsAt");
		const grantType = requireGrantType(input.grantType);
		const id = randomUUID();
		if (expectedCreatedAt === undefined) {
			await this.run(
				`INSERT INTO usage_windows (
					id, account_id, window_key, started_at, resets_at, closed_at,
					grant_type, peak_utilization
				 ) VALUES (?, ?, ?, ?, ?, NULL, ?, 0)
				 ON CONFLICT (account_id, window_key, resets_at) DO NOTHING`,
				[id, accountId, windowKey, startedAt, resetsAt, grantType],
			);
			const row = await this.getMain<UsageWindowRow>(
				`SELECT ${WINDOW_COLUMNS} FROM usage_windows
				 WHERE account_id = ? AND window_key = ? AND resets_at = ?`,
				[accountId, windowKey, resetsAt],
			);
			if (!row) throw new Error("Failed to open or load usage window");
			return toUsageWindow(row);
		}

		await this.run(
			`INSERT INTO usage_windows (
				id, account_id, window_key, started_at, resets_at, closed_at,
				grant_type, peak_utilization
			 ) SELECT ?, ?, ?, ?, ?, NULL, ?, 0
			 WHERE EXISTS (
				SELECT 1 FROM accounts WHERE id = ? AND created_at = ?
			 ) ON CONFLICT (account_id, window_key, resets_at) DO NOTHING`,
			[
				id,
				accountId,
				windowKey,
				startedAt,
				resetsAt,
				grantType,
				accountId,
				expectedCreatedAt,
			],
		);
		const row = await this.getMain<UsageWindowRow>(
			`SELECT ${WINDOW_COLUMNS} FROM usage_windows
			 WHERE account_id = ? AND window_key = ? AND resets_at = ?
			   AND EXISTS (
					SELECT 1 FROM accounts WHERE id = ? AND created_at = ?
			   )`,
			[accountId, windowKey, resetsAt, accountId, expectedCreatedAt],
		);
		return row ? toUsageWindow(row) : null;
	}

	/**
	 * Raises peak_utilization if `utilization` is higher, and sets
	 * first_100_at exactly once, the first time utilization reaches 100.
	 * Both are computed inside a single UPDATE so concurrent pollers can't
	 * race a read-then-write.
	 */
	async recordUtilization(
		id: string,
		utilization: number,
		timestampMs: number,
		expectedCreatedAt?: number,
	): Promise<void> {
		requireNonEmpty(id, "id");
		if (!Number.isFinite(utilization)) {
			throw new TypeError("utilization must be a finite number");
		}
		requireTimestamp(timestampMs, "timestampMs");
		const generationClause =
			expectedCreatedAt === undefined
				? ""
				: ` AND EXISTS (
					SELECT 1 FROM accounts
					WHERE id = usage_windows.account_id AND created_at = ?
				)`;
		await this.run(
			`UPDATE usage_windows
			 SET peak_utilization = CASE WHEN ? > peak_utilization THEN ? ELSE peak_utilization END,
			     first_100_at = CASE WHEN first_100_at IS NULL AND ? >= 100 THEN ? ELSE first_100_at END
			 WHERE id = ?${generationClause}`,
			[
				utilization,
				utilization,
				utilization,
				timestampMs,
				id,
				...(expectedCreatedAt === undefined ? [] : [expectedCreatedAt]),
			],
		);
	}

	/**
	 * Closes a window and records its final aggregates. Guarded by
	 * `closed_at IS NULL` so a repeated close (e.g. a retried poll) can't
	 * silently overwrite an already-settled row with stale aggregates.
	 * Returns false (no-op) if the window was already closed.
	 */
	async closeWindow(
		id: string,
		input: CloseWindowInput,
		expectedCreatedAt?: number,
	): Promise<boolean> {
		requireNonEmpty(id, "id");
		const closedAt = requireTimestamp(input.closedAt, "closedAt");
		const modelBreakdownJson =
			input.modelBreakdown == null
				? null
				: JSON.stringify(input.modelBreakdown);
		const generationClause =
			expectedCreatedAt === undefined
				? ""
				: ` AND EXISTS (
					SELECT 1 FROM accounts
					WHERE id = usage_windows.account_id AND created_at = ?
				)`;
		const changes = await this.runWithChanges(
			`UPDATE usage_windows
			 SET closed_at = ?, value_usd = ?, input_tokens = ?,
			     cache_read_input_tokens = ?, cache_creation_input_tokens = ?,
			     output_tokens = ?, request_count = ?, model_breakdown = ?,
			     unpriced_tokens = ?, projection_version = ?,
			     points_used = ?, counter_resets = ?
			 WHERE id = ? AND closed_at IS NULL${generationClause}`,
			[
				closedAt,
				input.valueUsd,
				input.inputTokens,
				input.cacheReadInputTokens,
				input.cacheCreationInputTokens,
				input.outputTokens,
				input.requestCount,
				modelBreakdownJson,
				input.unpricedTokens,
				input.projectionVersion,
				input.pointsUsed,
				input.counterResets,
				id,
				...(expectedCreatedAt === undefined ? [] : [expectedCreatedAt]),
			],
		);
		return changes === 1;
	}

	/**
	 * Records the limit cycles of a CLOSED window that has none yet. Never
	 * overwrites a recorded value and never touches an open window. Returns
	 * whether a row changed.
	 */
	async recordLimitCycles(
		id: string,
		input: WindowLimitCycles,
	): Promise<boolean> {
		requireNonEmpty(id, "id");
		if (!Number.isFinite(input.pointsUsed) || input.pointsUsed < 0) {
			throw new TypeError("pointsUsed must be a non-negative finite number");
		}
		if (!Number.isSafeInteger(input.counterResets) || input.counterResets < 0) {
			throw new TypeError("counterResets must be a non-negative integer");
		}
		const changes = await this.runWithChanges(
			`UPDATE usage_windows
			 SET points_used = ?, counter_resets = ?
			 WHERE id = ? AND closed_at IS NOT NULL AND points_used IS NULL`,
			[input.pointsUsed, input.counterResets, id],
		);
		return changes === 1;
	}

	/**
	 * Closed windows with no recorded limit cycles whose readings are still
	 * fully retained: a window that began before its account's oldest snapshot
	 * for that key has incomplete readings and stays NULL. Rows failing
	 * integrity checks are reported in `unreadable`, not thrown.
	 */
	async listClosedWindowsMissingLimitCycles(): Promise<StaleClosedWindows> {
		const rows = await this.queryOffThread<UsageWindowRow>(
			`SELECT ${WINDOW_COLUMNS} FROM usage_windows
			 WHERE closed_at IS NOT NULL
			   AND points_used IS NULL
			   AND started_at >= (
					SELECT MIN(s.timestamp) FROM usage_snapshots s
					WHERE s.account_id = usage_windows.account_id
					  AND s.window_key = usage_windows.window_key
			   )
			 ORDER BY resets_at ASC`,
			[],
			"bulk",
		);
		const listing: StaleClosedWindows = { windows: [], unreadable: [] };
		for (const row of rows) {
			try {
				listing.windows.push(toUsageWindow(row));
			} catch (error) {
				if (!(error instanceof UsageWindowDataIntegrityError)) throw error;
				listing.unreadable.push({ id: row.id, reason: error.message });
			}
		}
		return listing;
	}

	/**
	 * Closed windows carrying a model_breakdown whose projection_version is
	 * not `projectionVersion` (NULL counts as different), or that still hold
	 * unpriced tokens. Feeds the ledger's startup re-valuation after a
	 * list-price correction or a price that arrived after the close. A row that fails
	 * integrity checks is returned in `unreadable` rather than thrown, so one
	 * corrupt row cannot block re-valuation of every other window.
	 */
	async listClosedWindowsNotAtProjectionVersion(
		projectionVersion: string,
	): Promise<StaleClosedWindows> {
		requireNonEmpty(projectionVersion, "projectionVersion");
		const rows = await this.queryOffThread<UsageWindowRow>(
			`SELECT ${WINDOW_COLUMNS} FROM usage_windows
			 WHERE closed_at IS NOT NULL
			   AND model_breakdown IS NOT NULL
			   AND (projection_version IS DISTINCT FROM ? OR unpriced_tokens > 0)
			 ORDER BY resets_at ASC`,
			[projectionVersion],
			"bulk",
		);
		const listing: StaleClosedWindows = { windows: [], unreadable: [] };
		for (const row of rows) {
			try {
				listing.windows.push(toUsageWindow(row));
			} catch (error) {
				if (!(error instanceof UsageWindowDataIntegrityError)) throw error;
				listing.unreadable.push({ id: row.id, reason: error.message });
			}
		}
		return listing;
	}

	/**
	 * Rewrites the valuation of one CLOSED window, only while its stored
	 * projection_version and model_breakdown still equal `expected` (what the
	 * caller read; null matches a NULL column). Returns false when the guard
	 * or the closed check fails, so a concurrent re-stamp or re-aggregation,
	 * which can keep the version, is never overwritten.
	 */
	async revalueClosedWindow(
		id: string,
		input: RevalueWindowInput,
		expected: Pick<UsageWindow, "projectionVersion" | "modelBreakdown">,
	): Promise<boolean> {
		requireNonEmpty(id, "id");
		const changes = await this.runWithChanges(
			`UPDATE usage_windows
			 SET value_usd = ?, model_breakdown = ?, unpriced_tokens = ?,
			     projection_version = ?
			 WHERE id = ? AND closed_at IS NOT NULL
			   AND projection_version IS NOT DISTINCT FROM ?
			   AND model_breakdown IS NOT DISTINCT FROM ?`,
			[
				input.valueUsd,
				JSON.stringify(input.modelBreakdown),
				input.unpricedTokens,
				input.projectionVersion,
				id,
				expected.projectionVersion,
				expected.modelBreakdown === null
					? null
					: JSON.stringify(expected.modelBreakdown),
			],
		);
		return changes === 1;
	}

	/** CAS includes totals and breakdown: two scans can share a pricing version. */
	async reaggregateClosedWindow(
		id: string,
		input: CloseWindowAggregates,
		expected: UsageWindow,
	): Promise<boolean> {
		const changes = await this.runWithChanges(
			`UPDATE usage_windows SET value_usd=?,input_tokens=?,cache_read_input_tokens=?,cache_creation_input_tokens=?,output_tokens=?,request_count=?,model_breakdown=?,unpriced_tokens=?,projection_version=?
 WHERE id=? AND closed_at=? AND projection_version IS NOT DISTINCT FROM ?
 AND input_tokens IS NOT DISTINCT FROM ? AND cache_read_input_tokens IS NOT DISTINCT FROM ? AND cache_creation_input_tokens IS NOT DISTINCT FROM ? AND output_tokens IS NOT DISTINCT FROM ? AND request_count IS NOT DISTINCT FROM ? AND model_breakdown IS NOT DISTINCT FROM ?`,
			[
				input.valueUsd,
				input.inputTokens,
				input.cacheReadInputTokens,
				input.cacheCreationInputTokens,
				input.outputTokens,
				input.requestCount,
				JSON.stringify(input.modelBreakdown),
				input.unpricedTokens,
				input.projectionVersion,
				id,
				expected.closedAt,
				expected.projectionVersion,
				expected.inputTokens,
				expected.cacheReadInputTokens,
				expected.cacheCreationInputTokens,
				expected.outputTokens,
				expected.requestCount,
				expected.modelBreakdown === null
					? null
					: JSON.stringify(expected.modelBreakdown),
			],
		);
		return changes === 1;
	}

	async pendingExternalRevision(id: string): Promise<string | null> {
		return (
			(
				await this.getMain<{ revision: string }>(
					"SELECT revision FROM external_usage_pending_windows WHERE window_id=?",
					[id],
				)
			)?.revision ?? null
		);
	}
	async clearPendingExternal(id: string, revision: string): Promise<void> {
		await this.run(
			"DELETE FROM external_usage_pending_windows WHERE window_id=? AND revision=?",
			[id, revision],
		);
	}

	/**
	 * Weekly `early_reset` rows started at or after `startedAtOrAfter`, each
	 * joined to its account's provider and to the account's previous row in
	 * the same window. The bound on `started_at` stands in for an index.
	 *
	 * The member-notice pass runs this every minute. It reads on the bulk
	 * reader: on the main connection its uncached pages stopped the event
	 * loop for up to 6.6 s on a busy disk (#991).
	 */
	async listEarlyResetCandidates(
		startedAtOrAfter: number,
	): Promise<EarlyResetCandidate[]> {
		const previous = (column: string) =>
			`(SELECT p.${column} FROM usage_windows p
			  WHERE p.account_id = w.account_id AND p.window_key = w.window_key
			    AND p.started_at < w.started_at
			  ORDER BY p.started_at DESC LIMIT 1)`;
		const rows = await this.queryOffThread<Record<string, unknown>>(
			`SELECT w.account_id, COALESCE(a.provider, 'anthropic') AS provider,
			        w.started_at,
			        ${previous("closed_at")} AS previous_closed_at,
			        ${previous("started_at")} AS previous_started_at
			 FROM usage_windows w
			 JOIN accounts a ON a.id = w.account_id
			 WHERE w.grant_type = 'early_reset' AND w.window_key = ?
			   AND w.started_at >= ?
			 ORDER BY w.started_at, w.account_id`,
			[
				WEEKLY_WINDOW_KEY,
				requireTimestamp(startedAtOrAfter, "startedAtOrAfter"),
			],
			"bulk",
		);
		const numOrNull = (value: unknown) =>
			value == null ? null : Number(value);
		return rows.map((row) => ({
			accountId: String(row.account_id),
			provider: String(row.provider),
			startedAt: Number(row.started_at),
			previousClosedAt: numOrNull(row.previous_closed_at),
			previousStartedAt: numOrNull(row.previous_started_at),
		}));
	}

	async listCodexResetObservationAccounts(): Promise<
		Array<{
			id: string;
			name: string;
			custom_endpoint: string | null;
			created_at: number;
		}>
	> {
		return this.queryOffThread(
			`SELECT id, name, custom_endpoint, created_at FROM accounts
			 WHERE provider = 'codex' ORDER BY id`,
			[],
			"bulk",
		);
	}

	/** Point lookups on the ledger's close and anchor indexes. Never use the
	 * successor's backdated start as the time the rollover was observed. */
	async readWeeklyRolloverEvidence(
		pairs: readonly {
			accountId: string;
			createdAt: number;
			identity: string;
			aliases: readonly string[];
			at: number;
			previousAt: number;
			previousReset: number;
			nextReset: number;
		}[],
		now: number,
		anchorTolerance: number,
	): Promise<
		Array<{
			index: number;
			grantType: "early_reset" | "natural";
			redemption: boolean;
		}>
	> {
		if (!pairs.length) return [];
		const rows = await this.queryOffThread<{
			idx: number;
			grant_type: "early_reset" | "natural";
			redemption: number;
		}>(
			`WITH pairs AS (
			   SELECT key AS idx, value ->> 'accountId' AS account_id,
			          value ->> 'createdAt' AS created_at,
			          value ->> 'identity' AS identity, value -> 'aliases' AS aliases,
			          value ->> 'at' AS at, value ->> 'previousAt' AS previous_at,
			          value ->> 'previousReset' AS previous_reset,
			          value ->> 'nextReset' AS next_reset
			   FROM json_each(?1)
			 )
			 SELECT q.idx, n.grant_type,
			        CASE WHEN n.grant_type = 'early_reset' THEN (
			          EXISTS (
			            SELECT 1 FROM codex_reset_redemptions r
			            LEFT JOIN codex_reset_credit_state s ON s.account_id = r.account_id
			            WHERE r.state <> 'refused'
			              AND (r.requested_at BETWEEN p.started_at AND q.at
			                   OR r.attempted_at BETWEEN p.started_at AND q.at)
			              AND (r.chatgpt_account_hash = q.identity OR (
			                r.chatgpt_account_hash IS NULL
			                AND (s.baseline_at IS NULL OR r.requested_at >= s.baseline_at)
			                AND (s.chatgpt_account_hash = q.identity OR (
			                  s.chatgpt_account_hash IS NULL AND r.account_id IN (SELECT value FROM json_each(q.aliases))
			                ))
			              ))
			          ) OR EXISTS (
			            SELECT 1 FROM codex_reset_credits c
			            LEFT JOIN codex_reset_credit_state s ON s.account_id = c.account_id
			            WHERE c.vanish_reason IN ('redeemed_elsewhere', 'redeemed_by_router')
			              AND c.vanished_at BETWEEN p.started_at AND ?2
			              AND c.last_seen_at <= q.at
			              -- Vanished rows survive re-login; require evidence from this login's baseline.
			              AND (s.baseline_at IS NULL OR c.last_seen_at >= s.baseline_at)
			              AND (s.chatgpt_account_hash = q.identity OR (
			                s.chatgpt_account_hash IS NULL AND c.account_id IN (SELECT value FROM json_each(q.aliases))
			              ))
			          )
			        ) ELSE 0 END AS redemption
			 FROM pairs q
			 JOIN accounts a ON a.id = q.account_id AND a.created_at = q.created_at AND a.provider = 'codex'
			 JOIN usage_windows p ON p.account_id = q.account_id AND p.window_key = 'seven_day'
			  AND p.closed_at = q.at AND p.started_at <= q.previous_at
			  AND p.resets_at BETWEEN q.previous_reset - ?3 AND q.previous_reset + ?3
			 JOIN usage_windows n ON n.account_id = q.account_id AND n.window_key = p.window_key
			  AND n.resets_at = q.next_reset AND n.started_at > p.started_at AND n.started_at <= q.at
			 WHERE n.grant_type IN ('natural', 'early_reset')`,
			[JSON.stringify(pairs), now, anchorTolerance],
			"bulk",
		);
		return rows.map((row) => ({
			index: row.idx,
			grantType: row.grant_type,
			redemption: row.redemption !== 0,
		}));
	}

	async listWindows(options: ListWindowsOptions = {}): Promise<UsageWindow[]> {
		const clauses: string[] = [];
		const params: unknown[] = [];
		if (
			options.limit != null &&
			(!Number.isSafeInteger(options.limit) ||
				options.limit < 1 ||
				options.limit > 200)
		) {
			throw new TypeError("limit must be an integer between 1 and 200");
		}
		if (options.closedOnly) clauses.push("closed_at IS NOT NULL");
		if (options.startedAtOrAfter != null) {
			clauses.push("started_at >= ?");
			params.push(
				requireTimestamp(options.startedAtOrAfter, "startedAtOrAfter"),
			);
		}
		if (options.accountId != null) {
			clauses.push("account_id = ?");
			params.push(options.accountId);
		}
		if (options.windowKey != null) {
			clauses.push("window_key = ?");
			params.push(options.windowKey);
		}
		if (options.sinceMs != null) {
			clauses.push("resets_at >= ?");
			params.push(options.sinceMs);
		}
		const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
		// On the interactive reader, not the bulk one: the usage-window page and
		// the public value feed list windows here, and the bulk lane carries the
		// ledger's long token aggregates. Under disk pressure this read took up to
		// 2.3 s on the main thread in steady state (#1013). Its slow-SQL line is
		// cut before FROM, so it shares one fingerprint with five other reads; kind
		// `all` and a time well after startup mark it.
		const rows = await this.queryOffThread<UsageWindowRow>(
			`SELECT ${WINDOW_COLUMNS} FROM usage_windows
			 ${where}
			 ORDER BY resets_at DESC${options.limit == null ? "" : " LIMIT ?"}`,
			options.limit == null ? params : [...params, options.limit],
			"interactive",
		);
		return rows.map(toUsageWindow);
	}
}
