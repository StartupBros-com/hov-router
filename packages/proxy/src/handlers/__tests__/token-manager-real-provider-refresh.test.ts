/**
 * Request-time token refresh through the REAL Codex, xAI and Qwen providers.
 *
 * Auto-refresh used to refresh these tokens ahead of use. It was removed, so
 * getValidAccessToken is now the only path that refreshes them: when a request
 * finds its token expired, it refreshes before the upstream send. These tests
 * drive the real providers (selected by account.provider) and mock
 * global.fetch, so the provider's own error parsing is exercised end to end
 * without mock.module (which leaks across proxy test files).
 */
import { afterEach, describe, expect, it, mock } from "bun:test";
import { type AuthFailureEvt, authFailureEvents } from "@hov-router/core";
import type { Account } from "@hov-router/types";
import { getValidAccessToken } from "../token-manager";

const CREATED_AT = 101;

function makeAccount(id: string, provider: string): Account {
	return {
		id,
		name: id,
		provider,
		api_key: null,
		refresh_token: "rt-old",
		access_token: "at-old",
		expires_at: 1,
		request_count: 0,
		total_requests: 0,
		last_used: null,
		created_at: CREATED_AT,
		rate_limited_until: null,
		rate_limited_reason: null,
		rate_limited_at: null,
		session_start: null,
		session_request_count: 0,
		paused: false,
		requires_reauth: false,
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
		pause_reason: null,
		refresh_token_issued_at: null,
		consecutive_rate_limits: 0,
	};
}

/**
 * A context whose database holds `stored` as the account's durable row.
 * `persistWins: false` makes the rotation CAS lose to a writer that already
 * stored `winner`, which is what the row reads as from then on.
 */
function makeContext(
	stored: Account,
	options: {
		persistWins?: boolean;
		winner?: Partial<Account>;
		subscriptionWriteFails?: boolean;
		/** false: the row no longer holds this refresh's token, so nothing is written. */
		subscriptionWriteHolds?: boolean;
		/** Runs while the metadata write is in flight, as a concurrent writer would. */
		duringSubscriptionWrite?: () => void;
	} = {},
) {
	let current: Account = { ...stored };
	let deleted = false;
	const flagCalls: Array<[string, string, number]> = [];
	const pauseCalls: unknown[][] = [];
	const persistCalls: unknown[][] = [];
	const subscriptionCalls: unknown[][] = [];
	const dbOps = {
		setAccountSubscriptionActiveUntilIfTokenHolds: mock(
			async (...args: unknown[]) => {
				subscriptionCalls.push(args);
				options.duringSubscriptionWrite?.();
				if (options.subscriptionWriteFails) throw new Error("disk I/O error");
				return options.subscriptionWriteHolds ?? true;
			},
		),
		getAccount: mock(async (accountId: string) =>
			!deleted && accountId === current.id ? { ...current } : null,
		),
		updateAccountTokensIfRefreshTokenMatches: mock(
			async (...args: unknown[]) => {
				persistCalls.push(args);
				if (options.persistWins === false) {
					current = { ...current, ...options.winner };
					return false;
				}
				return true;
			},
		),
		updateAccountTokensIfRefreshTokenAbsent: mock(async () => true),
		flagRequiresReauthIfTokenMatches: mock(
			async (
				accountId: string,
				expectedRefreshToken: string,
				expectedCreatedAt: number,
			) => {
				flagCalls.push([accountId, expectedRefreshToken, expectedCreatedAt]);
				return true;
			},
		),
		pauseAccountIfActive: mock(async (...args: unknown[]) => {
			pauseCalls.push(args);
			return true;
		}),
	};
	return {
		ctx: {
			dbOps,
			runtime: { port: 8080, clientId: "test-client" },
			refreshInFlight: new Map(),
			asyncWriter: { enqueue: mock(() => {}) },
		},
		dbOps,
		flagCalls,
		pauseCalls,
		persistCalls,
		subscriptionCalls,
		/** Overwrite the durable row, as another consumer's rotation would. */
		store: (patch: Partial<Account>) => {
			current = { ...current, ...patch };
		},
		/** Delete the durable row, as an operator removing the account would. */
		remove: () => {
			deleted = true;
		},
	};
}

function mockTokenEndpoint(body: unknown, status = 200) {
	const fetchMock = mock(
		async () =>
			new Response(typeof body === "string" ? body : JSON.stringify(body), {
				status,
				headers: { "content-type": "application/json" },
			}),
	);
	global.fetch = fetchMock as unknown as typeof fetch;
	return fetchMock;
}

const originalFetch = global.fetch;
afterEach(() => {
	global.fetch = originalFetch;
});

describe("getValidAccessToken refreshes an expired token before the send", () => {
	for (const provider of ["codex", "qwen", "xai"] as const) {
		it(`refreshes an expired ${provider} token through the provider and persists the rotation`, async () => {
			const account = makeAccount(`${provider}-expired`, provider);
			const { ctx, persistCalls } = makeContext(account);
			const fetchMock = mockTokenEndpoint({
				access_token: "fresh-access",
				refresh_token: "fresh-refresh",
				expires_in: 3600,
			});

			await expect(getValidAccessToken(account, ctx as never)).resolves.toBe(
				"fresh-access",
			);

			expect(fetchMock).toHaveBeenCalledTimes(1);
			expect(persistCalls).toEqual([
				[
					account.id,
					"rt-old",
					"fresh-access",
					expect.any(Number),
					"fresh-refresh",
					CREATED_AT,
				],
			]);
			expect(account.access_token).toBe("fresh-access");
			expect(account.refresh_token).toBe("fresh-refresh");
		});
	}

	it("returns a token that is still valid without calling the provider", async () => {
		const account = makeAccount("codex-valid", "codex");
		account.access_token = "still-valid";
		account.expires_at = Date.now() + 3_600_000;
		const { ctx } = makeContext(account);
		const fetchMock = mockTokenEndpoint({ access_token: "unused" });

		await expect(getValidAccessToken(account, ctx as never)).resolves.toBe(
			"still-valid",
		);
		expect(fetchMock).not.toHaveBeenCalled();
	});
});

describe("Codex refresh stores the sign-in token's subscription period end (#1274)", () => {
	const ACTIVE_UNTIL = Date.UTC(2026, 9, 13, 0, 4, 9);
	const idToken = [
		Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url"),
		Buffer.from(
			JSON.stringify({
				"https://api.openai.com/auth": {
					chatgpt_subscription_active_until: "2026-10-13T00:04:09+00:00",
				},
			}),
		).toString("base64url"),
		"sig",
	].join(".");
	const tokenBody = (extra: Record<string, unknown> = {}) => ({
		access_token: "fresh-access",
		refresh_token: "fresh-refresh",
		expires_in: 3600,
		...extra,
	});

	it("writes it after the rotation persists", async () => {
		const account = makeAccount("codex-sub", "codex");
		const { ctx, subscriptionCalls } = makeContext(account);
		mockTokenEndpoint(tokenBody({ id_token: idToken }));

		await expect(getValidAccessToken(account, ctx as never)).resolves.toBe(
			"fresh-access",
		);
		expect(subscriptionCalls).toEqual([
			[account.id, CREATED_AT, "fresh-access", ACTIVE_UNTIL],
		]);
		expect(account.subscription_active_until).toBe(ACTIVE_UNTIL);
	});

	it("refuses the refreshed token when the account is deleted during the write", async () => {
		const account = makeAccount("codex-sub-deleted", "codex");
		const harness = makeContext(account, {
			duringSubscriptionWrite: () => harness.remove(),
		});
		mockTokenEndpoint(tokenBody({ id_token: idToken }));

		await expect(
			getValidAccessToken(account, harness.ctx as never),
		).rejects.toThrow(/no longer current/);
		expect(harness.subscriptionCalls).toHaveLength(1);
		expect(account.access_token).not.toBe("fresh-access");
		expect(account.subscription_active_until).toBeUndefined();
	});

	it("keeps the in-memory value when the row no longer holds this refresh's token", async () => {
		const account = makeAccount("codex-sub-moved-on", "codex");
		const { ctx, subscriptionCalls } = makeContext(account, {
			subscriptionWriteHolds: false,
		});
		mockTokenEndpoint(tokenBody({ id_token: idToken }));

		await expect(getValidAccessToken(account, ctx as never)).resolves.toBe(
			"fresh-access",
		);
		expect(subscriptionCalls).toHaveLength(1);
		expect(account.subscription_active_until).toBeUndefined();
	});

	it("skips the write when the value is already stored", async () => {
		const account = makeAccount("codex-sub-same", "codex");
		account.subscription_active_until = ACTIVE_UNTIL;
		const { ctx, subscriptionCalls } = makeContext(account);
		mockTokenEndpoint(tokenBody({ id_token: idToken }));

		await getValidAccessToken(account, ctx as never);
		expect(subscriptionCalls).toEqual([]);
	});

	it("writes nothing without an id_token, so a stored value survives", async () => {
		const account = makeAccount("codex-sub-none", "codex");
		account.subscription_active_until = ACTIVE_UNTIL - 1;
		const { ctx, subscriptionCalls } = makeContext(account);
		mockTokenEndpoint(tokenBody());

		await getValidAccessToken(account, ctx as never);
		expect(subscriptionCalls).toEqual([]);
		expect(account.subscription_active_until).toBe(ACTIVE_UNTIL - 1);
	});

	it("writes nothing when the rotation CAS loses", async () => {
		const account = makeAccount("codex-sub-loser", "codex");
		const { ctx, subscriptionCalls } = makeContext(account, {
			persistWins: false,
			winner: {
				refresh_token: "winner-refresh",
				access_token: "authoritative-access",
				expires_at: Date.now() + 3_600_000,
			},
		});
		mockTokenEndpoint(tokenBody({ id_token: idToken }));

		await getValidAccessToken(account, ctx as never);
		expect(subscriptionCalls).toEqual([]);
	});

	it("still serves the fresh token when the write fails, persisting the rotation once", async () => {
		const account = makeAccount("codex-sub-fail", "codex");
		const { ctx, persistCalls, subscriptionCalls } = makeContext(account, {
			subscriptionWriteFails: true,
		});
		mockTokenEndpoint(tokenBody({ id_token: idToken }));

		await expect(getValidAccessToken(account, ctx as never)).resolves.toBe(
			"fresh-access",
		);
		expect(subscriptionCalls).toHaveLength(1);
		expect(persistCalls).toHaveLength(1);
		expect(account.subscription_active_until).toBeUndefined();
	});

	/**
	 * Records each `ctx.dbOps` call the refresh makes after its own rotation
	 * write wins, and deletes the account during the one named `deleteDuring`.
	 * A call the harness does not define gets a stand-in, so a write added there
	 * later is covered without editing these tests. The generation check's own
	 * read is left alone: it is what has to see the deletion.
	 *
	 * It sees only that path and only `ctx.dbOps` methods: not the lost-CAS or
	 * failed-write branches, the pending-rotation store, `getAdapter()` queries
	 * or awaits that are not database calls. It proves the token is refused,
	 * not where a write landed; an id-only write still needs its own test
	 * against a real database.
	 */
	function watchCallsAfterCommit(
		harness: ReturnType<typeof makeContext>,
		deleteDuring?: string,
	): string[] {
		const calls: string[] = [];
		let committed = false;
		const dbOps = harness.dbOps as unknown as Record<string, unknown>;
		harness.ctx.dbOps = new Proxy(dbOps, {
			get(target, name, receiver) {
				const real = Reflect.get(target, name, receiver);
				if (typeof name !== "string" || name === "getAccount") return real;
				if (typeof real !== "function" && !committed) return real;
				return (...args: unknown[]) => {
					if (committed) {
						calls.push(name);
						if (name === deleteDuring) harness.remove();
					}
					const result =
						typeof real === "function"
							? real.apply(target, args)
							: Promise.resolve(true);
					if (name !== "updateAccountTokensIfRefreshTokenMatches")
						return result;
					return Promise.resolve(result).then((won) => {
						if (won === true) committed = true;
						return won;
					});
				};
			},
		}) as unknown as typeof harness.dbOps;
		return calls;
	}

	it("refuses the refreshed token when the account is deleted during a database call after its rotation write wins", async () => {
		// Every await between the token commit and serving the token has to
		// come before the final generation check, or a deletion during it is
		// missed. PR #1275 first put the period-end write after that check.
		const discovered = makeAccount("codex-after-commit", "codex");
		const discovery = makeContext(discovered);
		const callsAfterCommit = watchCallsAfterCommit(discovery);
		mockTokenEndpoint(tokenBody({ id_token: idToken }));
		await expect(
			getValidAccessToken(discovered, discovery.ctx as never),
		).resolves.toBe("fresh-access");
		expect(callsAfterCommit).toContain(
			"setAccountSubscriptionActiveUntilIfTokenHolds",
		);

		for (const call of callsAfterCommit) {
			const account = makeAccount(`codex-deleted-during-${call}`, "codex");
			const harness = makeContext(account);
			watchCallsAfterCommit(harness, call);
			mockTokenEndpoint(tokenBody({ id_token: idToken }));

			await expect(
				getValidAccessToken(account, harness.ctx as never),
			).rejects.toThrow(/no longer current/);
			expect(account.access_token).not.toBe("fresh-access");
		}
	});
});

describe("getValidAccessToken when the rotation write loses its CAS", () => {
	for (const provider of ["codex", "qwen", "xai"] as const) {
		it(`serves the authoritative ${provider} token another writer stored`, async () => {
			const account = makeAccount(`${provider}-cas-loser`, provider);
			const { ctx, persistCalls } = makeContext(account, {
				persistWins: false,
				winner: {
					refresh_token: "winner-refresh",
					access_token: "authoritative-access",
					expires_at: Date.now() + 3_600_000,
				},
			});
			mockTokenEndpoint({
				access_token: "losing-access",
				refresh_token: "losing-refresh",
				expires_in: 3600,
			});

			await expect(getValidAccessToken(account, ctx as never)).resolves.toBe(
				"authoritative-access",
			);

			expect(persistCalls).toHaveLength(1);
			expect(account.access_token).toBe("authoritative-access");
			expect(account.refresh_token).toBe("winner-refresh");
		});
	}
});

describe("getValidAccessToken generation fence", () => {
	for (const provider of ["qwen", "xai", "codex"] as const) {
		it(`does not quarantine or persist over replacement generation B when ${provider} fails for A`, async () => {
			const stale = makeAccount(`${provider}-stale-generation`, provider);
			const replacement = {
				...stale,
				created_at: 202,
				refresh_token: "refresh-b",
				access_token: "access-b",
				expires_at: Date.now() + 3_600_000,
			};
			const { ctx, flagCalls, persistCalls } = makeContext(replacement);
			mockTokenEndpoint({ error: "invalid_grant" }, 400);

			await expect(
				getValidAccessToken(stale, ctx as never),
			).rejects.toBeDefined();

			expect(flagCalls).toHaveLength(0);
			expect(persistCalls).toHaveLength(0);
		});
	}
});

describe("getValidAccessToken definitive auth failure", () => {
	it("flags an xAI account whose refresh returns invalid_grant and emits the event", async () => {
		const account = makeAccount("xai-dead", "xai");
		const { ctx, flagCalls } = makeContext(account);
		mockTokenEndpoint(
			{
				error: "invalid_grant",
				error_description: "Refresh token is invalid or has been revoked.",
			},
			401,
		);
		const emitted: AuthFailureEvt[] = [];
		authFailureEvents.once("event", (event) => emitted.push(event));

		await expect(getValidAccessToken(account, ctx as never)).rejects.toThrow();

		expect(flagCalls).toEqual([["xai-dead", "rt-old", CREATED_AT]]);
		expect(emitted).toHaveLength(1);
		expect(emitted[0]).toMatchObject({
			accountId: "xai-dead",
			provider: "xai",
			reason: "invalid_grant",
		});
	});

	it("flags a Codex account whose refresh returns refresh_token_reused", async () => {
		const account = makeAccount("codex-dead", "codex");
		const { ctx, flagCalls } = makeContext(account);
		mockTokenEndpoint({ error: "refresh_token_reused" }, 400);
		const emitted: AuthFailureEvt[] = [];
		authFailureEvents.once("event", (event) => emitted.push(event));

		await expect(getValidAccessToken(account, ctx as never)).rejects.toThrow();

		expect(flagCalls).toEqual([["codex-dead", "rt-old", CREATED_AT]]);
		expect(emitted).toHaveLength(1);
		expect(emitted[0]?.reason).toBe("refresh_token_reused");
	});

	it("does not flag a Codex refresh that fails with a transient 503", async () => {
		const account = makeAccount("codex-transient", "codex");
		const { ctx, flagCalls } = makeContext(account);
		mockTokenEndpoint("Service Unavailable", 503);
		let emittedCount = 0;
		const listener = () => {
			emittedCount++;
		};
		authFailureEvents.on("event", listener);

		try {
			await expect(
				getValidAccessToken(account, ctx as never),
			).rejects.toThrow();
		} finally {
			authFailureEvents.off("event", listener);
		}

		expect(flagCalls).toHaveLength(0);
		expect(emittedCount).toBe(0);
	});
});

describe("getValidAccessToken when OpenAI refuses a Codex refresh with HTTP 401", () => {
	function countEvents() {
		const emitted: AuthFailureEvt[] = [];
		const listener = (event: AuthFailureEvt) => emitted.push(event);
		authFailureEvents.on("event", listener);
		return { emitted, stop: () => authFailureEvents.off("event", listener) };
	}

	it("flags and pauses the account when the 401 carries no code", async () => {
		const account = makeAccount("codex-codeless-401", "codex");
		const { ctx, flagCalls, pauseCalls } = makeContext(account);
		mockTokenEndpoint("Unauthorized", 401);
		const events = countEvents();

		try {
			await expect(
				getValidAccessToken(account, ctx as never),
			).rejects.toThrow();
		} finally {
			events.stop();
		}

		expect(flagCalls).toEqual([["codex-codeless-401", "rt-old", CREATED_AT]]);
		expect(pauseCalls).toEqual([
			["codex-codeless-401", "oauth_invalid_grant", "rt-old", CREATED_AT],
		]);
		expect(events.emitted).toHaveLength(1);
		expect(events.emitted[0]).toMatchObject({
			accountId: "codex-codeless-401",
			provider: "codex",
			reason: "invalid_grant",
		});
	});

	it("leaves the account alone when the 401 rejects the client", async () => {
		const account = makeAccount("codex-client-401", "codex");
		const { ctx, flagCalls, pauseCalls } = makeContext(account);
		mockTokenEndpoint({ error: "invalid_client" }, 401);
		const events = countEvents();

		try {
			await expect(
				getValidAccessToken(account, ctx as never),
			).rejects.toThrow();
		} finally {
			events.stop();
		}

		expect(flagCalls).toHaveLength(0);
		expect(pauseCalls).toHaveLength(0);
		expect(events.emitted).toHaveLength(0);
	});

	it("adopts the stored token when another consumer rotated it mid-refresh", async () => {
		const account = makeAccount("codex-rotated-401", "codex");
		const { ctx, flagCalls, pauseCalls, store } = makeContext(account);
		// The rotation lands while OpenAI is refusing our now-superseded token.
		const fetchMock = mock(async () => {
			store({
				refresh_token: "rt-new",
				access_token: "at-current",
				expires_at: Date.now() + 3_600_000,
			});
			return new Response("Unauthorized", { status: 401 });
		});
		global.fetch = fetchMock as unknown as typeof fetch;
		const events = countEvents();

		try {
			await expect(getValidAccessToken(account, ctx as never)).resolves.toBe(
				"at-current",
			);
		} finally {
			events.stop();
		}

		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(flagCalls).toHaveLength(0);
		expect(pauseCalls).toHaveLength(0);
		expect(events.emitted).toHaveLength(0);
	});
});
