import type { ComboFamily } from "./combo";

export type RateLimitReason =
	| "upstream_429_with_reset"
	| "upstream_429_no_reset_probe_cooldown"
	| "upstream_402_payment_required"
	| "model_fallback_429"
	| "all_models_exhausted_429"
	/** Fresh usage proves a generic Anthropic 429 is isolated to one model family. */
	| "model_scoped_429"
	/** Anthropic 529 overloaded_error with a Retry-After reset time. */
	| "upstream_529_overloaded_with_reset"
	/** Anthropic 529 overloaded_error with no Retry-After header; probe cooldown applied. */
	| "upstream_529_overloaded_no_reset"
	/** Anthropic 429 with `overage-disabled-reason: out_of_credits` — credits/overage
	 *  depleted for a specific model/beta (e.g. context-1m); account is NOT benched,
	 *  request fails over. */
	| "out_of_credits"
	/** Anthropic 400 `invalid_request_error` for extra-usage credit depletion on
	 *  OAuth accounts used by third-party apps (e.g. OpenCode). NOT account-wide/
	 *  model-scoped in the rate-limit sense — the account is not benched, and by
	 *  the time this is detected the response has typically already been passed
	 *  through to the client. */
	| "extra_usage_exhausted"
	/** Native xAI 402 (payment/capacity) response. A neutral operational reason,
	 *  not generic payment semantics: xAI returns 402 for capacity exhaustion,
	 *  not billing failure. Distinct from `upstream_429_with_reset`/
	 *  `upstream_429_no_reset_probe_cooldown` so operators can tell native xAI
	 *  capacity cooldowns apart from ordinary upstream rate limiting. */
	| "xai_capacity_402"
	/** Anthropic 429 that reports no rate-limit window at all — `x-should-retry:
	 *  true` and not a single `anthropic-ratelimit-*` / `x-ratelimit-*` header or
	 *  `retry-after`. Live measurement showed this to be request-scoped rather
	 *  than account-wide: the same account served 200s seconds either side of the
	 *  rejection on the same model, while every other account rejected the same
	 *  request identically, and retries spanning 11s never once cleared it. The
	 *  account is NOT benched — the request fails over and the account stays in
	 *  rotation. */
	| "windowless_429"
	/** Anthropic 403 `permission_error` — the account's ORGANIZATION forbids the
	 *  request: a failed subscription payment, OAuth disabled org-wide, or Claude
	 *  Code subscription access turned off by an admin. Nothing about the
	 *  account's own quota is wrong, but it cannot serve any request until the
	 *  organization is fixed upstream (the payment made or the setting
	 *  restored), so it is benched like an exhausted window and the request
	 *  fails over. Unlike `out_of_credits` / `extra_usage_exhausted` this is
	 *  account-wide, not scoped to a model or surface, so it DOES count as a
	 *  circuit failure. Not time-bounded: the bench will expire and the
	 *  single-flight recovery probe will rediscover the 403 until the
	 *  organization is fixed. On 2026-11-16 a failed payment produced
	 *  `oauth_not_allowed_for_organization`; after renewal the account served
	 *  again with no router action. */
	| "org_permission_denied"
	/** Anthropic 403 `verification_required`: the account is held until its owner
	 *  verifies. Account-wide, benched like `org_permission_denied`. */
	| "account_verification_required";

// Usage data types for Anthropic accounts
export interface UsageWindowData {
	utilization: number | null;
	resets_at: string | null;
}

// Anthropic's generic per-limit representation (2026 usage API). Session and
// all-models weekly come as kind "session" / "weekly_all"; per-model weekly caps
// (Fable/Opus/Sonnet) come ONLY as kind "weekly_scoped" with scope.model.
export interface UsageLimit {
	kind: string;
	group?: string;
	percent: number | null;
	severity?: "normal" | "warning" | "critical" | string;
	resets_at: string | null;
	scope?: {
		model?: { id: string | null; display_name: string } | null;
		surface?: string | null;
	} | null;
	is_active?: boolean;
}

// Overage / pay-as-you-go credit spend block.
export interface UsageSpend {
	used?: { amount_minor: number; currency: string; exponent: number } | null;
	limit?: unknown;
	percent?: number | null;
	severity?: string;
	enabled?: boolean;
	currency?: string | null;
	disabled_reason?: string | null;
}

export interface AnthropicUsageData {
	five_hour?: UsageWindowData;
	seven_day?: UsageWindowData;
	seven_day_oauth_apps?: UsageWindowData;
	seven_day_opus?: UsageWindowData;
	seven_day_sonnet?: UsageWindowData;
	seven_day_fable?: UsageWindowData;
	// Generic limits[] (2026 API) — authoritative source for per-model weekly
	// caps. NOTE: NanoGPTUsageData.limits is a different (object) shape; ALWAYS
	// disambiguate with Array.isArray(usageData.limits).
	limits?: UsageLimit[];
	spend?: UsageSpend;
}

// Usage data types for NanoGPT accounts
export interface NanoGPTUsageWindow {
	used: number;
	remaining: number;
	percentUsed: number; // 0-1 decimal range from API, displayed as 0-100%
	resetAt: number; // Unix timestamp in milliseconds
}

export interface NanoGPTUsageData {
	active: boolean; // true = subscription active, false = PayG mode
	limits: {
		daily: number;
		monthly: number;
	};
	enforceDailyLimit: boolean;
	daily: NanoGPTUsageWindow;
	monthly: NanoGPTUsageWindow;
	state: "active" | "grace" | "inactive";
	graceUntil: string | null;
}

// Usage data types for Zai accounts
export interface ZaiUsageWindow {
	used: number;
	remaining: number;
	percentage: number; // 0-100 from API
	resetAt: number | null; // Unix timestamp in milliseconds
	type: string;
}

export interface ZaiUsageData {
	time_limit: ZaiUsageWindow | null;
	/** Short token window (5-hour on current plans) — the nearest reset. */
	tokens_limit: ZaiUsageWindow | null;
	/** Long token window (weekly on current plans), null on single-window plans. */
	tokens_limit_weekly: ZaiUsageWindow | null;
}

// Usage data types for Kilo accounts
export interface KiloUsageData {
	remainingUsd: number; // Remaining credits in USD
	microdollarsUsed: number;
	totalMicrodollarsAcquired: number;
	utilizationPercent: number; // 0-100
}

// Usage data types for Alibaba Coding Plan accounts
export interface AlibabaCodingPlanQuotaWindow {
	used: number;
	total: number;
	percentUsed: number; // 0-100
	resetAt: number | null; // Unix timestamp in milliseconds
}

export interface AlibabaCodingPlanUsageData {
	five_hour: AlibabaCodingPlanQuotaWindow;
	weekly: AlibabaCodingPlanQuotaWindow;
	monthly: AlibabaCodingPlanQuotaWindow;
	planName: string | null;
	status: string | null;
	remainingDays: number | null;
}

// Usage data types for xAI/Grok accounts
export interface XaiUsageWindow {
	utilization: number; // 0-100 Grok Build credits utilization
	resets_at: string | null; // ISO timestamp when available
}

export interface XaiUsageData {
	credits: XaiUsageWindow;
}

// Usage data types for MiniMax Token Plan accounts. Mirrors
// MinimaxUsageWindow/MinimaxUsageData in
// packages/providers/src/minimax-usage-fetcher.ts — camelCase `resetAt`
// (epoch ms), distinct from the Anthropic-style snake_case `resets_at`.
export interface MinimaxUsageWindow {
	utilization: number; // 0-100. 0 = fully available, 100 = exhausted.
	remainingPercent: number; // 0-100, straight from the API.
	resetAt: number | null; // Epoch milliseconds.
	intervalMs: number | null; // Window length in ms.
}

export interface MinimaxUsageData {
	five_hour: MinimaxUsageWindow | null;
	seven_day: MinimaxUsageWindow | null;
}

// Combined usage data type that supports all providers
export type FullUsageData =
	| AnthropicUsageData
	| NanoGPTUsageData
	| ZaiUsageData
	| KiloUsageData
	| AlibabaCodingPlanUsageData
	| XaiUsageData
	| MinimaxUsageData;

/**
 * One spent plan limit the router keeps a Claude login off for, taken from a
 * usage reading while the login's extra-usage switch is on. A `family` hold
 * covers one model family; an `account` hold (5-hour or weekly) covers every
 * model. It applies while the clock is before `resetsAtMs`.
 */
export interface ExtraUsageHold {
	windowKey: string;
	scope: "account" | "family";
	modelFamily: string | null;
	resetsAtMs: number;
	startedAt: number;
}

/**
 * The holds from usage readings stored on one login, with the time of the
 * reading that last changed them. A reading older than `readingAt` never
 * replaces them.
 */
export interface ExtraUsageHoldState {
	readingAt: number;
	holds: ExtraUsageHold[];
}

function isExtraUsageHold(value: unknown): value is ExtraUsageHold {
	if (!value || typeof value !== "object") return false;
	const hold = value as Record<string, unknown>;
	return (
		typeof hold.windowKey === "string" &&
		(hold.scope === "account" || hold.scope === "family") &&
		(hold.modelFamily === null || typeof hold.modelFamily === "string") &&
		typeof hold.resetsAtMs === "number" &&
		Number.isFinite(hold.resetsAtMs) &&
		typeof hold.startedAt === "number" &&
		Number.isFinite(hold.startedAt)
	);
}

/** Parse the stored `extra_usage_holds` value; anything malformed reads as no holds. */
export function parseExtraUsageHoldState(
	raw: string | null | undefined,
): ExtraUsageHoldState | null {
	if (!raw) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return null;
	}
	if (!parsed || typeof parsed !== "object") return null;
	const state = parsed as Record<string, unknown>;
	if (
		typeof state.readingAt !== "number" ||
		!Number.isFinite(state.readingAt) ||
		!Array.isArray(state.holds)
	) {
		return null;
	}
	return {
		readingAt: state.readingAt,
		holds: state.holds.filter(isExtraUsageHold),
	};
}

/**
 * A Claude login's extra-usage setting at Anthropic, read from its cached
 * usage reading. `unknown` covers no reading, an out-of-date one, and a state
 * the router cannot place as on or off.
 */
export interface AccountExtraUsage {
	state: "on" | "off" | "unknown";
	/** When the cached reading was taken; null when none is cached. */
	readingAt: number | null;
}

/** A hold from a response billed to extra usage. */
export interface AccountExtraUsageBilledHold {
	/** When the billed response arrived; null for a pause from before holds were recorded. */
	billedAt: number | null;
	/** The model family of the billed response; null when not recorded. */
	family: string | null;
}

/**
 * What applying a usage reading to holds, and checking holds just before a
 * send, read from one account row, fresh by id.
 */
export interface ExtraUsageHoldInputs {
	provider: string;
	createdAt: number;
	switchOn: boolean;
	holds: ExtraUsageHoldState | null;
	/** The stored text `holds` was read from, to detect a concurrent write. */
	storedHolds: string | null;
	paused: boolean;
	pauseReason: string | null;
	overageBilledAt: number | null;
	overageBilledFamily: string | null;
}

// Database row types that match the actual database schema
export interface AccountRow {
	id: string;
	name: string;
	provider: string | null;
	api_key: string | null;
	refresh_token: string | null;
	access_token: string | null;
	expires_at: number | null;
	created_at: number;
	last_used: number | null;
	request_count: number;
	total_requests: number;
	rate_limited_until?: number | null;
	rate_limited_reason?: RateLimitReason | null;
	rate_limited_at?: number | null;
	session_start?: number | null;
	session_request_count?: number;
	paused?: boolean | number | null;
	requires_reauth?: boolean | number | null;
	rate_limit_reset?: number | null;
	rate_limit_status?: string | null;
	rate_limit_remaining?: number | null;
	priority?: number;
	auto_fallback_enabled?: boolean | number | null;
	auto_refresh_enabled?: boolean | number | null;
	auto_pause_on_overage_enabled?: boolean | number | null;
	peak_hours_pause_enabled?: boolean | number | null;
	codex_credit_drain_enabled?: boolean | number | null;
	codex_auto_redeem_enabled?: boolean | number | null;
	codex_auto_redeem_wait_for_refill?: boolean | number | null;
	codex_auto_redeem_on_demand?: boolean | number | null;
	public_value_enabled?: boolean | number | null;
	public_value_label?: string | null;
	public_value_id?: string | null;
	public_value_plan?: string | null;
	renewal_date?: string | null;
	renewal_interval?: string | null;
	subscription_active_until?: number | null;
	custom_endpoint?: string | null;
	model_mappings?: string | null; // JSON string for OpenAI-compatible providers
	cross_region_mode?: string | null; // Bedrock cross-region inference mode
	billing_type?: string | null; // Per-account billing override
	pause_reason?: string | null; // null=not paused, 'manual'=user paused, 'overage'=billing overage
	refresh_token_issued_at?: number | null; // Timestamp when the current refresh token was issued (updated on each token refresh)
	refresh_token_expires_at?: number | null;
	consecutive_rate_limits?: number | null;
	extra_usage_holds?: string | null; // JSON ExtraUsageHoldState
	overage_billed_at?: number | null;
	overage_billed_family?: string | null;
}

// Domain model - used throughout the application
export interface Account {
	id: string;
	name: string;
	provider: string;
	api_key: string | null;
	refresh_token: string | null;
	access_token: string | null;
	expires_at: number | null;
	request_count: number;
	total_requests: number;
	last_used: number | null;
	created_at: number;
	rate_limited_until: number | null;
	rate_limited_reason: RateLimitReason | null;
	rate_limited_at: number | null;
	session_start: number | null;
	session_request_count: number;
	paused: boolean;
	requires_reauth: boolean;
	rate_limit_reset: number | null;
	rate_limit_status: string | null;
	rate_limit_remaining: number | null;
	priority: number;
	auto_fallback_enabled: boolean;
	auto_refresh_enabled: boolean;
	auto_pause_on_overage_enabled: boolean;
	peak_hours_pause_enabled: boolean;
	/**
	 * Optional on purpose: absent = off = "keep" (default behavior), so existing
	 * Account fixtures need no edit. toAccount always sets it.
	 */
	codex_credit_drain_enabled?: boolean;
	/**
	 * Codex only (#1114): use one banked reset by itself once the weekly
	 * window is full. Optional like the drain flag: absent = off.
	 */
	codex_auto_redeem_enabled?: boolean;
	codex_auto_redeem_wait_for_refill?: boolean;
	codex_auto_redeem_on_demand?: boolean;
	/**
	 * Public subscription value feed (#536). Optional like the drain flag so
	 * existing fixtures need no edit: absent = not published. toAccount always
	 * sets them. The id is server-generated and only ever leaves the process
	 * through the public feed, never through the admin account payloads.
	 */
	public_value_enabled?: boolean;
	public_value_label?: string | null;
	public_value_id?: string | null;
	/** Catalog key of the plan shown on the public feed (null = none). */
	public_value_plan?: string | null;
	/**
	 * Subscription renewal (#1274), display-only. `renewal_date` is a
	 * `YYYY-MM-DD` renewal the operator entered and `renewal_interval` is
	 * `monthly` or `yearly`; `subscription_active_until` (epoch ms) is the paid
	 * period end a ChatGPT sign-in token reported. `resolveAccountRenewal` in
	 * @hov-router/core turns them into the next renewal date.
	 */
	renewal_date?: string | null;
	renewal_interval?: string | null;
	subscription_active_until?: number | null;
	custom_endpoint: string | null;
	model_mappings: string | null; // JSON string for OpenAI-compatible providers
	cross_region_mode: string | null; // Bedrock cross-region inference mode
	billing_type: string | null;
	pause_reason: string | null; // null=not paused, 'manual'=user paused, 'overage'=billing overage
	refresh_token_issued_at: number | null; // Timestamp when the current refresh token was issued (updated on each token refresh)
	/** When the Claude sign-in ends (epoch ms). Warnings only; null = unknown. */
	refresh_token_expires_at?: number | null;
	consecutive_rate_limits: number;
	/**
	 * Holds from usage readings while the extra-usage switch is on. Optional
	 * like the drain flag so existing fixtures need no edit: absent = none.
	 * toAccount always sets it.
	 */
	extra_usage_holds?: ExtraUsageHoldState | null;
	/**
	 * When a billed response started the current `overage` pause, and the
	 * billed model's family (null when unknown or mixed). Read only while
	 * that pause is set; a pause from before these columns has no time.
	 */
	overage_billed_at?: number | null;
	overage_billed_family?: string | null;
}

// Session statistics for 5-hour token window
export interface SessionStats {
	requests: number;
	inputTokens: number;
	cacheCreationInputTokens: number;
	cacheReadInputTokens: number;
	outputTokens: number;
	planCostUsd: number;
	apiCostUsd: number;
}

/**
 * The usage window actually closest to blocking an account right now,
 * INCLUDING per-model (`weekly_scoped`) caps.
 *
 * **Display only. Never route on this.** `usageUtilization` below is the
 * routing-side number and deliberately excludes scoped windows, because
 * counting a single family's cap there would read the whole account as
 * exhausted and remove every lane. The two answers differ on purpose:
 *
 * - routing asks "how much account-wide capacity is left?"
 * - an operator asks "what is stopping me right now?"
 *
 * Produced by `getBindingConstraint()` in the proxy package, which aliases this
 * type so both sides cannot drift.
 */
export interface AccountBindingConstraint {
	readonly window: string;
	readonly utilization: number;
	readonly resetAtMs: number | null;
	readonly scope: "account" | "family";
	readonly modelFamily: string | null;
}

/**
 * Banked rate-limit resets on one Codex account, as last observed.
 *
 * `tracked` is false for a custom-endpoint account, which never reports
 * resets. A stale account keeps its last values; it never reads as zero.
 * Times are epoch milliseconds.
 */
export interface BankedResets {
	tracked: boolean;
	availableCount: number | null;
	applicableCount: number | null;
	soonestExpiresAt: number | null;
	/** True when an available reset has no expiry. */
	doesNotExpire: boolean;
	/** True when a reset could be redeemed against the current limit. */
	appliesNow: boolean;
	stale: boolean;
	observedAt: number | null;
	/**
	 * The latest request the account's automatic-use switch made (#1114), or
	 * null when it never made one. The account list always sets it.
	 */
	lastAutomaticUse?: BankedResetsAutomaticUse | null;
	/** Deadline of the last poll's active wait, not a scheduled spend. */
	automaticWaitUntil?: number;
}

/** One request made by an account's automatic-use switch (#1114). */
export interface BankedResetsAutomaticUse {
	requestId: string;
	/** `pending`, `unknown` and `retryable` mean the request is still open. */
	state: CodexResetRedemptionState;
	outcome: RedeemResetOutcome;
	requestedAt: number;
	completedAt: number | null;
	/** Sends so far; the switch stops resending after three. */
	attempts: number;
}

export interface BankedResetsAppliesNowEntry {
	accountId: string;
	accountName: string;
	applicableCount: number;
	stale: boolean;
}

/**
 * Fleet view of banked resets. `totalAvailable` counts each ChatGPT
 * account once, however many router accounts share it.
 */
export interface BankedResetsSummary {
	totalAvailable: number;
	/** False until any tracked login has reported a valid count. Older servers omit this. */
	hasKnownBalance?: boolean;
	soonestExpiresAt: number | null;
	appliesNow: BankedResetsAppliesNowEntry[];
	anyStale: boolean;
	trackedAccounts: number;
}

/**
 * Where one redemption request stands. `pending`, `unknown` and `retryable`
 * are open: the account takes no other request id until the open one closes.
 * `abandoned` closes a request that must never be sent: an account merge
 * found two open requests, or the account now signs in to a different
 * ChatGPT account than the request was confirmed for.
 */
export type CodexResetRedemptionState =
	| "pending"
	| "unknown"
	| "retryable"
	| "done"
	| "refused"
	| "abandoned";

/** What the result sentence says happened (R12). */
export type RedeemResetOutcome =
	| "reset"
	| "already_redeemed"
	| "nothing_to_reset"
	| "no_credit"
	/** OpenAI's answer was lost or unclear; retrying with the same id is safe. */
	| "unclear"
	/** OpenAI asked for a retry (401 or 429); nothing is known to be spent. */
	| "retry"
	/** OpenAI refused the router's request; use `/usage` in the Codex CLI. */
	| "refused"
	/** Closed by an account merge; the outcome is unknown. */
	| "abandoned"
	/**
	 * Closed without sending: the account now signs in to a different
	 * ChatGPT account than the request was confirmed for.
	 */
	| "account_changed";

/**
 * Whether a credit was spent, judged from the available count before the
 * request and after the refresh that follows it (KTD11). `not_confirmed`
 * means no fresh count arrived, or OpenAI reported a reset the count does
 * not show yet.
 */
export type RedeemResetSpend = "spent" | "not_spent" | "not_confirmed";

/** 200 body of `POST /api/accounts/:id/redeem-reset`. */
export interface RedeemResetResponse {
	requestId: string;
	accountId: string;
	state: CodexResetRedemptionState;
	outcome: RedeemResetOutcome;
	/** Windows OpenAI reported resetting, when it answered 200. */
	windowsReset: number | null;
	/** Present once the request reached `done`; null otherwise. */
	spend: RedeemResetSpend | null;
	availableBefore: number | null;
	availableAfter: number | null;
	requestedAt: number;
	completedAt: number | null;
}

/** `reason` on every non-200 body of the redeem endpoint. */
export type RedeemResetErrorReason =
	/** 409: this request id is being sent right now. */
	| "in_progress"
	/** 409: another request id is open on this account; adopt `openRequestId`. */
	| "open_request"
	/** 409: a fresh count shows no banked reset held on this account (R8). */
	| "none_held"
	/** 409: the counts are too old to rely on. */
	| "counts_stale"
	/** 409: this request id was used for a different account. */
	| "request_conflict"
	/** 503: no request reached OpenAI; retry with the same id. */
	| "not_sent"
	/** 415: the body was not sent as application/json. */
	| "unsupported_media_type"
	/** 400: the body has no valid UUID v4 `requestId`. */
	| "invalid_request"
	/** 400: only Codex subscription accounts hold banked resets. */
	| "not_codex"
	/** 404 */
	| "account_not_found";

export interface RedeemResetErrorBody {
	error: string;
	reason: RedeemResetErrorReason;
	/** Set with `open_request`. */
	openRequestId?: string;
	/** Set with `in_progress` and `not_sent`. */
	requestId?: string;
}

// API response type - what clients receive
export interface AccountResponse {
	id: string;
	name: string;
	provider: string;
	requestCount: number;
	totalRequests: number;
	lastUsed: string | null;
	created: string;
	paused: boolean;
	requiresReauth: boolean;
	// Typed pause reason (e.g. "manual", "overage", "oauth_invalid_grant").
	// null when not paused. Unknown/legacy strings are always safely
	// renderable: consumers must fall back to generic "Paused" copy for any
	// value they don't specifically recognize.
	pauseReason: string | null;
	tokenStatus: "valid" | "expired";
	tokenExpiresAt: string | null; // ISO timestamp of token expiration
	rateLimitStatus: string;
	rateLimitReset: string | null;
	rateLimitRemaining: number | null;
	rateLimitedUntil: number | null;
	rateLimitedReason: RateLimitReason | null;
	rateLimitedAt: number | null;
	sessionInfo: string;
	priority: number;
	autoFallbackEnabled: boolean;
	autoPauseOnOverageEnabled?: boolean;
	/** Claude logins only: the extra-usage setting at Anthropic. */
	extraUsage?: AccountExtraUsage;
	/**
	 * Claude logins only: holds from usage readings that stop routing while
	 * the switch is on, listing only those whose reset is still ahead.
	 */
	extraUsageHolds?: ExtraUsageHold[];
	/** Claude logins only: the hold from a billed response, while the switch is on. */
	extraUsageBilledHold?: AccountExtraUsageBilledHold | null;
	codexCreditDrainEnabled?: boolean;
	/** Codex only: use one banked reset by itself once the weekly window is full (#1114). */
	codexAutoRedeemEnabled?: boolean;
	codexAutoRedeemWaitForRefill?: boolean;
	codexAutoRedeemOnDemand?: boolean;
	/** Published on the public subscription value feed (#536). */
	publicValueEnabled?: boolean;
	/** Public label; kept while unpublished so a re-publish reuses it. */
	publicValueLabel?: string | null;
	/** Catalog key of the account's public plan; kept while unpublished. */
	publicValuePlan?: string | null;
	/** Operator-entered renewal date, `YYYY-MM-DD` (#1274). */
	renewalDate?: string | null;
	/** `monthly` or `yearly`; null means monthly. */
	renewalInterval?: string | null;
	/** Paid period end (epoch ms) from the last ChatGPT sign-in token. */
	subscriptionActiveUntil?: number | null;
	/** Enabled AND drain currently in effect (fresh credit evidence). */
	codexCreditDrainActive?: boolean;
	/**
	 * Drain active AND an account-wide plan window (five_hour/seven_day) is
	 * spent, i.e. requests are being served from purchased credits now.
	 */
	codexCreditDrainServing?: boolean;
	/** Codex accounts only: banked rate-limit resets as last observed. */
	bankedResets?: BankedResets;
	peakHoursPauseEnabled?: boolean;
	customEndpoint: string | null;
	modelMappings: { [key: string]: string | string[] } | null; // Parsed model mappings (arrays = cycling models)
	usageUtilization: number | null; // Percentage utilization (0-100) from API
	usageWindow: string | null; // Most restrictive window (e.g., "five_hour")
	/**
	 * Display-only binding constraint — see AccountBindingConstraint. The server
	 * has always sent this; it was previously undeclared, so no client could
	 * read it without a type error. Optional because older servers omit it.
	 */
	bindingConstraint?: AccountBindingConstraint | null;
	usageData: FullUsageData | null; // Full usage data for Anthropic accounts
	usageRateLimitedUntil: number | null; // Timestamp (ms) until usage API 429 clears; null if not rate-limited
	/**
	 * When the account's latest usage check was refused by Anthropic for its
	 * organization (#941); null once a check returns usage again. Optional
	 * because older servers omit it.
	 */
	usageOrgRefusedAt?: number | null;
	/** Where to verify a held account; known only until the router restarts. */
	verificationUrl?: string | null;
	usageThrottledUntil: number | null; // Timestamp (ms) until proactive usage throttling clears; null if not throttled
	usageThrottledWindows: string[]; // Exact usage windows currently being throttled
	hasRefreshToken: boolean; // Indicates if the account has a refresh token (OAuth account)
	crossRegionMode?: string | null; // Cross-region inference mode for Bedrock accounts
	billingType?: string | null;
	sessionStats: SessionStats | null;
	/**
	 * When `sessionStats` was read (epoch ms). Earlier than the response when
	 * the current read was slow and the last read for this session was served.
	 * Null when nothing was read. Optional because older servers omit it.
	 */
	sessionStatsAsOf?: number | null;
	/**
	 * True when the account is in a session but its totals could not be read in
	 * time; `sessionStats` is then null, which does not mean zero requests.
	 */
	sessionStatsUnavailable?: boolean;
	isPrimary: boolean; // True if this is the account the load balancer would pick next
}

// UI display type - used in CLI and web dashboard
export interface AccountDisplay {
	id: string;
	name: string;
	provider: string;
	created: Date;
	lastUsed: Date | null;
	requestCount: number;
	totalRequests: number;
	tokenStatus: "valid" | "expired";
	rateLimitStatus: string;
	sessionInfo: string;
	paused: boolean;
	rate_limited_until?: number | null;
	rate_limited_reason?: RateLimitReason | null;
	rate_limited_at?: number | null;
	session_start?: number | null;
	session_request_count?: number;
	access_token?: string | null;
	priority: number;
	autoFallbackEnabled: boolean;
}

// CLI list item type
export interface AccountListItem {
	id: string;
	name: string;
	provider: string;
	created: Date;
	lastUsed: Date | null;
	requestCount: number;
	totalRequests: number;
	paused: boolean;
	requiresReauth: boolean;
	tokenStatus: "valid" | "expired";
	rateLimitStatus: string;
	sessionInfo: string;
	rate_limited_reason?: RateLimitReason | null;
	rate_limited_at?: number | null;
	mode:
		| "claude-oauth"
		| "console"
		| "zai"
		| "minimax"
		| "deepseek"
		| "anthropic-compatible"
		| "openai-compatible"
		| "nanogpt"
		| "vertex-ai"
		| "bedrock"
		| "kilo"
		| "openrouter"
		| "alibaba-coding-plan"
		| "codex"
		| "qwen"
		| "xai"
		| "ollama"
		| "ollama-cloud"
		| "meta";
	priority: number;
	autoFallbackEnabled: boolean;
	customEndpoint?: string | null;
	crossRegionMode?: string | null; // Bedrock cross-region inference mode
	renewalDate?: string | null;
	renewalInterval?: string | null;
	subscriptionActiveUntil?: number | null;
}

export interface AccountDeleteRequest {
	confirm: string;
}

// Helper coercions for database rows (SQLite integers, booleans and numeric strings)
function toNum(v: unknown): number {
	return Number(v) || 0;
}
function toNumOrNull(v: unknown): number | null {
	const n = Number(v);
	return Number.isFinite(n) && n !== 0 ? n : v != null && v !== 0 ? n : null;
}

// Type mappers
export function toAccount(row: AccountRow): Account {
	return {
		id: row.id,
		name: row.name,
		provider: row.provider || "anthropic",
		api_key: row.api_key,
		refresh_token: row.refresh_token,
		access_token: row.access_token,
		expires_at: toNumOrNull(row.expires_at),
		created_at: toNum(row.created_at),
		last_used: toNumOrNull(row.last_used),
		request_count: toNum(row.request_count),
		total_requests: toNum(row.total_requests),
		rate_limited_until: toNumOrNull(row.rate_limited_until),
		rate_limited_reason: row.rate_limited_reason ?? null,
		rate_limited_at: toNumOrNull(row.rate_limited_at),
		session_start: toNumOrNull(row.session_start),
		session_request_count: toNum(row.session_request_count),
		paused: !!row.paused,
		// pause_reason is canonical; requires_reauth is retained only as a
		// compatibility column for upstream writers/migrations.
		requires_reauth: row.pause_reason === "oauth_invalid_grant",
		rate_limit_reset: toNumOrNull(row.rate_limit_reset),
		rate_limit_status: row.rate_limit_status || null,
		rate_limit_remaining: toNumOrNull(row.rate_limit_remaining),
		priority: toNum(row.priority),
		auto_fallback_enabled: !!row.auto_fallback_enabled,
		auto_refresh_enabled: !!row.auto_refresh_enabled,
		auto_pause_on_overage_enabled: !!row.auto_pause_on_overage_enabled,
		peak_hours_pause_enabled: !!row.peak_hours_pause_enabled,
		codex_credit_drain_enabled: !!row.codex_credit_drain_enabled,
		codex_auto_redeem_enabled: !!row.codex_auto_redeem_enabled,
		codex_auto_redeem_wait_for_refill: !!row.codex_auto_redeem_wait_for_refill,
		codex_auto_redeem_on_demand: !!row.codex_auto_redeem_on_demand,
		public_value_enabled: !!row.public_value_enabled,
		public_value_label: row.public_value_label ?? null,
		public_value_id: row.public_value_id ?? null,
		public_value_plan: row.public_value_plan ?? null,
		renewal_date: row.renewal_date ?? null,
		renewal_interval: row.renewal_interval ?? null,
		subscription_active_until: toNumOrNull(row.subscription_active_until),
		custom_endpoint: row.custom_endpoint || null,
		model_mappings: row.model_mappings || null,
		cross_region_mode: row.cross_region_mode || null,
		billing_type: row.billing_type || null,
		pause_reason: row.pause_reason || null,
		refresh_token_issued_at: toNumOrNull(row.refresh_token_issued_at),
		refresh_token_expires_at: toNumOrNull(row.refresh_token_expires_at),
		consecutive_rate_limits: toNum(row.consecutive_rate_limits),
		extra_usage_holds: parseExtraUsageHoldState(row.extra_usage_holds),
		overage_billed_at: toNumOrNull(row.overage_billed_at),
		overage_billed_family: row.overage_billed_family ?? null,
	};
}

export function toAccountResponse(account: Account): AccountResponse {
	const tokenStatus = account.access_token ? "valid" : "expired";
	const isRateLimited =
		account.rate_limited_until && account.rate_limited_until > Date.now();
	const rateLimitStatus =
		isRateLimited && account.rate_limited_until
			? `Rate limited until ${new Date(account.rate_limited_until).toLocaleString()}`
			: "OK";

	const sessionInfo = account.session_start
		? `Session: ${account.session_request_count} requests`
		: "No active session";

	// Parse model mappings (supported for any provider)
	let modelMappings: { [key: string]: string } | null = null;
	if (account.model_mappings) {
		try {
			const parsed = JSON.parse(account.model_mappings);
			// Stored as flat {"model": "target"} object
			modelMappings =
				typeof parsed === "object" && parsed !== null ? parsed : null;
		} catch {
			// If parsing fails, ignore model mappings
			modelMappings = null;
		}
	}

	return {
		id: account.id,
		name: account.name,
		provider: account.provider,
		requestCount: account.request_count,
		totalRequests: account.total_requests,
		lastUsed: account.last_used
			? new Date(account.last_used).toISOString()
			: null,
		created: new Date(account.created_at).toISOString(),
		paused: account.paused,
		// pause_reason remains the authoritative terminal-auth state in the fork.
		// The compatibility field must not become an independent second state.
		requiresReauth: account.pause_reason === "oauth_invalid_grant",
		pauseReason: account.pause_reason,
		tokenStatus,
		tokenExpiresAt: account.expires_at
			? new Date(account.expires_at).toISOString()
			: null,
		rateLimitStatus,
		rateLimitReset: account.rate_limit_reset
			? new Date(account.rate_limit_reset).toISOString()
			: null,
		rateLimitRemaining: account.rate_limit_remaining,
		rateLimitedUntil: account.rate_limited_until || null,
		rateLimitedReason: account.rate_limited_reason ?? null,
		rateLimitedAt: account.rate_limited_at ?? null,
		sessionInfo,
		priority: account.priority,
		autoFallbackEnabled: account.auto_fallback_enabled,
		autoPauseOnOverageEnabled: account.auto_pause_on_overage_enabled,
		peakHoursPauseEnabled: account.peak_hours_pause_enabled,
		codexCreditDrainEnabled: !!account.codex_credit_drain_enabled,
		codexAutoRedeemEnabled: !!account.codex_auto_redeem_enabled,
		codexAutoRedeemWaitForRefill: !!account.codex_auto_redeem_wait_for_refill,
		codexAutoRedeemOnDemand: !!account.codex_auto_redeem_on_demand,
		publicValueEnabled: !!account.public_value_enabled,
		publicValueLabel: account.public_value_label ?? null,
		publicValuePlan: account.public_value_plan ?? null,
		renewalDate: account.renewal_date ?? null,
		renewalInterval: account.renewal_interval ?? null,
		subscriptionActiveUntil: account.subscription_active_until ?? null,
		customEndpoint: account.custom_endpoint,
		modelMappings,
		usageUtilization: null, // Will be filled in by API handler from cache
		usageWindow: null, // Will be filled in by API handler from cache
		usageData: null, // Will be filled in by API handler from cache
		usageRateLimitedUntil: null, // Will be filled in by API handler from cache
		usageOrgRefusedAt: null, // Will be filled in by API handler from cache
		usageThrottledUntil: null,
		usageThrottledWindows: [],
		hasRefreshToken: !!account.refresh_token, // OAuth accounts have refresh tokens
		crossRegionMode: account.cross_region_mode,
		billingType: account.billing_type,
		sessionStats: null,
		isPrimary: false,
	};
}

/** Durable, server-owned lifecycle for Qwen/Codex account setup. */
export type DeviceSetupJobStatus =
	| "awaiting_authorization"
	| "account_committed"
	| "reconciling"
	| "complete"
	| "complete_with_actions"
	| "authorization_error"
	| "expired";

export type DeviceSetupProvider = "qwen" | "codex";

export interface DeviceSetupRoutingSelection {
	family: ComboFamily;
	proposalId: string;
}

export type DeviceSetupRoutingOutcomeReason =
	| "applied"
	| "already-effective"
	| "preview-missing"
	| "proposal-missing"
	| "confidence-downgraded"
	| "default-downgraded"
	| "stale-preview"
	| "preview-failed"
	| "apply-failed"
	| "not-effective"
	| "missing-account-id";

export interface DeviceSetupRoutingOutcome extends DeviceSetupRoutingSelection {
	status: "joined" | "action-required";
	reason: DeviceSetupRoutingOutcomeReason;
}

export const DEVICE_SETUP_SAFE_ERROR_MESSAGES = {
	authorization_denied: "Authorization was not approved",
	authorization_failed: "Authorization failed",
	authorization_interrupted: "Authorization must be restarted",
	authorization_expired: "Authorization expired",
} as const;

export type DeviceSetupSafeErrorCode =
	keyof typeof DEVICE_SETUP_SAFE_ERROR_MESSAGES;

/**
 * Secret-free setup state returned to dashboard/CLI clients.
 *
 * Preallocated account identity stays private until an account row has been
 * committed, so an awaiting/failed authorization cannot be mistaken for a
 * usable account.
 */
export interface DeviceSetupJobView {
	id: string;
	provider: DeviceSetupProvider;
	accountId: string | null;
	status: DeviceSetupJobStatus;
	routingOutcomes: DeviceSetupRoutingOutcome[];
	errorCode: DeviceSetupSafeErrorCode | null;
	errorMessage: string | null;
	createdAt: number;
	updatedAt: number;
	terminalAt: number | null;
}

/** Safe provider UI data; continuation material is intentionally absent. */
export interface DeviceSetupAuthorizationView {
	verificationUrl: string;
	userCode: string;
}

export interface DeviceSetupStartResult {
	job: DeviceSetupJobView;
	authorization: DeviceSetupAuthorizationView | null;
	replayed: boolean;
}
