import { describe, expect, it, spyOn } from "bun:test";
import { type TokenRefreshResult, usageCache } from "@hov-router/providers";
import type { Account, RateLimitReason } from "@hov-router/types";
import {
	refreshPollingAccessToken,
	startUsagePollingWithRefresh,
} from "./server";
import { UsagePollingLifecycle } from "./usage-polling-lifecycle";

/**
 * R25 (OAuth control-plane hotfix, U8 pro-gate): refreshPollingAccessToken
 * (formerly refreshTokenWithTemporaryResume) no longer temporarily resumes a
 * paused account before refreshing its token, nor restores the pause
 * afterward -- see the JSDoc above the function in server.ts for the full
 * investigation (neither getValidAccessToken nor anything it calls ever
 * reads or gates on `paused`, and the since-removed auto-refresh scheduler's
 * proactive Codex/OpenAI-compatible refreshers refreshed tokens on paused
 * rows directly with no resume/restore dance).
 *
 * These tests prove the resulting invariant: refreshPollingAccessToken never
 * reads or writes `paused`/`pause_reason` at all, regardless of what
 * getValidAccessToken does internally -- including rotating the refresh
 * token, which is exactly what defeated the old restore's refresh-token
 * equality guard (a manually- or overage-paused account was left wrongly
 * active after any refresh that happened to rotate the token, not just a
 * concurrent-reauth clobber). dbOps.resumeAccount / pauseAccountIfActive /
 * pauseAccount are spied to throw if ever called, so a regression that
 * reintroduces any form of the resume/restore dance fails loudly instead of
 * passing by coincidence.
 *
 * The "untouched" tests use a fixture account with a valid, far-future-
 * expiring access token so getValidAccessToken's fast path
 * (packages/proxy/src/handlers/token-manager.ts) returns immediately
 * without touching the network. The rotation test needs the slow (refresh)
 * path, so it uses an expired access token and an unregistered provider
 * name so packages/providers' getProvider() returns undefined and the real
 * refreshAccessTokenSafe falls back to the stubbed proxyContext.provider
 * instead of a real OAuth provider -- no network involved.
 */

function makeAccount(overrides: Partial<Account> = {}): Account {
	return {
		id: "acct-poller",
		name: "acct-poller",
		provider: "anthropic",
		api_key: null,
		refresh_token: "rt-fixture",
		access_token: "at-fixture-valid",
		expires_at: Date.now() + 60 * 60 * 1000,
		request_count: 0,
		total_requests: 0,
		last_used: null,
		created_at: Date.now(),
		rate_limited_until: null,
		rate_limited_reason: null as RateLimitReason | null,
		rate_limited_at: null,
		session_start: null,
		session_request_count: 0,
		paused: true,
		rate_limit_reset: null,
		rate_limit_status: null,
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
		pause_reason: "oauth_invalid_grant",
		refresh_token_issued_at: null,
		consecutive_rate_limits: 0,
		...overrides,
	};
}

/**
 * Spies for the three DB mutators the old temporary-resume/restore dance
 * used to call. Throwing (rather than silently no-oping) makes any
 * regression that reintroduces resume/restore behavior fail the test
 * immediately and loudly instead of passing by coincidence.
 */
function makeNeverCalledPauseSpies() {
	return {
		resumeAccount: async (_id: string) => {
			throw new Error(
				"resumeAccount must never be called by refreshPollingAccessToken",
			);
		},
		pauseAccountIfActive: async (
			_id: string,
			_reason: string,
			_expectedRefreshToken?: string | null,
		) => {
			throw new Error(
				"pauseAccountIfActive must never be called by refreshPollingAccessToken",
			);
		},
		pauseAccount: async (_id: string, _reason?: string) => {
			throw new Error(
				"pauseAccount must never be called by refreshPollingAccessToken",
			);
		},
	};
}

describe("refreshPollingAccessToken (R25: no temporary resume/restore)", () => {
	it("fails closed without adopting credentials when its snapshot row was deleted", async () => {
		const account = makeAccount({
			access_token: "access-from-generation-a",
			refresh_token: "refresh-from-generation-a",
		});
		const dbOps = {
			getAccount: async (_id: string) => null,
			...makeNeverCalledPauseSpies(),
		};
		const proxyContext = {
			dbOps,
			refreshInFlight: new Map<string, Promise<string>>(),
		} as unknown as Parameters<typeof refreshPollingAccessToken>[1];

		await expect(
			refreshPollingAccessToken(account, proxyContext),
		).rejects.toThrow("generation is no longer current");
		expect(account.access_token).toBe("access-from-generation-a");
		expect(account.refresh_token).toBe("refresh-from-generation-a");
	});

	it("skips token refresh while requires_reauth is true (#1202)", async () => {
		const account = makeAccount({
			created_at: 100,
			requires_reauth: true,
			access_token: "at-expired",
			expires_at: Date.now() - 60_000,
		});
		let refreshCalled = false;
		const dbOps = {
			getAccount: async (_id: string) => ({ ...account }),
			...makeNeverCalledPauseSpies(),
		};
		const proxyContext = {
			dbOps,
			refreshInFlight: new Map<string, Promise<string>>(),
			provider: {
				refreshToken: async () => {
					refreshCalled = true;
					return {
						accessToken: "unexpected",
						expiresAt: Date.now() + 3600_000,
					};
				},
			},
		} as unknown as Parameters<typeof refreshPollingAccessToken>[1];

		await expect(
			refreshPollingAccessToken(account, proxyContext),
		).rejects.toThrow("requires re-authentication");
		expect(refreshCalled).toBe(false);
	});

	it("fails closed without adopting replacement credentials for the same account ID", async () => {
		const account = makeAccount({
			created_at: 100,
			access_token: "access-from-generation-a",
			refresh_token: "refresh-from-generation-a",
		});
		const replacement = makeAccount({
			created_at: 200,
			access_token: "access-from-generation-b",
			refresh_token: "refresh-from-generation-b",
		});
		const dbOps = {
			getAccount: async (_id: string) => replacement,
			...makeNeverCalledPauseSpies(),
		};
		const proxyContext = {
			dbOps,
			refreshInFlight: new Map<string, Promise<string>>(),
		} as unknown as Parameters<typeof refreshPollingAccessToken>[1];

		await expect(
			refreshPollingAccessToken(account, proxyContext),
		).rejects.toThrow("generation is no longer current");
		expect(account.access_token).toBe("access-from-generation-a");
		expect(account.refresh_token).toBe("refresh-from-generation-a");
	});

	it("fails closed when the row is replaced while getValidAccessToken awaits", async () => {
		const account = makeAccount({
			created_at: 100,
			access_token: "access-from-generation-a",
			refresh_token: "refresh-from-generation-a",
		});
		const current = makeAccount({
			created_at: 100,
			access_token: "access-from-generation-a",
			refresh_token: "refresh-from-generation-a",
		});
		const replacement = makeAccount({
			created_at: 200,
			access_token: "access-from-generation-b",
			refresh_token: "refresh-from-generation-b",
		});
		let reads = 0;
		const dbOps = {
			getAccount: async (_id: string) =>
				reads++ === 0 ? current : replacement,
			...makeNeverCalledPauseSpies(),
		};
		const proxyContext = {
			dbOps,
			refreshInFlight: new Map<string, Promise<string>>(),
		} as unknown as Parameters<typeof refreshPollingAccessToken>[1];

		await expect(
			refreshPollingAccessToken(account, proxyContext),
		).rejects.toThrow("generation is no longer current");
		expect(account.access_token).toBe("access-from-generation-a");
		expect(account.refresh_token).toBe("refresh-from-generation-a");
	});

	it("leaves a terminally-paused account's pause state completely untouched (fast path, no refresh needed)", async () => {
		const account = makeAccount({
			paused: true,
			pause_reason: "oauth_invalid_grant",
		});
		const calls: string[] = [];
		const dbOps = {
			getAccount: async (_id: string) => {
				calls.push("getAccount");
				return account;
			},
			...makeNeverCalledPauseSpies(),
		};
		const proxyContext = {
			dbOps,
		} as unknown as Parameters<typeof refreshPollingAccessToken>[1];

		const token = await refreshPollingAccessToken(account, proxyContext);

		expect(token).toBe("at-fixture-valid");
		expect(calls).toEqual(["getAccount", "getAccount"]);
		expect(account.paused).toBe(true);
		expect(account.pause_reason).toBe("oauth_invalid_grant");
	});

	it("leaves an active (non-paused) account's state untouched and refreshes normally", async () => {
		const account = makeAccount({ paused: false, pause_reason: null });
		const calls: string[] = [];
		const dbOps = {
			getAccount: async (_id: string) => {
				calls.push("getAccount");
				return account;
			},
			...makeNeverCalledPauseSpies(),
		};
		const proxyContext = {
			dbOps,
		} as unknown as Parameters<typeof refreshPollingAccessToken>[1];

		const token = await refreshPollingAccessToken(account, proxyContext);

		expect(token).toBe("at-fixture-valid");
		expect(calls).toEqual(["getAccount", "getAccount"]);
		expect(account.paused).toBe(false);
	});
});

/**
 * The rotation bug this fix eliminates: getValidAccessToken can legitimately
 * ROTATE the refresh token as part of a normal, successful refresh (some
 * providers rotate on every refresh). The now-deleted restore guard compared
 * the account's post-refresh refresh_token against the value captured before
 * the temporary resume, and skipped restoring the pause on any mismatch --
 * including this entirely benign rotation, not just a concurrent-reauth
 * clobber. That left a manually-paused account wrongly active forever. A red
 * run of this exact scenario against the pre-fix refreshTokenWithTemporaryResume
 * (recorded before this fix landed) confirmed the bug: calls sequenced as
 * getAccount -> resumeAccount -> provider.refreshToken -> updateAccountTokens
 * -> pauseAccountIfActive("manual", "rt-old"), with the guard checked against
 * the now-stale "rt-old" while the DB row's refresh_token had already
 * rotated to "rt-rotated", so pauseAccountIfActive returned false and the
 * account was left paused:false.
 *
 * This models the full round trip through the REAL getValidAccessToken /
 * refreshAccessTokenSafe (packages/proxy/src/handlers/token-manager.ts) via
 * a fake, unregistered provider name so packages/providers' getProvider()
 * returns undefined and refreshAccessTokenSafe falls back to
 * proxyContext.provider -- a fully stubbed provider whose refreshToken
 * resolves immediately with a rotated refresh token, no network involved.
 * proxyContext.asyncWriter.enqueue runs its job synchronously so the token
 * persistence (dbOps.updateAccountTokens) that would normally happen via the
 * CAS write lands deterministically inside the shared refresh promise,
 * modeling the production persistence contract.
 */
function makeRotationProxyContext(state: {
	created_at: number;
	paused: boolean;
	pause_reason: string | null;
	refresh_token: string;
	access_token: string | null;
	expires_at: number | null;
}) {
	const calls: string[] = [];

	const dbOps = {
		getAccount: async (_id: string) => {
			calls.push("getAccount");
			return { ...state } as unknown as Account;
		},
		updateAccountTokensIfRefreshTokenMatches: async (
			_id: string,
			expectedRefreshToken: string,
			accessToken: string,
			expiresAt: number,
			refreshToken?: string,
		) => {
			calls.push("updateAccountTokensIfRefreshTokenMatches");
			if (state.refresh_token !== expectedRefreshToken) return false;
			state.access_token = accessToken;
			state.expires_at = expiresAt;
			if (refreshToken) state.refresh_token = refreshToken;
			return true;
		},
		...makeNeverCalledPauseSpies(),
	};

	const provider = {
		name: "fixture-rotating-provider",
		refreshToken: async (): Promise<TokenRefreshResult> => {
			calls.push("provider.refreshToken");
			return {
				accessToken: "at-rotated",
				expiresAt: Date.now() + 60 * 60 * 1000,
				refreshToken: "rt-rotated",
			};
		},
	};

	const proxyContext = {
		dbOps,
		provider,
		runtime: { clientId: "test-client" },
		refreshInFlight: new Map<string, Promise<string>>(),
		asyncWriter: {
			enqueue: (job: () => unknown) => {
				job();
				return true;
			},
		},
	} as unknown as Parameters<typeof refreshPollingAccessToken>[1];

	return { proxyContext, calls, state };
}

describe("startUsagePollingWithRefresh lease ownership", () => {
	it("does not retain retry state after a failed start loses its durable generation", async () => {
		const account = makeAccount({ created_at: 100 });
		let durableAccount: Account | null = account;
		const scheduledRetries: Array<{ callback: () => void; delayMs: number }> =
			[];
		const lifecycle = new UsagePollingLifecycle<number>({
			schedule: (callback, delayMs) => {
				scheduledRetries.push({ callback, delayMs });
				return scheduledRetries.length;
			},
			cancel: () => {},
		});
		const startPolling = spyOn(usageCache, "startPolling").mockImplementation(
			() => {
				durableAccount = makeAccount({ created_at: 200 });
				throw new Error("usage cache registration failed");
			},
		);
		const proxyContext = {
			dbOps: {
				getAccount: async (_id: string) => durableAccount,
			},
		} as unknown as Parameters<typeof startUsagePollingWithRefresh>[1];

		try {
			startUsagePollingWithRefresh(
				account,
				proxyContext,
				{} as never,
				{} as never,
				lifecycle,
			);
			for (let i = 0; i < 4; i++) await Promise.resolve();

			expect(startPolling).toHaveBeenCalledTimes(1);
			expect(scheduledRetries).toEqual([]);
		} finally {
			startPolling.mockRestore();
		}
	});

	it("passes the refresh lease generation to alert and ledger snapshot writes", async () => {
		const account = makeAccount({ created_at: 100 });
		let snapshotCallback:
			| ((payload: { accountId: string; windows: never[] }) => void)
			| undefined;
		const snapshotWriteCalls: unknown[][] = [];
		const alertCalls: unknown[][] = [];
		const ledgerCalls: unknown[][] = [];
		const startPolling = spyOn(usageCache, "startPolling").mockImplementation(
			(...args) => {
				snapshotCallback = args[7] as typeof snapshotCallback;
			},
		);
		const lifecycle = new UsagePollingLifecycle<number>({
			schedule: () => 1,
			cancel: () => {},
		});
		try {
			startUsagePollingWithRefresh(
				account,
				{
					dbOps: {
						getAccount: async () => account,
						recordUsageSnapshot: async (...args: unknown[]) => {
							snapshotWriteCalls.push(args);
						},
					},
				} as never,
				{
					notifyUsageSnapshot: async (...args: unknown[]) => {
						alertCalls.push(args);
					},
				} as never,
				{
					observeSnapshot: async (...args: unknown[]) => {
						ledgerCalls.push(args);
					},
				} as never,
				lifecycle,
			);
			for (let i = 0; i < 4; i++) await Promise.resolve();
			expect(snapshotCallback).toBeDefined();
			snapshotCallback?.({ accountId: account.id, windows: [] });
			for (let i = 0; i < 20; i++) await Promise.resolve();
			expect(snapshotWriteCalls[0]?.[3]).toBe(account.created_at);
			expect(alertCalls).toHaveLength(1);
			expect(ledgerCalls[0]?.[3]).toBe(account.created_at);
		} finally {
			startPolling.mockRestore();
		}
	});

	it("hands only Codex snapshots to the reset-credit observer and never waits on it", async () => {
		const account = makeAccount({ created_at: 100 });
		type SnapshotPayload = {
			accountId: string;
			provider: string;
			data: unknown;
			windows: never[];
		};
		let snapshotCallback: ((payload: SnapshotPayload) => void) | undefined;
		const alertCalls: unknown[][] = [];
		const observed: SnapshotPayload[] = [];
		const startPolling = spyOn(usageCache, "startPolling").mockImplementation(
			(...args) => {
				snapshotCallback = args[7] as typeof snapshotCallback;
			},
		);
		const lifecycle = new UsagePollingLifecycle<number>({
			schedule: () => 1,
			cancel: () => {},
		});
		const settle = async () => {
			for (let i = 0; i < 20; i++) await Promise.resolve();
		};
		try {
			startUsagePollingWithRefresh(
				account,
				{
					dbOps: {
						getAccount: async () => account,
						recordUsageSnapshot: async () => {},
					},
				} as never,
				{
					notifyUsageSnapshot: async (...args: unknown[]) => {
						alertCalls.push(args);
					},
				} as never,
				{ observeSnapshot: async () => {} } as never,
				lifecycle,
				0,
				90_000,
				{
					observeSnapshot: (payload) => {
						observed.push(payload as SnapshotPayload);
						// First call never settles (a hung list read); later ones reject.
						return observed.length === 1
							? new Promise<void>(() => {})
							: Promise.reject(new Error("list read failed"));
					},
				},
			);
			await settle();
			expect(snapshotCallback).toBeDefined();

			const codex: SnapshotPayload = {
				accountId: account.id,
				provider: "codex",
				data: { reset_credits_present: true },
				windows: [],
			};
			snapshotCallback?.(codex);
			await settle();
			expect(observed).toEqual([codex]);
			expect(alertCalls).toHaveLength(1);

			snapshotCallback?.({ ...codex, provider: "anthropic" });
			await settle();
			expect(observed).toHaveLength(1);
			expect(alertCalls).toHaveLength(2);

			snapshotCallback?.(codex);
			await settle();
			expect(observed).toHaveLength(2);
			expect(alertCalls).toHaveLength(3);
		} finally {
			startPolling.mockRestore();
		}
	});

	it("passes only saved, anchored Codex polls to local evidence with the ledger timestamp", async () => {
		const account = makeAccount({ created_at: 100, provider: "codex" });
		let emit: ((payload: unknown) => void) | undefined;
		let failed = false;
		const calls: unknown[][] = [];
		const persisted: number[] = [];
		const startPolling = spyOn(usageCache, "startPolling").mockImplementation(
			(...args) => {
				emit = args[7] as typeof emit;
			},
		);
		const lifecycle = new UsagePollingLifecycle<NodeJS.Timeout>({
			schedule: setTimeout,
			cancel: clearTimeout,
		});
		try {
			await startUsagePollingWithRefresh(
				account,
				{
					dbOps: {
						getAccount: async () => account,
						recordUsageSnapshot: async () => {
							if (failed) throw new Error("fixture storage failure");
						},
					},
				} as never,
				undefined,
				{
					observeSnapshot: async (
						_id: string,
						_windows: unknown,
						time: number,
					) => {
						persisted.push(time);
					},
				} as never,
				lifecycle,
				0,
				90000,
				undefined,
				{
					recordPoll: (...args) => {
						calls.push(args);
					},
				},
			);
			const anchor = Date.now() + 86400000;
			const sample = {
				accountId: account.id,
				provider: "codex",
				codexAccountHash: "hash",
				fetchStartedAt: Date.now(),
				data: { plan_type: "pro" },
				windows: [
					{
						windowKey: "seven_day",
						active: true,
						resetsAtMs: anchor,
						utilization: 10,
					},
				],
			};
			async function send(value: unknown) {
				emit?.(value);
				await new Promise((resolve) => setImmediate(resolve));
			}
			await send(sample);
			expect(calls).toEqual([
				[
					{ accountId: account.id, createdAt: account.created_at },
					persisted[0],
					"hash",
					anchor,
					"pro",
					false,
				],
			]);
			await send({
				...sample,
				windows: [
					{
						...sample.windows[0],
						utilization: 0,
						resetsAtMs: Date.now() + 7 * 86400000,
					},
				],
			});
			expect(calls[1]?.[3]).toBeNull();
			expect(calls[1]?.[5]).toBe(true);
			failed = true;
			await send(sample);
			expect(calls[2]?.[3]).toBeNull();
			await send({ ...sample, provider: "anthropic" });
			lifecycle.retire(account.id);
			await send(sample);
			expect(calls).toHaveLength(3);
		} finally {
			startPolling.mockRestore();
		}
	});

	it("lets the Codex follow-up ask whether this poll registration is still current (#1114)", async () => {
		const account = makeAccount({ created_at: 100 });
		let snapshotCallback: ((payload: unknown) => void) | undefined;
		let stored: typeof account | null = account;
		const checks: Array<() => Promise<boolean>> = [];
		const startPolling = spyOn(usageCache, "startPolling").mockImplementation(
			(...args) => {
				snapshotCallback = args[7] as typeof snapshotCallback;
			},
		);
		const lifecycle = new UsagePollingLifecycle<number>({
			schedule: () => 1,
			cancel: () => {},
		});
		const settle = async () => {
			for (let i = 0; i < 20; i++) await Promise.resolve();
		};
		try {
			startUsagePollingWithRefresh(
				account,
				{
					dbOps: {
						getAccount: async () => stored,
						recordUsageSnapshot: async () => {},
					},
				} as never,
				{ notifyUsageSnapshot: async () => {} } as never,
				{ observeSnapshot: async () => {} } as never,
				lifecycle,
				0,
				90_000,
				{
					observeSnapshot: async (_payload, isCurrent) => {
						if (isCurrent) checks.push(isCurrent);
					},
				},
			);
			await settle();
			snapshotCallback?.({
				accountId: account.id,
				provider: "codex",
				data: {},
				windows: [],
				fetchStartedAt: 5,
			});
			await settle();
			expect(checks).toHaveLength(1);
			expect(await checks[0]?.()).toBe(true);

			// The account was removed: the follow-up must not act for it.
			stored = null;
			expect(await checks[0]?.()).toBe(false);
		} finally {
			startPolling.mockRestore();
		}
	});
});

describe("refreshPollingAccessToken (R25: rotation no longer defeats the pause)", () => {
	it("leaves a manually-paused account paused even when the refresh rotates the refresh token", async () => {
		const account = makeAccount({
			paused: true,
			pause_reason: "manual",
			refresh_token: "rt-old",
			access_token: null,
			expires_at: null,
			// Unregistered provider name so packages/providers' getProvider()
			// returns undefined and the real refreshAccessTokenSafe falls back to
			// proxyContext.provider (our stub) instead of a real OAuth provider.
			provider: "fixture-rotating-provider",
		});
		const { proxyContext, calls, state } = makeRotationProxyContext({
			created_at: account.created_at,
			paused: true,
			pause_reason: "manual",
			refresh_token: "rt-old",
			access_token: null,
			expires_at: null,
		});

		const token = await refreshPollingAccessToken(account, proxyContext);

		expect(token).toBe("at-rotated");
		// The refresh really did rotate the token -- this is not a no-op fixture.
		expect(state.refresh_token).toBe("rt-rotated");
		// The pause must survive the refresh untouched: refreshPollingAccessToken
		// never reads or writes `paused`/`pause_reason`, so there is nothing left
		// for the rotation to defeat.
		expect(state.paused).toBe(true);
		expect(state.pause_reason).toBe("manual");
		expect(account.refresh_token).toBe("rt-rotated");
		expect(calls).toEqual([
			"getAccount",
			"getAccount",
			"provider.refreshToken",
			"getAccount",
			"updateAccountTokensIfRefreshTokenMatches",
			"getAccount",
			"getAccount",
		]);
	});
});

describe("startUsagePollingWithRefresh restart hand-off (#866)", () => {
	// Production reads go through an async retry wrapper, so the lease check
	// takes several microtask turns. A restart caller that asks the usage cache
	// for a refresh before the new poll has registered gets `false`, and the
	// Refresh usage endpoint then answered with no usage cached at all.
	// Retire the lease and let any poll still in flight bail before a stub is
	// restored, so a failing run can never reach the real usage endpoint.
	const retireBeforeRestoring = async (
		lifecycle: UsagePollingLifecycle<number>,
		accountId: string,
	) => {
		lifecycle.retire(accountId);
		for (let i = 0; i < 20; i++) await Promise.resolve();
	};
	const getAccountLikeProduction = (account: Account) => async () => {
		await Promise.resolve();
		await Promise.resolve();
		return account;
	};

	it("resolves an immediate start only after the poll has registered with the usage cache", async () => {
		const account = makeAccount({ id: "acct-restart-order", created_at: 100 });
		const startPolling = spyOn(usageCache, "startPolling").mockImplementation(
			() => {},
		);
		const lifecycle = new UsagePollingLifecycle<number>({
			schedule: () => 1,
			cancel: () => {},
		});
		try {
			await startUsagePollingWithRefresh(
				account,
				{
					dbOps: { getAccount: getAccountLikeProduction(account) },
				} as never,
				{} as never,
				{} as never,
				lifecycle,
			);
			expect(startPolling).toHaveBeenCalledTimes(1);
		} finally {
			await retireBeforeRestoring(lifecycle, account.id);
			startPolling.mockRestore();
		}
	});

	it("lets a refresh right after a restart join the new poll's first usage fetch", async () => {
		const account = makeAccount({
			id: "acct-restart-refresh",
			created_at: 100,
			paused: false,
		});
		const usageUrl = "https://api.anthropic.com/api/oauth/usage";
		const fetchedUrls: string[] = [];
		// Only the usage read is answered; anything else fails the test instead
		// of leaving the process.
		const fetchStub = spyOn(globalThis, "fetch").mockImplementation((async (
			input: string | URL | Request,
		) => {
			const url =
				typeof input === "string"
					? input
					: input instanceof URL
						? input.href
						: input.url;
			fetchedUrls.push(url);
			if (url !== usageUrl) throw new Error(`unexpected network call: ${url}`);
			return new Response(
				JSON.stringify({
					five_hour: { utilization: 12, resets_at: "2026-11-16T20:00:00Z" },
					seven_day: { utilization: 40, resets_at: "2026-11-20T00:00:00Z" },
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}) as typeof fetch);
		const lifecycle = new UsagePollingLifecycle<number>({
			schedule: () => 1,
			cancel: () => {},
		});
		const proxyContext = {
			dbOps: {
				getAccount: getAccountLikeProduction(account),
				recordUsageSnapshot: async () => {},
			},
			refreshInFlight: new Map(),
		} as never;
		try {
			// The restarter's sequence: drop the old registration, start the new
			// poll, then ask the cache for a refresh.
			usageCache.stopPolling(account.id);
			await startUsagePollingWithRefresh(
				account,
				proxyContext,
				{ notifyUsageSnapshot: async () => {} } as never,
				{ observeSnapshot: async () => {} } as never,
				lifecycle,
			);
			const refreshed = await usageCache.refreshNow(account.id);

			expect(refreshed).toBe(true);
			expect(usageCache.get(account.id)).toBeTruthy();
			// The refresh joined the first fetch instead of sending a second one.
			expect(fetchedUrls).toEqual([usageUrl]);
		} finally {
			await retireBeforeRestoring(lifecycle, account.id);
			usageCache.stopPolling(account.id);
			fetchStub.mockRestore();
		}
	});
});
