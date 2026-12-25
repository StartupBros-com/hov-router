import { describe, expect, it } from "bun:test";
import { isInputTooLong } from "../context-overflow";

describe("isInputTooLong", () => {
	it.each([
		"prompt is too long: 213000 tokens > 200000 maximum",
		"BadRequestError: Prompt is too long",
		"[input_too_large] The prompt is too long",
		"litellm.ContextWindowExceededError: too many tokens",
		"This model's maximum context length is 128000 tokens. However, your messages resulted in 130000 tokens.",
		"This model's maximum context length is 8192 tokens. However, you requested 100 output tokens and your prompt contains at least 8193 input tokens.",
		"This model's maximum prompt length is 131072 but the request contains 200000 tokens.",
		"Your input exceeds the context window of this model.",
		"This model's maximum context length is 131072 tokens. However, you requested 140000 tokens (108000 in the messages, 32000 in the completion).",
		"The input token count (1060000) exceeds the maximum number of tokens allowed (1048576).",
		"request (9000 tokens) exceeds the available context size (8192 tokens), try increasing it",
		"Please reduce the length of the messages or completion.",
	])("is true for %s", (message) => {
		expect(isInputTooLong(message)).toBe(true);
	});

	it("is true for the overflow code alone", () => {
		expect(isInputTooLong("Too big", "context_length_exceeded")).toBe(true);
	});

	it("is false when the code is set but the input is small", () => {
		expect(
			isInputTooLong(
				"max_tokens is too large: 32000. Your request has 100 input tokens",
				"context_length_exceeded",
			),
		).toBe(false);
	});

	// Compaction cannot fix any of these.
	it.each([
		"Invalid schema for function 'note': 'prompt is too long' is not valid under any of the given schemas",
		"Invalid schema for function 'note': the maximum context length is 5 characters",
		"tools.0: description mentions that the prompt is too long",
		"max_tokens is too large: 32000. This model's maximum context length is 8192 tokens and your request has 100 input tokens (32000 > 8192 - 100).",
		"'max_tokens' or 'max_completion_tokens' is too large: 32000. This model's maximum context length is 8192 tokens.",
		"This model's maximum context length is 8192 tokens. However, you requested 32000 output tokens and your prompt contains at least 100 input tokens.",
		"This model's maximum context length is 32768 tokens. However, you requested 50000 tokens (18000 in the messages, 32000 in the completion).",
		"The requested output exceeds the maximum number of tokens allowed (8192).",
		"Rate limit reached: too many tokens per minute",
	])("is false for %s", (message) => {
		expect(isInputTooLong(message)).toBe(false);
	});

	it("stays fast on a long run of digits and commas", () => {
		const start = performance.now();
		isInputTooLong("9,".repeat(100_000));
		expect(performance.now() - start).toBeLessThan(1_000);
	});
});
