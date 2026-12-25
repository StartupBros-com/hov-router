import crypto from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import * as cliCommands from "@hov-router/cli-commands";
import type { Config } from "@hov-router/config";
import {
	deriveExtraUsageHolds,
	liveExtraUsageHolds,
	normalizeProviderUsageWindows,
	PAUSE_REASON_NEEDS_REAUTH,
	patterns,
	REAUTHENTICATION_REQUIRED_CODE,
	rejectRetiredModelMappingInput,
	resolveExtraUsageState,
	sanitizers,
	validateAndSanitizeModelMappings,
	validateBoolean,
	validateEndpointUrl,
	validateModelMappings,
	validateNumber,
	validatePriority,
	validateString,
	validateVertexProjectId,
	validateVertexRegion,
} from "@hov-router/core";
import type { DatabaseOperations } from "@hov-router/database";
import { ValidationError } from "@hov-router/errors";
import {
	BadRequest,
	errorResponse,
	InternalServerError,
	jsonResponse,
	NotFound,
} from "@hov-router/http-common";
import { Logger } from "@hov-router/logger";
import {
	type AnyUsageData,
	fetchUsageData,
	getRepresentativeUtilization,
	getRepresentativeUtilizationForProvider,
	getRepresentativeWindow,
	hasAwsCredentialsProfile,
	isCodexSubscriptionEndpoint,
	META_DEFAULT_ENDPOINT,
	parseCodexUsageHeaders,
	readAwsConfigRegion,
	resolveCodexEndpoint,
	type UsageData,
	type UsageSnapshot,
	usageCache,
	verificationHoldUrls,
} from "@hov-router/providers";
import {
	clearAccountRefreshCache,
	clearAccountRemovalTrackingForAccount,
	clearCodexModelCacheForAccount,
	clearOpenAICompatibleModelCacheForAccount,
	clearPendingRotationForDeletedAccount,
	getBindingConstraint,
	getUsageThrottleStatus,
	refreshCodexUsageForAccount,
	restartUsagePollingForAccount,
} from "@hov-router/proxy";
import {
	DEFAULT_CAPACITY_SNAPSHOT_FRESHNESS_MS,
	evaluateHardCapacity,
	isCodexCreditDrainActive,
} from "@hov-router/proxy/usage-throttling";
import type {
	Account,
	AnthropicUsageData,
	BankedResets,
	ExtraUsageHoldState,
	FullUsageData,
	LoadBalancingStrategy,
	RateLimitReason,
	SessionStats,
} from "@hov-router/types";
import {
	parseExtraUsageHoldState,
	requiresSessionDurationTracking,
} from "@hov-router/types";
import { forgetDemand } from "../services/codex-demand";
import {
	bumpPublicRosterGeneration,
	runExclusiveRosterWrite,
} from "../services/public-subscription-roster";
import type { AccountResponse } from "../types";
import { accountCreatedResponse } from "../utils/account-created-response";
import { isJsonRequest } from "../utils/json-request";
import { createLastGoodCache } from "../utils/last-good-cache";
import { labelRevealsAccount } from "./account-public-value";
import { loadBankedResets } from "./banked-resets";
import {
	computeRateLimitStatusDisplay,
	getRepresentativeUsageResetMs,
	isUsageExhausted,
} from "./rate-limit-status";

const log = new Logger("AccountsHandler");

/**
 * How long GET /api/accounts waits on a read from the interactive reader
 * before answering without it (#1013). On a saturated disk the session-totals
 * aggregate took up to 119 s while the dashboard gives the request 30 s, and
 * the reader runs one read at a time, so each poll queued another behind it.
 * The read keeps running and serves a later poll when it lands.
 */
const SLOW_READ_WAIT_MS = 2_000;
/** Session totals younger than this are answered without a new read. */
const SESSION_STATS_FRESH_MS = 15_000;
/** Older session totals are never shown; the row says they are unavailable. */
const SESSION_STATS_MAX_AGE_MS = 10 * 60_000;
/** A Codex usage recovery from stored payloads is reused for this long. */
const CODEX_PAYLOAD_FRESH_MS = 60_000;
/** Matches the usage cache TTL the recovered value is also written to. */
const CODEX_PAYLOAD_MAX_AGE_MS = 10 * 60_000;

/** One account's session totals as the response reports them. */
interface SessionStatsRead {
	stats: SessionStats | null;
	asOf: number | null;
	unavailable: boolean;
}

/** One session-totals read: the session each account was read for, and its totals. */
interface SessionStatsSnapshot {
	sessionStartById: Map<string, number>;
	stats: Map<string, SessionStats>;
}

const RATE_LIMIT_REASONS = new Set<RateLimitReason>([
	"upstream_429_with_reset",
	"upstream_429_no_reset_probe_cooldown",
	"upstream_402_payment_required",
	"model_fallback_429",
	"all_models_exhausted_429",
	// Fresh-usage-proven model-family-scoped 429 (see proxy-operations.ts);
	// listed so a persisted row's reason survives the API read instead of
	// being nulled by toRateLimitReason.
	"model_scoped_429",
	"upstream_529_overloaded_with_reset",
	"upstream_529_overloaded_no_reset",
	"out_of_credits",
	"extra_usage_exhausted",
	// 403 permission_error bench reason (see proxy-operations.ts): written to
	// accounts.rate_limited_reason, and without this entry it was silently
	// nulled here, hiding the bench reason from the accounts API/dashboard.
	"org_permission_denied",
	"account_verification_required",
	// Native xAI capacity signal (R5-R10): XaiProvider.parseRateLimit classifies
	// an upstream 402 (Grok Build credits exhausted) with this typed reason
	// instead of relabeling it as a generic 429.
	"xai_capacity_402",
	// Never actually written to accounts.rate_limited_reason today (a
	// windowless 429 does not bench the account), but listed so this set stays
	// a faithful mirror of the union and cannot silently null the value if a
	// future path ever persists it.
	"windowless_429",
]);

function toRateLimitReason(v: string | null): RateLimitReason | null {
	if (v === null) return null;
	return RATE_LIMIT_REASONS.has(v as RateLimitReason)
		? (v as RateLimitReason)
		: null;
}

/** A window we know nothing about: unknown percentage, unknown reset. */
const UNKNOWN_WINDOW = { utilization: null, resets_at: null } as const;

function hasWindowInfo(window: {
	utilization: number | null;
	resets_at: string | null;
}): boolean {
	return window.utilization !== null || window.resets_at !== null;
}

/**
 * Input shape accepted by the normalizer. Looser than the provider's `UsageData`
 * on purpose: the snapshot fallback feeds it windows whose utilization is
 * already unknown, and `UsageWindow.utilization` in the providers package is a
 * plain `number`.
 */
type CodexUsageInput = {
	five_hour?: { utilization: number | null; resets_at: string | null } | null;
	seven_day?: { utilization: number | null; resets_at: string | null } | null;
	plan_type?: string | null;
	credits_balance?: number | null;
	code_review_used_percent?: number | null;
	code_review_resets_at?: string | null;
};

/**
 * Returns the display shape (`AnthropicUsageData`, whose windows are nullable),
 * not the provider shape — an unknown window is `utilization: null` here.
 */
function normalizeCodexUsageData(
	usage: CodexUsageInput,
): AnthropicUsageData | null {
	// Codex payloads carry the flat windows; default to unknown windows if a
	// limits-only shape ever reaches here (five_hour/seven_day are now optional).
	//
	// An absent window is UNKNOWN, not zero. Reporting 0% made the dashboard draw
	// a confident "nothing used" bar and made the Overview pool average count the
	// account as an idle contributor. null renders as "N/A / Data unavailable"
	// and lands the account in the honest excluded/no_usage_data bucket
	// (pool-usage.ts extractFiveHour -> pct null).
	let five_hour = usage.five_hour
		? { ...usage.five_hour }
		: { ...UNKNOWN_WINDOW };
	let seven_day = usage.seven_day
		? { ...usage.seven_day }
		: { ...UNKNOWN_WINDOW };
	// A reset already in the past means the window rolled over; how much has been
	// used since is unknown, so drop the stale percentage rather than claim zero.
	if (
		five_hour.resets_at &&
		new Date(five_hour.resets_at).getTime() <= Date.now()
	) {
		five_hour = { ...UNKNOWN_WINDOW };
	}
	if (
		seven_day.resets_at &&
		new Date(seven_day.resets_at).getTime() <= Date.now()
	) {
		seven_day = { ...UNKNOWN_WINDOW };
	}
	// Spread the source first so polling-only extras (plan_type,
	// credits_balance, code_review_used_percent/_resets_at from the free
	// wham/usage endpoint) survive normalization and reach API consumers.
	// Reset presence alone is NOT the validity test: the wham endpoint can
	// report live utilization with reset_at 0/absent (e.g. an unstarted
	// window), and polled snapshots carrying extras or non-zero utilization
	// must not be discarded in favor of stale header replays (pro-gate P2).
	const hasPollingExtras =
		usage.plan_type !== undefined ||
		usage.credits_balance !== undefined ||
		usage.code_review_used_percent !== undefined;
	return hasWindowInfo(five_hour) ||
		hasWindowInfo(seven_day) ||
		hasPollingExtras
		? { ...usage, five_hour, seven_day }
		: null;
}

/** One stored window, in the shape usage readings carry. */
type StoredUsageWindow = { utilization: number; resets_at: string | null };

/**
 * Rebuild a display reading from the latest stored snapshot of each window key
 * given (null when none is usable). Deliberately NOT written back to
 * usageCache: the cache stands for "fresh enough to serve as current" and feeds
 * routing, pacing and /health, while a snapshot can be days old. The card shows
 * the percentage without an age label (product decision), so it must at least
 * not shadow fresher data on the next request.
 *
 * A window whose stored reset has already passed has rolled over and how much
 * was used since is unknown, so it is left out (the caller treats a missing
 * window as unknown) rather than reporting its old percentage. This matches
 * normalizeCodexUsageData. getLatestUsageSnapshot already returns null for a
 * closed window. A failed read logs a warning and yields null.
 */
async function readStoredUsageWindows(
	dbOps: DatabaseOperations,
	accountId: string,
	accountName: string,
	windowKeys: readonly string[],
): Promise<Record<string, StoredUsageWindow> | null> {
	try {
		const snapshots = await Promise.all(
			windowKeys.map((key) => dbOps.getLatestUsageSnapshot(accountId, key)),
		);
		const now = Date.now();
		const windows: Record<string, StoredUsageWindow> = {};
		snapshots.forEach((snapshot, index) => {
			if (!snapshot) return;
			if (snapshot.resetsAt != null && snapshot.resetsAt <= now) return;
			windows[windowKeys[index]] = {
				utilization: snapshot.utilization,
				resets_at:
					snapshot.resetsAt == null
						? null
						: new Date(snapshot.resetsAt).toISOString(),
			};
		});
		return Object.keys(windows).length > 0 ? windows : null;
	} catch (error) {
		log.warn(
			`Failed to read usage history for ${accountName}:`,
			error instanceof Error ? error.message : String(error),
		);
		return null;
	}
}

/**
 * Window keys usage_snapshots holds for a Claude login: the flat windows
 * normalizeProviderUsageWindows records (five_hour, seven_day and every
 * seven_day_* key). five_hour is not read: production stores none and an
 * absent window is shown as unknown. Per-model weekly keys that exist only as
 * limits[] entries are open-ended and not listed.
 */
const ANTHROPIC_STORED_WEEKLY_KEYS = [
	"seven_day",
	"seven_day_fable",
	"seven_day_opus",
	"seven_day_sonnet",
	"seven_day_oauth_apps",
] as const;

/**
 * A Claude login's last stored usage, for when the cache has no fresh reading
 * (after a restart until the first poll, or a usage-fetch outage longer than
 * the cache TTL). Without it the row says "Usage unavailable" and a spent
 * account falls back to its stored header status instead of usage_exhausted.
 */
async function getPersistedAnthropicUsage(
	dbOps: DatabaseOperations,
	accountId: string,
	accountName: string,
): Promise<FullUsageData | null> {
	const stored = await readStoredUsageWindows(
		dbOps,
		accountId,
		accountName,
		ANTHROPIC_STORED_WEEKLY_KEYS,
	);
	if (!stored) return null;
	log.debug(`Recovered Claude usage from history for ${accountName}`);
	return {
		five_hour: { ...UNKNOWN_WINDOW },
		seven_day: { ...UNKNOWN_WINDOW },
		...stored,
	} as unknown as FullUsageData;
}

/**
 * Best available Codex usage, in descending order of freshness:
 *   1. the in-memory cache (10-minute TTL, empty after a restart)
 *   2. headers reparsed from recently stored request payloads (pruned after
 *      DATA_RETENTION_DAYS, default 1 day, and unreadable when payload
 *      encryption is on)
 *   3. the last usage_snapshots row for the weekly window (90-day retention)
 *
 * Step 3 exists because Codex has no usage-polling endpoint: without it the
 * weekly percentage — the window that actually limits the account — is gone
 * after a restart or a quiet day, and the card shows an empty bar.
 *
 * Step 2 goes through `recoverFromPayloads`, which bounds the wait (#1013): a
 * quiet account's cache empties after 10 minutes, and from then on every
 * accounts poll would queue another payload read on the interactive reader.
 */
async function getCachedOrPersistedCodexUsage(
	dbOps: DatabaseOperations,
	accountId: string,
	accountName: string,
	cacheData: FullUsageData | null,
	recoverFromPayloads: CodexPayloadRecovery,
): Promise<FullUsageData | null> {
	if (cacheData) {
		const normalizedCache = normalizeCodexUsageData(
			cacheData as CodexUsageInput,
		);
		if (normalizedCache) {
			return normalizedCache;
		}
	}

	const recovered = await recoverFromPayloads(accountId, accountName);
	if (recovered) return recovered;

	// Last resort: the durable weekly snapshot (see readStoredUsageWindows).
	const stored = await readStoredUsageWindows(dbOps, accountId, accountName, [
		"seven_day",
	]);
	if (stored) {
		const normalizedSnapshot = normalizeCodexUsageData({
			five_hour: { ...UNKNOWN_WINDOW },
			seven_day: stored.seven_day,
		});
		if (normalizedSnapshot) {
			log.debug(`Recovered Codex weekly usage from history for ${accountName}`);
			return normalizedSnapshot;
		}
	}

	return null;
}

type CodexPayloadRecovery = (
	accountId: string,
	accountName: string,
) => Promise<FullUsageData | null>;

/**
 * Codex usage reparsed from the headers of the account's most recent stored
 * payloads, or null. A recovered value is also written to the usage cache.
 */
async function recoverCodexUsageFromPayloads(
	dbOps: DatabaseOperations,
	accountId: string,
	accountName: string,
): Promise<FullUsageData | null> {
	const db = dbOps.getAdapter();
	// On the reader thread (#606). After a restart the cache is empty, and on the
	// main thread this read of a cold page cache was the top statement in the
	// event-loop stall (19-86 s) that froze the proxy at every backend start.
	// The accounts page waits on it, so it uses the interactive reader (#709).
	// With no payloads stored (payload storage off, or all pruned) the walk
	// below would read the account's whole request index to find nothing.
	let rows: { json: string; timestamp: number | null }[] = [];
	try {
		const anyPayload = await db.getOffThread<{ present: number }>(
			"SELECT 1 AS present FROM request_payloads LIMIT 1",
			[],
			"interactive",
		);
		if (anyPayload)
			rows = await db.queryOffThread<{
				json: string;
				timestamp: number | null;
			}>(
				`SELECT rp.json, COALESCE(rp.timestamp, r.timestamp) as timestamp
			 FROM request_payloads rp
			 JOIN requests r ON rp.id = r.id
			 WHERE r.account_used = ?
			 ORDER BY r.timestamp DESC
			 LIMIT 20`,
				[accountId],
				"interactive",
			);
	} catch (error) {
		// Thrown, not answered as "no payloads": the caller's cache must not keep
		// a failed read. The caller logs it and falls back to the weekly snapshot.
		throw new Error(
			`Failed to read stored payloads for ${accountName}: ${error instanceof Error ? error.message : String(error)}`,
			{ cause: error },
		);
	}

	for (const row of rows) {
		if (!row.json || !row.timestamp) continue;

		try {
			const payload = JSON.parse(row.json) as {
				response?: { headers?: Record<string, string>; status?: number };
				meta?: { timestamp?: number };
			};
			const headerEntries = Object.entries(payload.response?.headers ?? {});
			if (headerEntries.length === 0) continue;

			const codexStatus = payload.response?.status;
			const payloadTimestamp = payload.meta?.timestamp ?? row.timestamp;
			const usage = parseCodexUsageHeaders(new Headers(headerEntries), {
				baseTimeMs: payloadTimestamp,
				allowRelativeResetAfter: true,
				defaultUtilization: codexStatus === 429 ? 100 : 0,
			});
			if (!usage) continue;

			const normalizedUsage = normalizeCodexUsageData(usage);
			if (!normalizedUsage) continue;

			// The cache's window type still declares `utilization: number`, while a
			// normalized window may legitimately be unknown (null). Storing it is
			// intended: every reader re-normalizes, and null renders as N/A.
			// The read may land after the request stopped waiting; usage the proxy
			// recorded meanwhile is newer than these stored headers and stays.
			if (!usageCache.get(accountId))
				usageCache.set(accountId, normalizedUsage as AnyUsageData);
			log.debug(`Recovered Codex usage from stored payload for ${accountName}`);
			return normalizedUsage;
		} catch (error) {
			log.warn(
				`Failed to recover Codex usage from stored payload for ${accountName}:`,
				error instanceof Error ? error.message : String(error),
			);
		}
	}

	return null;
}

/**
 * What the account row and the setup agent read about a Claude login's extra
 * usage: the setting from its cached reading, and the holds that stop routing
 * to it. Holds are listed only while the switch is on, as only then do they
 * stop routing.
 */
function extraUsageFields(
	account: {
		auto_pause_on_overage_enabled: 0 | 1;
		paused: 0 | 1;
		pause_reason: string | null;
		extra_usage_holds: string | null;
		overage_billed_at: number | null;
		overage_billed_family: string | null;
	},
	reading: UsageSnapshot | null,
	now: number,
): Pick<
	AccountResponse,
	"extraUsage" | "extraUsageHolds" | "extraUsageBilledHold"
> {
	const switchOn = account.auto_pause_on_overage_enabled === 1;
	const readingAt = reading?.observedAt ?? null;
	return {
		extraUsage: {
			state: resolveExtraUsageState(
				reading?.data ?? null,
				readingAt,
				now,
				DEFAULT_CAPACITY_SNAPSHOT_FRESHNESS_MS,
			),
			readingAt,
		},
		extraUsageHolds: switchOn
			? liveExtraUsageHolds(
					parseExtraUsageHoldState(account.extra_usage_holds),
					now,
				)
			: [],
		extraUsageBilledHold:
			switchOn && account.paused === 1 && account.pause_reason === "overage"
				? {
						billedAt:
							account.overage_billed_at != null
								? Number(account.overage_billed_at)
								: null,
						family: account.overage_billed_family ?? null,
					}
				: null,
	};
}

export function createAccountsListHandler(
	dbOps: DatabaseOperations,
	config: Config,
	getStrategy?: () => LoadBalancingStrategy | null,
	{ slowReadWaitMs = SLOW_READ_WAIT_MS }: { slowReadWaitMs?: number } = {},
) {
	const sessionStatsReads = createLastGoodCache<SessionStatsSnapshot>({
		freshMs: SESSION_STATS_FRESH_MS,
		maxAgeMs: SESSION_STATS_MAX_AGE_MS,
	});
	const codexPayloadReads = createLastGoodCache<FullUsageData | null>({
		freshMs: CODEX_PAYLOAD_FRESH_MS,
		maxAgeMs: CODEX_PAYLOAD_MAX_AGE_MS,
	});
	const recoverCodexPayloads: CodexPayloadRecovery = async (
		accountId,
		accountName,
	) => {
		// A busy or failed reader must not fail the whole accounts list; the
		// durable snapshot still answers.
		const read = await codexPayloadReads
			.get(
				accountId,
				() => recoverCodexUsageFromPayloads(dbOps, accountId, accountName),
				{ waitMs: slowReadWaitMs },
			)
			.catch((error: unknown) => {
				log.warn(
					`${error instanceof Error ? error.message : String(error)}; answering from the weekly snapshot`,
				);
				return undefined;
			});
		if (read?.error)
			log.warn(
				`${read.error instanceof Error ? read.error.message : String(read.error)}; answering from usage read ${Math.round((Date.now() - read.asOf) / 1000)}s ago`,
			);
		else if (read === null)
			log.warn(
				`Stored-payload usage read for ${accountName} still running after ${slowReadWaitMs}ms; answering from the weekly snapshot`,
			);
		return read?.value ?? null;
	};

	/**
	 * Session totals for every account in a session. One read runs at a time;
	 * a slow one answers with the last totals read for the same session, or
	 * marks the account unavailable. Never zeros in place of a missing read.
	 */
	async function readSessionStats(
		inSession: Array<{ id: string; session_start: number }>,
	): Promise<Map<string, SessionStatsRead>> {
		const result = new Map<string, SessionStatsRead>();
		if (inSession.length === 0) return result;
		const read = await sessionStatsReads
			.get(
				"session-stats",
				async () => ({
					sessionStartById: new Map(
						inSession.map((a) => [a.id, a.session_start]),
					),
					stats: await dbOps.getStatsRepository().getSessionStats(inSession),
				}),
				{
					waitMs: slowReadWaitMs,
					covers: (snapshot) =>
						inSession.every(
							(a) => snapshot.sessionStartById.get(a.id) === a.session_start,
						),
				},
			)
			.catch((error: unknown) => {
				log.warn(
					"Failed to read session totals:",
					error instanceof Error ? error.message : String(error),
				);
				return null;
			});
		if (!read)
			log.warn(
				`Session totals unavailable (read failed or still running after ${slowReadWaitMs}ms); listing accounts without them`,
			);
		else if (read.error)
			log.warn(
				`Failed to read session totals (${read.error instanceof Error ? read.error.message : String(read.error)}); serving totals from ${Math.round((Date.now() - read.asOf) / 1000)}s ago`,
			);
		else if (!read.fresh)
			log.warn(
				`Session totals read still running; serving totals from ${Math.round((Date.now() - read.asOf) / 1000)}s ago`,
			);
		for (const account of inSession) {
			const readForThisSession =
				read?.value.sessionStartById.get(account.id) === account.session_start;
			result.set(
				account.id,
				read && readForThisSession
					? {
							stats: read.value.stats.get(account.id) ?? null,
							asOf: read.asOf,
							unavailable: false,
						}
					: { stats: null, asOf: null, unavailable: true },
			);
		}
		return result;
	}

	return async (): Promise<Response> => {
		const db = dbOps.getAdapter();
		const now = Date.now();
		const sessionDuration = 5 * 60 * 60 * 1000; // 5 hours

		const strategy = getStrategy?.() ?? null;

		const accounts = await db.queryMain<{
			id: string;
			name: string;
			provider: string | null;
			request_count: number;
			total_requests: number;
			last_used: number | null;
			created_at: number;
			expires_at: number | null;
			rate_limited_until: number | null;
			rate_limited_reason: string | null;
			rate_limited_at: number | null;
			rate_limit_reset: number | null;
			rate_limit_status: string | null;
			rate_limit_remaining: number | null;
			session_start: number | null;
			session_request_count: number;
			refresh_token: string | null;
			access_token: string | null;
			paused: 0 | 1;
			priority: number;
			token_valid: 0 | 1;
			rate_limited: 0 | 1;
			session_info: string | null;
			auto_fallback_enabled: 0 | 1;
			auto_pause_on_overage_enabled: 0 | 1;
			peak_hours_pause_enabled: 0 | 1;
			codex_credit_drain_enabled: 0 | 1;
			codex_auto_redeem_enabled: 0 | 1;
			codex_auto_redeem_wait_for_refill: 0 | 1;
			codex_auto_redeem_on_demand: 0 | 1;
			public_value_enabled: 0 | 1;
			public_value_label: string | null;
			public_value_plan: string | null;
			renewal_date: string | null;
			renewal_interval: string | null;
			subscription_active_until: number | null;
			custom_endpoint: string | null;
			model_mappings: string | null;
			cross_region_mode: string | null;
			billing_type: string | null;
			pause_reason: string | null;
			extra_usage_holds: string | null;
			overage_billed_at: number | null;
			overage_billed_family: string | null;
		}>(
			`
				SELECT
					id,
					name,
					provider,
					request_count,
					total_requests,
					last_used,
					created_at,
					expires_at,
					rate_limited_until,
						rate_limited_reason,
						rate_limited_at,
					rate_limit_reset,
					rate_limit_status,
					rate_limit_remaining,
					session_start,
					session_request_count,
					refresh_token,
					access_token,
					COALESCE(paused, 0) as paused,
					COALESCE(priority, 0) as priority,
					COALESCE(auto_fallback_enabled, 0) as auto_fallback_enabled,
					custom_endpoint,
					COALESCE(auto_pause_on_overage_enabled, 0) as auto_pause_on_overage_enabled,
					COALESCE(peak_hours_pause_enabled, 0) as peak_hours_pause_enabled,
					COALESCE(codex_credit_drain_enabled, 0) as codex_credit_drain_enabled,
					COALESCE(codex_auto_redeem_enabled, 0) as codex_auto_redeem_enabled,
					codex_auto_redeem_wait_for_refill,
					codex_auto_redeem_on_demand,
					COALESCE(public_value_enabled, 0) as public_value_enabled,
					public_value_label,
					public_value_plan,
					renewal_date,
					renewal_interval,
					subscription_active_until,

					model_mappings,
					cross_region_mode,
					billing_type,
					pause_reason,
					extra_usage_holds,
					overage_billed_at,
					overage_billed_family,
					-- API-key accounts never expire: expires_at is NULL (no expiry),
					-- not 0 (already expired). Treat NULL as valid so a freshly
					-- created static-key account does not immediately list as expired.
					CASE
						WHEN expires_at IS NULL OR expires_at > ? THEN 1
						ELSE 0
					END as token_valid,
					CASE
						WHEN rate_limited_until > ? THEN 1
						ELSE 0
					END as rate_limited,
					CASE
						WHEN session_start IS NOT NULL AND ? - session_start < ? THEN
							'Active: ' || session_request_count || ' reqs'
						ELSE '-'
					END as session_info
				FROM accounts
				ORDER BY priority DESC, request_count DESC
			`,
			[now, now, now, sessionDuration],
		);

		// Ask the active load-balancing strategy which account it would pick
		// next from the same in-memory snapshot we use to build the response —
		// querying again would open a race window where isPrimary could land
		// on a row whose paused/rate-limited fields the same response shows
		// as blocked. Only the fields peek reads are mapped here; the rest of
		// the Account interface is unused at peek time.
		// Routing also excludes spent capacity, which peek does not see.
		const hasSpentCapacity = (a: (typeof accounts)[number]): boolean => {
			const provider = a.provider ?? "";
			if (
				provider === "anthropic" &&
				a.auto_pause_on_overage_enabled &&
				liveExtraUsageHolds(
					parseExtraUsageHoldState(a.extra_usage_holds),
					now,
				).some((hold) => hold.scope === "account")
			) {
				return true;
			}
			const snapshot = usageCache.getSnapshot(a.id);
			return (
				snapshot !== null &&
				!evaluateHardCapacity(snapshot.data, {
					requestModel: null,
					observedAt: snapshot.observedAt,
					provider,
					now,
					creditDrainActive: isCodexCreditDrainActive(
						{
							id: a.id,
							provider,
							codex_credit_drain_enabled: a.codex_credit_drain_enabled === 1,
						},
						now,
					),
				}).eligible
			);
		};
		const primaryId = strategy
			? strategy.peek(
					accounts
						.filter((a) => !hasSpentCapacity(a))
						.map(
							(a) =>
								({
									id: a.id,
									provider: a.provider ?? "",
									paused: !!a.paused,
									requires_reauth: a.pause_reason === PAUSE_REASON_NEEDS_REAUTH,
									// pause_reason and rate_limit_reset feed wouldAutoUnpause —
									// without them peek() can't simulate the auto-unpause that
									// select() performs on safe-reason paused accounts whose
									// upstream window has reset.
									pause_reason: a.pause_reason ?? null,
									rate_limited_until: a.rate_limited_until
										? Number(a.rate_limited_until)
										: null,
									rate_limit_reset: a.rate_limit_reset
										? Number(a.rate_limit_reset)
										: null,
									session_start: a.session_start
										? Number(a.session_start)
										: null,
									priority: a.priority,
									auto_fallback_enabled: !!a.auto_fallback_enabled,
									codex_credit_drain_enabled:
										a.codex_credit_drain_enabled === 1,
								}) as Account,
						),
				)
			: null;

		// Session-window token totals only for providers with session-based limits
		const sessionStatsById = await readSessionStats(
			accounts
				.filter(
					(a) =>
						requiresSessionDurationTracking(a.provider ?? "") &&
						a.session_start,
				)
				.map((a) => ({ id: a.id, session_start: Number(a.session_start) })),
		);

		const bankedResetsById = await loadBankedResets(dbOps, accounts, now).catch(
			(error) => {
				log.warn(
					"Failed to read banked resets:",
					error instanceof Error ? error.message : String(error),
				);
				return new Map<string, BankedResets>();
			},
		);

		const response: AccountResponse[] = await Promise.all(
			accounts.map(async (account) => {
				// Get usage data from cache for providers that expose account-page quota or credit data
				const cachedUsageData = usageCache.get(account.id);
				let usageData: FullUsageData | null =
					cachedUsageData as FullUsageData | null;
				if (account.provider === "codex") {
					usageData = await getCachedOrPersistedCodexUsage(
						dbOps,
						account.id,
						account.name,
						usageData,
						recoverCodexPayloads,
					);
				} else if (account.provider === "anthropic" && !usageData) {
					usageData = await getPersistedAnthropicUsage(
						dbOps,
						account.id,
						account.name,
					);
				}
				let usageUtilization: number | null = null;
				let usageWindow: string | null = null;
				let fullUsageData: FullUsageData | null = null;
				let usageThrottledUntil: number | null = null;
				let usageThrottledWindows: string[] = [];

				if (
					(account.provider === "anthropic" || account.provider === "codex") &&
					usageData
				) {
					const isAnthropicStyleData =
						("five_hour" in usageData && "seven_day" in usageData) ||
						Array.isArray((usageData as { limits?: unknown }).limits);
					if (isAnthropicStyleData) {
						try {
							usageUtilization = getRepresentativeUtilization(
								usageData as UsageData,
							);
							usageWindow = getRepresentativeWindow(usageData as UsageData);
							fullUsageData = usageData as FullUsageData;
						} catch (error) {
							log.warn(
								`Failed to process ${account.provider} usage data for account ${account.id}:`,
								error instanceof Error ? error.message : String(error),
							);
						}
					}
				} else if (account.provider === "nanogpt" && usageData) {
					const isNanoGPTData =
						"active" in usageData &&
						"daily" in usageData &&
						"monthly" in usageData;
					if (isNanoGPTData) {
						try {
							const {
								getRepresentativeNanoGPTUtilization,
								getRepresentativeNanoGPTWindow,
							} = require("@hov-router/providers");
							usageUtilization = getRepresentativeNanoGPTUtilization(usageData);
							usageWindow = getRepresentativeNanoGPTWindow(usageData);
							fullUsageData = usageData as FullUsageData;
						} catch (error) {
							log.warn(
								`Failed to process NanoGPT usage data for account ${account.name}:`,
								error,
							);
						}
					}
				} else if (account.provider === "zai" && usageData) {
					const isZaiData =
						"time_limit" in usageData || "tokens_limit" in usageData;
					if (isZaiData) {
						try {
							const {
								getRepresentativeZaiUtilization,
								getRepresentativeZaiWindow,
							} = require("@hov-router/providers");
							usageUtilization = getRepresentativeZaiUtilization(usageData);
							usageWindow = getRepresentativeZaiWindow(usageData);
							fullUsageData = usageData as FullUsageData;
						} catch (error) {
							log.warn(
								`Failed to process Zai usage data for account ${account.name}:`,
								error,
							);
						}
					}
				} else if (account.provider === "kilo" && usageData) {
					const isKiloData = "remainingUsd" in usageData;
					if (isKiloData) {
						try {
							const {
								getRepresentativeKiloUtilization,
								getRepresentativeKiloWindow,
							} = require("@hov-router/providers");
							usageUtilization = getRepresentativeKiloUtilization(usageData);
							usageWindow = getRepresentativeKiloWindow(usageData);
							fullUsageData = usageData as FullUsageData;
						} catch (error) {
							log.warn(
								`Failed to process Kilo usage data for account ${account.name}:`,
								error,
							);
						}
					}
				} else if (account.provider === "alibaba-coding-plan" && usageData) {
					const isAlibabaData =
						"five_hour" in usageData && "weekly" in usageData;
					if (isAlibabaData) {
						try {
							const {
								getRepresentativeAlibabaCodingPlanUtilization,
								getRepresentativeAlibabaCodingPlanWindow,
							} = require("@hov-router/providers");
							usageUtilization =
								getRepresentativeAlibabaCodingPlanUtilization(usageData);
							usageWindow = getRepresentativeAlibabaCodingPlanWindow(usageData);
							fullUsageData = usageData as FullUsageData;
						} catch (error) {
							log.warn(
								`Failed to process Alibaba Coding Plan usage data for account ${account.name}:`,
								error,
							);
						}
					}
				} else if (account.provider === "xai" && usageData) {
					// xAI/Grok usage data - Grok Build credits from gRPC-web billing probe
					const isXaiData = "credits" in usageData;
					if (isXaiData) {
						try {
							const {
								getRepresentativeXaiUtilization,
								getRepresentativeXaiWindow,
							} = require("@hov-router/providers");
							usageUtilization = getRepresentativeXaiUtilization(usageData);
							usageWindow = getRepresentativeXaiWindow(usageData);
							fullUsageData = usageData as FullUsageData;
						} catch (error) {
							log.warn(
								`Failed to process xAI usage data for account ${account.name}:`,
								error,
							);
						}
					}
				} else if (account.provider === "minimax" && usageData) {
					// Minimax Token Plan usage data — 5h/7d windows from /v1/token_plan/remains
					const isMinimaxData =
						"five_hour" in usageData || "seven_day" in usageData;
					if (isMinimaxData) {
						try {
							const {
								getRepresentativeMinimaxUtilization,
								getRepresentativeMinimaxWindow,
							} = require("@hov-router/providers");
							usageUtilization = getRepresentativeMinimaxUtilization(usageData);
							usageWindow = getRepresentativeMinimaxWindow(usageData);
							fullUsageData = usageData as FullUsageData;
						} catch (error) {
							log.warn(
								`Failed to process Minimax usage data for account ${account.name}:`,
								error,
							);
						}
					}
				}

				// Resolved once per row and reused by the throttle display and the
				// status label so both agree with routing.
				const creditDrainActive = isCodexCreditDrainActive(
					{
						id: account.id,
						provider: account.provider ?? "",
						codex_credit_drain_enabled:
							account.codex_credit_drain_enabled === 1,
					},
					now,
				);
				const usageThrottleSettings = {
					fiveHourEnabled: config.getUsageThrottlingFiveHourEnabled(),
					weeklyEnabled: config.getUsageThrottlingWeeklyEnabled(),
				};
				if (
					(usageThrottleSettings.fiveHourEnabled ||
						usageThrottleSettings.weeklyEnabled) &&
					fullUsageData
				) {
					const usageThrottleStatus = getUsageThrottleStatus(
						fullUsageData as AnyUsageData,
						usageThrottleSettings,
						now,
						// Display path: surface ALL per-model caps (m3 amber highlight);
						// routing-side model matching happens in proxy.ts only.
						{ scopedMode: "all", creditDrainActive },
					);
					usageThrottledUntil = usageThrottleStatus.throttleUntil;
					usageThrottledWindows = usageThrottleStatus.throttledWindows;
				}

				// Computed after usage resolution so an exhausted usage window can
				// outrank stale header snapshots and the bare "OK" default
				// (incident 2026-07-09: 100% weekly utilization displayed as "OK").
				const representativeUtilization =
					getRepresentativeUtilizationForProvider(
						// FullUsageData is the http-api display shape (nullable
						// utilization); the provider helpers read the same fields.
						fullUsageData as AnyUsageData | null,
						account.provider ?? "anthropic",
					) ?? usageUtilization;
				const representativeResetMs = getRepresentativeUsageResetMs(
					fullUsageData,
					account.provider ?? "anthropic",
				);
				const creditDrainServing =
					creditDrainActive &&
					isUsageExhausted(
						representativeUtilization,
						representativeResetMs,
						now,
					);
				const rateLimitStatus = computeRateLimitStatusDisplay(
					{
						rate_limit_status: account.rate_limit_status ?? null,
						rate_limit_reset: account.rate_limit_reset
							? Number(account.rate_limit_reset)
							: null,
						rate_limited_until: account.rate_limited_until
							? Number(account.rate_limited_until)
							: null,
						// The STATUS LABEL must be derived from the same signal that
						// gates admission, not from the display utilization: the
						// latter includes extra_usage, so a routable account whose
						// overage pool is spent would be labelled usage_exhausted
						// while it happily serves traffic. usageUtilization /
						// usageWindow below still report the pool for display.
						usageUtilization: representativeUtilization,
						// Shared provider-aware derivation (same as /health) — a plain
						// extractUsageResetMs(fullUsageData, usageWindow) silently loses
						// the zai reset because usageWindow is the display label
						// ("five_hour"), not the payload key ("tokens_limit").
						usageResetMs: representativeResetMs,
						creditDrainActive,
					},
					now,
				);

				// Parse model mappings for OpenAI-compatible, Anthropic-compatible, NanoGPT, and OpenRouter providers
				let modelMappings: { [key: string]: string } | null = null;
				if (account.model_mappings) {
					try {
						const parsed = JSON.parse(account.model_mappings);
						// Stored mappings are flat.
						modelMappings = parsed || null;
					} catch {
						// If parsing fails, ignore model mappings
						modelMappings = null;
					}
				}

				return {
					id: account.id,
					name: account.name,
					provider: account.provider || "anthropic",
					requestCount: Number(account.request_count) || 0,
					totalRequests: Number(account.total_requests) || 0,
					lastUsed: account.last_used
						? new Date(Number(account.last_used)).toISOString()
						: null,
					created: new Date(Number(account.created_at)).toISOString(),
					paused: account.paused === 1,
					// pause_reason is the fork's authoritative terminal-auth state.
					requiresReauth: account.pause_reason === PAUSE_REASON_NEEDS_REAUTH,
					pauseReason: account.pause_reason ?? null,
					priority: Number(account.priority) || 0,
					tokenStatus: account.token_valid ? "valid" : "expired",
					tokenExpiresAt: account.expires_at
						? new Date(Number(account.expires_at)).toISOString()
						: null,
					rateLimitStatus,
					rateLimitReset: account.rate_limit_reset
						? new Date(Number(account.rate_limit_reset)).toISOString()
						: null,
					rateLimitRemaining:
						account.rate_limit_remaining != null
							? Number(account.rate_limit_remaining)
							: null,
					rateLimitedUntil: account.rate_limited_until
						? Number(account.rate_limited_until)
						: null,
					rateLimitedReason: toRateLimitReason(account.rate_limited_reason),
					rateLimitedAt:
						account.rate_limited_at != null
							? Number(account.rate_limited_at)
							: null,
					sessionInfo: account.session_info || "",
					autoFallbackEnabled: account.auto_fallback_enabled === 1,
					autoPauseOnOverageEnabled:
						account.auto_pause_on_overage_enabled === 1,
					...(account.provider === "anthropic"
						? extraUsageFields(account, usageCache.getSnapshot(account.id), now)
						: {}),
					peakHoursPauseEnabled: account.peak_hours_pause_enabled === 1,
					codexCreditDrainEnabled: account.codex_credit_drain_enabled === 1,
					codexAutoRedeemEnabled:
						Number(account.codex_auto_redeem_enabled) === 1,
					codexAutoRedeemWaitForRefill:
						Number(account.codex_auto_redeem_wait_for_refill) === 1,
					codexAutoRedeemOnDemand:
						Number(account.codex_auto_redeem_on_demand) === 1,
					publicValueEnabled: Number(account.public_value_enabled) === 1,
					publicValueLabel: account.public_value_label ?? null,
					publicValuePlan: account.public_value_plan ?? null,
					renewalDate: account.renewal_date ?? null,
					renewalInterval: account.renewal_interval ?? null,
					subscriptionActiveUntil:
						account.subscription_active_until == null
							? null
							: Number(account.subscription_active_until),
					codexCreditDrainActive: creditDrainActive,
					codexCreditDrainServing: creditDrainServing,
					...(bankedResetsById.has(account.id)
						? { bankedResets: bankedResetsById.get(account.id) }
						: {}),
					customEndpoint: account.custom_endpoint,
					modelMappings,
					usageUtilization,
					usageWindow,
					// The window actually closest to blocking this account, including
					// per-model caps. `usageUtilization` above is the routing-side
					// number and deliberately excludes them, so on 2026-08-11 the
					// dashboard read 64-92% while `seven_day_fable` sat at 100% and
					// the Fable lane was unroutable. Display-only — see
					// getBindingConstraint.
					bindingConstraint: usageData
						? getBindingConstraint(usageData as AnyUsageData)
						: null,
					usageData: fullUsageData, // Full usage data for UI
					usageRateLimitedUntil: usageCache.getRateLimitedUntil(account.id),
					usageOrgRefusedAt: usageCache.getOrgRefusedAt(account.id),
					// Held as account-status reads it: benched now, or lapsed with no
					// served request since to clear rate_limited_at.
					verificationUrl:
						account.rate_limited_reason === "account_verification_required" &&
						(account.rate_limited_at != null ||
							Number(account.rate_limited_until) > now)
							? (verificationHoldUrls.get(account.id) ?? null)
							: null,
					usageThrottledUntil,
					usageThrottledWindows,
					hasRefreshToken:
						!!account.refresh_token &&
						account.refresh_token !== account.access_token, // API-key providers store key in both fields
					crossRegionMode: account.cross_region_mode,
					billingType: account.billing_type,
					sessionStats: sessionStatsById.get(account.id)?.stats ?? null,
					sessionStatsAsOf: sessionStatsById.get(account.id)?.asOf ?? null,
					sessionStatsUnavailable:
						sessionStatsById.get(account.id)?.unavailable ?? false,
					isPrimary: account.id === primaryId,
				};
			}),
		);

		return jsonResponse(response);
	};
}

export function createAccountPriorityUpdateHandler(dbOps: DatabaseOperations) {
	return async (req: Request, accountId: string): Promise<Response> => {
		try {
			const body = await req.json();
			rejectRetiredModelMappingInput(body);

			// Validate priority input using the centralized validation function
			// Check if priority is provided (required)
			if (body.priority === undefined || body.priority === null) {
				return errorResponse(BadRequest("Priority is required"));
			}
			const priority = validatePriority(body.priority, "priority");

			const db = dbOps.getAdapter();
			const account = await db.getMain<{ id: string }>(
				"SELECT id FROM accounts WHERE id = ?",
				[accountId],
			);

			if (!account) {
				return errorResponse(NotFound("Account not found"));
			}

			await dbOps.updateAccountPriority(accountId, priority);

			return jsonResponse({ success: true, priority });
		} catch (_error) {
			return errorResponse(
				InternalServerError("Failed to update account priority"),
			);
		}
	};
}

/**
 * Reject an add whose (name, provider, custom_endpoint) tuple already
 * has a row. Mirrors the rename handler's "is already taken" error
 * style at `createAccountRenameHandler` so duplicate accounts are
 * rejected consistently across add and rename paths.
 *
 * `customEndpoint` is treated as NULL-equivalent to empty string so that
 * two Anthropic console accounts (which never set a custom endpoint)
 * collide on name as expected. Returns the response to send back, or
 * `null` if the name is available.
 *
 * This is the friendly fast-path: the atomic uniqueness guarantee comes
 * from the DB-level UNIQUE index
 * `idx_accounts_unique_name_provider_endpoint` enforced on every INSERT.
 * Concurrent adds that race past this SELECT are still rejected at the
 * INSERT via `isUniqueConstraintError` below — see Greptile P1.
 */
async function assertAccountNameAvailable(
	dbOps: DatabaseOperations,
	name: string,
	provider: string,
	customEndpoint: string | null,
): Promise<Response | null> {
	const db = dbOps.getAdapter();
	const existing = await db.getMain<{ id: string }>(
		`SELECT id FROM accounts
		 WHERE name = ?
		   AND provider = ?
		   AND COALESCE(custom_endpoint, '') = COALESCE(?, '')`,
		[name, provider, customEndpoint],
	);
	if (existing) {
		return errorResponse(BadRequest(`Account name '${name}' is already taken`));
	}
	return null;
}

/**
 * SQLite surfaces a UNIQUE-constraint violation as an Error whose message
 * contains "UNIQUE constraint failed:". Map it to the same BadRequest the
 * pre-check returns so callers see a consistent 400 regardless of which
 * side of the race the second add loses on.
 *
 * Keeping the pre-check is intentional: it gives a clean 400 for the
 * common sequential case without a wasted INSERT round-trip, and lets
 * us attach the friendly "Account name '<name>' is already taken" copy
 * that points at the field the user just typed. The DB constraint is the
 * authoritative gate; this catch is what makes the add path survive
 * concurrent callers (different processes, network-attached SQLite,
 * future async adapters, or any INSERT site that bypasses the pre-check
 * — cli-commands, oauth-flow, dashboard-web, etc.).
 */
function isUniqueConstraintError(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	return error.message.includes("UNIQUE constraint failed");
}

/**
 * Create an account add handler (manual token addition)
 * This is primarily used for adding accounts with existing tokens
 * For OAuth flow, use the OAuth handlers
 */
export function createAccountAddHandler(
	dbOps: DatabaseOperations,
	_config: Config,
) {
	return async (req: Request): Promise<Response> => {
		try {
			const body = await req.json();
			rejectRetiredModelMappingInput(body);

			const name = validateString(body.name, "name", {
				required: true,
				minLength: 1,
				maxLength: 100,
				pattern: patterns.accountName,
				patternErrorMessage:
					"can only contain letters, numbers, spaces, hyphens, underscores, and dots",
				transform: sanitizers.trim,
			});

			if (!name) {
				return errorResponse(BadRequest("Account name is required"));
			}

			const accessToken = validateString(body.accessToken, "accessToken", {
				required: true,
				minLength: 1,
			});

			const refreshToken = validateString(body.refreshToken, "refreshToken", {
				required: true,
				minLength: 1,
			});

			if (!accessToken || !refreshToken) {
				return errorResponse(
					BadRequest("Access token and refresh token are required"),
				);
			}

			const provider =
				validateString(body.provider, "provider", {
					allowedValues: ["anthropic"] as const,
				}) || "anthropic";

			const priority =
				validateNumber(body.priority, "priority", {
					min: 0,
					max: 100,
					integer: true,
				}) || 0;

			// Validate custom endpoint
			// TODO: Support custom endpoints for Claude API (console) accounts for enterprise users
			// This is needed for enterprises that have their own Anthropic API deployments
			const customEndpoint = validateString(
				body.customEndpoint || null,
				"customEndpoint",
				{
					required: false,
					transform: (value: string) => {
						if (!value) return "";
						const trimmed = value.trim();
						if (!trimmed) return "";
						// Validate URL format
						try {
							new URL(trimmed);
							return trimmed;
						} catch {
							throw new Error("Invalid URL format");
						}
					},
				},
			);

			try {
				// Reject adds that would collide with an existing row on
				// (name, provider, custom_endpoint). Mirrors the rename handler
				// collision check so duplicate accounts cannot be created via
				// this path.
				const conflict = await assertAccountNameAvailable(
					dbOps,
					name,
					provider,
					customEndpoint || null,
				);
				if (conflict) return conflict;

				// Add account directly to database
				const accountId = crypto.randomUUID();
				const now = Date.now();

				await dbOps.getAdapter().run(
					`INSERT INTO accounts (
						id, name, provider, refresh_token, access_token,
						created_at, request_count, total_requests, priority, custom_endpoint
					) VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?, ?)`,
					[
						accountId,
						name,
						provider,
						refreshToken,
						accessToken,
						now,
						priority,
						customEndpoint || null,
					],
				);

				return accountCreatedResponse(accountId, {
					message: `Account ${name} added successfully`,
					priority,
				});
			} catch (error) {
				if (
					error instanceof Error &&
					error.message.includes("already exists")
				) {
					return errorResponse(BadRequest(error.message));
				}
				if (isUniqueConstraintError(error)) {
					// Concurrent caller raced past assertAccountNameAvailable
					// and lost on the DB UNIQUE index. Surface the same 400 the
					// pre-check would have produced so the response shape is
					// identical across the two paths.
					return errorResponse(
						BadRequest(`Account name '${name}' is already taken`),
					);
				}
				return errorResponse(InternalServerError((error as Error).message));
			}
		} catch (error) {
			log.error("Account add error:", error);
			return errorResponse(
				error instanceof Error ? error : new Error("Failed to add account"),
			);
		}
	};
}

/**
 * Create an account remove handler
 *
 * The URL is `/api/accounts/:id` where `:id` is the account row id. The
 * router already extracts the third path segment as `accountId`. The
 * confirm-string safety UX is preserved by looking up the account's name
 * via id, then comparing the submitted `confirm` against that name.
 * Deletion is then dispatched via the id-keyed path on the CLI commands
 * layer (`removeAccountById`) so a shared name never cascades.
 */
export function createAccountRemoveHandler(dbOps: DatabaseOperations) {
	return async (req: Request, accountId: string): Promise<Response> => {
		try {
			// Parse and validate confirmation
			const body = await req.json();
			rejectRetiredModelMappingInput(body);

			const confirm = validateString(body.confirm, "confirm", {
				required: true,
			});

			// Resolve the account by id so we can compare `confirm` against
			// the actual stored name (defence-in-depth: a typo in the URL
			// segment should fail with 404, not silently succeed).
			const db = dbOps.getAdapter();
			const account = await db.getMain<{ name: string }>(
				"SELECT name FROM accounts WHERE id = ?",
				[accountId],
			);

			if (!account) {
				return errorResponse(NotFound("Account not found"));
			}

			if (confirm !== account.name) {
				return errorResponse(
					BadRequest("Confirmation string does not match account name", {
						confirmationRequired: true,
					}),
				);
			}

			const result = await cliCommands.removeAccountById(dbOps, accountId);

			if (!result.success) {
				return errorResponse(NotFound(result.message));
			}

			// Stop usage polling and clear all cached state for the removed
			// account to prevent memory leaks. `delete()` only clears the cache
			// entry — `stopPolling()` also clears the timer and tracking maps,
			// otherwise the poll loop keeps rescheduling itself forever.
			usageCache.stopPolling(accountId);

			// A removed account must leave the public value feed immediately, not
			// when its 60 s cache entry expires.
			bumpPublicRosterGeneration();

			// Also clear token-manager state (in-flight refresh, failure/backoff
			// counters) for the removed account — otherwise it lingers until the
			// 5-minute TTL sweep or the 1000-entry cap evicts it.
			clearAccountRefreshCache(accountId);

			// And retire every server's usage polling for the removed account —
			// otherwise its timers keep firing until server shutdown.
			clearAccountRemovalTrackingForAccount(accountId);

			// Retire cached model lists and any in-flight discovery for this exact id.
			// A same-ID replacement must fetch its own model list rather than inherit
			// state published by the deleted account's pending request.
			clearCodexModelCacheForAccount(accountId);
			clearOpenAICompatibleModelCacheForAccount(accountId);

			// Clear provider usage and account-scoped depletion evidence only after
			// deletion succeeds; reload/reauth must retain both owners.
			usageCache.delete(accountId);

			// Deletion is the only lifecycle transition that proves no live account
			// can still own this rotation. Reload and re-auth must retain it.
			clearPendingRotationForDeletedAccount(accountId);

			return jsonResponse({
				success: true,
				message: result.message,
			});
		} catch (error) {
			return errorResponse(
				error instanceof Error ? error : new Error("Failed to remove account"),
			);
		}
	};
}

export function createAccountPauseHandler(dbOps: DatabaseOperations) {
	return async (_req: Request, accountId: string): Promise<Response> => {
		try {
			// Get account name by ID
			const db = dbOps.getAdapter();
			const account = await db.getMain<{ name: string }>(
				"SELECT name FROM accounts WHERE id = ?",
				[accountId],
			);

			if (!account) {
				return errorResponse(NotFound("Account not found"));
			}

			const result = await cliCommands.pauseAccount(dbOps, account.name);

			if (!result.success) {
				return errorResponse(BadRequest(result.message));
			}

			return jsonResponse({
				success: true,
				message: result.message,
			});
		} catch (error) {
			return errorResponse(
				error instanceof Error ? error : new Error("Failed to pause account"),
			);
		}
	};
}

export function createAccountResumeHandler(dbOps: DatabaseOperations) {
	return async (_req: Request, accountId: string): Promise<Response> => {
		try {
			// Get account name by ID
			const db = dbOps.getAdapter();
			const account = await db.getMain<{ name: string }>(
				"SELECT name FROM accounts WHERE id = ?",
				[accountId],
			);

			if (!account) {
				return errorResponse(NotFound("Account not found"));
			}

			const result = await cliCommands.resumeAccount(dbOps, account.name);

			if (!result.success) {
				if (result.code === REAUTHENTICATION_REQUIRED_CODE) {
					return errorResponse(
						BadRequest(result.message, {
							code: REAUTHENTICATION_REQUIRED_CODE,
							pauseReason: PAUSE_REASON_NEEDS_REAUTH,
						}),
					);
				}
				return errorResponse(BadRequest(result.message));
			}

			return jsonResponse({
				success: true,
				message: result.message,
			});
		} catch (error) {
			return errorResponse(
				error instanceof Error ? error : new Error("Failed to resume account"),
			);
		}
	};
}

export function createAccountRenameHandler(dbOps: DatabaseOperations) {
	return async (req: Request, accountId: string): Promise<Response> => {
		try {
			const body = await req.json();
			rejectRetiredModelMappingInput(body);

			const newName = validateString(body.name, "name", {
				required: true,
				minLength: 1,
				maxLength: 100,
				pattern: patterns.accountName,
				patternErrorMessage:
					"can only contain letters, numbers, spaces, hyphens, underscores, and dots",
				transform: sanitizers.trim,
			});

			if (!newName) {
				return errorResponse(BadRequest("New account name is required"));
			}

			// Check if account exists
			const db = dbOps.getAdapter();
			const account = await db.getMain<{ name: string }>(
				"SELECT name FROM accounts WHERE id = ?",
				[accountId],
			);

			if (!account) {
				return errorResponse(NotFound("Account not found"));
			}

			// Check if new name is already taken
			const existingAccount = await db.getMain<{ id: string }>(
				"SELECT id FROM accounts WHERE name = ? AND id != ?",
				[newName, accountId],
			);

			if (existingAccount) {
				return errorResponse(
					BadRequest(`Account name '${newName}' is already taken`),
				);
			}

			// Serialise with public-value writes: a rename must never leave a
			// published account whose public label reveals its new name.
			const refused = await runExclusiveRosterWrite(async () => {
				const current = await dbOps.getAccount(accountId);
				if (!current) return errorResponse(NotFound("Account not found"));
				const published = current.public_value_enabled === true;
				if (
					published &&
					(typeof current.public_value_label !== "string" ||
						labelRevealsAccount(current.public_value_label, {
							id: current.id,
							name: newName,
						}))
				)
					return errorResponse(
						BadRequest(
							"Cannot rename a published account to a name contained in its public label. Change or unpublish the label first.",
						),
					);
				if (published) bumpPublicRosterGeneration();
				try {
					await dbOps.renameAccount(accountId, newName);
				} finally {
					if (published) bumpPublicRosterGeneration();
				}
				return null;
			});
			if (refused) return refused;

			return jsonResponse({
				success: true,
				message: `Account renamed from '${account.name}' to '${newName}'`,
				newName,
			});
		} catch (error) {
			log.error("Account rename error:", error);
			return errorResponse(
				error instanceof Error ? error : new Error("Failed to rename account"),
			);
		}
	};
}

/**
 * Validate the optional `paused` flag of an API-key account-create body and
 * return the `paused` / `pause_reason` column values for the same INSERT that
 * creates the row, so a paused account never exists in a routable state.
 * Omitted means unpaused. A non-boolean value throws a ValidationError (400).
 */
function parseCreatePaused(body: Record<string, unknown>): {
	paused: 0 | 1;
	pauseReason: "manual" | null;
} {
	const paused = validateBoolean(body.paused, "paused") ?? false;
	return { paused: paused ? 1 : 0, pauseReason: paused ? "manual" : null };
}

export function createZaiAccountAddHandler(dbOps: DatabaseOperations) {
	return async (req: Request): Promise<Response> => {
		try {
			const body = await req.json();
			rejectRetiredModelMappingInput(body);

			const name = validateString(body.name, "name", {
				required: true,
				minLength: 1,
				maxLength: 100,
				pattern: patterns.accountName,
				patternErrorMessage:
					"can only contain letters, numbers, spaces, hyphens, underscores, and dots",
				transform: sanitizers.trim,
			});

			if (!name) {
				return errorResponse(BadRequest("Account name is required"));
			}

			const apiKey = validateString(body.apiKey, "apiKey", {
				required: true,
				minLength: 1,
			});

			if (!apiKey) {
				return errorResponse(BadRequest("API key is required"));
			}

			const priority =
				validateNumber(body.priority, "priority", {
					min: 0,
					max: 100,
					integer: true,
				}) || 0;

			const customEndpoint = validateString(
				body.customEndpoint || null,
				"customEndpoint",
				{
					required: false,
					transform: (value: string) => {
						if (!value) return "";
						const trimmed = value.trim();
						if (!trimmed) return "";
						// Validate URL format
						try {
							new URL(trimmed);
							return trimmed;
						} catch {
							throw new Error("Invalid URL format");
						}
					},
				},
			);

			// Validate model mappings
			let modelMappingsJson: string | null = null;
			if (body.modelMappings && typeof body.modelMappings === "object") {
				const validated = validateAndSanitizeModelMappings(body.modelMappings);
				if (validated) {
					modelMappingsJson = JSON.stringify(validated);
				}
			}

			// Create z.ai account directly in database
			const { paused: createPaused, pauseReason: createPauseReason } =
				parseCreatePaused(body);
			const accountId = crypto.randomUUID();
			const now = Date.now();

			const db = dbOps.getAdapter();

			// Reject duplicate (name, provider, custom_endpoint) — same guard as
			// the manual add handler and the rename collision check.
			const conflict = await assertAccountNameAvailable(
				dbOps,
				name,
				"zai",
				customEndpoint || null,
			);
			if (conflict) return conflict;

			await db.run(
				`INSERT INTO accounts (
					id, name, provider, api_key, refresh_token, access_token,
					expires_at, created_at, request_count, total_requests, priority, custom_endpoint, model_mappings, paused, pause_reason
				) VALUES (?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`,
				[
					accountId,
					name,
					"zai",
					// The key lives in api_key only, as the CLI and the
					// OpenAI-compatible handler store it. Mirroring it into the token
					// columns left the boot migration a row to rewrite, and a start
					// must not need a disk write (#827).
					apiKey,
					now,
					0,
					0,
					priority,
					customEndpoint || null,
					modelMappingsJson,
					createPaused,
					createPauseReason,
				],
			);

			log.info(
				`Successfully added z.ai account: ${name} (Priority ${priority})`,
			);

			const account = await db.getMain<{
				id: string;
				name: string;
				provider: string;
				request_count: number;
				total_requests: number;
				last_used: number | null;
				created_at: number;
				expires_at: number | null;
				refresh_token: string;
				paused: number;
			}>(
				`SELECT
					id, name, provider, request_count, total_requests,
					last_used, created_at, expires_at, refresh_token,
					COALESCE(paused, 0) as paused
				FROM accounts WHERE id = ?`,
				[accountId],
			);

			if (!account) {
				return errorResponse(
					InternalServerError("Failed to retrieve created account"),
				);
			}

			return accountCreatedResponse(accountId, {
				message: `z.ai account '${name}' added successfully`,
				account: {
					id: account.id,
					name: account.name,
					provider: account.provider,
					requestCount: account.request_count,
					totalRequests: account.total_requests,
					lastUsed: account.last_used
						? new Date(account.last_used).toISOString()
						: null,
					created: new Date(account.created_at).toISOString(),
					paused: account.paused === 1,
					priority: priority,
					tokenStatus: "valid" as const,
					// A static key never expires: expires_at is NULL in this row shape.
					tokenExpiresAt: account.expires_at
						? new Date(account.expires_at).toISOString()
						: null,
					rateLimitStatus: "OK",
					rateLimitReset: null,
					rateLimitRemaining: null,
					rateLimitedUntil: null,
					sessionInfo: "No active session",
					hasRefreshToken: false,
				},
			});
		} catch (error) {
			log.error("z.ai account creation error:", error);
			if (isUniqueConstraintError(error)) {
				return errorResponse(
					BadRequest(`Account name '${name}' is already taken`),
				);
			}
			return errorResponse(
				error instanceof Error
					? error
					: new Error("Failed to create z.ai account"),
			);
		}
	};
}

export function createOpenAIAccountAddHandler(dbOps: DatabaseOperations) {
	return async (req: Request): Promise<Response> => {
		try {
			const body = await req.json();
			rejectRetiredModelMappingInput(body);

			const name = validateString(body.name, "name", {
				required: true,
				minLength: 1,
				maxLength: 100,
				pattern: patterns.accountName,
				patternErrorMessage:
					"can only contain letters, numbers, spaces, hyphens, underscores, and dots",
				transform: sanitizers.trim,
			});

			if (!name) {
				return errorResponse(BadRequest("Account name is required"));
			}

			const apiKey = validateString(body.apiKey, "apiKey", {
				required: true,
				minLength: 1,
			});

			if (!apiKey) {
				return errorResponse(BadRequest("API key is required"));
			}

			// Validate custom endpoint (required for OpenAI-compatible)
			const customEndpoint = validateString(
				body.customEndpoint,
				"customEndpoint",
				{
					required: true,
					transform: (value: string) => {
						const trimmed = value.trim();
						// Validate URL format
						try {
							new URL(trimmed);
							return trimmed;
						} catch {
							throw new Error("Invalid URL format");
						}
					},
				},
			);

			if (!customEndpoint) {
				return errorResponse(BadRequest("Endpoint URL is required"));
			}

			const priority =
				validateNumber(body.priority, "priority", {
					min: 0,
					max: 100,
					integer: true,
				}) || 0;

			// Handle model mappings
			const modelMappings = validateModelMappings(
				body.modelMappings ?? {},
				"modelMappings",
			);
			const finalModelMappings =
				Object.keys(modelMappings).length > 0
					? JSON.stringify(modelMappings)
					: null;

			// Optional paused-at-creation flag for the Vercel AI Gateway
			// quarantine recipe (PR #236): create the account already paused so
			// it cannot receive traffic until it has been canaried. Defaults to
			// false (the historical behaviour — row is immediately route-eligible).
			const { paused: createPaused, pauseReason: createPauseReason } =
				parseCreatePaused(body);

			// Create account
			const accountId = crypto.randomUUID();
			const now = Date.now();

			const db = dbOps.getAdapter();

			const conflict = await assertAccountNameAvailable(
				dbOps,
				name,
				"openai-compatible",
				customEndpoint || null,
			);
			if (conflict) return conflict;

			await db.run(
				`INSERT INTO accounts (
					id, name, provider, api_key, refresh_token, access_token,
					expires_at, created_at, request_count, total_requests, priority, custom_endpoint, model_mappings,
					paused, pause_reason
				) VALUES (?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`,
				[
					accountId,
					name,
					"openai-compatible",
					apiKey,
					// API-key providers store the credential in api_key only. Mirroring
					// it into refresh_token/access_token/expires_at is the legacy shape
					// that deriveComboRouteClass only tolerates for backward
					// compatibility; the CLI creation path already writes NULL here.
					// R1: both creation surfaces must produce the same credential row.
					now,
					0,
					0,
					priority,
					customEndpoint,
					finalModelMappings,
					createPaused,
					createPauseReason,
				],
			);

			log.info(
				`Successfully added OpenAI-compatible account: ${name} (Priority ${priority})`,
			);

			const account = await db.getMain<{
				id: string;
				name: string;
				provider: string;
				request_count: number;
				total_requests: number;
				last_used: number | null;
				created_at: number;
				expires_at: number | null;
				refresh_token: string;
				paused: number;
			}>(
				`SELECT
					id, name, provider, request_count, total_requests,
					last_used, created_at, expires_at, refresh_token,
					COALESCE(paused, 0) as paused
				FROM accounts WHERE id = ?`,
				[accountId],
			);

			if (!account) {
				throw new Error("Failed to retrieve created account");
			}

			return accountCreatedResponse(accountId, {
				message: `OpenAI-compatible account '${name}' added successfully`,
				account: {
					id: account.id,
					name: account.name,
					provider: account.provider,
					requestCount: account.request_count,
					totalRequests: account.total_requests,
					lastUsed: account.last_used
						? new Date(account.last_used).toISOString()
						: null,
					created: new Date(account.created_at).toISOString(),
					paused: account.paused === 1,
					priority: priority,
					tokenStatus: "valid" as const,
					// Static-key accounts never expire; expires_at is NULL in the
					// canonical row shape (matches the CLI creation path).
					tokenExpiresAt: account.expires_at
						? new Date(account.expires_at).toISOString()
						: null,
					rateLimitStatus: "OK",
					rateLimitReset: null,
					rateLimitRemaining: null,
					rateLimitedUntil: null,
					sessionInfo: "No active session",
					customEndpoint: customEndpoint,
					hasRefreshToken: false,
				},
			});
		} catch (error) {
			log.error("OpenAI-compatible account creation error:", error);
			if (isUniqueConstraintError(error)) {
				return errorResponse(
					BadRequest(`Account name '${name}' is already taken`),
				);
			}
			return errorResponse(
				error instanceof Error
					? error
					: new Error("Failed to create OpenAI-compatible account"),
			);
		}
	};
}

export function createVertexAIAccountAddHandler(dbOps: DatabaseOperations) {
	return async (req: Request): Promise<Response> => {
		try {
			const body = await req.json();
			rejectRetiredModelMappingInput(body);

			const name = validateString(body.name, "name", {
				required: true,
				minLength: 1,
				maxLength: 100,
				pattern: patterns.accountName,
				patternErrorMessage:
					"can only contain letters, numbers, spaces, hyphens, underscores, and dots",
				transform: sanitizers.trim,
			});

			if (!name) {
				return errorResponse(BadRequest("Account name is required"));
			}

			const projectId = validateVertexProjectId(body.projectId, "projectId");
			const region = validateVertexRegion(body.region, "region");

			const priority = validatePriority(body.priority);

			// Store project ID and region in custom_endpoint as JSON
			const vertexConfig = JSON.stringify({
				projectId,
				region,
			});

			// Create Vertex AI account directly in database
			const { paused: createPaused, pauseReason: createPauseReason } =
				parseCreatePaused(body);
			const accountId = crypto.randomUUID();
			const now = Date.now();
			const db = dbOps.getAdapter();

			const conflict = await assertAccountNameAvailable(
				dbOps,
				name,
				"vertex-ai",
				vertexConfig,
			);
			if (conflict) return conflict;

			await db.run(
				`INSERT INTO accounts (
					id, name, provider, api_key, refresh_token, access_token,
					expires_at, created_at, request_count, total_requests, priority, custom_endpoint, paused, pause_reason
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				[
					accountId,
					name,
					"vertex-ai",
					null, // No API key - uses Google Cloud credentials
					"", // Empty refresh token
					null, // Access token will be fetched on first use
					null, // Expiry will be set on first token refresh
					now,
					0,
					0,
					priority,
					vertexConfig,
					createPaused,
					createPauseReason,
				],
			);

			log.info(
				`Successfully added Vertex AI account: ${name} (Priority ${priority})`,
			);

			const account = await db.getMain<{
				id: string;
				name: string;
				provider: string;
				request_count: number;
				total_requests: number;
				last_used: number | null;
				created_at: number;
				expires_at: number | null;
				refresh_token: string;
				paused: number;
			}>(
				`SELECT
					id, name, provider, request_count, total_requests,
					last_used, created_at, expires_at, refresh_token,
					COALESCE(paused, 0) as paused
				FROM accounts WHERE id = ?`,
				[accountId],
			);

			if (!account) {
				return errorResponse(
					InternalServerError("Failed to retrieve created account"),
				);
			}

			return accountCreatedResponse(accountId, {
				message: `Vertex AI account '${name}' added successfully`,
				account: {
					id: account.id,
					name: account.name,
					provider: account.provider,
					request_count: account.request_count,
					total_requests: account.total_requests,
					last_used: account.last_used,
					created_at: new Date(account.created_at),
					expires_at: account.expires_at ? new Date(account.expires_at) : null,
					tokenStatus: "valid",
					mode: "vertex-ai",
					paused: account.paused === 1,
				},
			});
		} catch (error) {
			log.error("Failed to add Vertex AI account:", error);
			if (error instanceof ValidationError) {
				return errorResponse(BadRequest(error.message));
			}
			if (isUniqueConstraintError(error)) {
				return errorResponse(
					BadRequest(`Account name '${name}' is already taken`),
				);
			}
			return errorResponse(
				InternalServerError(
					error instanceof Error ? error.message : "Failed to add account",
				),
			);
		}
	};
}

export function createMinimaxAccountAddHandler(dbOps: DatabaseOperations) {
	return async (req: Request): Promise<Response> => {
		try {
			const body = await req.json();
			rejectRetiredModelMappingInput(body);

			const name = validateString(body.name, "name", {
				required: true,
				minLength: 1,
				maxLength: 100,
				pattern: patterns.accountName,
				patternErrorMessage:
					"can only contain letters, numbers, spaces, hyphens, underscores, and dots",
				transform: sanitizers.trim,
			});

			if (!name) {
				return errorResponse(BadRequest("Account name is required"));
			}

			const apiKey = validateString(body.apiKey, "apiKey", {
				required: true,
				minLength: 1,
			});

			if (!apiKey) {
				return errorResponse(BadRequest("API key is required"));
			}

			const priority =
				validateNumber(body.priority, "priority", {
					min: 0,
					max: 100,
					integer: true,
				}) || 0;

			// Create Minimax account directly in database
			const { paused: createPaused, pauseReason: createPauseReason } =
				parseCreatePaused(body);
			const accountId = crypto.randomUUID();
			const now = Date.now();
			const db = dbOps.getAdapter();

			const conflict = await assertAccountNameAvailable(
				dbOps,
				name,
				"minimax",
				null,
			);
			if (conflict) return conflict;

			await db.run(
				`INSERT INTO accounts (
					id, name, provider, api_key, refresh_token, access_token,
					expires_at, created_at, request_count, total_requests, priority, custom_endpoint, paused, pause_reason
				) VALUES (?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?, ?, ?, ?, ?)`,
				[
					accountId,
					name,
					"minimax",
					// The key lives in api_key only, as the CLI and the
					// OpenAI-compatible handler store it. Mirroring it into the token
					// columns left the boot migration a row to rewrite, and a start
					// must not need a disk write (#827).
					apiKey,
					now,
					0,
					0,
					priority,
					null, // No custom endpoint for Minimax
					createPaused,
					createPauseReason,
				],
			);

			log.info(
				`Successfully added Minimax account: ${name} (Priority ${priority})`,
			);

			const account = await db.getMain<{
				id: string;
				name: string;
				provider: string;
				request_count: number;
				total_requests: number;
				last_used: number | null;
				created_at: number;
				expires_at: number | null;
				refresh_token: string;
				paused: number;
			}>(
				`SELECT
					id, name, provider, request_count, total_requests,
					last_used, created_at, expires_at, refresh_token,
					COALESCE(paused, 0) as paused
				FROM accounts WHERE id = ?`,
				[accountId],
			);

			if (!account) {
				return errorResponse(
					InternalServerError("Failed to retrieve created account"),
				);
			}

			return accountCreatedResponse(accountId, {
				message: `Minimax account '${name}' added successfully`,
				account: {
					id: account.id,
					name: account.name,
					provider: account.provider,
					requestCount: account.request_count,
					totalRequests: account.total_requests,
					lastUsed: account.last_used
						? new Date(account.last_used).toISOString()
						: null,
					created: new Date(account.created_at).toISOString(),
					paused: account.paused === 1,
					priority: priority,
					tokenStatus: "valid" as const,
					// A static key never expires: expires_at is NULL in this row shape.
					tokenExpiresAt: account.expires_at
						? new Date(account.expires_at).toISOString()
						: null,
					rateLimitStatus: "OK",
					rateLimitReset: null,
					rateLimitRemaining: null,
					rateLimitedUntil: null,
					sessionInfo: "No active session",
					hasRefreshToken: false,
				},
			});
		} catch (error) {
			log.error("Minimax account creation error:", error);
			if (isUniqueConstraintError(error)) {
				return errorResponse(
					BadRequest(`Account name '${name}' is already taken`),
				);
			}
			return errorResponse(
				error instanceof Error
					? error
					: new Error("Failed to create Minimax account"),
			);
		}
	};
}

/** Create a DeepSeek API-key account at the provider's fixed endpoint. */
export function createDeepseekAccountAddHandler(dbOps: DatabaseOperations) {
	return async (req: Request): Promise<Response> => {
		try {
			const body = await req.json();
			rejectRetiredModelMappingInput(body);
			const name = validateString(body.name, "name", {
				required: true,
				minLength: 1,
				maxLength: 100,
				pattern: patterns.accountName,
				patternErrorMessage:
					"can only contain letters, numbers, spaces, hyphens, underscores, and dots",
				transform: sanitizers.trim,
			});
			if (!name) return errorResponse(BadRequest("Account name is required"));

			const apiKey = validateString(body.apiKey, "apiKey", {
				required: true,
				minLength: 1,
				transform: sanitizers.trim,
			});
			if (!apiKey) return errorResponse(BadRequest("API key is required"));

			const priority =
				validateNumber(body.priority, "priority", {
					min: 0,
					max: 100,
					integer: true,
				}) || 0;
			let modelMappings: string | null = null;
			if (body.modelMappings !== undefined) {
				if (
					!body.modelMappings ||
					typeof body.modelMappings !== "object" ||
					Array.isArray(body.modelMappings)
				) {
					return errorResponse(BadRequest("Model mappings must be an object"));
				}
				const validated = validateAndSanitizeModelMappings(body.modelMappings);
				if (!validated) {
					return errorResponse(BadRequest("Invalid model mappings"));
				}
				if (Object.keys(validated).length > 0) {
					modelMappings = JSON.stringify(validated);
				}
			}

			const { paused: createPaused, pauseReason: createPauseReason } =
				parseCreatePaused(body);
			const accountId = crypto.randomUUID();
			const now = Date.now();
			const endpoint = "https://api.deepseek.com/anthropic";
			const db = dbOps.getAdapter();
			const conflict = await assertAccountNameAvailable(
				dbOps,
				name,
				"deepseek",
				endpoint,
			);
			if (conflict) return conflict;

			await db.run(
				`INSERT INTO accounts (
					id, name, provider, api_key, refresh_token, access_token,
					expires_at, created_at, request_count, total_requests, priority, custom_endpoint, model_mappings, paused, pause_reason
				) VALUES (?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`,
				[
					accountId,
					name,
					"deepseek",
					apiKey,
					now,
					0,
					0,
					priority,
					endpoint,
					modelMappings,
					createPaused,
					createPauseReason,
				],
			);

			return accountCreatedResponse(accountId, {
				message: `DeepSeek account '${name}' added successfully`,
				account: {
					id: accountId,
					name,
					provider: "deepseek",
					requestCount: 0,
					totalRequests: 0,
					lastUsed: null,
					created: new Date(now).toISOString(),
					paused: createPaused === 1,
					priority,
					tokenStatus: "valid" as const,
					tokenExpiresAt: new Date(
						now + 365 * 24 * 60 * 60 * 1000,
					).toISOString(),
					rateLimitStatus: "OK",
					rateLimitReset: null,
					rateLimitRemaining: null,
					rateLimitedUntil: null,
					sessionInfo: "No active session",
					hasRefreshToken: false,
				},
			});
		} catch (error) {
			log.error("DeepSeek account creation error:", error);
			if (error instanceof ValidationError) {
				return errorResponse(BadRequest(error.message));
			}
			if (isUniqueConstraintError(error)) {
				return errorResponse(BadRequest("Account name is already taken"));
			}
			return errorResponse(
				error instanceof Error
					? error
					: new Error("Failed to create DeepSeek account"),
			);
		}
	};
}

export function createNanoGPTAccountAddHandler(dbOps: DatabaseOperations) {
	return async (req: Request): Promise<Response> => {
		try {
			const body = await req.json();
			rejectRetiredModelMappingInput(body);
			const name = validateString(body.name, "name", {
				required: true,
				minLength: 1,
				maxLength: 100,
				pattern: patterns.accountName,
				patternErrorMessage:
					"can only contain letters, numbers, spaces, hyphens, underscores, and dots",
				transform: sanitizers.trim,
			});
			if (!name) {
				return errorResponse(BadRequest("Account name is required"));
			}
			const apiKey = validateString(body.apiKey, "apiKey", {
				required: true,
				minLength: 1,
			});
			if (!apiKey) {
				return errorResponse(BadRequest("API key is required"));
			}
			const priority =
				validateNumber(body.priority, "priority", {
					min: 0,
					max: 100,
					integer: true,
				}) || 0;
			// Validate custom endpoint (optional for NanoGPT)
			const customEndpoint = validateString(
				body.customEndpoint || null,
				"customEndpoint",
				{
					required: false,
					transform: (value: string) => {
						if (!value) return "";
						const trimmed = value.trim();
						if (!trimmed) return "";
						// Validate URL format
						try {
							new URL(trimmed);
							return trimmed;
						} catch {
							throw new ValidationError("Invalid URL format");
						}
					},
				},
			);
			// Validate and sanitize model mappings (optional)
			let modelMappings = null;
			if (body.modelMappings) {
				if (typeof body.modelMappings !== "object") {
					throw new ValidationError("Model mappings must be an object");
				}
				try {
					const validatedMappings = validateAndSanitizeModelMappings(
						body.modelMappings,
					);
					// Only store if there are actual mappings (non-empty object)
					if (validatedMappings && Object.keys(validatedMappings).length > 0) {
						modelMappings = JSON.stringify(validatedMappings);
					}
				} catch (error) {
					if (error instanceof ValidationError) {
						throw error;
					}
					// biome-ignore lint/nursery/useErrorCause: Unknown input/parser exceptions are deliberately replaced with a fixed validation error; retain no unvetted payload.
					throw new ValidationError("Invalid model mappings format");
				}
			}
			// Create NanoGPT account directly in database
			const { paused: createPaused, pauseReason: createPauseReason } =
				parseCreatePaused(body);
			const accountId = crypto.randomUUID();
			const now = Date.now();
			const db = dbOps.getAdapter();

			const conflict = await assertAccountNameAvailable(
				dbOps,
				name,
				"nanogpt",
				customEndpoint || null,
			);
			if (conflict) return conflict;

			await db.run(
				`INSERT INTO accounts (
					id, name, provider, api_key, refresh_token, access_token,
					expires_at, created_at, request_count, total_requests, priority, custom_endpoint, model_mappings, paused, pause_reason
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				[
					accountId,
					name,
					"nanogpt",
					apiKey,
					apiKey, // Use API key as refresh token for consistency with CLI
					apiKey, // Use API key as access token
					now + 365 * 24 * 60 * 60 * 1000, // 1 year from now
					now,
					0,
					0,
					priority,
					customEndpoint || null,
					modelMappings,
					createPaused,
					createPauseReason,
				],
			);
			log.info(
				`Successfully added NanoGPT account: ${name} (Priority ${priority})`,
			);
			const account = await db.getMain<{
				id: string;
				name: string;
				provider: string;
				request_count: number;
				total_requests: number;
				last_used: number | null;
				created_at: number;
				expires_at: number;
				refresh_token: string;
				paused: number;
			}>(
				`SELECT
					id, name, provider, request_count, total_requests,
					last_used, created_at, expires_at, refresh_token,
					COALESCE(paused, 0) as paused
				FROM accounts WHERE id = ?`,
				[accountId],
			);
			if (!account) {
				return errorResponse(
					InternalServerError("Failed to retrieve created account"),
				);
			}
			return accountCreatedResponse(accountId, {
				message: `NanoGPT account '${name}' added successfully`,
				account: {
					id: account.id,
					name: account.name,
					provider: account.provider,
					requestCount: account.request_count,
					totalRequests: account.total_requests,
					lastUsed: account.last_used
						? new Date(account.last_used).toISOString()
						: null,
					created: new Date(account.created_at).toISOString(),
					paused: account.paused === 1,
					priority: priority,
					tokenStatus: "valid" as const,
					tokenExpiresAt: new Date(account.expires_at).toISOString(),
					rateLimitStatus: "OK",
					rateLimitReset: null,
					rateLimitRemaining: null,
					rateLimitedUntil: null,
					sessionInfo: "No active session",
					hasRefreshToken: false,
				},
			});
		} catch (error) {
			log.error("NanoGPT account creation error:", error);
			if (error instanceof ValidationError) {
				return errorResponse(BadRequest(error.message));
			}
			if (isUniqueConstraintError(error)) {
				return errorResponse(
					BadRequest(`Account name '${name}' is already taken`),
				);
			}
			return errorResponse(
				error instanceof Error
					? error
					: new Error("Failed to create NanoGPT account"),
			);
		}
	};
}

export function createAnthropicCompatibleAccountAddHandler(
	dbOps: DatabaseOperations,
) {
	return async (req: Request): Promise<Response> => {
		try {
			const body = await req.json();
			rejectRetiredModelMappingInput(body);

			const name = validateString(body.name, "name", {
				required: true,
				minLength: 1,
				maxLength: 100,
				pattern: patterns.accountName,
				patternErrorMessage:
					"can only contain letters, numbers, spaces, hyphens, underscores, and dots",
				transform: sanitizers.trim,
			});

			if (!name) {
				return errorResponse(BadRequest("Account name is required"));
			}

			const apiKey = validateString(body.apiKey, "apiKey", {
				required: true,
				minLength: 1,
			});

			if (!apiKey) {
				return errorResponse(BadRequest("API key is required"));
			}

			const priority =
				validateNumber(body.priority, "priority", {
					min: 0,
					max: 100,
					integer: true,
				}) || 0;

			// Validate custom endpoint (optional for Anthropic-compatible)
			const customEndpoint = validateString(
				body.customEndpoint || null,
				"customEndpoint",
				{
					required: false,
					transform: (value: string) => {
						if (!value) return "";
						const trimmed = value.trim();
						if (!trimmed) return "";
						// Validate URL format
						try {
							new URL(trimmed);
							return trimmed;
						} catch {
							throw new Error("Invalid URL format");
						}
					},
				},
			);

			// Validate and sanitize model mappings (optional)
			let modelMappings = null;
			if (body.modelMappings && typeof body.modelMappings === "object") {
				const validatedMappings = validateAndSanitizeModelMappings(
					body.modelMappings,
				);
				modelMappings = JSON.stringify(validatedMappings);
			}

			// Create Anthropic-compatible account directly in database
			const { paused: createPaused, pauseReason: createPauseReason } =
				parseCreatePaused(body);
			const accountId = crypto.randomUUID();
			const now = Date.now();
			const db = dbOps.getAdapter();

			const conflict = await assertAccountNameAvailable(
				dbOps,
				name,
				"anthropic-compatible",
				customEndpoint || null,
			);
			if (conflict) return conflict;

			await db.run(
				`INSERT INTO accounts (
					id, name, provider, api_key, refresh_token, access_token,
					expires_at, created_at, request_count, total_requests, priority, custom_endpoint, model_mappings, paused, pause_reason
				) VALUES (?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`,
				[
					accountId,
					name,
					"anthropic-compatible",
					// The key lives in api_key only, as the CLI and the
					// OpenAI-compatible handler store it. Mirroring it into the token
					// columns left the boot migration a row to rewrite, and a start
					// must not need a disk write (#827).
					apiKey,
					now,
					0,
					0,
					priority,
					customEndpoint || null,
					modelMappings,
					createPaused,
					createPauseReason,
				],
			);

			log.info(
				`Successfully added Anthropic-compatible account: ${name} (Priority ${priority})`,
			);

			const account = await db.getMain<{
				id: string;
				name: string;
				provider: string;
				request_count: number;
				total_requests: number;
				last_used: number | null;
				created_at: number;
				expires_at: number | null;
				refresh_token: string;
				paused: number;
			}>(
				`SELECT
					id, name, provider, request_count, total_requests,
					last_used, created_at, expires_at, refresh_token,
					COALESCE(paused, 0) as paused
				FROM accounts WHERE id = ?`,
				[accountId],
			);

			if (!account) {
				return errorResponse(
					InternalServerError("Failed to retrieve created account"),
				);
			}

			return accountCreatedResponse(accountId, {
				message: `Anthropic-compatible account '${name}' added successfully`,
				account: {
					id: account.id,
					name: account.name,
					provider: account.provider,
					requestCount: account.request_count,
					totalRequests: account.total_requests,
					lastUsed: account.last_used
						? new Date(account.last_used).toISOString()
						: null,
					created: new Date(account.created_at).toISOString(),
					paused: account.paused === 1,
					priority: priority,
					tokenStatus: "valid" as const,
					// A static key never expires: expires_at is NULL in this row shape.
					tokenExpiresAt: account.expires_at
						? new Date(account.expires_at).toISOString()
						: null,
					rateLimitStatus: "OK",
					rateLimitReset: null,
					rateLimitRemaining: null,
					rateLimitedUntil: null,
					sessionInfo: "No active session",
					hasRefreshToken: false,
				},
			});
		} catch (error) {
			log.error("Anthropic-compatible account creation error:", error);
			if (isUniqueConstraintError(error)) {
				return errorResponse(
					BadRequest(`Account name '${name}' is already taken`),
				);
			}
			return errorResponse(
				error instanceof Error
					? error
					: new Error("Failed to create Anthropic-compatible account"),
			);
		}
	};
}

/**
 * Create a Meta (Meta Model API) account add handler
 */
export function createMetaAccountAddHandler(dbOps: DatabaseOperations) {
	return async (req: Request): Promise<Response> => {
		let name: string | undefined;
		try {
			const body = await req.json();
			rejectRetiredModelMappingInput(body);

			name = validateString(body.name, "name", {
				required: true,
				minLength: 1,
				maxLength: 100,
				pattern: patterns.accountName,
				patternErrorMessage:
					"can only contain letters, numbers, spaces, hyphens, underscores, and dots",
				transform: sanitizers.trim,
			});

			if (!name) {
				return errorResponse(BadRequest("Account name is required"));
			}

			const apiKey = validateString(body.apiKey, "apiKey", {
				required: true,
				minLength: 1,
			});

			if (!apiKey) {
				return errorResponse(BadRequest("API key is required"));
			}

			const priority =
				validateNumber(body.priority, "priority", {
					min: 0,
					max: 100,
					integer: true,
				}) || 0;

			// Validate custom endpoint (optional for Meta; falls back to
			// Meta's default Model API host when not supplied)
			const customEndpoint = validateString(
				body.customEndpoint || null,
				"customEndpoint",
				{
					required: false,
					transform: (value: string) => {
						if (!value) return "";
						const trimmed = value.trim();
						if (!trimmed) return "";
						// Use the shared validator rather than a bare `new URL()`:
						// `new URL()` accepts file:, ftp: and friends, which would
						// persist an account the proxy can never route. This matches
						// the CLI creation path, which already restricts to http(s).
						return validateEndpointUrl(trimmed, "customEndpoint");
					},
				},
			);

			const endpoint = customEndpoint || META_DEFAULT_ENDPOINT;

			// Validate and sanitize model mappings (optional)
			let modelMappings = null;
			if (body.modelMappings && typeof body.modelMappings === "object") {
				const validatedMappings = validateAndSanitizeModelMappings(
					body.modelMappings,
				);
				modelMappings = JSON.stringify(validatedMappings);
			}

			// Create Meta account directly in database
			const { paused: createPaused, pauseReason: createPauseReason } =
				parseCreatePaused(body);
			const accountId = crypto.randomUUID();
			const now = Date.now();
			const db = dbOps.getAdapter();

			const conflict = await assertAccountNameAvailable(
				dbOps,
				name,
				"meta",
				endpoint,
			);
			if (conflict) return conflict;

			await db.run(
				`INSERT INTO accounts (
					id, name, provider, api_key, refresh_token, access_token,
					expires_at, created_at, request_count, total_requests, priority, custom_endpoint, model_mappings, paused, pause_reason
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				[
					accountId,
					name,
					"meta",
					apiKey,
					// API-key providers store the credential in api_key only. Mirroring
					// it into refresh_token/access_token is the legacy shape that
					// deriveComboRouteClass only tolerates for backward compatibility,
					// and the CLI creation path already writes NULL here.
					null,
					null,
					now + 365 * 24 * 60 * 60 * 1000, // 1 year from now
					now,
					0,
					0,
					priority,
					endpoint,
					modelMappings,
					createPaused,
					createPauseReason,
				],
			);

			log.info(
				`Successfully added Meta account: ${name} (Priority ${priority})`,
			);

			const account = await db.getMain<{
				id: string;
				name: string;
				provider: string;
				request_count: number;
				total_requests: number;
				last_used: number | null;
				created_at: number;
				expires_at: number;
				refresh_token: string;
				paused: number;
			}>(
				`SELECT
					id, name, provider, request_count, total_requests,
					last_used, created_at, expires_at, refresh_token,
					COALESCE(paused, 0) as paused
				FROM accounts WHERE id = ?`,
				[accountId],
			);

			if (!account) {
				return errorResponse(
					InternalServerError("Failed to retrieve created account"),
				);
			}

			return accountCreatedResponse(accountId, {
				message: `Meta account '${name}' added successfully`,
				account: {
					id: account.id,
					name: account.name,
					provider: account.provider,
					requestCount: account.request_count,
					totalRequests: account.total_requests,
					lastUsed: account.last_used
						? new Date(account.last_used).toISOString()
						: null,
					created: new Date(account.created_at).toISOString(),
					paused: account.paused === 1,
					priority: priority,
					tokenStatus: "valid" as const,
					tokenExpiresAt: new Date(account.expires_at).toISOString(),
					rateLimitStatus: "OK",
					rateLimitReset: null,
					rateLimitRemaining: null,
					rateLimitedUntil: null,
					sessionInfo: "No active session",
					hasRefreshToken: false,
				},
			});
		} catch (error) {
			log.error("Meta account creation error:", error);
			if (error instanceof ValidationError) {
				return errorResponse(BadRequest(error.message));
			}
			if (isUniqueConstraintError(error)) {
				return errorResponse(
					BadRequest(`Account name '${name}' is already taken`),
				);
			}
			return errorResponse(
				error instanceof Error
					? error
					: new Error("Failed to create Meta account"),
			);
		}
	};
}

export function createOllamaAccountAddHandler(dbOps: DatabaseOperations) {
	return async (req: Request): Promise<Response> => {
		try {
			const body = await req.json();
			rejectRetiredModelMappingInput(body);

			const name = validateString(body.name, "name", {
				required: true,
				minLength: 1,
				maxLength: 100,
				pattern: patterns.accountName,
				patternErrorMessage:
					"can only contain letters, numbers, spaces, hyphens, underscores, and dots",
				transform: sanitizers.trim,
			});

			if (!name) {
				return errorResponse(BadRequest("Account name is required"));
			}

			const priority =
				validateNumber(body.priority, "priority", {
					min: 0,
					max: 100,
					integer: true,
				}) || 0;

			const customEndpoint = validateString(
				body.customEndpoint || null,
				"customEndpoint",
				{
					required: false,
					transform: (value: string) => {
						if (!value) return "";
						const trimmed = value.trim();
						if (!trimmed) return "";
						try {
							new URL(trimmed);
							return trimmed;
						} catch {
							throw new Error("Invalid URL format");
						}
					},
				},
			);

			let modelMappings = null;
			if (body.modelMappings && typeof body.modelMappings === "object") {
				const validatedMappings = validateAndSanitizeModelMappings(
					body.modelMappings,
				);
				modelMappings = JSON.stringify(validatedMappings);
			}

			// Ollama doesn't require an API key; use a placeholder
			const apiKey = "ollama";

			const { paused: createPaused, pauseReason: createPauseReason } =
				parseCreatePaused(body);
			const accountId = crypto.randomUUID();
			const now = Date.now();
			const db = dbOps.getAdapter();

			const conflict = await assertAccountNameAvailable(
				dbOps,
				name,
				"ollama",
				customEndpoint || null,
			);
			if (conflict) return conflict;

			await db.run(
				`INSERT INTO accounts (
					id, name, provider, api_key, refresh_token, access_token,
					expires_at, created_at, request_count, total_requests, priority, custom_endpoint, model_mappings, paused, pause_reason
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				[
					accountId,
					name,
					"ollama",
					apiKey,
					apiKey,
					apiKey,
					now + 365 * 24 * 60 * 60 * 1000,
					now,
					0,
					0,
					priority,
					customEndpoint || null,
					modelMappings,
					createPaused,
					createPauseReason,
				],
			);

			log.info(
				`Successfully added Ollama account: ${name} (Priority ${priority})`,
			);

			const account = await db.getMain<{
				id: string;
				name: string;
				provider: string;
				request_count: number;
				total_requests: number;
				last_used: number | null;
				created_at: number;
				expires_at: number;
				refresh_token: string;
				paused: number;
			}>(
				`SELECT
					id, name, provider, request_count, total_requests,
					last_used, created_at, expires_at, refresh_token,
					COALESCE(paused, 0) as paused
				FROM accounts WHERE id = ?`,
				[accountId],
			);

			if (!account) {
				return errorResponse(
					InternalServerError("Failed to retrieve created account"),
				);
			}

			return accountCreatedResponse(accountId, {
				message: `Ollama account '${name}' added successfully`,
				account: {
					id: account.id,
					name: account.name,
					provider: account.provider,
					requestCount: account.request_count,
					totalRequests: account.total_requests,
					lastUsed: account.last_used
						? new Date(account.last_used).toISOString()
						: null,
					created: new Date(account.created_at).toISOString(),
					paused: account.paused === 1,
					priority: priority,
					tokenStatus: "valid" as const,
					tokenExpiresAt: new Date(account.expires_at).toISOString(),
					rateLimitStatus: "OK",
					rateLimitReset: null,
					rateLimitRemaining: null,
					rateLimitedUntil: null,
					sessionInfo: "No active session",
					hasRefreshToken: false,
				},
			});
		} catch (error) {
			log.error("Ollama account creation error:", error);
			if (isUniqueConstraintError(error)) {
				return errorResponse(
					BadRequest(`Account name '${name}' is already taken`),
				);
			}
			return errorResponse(
				error instanceof Error
					? error
					: new Error("Failed to create Ollama account"),
			);
		}
	};
}

export function createOllamaCloudAccountAddHandler(dbOps: DatabaseOperations) {
	return async (req: Request): Promise<Response> => {
		try {
			const body = await req.json();
			rejectRetiredModelMappingInput(body);

			const name = validateString(body.name, "name", {
				required: true,
				minLength: 1,
				maxLength: 100,
				pattern: patterns.accountName,
				patternErrorMessage:
					"can only contain letters, numbers, spaces, hyphens, underscores, and dots",
				transform: sanitizers.trim,
			});

			if (!name) {
				return errorResponse(BadRequest("Account name is required"));
			}

			const apiKey = validateString(body.apiKey, "apiKey", {
				required: true,
				minLength: 1,
				transform: sanitizers.trim,
			});

			if (!apiKey) {
				return errorResponse(
					BadRequest("API key is required for Ollama Cloud"),
				);
			}

			const priority =
				validateNumber(body.priority, "priority", {
					min: 0,
					max: 100,
					integer: true,
				}) || 0;

			let modelMappings = null;
			if (body.modelMappings && typeof body.modelMappings === "object") {
				const validatedMappings = validateAndSanitizeModelMappings(
					body.modelMappings,
				);
				modelMappings = JSON.stringify(validatedMappings);
			}

			const { paused: createPaused, pauseReason: createPauseReason } =
				parseCreatePaused(body);
			const accountId = crypto.randomUUID();
			const now = Date.now();
			const db = dbOps.getAdapter();

			const conflict = await assertAccountNameAvailable(
				dbOps,
				name,
				"ollama-cloud",
				"https://ollama.com",
			);
			if (conflict) return conflict;

			await db.run(
				`INSERT INTO accounts (
					id, name, provider, api_key, refresh_token, access_token,
					expires_at, created_at, request_count, total_requests, priority, custom_endpoint, model_mappings, paused, pause_reason
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				[
					accountId,
					name,
					"ollama-cloud",
					apiKey,
					apiKey,
					apiKey,
					now + 365 * 24 * 60 * 60 * 1000,
					now,
					0,
					0,
					priority,
					"https://ollama.com",
					modelMappings,
					createPaused,
					createPauseReason,
				],
			);

			log.info(
				`Successfully added Ollama Cloud account: ${name} (Priority ${priority})`,
			);

			const account = await db.getMain<{
				id: string;
				name: string;
				provider: string;
				request_count: number;
				total_requests: number;
				last_used: number | null;
				created_at: number;
				expires_at: number;
				refresh_token: string;
				paused: number;
			}>(
				`SELECT
					id, name, provider, request_count, total_requests,
					last_used, created_at, expires_at, refresh_token,
					COALESCE(paused, 0) as paused
				FROM accounts WHERE id = ?`,
				[accountId],
			);

			if (!account) {
				return errorResponse(
					InternalServerError("Failed to retrieve created account"),
				);
			}

			return accountCreatedResponse(accountId, {
				message: `Ollama Cloud account '${name}' added successfully`,
				account: {
					id: account.id,
					name: account.name,
					provider: account.provider,
					requestCount: account.request_count,
					totalRequests: account.total_requests,
					lastUsed: account.last_used
						? new Date(account.last_used).toISOString()
						: null,
					created: new Date(account.created_at).toISOString(),
					paused: account.paused === 1,
					priority: priority,
					tokenStatus: "valid" as const,
					tokenExpiresAt: new Date(account.expires_at).toISOString(),
					rateLimitStatus: "OK",
					rateLimitReset: null,
					rateLimitRemaining: null,
					rateLimitedUntil: null,
					sessionInfo: "No active session",
					hasRefreshToken: false,
				},
			});
		} catch (error) {
			log.error("Ollama Cloud account creation error:", error);
			if (isUniqueConstraintError(error)) {
				return errorResponse(
					BadRequest(`Account name '${name}' is already taken`),
				);
			}
			return errorResponse(
				error instanceof Error
					? error
					: new Error("Failed to create Ollama Cloud account"),
			);
		}
	};
}

export function createAccountAutoFallbackHandler(dbOps: DatabaseOperations) {
	return async (req: Request, accountId: string): Promise<Response> => {
		try {
			const body = await req.json();
			rejectRetiredModelMappingInput(body);

			const enabled = validateNumber(body.enabled, "enabled", {
				required: true,
				allowedValues: [0, 1] as const,
			});

			if (enabled === undefined) {
				return errorResponse(BadRequest("Enabled field is required (0 or 1)"));
			}

			// Check if account exists
			const db = dbOps.getAdapter();
			const account = await db.getMain<{ name: string; provider: string }>(
				"SELECT name, provider FROM accounts WHERE id = ?",
				[accountId],
			);

			if (!account) {
				return errorResponse(NotFound("Account not found"));
			}

			// Check if account supports session-based auto-fallback
			if (!["anthropic", "codex", "zai"].includes(account.provider)) {
				return errorResponse(
					BadRequest("Auto-fallback is only available for supported accounts"),
				);
			}

			await dbOps.setAutoFallbackEnabled(accountId, enabled === 1);

			const action = enabled === 1 ? "enabled" : "disabled";

			return jsonResponse({
				success: true,
				message: `Auto-fallback ${action} for account '${account.name}'`,
				autoFallbackEnabled: enabled === 1,
			});
		} catch (error) {
			log.error("Account auto-fallback toggle error:", error);
			return errorResponse(
				error instanceof Error
					? error
					: new Error("Failed to toggle auto-fallback"),
			);
		}
	};
}

/**
 * Create a Codex credit-drain toggle handler (Codex accounts only).
 *
 * Enabling lets the router keep routing to the account after its subscription
 * window is spent, so OpenAI serves it from purchased credits. Routing only
 * honors the flag while fresh poll-verified credit evidence exists.
 */
export function createAccountCodexCreditDrainHandler(
	dbOps: DatabaseOperations,
) {
	return async (req: Request, accountId: string): Promise<Response> => {
		try {
			const body = await req.json();
			rejectRetiredModelMappingInput(body);

			const enabled = validateNumber(body.enabled, "enabled", {
				required: true,
				allowedValues: [0, 1] as const,
			});

			if (enabled === undefined) {
				return errorResponse(BadRequest("Enabled field is required (0 or 1)"));
			}

			const db = dbOps.getAdapter();
			const account = await db.getMain<{ name: string; provider: string }>(
				"SELECT name, provider FROM accounts WHERE id = ?",
				[accountId],
			);

			if (!account) {
				return errorResponse(NotFound("Account not found"));
			}

			if (account.provider !== "codex") {
				return errorResponse(
					BadRequest("Credit drain is only available for Codex accounts"),
				);
			}

			await dbOps.setCodexCreditDrainEnabled(accountId, enabled === 1);

			const action = enabled === 1 ? "enabled" : "disabled";

			return jsonResponse({
				success: true,
				message: `Credit drain ${action} for account '${account.name}'`,
				codexCreditDrainEnabled: enabled === 1,
			});
		} catch (error) {
			log.error("Account codex-credit-drain toggle error:", error);
			return errorResponse(
				error instanceof Error
					? error
					: new Error("Failed to toggle codex credit drain"),
			);
		}
	};
}

/**
 * POST /api/accounts/:id/codex-auto-redeem — body
 * `{ enabled: 0 | 1, waitForRefill?: 0 | 1, onDemand?: 0 | 1 }`.
 *
 * Turning it on lets the router use one banked reset by itself once the
 * account's weekly window is full (#1114). Only Codex subscription accounts
 * hold banked resets. Turning it off never undoes a request already sent.
 * Like redeem-reset, only an application/json request is taken: the switch
 * is standing permission to spend, and a cross-site page cannot send JSON
 * without a CORS preflight this server never answers.
 */
export function createAccountCodexAutoRedeemHandler(dbOps: DatabaseOperations) {
	return async (req: Request, accountId: string): Promise<Response> => {
		if (!isJsonRequest(req)) {
			return jsonResponse(
				{ error: "Send the request as application/json." },
				415,
			);
		}
		try {
			let body: {
				enabled?: unknown;
				waitForRefill?: unknown;
				onDemand?: unknown;
			};
			try {
				body = await req.json();
			} catch {
				return errorResponse(BadRequest("The body must be JSON"));
			}
			if (!body || typeof body !== "object") {
				return errorResponse(BadRequest("Enabled field is required (0 or 1)"));
			}
			rejectRetiredModelMappingInput(body);

			const enabled = validateNumber(body.enabled, "enabled", {
				required: true,
				allowedValues: [0, 1] as const,
			});

			if (enabled === undefined) {
				return errorResponse(BadRequest("Enabled field is required (0 or 1)"));
			}

			for (const field of ["waitForRefill", "onDemand"] as const) {
				const value = body[field];
				if (
					value !== undefined &&
					value !== 0 &&
					!(value === 1 && enabled === 1)
				) {
					return errorResponse(
						BadRequest(
							`${field} must be 0 or 1 and requires automatic use to be on when set to 1`,
						),
					);
				}
			}
			const waitForRefill = body.waitForRefill === 1;
			const onDemand = body.onDemand === 1;
			if (waitForRefill && onDemand) {
				return errorResponse(
					BadRequest("waitForRefill and onDemand are mutually exclusive"),
				);
			}
			const account = await dbOps.getAdapter().getMain<{
				name: string;
				provider: string;
				custom_endpoint: string | null;
			}>("SELECT name, provider, custom_endpoint FROM accounts WHERE id = ?", [
				accountId,
			]);

			if (!account) {
				return errorResponse(NotFound("Account not found"));
			}

			if (
				account.provider !== "codex" ||
				!isCodexSubscriptionEndpoint(
					resolveCodexEndpoint(account.custom_endpoint, account.name),
				)
			) {
				return errorResponse(
					BadRequest("Only Codex subscription accounts hold banked resets"),
				);
			}

			await dbOps.setCodexAutoRedeemEnabled(
				accountId,
				enabled === 1,
				waitForRefill,
				onDemand,
			);
			forgetDemand(dbOps, accountId);

			return jsonResponse({
				success: true,
				message: `Automatic use of banked resets turned ${enabled === 1 ? "on" : "off"} for account '${account.name}'`,
				codexAutoRedeemEnabled: enabled === 1,
				codexAutoRedeemWaitForRefill: waitForRefill,
				codexAutoRedeemOnDemand: onDemand,
			});
		} catch (error) {
			log.error("Account codex-auto-redeem toggle error:", error);
			return errorResponse(
				error instanceof Error
					? error
					: new Error("Failed to change automatic use of banked resets"),
			);
		}
	};
}

export function createAccountAutoPauseOnOverageHandler(
	dbOps: DatabaseOperations,
	deps: {
		getUsageSnapshot?: (
			accountId: string,
		) => { data: unknown; observedAt: number } | null;
		now?: () => number;
	} = {},
) {
	const getUsageSnapshot =
		deps.getUsageSnapshot ?? ((id: string) => usageCache.getSnapshot(id));
	const now = deps.now ?? Date.now;
	return async (req: Request, accountId: string): Promise<Response> => {
		try {
			const body = await req.json();
			rejectRetiredModelMappingInput(body);

			const enabled = validateNumber(body.enabled, "enabled", {
				required: true,
				allowedValues: [0, 1] as const,
			});

			if (enabled === undefined) {
				return errorResponse(BadRequest("Enabled field is required (0 or 1)"));
			}

			// Check if account exists
			const db = dbOps.getAdapter();
			const account = await db.getMain<{ name: string; provider: string }>(
				"SELECT name, provider FROM accounts WHERE id = ?",
				[accountId],
			);

			if (!account) {
				return errorResponse(NotFound("Account not found"));
			}

			// Check if account is Anthropic provider (only Anthropic accounts have overage detection)
			if (account.provider !== "anthropic") {
				return errorResponse(
					BadRequest(
						"Auto-pause on overage is only available for Anthropic accounts",
					),
				);
			}

			// This setting is the extra-usage switch. Turning it on holds the
			// limits a recent cached reading already shows spent, so the login is
			// not sent a request Anthropic would bill before the next poll; an
			// older reading (or none) starts no hold. Nothing here contacts
			// Anthropic, and posting the stored value again changes nothing.
			let holdsOnEnable: ExtraUsageHoldState | null = null;
			if (enabled === 1) {
				const snapshot = getUsageSnapshot(accountId);
				if (
					snapshot &&
					now() - snapshot.observedAt <= DEFAULT_CAPACITY_SNAPSHOT_FRESHNESS_MS
				) {
					holdsOnEnable = deriveExtraUsageHolds(
						null,
						normalizeProviderUsageWindows(snapshot.data, "anthropic"),
						snapshot.observedAt,
					);
				}
			}
			await dbOps.setAutoPauseOnOverageEnabled(
				accountId,
				enabled === 1,
				holdsOnEnable,
			);

			const action = enabled === 1 ? "enabled" : "disabled";

			return jsonResponse({
				success: true,
				message: `Auto-pause on overage ${action} for account '${account.name}'`,
				autoPauseOnOverageEnabled: enabled === 1,
			});
		} catch (error) {
			log.error("Account auto-pause-on-overage toggle error:", error);
			return errorResponse(
				error instanceof Error
					? error
					: new Error("Failed to toggle auto-pause-on-overage"),
			);
		}
	};
}

/**
 * Create an account peak-hours-pause toggle handler (Zai accounts only)
 */
export function createAccountPeakHoursPauseHandler(dbOps: DatabaseOperations) {
	return async (req: Request, accountId: string): Promise<Response> => {
		try {
			const body = await req.json();
			rejectRetiredModelMappingInput(body);

			const enabled = validateNumber(body.enabled, "enabled", {
				required: true,
				allowedValues: [0, 1] as const,
			});

			if (enabled === undefined) {
				return errorResponse(BadRequest("Enabled field is required (0 or 1)"));
			}

			// Check if account exists
			const db = dbOps.getAdapter();
			const account = await db.getMain<{ name: string; provider: string }>(
				"SELECT name, provider FROM accounts WHERE id = ?",
				[accountId],
			);

			if (!account) {
				return errorResponse(NotFound("Account not found"));
			}

			// Only zai accounts support peak hours pause
			if (account.provider !== "zai") {
				return errorResponse(
					BadRequest("Peak hours pause is only available for Zai accounts"),
				);
			}

			await dbOps.setPeakHoursPauseEnabled(accountId, enabled === 1);

			// Immediate resume when disabling — don't make users wait for scheduler
			if (enabled === 0) {
				await db.run(
					"UPDATE accounts SET paused = 0, pause_reason = NULL WHERE id = ? AND COALESCE(paused, 0) = 1 AND pause_reason = 'peak_hours'",
					[accountId],
				);
			}

			const action = enabled === 1 ? "enabled" : "disabled";

			return jsonResponse({
				success: true,
				message: `Peak hours pause ${action} for account '${account.name}'`,
				peakHoursPauseEnabled: enabled === 1,
			});
		} catch (error) {
			log.error("Account peak-hours-pause toggle error:", error);
			return errorResponse(
				error instanceof Error
					? error
					: new Error("Failed to toggle peak-hours-pause"),
			);
		}
	};
}

export function createAccountBillingTypeHandler(dbOps: DatabaseOperations) {
	return async (req: Request, accountId: string): Promise<Response> => {
		try {
			const body = await req.json();
			rejectRetiredModelMappingInput(body);

			const billingType = validateString(body.billingType, "billingType", {
				required: true,
				allowedValues: ["plan", "api", "auto"],
			});

			if (billingType === undefined) {
				return errorResponse(
					BadRequest("billingType must be 'plan', 'api', or 'auto'"),
				);
			}

			// Check if account exists
			const db = dbOps.getAdapter();
			const account = await db.getMain<{ name: string; provider: string }>(
				"SELECT name, provider FROM accounts WHERE id = ?",
				[accountId],
			);

			if (!account) {
				return errorResponse(NotFound("Account not found"));
			}

			// Only allow custom billing type for compatible providers
			if (
				!["anthropic-compatible", "openai-compatible"].includes(
					account.provider,
				)
			) {
				return errorResponse(
					BadRequest(
						"Custom billing type is only available for anthropic-compatible and openai-compatible providers",
					),
				);
			}

			await dbOps.setAccountBillingType(
				accountId,
				billingType === "auto" ? null : billingType,
			);

			return jsonResponse({
				success: true,
				message: `Billing type set to '${billingType}' for account '${account.name}'`,
				billingType,
			});
		} catch (error) {
			log.error("Account billing type update error:", error);
			return errorResponse(
				error instanceof Error
					? error
					: new Error("Failed to update billing type"),
			);
		}
	};
}

export function createAccountCustomEndpointUpdateHandler(
	dbOps: DatabaseOperations,
) {
	return async (req: Request, accountId: string): Promise<Response> => {
		try {
			const body = await req.json();
			rejectRetiredModelMappingInput(body);

			const customEndpoint = validateString(
				body.customEndpoint,
				"customEndpoint",
				{
					required: false,
					transform: (value: string) => {
						if (!value) return "";
						const trimmed = value.trim();
						if (!trimmed) return "";
						// Validate URL format
						try {
							new URL(trimmed);
							return trimmed;
						} catch {
							throw new Error("Invalid URL format");
						}
					},
				},
			);

			const adapter = dbOps.getAdapter();
			const account = await adapter.getMain<{
				provider: string;
			}>("SELECT provider FROM accounts WHERE id = ?", [accountId]);

			// A conditional write makes a no-op observable without treating SQLite's
			// matched-row count as an endpoint mutation.
			const changed = await adapter.runWithChanges(
				"UPDATE accounts SET custom_endpoint = ? WHERE id = ? AND custom_endpoint IS DISTINCT FROM ?",
				[customEndpoint || null, accountId, customEndpoint || null],
			);

			if (changed > 0 && account?.provider === "openai-compatible") {
				// The prior endpoint's models are not evidence for the newly selected
				// endpoint. This also fences any discovery request started before it.
				clearOpenAICompatibleModelCacheForAccount(accountId);
			}

			log.info(`Updated custom endpoint for account ${accountId}`);

			// Re-evaluate usage polling under the new endpoint: the restarter
			// stops loops that are no longer eligible (codex on a custom
			// endpoint) and restarts eligible ones. Best-effort — the endpoint
			// update itself has already succeeded.
			restartUsagePollingForAccount(accountId).catch((err) =>
				log.warn(
					`Failed to restart usage polling after endpoint update for ${accountId}: ${err}`,
				),
			);

			return jsonResponse({
				success: true,
				message: "Custom endpoint updated successfully",
			});
		} catch (error) {
			log.error("Account custom endpoint update error:", error);
			return errorResponse(
				error instanceof Error
					? error
					: new Error("Failed to update custom endpoint"),
			);
		}
	};
}

export function createAccountModelMappingsUpdateHandler(
	dbOps: DatabaseOperations,
) {
	return async (req: Request, accountId: string): Promise<Response> => {
		try {
			const body = await req.json();
			rejectRetiredModelMappingInput(body);

			// Get account to verify it supports model mappings
			const db = dbOps.getAdapter();
			const account = await db.getMain<{
				provider: string;
				custom_endpoint: string | null;
			}>("SELECT provider, custom_endpoint FROM accounts WHERE id = ?", [
				accountId,
			]);

			if (!account) {
				return errorResponse(NotFound("Account not found"));
			}

			// Build the new model mappings as a full replacement (not a merge).
			// This ensures that sending an empty {} correctly clears all mappings.
			const mergedModelMappings = validateModelMappings(
				body.modelMappings ?? {},
				"modelMappings",
			);

			// Update the model_mappings field
			const finalModelMappings =
				Object.keys(mergedModelMappings).length > 0
					? JSON.stringify(mergedModelMappings)
					: null;

			await db.run("UPDATE accounts SET model_mappings = ? WHERE id = ?", [
				finalModelMappings,
				accountId,
			]);

			log.info(`Updated model mappings for account ${accountId}`);

			return jsonResponse({
				success: true,
				message: "Model mappings updated successfully",
				modelMappings: mergedModelMappings,
			});
		} catch (error) {
			log.error("Account model mappings update error:", error);
			return errorResponse(
				error instanceof Error
					? error
					: new Error("Failed to update model mappings"),
			);
		}
	};
}

/**
 * Create an account force-reset rate limit handler
 * Clears rate limit lock fields and triggers immediate usage refresh when possible.
 */
export function createAccountForceResetRateLimitHandler(
	dbOps: DatabaseOperations,
) {
	return async (_req: Request, accountId: string): Promise<Response> => {
		try {
			const db = dbOps.getAdapter();
			const account = await db.getMain<{
				id: string;
				name: string;
				provider: string;
				access_token: string | null;
			}>("SELECT id, name, provider, access_token FROM accounts WHERE id = ?", [
				accountId,
			]);

			if (!account) {
				return errorResponse(NotFound("Account not found"));
			}

			const resetSuccess = await dbOps.forceResetAccountRateLimit(accountId);
			if (!resetSuccess) {
				return errorResponse(
					new Error(
						`Failed to reset rate limit state for account '${account.name}'`,
					),
				);
			}
			usageCache.clearReactiveScopedDepletions(accountId);
			clearAccountRefreshCache(accountId);

			// Trigger immediate poll if this server has a polling token provider for the account.
			let usagePollTriggered = await usageCache.refreshNow(accountId);

			// Best-effort fallback: use raw DB token for Anthropic OAuth accounts.
			// Only Anthropic accounts support direct usage fetch via fetchUsageData();
			// other providers (Zai, NanoGPT) use different endpoints handled by their own fetchers.
			// This bypasses token refresh, but is acceptable since this path only runs when
			// no active polling exists and the token is likely fresh from recent proxy requests.
			// A live usage retry-after (recorded before, or by the refresh just
			// above) skips it: a second request would only restart the lockout (#869).
			if (
				!usagePollTriggered &&
				account.provider === "anthropic" &&
				account.access_token &&
				usageCache.getRateLimitedUntil(accountId) === null
			) {
				const startedAt = Date.now();
				const result = await fetchUsageData(account.access_token);
				const { data: usageData, retryAfterMs } = result;
				usageCache.noteOrgUsageCheck(accountId, result, startedAt);
				if (retryAfterMs != null) {
					usageCache.recordUsageRetryAfter(accountId, retryAfterMs);
				}
				if (usageData) {
					usageCache.set(account.id, usageData);
					dbOps
						.recordUsageSnapshot(
							account.id,
							normalizeProviderUsageWindows(usageData, account.provider),
							Date.now(),
						)
						.catch((err) =>
							log.warn(
								`Failed to record usage snapshot for ${account.name}: ${err}`,
							),
						);
					usagePollTriggered = true;
				}
			}

			log.info(
				`Force-reset rate limit for account '${account.name}' (usage poll triggered: ${usagePollTriggered})`,
			);

			return jsonResponse({
				success: true,
				message: `Rate limit state cleared for account '${account.name}'`,
				usagePollTriggered,
			});
		} catch (error) {
			log.error("Account force-reset rate limit error:", error);
			return errorResponse(
				error instanceof Error
					? error
					: new Error("Failed to force reset account rate limit"),
			);
		}
	};
}

/**
 * Create an account reload handler
 * Clears refresh cache for an account after re-authentication
 */
export function createAccountReloadHandler(dbOps: DatabaseOperations) {
	return async (_req: Request, accountId: string): Promise<Response> => {
		try {
			// Check if account exists
			const db = dbOps.getAdapter();
			const account = await db.getMain<{ name: string; provider: string }>(
				"SELECT name, provider FROM accounts WHERE id = ?",
				[accountId],
			);

			if (!account) {
				return errorResponse(NotFound("Account not found"));
			}

			// Check if account is Anthropic provider (only OAuth accounts need token reload)
			if (account.provider !== "anthropic") {
				return errorResponse(
					BadRequest("Token reload is only available for Anthropic accounts"),
				);
			}

			clearAccountRefreshCache(accountId);

			// Clear usage cache for this account to prevent memory leaks
			usageCache.delete(accountId);

			log.info(`Token reload triggered for account '${account.name}'`);

			return jsonResponse({
				success: true,
				message: `Token reload triggered for account '${account.name}'. The next request will use the updated tokens from the database.`,
			});
		} catch (error) {
			log.error("Account reload error:", error);
			return errorResponse(
				error instanceof Error
					? error
					: new Error("Failed to reload account tokens"),
			);
		}
	};
}

/**
 * Check if an AWS profile exists in ~/.aws/credentials
 */
function checkAwsProfileExists(profile: string): boolean {
	try {
		const credentialsPath = join(homedir(), ".aws", "credentials");
		if (!existsSync(credentialsPath)) {
			return false;
		}
		const content = readFileSync(credentialsPath, "utf-8");
		return hasAwsCredentialsProfile(content, profile);
	} catch {
		return false;
	}
}

/**
 * Read region from ~/.aws/config for a given profile
 * AWS config format: [profile <name>] for named profiles, [default] for default
 */
function readAwsRegion(profile: string): string | null {
	try {
		const configPath = join(homedir(), ".aws", "config");
		if (!existsSync(configPath)) {
			return null;
		}
		const content = readFileSync(configPath, "utf-8");
		return readAwsConfigRegion(content, profile);
	} catch {
		return null;
	}
}

/**
 * Create an AWS profiles list handler
 * Returns all AWS profiles from ~/.aws/credentials with their regions
 */
export function createAwsProfilesListHandler() {
	return async (): Promise<Response> => {
		try {
			const credentialsPath = join(homedir(), ".aws", "credentials");

			// If credentials file doesn't exist, return empty array
			if (!existsSync(credentialsPath)) {
				log.debug("AWS credentials file not found");
				return jsonResponse([]);
			}

			// Read and parse credentials file
			const content = readFileSync(credentialsPath, "utf-8");
			const profiles: Array<{ name: string; region: string | null }> = [];

			// Match all profile sections [profile-name]
			const profileMatches = content.matchAll(/^\[([^\]]+)\]/gm);

			for (const match of profileMatches) {
				const profileName = match[1];
				// Try to read region from config
				const region = readAwsRegion(profileName);
				profiles.push({ name: profileName, region });
			}

			log.debug(`Found ${profiles.length} AWS profiles`);
			return jsonResponse(profiles);
		} catch (error) {
			log.error("Failed to list AWS profiles:", error);
			// Return empty array on error instead of failing
			return jsonResponse([]);
		}
	};
}

export function createBedrockAccountAddHandler(dbOps: DatabaseOperations) {
	return async (req: Request): Promise<Response> => {
		try {
			const body = await req.json();
			rejectRetiredModelMappingInput(body);

			const name = validateString(body.name, "name", {
				required: true,
				minLength: 1,
				maxLength: 100,
				pattern: patterns.accountName,
				patternErrorMessage:
					"can only contain letters, numbers, spaces, hyphens, underscores, and dots",
				transform: sanitizers.trim,
			});

			if (!name) {
				return errorResponse(BadRequest("Account name is required"));
			}

			const profile = validateString(body.profile, "profile", {
				required: true,
				minLength: 1,
				transform: sanitizers.trim,
			});

			if (!profile) {
				return errorResponse(BadRequest("AWS profile is required"));
			}

			const region = validateString(body.region, "region", {
				required: true,
				minLength: 1,
				transform: sanitizers.trim,
			});

			if (!region) {
				return errorResponse(BadRequest("Region is required"));
			}

			const priority = validatePriority(body.priority);

			// Validate cross_region_mode
			const crossRegionMode = body.cross_region_mode ?? "geographic";
			if (
				crossRegionMode !== "geographic" &&
				crossRegionMode !== "global" &&
				crossRegionMode !== "regional"
			) {
				return errorResponse(
					BadRequest(
						"cross_region_mode must be one of: geographic, global, regional",
					),
				);
			}

			// Validate custom model (optional)
			const customModel = body.customModel
				? validateString(body.customModel, "customModel", {
						required: false,
						minLength: 1,
						maxLength: 200,
						transform: sanitizers.trim,
					})
				: undefined;

			// Build model_mappings JSON if custom model specified
			let modelMappings: string | null = null;
			if (customModel) {
				modelMappings = JSON.stringify({ custom: customModel });
			}

			if (!checkAwsProfileExists(profile)) {
				return errorResponse(
					BadRequest(
						`AWS profile '${profile}' not found. Check ~/.aws/credentials or run: aws configure --profile ${profile}`,
					),
				);
			}

			// Store profile and region in custom_endpoint as "bedrock:profile:region"
			const bedrockConfig = `bedrock:${profile}:${region}`;

			// Create Bedrock account directly in database
			const { paused: createPaused, pauseReason: createPauseReason } =
				parseCreatePaused(body);
			const accountId = crypto.randomUUID();
			const now = Date.now();
			const oneYearFromNow = now + 365 * 24 * 60 * 60 * 1000; // 1 year expiry
			const db = dbOps.getAdapter();

			const conflict = await assertAccountNameAvailable(
				dbOps,
				name,
				"bedrock",
				bedrockConfig,
			);
			if (conflict) return conflict;
			await db.run(
				`INSERT INTO accounts (
					id, name, provider, api_key, refresh_token, access_token,
					expires_at, created_at, request_count, total_requests, priority, custom_endpoint, cross_region_mode, model_mappings, paused, pause_reason
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				[
					accountId,
					name,
					"bedrock",
					null, // No API key - uses AWS credentials
					"", // Empty refresh token
					null, // No access token
					oneYearFromNow, // Set expiry to 1 year from now
					now,
					0,
					0,
					priority,
					bedrockConfig,
					crossRegionMode,
					modelMappings,
					createPaused,
					createPauseReason,
				],
			);

			log.info(
				`Successfully added Bedrock account: ${name} (Priority ${priority})`,
			);

			const account = await db.getMain<{
				id: string;
				name: string;
				provider: string;
				request_count: number;
				total_requests: number;
				last_used: number | null;
				created_at: number;
				expires_at: number | null;
				refresh_token: string;
				paused: number;
			}>(
				`SELECT
					id, name, provider, request_count, total_requests,
					last_used, created_at, expires_at, refresh_token,
					COALESCE(paused, 0) as paused
				FROM accounts WHERE id = ?`,
				[accountId],
			);

			if (!account) {
				return errorResponse(
					InternalServerError("Failed to retrieve created account"),
				);
			}

			return accountCreatedResponse(accountId, {
				message: `Bedrock account '${name}' added successfully`,
				account: {
					id: account.id,
					name: account.name,
					provider: account.provider,
					request_count: account.request_count,
					total_requests: account.total_requests,
					last_used: account.last_used,
					created_at: new Date(account.created_at),
					expires_at: account.expires_at ? new Date(account.expires_at) : null,
					tokenStatus: "valid",
					mode: "bedrock",
					paused: account.paused === 1,
					cross_region_mode: crossRegionMode,
				},
			});
		} catch (error) {
			log.error("Failed to add Bedrock account:", error);
			if (error instanceof ValidationError) {
				return errorResponse(BadRequest(error.message));
			}
			return errorResponse(
				InternalServerError(
					error instanceof Error ? error.message : "Failed to add account",
				),
			);
		}
	};
}

export function createKiloAccountAddHandler(dbOps: DatabaseOperations) {
	return async (req: Request): Promise<Response> => {
		try {
			const body = await req.json();
			rejectRetiredModelMappingInput(body);

			const name = validateString(body.name, "name", {
				required: true,
				minLength: 1,
				maxLength: 100,
				pattern: patterns.accountName,
				patternErrorMessage:
					"can only contain letters, numbers, spaces, hyphens, underscores, and dots",
				transform: sanitizers.trim,
			});

			if (!name) {
				return errorResponse(BadRequest("Account name is required"));
			}

			const apiKey = validateString(body.apiKey, "apiKey", {
				required: true,
				minLength: 1,
			});

			if (!apiKey) {
				return errorResponse(BadRequest("API key is required"));
			}

			const priority =
				validateNumber(body.priority, "priority", {
					min: 0,
					max: 100,
					integer: true,
				}) || 0;

			// Validate and sanitize model mappings if provided
			let validatedModelMappings = null;
			if (body.modelMappings && typeof body.modelMappings === "object") {
				try {
					const sanitized = validateAndSanitizeModelMappings(
						body.modelMappings,
					);
					if (sanitized && Object.keys(sanitized).length > 0) {
						validatedModelMappings = JSON.stringify(sanitized);
					}
				} catch (err) {
					return errorResponse(
						BadRequest(
							`Invalid model mappings: ${err instanceof Error ? err.message : String(err)}`,
						),
					);
				}
			}

			// Create Kilo account in database
			const { paused: createPaused, pauseReason: createPauseReason } =
				parseCreatePaused(body);
			const accountId = crypto.randomUUID();
			const now = Date.now();
			const db = dbOps.getAdapter();

			const conflict = await assertAccountNameAvailable(
				dbOps,
				name,
				"kilo",
				null,
			);
			if (conflict) return conflict;

			await db.run(
				`INSERT INTO accounts (
					id, name, provider, api_key, refresh_token, access_token,
					expires_at, created_at, request_count, total_requests, priority, custom_endpoint, model_mappings, paused, pause_reason
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				[
					accountId,
					name,
					"kilo",
					apiKey,
					null,
					null,
					now + 365 * 24 * 60 * 60 * 1000,
					now,
					0,
					0,
					priority,
					null,
					validatedModelMappings,
					createPaused,
					createPauseReason,
				],
			);

			log.info(
				`Successfully added Kilo Gateway account: ${name} (Priority ${priority})`,
			);

			const account = await db.getMain<{
				id: string;
				name: string;
				provider: string;
				request_count: number;
				total_requests: number;
				last_used: number | null;
				created_at: number;
				expires_at: number;
				refresh_token: string;
				paused: number;
			}>(
				`SELECT
					id, name, provider, request_count, total_requests,
					last_used, created_at, expires_at, refresh_token,
					COALESCE(paused, 0) as paused
				FROM accounts WHERE id = ?`,
				[accountId],
			);

			if (!account) {
				return errorResponse(
					InternalServerError("Failed to retrieve created account"),
				);
			}

			return accountCreatedResponse(accountId, {
				message: `Kilo Gateway account '${name}' added successfully`,
				account: {
					id: account.id,
					name: account.name,
					provider: account.provider,
					requestCount: account.request_count,
					totalRequests: account.total_requests,
					lastUsed: account.last_used
						? new Date(account.last_used).toISOString()
						: null,
					created: new Date(account.created_at).toISOString(),
					paused: account.paused === 1,
					priority: priority,
					tokenStatus: "valid" as const,
					tokenExpiresAt: new Date(account.expires_at).toISOString(),
					rateLimitStatus: "OK",
					rateLimitReset: null,
					rateLimitRemaining: null,
					rateLimitedUntil: null,
					sessionInfo: "No active session",
					hasRefreshToken: false,
				},
			});
		} catch (error) {
			log.error("Kilo Gateway account creation error:", error);
			return errorResponse(
				error instanceof Error
					? error
					: new Error("Failed to create Kilo Gateway account"),
			);
		}
	};
}

export function createAlibabaCodingPlanAccountAddHandler(
	dbOps: DatabaseOperations,
) {
	return async (req: Request): Promise<Response> => {
		try {
			const body = await req.json();
			rejectRetiredModelMappingInput(body);

			const name = validateString(body.name, "name", {
				required: true,
				minLength: 1,
				maxLength: 100,
				pattern: patterns.accountName,
				patternErrorMessage:
					"can only contain letters, numbers, spaces, hyphens, underscores, and dots",
				transform: sanitizers.trim,
			});

			if (!name) {
				return errorResponse(BadRequest("Account name is required"));
			}

			const apiKey = validateString(body.apiKey, "apiKey", {
				required: true,
				minLength: 1,
			});

			if (!apiKey) {
				return errorResponse(BadRequest("API key is required"));
			}

			const priority =
				validateNumber(body.priority, "priority", {
					min: 0,
					max: 100,
					integer: true,
				}) || 0;

			let validatedModelMappings = null;
			if (body.modelMappings && typeof body.modelMappings === "object") {
				try {
					const sanitized = validateAndSanitizeModelMappings(
						body.modelMappings,
					);
					if (sanitized && Object.keys(sanitized).length > 0) {
						validatedModelMappings = JSON.stringify(sanitized);
					}
				} catch (err) {
					return errorResponse(
						BadRequest(
							`Invalid model mappings: ${err instanceof Error ? err.message : String(err)}`,
						),
					);
				}
			}

			const { paused: createPaused, pauseReason: createPauseReason } =
				parseCreatePaused(body);
			const accountId = crypto.randomUUID();
			const now = Date.now();
			const db = dbOps.getAdapter();

			const conflict = await assertAccountNameAvailable(
				dbOps,
				name,
				"alibaba-coding-plan",
				null,
			);
			if (conflict) return conflict;

			await db.run(
				`INSERT INTO accounts (
					id, name, provider, api_key, refresh_token, access_token,
					expires_at, created_at, request_count, total_requests, priority, custom_endpoint, model_mappings, paused, pause_reason
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				[
					accountId,
					name,
					"alibaba-coding-plan",
					apiKey,
					apiKey,
					apiKey,
					now + 365 * 24 * 60 * 60 * 1000,
					now,
					0,
					0,
					priority,
					null,
					validatedModelMappings,
					createPaused,
					createPauseReason,
				],
			);

			log.info(
				`Successfully added Alibaba Coding Plan account: ${name} (Priority ${priority})`,
			);

			const account = await db.getMain<{
				id: string;
				name: string;
				provider: string;
				request_count: number;
				total_requests: number;
				last_used: number | null;
				created_at: number;
				expires_at: number;
				refresh_token: string;
				paused: number;
			}>(
				`SELECT
					id, name, provider, request_count, total_requests,
					last_used, created_at, expires_at, refresh_token,
					COALESCE(paused, 0) as paused
				FROM accounts WHERE id = ?`,
				[accountId],
			);

			if (!account) {
				return errorResponse(
					InternalServerError("Failed to retrieve created account"),
				);
			}

			return accountCreatedResponse(accountId, {
				message: `Alibaba Coding Plan account '${name}' added successfully`,
				account: {
					id: account.id,
					name: account.name,
					provider: account.provider,
					requestCount: account.request_count,
					totalRequests: account.total_requests,
					lastUsed: account.last_used
						? new Date(account.last_used).toISOString()
						: null,
					created: new Date(account.created_at).toISOString(),
					paused: account.paused === 1,
					priority: priority,
					tokenStatus: "valid" as const,
					tokenExpiresAt: new Date(account.expires_at).toISOString(),
					rateLimitStatus: "OK",
					rateLimitReset: null,
					rateLimitRemaining: null,
					rateLimitedUntil: null,
					sessionInfo: "No active session",
					hasRefreshToken: false,
				},
			});
		} catch (error) {
			log.error("Alibaba Coding Plan account creation error:", error);
			return errorResponse(
				error instanceof Error
					? error
					: new Error("Failed to create Alibaba Coding Plan account"),
			);
		}
	};
}

export function createOpenRouterAccountAddHandler(dbOps: DatabaseOperations) {
	return async (req: Request): Promise<Response> => {
		try {
			const body = await req.json();
			rejectRetiredModelMappingInput(body);

			const name = validateString(body.name, "name", {
				required: true,
				minLength: 1,
				maxLength: 100,
				pattern: patterns.accountName,
				patternErrorMessage:
					"can only contain letters, numbers, spaces, hyphens, underscores, and dots",
				transform: sanitizers.trim,
			});

			if (!name) {
				return errorResponse(BadRequest("Account name is required"));
			}

			const apiKey = validateString(body.apiKey, "apiKey", {
				required: true,
				minLength: 1,
			});

			if (!apiKey) {
				return errorResponse(BadRequest("API key is required"));
			}

			const priority =
				validateNumber(body.priority, "priority", {
					min: 0,
					max: 100,
					integer: true,
				}) || 0;

			// Validate and sanitize model mappings (optional)
			let modelMappings = null;
			if (body.modelMappings) {
				if (typeof body.modelMappings !== "object") {
					throw new ValidationError("Model mappings must be an object");
				}
				try {
					const validatedMappings = validateAndSanitizeModelMappings(
						body.modelMappings,
					);
					if (validatedMappings && Object.keys(validatedMappings).length > 0) {
						modelMappings = JSON.stringify(validatedMappings);
					}
				} catch (error) {
					if (error instanceof ValidationError) {
						throw error;
					}
					// biome-ignore lint/nursery/useErrorCause: Unknown input/parser exceptions are deliberately replaced with a fixed validation error; retain no unvetted payload.
					throw new ValidationError("Invalid model mappings format");
				}
			}

			// Create OpenRouter account in database
			const { paused: createPaused, pauseReason: createPauseReason } =
				parseCreatePaused(body);
			const accountId = crypto.randomUUID();
			const now = Date.now();
			const db = dbOps.getAdapter();

			const conflict = await assertAccountNameAvailable(
				dbOps,
				name,
				"openrouter",
				null,
			);
			if (conflict) return conflict;

			await db.run(
				`INSERT INTO accounts (
					id, name, provider, api_key, refresh_token, access_token,
					expires_at, created_at, request_count, total_requests, priority, custom_endpoint, model_mappings, paused, pause_reason
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				[
					accountId,
					name,
					"openrouter",
					apiKey,
					null,
					null,
					now + 365 * 24 * 60 * 60 * 1000,
					now,
					0,
					0,
					priority,
					null,
					modelMappings,
					createPaused,
					createPauseReason,
				],
			);

			log.info(
				`Successfully added OpenRouter account: ${name} (Priority ${priority})`,
			);

			const account = await db.getMain<{
				id: string;
				name: string;
				provider: string;
				request_count: number;
				total_requests: number;
				last_used: number | null;
				created_at: number;
				expires_at: number;
				refresh_token: string;
				paused: number;
			}>(
				`SELECT
					id, name, provider, request_count, total_requests,
					last_used, created_at, expires_at, refresh_token,
					COALESCE(paused, 0) as paused
				FROM accounts WHERE id = ?`,
				[accountId],
			);

			if (!account) {
				return errorResponse(
					InternalServerError("Failed to retrieve created account"),
				);
			}

			return accountCreatedResponse(accountId, {
				message: `OpenRouter account '${name}' added successfully`,
				account: {
					id: account.id,
					name: account.name,
					provider: account.provider,
					requestCount: account.request_count,
					totalRequests: account.total_requests,
					lastUsed: account.last_used
						? new Date(account.last_used).toISOString()
						: null,
					created: new Date(account.created_at).toISOString(),
					paused: account.paused === 1,
					priority: priority,
					tokenStatus: "valid" as const,
					tokenExpiresAt: new Date(account.expires_at).toISOString(),
					rateLimitStatus: "OK",
					rateLimitReset: null,
					rateLimitRemaining: null,
					rateLimitedUntil: null,
					sessionInfo: "No active session",
					hasRefreshToken: false,
				},
			});
		} catch (error) {
			log.error("OpenRouter account creation error:", error);
			if (error instanceof ValidationError) {
				return errorResponse(BadRequest(error.message));
			}
			return errorResponse(
				error instanceof Error
					? error
					: new Error("Failed to create OpenRouter account"),
			);
		}
	};
}

/**
 * Force an immediate usage data refresh for an OAuth account.
 *
 * For Anthropic accounts this restarts the free `/api/oauth/usage` polling
 * loop. For Codex accounts there is no free usage endpoint, so this sends a
 * minimal real `/responses` request, aborts it after capturing headers, and
 * parses the `x-codex-*` usage values off the response.
 */
export function createAccountRefreshUsageHandler(dbOps: DatabaseOperations) {
	return async (_req: Request, accountId: string): Promise<Response> => {
		try {
			const account = await dbOps.getAccount(accountId);

			if (!account) {
				return errorResponse(NotFound("Account not found"));
			}

			if (
				account.provider !== "anthropic" &&
				account.provider !== "codex" &&
				account.provider !== "xai"
			) {
				return errorResponse(
					BadRequest(
						"Usage refresh is only available for Anthropic OAuth, Codex, and xAI accounts",
					),
				);
			}

			if (!account.access_token && !account.refresh_token) {
				return errorResponse(
					BadRequest(
						`Account '${account.name}' has no tokens - please re-authenticate`,
					),
				);
			}

			if (account.provider === "codex") {
				const outcome = await refreshCodexUsageForAccount(accountId);
				log.info(
					`Codex usage refresh requested for account '${account.name}' (success: ${outcome.success})`,
				);
				return jsonResponse({
					success: outcome.success,
					message: outcome.message,
					pollingRestarted: false,
				});
			}

			clearAccountRefreshCache(accountId);
			const refreshStartedAt = Date.now();
			// The restart resolves once the new poll has registered, so this
			// refresh joins its first usage fetch and the reply waits for it.
			const pollingRestarted = await restartUsagePollingForAccount(accountId);
			const cacheRefreshed = await usageCache.refreshNow(accountId);
			const usageLockedUntil = cacheRefreshed
				? null
				: usageCache.getRateLimitedUntil(accountId);
			// Only this refresh's own check, refused by Anthropic for the
			// organization (#941). An older refusal stays on record through a
			// 5xx, a 429 or a check that never ran, and then says nothing about
			// this attempt.
			const usageOrgRefusedAt = cacheRefreshed
				? null
				: usageCache.getOrgRefusedAt(accountId);
			const usageOrgRefused =
				usageOrgRefusedAt !== null && usageOrgRefusedAt >= refreshStartedAt;

			log.info(
				`Usage refresh requested for account '${account.name}' (polling restarted: ${pollingRestarted}, cache refreshed: ${cacheRefreshed})`,
			);

			return jsonResponse({
				success: true,
				message: cacheRefreshed
					? `Usage refreshed for account '${account.name}'.`
					: usageOrgRefused
						? `Anthropic refused the latest usage check for account '${account.name}' for its organization (403 permission_error). Check billing and Claude Code access on claude.ai; the card shows Anthropic refused until a usage check is accepted.`
						: pollingRestarted && usageLockedUntil !== null
							? `The usage endpoint asked the router to wait until ${new Date(usageLockedUntil).toISOString()} for account '${account.name}'; usage updates then.`
							: pollingRestarted
								? `Usage polling restarted for account '${account.name}', but the first usage fetch did not finish; usage updates on the next poll.`
								: `Polling could not be restarted for account '${account.name}' — usage data may not update.`,
				pollingRestarted,
				cacheRefreshed,
			});
		} catch (error) {
			log.error("Account refresh usage error:", error);
			return errorResponse(
				error instanceof Error
					? error
					: new Error("Failed to refresh usage data"),
			);
		}
	};
}
