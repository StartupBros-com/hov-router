import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	mock,
	spyOn,
} from "bun:test";
import {
	type OrgPermissionDeniedEvt,
	orgPermissionDeniedEvents,
} from "@hov-router/core";
import { Logger } from "@hov-router/logger";
import { usageCache, verificationHoldUrls } from "@hov-router/providers";
import type { Account, RequestMeta } from "@hov-router/types";
import { resetDefaultCircuitBreaker } from "../../circuit-breaker";
import * as usageCollectorModule from "../../usage-collector";
import { proxyWithAccount } from "../proxy-operations";
import type { ProxyContext } from "../proxy-types";
import { resetRateLimitProbeGatesForTests } from "../rate-limit-cooldown";

/**
 * Anthropic answers 403 `permission_error` when an account's organization has
 * disabled OAuth or Claude Code access, or its subscription payment failed.
 * Before this fix, a 403 matched none
 * of the failover guards (401 / 429 / 529 / model-unavailable) and fell
 * through to forwardToClient, so the client saw the error even with healthy
 * accounts still in the pool. This exercises the proxy-operations.ts wiring
 * (handleOrgPermissionDenied inside the handleRawAttemptFailure
 * classification boundary), as opposed to
 * anthropic/__tests__/org-permission-denied.test.ts which exercises the
 * predicate directly.
 *
 * account.provider = "anthropic" resolves to the REAL registered
 * AnthropicProvider (importing proxy-operations.ts registers all built-in
 * providers), so these tests exercise the actual parseRateLimit/
 * processResponse pipeline against a mocked global fetch — no network
 * traffic leaves the process.
 */

function stubUsageCollector() {
	return spyOn(usageCollectorModule, "getUsageCollector").mockReturnValue({
		handleStart: mock(() => {}),
		handleChunk: mock(() => {}),
		handleEnd: mock(() => Promise.resolve()),
	} as unknown as usageCollectorModule.UsageCollector);
}

function makeAccount(overrides: Partial<Account> = {}): Account {
	return {
		id: "acc-anthropic-1",
		name: "claude-pro",
		provider: "anthropic",
		api_key: null,
		refresh_token: "refresh-token",
		access_token: "access-token",
		expires_at: Date.now() + 3 * 60 * 60 * 1000,
		request_count: 0,
		total_requests: 0,
		last_used: null,
		created_at: Date.now(),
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
		...overrides,
	};
}

function makeRequestMeta(overrides: Partial<RequestMeta> = {}): RequestMeta {
	return {
		id: "req-1",
		method: "POST",
		path: "/v1/messages",
		timestamp: Date.now(),
		headers: new Headers(),
		clientSessionId: "sess-1",
		...overrides,
	};
}

function makeRequestBody(model = "claude-sonnet-4-5") {
	const body = JSON.stringify({
		model,
		messages: [{ role: "user", content: "hello" }],
		max_tokens: 10,
	});
	return new TextEncoder().encode(body).buffer;
}

function makeRequest(body: ArrayBuffer, headers: Record<string, string> = {}) {
	return new Request("https://proxy.local/v1/messages", {
		method: "POST",
		body,
		headers: { "Content-Type": "application/json", ...headers },
	});
}

/**
 * The 403 captured verbatim from Anthropic when an organization has disabled
 * OAuth for Claude Code. `x-should-retry: false` accompanied every observed
 * instance.
 */
function orgPermissionDenied403(
	extraHeaders: Record<string, string> = {},
): Response {
	return new Response(
		JSON.stringify({
			type: "error",
			error: {
				type: "permission_error",
				message:
					"OAuth authentication is currently not allowed for this organization.",
				details: {
					error_visibility: "user_facing",
					error_code: "oauth_not_allowed_for_organization",
				},
			},
			request_id: "req_011CeJWapJc7LETV42WEGiAD",
		}),
		{
			status: 403,
			headers: {
				"content-type": "application/json",
				"x-should-retry": "false",
				...extraHeaders,
			},
		},
	);
}

function makeCtx(): ProxyContext {
	return {
		strategy: { getNextAccount: () => null } as never,
		dbOps: {
			markAccountRateLimited: mock(
				(_id: string, _until: number, _reason: string) =>
					Promise.resolve({ consecutiveRateLimits: 1, applied: true }),
			),
			saveRequest: mock((..._args: unknown[]) => Promise.resolve()),
			saveRoutingAttempt: mock((..._args: unknown[]) => Promise.resolve()),
			updateAccountUsage: mock(() => Promise.resolve()),
			getAdapter: mock(() => ({
				run: mock(() => Promise.resolve()),
				getMain: mock(() => Promise.resolve(null)),
			})),
		} as never,
		runtime: { port: 8080, clientId: "test" } as never,
		// getProvider("anthropic") from the registry wins over this, by design —
		// the real parseRateLimit and processResponse run.
		provider: { name: "anthropic" } as never,
		refreshInFlight: new Map(),
		asyncWriter: {
			enqueue: mock(async (job: () => void | Promise<void>) => {
				await job();
			}),
		} as never,
		config: { getStorePayloads: () => true } as never,
		internalProbeSecret: "test-secret",
	};
}

async function runProxy(
	account: Account,
	ctx: ProxyContext,
	req: Request,
	body: ArrayBuffer,
	requestMeta: RequestMeta = makeRequestMeta(),
	path = "/v1/messages",
) {
	return proxyWithAccount(
		req,
		new URL(`https://proxy.local${path}`),
		account,
		requestMeta,
		body,
		() => undefined,
		0,
		ctx,
	);
}

const markCalls = (ctx: ProxyContext) =>
	(ctx.dbOps.markAccountRateLimited as ReturnType<typeof mock>).mock
		.calls as unknown as [string, number, string, boolean][];
const routingAttemptCalls = (ctx: ProxyContext) =>
	(ctx.dbOps.saveRoutingAttempt as ReturnType<typeof mock>).mock
		.calls as unknown as unknown[][];

describe("proxyWithAccount — org_permission_denied (403 permission_error)", () => {
	let originalFetch: typeof globalThis.fetch;
	let collectorSpy: ReturnType<typeof stubUsageCollector>;

	beforeEach(() => {
		originalFetch = globalThis.fetch;
		collectorSpy = stubUsageCollector();
	});

	afterEach(() => {
		globalThis.fetch = originalFetch;
		collectorSpy.mockRestore();
		usageCache.clear();
		resetRateLimitProbeGatesForTests();
		resetDefaultCircuitBreaker();
	});

	it("benches the account and fails over instead of forwarding the 403", async () => {
		globalThis.fetch = mock(async () => orgPermissionDenied403());

		const ctx = makeCtx();
		const account = makeAccount();
		const body = makeRequestBody();

		const result = await runProxy(account, ctx, makeRequest(body), body);

		// Failed over to the next account rather than handing the client a 403.
		expect(result).toBeNull();

		// Benched, exactly like an exhausted window.
		expect(typeof account.rate_limited_until).toBe("number");
		expect(account.rate_limited_reason).toBe("org_permission_denied");
		expect(markCalls(ctx)).toHaveLength(1);
		expect(markCalls(ctx)[0][2]).toBe("org_permission_denied");
		// Fourth arg is incrementStreak: this is not an overload reason, so the
		// consecutive counter must ramp the backoff on repeat offences.
		expect(markCalls(ctx)[0][3]).toBe(true);
		expect(account.consecutive_rate_limits).toBe(1);
	});

	it("records one routing-attempt row carrying status 403 and the org_permission_denied reason", async () => {
		globalThis.fetch = mock(async () => orgPermissionDenied403());

		const ctx = makeCtx();
		const account = makeAccount();
		const body = makeRequestBody();

		await runProxy(account, ctx, makeRequest(body), body);

		expect(routingAttemptCalls(ctx)).toHaveLength(1);
		const attempt = routingAttemptCalls(ctx)[0][0] as {
			statusCode: number;
			reason: string;
			scope: string;
		};
		expect(attempt.statusCode).toBe(403);
		expect(attempt.reason).toBe("org_permission_denied");
		expect(attempt.scope).toBe("account");
	});

	it("matches on error.type, not on the message wording", async () => {
		// The wording Claude Code shows the user on /v1/messages differs from the
		// usage endpoint's. Anthropic owns that copy; the routing must not.
		globalThis.fetch = mock(
			async () =>
				new Response(
					JSON.stringify({
						type: "error",
						error: {
							type: "permission_error",
							message:
								"Your organization has disabled Claude subscription access for Claude Code. Use an Anthropic API key instead, or ask your admin to enable access.",
						},
					}),
					{ status: 403, headers: { "content-type": "application/json" } },
				),
		);

		const ctx = makeCtx();
		const account = makeAccount();
		const body = makeRequestBody();

		const result = await runProxy(account, ctx, makeRequest(body), body);

		expect(result).toBeNull();
		expect(markCalls(ctx)[0][2]).toBe("org_permission_denied");
	});

	// Issue #877: the alert service turns these into one operator ping per
	// refusal episode.
	it("announces each org refusal on the org-permission-denied event bus", async () => {
		globalThis.fetch = mock(async () => orgPermissionDenied403());
		const events: OrgPermissionDeniedEvt[] = [];
		const listener = (event: OrgPermissionDeniedEvt) => events.push(event);
		orgPermissionDeniedEvents.on("event", listener);
		const before = Date.now();
		try {
			const ctx = makeCtx();
			const account = makeAccount();
			const body = makeRequestBody();
			await runProxy(account, ctx, makeRequest(body), body);
		} finally {
			orgPermissionDeniedEvents.off("event", listener);
		}

		expect(events).toHaveLength(1);
		expect(events[0]).toMatchObject({
			accountId: "acc-anthropic-1",
			accountName: "claude-pro",
			provider: "anthropic",
		});
		expect(events[0]?.timestamp).toBeGreaterThanOrEqual(before);
	});

	it("announces nothing for a 403 that is not an org refusal", async () => {
		globalThis.fetch = mock(
			async () =>
				new Response(
					JSON.stringify({
						type: "error",
						error: { type: "authentication_error", message: "invalid" },
					}),
					{ status: 403, headers: { "content-type": "application/json" } },
				),
		);
		const events: OrgPermissionDeniedEvt[] = [];
		const listener = (event: OrgPermissionDeniedEvt) => events.push(event);
		orgPermissionDeniedEvents.on("event", listener);
		try {
			const ctx = makeCtx();
			const account = makeAccount();
			const body = makeRequestBody();
			await runProxy(account, ctx, makeRequest(body), body);
		} finally {
			orgPermissionDeniedEvents.off("event", listener);
		}

		expect(events).toHaveLength(0);
	});

	it("leaves a 403 whose error.type is not permission_error untouched", async () => {
		globalThis.fetch = mock(
			async () =>
				new Response(
					JSON.stringify({
						type: "error",
						error: {
							type: "authentication_error",
							message: "invalid x-api-key",
						},
					}),
					{ status: 403, headers: { "content-type": "application/json" } },
				),
		);

		const ctx = makeCtx();
		const account = makeAccount();
		const body = makeRequestBody();

		const result = await runProxy(account, ctx, makeRequest(body), body);

		// Unchanged pre-existing behaviour: forwarded to the client, no bench.
		expect(result).not.toBeNull();
		expect((result as Response).status).toBe(403);
		expect(markCalls(ctx)).toHaveLength(0);
		expect(account.rate_limited_until).toBeNull();
	});

	it("leaves a non-JSON 403 untouched (edge/WAF block pages must not drain the pool)", async () => {
		// Such a block typically rejects every account identically. Benching one
		// account per attempt is the pool-drain failure mode of issue #301.
		globalThis.fetch = mock(
			async () =>
				new Response("<html>403 Forbidden</html>", {
					status: 403,
					headers: { "content-type": "text/html" },
				}),
		);

		const ctx = makeCtx();
		const account = makeAccount();
		const body = makeRequestBody();

		const result = await runProxy(account, ctx, makeRequest(body), body);

		expect(result).not.toBeNull();
		expect((result as Response).status).toBe(403);
		expect(markCalls(ctx)).toHaveLength(0);
		expect(account.rate_limited_until).toBeNull();
	});

	it("does not retry the same account for this class (single physical attempt, then fails over)", async () => {
		let fetchCount = 0;
		globalThis.fetch = mock(async () => {
			fetchCount++;
			return orgPermissionDenied403();
		});

		const ctx = makeCtx();
		const account = makeAccount();
		const body = makeRequestBody();

		const result = await runProxy(account, ctx, makeRequest(body), body);

		expect(result).toBeNull();
		expect(fetchCount).toBe(1);
	});

	const codeless403 = () =>
		new Response(
			JSON.stringify({
				type: "error",
				error: { type: "permission_error", message: "Not allowed." },
			}),
			{ status: 403, headers: { "content-type": "application/json" } },
		);

	async function runOnPath(path: string, response: () => Response) {
		globalThis.fetch = mock(async () => response());
		const ctx = makeCtx();
		const account = makeAccount();
		const body = makeRequestBody();
		const result = await runProxy(
			account,
			ctx,
			makeRequest(body),
			body,
			makeRequestMeta({ path }),
			path,
		);
		return { result, ctx };
	}

	it("passes a code-less 403 through, without benching, off the messages endpoints", async () => {
		const { result, ctx } = await runOnPath(
			"/v1/messages/batches",
			codeless403,
		);

		expect(result?.status).toBe(403);
		expect(markCalls(ctx)).toHaveLength(0);
	});

	it("benches on a code-less 403 from count_tokens", async () => {
		const { result, ctx } = await runOnPath(
			"/v1/messages/count_tokens",
			codeless403,
		);

		expect(result).toBeNull();
		expect(markCalls(ctx)).toHaveLength(1);
	});

	it("benches on the organization error code on any path", async () => {
		const { result, ctx } = await runOnPath("/v1/messages/batches", () =>
			orgPermissionDenied403(),
		);

		expect(result).toBeNull();
		expect(markCalls(ctx)).toHaveLength(1);
	});
});

describe("proxyWithAccount — account holds that fail over", () => {
	let originalFetch: typeof globalThis.fetch;
	let collectorSpy: ReturnType<typeof stubUsageCollector>;

	beforeEach(() => {
		originalFetch = globalThis.fetch;
		collectorSpy = stubUsageCollector();
	});

	afterEach(() => {
		globalThis.fetch = originalFetch;
		collectorSpy.mockRestore();
		usageCache.clear();
		resetRateLimitProbeGatesForTests();
		resetDefaultCircuitBreaker();
	});

	const upstream = (status: number, error: unknown) => {
		globalThis.fetch = mock(async () =>
			Response.json({ type: "error", error }, { status }),
		) as unknown as typeof fetch;
	};
	it("keeps the remediation link's query and fragment out of logs and the ledger", async () => {
		const url = "https://portal.anthropic.com/verify?token=secret-token#frag";
		upstream(403, {
			type: "permission_error",
			details: { error_code: "verification_required", remediation_url: url },
		});
		const warn = spyOn(Logger.prototype, "warn");
		try {
			const ctx = makeCtx();
			const account = makeAccount();
			const body = makeRequestBody();
			await runProxy(account, ctx, makeRequest(body), body);

			const logged = JSON.stringify(warn.mock.calls);
			expect(logged).toContain("https://portal.anthropic.com/verify");
			expect(logged).not.toContain("secret-token");
			expect(logged).not.toContain("#frag");
			expect(JSON.stringify(routingAttemptCalls(ctx))).not.toContain(
				"secret-token",
			);
			// The dashboard reads the whole link from memory.
			expect(verificationHoldUrls.get(account.id)).toBe(url);
		} finally {
			warn.mockRestore();
			verificationHoldUrls.clear();
		}
	});

	const creditBalance = {
		type: "invalid_request_error",
		message: "Your credit balance is too low to access the Anthropic API.",
	};
	const consoleAccount = () =>
		makeAccount({
			provider: "claude-console-api",
			api_key: "sk-ant-test",
			refresh_token: "",
			access_token: null,
			expires_at: null,
		});

	it("benches a verification hold under its own reason and fails over", async () => {
		upstream(403, {
			type: "permission_error",
			message: "Your account can't receive replies from Claude right now.",
			details: {
				error_code: "verification_required",
				remediation_url: "https://portal.anthropic.com/verify",
			},
		});
		const events: OrgPermissionDeniedEvt[] = [];
		const listener = (event: OrgPermissionDeniedEvt) => events.push(event);
		orgPermissionDeniedEvents.on("event", listener);
		try {
			const ctx = makeCtx();
			const account = makeAccount();
			const body = makeRequestBody();

			expect(await runProxy(account, ctx, makeRequest(body), body)).toBeNull();

			expect(markCalls(ctx)).toHaveLength(1);
			expect(markCalls(ctx)[0][2]).toBe("account_verification_required");
			expect(routingAttemptCalls(ctx)).toHaveLength(1);
			// Its alert comes from the stored reason, not the organization event.
			expect(events).toHaveLength(0);
		} finally {
			orgPermissionDeniedEvents.off("event", listener);
		}
	});

	it("gives an API key's exhausted credit balance the 402 treatment", async () => {
		upstream(400, creditBalance);
		const ctx = makeCtx();
		const account = consoleAccount();
		const body = makeRequestBody();

		expect(await runProxy(account, ctx, makeRequest(body), body)).toBeNull();
		expect(markCalls(ctx)[0][2]).toBe("upstream_402_payment_required");
	});

	it("forwards the same 400 for a subscription login", async () => {
		upstream(400, creditBalance);
		const ctx = makeCtx();
		const body = makeRequestBody();

		const result = await runProxy(makeAccount(), ctx, makeRequest(body), body);

		expect(result?.status).toBe(400);
		expect(markCalls(ctx)).toHaveLength(0);
	});

	it("benches a login whose organization is disabled, though that answers 400", async () => {
		upstream(400, {
			type: "invalid_request_error",
			message: "This organization has been disabled.",
		});
		const ctx = makeCtx();
		const body = makeRequestBody();

		expect(
			await runProxy(makeAccount(), ctx, makeRequest(body), body),
		).toBeNull();
		expect(markCalls(ctx)[0][2]).toBe("org_permission_denied");
		expect(routingAttemptCalls(ctx)[0][0]).toMatchObject({ statusCode: 400 });
	});
});
