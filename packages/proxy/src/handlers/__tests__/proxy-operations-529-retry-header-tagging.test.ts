import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { getProvider, registerProvider } from "@hov-router/providers";
import type { Account, RequestMeta } from "@hov-router/types";
import { routerTraces, startRouterTrace } from "../../router-otlp";
import { proxyWithAccount } from "../proxy-operations";
import type { ProxyContext } from "../proxy-types";

/**
 * The in-place 529 retry re-invokes processResponse with a re-tagged retry
 * response. Providers (codex) read x-hov-router-request-stream and
 * x-hov-router-codex-custom-tools from response headers, with only a
 * 30s-TTL map as fallback — a long backoff plus a concurrent sweep can evict
 * that entry, so the retry response must carry the same metadata headers the
 * first response got, not just the request ID.
 */

function makeAccount(overrides: Partial<Account> = {}): Account {
	return {
		id: "acc-1",
		name: "retry-tagging-test",
		// Unregistered name: proxyWithAccount resolves getProvider(account.provider)
		// first and only falls back to ctx.provider when the registry misses, so a
		// real provider name would shadow the stub below.
		provider: "stub-retry-tagging",
		api_key: "test-key",
		refresh_token: "",
		access_token: null,
		expires_at: null,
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
		custom_endpoint: "https://upstream.local/v1",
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
		...overrides,
	};
}

function makeRequestBody() {
	const body = JSON.stringify({
		model: "gpt-5.1-codex",
		messages: [{ role: "user", content: "hello" }],
		max_tokens: 10,
		stream: true,
	});
	return new TextEncoder().encode(body).buffer;
}

interface SeenHeaders {
	requestId: string | null;
	requestStream: string | null;
	customTools: string | null;
	status: number;
}

function makeProxyContext(seen: SeenHeaders[]): ProxyContext {
	return {
		strategy: { getNextAccount: () => null } as never,
		dbOps: {
			markAccountRateLimited: mock(() =>
				Promise.resolve({ consecutiveRateLimits: 1, applied: true }),
			),
			saveRequest: mock((..._args: unknown[]) => Promise.resolve()),
			updateAccountUsage: mock(() => Promise.resolve()),
			getAdapter: mock(() => ({
				run: mock(() => Promise.resolve()),
				getMain: mock(() => Promise.resolve(null)),
			})),
		} as never,
		runtime: { port: 8080, clientId: "test" } as never,
		provider: {
			name: "openai-compatible",
			canHandle: () => true,
			buildUrl: () => "https://upstream.local/v1/messages",
			prepareHeaders: () => new Headers(),
			// Mirror the codex provider: stamp internal metadata headers onto the
			// transformed request so proxy-operations can tag responses from them.
			transformRequestBody: async (request: Request) => {
				const headers = new Headers(request.headers);
				headers.set("x-hov-router-request-stream", "true");
				headers.set("x-hov-router-codex-custom-tools", "true");
				return new Request(request.url, {
					method: request.method,
					headers,
					body: await request.clone().arrayBuffer(),
				});
			},
			processResponse: async (response: Response) => {
				seen.push({
					requestId: response.headers.get("x-hov-router-request-id"),
					requestStream: response.headers.get("x-hov-router-request-stream"),
					customTools: response.headers.get("x-hov-router-codex-custom-tools"),
					status: response.status,
				});
				return response;
			},
			parseRateLimit: (response: Response) => ({
				isRateLimited: response.status === 529,
				resetTime: undefined,
				statusHeader: undefined,
				remaining: undefined,
			}),
			isStreamingResponse: () => false,
		} as never,
		refreshInFlight: new Map(),
		asyncWriter: { enqueue: mock(() => {}) } as never,
		config: { getStorePayloads: () => true } as never,
		internalProbeSecret: "test-secret",
	};
}

describe("proxyWithAccount — 529 in-place retry response tagging", () => {
	let originalFetch: typeof globalThis.fetch;
	const savedEnv: Record<string, string | undefined> = {};
	const ENV_KEYS = [
		"PRIVATE_AI_TRACE_ROUTES_JSON",
		"HOV_ROUTER_OTLP_TRACES_ENDPOINT",
		"HOV_ROUTER_OVERLOAD_RETRY_ENABLED",
		"HOV_ROUTER_OVERLOAD_RETRY_MAX_ATTEMPTS",
		"HOV_ROUTER_OVERLOAD_RETRY_BASE_MS",
		"HOV_ROUTER_OVERLOAD_RETRY_MAX_MS",
	];

	beforeEach(() => {
		originalFetch = globalThis.fetch;
		for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
		process.env.HOV_ROUTER_OVERLOAD_RETRY_ENABLED = "true";
		process.env.HOV_ROUTER_OVERLOAD_RETRY_MAX_ATTEMPTS = "2";
		process.env.HOV_ROUTER_OVERLOAD_RETRY_BASE_MS = "0";
		process.env.HOV_ROUTER_OVERLOAD_RETRY_MAX_MS = "0";
	});

	afterEach(() => {
		globalThis.fetch = originalFetch;
		for (const key of ENV_KEYS) {
			if (savedEnv[key] === undefined) delete process.env[key];
			else process.env[key] = savedEnv[key];
		}
	});

	it("stamps fresh private spans at each actual HTTP retry with one logical UUID", async () => {
		const accountId = "12345678-1234-4234-8234-123456789abc";
		const requestId = "abcdef01-2345-4678-9abc-def012345678";
		const sent: Headers[] = [];
		const upstream = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(req) {
				sent.push(new Headers(req.headers));
				await req.arrayBuffer();
				return Response.json({}, { status: sent.length === 1 ? 529 : 200 });
			},
		});
		const recorded = Promise.withResolvers<unknown[]>();
		const spans: unknown[] = [];
		const collector = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(req) {
				const payload = await req.json();
				spans.push(...payload.resourceSpans[0].scopeSpans[0].spans);
				if (spans.length >= 3) recorded.resolve(spans);
				return Response.json({});
			},
		});
		process.env.HOV_ROUTER_OTLP_TRACES_ENDPOINT = `${collector.url.origin}/v1/traces`;
		process.env.PRIVATE_AI_TRACE_ROUTES_JSON = JSON.stringify({
			[accountId]: upstream.url.origin,
		});
		const ctx = makeProxyContext([]);
		ctx.provider.buildUrl = () => `${upstream.url.origin}/v1/messages`;
		const previousProvider = getProvider("openai-compatible");
		if (!previousProvider) throw new Error("missing compatible provider");
		registerProvider(ctx.provider);
		const body = makeRequestBody();
		const req = new Request("https://proxy.local/v1/messages", {
			method: "POST",
			body,
			headers: {
				traceparent: "00-11111111111111111111111111111111-2222222222222222-01",
			},
		});
		const meta = makeRequestMeta({ id: requestId });
		const trace = startRouterTrace(req.headers, req.signal);
		if (trace) routerTraces.set(meta, trace);
		try {
			try {
				await proxyWithAccount(
					req,
					new URL(req.url),
					makeAccount({ id: accountId, provider: "openai-compatible" }),
					meta,
					body,
					() => undefined,
					0,
					ctx,
				);
			} catch (error) {
				if (
					!(error instanceof Error) ||
					!error.message.includes("UsageCollector not initialized")
				)
					throw error;
			}
			expect(sent).toHaveLength(2);
			for (const headers of sent) {
				expect(headers.get("x-private-ai-request-id")).toBe(requestId);
				expect(headers.get("x-private-ai-attempt-id")).toMatch(
					/^[0-9a-f]{16}$/,
				);
				expect(headers.get("traceparent")).toBe(
					`00-11111111111111111111111111111111-${headers.get("x-private-ai-attempt-id")}-01`,
				);
				expect(headers.get("x-private-ai-parent-span-id")).toBe(
					"2222222222222222",
				);
				expect(headers.has("x-hov-router-request-id")).toBe(false);
			}
			expect(sent[0].get("x-private-ai-attempt-id")).not.toBe(
				sent[1].get("x-private-ai-attempt-id"),
			);
			// The entry point above owns account dispatch, not the request terminal.
			trace?.end("unknown");
			const exported = await Promise.race([
				recorded.promise,
				Bun.sleep(1_500).then(() => []),
			]);
			expect(exported).toHaveLength(3);
			const requestSpan = exported.find(
				(span) => (span as { name: string }).name === "hov.router.request",
			) as { spanId: string };
			for (const [i, status] of [529, 200].entries()) {
				expect(exported[i]).toMatchObject({
					name: "hov.router.attempt",
					spanId: sent[i].get("x-private-ai-attempt-id"),
					parentSpanId: requestSpan.spanId,
					attributes: expect.arrayContaining([
						{ key: "hov.attempt", value: { intValue: String(i + 1) } },
						{
							key: "http.response.status_code",
							value: { intValue: String(status) },
						},
					]),
				});
			}
		} finally {
			registerProvider(previousProvider);
			collector.stop(true);
			upstream.stop(true);
		}
	});

	it("re-tags stream and custom-tools metadata headers on the retry response", async () => {
		let fetchCount = 0;
		globalThis.fetch = mock(async () => {
			fetchCount++;
			if (fetchCount === 1) {
				return new Response(
					JSON.stringify({
						type: "error",
						error: { type: "overloaded_error", message: "Overloaded" },
					}),
					{ status: 529, headers: { "Content-Type": "application/json" } },
				);
			}
			return new Response(
				JSON.stringify({
					id: "msg_1",
					type: "message",
					role: "assistant",
					content: [{ type: "text", text: "hi" }],
					model: "gpt-5.1-codex",
					stop_reason: "end_turn",
					usage: { input_tokens: 1, output_tokens: 1 },
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
		});

		const seen: SeenHeaders[] = [];
		const bodyBuffer = makeRequestBody();
		const req = new Request("https://proxy.local/v1/messages", {
			method: "POST",
			body: bodyBuffer,
			headers: { "Content-Type": "application/json" },
		});

		// forwardToClient requires UsageCollector wiring absent in unit tests;
		// the retry and both processResponse calls happen before that point.
		try {
			await proxyWithAccount(
				req,
				new URL("https://proxy.local/v1/messages"),
				makeAccount(),
				makeRequestMeta(),
				bodyBuffer,
				() => undefined,
				0,
				makeProxyContext(seen),
			);
		} catch (e) {
			const msg = e instanceof Error ? e.message : String(e);
			if (!msg.includes("UsageCollector not initialized")) throw e;
		}

		expect(fetchCount).toBe(2);
		expect(seen).toHaveLength(2);

		expect(seen[0].status).toBe(529);
		expect(seen[0].requestId).toBe("req-1");
		expect(seen[0].requestStream).toBe("true");
		expect(seen[0].customTools).toBe("true");

		expect(seen[1].status).toBe(200);
		expect(seen[1].requestId).toBe("req-1");
		expect(seen[1].requestStream).toBe("true");
		expect(seen[1].customTools).toBe("true");
	});
});
