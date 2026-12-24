import { describe, expect, it } from "bun:test";
import { createSseRateLimitSniffer } from "../sse-rate-limit-sniffer";

const encode = (s: string) => new TextEncoder().encode(s);

describe("SseRateLimitSniffer", () => {
	it("detects a complete rate-limit error frame in a single chunk", () => {
		const sniffer = createSseRateLimitSniffer({ provider: "anthropic" });
		const frame = encode(
			'event: error\ndata: {"type":"error","error":{"type":"rate_limit_error","message":"Rate limited"}}\n\n',
		);
		expect(sniffer.feed(frame)).toBe(true);
	});

	it("detects a rate-limit error frame split across multiple chunks", () => {
		const sniffer = createSseRateLimitSniffer({ provider: "anthropic" });

		// Chunk 1: partial event + partial data (the marker is split)
		expect(
			sniffer.feed(
				encode('event: error\ndata: {"type":"error","error":{"type":"rate_lim'),
			),
		).toBe(false);

		// Chunk 2: the rest of the marker
		expect(
			sniffer.feed(encode('it_error","message":"Rate limited"}}\n\n')),
		).toBe(true);
	});

	it("fires once for overloaded_error frames", () => {
		const sniffer = createSseRateLimitSniffer({ provider: "anthropic" });
		const frame = encode(
			'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n',
		);
		expect(sniffer.feed(frame)).toBe(true);
		expect(sniffer.firedReason).toBe("overloaded_error");
	});

	it("ignores api_error frames", () => {
		const sniffer = createSseRateLimitSniffer({ provider: "anthropic" });
		const frame = encode(
			'event: error\ndata: {"type":"error","error":{"type":"api_error","message":"Server error"}}\n\n',
		);
		expect(sniffer.feed(frame)).toBe(false);
		expect(sniffer.firedReason).toBeNull();
	});

	it("rate_limit_error sets firedReason to 'rate_limit_error'", () => {
		const sniffer = createSseRateLimitSniffer({ provider: "anthropic" });
		const frame = encode(
			'event: error\ndata: {"type":"error","error":{"type":"rate_limit_error","message":"Rate limited"}}\n\n',
		);
		expect(sniffer.feed(frame)).toBe(true);
		expect(sniffer.firedReason).toBe("rate_limit_error");
	});

	it("overloaded_error subsequent frame returns false (one-shot)", () => {
		const sniffer = createSseRateLimitSniffer({ provider: "anthropic" });
		// First overloaded frame fires
		expect(
			sniffer.feed(
				encode(
					'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n',
				),
			),
		).toBe(true);

		// Second overloaded frame does NOT fire — one-shot semantics
		expect(
			sniffer.feed(
				encode(
					'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Still overloaded"}}\n\n',
				),
			),
		).toBe(false);
	});

	it("ignores regular content chunks", () => {
		const sniffer = createSseRateLimitSniffer({ provider: "anthropic" });
		const chunks = [
			'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hello"}}\n\n',
			'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":" world"}}\n\n',
			'event: message_stop\ndata: {"type":"message_stop"}\n\n',
		];
		for (const chunk of chunks) {
			expect(sniffer.feed(encode(chunk))).toBe(false);
		}
	});

	it("fires only once even if the buffer still matches on subsequent feeds", () => {
		const sniffer = createSseRateLimitSniffer({ provider: "anthropic" });

		// First rate-limit frame fires
		expect(
			sniffer.feed(
				encode(
					'event: error\ndata: {"type":"error","error":{"type":"rate_limit_error","message":"First"}}\n\n',
				),
			),
		).toBe(true);

		// Second rate-limit frame does NOT fire — one-shot semantics
		expect(
			sniffer.feed(
				encode(
					'event: error\ndata: {"type":"error","error":{"type":"rate_limit_error","message":"Second"}}\n\n',
				),
			),
		).toBe(false);
	});

	it("handles empty chunks gracefully", () => {
		const sniffer = createSseRateLimitSniffer({ provider: "anthropic" });
		expect(sniffer.feed(encode(""))).toBe(false);
		expect(sniffer.feed(new Uint8Array(0))).toBe(false);
	});

	it("does not grow memory unboundedly for long non-matching streams", () => {
		const sniffer = createSseRateLimitSniffer({ provider: "anthropic" });
		// Feed 200KB of content without a rate-limit marker.
		// Each chunk ends with a newline (realistic SSE data lines are newline-terminated)
		// so the subsequent `event: error` chunk is treated as starting on a new line.
		const bigChunk = encode(`${"a".repeat(1023)}\n`);
		for (let i = 0; i < 200; i++) {
			expect(sniffer.feed(bigChunk)).toBe(false);
		}
		// Feed the marker — should still be detected even after the buffer
		// was trimmed many times
		expect(
			sniffer.feed(
				encode(
					'event: error\ndata: {"type":"error","error":{"type":"rate_limit_error","message":"Late"}}\n\n',
				),
			),
		).toBe(true);
	});

	it("detects marker with extra whitespace in JSON", () => {
		const sniffer = createSseRateLimitSniffer({ provider: "anthropic" });
		const frame = encode(
			'event: error\ndata: {"type" : "error", "error": {"type" :  "rate_limit_error"}}\n\n',
		);
		expect(sniffer.feed(frame)).toBe(true);
	});

	it("claude-oauth provider fires on overloaded_error (Anthropic-shape)", () => {
		const sniffer = createSseRateLimitSniffer({ provider: "claude-oauth" });
		const frame = encode(
			'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n',
		);
		expect(sniffer.feed(frame)).toBe(true);
		expect(sniffer.firedReason).toBe("overloaded_error");
	});

	it("non-Anthropic provider does NOT fire on overloaded_error", () => {
		const sniffer = createSseRateLimitSniffer({
			provider: "openai-compatible",
		});
		const frame = encode(
			'event: error\ndata: {"type":"error","error":{"type":"overloaded_error"}}\n\n',
		);
		expect(sniffer.feed(frame)).toBe(false);
		expect(sniffer.firedReason).toBeNull();
	});

	it("non-Anthropic provider still fires on rate_limit_error", () => {
		const sniffer = createSseRateLimitSniffer({
			provider: "openai-compatible",
		});
		const frame = encode(
			'event: error\ndata: {"type":"error","error":{"type":"rate_limit_error","message":"Rate limited"}}\n\n',
		);
		expect(sniffer.feed(frame)).toBe(true);
		expect(sniffer.firedReason).toBe("rate_limit_error");
	});

	it("handles UTF-8 BOM, CRLF, newline/unicode whitespace after event:, and nested event: error lines", () => {
		// Leading UTF-8 BOM stripped by TextDecoder
		const bomFrame = new Uint8Array([
			0xef,
			0xbb,
			0xbf,
			...encode(
				'event: error\r\ndata: {"type":"error","error":{"type":"rate_limit_error"}}\r\n\r\n',
			),
		]);
		const bomSniffer = createSseRateLimitSniffer({ provider: "anthropic" });
		expect(bomSniffer.feed(bomFrame.subarray(0, 2))).toBe(false);
		expect(bomSniffer.feed(bomFrame.subarray(2))).toBe(true);
		expect(bomSniffer.firedReason).toBe("rate_limit_error");

		// Newline inside \s* followed by another event: error line
		const nestedSniffer = createSseRateLimitSniffer({ provider: "anthropic" });
		expect(
			nestedSniffer.feed(
				encode(
					'event:\nevent: error\ndata: {"type":"error","error":{"type":"overloaded_error"}}\n\n',
				),
			),
		).toBe(true);
		expect(nestedSniffer.firedReason).toBe("overloaded_error");

		// Non-ASCII whitespace (\u00a0) split across chunks between event: and error
		const nbspBytes = encode(
			'event:\u00a0error\ndata: {"type":"error","error":{"type":"rate_limit_error"}}\n\n',
		);
		const nbspSniffer = createSseRateLimitSniffer({ provider: "anthropic" });
		expect(nbspSniffer.feed(nbspBytes.subarray(0, 7))).toBe(false); // splits 0xC2 | 0xA0
		expect(nbspSniffer.feed(nbspBytes.subarray(7))).toBe(true);
		expect(nbspSniffer.firedReason).toBe("rate_limit_error");

		// api_error followed by >20KB of normal traffic (deactivating active mode) then real rate_limit_error
		const recoverySniffer = createSseRateLimitSniffer({
			provider: "anthropic",
		});
		expect(
			recoverySniffer.feed(
				encode(
					'event: error\ndata: {"type":"error","error":{"type":"api_error"}}\n\n',
				),
			),
		).toBe(false);
		const normalFrame = encode(
			'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"hello world event: error inside json"}}\n\n',
		);
		for (let i = 0; i < 200; i++) {
			expect(recoverySniffer.feed(normalFrame)).toBe(false);
		}
		expect(
			recoverySniffer.feed(
				encode(
					'event: error\ndata: {"type":"error","error":{"type":"rate_limit_error"}}\n\n',
				),
			),
		).toBe(true);
		expect(recoverySniffer.firedReason).toBe("rate_limit_error");
	});

	it("matches the rolling-buffer regex oracle across every byte split and randomized streams", () => {
		const createReferenceSniffer = (provider: string) => {
			const isAnthropicShape =
				provider === "anthropic" || provider === "claude-oauth";
			const typePattern = isAnthropicShape
				? "rate_limit_error|overloaded_error"
				: "rate_limit_error";
			const marker = new RegExp(
				`(^|\\r?\\n)event:\\s*error[\\s\\S]{0,500}?"type"\\s*:\\s*"(${typePattern})"`,
			);
			const decoder = new TextDecoder("utf-8", { fatal: false });
			let buffer = "";
			let fired = false;
			const state: {
				firedReason: "rate_limit_error" | "overloaded_error" | null;
				feed(chunk: Uint8Array): boolean;
			} = {
				firedReason: null,
				feed(chunk: Uint8Array): boolean {
					if (fired) return false;
					buffer += decoder.decode(chunk, { stream: true });
					if (buffer.length > 16 * 1024) {
						buffer = `\n${buffer.slice(buffer.length - 16 * 1024)}`;
					}
					const match = marker.exec(buffer);
					if (match) {
						fired = true;
						state.firedReason = match[2] as
							| "rate_limit_error"
							| "overloaded_error";
						buffer = "";
						return true;
					}
					return false;
				},
			};
			return state;
		};

		const cases: Array<{ provider: string; payload: string }> = [
			{
				provider: "anthropic",
				payload:
					'event: content_block_delta\ndata: {"type":"content_block_delta","text":"mentions event: error and rate_limit_error"}\n\n' +
					'event: error\ndata: {"type":"error","error":{"type":"rate_limit_error"}}\n\n',
			},
			{
				provider: "claude-oauth",
				payload:
					'event: ping\r\ndata: {"type":"ping"}\r\n\r\n' +
					'event:   \t error\r\ndata: {"type":"error","error":{"type":"overloaded_error"}}\r\n\r\n',
			},
			{
				provider: "openai-compatible",
				payload:
					'event: error\ndata: {"type":"error","error":{"type":"overloaded_error"}}\n\n' +
					'event: error\ndata: {"type":"error","error":{"type":"rate_limit_error"}}\n\n',
			},
			{
				provider: "anthropic",
				payload:
					'event: extension\ndata: {"type":"rate_limit_error"}\n\n' +
					'event:\r\nerror\ndata: {"type":"error","error":{"type":"rate_limit_error"}}\n\n',
			},
			{
				provider: "anthropic",
				payload:
					'event: error\ndata: {"type":"error","error":{"type":"api_error"}}\n\n' +
					'event: content_block_delta\ndata: {"text":"not a rate limit"}\n\n',
			},
			{
				provider: "anthropic",
				payload: `event: error\ndata: ${"x".repeat(520)}"type":"rate_limit_error"\n\n`,
			},
		];

		// Test every single 2-way split offset + 1-byte-at-a-time streaming
		for (const { provider, payload } of cases) {
			const bytes = encode(payload);

			// 1-byte chunks
			const candidate1 = createSseRateLimitSniffer({ provider });
			const oracle1 = createReferenceSniffer(provider);
			for (let i = 0; i < bytes.byteLength; i++) {
				const slice = bytes.subarray(i, i + 1);
				expect(candidate1.feed(slice)).toBe(oracle1.feed(slice));
				expect(candidate1.firedReason).toBe(oracle1.firedReason);
			}

			// Every 2-way split point
			for (let split = 0; split <= bytes.byteLength; split++) {
				const candidate = createSseRateLimitSniffer({ provider });
				const oracle = createReferenceSniffer(provider);
				const first = bytes.subarray(0, split);
				const second = bytes.subarray(split);
				expect(candidate.feed(first)).toBe(oracle.feed(first));
				expect(candidate.firedReason).toBe(oracle.firedReason);
				expect(candidate.feed(second)).toBe(oracle.feed(second));
				expect(candidate.firedReason).toBe(oracle.firedReason);
			}
		}

		// Deterministic pseudo-random multi-chunk splits including non-ASCII UTF-8
		let seed = 0x51a7f00d;
		const nextRand = () => {
			seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
			return seed;
		};
		const multiChunkPayload = encode(
			`${'event: content_block_delta\ndata: {"text":"🚀 café event: err"}\n\n'.repeat(25)}` +
				'event:\u00a0error\ndata: {"type":"error","error":{"type":"api_error"}}\n\n' +
				`${'event: ping\ndata: {"type":"ping"}\n\n'.repeat(20)}` +
				'event: error\r\ndata: {"type" : "error", "error": {"type" : "overloaded_error"}}\r\n\r\n',
		);
		for (let trial = 0; trial < 50; trial++) {
			const provider = trial % 2 === 0 ? "anthropic" : "openai-compatible";
			const candidate = createSseRateLimitSniffer({ provider });
			const oracle = createReferenceSniffer(provider);
			let offset = 0;
			while (offset < multiChunkPayload.byteLength) {
				const size = 1 + (nextRand() % 37);
				const slice = multiChunkPayload.subarray(offset, offset + size);
				offset += size;
				expect(candidate.feed(slice)).toBe(oracle.feed(slice));
				expect(candidate.firedReason).toBe(oracle.firedReason);
			}
		}
	});
});
