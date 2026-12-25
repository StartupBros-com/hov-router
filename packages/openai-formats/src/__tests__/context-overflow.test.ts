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
	])("is true for %s", (message) => {
		expect(isInputTooLong(message)).toBe(true);
	});

	it("is true for the overflow code alone", () => {
		expect(isInputTooLong("Too big", "context_length_exceeded")).toBe(true);
	});

	it("is false when the code is set but the input fits", () => {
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
		"Rate limit reached: too many tokens per minute",
	])("is false for %s", (message) => {
		expect(isInputTooLong(message)).toBe(false);
	});
});
