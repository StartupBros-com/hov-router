/**
 * Bounded SSE (server-sent events) frame buffer.
 *
 * Accumulates raw upstream bytes and extracts complete SSE frames (the text
 * between blank-line delimiters), guarding against unbounded memory growth
 * from either a single oversized frame or a delimiter that never arrives.
 */

// Frame boundary semantics match /\r?\n\r?\n/: a lone CR (without a following
// LF) is not treated as a line ending, matching upstream. Only \n and \r\n line
// endings are recognized, so the delimiter is an optional \r before each of two
// newlines. Scanned via String.prototype.indexOf("\n") without regex or suffix
// slicing so multi-frame chunks stay O(n) with zero intermediate allocations.

/**
 * Discriminant for every kind of stream resource limit this codebase
 * enforces. `sse_frame` and `sse_tail` are raised by SseFrameBuffer itself
 * (the parser layer, see SseLimitError below); `translated_output_total`,
 * `tool_arguments_per_call`, `tool_arguments_total`, and `deferred_reasoning` are raised by
 * translators accumulating semantic output derived from parsed frames, not
 * by the parser. Keeping these as one shared discriminant lets a caller
 * catch StreamResourceLimitError once and branch on `kind`, instead of
 * needing separate catch clauses per limit.
 */
export type StreamResourceLimitKind =
	| "sse_frame"
	| "sse_tail"
	| "translated_output_total"
	| "tool_arguments_per_call"
	| "tool_arguments_total"
	| "deferred_reasoning";

/**
 * Shared base for every stream resource limit failure. Carries the exact
 * kind of limit tripped plus its limit/actual byte counts, deliberately
 * never the payload itself. Deferred reasoning additionally enforces an item
 * count cap; that cap and actual count are stated in its safe message while
 * limitBytes/actualBytes retain byte units. The fields are safe to log without
 * risking sensitive stream content leaking into logs or error reports.
 */
export class StreamResourceLimitError extends Error {
	constructor(
		message: string,
		public readonly kind: StreamResourceLimitKind,
		public readonly limitBytes: number,
		public readonly actualBytes: number,
	) {
		super(message);
		this.name = "StreamResourceLimitError";
	}
}

/**
 * Parser-specific compatibility surface: raised only by SseFrameBuffer, for
 * a complete-frame (`sse_frame`) or unterminated-tail (`sse_tail`)
 * violation. Kept as its own subclass of StreamResourceLimitError, rather
 * than having callers catch the base directly, so existing
 * `instanceof SseLimitError` catch sites and the historical 3-argument
 * constructor keep working unchanged. `kind` defaults to `sse_frame` for
 * compatibility with call sites written before this discriminant existed;
 * SseFrameBuffer itself always passes it explicitly.
 */
export class SseLimitError extends StreamResourceLimitError {
	constructor(
		message: string,
		limitBytes: number,
		actualBytes: number,
		kind: Extract<
			StreamResourceLimitKind,
			"sse_frame" | "sse_tail"
		> = "sse_frame",
	) {
		super(message, kind, limitBytes, actualBytes);
		this.name = "SseLimitError";
	}
}

export interface SseFrameBufferOptions {
	/** Cap in bytes for a single extracted SSE frame (text between delimiters). */
	maxFrameBytes: number;
	/** Cap in bytes for the buffered tail while no delimiter has been seen yet. */
	maxBufferBytes: number;
}

export class SseFrameBuffer {
	/**
	 * Unconsumed buffered text, held as separate fragments rather than one
	 * string that gets reassigned (`buffer += decoded`) on every push(). A
	 * repeatedly-reassigned string forces the engine to re-flatten the whole
	 * accumulated text the next time it is sliced or matched against, which
	 * is what made accumulating an unterminated tail in small chunks
	 * quadratic: every push() paid a cost proportional to the *total*
	 * buffered size so far, not just the new chunk. Fragments are only
	 * joined into one string when a frame is actually extracted (bounded by
	 * that frame's size) or on flush(), never on the hot no-delimiter path.
	 */
	private parts: string[] = [];

	/**
	 * Last up to 3 characters of the current unconsumed tail (the suffix of
	 * `parts.join("")`, tracked incrementally so that join is never called
	 * just to compute it). FRAME_DELIMITER matches at most 4 characters
	 * (\r\n\r\n), so prepending these 3 to each new chunk before searching
	 * is enough to catch a delimiter split across push() calls without
	 * rescanning any previously-buffered content. `carry` can never itself
	 * contain a complete delimiter: if it did, the previous push() would
	 * have found and extracted it (a match anywhere in a string is also a
	 * match in that same string's superset), so a match spanning the
	 * carry/decoded boundary is always guaranteed to extend into `decoded`.
	 */
	private carry = "";

	private readonly decoder = new TextDecoder();
	private readonly maxFrameBytes: number;
	private readonly maxBufferBytes: number;

	/**
	 * Encoded byte length of the current unconsumed tail (equivalent to
	 * encoder.encode(parts.join("")).length), maintained incrementally
	 * instead of by re-encoding the whole buffer on every push(). Increased
	 * by the byte length of each newly decoded chunk (bounded by that
	 * chunk's size, not the accumulated buffer) and decreased by the byte
	 * length of each frame plus its delimiter once extracted.
	 */
	private tailBytes = 0;
	private decoderMayHavePending = false;

	constructor(options: SseFrameBufferOptions) {
		this.maxFrameBytes = options.maxFrameBytes;
		this.maxBufferBytes = options.maxBufferBytes;
	}

	/**
	 * True when the buffer holds no partial frame, no carry bytes, and no
	 * incomplete trailing UTF-8 sequence in its streaming TextDecoder.
	 */
	get isClean(): boolean {
		return (
			this.tailBytes === 0 &&
			this.carry.length === 0 &&
			this.parts.length === 0 &&
			!this.decoderMayHavePending
		);
	}

	/**
	 * Feed a chunk of upstream bytes into the buffer and return any complete
	 * SSE frames now available, in order.
	 *
	 * Throws SseLimitError if any extracted frame exceeds maxFrameBytes, or if
	 * the remaining unterminated tail exceeds maxBufferBytes.
	 */
	push(chunk: Uint8Array): string[] {
		const chunkLen = chunk.byteLength;
		if (chunkLen > 0) {
			// Any trailing ASCII byte (< 0x80) flushes incomplete UTF-8 sequences
			// inside TextDecoder immediately.
			this.decoderMayHavePending = (chunk[chunkLen - 1] ?? 0) >= 0x80;
		}
		const decoded = this.decoder.decode(chunk, { stream: true });
		if (decoded.length > 0) {
			this.tailBytes += Buffer.byteLength(decoded, "utf8");
		}

		// Bounded to at most 3 carried-over characters plus this chunk's
		// length, never the whole accumulated buffer.
		const carryLength = this.carry.length;
		const searchText = carryLength === 0 ? decoded : this.carry + decoded;
		const searchLen = searchText.length;

		const frames: string[] = [];
		let searchOffset = 0;
		let decodedConsumed = 0;
		let cursor = 0;

		while (cursor < searchLen) {
			const lf = searchText.indexOf("\n", cursor);
			if (lf === -1) break;
			const after = lf + 1;
			if (after >= searchLen) break;

			const next = searchText.charCodeAt(after);
			let delimEnd: number;
			if (next === 0x0a) {
				delimEnd = after + 1;
			} else if (
				next === 0x0d &&
				after + 1 < searchLen &&
				searchText.charCodeAt(after + 1) === 0x0a
			) {
				delimEnd = after + 2;
			} else {
				cursor = after;
				continue;
			}

			const absIndex =
				lf > searchOffset && searchText.charCodeAt(lf - 1) === 0x0d
					? lf - 1
					: lf;
			const delimiterLength = delimEnd - absIndex;
			const decodedFrameEnd = absIndex - carryLength;

			let frame: string;
			if (decodedFrameEnd >= 0) {
				// Delimiter starts within `decoded`; nothing from `carry`
				// (beyond what is already reflected in `parts`) is part of it.
				const decodedSlice = decoded.slice(decodedConsumed, decodedFrameEnd);
				frame =
					this.parts.length === 0
						? decodedSlice
						: this.parts.join("") + decodedSlice;
			} else {
				// Delimiter starts inside the carried-over tail from a
				// previous push(): materialize the buffered fragments once
				// to find the true cut point.
				const joined = this.parts.join("");
				frame = joined.slice(0, joined.length + decodedFrameEnd);
			}

			// CRITICAL: the cap check applies to every frame as it is
			// extracted, before it is returned to the caller. Checking only
			// the leftover tail (below) would miss a fully-terminated
			// oversized frame that arrived intact within a single push()
			// call, since after extracting it the remaining tail can be
			// small or empty.
			// When the delimiter ends at the exact end of `searchText`, all
			// currently tracked `tailBytes` belong to `frame + delimiter`,
			// avoiding a second UTF-8 byte-length scan.
			const frameBytes =
				delimEnd === searchLen
					? this.tailBytes - delimiterLength
					: Buffer.byteLength(frame, "utf8");
			if (frameBytes > this.maxFrameBytes) {
				throw new SseLimitError(
					`SSE frame of ${frameBytes} bytes exceeds the ${this.maxFrameBytes} byte cap`,
					this.maxFrameBytes,
					frameBytes,
					"sse_frame",
				);
			}

			// Delimiter characters are all ASCII (\r / \n), so the matched
			// string's length equals its encoded byte length; no need to
			// re-encode it just to keep tailBytes accurate.
			this.tailBytes -= frameBytes + delimiterLength;
			frames.push(frame);
			this.parts = [];

			decodedConsumed = delimEnd - carryLength;
			searchOffset = delimEnd;
			cursor = delimEnd;
		}

		const remainder =
			decodedConsumed === 0
				? decoded
				: decodedConsumed === decoded.length
					? ""
					: decoded.slice(decodedConsumed);
		if (remainder.length > 0) {
			this.parts.push(remainder);
		}
		// See the `carry` field comment: this is last3(parts.join("")),
		// computed without ever joining `parts`. The no-frame branch reuses
		// `searchText` rather than rebuilding `this.carry + decoded`: they are
		// the same string (searchText is assigned above and `this.carry` is not
		// reassigned until here), so the second concatenation was redundant.
		this.carry = frames.length > 0 ? remainder.slice(-3) : searchText.slice(-3);

		if (this.tailBytes > this.maxBufferBytes) {
			throw new SseLimitError(
				`Unterminated SSE buffer of ${this.tailBytes} bytes exceeds the ${this.maxBufferBytes} byte cap`,
				this.maxBufferBytes,
				this.tailBytes,
				"sse_tail",
			);
		}

		return frames;
	}

	/**
	 * Return and clear any trailing partial content left in the buffer, e.g.
	 * at stream EOF. This content was never a complete frame, so the
	 * per-frame cap does not apply to it (the tail cap already bounded it on
	 * the most recent push()).
	 *
	 * The tail cap IS rechecked here, after the decoder's final (non-
	 * streaming) decode() call. That final call can append bytes that were
	 * never seen by push(): a multi-byte UTF-8 sequence split by the
	 * underlying transport so only its lead byte(s) arrived is held
	 * internally by TextDecoder in streaming mode (decode() returns "" for
	 * it, so push() never counts it against tailBytes) and is only
	 * materialized, as a replacement character, once flush() calls
	 * decode() without { stream: true }. Skipping the recheck here would
	 * let those trailing bytes bypass the tail cap entirely.
	 */
	flush(): string {
		const tail = this.decoder.decode();
		if (tail.length > 0) {
			this.tailBytes += Buffer.byteLength(tail, "utf8");
			this.parts.push(tail);
		}

		if (this.tailBytes > this.maxBufferBytes) {
			throw new SseLimitError(
				`Unterminated SSE buffer of ${this.tailBytes} bytes exceeds the ${this.maxBufferBytes} byte cap`,
				this.maxBufferBytes,
				this.tailBytes,
				"sse_tail",
			);
		}

		const remainder = this.parts.join("");
		this.parts = [];
		this.carry = "";
		this.tailBytes = 0;
		return remainder;
	}
}
