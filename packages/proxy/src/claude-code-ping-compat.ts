import {
	BUFFER_SIZES,
	createStreamLifecycleController,
	extractClaudeVersion,
	getStreamLifecycleHandle,
	registerStreamLifecycle,
	type StreamChunkTransform,
} from "@hov-router/core";
import { isPotentialDownstreamAnthropicMessagesRequest } from "./anthropic-precommit-rescue";
import { classifyAnthropicSseFrame } from "./anthropic-sse-frame-classifier";

export const CLAUDE_CODE_COMPATIBLE_PING_FRAME =
	'event: message\ndata: {"type":"ping"}\n\n';

const pingsAlreadyAdaptedResponses = new WeakSet<Response>();

/** Mark a Response whose SSE stream already applies Claude Code ping adaptation. */
export function markAnthropicSsePingsAdapted(response: Response): Response {
	pingsAlreadyAdaptedResponses.add(response);
	return response;
}

/** True when a request targets Anthropic Messages SSE from a Claude Code client. */
export function shouldAdaptAnthropicSsePingsForClaudeCode(
	request: Request,
	url: URL,
): boolean {
	return (
		isPotentialDownstreamAnthropicMessagesRequest(request, url) &&
		extractClaudeVersion(request.headers.get("user-agent")) !== null
	);
}

/** Create a standalone byte-level ping frame rewriter for inline stream composition. */
export function createClaudeCodePingFrameRewriter(): StreamChunkTransform {
	return new ClaudeCodePingFrameRewriter();
}

const EVENT_PING_PREFIX = new TextEncoder().encode("event: ");
const EVENT_FIELD_PREFIX = new TextEncoder().encode("event:");
const EVENT_PING_LINE = new TextEncoder().encode("event: ping");
const PING_VALUE = new TextEncoder().encode("ping");
const MESSAGE_VALUE = new TextEncoder().encode("message");
const MAX_FRAME_DELIMITER_BYTES = 4;
const MAX_PARSER_WINDOW_BYTES =
	Math.max(
		BUFFER_SIZES.SSE_TRANSPORT_FRAME_MAX_BYTES,
		BUFFER_SIZES.SSE_TRANSPORT_TAIL_MAX_BYTES,
	) + MAX_FRAME_DELIMITER_BYTES;
const fatalDecoder = new TextDecoder("utf-8", {
	fatal: true,
	ignoreBOM: true,
});

interface FrameDelimiter {
	start: number;
	end: number;
}

function findFrameDelimiter(
	bytes: Uint8Array,
	length: number,
	from: number,
): FrameDelimiter | null {
	// The buffer is reused across frames, so bound the search view to `length`
	// to ensure bytes at or past `length` are never scanned as delimiter evidence.
	const view = length === bytes.byteLength ? bytes : bytes.subarray(0, length);
	let cursor = from;
	while (cursor < length) {
		const lf = view.indexOf(0x0a, cursor);
		if (lf === -1) return null;
		const afterFirstLine = lf + 1;
		if (afterFirstLine >= length) return null;

		const start = lf > from && view[lf - 1] === 0x0d ? lf - 1 : lf;
		if (view[afterFirstLine] === 0x0a) {
			return { start, end: afterFirstLine + 1 };
		}
		if (
			view[afterFirstLine] === 0x0d &&
			afterFirstLine + 1 < length &&
			view[afterFirstLine + 1] === 0x0a
		) {
			return { start, end: afterFirstLine + 2 };
		}
		cursor = afterFirstLine;
	}
	return null;
}

function startsWithAt(
	bytes: Uint8Array,
	needle: Uint8Array,
	offset: number,
): boolean {
	if (offset + needle.byteLength > bytes.byteLength) return false;
	for (let index = 0; index < needle.byteLength; index++) {
		if (bytes[offset + index] !== needle[index]) return false;
	}
	return true;
}

function endsCleanlyOnFrameDelimiter(chunk: Uint8Array, len: number): boolean {
	if (len >= 2 && chunk[len - 1] === 0x0a && chunk[len - 2] === 0x0a) {
		return (
			len === 2 ||
			(chunk[len - 3] !== 0x0a &&
				!(len >= 4 && chunk[len - 3] === 0x0d && chunk[len - 4] === 0x0a))
		);
	}
	if (
		len >= 4 &&
		chunk[len - 1] === 0x0a &&
		chunk[len - 2] === 0x0d &&
		chunk[len - 3] === 0x0a &&
		chunk[len - 4] === 0x0d
	) {
		return len === 4 || chunk[len - 5] !== 0x0a;
	}
	return false;
}

function findEffectiveExactPingValue(
	bytes: Uint8Array,
	start: number,
	end: number,
): number | null {
	let effectiveEventValue: number | null = null;
	let lineStart = start;
	while (lineStart <= end) {
		const nlRaw = bytes.indexOf(0x0a, lineStart);
		const nl = nlRaw === -1 || nlRaw >= end ? -1 : nlRaw;
		const lineEnd = nl === -1 ? end : nl;
		const contentEnd =
			lineEnd > lineStart && bytes[lineEnd - 1] === 0x0d
				? lineEnd - 1
				: lineEnd;
		const lineLen = contentEnd - lineStart;
		if (
			lineLen === EVENT_PING_LINE.byteLength &&
			bytes[lineStart] === 0x65 &&
			startsWithAt(bytes, EVENT_PING_LINE, lineStart)
		) {
			effectiveEventValue = lineStart - start + EVENT_PING_PREFIX.byteLength;
		} else if (
			effectiveEventValue !== null &&
			lineLen >= EVENT_FIELD_PREFIX.byteLength &&
			bytes[lineStart] === 0x65 &&
			startsWithAt(bytes, EVENT_FIELD_PREFIX, lineStart)
		) {
			// The last event field wins under SSE dispatch semantics. A later event
			// line must invalidate an earlier exact `event: ping` candidate.
			effectiveEventValue = null;
		}
		if (nl === -1) break;
		lineStart = nl + 1;
	}
	return effectiveEventValue;
}

function rewritePingFrame(
	bytes: Uint8Array,
	start: number,
	end: number,
): Uint8Array | null {
	// Check raw bytes for an effective exact `event: ping` line BEFORE
	// slicing, UTF-8 decoding, or JSON classification: 99.9%+ of SSE frames are
	// not pings and bail out immediately without allocating or parsing JSON.
	const pingValueOffset = findEffectiveExactPingValue(bytes, start, end);
	if (pingValueOffset === null) return null;

	const frame =
		start === 0 && end === bytes.byteLength
			? bytes
			: bytes.subarray(start, end);
	let decoded: string;
	try {
		decoded = fatalDecoder.decode(frame);
	} catch {
		return null;
	}
	const classification = classifyAnthropicSseFrame(decoded);
	if (
		classification.kind !== "keepalive" ||
		classification.validProtocolActivity !== true
	) {
		return null;
	}

	const rewritten = new Uint8Array(
		frame.byteLength - PING_VALUE.byteLength + MESSAGE_VALUE.byteLength,
	);
	rewritten.set(frame.subarray(0, pingValueOffset), 0);
	rewritten.set(MESSAGE_VALUE, pingValueOffset);
	rewritten.set(
		frame.subarray(pingValueOffset + PING_VALUE.byteLength),
		pingValueOffset + MESSAGE_VALUE.byteLength,
	);
	return rewritten;
}

class ClaudeCodePingFrameRewriter {
	readonly skipsCleanNonPingAnthropicSse = true;
	private bytes = new Uint8Array(0);
	private length = 0;
	private scanOffset = 0;
	private disabled = false;

	isIdle(): boolean {
		return this.length === 0;
	}

	push(chunk: Uint8Array): Uint8Array[] {
		if (this.disabled || chunk.byteLength === 0) return [chunk];
		if (this.length === 0) {
			return this.pushDirect(chunk);
		}
		const output: Uint8Array[] = [];
		let chunkOffset = 0;
		while (chunkOffset < chunk.byteLength) {
			const appendLength = Math.min(
				chunk.byteLength - chunkOffset,
				MAX_PARSER_WINDOW_BYTES - this.length,
			);
			this.append(chunk.subarray(chunkOffset, chunkOffset + appendLength));
			chunkOffset += appendLength;

			this.drainCompleteFrames(output);
			if (this.disabled) {
				if (chunkOffset < chunk.byteLength) {
					output.push(chunk.subarray(chunkOffset));
				}
				return output;
			}

			// A transport chunk may contain arbitrarily many bounded frames. Drain
			// those frames before enforcing limits on the remaining unresolved
			// tail. The four-byte lookahead is enough to finish the longest SSE
			// delimiter for a frame at the exact frame limit, and it must remain
			// buffered across transport chunks because those are not SSE boundaries.
			if (
				this.length > BUFFER_SIZES.SSE_TRANSPORT_TAIL_MAX_BYTES &&
				this.length === MAX_PARSER_WINDOW_BYTES
			) {
				output.push(this.bytes.slice(0, this.length));
				this.reset(true);
				if (chunkOffset < chunk.byteLength) {
					output.push(chunk.subarray(chunkOffset));
				}
				return output;
			}
		}
		return output;
	}

	private pushDirect(chunk: Uint8Array): Uint8Array[] {
		const len = chunk.byteLength;
		// Fast path: bounded complete frame(s) with no `event: ping` bytes can be
		// forwarded directly with zero delimiter scans and zero subarray slices.
		if (
			len <= BUFFER_SIZES.SSE_TRANSPORT_FRAME_MAX_BYTES &&
			endsCleanlyOnFrameDelimiter(chunk, len) &&
			Buffer.prototype.indexOf.call(chunk, EVENT_PING_LINE) === -1
		) {
			return [chunk];
		}

		let frameStart = 0;
		let unchangedStart = 0;
		let output: Uint8Array[] | null = null;
		let delimiter = findFrameDelimiter(chunk, len, 0);

		while (delimiter) {
			const frameLength = delimiter.start - frameStart;
			if (frameLength > BUFFER_SIZES.SSE_TRANSPORT_FRAME_MAX_BYTES) {
				this.reset(true);
				if (!output) return [chunk];
				output.push(chunk.subarray(unchangedStart));
				return output;
			}

			const rewritten = rewritePingFrame(chunk, frameStart, delimiter.start);
			if (rewritten) {
				if (!output) output = [];
				if (unchangedStart < frameStart) {
					output.push(chunk.subarray(unchangedStart, frameStart));
				}
				const complete = new Uint8Array(
					rewritten.byteLength + delimiter.end - delimiter.start,
				);
				complete.set(rewritten, 0);
				complete.set(
					chunk.subarray(delimiter.start, delimiter.end),
					rewritten.byteLength,
				);
				output.push(complete);
				unchangedStart = delimiter.end;
			}

			frameStart = delimiter.end;
			delimiter = findFrameDelimiter(chunk, len, frameStart);
		}

		// Entire chunk held bounded unchanged complete frames — zero-copy passthrough.
		if (!output && frameStart === len) {
			return [chunk];
		}

		if (unchangedStart < frameStart) {
			if (!output) output = [];
			output.push(chunk.subarray(unchangedStart, frameStart));
		}

		const remaining = len - frameStart;
		if (remaining > 0) {
			if (
				remaining > BUFFER_SIZES.SSE_TRANSPORT_TAIL_MAX_BYTES &&
				remaining >= MAX_PARSER_WINDOW_BYTES
			) {
				this.reset(true);
				if (!output) return [chunk];
				output.push(chunk.subarray(frameStart));
				return output;
			}
			this.append(chunk.subarray(frameStart));
			this.scanOffset = Math.max(0, this.length - 3);
		}

		return output ?? [];
	}

	private drainCompleteFrames(output: Uint8Array[]): void {
		let frameStart = 0;
		let unchangedStart = 0;
		let delimiter = findFrameDelimiter(
			this.bytes,
			this.length,
			this.scanOffset,
		);
		while (delimiter) {
			const frameLength = delimiter.start - frameStart;
			if (frameLength > BUFFER_SIZES.SSE_TRANSPORT_FRAME_MAX_BYTES) {
				output.push(this.bytes.slice(unchangedStart, this.length));
				this.reset(true);
				return;
			}

			const rewritten = rewritePingFrame(
				this.bytes,
				frameStart,
				delimiter.start,
			);
			if (rewritten) {
				if (unchangedStart < frameStart) {
					output.push(this.bytes.slice(unchangedStart, frameStart));
				}
				const complete = new Uint8Array(
					rewritten.byteLength + delimiter.end - delimiter.start,
				);
				complete.set(rewritten, 0);
				complete.set(
					this.bytes.subarray(delimiter.start, delimiter.end),
					rewritten.byteLength,
				);
				output.push(complete);
				unchangedStart = delimiter.end;
			}

			frameStart = delimiter.end;
			delimiter = findFrameDelimiter(this.bytes, this.length, frameStart);
		}

		if (unchangedStart < frameStart) {
			output.push(this.bytes.slice(unchangedStart, frameStart));
		}
		if (frameStart > 0) this.compact(frameStart);
		this.scanOffset = Math.max(0, this.length - 3);
	}

	flush(): Uint8Array | null {
		if (this.length === 0) return null;
		const tail = this.bytes.slice(0, this.length);
		this.reset(this.disabled);
		return tail;
	}

	failOpen(): Uint8Array | null {
		const pending = this.flush();
		this.disabled = true;
		return pending;
	}

	private append(chunk: Uint8Array): void {
		const required = this.length + chunk.byteLength;
		if (required > this.bytes.byteLength) {
			const capacity = Math.min(
				MAX_PARSER_WINDOW_BYTES,
				Math.max(1024, required, this.bytes.byteLength * 2),
			);
			const expanded = new Uint8Array(capacity);
			expanded.set(this.bytes.subarray(0, this.length));
			this.bytes = expanded;
		}
		this.bytes.set(chunk, this.length);
		this.length = required;
	}

	private compact(consumed: number): void {
		this.bytes.copyWithin(0, consumed, this.length);
		this.length -= consumed;
	}

	private reset(disabled: boolean): void {
		this.bytes = new Uint8Array(0);
		this.length = 0;
		this.scanOffset = 0;
		this.disabled = disabled;
	}
}

function isSuccessfulSse(response: Response): boolean {
	return (
		response.ok &&
		response.body !== null &&
		!response.body.locked &&
		response.headers
			.get("content-type")
			?.toLowerCase()
			.includes("text/event-stream") === true
	);
}

/**
 * Adapt canonical Anthropic ping frames for Claude Code's custom-base stream
 * watchdog. The installed SDK drops named `ping` events before its async
 * iterator yields; a generic named `message` carrying the unchanged
 * `{type:"ping"}` JSON is yielded to the watchdog and ignored by the UI.
 *
 * This compatibility layer belongs at the outermost response boundary, after
 * routing, analytics, semantic liveness, and precommit rescue have all seen
 * the canonical Anthropic protocol.
 */
export function adaptAnthropicSsePingsForClaudeCode(
	request: Request,
	url: URL,
	response: Response,
): Response {
	if (pingsAlreadyAdaptedResponses.has(response)) {
		return response;
	}
	if (
		!shouldAdaptAnthropicSsePingsForClaudeCode(request, url) ||
		!isSuccessfulSse(response)
	) {
		return response;
	}

	const body = response.body;
	if (!body) return response;

	// Fast path: attach the ping rewriter directly to a managed ReadableStream
	// so we avoid adding an extra ReadableStream wrapper per request.
	const lifecycleHandle = getStreamLifecycleHandle(body);
	if (
		lifecycleHandle?.attachChunkTransform(new ClaudeCodePingFrameRewriter())
	) {
		if (!response.headers.has("content-length")) {
			return markAnthropicSsePingsAdapted(response);
		}
		const headers = new Headers(response.headers);
		headers.delete("content-length");
		return markAnthropicSsePingsAdapted(
			new Response(body, {
				status: response.status,
				statusText: response.statusText,
				headers,
			}),
		);
	}

	const rewriter = new ClaudeCodePingFrameRewriter();
	const reader = body.getReader();
	const lifecycle = createStreamLifecycleController((reason) =>
		reader.cancel(reason),
	);
	const transformed = registerStreamLifecycle(
		new ReadableStream<Uint8Array>(
			{
				start(controller) {
					lifecycle.bindController(controller);
				},
				async pull() {
					while (true) {
						if (lifecycle.settled) return;
						try {
							const { done, value } = await reader.read();
							if (lifecycle.settled) return;
							if (done) {
								const tail = rewriter.flush();
								if (tail) lifecycle.emitPreformattedChunk(tail);
								lifecycle.close();
								return;
							}
							let outputs: Uint8Array[];
							try {
								outputs = rewriter.push(value);
							} catch {
								const pending = rewriter.failOpen();
								if (pending && lifecycle.emitPreformattedChunk(pending)) {
									return;
								}
								continue;
							}
							if (outputs.length > 0) {
								let emitted = false;
								for (let i = 0; i < outputs.length; i++) {
									const out = outputs[i];
									if (out && lifecycle.emitPreformattedChunk(out)) {
										emitted = true;
									}
								}
								if (emitted) return;
							}
						} catch (error) {
							lifecycle.error(error);
							return;
						}
					}
				},
				cancel(reason) {
					return lifecycle.cancel(reason);
				},
			},
			{ highWaterMark: 0 },
		),
		lifecycle.handle,
	);

	const headers = new Headers(response.headers);
	headers.delete("content-length");
	return markAnthropicSsePingsAdapted(
		new Response(transformed, {
			status: response.status,
			statusText: response.statusText,
			headers,
		}),
	);
}
