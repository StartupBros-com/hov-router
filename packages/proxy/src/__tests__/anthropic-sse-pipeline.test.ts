import { describe, expect, it } from "bun:test";
import { BUFFER_SIZES, getStreamLifecycleHandle } from "@hov-router/core";
import {
	ANTHROPIC_SEMANTIC_LIVENESS_ERROR_FRAME,
	createAnthropicSemanticLivenessStream,
} from "../anthropic-semantic-liveness";
import { gateAnthropicSsePreCommit } from "../anthropic-semantic-preflight";
import { createUnifiedAnthropicSseStream } from "../anthropic-sse-pipeline";
import {
	type AnthropicStreamOutcome,
	AnthropicStreamOutcomeTracker,
} from "../anthropic-stream-outcome";
import {
	ANTHROPIC_MESSAGE_STOP_FRAME,
	type AnthropicTerminalState,
	createAnthropicTerminalRecoveryStream,
} from "../anthropic-terminal-recovery";
import { adaptAnthropicSsePingsForClaudeCode } from "../claude-code-ping-compat";
import { teeStream } from "../stream-tee";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function chunkedStream(
	payload: Uint8Array,
	chunkSize: number,
): ReadableStream<Uint8Array> {
	let offset = 0;
	return new ReadableStream<Uint8Array>({
		pull(controller) {
			if (offset >= payload.byteLength) {
				controller.close();
				return;
			}
			const end = Math.min(payload.byteLength, offset + chunkSize);
			controller.enqueue(payload.subarray(offset, end));
			offset = end;
		},
	});
}

async function readAllText(
	stream: ReadableStream<Uint8Array>,
): Promise<string> {
	const reader = stream.getReader();
	const parts: Uint8Array[] = [];
	while (true) {
		const { done, value } = await reader.read();
		if (done) break;
		parts.push(value);
	}
	return decoder.decode(Buffer.concat(parts));
}

async function runStackedReference(payload: Uint8Array, chunkSize: number) {
	let terminalSuccess = false;
	const transientErrors: string[] = [];
	const recoveryReasons: string[] = [];
	let terminalState: AnthropicTerminalState | null = null;
	let outcome: AnthropicStreamOutcome | undefined;

	const raw = chunkedStream(payload, chunkSize);
	const liveness = createAnthropicSemanticLivenessStream(raw, {
		semanticTimeoutMs: 5_000,
		onTransientUpstreamError: (t) => transientErrors.push(t),
		onTerminalSuccess: () => {
			terminalSuccess = true;
		},
	});
	const recovered = createAnthropicTerminalRecoveryStream(liveness, {
		gracePeriodMs: 5_000,
		onRecovery: (r) => recoveryReasons.push(r),
		onTerminalState: (s) => {
			terminalState = s;
		},
	});
	const tracker = new AnthropicStreamOutcomeTracker();
	const teed = teeStream(recovered, {
		collect: false,
		onChunk: (c) => tracker.push(c),
		onClose: () => {
			outcome = tracker.finish();
		},
	});

	const text = await readAllText(teed);
	return {
		text,
		terminalSuccess,
		transientErrors,
		recoveryReasons,
		terminalState,
		outcome,
	};
}

async function runUnified(payload: Uint8Array, chunkSize: number) {
	let terminalSuccess = false;
	const transientErrors: string[] = [];
	const recoveryReasons: string[] = [];
	let terminalState: AnthropicTerminalState | null = null;
	let outcome: AnthropicStreamOutcome | undefined;

	const raw = chunkedStream(payload, chunkSize);
	const unified = createUnifiedAnthropicSseStream(raw, {
		liveness: {
			semanticTimeoutMs: 5_000,
			onTransientUpstreamError: (t) => transientErrors.push(t),
			onTerminalSuccess: () => {
				terminalSuccess = true;
			},
		},
		terminalRecovery: {
			gracePeriodMs: 5_000,
			onRecovery: (r) => recoveryReasons.push(r),
			onTerminalState: (s) => {
				terminalState = s;
			},
		},
		onClose: (o) => {
			outcome = o;
		},
	});

	const text = await readAllText(unified);
	return {
		text,
		terminalSuccess,
		transientErrors,
		recoveryReasons,
		terminalState,
		outcome,
	};
}

const CANONICAL_STREAM =
	": keepalive comment\n\n" +
	'event: message_start\ndata: {"type":"message_start","message":{"id":"m1","model":"claude-sonnet-4-6","usage":{"input_tokens":100,"output_tokens":1}}}\n\n' +
	'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n' +
	'event: ping\ndata: {"type":"ping"}\n\n' +
	'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hello"}}\r\n\r\n' +
	'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":" world"}}\n\n' +
	'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n' +
	'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}\n\n' +
	ANTHROPIC_MESSAGE_STOP_FRAME;

describe("createUnifiedAnthropicSseStream differential equivalence", () => {
	const cases: Array<{ name: string; body: string }> = [
		{ name: "canonical complete stream", body: CANONICAL_STREAM },
		{
			name: "missing message_stop recovered on EOF",
			body: CANONICAL_STREAM.slice(0, -ANTHROPIC_MESSAGE_STOP_FRAME.length),
		},
		{
			name: "unterminated terminal message_delta recovered on EOF",
			body: CANONICAL_STREAM.slice(
				0,
				-(ANTHROPIC_MESSAGE_STOP_FRAME.length + 2),
			),
		},
		{
			name: "unterminated message_stop completed at EOF without clean liveness success",
			body: CANONICAL_STREAM.slice(0, -2),
		},
		{
			name: "trailing garbage after complete message_stop",
			body: `${CANONICAL_STREAM}data: {"type":"partial"`,
		},
		{
			name: "mid-stream transient overloaded_error after commitment",
			body:
				'event: message_start\ndata: {"type":"message_start","message":{"id":"m1"}}\n\n' +
				'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}\n\n' +
				'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","code":"529","status":529}}\n\n',
		},
		{
			name: "truncated stream with no terminal delta or message_stop",
			body:
				'event: message_start\ndata: {"type":"message_start","message":{"id":"m1"}}\n\n' +
				'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"cut"}}\n\n',
		},
		{
			name: "malformed JSON content_block_delta marks parseState malformed and disables clean success",
			body:
				'event: message_start\ndata: {"type":"message_start","message":{"id":"m1"}}\n\n' +
				"event: content_block_delta\ndata: {not-valid-json}\n\n" +
				ANTHROPIC_MESSAGE_STOP_FRAME,
		},
		{
			name: "event/data type mismatch marks malformed",
			body:
				'event: message_start\ndata: {"type":"message_start","message":{"id":"m1"}}\n\n' +
				'event: content_block_delta\ndata: {"type":"ping"}\n\n' +
				ANTHROPIC_MESSAGE_STOP_FRAME,
		},
	];

	for (const tc of cases) {
		it(`matches stacked 3-layer reference across chunk splits: ${tc.name}`, async () => {
			const payload = encoder.encode(tc.body);
			for (const chunkSize of [1, 7, 37, 256, payload.byteLength + 1]) {
				const ref = await runStackedReference(payload, chunkSize);
				const uni = await runUnified(payload, chunkSize);
				expect(uni.text).toBe(ref.text);
				expect(uni.terminalSuccess).toBe(ref.terminalSuccess);
				expect(uni.transientErrors).toEqual(ref.transientErrors);
				expect(uni.recoveryReasons).toEqual(ref.recoveryReasons);
				expect(uni.terminalState).toBe(ref.terminalState);
				expect(uni.outcome).toEqual(ref.outcome);
			}
		});
	}

	it("emits liveness error frame, records error state, and cancels upstream on post-commit timeout", async () => {
		let cancelledReason: unknown;
		let timeoutReason: string | null = null;
		let terminalState: AnthropicTerminalState | null = null;
		let outcome: AnthropicStreamOutcome | undefined;

		let sentDelta = false;
		const stallingUpstream = new ReadableStream<Uint8Array>({
			pull(controller) {
				if (!sentDelta) {
					sentDelta = true;
					controller.enqueue(
						encoder.encode(
							'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"start"}}\n\n',
						),
					);
					return;
				}
				return new Promise(() => {});
			},
			cancel(reason) {
				cancelledReason = reason;
			},
		});

		const stream = createUnifiedAnthropicSseStream(stallingUpstream, {
			liveness: {
				semanticTimeoutMs: 25,
				onTimeout: (m) => {
					timeoutReason = m.reason;
				},
			},
			terminalRecovery: {
				gracePeriodMs: 5_000,
				onTerminalState: (s) => {
					terminalState = s;
				},
			},
			onClose: (o) => {
				outcome = o;
			},
		});

		const text = await readAllText(stream);
		expect(text).toContain(ANTHROPIC_SEMANTIC_LIVENESS_ERROR_FRAME);
		expect(timeoutReason).toBe("protocol_idle_timeout");
		expect(terminalState).toBe("error");
		expect(outcome?.status).toBe("midstream_error");
		expect(outcome?.errorType).toBe("api_error");
		expect(cancelledReason).toBeInstanceOf(Error);
	});

	it("recovers missing message_stop on grace timeout without closing clean liveness success", async () => {
		let recoveryReason: string | null = null;
		let terminalState: AnthropicTerminalState | null = null;
		let terminalSuccess = false;
		let outcome: AnthropicStreamOutcome | undefined;
		let sent = false;

		const hangingAfterDelta = new ReadableStream<Uint8Array>({
			pull(controller) {
				if (!sent) {
					sent = true;
					controller.enqueue(
						encoder.encode(
							'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n',
						),
					);
					return;
				}
				return new Promise(() => {});
			},
		});

		const drainAbort = new AbortController();
		const stream = createUnifiedAnthropicSseStream(hangingAfterDelta, {
			liveness: {
				semanticTimeoutMs: 5_000,
				onTerminalSuccess: () => {
					terminalSuccess = true;
				},
			},
			terminalRecovery: {
				gracePeriodMs: 20,
				drainDeadlineMs: 20,
				drainAbort,
				onRecovery: (r) => {
					recoveryReason = r;
				},
				onTerminalState: (s) => {
					terminalState = s;
				},
			},
			onClose: (o) => {
				outcome = o;
			},
		});

		const text = await readAllText(stream);
		expect(text).toContain(ANTHROPIC_MESSAGE_STOP_FRAME);
		expect(recoveryReason).toBe("timeout");
		expect(terminalState).toBe("recovered");
		expect(terminalSuccess).toBe(false);
		expect(outcome?.status).toBe("completed");
	});

	it("records client_cancelled synchronously before onCancel and aborts drainAbort", async () => {
		const order: string[] = [];
		const drainAbort = new AbortController();
		let sent = false;
		const upstream = new ReadableStream<Uint8Array>({
			pull(controller) {
				if (!sent) {
					sent = true;
					controller.enqueue(
						encoder.encode(
							'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}\n\n',
						),
					);
					return;
				}
				return new Promise((resolve) => {
					drainAbort.signal.addEventListener(
						"abort",
						() => {
							controller.close();
							resolve();
						},
						{ once: true },
					);
				});
			},
		});

		const stream = createUnifiedAnthropicSseStream(upstream, {
			terminalRecovery: {
				drainAbort,
				drainDeadlineMs: 20,
				onTerminalState: (s) => order.push(`state:${s}`),
			},
			onCancel: () => order.push("cancel"),
		});

		const reader = stream.getReader();
		await reader.read();
		await reader.cancel("user_esc");

		expect(order).toEqual(["state:client_cancelled", "cancel"]);
		expect(drainAbort.signal.aborted).toBe(true);
	});

	it("fails open byte-identically on SseLimitError and invokes onRawChunkFallback", async () => {
		const oversized = encoder.encode(
			`data: "${"x".repeat(BUFFER_SIZES.SSE_TRANSPORT_TAIL_MAX_BYTES + 128)}"\n\n`,
		);
		let fallbackCalls = 0;
		let outcome: AnthropicStreamOutcome | undefined;

		const stream = createUnifiedAnthropicSseStream(
			chunkedStream(oversized, 65_536),
			{
				onRawChunkFallback: () => {
					fallbackCalls++;
				},
				onClose: (o) => {
					outcome = o;
				},
			},
		);

		const received = await readAllText(stream);
		expect(received.length).toBe(oversized.byteLength);
		expect(outcome?.parseState).toBe("limit_exceeded");
		expect(fallbackCalls).toBeGreaterThan(0);
	});

	it("composes with adaptAnthropicSsePingsForClaudeCode on the exact same ReadableStream without wrapping", async () => {
		const unified = createUnifiedAnthropicSseStream(
			chunkedStream(encoder.encode(CANONICAL_STREAM), 19),
			{},
		);
		expect(getStreamLifecycleHandle(unified)).toBeDefined();

		const req = new Request("http://localhost/v1/messages", {
			method: "POST",
			headers: {
				"user-agent": "claude-cli/2.1.243 (external, cli)",
				"anthropic-version": "2023-06-01",
			},
		});
		const baseResp = new Response(unified, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});
		const adapted = adaptAnthropicSsePingsForClaudeCode(
			req,
			new URL(req.url),
			baseResp,
		);

		// Reach assertion: zero extra ReadableStream wrapper created!
		expect(adapted.body).toBe(unified);
		const text = await adapted.text();
		expect(text).toContain('event: message\ndata: {"type":"ping"}\n\n');
		expect(text).not.toContain('event: ping\ndata: {"type":"ping"}\n\n');
		expect(text).toContain("Hello");
		expect(text).toContain(" world");
	});

	it("does not eagerly pull before async handoffs so preflight adoption and ping-compat attachment survive awaits", async () => {
		const rawStream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encoder.encode(CANONICAL_STREAM));
				controller.close();
			},
		});
		const released = await gateAnthropicSsePreCommit(rawStream, {
			semanticTimeoutMs: 5_000,
		});
		// Simulate async hops between gateAnthropicSsePreCommit and forwardToClient
		await Promise.resolve();
		await new Promise((r) => setTimeout(r, 5));

		const unified = createUnifiedAnthropicSseStream(released, {
			liveness: { semanticTimeoutMs: 5_000 },
		});
		// Simulate async hops between forwardToClient and adaptAnthropicSsePingsForClaudeCode
		await Promise.resolve();
		await new Promise((r) => setTimeout(r, 5));

		const req = new Request("http://localhost/v1/messages", {
			method: "POST",
			headers: {
				"user-agent": "claude-cli/2.1.243 (external, cli)",
				"anthropic-version": "2023-06-01",
			},
		});
		const adapted = adaptAnthropicSsePingsForClaudeCode(
			req,
			new URL(req.url),
			new Response(unified, {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			}),
		);

		expect(adapted.body).toBe(unified);
		const text = await adapted.text();
		expect(text).toContain('event: message\ndata: {"type":"ping"}\n\n');
		expect(text).not.toContain('event: ping\ndata: {"type":"ping"}\n\n');
	});

	it("fast meaningful delta path produces byte- and outcome-identical results to the full parsed path", async () => {
		const chunks = [
			'event: message_start\ndata: {"type":"message_start","message":{"id":"m1","usage":{"input_tokens":10,"output_tokens":1}}}\n\n',
			'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
			'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"fast ascii 1"}}\n\n',
			'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"fast think"}}\n\n' +
				'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"a\\":1}"}}\n\n',
			'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":""}}\n\n',
			'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"café 🚀"}}\n\n',
			'event: ping\ndata: {"type":"ping"}\n\n',
			'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"\\u0041"}}\n\n',
			'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":42}}\n\n',
			'event: message_stop\ndata: {"type":"message_stop"}\n\n',
		].map((s) => encoder.encode(s));

		const makeUpstream = () =>
			new ReadableStream<Uint8Array>({
				start(controller) {
					for (const c of chunks) controller.enqueue(c);
					controller.close();
				},
			});

		let fullOutcome: AnthropicStreamOutcome | undefined;
		let fullTerminalSuccess = 0;
		let fullTerminalState: string | undefined;
		const fullStream = createUnifiedAnthropicSseStream(makeUpstream(), {
			liveness: {
				semanticTimeoutMs: 5_000,
				onTerminalSuccess: () => {
					fullTerminalSuccess++;
				},
			},
			terminalRecovery: {
				onTerminalState: (s) => {
					fullTerminalState = s;
				},
			},
			onParsedChunk: () => {},
			onClose: (o) => {
				fullOutcome = o;
			},
		});
		const fullBytes = await readAllText(fullStream);

		let fastOutcome: AnthropicStreamOutcome | undefined;
		let fastTerminalSuccess = 0;
		let fastTerminalState: string | undefined;
		let fastDeltaCalls = 0;
		let parsedCalls = 0;
		const fastStream = createUnifiedAnthropicSseStream(makeUpstream(), {
			liveness: {
				semanticTimeoutMs: 5_000,
				onTerminalSuccess: () => {
					fastTerminalSuccess++;
				},
			},
			terminalRecovery: {
				onTerminalState: (s) => {
					fastTerminalState = s;
				},
			},
			onFastMeaningfulDeltaChunk: () => {
				fastDeltaCalls++;
			},
			onParsedChunk: () => {
				parsedCalls++;
			},
			onClose: (o) => {
				fastOutcome = o;
			},
		});
		const fastBytes = await readAllText(fastStream);

		// Reach assertions: fast path actually ran for ASCII deltas, full path ran for the rest
		expect(fastDeltaCalls).toBe(2);
		expect(parsedCalls).toBe(8);
		expect(fastBytes).toBe(fullBytes);
		expect(fastOutcome).toEqual(fullOutcome);
		expect(fastTerminalSuccess).toBe(fullTerminalSuccess);
		expect(fastTerminalState).toBe(fullTerminalState);
	});
});
