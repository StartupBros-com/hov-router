import type { Config } from "@hov-router/config";
import {
	getGitSha,
	getVersionSync,
	isAccountAvailable,
	readDockerBuildProvenance,
	TtlCache,
} from "@hov-router/core";
import type { DatabaseOperations } from "@hov-router/database";
import { jsonResponse } from "@hov-router/http-common";
import {
	getRepresentativeUtilizationForProvider,
	usageCache,
} from "@hov-router/providers";
import { isCodexCreditDrainActive } from "@hov-router/proxy/usage-throttling";
import type {
	Account,
	AnthropicDegradedRuntimeHealth,
	RoutingHealth,
	UpstreamTransportHealth,
} from "@hov-router/types";
import { tailscaleDashboardOrigin } from "../services/tailscale-dashboard-auth";
import type {
	FullDiskStatus,
	HealthResponse,
	IntegrityStatus,
	PoolStatus,
	RetentionStatus,
} from "../types";
import {
	getRepresentativeUsageResetMs,
	isUsageExhausted,
} from "./rate-limit-status";

/**
 * Usage snapshot for exhaustion accounting: representative utilization
 * (0-100) plus the representative window's reset time when known.
 */
export interface AccountUsageInfo {
	utilization: number;
	resetMs: number | null;
}
export type AccountUsageInfoFn = (account: Account) => AccountUsageInfo | null;

const usageCacheUsageInfo: AccountUsageInfoFn = (account) => {
	const data = usageCache.get(account.id);
	if (!data) return null;
	const provider = account.provider ?? "anthropic";
	const utilization = getRepresentativeUtilizationForProvider(data, provider);
	if (utilization === null) return null;
	// Same provider-aware reset derivation as the accounts handler, so the
	// staleness guard sees identical inputs on both surfaces (PR #299 review
	// finding: guarding only anthropic-shaped payloads recreated the /health
	// vs accounts split-brain for the other providers).
	return {
		utilization,
		resetMs: getRepresentativeUsageResetMs(data, provider),
	};
};

type AsyncWriterHealthFn = () => {
	healthy: boolean;
	failureCount: number;
	recentDrops: number;
	queuedJobs: number;
	metadataQueuedJobs: number;
	payloadQueuedJobs: number;
	payloadBytesPending: number;
	oldestMetadataAgeMs: number;
	oldestPayloadAgeMs: number;
	metadataDropped: number;
	payloadDropped: number;
	payloadDroppedBytes: number;
};
type UsageWorkerHealthFn = () => {
	state: string;
};
type IntegrityStatusFn = () => IntegrityStatus;
type AnthropicDegradedHealthFn = () => AnthropicDegradedRuntimeHealth;
type RetentionStatusFn = () => RetentionStatus;

export type HealthHandlerRuntimeProviders = Readonly<{
	getHandoff?: () => HealthResponse["handoff"];
	/** May carry more fields (path, error); only the public ones are served. */
	getRouteProfilesStatus?: () => HealthResponse["routeProfiles"] | undefined;
	getAsyncWriterHealth?: AsyncWriterHealthFn;
	getUsageWorkerHealth?: UsageWorkerHealthFn;
	getIntegrityStatus?: IntegrityStatusFn;
	getAccountUsageInfo?: AccountUsageInfoFn;
	getAnthropicDegradedHealth?: AnthropicDegradedHealthFn;
	getUpstreamTransportHealth?: () => UpstreamTransportHealth;
	getRetentionStatus?: RetentionStatusFn;
	getFullDiskStatus?: () => FullDiskStatus;
	getRoutingHealth?: () => RoutingHealth | undefined;
	getBodyAdmissionHealth?: () => NonNullable<
		NonNullable<HealthResponse["runtime"]>["bodyAdmission"]
	>;
	getMemorySnapshot?: () => NonNullable<
		NonNullable<HealthResponse["runtime"]>["memory"]
	>;
}>;

export function computePoolStatus(
	accounts: Account[],
	now: number,
	getUsageInfo: AccountUsageInfoFn = () => null,
): PoolStatus {
	// A Codex account that is draining credits is routable despite a spent
	// subscription window (isCodexCreditDrainActive, same predicate routing
	// uses), so its window must not count as exhaustion here.
	const usageInfoFor: AccountUsageInfoFn = (a) =>
		isCodexCreditDrainActive(a, now) ? null : getUsageInfo(a);
	const configured = accounts.length;
	const paused = accounts.filter((a) => a.paused).length;
	const rateLimitedAccounts = accounts.filter(
		(a) => !a.paused && a.rate_limited_until && a.rate_limited_until >= now,
	);
	const rate_limited = rateLimitedAccounts.length;
	// `routable` reflects what the router will actually attempt to route, i.e.
	// unpaused + no active cooldown + NOT usage-exhausted. Passing the usage
	// snapshot here is load-bearing: without it, an account at 100% utilization
	// with no `rate_limited_until` was counted as routable while upstream
	// rejected every request — masking the effective outage from the dashboard
	// and from clients polling /health (incident 2026-07-30T20:24-22:20Z:
	// every 503 came back with a default 60s Retry-After that compounded with
	// CLAUDE_CODE_MAX_RETRIES=5 to kill clients in 300s). The relationship
	// between `routable` and `usage_exhausted` changed because `routable` now
	// honors usage telemetry — see commit message for details.
	const routable = accounts.filter((a) =>
		isAccountAvailable(a, now, usageInfoFor(a) ?? undefined),
	).length;
	// `usage_exhausted` is the diagnostic overlay: accounts whose cached
	// telemetry shows 100% utilization with a future reset, AND that have no
	// other reason to be unavailable (no pause, no active cooldown). The
	// pre-usage-aware isAccountAvailable gate is preserved on purpose so this
	// counter keeps its PR #299 semantics (no double-counting with paused or
	// rate_limited accounts).
	const usage_exhausted = accounts.filter((a) => {
		if (!isAccountAvailable(a, now)) return false;
		const usage = usageInfoFor(a);
		return (
			usage !== null && isUsageExhausted(usage.utilization, usage.resetMs, now)
		);
	}).length;

	let earliestRecovery: number | null = null;
	for (const account of accounts) {
		if (account.paused) continue;
		const rateLimitMs =
			account.rate_limited_until && account.rate_limited_until >= now
				? account.rate_limited_until
				: null;
		const usage = usageInfoFor(account);
		const usageExhausted =
			usage !== null && isUsageExhausted(usage.utilization, usage.resetMs, now);
		if (rateLimitMs === null && !usageExhausted) continue;
		// Usage-exhausted without a known future reset time has no automatic
		// recovery ETA, even if a shorter cooldown is also set.
		if (usageExhausted && (usage.resetMs === null || usage.resetMs < now)) {
			continue;
		}
		const usageResetMs = usageExhausted ? usage.resetMs : null;
		const accountRecoveryMs =
			rateLimitMs !== null && usageResetMs !== null
				? Math.max(rateLimitMs, usageResetMs)
				: (rateLimitMs ?? usageResetMs);
		if (
			accountRecoveryMs !== null &&
			(earliestRecovery === null || accountRecoveryMs < earliestRecovery)
		) {
			earliestRecovery = accountRecoveryMs;
		}
	}

	const next_available_at =
		earliestRecovery !== null ? new Date(earliestRecovery).toISOString() : null;

	return {
		configured,
		paused,
		rate_limited,
		routable,
		usage_exhausted,
		next_available_at,
	};
}

export function computeHealthStatus(
	runtimeHealthy: boolean,
	pool: PoolStatus,
): "unhealthy" | "degraded" | "ok" {
	// Unhealthy: runtime broken OR no accounts configured OR empty pool with no recovery
	if (
		!runtimeHealthy ||
		pool.configured === 0 ||
		(pool.routable === 0 && !pool.next_available_at)
	) {
		return "unhealthy";
	}

	// Degraded: empty pool but will recover
	if (pool.routable === 0 && pool.next_available_at) {
		return "degraded";
	}

	// OK: runtime healthy and routable accounts available
	return "ok";
}

function toHttpStatus(status: HealthResponse["status"]): 200 | 503 {
	return status === "ok" ? 200 : 503;
}

export function createHealthHandler(
	dbOps: DatabaseOperations,
	config: Config,
	{
		getAsyncWriterHealth,
		getUsageWorkerHealth,
		getIntegrityStatus,
		getAccountUsageInfo = usageCacheUsageInfo,
		getAnthropicDegradedHealth,
		getUpstreamTransportHealth,
		getRetentionStatus,
		getFullDiskStatus,
		getRoutingHealth,
		getBodyAdmissionHealth,
		getMemorySnapshot,
		getHandoff,
		getRouteProfilesStatus,
	}: HealthHandlerRuntimeProviders = {},
) {
	const normalCache = new TtlCache<HealthResponse>(2000);
	const detailCache = new TtlCache<HealthResponse>(2000);

	return async (url: URL): Promise<Response> => {
		const withDetail =
			url.searchParams.get("detail") === "1" && config.getHealthDetailEnabled();
		const cache = withDetail ? detailCache : normalCache;
		const cached = cache.get();
		if (cached) {
			return jsonResponse(cached, toHttpStatus(cached.status));
		}

		const accounts = await dbOps.getAllAccounts();
		const now = Date.now();
		const pool = computePoolStatus(accounts, now, getAccountUsageInfo);

		// Call each health function once and store results
		const asyncWriterHealth = getAsyncWriterHealth
			? getAsyncWriterHealth()
			: null;
		const usageWorkerHealth = getUsageWorkerHealth
			? getUsageWorkerHealth()
			: null;
		const routing = getRoutingHealth?.();

		// Determine runtime health from stored results
		const asyncWriterHealthy = asyncWriterHealth
			? asyncWriterHealth.healthy
			: true;
		const usageWorkerHealthy = usageWorkerHealth
			? usageWorkerHealth.state !== "error"
			: true;
		const runtimeHealthy = asyncWriterHealthy && usageWorkerHealthy;

		const status = computeHealthStatus(runtimeHealthy, pool);

		const dockerProvenance = readDockerBuildProvenance();
		const response: HealthResponse = {
			status,
			accounts: pool.configured,
			timestamp: new Date().toISOString(),
			strategy: config.getStrategy(),
			// Deploy provenance: build-time env fields (git_ref, build_date) from
			// the Dockerfile-injected readDockerBuildProvenance(), with version/git_sha
			// overridden by the fork's own --define-based mechanism so a deploy
			// can still be verified over HTTP (git_sha) without trusting the
			// pinned binary filename.
			git_ref: dockerProvenance.git_ref,
			build_date: dockerProvenance.build_date,
			distribution: {
				identity: dockerProvenance.distribution.identity,
				producer: dockerProvenance.distribution.producer,
				artifactMode: dockerProvenance.distribution.artifactMode,
				proven: dockerProvenance.distribution.proven,
				reason: dockerProvenance.distribution.reason,
			},
			version: getVersionSync(),
			git_sha: getGitSha(),
			pool,
			tailscaleDashboardOrigin: tailscaleDashboardOrigin(),
		};
		const handoff = getHandoff?.();
		if (handoff) response.handoff = handoff;
		const routeProfiles = getRouteProfilesStatus?.();
		if (routeProfiles) {
			// Copy only the public fields: the provider's status also carries the
			// file path and the failure text, which stay in the backend log.
			const { source, status: profileStatus, count } = routeProfiles;
			response.routeProfiles = { source, status: profileStatus, count };
			if (routeProfiles.sha256 !== undefined) {
				response.routeProfiles.sha256 = routeProfiles.sha256;
			}
			if (routeProfiles.fallbackReady !== undefined) {
				response.routeProfiles.fallbackReady = routeProfiles.fallbackReady;
			}
			if (routeProfiles.revision !== undefined) {
				response.routeProfiles.revision = routeProfiles.revision;
			}
			if (routeProfiles.ignored !== undefined) {
				response.routeProfiles.ignored = routeProfiles.ignored;
			}
		}
		if (routing) {
			response.routing = routing;
		}

		// Build runtime section from stored results
		if (asyncWriterHealth && usageWorkerHealth) {
			response.runtime = {
				asyncWriter: asyncWriterHealth,
				usageWorker: usageWorkerHealth,
			};
		}

		if (getAnthropicDegradedHealth) {
			const runtime = response.runtime ?? {};
			response.runtime = runtime;
			runtime.anthropicDegraded = getAnthropicDegradedHealth();
		}

		// Diagnostic only: an unreachable upstream does not change `status`.
		// The guard's replacement readiness probe, deploy-hov-router.sh and
		// run-hov-router.sh all require 200 from /health, so a host network
		// outage turned into a 503 would also block deploys and recycles of a
		// router that is itself fine (2026-11-02, see upstream-transport-health).
		if (getUpstreamTransportHealth) {
			const runtime = response.runtime ?? {};
			response.runtime = runtime;
			runtime.upstreamTransport = getUpstreamTransportHealth();
		}

		if (getMemorySnapshot) {
			const runtime = response.runtime ?? {};
			response.runtime = runtime;
			runtime.memory = getMemorySnapshot();
		}

		if (getBodyAdmissionHealth) {
			const runtime = response.runtime ?? {};
			response.runtime = runtime;
			const snapshot = getBodyAdmissionHealth();
			// Copy the explicit allow-list only. Never expose queued request data.
			runtime.bodyAdmission = {
				enabled: snapshot.enabled,
				budgetBytes: snapshot.budgetBytes,
				reservedBytes: snapshot.reservedBytes,
				activeLeases: snapshot.activeLeases,
				queuedRequests: snapshot.queuedRequests,
				queueLimit: snapshot.queueLimit,
				peakReservedBytes: snapshot.peakReservedBytes,
				peakActiveLeases: snapshot.peakActiveLeases,
				counters: {
					admitted: snapshot.counters.admitted,
					queued: snapshot.counters.queued,
					queueFull: snapshot.counters.queueFull,
					queueAborted: snapshot.counters.queueAborted,
					released: snapshot.counters.released,
				},
			};
		}

		// Add storage integrity independently — orthogonal to asyncWriter/usageWorker
		if (getIntegrityStatus) {
			const runtime = response.runtime ?? {};
			response.runtime = runtime;
			const integrity = getIntegrityStatus();
			runtime.storage = {
				...runtime.storage,
				integrity: {
					status: integrity.status,
					runningKind: integrity.runningKind,
					lastCheckAt: integrity.lastCheckAt
						? new Date(integrity.lastCheckAt).toISOString()
						: null,
					lastError: integrity.lastError,
					lastQuickCheckAt: integrity.lastQuickCheckAt
						? new Date(integrity.lastQuickCheckAt).toISOString()
						: null,
					lastQuickResult: integrity.lastQuickResult,
					lastFullCheckAt: integrity.lastFullCheckAt
						? new Date(integrity.lastFullCheckAt).toISOString()
						: null,
					lastFullResult: integrity.lastFullResult,
				},
			};
		}

		// Add data-retention job telemetry independently — orthogonal to the
		// blocks above. Lets operators dead-man-alert on lastSuccessAt instead
		// of only finding out via a swallowed log line (#384).
		if (getRetentionStatus) {
			const runtime = response.runtime ?? {};
			response.runtime = runtime;
			const retention = getRetentionStatus();
			runtime.storage = {
				...runtime.storage,
				retention: {
					lastSuccessAt: retention.lastSuccessAt
						? new Date(retention.lastSuccessAt).toISOString()
						: null,
					lastError: retention.lastError,
					lastErrorAt: retention.lastErrorAt
						? new Date(retention.lastErrorAt).toISOString()
						: null,
				},
			};
		}

		// What the router is doing without on a full disk (#827): dropped log
		// lines, a spent start reserve, an error nothing caught. It keeps
		// serving through all three, so nothing else would show them.
		if (getFullDiskStatus) {
			const runtime = response.runtime ?? {};
			response.runtime = runtime;
			const fullDisk = getFullDiskStatus();
			const iso = (at: number | null) =>
				at === null ? null : new Date(at).toISOString();
			runtime.storage = {
				...runtime.storage,
				fullDisk: {
					logFile: fullDisk.logFile && {
						...fullDisk.logFile,
						lastErrorAt: iso(fullDisk.logFile.lastErrorAt),
					},
					startReserveArmed: fullDisk.startReserveArmed,
					uncaughtErrors: fullDisk.uncaughtErrors && {
						...fullDisk.uncaughtErrors,
						lastErrorAt: iso(fullDisk.uncaughtErrors.lastErrorAt),
					},
				},
			};
		}

		// Support ?detail=1 for per-account details (requires HEALTH_DETAIL_ENABLED=true)
		if (withDetail) {
			response.accounts_detail = accounts.map((a) => ({
				name: a.name,
				status: a.paused
					? "paused"
					: a.rate_limited_until && a.rate_limited_until >= now
						? "rate_limited"
						: "available",
				rate_limited_until:
					!a.paused && a.rate_limited_until && a.rate_limited_until >= now
						? a.rate_limited_until
						: null,
				rate_limited_reason:
					!a.paused && a.rate_limited_until && a.rate_limited_until >= now
						? a.rate_limited_reason
						: null,
				rate_limited_at:
					!a.paused && a.rate_limited_until && a.rate_limited_until >= now
						? a.rate_limited_at
						: null,
			}));
		}

		cache.set(response);
		return jsonResponse(response, toHttpStatus(status));
	};
}
