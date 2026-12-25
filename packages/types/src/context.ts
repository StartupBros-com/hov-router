import type { Config } from "@hov-router/config";
import type { BunSqlAdapter, DatabaseOperations } from "@hov-router/database";
import type {
	CircuitBreaker,
	ModelRouteProfile,
	ModelRouteProfileController,
	ModelRouteProfilesStatus,
} from "@hov-router/proxy";
import type { Account } from "./account";
import type {
	AlertsConfigPayload,
	AlertsListResponse,
	AlertTestWebhookResponse,
} from "./alerts";
import type {
	AffinityOwnerSnapshot,
	RequestMeta,
	ResetAdvisoriesResponse,
} from "./api";
import type { ApiKey } from "./api-key";
import type { RouteHomeAction, RoutingAffinityLaneRecord } from "./request";
import type {
	AffinityRestoreHealth,
	AnthropicDegradedRuntimeHealth,
	FullDiskStatus,
	IntegrityStatus,
	MemorySnapshot,
	RetentionStatus,
	RoutingHealth,
	UpstreamTransportHealth,
} from "./stats";
import type { StrategyStore } from "./strategy";

/**
 * A request-lane-local failure of one exact routing candidate.
 *
 * `candidateId` deliberately identifies the immutable route candidate rather
 * than its backing account: combo slots may share one account while carrying
 * different models, tiers, or quota policy.
 */
export interface RoutingCandidateFailureReport {
	candidateId: string;
	reason: string;
	suppressForMs: number;
}

/** A proven complete success for one exact request-lane route candidate. */
export interface RoutingCandidateSuccessReport {
	candidateId: string;
}

/**
 * Request-local recovery evidence for a lane whose viable candidates are all
 * protected by route circuits. This is deliberately separate from account
 * cooldown/capacity evidence: it may justify Retry-After, but never authorizes
 * a whole-pool-exhausted classification.
 */
export interface RouteCircuitRecoveryHint {
	allCandidatesOpen: boolean;
	candidateCount: number;
	probeLeased: boolean;
	retryAt: number | null;
	reason: string | null;
}

// API context for HTTP handlers
export interface APIContext {
	db: BunSqlAdapter;
	config: Config;
	dbOps: DatabaseOperations;
	alertService: {
		list(limit?: number): Promise<AlertsListResponse>;
		acknowledge(id: string): Promise<boolean>;
		acknowledgeAll(): Promise<number>;
		snooze(id: string, until: number | null): Promise<boolean>;
		resolve(id: string): Promise<boolean>;
		getConfig(): AlertsConfigPayload;
		updateConfig(
			patch: Partial<AlertsConfigPayload>,
		): Promise<AlertsConfigPayload>;
		testWebhook(): Promise<AlertTestWebhookResponse>;
	};
	auth?: {
		isAuthenticated: boolean;
		apiKey?: ApiKey;
	};
	runtime?: {
		port: number;
		tlsEnabled: boolean;
	};
	getAsyncWriterHealth?: () => {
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
	getUsageWorkerHealth?: () => {
		state: string;
	};
	getIntegrityStatus?: () => IntegrityStatus;
	/** Fixed aggregate-only, restart-scoped degraded-mode health snapshot. */
	getAnthropicDegradedHealth?: () => AnthropicDegradedRuntimeHealth;
	/** Restart-scoped, per-provider upstream HTTP reachability. */
	getUpstreamTransportHealth?: () => UpstreamTransportHealth;
	getRetentionStatus?: () => RetentionStatus;
	/** What the router is doing without on a full disk (#827). */
	getFullDiskStatus?: () => FullDiskStatus;
	/** Restart-scoped, aggregate-only process memory and lifecycle telemetry. */
	getMemorySnapshot?: () => MemorySnapshot;
	getResetAdvisories?: () => ResetAdvisoriesResponse;
	getHandoff?: () => { protocol: "quiesce-v1"; pid: number } | undefined;
	/** Aggregate-only process-local Bun request-body admission telemetry. */
	getBodyAdmissionHealth?: () => {
		enabled: boolean;
		budgetBytes: number;
		reservedBytes: number;
		activeLeases: number;
		queuedRequests: number;
		queueLimit: number;
		peakReservedBytes: number;
		peakActiveLeases: number;
		counters: {
			admitted: number;
			queued: number;
			queueFull: number;
			queueAborted: number;
			released: number;
		};
	};
	getStrategy?: () => LoadBalancingStrategy | null;
	/**
	 * Live circuit breaker exposed by the proxy path. Optional so older
	 * entrypoints that don't wire the breaker can still construct an
	 * APIRouter; the capacity-state handler takes its own copy from this
	 * field when present.
	 */
	circuitBreaker?: CircuitBreaker;
	/**
	 * Live Anthropic model catalog access, injected by the server entrypoint
	 * (avoids a direct http-api -> proxy type dependency here). Absent when
	 * the catalog has not been wired up (e.g. in narrower test contexts).
	 */
	modelCatalog?: {
		get: () => Promise<{
			models: Array<{
				id: string;
				displayName: string;
				createdAt: string | null;
			}>;
			fetchedAt: number;
			source: "live" | "fallback";
		}>;
		refresh: () => Promise<{ success: boolean; error?: string }>;
		/**
		 * Models one account can actually call, from the provider's own
		 * per-account listing. Null when the account is unknown, is not of a
		 * provider with such a listing, or none has ever been read.
		 */
		codexModels?: (accountId: string) => Promise<{
			models: Array<{
				id: string;
				displayName: string;
				description: string | null;
				/** Catalog default/recommended window — not capacity. */
				contextWindow: number | null;
				/** Catalog maximum window: capacity a client may opt into. */
				maxContextWindow: number | null;
				/** Usable share of capacity, e.g. 95. */
				effectiveContextPercent: number | null;
				/** Listing facts only; shared listings are not account entitlement. */
				capabilities?: {
					readonly contextWindow: number | null;
					readonly maxContextWindow: number | null;
					readonly effectiveContextPercent: number | null;
					readonly maxOutputTokens: number | null;
					readonly inputModalities: readonly string[] | null;
					readonly toolEvidence: Readonly<Record<string, unknown>>;
				};
				supersededBy: string | null;
			}>;
			fetchedAt: number;
			/** "shared" = read from another account of the same provider. */
			source: "live" | "cached" | "shared";
			borrowedFrom?: string;
		} | null>;
		/**
		 * Models one openai-compatible account can actually call, read from that
		 * account's own endpoint. Null when the account is unknown, is not an
		 * openai-compatible account, or none has ever been read. Unlike
		 * `codexModels`, never borrowed between accounts — each points at an
		 * arbitrary, operator-chosen endpoint.
		 */
		openaiCompatibleModels?: (accountId: string) => Promise<{
			models: Array<{ id: string; displayName: string }>;
			fetchedAt: number;
			source: "live" | "cached";
		} | null>;
	};
	/**
	 * Process-local secret gating internal-probe requests (the cache-keepalive
	 * self-loop) at the AuthService HTTP auth gate (#216).
	 * Optional so older entrypoints/tests that don't wire it still construct
	 * an APIRouter; AuthService fails closed (no exemption) when absent.
	 */
	internalProbeSecret?: string;
	/**
	 * Persisted secret (shared with the CLI via the on-disk config file)
	 * allowing the user's own CLI to notify their own locally-running server
	 * of DB-side changes (token reload, force-reset-rate-limit) even when
	 * API-key auth is enabled (#216). Optional for the same reason as
	 * internalProbeSecret above.
	 */
	localControlSecret?: string;
	/**
	 * The route lanes in force, edited live through /api/route-profiles (#971).
	 * The server sets it; when present, readers take profiles and status from
	 * it rather than the startup snapshots below.
	 */
	modelRouteProfileController?: ModelRouteProfileController;
	/**
	 * A fixed set of route profiles, for contexts without a controller. Read-only
	 * here (the Codex migration preview reports profiles that still pin a
	 * physical model); absent in narrower contexts that do not configure profiles.
	 */
	modelRouteProfiles?: readonly ModelRouteProfile[];
	/** Where those profiles came from, for /health. */
	modelRouteProfilesStatus?: ModelRouteProfilesStatus;
}

/** A restore belongs to the strategy instance that began it. */
export interface AffinityRestoreSession {
	readonly ttlMs: number;
	/** Pins each lane that has none yet; returns how many it pinned. */
	install(records: RoutingAffinityLaneRecord[]): number;
	/** Let routing go on while the restore keeps reading. */
	openGate(): void;
	/** Opens the gate too. First call wins; later installations are ignored. */
	finish(
		outcome: AffinityRestoreHealth & { state: "restored" | "abandoned" },
	): void;
}

// Load balancing strategy interface
export interface LoadBalancingStrategy {
	beginAffinityRestore?(): AffinityRestoreSession | null;
	/** Open by default; routing awaits this promise only during startup restore. */
	affinityRestoreGate?(): Promise<void> | null;
	/** Observe the retained lane state without refreshing it. */
	exportAffinityLaneRecord?(
		meta: RequestMeta,
	): RoutingAffinityLaneRecord | null;
	/**
	 * Return a filtered & ordered list of candidate accounts.
	 * Accounts that are rate-limited should be filtered out.
	 * The first account in the list should be tried first.
	 *
	 * Async because implementations may need to await StrategyStore.resumeAccount
	 * (auto-unpause) and only include an account once the DB confirms it actually
	 * resumed it.
	 */
	select(accounts: Account[], meta: RequestMeta): Promise<Account[]>;

	/**
	 * Side-effect-free preview: return the ID of the account that would
	 * be picked first by select() given the current state, or null if
	 * no account is available. MUST NOT mutate any state (no DB writes,
	 * no resumeAccount, no resetSession, no internal counters).
	 */
	peek(accounts: Account[]): string | null;

	/**
	 * Read the current authoritative affinity owner without changing TTLs,
	 * assignments, recency, route-circuit leases, or account state.
	 */
	snapshotAffinityOwner?(meta: RequestMeta): AffinityOwnerSnapshot | null;

	/**
	 * Install an owner only after the caller has proven terminal success.
	 * Implementations should refuse to overwrite a different live owner.
	 */
	commitAffinityOwner?(
		meta: RequestMeta,
		owner: AffinityOwnerSnapshot,
	): boolean;

	/**
	 * Compare-and-set a descendant route home only after its candidate wins.
	 * Ordinary affinity implementations may omit this hook.
	 */
	commitDescendantAffinityOwner?(
		meta: RequestMeta,
		owner: AffinityOwnerSnapshot,
	): RouteHomeAction;

	/**
	 * Optionally suppress one exact routing candidate for the request's affinity
	 * lane. Implementations must not turn this into global account health state.
	 */
	reportCandidateFailure?(
		meta: RequestMeta,
		failure: RoutingCandidateFailureReport,
	): void;

	/**
	 * Optionally close the circuit for one exact routing candidate in the
	 * request's affinity lane. Callers must report only a proven complete
	 * response (for Anthropic SSE, after a clean terminal `message_stop`), never
	 * merely an HTTP 200 or a stream that emitted partial bytes.
	 */
	reportCandidateSuccess?(
		meta: RequestMeta,
		success: RoutingCandidateSuccessReport,
	): void;

	/**
	 * Optional finite lane-circuit recovery evidence from the strategy that owns
	 * the corresponding route failure state.
	 */
	getRouteCircuitRecoveryHint?(
		meta: RequestMeta,
	): RouteCircuitRecoveryHint | null;

	/** Return a fresh snapshot of restart-scoped routing health. */
	getRoutingHealth?(): RoutingHealth;

	/**
	 * Optional initialization method to inject dependencies
	 * Used for strategies that need access to a StrategyStore
	 */
	initialize?(store: StrategyStore): void;
}
