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

type BlockKind = "text" | "thinking";
type TextRole = "line" | "prose";

/**
 * The content blocks of one streamed message. agy's thoughts go in thinking blocks, which Claude Code shows collapsed
 * ("Thought for 2s") as it does on other routes; tool status lines and the answer go in text blocks. A block opens
 * when its kind differs from the open one, which is closed first. A thinking block ends with an empty signature:
 * agy has none to give, and the Router strips unsigned thinking before a Claude account sees it.
 */
export class BlockStream {
	private index = -1;
	private open: BlockKind | null = null;
	private role: TextRole | null = null;
	private tail = "";
	private closed = false;
	/** Characters of text written: what a reader sees as the answer, so 0 means nothing visible was sent. */
	textChars = 0;
	/** Characters of text and thinking written, for the output estimate when agy reports no usage. */
	chars = 0;

	constructor(private readonly write: (b: Uint8Array) => void) {}

	thinking(text: string) {
		if (!text || this.closed) return;
		this.openBlock("thinking");
		this.delta({ type: "thinking_delta", thinking: text });
	}

	/** A status line (a finished tool, a refused permission). It ends with a newline. */
	line(text: string) {
		this.text(text, "line");
	}

	/** The agent's own words. */
	prose(text: string) {
		this.text(text, "prose");
	}

	/** Close the open block. A message that carried nothing still gets one empty text block, as before. */
	close() {
		if (this.closed) return;
		if (this.open === null) this.openBlock("text");
		this.stopBlock();
		this.closed = true;
	}

	private text(text: string, role: TextRole) {
		if (!text || this.closed) return;
		const fresh = this.open !== "text" || this.role === null;
		this.openBlock("text");
		let out = text;
		if (fresh) out = out.replace(/^\n+/, "");
		else if (this.role !== role) {
			// A blank line between prose and status lines, so markdown keeps them apart.
			out = out.replace(/^\n+/, "");
			const ends = this.tail.endsWith("\n\n")
				? 2
				: this.tail.endsWith("\n")
					? 1
					: 0;
			out = "\n".repeat(2 - ends) + out;
		}
		if (!out) return;
		this.role = role;
		this.tail = (this.tail + out).slice(-2);
		this.textChars += out.length;
		this.delta({ type: "text_delta", text: out });
	}

	private delta(delta: Record<string, string>) {
		const n = delta.text?.length ?? delta.thinking?.length ?? 0;
		this.chars += n;
		this.write(
			sse("content_block_delta", {
				type: "content_block_delta",
				index: this.index,
				delta,
			}),
		);
	}

	private openBlock(kind: BlockKind) {
		if (this.open === kind) return;
		this.stopBlock();
		this.index += 1;
		this.open = kind;
		this.role = null;
		this.tail = "";
		this.write(
			sse("content_block_start", {
				type: "content_block_start",
				index: this.index,
				content_block:
					kind === "text"
						? { type: "text", text: "" }
						: { type: "thinking", thinking: "" },
			}),
		);
	}

	private stopBlock() {
		if (this.open === null) return;
		if (this.open === "thinking")
			this.write(
				sse("content_block_delta", {
					type: "content_block_delta",
					index: this.index,
					delta: { type: "signature_delta", signature: "" },
				}),
			);
		this.write(
			sse("content_block_stop", {
				type: "content_block_stop",
				index: this.index,
			}),
		);
		this.open = null;
	}
}

/**
 * Claude Code reads this usage as the size of its own context and compacts its conversation when that nears the
 * model's window, so input_tokens is the size of the request Claude Code sent (inputTokens, estimated by the caller).
 * agy holds the real context in its own session and trims it itself: within single sessions its usage_update fell
 * from 414k-515k tokens 17 times and never passed 515k of 1 048 576 (adapter log, 2026-12-11). Reporting that figure
 * here made Claude Code compact every 10-35 minutes through a Router helper call while its own history held 33k-65k
 * tokens, and a compaction then ran before every max_tokens continuation. agy's own numbers go to the adapter log
 * (prompt-result). Output is agy's figure when it reports one, else estimated from the streamed text and thinking.
 * A local answer passes null and reports no input. The caller closes the content blocks first (BlockStream.close).
 */
export function messageEnd(
	stop: string,
	outputChars: number,
	inputTokens: number | null,
	usage?: { outputTokens: number },
): Uint8Array[] {
	const output_tokens = usage
		? usage.outputTokens
		: Math.max(1, Math.ceil(outputChars / 4));
	return [
		sse("message_delta", {
			type: "message_delta",
			delta: { stop_reason: stop, stop_sequence: null },
			usage:
				inputTokens === null
					? { output_tokens }
					: { input_tokens: inputTokens, output_tokens },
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
			const blocks = new BlockStream((b) => ctl.enqueue(b));
			blocks.prose(text);
			blocks.close();
			for (const e of messageEnd("end_turn", 4, null)) ctl.enqueue(e);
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
