import { describe, expect, it } from "bun:test";
import {
	isUnsignedThinkingBlock,
	stripUnsignedThinking,
} from "../unsigned-thinking";

const signed = (text: string) => ({
	type: "thinking",
	thinking: text,
	signature: "EqQBCkYIBhgCKkBsigned",
});
const unsigned = (text: string, signature?: unknown) =>
	signature === undefined
		? { type: "thinking", thinking: text }
		: { type: "thinking", thinking: text, signature };
const text = (t: string) => ({ type: "text", text: t });
const toolUse = (id: string) => ({
	type: "tool_use",
	id,
	name: "Bash",
	input: { command: "ls" },
});
const toolResult = (id: string) => ({
	type: "tool_result",
	tool_use_id: id,
	content: "ok",
});

describe("isUnsignedThinkingBlock", () => {
	it("treats a missing, empty, blank or non-string signature as unsigned", () => {
		expect(isUnsignedThinkingBlock(unsigned("a"))).toBe(true);
		expect(isUnsignedThinkingBlock(unsigned("a", ""))).toBe(true);
		expect(isUnsignedThinkingBlock(unsigned("a", "  "))).toBe(true);
		expect(isUnsignedThinkingBlock(unsigned("a", null))).toBe(true);
		expect(isUnsignedThinkingBlock(unsigned("a", 7))).toBe(true);
	});

	it("leaves signed thinking, redacted thinking and other blocks alone", () => {
		expect(isUnsignedThinkingBlock(signed("a"))).toBe(false);
		expect(
			isUnsignedThinkingBlock({ type: "redacted_thinking", data: "" }),
		).toBe(false);
		expect(isUnsignedThinkingBlock(text("a"))).toBe(false);
		expect(isUnsignedThinkingBlock(null)).toBe(false);
		expect(isUnsignedThinkingBlock("thinking")).toBe(false);
	});
});

describe("stripUnsignedThinking", () => {
	it("removes unsigned thinking from earlier turns and keeps everything else", () => {
		const body = {
			model: "claude-opus-5-5",
			thinking: { type: "adaptive" },
			messages: [
				{ role: "user", content: "add subtract" },
				{
					role: "assistant",
					content: [unsigned("planning the edit", ""), text("Added subtract.")],
				},
				{ role: "user", content: "now test it" },
				{
					role: "assistant",
					content: [signed("checking"), text("Tests pass.")],
				},
				{ role: "user", content: "thanks" },
			],
		};
		const result = stripUnsignedThinking(body);

		expect(result.strippedCount).toBe(1);
		expect(result.body.thinking).toEqual({ type: "adaptive" });
		expect(result.body.messages).toEqual([
			{ role: "user", content: "add subtract" },
			{ role: "assistant", content: [text("Added subtract.")] },
			{ role: "user", content: "now test it" },
			{ role: "assistant", content: [signed("checking"), text("Tests pass.")] },
			{ role: "user", content: "thanks" },
		]);
	});

	it("strips the last assistant message when it holds no tool_use (a finished turn)", () => {
		const body = {
			messages: [
				{ role: "user", content: "hi" },
				{ role: "assistant", content: [unsigned("thought"), text("Hello.")] },
				{ role: "user", content: "next" },
			],
		};
		const result = stripUnsignedThinking(body);

		expect(result.strippedCount).toBe(1);
		expect(result.body.messages[1]).toEqual({
			role: "assistant",
			content: [text("Hello.")],
		});
	});

	it("keeps unsigned thinking in the open tool loop", () => {
		// A failover in the middle of a tool loop. Removing this block would
		// leave a trailing tool_use with no thinking, which Claude rejects with
		// "must start with a thinking block"; the reactive retry repairs the
		// request only when it still finds thinking to remove.
		const body = {
			thinking: { type: "enabled", budget_tokens: 2000 },
			messages: [
				{ role: "user", content: "hi" },
				{ role: "assistant", content: [unsigned("older"), text("Hello.")] },
				{ role: "user", content: "list files" },
				{ role: "assistant", content: [unsigned("run ls", ""), toolUse("t1")] },
				{ role: "user", content: [toolResult("t1")] },
			],
		};
		const result = stripUnsignedThinking(body);

		expect(result.strippedCount).toBe(1);
		expect(result.body.messages[1]).toEqual({
			role: "assistant",
			content: [text("Hello.")],
		});
		expect(result.body.messages[3]).toBe(body.messages[3]);
	});

	it("keeps every assistant message of the open tool loop, not only the last", () => {
		// The request after a failover's thinking-off retry: A2 is Claude's
		// answer without thinking. Stripping A1 would leave no thinking at all,
		// so the after-400 repair could not fire on "must start with a thinking
		// block". The tool_result message carrying appended text and the system
		// entry do not end the turn.
		const body = {
			thinking: { type: "enabled", budget_tokens: 2000 },
			messages: [
				{ role: "user", content: "list files" },
				{ role: "assistant", content: [unsigned("run ls", ""), toolUse("t1")] },
				{ role: "user", content: [toolResult("t1"), text("<reminder/>")] },
				{ role: "system", content: "note" },
				{ role: "assistant", content: [toolUse("t2")] },
				{ role: "user", content: [toolResult("t2")] },
			],
		};
		const result = stripUnsignedThinking(body);

		expect(result.strippedCount).toBe(0);
		expect(result.body).toBe(body);
	});

	it("strips the loop's unsigned thinking once a new prompt closes the turn", () => {
		const body = {
			thinking: { type: "adaptive" },
			messages: [
				{ role: "user", content: "list files" },
				{ role: "assistant", content: [unsigned("run ls", ""), toolUse("t1")] },
				{ role: "user", content: [toolResult("t1")] },
				{ role: "assistant", content: [text("a.py")] },
				{ role: "user", content: [text("now open it")] },
			],
		};
		const result = stripUnsignedThinking(body);

		expect(result.strippedCount).toBe(1);
		expect(result.body.messages[1]).toEqual({
			role: "assistant",
			content: [toolUse("t1")],
		});
	});

	it("drops an assistant message left empty and merges the user turns around it", () => {
		const body = {
			messages: [
				{ role: "user", content: [text("first")] },
				{ role: "assistant", content: [unsigned("only thought"), text("")] },
				{ role: "user", content: [text("second")] },
				{ role: "assistant", content: [text("answer")] },
			],
		};
		const result = stripUnsignedThinking(body);

		expect(result.strippedCount).toBe(1);
		expect(result.body.messages).toEqual([
			{ role: "user", content: [text("first"), text("second")] },
			{ role: "assistant", content: [text("answer")] },
		]);
	});

	it("returns the same body object when nothing is unsigned", () => {
		const body = {
			messages: [
				{ role: "user", content: "hi" },
				{ role: "assistant", content: [signed("ok"), text("Hello.")] },
				{ role: "user", content: "next" },
			],
		};
		const result = stripUnsignedThinking(body);

		expect(result.strippedCount).toBe(0);
		expect(result.body).toBe(body);
	});

	it("never mutates the input", () => {
		const body = {
			messages: [
				{ role: "user", content: "hi" },
				{ role: "assistant", content: [unsigned("thought"), text("Hello.")] },
				{ role: "user", content: "next" },
			],
		};
		const before = JSON.stringify(body);
		stripUnsignedThinking(body);
		expect(JSON.stringify(body)).toBe(before);
	});

	it("leaves user messages and non-message bodies untouched", () => {
		const userOnly = {
			messages: [{ role: "user", content: [unsigned("pasted"), text("hi")] }],
		};
		expect(stripUnsignedThinking(userOnly).body).toBe(userOnly);
		expect(stripUnsignedThinking({ model: "x" }).strippedCount).toBe(0);
		expect(stripUnsignedThinking(null).body).toBeNull();
	});
});
