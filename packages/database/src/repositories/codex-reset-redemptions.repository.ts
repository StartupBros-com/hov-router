import { BaseRepository } from "./base.repository";

/** Mirrors `CodexResetRedemptionState` in @hov-router/types. */
export type CodexResetRedemptionRowState =
	| "pending"
	| "unknown"
	| "retryable"
	| "done"
	| "refused"
	| "abandoned";

/** States that hold the account's single open slot. */
export const OPEN_REDEMPTION_STATES = [
	"pending",
	"unknown",
	"retryable",
] as const;

export interface CodexResetRedemptionRow {
	requestId: string;
	accountId: string;
	creditId: string | null;
	/** The ChatGPT account the request was confirmed for, hashed; null when the token named none. */
	chatgptAccountHash: string | null;
	state: CodexResetRedemptionRowState;
	code: string | null;
	windowsReset: number | null;
	httpStatus: number | null;
	availableBefore: number | null;
	availableAfter: number | null;
	requestedAt: number;
	/** When the latest attempt was claimed; the 60-second rule reads this. */
	attemptedAt: number;
	completedAt: number | null;
	attempts: number;
	/** `auto` when the account's automatic-use switch opened the request. */
	origin: "manual" | "auto";
	/**
	 * When a usage poll fetched after the latest attempt first showed the
	 * weekly window below its limit; null until then.
	 */
	capacitySeenAt: number | null;
}

/**
 * `created`: this call opened the row. `exists`: the row was already there
 * for the same account and credit. `conflict`: the request id names a
 * different account or credit. `lost`: the account already had another open
 * request; `row` is that open row, or null if it closed in between.
 * `guarded`: an automatic request found an earlier request on the account,
 * or on another account signed in to the same ChatGPT account, that is
 * still open or that no later poll has shown room after.
 */
export type InsertPendingResult =
	| { result: "created" | "exists"; row: CodexResetRedemptionRow }
	| { result: "conflict"; row: CodexResetRedemptionRow }
	| { result: "lost"; row: CodexResetRedemptionRow | null }
	| { result: "guarded"; row: null };

type Raw = Record<string, unknown>;

function numOrNull(value: unknown): number | null {
	return value == null ? null : Number(value);
}

function toRow(row: Raw): CodexResetRedemptionRow {
	const text = (v: unknown) => (v == null ? null : String(v));
	return {
		requestId: String(row.request_id),
		accountId: String(row.account_id),
		creditId: text(row.credit_id),
		chatgptAccountHash: text(row.chatgpt_account_hash),
		state: String(row.state) as CodexResetRedemptionRowState,
		code: text(row.code),
		windowsReset: numOrNull(row.windows_reset),
		httpStatus: numOrNull(row.http_status),
		availableBefore: numOrNull(row.available_before),
		availableAfter: numOrNull(row.available_after),
		requestedAt: Number(row.requested_at),
		attemptedAt: Number(row.attempted_at),
		completedAt: numOrNull(row.completed_at),
		attempts: Number(row.attempts),
		origin: row.origin === "auto" ? "auto" : "manual",
		capacitySeenAt: numOrNull(row.capacity_seen_at),
	};
}

const OPEN_STATES_SQL = "('pending', 'unknown', 'retryable')";

/**
 * Rows that may hold an automatic request by router account `accountId`
 * whose token names ChatGPT login `hash`: a row made on that login, from any
 * router account, and the account's own rows that name no login. While the
 * token names none, every row of the account holds it, since its login is
 * unknown. A row made on another login does not: that redemption says
 * nothing about this login's window. Binds: hash, accountId, hash.
 */
const SAME_LOGIN_SQL = `((chatgpt_account_hash IS NOT NULL AND chatgpt_account_hash = ?)
	OR (account_id = ? AND (chatgpt_account_hash IS NULL OR ? IS NULL)))`;

/**
 * Same-login rows that keep an automatic request from opening or resending
 * on a full reading fetched at `observedAt`: one still open, one with no
 * room seen since, or one attempted or shown room at or after that fetch, so
 * the full reading may predate a reset that already landed (#1114).
 * Binds: observedAt, observedAt.
 */
const HOLDS_AUTOMATIC_SQL = `(state IN ${OPEN_STATES_SQL} OR capacity_seen_at IS NULL
	OR capacity_seen_at >= ? OR attempted_at >= ?)`;

/**
 * One row per redemption request id (KTD8). Every state change is
 * conditional on the stored state and attempt time, so two processes can
 * never both move one row.
 */
export class CodexResetRedemptionsRepository extends BaseRepository<never> {
	async findByRequestId(
		requestId: string,
	): Promise<CodexResetRedemptionRow | null> {
		const row = await this.getMain<Raw>(
			`SELECT * FROM codex_reset_redemptions WHERE request_id = ?`,
			[requestId],
		);
		return row ? toRow(row) : null;
	}

	async findOpenForAccount(
		accountId: string,
	): Promise<CodexResetRedemptionRow | null> {
		const row = await this.getMain<Raw>(
			`SELECT * FROM codex_reset_redemptions
			 WHERE account_id = ? AND state IN ${OPEN_STATES_SQL}`,
			[accountId],
		);
		return row ? toRow(row) : null;
	}

	/**
	 * Open a `pending` row. The insert ignores every conflict: the primary
	 * key (same request id) and the partial unique index (another open row on
	 * the account). The affected-row count picks the winner.
	 *
	 * An `automatic` insert also refuses, in the same statement, while any
	 * request on the account or its ChatGPT account is open, has no later
	 * poll showing room (`capacity_seen_at`), or was attempted or shown room
	 * at or after `observedAt`, when the triggering full reading was fetched.
	 * A poll read before a reset landed can still show the window full; this
	 * keeps that stale read from spending a second reset.
	 */
	async insertPending(input: {
		requestId: string;
		accountId: string;
		creditId: string | null;
		chatgptAccountHash: string | null;
		availableBefore: number | null;
		at: number;
		automatic?: boolean;
		/** Automatic only: when the full reading behind it was fetched. */
		observedAt?: number;
		/** Recheck the poll's authorization and any intervening room reading at insert. */
		expectedWaitForRefill?: boolean;
		expectedOnDemand?: boolean;
	}): Promise<InsertPendingResult> {
		const observedAt = input.observedAt;
		const waitMode =
			input.expectedWaitForRefill === undefined
				? null
				: Number(input.expectedWaitForRefill);
		if (input.automatic && observedAt === undefined) {
			throw new Error(
				"An automatic redemption needs the fetch time of the full reading behind it",
			);
		}
		const values = [
			input.requestId,
			input.accountId,
			input.creditId,
			input.chatgptAccountHash,
			input.availableBefore,
			input.at,
			input.at,
		];
		const changes = input.automatic
			? await this.runWithChanges(
					`INSERT INTO codex_reset_redemptions (
						request_id, account_id, credit_id, chatgpt_account_hash, state,
						available_before, requested_at, attempted_at, attempts, origin
					)
					SELECT ?, ?, ?, ?, 'pending', ?, ?, ?, 1, 'auto'
					WHERE NOT EXISTS (
						SELECT 1 FROM codex_reset_redemptions
						WHERE ${SAME_LOGIN_SQL}
						  AND ${HOLDS_AUTOMATIC_SQL}
					)
					AND (? IS NULL OR EXISTS (
						SELECT 1 FROM accounts a JOIN codex_reset_credit_state c ON c.account_id = a.id
						WHERE a.id = ? AND a.codex_auto_redeem_enabled = 1 AND COALESCE(a.paused, 0) = 0
						  AND a.codex_auto_redeem_wait_for_refill = ? AND c.chatgpt_account_hash IS ?
						  AND a.codex_auto_redeem_on_demand = ?
						  AND (a.codex_auto_redeem_on_demand = 0 OR c.refill_wait_poll_at IS NULL OR c.refill_wait_poll_at < ?)
						  AND (a.codex_auto_redeem_wait_for_refill = 0 OR (
							(c.refill_wait_poll_at IS NULL OR c.refill_wait_poll_at < ? OR c.refill_wait_until = ?)
							AND (c.refill_wait_until IS NULL OR c.refill_wait_until <= ?)
						  ))
					))
					ON CONFLICT DO NOTHING`,
					[
						...values,
						input.chatgptAccountHash,
						input.accountId,
						input.chatgptAccountHash,
						observedAt,
						observedAt,
						waitMode,
						input.accountId,
						waitMode,
						input.chatgptAccountHash,
						Number(!!input.expectedOnDemand),
						observedAt,
						observedAt,
						observedAt,
						observedAt,
					],
				)
			: await this.runWithChanges(
					`INSERT INTO codex_reset_redemptions (
						request_id, account_id, credit_id, chatgpt_account_hash, state,
						available_before, requested_at, attempted_at, attempts
					) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, 1)
					ON CONFLICT DO NOTHING`,
					values,
				);
		const existing = await this.findByRequestId(input.requestId);
		if (existing) {
			if (changes === 1) return { result: "created", row: existing };
			const same =
				existing.accountId === input.accountId &&
				existing.creditId === input.creditId;
			return same
				? { result: "exists", row: existing }
				: { result: "conflict", row: existing };
		}
		const open = await this.findOpenForAccount(input.accountId);
		if (input.automatic && !open) return { result: "guarded", row: null };
		return { result: "lost", row: open };
	}

	/**
	 * Record that a usage poll fetched at `observedAt` showed the weekly
	 * window below its limit. Marks each closed request made on the same
	 * ChatGPT account whose latest attempt came before that fetch, once. A
	 * request with a known login is marked only by a reading of that login,
	 * even from its own router account after a sign-in to another; one with
	 * no known login is marked through its router account. An open request is
	 * never marked: a resend would move its attempt past the mark, and the
	 * next poll could then read the old window.
	 */
	async markCapacitySeen(input: {
		accountId: string;
		chatgptAccountHash: string | null;
		observedAt: number;
	}): Promise<number> {
		return this.runWithChanges(
			`UPDATE codex_reset_redemptions SET capacity_seen_at = ?
			 WHERE capacity_seen_at IS NULL AND attempted_at < ?
			   AND state NOT IN ${OPEN_STATES_SQL}
			   AND CASE WHEN chatgpt_account_hash IS NOT NULL
			            THEN chatgpt_account_hash = ?
			            ELSE account_id = ? END`,
			[
				input.observedAt,
				input.observedAt,
				input.chatgptAccountHash,
				input.accountId,
			],
		);
	}

	/** Each account's most recent automatic request. */
	async listLatestAutomatic(): Promise<CodexResetRedemptionRow[]> {
		const rows = await this.queryMain<Raw>(
			`SELECT * FROM codex_reset_redemptions AS r
			 WHERE r.origin = 'auto'
			   AND r.request_id = (
			     SELECT latest.request_id FROM codex_reset_redemptions AS latest
			     WHERE latest.account_id = r.account_id AND latest.origin = 'auto'
			     ORDER BY latest.requested_at DESC, latest.request_id DESC
			     LIMIT 1
			   )`,
		);
		return rows.map(toRow);
	}

	/**
	 * Take an open row back to `pending` for one more attempt. Only the caller
	 * whose expected state and attempt time still match wins. Any room mark
	 * goes: it predates this attempt.
	 *
	 * With `observedAt` (the automatic switch's resend), the claim also needs
	 * the full reading behind it fetched after this row's last attempt, and no
	 * other request on its account or ChatGPT account that would hold a new
	 * automatic one (`HOLDS_AUTOMATIC_SQL`), all in the same statement.
	 */
	async claimResend(
		requestId: string,
		input: {
			expectedState: CodexResetRedemptionRowState;
			expectedAttemptedAt: number;
			at: number;
			observedAt?: number;
		},
	): Promise<number> {
		const claim = [
			input.at,
			requestId,
			input.expectedState,
			input.expectedAttemptedAt,
		];
		if (input.observedAt === undefined) {
			return this.runWithChanges(
				`UPDATE codex_reset_redemptions
				 SET state = 'pending', attempted_at = ?, attempts = attempts + 1,
				     capacity_seen_at = NULL
				 WHERE request_id = ? AND state = ? AND attempted_at = ?
				   AND state IN ${OPEN_STATES_SQL}`,
				claim,
			);
		}
		return this.runWithChanges(
			`UPDATE codex_reset_redemptions
			 SET state = 'pending', attempted_at = ?, attempts = attempts + 1,
			     capacity_seen_at = NULL
			 WHERE request_id = ? AND state = ? AND attempted_at = ?
			   AND state IN ${OPEN_STATES_SQL}
			   AND attempted_at < ?
			   AND NOT EXISTS (
			     SELECT 1 FROM codex_reset_redemptions AS other
			     WHERE other.request_id <> codex_reset_redemptions.request_id
			       -- SAME_LOGIN_SQL, keyed on this row's account and login.
			       AND ((other.chatgpt_account_hash IS NOT NULL
			             AND other.chatgpt_account_hash = codex_reset_redemptions.chatgpt_account_hash)
			            OR (other.account_id = codex_reset_redemptions.account_id
			                AND (other.chatgpt_account_hash IS NULL
			                     OR codex_reset_redemptions.chatgpt_account_hash IS NULL)))
			       AND (other.state IN ${OPEN_STATES_SQL} OR other.capacity_seen_at IS NULL
			            OR other.capacity_seen_at >= ? OR other.attempted_at >= ?)
			   )`,
			[...claim, input.observedAt, input.observedAt, input.observedAt],
		);
	}

	/**
	 * Record what the attempt claimed at `attemptedAt` learned. Applies only
	 * while the row is still `pending` from that same attempt. `abandoned`
	 * closes a row the attempt found it must not send.
	 */
	async recordOutcome(
		requestId: string,
		input: {
			attemptedAt: number;
			state: "unknown" | "retryable" | "done" | "refused" | "abandoned";
			code: string | null;
			windowsReset: number | null;
			httpStatus: number | null;
			at: number;
		},
	): Promise<number> {
		const terminal =
			input.state === "done" ||
			input.state === "refused" ||
			input.state === "abandoned";
		return this.runWithChanges(
			`UPDATE codex_reset_redemptions
			 SET state = ?, code = ?, windows_reset = ?, http_status = ?,
			     completed_at = ?
			 WHERE request_id = ? AND state = 'pending' AND attempted_at = ?`,
			[
				input.state,
				input.code,
				input.windowsReset,
				input.httpStatus,
				terminal ? input.at : null,
				requestId,
				input.attemptedAt,
			],
		);
	}

	/** The count before is written once, at insert, and never here. */
	async recordAvailableAfter(
		requestId: string,
		availableAfter: number,
	): Promise<number> {
		return this.runWithChanges(
			`UPDATE codex_reset_redemptions SET available_after = ?
			 WHERE request_id = ? AND state = 'done'`,
			[availableAfter, requestId],
		);
	}

	/**
	 * Whether a router redemption on the account was attempted at or after
	 * `since` in any state but `refused`. An abandoned request counts: it
	 * may have reached OpenAI.
	 */
	async hasAttemptSince(accountId: string, since: number): Promise<boolean> {
		const row = await this.getMain<Raw>(
			`SELECT 1 AS found FROM codex_reset_redemptions
			 WHERE account_id = ? AND state <> 'refused' AND attempted_at >= ?
			 LIMIT 1`,
			[accountId, since],
		);
		return row != null;
	}

	/** Credits among `creditIds` that a router redemption reported spending. */
	async findRouterRedeemedCreditIds(
		accountId: string,
		creditIds: string[],
	): Promise<string[]> {
		if (creditIds.length === 0) return [];
		const placeholders = creditIds.map(() => "?").join(", ");
		const rows = await this.queryMain<Raw>(
			`SELECT DISTINCT credit_id FROM codex_reset_redemptions
			 WHERE account_id = ? AND state = 'done'
			   AND code IN ('reset', 'already_redeemed')
			   AND credit_id IN (${placeholders})`,
			[accountId, ...creditIds],
		);
		return rows.map((r) => String(r.credit_id));
	}
}
