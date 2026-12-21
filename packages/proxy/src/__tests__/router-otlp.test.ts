import { expect, spyOn, test } from "bun:test";
import type { ProxyContext } from "../handlers";
import { handleProxy } from "../proxy";
import { rejectedSpans, startRouterTrace } from "../router-otlp";
import * as usage from "../usage-collector";

const endpointVar = "HOV_ROUTER_OTLP_TRACES_ENDPOINT";
const passthroughVar = "HOV_ROUTER_PASSTHROUGH_ON_EMPTY_POOL";
const traceId = "12345678123456781234567812345678";
const parentSpanId = "8765432187654321";
const traceparent = `00-${traceId}-${parentSpanId}-01`;

interface Span {
	name: string;
	traceId: string;
	spanId: string;
	parentSpanId: string;
	startTimeUnixNano: string;
	endTimeUnixNano: string;
	attributes: Array<{ key: string; value: object }>;
}

async function until(condition: () => boolean) {
	const deadline = performance.now() + 1_500;
	while (!condition() && performance.now() < deadline) await Bun.sleep(5);
}

function setup(
	reply: (received: number) => Response | Promise<Response> = () =>
		Response.json({}),
	stream?: { detected: boolean; body: string; mime?: string },
) {
	const saved = [process.env[endpointVar], process.env[passthroughVar]];
	const usageSpy = spyOn(usage, "getUsageCollector").mockReturnValue({
		handleStart() {},
		async handleEnd() {},
	} as unknown as usage.UsageCollector);
	const spans: Span[] = [];
	const wire: Headers[] = [];
	let posts = 0;
	const upstream = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			wire.push(req.headers);
			await req.text();
			if (stream)
				return new Response(stream.body, {
					headers: { "content-type": stream.mime ?? "text/event-stream" },
				});
			return Response.json({ reply: "private response" });
		},
	});
	const collector = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			expect(req.method).toBe("POST");
			expect(new URL(req.url).pathname).toBe("/v1/traces");
			expect(req.headers.get("content-type")).toBe("application/json");
			expect(req.headers.has("authorization")).toBe(false);
			const raw = await req.text();
			expect(raw).not.toContain("private");
			const payload = JSON.parse(raw);
			for (const resource of payload.resourceSpans) {
				for (const scope of resource.scopeSpans) spans.push(...scope.spans);
			}
			return reply(++posts);
		},
	});
	const endpoint = `http://127.0.0.1:${collector.port}/v1/traces`;
	process.env[endpointVar] = endpoint;
	process.env[passthroughVar] = "1";
	const ctx = {
		strategy: { select: () => [] },
		dbOps: {
			getAllAccounts: async () => [],
			getActiveComboForFamily: async () => null,
		},
		runtime: { port: 8080, clientId: "test" },
		config: {
			getUsageThrottlingFiveHourEnabled: () => false,
			getUsageThrottlingWeeklyEnabled: () => false,
			getSystemPromptCacheTtl1h: () => false,
			getAgentFrontmatterModelFallback: () => false,
			getStorePayloads: () => false,
		},
		provider: {
			name: "openai-compatible",
			canHandle: () => true,
			isStreamingResponse: () => stream?.detected ?? false,
			buildUrl: () => upstream.url.href,
			prepareHeaders: () => new Headers(),
			processResponse: async (response: Response) => response,
			parseRateLimit: () => ({ isRateLimited: false, resetTime: null }),
		},
		refreshInFlight: new Map(),
		asyncWriter: { enqueue: () => undefined },
	} as unknown as ProxyContext;
	const forward = (request: Request) =>
		handleProxy(request, new URL(request.url), ctx);
	return {
		ctx,
		forward,
		spans,
		wire,
		endpoint,
		get posts() {
			return posts;
		},
		request(parent = traceparent, extra: HeadersInit = {}) {
			const request = new Request("http://router.test/v1/messages", {
				method: "POST",
				headers: {
					traceparent: parent,
					authorization: "private credential",
					...extra,
				},
				body: JSON.stringify({
					messages: [{ role: "user", content: "private prompt" }],
				}),
			});
			return forward(request);
		},
		async status(parent?: string) {
			const response = await this.request(parent);
			await response.arrayBuffer();
			return response.status;
		},
		close() {
			for (const [i, key] of [endpointVar, passthroughVar].entries()) {
				if (saved[i] === undefined) delete process.env[key];
				else process.env[key] = saved[i];
			}
			usageSpy.mockRestore();
			collector.stop(true);
			upstream.stop(true);
		},
	};
}

test("exports a fresh linked request and real loopback attempt for each ingress", async () => {
	const probe = setup();
	const router = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: probe.forward,
	});
	const send = () =>
		fetch(new URL("/v1/messages", router.url), {
			method: "POST",
			headers: { traceparent, authorization: "private credential" },
			body: JSON.stringify({
				messages: [{ role: "user", content: "private prompt" }],
			}),
		});
	try {
		const responses = await Promise.all([send(), send()]);
		for (const response of responses) {
			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({ reply: "private response" });
		}
		await until(() => probe.spans.length >= 4);
		const requests = probe.spans.filter(
			(span) => span.name === "hov.router.request",
		);
		const attempts = probe.spans.filter(
			(span) => span.name === "hov.router.attempt",
		);
		expect(requests).toHaveLength(2);
		expect(attempts).toHaveLength(2);
		expect(new Set(probe.spans.map((span) => span.spanId)).size).toBe(4);
		for (const span of probe.spans) {
			expect(span.traceId).toBe(traceId);
			expect(span.spanId).toMatch(/^[0-9a-f]{16}$/);
			expect(span.startTimeUnixNano).toMatch(/^\d{19}$/);
			expect(BigInt(span.endTimeUnixNano)).toBeGreaterThanOrEqual(
				BigInt(span.startTimeUnixNano),
			);
		}
		for (const span of requests) {
			expect(span.parentSpanId).toBe(parentSpanId);
			expect(span.attributes).toEqual([
				{ key: "hov.schema", value: { intValue: "1" } },
				{ key: "hov.terminal", value: { stringValue: "completed" } },
				{ key: "http.response.status_code", value: { intValue: "200" } },
			]);
			const attempt = attempts.find(
				(child) => child.parentSpanId === span.spanId,
			);
			expect(attempt?.attributes).toEqual([
				{ key: "hov.schema", value: { intValue: "1" } },
				{ key: "hov.terminal", value: { stringValue: "headers" } },
				{ key: "http.response.status_code", value: { intValue: "200" } },
				{ key: "hov.provider", value: { stringValue: "openai-compatible" } },
				{ key: "hov.attempt", value: { intValue: "1" } },
			]);
		}
		expect(probe.wire).toHaveLength(2);
		for (const headers of probe.wire)
			expect(headers.has("traceparent")).toBe(false);
	} finally {
		router.stop(true);
		probe.close();
	}
});

test("skips disabled, noncanonical, invalid and unsampled inputs without changing responses", async () => {
	const probe = setup();
	try {
		delete process.env[endpointVar];
		expect(await probe.status()).toBe(200);
		for (const endpoint of [
			probe.endpoint.replace("127.0.0.1", "localhost"),
			`${probe.endpoint}?`,
			probe.endpoint.replace("http://", "http://user@"),
		]) {
			process.env[endpointVar] = endpoint;
			expect(await probe.status()).toBe(200);
		}
		process.env[endpointVar] = probe.endpoint;
		for (const parent of [
			"",
			`00-${traceId}-${parentSpanId}-00`,
			`00-${traceId}-0000000000000000-01`,
			`${traceparent}-00`,
			`${traceparent}, ${traceparent}`,
		]) {
			expect(await probe.status(parent)).toBe(200);
		}
		const control = "a".repeat(32);
		expect(await probe.status(`00-${control}-${parentSpanId}-01`)).toBe(200);
		await until(
			() => probe.spans.filter((s) => s.traceId === control).length >= 2,
		);
		expect(probe.spans.map((s) => s.traceId)).toEqual([control, control]);
		expect(probe.spans).toHaveLength(2);
	} finally {
		probe.close();
	}
});

test("counts OTLP partial rejection and refuses malformed acknowledgments", () => {
	expect(rejectedSpans("{}", 5)).toBe(0);
	expect(rejectedSpans('{"partialSuccess":{"rejectedSpans":"2"}}', 5)).toBe(2);
	expect(rejectedSpans('{"partialSuccess":{"rejectedSpans":1}}', 5)).toBe(1);
	for (const body of [
		"",
		"[]",
		"null",
		'{"partialSuccess":false}',
		'{"partialSuccess":{"rejectedSpans":-1}}',
	])
		expect(rejectedSpans(body, 5)).toBe(5);
});

test("a MIME parameter is not an SSE media type", async () => {
	const probe = setup(undefined, {
		detected: false,
		body: "{}",
		mime: 'application/json; note="text/event-stream"',
	});
	try {
		expect(await probe.status()).toBe(200);
		await until(() => probe.spans.length >= 2);
		const ingress = probe.spans.find((s) => s.name === "hov.router.request");
		expect(ingress?.attributes).toContainEqual({
			key: "hov.terminal",
			value: { stringValue: "completed" },
		});
	} finally {
		probe.close();
	}
});

test("HTTP 200 with no message_stop is never a completed stream", async () => {
	const body =
		'event: message_start\ndata: {"type":"message_start","message":{"id":"m","role":"assistant","content":[]}}\n\n';
	for (const detected of [true, false]) {
		const probe = setup(undefined, { detected, body });
		try {
			expect(await probe.status()).toBe(200);
			await until(() => probe.spans.length >= 2);
			const ingress = probe.spans.find((s) => s.name === "hov.router.request");
			expect(ingress?.attributes).toContainEqual({
				key: "hov.terminal",
				value: { stringValue: detected ? "error" : "unknown" },
			});
		} finally {
			probe.close();
		}
	}
});

test("never follows receiver redirects", async () => {
	let redirects = 0;
	const destination = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch() {
			redirects++;
			return Response.json({});
		},
	});
	const probe = setup(() => Response.redirect(destination.url, 307));
	try {
		expect(await probe.status()).toBe(200);
		await until(() => probe.spans.length >= 2);
		await Bun.sleep(25);
		expect(probe.spans).toHaveLength(2);
		expect(redirects).toBe(0);
	} finally {
		probe.close();
		destination.stop(true);
	}
});

test("a stalled collector does not delay responses, overflow drops, and export resumes after timeout", async () => {
	const held = Promise.withResolvers<Response>();
	const probe = setup((received) =>
		received === 1 ? held.promise : Response.json({}),
	);
	const local = { "content-length": String(32 * 1024 * 1024 + 1) };
	try {
		expect((await probe.request(traceparent, local)).status).toBe(413);
		await until(() => probe.posts === 1);
		expect(probe.posts).toBe(1);
		const responses = await Promise.all(
			Array.from({ length: 300 }, () => probe.request(traceparent, local)),
		);
		expect(responses.every((response) => response.status === 413)).toBe(true);
		expect(probe.posts).toBe(1);
		await until(() => probe.spans.length >= 257);
		expect(probe.spans).toHaveLength(257);
		expect(probe.posts).toBe(9);
		for (const span of probe.spans) {
			expect(span.name).toBe("hov.router.request");
			expect(span.attributes).toContainEqual({
				key: "hov.terminal",
				value: { stringValue: "error" },
			});
		}
	} finally {
		held.resolve(Response.json({}));
		probe.close();
	}
});

const accountId = "00000000-0000-4000-8000-000000000001";

async function refusedRequestSpan(
	probe: ReturnType<typeof setup>,
	spanCount: number,
) {
	const response = await probe.request(traceparent, {
		"x-hov-router-account-id": accountId,
	});
	expect(response.status).toBe(503);
	const body = (await response.json()) as { error: { reason: string } };
	await until(() => probe.spans.length >= spanCount);
	expect(probe.spans).toHaveLength(spanCount);
	expect(JSON.stringify(probe.spans)).not.toContain(accountId);
	return {
		reason: body.error.reason,
		span: probe.spans.find((s) => s.name === "hov.router.request"),
	};
}

test("names the reason when the router refuses before contacting a provider", async () => {
	// With a usage collector the recorder ends the span; without one, ingress does.
	for (const recorded of [true, false]) {
		const probe = setup();
		const collectorSpy = spyOn(usage, "tryGetUsageCollector").mockReturnValue(
			recorded ? usage.getUsageCollector() : null,
		);
		try {
			const { reason, span } = await refusedRequestSpan(probe, 1);
			expect(reason).toBe("not_found");
			expect(span?.attributes).toEqual([
				{ key: "hov.schema", value: { intValue: "1" } },
				{ key: "hov.terminal", value: { stringValue: "error" } },
				{ key: "http.response.status_code", value: { intValue: "503" } },
				{ key: "hov.refusal_reason", value: { stringValue: "not_found" } },
			]);
			expect(probe.wire).toHaveLength(0);
		} finally {
			collectorSpy.mockRestore();
			probe.close();
		}
	}
});

test("names the reason when the router refuses a retry after an attempt", async () => {
	const saved = Object.entries({
		HOV_ROUTER_OVERLOAD_RETRY_ENABLED: "true",
		HOV_ROUTER_OVERLOAD_RETRY_MAX_ATTEMPTS: "2",
		HOV_ROUTER_OVERLOAD_RETRY_BASE_MS: "0",
		HOV_ROUTER_OVERLOAD_RETRY_MAX_MS: "0",
	}).map(([key, value]) => {
		const previous = process.env[key];
		process.env[key] = value;
		return [key, previous] as const;
	});
	const probe = setup();
	let sends = 0;
	const overloaded = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			await req.text();
			sends++;
			return Response.json({}, { status: 529 });
		},
	});
	const account = {
		id: accountId,
		name: "held-after-attempt",
		provider: "anthropic",
		api_key: "test-key",
		refresh_token: "",
		access_token: null,
		expires_at: null,
		paused: false,
		requires_reauth: false,
		priority: 0,
		custom_endpoint: overloaded.url.origin,
		model_mappings: null,
		request_count: 0,
		total_requests: 0,
		last_used: null,
		created_at: Date.now(),
		rate_limited_until: null,
		rate_limited_reason: null,
		rate_limited_at: null,
		session_start: null,
		session_request_count: 0,
		rate_limit_reset: null,
		rate_limit_status: null,
		rate_limit_remaining: null,
		auto_fallback_enabled: false,
		auto_refresh_enabled: false,
		auto_pause_on_overage_enabled: false,
		peak_hours_pause_enabled: false,
		cross_region_mode: null,
		billing_type: null,
		pause_reason: null,
		refresh_token_issued_at: null,
		consecutive_rate_limits: 0,
	};
	Object.assign(probe.ctx.dbOps, {
		getAllAccounts: async () => [account],
		getAccount: async () => account,
		// The hold lands between the first send and its retry.
		getExtraUsageHoldInputs: async () => ({
			provider: "anthropic",
			switchOn: true,
			paused: sends > 0,
			pauseReason: sends > 0 ? "overage" : null,
			holds: [],
		}),
		markAccountRateLimited: async () => ({
			consecutiveRateLimits: 1,
			applied: true,
		}),
		saveRequest: async () => {},
		updateAccountUsage: async () => {},
		getAdapter: () => ({
			run: async () => {},
			getMain: async () => null,
		}),
	});
	try {
		const { reason, span } = await refusedRequestSpan(probe, 2);
		expect(sends).toBe(1);
		expect(reason).toBe("paused");
		expect(span?.attributes).toContainEqual({
			key: "hov.refusal_reason",
			value: { stringValue: "paused" },
		});
		const attempt = probe.spans.find((s) => s.name === "hov.router.attempt");
		expect(attempt?.attributes.map((a) => a.key)).not.toContain(
			"hov.refusal_reason",
		);
	} finally {
		probe.close();
		overloaded.stop(true);
		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
});

test("drops a refusal reason outside the closed set", async () => {
	const probe = setup();
	try {
		const trace = startRouterTrace(
			new Headers({ traceparent }),
			new AbortController().signal,
		);
		trace?.markRefusal("private free text" as never);
		trace?.end("error", 503);
		await until(() => probe.spans.length >= 1);
		expect(probe.spans[0]?.attributes.map((a) => a.key)).not.toContain(
			"hov.refusal_reason",
		);
	} finally {
		probe.close();
	}
});
