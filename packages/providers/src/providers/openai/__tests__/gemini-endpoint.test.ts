import { describe, expect, it } from "bun:test";
import { encodeToolUseId } from "@hov-router/openai-formats";
import type { Account } from "@hov-router/types";
import { OpenAICompatibleProvider } from "../provider";

const GEMINI = "https://generativelanguage.googleapis.com/v1beta/openai";
const SIGNATURE = "CpgBAXLI2nx+Q0/ab12Zz9y==";

function makeAccount(endpoint: string): Account {
	return {
		id: "00000000-0000-4000-8000-000000000001",
		name: "gemini-test",
		provider: "openai-compatible",
		refresh_token: null,
		access_token: null,
		expires_at: null,
		api_key: "test-api-key",
		custom_endpoint: JSON.stringify({ endpoint }),
		model_mappings: JSON.stringify({ opus: "gemini-4-neon" }),
		rate_limited_until: null,
		rate_limit_status: null,
		rate_limit_reset: null,
		rate_limit_remaining: null,
		created_at: Date.now(),
		last_used: null,
		request_count: 0,
		total_requests: 0,
		session_start: null,
		session_request_count: 0,
		paused: false,
		priority: 0,
		auto_fallback_enabled: false,
		auto_refresh_enabled: false,
	};
}

async function transform(
	endpoint: string,
	extra: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
	const body = {
		model: "claude-opus-5-5",
		max_tokens: 100,
		messages: [{ role: "user", content: "hi" }],
		...extra,
	};
	const out = await new OpenAICompatibleProvider().transformRequestBody(
		new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		}),
		makeAccount(endpoint),
	);
	return (await out.json()) as Record<string, unknown>;
}

const toolLoop = (id: string) => ({
	messages: [
		{ role: "user", content: "time?" },
		{
			role: "assistant",
			content: [{ type: "tool_use", id, name: "get_time", input: {} }],
		},
		{
			role: "user",
			content: [{ type: "tool_result", tool_use_id: id, content: "12:00" }],
		},
	],
});

describe("Gemini OpenAI-compatible endpoint", () => {
	it("builds Google's chat completions URL", () => {
		expect(
			new OpenAICompatibleProvider().buildUrl(
				"/v1/messages",
				"",
				makeAccount(GEMINI),
			),
		).toBe(`${GEMINI}/chat/completions`);
	});

	it("drops the client's query string for Google's endpoint", () => {
		// Claude Code calls /v1/messages?beta=true; Google binds query
		// parameters to request fields and answers 400 for unknown ones.
		expect(
			new OpenAICompatibleProvider().buildUrl(
				"/v1/messages",
				"?beta=true",
				makeAccount(GEMINI),
			),
		).toBe(`${GEMINI}/chat/completions`);
	});

	it("passes Google's error message through from its error array", async () => {
		const upstream = new Response(
			JSON.stringify([
				{
					error: {
						code: 400,
						message: "Function call is missing a thought_signature",
						status: "INVALID_ARGUMENT",
					},
				},
			]),
			{ status: 400, headers: { "content-type": "application/json" } },
		);
		const out = await new OpenAICompatibleProvider().processResponse(
			upstream,
			makeAccount(GEMINI),
		);
		expect(out.status).toBe(400);
		const body = (await out.json()) as {
			type: string;
			error: { message: string };
		};
		expect(body.type).toBe("error");
		expect(body.error.message).toContain("missing a thought_signature");
	});

	it("leaves other endpoints' URLs as they were", () => {
		const provider = new OpenAICompatibleProvider();
		expect(
			provider.buildUrl(
				"/v1/messages",
				"",
				makeAccount("https://a.example/v1"),
			),
		).toBe("https://a.example/v1/chat/completions");
		expect(
			provider.buildUrl("/v1/messages", "", makeAccount("https://a.example")),
		).toBe("https://a.example/v1/chat/completions");
		expect(
			provider.buildUrl(
				"/v1/messages",
				"?beta=true",
				makeAccount("https://a.example/v1"),
			),
		).toBe("https://a.example/v1/chat/completions?beta=true");
	});

	for (const [effort, expected] of [
		["xhigh", "xhigh"],
		["max", "xhigh"],
		["high", "high"],
		["minimal", "low"],
	] as const) {
		it(`sends flat reasoning_effort ${expected} for effort ${effort}`, async () => {
			const body = await transform(GEMINI, {
				output_config: { effort },
			});
			expect(body.reasoning_effort).toBe(expected);
			expect(body).not.toHaveProperty("reasoning");
		});
	}

	it("keeps the nested reasoning object for other endpoints", async () => {
		const body = await transform("https://a.example/v1", {
			output_config: { effort: "max" },
		});
		expect(body.reasoning).toEqual({ effort: "max" });
		expect(body).not.toHaveProperty("reasoning_effort");
	});

	it("replays the thought signature to Gemini only", async () => {
		const id = encodeToolUseId("call_a", SIGNATURE);
		const gemini = await transform(GEMINI, toolLoop(id));
		const other = await transform("https://a.example/v1", toolLoop(id));
		type Msg = { role: string; tool_calls?: Array<Record<string, unknown>> };
		const call = (b: Record<string, unknown>) =>
			(b.messages as Msg[]).find((m) => m.role === "assistant")
				?.tool_calls?.[0];
		expect(call(gemini)).toMatchObject({
			id: "call_a",
			extra_content: { google: { thought_signature: SIGNATURE } },
		});
		expect(call(other)?.id).toBe("call_a");
		expect(call(other)).not.toHaveProperty("extra_content");
	});

	it("counts Gemini's hidden thinking tokens as output", async () => {
		const upstream = new Response(
			JSON.stringify({
				id: "r",
				model: "gemini-4-neon",
				choices: [
					{
						index: 0,
						message: { role: "assistant", content: "ok" },
						finish_reason: "stop",
					},
				],
				usage: { prompt_tokens: 61, completion_tokens: 2, total_tokens: 186 },
			}),
			{ headers: { "content-type": "application/json" } },
		);
		const provider = new OpenAICompatibleProvider();
		const out = (await (
			await provider.processResponse(upstream, makeAccount(GEMINI))
		).json()) as { usage: { output_tokens: number } };
		expect(out.usage.output_tokens).toBe(125);
	});
});

describe("api.openai.com output cap field", () => {
	it("sends max_completion_tokens instead of max_tokens", async () => {
		const body = await transform("https://api.openai.com/v1");
		expect(body.max_completion_tokens).toBe(100);
		expect(body).not.toHaveProperty("max_tokens");
	});

	it.each([
		GEMINI,
		"https://gateway.example.com/v1",
		"https://api.openai.com.example.com/v1",
	])("keeps max_tokens for %s", async (endpoint) => {
		const body = await transform(endpoint);
		expect(body.max_tokens).toBe(100);
		expect(body).not.toHaveProperty("max_completion_tokens");
	});
});
