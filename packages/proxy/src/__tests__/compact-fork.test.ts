import { describe, expect, it } from "bun:test";
import { estimateAnthropicAdmissionTokens } from "@hov-router/providers";
import { prepareCompactFork } from "../compact-fork";

const final = {
	role: "user",
	content: "Your task is to create a detailed summary. Preserve MARKER.",
};
function input() {
	return {
		model: "original",
		max_tokens: 8192,
		system: "s".repeat(6000),
		tools: [{ name: "Read" }],
		messages: [
			{ role: "user", content: "Opening goal" },
			{ role: "assistant", content: "界".repeat(12_000) },
			{ role: "user", content: "Latest correction" },
			{ role: "assistant", content: "Acknowledged" },
			final,
		],
	};
}
describe("compact fork admission", () => {
	it("reserves system and requested output, and keeps more history on larger destinations", () => {
		const small = input(),
			large = input();
		expect(
			prepareCompactFork(small, "destination", { context: 30_000 }),
		).toBeNull();
		expect(
			estimateAnthropicAdmissionTokens(small).tokens + 8192,
		).toBeLessThanOrEqual(30_000);
		expect(small.max_tokens).toBe(8192);
		expect(small.messages.at(-1)).toEqual(final);
		expect(JSON.stringify(small.messages)).toContain("Latest correction");
		expect(
			prepareCompactFork(large, "destination", { context: 100_000 }),
		).toBeNull();
		expect(large.messages).toEqual(input().messages);
	});
	it("observes a smaller declared input window and clamps excessive requested output to the published ceiling", () => {
		const body = input();
		expect(
			prepareCompactFork(body, "destination", {
				context: 100_000,
				input: 12_000,
				output: 4000,
			}),
		).toBeNull();
		expect(estimateAnthropicAdmissionTokens(body).tokens).toBeLessThanOrEqual(
			12_000,
		);
		expect(body.max_tokens).toBe(4000);
	});
	it("drops the oldest large turn only when system and output compete for the same window", () => {
		const tight = input();
		const withoutSystem = { ...input(), system: "" };
		const lessOutput = { ...input(), max_tokens: 4096 };
		for (const body of [tight, withoutSystem, lessOutput]) {
			expect(
				prepareCompactFork(body, "destination", { context: 28_000 }),
			).toBeNull();
		}
		expect(JSON.stringify(tight.messages)).not.toContain("界");
		expect(JSON.stringify(tight.messages)).toContain("Latest correction");
		expect(withoutSystem.messages).toEqual(input().messages);
		expect(lessOutput.messages).toEqual(input().messages);
	});
	it("refuses an impossible final prompt rather than silently cutting it or dispatching a known overflow", async () => {
		const body = input();
		body.messages = [{ role: "user", content: "x".repeat(30_000) }];
		const response = prepareCompactFork(body, "destination", {
			context: 16_000,
		});
		expect(response?.status).toBe(400);
		if (!response) throw new Error("expected an overflow response");
		expect((await response.json()).error.code).toBe("context_length_exceeded");
		expect(body.messages[0].content.length).toBe(30_000);
	});
});
