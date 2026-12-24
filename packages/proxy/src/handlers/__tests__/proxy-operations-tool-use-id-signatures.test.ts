import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { encodeToolUseId } from "@hov-router/openai-formats";
import type { Account, RequestMeta } from "@hov-router/types";
import { proxyWithAccount } from "../proxy-operations";
import type { ProxyContext } from "../proxy-types";

/**
 * Router packs Gemini's thought signatures into the tool_use ids it gives the
 * client (#1132). Every send runs through one per-attempt transform, which
 * must hand every other upstream the provider's own short ids (Bedrock drops a
 * tool pair whose id is over 64 characters) and leave them packed for Gemini.
 */

const GEMINI_URL =
	"https://generativelanguage.googleapis.com/v1beta/openai/chat/completions";
const OTHER_URL = "https://upstream.local/v1/messages";
const signed = encodeToolUseId("call_a", "s".repeat(812));

function makeAccount(): Account {
	return {
		id: "acc-1",
		name: "tool-id-test",
		// Unregistered name, so proxyWithAccount falls back to ctx.provider.
		provider: "stub-tool-use-id-signatures",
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

function makeBody() {
	const body = JSON.stringify({
		model: "claude-opus-5-5",
		max_tokens: 10,
		messages: [
			{ role: "user", content: "run it" },
			{
				role: "assistant",
				content: [{ type: "tool_use", id: signed, name: "Bash", input: {} }],
			},
			{
				role: "user",
				content: [{ type: "tool_result", tool_use_id: signed, content: "ok" }],
			},
		],
	});
	return new TextEncoder().encode(body).buffer;
}

type Seen = { toolUseId: string; toolResultId: string };

function makeProxyContext(targetUrl: string, seen: Seen[]): ProxyContext {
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
			name: "stub-tool-use-id-signatures",
			canHandle: () => true,
			buildUrl: () => targetUrl,
			prepareHeaders: () => new Headers(),
			transformRequestBody: async (request: Request) => {
				const body = JSON.parse(await request.clone().text());
				seen.push({
					toolUseId: body.messages[1].content[0].id,
					toolResultId: body.messages[2].content[0].tool_use_id,
				});
				return request;
			},
			processResponse: async (response: Response) => response,
			parseRateLimit: () => ({
				isRateLimited: false,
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

async function send(targetUrl: string): Promise<Seen[]> {
	const seen: Seen[] = [];
	const body = makeBody();
	const req = new Request("https://proxy.local/v1/messages", {
		method: "POST",
		body,
		headers: { "Content-Type": "application/json" },
	});
	try {
		await proxyWithAccount(
			req,
			new URL(req.url),
			makeAccount(),
			makeRequestMeta(),
			body,
			() => undefined,
			0,
			makeProxyContext(targetUrl, seen),
		);
	} catch (e) {
		// forwardToClient needs UsageCollector wiring absent in unit tests; the
		// transform runs before that point.
		const msg = e instanceof Error ? e.message : String(e);
		if (!msg.includes("UsageCollector not initialized")) throw e;
	}
	return seen;
}

describe("proxyWithAccount: Gemini-packed tool_use ids at dispatch", () => {
	let originalFetch: typeof globalThis.fetch;

	beforeEach(() => {
		originalFetch = globalThis.fetch;
		globalThis.fetch = mock(
			async () =>
				new Response(
					JSON.stringify({
						id: "msg_1",
						type: "message",
						role: "assistant",
						content: [{ type: "text", text: "hi" }],
						model: "claude-opus-5-5",
						stop_reason: "end_turn",
						usage: { input_tokens: 1, output_tokens: 1 },
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				),
		) as unknown as typeof fetch;
	});

	afterEach(() => {
		globalThis.fetch = originalFetch;
	});

	it("gives a non-Gemini provider the short provider ids", async () => {
		const seen = await send(OTHER_URL);
		expect(seen).toEqual([{ toolUseId: "call_a", toolResultId: "call_a" }]);
	});

	it("keeps the packed ids for Gemini, which needs the signatures", async () => {
		const seen = await send(GEMINI_URL);
		expect(seen).toEqual([{ toolUseId: signed, toolResultId: signed }]);
	});
});
