import { randomBytes } from "node:crypto";

const enc = new TextEncoder();
export const sse = (event: string, data: unknown) =>
	enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
export const msgId = () => `msg_agy_${randomBytes(8).toString("hex")}`;

const usage0 = { input_tokens: 0, output_tokens: 0 };

export function messageStart(id: string, model: string) {
	return sse("message_start", {
		type: "message_start",
		message: {
			id,
			type: "message",
			role: "assistant",
			model,
			content: [],
			stop_reason: null,
			stop_sequence: null,
			usage: usage0,
		},
	});
}

export function textStart() {
	return sse("content_block_start", {
		type: "content_block_start",
		index: 0,
		content_block: { type: "text", text: "" },
	});
}

export function textDelta(text: string) {
	return sse("content_block_delta", {
		type: "content_block_delta",
		index: 0,
		delta: { type: "text_delta", text },
	});
}

/**
 * Claude Code reads this usage as the size of its context and compacts the conversation past the model's window. agy's
 * result totals sum every model call in a turn, so input here is the context agy holds (its last usage_update), and
 * the totals go to the adapter's log. Without agy's numbers, output is estimated from the streamed text.
 */
export function messageEnd(
	stop: string,
	outputChars: number,
	usage?: { outputTokens: number; contextUsed: number | null },
): Uint8Array[] {
	return [
		sse("content_block_stop", { type: "content_block_stop", index: 0 }),
		sse("message_delta", {
			type: "message_delta",
			delta: { stop_reason: stop, stop_sequence: null },
			usage: usage
				? {
						input_tokens: usage.contextUsed ?? 0,
						output_tokens: usage.outputTokens,
					}
				: { output_tokens: Math.max(1, Math.ceil(outputChars / 4)) },
		}),
		sse("message_stop", { type: "message_stop" }),
	];
}

/** A complete local answer (title, compaction summary) with no Antigravity involvement. */
export function localTextResponse(
	model: string,
	text: string,
	stream: boolean,
): Response {
	const id = msgId();
	if (!stream) {
		return Response.json({
			id,
			type: "message",
			role: "assistant",
			model,
			content: [{ type: "text", text }],
			stop_reason: "end_turn",
			stop_sequence: null,
			usage: { input_tokens: 0, output_tokens: 1 },
		});
	}
	const body = new ReadableStream({
		start(ctl) {
			ctl.enqueue(messageStart(id, model));
			ctl.enqueue(textStart());
			ctl.enqueue(textDelta(text));
			for (const e of messageEnd("end_turn", 4)) ctl.enqueue(e);
			ctl.close();
		},
	});
	return new Response(body, {
		headers: {
			"content-type": "text/event-stream",
			"cache-control": "no-cache",
		},
	});
}
