import type { RateLimitReason } from "./account";

/** Whether a given integrity probe is a fast page-structure check or the
 *  slower full check (page structure + index/table cross-checks + foreign
 *  keys). The full check needs to run in a worker on large DBs. */
export type IntegrityCheckKind = "quick" | "full";

/**
 * Cached data-retention job status. Minimal by design (#384): retention
 * cleanup runs hourly and silently swallows errors into a log line today, so
 * there's no way to distinguish "retention healthy" from "retention dead for
 * weeks" without tailing logs. This exposes just enough for a dead-man alert
 * on `lastSuccessAt` plus the most recent error for triage.
 */
export interface RetentionStatus {
	/** Epoch ms when cleanupOldRequests + pruneUsageSnapshots last both completed without throwing; null before the first successful run. */
	lastSuccessAt: number | null;
	/** Most recent error message from a failed run; null if the last run succeeded (or none has failed yet). */
	lastError: string | null;
	/** Epoch ms of the most recent error; null if none has occurred. */
	lastErrorAt: number | null;
}

/**
 * What the router is doing without because the disk has no space left
 * (#827). None of it stops the router serving, so `/health` is where it
 * shows.
 *
 * Each `lastError` here is an error code (`ENOSPC`, `SQLITE_FULL`), or the
 * error's name when it has no code, and never its message: `/health` needs
 * no API key, and a message can name a path. The messages go to stderr.
 */
export interface FullDiskStatus {
	/** The log file. Null when this process writes no log file. */
	logFile: {
		/** True while log lines are being dropped because the file cannot be written. */
		suspended: boolean;
		/**
		 * Lines lost since the file last took a write, counting those already
		 * on their way to it when it failed.
		 */
		dropped: number;
		/** Times the file has failed since the process started. */
		failures: number;
		lastError: string | null;
		lastErrorAt: number | null;
	} | null;
	/**
	 * Whether the start reserve was whole at the last check: a start on a full
	 * disk has space to open the database only while it is. Null before the
	 * first check.
	 */
	startReserveArmed: boolean | null;
	/**
	 * Errors that said the disk was full, that nothing caught, and that the
	 * process survived. Above zero, some write has no handling of its own.
	 * Null while nothing is watching for them, which is not the same as
	 * zero: such an error would end the process.
	 */
	uncaughtErrors: {
		count: number;
		lastError: string | null;
		lastErrorAt: number | null;
	} | null;
}

/**
 * Cached integrity status. The `status` collapses both probes into a single
 * surface, but each probe's own most-recent result is preserved so a quick
 * `ok` cannot mask a previously-detected full `corrupt`.
 *
 * Status semantics:
 *  - `unchecked`: no probe has completed yet (fresh boot, scheduler still in
 *    its initial-delay window).
 *  - `running`: a probe is currently in flight; `runningKind` says which.
 *  - `ok`: both the last-known quick and full results are "ok" (or only one
 *    has been run and it was "ok").
 *  - `corrupt`: at least one of the last-known probes returned non-"ok".
 *    A subsequent quick `ok` clears quick-only corruption but does NOT clear
 *    a full `corrupt`; only another full `ok` does that.
 *
 * A "skipped" probe (the full check was skipped because the DB is over the
 * size threshold, or a worker run timed out) is informational only: it is
 * recorded in `lastQuickSkipReason` / `lastFullSkipReason` and does NOT mark
 * the DB corrupt. The collapsed `status` stays driven by the last real
 * ok/corrupt results — a skip never moves `status` to "corrupt".
 */
export interface IntegrityStatus {
	status: "ok" | "corrupt" | "unchecked" | "running";
	/** Which kind of probe is in flight when status="running"; null otherwise. */
	runningKind: IntegrityCheckKind | null;
	/** Last completed probe of either kind, ms epoch. */
	lastCheckAt: number | null;
	/** Combined error message if status is "corrupt"; null when "ok". */
	lastError: string | null;
	/** Most recent quick_check result. */
	lastQuickCheckAt: number | null;
	lastQuickResult: "ok" | "corrupt" | null;
	lastQuickError: string | null;
	/** Most recent full integrity_check + foreign_key_check result. */
	lastFullCheckAt: number | null;
	lastFullResult: "ok" | "corrupt" | null;
	lastFullError: string | null;
	/** Reason the most recent quick probe was skipped (size threshold / timeout) instead of completing; null if it completed. */
	lastQuickSkipReason: string | null;
	/** Reason the most recent full probe was skipped (DB over size threshold, or worker timeout) instead of completing; null if it completed. */
	lastFullSkipReason: string | null;
}

// Stats types
export interface Stats {
	totalRequests: number;
	successRate: number;
	activeAccounts: number;
	avgResponseTime: number;
	totalTokens: number;
	totalCostUsd: number;
	topModels: Array<{ model: string; count: number }>;
	avgTokensPerSecond: number | null;
}

export interface StatsResponse {
	totalRequests: number;
	successRate: number;
	activeAccounts: number;
	avgResponseTime: number;
	totalTokens: number;
	totalCostUsd: number;
	topModels: Array<{ model: string; count: number }>;
	avgTokensPerSecond: number | null;
}

export interface RecentErrorGroup {
	errorCode: string; // raw value from requests.error_message
	accountId: string | null; // null when no account served the request
	accountName: string | null; // null when account deleted
	provider: string | null; // owning account's provider, null when account deleted
	occurrenceCount: number;
	latestTimestamp: number; // ms epoch
	firstTimestamp: number; // ms epoch
	latestRequestId: string;
	model: string | null;
	statusCode: number | null;
	path: string | null;
	failoverAttempts: number;
	rateLimitedUntil: number | null; // from accounts table, ms epoch
	rateLimitedReason: RateLimitReason | null;
	rateLimitedAt: number | null;
}

// Analytics types
export interface TimePoint {
	ts: number; // period start (ms)
	model?: string; // Optional model name for per-model time series
	requests: number;
	tokens: number;
	costUsd: number;
	planCostUsd: number;
	apiCostUsd: number;
	successRate: number; // 0-100
	errorRate: number; // 0-100
	cacheHitRate: number; // 0-100
	avgResponseTime: number; // ms
	avgTokensPerSecond: number | null;
}

export interface TokenBreakdown {
	inputTokens: number;
	cacheReadInputTokens: number;
	cacheCreationInputTokens: number;
	outputTokens: number;
}

export interface ModelPerformance {
	model: string;
	avgResponseTime: number;
	p95ResponseTime: number;
	errorRate: number;
	avgTokensPerSecond: number | null;
	minTokensPerSecond: number | null;
	maxTokensPerSecond: number | null;
}

export interface AnalyticsResponse {
	meta?: {
		range: string;
		bucket: string;
		cumulative?: boolean;
	};
	totals: {
		requests: number;
		successRate: number;
		activeAccounts: number;
		avgResponseTime: number;
		totalTokens: number;
		totalCostUsd: number;
		planCostUsd: number;
		apiCostUsd: number;
		avgTokensPerSecond: number | null;
		// Fixed-window burn-rate KPIs, independent of the active range/filters.
		// Daily: sum(last 7d) / effectiveDays(≤7). Weekly: sum(last 30d) × 7 / effectiveDays(≤30).
		// effectiveDays is clamped to the actual age of data so thin history doesn't inflate the average.
		// Optional because an older server may not populate them — consumers should `?? 0`.
		avgDailyPlanCostUsd?: number;
		avgWeeklyPlanCostUsd?: number;
		avgDailyApiCostUsd?: number;
		avgWeeklyApiCostUsd?: number;
	};
	timeSeries: TimePoint[];
	tokenBreakdown: TokenBreakdown;
	modelDistribution: Array<{ model: string; count: number }>;
	accountPerformance: Array<{
		name: string;
		requests: number;
		successRate: number;
		planCostUsd: number;
		apiCostUsd: number;
		totalCostUsd: number;
	}>;
	apiKeyPerformance: Array<{
		id: string;
		name: string;
		requests: number;
		successRate: number;
	}>;
	costByModel: Array<{
		model: string;
		costUsd: number;
		requests: number;
		totalTokens?: number;
	}>;
	accountModelUsage: Array<{ account: string; model: string; count: number }>;
	modelPerformance: ModelPerformance[];
}

// Pool status for health check
export interface PoolStatus {
	configured: number; // Total accounts in database
	routable: number; // Available for routing
	paused: number; // Manually or automatically paused
	rate_limited: number; // Temporarily rate-limited
	// Unpaused accounts whose usage window sits at 100%: they still count as
	// routable (no active cooldown), but upstream will reject their requests.
	// Surfaced separately so `routable > 0` stops masking an exhausted pool
	// (incident 2026-07-09).
	usage_exhausted: number;
	next_available_at: string | null; // ISO timestamp when earliest cooldown or usage-window limit clears
}

export interface AffinityRestoreHealth {
	state: "pending" | "restored" | "abandoned" | "skipped";
	recordsRead: number;
	pinsRestored: number;
	durationMs: number | null;
	abandonReason: "read_failed" | "row_cap" | "budget" | null;
}

/** Restart-scoped routing state and monotonic transition counters. */
export interface RoutingHealth {
	affinityRestore?: AffinityRestoreHealth;
	affinityEntries: number;
	routeSuppressionEntries: number;
	routeSuppressionGcSweeps: number;
	transitions: {
		atHomeProtections: number;
		outclassRemaps: {
			crossTier: number;
			sameTier: number;
		};
		failoverRemaps: number;
		snapbackPreservations: number;
	};
}

// Account detail for ?detail=1
export interface AccountDetail {
	name: string;
	status: "available" | "paused" | "rate_limited";
	rate_limited_until: number | null;
	rate_limited_reason: RateLimitReason | null;
	rate_limited_at: number | null;
}

export interface AnthropicDegradedRuntimeHealth {
	schemaVersion: 1;
	bootId: string;
	mode: "off" | "observe" | "enforce";
	diagnosticsEnabled: boolean;
	thresholds: {
		largeRequestTokenThreshold: number;
		largeRequestByteThreshold: number;
		evidenceWindowMs: number;
		quorum: number;
		retryMinMs: number;
		retryFallbackMs: number;
		retryMaxMs: number;
		recoveryWindowMs: number;
		probeLeaseMs: number;
		maxCohorts: number;
	};
	cohorts: {
		total: number;
		byState: {
			collecting: number;
			open: number;
			probing: number;
			recovering: number;
		};
		ageBands: {
			under30Seconds: number;
			from30SecondsTo5Minutes: number;
			atLeast5Minutes: number;
		};
	};
	activeProbes: number;
	attempts: {
		logical: number;
		guard: number;
		local: number;
		physical: number;
	};
	decisions: {
		suppressedSends: number;
		wouldSuppressSends: number;
		probeSends: number;
		wouldProbeSends: number;
	};
	terminals: {
		success: number;
		overload: number;
		suppressed: number;
		failure: number;
		cancelled: number;
		timeout: number;
	};
	droppedEvents: number;
	droppedEvidence: number;
	saturation: boolean;
}

/**
 * Allow-listed, aggregate-only process memory telemetry. All memory values
 * except `uptimeSeconds` are raw bytes. `external` includes `arrayBuffers`,
 * so consumers must keep both fields separate rather than summing them into
 * an invented native-memory metric.
 */
export interface MemoryMaintenanceOwnerSnapshot {
	workersAcquired: number;
	workersRetired: number;
	/** Live logical worker leases; not a native thread census. */
	workersLive: number;
	objectUrlsAcquired: number;
	objectUrlsRevoked: number;
	objectUrlsLive: number;
	activeJobs: number;
	queuedJobs: number;
	closing: boolean;
	retiring: boolean;
	held: boolean;
}

export interface MemorySnapshot {
	rss: number;
	heapTotal: number;
	heapUsed: number;
	external: number;
	arrayBuffers: number;
	startupRss: number;
	peakRss: number;
	rssGrowth: number;
	uptimeSeconds: number;
	/** Cheap JSC counters, independently reported; never added to process fields. */
	jsc?: {
		heapSize: number;
		current: number;
		peak: number;
		currentCommit: number;
		peakCommit: number;
		pageFaults: number;
	};
	lifecycle?: {
		bodyAdmission?: {
			activeLeases: number;
			reservedBytes: number;
			queuedRequests: number;
		};
		trackedStreams?: number;
		pendingRequests?: number;
		maintenance?: {
			periodic?: MemoryMaintenanceOwnerSnapshot;
			compaction?: MemoryMaintenanceOwnerSnapshot;
		};
		/** payloadBytesPending includes queued AND running payload jobs; it is an estimate. */
		writer?: {
			metadataQueuedJobs: number;
			payloadQueuedJobs: number;
			payloadBytesPending: number;
		};
	};
}

/**
 * One provider's upstream HTTP reachability, as seen by this process.
 * - `unreachable`: the last `unreachableAfter` or more fetches failed before
 *   the upstream sent any HTTP answer, and the latest failure is inside the
 *   window.
 * - `reachable`: not unreachable, and an HTTP answer (any status) arrived
 *   inside the window.
 * - `unknown`: neither; usually no recent traffic.
 */
export interface UpstreamTransportProviderHealth {
	state: "reachable" | "unreachable" | "unknown";
	/** HTTP answers of any status inside the window. */
	responses: number;
	/** Fetches that failed on their own (DNS, connect, TLS, reset, header timeout) inside the window. */
	failures: number;
	/** Failures since the last HTTP answer, not limited to the window. */
	consecutiveFailures: number;
	lastResponseAt: string | null;
	lastFailureAt: string | null;
	/** Short error code token (e.g. "ConnectionRefused"); never an error message. */
	lastFailureCode: string | null;
}

/**
 * Restart-scoped, process-local upstream HTTP reachability, keyed by account
 * provider name. Fetches the router or client aborted are counted as neither.
 * Codex WebSocket transports are not covered.
 */
export interface UpstreamTransportHealth {
	windowMs: number;
	unreachableAfter: number;
	/** Provider names whose state is `unreachable`, sorted. */
	unreachable: string[];
	providers: Record<string, UpstreamTransportProviderHealth>;
}

// Health check response
export interface HealthResponse {
	handoff?: { protocol: "quiesce-v1"; pid: number };
	status: string;
	accounts: number;
	timestamp: string;
	strategy: string;
	// Git short SHA the running binary was built from, or null if unknown
	// (e.g. dev runs outside a compiled binary). Lets a deploy be verified
	// over HTTP without trusting the binary filename. Nullable per the
	// fork's getGitSha(); upstream's build-provenance fields below report
	// "unknown" (never null) for the same not-set case.
	version?: string;
	git_sha?: string | null;
	/**
	 * Additional build-time provenance from upstream. Populated from env vars
	 * injected by the Dockerfile at build time:
	 *   - git_ref: branch / tag name (e.g. "main", "deploy/2026-07-30"),
	 *     or "unknown" if not set.
	 *   - build_date: RFC 3339 timestamp the image was built, or "unknown".
	 */
	git_ref?: string;
	build_date?: string;
	distribution?: {
		identity: string | null;
		producer: "startupbros" | "tombii" | null;
		artifactMode: "managed-source" | "docker" | "package" | "binary" | null;
		proven: boolean;
		reason: string;
	};
	pool?: PoolStatus;
	/**
	 * The HTTPS origin the guard serves the dashboard on over Tailscale, or
	 * null. A dashboard opened elsewhere links to it from the API key dialog,
	 * since an allowed Tailscale login there needs no key.
	 */
	tailscaleDashboardOrigin?: string | null;
	routing?: RoutingHealth;
	/**
	 * Where the running backend's route profiles came from. With a file source,
	 * compare sha256 with the file to see whether an edit is loaded;
	 * status last_good means the file could not be used (the reason is in the
	 * backend log, never here: /health is unauthenticated and the reason names
	 * a path). fallbackReady false means a later broken edit has no copy to
	 * fall back to.
	 */
	routeProfiles?: {
		source: "none" | "env" | "file" | "database";
		status: "ok" | "last_good";
		count: number;
		sha256?: string;
		fallbackReady?: boolean;
		/** Database source: the stored revision in force (#971). */
		revision?: number;
		/** Database source: this variable is still set but no longer read. */
		ignored?: "env" | "file";
	};
	accounts_detail?: Array<AccountDetail>;
	runtime?: {
		asyncWriter?: {
			healthy: boolean;
			failureCount: number;
			queuedJobs: number;
		};
		usageWorker?: {
			state: string;
		};
		anthropicDegraded?: AnthropicDegradedRuntimeHealth;
		upstreamTransport?: UpstreamTransportHealth;
		memory?: MemorySnapshot;
		bodyAdmission?: {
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
		storage?: {
			integrity?: {
				status: "ok" | "corrupt" | "unchecked" | "running";
				runningKind: IntegrityCheckKind | null;
				lastCheckAt: string | null;
				lastError: string | null;
				lastQuickCheckAt: string | null;
				lastQuickResult: "ok" | "corrupt" | null;
				lastFullCheckAt: string | null;
				lastFullResult: "ok" | "corrupt" | null;
			};
			retention?: {
				lastSuccessAt: string | null;
				lastError: string | null;
				lastErrorAt: string | null;
			};
			/** `FullDiskStatus`, with its times as ISO strings. */
			fullDisk?: {
				logFile: {
					suspended: boolean;
					dropped: number;
					failures: number;
					lastError: string | null;
					lastErrorAt: string | null;
				} | null;
				startReserveArmed: boolean | null;
				uncaughtErrors: {
					count: number;
					lastError: string | null;
					lastErrorAt: string | null;
				} | null;
			};
		};
	};
}

// Config types
export interface ConfigResponse {
	lb_strategy: string;
	port: number;
	sessionDurationMs: number;
	tls_enabled: boolean;
	system_prompt_cache_ttl_1h: boolean;
	usage_throttling_five_hour_enabled: boolean;
	usage_throttling_weekly_enabled: boolean;
}

export interface StrategyUpdateRequest {
	strategy: string;
}
