const OUTPUT_CAP_TOO_LARGE =
	/max_(?:completion_|output_)?tokens\b[^.:]{0,40}is too large/i;
const SCHEMA_ERROR =
	/invalid (?:schema|tool|function)|invalid_function_parameters/i;
const OVERFLOW =
	/^(?:[\w.]*(?:error|exception): )*prompt is too long|maximum (?:context|prompt) length (?:is|of) \d|maximum context length exceeded|exceed(?:s|ed)? (?:the |this )?(?:model's )?(?:maximum )?context (?:length|window)|context_length_exceeded|ContextWindowExceeded|input_too_large|input token count\b[^.:]{0,20} exceeds the maximum|exceeds the available context size|reduce the length of (?:the|your) (?:messages|prompt|input)/i;
const LIMIT = /maximum (?:context|prompt) length (?:is|of) (\d[\d,]{0,11})/i;
const INPUT_COUNT =
	/\b(\d[\d,]{0,11}) (?:input tokens|(?:tokens )?in the messages)|messages resulted in (\d[\d,]{0,11})/i;
const OUTPUT_COUNT =
	/\b(\d[\d,]{0,11}) (?:output tokens|(?:tokens )?in the completion)/i;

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
	const output = tokenCount(message.match(OUTPUT_COUNT)) ?? 0;
	// An input that fits can still leave too little room for the answer. It is
	// the part to shrink only if it fills most of the window and the answer
	// does not; otherwise the client would compact again and again.
	if (limit !== undefined && input !== undefined && input <= limit) {
		if (input < limit / 2 || output > limit / 2) return false;
	}
	if (code === "context_length_exceeded") return true;
	return !SCHEMA_ERROR.test(message) && OVERFLOW.test(message);
}
