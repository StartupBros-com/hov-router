import { describe, expect, it } from "bun:test";
import { encodeToolUseId } from "../gemini";
import { transformStreamingResponse } from "../stream";

const SIGNATURE = "CpgBAXLI2nx+Q0/ab12Zz9y==";

function sse(chunks: unknown[]): Response {
	const encoder = new TextEncoder();
	const text = [
		...chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`),
		"data: [DONE]\n\n",
	].join("");
	return new Response(
		new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encoder.encode(text));
				controller.close();
			},
		}),
		{ headers: { "content-type": "text/event-stream" } },
	);
}

type Event = { event: string; data: Record<string, unknown> };

async function events(
	response: Response,
	options?: Parameters<typeof transformStreamingResponse>[1],
): Promise<Event[]> {
	const raw = await transformStreamingResponse(response, {
		keepaliveIntervalMs: 0,
		...options,
	}).text();
	return raw
		.split("\n\n")
		.filter((block) => block.trim())
		.map((block) => {
			const lines = block.split("\n");
			const event = lines.find((l) => l.startsWith("event: "))?.slice(7) ?? "";
			const data = lines.find((l) => l.startsWith("data: "))?.slice(6) ?? "{}";
			return { event, data: JSON.parse(data) };
		});
}

function toolStarts(list: Event[]) {
	return list
		.filter(
			(e) =>
				e.event === "content_block_start" &&
				(e.data.content_block as { type: string }).type === "tool_use",
		)
		.map((e) => e.data.content_block as { id: string; name: string });
}

function toolJson(list: Event[]): string[] {
	return list
		.filter(
			(e) =>
				e.event === "content_block_delta" &&
				(e.data.delta as { type: string }).type === "input_json_delta",
		)
		.map((e) => (e.data.delta as { partial_json: string }).partial_json);
}

function messageDelta(list: Event[]) {
	return list.find((e) => e.event === "message_delta")?.data as {
		delta: { stop_reason: string };
		usage: { output_tokens: number };
	};
}

// Recorded shape of a Gemini OpenAI-compatible stream (2026-12-06): each
// tool call arrives whole in one chunk with no `index`, the signature sits in
// extra_content, and the stream finishes with "stop".
function geminiChunk(toolCalls: unknown[], finish: string | null = null) {
	return {
		id: "x",
		model: "gemini-4-neon",
		choices: [
			{
				index: 0,
				delta: { role: "assistant", tool_calls: toolCalls },
				finish_reason: finish,
			},
		],
	};
}

const usageChunk = {
	id: "x",
	model: "gemini-4-neon",
	choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
	usage: { prompt_tokens: 61, completion_tokens: 2, total_tokens: 186 },
};

describe("Gemini index-less streamed tool calls", () => {
	it("emits the call with its signature folded into the id", async () => {
		const list = await events(
			sse([
				geminiChunk([
					{
						id: "call_a",
						type: "function",
						function: { name: "get_time", arguments: '{"tz":"UTC"}' },
						extra_content: { google: { thought_signature: SIGNATURE } },
					},
				]),
				usageChunk,
			]),
		);
		expect(toolStarts(list)).toEqual([
			{
				type: "tool_use",
				id: encodeToolUseId("call_a", SIGNATURE),
				name: "get_time",
				input: {},
			} as unknown as { id: string; name: string },
		]);
		expect(toolJson(list)).toEqual(['{"tz":"UTC"}']);
		expect(messageDelta(list).delta.stop_reason).toBe("tool_use");
	});

	it("keeps two parallel index-less calls in one chunk apart", async () => {
		const list = await events(
			sse([
				geminiChunk([
					{
						id: "call_a",
						type: "function",
						function: { name: "get_time", arguments: '{"tz":"UTC"}' },
						extra_content: { google: { thought_signature: SIGNATURE } },
					},
					{
						id: "call_b",
						type: "function",
						function: { name: "get_time", arguments: '{"tz":"CET"}' },
					},
				]),
				usageChunk,
			]),
		);
		expect(toolStarts(list).map((b) => b.id)).toEqual([
			encodeToolUseId("call_a", SIGNATURE),
			"call_b",
		]);
		expect(toolJson(list)).toEqual(['{"tz":"UTC"}', '{"tz":"CET"}']);
	});

	it("moves a new id reusing an occupied index to a free slot", async () => {
		// qwen-code StreamingToolCallParser collision rule: a different id at a
		// slot already holding a call takes the next free slot, and id-less
		// continuation chunks at that provider index follow it.
		const list = await events(
			sse([
				geminiChunk([
					{
						index: 0,
						id: "call_a",
						function: { name: "f", arguments: '{"a":1}' },
					},
				]),
				geminiChunk([
					{
						index: 0,
						id: "call_b",
						function: { name: "g", arguments: '{"b":' },
					},
				]),
				geminiChunk([{ index: 0, function: { arguments: "2}" } }]),
			]),
		);
		expect(toolStarts(list).map((b) => [b.id, b.name])).toEqual([
			["call_a", "f"],
			["call_b", "g"],
		]);
		expect(toolJson(list)).toEqual(['{"a":1}', '{"b":2}']);
	});

	it("still assembles indexed, id-less continuation chunks (Qwen)", async () => {
		const list = await events(
			sse([
				geminiChunk([
					{
						index: 0,
						id: "call_q",
						function: { name: "read", arguments: '{"path":"src' },
					},
				]),
				geminiChunk([{ index: 0, function: { arguments: '/index.ts"}' } }]),
				geminiChunk([
					{
						index: 1,
						id: "call_r",
						function: { name: "read", arguments: "{}" },
					},
				]),
			]),
		);
		expect(toolStarts(list).map((b) => b.id)).toEqual(["call_q", "call_r"]);
		expect(toolJson(list)).toEqual(['{"path":"src/index.ts"}', "{}"]);
	});
});

describe("Gemini stream usage", () => {
	const textStream = () =>
		sse([
			{
				id: "x",
				model: "gemini-4-neon",
				choices: [{ index: 0, delta: { content: "ok" }, finish_reason: null }],
			},
			usageChunk,
		]);

	it("reports completion_tokens by default", async () => {
		expect(messageDelta(await events(textStream())).usage.output_tokens).toBe(
			2,
		);
	});

	it("counts hidden thinking tokens from total_tokens when asked", async () => {
		expect(
			messageDelta(await events(textStream(), { outputTokensFromTotal: true }))
				.usage.output_tokens,
		).toBe(125);
	});
});
