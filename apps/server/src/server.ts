import { heapSize, memoryUsage as jscMemoryUsage } from "bun:jsc";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
	Config,
	filterEnabledProviderModelDefaultOverrides,
	loadServerToolReplayKeys,
	type RuntimeConfig,
	readGuardCorrelationSecret,
	resolveConfigPath,
} from "@hov-router/config";
import {
	findRetiredHeaders,
	refuseRetiredNames,
	retiredHeaderResponse,
} from "@hov-router/config/retired-names";
import {
	CACHE,
	catalogListPrice,
	DEFAULT_STRATEGY,
	getStreamLifecycleHandle,
	getVersion,
	HTTP_STATUS,
	initializeNanoGPTPricingIfAccountsExist,
	installOutboundProxy,
	intervalManager,
	MemoryMonitor,
	NETWORK,
	parseRequestUrl,
	registerCleanup,
	registerDisposable,
	registerListPriceResolver,
	setForceAccountModel,
	setPricingLogger,
	shutdown,
	TIME_CONSTANTS,
} from "@hov-router/core";
import { PRODUCT_NAME } from "@hov-router/core/product-identity";
import { container, SERVICE_KEYS } from "@hov-router/core-di";
import type { DatabaseOperations } from "@hov-router/database";
import {
	AsyncDbWriter,
	DatabaseFactory,
	ExternalUsageRepository,
	initPayloadEncryption,
} from "@hov-router/database";
import {
	APIRouter,
	apiNotFoundResponse,
	type CodexPollFollowUp,
	CodexResetCreditObserver,
	classifyAuthPath,
	collectRoutingReviewItems,
	createCodexPollFollowUp,
	createForwardedHostReader,
	createServerDeviceSetupCoordinator,
	createTailscaleDashboardVerifier,
	ExternalCodexScanner,
	IncidentService,
	isAnchoredWeeklyWindow,
	isApiNamespace,
	memberNoticeStartupWarning,
	runMemberNoticePass,
	startMemberNoticeScheduler,
	UsageWindowLedger,
} from "@hov-router/http-api";
import {
	LeastUsedStrategy,
	RoutingTransitionRecorder,
	restoreAffinityPins,
	SessionAffinityStrategy,
	SessionDrainSoonestStrategy,
	SessionStrategy,
} from "@hov-router/load-balancer";
import { Logger, logFileWriter, setConsoleLogging } from "@hov-router/logger";
import { handleResponsesRequest } from "@hov-router/openai-responses-adapter";
import {
	CODEX_DEFAULT_ENDPOINT,
	CODEX_PING_MODEL,
	type CodexSubscriptionFacts,
	chatGptAccountHashOf,
	consumeCodexResetCredit,
	extractChatGptAccountId,
	extractWeeklyResetTime,
	fetchCodexResetCredits,
	fetchCodexUsageData,
	fetchCodexUsageOnDemand,
	getProvider,
	getRankingUtilizationForProvider,
	isCodexSubscriptionEndpoint,
	resolveCodexEndpoint,
	setProviderModelDefaultOverrides,
	type UsageSnapshotPayload,
	usageCache,
} from "@hov-router/providers";
import {
	canUseInferenceProfileDynamic,
	parseBedrockConfig,
	translateModelName,
} from "@hov-router/providers/bedrock";
import {
	AnthropicDegradedModeCoordinator,
	CacheAffinityOrderer,
	CacheKeepaliveScheduler,
	CohortSealService,
	codexTokenNamesAccount,
	configurePendingRotationPersistence,
	createAnthropicDegradedDetailedEventSink,
	createAnthropicDegradedRuntimeHealth,
	createDurableServerToolReplayWriterAdmission,
	createGuardCorrelationVerifier,
	createPendingRotationStore,
	createServerToolReplayRuntime,
	DegradedModeObservability,
	DegradedOwnerOverlay,
	drainUsageCollector,
	forceCloseCircuit,
	getCodexModels,
	getModelCatalog,
	getOpenAICompatibleModels,
	getUsageCollectorHealth,
	getValidAccessToken,
	handleProxy,
	initCodexModelCatalogRefresh,
	initModelCatalogRefresh,
	initProxy,
	lowestTierCodexModel,
	ModelRouteProfileController,
	markAccountTokensFresh,
	markBackendRetiring,
	type ProxyContext,
	recordCodexUsageSnapshot,
	refreshModelCatalog,
	refreshTokenAfterRejectedRedemption,
	registerAccountRemovalTrackingClearer,
	registerAnthropicLatestModelResolver,
	registerCodexResetRedeemer,
	registerCodexUsageRefresher,
	registerPollingRestarter,
	registerRefreshClearer,
	reservePendingRotationSlots,
	restoreModelRouteBindings,
	restorePendingRotations,
	startExternalCodexScheduler,
	startGlobalTokenHealthChecks,
	startIntegrityScheduler,
	startZaiPeakHoursPause,
	stopGlobalTokenHealthChecks,
	unregisterAccountRemovalTrackingClearer,
	unregisterCodexResetRedeemer,
	unregisterCodexUsageRefresher,
	unregisterPollingRestarter,
	unregisterRefreshClearer,
	upstreamTransportTracker,
} from "@hov-router/proxy";
import { validatePathOrThrow } from "@hov-router/security";
import {
	type Account,
	type FullDiskStatus,
	type LoadBalancingStrategy,
	type RetentionStatus,
	StrategyName,
	type StrategyStore,
} from "@hov-router/types";
import { serve } from "bun";
import {
	BODY_ADMISSION_RESERVATION_MULTIPLIER,
	BodyAdmissionController,
	withBodyAdmission,
} from "./body-admission";
import {
	EventLoopStallMonitor,
	formatEventLoopStallReport,
} from "./event-loop-stall-monitor";
import { exitOnFailedStart } from "./failed-start";
import { createHostCounterReader } from "./host-counters";
import {
	createManagedIngress,
	malformedRequestUrlResponse,
} from "./managed-ingress";
import { warnIfOpenBind } from "./open-bind-warning";
import { LocalResetAdvisories } from "./reset-advisories";
import { ResetObservations } from "./reset-observations";
import {
	describeRetentionSweepStop,
	type RetentionSweepPacer,
	RetentionSweeps,
	scheduleAdaptiveVacuumAfterRetentionCleanup,
} from "./retention-cleanup";
import {
	buildServerRuntimeConfig,
	createModelRouteSessionRegistry,
} from "./runtime-config";
import { SignedResetSource } from "./signed-reset-source";
import {
	createStartReserveKeeper,
	START_RESERVE_ARM_INTERVAL_MS,
	startReserveReleasedMessage,
} from "./start-reserve-keeper";
import {
	installStorageFullBackstop,
	type StorageFullBackstop,
} from "./storage-full-backstop";
import {
	createUsagePollingTrackingClearer,
	isCurrentUsagePollingAccount,
	UsagePollingLifecycle,
	unregisterServerLifecycleCallbacks,
} from "./usage-polling-lifecycle";

/**
 * Build a load-balancing strategy from its enum name. Add new strategies here
 * as additional cases. Falls back to SessionStrategy on unknown values.
 *
 * Exported for tests: this is the single factory both the initial strategy
 * construction and the config-hot-reload path (`config.on("change", ...)`)
 * call, always passing the same process-lifetime `routingTransitions`
 * recorder — that sharing is what keeps /health's transition counters
 * monotonic across a hot reload.
 */
export function buildStrategy(
	name: StrategyName,
	sessionDurationMs: number,
	routingTransitions: RoutingTransitionRecorder,
): LoadBalancingStrategy {
	switch (name) {
		case StrategyName.LeastUsed:
			return new LeastUsedStrategy();
		case StrategyName.SessionAffinity:
			return new SessionAffinityStrategy(
				sessionDurationMs,
				undefined,
				undefined,
				undefined,
				undefined,
				routingTransitions,
			);
		case StrategyName.SessionDrainSoonest:
			return new SessionDrainSoonestStrategy(
				sessionDurationMs,
				"sticky",
				routingTransitions,
			);
		case StrategyName.SessionDrainSoonestStrict:
			return new SessionDrainSoonestStrategy(
				sessionDurationMs,
				"strict",
				routingTransitions,
			);
		default:
			return new SessionStrategy(sessionDurationMs);
	}
}

// Import embedded dashboard assets (will be bundled in compiled binary)
let embeddedDashboard: Record<
	string,
	{ content: string; contentType: string }
> | null = null;
let dashboardManifest: Record<string, string> | null = null;

// Try to load embedded dashboard (will exist in production build)
try {
	const embedded = await import("@hov-router/dashboard-web/dist/embedded");
	embeddedDashboard = embedded.embeddedDashboard;
	dashboardManifest = embedded.dashboardManifest;
} catch {
	// Fallback: try loading from file system (development)
	try {
		const manifestModule = await import(
			"@hov-router/dashboard-web/dist/manifest.json"
		);
		dashboardManifest = manifestModule.default as Record<string, string>;
	} catch {
		console.warn("⚠️  Dashboard assets not found - dashboard will be disabled");
	}
}

// Memory monitoring thresholds
const MEMORY_MONITOR_INTERVAL_MS = 60 * 1000;
const MEMORY_GROWTH_WARN_BYTES = 512 * 1024 * 1024;
const MEMORY_GROWTH_ERROR_BYTES = 1024 * 1024 * 1024;

export function supportsRefreshBackedUsagePolling(
	provider: string | null | undefined,
): boolean {
	return provider === "anthropic" || provider === "xai" || provider === "codex";
}

/**
 * Account-level refresh-backed usage polling gate. Unlike Anthropic and xAI,
 * Codex's free wham/usage endpoint only exists on the ChatGPT subscription
 * backend — accounts pointed at a custom OpenAI-compatible endpoint have no
 * equivalent and must not be polled through this path.
 */
export function accountSupportsRefreshBackedUsagePolling(account: {
	provider: string | null;
	custom_endpoint?: string | null;
}): boolean {
	if (!supportsRefreshBackedUsagePolling(account.provider)) return false;
	if (account.provider !== "codex") return true;
	return (
		!account.custom_endpoint ||
		isCodexSubscriptionEndpoint(resolveCodexEndpoint(account.custom_endpoint))
	);
}

/**
 * Persist a Codex ping's reset timestamp without allowing a stale response to
 * move the account's current reset backwards. The comparison belongs in the
 * UPDATE's WHERE clause so it is evaluated atomically against the row that is
 * being written (a concurrent 429 can therefore win even after this refresh
 * started).
 */
export async function persistForwardOnlyCodexRateLimitReset(
	db: {
		run(sql: string, params?: unknown[]): Promise<void>;
	},
	accountId: string,
	resetTime: number,
): Promise<void> {
	await db.run(
		`UPDATE accounts SET rate_limit_reset = ?, rate_limit_reset_at = ?
		 WHERE id = ?
		   AND (rate_limit_reset IS NULL OR rate_limit_reset < ?)`,
		[resetTime, Date.now(), accountId, resetTime],
	);
}

/**
 * Dashboard and log text for one usage window. A window Codex did not report
 * is unknown, so it reads "unavailable" rather than a fabricated 0%.
 */
export function formatUsageWindowDisplay(
	utilization: number | null | undefined,
): string {
	return utilization == null ? "unavailable" : `${utilization}%`;
}

/** Refresh metadata without consuming inference quota; null requests the ping fallback. */
export async function refreshCodexUsageFromMetadata(
	account: Account,
	accessToken: string,
	dbOps: Pick<DatabaseOperations, "getAccount">,
	db: { run(sql: string, params?: unknown[]): Promise<void> },
	log: Pick<Logger, "info" | "warn"> = new Logger("Server"),
	resetCredits?: Pick<CodexResetCreditObserver, "observeUsageData">,
): Promise<{ success: boolean; message: string } | null> {
	const accountId = account.id;
	let freeResult: Awaited<ReturnType<typeof fetchCodexUsageData>> | null = null;
	try {
		freeResult = await fetchCodexUsageData(accessToken, undefined, accountId);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		log.warn(
			`Codex usage refresh: free usage endpoint failed for ${account.name}, falling back to on-demand ping: ${message}`,
		);
	}

	if (freeResult?.data) {
		// Re-check endpoint eligibility AFTER the network fetch: a
		// custom_endpoint switch while the wham request was in flight
		// must not resurrect a subscription snapshot post-teardown
		// (pro-gate round 3). This narrows the race from the fetch
		// duration to milliseconds; full closure needs per-registration
		// identity (follow-up issue).
		const currentRow = await dbOps.getAccount(accountId);
		if (
			!currentRow ||
			!isCodexSubscriptionEndpoint(
				resolveCodexEndpoint(currentRow.custom_endpoint, currentRow.name),
			)
		) {
			return {
				success: false,
				message: `Account '${account.name}' switched endpoints during the refresh — discarded the subscription usage snapshot`,
			};
		}
		usageCache.set(accountId, freeResult.data);
		if (resetCredits) {
			void resetCredits
				.observeUsageData(
					accountId,
					freeResult.data,
					chatGptAccountHashOf(accessToken),
				)
				.catch((error) => {
					log.warn(
						`Codex usage refresh: reset credit tracking failed for ${account.name}: ${error instanceof Error ? error.message : String(error)}`,
					);
				});
		}

		const windows = [
			freeResult.data.five_hour,
			freeResult.data.seven_day,
		].flatMap((w) => {
			const resetMs = w?.resets_at
				? new Date(w.resets_at).getTime()
				: Number.NaN;
			return Number.isFinite(resetMs)
				? [{ utilization: w?.utilization ?? 0, resetMs }]
				: [];
		});
		const exhausted = windows.filter((w) => w.utilization >= 100);
		// rate_limit_reset is read as "this account is usable again after
		// this time". Persisting the EARLIEST reset while a LATER hard
		// window is exhausted would claim the account is back at the
		// short-window boundary when it is not — so when any window is
		// exhausted, persist the latest exhausted window's reset instead
		// (pro-gate round 2).
		const candidateMs =
			exhausted.length > 0
				? Math.max(...exhausted.map((w) => w.resetMs))
				: windows.length > 0
					? Math.min(...windows.map((w) => w.resetMs))
					: null;
		if (candidateMs !== null) {
			// Preservation decided INSIDE the UPDATE against the current
			// row (pro-gate round 3): while a response-endpoint cooldown
			// is active, an already-later reset — possibly persisted by a
			// concurrent real 429 after our row read — must not be pulled
			// earlier on introspection data alone.
			try {
				await db.run(
					`UPDATE accounts SET rate_limit_reset = ?, rate_limit_reset_at = ?
					 WHERE id = ?
					   AND NOT (
					     rate_limited_until IS NOT NULL AND rate_limited_until > ?
					     AND rate_limit_reset IS NOT NULL AND rate_limit_reset > ?
					   )`,
					[candidateMs, Date.now(), account.id, Date.now(), candidateMs],
				);
			} catch (error) {
				log.warn(
					`Codex usage refresh: failed to update rate_limit_reset for ${account.name}:`,
					error,
				);
			}
		}

		// Legacy windows synthesize zero for absent/malformed utilization. Use
		// source facts for display, retaining the mapper's 5h/7d slot assignment
		// (a lone primary window can be weekly, notably on the free plan).
		const facts = freeResult.data.codex_subscription as
			| CodexSubscriptionFacts
			| undefined;
		const fiveHourOmitted = facts?.omittedLegacyWindows.includes("five_hour");
		const weekly =
			fiveHourOmitted && facts?.primary.presence === "window"
				? facts.primary
				: facts?.secondary;
		const fiveHour =
			!fiveHourOmitted &&
			facts?.primary.presence === "window" &&
			typeof facts.primary.utilization === "number"
				? facts.primary.utilization
				: null;
		const sevenDay =
			!facts?.omittedLegacyWindows.includes("seven_day") &&
			weekly?.presence === "window" &&
			typeof weekly.utilization === "number"
				? weekly.utilization
				: null;
		const fiveHourDisplay = formatUsageWindowDisplay(fiveHour);
		const sevenDayDisplay = formatUsageWindowDisplay(sevenDay);
		// The free endpoint reports quota utilization but knows nothing of
		// live cooldowns on the responses endpoint (429/529 set
		// rate_limited_until via real traffic). The old ping-based path
		// surfaced those implicitly through its own HTTP status — keep
		// that honesty by consulting the account row too.
		const cooldownActive =
			account.rate_limited_until != null &&
			Number(account.rate_limited_until) > Date.now();
		const isRateLimited =
			facts?.allowed === false ||
			facts?.limitReached === true ||
			(fiveHour !== null && fiveHour >= 100) ||
			(sevenDay !== null && sevenDay >= 100) ||
			cooldownActive;
		log.info(
			`Codex usage refreshed (free endpoint) for '${account.name}': 5h=${fiveHourDisplay}, 7d=${sevenDayDisplay}${
				isRateLimited ? " (rate-limited)" : ""
			}`,
		);

		// Mirror the on-demand path's message tone: 429-equivalent
		// exhaustion must not read as an unqualified success. See
		// tombii's PR #219 review note.
		const message = isRateLimited
			? `Usage refreshed for '${account.name}' — account is rate limited (5h: ${fiveHourDisplay}, 7d: ${sevenDayDisplay}).`
			: `Usage refreshed for '${account.name}' (5h: ${fiveHourDisplay}, 7d: ${sevenDayDisplay}).`;

		return { success: true, message };
	}
	return null;
}

/**
 * Routing decision for a request against the dashboard SPA, decoupled from
 * actual file I/O so the "never shadow an API route, the health endpoint,
 * or a proxy request" invariant is unit testable without booting the
 * server.
 *
 * The dashboard SPA + its static assets must be served BEFORE the
 * authentication-gated API router is consulted: the initial browser
 * navigation cannot carry an API key, so exempting dashboard-looking paths
 * inside the shared authenticateRequest() path instead reopened an
 * unauthenticated proxy bypass whenever the dashboard was disabled or its
 * assets were unavailable (upstream providers accept arbitrary paths).
 * Serving here, gated on the dashboard actually being available, means only
 * genuine dashboard content skips auth; every other path (API and proxy)
 * stays authenticated.
 */
export type DashboardRouteDecision =
	| "static-asset"
	| "spa-index"
	| "pass-through";

export function resolveDashboardRoute(
	pathname: string,
	method: string,
	hasManifestEntry: boolean,
): DashboardRouteDecision {
	// Real bundled asset (hashed filename in the manifest): serve regardless
	// of method, matching the original static-asset lookup semantics.
	if (hasManifestEntry) {
		return "static-asset";
	}

	// Client-side routing: only fall back to index.html for safe,
	// body-less navigation methods, and never for a path owned by the API,
	// health endpoint, or proxy. AuthService consumes the same classifier so
	// the dashboard fallback cannot drift from authentication boundaries.
	if (method !== "GET" && method !== "HEAD") return "pass-through";

	return classifyAuthPath(pathname) === null ? "spa-index" : "pass-through";
}

/**
 * Minimal interface satisfied by the `usageCache` singleton in
 * `@hov-router/providers`. Declared locally so the bootstrap helper
 * can be unit-tested with a mock without dragging the full UsageCache
 * class (which is not exported) into the public type surface.
 */
export interface UsageCacheRegistrar {
	startPolling(
		accountId: string,
		tokenProvider: () => Promise<string>,
		provider: string,
		intervalMs: number,
		customEndpoint?: string | null,
		onWindowReset?: (accountId: string) => void,
		onCapacityRestored?: (accountId: string) => void,
		onSnapshot?: (payload: UsageSnapshotPayload) => void,
	): void;
}

/**
 * Register usage polling for a single Minimax account. The Minimax fetcher
 * hits the Token Plan `remains` endpoint with a Bearer API key; no OAuth
 * refresh is required. Mirrors the surrounding nanogpt/zai/kilo pattern:
 * pay-as-you-go, API-key authentication, no window reset callback
 * (Minimax has `requiresSessionTracking: false` in provider-config.ts).
 *
 * Returns true if polling was registered, false if the account is not
 * a Minimax account or has no API key. Extracted from the bootstrap
 * loop so the registration contract is unit-testable.
 *
 * When `logger` is provided AND the account is a Minimax account missing a
 * non-empty API key, emits a `WARN` naming the account. Matches the
 * sibling nanogpt/zai/kilo blocks (Greptile #350 P2): "X account <name> has
 * no API key, skipping usage polling". The account name is the only
 * identifier in the message — never the key value or any part of it.
 */
export function registerMinimaxUsagePolling(
	account: Account,
	usageCache: UsageCacheRegistrar,
	intervalMs: number,
	logger?: Logger,
	onSnapshot?: (payload: UsageSnapshotPayload) => void,
): boolean {
	if (account.provider !== "minimax") return false;
	if (!account.api_key) {
		logger?.warn(
			`Minimax account ${account.name ?? account.id} has no API key, skipping usage polling`,
		);
		return false;
	}
	const apiKeyProvider = async () => account.api_key || "";
	usageCache.startPolling(
		account.id,
		apiKeyProvider,
		account.provider,
		intervalMs,
		undefined,
		undefined,
		undefined,
		onSnapshot,
	);
	return true;
}

/**
 * Run the Minimax usage-polling bootstrap over a list of accounts. This is the
 * shape of the wiring block `startServer()` runs for every Minimax account at
 * startup — filter for provider === "minimax", then delegate each one to
 * {@link registerMinimaxUsagePolling} which decides whether polling should
 * actually start.
 *
 * Returns the account IDs that were registered (i.e. had a usable API key).
 * Returning the registered IDs rather than a bare count lets callers log the
 * affected accounts and gives tests a stable handle to assert against.
 *
 * `logger` is forwarded to {@link registerMinimaxUsagePolling} so per-account
 * "no API key" warnings surface from the unit-testable helper, keeping
 * behavior consistent with the sibling nanogpt/zai/kilo bootstrap blocks.
 *
 * Extracted from the inline bootstrap block so a regression test can exercise
 * the exact wiring path (filter → forEach → registerMinimaxUsagePolling) with
 * a mixed-provider account list. If the inline block in `startServer()` is
 * removed but this helper still exists and is unit-tested in isolation, the
 * startup-time wiring has no test coverage — that is the gap this function
 * exists to close. Keep the bootstrap block in `startServer()` calling this.
 */
export function bootstrapMinimaxUsagePolling(
	accounts: readonly Account[],
	usageCache: UsageCacheRegistrar,
	intervalMs: number,
	logger?: Logger,
	makeOnSnapshot?: (
		account: Account,
	) => (payload: UsageSnapshotPayload) => void,
): string[] {
	const minimaxAccounts = accounts.filter((a) => a.provider === "minimax");
	const registered: string[] = [];
	for (const account of minimaxAccounts) {
		if (
			registerMinimaxUsagePolling(
				account,
				usageCache,
				intervalMs,
				logger,
				makeOnSnapshot?.(account),
			)
		) {
			registered.push(account.id);
		}
	}
	return registered;
}

// Helper function to resolve dashboard assets with fallback
function resolveDashboardAsset(assetPath: string): string | null {
	try {
		return Bun.resolveSync(
			`@hov-router/dashboard-web/dist${assetPath}`,
			dirname(import.meta.path),
		);
	} catch {
		// Fallback to relative path within the repo (development / mono-repo usage)
		try {
			return Bun.resolveSync(
				`../../../packages/dashboard-web/dist${assetPath}`,
				dirname(import.meta.path),
			);
		} catch {
			return null;
		}
	}
}

function serveDashboardFile(
	assetPath: string,
	contentType?: string,
	cacheControl?: string,
): Response {
	const securityHeaders: Record<string, string> = {
		"X-Content-Type-Options": "nosniff",
		"X-Frame-Options": "DENY",
		"X-XSS-Protection": "1; mode=block",
		"Referrer-Policy": "strict-origin-when-cross-origin",
	};

	const isHtml = assetPath.endsWith(".html") || contentType === "text/html";
	if (isHtml) {
		// Strict CSP for React apps: only bundled scripts and styles from same origin
		securityHeaders["Content-Security-Policy"] = [
			"default-src 'self'",
			"script-src 'self'", // Only bundled scripts from same origin (no inline)
			"style-src 'self' 'unsafe-inline'", // CSS-in-JS and Tailwind require inline styles
			"img-src 'self' data:",
			"font-src 'self' data:",
			"connect-src 'self'", // API calls to same origin only
			"frame-ancestors 'none'",
			"base-uri 'self'",
			"form-action 'self'",
		].join("; ");
	}

	// First, try to serve from embedded assets (production)
	if (embeddedDashboard?.[assetPath]) {
		const asset = embeddedDashboard[assetPath];
		const buffer = Buffer.from(asset.content, "base64");
		return new Response(buffer, {
			headers: {
				"Content-Type": contentType || asset.contentType,
				"Cache-Control": cacheControl || CACHE.CACHE_CONTROL_NO_CACHE,
				...securityHeaders,
			},
		});
	}

	// Fallback: try file system (development)
	const fullPath = resolveDashboardAsset(assetPath);
	if (!fullPath) {
		return new Response("Not Found", { status: HTTP_STATUS.NOT_FOUND });
	}

	// Auto-detect content type if not provided
	if (!contentType) {
		if (assetPath.endsWith(".js")) contentType = "application/javascript";
		else if (assetPath.endsWith(".css")) contentType = "text/css";
		else if (assetPath.endsWith(".html")) contentType = "text/html";
		else if (assetPath.endsWith(".json")) contentType = "application/json";
		else if (assetPath.endsWith(".svg")) contentType = "image/svg+xml";
		else contentType = "text/plain";
	}

	return new Response(Bun.file(fullPath), {
		headers: {
			"Content-Type": contentType,
			"Cache-Control": cacheControl || CACHE.CACHE_CONTROL_NO_CACHE,
			...securityHeaders,
		},
	});
}

// Module-level server instance
let serverInstance: ReturnType<typeof serve> | null = null;
// The active server has one independent Bun-process admission budget.
let activeBodyAdmission: BodyAdmissionController | null = null;
let registeredServerId: string | null = null;
let stopRetentionJob: (() => void) | null = null;
let stopOAuthCleanupJob: (() => void) | null = null;
let stopRateLimitCleanupJob: (() => void) | null = null;
let stopDataCleanupJob: (() => void) | null = null;
let stopRetentionSweeps: (() => Promise<void>) | null = null;
let stopWalCheckpointJob: (() => void) | null = null;
let stopIntegritySchedulerJob: (() => void) | null = null;
let stopModelCatalogRefreshJob: (() => void) | null = null;
let stopCodexCatalogRefreshJob: (() => void) | null = null;
let stopDeviceSetupRecoveryJob: (() => Promise<void>) | null = null;
let stopZaiPeakHoursPauseJob: (() => void) | null = null;
let stopStartReserveJob: (() => void) | null = null;
let usagePollingLifecycle: UsagePollingLifecycle<NodeJS.Timeout> | null = null;
let cacheFlightCohortSealService: CohortSealService | null = null;
let cacheKeepaliveScheduler: CacheKeepaliveScheduler | null = null;
let memoryMonitorInterval: Timer | null = null;
let eventLoopStallMonitor: EventLoopStallMonitor | null = null;
let activeModelRouteProfileController: ModelRouteProfileController | null =
	null;

export const DEVICE_SETUP_RECOVERY_INTERVAL_MS = 30_000;

export interface DeviceSetupRecoveryCoordinatorLifecycle {
	tick(): Promise<void>;
	dispose(): void;
	drain(): Promise<void>;
}

export interface DeviceSetupRecoveryLifecycleOptions {
	intervalMs?: number;
	schedule?: (
		callback: () => void | Promise<void>,
		intervalMs: number,
	) => unknown;
	cancel?: (handle: unknown) => void;
	onError?: (error: unknown) => void;
}

/**
 * Own the process-level trigger for durable device setup recovery. The
 * coordinator owns the bounded work performed by each tick; this wrapper
 * guarantees that startup completes one tick before recurring work begins and
 * that interval callbacks never overlap.
 */
export async function startDeviceSetupRecoveryLifecycle(
	coordinator: DeviceSetupRecoveryCoordinatorLifecycle,
	options: DeviceSetupRecoveryLifecycleOptions = {},
): Promise<() => Promise<void>> {
	const intervalMs = options.intervalMs ?? DEVICE_SETUP_RECOVERY_INTERVAL_MS;
	if (!Number.isSafeInteger(intervalMs) || intervalMs < 1) {
		throw new TypeError("intervalMs must be a positive safe integer");
	}
	const schedule =
		options.schedule ??
		((callback: () => void | Promise<void>, delayMs: number): unknown => {
			const handle = setInterval(callback, delayMs);
			handle.unref?.();
			return handle;
		});
	const cancel =
		options.cancel ??
		((handle: unknown) => {
			clearInterval(handle as ReturnType<typeof setInterval>);
		});
	const reportError = (error: unknown) => {
		try {
			options.onError?.(error);
		} catch {
			// Recovery diagnostics must never tear down the scheduler.
		}
	};

	let stopped = false;
	let inFlight: Promise<void> | null = null;
	let intervalHandle: unknown = null;
	let stopPromise: Promise<void> | null = null;
	const runTick = (): Promise<void> => {
		if (stopped) return Promise.resolve();
		if (inFlight) return inFlight;
		let result: Promise<void>;
		try {
			result = coordinator.tick();
		} catch (error) {
			reportError(error);
			return Promise.resolve();
		}
		const running = result
			.catch((error) => {
				reportError(error);
			})
			.finally(() => {
				if (inFlight === running) inFlight = null;
			});
		inFlight = running;
		return running;
	};

	await runTick();
	intervalHandle = schedule(() => runTick(), intervalMs);

	return () => {
		if (stopPromise) return stopPromise;
		stopped = true;
		if (intervalHandle !== null) cancel(intervalHandle);
		coordinator.dispose();
		const currentTick = inFlight;
		stopPromise = (async () => {
			if (currentTick) await currentTick;
			await coordinator.drain();
		})();
		return stopPromise;
	};
}

// SSL/TLS configuration
let tlsEnabled = false;

async function cleanupCacheFlightRecorderRetention(
	config: Config,
	dbOps: DatabaseOperations,
	log: Logger,
): Promise<void> {
	try {
		const retentionHours = config.getCacheFlightRecorderRetentionHours();
		const now = Date.now();
		const retentionMs = retentionHours * 60 * 60 * 1000;
		const expired = await dbOps.expireCacheFlightRecorderTimelines(
			now - retentionMs,
			now + retentionMs,
		);
		await dbOps.expireCacheFlightRecorderTombstones(now);
		if (expired > 0) {
			log.info(
				`Expired ${expired} cache flight recorder timelines (retention=${retentionHours}h)`,
			);
		}
	} catch (err) {
		log.error(`Cache flight recorder retention error: ${err}`);
	}
}

/**
 * Adopt, once, what the combo environment variables used to decide.
 *
 * The switches for combo routing and its session fallback now live in the
 * dashboard and are read from the config file only — an environment variable
 * that could override them would force the UI to draw a control that accepts a
 * click and does nothing. So the old variables are read here, at boot, written
 * into the file, and never consulted again.
 *
 * The same pass covers an install that has combos but never set the variable:
 * it was routing through them, and an upgrade must not stop that in silence.
 *
 * Failure is not fatal: the settings stay at their defaults and the operator
 * can set them in the dashboard, which is the whole point of moving them there.
 */
async function adoptLegacyRoutingSettings(
	config: Config,
	dbOps: DatabaseOperations,
) {
	const log = new Logger("Startup");
	try {
		const combos = await dbOps.listCombos();
		for (const note of config.adoptLegacyRoutingSettings(combos.length > 0)) {
			log.info(note);
		}
	} catch (err) {
		log.warn(
			`Could not adopt the legacy combo settings: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
}

/**
 * Restore the pending rotations only after account lookups exist, but before
 * any proxy context or scheduler can begin credential refresh work.
 */
export async function restorePendingRotationsBeforeRuntimeRefresh(
	dbOps: Pick<DatabaseOperations, "getAccount">,
): Promise<number> {
	return restorePendingRotations(async (accountId) =>
		dbOps.getAccount(accountId),
	);
}

// Startup maintenance (one-shot): cleanup only (compaction available via API endpoint)
async function runStartupMaintenance(
	config: Config,
	dbOps: DatabaseOperations,
) {
	const log = new Logger("StartupMaintenance");
	// Runs the "data-retention-cleanup" interval's own callback via
	// intervalManager.runNow() instead of duplicating its retention logic
	// here. Two independent code paths writing retentionState could race — a
	// startup run that outlives the first hourly tick would overwrite that
	// tick's newer result — because only the periodic registration's
	// isRunning flag guarded against overlap. runNow() shares that exact flag
	// (registered with maxConcurrent: 1), so at most one retention run is
	// ever in flight regardless of whether startup or the interval triggered
	// it, closing the race entirely (Greptile, PR #390). The interval must
	// already be registered before this runs — see the call site.
	const ran = await intervalManager.runNow("data-retention-cleanup");
	if (!ran) {
		log.warn(
			"Skipped startup retention cleanup - periodic run already in progress",
		);
	}
	await cleanupCacheFlightRecorderRetention(config, dbOps, log);
	try {
		// Clean up expired OAuth sessions
		const removedSessions = await dbOps.cleanupExpiredOAuthSessions();
		if (removedSessions > 0) {
			log.info(
				`Startup cleanup removed ${removedSessions} expired OAuth sessions`,
			);
		}
	} catch (err) {
		log.error(`OAuth session cleanup error: ${err}`);
	}
	try {
		// Clear expired rate_limited_until values. Each cleared row is fed to
		// the circuit breaker via recordSuccess — the active-clear path from
		// the circuit-breaker integration design §3. Without this, the breaker
		// would keep an account failed-fast AFTER the upstream recovered
		// (Risk 2, HIGH).
		const now = Date.now();
		const clearedRows = await dbOps.clearExpiredRateLimits(now);
		for (const row of clearedRows) {
			forceCloseCircuit({ provider: row.provider, accountId: row.id }, now);
		}
		if (clearedRows.length > 0) {
			log.info(
				`Cleared ${clearedRows.length} expired rate_limited_until entries`,
			);
		} else {
			log.info("No expired rate_limited_until entries found to clear");
		}
	} catch (err) {
		log.error(`Rate limit cleanup error: ${err}`);
	}
	try {
		// Prune old agent workspaces (not seen in 7 days)
		const { agentRegistry } = await import("@hov-router/agents");
		await agentRegistry.pruneOldWorkspaces();
		log.info("Pruned old agent workspaces");
	} catch (err) {
		log.error(`Agent workspace pruning error: ${err}`);
	}
	// Return a no-op stopper for compatibility
	return () => {};
}

/**
 * Pre-warm Bedrock model and inference profile caches for faster first request
 */
async function prewarmBedrockCache(account: Account, region: string) {
	const logger = new Logger("BedrockCachePrewarm");

	try {
		// Pre-warm model cache
		await translateModelName("claude-opus-4-6", account);

		// Pre-warm inference profile cache
		await canUseInferenceProfileDynamic(
			"claude-opus-4-6",
			"geographic",
			account,
		);

		logger.info(`Successfully pre-warmed Bedrock caches for region ${region}`);
	} catch (error) {
		logger.error(
			`Failed to pre-warm Bedrock caches for region ${region}: ${(error as Error).message}`,
		);
	}
}

/**
 * Get a valid access token for `account`, first reloading its current token
 * state from the database so a concurrent writer (e.g. a fresh
 * reauthentication) is picked up before refreshing.
 *
 * R25 (OAuth control-plane hotfix, U8 pro-gate): earlier revisions of this
 * function temporarily resumed a paused account in the DB before calling
 * getValidAccessToken, then restored the paused state afterward, on the
 * theory that a paused row could block token refresh. Investigation proved
 * that's false: neither getValidAccessToken nor anything it calls
 * (refreshAccessTokenSafe, checkRefreshTokenHealth, every OAuth provider's
 * refreshToken implementation, AccountRepository.updateTokens's raw SQL)
 * reads or gates on `paused` anywhere. The since-removed auto-refresh
 * scheduler's proactive Codex and OpenAI-compatible token refreshers
 * refreshed tokens on paused rows directly, with no resume/restore dance at
 * all, which confirmed the pattern. The temporary
 * resume was therefore structurally unnecessary, and it created a real race:
 * getValidAccessToken can legitimately ROTATE the refresh token as part of a
 * normal, successful refresh (some providers, e.g. Codex, rotate on every
 * refresh), persisted via ctx.asyncWriter possibly before the old restore's
 * `finally` block ran. The restore's guard (matching on the refresh_token
 * captured before the resume) then saw the rotated token as a mismatch and
 * silently skipped re-pausing, leaving a manually- or overage-paused account
 * wrongly active forever. Deleting the resume/restore entirely removes this
 * whole race class instead of patching the guard a second time.
 */
export async function refreshPollingAccessToken(
	account: Account,
	proxyContext: ProxyContext,
): Promise<string> {
	// Reload the current token state from the database first to avoid using
	// stale tokens after re-authentication (or any other writer) updated them
	// since this account object was last touched. An ID match is insufficient:
	// deletion/recreation can reuse the ID while changing the credential owner.
	const currentAccount = await proxyContext.dbOps.getAccount(account.id);
	if (!currentAccount || currentAccount.created_at !== account.created_at) {
		throw new Error(
			`Account ${account.id} generation is no longer current; refusing stale polling refresh`,
		);
	}
	if (currentAccount.requires_reauth) {
		throw new Error(
			`Account ${currentAccount.name} requires re-authentication; skipping polling token refresh`,
		);
	}
	account.access_token = currentAccount.access_token;
	account.refresh_token = currentAccount.refresh_token;
	account.expires_at = currentAccount.expires_at;
	markAccountTokensFresh(account);

	const accessToken = await getValidAccessToken(account, proxyContext);
	// getValidAccessToken can await a provider refresh or join an existing shared
	// refresh. Re-read before returning so generation A cannot hand A or B's
	// credential to a poller after a same-ID replacement became current.
	const refreshedAccount = await proxyContext.dbOps.getAccount(account.id);
	if (!refreshedAccount || refreshedAccount.created_at !== account.created_at) {
		throw new Error(
			`Account ${account.id} generation is no longer current; refusing stale polling refresh`,
		);
	}
	// The caller that started the refresh is mutated by getValidAccessToken. A
	// joiner instead adopts only the persisted token it was handed, after the
	// generation fence above verified the row still belongs to this snapshot.
	if (
		account.access_token !== accessToken &&
		refreshedAccount.access_token === accessToken
	) {
		account.access_token = refreshedAccount.access_token;
		account.refresh_token = refreshedAccount.refresh_token;
		account.expires_at = refreshedAccount.expires_at;
		markAccountTokensFresh(account);
	}
	return accessToken;
}

/**
 * Start recurring usage polling for `account`, refreshing its access token
 * (via refreshPollingAccessToken, above) each cycle. Retries with backoff up
 * to MAX_RETRY_ATTEMPTS on failure; a permanently-failing account simply
 * stops polling rather than crashing the server.
 */
export function startUsagePollingWithRefresh(
	account: Account,
	proxyContext: ProxyContext,
	alertService: Pick<IncidentService, "notifyUsageSnapshot"> | undefined,
	usageWindowLedger: UsageWindowLedger,
	lifecycle: UsagePollingLifecycle<NodeJS.Timeout>,
	startupDelayMs: number = 0,
	intervalMs: number = 90000,
	codexPollFollowUp?: Pick<CodexPollFollowUp, "observeSnapshot">,
	resetObservations?: Pick<ResetObservations, "recordPoll">,
): Promise<void> {
	const logger = new Logger("UsagePolling");
	const MAX_RETRY_ATTEMPTS = 10;
	let retryCount = 0;
	const lease = lifecycle.replace(account.id, account.created_at);

	const isCurrent = async (): Promise<boolean> => {
		if (!lifecycle.isCurrent(lease)) return false;
		const matchesDurableRow = await isCurrentUsagePollingAccount(
			lease,
			(accountId) => proxyContext.dbOps.getAccount(accountId),
		);
		if (!matchesDurableRow) {
			// This callback may belong to an already-replaced registration. Retire
			// only its exact lease and do not call usageCache.stopPolling(), whose
			// account-ID-only API could tear down the replacement's provider loop.
			lifecycle.retireLease(lease);
			return false;
		}
		return lifecycle.isCurrent(lease);
	};

	// Initial polling with token refresh
	const pollWithRefresh = async () => {
		if (!(await isCurrent())) return;
		try {
			// Create a token provider function that gets a fresh token each time.
			// For codex it also re-checks endpoint eligibility from the DB on
			// every cycle: a live custom_endpoint edit must not leave a stale
			// loop polling the subscription backend (pro-gate P1) — the throw
			// fails this fetch and stopPolling ends the loop cleanly.
			const tokenProvider = async () => {
				if (!(await isCurrent())) {
					throw new Error(
						`Usage polling lease retired for account ${account.name}; polling stopped`,
					);
				}
				if (account.provider === "codex") {
					const fresh = await proxyContext.dbOps.getAccount(account.id);
					if (!fresh || fresh.created_at !== account.created_at) {
						// Do not stop by account ID here. This stale provider callback
						// can run after a same-ID replacement has started polling.
						lifecycle.retireLease(lease);
						throw new Error(
							`Codex usage polling lease for ${account.name} is stale; polling stopped`,
						);
					}
					if (!accountSupportsRefreshBackedUsagePolling(fresh)) {
						usageCache.stopPolling(account.id);
						lifecycle.retireLease(lease);
						throw new Error(
							`Codex account ${account.name} no longer targets the subscription backend; usage polling stopped`,
						);
					}
				}
				return refreshPollingAccessToken(account, proxyContext);
			};

			// Start usage polling with the token provider
			usageCache.startPolling(
				account.id,
				tokenProvider,
				account.provider,
				intervalMs,
				undefined, // customEndpoint
				(accountId) => {
					// UsageCache can emit after stopPolling. Re-check this registration's
					// durable lease before a stale event resets a replacement row.
					void (async () => {
						if (accountId !== account.id || !(await isCurrent())) return;
						try {
							await proxyContext.dbOps.resetAccountSession(
								accountId,
								Date.now(),
								lease.createdAt,
							);
						} catch (err) {
							logger.warn(
								`Failed to reset session for account ${accountId} on window reset: ${err}`,
							);
						}
					})();
				},
				(accountId) => {
					void (async () => {
						if (accountId !== account.id || !(await isCurrent())) return;
						try {
							// Usage API shows available capacity (<100%). If rate_limited_until is
							// set in the future (seat-reassignment case), clear it now rather than
							// waiting for the natural expiry timer — the polling loop has confirmed
							// the seat is available again.
							const currentAccount =
								await proxyContext.dbOps.getAccount(accountId);
							if (
								currentAccount?.created_at !== lease.createdAt ||
								!(await isCurrent()) ||
								!currentAccount.rate_limited_until ||
								Number(currentAccount.rate_limited_until) <= Date.now()
							)
								return;
							await proxyContext.dbOps.forceResetAccountRateLimit(
								accountId,
								lease.createdAt,
							);
							logger.info(
								`Cleared stale rate_limited_until for account ${currentAccount.name} (${accountId}): usage polling shows available capacity (seat reassignment or early reset)`,
							);
						} catch (err) {
							logger.warn(
								`Failed to check/clear rate_limited_until for account ${accountId} on capacity restore: ${err}`,
							);
						}
					})();
				},
				(payload) => {
					void (async () => {
						if (payload.accountId !== account.id || !(await isCurrent()))
							return;
						const { accountId, windows } = payload;
						const now = Date.now();
						let saved = false;
						try {
							await proxyContext.dbOps.recordUsageSnapshot(
								accountId,
								windows,
								now,
								lease.createdAt,
							);
							saved = true;
						} catch (err) {
							logger.warn(
								`Failed to record usage snapshot for account ${accountId}: ${err}`,
							);
						}
						if (!(await isCurrent())) return;

						if (resetObservations && payload.provider === "codex") {
							const weekly =
								saved &&
								payload.fetchStartedAt != null &&
								payload.fetchStartedAt <= now &&
								now - payload.fetchStartedAt <= 180_000
									? windows.find(
											(window) =>
												window.windowKey === "seven_day" &&
												window.active &&
												window.resetsAtMs != null,
										)
									: undefined;
							const idle = weekly && !isAnchoredWeeklyWindow(weekly, now);
							const plan =
								payload.data && "plan_type" in payload.data
									? payload.data.plan_type
									: null;
							resetObservations.recordPoll(
								{ accountId, createdAt: lease.createdAt },
								now,
								payload.codexAccountHash ?? null,
								idle ? null : (weekly?.resetsAtMs ?? null),
								typeof plan === "string" ? plan : null,
								idle === true,
							);
						}

						if (codexPollFollowUp && payload.provider === "codex") {
							// Not awaited: a credit list read or a banked reset request
							// must not delay alerts.
							void codexPollFollowUp
								.observeSnapshot(payload, isCurrent)
								.catch((err) => {
									logger.warn(
										`Reset credit tracking failed for account ${accountId}: ${err}`,
									);
								});
						}

						try {
							if (!(await isCurrent())) return;
							await alertService?.notifyUsageSnapshot?.();
						} catch (err) {
							logger.warn(
								`Failed to reconcile pool incidents for account ${accountId}: ${err}`,
							);
						}
						if (!(await isCurrent())) return;

						try {
							await usageWindowLedger.observeSnapshot(
								accountId,
								windows,
								now,
								lease.createdAt,
							);
						} catch (err) {
							logger.warn(
								`Usage window ledger failed for account ${accountId}: ${err}`,
							);
						}
					})();
				},
				(accountId, observedAt) => {
					void (async () => {
						if (accountId !== account.id || !(await isCurrent())) return;
						try {
							const currentAccount =
								await proxyContext.dbOps.getAccount(accountId);
							if (
								currentAccount?.created_at !== lease.createdAt ||
								!(await isCurrent()) ||
								currentAccount.rate_limit_reset == null
							)
								return;
							const cleared = await proxyContext.dbOps.clearStaleRateLimitReset(
								accountId,
								Number(currentAccount.rate_limit_reset),
								observedAt,
								lease.createdAt,
							);
							if (cleared) {
								logger.info(
									`Cleared stale rate_limit_reset for account ${currentAccount.name} (${accountId}): weekly usage window reset`,
								);
							}
						} catch (err) {
							logger.warn(
								`Failed to check/clear stale rate_limit_reset for account ${accountId}: ${err}`,
							);
						}
					})();
				},
			);

			// Reset retry count on success. A retry callback clears only its own
			// lease-owned timer before invoking this function, so it cannot erase
			// a newer account generation's timer.
			retryCount = 0;
		} catch (error) {
			logger.error(
				`Error starting usage polling for account ${account.name}:`,
				{
					error: error instanceof Error ? error.message : String(error),
					stack: error instanceof Error ? error.stack : undefined,
					accountId: account.id,
					provider: account.provider,
					timestamp: new Date().toISOString(),
					hasAccessToken: !!account.access_token,
					hasRefreshToken: !!account.refresh_token,
					expiresAt: account.expires_at
						? new Date(account.expires_at).toISOString()
						: null,
				},
			);

			// Log additional context for common error types
			if (error instanceof Error) {
				if (
					error.message.includes("401") ||
					error.message.includes("Unauthorized")
				) {
					logger.error(
						`Authentication failed for account ${account.name} - check API credentials`,
						{
							accountId: account.id,
							error: error.message,
						},
					);
				} else if (
					error.message.includes("network") ||
					error.message.includes("fetch")
				) {
					logger.error(
						`Network error for account ${account.name} - check connectivity`,
						{
							accountId: account.id,
							error: error.message,
						},
					);
				} else if (error.message.includes("rate limit")) {
					logger.error(
						`Rate limited for account ${account.name} - backing off`,
						{
							accountId: account.id,
							error: error.message,
						},
					);
				}
			}

			// Check if we've exceeded max retry attempts
			if (!(await isCurrent())) return;
			retryCount++;
			if (retryCount >= MAX_RETRY_ATTEMPTS) {
				logger.error(
					`Max retry attempts (${MAX_RETRY_ATTEMPTS}) reached for account ${account.name}. Please check the account configuration and try restarting the server after resolving issues.`,
				);
				return;
			}

			// Don't restore paused state on error - let the user control pause/resume via API
			// Retry with exponential backoff (5 min, 10 min, 20 min, ...)
			const baseDelayMs = 5 * 60 * 1000; // 5 minutes
			const delayMs = Math.min(
				baseDelayMs * 2 ** (retryCount - 1),
				60 * 60 * 1000, // Cap at 1 hour
			);
			logger.info(
				`Scheduling retry ${retryCount}/${MAX_RETRY_ATTEMPTS} for account ${account.name} in ${Math.round(delayMs / 1000 / 60)} minutes`,
			);

			lifecycle.scheduleRetry(lease, delayMs, () => {
				logger.info(
					`Retrying usage polling for account ${account.name} (attempt ${retryCount}/${MAX_RETRY_ATTEMPTS})`,
				);
				void pollWithRefresh();
			});
		}
	};

	// Start the polling (with optional startup delay to stagger multiple accounts).
	// The lifecycle owns the stagger timer too, so account deletion/restart/shutdown
	// retires it before its callback can start work for a replacement row.
	if (startupDelayMs > 0) {
		lifecycle.scheduleStagger(lease, startupDelayMs, () => {
			void pollWithRefresh();
		});
		return Promise.resolve();
	}
	// An immediate start resolves once the poll has registered with the usage
	// cache (or bailed), so a restart caller's refreshNow joins its first fetch
	// instead of finding no registration (#866).
	return pollWithRefresh();
}

// Above this WAL file size, the periodic checkpoint tick log escalates to WARN.
// With the main connection at wal_autocheckpoint=0 (see database-operations.ts)
// this tick is the SOLE WAL reclaimer, so a WAL that stays large means TRUNCATE
// is being starved (a long-lived reader perpetually holding frames) and is
// trending toward disk-fill, which must be visible, not buried at DEBUG. A
// healthy sawtooth resets to ~0 each reader-idle tick.
export const WAL_SIZE_WARN_MIB = 256;

/**
 * Pure formatter for the wal-checkpoint job's per-tick log line. Extracted
 * from the `registerCleanup` callback so the level/threshold logic is unit
 * testable without spinning up the server.
 */
export function formatWalCheckpointLog(
	result: {
		ok: boolean;
		skipped: boolean;
		error?: string;
		durationMs?: number;
	},
	walBytes: number,
	warnThresholdMiB: number = WAL_SIZE_WARN_MIB,
): { level: "warn" | "debug"; message: string } {
	if (!result.ok) {
		return {
			level: "warn",
			message: `WAL checkpoint/optimize error: ${result.error}`,
		};
	}
	// This tick is the sole WAL reclaimer, so surface the WAL size every tick:
	// a WAL trending toward disk-fill (reader-starved TRUNCATE, or repeated
	// skips) escalates to WARN; otherwise DEBUG. Duration surfaces the
	// optimize+checkpoint's writer-slot hold: a bounded ANALYZE (PRAGMA
	// analysis_limit in the worker, see incremental-vacuum-worker.ts) keeps
	// this in the single-digit/low-tens ms range, a spike back into the
	// hundreds/seconds means ANALYZE is scanning unbounded again.
	const walMiB = walBytes / (1024 * 1024);
	const status = result.skipped ? "skipped (DB busy)" : "ran";
	const timing = result.durationMs != null ? ` in ${result.durationMs}ms` : "";
	if (walMiB > warnThresholdMiB) {
		return {
			level: "warn",
			message: `WAL checkpoint ${status}${timing}; WAL ${walMiB.toFixed(1)}MiB exceeds ${warnThresholdMiB}MiB, reclaim may be starved by a long-lived reader`,
		};
	}
	return {
		level: "debug",
		message: `checkpoint/optimize ${status}${timing}; WAL ${walMiB.toFixed(1)}MiB`,
	};
}

// Export for programmatic use
let serverLifecycleOwned = false;
let quiesceHandlerInstalled = false;
// Installed once a start has finished and kept through a signal-driven
// shutdown, which still writes. A programmatic stop takes it off again, so
// a process that outlives its server gets the runtime's own handling back.
let storageFullBackstop: StorageFullBackstop | null = null;
let quiesceKeepalive: ReturnType<typeof setInterval> | undefined;
let retireBackendHeartbeat: (() => Promise<void>) | undefined;
let stopAlertJob: (() => Promise<void>) | undefined;
let stopExternalCodexJob: (() => void) | undefined;
let stopMemberNoticeJob: (() => Promise<void>) | undefined;
let stopResetAdvisories: (() => Promise<void>) | undefined;

export default async function startServer(options?: {
	port?: number;
	withDashboard?: boolean;
	sslKeyPath?: string;
	sslCertPath?: string;
}) {
	// From here on, this process owns a server lifecycle: the module-scope
	// signal handlers below act, and the CLI's own handlers stand down.
	serverLifecycleOwned = true;
	if (!quiesceHandlerInstalled) {
		process.on("SIGUSR2", () => {
			void handleBackendQuiesce();
		});
		quiesceHandlerInstalled = true;
	}
	// Headless serve mode has no TUI to protect: route WARN/ERROR (and any
	// enabled level) to the console so journald/terminal actually see them.
	setConsoleLogging(true);
	// Return existing server if already running
	if (serverInstance) {
		const existingPort = serverInstance.port;
		if (typeof existingPort !== "number") {
			throw new Error("Server instance has no valid port");
		}
		return {
			port: existingPort,
			stop: createServerStopHandle(serverInstance, activeBodyAdmission),
		};
	}

	const {
		port = NETWORK.DEFAULT_PORT,
		withDashboard = true,
		sslKeyPath,
		sslCertPath,
	} = options || {};

	// Enable TLS if both certificate paths are provided
	tlsEnabled = !!(sslKeyPath && sslCertPath);

	// Validate SSL certificate files if TLS is enabled
	let validatedSslKeyPath: string | undefined;
	let validatedSslCertPath: string | undefined;

	if (tlsEnabled && sslKeyPath && sslCertPath) {
		// Validate paths for security (prevent path traversal)
		try {
			validatedSslKeyPath = validatePathOrThrow(sslKeyPath, {
				description: "SSL key file",
			});
			validatedSslCertPath = validatePathOrThrow(sslCertPath, {
				description: "SSL certificate file",
			});
		} catch (error) {
			// Don't expose path details in error messages - log to server only
			console.error("SSL file path validation failed", {
				error: error instanceof Error ? error.message : String(error),
			});
			// biome-ignore lint/nursery/useErrorCause: deliberate redaction; the caught error carries the rejected filesystem path, which must stay out of the thrown error. It is logged above.
			throw new Error(
				"SSL file path validation failed. Check server logs for details.",
			);
		}

		if (!existsSync(validatedSslKeyPath)) {
			// Don't expose paths in error messages
			console.error("SSL key file not found", {
				path: validatedSslKeyPath,
			});
			throw new Error("SSL key file not found. Check server logs for details.");
		}
		if (!existsSync(validatedSslCertPath)) {
			// Don't expose paths in error messages
			console.error("SSL certificate file not found", {
				path: validatedSslCertPath,
			});
			throw new Error(
				"SSL certificate file not found. Check server logs for details.",
			);
		}
	}

	// Initialize DI container
	container.registerInstance(SERVICE_KEYS.Config, new Config());
	container.registerInstance(SERVICE_KEYS.Logger, new Logger("Server"));

	// Initialize payload encryption (no-op if PAYLOAD_ENCRYPTION_KEY is unset).
	// This must run before any database operations that read/write payloads.
	if (
		!(await initPayloadEncryption()) &&
		process.env.PAYLOAD_ENCRYPTION_KEY?.trim()
	) {
		console.error(
			"PAYLOAD_ENCRYPTION_KEY is set but is not 64 hex characters. Fix it (openssl rand -hex 32) or unset it to store payloads in plaintext.",
		);
		process.exit(78);
	}

	// Initialize components
	const config = container.resolve<Config>(SERVICE_KEYS.Config);
	setProviderModelDefaultOverrides(
		filterEnabledProviderModelDefaultOverrides(
			config.getEnabledProviderModelDefaultProviders(),
			config.getProviderModelDefaultOverrides(),
		),
	);
	// The code that renames models lives in core and providers, neither of
	// which may depend on config; mirror the setting there before anything can
	// route. The config POST handler mirrors it again after a write.
	setForceAccountModel(config.getForceAccountModel());
	installOutboundProxy(() => config.getOutboundProxy());
	const outboundProxyUrl = config.getOutboundProxy();
	if (outboundProxyUrl) {
		const { protocol, host } = new URL(outboundProxyUrl);
		new Logger("OutboundProxy").info(
			`Outbound proxy enabled: ${protocol}//${host}`,
		);
	}
	const runtime = config.getRuntime();
	// This process-local controller is separate from the Node guard's
	// encoded-buffer budget: each process admits its own work.
	const bodyAdmission = new BodyAdmissionController({
		budgetBytes: config.getMaxBufferedRequestBodyBytes(),
		queueLimit: config.getMaxBodyAdmissionQueue(),
	});
	activeBodyAdmission = bodyAdmission;
	const memoryMonitor = new MemoryMonitor({
		readJscMemoryUsage: () => ({ heapSize: heapSize(), ...jscMemoryUsage() }),
	});
	// Override port if provided
	if (port !== runtime.port) {
		runtime.port = port;
	}

	// Process-local secret gating the internal-probe marker (cache-keepalive
	// self-loop requests) — see proxy-types.ts isInternalProbe
	// and AuthService#isInternalProbeRequest. Intentionally re-minted every
	// process start (not persisted): these self-loops originate from the same
	// process that mints the secret, so nothing outside this process ever
	// needs to know it across restarts.
	const internalProbeSecret = crypto.randomUUID();
	// Persisted secret shared with the CLI (via the same on-disk config file)
	// so `hov-router --reauthenticate` / `--force-reset-rate-limit` can
	// notify this locally-running server of DB-side changes even when
	// API-key auth is enabled (issue #216). See AuthService#isLocalControlRequest.
	const localControlSecret = config.getLocalControlSecret();

	// Keep provider-committed rotations outside the primary DB: this store must
	// remain writable when the DB outage that caused the token CAS failure is
	// still active, and a full disk is one such outage (#827). One encrypted
	// fixed-size slot per account, overwritten in place, needs no new blocks for
	// a save and avoids cross-account writer races. Files left by the older
	// temp-file-and-rename store are still read at start.
	configurePendingRotationPersistence(
		createPendingRotationStore({
			directory: join(dirname(resolveConfigPath()), "pending-rotations"),
			secret: localControlSecret,
		}),
	);

	// Bare family aliases ("opus") follow the newest active model in the live
	// catalog, else models.dev, else the compiled constants. Registered before
	// anything parses a route profile or otherwise resolves an alias; the
	// resolver reads its sources lazily, so it works before they finish loading.
	registerAnthropicLatestModelResolver();
	// A release with no LIST_PRICE_ERAS entry is valued from models.dev.
	registerListPriceResolver(catalogListPrice);

	DatabaseFactory.initialize(undefined, runtime);
	// A start on a full disk can fail to open the database. The factory then
	// releases the start reserve and opens once more (#827). The callback runs
	// between the release and that second open, so it only takes a note.
	const startReserveUse: { released?: { bytes: number; error: unknown } } = {};
	const dbOps = await DatabaseFactory.getInstanceForServerStart(
		(bytes, error) => {
			startReserveUse.released = { bytes, error };
		},
	);
	if (startReserveUse.released) {
		new Logger("StartReserve").warn(
			startReserveReleasedMessage(
				startReserveUse.released.bytes,
				startReserveUse.released.error,
			),
		);
	}
	retireBackendHeartbeat = () => dbOps.retireInstanceHeartbeat();
	// Started before the rest of startup so a post-start freeze (#606) names
	// how long the main thread was held and which SQL ran meanwhile.
	const stallLog = new Logger("EventLoop");
	eventLoopStallMonitor = new EventLoopStallMonitor({
		drainSql: () => dbOps.drainSqlTimingWindow(),
		sampleHost: createHostCounterReader(),
		report: (report) => stallLog.warn(formatEventLoopStallReport(report)),
	});
	eventLoopStallMonitor.start();
	// Upgrade legacy WAL ownership before any proxy context, polling loop, or
	// scheduler can refresh: every later production caller is generation-bound.
	await restorePendingRotationsBeforeRuntimeRefresh(dbOps);
	// A slot can only be made while there is disk space, so make them now. An
	// account that has one keeps refreshing after the disk fills; one without
	// has its refreshes refused until space returns (#827). Never fatal.
	await reservePendingRotationSlots(() => dbOps.getAllAccounts());

	// Before anything can route: adopt the combo behaviour this install was
	// already running, so upgrading is never a silent routing change.
	await adoptLegacyRoutingSettings(config, dbOps);

	// Route profiles (lanes) are strict operator intent: stored lanes this build
	// cannot parse, or a broken profiles file with no last-good copy, stop
	// startup here, before background jobs or the HTTP listener can make this
	// process look healthy. The database holds them once stored and they are
	// edited live through /api/route-profiles; a set FILE or JSON variable is
	// imported on the first start, then ignored (#971).
	const modelRouteProfileController = await ModelRouteProfileController.start({
		store: dbOps,
	});
	activeModelRouteProfileController = modelRouteProfileController;

	// One-time migration: promote pre-existing DBs from auto_vacuum=NONE to
	// INCREMENTAL. Fresh DBs created since ensureSchema() started issuing
	// `PRAGMA auto_vacuum = INCREMENTAL` are already in mode 2 and this is a
	// fast no-op. Existing DBs upgraded into this build run a full VACUUM
	// here — minutes on a multi-GB file. Done BEFORE the HTTP listener binds
	// so the proxy never sees a stalled writer slot.
	const startupLog = new Logger("Startup");
	try {
		const result = dbOps.bootstrapAutoVacuum();
		if (result.migrated) {
			startupLog.info(
				`One-time auto_vacuum migration: mode ${result.modeBefore} → ${result.modeAfter} ` +
					`in ${result.durationMs}ms. Future free-page reclamation runs incrementally via the ` +
					`hourly worker — no more blocking VACUUM.`,
			);
			if (result.modeAfter !== 2) {
				startupLog.error(
					`auto_vacuum still ${result.modeAfter} after migration VACUUM — ` +
						`incremental reclamation will be a no-op. Investigate disk space and DB integrity.`,
				);
			}
		} else if (result.modeBefore === 1) {
			// Operator set auto_vacuum=FULL on purpose. We don't migrate it to
			// INCREMENTAL silently because FULL reclaims pages on every COMMIT
			// while INCREMENTAL only reclaims when our hourly worker runs —
			// rewriting that policy without notice would surprise the user.
			// Log so it shows up in startup logs and `journalctl`. (Greptile #230)
			startupLog.info(
				`auto_vacuum=FULL (mode 1) detected — left in place. The hourly incremental_vacuum ` +
					`worker is a no-op under FULL mode; pages are reclaimed on every COMMIT. ` +
					`Switch to INCREMENTAL manually if you want the worker-driven cadence.`,
			);
		}
	} catch (err) {
		startupLog.error(
			`Bootstrap auto_vacuum migration failed: ${err instanceof Error ? err.message : String(err)}. ` +
				`Free pages will not be reclaimed until this is resolved. ` +
				`Common causes: disk full (VACUUM needs ~2× DB size free), DB corruption.`,
		);
		throw err;
	}
	// From here on, adapter writes commit on a worker thread and the main
	// connection is query_only (#676). After the bootstrap above, which
	// writes through the raw handle.
	dbOps.startWriterThread();

	// Start periodic integrity scheduler. The startup `PRAGMA integrity_check`
	// is intentionally gone — on multi-GB databases it blocked startup for
	// tens of seconds. The scheduler runs `quick_check` every few hours and
	// a full `integrity_check` + `foreign_key_check` daily (in a worker), and
	// surfaces results via /api/storage and the dashboard.
	stopIntegritySchedulerJob = startIntegrityScheduler(dbOps);

	const db = dbOps.getAdapter();
	const log = container.resolve<Logger>(SERVICE_KEYS.Logger);
	container.registerInstance(SERVICE_KEYS.Database, dbOps);
	const deviceSetupCoordinator = createServerDeviceSetupCoordinator(dbOps);
	stopDeviceSetupRecoveryJob = await startDeviceSetupRecoveryLifecycle(
		deviceSetupCoordinator,
		{
			onError: () => {
				log.error("Device setup recovery tick failed");
			},
		},
	);

	// Initialize async DB writer
	const asyncWriter = new AsyncDbWriter();
	container.registerInstance(SERVICE_KEYS.AsyncWriter, asyncWriter);
	registerDisposable(asyncWriter);

	// Initialize pricing logger
	const pricingLogger = new Logger("Pricing");
	container.registerInstance(SERVICE_KEYS.PricingLogger, pricingLogger);
	setPricingLogger(pricingLogger);

	const alertService = new IncidentService(db, config);
	// Diff each models.dev load against the shipped tables (#774, #1202);
	// stop() unsubscribes. start() runs below once runtime health probes are ready.
	alertService.watchPricingCatalog();
	stopAlertJob = () => alertService.stop();
	registerDisposable({ dispose: () => alertService.stop() });
	const memberNoticeWarning = memberNoticeStartupWarning(config);
	if (memberNoticeWarning) log.warn(memberNoticeWarning);
	// Each pass reads the destination fresh and does nothing while it is off
	// or blocked, so the scheduler always runs.
	const stopMemberNotices = startMemberNoticeScheduler((signal) =>
		runMemberNoticePass({
			dbOps,
			config,
			now: () => Date.now(),
			signal,
			fetch: (url, init) => fetch(url, init),
			onDeliveryFailed: (status) =>
				alertService.handleMemberNoticeDeliveryFailed(status),
			onDelivered: () => alertService.handleMemberNoticeDelivered(),
		}),
	);
	stopMemberNoticeJob = stopMemberNotices;
	registerDisposable({ dispose: stopMemberNotices });

	// Window Value Ledger (issue #252): tracks and prices each account's
	// rolling 'seven_day' usage window. Driven from the same poll callbacks
	// as alertService, immediately after notifyUsageSnapshot, on both the
	// refresh-backed onSnapshot path below and makeSnapshotDispatch's
	// API-key-poller path — a minimax account's 'seven_day' window would
	// otherwise never reach the ledger. Internally resilient: see
	// UsageWindowLedger.observeSnapshot's per-window try/catch.
	const usageWindowLedger = new UsageWindowLedger(dbOps, alertService);
	const externalScanner = new ExternalCodexScanner(
		new ExternalUsageRepository(dbOps.getAdapter()),
		(affected) => usageWindowLedger.reaggregateClosedWindows(affected),
	);
	const externalSources = () => ({
		homes: config.getExternalCodexHomes(),
		cloudRoots: config.getExternalCodexCloudRoots(),
		invalidCloudRoots: config.getInvalidExternalCodexCloudRoots(),
	});
	const EXTERNAL_CODEX_FULL_SCAN_INTERVAL_MS = 60 * 60_000;
	let lastFullExternalCodexScanAt = 0;
	let lastFullExternalCodexSourcesKey = "";
	const stopExternalScanner = startExternalCodexScheduler(
		() => {
			const sources = externalSources();
			return (
				sources.homes.length > 0 ||
				sources.cloudRoots.length > 0 ||
				sources.invalidCloudRoots.length > 0
			);
		},
		async () => {
			const sources = externalSources();
			const nowMs = Date.now();
			const sourcesKey = JSON.stringify([sources.homes, sources.cloudRoots]);
			const isFullScan =
				lastFullExternalCodexScanAt === 0 ||
				sourcesKey !== lastFullExternalCodexSourcesKey ||
				nowMs - lastFullExternalCodexScanAt >=
					EXTERNAL_CODEX_FULL_SCAN_INTERVAL_MS;
			const summary = await externalScanner.scan(
				sources,
				await dbOps.getAllAccounts(),
				{ mode: isFullScan ? "full" : "recent", nowMs },
			);
			if (isFullScan) {
				lastFullExternalCodexScanAt = nowMs;
				lastFullExternalCodexSourcesKey = sourcesKey;
			}
			return summary;
		},
	);
	stopExternalCodexJob = stopExternalScanner;
	registerDisposable({ dispose: stopExternalScanner });

	// Re-price closed windows stamped with an older VALUE_PRICING_VERSION. Done
	// here, at construction, because the ledger has no init lifecycle and this
	// runs exactly once per process. Its second pass follows the pricing
	// catalogue's first load. Not awaited so startup isn't blocked; the
	// ledger's own guards make it safe against concurrent poll writes.
	usageWindowLedger.revalueAtStartup().catch((err) => {
		log.warn(`Usage window re-valuation failed: ${err}`);
	});

	// Fill limit points and counter resets for closed windows that predate the
	// columns and are still covered by retained snapshots. Same shape as above.
	usageWindowLedger.measureClosedWindowLimitCycles().catch((err) => {
		log.warn(`Usage window limit-cycle measurement failed: ${err}`);
	});

	// Shared successful-poll snapshot dispatch for the API-key pollers
	// (nanogpt/zai/kilo/minimax): history persistence + pool incident
	// reconciliation + window value ledger.
	const makeSnapshotDispatch =
		(_accountName: string) => (payload: UsageSnapshotPayload) => {
			const { accountId, windows } = payload;
			const now = Date.now();
			dbOps
				.recordUsageSnapshot(accountId, windows, now)
				.catch((err) =>
					log.warn(
						`Failed to record usage snapshot for account ${accountId}: ${err}`,
					),
				);
			alertService
				.notifyUsageSnapshot()
				.catch((err) =>
					log.warn(
						`Failed to reconcile pool incidents for account ${accountId}: ${err}`,
					),
				);
			// Window Value Ledger (issue #252). API-key pollers (nanogpt/zai/kilo/
			// minimax) can report a 'seven_day' window same as refresh-backed
			// accounts — must be wired here too, or that account class's window
			// value is silently never ledgered.
			usageWindowLedger
				.observeSnapshot(accountId, windows, now)
				.catch((err) =>
					log.warn(
						`Usage window ledger failed for account ${accountId}: ${err}`,
					),
				);
		};

	// Strategy is constructed below after RuntimeConfig is built. The router
	// accepts a getter so it can read the live (post-hot-reload) instance.
	let currentStrategy: LoadBalancingStrategy | null = null;
	const routingTransitions = new RoutingTransitionRecorder();

	// The model catalog needs a ProxyContext (account credentials, provider)
	// that is only constructed later in this function. The router is built
	// eagerly, so route through a mutable reference assigned once the
	// ProxyContext exists — mirrors the getStrategy() lazy-getter pattern above.
	let modelCatalogProxyContext: ProxyContext | null = null;
	const serverToolReplayWriterAdmission =
		createDurableServerToolReplayWriterAdmission(
			dbOps.getServerToolReplayIssuanceRepository(),
		);
	const serverToolReplay = await createServerToolReplayRuntime(
		loadServerToolReplayKeys(),
		{ writerAdmission: serverToolReplayWriterAdmission.writerAdmission },
	);
	const anthropicDegradedConfig = config.getAnthropicDegradedModeConfig();
	const anthropicDegradedMode = new AnthropicDegradedModeCoordinator({
		config: anthropicDegradedConfig,
	});
	const degradedOwnerOverlay = new DegradedOwnerOverlay({
		evidenceWindowMs: anthropicDegradedMode.config.evidenceWindowMs,
	});
	const degradedOwnerShadowOverlay = new DegradedOwnerOverlay({
		evidenceWindowMs: anthropicDegradedMode.config.evidenceWindowMs,
	});
	const anthropicDegradedObservability = new DegradedModeObservability({
		mode: anthropicDegradedConfig.mode,
		largeRequestTokenThreshold:
			anthropicDegradedConfig.largeRequestTokenThreshold,
		largeRequestByteThreshold:
			anthropicDegradedConfig.largeRequestByteThreshold,
		detailedEventsEnabled: config.getAnthropicDegradedDiagnosticsEnabled(),
		sink: createAnthropicDegradedDetailedEventSink(process.stdout),
	});

	// Minimal retention-job telemetry (#384): the periodic data-retention
	// cleanup below silently swallowed failures into a log line with no way
	// to tell "retention healthy" from "retention dead for weeks" apart from
	// tailing logs. Declared here (mirrors the currentStrategy /
	// modelCatalogProxyContext mutable-ref pattern above) so the router,
	// constructed eagerly below, can read it via a getter; the cleanup
	// callback mutates it in place once defined further down.
	const retentionState: RetentionStatus = {
		lastSuccessAt: null,
		lastError: null,
		lastErrorAt: null,
	};
	const getRetentionStatus = (): RetentionStatus => ({ ...retentionState });

	// What the router is doing without on a full disk (#827). A start that
	// spent the reserve knows it is gone; otherwise the first check says.
	const startReserveState: { armed: boolean | null } = {
		armed: startReserveUse.released ? false : null,
	};
	const getFullDiskStatus = (): FullDiskStatus => ({
		logFile: logFileWriter?.status() ?? null,
		startReserveArmed: startReserveState.armed,
		// Null, not zero, until the handlers are on: nothing is counting.
		uncaughtErrors: storageFullBackstop?.status() ?? null,
	});

	alertService.setProbes({
		getIntegrityStatus: () => dbOps.getIntegrityStatus(),
		getFullDiskStatus,
		getAsyncWriterHealth: () => asyncWriter.getHealth(),
		getUsageWorkerHealth: () => getUsageCollectorHealth(),
		getUpstreamTransportHealth: () => upstreamTransportTracker.snapshot(),
		getRetentionStatus,
		getRoutingReviewItems: () => collectRoutingReviewItems(dbOps),
	});
	alertService.start();

	// apiRouter itself is constructed further below (after the
	// data-retention-cleanup job is registered) so its getRetentionStatus and
	// getAnthropicDegradedHealth getters, plus the AuthService/cleanup jobs
	// that follow, can all share one internalProbeSecret/localControlSecret
	// declaration instead of duplicating router construction here.

	// Registered here (before runStartupMaintenance() below) so intervalManager
	// has "data-retention-cleanup" on record and runNow() can find it — startup
	// maintenance triggers the very same callback via runNow() instead of
	// duplicating this logic, so both the boot-time run and the hourly tick
	// share one isRunning guard (maxConcurrent: 1) and can never race on
	// retentionState (Greptile, PR #390).
	//
	// Each sweep pauses between batches, stops at its time budget (the next
	// hourly sweep continues the backlog) and ends early when the backend is
	// quiesced or shut down (#613). A budget stop still counts as a success.
	const retentionSweeps = new RetentionSweeps();
	stopRetentionSweeps = () => retentionSweeps.stop();
	const runDataRetentionSweep = async (pacer: RetentionSweepPacer) => {
		const startTime = Date.now();
		try {
			const payloadDays = config.getDataRetentionDays();
			const requestDays = config.getRequestRetentionDays();
			const cleanupResult = await dbOps.cleanupOldRequests(
				payloadDays * TIME_CONSTANTS.DAY,
				requestDays * TIME_CONSTANTS.DAY,
				pacer,
			);
			// Reclaim freed pages adaptively after any retention deletion. This is
			// intentionally fire-and-forget: every worker call is bounded and
			// off-thread, so the cleanup callback never holds the main writer slot.
			// A sweep stopped for shutdown starts no worker the close would race.
			if (pacer.stoppedBy !== "stopped") {
				scheduleAdaptiveVacuumAfterRetentionCleanup(
					cleanupResult,
					dbOps,
					log,
					Date.now() - startTime,
				);
			}
			const usageHistoryDays = config.getUsageHistoryRetentionDays();
			const removedSnapshots = await dbOps.pruneUsageSnapshots(
				Date.now() - usageHistoryDays * TIME_CONSTANTS.DAY,
				pacer,
			);
			if (removedSnapshots > 0) {
				log.info(`Pruned ${removedSnapshots} old usage snapshots`);
			}
			retentionState.lastSuccessAt = Date.now();
			retentionState.lastError = null;
			retentionState.lastErrorAt = null;
		} catch (err) {
			log.error(`Periodic data retention cleanup error: ${err}`);
			retentionState.lastError =
				err instanceof Error ? err.message : String(err);
			retentionState.lastErrorAt = Date.now();
		}
	};
	const dataRetentionCleanup = () =>
		retentionSweeps.run(async (pacer) => {
			await runDataRetentionSweep(pacer);
			// A budget stop every hour means retention is not keeping up, so it
			// is a warning; a shutdown stop is expected.
			const stop = describeRetentionSweepStop(pacer);
			if (stop && pacer.stoppedBy === "budget") log.warn(stop);
			else if (stop) log.info(stop);
			if (pacer.stoppedBy !== "stopped") {
				await cleanupCacheFlightRecorderRetention(config, dbOps, log);
			}
		});

	// Periodic data retention cleanup every 1 hour (reduced from 6 hours for more aggressive cleanup).
	// Registered with immediate: false (default) — runStartupMaintenance()
	// below fires the first run via intervalManager.runNow() instead, so we
	// don't double-run at boot.
	const unregisterDataCleanup = registerCleanup({
		id: "data-retention-cleanup",
		callback: dataRetentionCleanup,
		minutes: 60, // every 1 hour
		// A batched cleanup can run long on a large backlog (#384) — long enough
		// to still be in flight when the next hourly tick fires, or when
		// runStartupMaintenance's runNow() call races a tick. Without this,
		// IntervalManager would allow overlapping runs, and the two completing
		// out of order could overwrite retentionState with a stale result (e.g.
		// an older failure clobbering a newer success in /health).
		maxConcurrent: 1,
		description: "Periodic data retention cleanup and incremental vacuum",
	});
	stopDataCleanupJob = unregisterDataCleanup;

	const advisoryConfig = config.getResetAdvisoriesSource();
	let resetObservations: ResetObservations | undefined;
	let advisories: LocalResetAdvisories | undefined;
	if (advisoryConfig) {
		try {
			if (advisoryConfig === "invalid") throw new Error("Invalid source");
			const source =
				"file" in advisoryConfig
					? advisoryConfig.file
					: new SignedResetSource(advisoryConfig);
			resetObservations = new ResetObservations(dbOps);
			const reader = new LocalResetAdvisories(
				source,
				dirname(resolveConfigPath()),
				Date.now,
				resetObservations,
			);
			advisories = reader;
			void reader.start();
			stopResetAdvisories = () => reader.stop();
			registerDisposable({ dispose: stopResetAdvisories });
		} catch {
			log.warn(
				"Reset announcements unavailable: configure a file or an HTTPS URL with a pinned Ed25519 key, not both.",
			);
		}
	}

	const getResetAdvisories = advisoryConfig
		? () =>
				advisories?.snapshot() ?? {
					status: "unavailable" as const,
					advisories: [] as [],
				}
		: undefined;
	const apiRouter = new APIRouter(
		{
			getResetAdvisories,
			db,
			config,
			dbOps,
			alertService,
			modelCatalog: {
				codexModels: async (accountId: string) => {
					if (!modelCatalogProxyContext) return null;
					return getCodexModels(accountId, modelCatalogProxyContext);
				},
				get: () => getModelCatalog(),
				openaiCompatibleModels: async (accountId: string) => {
					if (!modelCatalogProxyContext) return null;
					return getOpenAICompatibleModels(accountId, modelCatalogProxyContext);
				},
				refresh: async () => {
					if (!modelCatalogProxyContext) {
						return {
							success: false,
							error: "Model catalog is not initialized yet",
						};
					}
					const result = await refreshModelCatalog(modelCatalogProxyContext, {
						trigger: "manual",
					});
					return { success: result.success, error: result.error };
				},
			},
			runtime: {
				port,
				tlsEnabled,
			},
			getAsyncWriterHealth: () => asyncWriter.getHealth(),
			getUsageWorkerHealth: () => getUsageCollectorHealth(),
			getIntegrityStatus: () => dbOps.getIntegrityStatus(),
			getAnthropicDegradedHealth: () =>
				createAnthropicDegradedRuntimeHealth({
					coordinator: anthropicDegradedMode,
					observability: anthropicDegradedObservability,
					ownerOverlay: degradedOwnerOverlay,
					shadowOwnerOverlay: degradedOwnerShadowOverlay,
				}),
			getUpstreamTransportHealth: () => upstreamTransportTracker.snapshot(),
			getRetentionStatus,
			getFullDiskStatus,
			getHandoff: () =>
				quiesceHandlerInstalled
					? { protocol: "quiesce-v1", pid: process.pid }
					: undefined,
			getBodyAdmissionHealth: () => bodyAdmission.snapshot(),
			getMemorySnapshot: () => {
				const admission = bodyAdmission.snapshot();
				return memoryMonitor.snapshot({
					bodyAdmission: {
						activeLeases: admission.activeLeases,
						reservedBytes: admission.reservedBytes,
						queuedRequests: admission.queuedRequests,
					},
					maintenance: dbOps.getMaintenanceStatus(),
					writer: asyncWriter.getHealth(),
					trackedStreams: inflightStreams.size,
					pendingRequests: serverInstance?.pendingRequests ?? 0,
				});
			},
			getStrategy: () => currentStrategy,
			internalProbeSecret,
			localControlSecret,
			modelRouteProfileController,
		},
		{
			deviceSetupCoordinator,
			dashboardIdentityVerifier: createTailscaleDashboardVerifier(
				readGuardCorrelationSecret(),
			),
			forwardedHost: createForwardedHostReader(
				createGuardCorrelationVerifier(readGuardCorrelationSecret()),
			),
		},
	);

	// Run startup maintenance once (cleanup only) - fire and forget
	runStartupMaintenance(config, dbOps).catch((err) => {
		log.error("Startup maintenance failed:", err);
	});
	stopRetentionJob = () => {}; // No-op stopper

	// Keep the start reserve whole, so the next start on a full disk has
	// blocks to give back when it cannot open the database (#827).
	const startReserveDbPath = dbOps.getResolvedDbPath();
	if (startReserveDbPath && startReserveDbPath !== ":memory:") {
		stopStartReserveJob = intervalManager.register({
			id: "start-reserve",
			callback: createStartReserveKeeper({
				dbPath: startReserveDbPath,
				log: new Logger("StartReserve"),
				onChecked: (armed) => {
					startReserveState.armed = armed;
				},
			}),
			intervalMs: START_RESERVE_ARM_INTERVAL_MS,
			immediate: startReserveUse.released === undefined,
			maxConcurrent: 1,
			description: "Start reserve check",
		});
	}

	// Set up periodic OAuth session cleanup (every hour)
	const unregisterOAuthCleanup = registerCleanup({
		id: "oauth-session-cleanup",
		callback: async () => {
			try {
				const removedSessions = await dbOps.cleanupExpiredOAuthSessions();
				if (removedSessions > 0) {
					log.debug(`Cleaned up ${removedSessions} expired OAuth sessions`);
				}
			} catch (err) {
				log.error(`OAuth session cleanup error: ${err}`);
			}
		},
		minutes: 60,
		description: "OAuth session cleanup",
	});

	stopOAuthCleanupJob = unregisterOAuthCleanup;

	// Set up periodic rate limit cleanup (every hour)
	const unregisterRateLimitCleanup = registerCleanup({
		id: "rate-limit-cleanup",
		callback: async () => {
			try {
				const now = Date.now();
				const clearedRows = await dbOps.clearExpiredRateLimits(now);
				for (const row of clearedRows) {
					forceCloseCircuit({ provider: row.provider, accountId: row.id }, now);
				}
				if (clearedRows.length > 0) {
					log.debug(
						`Cleared ${clearedRows.length} expired rate_limited_until entries`,
					);
				}
			} catch (err) {
				log.error(`Rate limit cleanup error: ${err}`);
			}
		},
		minutes: 60,
		description: "Rate limit cleanup",
	});

	stopRateLimitCleanupJob = unregisterRateLimitCleanup;

	// Periodic WAL checkpoint every 60s to keep the WAL bounded. Runs PRAGMA
	// optimize + PRAGMA wal_checkpoint(TRUNCATE) in a worker thread. This is the
	// ONLY WAL reclaimer (the main connection has wal_autocheckpoint=0 so it never
	// checkpoints synchronously on the request hot path). 60s (down from 5min)
	// gives TRUNCATE many more chances to land in a reader-idle gap and zero the
	// WAL; busy_timeout=0 means a tick that overlaps a reader just skips, never
	// blocks. The old synchronous dbOps.optimize() parked the main thread in
	// SQLite's busy handler for up to busy_timeout (10s) whenever the hourly
	// vacuum worker held the write lock, freezing the event loop.
	const unregisterWalCheckpoint = registerCleanup({
		id: "wal-checkpoint",
		callback: async () => {
			try {
				const result = await dbOps.optimizeAsync();
				const walBytes = result.ok ? await dbOps.getWalSizeBytes() : 0;
				const { level, message } = formatWalCheckpointLog(result, walBytes);
				log[level](message);
			} catch (err) {
				log.error(`WAL checkpoint error: ${err}`);
			}
		},
		maxConcurrent: 1,
		minutes: 1,
		description: "WAL checkpoint to prevent unbounded WAL file growth",
	});
	stopWalCheckpointJob = unregisterWalCheckpoint;

	// Initialize load balancing strategy (will be created after runtime config)

	// Get the provider
	const provider = getProvider("anthropic");
	if (!provider) {
		throw new Error("Anthropic provider not available");
	}

	// Create runtime config
	const runtimeConfig: RuntimeConfig = buildServerRuntimeConfig(config, port);
	const modelRouteSessionRegistry = createModelRouteSessionRegistry(
		modelRouteProfileController.getProfiles(),
		runtimeConfig.sessionDurationMs,
	);
	// Every later edit, here or through another backend, swaps the registry's lanes.
	modelRouteProfileController.attachRegistry(modelRouteSessionRegistry);
	modelRouteProfileController.startRevisionWatch();
	const modelRouteProfilesStatus = modelRouteProfileController.getStatus();
	if (modelRouteProfilesStatus.source !== "none") {
		log.info(
			`Model route profiles configured: ${modelRouteProfilesStatus.count} (source ${modelRouteProfilesStatus.source}, status ${modelRouteProfilesStatus.status}${modelRouteProfilesStatus.revision !== undefined ? `, revision ${modelRouteProfilesStatus.revision}` : ""}${modelRouteProfilesStatus.sha256 ? `, sha256 ${modelRouteProfilesStatus.sha256}` : ""})`,
		);
	}

	// Now create the strategy with runtime config
	const strategy = buildStrategy(
		config.getStrategy(),
		runtimeConfig.sessionDurationMs,
		routingTransitions,
	);
	log.info(`Load-balancing strategy: ${config.getStrategy()}`);

	const strategyStore: StrategyStore = Object.assign(dbOps, {
		getAccountUtilization(accountId: string, provider: string): number | null {
			const data = usageCache.get(accountId);
			if (!data) return null;
			// Ranking, not gating: this feeds SessionStrategy's water-filling sort
			// across same-priority accounts, where a spent extra_usage pool is a
			// legitimate reason to prefer another account.
			return getRankingUtilizationForProvider(data, provider);
		},
		getAccountWeeklyReset(accountId: string, provider: string): number | null {
			const data = usageCache.get(accountId);
			if (!data) return null;
			const reset = extractWeeklyResetTime(data, provider);
			return reset !== null && reset > Date.now() ? reset : null;
		},
	});

	strategy.initialize?.(strategyStore);
	void restoreAffinityPins({ strategy, reader: dbOps, now: Date.now });
	currentStrategy = strategy;

	await initProxy(() => config.getStorePayloads());
	// Picker sessions bound by the replaced process keep their route: requests
	// wait on the registry's restore gate, bounded by its budget. Boot only; the
	// registry is never rebuilt on config change. Both restores read the same
	// slices of history and take turns on the serial bulk reader, so this one
	// finds the pages the affinity restore has just read.
	void restoreModelRouteBindings({
		registry: modelRouteSessionRegistry,
		reader: dbOps,
		now: Date.now,
	});

	// Proxy context
	const guardCorrelationVerifier = createGuardCorrelationVerifier(
		readGuardCorrelationSecret(),
	);
	cacheFlightCohortSealService?.dispose();
	cacheFlightCohortSealService = new CohortSealService({ config });
	const proxyContext: ProxyContext = {
		strategy,
		cacheAffinityOrderer: new CacheAffinityOrderer(
			runtimeConfig.sessionDurationMs,
		),
		cacheFlightCohortSeal: cacheFlightCohortSealService,
		anthropicDegradedMode,
		anthropicDegradedObservability,
		degradedOwnerOverlay,
		degradedOwnerShadowOverlay,
		serverToolReplay,
		dbOps,
		runtime: runtimeConfig,
		config,
		implicitFallbackPolicy: config.getImplicitFallbackPolicyConfig(),
		provider,
		refreshInFlight: new Map(),
		asyncWriter,
		internalProbeSecret,
		guardCorrelationVerifier,
		modelRouteSessionRegistry,
	};
	modelCatalogProxyContext = proxyContext;

	const codexResetCredits = new CodexResetCreditObserver(
		dbOps,
		async (accountId) => {
			const account = await dbOps.getAccount(accountId);
			if (account?.provider !== "codex") {
				throw new Error("not a Codex account");
			}
			if (
				!isCodexSubscriptionEndpoint(
					resolveCodexEndpoint(account.custom_endpoint, account.name),
				)
			) {
				throw new Error("Codex account uses a custom endpoint");
			}
			const accessToken = await getValidAccessToken(account, proxyContext);
			return fetchCodexResetCredits(accessToken);
		},
		Date.now,
		// The stored token names the ChatGPT account without a network call, so
		// a reauthentication to another account is caught on the next poll.
		async (accountId) => {
			const account = await dbOps.getAccount(accountId);
			return account?.access_token
				? extractChatGptAccountId(account.access_token)
				: null;
		},
	);
	// After each Codex poll: reset tracking, then automatic use of a banked
	// reset on accounts whose switch is on (#1114).
	const codexPollFollowUp = createCodexPollFollowUp(
		dbOps,
		codexResetCredits,
		getResetAdvisories,
	);

	// This concrete owner is captured by account-removal callbacks below. Do not
	// read the module-level variable from those callbacks: a later server start
	// must never make an old callback retire the new server's timers.
	const pollingLifecycle = new UsagePollingLifecycle<NodeJS.Timeout>({
		schedule: (callback, delayMs) => setTimeout(callback, delayMs),
		cancel: (timer) => clearTimeout(timer),
	});
	usagePollingLifecycle = pollingLifecycle;

	// Register this server's refresh clearing capability
	const serverId = `server-${runtime.port}`;
	// Track at module scope so handleGracefulShutdown can unregister cleanly.
	registeredServerId = serverId;
	registerRefreshClearer(serverId, (accountId: string) => {
		// Clear refresh cache for this account in this server's context
		proxyContext.refreshInFlight.delete(accountId);
		log.info(`Cleared refresh cache for account ${accountId} on ${serverId}`);
	});

	// Register this server's usage polling restart capability
	registerPollingRestarter(serverId, async (accountId: string) => {
		// Retire before stopping the provider loop: an old retry/stagger callback
		// must not observe this restart and mutate its replacement's timer state.
		pollingLifecycle.retire(accountId);
		usageCache.stopPolling(accountId);
		const account = await dbOps.getAccount(accountId);
		if (!account) {
			log.warn(
				`Cannot restart usage polling: account ${accountId} not found on ${serverId}`,
			);
			return false;
		}
		if (!accountSupportsRefreshBackedUsagePolling(account)) {
			// Stop any loop started under an earlier, eligible configuration
			// (e.g. a codex account whose custom_endpoint changed) — restart
			// requests are the hook endpoint updates use to enforce the gate.
			usageCache.stopPolling(accountId);
			log.warn(
				`Cannot restart usage polling: account ${account.name} does not support refresh-backed usage polling`,
			);
			return false;
		}
		if (!account.access_token && !account.refresh_token) {
			log.warn(
				`Cannot restart usage polling: account ${account.name} has no tokens`,
			);
			return false;
		}
		log.info(
			`Restarting usage polling for account ${account.name} on ${serverId}`,
		);
		usageCache.stopPolling(accountId);
		await startUsagePollingWithRefresh(
			account,
			proxyContext,
			alertService,
			usageWindowLedger,
			pollingLifecycle,
			0,
			config.getUsagePollIntervalMs(),
			codexPollFollowUp,
			resetObservations,
		);
		return true;
	});

	// Register this server's banked-reset redeemer. It takes its token through
	// the proxy context, which refreshes one near expiry, and sends nothing
	// when that fails rather than falling back to the stored token. A 401 from
	// OpenAI refreshes the token so the next attempt sends a new one. Anything
	// that stops it before the consume call reports `sent: false`, so the
	// caller knows nothing reached OpenAI. The token must still name the
	// ChatGPT account the request was confirmed for; a re-login to another
	// account sends nothing.
	registerCodexResetRedeemer(
		serverId,
		async (accountId, request, expectedChatGptAccountHash) => {
			const account = await dbOps.getAccount(accountId);
			if (!account) return { sent: false, reason: "account_not_found" };
			if (account.provider !== "codex") {
				return { sent: false, reason: "not_codex" };
			}
			if (
				!isCodexSubscriptionEndpoint(
					resolveCodexEndpoint(account.custom_endpoint, account.name),
				)
			) {
				return { sent: false, reason: "custom_endpoint" };
			}
			let accessToken: string;
			try {
				accessToken = await getValidAccessToken(account, proxyContext);
			} catch {
				log.warn(
					`Reset redemption: no valid access token for account ${account.name}; nothing was sent`,
				);
				return { sent: false, reason: "token_unavailable" };
			}
			if (!codexTokenNamesAccount(accessToken, expectedChatGptAccountHash)) {
				log.warn(
					`Reset redemption: account ${account.name} now signs in to a different ChatGPT account than the request was confirmed for; nothing was sent`,
				);
				return { sent: false, reason: "account_changed" };
			}
			const result = await consumeCodexResetCredit(accessToken, request);
			if (result.kind === "http" && result.status === 401) {
				await refreshTokenAfterRejectedRedemption(account, proxyContext);
			}
			return { sent: true, result };
		},
	);

	// Register this server's codex usage refresher. Subscription-backend
	// accounts try the free wham/usage introspection endpoint first (see
	// fetchCodexUsageData) — no quota consumed. If that yields no data, or
	// for accounts on a custom OpenAI-compatible endpoint (which has no
	// wham/usage equivalent), fall back to the quota-consuming on-demand ping
	// that parses x-codex-* headers off a tiny upstream request.
	registerCodexUsageRefresher(serverId, async (accountId: string) => {
		const account = await dbOps.getAccount(accountId);
		if (!account) {
			return {
				success: false,
				message: `Account ${accountId} not found`,
			};
		}
		if (account.provider !== "codex") {
			return {
				success: false,
				message: `Account '${account.name}' is not a Codex account`,
			};
		}
		if (!account.access_token && !account.refresh_token) {
			return {
				success: false,
				message: `Account '${account.name}' has no tokens — please re-authenticate`,
			};
		}

		let accessToken: string;
		try {
			accessToken = await getValidAccessToken(account, proxyContext);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			log.warn(
				`Codex usage refresh: failed to get access token for ${account.name}: ${message}`,
			);
			return {
				success: false,
				message: `Could not refresh access token for '${account.name}': ${message}`,
			};
		}

		const resolvedEndpoint = resolveCodexEndpoint(
			account.custom_endpoint,
			account.name,
		);
		if (isCodexSubscriptionEndpoint(resolvedEndpoint)) {
			const outcome = await refreshCodexUsageFromMetadata(
				account,
				accessToken,
				dbOps,
				db,
				log,
				codexResetCredits,
			);
			if (outcome) return outcome;
			// Free fetch yielded no data (or errored) — fall through to the
			// quota-consuming ping below.
		}

		const endpoint = account.custom_endpoint ?? CODEX_DEFAULT_ENDPOINT;

		// Ping with a model this account can actually address, and with the
		// cheapest one of those. A hardcoded name goes stale silently and fatally:
		// the subscription endpoint rejects an unknown model before it accounts for
		// quota, so the 400 carries no `x-codex-*` headers and the refresh fails
		// with nothing to show. The account's own listing already answers the
		// "which models exist" half for the family mapping — reuse it, and take the
		// tail rather than the head, because the reply is discarded as soon as the
		// headers arrive and the headers describe the subscription, not the model.
		// `CODEX_PING_MODEL` is only reached when that listing has never been
		// readable.
		let pingModel = CODEX_PING_MODEL;
		try {
			pingModel =
				lowestTierCodexModel(await getCodexModels(accountId, proxyContext)) ??
				CODEX_PING_MODEL;
		} catch (error) {
			log.debug(
				`Codex usage refresh: could not resolve the model list for ${account.name}, pinging ${pingModel}: ${error}`,
			);
		}

		let fetchResult: Awaited<ReturnType<typeof fetchCodexUsageOnDemand>>;
		try {
			fetchResult = await fetchCodexUsageOnDemand(
				accessToken,
				endpoint,
				pingModel,
			);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			log.error(
				`Codex usage refresh: upstream fetch failed for ${account.name}:`,
				message,
			);
			return {
				success: false,
				message: `Codex request failed for '${account.name}': ${message}`,
			};
		}

		// Persist rate-limit reset even on non-2xx so the dashboard sees the
		// most accurate reset time when the account is currently limited.
		const codexProvider = getProvider("codex");
		if (codexProvider) {
			const rl = codexProvider.parseRateLimit(fetchResult.response);
			if (rl.resetTime != null) {
				try {
					await persistForwardOnlyCodexRateLimitReset(
						db,
						account.id,
						rl.resetTime,
					);
				} catch (error) {
					log.warn(
						`Codex usage refresh: failed to update rate_limit_reset for ${account.name}:`,
						error,
					);
				}
			}
		}

		if (!fetchResult.data) {
			// Naming the model matters here: this is the shape a rejected model
			// takes, and without it the message says nothing actionable.
			return {
				success: false,
				message: `Codex returned no usage headers (status ${fetchResult.response.status}) for '${account.name}' when pinging model '${pingModel}'`,
			};
		}

		usageCache.set(accountId, fetchResult.data);

		// Persist alongside the cache: this on-demand read costs quota, so it must
		// outlive the 10-minute cache. `force` skips the traffic throttle — the
		// operator asked for this read explicitly.
		await recordCodexUsageSnapshot(
			dbOps,
			accountId,
			account.name,
			fetchResult.data as unknown as Record<string, unknown>,
			Date.now(),
			true,
		);

		// A window Codex did not report is null (unknown), never 0% used.
		const fiveHour = formatUsageWindowDisplay(
			fetchResult.data.five_hour?.utilization,
		);
		const sevenDay = formatUsageWindowDisplay(
			fetchResult.data.seven_day?.utilization,
		);
		const isRateLimited = fetchResult.response.status === 429;
		log.info(
			`Codex usage refreshed for '${account.name}' via ${pingModel}: 5h=${fiveHour}, 7d=${sevenDay}${
				isRateLimited ? " (rate-limited)" : ""
			}`,
		);

		// 429 still produces a successful header refresh (the usage payload is
		// what we wanted), but the dashboard message must not celebrate it —
		// otherwise the operator sees "refreshed successfully" while the
		// account is fully exhausted. See tombii's PR #219 review note.
		const message = isRateLimited
			? `Usage refreshed for '${account.name}' — account is rate limited (5h: ${fiveHour}, 7d: ${sevenDay}).`
			: `Usage refreshed for '${account.name}' (5h: ${fiveHour}, 7d: ${sevenDay}).`;

		return {
			success: true,
			message,
		};
	});

	// Retire this server's usage polling when an account is removed. Capture the
	// concrete polling owner in the deletion callback; consulting mutable module
	// state here could clear a later server instance.
	registerAccountRemovalTrackingClearer(
		serverId,
		createUsagePollingTrackingClearer(pollingLifecycle),
	);

	// Pause and resume opted-in zai accounts around zai peak hours.
	stopZaiPeakHoursPauseJob = startZaiPeakHoursPause(db);

	// Initialize cache keepalive scheduler
	cacheKeepaliveScheduler = new CacheKeepaliveScheduler(proxyContext, config);
	cacheKeepaliveScheduler.start();

	// Initialize token health monitoring service
	startGlobalTokenHealthChecks(() => dbOps.getAllAccounts());

	// Hot reload strategy configuration
	config.on("change", ({ key }: { key: string }) => {
		if (key === "lb_strategy") {
			const newStrategyName = config.getStrategy();
			log.info(`Strategy configuration changed to: ${newStrategyName}`);
			const strategy = buildStrategy(
				newStrategyName,
				runtimeConfig.sessionDurationMs,
				routingTransitions,
			);
			strategy.initialize?.(strategyStore);
			proxyContext.degradedOwnerOverlay.clear();
			proxyContext.degradedOwnerShadowOverlay.clear();
			proxyContext.strategy = strategy;
			currentStrategy = strategy;
		}
		// store_payloads changes are picked up automatically via the getStorePayloads getter
	});

	const managedIngress = createManagedIngress({
		enabled: process.env.HOV_ROUTER_MANAGED_TIMING === "1",
		onSecondary: (cause) => log.warn(`Managed request cleanup: ${cause}`),
		secret: readGuardCorrelationSecret(),
		generation: Number(process.env.HOV_ROUTER_MANAGED_GENERATION ?? 1),
		candidateNonce: process.env.HOV_ROUTER_MANAGED_CANDIDATE_NONCE ?? "",
		ingressNonce: process.env.HOV_ROUTER_MANAGED_INGRESS_NONCE ?? "",
		sourceSha: process.env.HOV_ROUTER_SOURCE_SHA ?? "",
	});
	// Main server
	// Build server configuration with optional TLS and hostname binding
	const hostname = process.env.HOV_ROUTER_HOST || "0.0.0.0";
	try {
		const serverConfig = {
			port: runtime.port,
			hostname,
			idleTimeout: NETWORK.IDLE_TIMEOUT_MAX, // Max allowed by Bun
			...(tlsEnabled && validatedSslKeyPath && validatedSslCertPath
				? {
						tls: {
							key: readFileSync(validatedSslKeyPath),
							cert: readFileSync(validatedSslCertPath),
						},
					}
				: {}),
			async fetch(original: Request): Promise<Response> {
				return managedIngress(original, async (req) => {
					// Host-less scanner requests leave req.url as a bare path that
					// new URL() rejects; answer 400 before any routing.
					const url = parseRequestUrl(req.url);
					if (!url) return malformedRequestUrlResponse();

					// A header renamed in 8.0.0 would otherwise be ignored: an old
					// account-id header would send the request into the pool.
					const retiredHeaders = findRetiredHeaders(req.headers);
					if (retiredHeaders.length > 0) {
						return retiredHeaderResponse(retiredHeaders);
					}

					// Serve the dashboard SPA + static assets BEFORE the
					// authentication-gated API router. The dashboard shell is
					// public content and the initial browser navigation cannot
					// carry an API key, so it must be reachable without auth.
					// Auth-exempting these paths inside the SHARED
					// authenticateRequest() path instead reopened an
					// unauthenticated proxy bypass when the dashboard was
					// disabled/unavailable (GET /foo fell through to the proxy,
					// and providers accept arbitrary paths). Serving here, gated
					// on the dashboard actually being available, means only
					// genuine dashboard content skips auth; every other path
					// (API and proxy) is still authenticated below.
					if (withDashboard && dashboardManifest) {
						const decision = resolveDashboardRoute(
							url.pathname,
							req.method,
							Boolean(dashboardManifest[url.pathname]),
						);
						if (decision === "static-asset") {
							return serveDashboardFile(
								url.pathname,
								undefined,
								CACHE.CACHE_CONTROL_STATIC,
							);
						}
						if (decision === "spa-index") {
							return serveDashboardFile("/index.html", "text/html");
						}
					}

					// API routes (authenticated inside the router)
					const apiResponse = await apiRouter.handleRequest(url, req);
					if (apiResponse) {
						return apiResponse;
					}

					// The /api namespace belongs to the router, which answers every
					// /api path itself; this backstop keeps one it ever returns null for
					// from reaching a provider account (#1054).
					if (isApiNamespace(url.pathname)) {
						return apiNotFoundResponse();
					}

					// All other paths go to proxy
					// Authenticate the proxy request with error handling to prevent bypass.
					// authenticateProxyRequest, not authenticateRequest: an exemption
					// that opened an API route must not carry a keyless request to a
					// provider when that route did not match.
					try {
						const proxyAuth = await apiRouter.authorizeProxyRequest(url, req);
						if (!proxyAuth.allowed) return proxyAuth.response;
						const authResult = proxyAuth.auth;

						try {
							// Codex CLI first tries WebSocket transport for /v1/responses.
							// We only support HTTP — reject the upgrade cleanly so Codex
							// falls back to HTTPS without hitting the proxy with an empty body.
							if (
								req.headers.get("upgrade")?.toLowerCase() === "websocket" &&
								(url.pathname === "/v1/responses" ||
									url.pathname === "/v1/responses/compact")
							) {
								return new Response(
									JSON.stringify({
										type: "error",
										error: {
											type: "not_supported_error",
											message:
												"WebSocket transport is not supported. Codex will retry over HTTPS automatically.",
										},
									}),
									{
										status: 503,
										headers: { "Content-Type": "application/json" },
									},
								);
							}

							const proxyResponse =
								req.method === "POST" &&
								(url.pathname === "/v1/responses" ||
									url.pathname === "/v1/responses/compact")
									? await withBodyAdmission(
											req,
											bodyAdmission,
											(lease) =>
												handleResponsesRequest(
													req,
													url,
													handleProxy as Parameters<
														typeof handleResponsesRequest
													>[2],
													proxyContext,
													authResult.apiKeyId,
													authResult.apiKeyName,
													{
														onBodySizeKnown: (actualBytes) => {
															lease.reduceTo(
																Math.min(
																	bodyAdmission.snapshot().budgetBytes,
																	actualBytes *
																		BODY_ADMISSION_RESERVATION_MULTIPLIER,
																),
															);
														},
													},
												),
											{ forceFull: true },
										)
									: await withBodyAdmission(req, bodyAdmission, () =>
											handleProxy(
												req,
												url,
												proxyContext,
												authResult.apiKeyId,
												authResult.apiKeyName,
											),
										);
							return trackStreamForShutdown(proxyResponse);
						} catch (proxyError) {
							const statusCode =
								typeof proxyError === "object" &&
								proxyError !== null &&
								"statusCode" in proxyError &&
								typeof (proxyError as { statusCode: unknown }).statusCode ===
									"number"
									? (proxyError as { statusCode: number }).statusCode
									: HTTP_STATUS.INTERNAL_SERVER_ERROR;

							log.error("Proxy request failed:", proxyError);

							const isServiceUnavailable =
								statusCode === HTTP_STATUS.SERVICE_UNAVAILABLE;

							return new Response(
								JSON.stringify({
									type: "error",
									error: {
										type: isServiceUnavailable
											? "service_unavailable_error"
											: "proxy_error",
										message: isServiceUnavailable
											? "Service temporarily unavailable. Please try again later."
											: "Proxy request failed",
									},
								}),
								{
									status: statusCode,
									headers: { "Content-Type": "application/json" },
								},
							);
						}
					} catch (authError) {
						// Log authentication errors for security monitoring
						log.error("Authentication service error:", authError);
						return new Response(
							JSON.stringify({
								type: "error",
								error: {
									type: "authentication_error",
									message: "Authentication service error",
								},
							}),
							{
								status: 401,
								headers: { "Content-Type": "application/json" },
							},
						);
					}
				});
			},
		};

		serverInstance = serve(serverConfig);
	} catch (error) {
		if (
			typeof error === "object" &&
			error !== null &&
			"code" in error &&
			error.code === "EADDRINUSE"
		) {
			console.error(
				`❌ Port ${runtime.port} is already in use. Please use a different port.`,
			);
			console.error(
				`   You can specify a different port with: --port <number>`,
			);
			void shutdown(); // Don't await to avoid async issues in catch
			process.exit(1);
		}
		throw error;
	}

	// Memory monitoring - log the same restart-scoped snapshot served by APIs.
	const memLog = new Logger("MemoryMonitor");
	memoryMonitorInterval = setInterval(() => {
		const memory = memoryMonitor.snapshot();
		const rssMb = Math.round(memory.rss / 1024 / 1024);
		const heapMb = Math.round(memory.heapUsed / 1024 / 1024);
		const growthBytes = memory.rssGrowth;
		const growthMb = Math.round(growthBytes / 1024 / 1024);

		if (growthBytes > MEMORY_GROWTH_ERROR_BYTES) {
			memLog.error(
				`RSS: ${rssMb}MB, Heap: ${heapMb}MB, Growth: +${growthMb}MB (>1GB growth - potential leak)`,
			);
		} else if (growthBytes > MEMORY_GROWTH_WARN_BYTES) {
			memLog.warn(
				`RSS: ${rssMb}MB, Heap: ${heapMb}MB, Growth: +${growthMb}MB (>512MB growth)`,
			);
		} else {
			memLog.debug(
				`RSS: ${rssMb}MB, Heap: ${heapMb}MB, Growth: +${growthMb}MB`,
			);
		}
	}, MEMORY_MONITOR_INTERVAL_MS);
	memoryMonitorInterval.unref();

	// Log server startup (async)
	const bannerPrinted = getVersion().then((version) => {
		if (!serverInstance) return;
		const protocol = tlsEnabled ? "https" : "http";
		const displayHost = hostname === "0.0.0.0" ? "localhost" : hostname;
		const dashboardStatus =
			withDashboard && dashboardManifest
				? `${protocol}://${displayHost}:${serverInstance.port}`
				: withDashboard && !dashboardManifest
					? "unavailable (assets not found)"
					: "disabled";
		console.log(`
🎯 ${PRODUCT_NAME} Server v${version}
🌐 Port: ${serverInstance.port}
🌍 Host: ${hostname}
${tlsEnabled ? "🔒 TLS: enabled" : ""}
📊 Dashboard: ${dashboardStatus}
🔗 API Base: ${protocol}://${displayHost}:${serverInstance.port}/api

Available endpoints:
- POST   ${protocol}://localhost:${serverInstance.port}/v1/*            → Proxy to Claude API
- GET    ${protocol}://localhost:${serverInstance.port}/api/accounts    → List accounts
- POST   ${protocol}://localhost:${serverInstance.port}/api/accounts    → Add account
- DELETE ${protocol}://localhost:${serverInstance.port}/api/accounts/:id → Remove account
- GET    ${protocol}://localhost:${serverInstance.port}/api/stats       → View statistics
- POST   ${protocol}://localhost:${serverInstance.port}/api/stats/reset → Reset statistics
- GET    ${protocol}://localhost:${serverInstance.port}/api/config      → View configuration
- PATCH  ${protocol}://localhost:${serverInstance.port}/api/config      → Update configuration

⚡ Ready to proxy requests...
`);
	});

	// After the banner, so the endpoint list does not scroll it away: with no
	// API key every request is accepted, and a non-loopback address lets other
	// machines send them.
	void bannerPrinted.finally(() =>
		warnIfOpenBind({
			hostname,
			port: serverInstance?.port ?? runtime.port,
			isAuthenticationEnabled: () =>
				apiRouter.authService.isAuthenticationEnabled(),
			warn: (message) => log.warn(message),
		}),
	);

	// Log configuration
	console.log(
		`⚙️  Current strategy: ${config.getStrategy()} (default: ${DEFAULT_STRATEGY})`,
	);

	// Log initial account status
	const accounts = await dbOps.getAllAccounts();
	const activeAccounts = accounts.filter(
		(a) => !a.paused && (!a.expires_at || a.expires_at > Date.now()),
	);
	log.info(
		`Loaded ${accounts.length} accounts (${activeAccounts.length} active)`,
	);
	if (activeAccounts.length === 0) {
		log.warn(
			"No active accounts available - requests will be forwarded without authentication",
		);
	}

	// Start usage polling for refresh-backed providers (regardless of paused status).
	// Anthropic polls Claude quota windows; xAI polls Grok Build credits via
	// grok.com gRPC-web and may need to refresh an expired imported Grok CLI token
	// before the first usage fetch; Codex polls the free ChatGPT wham/usage
	// endpoint, but only for accounts on the subscription backend — custom
	// OpenAI-compatible endpoints have no equivalent and are excluded here.
	const refreshBackedUsageAccounts = accounts.filter((a) =>
		accountSupportsRefreshBackedUsagePolling(a),
	);
	if (refreshBackedUsageAccounts.length > 0) {
		log.info(
			`Found ${refreshBackedUsageAccounts.length} refresh-backed usage account(s), starting usage polling...`,
		);
		for (const [index, account] of refreshBackedUsageAccounts.entries()) {
			log.debug(`Processing usage account: ${account.name}`, {
				accountId: account.id,
				provider: account.provider,
				hasAccessToken: !!account.access_token,
				hasRefreshToken: !!account.refresh_token,
				paused: account.paused,
				expiresAt: account.expires_at
					? new Date(account.expires_at).toISOString()
					: null,
			});

			if (account.access_token || account.refresh_token) {
				// Start usage polling with token refresh capability.
				// Usage data fetching should work independently of account paused status.
				// Stagger startup by 5s per account to avoid simultaneous rate-limit bursts.
				const startupDelayMs = index * 5000;
				void startUsagePollingWithRefresh(
					account,
					proxyContext,
					alertService,
					usageWindowLedger,
					pollingLifecycle,
					startupDelayMs,
					config.getUsagePollIntervalMs(),
					codexPollFollowUp,
					resetObservations,
				);
				log.info(
					`Started usage polling for ${account.provider} account ${account.name}${startupDelayMs > 0 ? ` (delayed ${startupDelayMs / 1000}s)` : ""}`,
				);
			} else {
				log.warn(
					`Account ${account.name} has no access token or refresh token, skipping usage polling`,
				);
			}
		}
	} else {
		log.info(
			`No refresh-backed usage accounts found, usage polling will not start`,
		);
	}

	// Start usage polling for NanoGPT accounts (PayG with optional subscription tracking)
	const nanogptAccounts = accounts.filter((a) => a.provider === "nanogpt");
	if (nanogptAccounts.length > 0) {
		log.info(
			`Found ${nanogptAccounts.length} NanoGPT accounts, starting usage polling...`,
		);
		for (const account of nanogptAccounts) {
			log.debug(`Processing NanoGPT account: ${account.name}`, {
				accountId: account.id,
				hasApiKey: !!account.api_key,
				paused: account.paused,
				customEndpoint: account.custom_endpoint,
			});

			if (account.api_key) {
				// NanoGPT uses API key authentication, no token refresh needed
				// Create a simple token provider that returns the API key
				const apiKeyProvider = async () => account.api_key || "";

				// Start usage polling with the API key
				usageCache.startPolling(
					account.id,
					apiKeyProvider,
					account.provider,
					config.getUsagePollIntervalMs(),
					account.custom_endpoint,
					undefined,
					undefined,
					makeSnapshotDispatch(account.name),
				);
				log.info(`Started usage polling for NanoGPT account ${account.name}`);
			} else {
				log.warn(
					`NanoGPT account ${account.name} has no API key, skipping usage polling`,
				);
			}
		}
	} else {
		log.info(`No NanoGPT accounts found, usage polling will not start`);
	}

	// Start usage polling for Zai accounts
	const zaiAccounts = accounts.filter((a) => a.provider === "zai");
	if (zaiAccounts.length > 0) {
		log.info(
			`Found ${zaiAccounts.length} Zai accounts, starting usage polling...`,
		);
		for (const account of zaiAccounts) {
			log.debug(`Processing Zai account: ${account.name}`, {
				accountId: account.id,
				hasApiKey: !!account.api_key,
				paused: account.paused,
			});

			if (account.api_key) {
				// Zai uses API key authentication, no token refresh needed
				// Create a simple token provider that returns the API key
				const apiKeyProvider = async () => account.api_key || "";

				// Start usage polling with the API key
				usageCache.startPolling(
					account.id,
					apiKeyProvider,
					account.provider,
					config.getUsagePollIntervalMs(),
					undefined, // customEndpoint
					(accountId) => {
						dbOps
							.resetAccountSession(accountId, Date.now())
							.catch((err) =>
								log.warn(
									`Failed to reset session for Zai account ${accountId} on window reset: ${err}`,
								),
							);
					},
					undefined,
					makeSnapshotDispatch(account.name),
				);
				log.info(`Started usage polling for Zai account ${account.name}`);
			} else {
				log.warn(
					`Zai account ${account.name} has no API key, skipping usage polling`,
				);
			}
		}
	} else {
		log.info(`No Zai accounts found, usage polling will not start`);
	}

	// Start usage polling for Kilo Gateway accounts
	const kiloAccounts = accounts.filter((a) => a.provider === "kilo");
	if (kiloAccounts.length > 0) {
		log.info(
			`Found ${kiloAccounts.length} Kilo Gateway accounts, starting usage polling...`,
		);
		for (const account of kiloAccounts) {
			if (account.api_key) {
				const apiKeyProvider = async () => account.api_key || "";
				usageCache.startPolling(
					account.id,
					apiKeyProvider,
					account.provider,
					config.getUsagePollIntervalMs(),
					undefined,
					undefined,
					undefined,
					makeSnapshotDispatch(account.name),
				);
				log.info(
					`Started usage polling for Kilo Gateway account ${account.name}`,
				);
			} else {
				log.warn(
					`Kilo Gateway account ${account.name} has no API key, skipping usage polling`,
				);
			}
		}
	} else {
		log.info(`No Kilo Gateway accounts found, usage polling will not start`);
	}

	// Start usage polling for Minimax accounts (Token Plan `remains` endpoint)
	const minimaxAccounts = accounts.filter((a) => a.provider === "minimax");
	const registeredMinimaxAccountIds = bootstrapMinimaxUsagePolling(
		accounts,
		usageCache,
		config.getUsagePollIntervalMs(),
		log,
		(account) => makeSnapshotDispatch(account.name),
	);
	if (minimaxAccounts.length === 0) {
		log.info(`No Minimax accounts found, usage polling will not start`);
	} else if (registeredMinimaxAccountIds.length > 0) {
		log.info(
			`Found ${minimaxAccounts.length} Minimax accounts, starting usage polling...`,
		);
		for (const accountId of registeredMinimaxAccountIds) {
			const account = accounts.find((a) => a.id === accountId);
			log.info(
				`Started usage polling for Minimax account ${account?.name ?? accountId}`,
			);
		}
	} else {
		// All Minimax accounts exist but lack API keys. Per-account WARN logs
		// already fired inside registerMinimaxUsagePolling; this summary
		// makes the diagnosis unambiguous: the reason polling did not start
		// is missing credentials, not a missing account. Matches the
		// nanogpt/zai/kilo phrasing style (Greptile #350 P2).
		log.info(
			`Found ${minimaxAccounts.length} Minimax account(s) but all lack API keys, usage polling will not start`,
		);
	}

	// Pre-warm Bedrock model and inference profile caches
	const bedrockAccounts = accounts.filter((a) => a.provider === "bedrock");
	if (bedrockAccounts.length > 0) {
		log.info(
			`Found ${bedrockAccounts.length} Bedrock accounts, pre-warming caches...`,
		);

		// Group accounts by region to avoid duplicate cache loads
		const regionMap = new Map<string, Account[]>();
		for (const account of bedrockAccounts) {
			const config = parseBedrockConfig(account.custom_endpoint);
			if (config) {
				const accounts = regionMap.get(config.region) || [];
				accounts.push(account);
				regionMap.set(config.region, accounts);
			}
		}

		// Pre-warm caches per region (don't block startup)
		for (const [region, regionAccounts] of regionMap) {
			prewarmBedrockCache(regionAccounts[0], region).catch((err) => {
				log.warn(
					`Failed to pre-warm Bedrock cache for region ${region}: ${err.message}`,
				);
			});
		}
	} else {
		log.info(`No Bedrock accounts found, cache pre-warming will not start`);
	}

	// Initialize NanoGPT pricing refresh if there are NanoGPT accounts (non-blocking)
	void initializeNanoGPTPricingIfAccountsExist(dbOps, pricingLogger);

	// Initialize the live Anthropic model catalog refresh scheduler (weekly by
	// default, configurable via HOV_ROUTER_MODELS_REFRESH_HOURS; a
	// "tick-and-check" scheduler that fires an initial check after a random
	// 30-120s delay, then re-checks every 15 minutes whether a refresh is due,
	// rather than a single long-lived interval timer).
	stopModelCatalogRefreshJob = initModelCatalogRefresh(proxyContext);
	stopCodexCatalogRefreshJob = initCodexModelCatalogRefresh(proxyContext);

	const serverPort = serverInstance.port;
	if (typeof serverPort !== "number") {
		throw new Error("Server instance has no valid port");
	}

	// From here a write that fails for lack of disk space where nothing
	// catches it no longer ends the server (#827). Not before: surviving an
	// error during the start would leave a process that never listened. A
	// start that fails still ends the process: both entry points hand this
	// function's rejection to `exitOnFailedStart`, which exits 28 when the
	// disk was full and 1 otherwise. An error during the start that nothing
	// catches, and that is not this function's own rejection, exits 1.
	storageFullBackstop ??= installStorageFullBackstop();

	return {
		port: serverPort,
		stop: createServerStopHandle(serverInstance, bodyAdmission),
	};
}

/**
 * How long shutdown waits for in-flight requests to complete before
 * force-closing them. Agent SSE streams can run for minutes, and a
 * mid-stream close is unrecoverable for the client (tokens were already
 * streamed), so this defaults generously. Supervisors must keep their stop
 * timeout (systemd TimeoutStopSec, wrapper SIGKILL delays) above this value
 * plus the watchdog margin or the drain gets SIGKILLed out from under us.
 */
// ── In-flight stream registry for shutdown ─────────────────────────────────
// Bun 1.x cannot escalate a graceful stop(): once stop() has removed the
// listener, a later stop(true) no longer terminates active connections
// (verified empirically on Bun 1.3.5). To force-close still-streaming
// responses at the drain deadline, every proxied response is wrapped in a
// pass-through whose controller can be errored explicitly.
//
// Each tracked stream also exposes a settlement promise. Force-close must
// await those settlements before usage-collector drain / DB disposal, or
// close/error finalizers that record the last usage events can still be
// racing the shutdown path.
type TrackedInflightStream = {
	abort: () => void;
	settled: Promise<void>;
};

const inflightStreams = new Set<TrackedInflightStream>();

export function trackStreamForShutdown(response: Response): Response {
	const body = response.body;
	if (!body) return response;
	let tracked: TrackedInflightStream | null = null;
	let settle!: () => void;
	const settled = new Promise<void>((resolve) => {
		settle = resolve;
	});
	const finish = () => {
		if (!tracked) return;
		inflightStreams.delete(tracked);
		tracked = null;
		settle();
	};
	const lifecycleHandle = !body.locked
		? getStreamLifecycleHandle(body)
		: undefined;
	if (lifecycleHandle) {
		if (lifecycleHandle.settled) return response;
		const abort = () => {
			void lifecycleHandle
				.forceError(new Error("server shutdown: drain deadline"))
				.finally(() => finish());
		};
		tracked = { abort, settled };
		inflightStreams.add(tracked);
		lifecycleHandle.onSettle(() => finish(), { waitForCancel: true });
		return response;
	}
	const reader = body.getReader();
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			const abort = () => {
				try {
					controller.error(new Error("server shutdown: drain deadline"));
				} catch {
					// already closed or errored
				}
				// Settlement waits for source cancellation so shutdown can
				// observe the terminal path even when no pull is scheduled.
				void reader
					.cancel()
					.catch(() => {})
					.finally(() => finish());
			};
			tracked = { abort, settled };
			inflightStreams.add(tracked);
		},
		async pull(controller) {
			try {
				const { done, value } = await reader.read();
				if (done) {
					finish();
					controller.close();
				} else {
					controller.enqueue(value);
				}
			} catch (error) {
				finish();
				try {
					controller.error(error);
				} catch {
					// already errored by abort
				}
			}
		},
		cancel(reason) {
			return reader
				.cancel(reason)
				.catch(() => {})
				.finally(() => finish());
		},
	});
	return new Response(stream, {
		status: response.status,
		statusText: response.statusText,
		headers: response.headers,
	});
}

/**
 * Error every tracked in-flight stream and return both the abort count and a
 * promise that settles once every aborted stream has finished its terminal
 * close/error path.
 */
export function abortInflightStreams(): {
	aborted: number;
	settled: Promise<void>;
} {
	const streams = [...inflightStreams];
	inflightStreams.clear();
	for (const stream of streams) stream.abort();
	return {
		aborted: streams.length,
		settled: Promise.allSettled(streams.map((stream) => stream.settled)).then(
			() => undefined,
		),
	};
}

export const SHUTDOWN_DRAIN_MS_ENV = "HOV_ROUTER_SHUTDOWN_DRAIN_MS";
const DEFAULT_SHUTDOWN_DRAIN_MS = 60_000;
/**
 * Upper clamp for the drain budget: keeps the watchdog setTimeout well
 * inside its 32-bit millisecond range (an overflowed delay fires
 * immediately, which would cut off the very streams being drained) and
 * keeps shutdown inside any sane service-manager stop timeout.
 */
export const MAX_SHUTDOWN_DRAIN_MS = 15 * 60 * 1000;
/** Budget for post-drain cleanup (DB writer, disposables) before force exit. */
const SHUTDOWN_WATCHDOG_MARGIN_MS = 15_000;
/**
 * Portion of the watchdog cleanup margin reserved for force-close terminal
 * callbacks. The graceful drain deadline is already exhausted when this runs,
 * so it needs its own small budget before usage/DB cleanup begins.
 */
export const FORCE_CLOSE_SETTLEMENT_BUDGET_MS = 1_000;

/**
 * Await aborted stream settlement and Bun's pending-request counter within a
 * dedicated post-force-close budget. Exported so the shutdown timing contract
 * is testable without invoking the process-level signal handler.
 */
export async function waitForForceCloseSettlement(
	settled: Promise<void>,
	getPendingRequests: () => number,
	budgetMs: number = FORCE_CLOSE_SETTLEMENT_BUDGET_MS,
): Promise<void> {
	const boundedBudgetMs = Number.isFinite(budgetMs)
		? Math.max(0, budgetMs)
		: FORCE_CLOSE_SETTLEMENT_BUDGET_MS;
	const deadline = Date.now() + boundedBudgetMs;
	let timeoutId: ReturnType<typeof setTimeout> | undefined;
	const budgetExpired = new Promise<void>((resolve) => {
		timeoutId = setTimeout(resolve, boundedBudgetMs);
	});

	try {
		await Promise.race([settled.catch(() => {}), budgetExpired]);
	} finally {
		if (timeoutId !== undefined) clearTimeout(timeoutId);
	}

	while (getPendingRequests() > 0 && Date.now() < deadline) {
		const remainingMs = deadline - Date.now();
		await new Promise((resolve) =>
			setTimeout(resolve, Math.min(50, Math.max(0, remainingMs))),
		);
	}
}

type DrainableServer = {
	readonly pendingRequests: number;
	stop(closeActiveConnections?: boolean): unknown;
};
const responseDrains = new WeakMap<DrainableServer, Promise<void>>();
const releasedListeners = new WeakSet<DrainableServer>();
function stopAcceptingResponses(server: DrainableServer): void {
	if (releasedListeners.has(server)) return;
	server.stop();
	releasedListeners.add(server);
}

/** One response drain per listener, shared by programmatic and signal shutdown. */
function drainServerResponses(
	server: DrainableServer,
	drainMs: number,
): Promise<void> {
	const existing = responseDrains.get(server);
	if (existing) return existing;
	// Publish ownership before calling stop(), which may invoke terminal callbacks.
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	responseDrains.set(server, promise);
	void (async () => {
		stopAcceptingResponses(server); // preserve quiesced responses until the drain deadline
		const deadline = Date.now() + drainMs;
		const initialPending = server.pendingRequests;
		if (initialPending > 0) {
			console.log(
				`Draining ${initialPending} in-flight request(s) (budget ${drainMs}ms)...`,
			);
		}
		while (server.pendingRequests > 0 && Date.now() < deadline) {
			await new Promise((done) =>
				setTimeout(done, Math.min(250, Math.max(0, deadline - Date.now()))),
			);
		}
		const remaining = server.pendingRequests;
		if (remaining > 0) {
			console.error(
				`Drain budget exhausted; force-closing ${remaining} in-flight request(s)`,
			);
			// Bun 1.x cannot reliably escalate stop(); explicitly error tracked streams.
			server.stop(true);
			const { aborted, settled } = abortInflightStreams();
			if (aborted > 0)
				console.error(`Errored ${aborted} tracked response stream(s)`);
			await waitForForceCloseSettlement(settled, () => server.pendingRequests);
		}
	})().then(resolve, reject);
	return promise;
}

/** Stops this listener only; never disposes shared DBs or exits. */
export function stopServerResponses(
	server: DrainableServer,
	drainMs = readShutdownDrainMs(),
): Promise<void> {
	return drainServerResponses(server, drainMs);
}

/** Capture all owners now: an old handle must never stop a replacement listener. */
function createServerStopHandle(
	server: NonNullable<typeof serverInstance>,
	admission: BodyAdmissionController | null,
): () => Promise<void> {
	return () => {
		admission?.shutdown();
		const completion = stopServerResponses(server);
		void completion.then(
			() => {
				// Keep ownership visible throughout draining so a racing signal can await it.
				if (serverInstance !== server) return;
				serverInstance = null;
				storageFullBackstop?.uninstall();
				storageFullBackstop = null;
				if (activeBodyAdmission === admission) activeBodyAdmission = null;
			},
			() => {},
		);
		return completion;
	};
}

export function readShutdownDrainMs(): number {
	const raw = process.env[SHUTDOWN_DRAIN_MS_ENV];
	if (raw === undefined || raw === "") return DEFAULT_SHUTDOWN_DRAIN_MS;
	// Strict digits only: parseInt accepts numeric prefixes like "1abc" as 1,
	// which would silently shrink the drain budget to a millisecond.
	if (!/^\d+$/.test(raw)) return DEFAULT_SHUTDOWN_DRAIN_MS;
	// Number (not parseInt) so digit strings beyond MAX_SAFE_INTEGER still
	// compare correctly and clamp to the maximum instead of falling back to
	// the shorter default the operator did not ask for.
	const parsed = Number(raw);
	if (!Number.isFinite(parsed) || parsed < 0) {
		return DEFAULT_SHUTDOWN_DRAIN_MS;
	}
	return Math.min(parsed, MAX_SHUTDOWN_DRAIN_MS);
}

// Deduplicates concurrent shutdown invocations (e.g. SIGINT arriving while
// SIGTERM is still awaiting serverInstance.stop()). Without this, the second
// invocation races on the same Bun server, worker, and DB writer.
let isShuttingDown = false;

let periodicStop: Promise<void> | undefined;
function stopPeriodicWork(): Promise<void> {
	if (periodicStop) return periodicStop;
	periodicStop = (async () => {
		const pending: Promise<unknown>[] = [];
		// Unregister all server-keyed callbacks before retiring any owner. A caller
		// racing shutdown must find no callback rather than a null/stale scheduler.
		if (registeredServerId) {
			unregisterServerLifecycleCallbacks(registeredServerId, {
				unregisterCodexResetRedeemer,
				unregisterCodexUsageRefresher,
				unregisterPollingRestarter,
				unregisterRefreshClearer,
				unregisterAccountRemovalTrackingClearer,
			});
			registeredServerId = null;
		}
		usagePollingLifecycle?.retireAll();
		usagePollingLifecycle = null;

		// Stop scheduler triggers first so they don't add load while draining.
		// Device setup additionally drains its database-owning work before shared
		// resources can be disposed below.
		if (stopDeviceSetupRecoveryJob) {
			const stopDeviceSetup = stopDeviceSetupRecoveryJob;
			stopDeviceSetupRecoveryJob = null;
			pending.push(stopDeviceSetup());
		}
		if (stopRetentionJob) {
			stopRetentionJob();
			stopRetentionJob = null;
		}
		if (stopOAuthCleanupJob) {
			stopOAuthCleanupJob();
			stopOAuthCleanupJob = null;
		}
		if (stopRateLimitCleanupJob) {
			stopRateLimitCleanupJob();
			stopRateLimitCleanupJob = null;
		}
		if (stopDataCleanupJob) {
			stopDataCleanupJob();
			stopDataCleanupJob = null;
		}
		// Unregistering stops future ticks; this ends a sweep already running
		// at its next batch, before shared resources are disposed.
		if (stopRetentionSweeps) {
			pending.push(stopRetentionSweeps());
			stopRetentionSweeps = null;
		}
		if (stopWalCheckpointJob) {
			stopWalCheckpointJob();
			stopWalCheckpointJob = null;
		}
		if (stopIntegritySchedulerJob) {
			stopIntegritySchedulerJob();
			stopIntegritySchedulerJob = null;
		}
		if (stopModelCatalogRefreshJob) {
			stopModelCatalogRefreshJob();
			stopModelCatalogRefreshJob = null;
		}
		if (stopCodexCatalogRefreshJob) {
			stopCodexCatalogRefreshJob();
			stopCodexCatalogRefreshJob = null;
		}
		if (stopZaiPeakHoursPauseJob) {
			stopZaiPeakHoursPauseJob();
			stopZaiPeakHoursPauseJob = null;
		}
		if (stopStartReserveJob) {
			stopStartReserveJob();
			stopStartReserveJob = null;
		}
		if (cacheKeepaliveScheduler) {
			cacheKeepaliveScheduler.stop();
			cacheKeepaliveScheduler = null;
		}
		if (cacheFlightCohortSealService) {
			cacheFlightCohortSealService.dispose();
			cacheFlightCohortSealService = null;
		}

		// Stop memory monitoring
		if (memoryMonitorInterval) {
			clearInterval(memoryMonitorInterval);
			memoryMonitorInterval = null;
		}
		eventLoopStallMonitor?.stop();
		eventLoopStallMonitor = null;
		activeModelRouteProfileController?.stopRevisionWatch();
		activeModelRouteProfileController = null;

		// Stop token health monitoring
		stopGlobalTokenHealthChecks();

		// Server-keyed callbacks were unregistered before stopping owners above.

		// The polling lifecycle retired retry and stagger timers before shutdown.

		pending.push(stopAlertJob?.() ?? Promise.resolve());
		stopAlertJob = undefined;
		stopExternalCodexJob?.();
		stopExternalCodexJob = undefined;
		pending.push(stopResetAdvisories?.() ?? Promise.resolve());
		stopResetAdvisories = undefined;
		// Waits for a notice send in flight to be recorded, so a notice the
		// webhook accepted is not posted again after restart.
		pending.push(stopMemberNoticeJob?.() ?? Promise.resolve());
		stopMemberNoticeJob = undefined;
		// Admitted requests still route on cached usage evidence; shutdown clears
		// it after the drain.
		usageCache.stopAllPolling();
		await Promise.all(pending);
	})();
	return periodicStop;
}

let isQuiesced = false;
let quiesceCompletion: Promise<void> | undefined;
function handleBackendQuiesce(): Promise<void> | undefined {
	if (isShuttingDown || isQuiesced) return quiesceCompletion;
	isQuiesced = true;
	// A retired process remains alive even after its last response completes.
	quiesceKeepalive = setInterval(() => {}, 60_000);
	quiesceCompletion = (async () => {
		const outcomes: Record<string, string> = {};
		try {
			await stopPeriodicWork();
			outcomes.periodic = "stopped";
		} catch (error) {
			outcomes.periodic = "failed";
			console.error("Quiesce periodic stop failed", error);
		}
		markBackendRetiring();
		outcomes.tokens = "retiring";
		try {
			await retireBackendHeartbeat?.();
			outcomes.heartbeat = "settled-best-effort";
		} catch (error) {
			outcomes.heartbeat = "failed";
			console.error("Quiesce heartbeat retirement failed", error);
		}
		try {
			if (serverInstance) stopAcceptingResponses(serverInstance);
			outcomes.listener = "released";
		} catch (error) {
			outcomes.listener = "failed";
			console.error("Quiesce listener release failed", error);
		}
		console.info(
			JSON.stringify({
				event: "backend_quiesced",
				pid: process.pid,
				...outcomes,
			}),
		);
	})();
	return quiesceCompletion;
}

// Graceful shutdown handler
async function handleGracefulShutdown(signal: string) {
	if (isShuttingDown) {
		console.log(`Ignoring ${signal} — shutdown already in progress`);
		return;
	}
	isShuttingDown = true;
	if (quiesceKeepalive) clearInterval(quiesceKeepalive);
	// A programmatic stop may finish while schedulers below are draining.
	const shuttingDownServer = serverInstance;
	// Reject queued requests before stopping the listener. Active leases still
	// drain with their response streams and release through the terminal wrapper.
	activeBodyAdmission?.shutdown();

	console.log(`\n👋 Received ${signal}, shutting down gracefully...`);

	// Hard upper bound on shutdown duration: the drain budget plus a margin
	// for the remaining cleanup. unref'd so it doesn't itself prevent a clean
	// exit if everything else finishes first. Exits with 0 because the
	// watchdog only fires on an expected SIGTERM that ran long, not on a
	// failure — code 1 would make systemd Restart=on-failure auto-restart
	// the unit instead of treating it as a normal stop.
	const drainMs = readShutdownDrainMs();
	const watchdogMs = drainMs + SHUTDOWN_WATCHDOG_MARGIN_MS;
	const watchdog = setTimeout(() => {
		console.error(
			`⚠️ Shutdown watchdog (${watchdogMs}ms) expired, forcing exit`,
		);
		process.exit(0);
	}, watchdogMs);
	watchdog.unref();

	try {
		await quiesceCompletion;
		await stopPeriodicWork();

		// Share the instance-owned drain with programmatic stop, including a stop
		// already in progress when this signal arrived.
		if (shuttingDownServer) {
			await drainServerResponses(shuttingDownServer, drainMs);
		}

		usageCache.clear(); // Stop all usage polling
		await drainUsageCollector();
		await shutdown();
		console.log("✅ Shutdown complete");
		process.exit(0);
	} catch (error) {
		console.error("❌ Error during shutdown:", error);
		process.exit(1);
	}
}

// Register signal handlers
// Only act once this process actually owns a server lifecycle: for
// short-lived CLI commands (which import this module without starting a
// server) the CLI's own handlers own shutdown, and a second concurrent
// shutdown path could exit while the first is still disposing resources.
process.on("SIGINT", () => {
	if (!serverLifecycleOwned) return;
	handleGracefulShutdown("SIGINT");
});
process.on("SIGTERM", () => {
	if (!serverLifecycleOwned) return;
	handleGracefulShutdown("SIGTERM");
});

if (import.meta.main) {
	refuseRetiredNames();
	// Parse command line arguments
	const args = process.argv.slice(2);
	let port: number | undefined;
	let sslKeyPath: string | undefined;
	let sslCertPath: string | undefined;

	for (let i = 0; i < args.length; i++) {
		if (args[i] === "--port" && args[i + 1]) {
			port = Number.parseInt(args[i + 1], 10);
			i++; // Skip next arg
		} else if (args[i] === "--ssl-key" && args[i + 1]) {
			sslKeyPath = args[i + 1];
			i++; // Skip next arg
		} else if (args[i] === "--ssl-cert" && args[i + 1]) {
			sslCertPath = args[i + 1];
			i++; // Skip next arg
		}
	}

	// Use environment variables if no command line arguments
	if (!port && process.env.PORT) {
		port = Number.parseInt(process.env.PORT, 10);
	}
	if (!sslKeyPath && process.env.SSL_KEY_PATH) {
		sslKeyPath = process.env.SSL_KEY_PATH;
	}
	if (!sslCertPath && process.env.SSL_CERT_PATH) {
		sslCertPath = process.env.SSL_CERT_PATH;
	}

	// Set env vars if CLI flags were used (ensures consistency across modules)
	if (sslKeyPath) {
		process.env.SSL_KEY_PATH = sslKeyPath;
	}
	if (sslCertPath) {
		process.env.SSL_CERT_PATH = sslCertPath;
	}

	// Start the server asynchronously. A start that fails exits with a
	// status that tells the runner whether the disk was full (#827).
	startServer({ port, sslKeyPath, sslCertPath }).catch(exitOnFailedStart);
}

// The CLI starts the server through this module and needs the same exit.
export { exitOnFailedStart };
