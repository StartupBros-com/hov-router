import { describe, expect, it } from "bun:test";
import {
	ANTHROPIC_SSE_FRAME_KINDS,
	classifyAnthropicSseFrame,
	createAnthropicSseFrameKindCounts,
	incrementAnthropicSseFrameKindCount,
	parseAndClassifyAnthropicSseFrame,
	scanFastMeaningfulContentDeltaChunk,
} from "../anthropic-sse-frame-classifier";

describe("classifyAnthropicSseFrame protocol activity", () => {
	it("reports content block boundaries, never for a fallback seam's start (#643)", () => {
		const blockStart = (contentBlock: Record<string, unknown>) =>
			classifyAnthropicSseFrame(
				`event: content_block_start\ndata: ${JSON.stringify({
					type: "content_block_start",
					index: 0,
					content_block: contentBlock,
				})}\n\n`,
			);

		// A tool call's start carries its name, so generation has begun.
		for (const type of ["tool_use", "server_tool_use"]) {
			expect(blockStart({ type, id: "t", name: "Read", input: {} })).toEqual({
				kind: "structural",
				validProtocolActivity: true,
				contentBlock: "tool_use_start",
			});
		}
		// The model is already thinking when a thinking block starts, though
		// its summarized text arrives later in one burst.
		for (const block of [
			{ type: "thinking", thinking: "" },
			{ type: "redacted_thinking", data: "opaque" },
		]) {
			expect(blockStart(block)).toEqual({
				kind: "structural",
				validProtocolActivity: true,
				contentBlock: "thinking_start",
			});
		}
		// A text start can arrive before the block's first token.
		expect(blockStart({ type: "text", text: "" })).toEqual({
			kind: "structural",
			validProtocolActivity: true,
			contentBlock: "start",
		});
		expect(
			blockStart({
				type: "fallback",
				from: { model: "a" },
				to: { model: "b" },
			}),
		).toEqual({ kind: "structural", validProtocolActivity: true });
		expect(
			classifyAnthropicSseFrame(
				'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
			),
		).toEqual({
			kind: "structural",
			validProtocolActivity: true,
			contentBlock: "stop",
		});
	});

	it("accepts only complete parsed protocol events as idle-refresh evidence", () => {
		for (const frame of [
			'event: ping\ndata: {"type":"ping"}\n\n',
			'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
			'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":null},"usage":{"output_tokens":2}}\n\n',
		]) {
			expect(classifyAnthropicSseFrame(frame).validProtocolActivity).toBeTrue();
		}

		for (const frame of [
			": keepalive\n\n",
			"event: ping\n\n",
			"event: future_event\ndata: {not-json}\n\n",
			'event: message_start\ndata: {"type":"message_start"}\n\n',
		]) {
			expect(
				classifyAnthropicSseFrame(frame).validProtocolActivity,
			).toBeUndefined();
		}
	});

	it("uses fixed sanitized keys and saturates counters", () => {
		const counts = createAnthropicSseFrameKindCounts();
		expect(Object.keys(counts)).toEqual([...ANTHROPIC_SSE_FRAME_KINDS]);

		counts.unknown = Number.MAX_SAFE_INTEGER;
		incrementAnthropicSseFrameKindCount(counts, "unknown");
		expect(counts.unknown).toBe(Number.MAX_SAFE_INTEGER);
	});

	it("treats signature_delta as structural integrity metadata", () => {
		const frame =
			'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"opaque-integrity-metadata"}}\n\n';

		expect(classifyAnthropicSseFrame(frame)).toEqual({
			kind: "structural",
			validProtocolActivity: true,
		});
	});

	it("retains only allowlisted unsupported-parameter identifiers", () => {
		for (const [message, unsupportedParameter] of [
			["Unsupported parameter: max_tool_calls", "max_tool_calls"],
			["Unsupported parameter: 'tool_choice'.", "tool_choice"],
			['Unsupported parameter: "include.0"', "include.0"],
		] as const) {
			const frame = `event: error\ndata: ${JSON.stringify({
				type: "error",
				error: { type: "api_error", message },
			})}\n\n`;
			expect(classifyAnthropicSseFrame(frame)).toEqual({
				kind: "error",
				validProtocolActivity: true,
				errorType: "api_error",
				transientErrorType: "api_error",
				unsupportedParameter,
			});
		}

		const privateMessage = "private prompt text must not escape";
		const privateFrame = `event: error\ndata: ${JSON.stringify({
			type: "error",
			error: { type: "api_error", message: privateMessage },
		})}\n\n`;
		const classification = classifyAnthropicSseFrame(privateFrame);
		expect(classification).not.toHaveProperty("unsupportedParameter");
		expect(JSON.stringify(classification)).not.toContain(privateMessage);
	});

	it("retains only bounded error code and parameter identifiers", () => {
		const privateMessage = "private backend details must not escape";
		const frame = `event: error\ndata: ${JSON.stringify({
			type: "error",
			error: {
				type: "api_error",
				code: "invalid_tool_choice",
				param: "tool_choice",
				message: privateMessage,
			},
		})}\n\n`;

		const classification = classifyAnthropicSseFrame(frame);
		expect(classification).toMatchObject({
			errorCode: "invalid_tool_choice",
			errorParameter: "tool_choice",
		});
		expect(JSON.stringify(classification)).not.toContain(privateMessage);
	});

	it("matches split(/\\r?\\n/) reference parsing across LF, CRLF, lone CR, comments, multi-line data, and malformed frames", () => {
		const parseReferenceLines = (rawFrame: string) => {
			let eventType: string | undefined;
			const dataLines: string[] = [];
			let hasProtocolField = false;
			for (const line of rawFrame.split(/\r?\n/)) {
				if (line.length === 0 || line.startsWith(":")) continue;
				const colon = line.indexOf(":");
				const field = colon === -1 ? line : line.slice(0, colon);
				let value = colon === -1 ? "" : line.slice(colon + 1);
				if (value.startsWith(" ")) value = value.slice(1);
				if (field === "event") {
					hasProtocolField = true;
					eventType = value;
				} else if (field === "data") {
					hasProtocolField = true;
					dataLines.push(value);
				}
			}
			if (!hasProtocolField) {
				const keepaliveOnly = rawFrame
					.split(/\r?\n/)
					.every((line) => line.length === 0 || line.startsWith(":"));
				return {
					earlyKind: keepaliveOnly ? "keepalive" : "malformed",
				} as const;
			}
			if (dataLines.length === 0) {
				return { earlyKind: "malformed" } as const;
			}
			return { eventType, jsonText: dataLines.join("\n") } as const;
		};

		const frames = [
			"",
			"\n",
			"\r\n",
			": comment",
			": c1\r\n: c2\r\n",
			"id: 42",
			"retry: 1000\n: comment",
			"event",
			"data",
			"event:\ndata: {}",
			'event: ping\ndata: {"type":"ping"}',
			'event: ping\r\ndata: {"type":"ping"}',
			'event: ping\r\ndata: {"type":"ping"}\r\n',
			'event: ping\ndata: {"type":"ping"}\r',
			'event: ping\rdata: {"type":"ping"}',
			'event:ping\ndata:{"type":"ping"}',
			'event:  ping\ndata: {"type":"ping"}',
			'event: wrong\nevent: ping\ndata: {"type":"ping"}',
			'event: ping\ndata: {\ndata: "type": "ping"\ndata: }',
			'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}',
			'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":""}}',
			'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"hmm"}}',
			'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"a\\":1}"}}',
			'event: message_start\ndata: {"type":"message_start","message":{"id":"m1","stop_reason":null}}',
			'event: message_start\ndata: {"type":"message_start","message":{"id":"m1","stop_reason":"end_turn"}}',
			'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}',
			'event: message_stop\ndata: {"type":"message_stop"}',
			'event: future_event\ndata: {"type":"future_event"}',
			'event: ping\ndata: {"type":"other"}',
			'event: ping\ndata: "not-an-object"',
			"event: ping\ndata: {broken",
		];

		for (const frame of frames) {
			const ref = parseReferenceLines(frame);
			const actual = classifyAnthropicSseFrame(frame);
			if ("earlyKind" in ref) {
				expect(actual).toEqual({ kind: ref.earlyKind });
			} else {
				let expectedMalformed = false;
				try {
					const parsed = JSON.parse(ref.jsonText);
					if (
						typeof parsed !== "object" ||
						parsed === null ||
						typeof parsed.type !== "string" ||
						(ref.eventType !== undefined && ref.eventType !== parsed.type)
					) {
						expectedMalformed = true;
					}
				} catch {
					expectedMalformed = true;
				}
				if (expectedMalformed) {
					expect(actual).toEqual({ kind: "malformed" });
				} else {
					expect(actual.validProtocolActivity).toBeTrue();
				}
			}
		}
	});

	it("scanFastMeaningfulContentDeltaChunk matches parseAndClassifyAnthropicSseFrame on positives and rejects all edge/negative cases", () => {
		const encoder = new TextEncoder();
		const MAX = 1024 * 1024;

		const positives: Array<{ text: string; expectedCount: number }> = [
			{
				text: 'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}\n\n',
				expectedCount: 1,
			},
			{
				text: 'event: content_block_delta\ndata: {"type": "content_block_delta", "index": 12, "delta": {"type": "thinking_delta", "thinking": "step 1\\nstep 2"}}\n\n',
				expectedCount: 1,
			},
			{
				text: 'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"input_json_delta","partial_json":"{\\"k\\":\\"v\\\\/\\t\\r\\b\\f\\"}"}}\r\n\r\n',
				expectedCount: 1,
			},
			{
				text:
					'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"a"}}\n\n' +
					'event: content_block_delta\r\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"thinking_delta","thinking":"b"}}\r\n\r\n' +
					'event: content_block_delta\ndata: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"c"}}\n\r\n',
				expectedCount: 3,
			},
		];

		for (const { text, expectedCount } of positives) {
			const bytes = encoder.encode(text);
			expect(scanFastMeaningfulContentDeltaChunk(bytes, MAX)).toBe(
				expectedCount,
			);
			const frames = text
				.split(/\r?\n\r?\n/)
				.filter((frame) => frame.length > 0);
			expect(frames).toHaveLength(expectedCount);
			for (const frame of frames) {
				const parsed = parseAndClassifyAnthropicSseFrame(frame);
				expect(parsed.classification).toEqual({
					kind: "meaningful",
					validProtocolActivity: true,
				});
				expect(parsed.eventType).toBe("content_block_delta");
				expect(parsed.dataJsonParsed).toBe(true);
			}
		}

		const negatives: string[] = [
			// Empty delta strings classify as "structural", never "meaningful"
			'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":""}}\n\n',
			'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":""}}\n\n',
			'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":""}}\n\n',
			// Non-meaningful structural delta
			'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"abc"}}\n\n',
			// Non-ASCII UTF-8 & \uXXXX must defer to full parser
			'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"café"}}\n\n',
			'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"\\u0041"}}\n\n',
			// Invalid JSON escape / unescaped control char / leading-zero index
			'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"\\x41"}}\n\n',
			'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"a\x01b"}}\n\n',
			'event: content_block_delta\ndata: {"type":"content_block_delta","index":01,"delta":{"type":"text_delta","text":"a"}}\n\n',
			// Extra keys that downstream consumers (e.g. UsageCollector) might inspect
			'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"a"},"usage":{"output_tokens":5}}\n\n',
			'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"a","extra":1}}\n\n',
			// Truncated chunk, trailing extra newline, non-delta event
			'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"a"}}',
			'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"a"}}\n\n\n',
			'event: ping\ndata: {"type":"ping"}\n\n',
			'event: error\ndata: {"type":"error","error":{"type":"rate_limit_error"}}\n\n',
		];

		for (const text of negatives) {
			expect(
				scanFastMeaningfulContentDeltaChunk(encoder.encode(text), MAX),
			).toBe(0);
		}

		// Oversized frame must defer so SseFrameBuffer enforces SseLimitError
		const sample = encoder.encode(positives[0]?.text);
		expect(
			scanFastMeaningfulContentDeltaChunk(sample, sample.byteLength - 10),
		).toBe(0);
	});
});
