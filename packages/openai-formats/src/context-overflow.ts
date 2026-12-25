const OUTPUT_CAP_TOO_LARGE =
	/max_(?:completion_|output_)?tokens\b[^.:]{0,40}is too large/i;
const SCHEMA_ERROR =
	/invalid (?:schema|tool|function)|invalid_function_parameters/i;
const OVERFLOW =
	/^(?:[\w.]*(?:error|exception): )*prompt is too long|maximum (?:context|prompt) length (?:is|of) [\d,]+|maximum context length exceeded|exceed(?:s|ed)? (?:the |this )?(?:model's )?(?:maximum )?context (?:length|window)|context_length_exceeded|ContextWindowExceeded|input_too_large/i;
const LIMIT = /maximum (?:context|prompt) length (?:is|of) ([\d,]+)/i;
const INPUT_COUNT =
	/([\d,]+) (?:input tokens|(?:tokens )?in the messages)|messages resulted in ([\d,]+)/i;

function tokenCount(match: RegExpMatchArray | null): number | undefined {
	const digits = match?.[1] ?? match?.[2];
	return digits ? Number(digits.replaceAll(",", "")) : undefined;
}

/**
 * Whether an upstream refusal says the input itself is too long, which is what
 * compacting the conversation can fix. An output cap too large for the model,
 * or a schema error that quotes these words, is not.
 */
export function isInputTooLong(message: string, code?: string): boolean {
	if (OUTPUT_CAP_TOO_LARGE.test(message)) return false;
	const limit = tokenCount(message.match(LIMIT));
	const input = tokenCount(message.match(INPUT_COUNT));
	if (limit !== undefined && input !== undefined && input <= limit) {
		return false;
	}
	if (code === "context_length_exceeded") return true;
	return !SCHEMA_ERROR.test(message) && OVERFLOW.test(message);
}
