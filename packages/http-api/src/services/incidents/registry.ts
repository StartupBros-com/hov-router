import type { Config } from "@hov-router/config";
import {
	INCIDENT_RULE_IDS,
	type IncidentAction,
	type IncidentCategory,
	type IncidentRuleId,
	type IncidentRuleOverrides,
	type IncidentSeverity,
	type IncidentTier,
} from "@hov-router/types";

const SECOND_MS = 1_000;
const MINUTE_MS = 60 * SECOND_MS;

export interface IncidentRuleDefinition {
	readonly id: IncidentRuleId;
	readonly category: IncidentCategory;
	readonly title: string;
	readonly description: string;
	readonly defaultTier: IncidentTier;
	readonly defaultSeverity: IncidentSeverity;
	/** How long a condition must persist in `pending` before opening and paging. */
	readonly holdDownMs: number;
	/** Suppress repeat Discord pages if the same fingerprint re-opens inside this window. */
	readonly reopenGraceMs: number;
	/** True when the reconciler or a recovery event closes the incident automatically. */
	readonly autoResolves: boolean;
	/** Suppress per-account pages while `upstream.unreachable` is open for the same provider. */
	readonly inhibitedByUpstreamUnreachable: boolean;
	readonly defaultAction: IncidentAction;
}

const DEFAULT_REOPEN_GRACE_MS = 15 * MINUTE_MS;

export const INCIDENT_RULES: Readonly<
	Record<IncidentRuleId, IncidentRuleDefinition>
> = Object.freeze({
	// ── Plane 1: Page by default (urgent, actionable, real impact) ──────────────
	"account.auth_required": {
		id: "account.auth_required",
		category: "account",
		title: "Account needs re-authentication",
		description:
			"OAuth token refresh failed terminally and the account was paused until re-authenticated, or the provider keeps rejecting the account's API key.",
		defaultTier: "page",
		defaultSeverity: "warning",
		holdDownMs: 0,
		reopenGraceMs: DEFAULT_REOPEN_GRACE_MS,
		autoResolves: true,
		inhibitedByUpstreamUnreachable: true,
		defaultAction: { label: "Re-authenticate in Accounts", href: "/accounts" },
	},
	"account.login_expiring": {
		id: "account.login_expiring",
		category: "account",
		title: "Claude login is about to end",
		description:
			"A Claude account's sign-in ends within 7 days. Token rotation does not extend it; only signing in again does.",
		defaultTier: "page",
		defaultSeverity: "warning",
		holdDownMs: 0,
		reopenGraceMs: DEFAULT_REOPEN_GRACE_MS,
		autoResolves: true,
		inhibitedByUpstreamUnreachable: false,
		defaultAction: { label: "Re-authenticate in Accounts", href: "/accounts" },
	},
	"account.org_refused": {
		id: "account.org_refused",
		category: "account",
		title: "Anthropic refused account organization",
		description:
			"Anthropic returned 403 permission_error for the account's organization (typically billing or Claude Code access).",
		defaultTier: "page",
		defaultSeverity: "warning",
		holdDownMs: 0,
		reopenGraceMs: DEFAULT_REOPEN_GRACE_MS,
		autoResolves: true,
		inhibitedByUpstreamUnreachable: true,
		defaultAction: {
			label: "Check account & claude.ai billing",
			href: "/accounts",
		},
	},
	"account.payment_required": {
		id: "account.payment_required",
		category: "account",
		title: "Account requires payment or credits",
		description:
			"Upstream rejected requests with HTTP 402 Payment Required until billing or credits are restored.",
		defaultTier: "page",
		defaultSeverity: "warning",
		holdDownMs: 0,
		reopenGraceMs: DEFAULT_REOPEN_GRACE_MS,
		autoResolves: true,
		inhibitedByUpstreamUnreachable: true,
		defaultAction: { label: "Check billing in Accounts", href: "/accounts" },
	},
	"pool.exhausted": {
		id: "pool.exhausted",
		category: "pool",
		title: "Provider pool has no routable accounts",
		description:
			"Every non-paused account in an active provider pool is unavailable (exhausted, cooling down, or broken) for 5+ minutes.",
		defaultTier: "page",
		defaultSeverity: "critical",
		holdDownMs: 5 * MINUTE_MS,
		reopenGraceMs: 30 * MINUTE_MS,
		autoResolves: true,
		inhibitedByUpstreamUnreachable: true,
		defaultAction: { label: "Inspect Pool Capacity", href: "/" },
	},
	"route.failed_closed": {
		id: "route.failed_closed",
		category: "routing",
		title: "Route profile failed closed",
		description:
			"A catalog-role or approved-line route profile refused a request because no account in its pool had a matching catalog target.",
		defaultTier: "page",
		defaultSeverity: "warning",
		holdDownMs: 0,
		reopenGraceMs: 30 * MINUTE_MS,
		autoResolves: true,
		inhibitedByUpstreamUnreachable: true,
		defaultAction: { label: "Inspect Accounts & Combos", href: "/combos" },
	},
	"route.silent_downgrade": {
		id: "route.silent_downgrade",
		category: "routing",
		title: "Routing policy downgraded latest model",
		description:
			"A combo override rewrote requests for the family's canonical latest model down to an older model in the same family.",
		defaultTier: "page",
		defaultSeverity: "warning",
		holdDownMs: 0,
		reopenGraceMs: 60 * MINUTE_MS,
		autoResolves: false,
		inhibitedByUpstreamUnreachable: false,
		defaultAction: { label: "Review Combos policy", href: "/combos" },
	},
	"upstream.unreachable": {
		id: "upstream.unreachable",
		category: "runtime",
		title: "Upstream provider unreachable",
		description:
			"Consecutive transport failures reaching an upstream provider from this host for 2+ minutes.",
		defaultTier: "page",
		defaultSeverity: "critical",
		holdDownMs: 2 * MINUTE_MS,
		reopenGraceMs: DEFAULT_REOPEN_GRACE_MS,
		autoResolves: true,
		inhibitedByUpstreamUnreachable: false,
		defaultAction: { label: "Inspect Overview status", href: "/" },
	},
	"storage.corrupted": {
		id: "storage.corrupted",
		category: "runtime",
		title: "SQLite database integrity failed",
		description:
			"Scheduled SQLite integrity check reported corruption; immediate backup and repair recommended.",
		defaultTier: "page",
		defaultSeverity: "critical",
		holdDownMs: 0,
		reopenGraceMs: DEFAULT_REOPEN_GRACE_MS,
		autoResolves: true,
		inhibitedByUpstreamUnreachable: false,
		defaultAction: { label: "Inspect Storage Integrity", href: "/settings" },
	},
	"storage.disk_full": {
		id: "storage.disk_full",
		category: "runtime",
		title: "Host disk full or start reserve spent",
		description:
			"The router spent its start reserve or failed writing logs/errors due to low disk space.",
		defaultTier: "page",
		defaultSeverity: "critical",
		holdDownMs: 0,
		reopenGraceMs: DEFAULT_REOPEN_GRACE_MS,
		autoResolves: true,
		inhibitedByUpstreamUnreachable: false,
		defaultAction: { label: "Inspect Overview status", href: "/" },
	},
	"runtime.writer_unhealthy": {
		id: "runtime.writer_unhealthy",
		category: "runtime",
		title: "Background writer or usage worker unhealthy",
		description:
			"The async database writer or usage worker reported an unhealthy/error state for 1+ minute.",
		defaultTier: "page",
		defaultSeverity: "critical",
		holdDownMs: 1 * MINUTE_MS,
		reopenGraceMs: DEFAULT_REOPEN_GRACE_MS,
		autoResolves: true,
		inhibitedByUpstreamUnreachable: false,
		defaultAction: { label: "Inspect Overview & Logs", href: "/logs" },
	},
	"integration.member_notice_failed": {
		id: "integration.member_notice_failed",
		category: "integration",
		title: "Member notice delivery refused",
		description:
			"BroBot's member notice intake refused a signed notice (for example HTTP 401 signature mismatch).",
		defaultTier: "page",
		defaultSeverity: "warning",
		holdDownMs: 0,
		reopenGraceMs: DEFAULT_REOPEN_GRACE_MS,
		autoResolves: true,
		inhibitedByUpstreamUnreachable: false,
		defaultAction: { label: "Check server logs & config", href: "/logs" },
	},
	"codex.pin_unavailable": {
		id: "codex.pin_unavailable",
		category: "routing",
		title: "Pinned Codex model no longer offered",
		description:
			"A Codex account pins a family to a model absent from its own fresh provider catalog.",
		defaultTier: "page",
		defaultSeverity: "warning",
		holdDownMs: 0,
		reopenGraceMs: DEFAULT_REOPEN_GRACE_MS,
		autoResolves: true,
		inhibitedByUpstreamUnreachable: true,
		defaultAction: { label: "Update account model mapping", href: "/accounts" },
	},
	"codex.family_line_missing": {
		id: "codex.family_line_missing",
		category: "routing",
		title: "Codex model line missing from catalog",
		description:
			"A Codex account's own catalog lacks the model line a Claude family follows, so that family takes a catalog slot instead.",
		defaultTier: "page",
		defaultSeverity: "warning",
		holdDownMs: 0,
		reopenGraceMs: DEFAULT_REOPEN_GRACE_MS,
		autoResolves: true,
		inhibitedByUpstreamUnreachable: true,
		defaultAction: { label: "Inspect Codex account", href: "/accounts" },
	},
	"codex.catalog_stale": {
		id: "codex.catalog_stale",
		category: "routing",
		title: "Codex model catalog refresh stalled",
		description:
			"A Codex account's own catalog is past freshness and its latest refresh failed.",
		defaultTier: "page",
		defaultSeverity: "warning",
		holdDownMs: 0,
		reopenGraceMs: 30 * MINUTE_MS,
		autoResolves: true,
		inhibitedByUpstreamUnreachable: true,
		defaultAction: { label: "Inspect Codex account", href: "/accounts" },
	},
	"codex.identity_stale": {
		id: "codex.identity_stale",
		category: "runtime",
		title: "Verified Codex CLI version record stale",
		description:
			"The managed Codex CLI verified-version record is stale, missing, or invalid.",
		defaultTier: "page",
		defaultSeverity: "warning",
		holdDownMs: 0,
		reopenGraceMs: 60 * MINUTE_MS,
		autoResolves: true,
		inhibitedByUpstreamUnreachable: false,
		defaultAction: { label: "Check managed updater logs", href: "/logs" },
	},
	"telemetry.cache_gap": {
		id: "telemetry.cache_gap",
		category: "runtime",
		title: "Cache telemetry missing in request records",
		description:
			"Native-cache requests lost cache usage measurements (<80% coverage after prior healthy reporting) — monitoring blindness, not low reuse.",
		defaultTier: "page",
		defaultSeverity: "warning",
		holdDownMs: 0,
		reopenGraceMs: 30 * MINUTE_MS,
		autoResolves: true,
		inhibitedByUpstreamUnreachable: true,
		defaultAction: { label: "Inspect Requests & Logs", href: "/requests" },
	},

	// ── Plane 2: Advisory by default (maintenance queue; never pages Discord) ──
	"catalog.new_model": {
		id: "catalog.new_model",
		category: "catalog",
		title: "New model missing from bundled catalog or price eras",
		description:
			"models.dev lists a recently released first-party model missing from CLAUDE_MODEL_IDS, LIST_PRICE_ERAS, or a Codex family line.",
		defaultTier: "advisory",
		defaultSeverity: "warning",
		holdDownMs: 0,
		reopenGraceMs: 60 * MINUTE_MS,
		autoResolves: true,
		inhibitedByUpstreamUnreachable: false,
		defaultAction: { label: "Review model catalog PR", href: "/alerts" },
	},
	"catalog.unknown_model": {
		id: "catalog.unknown_model",
		category: "catalog",
		title: "Uncatalogued Claude model seen in traffic",
		description:
			"Requests, responses, or advisor calls referenced a Claude model ID not yet registered in CLAUDE_MODEL_IDS.",
		defaultTier: "advisory",
		defaultSeverity: "warning",
		holdDownMs: 0,
		reopenGraceMs: 60 * MINUTE_MS,
		autoResolves: true,
		inhibitedByUpstreamUnreachable: false,
		defaultAction: { label: "Register model in models.ts", href: "/requests" },
	},
	"catalog.era_rate_mismatch": {
		id: "catalog.era_rate_mismatch",
		category: "catalog",
		title: "List-price era disagrees with models.dev",
		description:
			"Bundled LIST_PRICE_ERAS rates differ from models.dev's first-party pricing section.",
		defaultTier: "advisory",
		defaultSeverity: "warning",
		holdDownMs: 0,
		reopenGraceMs: 60 * MINUTE_MS,
		autoResolves: true,
		inhibitedByUpstreamUnreachable: false,
		defaultAction: {
			label: "Verify provider pricing page",
			href: "/window-value",
		},
	},
	"catalog.unpriced_window": {
		id: "catalog.unpriced_window",
		category: "catalog",
		title: "Closed window has unpriced tokens",
		description:
			"A usage window closed with tokens for a catalog-priced model that LIST_PRICE_ERAS could not price.",
		defaultTier: "advisory",
		defaultSeverity: "warning",
		holdDownMs: 0,
		reopenGraceMs: 60 * MINUTE_MS,
		autoResolves: true,
		inhibitedByUpstreamUnreachable: false,
		defaultAction: { label: "Inspect Window Value", href: "/window-value" },
	},
	"account.routing_review": {
		id: "account.routing_review",
		category: "routing",
		title: "Account needs Combos routing review",
		description:
			"An account has an ambiguous or new billing-class managed routing proposal awaiting review.",
		defaultTier: "advisory",
		defaultSeverity: "warning",
		holdDownMs: 0,
		reopenGraceMs: 60 * MINUTE_MS,
		autoResolves: true,
		inhibitedByUpstreamUnreachable: false,
		defaultAction: { label: "Review in Combos", href: "/combos" },
	},
	"storage.retention_failed": {
		id: "storage.retention_failed",
		category: "runtime",
		title: "Data retention cleanup failed",
		description:
			"The latest scheduled data-retention pass exited with an error.",
		defaultTier: "advisory",
		defaultSeverity: "warning",
		holdDownMs: 0,
		reopenGraceMs: 60 * MINUTE_MS,
		autoResolves: true,
		inhibitedByUpstreamUnreachable: false,
		defaultAction: { label: "Inspect Retention Settings", href: "/settings" },
	},

	// ── Plane 3: Off by default (opt-in budget thresholds when > 0) ─────────────
	"budget.daily_spend": {
		id: "budget.daily_spend",
		category: "budget",
		title: "Daily spend threshold reached",
		description:
			"Today's estimated spend met or exceeded the configured alert_daily_spend_usd ceiling.",
		defaultTier: "off",
		defaultSeverity: "warning",
		holdDownMs: 0,
		reopenGraceMs: 60 * MINUTE_MS,
		autoResolves: true,
		inhibitedByUpstreamUnreachable: false,
		defaultAction: { label: "Inspect Analytics", href: "/analytics" },
	},
	"budget.tokens_per_hour": {
		id: "budget.tokens_per_hour",
		category: "budget",
		title: "Hourly token threshold reached",
		description:
			"Rolling 1-hour token usage met or exceeded the configured alert_tokens_per_hour ceiling.",
		defaultTier: "off",
		defaultSeverity: "warning",
		holdDownMs: 0,
		reopenGraceMs: 60 * MINUTE_MS,
		autoResolves: true,
		inhibitedByUpstreamUnreachable: false,
		defaultAction: { label: "Inspect Requests", href: "/requests" },
	},
	"budget.request_tokens": {
		id: "budget.request_tokens",
		category: "budget",
		title: "Single-request token threshold reached",
		description:
			"A single request met or exceeded the configured alert_request_tokens ceiling.",
		defaultTier: "off",
		defaultSeverity: "warning",
		holdDownMs: 0,
		reopenGraceMs: 60 * MINUTE_MS,
		autoResolves: false,
		inhibitedByUpstreamUnreachable: false,
		defaultAction: { label: "Inspect Requests", href: "/requests" },
	},
});

export function getRuleDefinition(id: IncidentRuleId): IncidentRuleDefinition {
	return INCIDENT_RULES[id];
}

export function listRuleDefinitions(): readonly IncidentRuleDefinition[] {
	return INCIDENT_RULE_IDS.map((id) => INCIDENT_RULES[id]);
}

/**
 * Resolve effective tier for a rule. Explicit overrides always win.
 * Budget rules automatically activate as `page` when their numeric threshold > 0
 * unless explicitly overridden to `advisory` or `off`.
 */
export function resolveEffectiveRuleTier(
	ruleId: IncidentRuleId,
	overrides: IncidentRuleOverrides,
	config: Pick<
		Config,
		"getAlertDailySpendUsd" | "getAlertTokensPerHour" | "getAlertRequestTokens"
	>,
): { tier: IncidentTier; overridden: boolean } {
	const override = overrides[ruleId];
	if (override !== undefined) {
		return {
			tier: override,
			overridden: override !== INCIDENT_RULES[ruleId].defaultTier,
		};
	}
	if (ruleId === "budget.daily_spend" && config.getAlertDailySpendUsd() > 0) {
		return { tier: "page", overridden: false };
	}
	if (
		ruleId === "budget.tokens_per_hour" &&
		config.getAlertTokensPerHour() > 0
	) {
		return { tier: "page", overridden: false };
	}
	if (
		ruleId === "budget.request_tokens" &&
		config.getAlertRequestTokens() > 0
	) {
		return { tier: "page", overridden: false };
	}
	return { tier: INCIDENT_RULES[ruleId].defaultTier, overridden: false };
}
