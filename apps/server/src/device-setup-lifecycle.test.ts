import { describe, expect, it, mock } from "bun:test";
import { ExternalUsageRepository } from "../../../packages/database/src/repositories/external-usage.repository";
import { ExternalCodexScanner } from "../../../packages/http-api/src/services/external-codex-scanner";
import { isAnchoredWeeklyWindow } from "../../../packages/http-api/src/services/usage-window-ledger";
import { startExternalCodexScheduler } from "../../../packages/proxy/src/external-codex-scheduler";

// Server unit tests exercise exported pure lifecycle helpers without booting a
// database. The production database barrel imports generated worker modules,
// which intentionally do not exist until the build step runs.
mock.module("@hov-router/database", () => ({
	AsyncDbWriter: class {},
	ExternalUsageRepository,
	DatabaseFactory: {},
	initPayloadEncryption: async () => {},
}));

class MockHttpApiService {}
class MockIncidentService {
	setProbes() {}
	watchPricingCatalog() {}
	start() {}
	stop() {}
	notifyUsageSnapshot() {}
	async handleMemberNoticeDeliveryFailed() {}
	async handleMemberNoticeDelivered() {}
	async evaluateClosedWindowPricing() {}
}
// startServer() calls this on the ledger it constructs; keep the stand-in
// complete so booting startServer against this mock cannot throw.
class MockUsageWindowLedger {
	async revalueStaleClosedWindows() {
		return {
			scanned: 0,
			stamped: 0,
			valueChanged: 0,
			skipped: 0,
			valueDeltaUsd: 0,
		};
	}
}
class MockCodexResetCreditObserver {
	async observeSnapshot() {}
	async observeUsageData() {}
}
const restorePendingRotations = mock(async () => 0);

mock.module("@hov-router/http-api", () => ({
	ExternalCodexScanner,
	IncidentService: MockIncidentService,
	APIRouter: MockHttpApiService,
	AuthService: MockHttpApiService,
	CodexResetCreditObserver: MockCodexResetCreditObserver,
	UsageWindowLedger: MockUsageWindowLedger,
	apiNotFoundResponse: () => new Response(null, { status: 404 }),
	classifyAuthPath: () => null,
	collectRoutingReviewItems: async () => [],
	createCodexPollFollowUp: () => ({ observeSnapshot: async () => {} }),
	createForwardedHostReader: () => () => null,
	createTailscaleDashboardVerifier: () => () => null,
	isAnchoredWeeklyWindow,
	isApiNamespace: () => false,
	memberNoticeStartupWarning: () => null,
	runMemberNoticePass: async () => {},
	startMemberNoticeScheduler: () => async () => {},
	createServerDeviceSetupCoordinator: () => ({
		tick: async () => {},
		dispose: () => {},
		drain: async () => {},
	}),
}));
mock.module("@hov-router/openai-responses-adapter", () => ({
	handleResponsesRequest: async () => new Response(),
}));
mock.module("@hov-router/providers", () => ({
	CODEX_DEFAULT_ENDPOINT: "https://example.invalid",
	CODEX_PING_MODEL: "test-model",
	consumeCodexResetCredit: async () => ({ kind: "network" }),
	fetchCodexResetCredits: async () => ({
		ok: false,
		reason: "network",
		status: null,
	}),
	fetchCodexUsageData: async () => null,
	fetchCodexUsageOnDemand: async () => null,
	extractChatGptAccountId: () => null,
	extractWeeklyResetTime: () => null,
	getOAuthProvider: () => ({ getOAuthConfig: () => ({ clientId: "test" }) }),
	getProvider: () => null,
	getRankingUtilizationForProvider: () => null,
	getRepresentativeUtilizationForProvider: () => null,
	isCodexSubscriptionEndpoint: () => false,
	resolveCodexEndpoint: (endpoint: string) => endpoint,
	setProviderModelDefaultOverrides: () => {},
	usageCache: { clear: () => {} },
}));
mock.module("@hov-router/providers/bedrock", () => ({
	canUseInferenceProfileDynamic: async () => false,
	parseBedrockConfig: () => null,
	translateModelName: (model: string) => model,
}));
mock.module("@hov-router/proxy", () => {
	class Scheduler {
		stop() {}
	}
	return {
		AnthropicDegradedModeCoordinator: class {},
		CacheAffinityOrderer: class {},
		CacheKeepaliveScheduler: Scheduler,
		CohortSealService: class {
			dispose() {}
		},
		clearAccountRefreshCache: () => {},
		codexTokenNamesAccount: () => false,
		configurePendingRotationPersistence: () => {},
		createAnthropicDegradedDetailedEventSink: () => undefined,
		createAnthropicDegradedRuntimeHealth: () => ({}),
		createDurableServerToolReplayWriterAdmission: () => ({
			status: "unavailable" as const,
			reason: "invalid_store" as const,
			writerAdmission: { enabled: false as const },
		}),
		createGuardCorrelationVerifier: () => undefined,
		createPendingRotationStore: () => ({}),
		createServerToolReplayRuntime: async () => ({
			status: "disabled" as const,
		}),
		DegradedModeObservability: class {},
		DegradedOwnerOverlay: class {},
		drainUsageCollector: async () => {},
		forceCloseCircuit: () => {},
		getCodexModels: async () => null,
		getOpenAICompatibleModels: async () => null,
		getModelCatalog: () => null,
		getUsageCollectorHealth: () => null,
		getValidAccessToken: async () => null,
		handleProxy: async () => new Response(),
		initCodexModelCatalogRefresh: () => () => {},
		initModelCatalogRefresh: () => () => {},
		initProxy: () => {},
		lowestTierCodexModel: () => null,
		markAccountTokensFresh: () => {},
		ModelRouteSessionRegistry: class {},
		parseModelRouteProfiles: () => [],
		markBackendRetiring: () => {},
		recordCodexUsageSnapshot: async () => {},
		refreshModelCatalog: async () => ({ success: true }),
		refreshTokenAfterRejectedRedemption: async () => false,
		reservePendingRotationSlots: async () => ({
			reserved: 0,
			storageFull: 0,
			failed: 0,
		}),
		registerAccountRemovalTrackingClearer: () => {},
		registerCodexResetRedeemer: () => {},
		registerCodexUsageRefresher: () => {},
		registerPollingRestarter: () => {},
		registerRefreshClearer: () => {},
		restoreModelRouteBindings: async () => {},
		restorePendingRotations,
		startGlobalTokenHealthChecks: () => {},
		startExternalCodexScheduler,
		startIntegrityScheduler: () => () => {},
		startZaiPeakHoursPause: () => () => {},
		stopGlobalTokenHealthChecks: () => {},
		unregisterAccountRemovalTrackingClearer: () => {},
		unregisterCodexResetRedeemer: () => {},
		unregisterCodexUsageRefresher: () => {},
		unregisterPollingRestarter: () => {},
		unregisterRefreshClearer: () => {},
		upstreamTransportTracker: {
			snapshot: () => ({
				windowMs: 300_000,
				unreachableAfter: 5,
				unreachable: [],
				providers: {},
			}),
		},
	};
});

const {
	DEVICE_SETUP_RECOVERY_INTERVAL_MS,
	restorePendingRotationsBeforeRuntimeRefresh,
	startDeviceSetupRecoveryLifecycle,
} = await import("./server");

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

describe("pending rotation startup restore", () => {
	it("supplies the durable account resolver before runtime refresh can start", async () => {
		const getAccount = mock(async (accountId: string) =>
			accountId === "legacy-account" ? { created_at: 2468 } : null,
		);
		restorePendingRotations.mockImplementationOnce(async (resolver) => {
			expect(await resolver("legacy-account")).toEqual({ created_at: 2468 });
			expect(await resolver("missing-account")).toBeNull();
			return 1;
		});

		await expect(
			restorePendingRotationsBeforeRuntimeRefresh({ getAccount } as never),
		).resolves.toBe(1);
		expect(getAccount).toHaveBeenCalledWith("legacy-account");
		expect(getAccount).toHaveBeenCalledWith("missing-account");
	});
});

describe("device setup recovery lifecycle", () => {
	it("runs one bounded startup tick before scheduling periodic recovery", async () => {
		let tickCount = 0;
		let scheduled: (() => void) | null = null;
		let scheduledInterval = 0;
		const startup = deferred();
		const lifecyclePromise = startDeviceSetupRecoveryLifecycle(
			{
				tick: async () => {
					tickCount += 1;
					await startup.promise;
				},
				dispose: () => {},
				drain: async () => {},
			},
			{
				schedule: (callback, intervalMs) => {
					scheduled = callback;
					scheduledInterval = intervalMs;
					return 1;
				},
				cancel: () => {},
			},
		);

		expect(tickCount).toBe(1);
		expect(scheduled).toBeNull();
		startup.resolve();
		await lifecyclePromise;
		expect(scheduled).not.toBeNull();
		expect(scheduledInterval).toBe(DEVICE_SETUP_RECOVERY_INTERVAL_MS);
	});

	it("prevents overlapping periodic ticks", async () => {
		let tickCount = 0;
		let scheduled: (() => void | Promise<void>) | null = null;
		const periodic = deferred();
		const stop = await startDeviceSetupRecoveryLifecycle(
			{
				tick: async () => {
					tickCount += 1;
					if (tickCount === 2) await periodic.promise;
				},
				dispose: () => {},
				drain: async () => {},
			},
			{
				schedule: (callback) => {
					scheduled = callback;
					return 1;
				},
				cancel: () => {},
			},
		);

		if (!scheduled) throw new Error("recovery callback was not scheduled");
		const firstPeriodicTick = scheduled();
		await Promise.resolve();
		const coalescedTick = scheduled();
		await Promise.resolve();
		expect(tickCount).toBe(2);

		periodic.resolve();
		await firstPeriodicTick;
		await coalescedTick;
		await scheduled();
		expect(tickCount).toBe(3);
		await stop();
	});

	it("awaits an in-flight recovery tick before shutdown may close shared resources", async () => {
		let scheduled: (() => void | Promise<void>) | null = null;
		let tickCount = 0;
		let disposed = false;
		let drained = false;
		let databaseClosed = false;
		const periodic = deferred();
		const stop = await startDeviceSetupRecoveryLifecycle(
			{
				tick: async () => {
					tickCount += 1;
					if (tickCount === 2) await periodic.promise;
				},
				dispose: () => {
					disposed = true;
				},
				drain: async () => {
					drained = true;
				},
			},
			{
				schedule: (callback) => {
					scheduled = callback;
					return 1;
				},
				cancel: () => {},
			},
		);

		if (!scheduled) throw new Error("recovery callback was not scheduled");
		const inFlightTick = scheduled();
		await Promise.resolve();
		const shutdown = stop().then(() => {
			databaseClosed = true;
		});
		await Promise.resolve();

		expect(disposed).toBe(true);
		expect(drained).toBe(false);
		expect(databaseClosed).toBe(false);

		periodic.resolve();
		await inFlightTick;
		await shutdown;
		expect(drained).toBe(true);
		expect(databaseClosed).toBe(true);

		await scheduled();
		expect(tickCount).toBe(2);
	});

	it("stops scheduling and disposes exactly once without restarting provider authorization", async () => {
		let tickCount = 0;
		let initQwenCount = 0;
		let initCodexCount = 0;
		let disposeCount = 0;
		let cancelCount = 0;
		let scheduled: (() => void) | null = null;
		const coordinator = {
			tick: async () => {
				tickCount += 1;
			},
			dispose: () => {
				disposeCount += 1;
			},
			drain: async () => {},
			initQwen: async () => {
				initQwenCount += 1;
			},
			initCodex: async () => {
				initCodexCount += 1;
			},
		};
		const stop = await startDeviceSetupRecoveryLifecycle(coordinator, {
			schedule: (callback) => {
				scheduled = callback;
				return 1;
			},
			cancel: () => {
				cancelCount += 1;
			},
		});

		expect(tickCount).toBe(1);
		expect(initQwenCount).toBe(0);
		expect(initCodexCount).toBe(0);
		await Promise.all([stop(), stop()]);
		expect(disposeCount).toBe(1);
		expect(cancelCount).toBe(1);

		if (!scheduled) throw new Error("recovery callback was not scheduled");
		scheduled();
		await Promise.resolve();
		expect(tickCount).toBe(1);
	});

	it("contains tick failures and keeps the periodic recovery trigger alive", async () => {
		let tickCount = 0;
		let scheduled: (() => void) | null = null;
		const errors: unknown[] = [];
		const stop = await startDeviceSetupRecoveryLifecycle(
			{
				tick: async () => {
					tickCount += 1;
					if (tickCount === 1) throw new Error("startup recovery failed");
				},
				dispose: () => {},
				drain: async () => {},
			},
			{
				schedule: (callback) => {
					scheduled = callback;
					return 1;
				},
				cancel: () => {},
				onError: (error) => errors.push(error),
			},
		);

		expect(errors).toHaveLength(1);
		if (!scheduled) throw new Error("recovery callback was not scheduled");
		scheduled();
		await Promise.resolve();
		expect(tickCount).toBe(2);
		await stop();
	});
});
