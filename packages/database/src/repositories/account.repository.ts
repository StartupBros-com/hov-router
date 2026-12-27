import { Logger } from "@hov-router/logger";
import {
	type Account,
	type AccountRow,
	type ExtraUsageHoldInputs,
	type ExtraUsageHoldState,
	parseExtraUsageHoldState,
	type RateLimitReason,
	toAccount,
} from "@hov-router/types";
import { BaseRepository } from "./base.repository";

const log = new Logger("AccountRepository");

/**
 * Result of {@link AccountRepository.markAccountRateLimited}. `applied`
 * distinguishes an actually-persisted write from one the 529 forward guard
 * rejected (or that found no matching row) — callers must not assume the
 * write happened just because the call resolved.
 */
export interface MarkAccountRateLimitedResult {
	consecutiveRateLimits: number;
	applied: boolean;
}

/**
 * Identifiers for an account whose `rate_limited_until` was just cleared
 * by `AccountRepository.clearExpiredRateLimits`. Returned so the caller
 * can notify the circuit breaker (`recordSuccess`) — see the active-clear
 * wiring in `apps/server` and the integration design §3 "active clear"
 * path.
 */
export interface ClearedRateLimit {
	id: string;
	provider: string;
}

export interface PublishedPublicValueRow {
	id: string;
	name: string;
	created_at: number;
	public_value_label: string | null;
	public_value_id: string | null;
	public_value_plan: string | null;
}

export class AccountRepository extends BaseRepository<Account> {
	async findAll(): Promise<Account[]> {
		const rows = await this.queryMain<AccountRow>(`
			SELECT
				id, name, provider, api_key, refresh_token, access_token,
				expires_at, created_at, last_used, request_count, total_requests,
				rate_limited_until, rate_limited_reason, rate_limited_at, session_start, session_request_count,
				COALESCE(paused, 0) as paused,
				COALESCE(requires_reauth, 0) as requires_reauth,
				rate_limit_reset, rate_limit_status, rate_limit_remaining,
				COALESCE(priority, 0) as priority,
				COALESCE(auto_fallback_enabled, 0) as auto_fallback_enabled,
				COALESCE(auto_refresh_enabled, 0) as auto_refresh_enabled,
				COALESCE(auto_pause_on_overage_enabled, 0) as auto_pause_on_overage_enabled,
				COALESCE(peak_hours_pause_enabled, 0) as peak_hours_pause_enabled,
				COALESCE(codex_credit_drain_enabled, 0) as codex_credit_drain_enabled,
				COALESCE(codex_auto_redeem_enabled, 0) as codex_auto_redeem_enabled,
				codex_auto_redeem_wait_for_refill,
				codex_auto_redeem_on_demand,
				COALESCE(public_value_enabled, 0) as public_value_enabled,
				public_value_label,
				public_value_id,
				public_value_plan,
				renewal_date,
				renewal_interval,
				subscription_active_until,
				custom_endpoint,
				model_mappings,
				cross_region_mode,
				billing_type,
				pause_reason,
				refresh_token_issued_at,
				refresh_token_expires_at,
				COALESCE(consecutive_rate_limits, 0) as consecutive_rate_limits,
				extra_usage_holds,
				overage_billed_at,
				overage_billed_family
			FROM accounts
			ORDER BY priority DESC
		`);
		return rows.map(toAccount);
	}

	async findById(accountId: string): Promise<Account | null> {
		const row = await this.getMain<AccountRow>(
			`
			SELECT
				id, name, provider, api_key, refresh_token, access_token,
				expires_at, created_at, last_used, request_count, total_requests,
				rate_limited_until, rate_limited_reason, rate_limited_at, session_start, session_request_count,
				COALESCE(paused, 0) as paused,
				COALESCE(requires_reauth, 0) as requires_reauth,
				rate_limit_reset, rate_limit_status, rate_limit_remaining,
				COALESCE(priority, 0) as priority,
				COALESCE(auto_fallback_enabled, 0) as auto_fallback_enabled,
				COALESCE(auto_refresh_enabled, 0) as auto_refresh_enabled,
				COALESCE(auto_pause_on_overage_enabled, 0) as auto_pause_on_overage_enabled,
				COALESCE(peak_hours_pause_enabled, 0) as peak_hours_pause_enabled,
				COALESCE(codex_credit_drain_enabled, 0) as codex_credit_drain_enabled,
				COALESCE(codex_auto_redeem_enabled, 0) as codex_auto_redeem_enabled,
				codex_auto_redeem_wait_for_refill,
				codex_auto_redeem_on_demand,
				COALESCE(public_value_enabled, 0) as public_value_enabled,
				public_value_label,
				public_value_id,
				public_value_plan,
				renewal_date,
				renewal_interval,
				subscription_active_until,
				custom_endpoint,
				model_mappings,
				cross_region_mode,
				billing_type,
				pause_reason,
				refresh_token_issued_at,
				refresh_token_expires_at,
				COALESCE(consecutive_rate_limits, 0) as consecutive_rate_limits,
				extra_usage_holds,
				overage_billed_at,
				overage_billed_family
			FROM accounts
			WHERE id = ?
		`,
			[accountId],
		);

		return row ? toAccount(row) : null;
	}

	async updateTokens(
		accountId: string,
		accessToken: string,
		expiresAt: number,
		refreshToken?: string,
	): Promise<void> {
		const now = Date.now();
		if (refreshToken) {
			await this.run(
				`UPDATE accounts SET access_token = ?, expires_at = ?, refresh_token = ?, refresh_token_issued_at = ?, requires_reauth = 0 WHERE id = ?`,
				[accessToken, expiresAt, refreshToken, now, accountId],
			);
		} else {
			await this.run(
				`UPDATE accounts SET access_token = ?, expires_at = ?, requires_reauth = 0 WHERE id = ?`,
				[accessToken, expiresAt, accountId],
			);
		}
	}

	async updateTokensIfRefreshTokenMatches(
		accountId: string,
		expectedRefreshToken: string,
		accessToken: string,
		expiresAt: number,
		refreshToken?: string,
		expectedCreatedAt?: number,
	): Promise<boolean> {
		const now = Date.now();
		const generationClause =
			expectedCreatedAt === undefined ? "" : " AND created_at = ?";
		const generationParams =
			expectedCreatedAt === undefined ? [] : [expectedCreatedAt];
		if (refreshToken) {
			const changes = await this.runWithChanges(
				`UPDATE accounts SET access_token = ?, expires_at = ?, refresh_token = ?, refresh_token_issued_at = ?, requires_reauth = 0 WHERE id = ? AND refresh_token = ?${generationClause}`,
				[
					accessToken,
					expiresAt,
					refreshToken,
					now,
					accountId,
					expectedRefreshToken,
					...generationParams,
				],
			);
			return changes > 0;
		}
		const changes = await this.runWithChanges(
			`UPDATE accounts SET access_token = ?, expires_at = ?, requires_reauth = 0 WHERE id = ? AND refresh_token = ?${generationClause}`,
			[
				accessToken,
				expiresAt,
				accountId,
				expectedRefreshToken,
				...generationParams,
			],
		);
		return changes > 0;
	}

	async updateTokensIfRefreshTokenAbsent(
		accountId: string,
		accessToken: string,
		expiresAt: number,
		refreshToken?: string,
		expectedCreatedAt?: number,
	): Promise<boolean> {
		const now = Date.now();
		const generationClause =
			expectedCreatedAt === undefined ? "" : " AND created_at = ?";
		const generationParams =
			expectedCreatedAt === undefined ? [] : [expectedCreatedAt];
		if (refreshToken) {
			const changes = await this.runWithChanges(
				`UPDATE accounts SET access_token = ?, expires_at = ?, refresh_token = ?, refresh_token_issued_at = ?, requires_reauth = 0 WHERE id = ? AND (refresh_token IS NULL OR refresh_token = '')${generationClause}`,
				[
					accessToken,
					expiresAt,
					refreshToken,
					now,
					accountId,
					...generationParams,
				],
			);
			return changes > 0;
		}
		const changes = await this.runWithChanges(
			`UPDATE accounts SET access_token = ?, expires_at = ?, requires_reauth = 0 WHERE id = ? AND (refresh_token IS NULL OR refresh_token = '')${generationClause}`,
			[accessToken, expiresAt, accountId, ...generationParams],
		);
		return changes > 0;
	}

	async flagRequiresReauthIfTokenMatches(
		accountId: string,
		expectedRefreshToken: string,
		expectedCreatedAt?: number,
	): Promise<boolean> {
		const generationClause =
			expectedCreatedAt === undefined ? "" : " AND created_at = ?";
		const changes = await this.runWithChanges(
			`UPDATE accounts SET requires_reauth = 1 WHERE id = ? AND refresh_token = ? AND COALESCE(requires_reauth, 0) = 0${generationClause}`,
			expectedCreatedAt === undefined
				? [accountId, expectedRefreshToken]
				: [accountId, expectedRefreshToken, expectedCreatedAt],
		);
		return changes > 0;
	}

	async incrementUsage(
		accountId: string,
		sessionDurationMs: number,
	): Promise<void> {
		const now = Date.now();
		await this.run(
			`
			UPDATE accounts
			SET
				last_used = ?,
				request_count = COALESCE(request_count, 0) + 1,
				total_requests = COALESCE(total_requests, 0) + 1,
				session_start = CASE
					WHEN session_start IS NULL OR ? - COALESCE(session_start, 0) >= ? THEN ?
					ELSE session_start
				END,
				session_request_count = CASE
					WHEN session_start IS NULL OR ? - COALESCE(session_start, 0) >= ? THEN 1
					ELSE COALESCE(session_request_count, 0) + 1
				END
			WHERE id = ?
		`,
			[now, now, sessionDurationMs, now, now, sessionDurationMs, accountId],
		);
	}

	async setRateLimited(
		accountId: string,
		until: number,
		reason: RateLimitReason,
	): Promise<void> {
		await this.run(
			`UPDATE accounts SET rate_limited_until = ?, rate_limited_reason = ?, rate_limited_at = ? WHERE id = ?`,
			[until, reason, Date.now(), accountId],
		);
	}

	/**
	 * Atomically records a rate-limit observation. `consecutive_rate_limits`
	 * always increments (audit trail of every observed 429/402), but
	 * `rate_limited_until` / `rate_limited_reason` only advance when the new
	 * `until` is strictly later than whatever is already persisted (a
	 * portable MAX-style clamp, expressed as CASE so it works identically on
	 * SQLite). This guards against a stale/delayed concurrent
	 * writer (e.g. a slow retry of an earlier observation) landing after a
	 * fresher, longer cooldown and shortening it back down. The reason stays
	 * paired with whichever `until` value wins the clamp, never overwritten
	 * by a discarded write's reason. `rate_limited_at` always updates to the
	 * current observation time regardless of clamp outcome, since it is an
	 * audit timestamp ("last observed"), not a leading-edge value.
	 */
	async markAccountRateLimited(
		accountId: string,
		until: number,
		reason: RateLimitReason,
		incrementStreak = true,
	): Promise<MarkAccountRateLimitedResult> {
		let applied = true;
		if (incrementStreak) {
			// Real 429 quota exhaustion: the streak always increments (audit
			// trail of every observed 429/402), and rate_limited_until/reason
			// are clamped forward-only via CASE so a stale/delayed concurrent
			// writer (e.g. a slow retry of an earlier observation) can't land
			// after a fresher, longer cooldown and shorten it back down.
			await this.run(
				`UPDATE accounts
           SET consecutive_rate_limits = COALESCE(consecutive_rate_limits, 0) + 1,
               rate_limited_until      = CASE
                   WHEN rate_limited_until IS NULL OR ? > rate_limited_until THEN ?
                   ELSE rate_limited_until
               END,
               rate_limited_reason     = CASE
                   WHEN rate_limited_until IS NULL OR ? > rate_limited_until THEN ?
                   ELSE rate_limited_reason
               END,
               rate_limited_at         = ?
         WHERE id = ?`,
				[until, until, until, reason, Date.now(), accountId],
			);
		} else {
			// 529 overload: cooldown state moves, but the 429 streak counter
			// is left untouched — an overload is not a quota signal.
			//
			// WHERE-guarded against a concurrent writer having set a longer,
			// still-active cooldown between this call's read and write (e.g. a
			// real 429 quota bench applied by another in-flight request for the
			// same account) — only apply this 529's cooldown when the account
			// currently has none, or its existing one already expires at or
			// before this one would. `<=`, not `<`: the in-process forward guard
			// in rate-limit-cooldown.ts only REJECTS on a strictly longer existing
			// cooldown (`account.rate_limited_until > cooldownUntil`) and lets an
			// equal-expiry write proceed — a strict `<` here would reject that
			// same equal-expiry case, leaving memory holding the new 529 reason
			// while the DB silently keeps the old one. This mirrors the in-process
			// guard but covers the cross-request DB race that guard can't see. A
			// plain WHERE predicate (not GREATEST/MAX) so the same SQL runs
			// unchanged.
			const changes = await this.runWithChanges(
				`UPDATE accounts
           SET rate_limited_until      = ?,
               rate_limited_reason     = ?,
               rate_limited_at         = ?
         WHERE id = ?
           AND (rate_limited_until IS NULL OR rate_limited_until <= ?)`,
				[until, reason, Date.now(), accountId, until],
			);
			applied = changes > 0;
			if (!applied) {
				// The guarded write was skipped. This has two distinct causes the
				// row count alone can't distinguish: a longer cooldown is already
				// active for this account (set by a concurrent request between
				// this call's read and write), or the row itself no longer exists
				// (account deleted/renamed since the caller last read it) — so this
				// message states neither as fact. The caller (applyRateLimitCooldown
				// in rate-limit-cooldown.ts) receives `applied` below and logs the
				// correct outcome for its own event instead of asserting a cause.
				log.warn(
					`[hov-router] account=${accountId} rate_limited_write_skipped reason=${reason} candidate_until=${new Date(until).toISOString()} — guarded write skipped: existing rate_limited_until is later, or the row is absent`,
				);
			}
		}
		const row = await this.getMain<{ consecutive_rate_limits: number }>(
			`SELECT consecutive_rate_limits FROM accounts WHERE id = ?`,
			[accountId],
		);
		return {
			consecutiveRateLimits: row?.consecutive_rate_limits ?? 0,
			applied,
		};
	}

	async resetConsecutiveRateLimits(accountId: string): Promise<void> {
		await this.run(
			`UPDATE accounts SET consecutive_rate_limits = 0, rate_limited_at = NULL WHERE id = ?`,
			[accountId],
		);
	}

	async updateRateLimitMeta(
		accountId: string,
		status: string,
		reset: number | null,
		remaining?: number | null,
	): Promise<void> {
		await this.run(
			`UPDATE accounts SET rate_limit_status = ?, rate_limit_reset = ?, rate_limit_reset_at = ?, rate_limit_remaining = ? WHERE id = ?`,
			[
				status,
				reset,
				reset !== null ? Date.now() : null,
				remaining ?? null,
				accountId,
			],
		);
	}

	/**
	 * Compare-and-clear a stale reset without clobbering a newer write or a
	 * replacement account generation. Legacy rows with no write stamp remain
	 * eligible; same-millisecond and later writes are deliberately preserved.
	 */
	async clearStaleRateLimitReset(
		accountId: string,
		expectedReset: number,
		observedAt: number,
		expectedCreatedAt: number,
	): Promise<boolean> {
		const changes = await this.runWithChanges(
			`UPDATE accounts
			 SET rate_limit_status = 'allowed',
			     rate_limit_reset = NULL,
			     rate_limit_reset_at = NULL
			 WHERE id = ?
			   AND created_at = ?
			   AND rate_limit_reset = ?
			   AND (rate_limit_reset_at IS NULL OR rate_limit_reset_at < ?)`,
			[accountId, expectedCreatedAt, expectedReset, observedAt],
		);
		return changes > 0;
	}

	async clearRateLimitState(
		accountId: string,
		expectedCreatedAt?: number,
	): Promise<number> {
		const generationClause =
			expectedCreatedAt === undefined ? "" : " AND created_at = ?";
		const params =
			expectedCreatedAt === undefined
				? [accountId]
				: [accountId, expectedCreatedAt];
		return this.runWithChanges(
			`UPDATE accounts
			 SET
			 	rate_limited_until = NULL,
			 	rate_limited_reason = NULL,
			 	rate_limited_at = NULL,
			 	rate_limit_reset = NULL,
			 	rate_limit_reset_at = NULL,
			 	rate_limit_status = NULL,
				rate_limit_remaining = NULL,
				consecutive_rate_limits = 0
			 WHERE id = ?${generationClause}`,
			params,
		);
	}

	/**
	 * `clearRateLimitState`, applied only to a cooldown whose latest
	 * observation came before `observedBefore`. A rate limit seen at or after
	 * that time keeps its cooldown; a pause is never touched.
	 */
	async clearRateLimitStateObservedBefore(
		accountId: string,
		observedBefore: number,
	): Promise<number> {
		return this.runWithChanges(
			`UPDATE accounts
			 SET
			 	rate_limited_until = NULL,
			 	rate_limited_reason = NULL,
			 	rate_limited_at = NULL,
			 	rate_limit_reset = NULL,
			 	rate_limit_reset_at = NULL,
			 	rate_limit_status = NULL,
				rate_limit_remaining = NULL,
				consecutive_rate_limits = 0
			 WHERE id = ?
			   AND rate_limited_until IS NOT NULL
			   AND (rate_limited_at IS NULL OR rate_limited_at < ?)`,
			[accountId, observedBefore],
		);
	}

	async pause(accountId: string, reason = "manual"): Promise<void> {
		await this.run(
			`UPDATE accounts SET paused = 1, pause_reason = ? WHERE id = ?`,
			[reason, accountId],
		);
	}

	async resume(accountId: string): Promise<void> {
		await this.run(
			`UPDATE accounts SET paused = 0, pause_reason = NULL WHERE id = ?`,
			[accountId],
		);
	}

	/**
	 * Pause only if currently active. Guarded on the account not already being
	 * paused (e.g. by a manual pause, or a more specific auto-pause reason) so
	 * it never overwrites the reason on an account the user (or another guard)
	 * already paused. Returns true when the account was actually paused by
	 * this call.
	 *
	 * When `expectedRefreshToken` is provided the pause is additionally gated on
	 * the account still holding that exact refresh token. This guards the
	 * OAuth-invalid-grant pause against a stale/in-flight refresh (using an old
	 * token) re-pausing an account that was just re-authenticated, after reauth
	 * the stored refresh token differs, so the guarded UPDATE no-ops. An explicit
	 * `null` is also a credential snapshot: it requires the row to still have a
	 * NULL refresh_token. Only an omitted argument (`undefined`) retains the
	 * legacy unguarded behavior.
	 */
	async pauseIfActive(
		accountId: string,
		reason: string,
		expectedRefreshToken?: string | null,
		expectedCreatedAt?: number,
	): Promise<boolean> {
		const generationClause =
			expectedCreatedAt === undefined ? "" : " AND created_at = ?";
		const generationParams =
			expectedCreatedAt === undefined ? [] : [expectedCreatedAt];
		if (expectedRefreshToken !== undefined) {
			if (expectedRefreshToken === null) {
				const changes = await this.runWithChanges(
					`UPDATE accounts SET paused = 1, pause_reason = ? WHERE id = ? AND COALESCE(paused, 0) = 0 AND refresh_token IS NULL${generationClause}`,
					[reason, accountId, ...generationParams],
				);
				return changes > 0;
			}
			const changes = await this.runWithChanges(
				`UPDATE accounts SET paused = 1, pause_reason = ? WHERE id = ? AND COALESCE(paused, 0) = 0 AND refresh_token = ?${generationClause}`,
				[reason, accountId, expectedRefreshToken, ...generationParams],
			);
			return changes > 0;
		}
		const changes = await this.runWithChanges(
			`UPDATE accounts SET paused = 1, pause_reason = ? WHERE id = ? AND COALESCE(paused, 0) = 0${generationClause}`,
			[reason, accountId, ...generationParams],
		);
		return changes > 0;
	}

	/**
	 * Resume an account only if it is currently paused for the exact given
	 * reason. Used to auto-resume a specific auto-pause (e.g. needs-reauth)
	 * after the underlying condition clears, without lifting a manual or
	 * unrelated auto-pause. Returns true when this call resumed it.
	 */
	async resumeIfPausedWithReason(
		accountId: string,
		reason: string,
	): Promise<boolean> {
		const changes = await this.runWithChanges(
			`UPDATE accounts SET paused = 0, pause_reason = NULL WHERE id = ? AND paused = 1 AND pause_reason = ?`,
			[accountId, reason],
		);
		return changes > 0;
	}

	/**
	 * Resume an account unless it is currently paused specifically for
	 * `blockedReason` (e.g. `oauth_invalid_grant`). This is the shared
	 * chokepoint for generic Resume (public API/CLI) and the usage poller's
	 * temporary resume, so neither caller can silently clear a terminal
	 * credential pause that only successful reauthentication
	 * (resumeIfPausedWithReason, above) is allowed to clear.
	 *
	 * `IS DISTINCT FROM` (rather than `!=`) is required so a legacy row that
	 * is paused with a NULL reason is still treated as resumable instead of
	 * being NULL-swallowed by a plain inequality comparison. `IS DISTINCT
	 * FROM` is NULL-safe on SQLite >= 3.39.
	 *
	 * Returns `resumed: true` when this call cleared the pause, or
	 * `resumed: false` with the account's current `pause_reason` (null when
	 * it wasn't paused at all) when the guard blocked it or there was
	 * nothing to resume.
	 */
	async resumeUnlessPausedForReason(
		accountId: string,
		blockedReason: string,
	): Promise<{ resumed: boolean; pauseReason: string | null }> {
		const changes = await this.runWithChanges(
			`UPDATE accounts SET paused = 0, pause_reason = NULL WHERE id = ? AND COALESCE(paused, 0) = 1 AND pause_reason IS DISTINCT FROM ?`,
			[accountId, blockedReason],
		);
		if (changes > 0) {
			return { resumed: true, pauseReason: null };
		}
		const row = await this.getMain<{ pause_reason: string | null }>(
			`SELECT pause_reason FROM accounts WHERE id = ?`,
			[accountId],
		);
		return { resumed: false, pauseReason: row?.pause_reason ?? null };
	}

	async resetSession(
		accountId: string,
		timestamp: number,
		expectedCreatedAt?: number,
	): Promise<void> {
		const generationClause =
			expectedCreatedAt === undefined ? "" : " AND created_at = ?";
		const params =
			expectedCreatedAt === undefined
				? [timestamp, accountId]
				: [timestamp, accountId, expectedCreatedAt];
		await this.run(
			`UPDATE accounts SET session_start = ?, session_request_count = 0 WHERE id = ?${generationClause}`,
			params,
		);
	}

	async updateRequestCount(accountId: string, count: number): Promise<void> {
		await this.run(
			`UPDATE accounts SET session_request_count = ? WHERE id = ?`,
			[count, accountId],
		);
	}

	async rename(accountId: string, newName: string): Promise<void> {
		await this.run(`UPDATE accounts SET name = ? WHERE id = ?`, [
			newName,
			accountId,
		]);
	}

	async updatePriority(accountId: string, priority: number): Promise<void> {
		await this.run(`UPDATE accounts SET priority = ? WHERE id = ?`, [
			priority,
			accountId,
		]);
	}

	/**
	 * Sets or clears the operator's renewal date. Callers validate the date
	 * (`YYYY-MM-DD`) and interval; a null date clears both.
	 */
	async setRenewal(
		accountId: string,
		renewalDate: string | null,
		renewalInterval: string | null,
	): Promise<void> {
		await this.run(
			`UPDATE accounts SET renewal_date = ?, renewal_interval = ? WHERE id = ?`,
			[renewalDate, renewalDate === null ? null : renewalInterval, accountId],
		);
	}

	/**
	 * Store the paid-period end a token refresh reported (#1274), only while
	 * the row still holds that refresh's credentials: the same account
	 * generation and the access token the refresh just wrote. A re-auth, a
	 * newer rotation or a replacement account leaves the row alone. Only a
	 * positive, finite value is written, so a token without the claim never
	 * erases one already stored. Returns whether the row was written.
	 */
	async setSubscriptionActiveUntilIfTokenHolds(
		accountId: string,
		expectedCreatedAt: number,
		expectedAccessToken: string,
		activeUntil: number,
	): Promise<boolean> {
		if (!Number.isFinite(activeUntil) || activeUntil <= 0) return false;
		const changes = await this.runWithChanges(
			`UPDATE accounts SET subscription_active_until = ?
			 WHERE id = ? AND created_at = ? AND access_token = ?`,
			[
				Math.trunc(activeUntil),
				accountId,
				expectedCreatedAt,
				expectedAccessToken,
			],
		);
		return changes > 0;
	}

	/**
	 * Store the sign-in expiry a refresh response stated, only while the row
	 * still holds that refresh's own credentials.
	 */
	async setRefreshTokenExpiresAtIfTokenHolds(
		accountId: string,
		expectedCreatedAt: number,
		expectedAccessToken: string,
		expiresAt: number,
	): Promise<boolean> {
		const changes = await this.runWithChanges(
			`UPDATE accounts SET refresh_token_expires_at = ?
			 WHERE id = ? AND created_at = ? AND access_token = ?`,
			[expiresAt, accountId, expectedCreatedAt, expectedAccessToken],
		);
		return changes > 0;
	}

	async setAutoFallbackEnabled(
		accountId: string,
		enabled: boolean,
	): Promise<void> {
		await this.run(
			`UPDATE accounts SET auto_fallback_enabled = ? WHERE id = ?`,
			[enabled ? 1 : 0, accountId],
		);
	}

	/**
	 * Change the extra-usage switch (stored as auto_pause_on_overage_enabled),
	 * acting only on a real change of the stored value so posting the current
	 * value again changes nothing.
	 *
	 * Off from on clears the holds from readings and the billed columns and
	 * ends an `overage` pause; any other pause keeps its reason. On from off
	 * stores `holdsOnEnable` (holds derived from a recent cached reading, or
	 * null) and leaves an existing `overage` pause in place.
	 *
	 * Returns true when the stored value changed.
	 */
	async setAutoPauseOnOverageEnabled(
		accountId: string,
		enabled: boolean,
		holdsOnEnable: ExtraUsageHoldState | null = null,
	): Promise<boolean> {
		if (enabled) {
			const changes = await this.runWithChanges(
				`UPDATE accounts SET auto_pause_on_overage_enabled = 1, extra_usage_holds = ?
				 WHERE id = ? AND COALESCE(auto_pause_on_overage_enabled, 0) = 0`,
				[holdsOnEnable ? JSON.stringify(holdsOnEnable) : null, accountId],
			);
			return changes > 0;
		}
		const changes = await this.runWithChanges(
			`UPDATE accounts SET
				auto_pause_on_overage_enabled = 0,
				extra_usage_holds = NULL,
				overage_billed_at = NULL,
				overage_billed_family = NULL,
				paused = CASE WHEN pause_reason = 'overage' THEN 0 ELSE paused END,
				pause_reason = CASE WHEN pause_reason = 'overage' THEN NULL ELSE pause_reason END
			 WHERE id = ? AND COALESCE(auto_pause_on_overage_enabled, 0) = 1`,
			[accountId],
		);
		return changes > 0;
	}

	/**
	 * Hold a login on every model after Anthropic billed a response as extra
	 * usage: the `overage` pause plus the billed time and family. Applies only
	 * while the switch is on and the login is not paused for another reason, so
	 * a manual pause keeps its reason.
	 *
	 * On a login already held this way the billed time moves to the later
	 * response, and the family is kept only when both responses share it. A
	 * pause from before the billed columns existed keeps a NULL time and family,
	 * so no later reading can end it.
	 *
	 * Returns true when the row was written.
	 */
	async holdForBilledResponse(
		accountId: string,
		billedAt: number,
		family: string | null,
	): Promise<boolean> {
		const changes = await this.runWithChanges(
			`UPDATE accounts SET
				overage_billed_at = CASE
					WHEN COALESCE(paused, 0) = 0 THEN ?
					WHEN overage_billed_at IS NULL THEN NULL
					ELSE MAX(overage_billed_at, ?)
				END,
				overage_billed_family = CASE
					WHEN COALESCE(paused, 0) = 0 THEN ?
					WHEN overage_billed_at IS NOT NULL AND overage_billed_family IS ? THEN overage_billed_family
					ELSE NULL
				END,
				paused = 1,
				pause_reason = 'overage'
			 WHERE id = ?
				AND COALESCE(auto_pause_on_overage_enabled, 0) = 1
				AND (COALESCE(paused, 0) = 0 OR pause_reason = 'overage')`,
			[billedAt, billedAt, family, family, accountId],
		);
		return changes > 0;
	}

	/** The columns the extra-usage hold step and the send-time check read, fresh by id. */
	async getExtraUsageHoldInputs(
		accountId: string,
	): Promise<ExtraUsageHoldInputs | null> {
		const row = await this.getMain<{
			provider: string | null;
			created_at: number;
			switch_on: number;
			extra_usage_holds: string | null;
			paused: number;
			pause_reason: string | null;
			overage_billed_at: number | null;
			overage_billed_family: string | null;
		}>(
			`SELECT provider, created_at,
				COALESCE(auto_pause_on_overage_enabled, 0) AS switch_on,
				extra_usage_holds, COALESCE(paused, 0) AS paused, pause_reason,
				overage_billed_at, overage_billed_family
			 FROM accounts WHERE id = ?`,
			[accountId],
		);
		if (!row) return null;
		return {
			provider: row.provider ?? "anthropic",
			createdAt: Number(row.created_at),
			switchOn: row.switch_on === 1,
			holds: parseExtraUsageHoldState(row.extra_usage_holds),
			storedHolds: row.extra_usage_holds,
			paused: row.paused === 1,
			pauseReason: row.pause_reason,
			overageBilledAt:
				row.overage_billed_at === null ? null : Number(row.overage_billed_at),
			overageBilledFamily: row.overage_billed_family,
		};
	}

	/**
	 * Store the holds a usage reading derived. Guarded on the switch being on,
	 * on the account generation when `expectedCreatedAt` is given, and on the
	 * stored reading time: a reading older than the one that last wrote the
	 * holds never replaces them. With `expectedHolds`, the stored text must
	 * still be the one the caller read.
	 *
	 * With `narrowBilled`, the same statement also ends an `overage` pause whose
	 * billed time and family are still the ones the reading was judged
	 * against, so the reading's hold replaces the hold on every model. A
	 * billed response written since keeps the pause: a later one moves the
	 * time, and one in the same millisecond for another family clears the
	 * family.
	 *
	 * Returns true when the row was written.
	 */
	async writeExtraUsageHolds(
		accountId: string,
		state: ExtraUsageHoldState,
		options: {
			expectedCreatedAt?: number;
			narrowBilled?: { billedAt: number; family: string | null };
			expectedHolds?: string | null;
		} = {},
	): Promise<boolean> {
		const { expectedCreatedAt, narrowBilled, expectedHolds } = options;
		const stillBilled =
			"pause_reason = 'overage' AND overage_billed_at = ? AND overage_billed_family IS ?";
		const narrowSet =
			narrowBilled === undefined
				? ""
				: `,
				paused = CASE WHEN ${stillBilled} THEN 0 ELSE paused END,
				pause_reason = CASE WHEN ${stillBilled} THEN NULL ELSE pause_reason END`;
		const narrowParams =
			narrowBilled === undefined
				? []
				: [
						narrowBilled.billedAt,
						narrowBilled.family,
						narrowBilled.billedAt,
						narrowBilled.family,
					];
		const generationClause =
			expectedCreatedAt === undefined ? "" : " AND created_at = ?";
		const generationParams =
			expectedCreatedAt === undefined ? [] : [expectedCreatedAt];
		const unchangedClause =
			expectedHolds === undefined ? "" : " AND extra_usage_holds IS ?";
		const unchangedParams = expectedHolds === undefined ? [] : [expectedHolds];
		const changes = await this.runWithChanges(
			`UPDATE accounts SET extra_usage_holds = ?${narrowSet}
			 WHERE id = ?
				AND COALESCE(auto_pause_on_overage_enabled, 0) = 1
				AND COALESCE(
					CASE WHEN json_valid(extra_usage_holds)
						THEN json_extract(extra_usage_holds, '$.readingAt') END,
					-1
				) <= ?${generationClause}${unchangedClause}`,
			[
				JSON.stringify(state),
				...narrowParams,
				accountId,
				state.readingAt,
				...generationParams,
				...unchangedParams,
			],
		);
		return changes > 0;
	}

	async setCodexCreditDrainEnabled(
		accountId: string,
		enabled: boolean,
	): Promise<void> {
		await this.run(
			`UPDATE accounts SET codex_credit_drain_enabled = ? WHERE id = ?`,
			[enabled ? 1 : 0, accountId],
		);
	}

	async setCodexAutoRedeemEnabled(
		accountId: string,
		enabled: boolean,
		waitForRefill = false,
		onDemand = false,
	): Promise<void> {
		if (enabled && waitForRefill && onDemand) {
			throw new Error("waitForRefill and onDemand are mutually exclusive");
		}
		await this.run(
			`UPDATE accounts SET codex_auto_redeem_enabled = ?, codex_auto_redeem_wait_for_refill = ?, codex_auto_redeem_on_demand = ? WHERE id = ?`,
			[
				enabled ? 1 : 0,
				enabled && waitForRefill ? 1 : 0,
				enabled && onDemand ? 1 : 0,
				accountId,
			],
		);
	}

	/** Published accounts for the public value feed (at most `limit`, unordered). */
	async listPublishedPublicValue(
		limit: number,
	): Promise<PublishedPublicValueRow[]> {
		return this.queryMain<PublishedPublicValueRow>(
			`SELECT id, name, created_at, public_value_label, public_value_id, public_value_plan
			 FROM accounts WHERE COALESCE(public_value_enabled, 0) = 1 LIMIT ?`,
			[limit],
		);
	}

	/**
	 * Writes the public-value columns together; the caller has validated them.
	 * Publishing is one conditional UPDATE so the published-account cap and
	 * case-insensitive label uniqueness are enforced by the database write
	 * itself, even across processes. Returns false when nothing changed (the
	 * account is missing or a cap/label condition refused the write).
	 */
	async setPublicValue(
		accountId: string,
		value: {
			enabled: boolean;
			label: string | null;
			publicId: string | null;
			/** Catalog key, null to clear; undefined keeps the stored plan. */
			plan?: string | null;
		},
		maxPublished = 16,
	): Promise<boolean> {
		const planSql = value.plan === undefined ? "" : ", public_value_plan = ?";
		const planParams = value.plan === undefined ? [] : [value.plan];
		if (!value.enabled) {
			const changes = await this.runWithChanges(
				`UPDATE accounts SET public_value_enabled = 0, public_value_label = ?, public_value_id = ?${planSql} WHERE id = ?`,
				[value.label, value.publicId, ...planParams, accountId],
			);
			return changes > 0;
		}
		const publish = {
			sql: `UPDATE accounts SET public_value_enabled = 1, public_value_label = ?, public_value_id = ?${planSql}
			 WHERE id = ?
			 AND (SELECT COUNT(*) FROM accounts WHERE COALESCE(public_value_enabled, 0) = 1 AND id <> ?) < ?
			 AND NOT EXISTS (SELECT 1 FROM accounts WHERE COALESCE(public_value_enabled, 0) = 1 AND id <> ? AND lower(public_value_label) = lower(?))`,
			params: [
				value.label,
				value.publicId,
				...planParams,
				accountId,
				accountId,
				maxPublished,
				accountId,
				value.label,
			],
		};
		// SQLite admits one writer at a time, and an autocommit UPDATE takes
		// the write lock before its subqueries read, so they see every
		// committed publish.
		return (await this.runWithChanges(publish.sql, publish.params)) > 0;
	}

	async setBillingType(
		accountId: string,
		billingType: string | null,
	): Promise<void> {
		await this.run(`UPDATE accounts SET billing_type = ? WHERE id = ?`, [
			billingType,
			accountId,
		]);
	}

	/**
	 * Clear expired rate_limited_until values from all accounts.
	 *
	 * Returns the `(id, provider)` pairs that had their bench cleared so the
	 * caller can feed the circuit breaker (the active-clear path from the
	 * circuit-breaker integration design §3). The repository stays
	 * framework-agnostic: it does NOT import the breaker module — that is
	 * the proxy/server layer's job.
	 *
	 * @param now The current timestamp to compare against
	 * @returns The accounts whose `rate_limited_until` was cleared
	 */
	async clearExpiredRateLimits(now: number): Promise<ClearedRateLimit[]> {
		// The repository layer doesn't use RETURNING (per the adapter note in
		// bun-sql-adapter.ts:159 — no RETURNING clauses). Select first, then
		// update. The two queries can race against a fresh cooldown-write
		// happening concurrently, but the window is microseconds and the
		// worst case is one row reported as "cleared" without an actual
		// write — recordSuccess is idempotent for an already-closed circuit
		// entry, so the breaker converges correctly.
		const cleared = await this.queryMain<ClearedRateLimit>(
			`SELECT id, provider FROM accounts WHERE rate_limited_until <= ?`,
			[now],
		);
		if (cleared.length === 0) return [];
		await this.runWithChanges(
			`UPDATE accounts SET rate_limited_until = NULL WHERE rate_limited_until <= ?`,
			[now],
		);
		return cleared;
	}

	async hasAccountsForProvider(provider: string): Promise<boolean> {
		const result = await this.getMain<{ count: number }>(
			`SELECT COUNT(*) as count FROM accounts WHERE provider = ?`,
			[provider],
		);
		return result ? result.count > 0 : false;
	}
}
