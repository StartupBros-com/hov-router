/**
 * SSE rate-limit sniffer — observes mid-stream `event: error` frames that
 * carry a `"type": "rate_limit_error"` or `"type": "overloaded_error"` payload
 * and fires a one-shot signal so the main thread can mark the account rate-limited.
 *
 * Why this exists: the top-level `!isStream` guard in `response-processor.ts`
 * was removed so streaming 429 responses with `text/event-stream` bodies do
 * trigger failover (see issue #114, fix in `edd26da`). But Anthropic (and
 * every other SSE-shaped Claude provider) also emits rate-limit errors
 * partway through an otherwise-healthy stream when a user bursts over the
 * window mid-response. Those never hit the processProxyResponse path
 * because the upstream response status is 200; the rate-limit signal is
 * smuggled as an `event: error` SSE frame in the body.
 *
 * Design choices:
 *
 * 1. **Line-anchored regex requiring `event: error`.** The pattern requires
 *    the SSE frame to start with `event: error` (at the start of the buffer
 *    or after a line boundary) before matching the JSON type field. This
 *    prevents false positives from content that contains the quoted key-value
 *    pair literally inside a normal message body.
 *
 * 2. **`rate_limit_error` and `overloaded_error` (Anthropic-shape providers
 *    only).** Both trigger a short probe cooldown so the account is bypassed
 *    while the overload persists. `overloaded_error` is only enabled for
 *    Anthropic and claude-oauth providers — other OpenAI-compatible providers
 *    do not emit this error type in the same SSE envelope and we should not
 *    misfire on their content. `api_error` is always excluded — it is
 *    request-scoped (server bug, not a quota/capacity issue) and marking an
 *    account for an api_error would cause spurious failovers on transient
 *    server faults.
 *
 * 3. **Bounded rolling buffer (16KB).** Most SSE frames are <1KB, and the
 *    error envelope is <500 bytes. A 16KB window is generous enough to
 *    handle frame boundaries split across many small TCP chunks while
 *    keeping memory flat for multi-megabyte streams.
 *
 * 4. **One-shot.** After firing, `feed()` short-circuits to `false` so the
 *    main thread never double-marks an account within a single request.
 */

// Providers that emit `overloaded_error` in the Anthropic SSE error envelope.
const ANTHROPIC_SHAPE_PROVIDERS = new Set(["anthropic", "claude-oauth"]);

const MAX_BUFFER_BYTES = 16 * 1024;

// Line-anchored: require `event: error` at start of buffer or after a line
// boundary before matching the JSON type field in the subsequent ≤500 bytes.
// match[1] = line-anchor group, match[2] = captured error type.
const RATE_LIMIT_MARKER_ANTHROPIC =
	/(^|\r?\n)event:\s*error[\s\S]{0,500}?"type"\s*:\s*"(rate_limit_error|overloaded_error)"/;
const RATE_LIMIT_MARKER_GENERIC =
	/(^|\r?\n)event:\s*error[\s\S]{0,500}?"type"\s*:\s*"(rate_limit_error)"/;

// Keeps active-buffer mode armed while an `event: error` candidate remains in
// the rolling window or an `event:` line ends with trailing whitespace at EOF.
const ACTIVE_RETAIN_PATTERN = /(^|\r?\n)event:\s*(?:error|\s*$)/;

// Byte-level idle DFA states for `(^|\r?\n)event:\s*error`.
// Normal SSE traffic (`event: content_block_delta`, `data: ...`) stays in this
// zero-allocation byte scanner using native `Uint8Array.indexOf(0x0a)` jumps
// and only allocates a TextDecoder + rolling regex buffer when an `event: error`
// (or ambiguous `event:` + newline/non-ASCII whitespace or leading UTF-8 BOM)
// candidate is actually encountered.
const STATE_SKIP_LINE = 0;
const STATE_E = 1;
const STATE_V = 2;
const STATE_E2 = 3;
const STATE_N = 4;
const STATE_T = 5;
const STATE_COLON = 6;
const STATE_WS = 7;
const STATE_ERR_R1 = 8;
const STATE_ERR_R2 = 9;
const STATE_ERR_O = 10;
const STATE_ERR_R3 = 11;

export interface SseRateLimitSniffer {
	/**
	 * Feed an outgoing stream chunk. Returns `true` exactly once — on the
	 * first chunk where the rolling buffer contains a rate-limit or overload
	 * error marker — and `false` on every subsequent call.
	 */
	feed(chunk: Uint8Array): boolean;

	/**
	 * True while the sniffer is buffering a potential `event: error` sequence
	 * across chunk boundaries.
	 */
	readonly isActive?: boolean;

	/**
	 * Advance idle stream-start state for a clean line-terminated chunk already
	 * proven by the caller to contain no `event: error` lines and no leading BOM.
	 */
	noteCleanLineTerminatedChunk?(): void;

	/**
	 * The error type that caused the sniffer to fire. Set to the matched
	 * error type string on the first `feed()` call that returns `true`.
	 * Remains `null` if the sniffer has not fired yet.
	 */
	firedReason: "rate_limit_error" | "overloaded_error" | null;

	/** Epoch seconds the matched frame states before its type, if it does. */
	errorResetsAt?: number;
}

export interface SseRateLimitSnifferOptions {
	/** Provider name (e.g. "anthropic", "claude-oauth", "openai-compatible"). */
	provider: string;
}

/**
 * Create a stateful sniffer. One instance per streaming request.
 *
 * Pass `{ provider }` to enable provider-specific error detection.
 * `overloaded_error` is only matched for Anthropic-shape providers
 * ("anthropic", "claude-oauth"); all other providers only match
 * `rate_limit_error`.
 */
export function createSseRateLimitSniffer(
	opts: SseRateLimitSnifferOptions,
): SseRateLimitSniffer {
	const markerRegex = ANTHROPIC_SHAPE_PROVIDERS.has(opts.provider)
		? RATE_LIMIT_MARKER_ANTHROPIC
		: RATE_LIMIT_MARKER_GENERIC;

	let decoder: TextDecoder | null = null;
	let buffer = "";
	let fired = false;
	let active = false;
	let atStreamStart = true;
	let state = STATE_E;

	const feedActive = (slice: Uint8Array, lastChunkByte: number): boolean => {
		if (slice.byteLength > 0) {
			buffer += decoder?.decode(slice, { stream: true }) ?? "";

			// Keep the buffer bounded. We trim from the front to preserve
			// the most recent bytes, which is where an in-progress error
			// frame would be accumulating. Prepend a synthetic newline so
			// the line-anchor `(^|\r?\n)` still matches `event: error` at
			// the trimmed boundary.
			if (buffer.length > MAX_BUFFER_BYTES) {
				buffer = `\n${buffer.slice(buffer.length - MAX_BUFFER_BYTES)}`;
			}
		}

		const match = markerRegex.exec(buffer);
		if (match) {
			fired = true;
			const resetsAt = /"resets_at":(\d+)/.exec(match[0])?.[1];
			if (resetsAt) sniffer.errorResetsAt = Number(resetsAt);
			// match[2] is the first capture group inside the typePattern alternation
			// (match[1] is the line-anchor group).
			sniffer.firedReason = match[2] as "rate_limit_error" | "overloaded_error";
			// Release the buffer; we won't need it again.
			buffer = "";
			decoder = null;
			active = false;
			return true;
		}

		// When the chunk ended on an ASCII newline, the UTF-8 decoder has no
		// buffered continuation state and the next chunk starts at a fresh line.
		// If no `event: error` or dangling `event:\s*` remains in the rolling
		// buffer, drop back to the zero-allocation byte scanner.
		if (lastChunkByte === 0x0a && !ACTIVE_RETAIN_PATTERN.test(buffer)) {
			active = false;
			buffer = "";
			decoder = null;
			state = STATE_E;
		}

		return false;
	};

	const activate = (
		prefix: string,
		chunk: Uint8Array,
		offset: number,
	): boolean => {
		active = true;
		buffer = prefix;
		decoder = new TextDecoder("utf-8", { fatal: false });
		return feedActive(
			offset === 0 ? chunk : chunk.subarray(offset),
			chunk[chunk.byteLength - 1] ?? -1,
		);
	};

	const sniffer: SseRateLimitSniffer = {
		firedReason: null,

		get isActive(): boolean {
			return active;
		},

		noteCleanLineTerminatedChunk(): void {
			if (fired || active) return;
			atStreamStart = false;
			state = STATE_E;
		},

		feed(chunk: Uint8Array): boolean {
			const len = chunk.byteLength;
			if (fired || len === 0) return false;

			if (active) {
				return feedActive(chunk, chunk[len - 1] ?? -1);
			}

			if (atStreamStart) {
				atStreamStart = false;
				// Leading UTF-8 BOM (0xEF 0xBB 0xBF) is stripped by TextDecoder,
				// so `event: error` immediately after a BOM matches `^`.
				if (chunk[0] === 0xef) {
					return activate("", chunk, 0);
				}
			}

			let i = 0;
			while (i < len) {
				if (state === STATE_SKIP_LINE) {
					const nl = chunk.indexOf(0x0a, i);
					if (nl === -1) return false;
					state = STATE_E;
					i = nl + 1;
					continue;
				}

				const b = chunk[i];
				if (state === STATE_WS) {
					if (
						b === 0x20 ||
						b === 0x09 ||
						b === 0x0d ||
						b === 0x0b ||
						b === 0x0c
					) {
						i++;
						continue;
					}
					if (b === 0x65) {
						state = STATE_ERR_R1;
						i++;
						continue;
					}
					if (b === 0x0a || (b !== undefined && b >= 0x80)) {
						return activate("\nevent: ", chunk, i);
					}
					state = STATE_SKIP_LINE;
					i++;
					continue;
				}

				if (b === 0x0a) {
					state = STATE_E;
					i++;
					continue;
				}

				switch (state) {
					case STATE_E:
						state = b === 0x65 ? STATE_V : STATE_SKIP_LINE;
						break;
					case STATE_V:
						state = b === 0x76 ? STATE_E2 : STATE_SKIP_LINE;
						break;
					case STATE_E2:
						state = b === 0x65 ? STATE_N : STATE_SKIP_LINE;
						break;
					case STATE_N:
						state = b === 0x6e ? STATE_T : STATE_SKIP_LINE;
						break;
					case STATE_T:
						state = b === 0x74 ? STATE_COLON : STATE_SKIP_LINE;
						break;
					case STATE_COLON:
						state = b === 0x3a ? STATE_WS : STATE_SKIP_LINE;
						break;
					case STATE_ERR_R1:
						state = b === 0x72 ? STATE_ERR_R2 : STATE_SKIP_LINE;
						break;
					case STATE_ERR_R2:
						state = b === 0x72 ? STATE_ERR_O : STATE_SKIP_LINE;
						break;
					case STATE_ERR_O:
						state = b === 0x6f ? STATE_ERR_R3 : STATE_SKIP_LINE;
						break;
					case STATE_ERR_R3:
						if (b === 0x72) {
							return activate("\nevent: error", chunk, i + 1);
						}
						state = STATE_SKIP_LINE;
						break;
				}
				i++;
			}

			return false;
		},
	};

	return sniffer;
}
