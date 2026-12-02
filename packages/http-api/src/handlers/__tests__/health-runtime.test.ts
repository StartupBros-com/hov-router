import { describe, expect, it, mock } from "bun:test";
import { getGitSha, getVersionSync } from "@hov-router/core";
import {
	restoreAffinityPins,
	SessionAffinityStrategy,
} from "@hov-router/load-balancer";
import type { Account, HealthResponse } from "@hov-router/types";

mock.module("@hov-router/database", () => ({
	AsyncDbWriter: class {
		private queuedJobs = 0;

		enqueue(job: () => void): void {
			this.queuedJobs++;
			queueMicrotask(() => {
				try {
					job();
				} finally {
					this.queuedJobs--;
				}
			});
		}

		getHealth() {
			return {
				healthy: true,
				failureCount: 0,
				recentDrops: 0,
				queuedJobs: this.queuedJobs,
				metadataQueuedJobs: this.queuedJobs,
				payloadQueuedJobs: 0,
				payloadBytesPending: 0,
				oldestMetadataAgeMs: 0,
				oldestPayloadAgeMs: 0,
				metadataDropped: 0,
				payloadDropped: 0,
				payloadDroppedBytes: 0,
			};
		}

		async dispose(): Promise<void> {}
	},
	DatabaseFactory: class DatabaseFactory {},
	DatabaseOperations: class DatabaseOperations {},
	ModelTranslationRepository: class ModelTranslationRepository {},
}));

const { AsyncDbWriter } = await import("@hov-router/database");
const { createHealthHandler } = await import("../health");

describe("health runtime payload", () => {
	it("returns unhealthy status when no routable accounts and no recovery time", async () => {
		const db = {
			getAllAccounts: async () => [
				{ name: "paused1", paused: true, rate_limited_until: null },
				{ name: "paused2", paused: true, rate_limited_until: null },
			],
		} as unknown as import("@hov-router/database").DatabaseOperations;

		const config = {
			getStrategy: () => "session",
			getHealthDetailEnabled: () => false,
		} as unknown as import("@hov-router/config").Config;

		const handler = createHealthHandler(db, config);
		const url = new URL("http://localhost/health");
		const response = await handler(url);
		const body = (await response.json()) as Record<string, unknown>;

		expect(response.status).toBe(503);
		expect(body.status).toBe("unhealthy");
		expect(body.accounts).toBe(2);
	});

	it("reports the Tailscale dashboard origin, even in a 503", async () => {
		const db = {
			getAllAccounts: async () => [],
		} as unknown as import("@hov-router/database").DatabaseOperations;
		const config = {
			getStrategy: () => "session",
			getHealthDetailEnabled: () => false,
		} as unknown as import("@hov-router/config").Config;
		const saved = {
			origin: process.env.HOV_ROUTER_TAILSCALE_ORIGIN,
			socket: process.env.HOV_ROUTER_TAILSCALE_SOCKET,
		};
		const restore = (name: string, value: string | undefined) => {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		};
		try {
			process.env.HOV_ROUTER_TAILSCALE_ORIGIN = "https://router.example.ts.net";
			process.env.HOV_ROUTER_TAILSCALE_SOCKET = "/run/router/dashboard.sock";
			const set = await createHealthHandler(
				db,
				config,
			)(new URL("http://localhost/health"));
			expect(set.status).toBe(503);
			expect(
				((await set.json()) as Record<string, unknown>)
					.tailscaleDashboardOrigin,
			).toBe("https://router.example.ts.net");

			delete process.env.HOV_ROUTER_TAILSCALE_ORIGIN;
			const unset = await createHealthHandler(
				db,
				config,
			)(new URL("http://localhost/health"));
			expect(
				((await unset.json()) as Record<string, unknown>)
					.tailscaleDashboardOrigin,
			).toBeNull();
		} finally {
			restore("HOV_ROUTER_TAILSCALE_ORIGIN", saved.origin);
			restore("HOV_ROUTER_TAILSCALE_SOCKET", saved.socket);
		}
	});

	it("includes runtime health when callbacks are provided", async () => {
		const db = {
			getAllAccounts: async () => [
				{ name: "acc1", paused: false, rate_limited_until: null },
				{ name: "acc2", paused: false, rate_limited_until: null },
				{ name: "acc3", paused: false, rate_limited_until: null },
			],
		} as unknown as import("@hov-router/database").DatabaseOperations;

		const config = {
			getStrategy: () => "session",
			getHealthDetailEnabled: () => false,
		} as unknown as import("@hov-router/config").Config;

		const handler = createHealthHandler(db, config, {
			getAsyncWriterHealth: () => ({
				healthy: true,
				failureCount: 0,
				recentDrops: 0,
				queuedJobs: 2,
				metadataQueuedJobs: 2,
				payloadQueuedJobs: 0,
				payloadBytesPending: 0,
				oldestMetadataAgeMs: 0,
				oldestPayloadAgeMs: 0,
				metadataDropped: 0,
				payloadDropped: 0,
				payloadDroppedBytes: 0,
			}),
			getUsageWorkerHealth: () => ({
				state: "healthy",
			}),
		});

		const url = new URL("http://localhost/health");
		const response = await handler(url);
		const body = (await response.json()) as HealthResponse;

		expect(response.status).toBe(200);
		expect(body.status).toBe("ok");
		expect(body.accounts).toBe(3);
		expect(body.strategy).toBe("session");
		expect(body.runtime).toBeDefined();
		expect(body.runtime?.asyncWriter).toMatchObject({
			healthy: true,
			failureCount: 0,
			queuedJobs: 2,
		});
		expect(body.runtime?.usageWorker).toEqual({
			state: "healthy",
		});
	});

	it("includes the supported aggregate memory snapshot in runtime health", async () => {
		const db = {
			getAllAccounts: async () => [
				{ name: "acc1", paused: false, rate_limited_until: null },
			],
		} as unknown as import("@hov-router/database").DatabaseOperations;
		const config = {
			getStrategy: () => "session",
			getHealthDetailEnabled: () => false,
		} as unknown as import("@hov-router/config").Config;

		const response = await createHealthHandler(db, config, {
			getMemorySnapshot: () => ({
				rss: 101,
				heapTotal: 102,
				heapUsed: 103,
				external: 104,
				arrayBuffers: 105,
				startupRss: 100,
				peakRss: 110,
				rssGrowth: 1,
				uptimeSeconds: 12,
				lifecycle: { trackedStreams: 4, pendingRequests: 5 },
			}),
		})(new URL("http://localhost/health"));
		const body = (await response.json()) as HealthResponse;

		expect(body.runtime?.memory).toEqual({
			rss: 101,
			heapTotal: 102,
			heapUsed: 103,
			external: 104,
			arrayBuffers: 105,
			startupRss: 100,
			peakRss: 110,
			rssGrowth: 1,
			uptimeSeconds: 12,
			lifecycle: { trackedStreams: 4, pendingRequests: 5 },
		});
	});

	it("omits optional runtime and routing health when callbacks are not provided", async () => {
		const db = {
			getAllAccounts: async () => [
				{ name: "acc1", paused: false, rate_limited_until: null },
			],
		} as unknown as import("@hov-router/database").DatabaseOperations;

		const config = {
			getStrategy: () => "session",
		} as unknown as import("@hov-router/config").Config;

		const handler = createHealthHandler(db, config);
		const url = new URL("http://localhost/health");
		const response = await handler(url);
		const body = (await response.json()) as Record<string, unknown>;

		expect(body).not.toHaveProperty("runtime");
		expect(body).not.toHaveProperty("routing");
	});

	it("includes the active strategy's exact routing health snapshot", async () => {
		const db = {
			getAllAccounts: async () => [
				{ name: "acc1", paused: false, rate_limited_until: null },
			],
		} as unknown as import("@hov-router/database").DatabaseOperations;
		const config = {
			getStrategy: () => "session-drain-soonest",
			getHealthDetailEnabled: () => false,
		} as unknown as import("@hov-router/config").Config;
		const routing = {
			affinityEntries: 41,
			routeSuppressionEntries: 3,
			routeSuppressionGcSweeps: 7,
			transitions: {
				atHomeProtections: 11,
				outclassRemaps: {
					crossTier: 13,
					sameTier: 17,
				},
				failoverRemaps: 19,
				snapbackPreservations: 23,
			},
		};

		const response = await createHealthHandler(db, config, {
			getRoutingHealth: () => routing,
		})(new URL("http://localhost/health"));
		const body = (await response.json()) as HealthResponse;

		expect(body.routing).toEqual(routing);
	});

	it("serves health during a pending restore and includes the strategy's settled affinity restore outcome", async () => {
		const db = {
			getAllAccounts: async () => [
				{ name: "test-account", paused: false, rate_limited_until: null },
			],
		} as unknown as import("@hov-router/database").DatabaseOperations;
		const config = {
			getStrategy: () => "session-affinity",
			getHealthDetailEnabled: () => false,
		} as unknown as import("@hov-router/config").Config;
		const strategy = new SessionAffinityStrategy();
		let finishRead!: () => void;
		const pending = new Promise<{ summaries: string[]; capReached: boolean }>(
			(resolve) => {
				finishRead = () => resolve({ summaries: [], capReached: false });
			},
		);
		const restoring = restoreAffinityPins({
			strategy,
			reader: { listAffinityLaneSummariesSince: () => pending },
		});
		const providers = { getRoutingHealth: () => strategy.getRoutingHealth() };
		const url = new URL("http://localhost/health");
		try {
			expect(strategy.affinityRestoreGate()).not.toBeNull();
			const response = await createHealthHandler(db, config, providers)(url);
			const body = (await response.json()) as HealthResponse;
			expect(response.status).toBe(200);
			expect(body.routing?.affinityRestore).toEqual({
				state: "pending",
				recordsRead: 0,
				pinsRestored: 0,
				durationMs: null,
				abandonReason: null,
			});
		} finally {
			finishRead();
			await restoring;
		}
		// A fresh handler avoids the pre-existing two-second health cache.
		const response = await createHealthHandler(db, config, providers)(url);
		const body = (await response.json()) as HealthResponse;
		expect(response.status).toBe(200);
		expect(body.routing?.affinityRestore).toEqual({
			state: "restored",
			recordsRead: 0,
			pinsRestored: 0,
			durationMs: expect.any(Number),
			abandonReason: null,
		});
	});

	it("exposes only the fixed aggregate Anthropic degraded runtime schema", async () => {
		const db = {
			getAllAccounts: async () => [
				{ name: "acc1", paused: false, rate_limited_until: null },
			],
		} as unknown as import("@hov-router/database").DatabaseOperations;
		const config = {
			getStrategy: () => "session",
			getHealthDetailEnabled: () => false,
		} as unknown as import("@hov-router/config").Config;
		const anthropicDegraded = {
			schemaVersion: 1 as const,
			bootId: "or1_boot_public-opaque-value",
			mode: "observe" as const,
			diagnosticsEnabled: false,
			thresholds: {
				largeRequestTokenThreshold: 100_000,
				largeRequestByteThreshold: 262_144,
				evidenceWindowMs: 30_000,
				quorum: 2,
				retryMinMs: 5_000,
				retryFallbackMs: 10_000,
				retryMaxMs: 60_000,
				recoveryWindowMs: 30_000,
				probeLeaseMs: 600_000,
				maxCohorts: 1_024,
			},
			cohorts: {
				total: 4,
				byState: {
					collecting: 1,
					open: 1,
					probing: 1,
					recovering: 1,
				},
				ageBands: {
					under30Seconds: 2,
					from30SecondsTo5Minutes: 1,
					atLeast5Minutes: 1,
				},
			},
			activeProbes: 1,
			attempts: {
				logical: 7,
				guard: 3,
				local: 4,
				physical: 9,
			},
			decisions: {
				suppressedSends: 2,
				wouldSuppressSends: 3,
				probeSends: 1,
				wouldProbeSends: 2,
			},
			terminals: {
				success: 2,
				overload: 1,
				suppressed: 1,
				failure: 1,
				cancelled: 1,
				timeout: 1,
			},
			droppedEvents: 5,
			droppedEvidence: 6,
			saturation: false,
		};

		const response = await createHealthHandler(db, config, {
			getAnthropicDegradedHealth: () => anthropicDegraded,
		})(new URL("http://localhost/health?detail=1"));
		const body = (await response.json()) as HealthResponse;

		expect(body.runtime?.anthropicDegraded).toEqual(anthropicDegraded);
		expect(Object.keys(body.runtime?.anthropicDegraded ?? {})).toEqual([
			"schemaVersion",
			"bootId",
			"mode",
			"diagnosticsEnabled",
			"thresholds",
			"cohorts",
			"activeProbes",
			"attempts",
			"decisions",
			"terminals",
			"droppedEvents",
			"droppedEvidence",
			"saturation",
		]);
		const serialized = JSON.stringify(body);
		for (const forbidden of [
			"cohortId",
			"accountId",
			"ownerId",
			"logicalRequestId",
			"estimatedInputTokens",
			"bodyBytes",
			"requestBody",
			"responseBody",
			"raw-prompt",
			"authorization",
		]) {
			expect(serialized).not.toContain(forbidden);
		}
	});

	it("keeps independent runtime snapshots restart-scoped with no retained history", async () => {
		const db = {
			getAllAccounts: async () => [
				{ name: "acc1", paused: false, rate_limited_until: null },
			],
		} as unknown as import("@hov-router/database").DatabaseOperations;
		const config = {
			getStrategy: () => "session",
		} as unknown as import("@hov-router/config").Config;
		const base = {
			schemaVersion: 1 as const,
			mode: "off" as const,
			diagnosticsEnabled: false,
			thresholds: {
				largeRequestTokenThreshold: 100_000,
				largeRequestByteThreshold: 262_144,
				evidenceWindowMs: 30_000,
				quorum: 2,
				retryMinMs: 5_000,
				retryFallbackMs: 10_000,
				retryMaxMs: 60_000,
				recoveryWindowMs: 30_000,
				probeLeaseMs: 600_000,
				maxCohorts: 1_024,
			},
			cohorts: {
				total: 0,
				byState: { collecting: 0, open: 0, probing: 0, recovering: 0 },
				ageBands: {
					under30Seconds: 0,
					from30SecondsTo5Minutes: 0,
					atLeast5Minutes: 0,
				},
			},
			activeProbes: 0,
			attempts: { logical: 0, guard: 0, local: 0, physical: 0 },
			decisions: {
				suppressedSends: 0,
				wouldSuppressSends: 0,
				probeSends: 0,
				wouldProbeSends: 0,
			},
			terminals: {
				success: 0,
				overload: 0,
				suppressed: 0,
				failure: 0,
				cancelled: 0,
				timeout: 0,
			},
			droppedEvents: 0,
			droppedEvidence: 0,
			saturation: false,
		};
		const first = createHealthHandler(db, config, {
			getAnthropicDegradedHealth: () => ({ ...base, bootId: "or1_boot_first" }),
		});
		const second = createHealthHandler(db, config, {
			getAnthropicDegradedHealth: () => ({
				...base,
				bootId: "or1_boot_second",
			}),
		});

		const firstBody = (await (
			await first(new URL("http://localhost/health"))
		).json()) as HealthResponse;
		const secondBody = (await (
			await second(new URL("http://localhost/health"))
		).json()) as HealthResponse;
		expect(firstBody.runtime?.anthropicDegraded?.bootId).toBe("or1_boot_first");
		expect(secondBody.runtime?.anthropicDegraded?.bootId).toBe(
			"or1_boot_second",
		);
		expect(secondBody.runtime?.anthropicDegraded?.attempts.logical).toBe(0);
	});

	// #384: retention cleanup silently swallowed failures into a log line with
	// no way to distinguish "healthy" from "dead for weeks". getRetentionStatus
	// surfaces that via runtime.storage.retention, mirroring how
	// getIntegrityStatus surfaces runtime.storage.integrity.
	it("includes runtime.storage.retention with lastSuccessAt when retention succeeded", async () => {
		const db = {
			getAllAccounts: async () => [
				{ name: "acc1", paused: false, rate_limited_until: null },
			],
		} as unknown as import("@hov-router/database").DatabaseOperations;

		const config = {
			getStrategy: () => "session",
		} as unknown as import("@hov-router/config").Config;

		const lastSuccessAt = Date.now() - 60_000;
		const handler = createHealthHandler(db, config, {
			getRetentionStatus: () => ({
				lastSuccessAt,
				lastError: null,
				lastErrorAt: null,
			}),
		});

		const url = new URL("http://localhost/health");
		const response = await handler(url);
		const body = (await response.json()) as HealthResponse;

		expect(body.runtime?.storage?.retention).toEqual({
			lastSuccessAt: new Date(lastSuccessAt).toISOString(),
			lastError: null,
			lastErrorAt: null,
		});
	});

	it("includes runtime.storage.retention with lastError when retention failed", async () => {
		const db = {
			getAllAccounts: async () => [
				{ name: "acc1", paused: false, rate_limited_until: null },
			],
		} as unknown as import("@hov-router/database").DatabaseOperations;

		const config = {
			getStrategy: () => "session",
		} as unknown as import("@hov-router/config").Config;

		const lastErrorAt = Date.now() - 5_000;
		const handler = createHealthHandler(db, config, {
			getRetentionStatus: () => ({
				lastSuccessAt: null,
				lastError: "statement timeout",
				lastErrorAt,
			}),
		});

		const url = new URL("http://localhost/health");
		const response = await handler(url);
		const body = (await response.json()) as HealthResponse;

		expect(body.runtime?.storage?.retention).toEqual({
			lastSuccessAt: null,
			lastError: "statement timeout",
			lastErrorAt: new Date(lastErrorAt).toISOString(),
		});
	});

	it("omits runtime.storage.retention when getRetentionStatus is not provided", async () => {
		const db = {
			getAllAccounts: async () => [
				{ name: "acc1", paused: false, rate_limited_until: null },
			],
		} as unknown as import("@hov-router/database").DatabaseOperations;

		const config = {
			getStrategy: () => "session",
		} as unknown as import("@hov-router/config").Config;

		const handler = createHealthHandler(db, config);
		const url = new URL("http://localhost/health");
		const response = await handler(url);
		const body = (await response.json()) as HealthResponse;

		expect(body.runtime?.storage?.retention).toBeUndefined();
	});

	// #827: on a full disk the router drops log lines, may have spent its
	// start reserve, and may have survived an error nothing caught. None of
	// that stops it serving, so health is the only place it shows.
	it("includes runtime.storage.fullDisk with what the router is doing without", async () => {
		const db = {
			getAllAccounts: async () => [
				{ name: "acc1", paused: false, rate_limited_until: null },
			],
		} as unknown as import("@hov-router/database").DatabaseOperations;

		const config = {
			getStrategy: () => "session",
		} as unknown as import("@hov-router/config").Config;

		const logFailedAt = Date.now() - 9_000;
		const uncaughtAt = Date.now() - 4_000;
		const handler = createHealthHandler(db, config, {
			getFullDiskStatus: () => ({
				logFile: {
					suspended: true,
					dropped: 12,
					failures: 3,
					lastError: "ENOSPC",
					lastErrorAt: logFailedAt,
				},
				startReserveArmed: false,
				uncaughtErrors: {
					count: 2,
					lastError: "SQLITE_FULL",
					lastErrorAt: uncaughtAt,
				},
			}),
		});

		const response = await handler(new URL("http://localhost/health"));
		const body = (await response.json()) as HealthResponse;

		expect(body.runtime?.storage?.fullDisk).toEqual({
			logFile: {
				suspended: true,
				dropped: 12,
				failures: 3,
				lastError: "ENOSPC",
				lastErrorAt: new Date(logFailedAt).toISOString(),
			},
			startReserveArmed: false,
			uncaughtErrors: {
				count: 2,
				lastError: "SQLITE_FULL",
				lastErrorAt: new Date(uncaughtAt).toISOString(),
			},
		});
	});

	it("reports a quiet runtime.storage.fullDisk before anything has gone wrong", async () => {
		const db = {
			getAllAccounts: async () => [
				{ name: "acc1", paused: false, rate_limited_until: null },
			],
		} as unknown as import("@hov-router/database").DatabaseOperations;

		const config = {
			getStrategy: () => "session",
		} as unknown as import("@hov-router/config").Config;

		const handler = createHealthHandler(db, config, {
			getRetentionStatus: () => ({
				lastSuccessAt: null,
				lastError: null,
				lastErrorAt: null,
			}),
			getFullDiskStatus: () => ({
				logFile: null,
				startReserveArmed: null,
				uncaughtErrors: { count: 0, lastError: null, lastErrorAt: null },
			}),
		});

		const response = await handler(new URL("http://localhost/health"));
		const body = (await response.json()) as HealthResponse;

		expect(body.runtime?.storage?.fullDisk).toEqual({
			logFile: null,
			startReserveArmed: null,
			uncaughtErrors: { count: 0, lastError: null, lastErrorAt: null },
		});
		// The other storage blocks are still there beside it.
		expect(body.runtime?.storage?.retention).toBeDefined();
	});

	// A zero count and "nothing is counting" must not look the same: the
	// full-disk scenario reads this to prove the handlers are installed.
	it("says so when nothing is watching for uncaught full-disk errors", async () => {
		const db = {
			getAllAccounts: async () => [
				{ name: "acc1", paused: false, rate_limited_until: null },
			],
		} as unknown as import("@hov-router/database").DatabaseOperations;

		const config = {
			getStrategy: () => "session",
		} as unknown as import("@hov-router/config").Config;

		const handler = createHealthHandler(db, config, {
			getFullDiskStatus: () => ({
				logFile: null,
				startReserveArmed: true,
				uncaughtErrors: null,
			}),
		});

		const response = await handler(new URL("http://localhost/health"));
		const body = (await response.json()) as HealthResponse;

		expect(body.runtime?.storage?.fullDisk).toEqual({
			logFile: null,
			startReserveArmed: true,
			uncaughtErrors: null,
		});
	});

	it("omits runtime.storage.fullDisk when getFullDiskStatus is not provided", async () => {
		const db = {
			getAllAccounts: async () => [
				{ name: "acc1", paused: false, rate_limited_until: null },
			],
		} as unknown as import("@hov-router/database").DatabaseOperations;

		const config = {
			getStrategy: () => "session",
		} as unknown as import("@hov-router/config").Config;

		const handler = createHealthHandler(db, config);
		const response = await handler(new URL("http://localhost/health"));
		const body = (await response.json()) as HealthResponse;

		expect(body.runtime?.storage?.fullDisk).toBeUndefined();
	});
});

describe("AsyncDbWriter.getHealth", () => {
	it("reports healthy state with zero failures by default", async () => {
		const writer = new AsyncDbWriter();
		const health = writer.getHealth();

		expect(health).toEqual({
			healthy: true,
			failureCount: 0,
			recentDrops: 0,
			queuedJobs: 0,
			metadataQueuedJobs: 0,
			payloadQueuedJobs: 0,
			payloadBytesPending: 0,
			oldestMetadataAgeMs: 0,
			oldestPayloadAgeMs: 0,
			metadataDropped: 0,
			payloadDropped: 0,
			payloadDroppedBytes: 0,
		});

		await writer.dispose();
	});

	it("returns numeric queuedJobs after enqueue", async () => {
		const writer = new AsyncDbWriter();
		writer.enqueue(() => {});

		const health = writer.getHealth();
		expect(typeof health.queuedJobs).toBe("number");
		expect(health.queuedJobs).toBeGreaterThanOrEqual(0);

		await writer.dispose();
	});
});

describe("computePoolStatus", () => {
	it("calculates pool status with mixed account states", async () => {
		const { computePoolStatus } = await import("../health");
		const now = Date.now();

		const accounts = [
			{ name: "available1", paused: false, rate_limited_until: null },
			{ name: "available2", paused: false, rate_limited_until: null },
			{ name: "paused1", paused: true, rate_limited_until: null },
			{ name: "paused2", paused: true, rate_limited_until: null },
			{
				name: "rate-limited",
				paused: false,
				rate_limited_until: now + 3600000,
			},
		] as unknown as Account[];

		const status = computePoolStatus(accounts, now);

		expect(status.configured).toBe(5);
		expect(status.paused).toBe(2);
		expect(status.rate_limited).toBe(1);
		expect(status.routable).toBe(2);
		expect(status.next_available_at).toBe(
			new Date(now + 3600000).toISOString(),
		);
	});

	it("handles empty pool", async () => {
		const { computePoolStatus } = await import("../health");
		const status = computePoolStatus([], Date.now());

		expect(status.configured).toBe(0);
		expect(status.paused).toBe(0);
		expect(status.rate_limited).toBe(0);
		expect(status.routable).toBe(0);
		expect(status.next_available_at).toBeNull();
	});

	it("handles all paused accounts", async () => {
		const { computePoolStatus } = await import("../health");
		const accounts = [
			{ name: "paused1", paused: true, rate_limited_until: null },
			{ name: "paused2", paused: true, rate_limited_until: null },
		] as unknown as Account[];

		const status = computePoolStatus(accounts, Date.now());

		expect(status.configured).toBe(2);
		expect(status.paused).toBe(2);
		expect(status.rate_limited).toBe(0);
		expect(status.routable).toBe(0);
		expect(status.next_available_at).toBeNull();
	});

	it("handles all rate-limited accounts with recovery times", async () => {
		const { computePoolStatus } = await import("../health");
		const now = Date.now();
		const accounts = [
			{
				name: "limited1",
				paused: false,
				rate_limited_until: now + 1800000,
			},
			{
				name: "limited2",
				paused: false,
				rate_limited_until: now + 3600000,
			},
		] as unknown as Account[];

		const status = computePoolStatus(accounts, now);

		expect(status.configured).toBe(2);
		expect(status.paused).toBe(0);
		expect(status.rate_limited).toBe(2);
		expect(status.routable).toBe(0);
		expect(status.next_available_at).toBe(
			new Date(now + 1800000).toISOString(),
		);
	});

	it("ignores expired rate limits", async () => {
		const { computePoolStatus } = await import("../health");
		const now = Date.now();
		const accounts = [
			{
				name: "expired-limit",
				paused: false,
				rate_limited_until: now - 1000,
			},
			{ name: "available", paused: false, rate_limited_until: null },
		] as unknown as Account[];

		const status = computePoolStatus(accounts, now);

		expect(status.rate_limited).toBe(0);
		expect(status.routable).toBe(2);
		expect(status.next_available_at).toBeNull();
	});
});

describe("computeHealthStatus three-state logic", () => {
	it("returns ok when runtime healthy and routable accounts exist", async () => {
		const { computeHealthStatus } = await import("../health");
		const pool = {
			configured: 3,
			paused: 1,
			rate_limited: 0,
			routable: 2,
			usage_exhausted: 0,
			next_available_at: null,
		};

		const status = computeHealthStatus(true, pool);
		expect(status).toBe("ok");
	});

	it("returns degraded when routable is 0 but next_available_at is set", async () => {
		const { computeHealthStatus } = await import("../health");
		const pool = {
			configured: 2,
			paused: 0,
			rate_limited: 2,
			routable: 0,
			usage_exhausted: 0,
			next_available_at: new Date(Date.now() + 3600000).toISOString(),
		};

		const status = computeHealthStatus(true, pool);
		expect(status).toBe("degraded");
	});

	it("returns unhealthy when runtime is broken", async () => {
		const { computeHealthStatus } = await import("../health");
		const pool = {
			configured: 3,
			paused: 0,
			rate_limited: 0,
			routable: 3,
			usage_exhausted: 0,
			next_available_at: null,
		};

		const status = computeHealthStatus(false, pool);
		expect(status).toBe("unhealthy");
	});

	it("returns unhealthy when configured is 0", async () => {
		const { computeHealthStatus } = await import("../health");
		const pool = {
			configured: 0,
			paused: 0,
			rate_limited: 0,
			routable: 0,
			usage_exhausted: 0,
			next_available_at: null,
		};

		const status = computeHealthStatus(true, pool);
		expect(status).toBe("unhealthy");
	});

	it("returns unhealthy when routable is 0 with no recovery time", async () => {
		const { computeHealthStatus } = await import("../health");
		const pool = {
			configured: 2,
			paused: 2,
			rate_limited: 0,
			routable: 0,
			usage_exhausted: 0,
			next_available_at: null,
		};

		const status = computeHealthStatus(true, pool);
		expect(status).toBe("unhealthy");
	});
});

describe("HTTP status codes", () => {
	it("returns 200 when status is ok", async () => {
		const db = {
			getAllAccounts: async () => [
				{ name: "acc1", paused: false, rate_limited_until: null },
			],
		} as unknown as import("@hov-router/database").DatabaseOperations;
		const config = {
			getStrategy: () => "session",
		} as unknown as import("@hov-router/config").Config;
		const response = await createHealthHandler(
			db,
			config,
		)(new URL("http://localhost/health"));
		expect(response.status).toBe(200);
	});

	it("returns 503 when degraded (no routable, has recovery time)", async () => {
		const db = {
			getAllAccounts: async () => [
				{
					name: "acc1",
					paused: false,
					rate_limited_until: Date.now() + 3600000,
				},
			],
		} as unknown as import("@hov-router/database").DatabaseOperations;
		const config = {
			getStrategy: () => "session",
		} as unknown as import("@hov-router/config").Config;
		const response = await createHealthHandler(
			db,
			config,
		)(new URL("http://localhost/health"));
		const body = (await response.json()) as Record<string, unknown>;
		expect(body.status).toBe("degraded");
		expect(response.status).toBe(503);
	});

	it("returns 503 when unhealthy", async () => {
		const db = {
			getAllAccounts: async () => [
				{ name: "acc1", paused: true, rate_limited_until: null },
			],
		} as unknown as import("@hov-router/database").DatabaseOperations;
		const config = {
			getStrategy: () => "session",
		} as unknown as import("@hov-router/config").Config;
		const response = await createHealthHandler(
			db,
			config,
		)(new URL("http://localhost/health"));
		expect(response.status).toBe(503);
	});

	it("returns 200 when some accounts rate-limited but routable accounts exist", async () => {
		const db = {
			getAllAccounts: async () => [
				{ name: "available", paused: false, rate_limited_until: null },
				{
					name: "limited",
					paused: false,
					rate_limited_until: Date.now() + 3600000,
				},
			],
		} as unknown as import("@hov-router/database").DatabaseOperations;
		const config = {
			getStrategy: () => "session",
		} as unknown as import("@hov-router/config").Config;
		const response = await createHealthHandler(
			db,
			config,
		)(new URL("http://localhost/health"));
		const body = (await response.json()) as Record<string, unknown>;
		expect(body.status).toBe("ok");
		expect(response.status).toBe(200);
	});
});

describe("?detail=1 parameter", () => {
	it("includes accounts_detail array when detail=1", async () => {
		const db = {
			getAllAccounts: async () => [
				{
					name: "acc1",
					paused: false,
					rate_limited_until: null,
					rate_limited_reason: null,
					rate_limited_at: null,
				},
				{
					name: "acc2",
					paused: true,
					rate_limited_until: null,
					rate_limited_reason: null,
					rate_limited_at: null,
				},
				{
					name: "acc3",
					paused: false,
					rate_limited_until: Date.now() + 3600000,
					rate_limited_reason: "upstream_429_with_reset",
					rate_limited_at: Date.now() - 60000,
				},
			],
		} as unknown as import("@hov-router/database").DatabaseOperations;

		const config = {
			getStrategy: () => "session",
			getHealthDetailEnabled: () => true,
		} as unknown as import("@hov-router/config").Config;

		const handler = createHealthHandler(db, config);
		const url = new URL("http://localhost/health?detail=1");
		const response = await handler(url);
		const body = (await response.json()) as HealthResponse;

		expect(body.accounts_detail).toBeDefined();
		expect(body.accounts_detail).toHaveLength(3);
		expect(body.accounts_detail?.[0]).toEqual({
			name: "acc1",
			status: "available",
			rate_limited_until: null,
			rate_limited_reason: null,
			rate_limited_at: null,
		});
		expect(body.accounts_detail?.[1]).toEqual({
			name: "acc2",
			status: "paused",
			rate_limited_until: null,
			rate_limited_reason: null,
			rate_limited_at: null,
		});
		expect(body.accounts_detail?.[2]).toEqual({
			name: "acc3",
			status: "rate_limited",
			rate_limited_until: expect.any(Number),
			rate_limited_reason: "upstream_429_with_reset",
			rate_limited_at: expect.any(Number),
		});
	});

	it("omits accounts_detail when detail parameter absent", async () => {
		const db = {
			getAllAccounts: async () => [
				{ name: "acc1", paused: false, rate_limited_until: null },
			],
		} as unknown as import("@hov-router/database").DatabaseOperations;

		const config = {
			getStrategy: () => "session",
			getHealthDetailEnabled: () => true,
		} as unknown as import("@hov-router/config").Config;

		const handler = createHealthHandler(db, config);
		const url = new URL("http://localhost/health");
		const response = await handler(url);
		const body = (await response.json()) as Record<string, unknown>;

		expect(body).not.toHaveProperty("accounts_detail");
	});

	it("shows available status for accounts with expired rate limits", async () => {
		const db = {
			getAllAccounts: async () => [
				{
					name: "expired",
					paused: false,
					rate_limited_until: Date.now() - 1000,
				},
			],
		} as unknown as import("@hov-router/database").DatabaseOperations;

		const config = {
			getStrategy: () => "session",
			getHealthDetailEnabled: () => true,
		} as unknown as import("@hov-router/config").Config;

		const handler = createHealthHandler(db, config);
		const url = new URL("http://localhost/health?detail=1");
		const response = await handler(url);
		const body = (await response.json()) as HealthResponse;

		expect(body.accounts_detail?.[0].status).toBe("available");
		expect(body.accounts_detail?.[0].rate_limited_until).toBeNull();
	});

	it("returns normal health response without accounts_detail when detail=1 but HEALTH_DETAIL_ENABLED is false", async () => {
		const db = {
			getAllAccounts: async () => [
				{ name: "acc1", paused: false, rate_limited_until: null },
			],
		} as unknown as import("@hov-router/database").DatabaseOperations;

		const config = {
			getStrategy: () => "session",
			getHealthDetailEnabled: () => false,
		} as unknown as import("@hov-router/config").Config;

		const handler = createHealthHandler(db, config);
		const url = new URL("http://localhost/health?detail=1");
		const response = await handler(url);
		const body = (await response.json()) as Record<string, unknown>;

		expect(response.status).toBe(200);
		expect(body.status).toBe("ok");
		expect(body.pool).toBeDefined();
		expect(body.accounts_detail).toBeUndefined();
	});
});

describe("cache isolation between detail and non-detail", () => {
	it("does not serve cached detail response to non-detail request", async () => {
		let callCount = 0;
		const db = {
			getAllAccounts: async () => {
				callCount++;
				return [
					{ name: `acc-${callCount}`, paused: false, rate_limited_until: null },
				];
			},
		} as unknown as import("@hov-router/database").DatabaseOperations;

		const config = {
			getStrategy: () => "session",
			getHealthDetailEnabled: () => true,
		} as unknown as import("@hov-router/config").Config;

		const handler = createHealthHandler(db, config);

		// First request with detail=1
		const detailResp = await handler(
			new URL("http://localhost/health?detail=1"),
		);
		const detailBody = (await detailResp.json()) as HealthResponse;
		expect(detailBody.accounts_detail).toBeDefined();
		expect(detailBody.accounts_detail?.[0].name).toBe("acc-1");
		expect(callCount).toBe(1);

		// Second request without detail — should NOT hit the detail cache
		const normalResp = await handler(new URL("http://localhost/health"));
		const normalBody = (await normalResp.json()) as Record<string, unknown>;
		expect(normalBody).not.toHaveProperty("accounts_detail");
		expect(callCount).toBe(2);
	});

	it("does not serve cached non-detail response to detail request", async () => {
		let callCount = 0;
		const db = {
			getAllAccounts: async () => {
				callCount++;
				return [
					{ name: `acc-${callCount}`, paused: false, rate_limited_until: null },
				];
			},
		} as unknown as import("@hov-router/database").DatabaseOperations;

		const config = {
			getStrategy: () => "session",
			getHealthDetailEnabled: () => true,
		} as unknown as import("@hov-router/config").Config;

		const handler = createHealthHandler(db, config);

		const normalResp = await handler(new URL("http://localhost/health"));
		const normalBody = (await normalResp.json()) as Record<string, unknown>;
		expect(normalBody).not.toHaveProperty("accounts_detail");
		expect(callCount).toBe(1);

		// Second request with detail=1 — should NOT hit the non-detail cache
		const detailResp = await handler(
			new URL("http://localhost/health?detail=1"),
		);
		const detailBody = (await detailResp.json()) as HealthResponse;
		expect(detailBody.accounts_detail).toBeDefined();
		expect(callCount).toBe(2);
	});

	it("caches same-mode repeated requests (hits cache, no extra DB call)", async () => {
		let callCount = 0;
		const db = {
			getAllAccounts: async () => {
				callCount++;
				return [
					{ name: `acc-${callCount}`, paused: false, rate_limited_until: null },
				];
			},
		} as unknown as import("@hov-router/database").DatabaseOperations;

		const config = {
			getStrategy: () => "session",
			getHealthDetailEnabled: () => true,
		} as unknown as import("@hov-router/config").Config;

		const handler = createHealthHandler(db, config);

		const resp1 = await handler(new URL("http://localhost/health"));
		const body1 = (await resp1.json()) as Record<string, unknown>;
		expect(body1.accounts_detail).toBeUndefined();
		expect(callCount).toBe(1);

		// Repeated non-detail request — should hit cache
		const resp2 = await handler(new URL("http://localhost/health"));
		const body2 = (await resp2.json()) as Record<string, unknown>;
		expect(body2.accounts_detail).toBeUndefined();
		expect(callCount).toBe(1); // no extra DB call
	});
});

describe("health build-time provenance", () => {
	const ENV_KEYS = [
		"HOV_ROUTER_GIT_SHA",
		"HOV_ROUTER_GIT_REF",
		"HOV_ROUTER_BUILD_DATE",
		"HOV_ROUTER_VERSION",
		"HOV_ROUTER_DISTRIBUTION",
		"HOV_ROUTER_PRODUCER",
		"HOV_ROUTER_ARTIFACT_MODE",
		"HOV_ROUTER_UPDATE_CHANNEL",
		"HOV_ROUTER_SOURCE_SHA",
		"HOV_ROUTER_SOURCE_REF",
		"npm_package_version",
	] as const;

	function snapshotEnv() {
		const saved: Record<string, string | undefined> = {};
		for (const k of ENV_KEYS) saved[k] = process.env[k];
		return saved;
	}

	function restoreEnv(saved: Record<string, string | undefined>) {
		for (const k of ENV_KEYS) {
			const v = saved[k];
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	}

	function makeConfig() {
		return {
			getStrategy: () => "session",
		} as unknown as import("@hov-router/config").Config;
	}

	function makeDb() {
		return {
			getAllAccounts: async () => [
				{ name: "acc1", paused: false, rate_limited_until: null },
			],
		} as unknown as import("@hov-router/database").DatabaseOperations;
	}

	// NOTE: `version` and `git_sha` are intentionally NOT asserted against the
	// HOV_ROUTER_VERSION / HOV_ROUTER_GIT_SHA env vars here. readBuildProvenance()
	// populates them first, but health.ts then overrides both with the fork's
	// own --define-based getVersionSync()/getGitSha() (packages/core/version.ts)
	// so `git_sha` stays verifiable via the compiled binary regardless of
	// Docker-style env vars — see scripts/deploy-hov-router-lib.sh
	// validate_deploy_health(), which compares /health's git_sha against the
	// binary that was actually built. getVersionSync()/getGitSha() also cache
	// their result for the process lifetime, so they aren't reliably
	// re-testable per-case here anyway. `git_ref` and `build_date` have no
	// fork-side equivalent and remain pure env-var passthrough.
	it("reports build-time provenance when env vars are set", async () => {
		const saved = snapshotEnv();
		process.env.HOV_ROUTER_GIT_SHA = "abcdef1234567890abcdef1234567890abcdef12";
		process.env.HOV_ROUTER_GIT_REF = "deploy/test";
		process.env.HOV_ROUTER_BUILD_DATE = "2026-08-01T00:00:00Z";
		process.env.HOV_ROUTER_VERSION = "9.9.9-test";
		delete process.env.HOV_ROUTER_VERSION;
		delete process.env.npm_package_version;
		try {
			const handler = createHealthHandler(makeDb(), makeConfig());
			const response = await handler(new URL("http://localhost/health"));
			const body = (await response.json()) as {
				version?: string;
				git_sha?: string;
				git_ref?: string;
				build_date?: string;
			};
			expect(response.status).toBe(200);
			expect(body.git_ref).toBe("deploy/test");
			expect(body.build_date).toBe("2026-08-01T00:00:00Z");
		} finally {
			restoreEnv(saved);
		}
	});

	it("exposes only validated distribution fields without altering health identity", async () => {
		const saved = snapshotEnv();
		process.env.HOV_ROUTER_GIT_SHA = "abcdef1234567890abcdef1234567890abcdef12";
		process.env.HOV_ROUTER_GIT_REF = "refs/heads/main";
		process.env.HOV_ROUTER_BUILD_DATE = "2026-08-01T00:00:00Z";
		process.env.HOV_ROUTER_DISTRIBUTION = "v1:startupbros-managed-source";
		process.env.HOV_ROUTER_PRODUCER = "startupbros";
		process.env.HOV_ROUTER_ARTIFACT_MODE = "managed-source";
		process.env.HOV_ROUTER_SOURCE_SHA = process.env.HOV_ROUTER_GIT_SHA;
		process.env.HOV_ROUTER_SOURCE_REF = process.env.HOV_ROUTER_GIT_REF;
		delete process.env.HOV_ROUTER_UPDATE_CHANNEL;
		try {
			const response = await createHealthHandler(
				makeDb(),
				makeConfig(),
			)(new URL("http://localhost/health"));
			const body = (await response.json()) as Record<string, unknown>;
			expect(body.version).toBe(getVersionSync());
			expect(body.git_sha).toBe(getGitSha());
			expect(body.git_ref).toBe("refs/heads/main");
			expect(body.build_date).toBe("2026-08-01T00:00:00Z");
			expect(body.distribution).toEqual({
				identity: "v1:startupbros-managed-source",
				producer: "startupbros",
				artifactMode: "managed-source",
				proven: true,
				reason: "proven_non_actionable",
			});
			expect(JSON.stringify(body)).not.toContain("HOV_ROUTER_SOURCE_SHA");
		} finally {
			restoreEnv(saved);
		}
	});

	it("reports 'unknown' for provenance fields when env vars are unset", async () => {
		const saved = snapshotEnv();
		for (const k of ENV_KEYS) delete process.env[k];
		try {
			const handler = createHealthHandler(makeDb(), makeConfig());
			const response = await handler(new URL("http://localhost/health"));
			const body = (await response.json()) as {
				version?: string;
				git_sha?: string;
				git_ref?: string;
				build_date?: string;
			};
			expect(response.status).toBe(200);
			expect(body.git_ref).toBe("unknown");
			expect(body.build_date).toBe("unknown");
		} finally {
			restoreEnv(saved);
		}
	});
});

it("advertises handoff only with the installed-handler capability getter", async () => {
	const db = { getAllAccounts: async () => [] } as never;
	const config = {
		getStrategy: () => "session",
		getHealthDetailEnabled: () => false,
	} as never;
	const url = new URL("http://localhost/health");
	const absent = await (await createHealthHandler(db, config)(url)).json();
	expect(Object.hasOwn(absent, "handoff")).toBe(false);
	const present = await (
		await createHealthHandler(db, config, {
			getHandoff: () => ({ protocol: "quiesce-v1", pid: 123 }),
		})(url)
	).json();
	expect(present.handoff).toEqual({ protocol: "quiesce-v1", pid: 123 });
});

it("reports the loaded route profiles' source when the server provides it", async () => {
	const db = { getAllAccounts: async () => [] } as never;
	const config = {
		getStrategy: () => "session",
		getHealthDetailEnabled: () => false,
	} as never;
	const url = new URL("http://localhost/health");
	const absent = await (await createHealthHandler(db, config)(url)).json();
	expect(Object.hasOwn(absent, "routeProfiles")).toBe(false);
	const status = {
		source: "file" as const,
		status: "last_good" as const,
		count: 6,
		path: "/etc/hov-router/model-route-profiles.json",
		sha256: "a".repeat(64),
		fallbackReady: true,
		error: "HOV_ROUTER_MODEL_ROUTE_PROFILES_FILE (/etc/x): must be valid JSON",
	};
	const present = await (
		await createHealthHandler(db, config, {
			getRouteProfilesStatus: () => status,
		})(url)
	).json();
	// /health is unauthenticated: the path and failure text stay in the log.
	expect(present.routeProfiles).toEqual({
		source: "file",
		status: "last_good",
		count: 6,
		sha256: "a".repeat(64),
		fallbackReady: true,
	});
});

it("reports the stored revision and an ignored variable for database lanes (#971)", async () => {
	const db = { getAllAccounts: async () => [] } as never;
	const config = {
		getStrategy: () => "session",
		getHealthDetailEnabled: () => false,
	} as never;
	const url = new URL("http://localhost/health");
	const status = {
		source: "database" as const,
		status: "ok" as const,
		count: 6,
		sha256: "b".repeat(64),
		revision: 3,
		ignored: "file" as const,
	};
	const handler = createHealthHandler(db, config, {
		getRouteProfilesStatus: () => status,
	});
	expect((await (await handler(url)).json()).routeProfiles).toEqual({
		source: "database",
		status: "ok",
		count: 6,
		sha256: "b".repeat(64),
		revision: 3,
		ignored: "file",
	});
});
