/**
 * A conversation that switches from a Gemini route to Codex carries tool_use
 * ids with a Gemini thought signature folded in (see openai-formats
 * gemini.ts). Codex gets the provider's own call id back, never the
 * signature, and each call still pairs with its output.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { encodeToolUseId } from "@hov-router/openai-formats";
import { resetOrchestrationElectionForTest } from "./orchestration-election";
import { CodexProvider } from "./provider";

afterEach(() => resetOrchestrationElectionForTest());

const SIGNATURE = "CpgBAXLI2nx+Q0/ab12Zz9y==".repeat(20);

async function transform(
	body: unknown,
): Promise<{ input: Array<Record<string, unknown>> }> {
	const out = await new CodexProvider().transformRequestBody(
		new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		}),
		undefined,
	);
	return (await out.json()) as { input: Array<Record<string, unknown>> };
}

describe("Codex transform, Gemini-signed tool_use ids", () => {
	test("sends the provider call id without the signature, paired with its output", async () => {
		const id = encodeToolUseId("call_a", SIGNATURE);
		const body = await transform({
			model: "claude-opus-4-8",
			max_tokens: 10,
			messages: [
				{ role: "user", content: "time?" },
				{
					role: "assistant",
					content: [{ type: "tool_use", id, name: "Bash", input: {} }],
				},
				{
					role: "user",
					content: [{ type: "tool_result", tool_use_id: id, content: "12:00" }],
				},
			],
		});
		const call = body.input.find((it) => it.type === "function_call");
		const output = body.input.find((it) => it.type === "function_call_output");
		expect(call?.call_id).toBe("call_a");
		expect(output?.call_id).toBe("call_a");
	});

	test("leaves ordinary ids unchanged", async () => {
		const body = await transform({
			model: "claude-opus-4-8",
			max_tokens: 10,
			messages: [
				{ role: "user", content: "time?" },
				{
					role: "assistant",
					content: [
						{ type: "tool_use", id: "toolu_01AbC", name: "Bash", input: {} },
					],
				},
				{
					role: "user",
					content: [
						{ type: "tool_result", tool_use_id: "toolu_01AbC", content: "ok" },
					],
				},
			],
		});
		expect(
			body.input
				.filter((it) => typeof it.call_id === "string")
				.map((it) => it.call_id),
		).toEqual(["toolu_01AbC", "toolu_01AbC"]);
	});
});
