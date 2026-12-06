import { describe, expect, it } from "bun:test";
import { encodeToolUseId } from "@hov-router/openai-formats";
import { withoutForeignToolUseIdSignatures } from "./tool-use-id-signatures";

const GEMINI =
	"https://generativelanguage.googleapis.com/v1beta/openai/chat/completions";
const BEDROCK =
	"https://bedrock-runtime.us-east-1.amazonaws.com/model/x/converse-stream";
// About the size of a real Gemini 4 signature (812 characters on 2026-12-06).
const signed = encodeToolUseId("call_a", "s".repeat(812));

function request(body: unknown) {
	const text = JSON.stringify(body);
	return new Request("http://127.0.0.1/v1/messages", {
		method: "POST",
		headers: {
			"content-type": "application/json",
			"content-length": String(text.length),
		},
		body: text,
	});
}

const history = {
	model: "claude-opus-5-5",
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
};

describe("withoutForeignToolUseIdSignatures", () => {
	it("hands a non-Gemini upstream the provider's own short ids", async () => {
		expect(signed.length).toBeGreaterThan(1000);
		const original = request(history);
		const out = await withoutForeignToolUseIdSignatures(original, BEDROCK);
		expect(out).not.toBe(original);
		const body = (await out.json()) as typeof history;
		const use = body.messages[1].content as unknown as Array<{ id: string }>;
		const result = body.messages[2].content as unknown as Array<{
			tool_use_id: string;
		}>;
		expect(use[0].id).toBe("call_a");
		expect(result[0].tool_use_id).toBe("call_a");
		expect(out.headers.get("content-type")).toBe("application/json");
		expect(out.headers.get("content-length")).toBeNull();
		// The caller's request is not consumed.
		expect((await original.json()) as unknown).toEqual(history);
	});

	it("leaves the request untouched for Gemini, which needs the signatures", async () => {
		const original = request(history);
		expect(await withoutForeignToolUseIdSignatures(original, GEMINI)).toBe(
			original,
		);
	});

	it("returns the same request when no id is signed", async () => {
		const original = request({
			model: "claude-opus-5-5",
			messages: [{ role: "user", content: `text with ${signed}` }],
		});
		expect(await withoutForeignToolUseIdSignatures(original, BEDROCK)).toBe(
			original,
		);
		const empty = new Request("http://127.0.0.1/v1/models");
		expect(await withoutForeignToolUseIdSignatures(empty, BEDROCK)).toBe(empty);
	});
});
