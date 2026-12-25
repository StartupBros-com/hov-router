import type {
	AnthropicResponse,
	AnthropicUsage,
	OutputFunctionCallItem,
	OutputMessageItem,
	ResponsesIncompleteDetails,
	ResponsesResponse,
	ResponsesUsage,
} from "./types";

/** Anthropic counts cache reads and writes outside input_tokens. */
export function toResponsesUsage(usage: AnthropicUsage): ResponsesUsage {
	const cached = usage.cache_read_input_tokens ?? 0;
	const input =
		usage.input_tokens + cached + (usage.cache_creation_input_tokens ?? 0);
	return {
		input_tokens: input,
		input_tokens_details: { cached_tokens: cached },
		output_tokens: usage.output_tokens,
		total_tokens: input + usage.output_tokens,
	};
}

export function toResponsesStatus(
	stopReason: string | null,
):
	| { status: "completed" }
	| { status: "incomplete"; incomplete_details: ResponsesIncompleteDetails } {
	if (stopReason === "max_tokens" || stopReason === "refusal") {
		return {
			status: "incomplete",
			incomplete_details: {
				reason:
					stopReason === "refusal" ? "content_filter" : "max_output_tokens",
			},
		};
	}
	return { status: "completed" };
}

export function translateAnthropicResponseToResponses(
	resp: AnthropicResponse,
	responseId: string,
	model: string,
): ResponsesResponse {
	const output: ResponsesResponse["output"] = [];

	let outputIdx = 0;
	for (const block of resp.content) {
		if (block.type === "text") {
			const msgItem: OutputMessageItem = {
				type: "message",
				id: `${responseId}_msg_${outputIdx}`,
				role: "assistant",
				content: [{ type: "output_text", text: block.text }],
				status: "completed",
			};
			output.push(msgItem);
			outputIdx++;
		} else if (block.type === "tool_use") {
			const fcItem: OutputFunctionCallItem = {
				type: "function_call",
				id: `${responseId}_fc_${outputIdx}`,
				call_id: block.id,
				name: block.name,
				arguments: JSON.stringify(block.input),
				status: "completed",
			};
			output.push(fcItem);
			outputIdx++;
		}
	}

	return {
		id: responseId,
		object: "response",
		created_at: Math.floor(Date.now() / 1000),
		model,
		...toResponsesStatus(resp.stop_reason),
		output,
		usage: toResponsesUsage(resp.usage),
	};
}
