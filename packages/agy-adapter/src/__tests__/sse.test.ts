import { describe, expect, test } from "bun:test";
import { BlockStream } from "../sse";

const dec = new TextDecoder();
// biome-ignore lint/suspicious/noExplicitAny: parsed SSE payloads.
type J = Record<string, any>;

function record() {
	const frames: J[] = [];
	const bs = new BlockStream((b) => {
		const raw = dec.decode(b);
		frames.push(JSON.parse(/^data: (.*)$/m.exec(raw)?.[1] ?? "{}"));
	});
	/** Each block as [type, the text or thinking it carried]. */
	const blocks = () => {
		const out: Array<[string, string]> = [];
		for (const f of frames) {
			if (f.type === "content_block_start") {
				expect(f.index).toBe(out.length);
				out.push([f.content_block.type, ""]);
			}
			if (f.type === "content_block_delta") {
				expect(f.index).toBe(out.length - 1);
				const d = f.delta;
				out[out.length - 1][1] += d.text ?? d.thinking ?? "";
			}
		}
		return out;
	};
	return { frames, bs, blocks };
}

describe("BlockStream", () => {
	test("thinking and text each get their own block, in order", () => {
		const { bs, blocks, frames } = record();
		bs.thinking("Let me read the file.");
		bs.line("› Read calc.py\n");
		bs.thinking("Now the test.");
		bs.prose("Done.");
		bs.close();
		expect(blocks()).toEqual([
			["thinking", "Let me read the file."],
			["text", "› Read calc.py\n"],
			["thinking", "Now the test."],
			["text", "Done."],
		]);
		// a thinking block carries a signature_delta before it stops, as Anthropic's own streams do
		const sig = frames.filter((f) => f.delta?.type === "signature_delta");
		expect(sig.map((f) => f.index)).toEqual([0, 2]);
		const stops = frames.filter((f) => f.type === "content_block_stop");
		expect(stops.map((f) => f.index)).toEqual([0, 1, 2, 3]);
	});

	test("status lines and prose are kept apart by a blank line", () => {
		const { bs, blocks } = record();
		bs.prose("Reading it now");
		bs.line("› Read calc.py\n");
		bs.line("› Ran `pytest`\n");
		bs.prose("All pass.");
		bs.close();
		expect(blocks()).toEqual([
			["text", "Reading it now\n\n› Read calc.py\n› Ran `pytest`\n\nAll pass."],
		]);
	});

	test("prose that already ends a paragraph gets no extra blank line", () => {
		const { bs, blocks } = record();
		bs.prose("First part.\n\n");
		bs.line("› Read a.ts\n");
		bs.close();
		expect(blocks()).toEqual([["text", "First part.\n\n› Read a.ts\n"]]);
	});

	test("a block that opens with a status line or prose starts with no leading newlines", () => {
		const { bs, blocks } = record();
		bs.thinking("x");
		bs.prose("\n\nAnswer.");
		bs.close();
		expect(blocks()).toEqual([
			["thinking", "x"],
			["text", "Answer."],
		]);
	});

	test("empty chunks open no block", () => {
		const { bs, blocks } = record();
		bs.thinking("");
		bs.prose("");
		bs.prose("Hi");
		bs.close();
		expect(blocks()).toEqual([["text", "Hi"]]);
	});

	test("a stream with no output still carries one empty text block", () => {
		const { bs, blocks } = record();
		bs.close();
		expect(blocks()).toEqual([["text", ""]]);
	});

	test("close is idempotent; textChars counts text only, chars counts thinking too", () => {
		const { bs, frames } = record();
		bs.thinking("abcd");
		bs.prose("hello");
		bs.close();
		bs.close();
		expect(frames.filter((f) => f.type === "content_block_stop").length).toBe(
			2,
		);
		expect(bs.textChars).toBe(5);
		expect(bs.chars).toBe(9);
	});
});
