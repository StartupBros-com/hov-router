import {
	type CatalogModelGap,
	type EraRateField,
	type EraRateMismatch,
	findCatalogNewModels,
	findEraRateMismatches,
	isAccountAvailable,
	isValidModelId,
	type PricingCatalog,
	selectListPriceEra,
	upstreamKeyState,
	VALUE_PRICING_VERSION,
} from "@hov-router/core";
import type { BunSqlAdapter, DatabaseOperations } from "@hov-router/database";
import {
	getRepresentativeUtilizationForProvider,
	usageCache,
} from "@hov-router/providers";
import { isCodexCreditDrainActive } from "@hov-router/proxy/usage-throttling";
import {
	type Account,
	type FullDiskStatus,
	type IntegrityStatus,
	type RetentionStatus,
	supportsUsageTracking,
	type UpstreamTransportHealth,
} from "@hov-router/types";
import { classifyAccountStatus } from "@hov-router/ui-common";
import {
	type AccountUsageInfoFn,
	computePoolStatus,
} from "../../handlers/health";
import { getRepresentativeUsageResetMs } from "../../handlers/rate-limit-status";
import {
	defaultManagedRoutingDependencies,
	readEffectiveRouting,
} from "../account-routing-operations";
import type { IncidentEngine, IncidentSignal } from "./engine";

/** Runtime health probes already wired for `/health`, reused directly here. */
export interface RuntimeHealthProbes {
	getIntegrityStatus?: () => IntegrityStatus;
	getFullDiskStatus?: () => FullDiskStatus;
	getAsyncWriterHealth?: () => {
		healthy: boolean;
		failureCount: number;
		recentDrops: number;
	};
	getUsageWorkerHealth?: () => { state: string };
	getUpstreamTransportHealth?: () => UpstreamTransportHealth;
	getRetentionStatus?: () => RetentionStatus;
	/** Optional account-usage reader override for deterministic testing. */
	getAccountUsageInfo?: AccountUsageInfoFn;
	/** Optional org-refusal reader override for deterministic testing. */
	getOrgRefusedAt?: (accountId: string) => number | null;
	/** Optional routing-review reader returning accounts awaiting Combos decisions. */
	getRoutingReviewItems?: () => Promise<readonly RoutingReviewItem[]>;
}

export interface RoutingReviewItem {
	accountId: string;
	accountName: string;
	provider: string;
	family: string;
	reason: "ambiguous" | "new_billing_class";
}

/**
 * Reuse the server's managed-routing resolver to find accounts awaiting
 * operator Combos review (ambiguous proposal or new billing class).
 */
export async function collectRoutingReviewItems(
	dbOps: DatabaseOperations,
): Promise<RoutingReviewItem[]> {
	const [assignments, accounts] = await Promise.all([
		dbOps.getFamilyAssignments(),
		dbOps.getAllAccounts(),
	]);
	const accountsById = new Map(accounts.map((a) => [a.id, a]));
	const items: RoutingReviewItem[] = [];
	for (const assignment of assignments) {
		const view = await readEffectiveRouting(
			dbOps,
			assignment.family,
			defaultManagedRoutingDependencies,
			accounts,
		);
		for (const decision of view.resolution.decisions) {
			if (
				decision.reason !== "ambiguous" &&
				decision.reason !== "new_billing_class"
			) {
				continue;
			}
			const account = accountsById.get(decision.account_id);
			if (!account || account.paused) continue;
			items.push({
				accountId: account.id,
				accountName: account.name,
				provider: account.provider,
				family: assignment.family,
				reason: decision.reason,
			});
		}
	}
	return items;
}

/** Credential-free projection of `accounts` used by level-triggered reconciliation. */
interface AccountReconcileRow {
	id: string;
	name: string;
	provider: string;
	created_at: number;
	paused: number | null;
	pause_reason: string | null;
	requires_reauth: number | null;
	rate_limited_until: number | null;
	rate_limited_reason: string | null;
	rate_limited_at: number | null;
	rate_limit_status: string | null;
	codex_credit_drain_enabled: number | null;
	refresh_token_expires_at: number | null;
}

interface TelemetryCoverageRow {
	provider: string;
	model: string;
	eligible: number;
	measured: number;
}

const LOGIN_EXPIRING_WINDOW_MS = 7 * 24 * 60 * 60_000;
const TELEMETRY_GAP_WINDOW_MS = 30 * 60_000;
const TELEMETRY_GAP_RECONCILE_INTERVAL_MS = 5 * 60_000;
const TELEMETRY_BASELINE_WINDOW_MS = 24 * 60 * 60_000;
const TELEMETRY_MIN_REQUESTS = 15;
const TELEMETRY_GAP_MAX_COVERAGE = 0.8;
const TELEMETRY_BASELINE_MIN_COVERAGE = 0.95;

/** Non-routed vertical variants in models.dev that should not nag the catalog queue. */
const IGNORED_CATALOG_VARIANT_RE = /-healthcare(?:$|-)/i;

const ERA_RATE_FIELD_LABEL: Record<EraRateField, string> = {
	input: "input",
	output: "output",
	cache_read: "cache read",
	cache_write: "cache write",
	long_context_input: "long-context input",
	long_context_output: "long-context output",
	long_context_cache_read: "long-context cache read",
	long_context_cache_write: "long-context cache write",
	long_context_threshold: "long-context threshold",
};

const defaultUsageInfo: AccountUsageInfoFn = (account) => {
	const data = usageCache.get(account.id);
	if (!data) return null;
	const provider = account.provider ?? "anthropic";
	const utilization = getRepresentativeUtilizationForProvider(data, provider);
	if (utilization === null) return null;
	return {
		utilization,
		resetMs: getRepresentativeUsageResetMs(data, provider),
	};
};

function toAccountShape(row: AccountReconcileRow): Account {
	return {
		id: row.id,
		name: row.name,
		provider: row.provider,
		api_key: null,
		refresh_token: "",
		access_token: null,
		expires_at: null,
		request_count: 0,
		total_requests: 0,
		last_used: null,
		created_at: Number(row.created_at) || 0,
		rate_limited_until:
			row.rate_limited_until == null ? null : Number(row.rate_limited_until),
		rate_limited_reason:
			row.rate_limited_reason as Account["rate_limited_reason"],
		rate_limited_at:
			row.rate_limited_at == null ? null : Number(row.rate_limited_at),
		session_start: null,
		session_request_count: 0,
		paused: Boolean(row.paused),
		pause_reason: row.pause_reason,
		requires_reauth: Boolean(row.requires_reauth),
		rate_limit_reset: null,
		rate_limit_status: row.rate_limit_status,
		rate_limit_remaining: null,
		priority: 0,
		auto_fallback_enabled: false,
		auto_refresh_enabled: false,
		auto_pause_on_overage_enabled: false,
		peak_hours_pause_enabled: false,
		custom_endpoint: null,
		model_mappings: null,
		cross_region_mode: null,
		billing_type: null,
		codex_credit_drain_enabled: Boolean(row.codex_credit_drain_enabled),
		refresh_token_issued_at: null,
		consecutive_rate_limits: 0,
	};
}

function formatProviderName(provider: string): string {
	switch (provider) {
		case "anthropic":
			return "Anthropic";
		case "codex":
			return "Codex";
		case "xai":
			return "xAI";
		case "openrouter":
			return "OpenRouter";
		case "openai-compatible":
			return "OpenAI-compatible";
		case "anthropic-compatible":
			return "Anthropic-compatible";
		default:
			return provider;
	}
}

function formatBlastRadius(
	provider: string,
	routable: number,
	activePoolSize: number,
): string {
	const label = formatProviderName(provider);
	if (routable <= 0) {
		return `0 of ${activePoolSize} ${label} accounts serving — pool down`;
	}
	return `${routable} of ${activePoolSize} ${label} accounts still serving (no outage)`;
}

function formatPerMillion(value: number): string {
	return `$${Number(value.toFixed(4))}`;
}

export const DEFAULT_POOL_RESOLVE_GRACE_MS = 90_000;

export interface IncidentReconcilerOptions {
	/** Process/service start time used to bound cold-`usageCache` startup grace. */
	startedAtMs?: number;
	/**
	 * How long after startup `pool.exhausted` auto-resolution waits for at least
	 * one confirmed non-exhausted usage poll on usage-tracked providers before
	 * falling back to normal resolution (fail-safe against broken pollers).
	 */
	poolResolveGraceMs?: number;
}

/**
 * Level-triggered reconciliation probes. Each probe reads current ground truth
 * and reconciles open/pending incidents against it so recoveries converge even
 * across process restarts.
 */
export class IncidentReconciler {
	private readonly db: BunSqlAdapter;
	private readonly engine: IncidentEngine;
	private readonly probes: RuntimeHealthProbes;
	private startedAtMs: number;
	private readonly poolResolveGraceMs: number;
	/**
	 * Tracks accounts/pools that currently have an active fault or exhausted pool
	 * incident so 2xx request summaries only poke immediate reconciliation when
	 * that specific account's success can actually resolve an active incident.
	 */
	private accountsReconciledOnce = false;
	private knownAccountIds = new Set<string>();
	private recoverableAccountIds = new Set<string>();
	private activeExhaustedPoolProviders = new Set<string>();
	private lastCacheTelemetryReconcileAtMs: number | null = null;

	constructor(
		db: BunSqlAdapter,
		engine: IncidentEngine,
		probes: RuntimeHealthProbes = {},
		options: IncidentReconcilerOptions = {},
	) {
		this.db = db;
		this.engine = engine;
		this.probes = probes;
		this.startedAtMs = options.startedAtMs ?? Date.now();
		this.poolResolveGraceMs =
			options.poolResolveGraceMs ?? DEFAULT_POOL_RESOLVE_GRACE_MS;
	}

	setStartedAt(startedAtMs: number): void {
		this.startedAtMs = startedAtMs;
	}

	/**
	 * Record that an account just emitted an auth failure or org refusal so a
	 * subsequent 2xx on it triggers immediate recovery reconciliation even if
	 * the async reconcile hasn't finished yet.
	 */
	markAccountPotentiallyFaulted(accountId: string): void {
		this.recoverableAccountIds.add(accountId);
	}

	/**
	 * Whether a 2xx response on `accountId` could immediately resolve an open or
	 * pending account/pool incident. Returns `true` conservatively until the
	 * first account reconciliation snapshot completes.
	 */
	mayRecoverOnAccountSuccess(accountId: string): boolean {
		if (!this.accountsReconciledOnce) return true;
		if (this.recoverableAccountIds.has(accountId)) return true;
		// A newly added account not yet seen in the last snapshot might belong to
		// an exhausted provider pool; allow immediate reconciliation once.
		if (
			this.activeExhaustedPoolProviders.size > 0 &&
			!this.knownAccountIds.has(accountId)
		) {
			return true;
		}
		return false;
	}

	async reconcileAll(nowMs: number = Date.now()): Promise<void> {
		// Reconcile runtime / upstream transport FIRST so provider-level
		// `upstream.unreachable` inhibits cascading per-account pages in the same pass.
		await this.reconcileRuntimeHealth(nowMs);
		await this.reconcileAccountsAndPools(nowMs);
		if (
			this.lastCacheTelemetryReconcileAtMs === null ||
			nowMs < this.lastCacheTelemetryReconcileAtMs ||
			nowMs - this.lastCacheTelemetryReconcileAtMs >=
				TELEMETRY_GAP_RECONCILE_INTERVAL_MS
		) {
			await this.reconcileCacheTelemetryGap(nowMs);
		}
		await this.reconcileRoutingReviews(nowMs);
		// Quiet event-only route failures auto-resolve after 2 hours of clean routing.
		await this.engine.resolveStaleForRule(
			"route.failed_closed",
			2 * 60 * 60_000,
			nowMs,
		);
	}

	async reconcileRuntimeHealth(nowMs: number = Date.now()): Promise<void> {
		// 1. Upstream transport unreachability
		if (this.probes.getUpstreamTransportHealth) {
			const transport = this.probes.getUpstreamTransportHealth();
			const signals: IncidentSignal[] = [];
			for (const provider of transport.unreachable) {
				const stats = transport.providers[provider];
				const code = stats?.lastFailureCode
					? ` (${stats.lastFailureCode})`
					: "";
				const attempts =
					stats?.consecutiveFailures ?? transport.unreachableAfter;
				signals.push({
					ruleId: "upstream.unreachable",
					fingerprint: `upstream.unreachable:${provider}`,
					severity: "critical",
					title: `Cannot reach ${formatProviderName(provider)} from this host`,
					summary: `The last ${attempts} transport attempts to ${formatProviderName(provider)} failed${code}. Check host network/DNS/proxy connectivity; downstream per-account alerts for ${formatProviderName(provider)} are inhibited while unreachable.`,
					provider,
					evidence: {
						provider,
						consecutiveFailures: attempts,
						lastFailureCode: stats?.lastFailureCode ?? null,
					},
				});
			}
			await this.engine.reconcileRule("upstream.unreachable", signals, nowMs);
		}

		// 2. Storage integrity corruption
		if (this.probes.getIntegrityStatus) {
			const integrity = this.probes.getIntegrityStatus();
			const signals: IncidentSignal[] =
				integrity.status === "corrupt"
					? [
							{
								ruleId: "storage.corrupted",
								fingerprint: "storage.corrupted:sqlite",
								severity: "critical",
								summary: `SQLite integrity check reported corruption${integrity.lastError ? `: ${integrity.lastError}` : ""}. Back up the database and run database repair.`,
								evidence: {
									status: integrity.status,
									lastError: integrity.lastError ?? null,
								},
							},
						]
					: [];
			await this.engine.reconcileRule("storage.corrupted", signals, nowMs);
		}

		// 3. Full disk / start reserve spent
		if (this.probes.getFullDiskStatus) {
			const fullDisk = this.probes.getFullDiskStatus();
			const reasons: string[] = [];
			if (fullDisk.startReserveArmed === false) {
				reasons.push("start reserve was spent");
			}
			if (
				fullDisk.logFile &&
				(fullDisk.logFile.dropped > 0 || fullDisk.logFile.suspended)
			) {
				reasons.push(
					fullDisk.logFile.dropped > 0
						? `log file dropped ${fullDisk.logFile.dropped} line(s)`
						: "log file writes suspended",
				);
			}
			if (fullDisk.uncaughtErrors && fullDisk.uncaughtErrors.count > 0) {
				reasons.push(
					`${fullDisk.uncaughtErrors.count} uncaught disk write error(s)`,
				);
			}
			const signals: IncidentSignal[] =
				reasons.length > 0
					? [
							{
								ruleId: "storage.disk_full",
								fingerprint: "storage.disk_full:host",
								severity: "critical",
								summary: `Host disk pressure detected: ${reasons.join("; ")}. Free disk space so logging, persistence, and clean restarts stay protected.`,
								evidence: {
									startReserveArmed: fullDisk.startReserveArmed,
									droppedLogLines: fullDisk.logFile?.dropped ?? 0,
									logFileSuspended: fullDisk.logFile?.suspended ?? false,
									uncaughtErrors: fullDisk.uncaughtErrors?.count ?? 0,
								},
							},
						]
					: [];
			await this.engine.reconcileRule("storage.disk_full", signals, nowMs);
		}

		// 4. Async writer / usage worker health
		if (this.probes.getAsyncWriterHealth || this.probes.getUsageWorkerHealth) {
			const writer = this.probes.getAsyncWriterHealth?.();
			const worker = this.probes.getUsageWorkerHealth?.();
			const signals: IncidentSignal[] = [];
			if (writer && !writer.healthy) {
				signals.push({
					ruleId: "runtime.writer_unhealthy",
					fingerprint: "runtime.writer_unhealthy:async_writer",
					severity: "critical",
					title: "Async database writer is unhealthy",
					summary: `Request persistence writer reported unhealthy (${writer.failureCount} failures, ${writer.recentDrops} recent drops). Request history may be lost until resolved.`,
					evidence: {
						component: "async_writer",
						failureCount: writer.failureCount,
						recentDrops: writer.recentDrops,
					},
				});
			}
			if (worker && worker.state === "error") {
				signals.push({
					ruleId: "runtime.writer_unhealthy",
					fingerprint: "runtime.writer_unhealthy:usage_worker",
					severity: "critical",
					title: "Usage worker is in error state",
					summary:
						"Background usage worker entered error state; usage snapshots and window tracking may lag until recovered.",
					evidence: {
						component: "usage_worker",
						state: worker.state,
					},
				});
			}
			await this.engine.reconcileRule(
				"runtime.writer_unhealthy",
				signals,
				nowMs,
			);
		}

		// 5. Retention cleanup failure (advisory)
		if (this.probes.getRetentionStatus) {
			const retention = this.probes.getRetentionStatus();
			const failing =
				Boolean(retention.lastError) &&
				retention.lastErrorAt !== null &&
				(retention.lastSuccessAt === null ||
					retention.lastErrorAt > retention.lastSuccessAt);
			const signals: IncidentSignal[] = failing
				? [
						{
							ruleId: "storage.retention_failed",
							fingerprint: "storage.retention_failed:sqlite",
							severity: "warning",
							summary: `Data retention cleanup failed: ${retention.lastError}. Old requests and payloads will accumulate until retention succeeds.`,
							evidence: {
								lastError: retention.lastError ?? null,
								lastErrorAt: retention.lastErrorAt,
							},
						},
					]
				: [];
			await this.engine.reconcileRule(
				"storage.retention_failed",
				signals,
				nowMs,
			);
		}
	}

	async reconcileAccountsAndPools(nowMs: number = Date.now()): Promise<void> {
		const rows = await this.db.queryMain<AccountReconcileRow>(
			`SELECT id, name, provider, created_at, paused, pause_reason,
			        requires_reauth, rate_limited_until, rate_limited_reason,
			        rate_limited_at, rate_limit_status, codex_credit_drain_enabled,
			        refresh_token_expires_at
			 FROM accounts`,
		);

		const getUsageInfo = this.probes.getAccountUsageInfo ?? defaultUsageInfo;
		const getOrgRefusedAt =
			this.probes.getOrgRefusedAt ??
			((accountId: string) => usageCache.getOrgRefusedAt(accountId));

		// Accounts whose API key the provider keeps rejecting. Until an account is
		// used after a restart its state is unknown, so an open incident stands.
		const openKeyIncidents = await this.db.queryMain<{ account_id: string }>(
			`SELECT account_id FROM incidents
			 WHERE rule_id = 'account.auth_required' AND status = 'open'
			   AND json_extract(evidence_json, '$.reason') = 'api_key_rejected'`,
		);
		const openKeyIncidentIds = new Set(
			openKeyIncidents.map((incident) => incident.account_id),
		);
		const keyRejectedIds = new Set<string>();
		for (const row of rows) {
			if (row.paused) continue;
			const state = upstreamKeyState(row.id);
			if (
				state === "rejected" ||
				(state === "unknown" && openKeyIncidentIds.has(row.id))
			) {
				keyRejectedIds.add(row.id);
			}
		}

		const statusByAccountId = new Map<
			string,
			ReturnType<typeof classifyAccountStatus>
		>();
		const byProvider = new Map<string, Account[]>();
		for (const row of rows) {
			const status = classifyAccountStatus(
				{
					paused: Boolean(row.paused),
					pauseReason: row.pause_reason,
					requiresReauth: Boolean(row.requires_reauth),
					rateLimitedUntil:
						row.rate_limited_until == null
							? null
							: Number(row.rate_limited_until),
					rateLimitedReason: row.rate_limited_reason,
					rateLimitedAt:
						row.rate_limited_at == null ? null : Number(row.rate_limited_at),
					rateLimitStatus: row.rate_limit_status,
					usageOrgRefusedAt: getOrgRefusedAt(row.id),
					provider: row.provider,
				},
				nowMs,
			);
			statusByAccountId.set(row.id, status);
			const account = toAccountShape(row);
			const list = byProvider.get(account.provider) ?? [];
			list.push(account);
			byProvider.set(account.provider, list);
		}

		const poolByProvider = new Map<
			string,
			{ routable: number; nonPaused: number; configured: number }
		>();
		const poolExhaustedSignals: IncidentSignal[] = [];
		const deferredPoolResolves = new Set<string>();
		const startupElapsedMs = nowMs - this.startedAtMs;
		const inStartupGrace =
			this.poolResolveGraceMs > 0 &&
			startupElapsedMs >= 0 &&
			startupElapsedMs < this.poolResolveGraceMs;

		for (const [provider, accounts] of byProvider) {
			// Exclude accounts with a rejected API key, or stuck in lapsed 402
			// payment-required or org-refused states (no live cooldown), from
			// routable/ETA math without fabricating a synthetic cooldown timestamp.
			const poolAccounts = accounts.map((account) => {
				if (keyRejectedIds.has(account.id)) {
					return { ...account, paused: true };
				}
				const status = statusByAccountId.get(account.id);
				const hasActiveCooldown =
					account.rate_limited_until != null &&
					account.rate_limited_until >= nowMs;
				if (
					(status?.reason === "payment" || status?.reason === "refused") &&
					!account.paused &&
					!hasActiveCooldown
				) {
					return { ...account, paused: true };
				}
				return account;
			});
			const pool = computePoolStatus(poolAccounts, nowMs, getUsageInfo);
			// Exclude manually paused accounts from active pool denominators,
			// but count auth-quarantined accounts (`oauth_invalid_grant`) since they
			// represent involuntary loss of capacity.
			const activePoolAccounts = accounts.filter(
				(a) => !a.paused || a.pause_reason === "oauth_invalid_grant",
			);
			const nonManuallyPaused = activePoolAccounts.length;
			poolByProvider.set(provider, {
				routable: pool.routable,
				nonPaused: nonManuallyPaused,
				configured: pool.configured,
			});

			// During cold-cache startup warm-up, an unpolled usage-tracked account
			// (`getUsageInfo === null`) looks routable until its first poll returns.
			// Defer resolving any persisted `pool.exhausted` incident until either
			// at least one active account is confirmed routable by live usage data
			// (or Codex credit drain) or the bounded grace window expires (#1211).
			if (
				inStartupGrace &&
				nonManuallyPaused > 0 &&
				pool.routable > 0 &&
				supportsUsageTracking(provider)
			) {
				const hasConfirmedRoutable = poolAccounts.some((account) => {
					if (isCodexCreditDrainActive(account, nowMs)) {
						return isAccountAvailable(account, nowMs);
					}
					const usage = getUsageInfo(account);
					return usage !== null && isAccountAvailable(account, nowMs, usage);
				});
				if (!hasConfirmedRoutable) {
					deferredPoolResolves.add(`pool.exhausted:${provider}`);
				}
			}

			// Only consider a provider pool exhausted when it has >=1 intended active
			// account and 0 routable accounts. (A pool whose accounts are all manually
			// paused is operator steering, not an outage.)
			if (nonManuallyPaused > 0 && pool.routable === 0) {
				const causes: string[] = [];
				if (pool.usage_exhausted > 0) {
					causes.push(`${pool.usage_exhausted} at usage limit`);
				}
				if (pool.rate_limited > 0) {
					causes.push(`${pool.rate_limited} cooling down`);
				}
				const authPaused = activePoolAccounts.filter(
					(a) => a.requires_reauth || a.pause_reason === "oauth_invalid_grant",
				).length;
				if (authPaused > 0) {
					causes.push(`${authPaused} needing re-authentication`);
				}
				const rejectedKeys = activePoolAccounts.filter((a) =>
					keyRejectedIds.has(a.id),
				).length;
				if (rejectedKeys > 0) {
					causes.push(`${rejectedKeys} with a rejected API key`);
				}
				const lapsedPayment = activePoolAccounts.filter((a) => {
					const status = statusByAccountId.get(a.id);
					return (
						status?.reason === "payment" &&
						(!a.rate_limited_until || a.rate_limited_until < nowMs)
					);
				}).length;
				if (lapsedPayment > 0) {
					causes.push(`${lapsedPayment} requiring payment`);
				}
				const lapsedRefused = activePoolAccounts.filter((a) => {
					const status = statusByAccountId.get(a.id);
					return (
						status?.reason === "refused" &&
						(!a.rate_limited_until || a.rate_limited_until < nowMs)
					);
				}).length;
				if (lapsedRefused > 0) {
					causes.push(`${lapsedRefused} org-refused`);
				}
				const nextBack = pool.next_available_at
					? ` Next recovery expected around ${pool.next_available_at}.`
					: " No automatic recovery time is known.";
				poolExhaustedSignals.push({
					ruleId: "pool.exhausted",
					fingerprint: `pool.exhausted:${provider}`,
					severity: "critical",
					title: `${formatProviderName(provider)} pool has no routable accounts`,
					summary: `0 of ${nonManuallyPaused} active ${formatProviderName(provider)} accounts can serve requests${causes.length > 0 ? ` (${causes.join(", ")})` : ""}.${nextBack}`,
					blastRadius: `0 of ${nonManuallyPaused} ${formatProviderName(provider)} accounts serving — pool down`,
					provider,
					evidence: {
						provider,
						routable: pool.routable,
						activePoolSize: nonManuallyPaused,
						usageExhausted: pool.usage_exhausted,
						rateLimited: pool.rate_limited,
						nextAvailableAt: pool.next_available_at,
					},
				});
			}
		}

		const authSignals: IncidentSignal[] = [];
		const orgRefusedSignals: IncidentSignal[] = [];
		const paymentSignals: IncidentSignal[] = [];
		const expiringSignals: IncidentSignal[] = [];
		// A login that died is reported by account.auth_required; its expiry
		// warning stays open rather than announcing itself resolved.
		const deferredExpiringResolves = new Set<string>();

		for (const row of rows) {
			const status = statusByAccountId.get(row.id);
			if (!status) continue;

			const poolInfo = poolByProvider.get(row.provider) ?? {
				routable: 0,
				nonPaused: 1,
				configured: 1,
			};
			const blastRadius = formatBlastRadius(
				row.provider,
				poolInfo.routable,
				Math.max(1, poolInfo.nonPaused),
			);
			// Blast-radius severity: losing one of N accounts is warning; losing the
			// last serving account in the pool escalates to critical.
			const severity = poolInfo.routable === 0 ? "critical" : "warning";

			const expiresAt = Number(row.refresh_token_expires_at);
			if (status.reauth) {
				deferredExpiringResolves.add(`account.login_expiring:${row.id}`);
			} else if (
				row.provider === "anthropic" &&
				expiresAt > 0 &&
				expiresAt - nowMs <= LOGIN_EXPIRING_WINDOW_MS
			) {
				expiringSignals.push({
					ruleId: "account.login_expiring",
					fingerprint: `account.login_expiring:${row.id}`,
					summary: `The Claude login for ${row.name} ends around ${new Date(expiresAt).toISOString().slice(0, 10)}. Re-authenticate it before then, or it drops out of the pool.`,
					accountId: row.id,
					accountName: row.name,
					provider: row.provider,
					evidence: { expiresAt },
				});
			}

			if (status.reauth) {
				const reasonDetail =
					row.pause_reason && row.pause_reason !== "manual"
						? row.pause_reason
						: "oauth_refresh_failed";
				authSignals.push({
					ruleId: "account.auth_required",
					fingerprint: `account.auth_required:${row.id}`,
					severity,
					summary: `Account ${row.name} (${row.provider}) was paused because token refresh failed (${reasonDetail}). Re-authenticate it to restore pool capacity.`,
					blastRadius,
					accountId: row.id,
					accountName: row.name,
					provider: row.provider,
					evidence: {
						reason: reasonDetail,
						poolRoutable: poolInfo.routable,
						poolSize: poolInfo.nonPaused,
					},
				});
			} else if (keyRejectedIds.has(row.id)) {
				authSignals.push({
					ruleId: "account.auth_required",
					fingerprint: `account.auth_required:${row.id}`,
					severity,
					title: "Provider is rejecting an account's API key",
					summary: `Account ${row.name} (${row.provider}) keeps getting HTTP 401 from its provider. Check its API key and replace it if it was revoked. The account stays in rotation, and this resolves once the provider accepts the key again.`,
					action: { label: "Check the key in Accounts", href: "/accounts" },
					blastRadius,
					accountId: row.id,
					accountName: row.name,
					provider: row.provider,
					evidence: {
						reason: "api_key_rejected",
						poolRoutable: poolInfo.routable,
						poolSize: poolInfo.nonPaused,
					},
				});
			} else if (status.reason === "refused") {
				const held =
					row.rate_limited_reason === "account_verification_required";
				orgRefusedSignals.push({
					ruleId: "account.org_refused",
					fingerprint: `account.org_refused:${row.id}`,
					severity,
					title: held ? "Anthropic requires account verification" : undefined,
					summary: held
						? `Anthropic is holding account ${row.name} until it is verified (403 verification_required). Complete the verification on claude.ai, then clear the cooldown; the router fails over meanwhile.`
						: `Anthropic is refusing account ${row.name}'s organization (403 permission_error). Check subscription billing and Claude Code OAuth access on claude.ai; the router fails over and auto-recovers once accepted.`,
					blastRadius,
					accountId: row.id,
					accountName: row.name,
					provider: row.provider,
					evidence: {
						poolRoutable: poolInfo.routable,
						poolSize: poolInfo.nonPaused,
					},
				});
			} else if (status.reason === "payment") {
				paymentSignals.push({
					ruleId: "account.payment_required",
					fingerprint: `account.payment_required:${row.id}`,
					severity,
					summary: `Provider requires payment for ${row.name} (${row.provider}). Check billing or credit balance, then clear the cooldown to resume routing.`,
					blastRadius,
					accountId: row.id,
					accountName: row.name,
					provider: row.provider,
					evidence: {
						poolRoutable: poolInfo.routable,
						poolSize: poolInfo.nonPaused,
					},
				});
			}
		}

		await this.engine.reconcileRule(
			"account.auth_required",
			authSignals,
			nowMs,
		);
		await this.engine.reconcileRule(
			"account.login_expiring",
			expiringSignals,
			nowMs,
			deferredExpiringResolves,
		);
		await this.engine.reconcileRule(
			"account.org_refused",
			orgRefusedSignals,
			nowMs,
		);
		await this.engine.reconcileRule(
			"account.payment_required",
			paymentSignals,
			nowMs,
		);
		await this.engine.reconcileRule(
			"pool.exhausted",
			poolExhaustedSignals,
			nowMs,
			deferredPoolResolves,
		);

		const nextKnownIds = new Set<string>();
		const nextRecoverableIds = new Set<string>();
		const nextExhaustedProviders = new Set<string>();
		for (const signal of poolExhaustedSignals) {
			if (signal.provider) nextExhaustedProviders.add(signal.provider);
		}
		for (const fingerprint of deferredPoolResolves) {
			const provider = fingerprint.slice("pool.exhausted:".length);
			if (provider) nextExhaustedProviders.add(provider);
		}
		for (const signal of authSignals) {
			if (signal.accountId) nextRecoverableIds.add(signal.accountId);
		}
		for (const signal of orgRefusedSignals) {
			if (signal.accountId) nextRecoverableIds.add(signal.accountId);
		}
		for (const signal of paymentSignals) {
			if (signal.accountId) nextRecoverableIds.add(signal.accountId);
		}
		for (const row of rows) {
			nextKnownIds.add(row.id);
			if (nextExhaustedProviders.has(row.provider)) {
				nextRecoverableIds.add(row.id);
			}
		}
		this.knownAccountIds = nextKnownIds;
		this.recoverableAccountIds = nextRecoverableIds;
		this.activeExhaustedPoolProviders = nextExhaustedProviders;
		this.accountsReconciledOnce = true;
	}

	/**
	 * Lightweight monitoring-blindness probe: alerts ONLY when native-cache
	 * requests stop recording cache usage fields (<80% coverage on >=15 recent
	 * requests after healthy prior reporting), never on low cache reuse %.
	 */
	async reconcileCacheTelemetryGap(nowMs: number = Date.now()): Promise<void> {
		const recentStart = nowMs - TELEMETRY_GAP_WINDOW_MS;
		const recentRows = await this.db.queryOffThread<TelemetryCoverageRow>(
			`SELECT a.provider AS provider,
			        COALESCE(r.model, 'unknown') AS model,
			        COUNT(*) AS eligible,
			        SUM(CASE
			          WHEN r.input_tokens IS NOT NULL
			           AND r.cache_read_input_tokens IS NOT NULL
			           AND (r.input_tokens + r.cache_read_input_tokens + COALESCE(r.cache_creation_input_tokens, 0)) > 0
			          THEN 1 ELSE 0 END) AS measured
			 FROM requests r
			 JOIN accounts a ON a.id = r.account_used
			 WHERE r.timestamp >= ? AND r.timestamp < ?
			   AND r.success = 1
			   AND COALESCE(r.internal_origin, 0) = 0
			   AND r.cache_health_native = 1
			   AND COALESCE(r.path, '') != '/v1/messages/count_tokens'
			 GROUP BY a.provider, COALESCE(r.model, 'unknown')
			 HAVING COUNT(*) >= ?`,
			[recentStart, nowMs, TELEMETRY_MIN_REQUESTS],
			"bulk",
		);

		const candidates: Array<{
			provider: string;
			model: string;
			eligible: number;
			measured: number;
			coverage: number;
		}> = [];
		for (const row of recentRows) {
			const eligible = Number(row.eligible) || 0;
			const measured = Number(row.measured) || 0;
			if (eligible < TELEMETRY_MIN_REQUESTS) continue;
			const coverage = measured / eligible;
			if (coverage >= TELEMETRY_GAP_MAX_COVERAGE) continue;
			candidates.push({
				provider: row.provider,
				model: row.model,
				eligible,
				measured,
				coverage,
			});
		}

		const signals: IncidentSignal[] = [];
		if (candidates.length > 0) {
			// Confirm each candidate (provider, model) previously reported healthy
			// cache telemetry in the prior 24h in one grouped scan instead of N+1
			// full-window queries.
			const providers = [...new Set(candidates.map((c) => c.provider))];
			const placeholders = providers.map(() => "?").join(", ");
			const baselineRows = await this.db.queryOffThread<TelemetryCoverageRow>(
				`SELECT a.provider AS provider,
				        COALESCE(r.model, 'unknown') AS model,
				        COUNT(*) AS eligible,
				        SUM(CASE
				          WHEN r.input_tokens IS NOT NULL
				           AND r.cache_read_input_tokens IS NOT NULL
				           AND (r.input_tokens + r.cache_read_input_tokens + COALESCE(r.cache_creation_input_tokens, 0)) > 0
				          THEN 1 ELSE 0 END) AS measured
				 FROM requests r
				 JOIN accounts a ON a.id = r.account_used
				 WHERE r.timestamp >= ? AND r.timestamp < ?
				   AND r.success = 1
				   AND COALESCE(r.internal_origin, 0) = 0
				   AND r.cache_health_native = 1
				   AND COALESCE(r.path, '') != '/v1/messages/count_tokens'
				   AND a.provider IN (${placeholders})
				 GROUP BY a.provider, COALESCE(r.model, 'unknown')`,
				[nowMs - TELEMETRY_BASELINE_WINDOW_MS, recentStart, ...providers],
				"bulk",
			);
			const baselineByKey = new Map<string, TelemetryCoverageRow>();
			for (const baseRow of baselineRows) {
				baselineByKey.set(`${baseRow.provider}\0${baseRow.model}`, baseRow);
			}

			for (const candidate of candidates) {
				const baseline = baselineByKey.get(
					`${candidate.provider}\0${candidate.model}`,
				);
				const baseEligible = Number(baseline?.eligible) || 0;
				const baseMeasured = Number(baseline?.measured) || 0;
				if (
					baseEligible < TELEMETRY_MIN_REQUESTS ||
					baseMeasured / baseEligible < TELEMETRY_BASELINE_MIN_COVERAGE
				) {
					continue;
				}

				const pct = (candidate.coverage * 100).toFixed(1);
				signals.push({
					ruleId: "telemetry.cache_gap",
					fingerprint: `telemetry.cache_gap:${candidate.provider}:${candidate.model}`,
					severity: "warning",
					summary: `Only ${candidate.measured} of ${candidate.eligible} recent ${candidate.provider} (${candidate.model}) requests recorded cache usage (${pct}% coverage, below 80%). Check upstream response usage fields and usage collection.`,
					provider: candidate.provider,
					model: candidate.model,
					evidence: {
						eligible: candidate.eligible,
						measured: candidate.measured,
						coveragePercent: Number(pct),
					},
				});
			}
		}

		await this.engine.reconcileRule("telemetry.cache_gap", signals, nowMs);
		this.lastCacheTelemetryReconcileAtMs = nowMs;
	}

	async reconcileRoutingReviews(nowMs: number = Date.now()): Promise<void> {
		if (!this.probes.getRoutingReviewItems) return;
		const items = await this.probes.getRoutingReviewItems();
		const signals: IncidentSignal[] = items.map((item) => ({
			ruleId: "account.routing_review",
			fingerprint: `account.routing_review:${item.accountId}:${item.family}`,
			severity: "warning",
			summary: `Account ${item.accountName} (${item.provider}) has a pending ${item.family} Combos routing decision (${item.reason === "new_billing_class" ? "new billing class requires review" : "ambiguous managed routing proposal"}).`,
			accountId: item.accountId,
			accountName: item.accountName,
			provider: item.provider,
			evidence: {
				family: item.family,
				reason: item.reason,
			},
		}));
		await this.engine.reconcileRule("account.routing_review", signals, nowMs);
	}

	/**
	 * Reconcile loaded models.dev catalog against shipped tables.
	 * Resolved automatically once a deploy ships the missing model or corrected era.
	 */
	async reconcilePricingCatalog(
		catalog: PricingCatalog,
		nowMs: number = Date.now(),
	): Promise<void> {
		const gaps = findCatalogNewModels(catalog, { nowMs }).filter(
			(gap) => !IGNORED_CATALOG_VARIANT_RE.test(gap.modelId),
		);
		const newModelSignals: IncidentSignal[] = gaps.map((gap) =>
			buildCatalogGapSignal(gap, catalog),
		);
		await this.engine.reconcileRule(
			"catalog.new_model",
			newModelSignals,
			nowMs,
		);

		const mismatches = findEraRateMismatches(catalog, nowMs);
		const mismatchSignals: IncidentSignal[] = mismatches.map((mismatch) =>
			buildEraMismatchSignal(mismatch),
		);
		await this.engine.reconcileRule(
			"catalog.era_rate_mismatch",
			mismatchSignals,
			nowMs,
		);
	}

	/**
	 * Startup reconciliation for event-opened catalog advisories:
	 * once a build ships the model ID or list-price era, auto-resolve the advisory.
	 */
	async reconcileShippedCatalogFixes(
		nowMs: number = Date.now(),
	): Promise<void> {
		const unknownRows = await this.db.queryMain<{
			fingerprint: string;
			model: string | null;
		}>(
			`SELECT fingerprint, model FROM incidents
			 WHERE rule_id = 'catalog.unknown_model' AND status IN ('pending', 'open')`,
		);
		for (const row of unknownRows) {
			if (row.model && isValidModelId(row.model)) {
				await this.engine.resolveByFingerprint(row.fingerprint, nowMs);
			}
		}

		const unpricedRows = await this.db.queryMain<{
			fingerprint: string;
			model: string | null;
		}>(
			`SELECT fingerprint, model FROM incidents
			 WHERE rule_id = 'catalog.unpriced_window' AND status IN ('pending', 'open')`,
		);
		for (const row of unpricedRows) {
			if (!row.model || !selectListPriceEra(row.model, nowMs)) continue;
			const stillUnpriced = await this.db.queryMain(
				`SELECT 1 FROM usage_windows w, json_each(w.model_breakdown) m
				 WHERE w.closed_at IS NOT NULL AND w.unpriced_tokens > 0
				   AND json_valid(w.model_breakdown) AND m.key = ?
				   AND json_extract(m.value, '$.valueUsd') IS NULL
				 LIMIT 1`,
				[row.model],
			);
			if (stillUnpriced.length === 0) {
				await this.engine.resolveByFingerprint(row.fingerprint, nowMs);
			}
		}
	}
}

function buildCatalogGapSignal(
	gap: CatalogModelGap,
	catalog: PricingCatalog,
): IncidentSignal {
	const models = catalog[gap.section]?.models ?? {};
	const cost =
		models[gap.modelId]?.cost ??
		Object.values(models).find((def) => def?.id === gap.modelId)?.cost;
	const rateNote =
		cost && typeof cost.input === "number" && typeof cost.output === "number"
			? ` (${formatPerMillion(cost.input)} in / ${formatPerMillion(cost.output)} out per MTok)`
			: "";
	let title: string;
	let summary: string;
	if (gap.gap === "registry") {
		title = `New Claude model missing from bundled catalog: ${gap.modelId}`;
		summary = `models.dev lists ${gap.modelId} (released ${gap.releaseDate})${rateNote}, but CLAUDE_MODEL_IDS does not include it yet. Register it in packages/core/src/models.ts with its pricing and list-price era.`;
	} else if (gap.gap === "era") {
		title = `New model missing list-price era: ${gap.modelId}`;
		summary = `models.dev lists ${gap.modelId} (released ${gap.releaseDate})${rateNote}, but LIST_PRICE_ERAS has no era for it yet. Add an era in packages/core/src/value-pricing.ts and bump VALUE_PRICING_VERSION.`;
	} else {
		title = `New model has unrecognized Codex line naming: ${gap.modelId}`;
		summary = `models.dev lists ${gap.modelId} (released ${gap.releaseDate}), which does not match the numeric version rule for ${gap.autoLine}. Verify whether it is an alias or preview before updating codex-model-lines.ts.`;
	}
	return {
		ruleId: "catalog.new_model",
		fingerprint: `catalog.new_model:${gap.modelId}:${gap.gap}`,
		severity: "warning",
		title,
		summary,
		provider: gap.section,
		model: gap.modelId,
		evidence: {
			gap: gap.gap,
			section: gap.section,
			releaseDate: gap.releaseDate,
		},
	};
}

function buildEraMismatchSignal(mismatch: EraRateMismatch): IncidentSignal {
	const differences = mismatch.fields
		.map((field) =>
			field.field === "long_context_threshold"
				? `long-context threshold is ${field.eraValue} in era vs ${field.catalogValue} in models.dev`
				: `${ERA_RATE_FIELD_LABEL[field.field]} is ${formatPerMillion(field.eraValue)} in era vs ${formatPerMillion(field.catalogValue)} in models.dev`,
		)
		.join("; ");
	const since = new Date(mismatch.eraSinceMs).toISOString().slice(0, 10);
	return {
		ruleId: "catalog.era_rate_mismatch",
		fingerprint: `catalog.era_rate_mismatch:${mismatch.modelId}`,
		severity: "warning",
		title: `List-price era disagrees with models.dev: ${mismatch.modelId}`,
		summary: `${mismatch.modelId}'s era (since ${since}) differs from models.dev (${mismatch.section}): ${differences} per MTok. Verify the provider pricing page, update LIST_PRICE_ERAS, and bump VALUE_PRICING_VERSION (${VALUE_PRICING_VERSION}).`,
		provider: mismatch.section,
		model: mismatch.modelId,
		evidence: {
			section: mismatch.section,
			eraSince: since,
			pricingVersion: VALUE_PRICING_VERSION,
			differences,
		},
	};
}
