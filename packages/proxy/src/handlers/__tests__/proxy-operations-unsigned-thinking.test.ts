import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import type { Provider } from "@hov-router/providers";
import type { Account, RequestMeta } from "@hov-router/types";
import type { ProxyContext } from "../proxy-types";
import { RoutingAttemptLedger } from "../routing-attempt-ledger";

// Same module-boundary spy as proxy-operations-clear-thinking.test.ts: the
// reactive retries drain the rejected body through cancelDiscardedResponseBody,
// which must be mocked before proxy-operations loads.
async function drainBody(body: ReadableStream<Uint8Array>): Promise<void> {
	const reader = body.getReader();
	try {
		while (true) {
			const { done } = await reader.read();
			if (done) return;
		}
	} finally {
		reader.releaseLock();
	}
}
mock.module("../discard-body-cancel", () => ({
	drainBody,
	cancelDiscardedResponseBody(response: Response | null | undefined): void {
		const body = response?.body;
		if (!body || body.locked) return;
		void drainBody(body).catch(() => {});
	},
}));

const { proxyWithAccount } = await import("../proxy-operations");

type Block = Record<string, unknown>;
type Message = { role: string; content: string | Block[] };
type Body = { thinking?: unknown; messages: Message[] } & Record<
	string,
	unknown
>;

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
			markAccountRateLimited: mock(() => Promise.resolve(1)),
			saveRequest: mock(() => Promise.resolve()),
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
			buildUrl: () => "https://api.anthropic.com/v1/messages",
			prepareHeaders: () => new Headers(),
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

function jsonResponse(body: object, status: number): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json" },
	});
}

function claudeError(message: string): Response {
	return jsonResponse(
		{ type: "error", error: { type: "invalid_request_error", message } },
		400,
	);
}

function success(): Response {
	return jsonResponse(
		{
			id: "msg_1",
			type: "message",
			role: "assistant",
			content: [{ type: "text", text: "hi" }],
			model: "claude-opus-5-5",
			stop_reason: "end_turn",
			usage: { input_tokens: 1, output_tokens: 1 },
		},
		200,
	);
}

const isThinking = (b: Block) => b.type === "thinking";
const hasSignature = (b: Block) =>
	typeof b.signature === "string" && b.signature.trim() !== "";
const blocks = (m: Message): Block[] =>
	Array.isArray(m.content) ? m.content : [];

/**
 * Answers as Claude's validator would for the cases these tests build:
 * any thinking block without a valid signature is a 400; a trailing
 * assistant tool_use without leading thinking while thinking is on is a 400.
 */
function claudeLike(body: Body): Response {
	for (const [i, m] of body.messages.entries()) {
		if (m.role !== "assistant") continue;
		for (const [j, b] of blocks(m).entries()) {
			if (isThinking(b) && !hasSignature(b)) {
				return claudeError(
					`messages.${i}.content.${j}: Invalid \`signature\` in \`thinking\` block`,
				);
			}
		}
	}
	const lastAssistant = body.messages.findLast((m) => m.role === "assistant");
	const thinkingOn =
		typeof body.thinking === "object" &&
		body.thinking !== null &&
		(body.thinking as { type?: string }).type !== "disabled";
	if (
		thinkingOn &&
		lastAssistant &&
		blocks(lastAssistant).some((b) => b.type === "tool_use") &&
		!isThinking(blocks(lastAssistant)[0] ?? {})
	) {
		return claudeError(
			"Expected `thinking` or `redacted_thinking`, but found `tool_use`. When `thinking` is enabled, a final `assistant` message must start with a thinking block",
		);
	}
	return success();
}

async function run(
	requestBody: Body,
	respond: (body: Body) => Response,
	ctx = makeProxyContext(),
	account = makeAccount(),
): Promise<{ sentTexts: string[]; statuses: number[] }> {
	const sentTexts: string[] = [];
	const statuses: number[] = [];
	globalThis.fetch = mock(async (input: RequestInfo | URL) => {
		const req = input instanceof Request ? input : new Request(String(input));
		const text = await req.text();
		sentTexts.push(text);
		const response = respond(JSON.parse(text) as Body);
		statuses.push(response.status);
		return response;
	}) as unknown as typeof fetch;

	const encoded = new TextEncoder().encode(JSON.stringify(requestBody));
	const bodyBuffer = encoded.buffer.slice(
		encoded.byteOffset,
		encoded.byteOffset + encoded.byteLength,
	) as ArrayBuffer;
	const req = new Request("https://proxy.local/v1/messages", {
		method: "POST",
		body: bodyBuffer,
		headers: { "content-type": "application/json" },
	});
	try {
		await proxyWithAccount(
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
			false,
			undefined,
			new RoutingAttemptLedger(),
		);
	} catch (e) {
		// Success reaches forwardToClient, which needs a UsageCollector that
		// unit tests do not wire; the upstream exchange is what is asserted.
		const msg = e instanceof Error ? e.message : String(e);
		if (!msg.includes("UsageCollector not initialized")) throw e;
	}
	return { sentTexts, statuses };
}

// A Neon (agy adapter) turn followed by /model to a Claude model: Claude Code
// replays the adapter's thinking block with an empty signature.
function afterNeonTurn(): Body {
	return {
		model: "claude-opus-5-5",
		max_tokens: 1000,
		thinking: { type: "adaptive" },
		messages: [
			{ role: "user", content: "add subtract to calc.py" },
			{
				role: "assistant",
				content: [
					{
						type: "thinking",
						thinking: "Reading calc.py first.",
						signature: "",
					},
					{ type: "text", text: "Added subtract and a test." },
				],
			},
			{ role: "user", content: "now explain the change" },
		],
	};
}

describe("proxyWithAccount unsigned thinking", () => {
	let originalFetch: typeof globalThis.fetch;

	beforeEach(() => {
		originalFetch = globalThis.fetch;
	});

	afterEach(() => {
		globalThis.fetch = originalFetch;
	});

	it("removes unsigned thinking before the first send to a Claude account", async () => {
		const { sentTexts, statuses } = await run(afterNeonTurn(), claudeLike);

		expect(statuses).toEqual([200]);
		const sent = JSON.parse(sentTexts[0]) as Body;
		expect(sent.thinking).toEqual({ type: "adaptive" });
		expect(sent.messages[1]).toEqual({
			role: "assistant",
			content: [{ type: "text", text: "Added subtract and a test." }],
		});
	});

	it("forwards a body whose thinking is all signed byte for byte", async () => {
		const body = afterNeonTurn();
		const assistant = body.messages[1].content as Block[];
		assistant[0] = { ...assistant[0], signature: "EqQBCkYIBhgCKkBsigned" };
		const { sentTexts, statuses } = await run(body, claudeLike);

		expect(statuses).toEqual([200]);
		expect(sentTexts[0]).toBe(JSON.stringify(body));
	});

	it("leaves unsigned thinking for a non-Claude provider", async () => {
		const body = afterNeonTurn();
		const { sentTexts } = await run(
			body,
			() => success(),
			makeProxyContext("anthropic-compatible", {
				buildUrl: () => "https://compat.example/v1/messages",
			}),
			makeAccount({
				provider: "anthropic-compatible",
				custom_endpoint: "https://compat.example",
				api_key: "key",
				refresh_token: null,
				access_token: null,
			}),
		);

		expect(sentTexts).toHaveLength(1);
		expect(JSON.parse(sentTexts[0])).toEqual(body);
	});

	it("still recovers a failover in the middle of a tool loop", async () => {
		// The trailing assistant message came from a non-Claude account and ends
		// in a tool_use. Its unsigned thinking stays for the first send, Claude
		// rejects it, and the reactive retry removes all thinking and turns
		// thinking off, as before this change.
		const body: Body = {
			model: "claude-opus-5-5",
			max_tokens: 1000,
			thinking: { type: "enabled", budget_tokens: 2000 },
			messages: [
				{ role: "user", content: "list the files" },
				{
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "I'll run ls." },
						{
							type: "tool_use",
							id: "toolu_1",
							name: "Bash",
							input: { command: "ls" },
						},
					],
				},
				{
					role: "user",
					content: [
						{ type: "tool_result", tool_use_id: "toolu_1", content: "a.py" },
					],
				},
			],
		};
		const { sentTexts, statuses } = await run(body, claudeLike);

		expect(statuses).toEqual([400, 200]);
		const retry = JSON.parse(sentTexts[1]) as Body;
		expect(retry.thinking).toBeUndefined();
		expect(blocks(retry.messages[1]).some(isThinking)).toBe(false);
	});

	it("still recovers the next request of that tool loop", async () => {
		// The loop continues: A2 is Claude's answer from the thinking-off retry
		// and has no thinking. If A1's unsigned thinking were stripped up front,
		// the request would hold no thinking for the after-400 repair to remove
		// and "must start with a thinking block" would reach the client.
		const body: Body = {
			model: "claude-opus-5-5",
			max_tokens: 1000,
			thinking: { type: "enabled", budget_tokens: 2000 },
			messages: [
				{ role: "user", content: "list the files" },
				{
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "I'll run ls." },
						{
							type: "tool_use",
							id: "toolu_1",
							name: "Bash",
							input: { command: "ls" },
						},
					],
				},
				{
					role: "user",
					content: [
						{ type: "tool_result", tool_use_id: "toolu_1", content: "a.py" },
					],
				},
				{
					role: "assistant",
					content: [
						{
							type: "tool_use",
							id: "toolu_2",
							name: "Read",
							input: { file_path: "a.py" },
						},
					],
				},
				{
					role: "user",
					content: [
						{
							type: "tool_result",
							tool_use_id: "toolu_2",
							content: "print(1)",
						},
					],
				},
			],
		};
		const { sentTexts, statuses } = await run(body, claudeLike);

		expect(statuses).toEqual([400, 200]);
		const retry = JSON.parse(sentTexts[1]) as Body;
		expect(retry.thinking).toBeUndefined();
	});
});
