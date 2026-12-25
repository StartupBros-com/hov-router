/**
 * Domain types for HoV Router's stateful Incident Engine (#1202):
 * durable incident lifecycle, three-plane actionability tiers, rule
 * registry descriptors, HTTP payloads, and configuration.
 */

/** Severity of an active incident. Resolved incidents use status="resolved", not an info row. */
export type IncidentSeverity = "warning" | "critical";

/**
 * Operator delivery plane for a rule:
 * - `page`: Active tab + truthful sidebar badge + webhook / Discord push.
 * - `advisory`: Advisories maintenance tab only (never pages Discord or lights the badge).
 * - `off`: Rule disabled.
 */
export type IncidentTier = "page" | "advisory" | "off";

/** Lifecycle state of a persisted incident row. */
export type IncidentStatus = "pending" | "open" | "resolved";

/** High-level grouping for filtering and UI display. */
export type IncidentCategory =
	| "account"
	| "pool"
	| "routing"
	| "runtime"
	| "catalog"
	| "integration"
	| "budget";

/** Exhaustive set of built-in incident rules. */
export type IncidentRuleId =
	// Plane 1: page by default (urgent, actionable, real impact)
	| "account.auth_required"
	| "account.login_expiring"
	| "account.org_refused"
	| "account.payment_required"
	| "pool.exhausted"
	| "route.failed_closed"
	| "route.silent_downgrade"
	| "upstream.unreachable"
	| "storage.corrupted"
	| "storage.disk_full"
	| "runtime.writer_unhealthy"
	| "integration.member_notice_failed"
	| "codex.pin_unavailable"
	| "codex.family_line_missing"
	| "codex.catalog_stale"
	| "codex.identity_stale"
	| "telemetry.cache_gap"
	// Plane 2: advisory by default (maintenance backlog; never pages Discord)
	| "catalog.new_model"
	| "catalog.unknown_model"
	| "catalog.era_rate_mismatch"
	| "catalog.unpriced_window"
	| "account.routing_review"
	| "storage.retention_failed"
	// Plane 3: off by default (opt-in budget guards when threshold > 0)
	| "budget.daily_spend"
	| "budget.tokens_per_hour"
	| "budget.request_tokens";

export const INCIDENT_RULE_IDS: readonly IncidentRuleId[] = Object.freeze([
	"account.auth_required",
	"account.login_expiring",
	"account.org_refused",
	"account.payment_required",
	"pool.exhausted",
	"route.failed_closed",
	"route.silent_downgrade",
	"upstream.unreachable",
	"storage.corrupted",
	"storage.disk_full",
	"runtime.writer_unhealthy",
	"integration.member_notice_failed",
	"codex.pin_unavailable",
	"codex.family_line_missing",
	"codex.catalog_stale",
	"codex.identity_stale",
	"telemetry.cache_gap",
	"catalog.new_model",
	"catalog.unknown_model",
	"catalog.era_rate_mismatch",
	"catalog.unpriced_window",
	"account.routing_review",
	"storage.retention_failed",
	"budget.daily_spend",
	"budget.tokens_per_hour",
	"budget.request_tokens",
]);

const INCIDENT_RULE_ID_SET: ReadonlySet<string> = new Set(INCIDENT_RULE_IDS);

export function isIncidentRuleId(value: string): value is IncidentRuleId {
	return INCIDENT_RULE_ID_SET.has(value);
}

export const INCIDENT_TIERS: readonly IncidentTier[] = Object.freeze([
	"page",
	"advisory",
	"off",
]);

export function isIncidentTier(value: unknown): value is IncidentTier {
	return value === "page" || value === "advisory" || value === "off";
}

export type IncidentRuleOverrides = Partial<
	Record<IncidentRuleId, IncidentTier>
>;

/** Direct remediation link inside the dashboard (relative path). */
export interface IncidentAction {
	label: string;
	href: string;
}

/** Flat structured evidence attached to an incident. */
export type IncidentEvidence = Record<string, string | number | boolean | null>;

/** Durable stateful incident returned by the HTTP API and SSE stream. */
export interface Incident {
	id: string;
	fingerprint: string;
	ruleId: IncidentRuleId;
	category: IncidentCategory;
	tier: Exclude<IncidentTier, "off">;
	severity: IncidentSeverity;
	status: IncidentStatus;
	title: string;
	summary: string;
	blastRadius: string | null;
	action: IncidentAction | null;
	accountId: string | null;
	accountName: string | null;
	provider: string | null;
	model: string | null;
	evidence: IncidentEvidence;
	occurrences: number;
	flapCount: number;
	firstSeenAt: number;
	openedAt: number | null;
	lastSeenAt: number;
	resolvedAt: number | null;
	acknowledgedAt: number | null;
	snoozedUntil: number | null;
	notifiedAt: number | null;
	resolvedNotifiedAt: number | null;
	discordMessageId: string | null;
	deliveryError: string | null;
}

/** Rule descriptor + live state shown in the `/alerts` Rules tab. */
export interface IncidentRuleSummary {
	id: IncidentRuleId;
	category: IncidentCategory;
	title: string;
	description: string;
	defaultTier: IncidentTier;
	effectiveTier: IncidentTier;
	overridden: boolean;
	defaultSeverity: IncidentSeverity;
	holdDownMs: number;
	autoResolves: boolean;
	openCount: number;
}

export interface AlertsCounts {
	/** Open, unacknowledged, unsnoozed `page` incidents — drives sidebar nav badge. */
	attention: number;
	/** All currently open `page` incidents (including acknowledged or snoozed). */
	active: number;
	/** All currently open `advisory` incidents. */
	advisories: number;
	/** Resolved incidents included in the returned history slice. */
	resolved: number;
}

export interface AlertsWebhookStatus {
	configured: boolean;
	kind: "discord" | "generic" | "none";
	lastError: string | null;
}

/** Payload returned by `GET /api/alerts`. */
export interface AlertsListResponse {
	incidents: Incident[];
	counts: AlertsCounts;
	rules: IncidentRuleSummary[];
	webhook: AlertsWebhookStatus;
}

/**
 * Whether member notices (signed reset events sent to BroBot's intake) run.
 * The address and the signing secret never leave the server: `off` when no
 * address is set, `invalid_address` when it is not an https URL,
 * `missing_secret` when no signing secret is set, `on` otherwise.
 */
export type MemberNoticeState =
	| "off"
	| "invalid_address"
	| "missing_secret"
	| "on";

/** Alert / incident configuration exchanged with `/api/alerts/config` and `POST /api/alerts`. */
export interface AlertsConfigPayload {
	/** Webhook target URL; "" = disabled. */
	webhookUrl: string;
	/** Sparse per-rule tier overrides replacing the legacy flat allowlist. */
	ruleOverrides: IncidentRuleOverrides;
	/** Daily spend threshold in USD; 0 = disabled. */
	dailySpendUsd: number;
	/** Tokens-per-hour threshold; 0 = disabled. */
	tokensPerHour: number;
	/** Per-request token threshold; 0 = disabled. */
	requestTokens: number;
	/** Read-only. Member notice destination is configured only by env or config file. */
	memberNotices?: { state: MemberNoticeState };
}

/** Payload returned by `POST /api/alerts/test`. */
export interface AlertTestWebhookResponse {
	ok: boolean;
	kind: "discord" | "generic" | "none";
	status?: number;
	error?: string;
}
