import { afterEach, describe, expect, it, mock } from "bun:test";
import type { Provider } from "@hov-router/providers";
import type { Account, RequestMeta } from "@hov-router/types";
import type { ProxyContext } from "../proxy-types";

const { proxyWithAccount } = await import("../proxy-operations");

// Anthropic account fixture: clear_thinking context management is
// Anthropic-specific (Claude Code sends it on newer model families).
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

function makeRequestMeta(): RequestMeta {
	return {
		id: "req-1",
		method: "POST",
		path: "/v1/messages",
		timestamp: Date.now(),
		headers: new Headers(),
	};
}

function makeProxyContext(
	providerName = "anthropic",
	providerOverrides: Partial<Provider> = {},
): ProxyContext {
	return {
		strategy: { getNextAccount: () => null } as never,
		dbOps: {
			markAccountRateLimited: mock(
				(_accountId: string, _until: number, _reason: string) =>
					Promise.resolve(1),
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
			name: providerName,
			canHandle: () => true,
			buildUrl: (_path: string, _search: string) =>
				"https://api.anthropic.com/v1/messages",
			prepareHeaders: (_headers: Headers) => new Headers(),
			transformRequestBody: null,
			processResponse: async (r: Response) => r,
			parseRateLimit: () => ({
				isRateLimited: false,
				resetTime: undefined,
				statusHeader: "allowed",
				remaining: undefined,
			}),
			isStreamingResponse: () => false,
			...providerOverrides,
		} as never,
		refreshInFlight: new Map(),
		asyncWriter: { enqueue: mock(() => {}) } as never,
		config: { getStorePayloads: () => true } as never,
	};
}

function makeRequest(body: ArrayBuffer, headers?: Headers) {
	const requestHeaders = new Headers(headers);
	requestHeaders.set("content-type", "application/json");
	return new Request("https://proxy.local/v1/messages", {
		method: "POST",
		body,
		headers: requestHeaders,
	});
}

function encodeBody(body: object): ArrayBuffer {
	const encoded = new TextEncoder().encode(JSON.stringify(body));
	return encoded.buffer.slice(
		encoded.byteOffset,
		encoded.byteOffset + encoded.byteLength,
	) as ArrayBuffer;
}

function jsonResponse(body: object, status: number) {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json" },
	});
}

async function runProxyCapturingBodies(
	requestBody: object,
	responses: Response[],
	account = makeAccount(),
	ctx = makeProxyContext(),
): Promise<{
	result: Response | null;
	upstreamBodies: Array<Record<string, unknown>>;
}> {
	const upstreamBodies: Array<Record<string, unknown>> = [];
	globalThis.fetch = mock(async (input: RequestInfo | URL) => {
		const req = input instanceof Request ? input : new Request(String(input));
		const bodyText = await req.text().catch(() => "{}");
		upstreamBodies.push(JSON.parse(bodyText));
		const response =
			responses[Math.min(upstreamBodies.length, responses.length) - 1];
		return response.clone();
	});

	const bodyBuffer = encodeBody(requestBody);
	const req = makeRequest(bodyBuffer);

	// proxyWithAccount reaches forwardToClient on success, which requires
	// UsageCollector initialization (not wired in unit tests). Catch that
	// specific error while still verifying the retry behaviour via the
	// captured upstream bodies.
	let result: Response | null = null;
	try {
		result = await proxyWithAccount(
			req,
			new URL("https://proxy.local/v1/messages"),
			account,
			makeRequestMeta(),
			bodyBuffer,
			() => undefined,
			0,
			ctx,
			undefined,
			undefined,
			undefined,
			undefined,
		);
	} catch (e) {
		const msg = e instanceof Error ? e.message : String(e);
		if (!msg.includes("UsageCollector not initialized")) throw e;
	}

	return { result, upstreamBodies };
}

const account = (id: string) =>
	makeAccount({
		id,
		name: "gateway",
		provider: "openai-compatible",
		api_key: "test-api-key",
		refresh_token: null,
		access_token: null,
		expires_at: null,
		custom_endpoint: JSON.stringify({
			endpoint: "https://gateway.example.com/v1",
		}),
		model_mappings: JSON.stringify({ sonnet: "text-only-model" }),
	});

const imageRequest = {
	model: "claude-sonnet-5",
	max_tokens: 100,
	messages: [
		{
			role: "user",
			content: [
				{ type: "text", text: "what is this" },
				{
					type: "image",
					source: { type: "base64", media_type: "image/png", data: "AAAA" },
				},
			],
		},
	],
};

const rejection = (message: string, status = 400) =>
	jsonResponse({ error: { type: "BadRequestError", message } }, status);

const completion = () =>
	jsonResponse(
		{
			id: "chatcmpl-1",
			model: "text-only-model",
			choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
			usage: { prompt_tokens: 1, completion_tokens: 1 },
		},
		200,
	);

const sentImages = (body: Record<string, unknown>) =>
	JSON.stringify(body).includes('"image_url"');

describe("proxyWithAccount upstream that rejects images", () => {
	const originalFetch = globalThis.fetch;
	afterEach(() => {
		globalThis.fetch = originalFetch;
	});

	it("retries once without them, and tries them again on the next turn", async () => {
		for (let turn = 0; turn < 2; turn++) {
			const { upstreamBodies } = await runProxyCapturingBodies(
				imageRequest,
				[rejection("unknown variant image_url"), completion()],
				account("acc-text-only"),
				makeProxyContext("openai-compatible"),
			);
			expect(upstreamBodies.map(sentImages)).toEqual([true, false]);
			expect(JSON.stringify(upstreamBodies[1])).toContain(
				"[image not sent: the upstream rejected this request with images]",
			);
			expect(JSON.stringify(upstreamBodies[1])).toContain("what is this");
		}
	});

	it.each([
		"This model's maximum context length is 100 tokens",
		"litellm.ContextWindowExceededError: too many tokens",
		"This model's maximum prompt length is 100 but the request contains 200",
	])("does not retry a context overflow: %s", async (message) => {
		const { upstreamBodies } = await runProxyCapturingBodies(
			imageRequest,
			[rejection(message)],
			account("acc-overflow"),
			makeProxyContext("openai-compatible"),
		);
		expect(upstreamBodies).toHaveLength(1);
	});

	it("sends all-text content as one string on the retry", async () => {
		const { upstreamBodies } = await runProxyCapturingBodies(
			imageRequest,
			[rejection("content must be a string"), completion()],
			account("acc-strings-only"),
			makeProxyContext("openai-compatible"),
		);
		const messages = upstreamBodies[1].messages as Array<{ content: unknown }>;
		expect(messages[0].content).toBe(
			"what is this[image not sent: the upstream rejected this request with images]",
		);
	});

	it.each([
		[415, "Unsupported media type"],
		[422, "value is not a valid string"],
		[500, "this model does not support image input"],
		[503, "vision is not enabled"],
	])("retries a %i that may be about the images", async (status, message) => {
		const { upstreamBodies } = await runProxyCapturingBodies(
			imageRequest,
			[rejection(message, status), completion()],
			account(`acc-${status}`),
			makeProxyContext("openai-compatible"),
		);
		expect(upstreamBodies.map(sentImages)).toEqual([true, false]);
	});

	it.each([
		[500, "Internal server error"],
		[401, "no access to image models"],
	])("does not retry a %i: %s", async (status, message) => {
		const { upstreamBodies } = await runProxyCapturingBodies(
			imageRequest,
			[rejection(message, status)],
			account(`acc-no-retry-${status}`),
			makeProxyContext("openai-compatible"),
		);
		expect(upstreamBodies.every(sentImages)).toBe(true);
	});

	it("leaves the images out of a later resend of the same attempt", async () => {
		const { upstreamBodies } = await runProxyCapturingBodies(
			imageRequest,
			[
				rejection("unknown variant image_url"),
				rejection("overloaded", 529),
				completion(),
			],
			account("acc-overloaded"),
			makeProxyContext("openai-compatible"),
		);
		expect(upstreamBodies.map(sentImages)).toEqual([true, false, false]);
	});

	it("retries a fallback model without images too", async () => {
		const withFallback = account("acc-fallback");
		withFallback.model_mappings = JSON.stringify({
			sonnet: ["first-model", "text-only-model"],
		});
		const { upstreamBodies } = await runProxyCapturingBodies(
			imageRequest,
			[
				jsonResponse(
					{ error: { code: "model_not_found", message: "model not found" } },
					404,
				),
				rejection("unknown variant image_url"),
				completion(),
			],
			withFallback,
			makeProxyContext("openai-compatible"),
		);
		expect(upstreamBodies.map((body) => body.model)).toEqual([
			"first-model",
			"text-only-model",
			"text-only-model",
		]);
		expect(upstreamBodies.map(sentImages)).toEqual([true, true, false]);
	});

	it("does not retry a rejected request that carried no image", async () => {
		const { upstreamBodies } = await runProxyCapturingBodies(
			{ ...imageRequest, messages: [{ role: "user", content: "hi" }] },
			[rejection("bad request")],
			account("acc-no-image"),
			makeProxyContext("openai-compatible"),
		);
		expect(upstreamBodies).toHaveLength(1);
	});
});
