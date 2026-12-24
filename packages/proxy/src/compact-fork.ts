import {
	distillClaudeCodeForkRequest,
	getPricingCatalogSnapshotSync,
} from "@hov-router/core";
import {
	estimateAnthropicAdmissionTokens,
	positiveSafeCapacity,
} from "@hov-router/providers";

/** Budget the destination, not the parent picker. Physical fallback admission still runs independently. */
export function prepareCompactFork(
	body: Record<string, unknown>,
	model: string,
	limits = getPricingCatalogSnapshotSync().data.anthropic?.models?.[model]
		?.limit,
): Response | null {
	const context = positiveSafeCapacity(limits?.context) ?? 200_000;
	const outputLimit = positiveSafeCapacity(limits?.output);
	const requested = positiveSafeCapacity(body.max_tokens);
	if (requested && outputLimit && requested > outputLimit)
		body.max_tokens = outputLimit;
	const reserve =
		positiveSafeCapacity(body.max_tokens) ??
		Math.min(16_384, outputLimit ?? Infinity);
	const input = Math.min(
		positiveSafeCapacity(limits?.input) ?? context,
		context - reserve,
	);
	// Admission uses a conservative two UTF-8 bytes per token on the entire
	// serialized request. Count the envelope without the stripped tool catalog.
	const fixed = estimateAnthropicAdmissionTokens({
		...body,
		model,
		tools: undefined,
		tool_choice: undefined,
		thinking: undefined,
		messages: [],
	}).tokens;
	distillClaudeCodeForkRequest(body, "fork_compact", {
		maxMessageBytes: Math.max(0, 2 * (input - fixed)),
	});
	// The final compact prompt is indivisible. Don't silently clip it or send
	// a known overflow if even the prompt and system instructions cannot fit.
	const estimate = estimateAnthropicAdmissionTokens({ ...body, model }).tokens;
	if (estimate <= input) return null;
	return Response.json(
		{
			type: "error",
			error: {
				type: "invalid_request_error",
				code: "context_length_exceeded",
				message: `Compaction needs an estimated ${estimate} input tokens with ${reserve} reserved for output; the input allowance is ${Math.max(0, input)}.`,
			},
		},
		{ status: 400 },
	);
}
