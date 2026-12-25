import { describe, expect, it } from "bun:test";
import {
	convertAnthropicRequestToOpenAI,
	convertOpenAIResponseToAnthropic,
} from "../converters";
import {
	decodeToolUseId,
	encodeToolUseId,
	GEMINI_SKIP_THOUGHT_SIGNATURE,
	isGeminiOpenAIEndpoint,
	readThoughtSignature,
	stripToolUseIdSignatures,
} from "../gemini";
import type { AnthropicRequest, OpenAIResponse } from "../types";

// A realistic signature: standard base64 with `+`, `/` and padding, which the
// Anthropic tool_use id pattern would reject if copied in as-is.
const SIGNATURE = "CpgBAXLI2nx+Q0/ab12Zz9y==";
const ANTHROPIC_ID = /^[A-Za-z0-9_-]+$/;

describe("tool_use id signature encoding", () => {
	it("round-trips a signature through an Anthropic-valid id", () => {
		const encoded = encodeToolUseId("call_17494851056512885132", SIGNATURE);
		expect(encoded).toMatch(ANTHROPIC_ID);
		expect(encoded.startsWith("call_17494851056512885132")).toBe(true);
		expect(decodeToolUseId(encoded)).toEqual({
			id: "call_17494851056512885132",
			thoughtSignature: SIGNATURE,
		});
	});

	it("leaves an id without a signature unchanged", () => {
		expect(encodeToolUseId("call_1", undefined)).toBe("call_1");
		expect(encodeToolUseId("call_1", "")).toBe("call_1");
		expect(decodeToolUseId("toolu_01AbC")).toEqual({ id: "toolu_01AbC" });
	});

	it("passes a non-string id through instead of throwing", () => {
		expect(decodeToolUseId(undefined as unknown as string)).toEqual({
			id: undefined as unknown as string,
		});
	});

	it("treats a marker with an undecodable payload as a plain id", () => {
		expect(decodeToolUseId("call_1__hrts__")).toEqual({ id: "call_1__hrts__" });
		expect(decodeToolUseId("call_1__hrts__a")).toEqual({
			id: "call_1__hrts__a",
		});
	});
});

describe("readThoughtSignature", () => {
	it("reads Google's nested extra_content field", () => {
		expect(
			readThoughtSignature({
				id: "c",
				extra_content: { google: { thought_signature: SIGNATURE } },
			}),
		).toBe(SIGNATURE);
	});

	it("reads the direct thoughtSignature field", () => {
		expect(readThoughtSignature({ thoughtSignature: SIGNATURE })).toBe(
			SIGNATURE,
		);
	});

	it("accepts both fields when they agree and refuses a conflict", () => {
		expect(
			readThoughtSignature({
				thoughtSignature: SIGNATURE,
				extra_content: { google: { thought_signature: SIGNATURE } },
			}),
		).toBe(SIGNATURE);
		expect(
			readThoughtSignature({
				thoughtSignature: "a",
				extra_content: { google: { thought_signature: "b" } },
			}),
		).toBeUndefined();
	});

	it("ignores non-string and malformed containers", () => {
		expect(readThoughtSignature({ thoughtSignature: 7 })).toBeUndefined();
		expect(
			readThoughtSignature({ extra_content: { google: "x" } }),
		).toBeUndefined();
		expect(readThoughtSignature(null)).toBeUndefined();
	});
});

describe("isGeminiOpenAIEndpoint", () => {
	it("matches Google's Generative Language host only", () => {
		expect(
			isGeminiOpenAIEndpoint(
				"https://generativelanguage.googleapis.com/v1beta/openai",
			),
		).toBe(true);
		expect(isGeminiOpenAIEndpoint("https://api.openai.com/v1")).toBe(false);
		expect(
			isGeminiOpenAIEndpoint(
				"https://proxy.example.com/generativelanguage.googleapis.com",
			),
		).toBe(false);
		expect(isGeminiOpenAIEndpoint("not a url")).toBe(false);
		expect(isGeminiOpenAIEndpoint(undefined)).toBe(false);
	});
});

function toolLoopRequest(ids: string[]): AnthropicRequest {
	return {
		model: "claude-opus-5-5",
		max_tokens: 100,
		messages: [
			{ role: "user", content: "What time is it?" },
			{
				role: "assistant",
				content: ids.map((id) => ({
					type: "tool_use",
					id,
					name: "get_time",
					input: { tz: "UTC" },
				})),
			},
			{
				role: "user",
				content: ids.map((id) => ({
					type: "tool_result",
					tool_use_id: id,
					content: "12:00",
				})),
			},
		],
	} as AnthropicRequest;
}

describe("request conversion with thought signatures", () => {
	const signed = encodeToolUseId("call_a", SIGNATURE);

	it("restores the provider id and sends the signature to Gemini", () => {
		const out = convertAnthropicRequestToOpenAI(
			toolLoopRequest([signed]),
			undefined,
			{ geminiThoughtSignatures: true },
		);
		const assistant = out.messages.find((m) => m.role === "assistant");
		expect(assistant?.tool_calls?.[0]).toEqual({
			id: "call_a",
			type: "function",
			function: { name: "get_time", arguments: '{"tz":"UTC"}' },
			extra_content: { google: { thought_signature: SIGNATURE } },
		});
		const tool = out.messages.find((m) => m.role === "tool");
		expect(tool?.tool_call_id).toBe("call_a");
	});

	it("restores the id but sends no signature to other endpoints", () => {
		const out = convertAnthropicRequestToOpenAI(toolLoopRequest([signed]));
		const assistant = out.messages.find((m) => m.role === "assistant");
		expect(assistant?.tool_calls?.[0]?.id).toBe("call_a");
		expect(assistant?.tool_calls?.[0]).not.toHaveProperty("extra_content");
		expect(out.messages.find((m) => m.role === "tool")?.tool_call_id).toBe(
			"call_a",
		);
	});

	it("puts the placeholder on the first call of an unsigned message", () => {
		const out = convertAnthropicRequestToOpenAI(
			toolLoopRequest(["toolu_1", "toolu_2"]),
			undefined,
			{ geminiThoughtSignatures: true },
		);
		const calls = out.messages.find((m) => m.role === "assistant")?.tool_calls;
		expect(calls?.[0]?.extra_content).toEqual({
			google: { thought_signature: GEMINI_SKIP_THOUGHT_SIGNATURE },
		});
		expect(calls?.[1]).not.toHaveProperty("extra_content");
	});

	it("sends parallel calls back as received: only the signed one carries it", () => {
		const out = convertAnthropicRequestToOpenAI(
			toolLoopRequest([signed, "call_b"]),
			undefined,
			{ geminiThoughtSignatures: true },
		);
		const calls = out.messages.find((m) => m.role === "assistant")?.tool_calls;
		expect(calls?.[0]?.extra_content).toEqual({
			google: { thought_signature: SIGNATURE },
		});
		expect(calls?.[1]?.id).toBe("call_b");
		expect(calls?.[1]).not.toHaveProperty("extra_content");
	});
});

function geminiToolResponse(finish: string): OpenAIResponse {
	return {
		id: "resp_1",
		model: "gemini-4-neon",
		choices: [
			{
				index: 0,
				message: {
					role: "assistant",
					content: null,
					tool_calls: [
						{
							id: "call_a",
							type: "function",
							function: { name: "get_time", arguments: '{"tz":"UTC"}' },
							extra_content: { google: { thought_signature: SIGNATURE } },
						},
					],
				},
				finish_reason: finish,
			},
		],
		usage: { prompt_tokens: 61, completion_tokens: 2, total_tokens: 186 },
	} as unknown as OpenAIResponse;
}

describe("response conversion", () => {
	it("encodes the signature into the tool_use id", () => {
		const out = convertOpenAIResponseToAnthropic(geminiToolResponse("stop"));
		const toolUse = out.content?.find((b) => b.type === "tool_use");
		expect(toolUse?.type === "tool_use" && toolUse.id).toBe(
			encodeToolUseId("call_a", SIGNATURE),
		);
	});

	it("stops with tool_use when tool calls come with finish_reason stop", () => {
		expect(
			convertOpenAIResponseToAnthropic(geminiToolResponse("stop")).stop_reason,
		).toBe("tool_use");
	});

	it("keeps max_tokens when a tool call was cut off by the length limit", () => {
		expect(
			convertOpenAIResponseToAnthropic(geminiToolResponse("length"))
				.stop_reason,
		).toBe("max_tokens");
	});

	it("counts hidden thinking tokens from total_tokens only when asked", () => {
		expect(
			convertOpenAIResponseToAnthropic(geminiToolResponse("stop")).usage
				?.output_tokens,
		).toBe(2);
		expect(
			convertOpenAIResponseToAnthropic(geminiToolResponse("stop"), {
				outputTokensFromTotal: true,
			}).usage?.output_tokens,
		).toBe(125);
	});
});

describe("stripToolUseIdSignatures (non-Gemini upstreams)", () => {
	const signed = encodeToolUseId("call_a", SIGNATURE);

	function body() {
		return {
			model: "claude-opus-5-5",
			messages: [
				{ role: "user", content: "hi" as unknown },
				{
					role: "assistant",
					content: [
						{ type: "text", text: `see ${signed}` },
						{ type: "tool_use", id: signed, name: "Bash", input: {} },
						{ type: "tool_use", id: "toolu_plain", name: "Bash", input: {} },
					] as unknown,
				},
				{
					role: "user",
					content: [
						{ type: "tool_result", tool_use_id: signed, content: "ok" },
						{ type: "tool_result", tool_use_id: "toolu_plain", content: "ok" },
					] as unknown,
				},
			],
		};
	}

	it("puts back the provider id on tool_use and tool_result, nothing else", () => {
		const b = body();
		expect(stripToolUseIdSignatures(b)).toBe(true);
		const blocks = b.messages[1].content as Array<Record<string, unknown>>;
		expect(blocks[0].text).toBe(`see ${signed}`);
		expect(blocks[1].id).toBe("call_a");
		expect(blocks[2].id).toBe("toolu_plain");
		const results = b.messages[2].content as Array<Record<string, unknown>>;
		expect(results[0].tool_use_id).toBe("call_a");
		expect(results[1].tool_use_id).toBe("toolu_plain");
	});

	it("reports no change when no id is signed or the body is malformed", () => {
		const b = body();
		b.messages.splice(1, 2);
		expect(stripToolUseIdSignatures(b)).toBe(false);
		expect(stripToolUseIdSignatures(null)).toBe(false);
		expect(stripToolUseIdSignatures({ messages: "x" })).toBe(false);
		expect(
			stripToolUseIdSignatures({
				messages: [{ role: "user", content: [null, 3, { type: "tool_use" }] }],
			}),
		).toBe(false);
	});
});
