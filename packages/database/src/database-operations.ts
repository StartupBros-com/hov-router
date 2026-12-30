import { Database } from "bun:sqlite";
import { stat } from "node:fs/promises";
import { dirname } from "node:path";
import type { RuntimeConfig } from "@hov-router/config";
import type {
	CacheFlightCohortSealReceipt,
	Disposable,
	TurnEvidence,
	WindowTokenAggregate,
} from "@hov-router/core";
import {
	deriveExtraUsageHolds,
	PAUSE_REASON_NEEDS_REAUTH,
	sameExtraUsageHolds,
	shouldNarrowBilledHold,
	TIME_CONSTANTS,
} from "@hov-router/core";
import { COMMAND_NAME, PRODUCT_NAME } from "@hov-router/core/product-identity";
import { Logger } from "@hov-router/logger";
import type {
	Account,
	AgentAttributionSource,
	Combo,
	ComboEnrollmentRule,
	ComboFamily,
	ComboFamilyAssignment,
	ComboFamilyPolicyApplyResult,
	ComboFamilyPolicyChanges,
	ComboFamilyPolicyUpdateInput,
	ComboMembershipExclusion,
	ComboMembershipExclusionCreateInput,
	ComboRoutingPolicySnapshot,
	ComboSlot,
	ComboWithSlots,
	ExtraUsageHoldInputs,
	ExtraUsageHoldState,
	FamilyAliasPolicyApplyInput,
	FamilyAliasPolicyApplyResult,
	FamilyAliasPolicyPreview,
	FamilyAliasPolicyPreviewInput,
	GuardedModelMappingsWriteInput,
	GuardedModelMappingsWriteResult,
	IntegrityStatus,
	ProjectAttributionSource,
	RateLimitReason,
	RouteProvenance,
	StrategyStore,
} from "@hov-router/types";
import { BunSqlAdapter } from "./adapters/bun-sql-adapter";
import type { CleanupPacer } from "./cleanup-pacing";
import { ensurePrivateDir, restrictDbFiles } from "./file-modes";
import { EMBEDDED_INCREMENTAL_VACUUM_WORKER_CODE } from "./inline-incremental-vacuum-worker";
import { EMBEDDED_READER_WORKER_CODE } from "./inline-reader-worker";
import { EMBEDDED_VACUUM_WORKER_CODE } from "./inline-vacuum-worker";
import {
	integrityStatusPath,
	type PersistedIntegrityStatus,
	readIntegrityStatusFile,
	writeIntegrityStatusFile,
} from "./integrity-status-file";
import {
	type MaintenanceWorkerOptions,
	MaintenanceWorkerOwner,
} from "./maintenance-worker-owner";
import { ensureSchema, runMigrations } from "./migrations";
import {
	readMultiInstanceMode,
	runStartupGuard,
	startHeartbeatLoop,
} from "./multi-instance-guard";
import {
	OffThreadReader,
	OffThreadWriter,
	type WorkerPragma,
} from "./off-thread-reader";
import { resolveDbPath } from "./paths";
import { keepWalFilesOnClose } from "./persistent-wal";
import { assertNotPostgresUrl } from "./postgres-refusal";
import {
	AccountRepository,
	type ClearedRateLimit,
	type MarkAccountRateLimitedResult,
	type PublishedPublicValueRow,
} from "./repositories/account.repository";
import { AgentPreferenceRepository } from "./repositories/agent-preference.repository";
import { ApiKeyRepository } from "./repositories/api-key.repository";
import {
	CacheFlightRecorderRepository,
	type MarkIncompleteOptions,
} from "./repositories/cache-flight-recorder.repository";
import { CodexResetCreditsRepository } from "./repositories/codex-reset-credits.repository";
import { CodexResetRedemptionsRepository } from "./repositories/codex-reset-redemptions.repository";
import { ComboRepository } from "./repositories/combo.repository";
import { DeviceSetupJobRepository } from "./repositories/device-setup-job.repository";
import { MemberNoticesRepository } from "./repositories/member-notices.repository";
import {
	ModelRouteBindingRepository,
	type StoredModelRouteBinding,
} from "./repositories/model-route-binding.repository";
import { OAuthRepository } from "./repositories/oauth.repository";
import {
	type RequestData,
	RequestRepository,
} from "./repositories/request.repository";
import {
	RouteProfileConfigRepository,
	type SaveRouteProfileConfigInput,
	type StoredRouteProfileConfig,
} from "./repositories/route-profile-config.repository";
import {
	type RoutingAttemptData,
	RoutingAttemptRepository,
	type RoutingAttemptSummaryWindow,
} from "./repositories/routing-attempt.repository";
import { ServerToolReplayIssuanceRepository } from "./repositories/server-tool-replay-issuance.repository";
import { StatsRepository } from "./repositories/stats.repository";
import { UsageHistoryRepository } from "./repositories/usage-history.repository";
import type {
	CloseWindowInput,
	ListWindowsOptions,
	OpenWindowInput,
	RevalueWindowInput,
	StaleClosedWindows,
	UsageWindow,
	WindowLimitCycles,
} from "./repositories/usage-windows.repository";
import { UsageWindowsRepository } from "./repositories/usage-windows.repository";
import { withDatabaseRetry } from "./retry";
import {
	formatSlowSqlStatement,
	SqliteStatementTimer,
	type SqlWindowSummary,
} from "./sqlite-statement-timing";
import { DB_WORKER_THREAD_NAMES } from "./worker-thread-names";

export interface DatabaseConfig {
	/** Enable WAL (Write-Ahead Logging) mode for better concurrency */
	walMode?: boolean;
	/** SQLite busy timeout in milliseconds */
	busyTimeoutMs?: number;
	/** Cache size in pages (negative value = KB) */
	cacheSize?: number;
	/** Synchronous mode: OFF, NORMAL, FULL */
	synchronous?: "OFF" | "NORMAL" | "FULL";
	/** Memory-mapped I/O size in bytes */
	mmapSize?: number;
	/** Retry configuration for database operations */
	retry?: DatabaseRetryConfig;
	/** Page size in bytes - default 2048 (2KB), recommend 4096 (4KB) for better memory efficiency */
	pageSize?: number;
}

export interface DatabaseRetryConfig {
	/** Maximum number of retry attempts for database operations */
	attempts?: number;
	/** Initial delay between retries in milliseconds */
	delayMs?: number;
	/** Backoff multiplier for exponential backoff */
	backoff?: number;
	/** Maximum delay between retries in milliseconds */
	maxDelayMs?: number;
}

/**
 * SQLite's `busy_timeout` PRAGMA takes a signed 32-bit integer. A value
 * above `Number.isInteger`'s (unbounded) range overflows to a non-positive
 * timeout, which silently disables lock waiting instead of erroring. This
 * mirrors the 300000ms (5 minute) ceiling already enforced on
 * `RuntimeConfig.database.busyTimeoutMs` by `validateDatabaseConfig` in
 * packages/config/src/index.ts — applied here too since `DatabaseOperations`
 * can be constructed directly with a `DatabaseConfig` that never passes
 * through that validator, and is well under the true int32 max
 * (2147483647) so it is never itself a source of overflow.
 */
const MAX_BUSY_TIMEOUT_MS = 300_000;

/**
 * Validates operator-supplied SQLite PRAGMA config values. Pure: no I/O, no
 * side effects, throws `Error` on the first invalid field. Must be called
 * BEFORE `new Database(...)` opens the handle and before any PRAGMA runs —
 * see the constructor for why (validating mid-flight, as `configureSqlite()`
 * used to, let bad input persist `journal_mode = WAL` to disk and leave an
 * unclosed handle when the constructor threw).
 */
function validateSqliteConfig(config: DatabaseConfig): void {
	if (config.busyTimeoutMs !== undefined) {
		if (
			!Number.isSafeInteger(config.busyTimeoutMs) ||
			config.busyTimeoutMs < 0 ||
			config.busyTimeoutMs > MAX_BUSY_TIMEOUT_MS
		) {
			throw new Error(
				`Invalid busyTimeoutMs: ${config.busyTimeoutMs} (must be a safe integer between 0 and ${MAX_BUSY_TIMEOUT_MS})`,
			);
		}
	}

	if (config.cacheSize !== undefined) {
		if (!Number.isSafeInteger(config.cacheSize)) {
			throw new Error(
				`Invalid cacheSize: ${config.cacheSize} (must be an integer)`,
			);
		}
	}

	// Default ONLY when the raw value is undefined. A present-but-falsy value
	// ("", null, 0) must fall through to the type/allowlist checks below
	// instead of silently becoming "FULL" — that used to happen via
	// `config.synchronous || "FULL"`, which treats any falsy input as "not
	// specified".
	const rawSync: unknown =
		config.synchronous === undefined ? "FULL" : config.synchronous;
	if (typeof rawSync !== "string" || !/^(OFF|NORMAL|FULL)$/.test(rawSync)) {
		throw new Error(
			`Invalid synchronous mode: ${JSON.stringify(config.synchronous)} (must be OFF, NORMAL, or FULL)`,
		);
	}

	if (config.mmapSize !== undefined) {
		if (!Number.isSafeInteger(config.mmapSize) || config.mmapSize < 0) {
			throw new Error(
				`Invalid mmapSize: ${config.mmapSize} (must be a non-negative integer)`,
			);
		}
	}

	// SQLite only supports page sizes that are a power of two in [512, 65536].
	if (config.pageSize !== undefined) {
		const p = config.pageSize;
		if (
			!Number.isSafeInteger(p) ||
			p < 512 ||
			p > 65536 ||
			(p & (p - 1)) !== 0
		) {
			throw new Error(
				`Invalid pageSize: ${p} (must be a power of two between 512 and 65536)`,
			);
		}
	}
}

/**
 * The settings SQLite keeps per connection, so every read-write connection on
 * the database file needs them. A connection opened anywhere else (a worker)
 * otherwise runs Bun's compile defaults: synchronous=FULL and a 1000-page
 * autocheckpoint (#624, #669). Shared by the main connection and the writer
 * thread; validated by `validateSqliteConfig()` before it gets here.
 */
export function connectionPragmas(config: DatabaseConfig): WorkerPragma[] {
	const pragmas: WorkerPragma[] = [];
	if (config.busyTimeoutMs !== undefined)
		pragmas.push({ sql: `PRAGMA busy_timeout = ${config.busyTimeoutMs}` });
	if (config.cacheSize !== undefined)
		pragmas.push({ sql: `PRAGMA cache_size = ${config.cacheSize}` });
	// Synchronous mode (more conservative for distributed filesystems). Default
	// to FULL for safety, mirroring `validateSqliteConfig()`'s defaulting.
	pragmas.push({
		sql: `PRAGMA synchronous = ${config.synchronous === undefined ? "FULL" : config.synchronous}`,
	});
	// Memory-mapped I/O. `mmap_size = 0` is the SQLite-defined way to *disable*
	// mmap, so 0 is a meaningful setting, not "no preference". Gating this on
	// `> 0` once let the default `mmapSize: 0` fall through to bun:sqlite's
	// built-in default (~15 GiB observed on a 15 GiB DB), which maps the whole
	// file; a full-DB VACUUM then walked every page and the cgroup OOM-killed
	// the process. Issue it whenever the operator specified a value.
	if (config.mmapSize !== undefined)
		pragmas.push({
			sql: `PRAGMA mmap_size = ${config.mmapSize}`,
			bestEffort: true,
		});
	// Additional optimizations for distributed filesystems
	pragmas.push(
		{ sql: "PRAGMA temp_store = MEMORY" },
		{ sql: "PRAGMA foreign_keys = ON" },
		// WAL checkpointing is handled entirely OFF the serving thread.
		// Autocheckpoint runs a synchronous PASSIVE checkpoint inside the
		// committing connection whenever the WAL crosses the threshold; because
		// PASSIVE can't reset the WAL while any reader holds frames, the WAL
		// grows large and each such checkpoint did hundreds of ms of synchronous
		// I/O on the main thread (~250-290ms "Event loop blocked" WARNs). With
		// autocheckpoint off, the off-thread optimize tick reclaims the WAL via
		// wal_checkpoint(TRUNCATE) with busy_timeout=0 (see runOptimize in
		// incremental-vacuum-worker.ts).
		{ sql: "PRAGMA wal_autocheckpoint = 0" },
	);
	return pragmas;
}

/**
 * Apply SQLite pragmas for optimal performance on distributed filesystems.
 *
 * Assumes `config` has already passed `validateSqliteConfig()` — called by
 * the constructor before this function runs, so every value interpolated
 * into a PRAGMA string below is known-safe.
 *
 * Note: `PRAGMA integrity_check` is NOT run here. The check is moved to a
 * background worker (see `packages/proxy/src/integrity-scheduler.ts`) so it
 * doesn't gate startup — on a multi-GB DB it can block the event loop for
 * tens of seconds. The scheduler runs `quick_check` every few hours and a
 * full `integrity_check` daily, surfacing corruption through `/api/storage`
 * and the dashboard "Storage Integrity" card.
 */
function configureSqlite(db: Database, config: DatabaseConfig): void {
	try {
		// MUST be the first write-affecting PRAGMA. SQLite's auto_vacuum
		// mode is locked in the DB header at first-write time. Anything that
		// causes pages to be allocated (notably `PRAGMA journal_mode = WAL`
		// below) BEFORE this call would leave a fresh DB stuck at
		// auto_vacuum=NONE. For DBs created prior to this change the PRAGMA
		// is a no-op (rejected on non-empty mode-0 DBs); the migration
		// happens via `bootstrapAutoVacuum()` at server startup.
		//
		// We ONLY issue the PRAGMA when the current mode is 0. SQLite quietly
		// allows mode 1 (FULL) → mode 2 (INCREMENTAL) transitions without a
		// VACUUM — issuing the PRAGMA unconditionally would silently rewrite
		// an operator's `auto_vacuum=FULL` choice, which is a behavior change
		// Greptile flagged on the original PR. (Greptile #230)
		const currentMode = (
			db.query("PRAGMA auto_vacuum").get() as { auto_vacuum: number }
		).auto_vacuum;
		if (currentMode === 0) {
			db.exec("PRAGMA auto_vacuum = INCREMENTAL");
		}

		// Enable WAL mode for better concurrency (with error handling)
		if (config.walMode !== false) {
			let walOn = false;
			try {
				const result = db.query("PRAGMA journal_mode = WAL").get() as {
					journal_mode: string;
				};
				walOn = result.journal_mode === "wal";
				if (!walOn) {
					console.warn(
						"Failed to enable WAL mode, falling back to DELETE mode",
					);
					db.run("PRAGMA journal_mode = DELETE");
				}
			} catch (error) {
				console.warn("WAL mode failed, using DELETE mode:", error);
				db.run("PRAGMA journal_mode = DELETE");
			}
			// A stop must leave the WAL index allocated, or the next start
			// cannot open the database on a full disk (#827).
			if (walOn) keepWalFilesOnClose(db);
		}

		// Set page size (only effective before any data is written, or after VACUUM)
		if (config.pageSize !== undefined) {
			const currentPageSize = (
				db.query("PRAGMA page_size").get() as { page_size: number }
			).page_size;
			if (currentPageSize !== config.pageSize) {
				db.run(`PRAGMA page_size = ${config.pageSize}`);
			}
		}

		for (const pragma of connectionPragmas(config)) {
			try {
				db.run(pragma.sql);
			} catch (error) {
				if (!pragma.bestEffort) throw error;
				console.warn(`Failed to apply ${pragma.sql}:`, error);
			}
		}
	} catch (error) {
		console.error("Database configuration failed:", error);
		throw new Error(`Failed to configure SQLite database: ${error}`, {
			cause: error,
		});
	}
}

/**
 * After this many consecutive `incrementalVacuum()` ticks fail to claim
 * the writer slot, the per-tick console.warn escalates to a louder
 * "sustained-busy" line. 3 ticks = 3 hours of missed reclamation, which
 * is the threshold where free pages start growing noticeably on a
 * write-heavy DB. (Greptile #230)
 */
const INC_VAC_SKIP_ESCALATE_AT = 3;

/**
 * Recompute the collapsed integrity `status` / `lastError` from the per-probe
 * verdicts. Order: any corrupt result wins.
 */
function collapseIntegrityStatus(next: IntegrityStatus): void {
	const fullCorrupt = next.lastFullResult === "corrupt";
	const quickCorrupt = next.lastQuickResult === "corrupt";
	if (fullCorrupt || quickCorrupt) {
		next.status = "corrupt";
		next.lastError =
			next.lastFullError ?? next.lastQuickError ?? "integrity check failed";
	} else if (next.lastQuickResult === "ok" || next.lastFullResult === "ok") {
		next.status = "ok";
		next.lastError = null;
	} else {
		next.status = "unchecked";
		next.lastError = null;
	}
}

/**
 * DatabaseOperations using Repository Pattern
 * Provides a clean, organized interface for database operations
 *
 * Backed by SQLite. Most public methods are async.
 */
export class DatabaseOperations implements StrategyStore, Disposable {
	private adapter: BunSqlAdapter;
	/** Raw bun:sqlite Database */
	private sqliteDb?: Database;
	/** Times every main-thread statement on sqliteDb (#606) */
	private sqlTiming?: SqliteStatementTimer;
	/** Resolved path to the SQLite DB file — used by the vacuum worker */
	private resolvedDbPath?: string;
	/**
	 * auto_vacuum mode as it was on disk when this handle was opened, captured
	 * BEFORE `configureSqlite()` issues its own `PRAGMA auto_vacuum =
	 * INCREMENTAL`. SQLite quirk: that PRAGMA flips the connection-local view
	 * to the requested value even though the on-disk header can't change
	 * without a VACUUM — so a later `PRAGMA auto_vacuum` query on this
	 * connection returns the requested value, not the persisted one. Used by
	 * `bootstrapAutoVacuum()` to decide whether a migration VACUUM is actually
	 * needed. (Greptile #230)
	 */
	private originalAutoVacuumMode?: number;
	/** Prevents concurrent compact() calls from spawning multiple vacuum workers */
	private compacting = false;
	private readonly requestsDeletedListeners = new Set<() => void>();
	private tableRowCounts?: {
		rows: Array<{ name: string; rowCount: number; dataBytes?: number }>;
		expiresAt: number;
	};
	private tableRowCountsPending?: Promise<
		Array<{ name: string; rowCount: number; dataBytes?: number }>
	>;
	/** Stop function returned by the multi-instance guard's heartbeat loop. */
	private heartbeatStop: (() => Promise<void>) | null = null;
	/** Memoized in-flight or completed startup guard + heartbeat init promise. */
	private initPromise?: Promise<void>;
	/** Set when retireInstanceHeartbeat() runs so an in-flight init cannot start a new timer. */
	private heartbeatRetired = false;
	/**
	 * Hourly `incrementalVacuum()` ticks that bailed because the worker
	 * couldn't claim the writer slot (SQLITE_BUSY). Bumped on every failure,
	 * reset on every success. Once it crosses `INC_VAC_SKIP_ESCALATE_AT` we
	 * upgrade the per-tick `console.warn` to a louder warning so an operator
	 * notices the DB isn't reclaiming pages — without that, sustained write
	 * activity at tick time could leave free pages unreclaimed indefinitely.
	 * (Greptile #230)
	 */
	private incVacuumConsecutiveSkips = 0;
	private runtime?: RuntimeConfig;
	private dbConfig: DatabaseConfig;
	private retryConfig: DatabaseRetryConfig;
	/** Cached integrity check status; surfaced via /api/storage and /health. */
	private integrityStatus: IntegrityStatus = {
		status: "unchecked",
		runningKind: null,
		lastCheckAt: null,
		lastError: null,
		lastQuickCheckAt: null,
		lastQuickResult: null,
		lastQuickError: null,
		lastFullCheckAt: null,
		lastFullResult: null,
		lastFullError: null,
		lastQuickSkipReason: null,
		lastFullSkipReason: null,
	};
	/** Where integrityStatus is saved so it survives a restart (SQLite only). */
	private integrityStatusFile?: string;
	/** Serializes saves, so the file always ends on the latest results. */
	private integrityStatusSave: Promise<void> = Promise.resolve();

	// Repositories
	private accounts: AccountRepository;
	private requests: RequestRepository;
	private routingAttempts: RoutingAttemptRepository;
	private oauth: OAuthRepository;
	private stats: StatsRepository;
	private agentPreferences: AgentPreferenceRepository;
	private apiKeys: ApiKeyRepository;
	private combo: ComboRepository;
	private routeProfileConfig: RouteProfileConfigRepository;
	private modelRouteBindings: ModelRouteBindingRepository;
	private deviceSetupJobs: DeviceSetupJobRepository;
	private serverToolReplayIssuance: ServerToolReplayIssuanceRepository;
	private codexResetCredits: CodexResetCreditsRepository;
	private codexResetRedemptions: CodexResetRedemptionsRepository;
	private memberNotices: MemberNoticesRepository;
	private usageHistory: UsageHistoryRepository;
	private usageWindows: UsageWindowsRepository;
	private cacheFlightRecorder: CacheFlightRecorderRepository;

	private maintenanceOwner: MaintenanceWorkerOwner;
	private compactionOwner: MaintenanceWorkerOwner;
	private closePromise?: Promise<void>;
	private offThreadReader?: OffThreadReader;
	/** Short reads a page waits on, kept out of the bulk reader's queue (#709). */
	private interactiveReader?: OffThreadReader;
	private offThreadWriter?: OffThreadWriter;
	private closing = false;

	constructor(
		dbPath?: string,
		dbConfig?: DatabaseConfig,
		retryConfig?: DatabaseRetryConfig,
		maintenanceOptions?: MaintenanceWorkerOptions,
	) {
		assertNotPostgresUrl();
		this.maintenanceOwner = new MaintenanceWorkerOwner(
			new URL("./incremental-vacuum-worker.ts", import.meta.url).href,
			{
				embeddedCode: EMBEDDED_INCREMENTAL_VACUUM_WORKER_CODE,
				threadName: DB_WORKER_THREAD_NAMES.incrementalVacuum,
				...maintenanceOptions,
			},
		);
		this.compactionOwner = new MaintenanceWorkerOwner(
			new URL("./vacuum-worker.ts", import.meta.url).href,
			{
				embeddedCode: EMBEDDED_VACUUM_WORKER_CODE,
				threadName: DB_WORKER_THREAD_NAMES.compaction,
				jobTimeoutMs: 30 * 60_000,
				maxPendingJobs: 0,
			},
		);
		// Default database configuration optimized for distributed filesystems.
		// cacheSize kept in sync with the runtime-config default in
		// packages/config/src/index.ts (256 MiB, negative = KiB): a big enough
		// page cache keeps hot B-tree pages of large request tables resident
		// instead of missing cache on cold pages -- synchronous disk I/O the
		// AsyncDbWriter can't subdivide (one atomic db.run), which shows up as
		// event-loop blips during write bursts. The runtime config normally
		// overrides this fallback. (Source: d4rken/clankermux@763ffa72)
		this.dbConfig = {
			walMode: true,
			busyTimeoutMs: 10000,
			cacheSize: -262144,
			synchronous: "FULL",
			mmapSize: 0,
			pageSize: 2048,
			...dbConfig,
		};

		this.retryConfig = {
			attempts: 3,
			delayMs: 100,
			backoff: 2,
			maxDelayMs: 5000,
			...retryConfig,
		};

		const resolvedPath = dbPath ?? resolveDbPath();
		this.resolvedDbPath = resolvedPath;

		// Ensure the directory exists. A directory created here is 0700; an
		// existing one keeps its mode (it may hold other files).
		ensurePrivateDir(dirname(resolvedPath));

		// Validate operator-supplied PRAGMA config BEFORE opening the handle.
		// `configureSqlite()` used to validate mid-flight, after
		// `auto_vacuum`/`journal_mode = WAL` had already executed — WAL mode
		// persists to disk immediately, so a bad value would leave that
		// mutation on disk and throw out of the constructor with an unclosed
		// handle. Validating here guarantees neither happens on bad input.
		validateSqliteConfig(this.dbConfig);

		this.sqliteDb = new Database(resolvedPath, { create: true });
		// Time statements on the handle itself, before anything else runs on
		// it: the adapter and its direct SQLite callers share it, and
		// each of its calls blocks the event loop (#606).
		const sqlTimingLog = new Logger("SqlTiming");
		this.sqlTiming = new SqliteStatementTimer({
			onSlow: (sample) => sqlTimingLog.warn(formatSlowSqlStatement(sample)),
		});
		this.sqlTiming.instrument(this.sqliteDb);

		// The accounts table stores credentials as plaintext TEXT, and
		// bun:sqlite creates the file at the umask default (0644 under 022).
		// Before configureSqlite, which turns WAL on: SQLite gives a new -wal
		// and -shm the main file's mode, so they are born 0600.
		if (resolvedPath !== ":memory:") restrictDbFiles(resolvedPath);

		try {
			// Capture the persisted auto_vacuum mode BEFORE configureSqlite's
			// leading PRAGMA flips the connection-local view. See the field
			// docstring for the SQLite quirk this works around. (Greptile #230)
			this.originalAutoVacuumMode = (
				this.sqliteDb.query("PRAGMA auto_vacuum").get() as {
					auto_vacuum: number;
				}
			).auto_vacuum;

			configureSqlite(this.sqliteDb, this.dbConfig);

			ensureSchema(this.sqliteDb);
			runMigrations(this.sqliteDb, resolvedPath);
		} catch (error) {
			// Post-open setup failed — close the handle rather than leaking it
			// out of a throwing constructor, which the caller has no reference
			// to clean up.
			this.sqliteDb.close();
			this.sqliteDb = undefined;
			throw error;
		}

		if (resolvedPath !== ":memory:") {
			this.restoreIntegrityStatus(resolvedPath);
		}

		this.adapter = new BunSqlAdapter(this.sqliteDb);
		if (
			resolvedPath !== ":memory:" &&
			!["0", "false", "off"].includes(
				process.env.HOV_ROUTER_DB_READER_WORKER?.toLowerCase() ?? "",
			)
		) {
			const readerOptions = {
				dbPath: resolvedPath,
				busyTimeoutMs: this.dbConfig.busyTimeoutMs ?? 10000,
				embeddedCode: EMBEDDED_READER_WORKER_CODE,
				sourceUrl: new URL("./reader-worker.ts", import.meta.url).href,
			};
			this.offThreadReader = new OffThreadReader({
				...readerOptions,
				threadName: DB_WORKER_THREAD_NAMES.bulkReader,
			});
			this.adapter.setOffThreadReader(this.offThreadReader);
			this.interactiveReader = new OffThreadReader({
				...readerOptions,
				label: "interactive reader",
				threadName: DB_WORKER_THREAD_NAMES.interactiveReader,
			});
			this.adapter.setOffThreadReader(this.interactiveReader, "interactive");
		}

		this.accounts = new AccountRepository(this.adapter);
		this.requests = new RequestRepository(this.adapter);
		this.routingAttempts = new RoutingAttemptRepository(this.adapter);
		this.oauth = new OAuthRepository(this.adapter);
		this.stats = new StatsRepository(this.adapter);
		this.agentPreferences = new AgentPreferenceRepository(this.adapter);
		this.apiKeys = new ApiKeyRepository(this.adapter);
		this.combo = new ComboRepository(this.adapter);
		this.routeProfileConfig = new RouteProfileConfigRepository(this.adapter);
		this.modelRouteBindings = new ModelRouteBindingRepository(this.adapter);
		this.deviceSetupJobs = new DeviceSetupJobRepository(this.adapter);
		this.serverToolReplayIssuance = new ServerToolReplayIssuanceRepository(
			this.adapter,
		);
		this.codexResetCredits = new CodexResetCreditsRepository(this.adapter);
		this.codexResetRedemptions = new CodexResetRedemptionsRepository(
			this.adapter,
		);
		this.memberNotices = new MemberNoticesRepository(this.adapter);
		this.usageHistory = new UsageHistoryRepository(this.adapter);
		this.usageWindows = new UsageWindowsRepository(this.adapter);
		this.cacheFlightRecorder = new CacheFlightRecorderRepository(this.adapter);
	}

	/**
	 * Start the multi-instance guard and heartbeat loop. Call after construction.
	 * Idempotent: concurrent and repeat calls share one initialization promise so
	 * only a single heartbeat timer is ever started. Failed attempts clear the
	 * memoized promise so callers can retry.
	 */
	initializeAsync(): Promise<void> {
		if (this.closing) return Promise.resolve();
		if (this.initPromise) return this.initPromise;

		const pending = this.runInitializeAsync();
		this.initPromise = pending;
		void pending.catch(() => {
			if (this.initPromise === pending) {
				this.initPromise = undefined;
			}
		});
		return pending;
	}

	private async runInitializeAsync(): Promise<void> {
		// Run the multi-instance guard after migrations so the heartbeat table
		// exists before we probe it. SQLite migrations are synchronous so they
		// were applied inside the constructor.
		// Default mode is "warn" — see #351.
		const mode = readMultiInstanceMode();
		await runStartupGuard(this.adapter, { mode });
		if (this.closing || this.heartbeatRetired) return;
		// Start the heartbeat loop so this instance's row is refreshed
		// while it lives. The stopper is invoked from close() or
		// retireInstanceHeartbeat().
		this.heartbeatStop = startHeartbeatLoop(this.adapter, {
			isClosing: () => this.closing,
		});
	}

	/**
	 * Move adapter writes onto their own SQLite connection in a worker (#676).
	 * A commit's fsync, and any wait for another connection's write lock, then
	 * blocks that thread instead of the serving event loop. From here on the
	 * main connection is `query_only`, so call this after startup maintenance
	 * that writes through the raw handle (bootstrapAutoVacuum). Needs WAL:
	 * without it the two connections lock each other out on every commit.
	 * Opt out with HOV_ROUTER_DB_WRITER_WORKER=0. Returns whether writes
	 * now run off-thread.
	 */
	startWriterThread(): boolean {
		if (this.offThreadWriter) return this.adapter.writerAttached();
		const db = this.sqliteDb;
		const dbPath = this.resolvedDbPath;
		if (this.closing || !db || !dbPath || dbPath === ":memory:") return false;
		if (
			["0", "false", "off"].includes(
				process.env.HOV_ROUTER_DB_WRITER_WORKER?.toLowerCase() ?? "",
			)
		)
			return false;
		const journal = db
			.query<{ journal_mode: string }, []>("PRAGMA journal_mode")
			.get()?.journal_mode;
		if (journal?.toLowerCase() !== "wal") return false;
		this.offThreadWriter = new OffThreadWriter({
			dbPath,
			busyTimeoutMs: this.dbConfig.busyTimeoutMs ?? 10000,
			// The main connection's settings, except a 16 MiB page cache and no
			// mmap: the writer only walks the B-tree paths its inserts touch, and
			// a second 256 MiB cache or mapping would add to the native RSS
			// high-water (#337). The other workers run mmap_size=0 for the same
			// reason.
			pragmas: connectionPragmas({
				...this.dbConfig,
				cacheSize: -16384,
				mmapSize: 0,
			}),
			embeddedCode: EMBEDDED_READER_WORKER_CODE,
			sourceUrl: new URL("./reader-worker.ts", import.meta.url).href,
			threadName: DB_WORKER_THREAD_NAMES.writer,
		});
		this.adapter.setWriter(this.offThreadWriter);
		return true;
	}

	setRuntimeConfig(runtime: RuntimeConfig): void {
		this.runtime = runtime;

		if (runtime.database?.retry) {
			this.retryConfig = {
				...this.retryConfig,
				...runtime.database.retry,
			};
		}
	}

	/**
	 * Get the underlying BunSqlAdapter for direct queries.
	 * Use this for direct SQL queries.
	 */
	getAdapter(): BunSqlAdapter {
		return this.adapter;
	}

	/**
	 * Main-thread SQL time since the previous call, for the event-loop stall
	 * monitor (#606). Null when no statement timer is attached.
	 */
	drainSqlTimingWindow(): SqlWindowSummary | null {
		return this.sqlTiming?.drainWindow() ?? null;
	}

	async runQuickIntegrityCheck(): Promise<string> {
		if (!this.sqliteDb) {
			throw new Error("Integrity check called before the database was opened.");
		}
		const result = this.sqliteDb.query("PRAGMA quick_check").get() as {
			quick_check: string;
		};
		return result.quick_check;
	}

	/**
	 * Run the full integrity check. Combines `PRAGMA integrity_check` and
	 * `PRAGMA foreign_key_check`: per SQLite docs `integrity_check` does NOT
	 * verify foreign keys, so detecting "silent wrong results" needs both.
	 *
	 * Returns "ok" when both pragmas pass; otherwise a multi-line error
	 * description combining the failing reports.
	 *
	 * NOTE: blocking. On a multi-GB DB this can take tens of seconds. Callers
	 * on the proxy hot path must invoke this via the integrity-check worker
	 * to avoid freezing the event loop.
	 */
	async runFullIntegrityCheck(): Promise<string> {
		if (!this.sqliteDb) {
			throw new Error("Integrity check called before the database was opened.");
		}
		// integrity_check can return multiple rows for long error reports.
		const integrityRows = this.sqliteDb
			.query("PRAGMA integrity_check")
			.all() as Array<{ integrity_check: string }>;
		const integrityMsg = integrityRows.map((r) => r.integrity_check).join("\n");

		// foreign_key_check returns one row per violation (empty result = ok).
		const fkRows = this.sqliteDb
			.query("PRAGMA foreign_key_check")
			.all() as Array<Record<string, unknown>>;
		const integrityOk = integrityMsg === "ok";
		const fkOk = fkRows.length === 0;
		if (integrityOk && fkOk) return "ok";

		const parts: string[] = [];
		if (!integrityOk) parts.push(`integrity_check: ${integrityMsg}`);
		if (!fkOk) {
			parts.push(
				`foreign_key_check: ${fkRows.length} violation(s) — ${JSON.stringify(fkRows.slice(0, 5))}${fkRows.length > 5 ? " (truncated)" : ""}`,
			);
		}
		return parts.join("\n");
	}

	/**
	 * Get cached integrity status (copy — caller can't mutate internal state).
	 */
	getIntegrityStatus(): IntegrityStatus {
		return { ...this.integrityStatus };
	}

	/**
	 * Path to the live SQLite file, or `undefined` before initialization. Used by the integrity-check worker
	 * to open its own read-only handle.
	 */
	getResolvedDbPath(): string | undefined {
		return this.resolvedDbPath;
	}

	/**
	 * Mark an integrity probe as in flight. Callers must pair this with
	 * `recordIntegrityResult()`. Returns false if a probe is already running
	 * — used as a cheap mutex.
	 */
	markIntegrityCheckRunning(kind: "quick" | "full"): boolean {
		if (this.integrityStatus.status === "running") return false;
		this.integrityStatus = {
			...this.integrityStatus,
			status: "running",
			runningKind: kind,
		};
		return true;
	}

	/**
	 * Record the outcome of a quick or full integrity probe and recompute the
	 * collapsed `status` field.
	 *
	 * Sticky-corrupt rule:
	 *  - A full `corrupt` result poisons `status` until another *full* probe
	 *    returns `ok`. A subsequent quick `ok` does NOT clear it. Without
	 *    this, the 6-hourly quick_check would mask the daily full check's
	 *    silent-corruption findings (index/table mismatch, FK violations).
	 *  - A quick `corrupt` is also reflected immediately, and is cleared by
	 *    the next quick `ok` (or a full `ok` if the full result was also
	 *    quick-detectable, which any structural corruption is).
	 */
	recordIntegrityResult(
		kind: "quick" | "full",
		result: "ok" | "corrupt",
		error?: string | null,
	): void {
		const now = Date.now();
		const next: IntegrityStatus = {
			...this.integrityStatus,
			runningKind: null,
		};

		if (kind === "quick") {
			next.lastQuickCheckAt = now;
			next.lastQuickResult = result;
			next.lastQuickError = result === "corrupt" ? (error ?? null) : null;
			// A completed quick probe supersedes any prior quick skip note.
			next.lastQuickSkipReason = null;
		} else {
			next.lastFullCheckAt = now;
			next.lastFullResult = result;
			next.lastFullError = result === "corrupt" ? (error ?? null) : null;
			// A completed full probe supersedes any prior full skip note.
			next.lastFullSkipReason = null;
			// A passing full check is a strict superset of quick_check, so it
			// subsumes any lingering quick-corrupt: if the structurally-more-
			// thorough probe is clean, the structurally-less-thorough probe's
			// stale corrupt verdict is no longer accurate. Without this clear,
			// a quick `corrupt` recorded six hours ago would keep collapsed
			// `status = "corrupt"` on the dashboard until the next quick tick
			// even though a full check just returned ok.
			if (result === "ok") {
				next.lastQuickResult = "ok";
				next.lastQuickError = null;
			}
		}

		next.lastCheckAt = now;

		collapseIntegrityStatus(next);
		this.integrityStatus = next;
		this.saveIntegrityStatus();
	}

	/**
	 * Record that an integrity probe was attempted but skipped — either the DB
	 * is over the configured size threshold (so the full check would exceed the
	 * worker timeout) or the worker run itself timed out. A skip is purely
	 * informational: it preserves the last real ok/corrupt verdict and never
	 * moves the collapsed `status` to "corrupt" (a timeout is not corruption).
	 *
	 * Releases the mutex just like `recordIntegrityResult` so the next tick is
	 * eligible to run.
	 */
	recordIntegritySkipped(kind: "quick" | "full", reason: string): void {
		const now = Date.now();
		const next: IntegrityStatus = {
			...this.integrityStatus,
			runningKind: null,
		};

		next.lastCheckAt = now;

		if (kind === "quick") {
			next.lastQuickCheckAt = now;
			next.lastQuickSkipReason = reason;
			// Leave lastQuickResult/lastQuickError unchanged — preserve the last
			// real verdict.
		} else {
			next.lastFullCheckAt = now;
			next.lastFullSkipReason = reason;
			// Leave lastFullResult/lastFullError unchanged — preserve the last
			// real verdict.
		}

		// Same collapse as recordIntegrityResult. It reads only the verdicts,
		// which a skip leaves alone, so a skip never sets status to "corrupt".
		collapseIntegrityStatus(next);
		this.integrityStatus = next;
		this.saveIntegrityStatus();
	}

	/**
	 * Restore the results saved beside the database, so `/health`, the
	 * dashboard and the scheduler see when each probe last completed instead of
	 * "unchecked" after every restart (#606). A probe in flight at shutdown was
	 * never saved, so nothing comes back as running.
	 */
	private restoreIntegrityStatus(dbPath: string): void {
		this.integrityStatusFile = integrityStatusPath(dbPath);
		const saved = readIntegrityStatusFile(this.integrityStatusFile);
		if (!saved) return;
		const times = [saved.lastQuickCheckAt, saved.lastFullCheckAt].filter(
			(time): time is number => time !== null,
		);
		const next: IntegrityStatus = {
			...this.integrityStatus,
			...saved,
			lastCheckAt: times.length > 0 ? Math.max(...times) : null,
		};
		collapseIntegrityStatus(next);
		this.integrityStatus = next;
	}

	/**
	 * Save the completed results in the background. A failed save costs at most
	 * one extra check after the next restart, so it is logged, not raised.
	 */
	private saveIntegrityStatus(): void {
		const path = this.integrityStatusFile;
		if (!path) return;
		const status = this.integrityStatus;
		const saved: PersistedIntegrityStatus = {
			lastQuickCheckAt: status.lastQuickCheckAt,
			lastQuickResult: status.lastQuickResult,
			lastQuickError: status.lastQuickError,
			lastFullCheckAt: status.lastFullCheckAt,
			lastFullResult: status.lastFullResult,
			lastFullError: status.lastFullError,
			lastQuickSkipReason: status.lastQuickSkipReason,
			lastFullSkipReason: status.lastFullSkipReason,
		};
		this.integrityStatusSave = this.integrityStatusSave
			.then(() => writeIntegrityStatusFile(path, saved))
			.catch((error) => {
				new Logger("IntegrityStatus").warn(
					`Could not save integrity results to ${path}: ${error}`,
				);
			});
	}

	async getStorageMetrics(): Promise<{
		dbBytes: number;
		walBytes: number;
		orphanPages: number;
		lastRetentionSweepAt: number | null;
		nullAccountRows: number;
	}> {
		// Database file size
		const dbBytes = await this.getDbSizeBytes();

		// WAL file size (if exists)
		const walBytes = await this.getWalSizeBytes();

		// Orphan pages (freelist count) - only in SQLite mode
		let orphanPages = 0;
		if (this.sqliteDb) {
			const result = this.sqliteDb.query("PRAGMA freelist_count").get() as {
				freelist_count: number;
			};
			orphanPages = result.freelist_count;
		}

		// Nothing records a retention sweep: the inherited `strategies` row this
		// was read from never had a writer. The field stays in the metrics shape
		// because `/api/storage` and `database doctor` expose it.
		const lastRetentionSweepAt: number | null = null;

		// Null account rows (requests with account_used IS NULL in last 24h)
		const cutoff = Date.now() - TIME_CONSTANTS.DAY;
		const nullAccountRow = await this.adapter.getMain<{ count: number }>(
			"SELECT COUNT(*) AS count FROM requests WHERE account_used IS NULL AND timestamp >= ?",
			[cutoff],
		);
		const nullAccountRows = nullAccountRow?.count ?? 0;

		return {
			dbBytes,
			walBytes,
			orphanPages,
			lastRetentionSweepAt,
			nullAccountRows,
		};
	}

	/**
	 * Generate manual recovery instructions for corrupted database
	 */
	generateRecoveryInstructions(): string {
		const dbPath = this.resolvedDbPath ?? "~/.config/hov-router/hov-router.db";
		return `
DATABASE RECOVERY INSTRUCTIONS

If your database is corrupted, follow these steps:

1. STOP THE SERVER
   Stop every running ${PRODUCT_NAME} server: press Ctrl+C where it runs,
   or stop the service that runs it.

2. BACKUP CORRUPTED DATABASE
   cp ${dbPath} ${dbPath}.corrupted.backup
   cp ${dbPath}-wal ${dbPath}-wal.corrupted.backup 2>/dev/null || true
   cp ${dbPath}-shm ${dbPath}-shm.corrupted.backup 2>/dev/null || true

3. ATTEMPT RECOVERY (optional)
   sqlite3 ${dbPath}.corrupted.backup ".recover" > recovered.sql
   sqlite3 ${dbPath}.new < recovered.sql
   # If successful, replace original:
   mv ${dbPath}.new ${dbPath}

4. START FRESH (if recovery fails)
   rm ${dbPath} ${dbPath}-wal ${dbPath}-shm
   # Restart server - it will create a new empty database
   ${COMMAND_NAME} --serve

5. RE-ADD ACCOUNTS
   ${COMMAND_NAME} --add-account <name> --mode <mode> --priority <number>

NOTE: You will lose all historical request data and account configurations.
OAuth tokens will need to be re-authenticated.
`.trim();
	}

	// Account operations delegated to repository with retry logic
	async getAllAccounts(): Promise<Account[]> {
		return withDatabaseRetry(
			() => this.accounts.findAll(),
			this.retryConfig,
			"getAllAccounts",
		);
	}

	async getAccount(accountId: string): Promise<Account | null> {
		return withDatabaseRetry(
			() => this.accounts.findById(accountId),
			this.retryConfig,
			"getAccount",
		);
	}

	async updateAccountTokens(
		accountId: string,
		accessToken: string,
		expiresAt: number,
		refreshToken?: string,
	): Promise<void> {
		await withDatabaseRetry(
			() =>
				this.accounts.updateTokens(
					accountId,
					accessToken,
					expiresAt,
					refreshToken,
				),
			this.retryConfig,
			"updateAccountTokens",
		);
	}

	async updateAccountTokensIfRefreshTokenMatches(
		accountId: string,
		expectedRefreshToken: string,
		accessToken: string,
		expiresAt: number,
		refreshToken?: string,
		expectedCreatedAt?: number,
	): Promise<boolean> {
		return withDatabaseRetry(
			() =>
				expectedCreatedAt === undefined
					? this.accounts.updateTokensIfRefreshTokenMatches(
							accountId,
							expectedRefreshToken,
							accessToken,
							expiresAt,
							refreshToken,
						)
					: this.accounts.updateTokensIfRefreshTokenMatches(
							accountId,
							expectedRefreshToken,
							accessToken,
							expiresAt,
							refreshToken,
							expectedCreatedAt,
						),
			this.retryConfig,
			"updateAccountTokensIfRefreshTokenMatches",
		);
	}

	async updateAccountTokensIfRefreshTokenAbsent(
		accountId: string,
		accessToken: string,
		expiresAt: number,
		refreshToken?: string,
		expectedCreatedAt?: number,
	): Promise<boolean> {
		return withDatabaseRetry(
			() =>
				expectedCreatedAt === undefined
					? this.accounts.updateTokensIfRefreshTokenAbsent(
							accountId,
							accessToken,
							expiresAt,
							refreshToken,
						)
					: this.accounts.updateTokensIfRefreshTokenAbsent(
							accountId,
							accessToken,
							expiresAt,
							refreshToken,
							expectedCreatedAt,
						),
			this.retryConfig,
			"updateAccountTokensIfRefreshTokenAbsent",
		);
	}

	async flagAccountRequiresReauthIfTokenMatches(
		accountId: string,
		expectedRefreshToken: string,
		expectedCreatedAt?: number,
	): Promise<boolean> {
		return withDatabaseRetry(
			() =>
				expectedCreatedAt === undefined
					? this.accounts.flagRequiresReauthIfTokenMatches(
							accountId,
							expectedRefreshToken,
						)
					: this.accounts.flagRequiresReauthIfTokenMatches(
							accountId,
							expectedRefreshToken,
							expectedCreatedAt,
						),
			this.retryConfig,
			"flagAccountRequiresReauthIfTokenMatches",
		);
	}

	/** Compatibility alias for proxy callers using the repository method name. */
	async flagRequiresReauthIfTokenMatches(
		accountId: string,
		expectedRefreshToken: string,
		expectedCreatedAt?: number,
	): Promise<boolean> {
		return this.flagAccountRequiresReauthIfTokenMatches(
			accountId,
			expectedRefreshToken,
			expectedCreatedAt,
		);
	}

	async updateAccountUsage(accountId: string): Promise<void> {
		const sessionDuration =
			this.runtime?.sessionDurationMs ?? 5 * 60 * 60 * 1000;
		await withDatabaseRetry(
			() => this.accounts.incrementUsage(accountId, sessionDuration),
			this.retryConfig,
			"updateAccountUsage",
		);
	}

	async markAccountRateLimited(
		accountId: string,
		until: number,
		reason: RateLimitReason,
		incrementStreak = true,
	): Promise<MarkAccountRateLimitedResult> {
		return withDatabaseRetry(
			() =>
				this.accounts.markAccountRateLimited(
					accountId,
					until,
					reason,
					incrementStreak,
				),
			this.retryConfig,
			"markAccountRateLimited",
		);
	}

	async resetConsecutiveRateLimits(accountId: string): Promise<void> {
		await withDatabaseRetry(
			() => this.accounts.resetConsecutiveRateLimits(accountId),
			this.retryConfig,
			"resetConsecutiveRateLimits",
		);
	}

	/**
	 * Clear expired rate_limited_until values from all accounts and return
	 * the `(id, provider)` pairs that were cleared. The caller (server.ts)
	 * feeds each cleared entry to the circuit breaker via `recordSuccess` —
	 * the active-clear path from the circuit-breaker integration design §3.
	 *
	 * @param now The current timestamp to compare against
	 * @returns The accounts whose `rate_limited_until` was cleared
	 */
	async clearExpiredRateLimits(now: number): Promise<ClearedRateLimit[]> {
		return withDatabaseRetry(
			() => this.accounts.clearExpiredRateLimits(now),
			this.retryConfig,
			"clearExpiredRateLimits",
		);
	}

	async updateAccountRateLimitMeta(
		accountId: string,
		status: string,
		reset: number | null,
		remaining?: number | null,
	): Promise<void> {
		await this.accounts.updateRateLimitMeta(
			accountId,
			status,
			reset,
			remaining,
		);
	}

	async clearStaleRateLimitReset(
		accountId: string,
		expectedReset: number,
		observedAt: number,
		expectedCreatedAt: number,
	): Promise<boolean> {
		return withDatabaseRetry(
			() =>
				this.accounts.clearStaleRateLimitReset(
					accountId,
					expectedReset,
					observedAt,
					expectedCreatedAt,
				),
			this.retryConfig,
			"clearStaleRateLimitReset",
		);
	}

	getDeviceSetupJobRepository(): DeviceSetupJobRepository {
		return this.deviceSetupJobs;
	}

	getServerToolReplayIssuanceRepository(): ServerToolReplayIssuanceRepository {
		return this.serverToolReplayIssuance;
	}

	getCodexResetCreditsRepository(): CodexResetCreditsRepository {
		return this.codexResetCredits;
	}

	getCodexResetRedemptionsRepository(): CodexResetRedemptionsRepository {
		return this.codexResetRedemptions;
	}

	getMemberNoticesRepository(): MemberNoticesRepository {
		return this.memberNotices;
	}

	// Usage-history operations delegated to repository
	getUsageHistoryRepository(): UsageHistoryRepository {
		return this.usageHistory;
	}

	/**
	 * Persist one usage reading's windows, then apply the reading to the
	 * login's extra-usage holds. The hold step runs even when the history write
	 * failed, and its own failure is logged rather than thrown, so neither step
	 * can cost the other its write.
	 */
	async recordUsageSnapshot(
		accountId: string,
		usage: import("@hov-router/types").CanonicalUsageWindow[],
		now: number,
		expectedCreatedAt?: number,
	): Promise<void> {
		try {
			await this.usageHistory.recordSnapshot(
				accountId,
				usage,
				now,
				expectedCreatedAt,
			);
		} finally {
			try {
				await this.applyReadingToExtraUsageHolds(
					accountId,
					usage,
					now,
					expectedCreatedAt,
				);
			} catch (err) {
				new Logger("ExtraUsageHolds").warn(
					`Failed to apply a usage reading to extra-usage holds for account ${accountId}: ${err}`,
				);
			}
		}
	}

	/**
	 * Bring a Claude login's stored extra-usage holds up to date with one
	 * reading taken at `readingAt`. Acts only for provider `anthropic` with the
	 * switch on and, when given, the expected account generation; writes only
	 * when the holds change or the reading narrows a hold from a billed
	 * response. A reading from response headers never narrows one.
	 */
	async applyReadingToExtraUsageHolds(
		accountId: string,
		windows: import("@hov-router/types").CanonicalUsageWindow[],
		readingAt: number,
		expectedCreatedAt?: number,
		source: "poll" | "headers" = "poll",
	): Promise<void> {
		// Another reading may write between the read and the write; derive again.
		for (let attempt = 0; attempt < 3; attempt++) {
			const inputs = await this.accounts.getExtraUsageHoldInputs(accountId);
			if (inputs?.provider !== "anthropic" || !inputs.switchOn) return;
			if (
				expectedCreatedAt !== undefined &&
				inputs.createdAt !== expectedCreatedAt
			) {
				return;
			}
			const next = deriveExtraUsageHolds(inputs.holds, windows, readingAt);
			if (next === inputs.holds) return;
			const narrow =
				source === "poll" &&
				inputs.paused &&
				inputs.pauseReason === "overage" &&
				shouldNarrowBilledHold(
					{
						billedAt: inputs.overageBilledAt,
						family: inputs.overageBilledFamily,
					},
					windows,
					readingAt,
				);
			const unchanged = sameExtraUsageHolds(
				inputs.holds?.holds ?? [],
				next.holds,
			);
			if (unchanged && !narrow) return;
			const written = await this.accounts.writeExtraUsageHolds(
				accountId,
				next,
				{
					expectedCreatedAt: inputs.createdAt,
					expectedHolds: inputs.storedHolds,
					narrowBilled:
						narrow && inputs.overageBilledAt !== null
							? {
									billedAt: inputs.overageBilledAt,
									family: inputs.overageBilledFamily,
								}
							: undefined,
				},
			);
			if (written) return;
		}
	}

	async getExtraUsageHoldInputs(
		accountId: string,
	): Promise<ExtraUsageHoldInputs | null> {
		return this.accounts.getExtraUsageHoldInputs(accountId);
	}

	async getUsageHistory(opts: {
		accountId: string;
		windowKey?: string;
		since?: number;
		until?: number;
		bucketMs?: number;
	}) {
		return this.usageHistory.getSeries(opts);
	}

	/**
	 * Fleet-wide history in one set-based query, instead of one query per
	 * account awaited in turn (#137).
	 */
	async getFleetUsageHistory(opts: {
		accountIds: string[];
		windowKey?: string;
		since?: number;
		until?: number;
		bucketMs?: number;
		pointBudget?: number;
	}) {
		return this.usageHistory.getFleetUsageHistory(opts);
	}

	async getLatestUsageSnapshot(accountId: string, windowKey: string) {
		return this.usageHistory.getLatestSnapshot(accountId, windowKey);
	}

	async pruneUsageSnapshots(
		cutoffTs: number,
		pacer?: CleanupPacer,
	): Promise<number> {
		return this.usageHistory.deleteOlderThan(cutoffTs, pacer);
	}

	// Usage-windows operations delegated to repository
	getUsageWindowsRepository(): UsageWindowsRepository {
		return this.usageWindows;
	}

	async getOpenUsageWindow(
		accountId: string,
		windowKey: string,
	): Promise<UsageWindow | null> {
		return this.usageWindows.getOpenWindow(accountId, windowKey);
	}

	async openUsageWindow(input: OpenWindowInput): Promise<UsageWindow>;
	async openUsageWindow(
		input: OpenWindowInput,
		expectedCreatedAt: number,
	): Promise<UsageWindow | null>;
	async openUsageWindow(
		input: OpenWindowInput,
		expectedCreatedAt?: number,
	): Promise<UsageWindow | null> {
		return expectedCreatedAt === undefined
			? this.usageWindows.openWindow(input)
			: this.usageWindows.openWindow(input, expectedCreatedAt);
	}

	async recordUsageWindowUtilization(
		id: string,
		utilization: number,
		timestampMs: number,
		expectedCreatedAt?: number,
	): Promise<void> {
		await this.usageWindows.recordUtilization(
			id,
			utilization,
			timestampMs,
			expectedCreatedAt,
		);
	}

	async closeUsageWindow(
		id: string,
		input: CloseWindowInput,
		expectedCreatedAt?: number,
	): Promise<boolean> {
		return this.usageWindows.closeWindow(id, input, expectedCreatedAt);
	}

	async recordUsageWindowLimitCycles(
		id: string,
		input: WindowLimitCycles,
	): Promise<boolean> {
		return this.usageWindows.recordLimitCycles(id, input);
	}

	async listClosedWindowsMissingLimitCycles(): Promise<StaleClosedWindows> {
		return this.usageWindows.listClosedWindowsMissingLimitCycles();
	}

	async getUsageWindowReadings(
		accountId: string,
		windowKey: string,
		resetsAt: number,
		fromMs: number,
		toMs: number,
		clusterToleranceMs: number,
	): Promise<number[]> {
		return this.usageHistory.getWindowReadings(
			accountId,
			windowKey,
			resetsAt,
			fromMs,
			toMs,
			clusterToleranceMs,
		);
	}

	async getOldestUsageSnapshotTimestamp(
		accountId: string,
		windowKey: string,
	): Promise<number | null> {
		return this.usageHistory.getOldestSnapshotTimestamp(accountId, windowKey);
	}

	async listClosedWindowsNotAtProjectionVersion(
		projectionVersion: string,
	): Promise<StaleClosedWindows> {
		return this.usageWindows.listClosedWindowsNotAtProjectionVersion(
			projectionVersion,
		);
	}

	async revalueClosedUsageWindow(
		id: string,
		input: RevalueWindowInput,
		expected: Pick<UsageWindow, "projectionVersion" | "modelBreakdown">,
	): Promise<boolean> {
		return this.usageWindows.revalueClosedWindow(id, input, expected);
	}

	async listUsageWindows(
		options: ListWindowsOptions = {},
	): Promise<UsageWindow[]> {
		return this.usageWindows.listWindows(options);
	}

	async appendCacheFlightRecorderTurn(
		recorderConversationId: string,
		turn: TurnEvidence,
		recordedAt?: number,
		sealReceipt?: CacheFlightCohortSealReceipt | null,
	): Promise<void> {
		await this.cacheFlightRecorder.appendTurn(
			recorderConversationId,
			turn,
			recordedAt,
			sealReceipt,
		);
	}

	async lookupCacheFlightRecorderTimeline(recorderConversationId: string) {
		return this.cacheFlightRecorder.lookupTimeline(recorderConversationId);
	}

	async markCacheFlightRecorderIncomplete(
		recorderConversationId: string,
		options?: MarkIncompleteOptions,
	): Promise<void> {
		await this.cacheFlightRecorder.markIncomplete(
			recorderConversationId,
			options,
		);
	}

	async getCacheFlightRecorderCounts() {
		const [retained, evidence] = await Promise.all([
			this.cacheFlightRecorder.countRetained(),
			this.cacheFlightRecorder.countDroppedIncomplete(),
		]);
		return { retained, ...evidence };
	}

	async expireCacheFlightRecorderTimelines(
		cutoffTs: number,
		tombstoneExpiresAt: number,
	): Promise<number> {
		return this.cacheFlightRecorder.expireOlderThan(
			cutoffTs,
			tombstoneExpiresAt,
		);
	}

	async expireCacheFlightRecorderTombstones(now: number): Promise<number> {
		return this.cacheFlightRecorder.expireTombstonesOlderThan(now);
	}

	async forceResetAccountRateLimit(
		accountId: string,
		expectedCreatedAt?: number,
	): Promise<boolean> {
		return withDatabaseRetry(
			async () => {
				const changes = await this.accounts.clearRateLimitState(
					accountId,
					expectedCreatedAt,
				);
				return expectedCreatedAt === undefined ? changes >= 0 : changes > 0;
			},
			this.retryConfig,
			"forceResetAccountRateLimit",
		);
	}

	/**
	 * Clear a cooldown whose latest rate limit was observed before
	 * `observedBefore`; true when one was cleared. A later one is kept.
	 */
	async clearRateLimitObservedBefore(
		accountId: string,
		observedBefore: number,
	): Promise<boolean> {
		return withDatabaseRetry(
			async () =>
				(await this.accounts.clearRateLimitStateObservedBefore(
					accountId,
					observedBefore,
				)) > 0,
			this.retryConfig,
			"clearRateLimitObservedBefore",
		);
	}

	async pauseAccount(accountId: string, reason = "manual"): Promise<void> {
		await this.accounts.pause(accountId, reason);
	}

	/**
	 * Pause only if currently active; returns true when this call paused it.
	 * When `expectedRefreshToken` is provided, also requires the account to still
	 * hold that exact refresh token (guards against stale re-pauses after reauth).
	 */
	async pauseAccountIfActive(
		accountId: string,
		reason: string,
		expectedRefreshToken?: string | null,
		expectedCreatedAt?: number,
	): Promise<boolean> {
		return expectedCreatedAt === undefined
			? this.accounts.pauseIfActive(accountId, reason, expectedRefreshToken)
			: this.accounts.pauseIfActive(
					accountId,
					reason,
					expectedRefreshToken,
					expectedCreatedAt,
				);
	}

	/**
	 * Resume a paused account, refusing when it is paused specifically for
	 * needing reauthentication (`oauth_invalid_grant`). Shared by the public
	 * Resume endpoint/CLI and the usage poller's temporary resume so neither
	 * caller can clear a terminal credential pause; only successful
	 * reauthentication (resumeAccountIfNeedsReauth, below) can do that.
	 */
	async resumeAccount(
		accountId: string,
	): Promise<{ resumed: boolean; pauseReason: string | null }> {
		return this.accounts.resumeUnlessPausedForReason(
			accountId,
			PAUSE_REASON_NEEDS_REAUTH,
		);
	}

	/**
	 * Resume an account only if it is paused specifically for needing re-auth
	 * (`oauth_invalid_grant`). Called after a successful reauth so the account
	 * returns to rotation automatically, without lifting a manual/overage/
	 * subscription pause. Returns true when this call resumed it.
	 */
	async resumeAccountIfNeedsReauth(accountId: string): Promise<boolean> {
		return this.accounts.resumeIfPausedWithReason(
			accountId,
			PAUSE_REASON_NEEDS_REAUTH,
		);
	}

	async renameAccount(accountId: string, newName: string): Promise<void> {
		await this.accounts.rename(accountId, newName);
	}

	/**
	 * Not visible to other reads until the returned promise settles: with the
	 * writer thread, SQLite commits it there rather than inside this call. The
	 * load-balancer callers don't await it and mirror the reset onto their
	 * in-memory account instead; a request that reads the row in between can
	 * reset the session again a few ms later.
	 */
	async resetAccountSession(
		accountId: string,
		timestamp: number,
		expectedCreatedAt?: number,
	): Promise<void> {
		await this.accounts.resetSession(accountId, timestamp, expectedCreatedAt);
	}

	async setAccountBillingType(
		accountId: string,
		billingType: string | null,
	): Promise<void> {
		await this.accounts.setBillingType(accountId, billingType);
	}

	async updateAccountRequestCount(
		accountId: string,
		count: number,
	): Promise<void> {
		await this.accounts.updateRequestCount(accountId, count);
	}

	async updateAccountPriority(
		accountId: string,
		priority: number,
	): Promise<void> {
		await this.accounts.updatePriority(accountId, priority);
	}

	async setAccountRenewal(
		accountId: string,
		renewalDate: string | null,
		renewalInterval: string | null,
	): Promise<void> {
		await this.accounts.setRenewal(accountId, renewalDate, renewalInterval);
	}

	async setAccountRefreshTokenExpiresAtIfTokenHolds(
		accountId: string,
		expectedCreatedAt: number,
		expectedAccessToken: string,
		expiresAt: number,
	): Promise<boolean> {
		return withDatabaseRetry(
			() =>
				this.accounts.setRefreshTokenExpiresAtIfTokenHolds(
					accountId,
					expectedCreatedAt,
					expectedAccessToken,
					expiresAt,
				),
			this.retryConfig,
			"setAccountRefreshTokenExpiresAtIfTokenHolds",
		);
	}

	async setAccountSubscriptionActiveUntilIfTokenHolds(
		accountId: string,
		expectedCreatedAt: number,
		expectedAccessToken: string,
		activeUntil: number,
	): Promise<boolean> {
		return this.accounts.setSubscriptionActiveUntilIfTokenHolds(
			accountId,
			expectedCreatedAt,
			expectedAccessToken,
			activeUntil,
		);
	}

	async setAutoFallbackEnabled(
		accountId: string,
		enabled: boolean,
	): Promise<void> {
		await this.accounts.setAutoFallbackEnabled(accountId, enabled);
	}

	/**
	 * Change the extra-usage switch. Acts only on a real change of the stored
	 * value; see AccountRepository.setAutoPauseOnOverageEnabled for what each
	 * direction does to holds and to an `overage` pause. Returns true when the
	 * stored value changed.
	 */
	async setAutoPauseOnOverageEnabled(
		accountId: string,
		enabled: boolean,
		holdsOnEnable: ExtraUsageHoldState | null = null,
	): Promise<boolean> {
		return this.accounts.setAutoPauseOnOverageEnabled(
			accountId,
			enabled,
			holdsOnEnable,
		);
	}

	/**
	 * Hold a login on every model after a billed response, written straight to
	 * SQLite (not through a write queue) and retried on a busy database, so a
	 * full queue cannot drop it. Returns true when the row was written.
	 */
	async holdForBilledResponse(
		accountId: string,
		billedAt: number,
		family: string | null,
	): Promise<boolean> {
		return withDatabaseRetry(
			() => this.accounts.holdForBilledResponse(accountId, billedAt, family),
			this.retryConfig,
			"holdForBilledResponse",
		);
	}

	async writeExtraUsageHolds(
		accountId: string,
		state: ExtraUsageHoldState,
		options: Parameters<AccountRepository["writeExtraUsageHolds"]>[2] = {},
	): Promise<boolean> {
		return this.accounts.writeExtraUsageHolds(accountId, state, options);
	}

	async setCodexCreditDrainEnabled(
		accountId: string,
		enabled: boolean,
	): Promise<void> {
		await this.accounts.setCodexCreditDrainEnabled(accountId, enabled);
	}

	async setCodexAutoRedeemEnabled(
		accountId: string,
		enabled: boolean,
		waitForRefill = false,
		onDemand = false,
	): Promise<void> {
		await this.accounts.setCodexAutoRedeemEnabled(
			accountId,
			enabled,
			waitForRefill,
			onDemand,
		);
	}

	async listPublishedPublicValue(
		limit: number,
	): Promise<PublishedPublicValueRow[]> {
		return this.accounts.listPublishedPublicValue(limit);
	}

	async setPublicValue(
		accountId: string,
		value: {
			enabled: boolean;
			label: string | null;
			publicId: string | null;
			plan?: string | null;
		},
		maxPublished?: number,
	): Promise<boolean> {
		return this.accounts.setPublicValue(accountId, value, maxPublished);
	}

	async setPeakHoursPauseEnabled(
		accountId: string,
		enabled: boolean,
	): Promise<void> {
		await this.adapter.run(
			"UPDATE accounts SET peak_hours_pause_enabled = ? WHERE id = ?",
			[enabled ? 1 : 0, accountId],
		);
	}

	async hasAccountsForProvider(provider: string): Promise<boolean> {
		return this.accounts.hasAccountsForProvider(provider);
	}

	// Request operations delegated to repository

	listAffinityLaneSummaries(
		fromMs: number,
		untilMs: number,
	): Promise<string[]> {
		return this.requests.listAffinityLaneSummaries(fromMs, untilMs);
	}

	async saveRequest(
		id: string,
		method: string,
		path: string,
		accountUsed: string | null,
		statusCode: number | null,
		success: boolean,
		errorMessage: string | null,
		responseTime: number,
		failoverAttempts: number,
		usage?: RequestData["usage"],
		agentUsed?: string,
		apiKeyId?: string,
		apiKeyName?: string,
		project?: string | null,
		billingType?: string,
		comboName?: string | null,
		originalModel?: string | null,
		appliedModel?: string | null,
		projectAttributionSource?: ProjectAttributionSource | null,
		agentAttributionSource?: AgentAttributionSource | null,
		streamTerminalState?:
			| "complete"
			| "recovered"
			| "error"
			| "truncated"
			| "client_cancelled"
			| null,
		clientSessionId?: string | null,
		routeProvenance?: RouteProvenance | null,
		accounting?: RequestData["accounting"],
		qualityDecision?: RequestData["qualityDecision"],
		routingAttemptSummary?: RequestData["routingAttemptSummary"],
		unifiedRatelimitHeaders?: string | null,
	): Promise<void> {
		await withDatabaseRetry(
			() =>
				this.requests.save({
					id,
					method,
					path,
					accountUsed,
					statusCode,
					success,
					errorMessage,
					responseTime,
					failoverAttempts,
					usage,
					agentUsed,
					apiKeyId,
					apiKeyName,
					project,
					billingType,
					comboName,
					originalModel,
					appliedModel,
					projectAttributionSource,
					agentAttributionSource,
					streamTerminalState,
					clientSessionId,
					routeProvenance,
					accounting,
					qualityDecision,
					routingAttemptSummary,
					unifiedRatelimitHeaders,
				}),
			this.retryConfig,
			"saveRequest",
		);
	}

	async saveRoutingAttempt(data: RoutingAttemptData): Promise<void> {
		await withDatabaseRetry(
			() => this.routingAttempts.append(data),
			this.retryConfig,
			"saveRoutingAttempt",
		);
	}

	async getRoutingAttemptSummary(input: {
		window: RoutingAttemptSummaryWindow;
		now?: number;
	}) {
		return this.routingAttempts.getSummary(input.window, input.now);
	}

	onRequestsDeleted(listener: () => void): () => void {
		if (!this.closing) this.requestsDeletedListeners.add(listener);
		return () => {
			this.requestsDeletedListeners.delete(listener);
		};
	}

	private invalidateTableRowCounts(): void {
		this.tableRowCounts = undefined;
		this.tableRowCountsPending = undefined;
	}

	private notifyRequestsDeleted(): void {
		for (const listener of this.requestsDeletedListeners) {
			try {
				listener();
			} catch (error) {
				console.warn("[onRequestsDeleted] listener failed:", error);
			}
		}
	}

	async resetStatistics(): Promise<void> {
		await this.adapter.runBatchWithChanges([
			{ sql: "DELETE FROM requests" },
			{ sql: "DELETE FROM routing_attempts" },
			{
				sql: "UPDATE accounts SET request_count = 0, session_request_count = 0",
			},
		]);
		this.invalidateTableRowCounts();
		this.notifyRequestsDeleted();
	}

	async saveRequestPayload(id: string, data: unknown): Promise<void> {
		await withDatabaseRetry(
			() => this.requests.savePayload(id, data),
			this.retryConfig,
			"saveRequestPayload",
		);
	}

	async saveRequestPayloadRaw(id: string, json: string): Promise<void> {
		await withDatabaseRetry(
			() => this.requests.savePayloadRaw(id, json),
			this.retryConfig,
			"saveRequestPayloadRaw",
		);
	}

	async getRequestPayload(id: string): Promise<unknown | null> {
		return this.requests.getPayload(id);
	}

	async listRequestPayloadsWithAccountNames(limit = 50): Promise<
		Array<{
			id: string;
			json: string | null;
			timestamp: number;
			account_name: string | null;
			quality_decision?: string | null;
		}>
	> {
		return this.requests.listPayloadsWithAccountNames(limit);
	}

	// OAuth operations delegated to repository
	async createOAuthSession(
		sessionId: string,
		accountName: string,
		verifier: string,
		mode: "console" | "claude-oauth",
		customEndpoint?: string,
		priority: number = 0,
		ttlMinutes = 10,
	): Promise<void> {
		await this.oauth.createSession(
			sessionId,
			accountName,
			verifier,
			mode,
			customEndpoint,
			priority,
			ttlMinutes,
		);
	}

	async getOAuthSession(sessionId: string): Promise<{
		accountName: string;
		verifier: string;
		mode: "console" | "claude-oauth";
		customEndpoint?: string;
		priority: number;
	} | null> {
		return this.oauth.getSession(sessionId);
	}

	async deleteOAuthSession(sessionId: string): Promise<void> {
		await this.oauth.deleteSession(sessionId);
	}

	async cleanupExpiredOAuthSessions(): Promise<number> {
		return this.oauth.cleanupExpiredSessions();
	}

	// Analytics methods delegated to request repository
	async getRecentRequests(limit = 100): Promise<
		Array<{
			id: string;
			timestamp: number;
			method: string;
			path: string;
			account_used: string | null;
			status_code: number | null;
			success: boolean;
			response_time_ms: number | null;
		}>
	> {
		return this.requests.getRecentRequests(limit);
	}

	/** Global retention boundary. */
	async getOldestRequestTimestamp(): Promise<number | null> {
		const row = await this.adapter.getMain<{ oldest: number | string | null }>(
			"SELECT MIN(timestamp) AS oldest FROM requests",
		);
		return row?.oldest == null ? null : Number(row.oldest);
	}

	/** See RequestRepository.aggregateTokensByModel — the Window Value
	 * Ledger's per-model token/request source for one window's life. */
	async aggregateTokensByModel(
		accountId: string,
		fromMs: number,
		toMs: number,
	): Promise<WindowTokenAggregate[]> {
		return this.requests.aggregateTokensByModel(accountId, fromMs, toMs);
	}

	// Cleanup operations — two explicit passes:
	// Pass 1: delete payloads older than payloadRetentionMs (+ orphan sweep)
	// Pass 2: delete request metadata older than requestRetentionMs
	// A pacer is shared by every loop, so a refusal ends the whole sweep.
	async cleanupOldRequests(
		payloadRetentionMs: number,
		requestRetentionMs?: number,
		pacer?: CleanupPacer,
	): Promise<{
		removedRequests: number;
		removedPayloads: number;
		removedRoutingAttempts: number;
	}> {
		const now = Date.now();
		try {
			// Pass 1 — payloads
			const payloadCutoff = now - payloadRetentionMs;
			const removedPayloadsByAge = await this.requests.deletePayloadsOlderThan(
				payloadCutoff,
				pacer,
			);
			const removedOrphans = await this.requests.deleteOrphanedPayloads(pacer);

			// Pass 2 — request metadata
			let removedRequests = 0;
			let removedRoutingAttempts = 0;
			if (
				typeof requestRetentionMs === "number" &&
				Number.isFinite(requestRetentionMs)
			) {
				const requestCutoff = now - requestRetentionMs;
				try {
					removedRequests = await this.requests.deleteOlderThan(
						requestCutoff,
						pacer,
					);
				} catch (error) {
					// Earlier deletion batches may already have committed.
					this.notifyRequestsDeleted();
					throw error;
				}
				if (removedRequests > 0) this.notifyRequestsDeleted();
				removedRoutingAttempts = await this.routingAttempts.deleteOlderThan(
					requestCutoff,
					pacer,
				);
				await this.modelRouteBindings.deleteUntouchedSince(requestCutoff);
			}
			return {
				removedRequests,
				removedPayloads: removedPayloadsByAge + removedOrphans,
				removedRoutingAttempts,
			};
		} finally {
			// Payload and routing-attempt batches can also partially commit.
			this.invalidateTableRowCounts();
		}
	}

	async getTableRowCounts(): Promise<
		Array<{ name: string; rowCount: number; dataBytes?: number }>
	> {
		if (this.tableRowCounts && this.tableRowCounts.expiresAt > Date.now()) {
			return this.tableRowCounts.rows;
		}
		if (this.tableRowCountsPending) return this.tableRowCountsPending;
		const pending = this.scanTableRowCounts()
			.then((rows) => {
				if (this.tableRowCountsPending === pending) {
					this.tableRowCounts = { rows, expiresAt: Date.now() + 60_000 };
				}
				return rows;
			})
			.catch((error) => {
				console.debug("[getTableRowCounts] query failed:", error);
				return [];
			})
			.finally(() => {
				if (this.tableRowCountsPending === pending)
					this.tableRowCountsPending = undefined;
			});
		this.tableRowCountsPending = pending;
		return pending;
	}

	private async scanTableRowCounts(): Promise<
		Array<{ name: string; rowCount: number; dataBytes?: number }>
	> {
		const tables = await this.adapter.queryMain<{ name: string }>(
			"SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
		);
		const rows = await Promise.all(
			tables.map(async ({ name }) => {
				const countRow = await this.adapter.getMain<{ rowCount: number }>(
					`SELECT COUNT(*) AS rowCount FROM "${name}"`,
				);
				const rowCount = countRow?.rowCount ?? 0;
				// Measure actual data bytes for tables with known large text/blob columns
				if (name === "request_payloads") {
					const sizeRow = await this.adapter.getMain<{ dataBytes: number }>(
						`SELECT SUM(LENGTH(json)) AS dataBytes FROM "${name}"`,
					);
					return { name, rowCount, dataBytes: sizeRow?.dataBytes ?? 0 };
				}
				return { name, rowCount };
			}),
		);
		// Sort: tables with dataBytes first (largest first), then by rowCount
		return rows.sort((a, b) => {
			if (a.dataBytes !== undefined && b.dataBytes !== undefined)
				return b.dataBytes - a.dataBytes;
			if (a.dataBytes !== undefined) return -1;
			if (b.dataBytes !== undefined) return 1;
			return b.rowCount - a.rowCount;
		});
	}

	async getDbSizeBytes(): Promise<number> {
		if (!this.resolvedDbPath) {
			return 0;
		}
		try {
			const { size } = await stat(this.resolvedDbPath);
			return size;
		} catch (err) {
			console.debug("[getDbSizeBytes] stat failed:", err);
			return 0;
		}
	}

	/** WAL file size in bytes (SQLite only). Returns 0 if the WAL file doesn't exist. */
	async getWalSizeBytes(): Promise<number> {
		if (!this.resolvedDbPath) {
			return 0;
		}
		try {
			const { size } = await stat(`${this.resolvedDbPath}-wal`);
			return size;
		} catch (err) {
			console.debug("[getWalSizeBytes] stat failed:", err);
			return 0;
		}
	}

	// Agent preference operations delegated to repository
	async getAgentPreference(agentId: string): Promise<{ model: string } | null> {
		return this.agentPreferences.getPreference(agentId);
	}

	async getAllAgentPreferences(): Promise<
		Array<{ agent_id: string; model: string }>
	> {
		return this.agentPreferences.getAllPreferences();
	}

	async setAgentPreference(agentId: string, model: string): Promise<void> {
		await this.agentPreferences.setPreference(agentId, model);
	}

	async deleteAgentPreference(agentId: string): Promise<boolean> {
		return this.agentPreferences.deletePreference(agentId);
	}

	async setBulkAgentPreferences(
		agentIds: string[],
		model: string,
	): Promise<void> {
		await this.agentPreferences.setBulkPreferences(agentIds, model);
	}

	close(): Promise<void> {
		if (this.closePromise) return this.closePromise;
		this.closing = true;
		this.initPromise = undefined;
		this.requestsDeletedListeners.clear();
		this.invalidateTableRowCounts();
		this.closePromise = this.closeOwnedResources();
		return this.closePromise;
	}

	/** Retire only this process's heartbeat without closing the serving database. */
	async retireInstanceHeartbeat(): Promise<void> {
		this.heartbeatRetired = true;
		const stop = this.heartbeatStop;
		this.heartbeatStop = null;
		if (!stop) return;
		let timeout: ReturnType<typeof setTimeout> | undefined;
		try {
			await Promise.race([
				Promise.resolve().then(stop),
				new Promise<never>((_, reject) => {
					timeout = setTimeout(
						() =>
							reject(new Error("heartbeat retirement settlement timed out")),
						1000,
					);
				}),
			]);
		} catch (error) {
			console.warn("Backend heartbeat retirement failed", error);
		} finally {
			if (timeout !== undefined) clearTimeout(timeout);
		}
	}

	private async closeOwnedResources(): Promise<void> {
		// Close-time writes/checkpoint are best-effort: an unrelated writer must
		// not park the main event loop in the serving connection's busy handler.
		this.sqliteDb?.exec("PRAGMA busy_timeout = 0");
		const stopHeartbeat = this.heartbeatStop;
		this.heartbeatStop = null;
		// Drain the writer thread first, so queued writes land before the
		// heartbeat DELETE and the main connection is writable for close.
		try {
			await this.adapter.retireWriter();
		} catch (error) {
			console.warn("Off-thread writer retirement failed", error);
		}
		// Stop every trigger synchronously before awaiting retirement. Each
		// pending owner must positively settle; ambiguity holds adapter close
		// until the supervisor reaps the process instead of allowing replacement.
		await Promise.all([
			this.offThreadReader?.close(),
			this.interactiveReader?.close(),
			this.maintenanceOwner.close(),
			this.compactionOwner.close(),
			stopHeartbeat?.(),
			// Never rejects; lets the last integrity result reach disk.
			this.integrityStatusSave,
		]);
		await this.adapter.close();
	}

	async dispose(): Promise<void> {
		await this.close();
	}

	/**
	 * Periodic `PRAGMA optimize` + `PRAGMA wal_checkpoint(TRUNCATE)` (SQLite
	 * only), off-loaded to the incremental-vacuum worker (kind "optimize").
	 * This is the sole WAL reclaimer: the main connection runs with
	 * `wal_autocheckpoint = 0` (see `configureSqlite` above), so no checkpoint
	 * I/O ever happens synchronously on the request hot path.
	 *
	 * Why a worker: the previous synchronous version ran both PRAGMAs on the
	 * main thread via `sqliteDb.exec()`. When another connection (e.g. the
	 * hourly incremental-vacuum worker after a retention cleanup) held the
	 * write lock, `PRAGMA optimize`'s internal ANALYZE parked inside SQLite's
	 * C-level busy handler for the full busy_timeout (10 s), freezing the
	 * entire event loop, and then threw "database is locked". Even
	 * uncontended, a large ANALYZE or a fat-WAL checkpoint does real work
	 * that doesn't belong on the proxy's hot path.
	 *
	 * The worker connection uses `busy_timeout = 0`, so contention resolves
	 * instantly as `{ ok: true, skipped: true }`, skipping one 60-second
	 * cycle while maintenance contends is normal; the next tick retries.
	 *
	 * Never throws for worker-reported failures; they come back as
	 * `{ ok: false, error }` so the periodic tick can log without crashing.
	 */
	async optimizeAsync(): Promise<{
		ok: boolean;
		skipped: boolean;
		durationMs?: number;
		error?: string;
	}> {
		if (!this.sqliteDb || !this.resolvedDbPath) {
			return { ok: true, skipped: true, durationMs: 0 };
		}
		const start = Date.now();
		const result = await this.maintenanceOwner.run({
			dbPath: this.resolvedDbPath,
			kind: "optimize",
		});
		const durationMs = Date.now() - start;
		return result.ok
			? { ok: true, skipped: result.skipped ?? false, durationMs }
			: { ok: false, skipped: false, durationMs, error: result.error };
	}

	/**
	 * One-time migration: promote the DB from auto_vacuum=NONE (mode 0) to
	 * INCREMENTAL (mode 2).
	 *
	 * Fresh DBs are born in INCREMENTAL mode via `ensureSchema()`'s leading
	 * `PRAGMA auto_vacuum = INCREMENTAL`. Existing DBs created before that
	 * line was added show `PRAGMA auto_vacuum = 0` in their header — the
	 * PRAGMA from `ensureSchema()` has no effect on a non-empty DB until the
	 * next VACUUM rewrites every page. This method does that VACUUM exactly
	 * once, blocking the caller.
	 *
	 * **Only migrates mode 0 → 2.** A DB at mode 1 (FULL) is an explicit
	 * operator choice — FULL reclaims pages immediately on every COMMIT
	 * whereas INCREMENTAL only reclaims when the hourly worker tick runs, so
	 * silently promoting mode 1 → 2 would change reclamation timing for a
	 * user who chose FULL on purpose. We leave mode 1 alone and log a
	 * one-line notice instead. (Greptile #230)
	 *
	 * **MUST be called before HTTP binds.** VACUUM is a write transaction
	 * that holds SQLite's single writer slot for the entire rewrite — on a
	 * 15 GB DB on local SSD this can take many minutes. Called from
	 * `apps/server/src/server.ts` startup so the proxy never observes a
	 * blocked writer slot.
	 *
	 * Returns `{ migrated: false }` whenever no work was done — both for the
	 * mode 2 (already INCREMENTAL) and mode 1 (deliberately FULL) cases. The
	 * `modeBefore` field distinguishes them so callers can log appropriately.
	 *
	 * Throws if VACUUM fails (e.g. insufficient disk space — VACUUM needs
	 * roughly 2× the DB size in free space transiently). Surfacing the
	 * failure is the right behavior; the proxy would otherwise start in a
	 * state where periodic incremental reclamation can never run.
	 */
	bootstrapAutoVacuum(): {
		migrated: boolean;
		modeBefore: number;
		modeAfter: number;
		durationMs: number;
	} {
		if (!this.sqliteDb) {
			return {
				migrated: false,
				modeBefore: 0,
				modeAfter: 0,
				durationMs: 0,
			};
		}

		// Resolve modeBefore from two sources, picking the trustworthy one for
		// each case (see `incrementalVacuum()` for the full rationale):
		//   - originalMode != 0: trust the captured value (SQLite quirk leaks
		//     the configureSqlite PRAGMA into post-config queries when the
		//     starting mode was non-zero).
		//   - originalMode === 0: trust a fresh query. Fresh DBs end up at
		//     mode 2 here (PRAGMA applied because file was empty); existing
		//     mode-0 DBs stay at 0 (PRAGMA silently rejected on non-empty
		//     DB). The query distinguishes correctly. (Greptile #230)
		const modeBefore =
			this.originalAutoVacuumMode && this.originalAutoVacuumMode !== 0
				? this.originalAutoVacuumMode
				: (
						this.sqliteDb.query("PRAGMA auto_vacuum").get() as {
							auto_vacuum: number;
						}
					).auto_vacuum;

		// Mode 2 (INCREMENTAL): steady-state, nothing to do.
		// Mode 1 (FULL): operator-chosen, don't silently rewrite their policy.
		// Anything else (= mode 0, NONE): migrate.
		if (modeBefore !== 0) {
			return {
				migrated: false,
				modeBefore,
				modeAfter: modeBefore,
				durationMs: 0,
			};
		}

		const start = Date.now();
		// `ensureSchema()` already ran this PRAGMA, but it's idempotent and a
		// freshly-opened handle may not have absorbed the setting from a prior
		// session. Cheap to re-issue, and removes a "spooky action at a
		// distance" failure mode where the next VACUUM doesn't flip the mode
		// because the PRAGMA wasn't actually set on this connection.
		this.sqliteDb.exec("PRAGMA auto_vacuum = INCREMENTAL");
		this.sqliteDb.exec("VACUUM");

		const { auto_vacuum: modeAfter } = this.sqliteDb
			.query("PRAGMA auto_vacuum")
			.get() as { auto_vacuum: number };

		// VACUUM committed the new mode to the header, so update our captured
		// value too — otherwise a second `bootstrapAutoVacuum()` call (rare,
		// but possible in tests) would re-trigger the VACUUM because the old
		// captured mode would still say 0.
		this.originalAutoVacuumMode = modeAfter;

		return {
			migrated: true,
			modeBefore,
			modeAfter,
			durationMs: Date.now() - start,
		};
	}

	/** Compact and reclaim disk space (SQLite only).
	 *
	 * In WAL mode the sequence is:
	 *  1. RESTART checkpoint — flushes all WAL frames back into the main file
	 *     and resets the WAL write position.  Returns (busy, log, checkpointed).
	 *     If busy > 0 another connection still holds a read lock; we still proceed
	 *     so that VACUUM compacts what it can, but we log the fact.
	 *  2. VACUUM — rewrites the main database file to reclaim free pages.
	 *     In WAL mode this is safe to run while the WAL exists; it issues its own
	 *     internal checkpoint before rebuilding.
	 *  3. TRUNCATE checkpoint — resets the WAL file to zero bytes after VACUUM.
	 *
	 * @returns diagnostic info about the checkpoint and whether vacuum ran.
	 */
	async compact(): Promise<{
		walBusy: number;
		walLog: number;
		walCheckpointed: number;
		vacuumed: boolean;
		walTruncateBusy?: number;
		error?: string;
	}> {
		if (!this.sqliteDb || !this.resolvedDbPath) {
			return { walBusy: 0, walLog: 0, walCheckpointed: 0, vacuumed: false };
		}

		if (this.compacting) {
			return {
				walBusy: 0,
				walLog: 0,
				walCheckpointed: 0,
				vacuumed: false,
				error: "Compaction already in progress",
			};
		}

		if (this.closing)
			return {
				walBusy: 0,
				walLog: 0,
				walCheckpointed: 0,
				vacuumed: false,
				error: "Database closing",
			};
		this.compacting = true;
		try {
			const result = await this.compactionOwner.run({
				kind: "compact",
				dbPath: this.resolvedDbPath,
				busyTimeoutMs: this.dbConfig.busyTimeoutMs ?? 10000,
			});
			if (!result.ok) {
				const msg = result.error ?? "Unknown error in vacuum worker";
				console.error(`[compact] Database compaction failed: ${msg}`);
				return {
					walBusy: result.walBusy ?? 0,
					walLog: result.walLog ?? 0,
					walCheckpointed: result.walCheckpointed ?? 0,
					vacuumed: false,
					walTruncateBusy: result.walTruncateBusy,
					error: msg,
				};
			}

			return {
				walBusy: result.walBusy ?? 0,
				walLog: result.walLog ?? 0,
				walCheckpointed: result.walCheckpointed ?? 0,
				vacuumed: true,
				walTruncateBusy: result.walTruncateBusy,
			};
		} finally {
			this.compacting = false;
		}
	}

	getMaintenanceStatus() {
		return {
			periodic: this.maintenanceOwner.getStatus(),
			compaction: this.compactionOwner.getStatus(),
		};
	}

	/**
	 * Incremental vacuum — reclaims a bounded number of free pages back to the
	 * OS. Off-loaded to a Worker thread so the main JS event loop stays free
	 * while the operation holds the SQLite writer slot.
	 *
	 * Refuses if `auto_vacuum != 2` (INCREMENTAL). The previous implementation
	 * silently bootstrapped INCREMENTAL mode by running a full `VACUUM` inline,
	 * which on a multi-GB DB rewrote the entire file on the main thread and
	 * froze the proxy for many minutes. Fresh DBs are now born in INCREMENTAL
	 * mode via `ensureSchema()`; existing DBs upgraded from auto_vacuum=NONE
	 * are migrated at startup before HTTP binds (see runBootstrapAutoVacuum in
	 * apps/server/src/server.ts). This method therefore expects mode 2 and
	 * logs a one-line warning otherwise — no destructive fallback.
	 *
	 * Returns a Promise; callers that don't need to await can ignore it. The
	 * inner worker handles its own errors and posts them back as
	 * `{ok: false, error}` — we surface them via the returned promise rather
	 * than throwing, so a transient failure doesn't crash the hourly tick.
	 */
	async incrementalVacuum(pages = 8000): Promise<void> {
		if (this.closing) return;
		if (!this.sqliteDb || !this.resolvedDbPath) return;

		// Resolve the effective auto_vacuum mode. The captured `originalMode`
		// is the on-disk value at handle-open time; configureSqlite then
		// issued `PRAGMA auto_vacuum = INCREMENTAL`. Two cases:
		//
		//   - originalMode != 0: SQLite quirk — the PRAGMA flips the
		//     connection-local query result to 2 even though the on-disk
		//     header can't change without a VACUUM. We trust `originalMode`.
		//
		//   - originalMode === 0: the PRAGMA either took effect (fresh DB,
		//     header now 2) or was silently rejected (non-empty mode-0 DB,
		//     header still 0). In this case the fresh PRAGMA query is
		//     reliable — it returns 0 if rejected, 2 if applied.
		//
		// (Greptile #230)
		const autoVacuum =
			this.originalAutoVacuumMode && this.originalAutoVacuumMode !== 0
				? this.originalAutoVacuumMode
				: (
						this.sqliteDb.query("PRAGMA auto_vacuum").get() as {
							auto_vacuum: number;
						}
					).auto_vacuum;
		if (autoVacuum !== 2) {
			// One-line debug; the loud startup-time warning in the bootstrap
			// path is the right place to flag this. Repeating a WARN every
			// hour would spam logs without adding signal.
			console.debug(
				`[incrementalVacuum] skipped — auto_vacuum=${autoVacuum}; expected 2 (INCREMENTAL). ` +
					`Run startup bootstrap migration to enable incremental reclamation.`,
			);
			return;
		}

		// The worker's own connection would otherwise commit at the compile
		// default (FULL), fsyncing the WAL inside the writer-slot hold whatever
		// durability this connection was configured for.
		const result = await this.maintenanceOwner.run({
			dbPath: this.resolvedDbPath,
			pages,
			kind: "vacuum",
			synchronous: this.dbConfig.synchronous,
		});
		if (result.ok) {
			this.incVacuumConsecutiveSkips = 0;
		} else {
			this.incVacuumConsecutiveSkips += 1;
			// Single-tick failures are common and noise — sustained skips
			// across several hourly ticks mean the DB isn't getting any
			// reclamation, which can let free pages accumulate without
			// bound. Escalate after 3 consecutive skips (= 3 hours of
			// missed reclamation). (Greptile #230)
			if (this.incVacuumConsecutiveSkips >= INC_VAC_SKIP_ESCALATE_AT) {
				console.warn(
					`[incrementalVacuum] worker error (${this.incVacuumConsecutiveSkips} consecutive ` +
						`skips, ≈${this.incVacuumConsecutiveSkips}h of missed reclamation): ` +
						`${result.error}. ` +
						`Sustained SQLITE_BUSY suggests writer-slot contention — investigate ` +
						`whether long-running writers (large DELETEs, manual maintenance) are ` +
						`overlapping the hourly tick.`,
				);
			} else {
				console.warn(`[incrementalVacuum] worker error: ${result.error}`);
			}
		}
	}

	/**
	 * Read `PRAGMA freelist_count` — the number of free pages currently on the
	 * SQLite freelist (deleted-but-not-yet-reclaimed pages). Returns 0 when not
	 * in SQLite mode or no handle is open. Synchronous, like the other small
	 * pragma readers in this file.
	 */
	getFreelistCount(): number {
		if (!this.sqliteDb) return 0;
		const result = this.sqliteDb.query("PRAGMA freelist_count").get() as {
			freelist_count: number;
		};
		return result.freelist_count;
	}

	/**
	 * Adaptive incremental vacuum — the unattended hourly backstop.
	 *
	 * With auto_vacuum=INCREMENTAL, deleted pages go to the freelist and are
	 * reused by new inserts; the file only shrinks when we return surplus free
	 * pages to the OS via `PRAGMA incremental_vacuum`. A fixed 8000-page chunk
	 * per hour is fine in steady state, but after a retention *drop* the
	 * freelist can hold hundreds of thousands of pages — at 8000/hour that file
	 * shrinks over weeks. This method instead scales reclaim with the current
	 * freelist so the file recovers over hours.
	 *
	 * It does NOT reclaim everything in one transaction. It drives the
	 * single-chunk `incrementalVacuum()` primitive repeatedly:
	 *   - each worker call reclaims at most `chunkPages` (~64 MiB at 4 KiB),
	 *     bounding how long any one write transaction holds SQLite's single
	 *     writer slot;
	 *   - a per-tick ceiling of `maxPagesPerTick` (~1 GiB) caps total reclaim
	 *     for one hourly tick;
	 *   - between chunks we yield (`setTimeout(25)`) so concurrent proxy writes
	 *     (rate-limit updates, OAuth refresh, post-processor inserts) can
	 *     interleave and aren't starved.
	 *
	 * This keeps the LIVE proxy responsive while still draining a large
	 * surplus over a handful of ticks. For a large *immediate* reclaim, the
	 * one-off `scripts/shrink-db.sh` is the fast path; this is the hands-off
	 * backstop.
	 *
	 * A STALL GUARD breaks the loop if a chunk fails to decrease the freelist
	 * (e.g. auto_vacuum != 2 makes `incrementalVacuum()` a no-op, or writer
	 * contention prevents progress) so we never spin on a no-op.
	 *
	 * `reclaimedPages` is the actual freelist delta across the whole call
	 * (first reading minus last, clamped at >= 0). Under concurrent inserts
	 * this is approximate — new deletes can re-grow the freelist mid-call — but
	 * it's a faithful "how much did the file shrink" signal for logging.
	 */
	async incrementalVacuumAdaptive(opts?: {
		maxPagesPerTick?: number;
		chunkPages?: number;
	}): Promise<{ reclaimedPages: number; chunks: number }> {
		if (!this.sqliteDb || !this.resolvedDbPath) {
			return { reclaimedPages: 0, chunks: 0 };
		}

		const MAX = opts?.maxPagesPerTick ?? 262144; // ~1 GiB at 4 KiB pages — per-tick reclaim ceiling
		const CHUNK = opts?.chunkPages ?? 16384; // ~64 MiB per worker call — bounds each writer-slot hold

		const initialFreelist = this.getFreelistCount();
		let freelist = initialFreelist;
		if (freelist <= 0) {
			// Nothing to reclaim — steady state. Avoid spawning a worker.
			return { reclaimedPages: 0, chunks: 0 };
		}

		const budget = Math.min(freelist, MAX);
		let requestedPages = 0;
		let chunks = 0;

		while (requestedPages < budget && freelist > 0) {
			const n = Math.min(CHUNK, budget - requestedPages);
			const before = this.getFreelistCount();
			await this.incrementalVacuum(n); // one bounded worker txn
			const after = this.getFreelistCount();
			requestedPages += n;
			chunks += 1;

			// STALL GUARD: if the freelist didn't shrink, further chunks won't
			// either (no-op auto_vacuum mode, or writer contention). Stop rather
			// than spin.
			if (after >= before) {
				break;
			}

			freelist = after;

			// More work to do — yield the writer slot briefly so concurrent
			// proxy writes can interleave between chunks.
			if (requestedPages < budget && freelist > 0) {
				await new Promise((r) => setTimeout(r, 25));
			}
		}

		const finalFreelist = this.getFreelistCount();
		const reclaimedPages = Math.max(0, initialFreelist - finalFreelist);
		return { reclaimedPages, chunks };
	}

	// API Key operations delegated to repository
	async getApiKeys() {
		return withDatabaseRetry(
			() => this.apiKeys.findAll(),
			this.retryConfig,
			"getApiKeys",
		);
	}

	async getActiveApiKeys() {
		return withDatabaseRetry(
			() => this.apiKeys.findActive(),
			this.retryConfig,
			"getActiveApiKeys",
		);
	}

	async getApiKey(id: string) {
		return withDatabaseRetry(
			() => this.apiKeys.findById(id),
			this.retryConfig,
			"getApiKey",
		);
	}

	async getApiKeyByName(name: string) {
		return withDatabaseRetry(
			() => this.apiKeys.findByName(name),
			this.retryConfig,
			"getApiKeyByName",
		);
	}

	async apiKeyNameExists(name: string): Promise<boolean> {
		return withDatabaseRetry(
			() => this.apiKeys.nameExists(name),
			this.retryConfig,
			"apiKeyNameExists",
		);
	}

	async createApiKey(apiKey: {
		id: string;
		name: string;
		hashedKey: string;
		prefixLast8: string;
		createdAt: number;
		lastUsed?: number | null;
		isActive: boolean;
		role?: "admin" | "api-only";
	}): Promise<void> {
		await withDatabaseRetry(
			() =>
				this.apiKeys.create({
					id: apiKey.id,
					name: apiKey.name,
					hashed_key: apiKey.hashedKey,
					prefix_last_8: apiKey.prefixLast8,
					created_at: apiKey.createdAt,
					last_used: apiKey.lastUsed || null,
					is_active: apiKey.isActive ? 1 : 0,
					role: apiKey.role || "api-only",
				}),
			this.retryConfig,
			"createApiKey",
		);
	}

	async updateApiKeyUsage(id: string, timestamp: number): Promise<void> {
		await withDatabaseRetry(
			() => this.apiKeys.updateUsage(id, timestamp),
			this.retryConfig,
			"updateApiKeyUsage",
		);
	}

	async disableApiKey(id: string): Promise<boolean> {
		return withDatabaseRetry(
			() => this.apiKeys.disable(id),
			this.retryConfig,
			"disableApiKey",
		);
	}

	async disableApiKeyKeepingOneActive(id: string): Promise<boolean> {
		return withDatabaseRetry(
			() => this.apiKeys.disableKeepingOneActive(id),
			this.retryConfig,
			"disableApiKeyKeepingOneActive",
		);
	}

	async deleteApiKeyKeepingOneActive(id: string): Promise<boolean> {
		return withDatabaseRetry(
			() => this.apiKeys.deleteKeepingOneActive(id),
			this.retryConfig,
			"deleteApiKeyKeepingOneActive",
		);
	}

	async enableApiKey(id: string): Promise<boolean> {
		return withDatabaseRetry(
			() => this.apiKeys.enable(id),
			this.retryConfig,
			"enableApiKey",
		);
	}

	async deleteApiKey(id: string): Promise<boolean> {
		return withDatabaseRetry(
			() => this.apiKeys.delete(id),
			this.retryConfig,
			"deleteApiKey",
		);
	}

	async updateApiKeyRole(
		id: string,
		role: "admin" | "api-only",
	): Promise<boolean> {
		return withDatabaseRetry(
			() => this.apiKeys.updateRole(id, role),
			this.retryConfig,
			"updateApiKeyRole",
		);
	}

	async countActiveApiKeys(): Promise<number> {
		return withDatabaseRetry(
			() => this.apiKeys.countActive(),
			this.retryConfig,
			"countActiveApiKeys",
		);
	}

	async countAllApiKeys(): Promise<number> {
		return withDatabaseRetry(
			() => this.apiKeys.countAll(),
			this.retryConfig,
			"countAllApiKeys",
		);
	}

	/**
	 * Clear all API keys (for testing purposes)
	 */
	async clearApiKeys(): Promise<void> {
		await withDatabaseRetry(
			() => this.apiKeys.clearAll(),
			this.retryConfig,
			"clearApiKeys",
		);
	}

	/**
	 * Get the stats repository for consolidated stats access
	 */
	getStatsRepository(): StatsRepository {
		return this.stats;
	}

	// ── Combo operations delegated to repository ──────────────────────────────

	async createCombo(name: string, description?: string | null): Promise<Combo> {
		return this.combo.create(name, description);
	}

	async listCombos(): Promise<Combo[]> {
		return this.combo.findAll();
	}

	async getCombo(id: string): Promise<Combo | null> {
		return this.combo.findById(id);
	}

	async updateCombo(
		id: string,
		fields: Partial<{
			name: string;
			description: string | null;
			enabled: boolean;
		}>,
	): Promise<Combo> {
		return this.combo.update(id, fields);
	}

	async deleteCombo(id: string): Promise<void> {
		await this.combo.delete(id);
	}

	async addComboSlot(
		comboId: string,
		accountId: string,
		model: string,
		priority: number,
	): Promise<ComboSlot> {
		return this.combo.addSlot(comboId, accountId, model, priority);
	}

	async updateComboSlot(
		slotId: string,
		fields: Partial<{ model: string; priority: number; enabled: boolean }>,
	): Promise<ComboSlot> {
		return this.combo.updateSlot(slotId, fields);
	}

	async removeComboSlot(slotId: string): Promise<void> {
		await this.combo.removeSlot(slotId);
	}

	async getComboSlots(comboId: string): Promise<ComboSlot[]> {
		return this.combo.getSlots(comboId);
	}

	async reorderComboSlots(comboId: string, slotIds: string[]): Promise<void> {
		await this.combo.reorderSlots(comboId, slotIds);
	}

	async setFamilyCombo(
		family: ComboFamily,
		comboId: string | null,
		enabled: boolean,
	): Promise<void> {
		await this.combo.setFamilyAssignment(family, comboId, enabled);
	}

	async getFamilyAssignments(): Promise<ComboFamilyAssignment[]> {
		return this.combo.getFamilyAssignments();
	}

	async setFamilyPolicy(
		family: ComboFamily,
		fields: ComboFamilyPolicyUpdateInput,
	): Promise<ComboFamilyAssignment> {
		return this.combo.updateFamilyPolicy(family, fields);
	}

	async getComboRoutingPolicy(
		family: ComboFamily,
	): Promise<ComboRoutingPolicySnapshot> {
		return this.combo.getRoutingPolicySnapshot(family);
	}

	async getRoutingPolicyRevision(): Promise<number> {
		return this.combo.getRoutingPolicyRevision();
	}

	async previewFamilyAliasPolicy(
		input?: FamilyAliasPolicyPreviewInput,
	): Promise<FamilyAliasPolicyPreview> {
		return this.combo.previewFamilyAliasPolicy(input);
	}

	async applyFamilyAliasPolicy(
		input: FamilyAliasPolicyApplyInput,
	): Promise<FamilyAliasPolicyApplyResult> {
		return this.combo.applyFamilyAliasPolicy(input);
	}

	/**
	 * Revision-CAS plus per-row guarded `model_mappings` replacement, all in
	 * one batch. Throws a `stale_model_mappings_write` conflict (with `reason`
	 * "revision" or "row") and writes nothing when any guard is stale.
	 */
	async applyGuardedModelMappingsWrites(
		input: GuardedModelMappingsWriteInput,
	): Promise<GuardedModelMappingsWriteResult> {
		return this.combo.applyGuardedModelMappingsWrites(input);
	}

	async applyFamilyPolicyChanges(
		changes: ComboFamilyPolicyChanges,
	): Promise<ComboFamilyPolicyApplyResult> {
		return this.combo.applyFamilyPolicyChanges(changes);
	}

	async getComboEnrollmentRules(
		family: ComboFamily,
		comboId?: string,
	): Promise<ComboEnrollmentRule[]> {
		return this.combo.getEnrollmentRules(family, comboId);
	}

	async createComboMembershipExclusion(
		input: ComboMembershipExclusionCreateInput,
	): Promise<ComboMembershipExclusion> {
		return this.combo.createMembershipExclusion(input);
	}

	async restoreComboMembership(
		family: ComboFamily,
		comboId: string,
		accountId: string,
	): Promise<void> {
		await this.combo.restoreMembership(family, comboId, accountId);
	}

	async getComboMembershipExclusions(
		family: ComboFamily,
		comboId?: string,
	): Promise<ComboMembershipExclusion[]> {
		return this.combo.getMembershipExclusions(family, comboId);
	}

	async getActiveComboForFamily(
		family: ComboFamily,
	): Promise<ComboWithSlots | null> {
		return this.combo.getActiveComboForFamily(family);
	}

	// Route lanes stored in the database (#971); the proxy's
	// ModelRouteProfileController uses these as its store.
	async getModelRouteProfileConfig(): Promise<StoredRouteProfileConfig | null> {
		return this.routeProfileConfig.read();
	}

	async getModelRouteProfileRevision(): Promise<number | null> {
		return this.routeProfileConfig.readRevision();
	}

	/** Returns the new revision, or null when the stored revision moved. */
	async saveModelRouteProfileConfig(
		input: SaveRouteProfileConfigInput,
	): Promise<number | null> {
		return this.routeProfileConfig.save(input);
	}

	// The proxy's ModelRouteSessionRegistry uses these as its store (#1135).
	loadModelRouteBinding(
		apiKeyId: string,
		sessionId: string,
	): Promise<StoredModelRouteBinding | null> {
		return this.modelRouteBindings.read(apiKeyId, sessionId);
	}

	saveModelRouteBinding(
		apiKeyId: string,
		sessionId: string,
		binding: StoredModelRouteBinding,
	): Promise<void> {
		return this.modelRouteBindings.save(apiKeyId, sessionId, binding);
	}
}
