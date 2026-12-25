const MAX_SAFE_ERROR_TYPE_LENGTH = 64;
const SAFE_ERROR_TYPE = /^[A-Za-z0-9._:-]+$/;
const SAFE_UNSUPPORTED_PARAMETER = /^[A-Za-z][A-Za-z0-9._-]*$/;
const UNSUPPORTED_PARAMETER_PREFIX = "Unsupported parameter:";

export const ANTHROPIC_TRANSIENT_SSE_ERROR_TYPES = [
	"overloaded_error",
	"rate_limit_error",
	"api_error",
] as const;

export type AnthropicTransientSseErrorType =
	(typeof ANTHROPIC_TRANSIENT_SSE_ERROR_TYPES)[number];

const transientErrorTypes = new Set<string>(
	ANTHROPIC_TRANSIENT_SSE_ERROR_TYPES,
);

export const ANTHROPIC_SSE_FRAME_KINDS = [
	"keepalive",
	"structural",
	"meaningful",
	"terminal_delta",
	"message_stop",
	"error",
	"malformed",
	"unknown",
] as const;

export type AnthropicSseFrameKind = (typeof ANTHROPIC_SSE_FRAME_KINDS)[number];

/** Fixed-key, saturating counters safe to attach to structured logs. */
export type AnthropicSseFrameKindCounts = Record<AnthropicSseFrameKind, number>;

export function createAnthropicSseFrameKindCounts(): AnthropicSseFrameKindCounts {
	return {
		keepalive: 0,
		structural: 0,
		meaningful: 0,
		terminal_delta: 0,
		message_stop: 0,
		error: 0,
		malformed: 0,
		unknown: 0,
	};
}

export function incrementAnthropicSseFrameKindCount(
	counts: AnthropicSseFrameKindCounts,
	kind: AnthropicSseFrameKind,
): void {
	switch (kind) {
		case "meaningful":
			counts.meaningful = Math.min(
				Number.MAX_SAFE_INTEGER,
				counts.meaningful + 1,
			);
			return;
		case "structural":
			counts.structural = Math.min(
				Number.MAX_SAFE_INTEGER,
				counts.structural + 1,
			);
			return;
		case "keepalive":
			counts.keepalive = Math.min(
				Number.MAX_SAFE_INTEGER,
				counts.keepalive + 1,
			);
			return;
		case "terminal_delta":
			counts.terminal_delta = Math.min(
				Number.MAX_SAFE_INTEGER,
				counts.terminal_delta + 1,
			);
			return;
		case "message_stop":
			counts.message_stop = Math.min(
				Number.MAX_SAFE_INTEGER,
				counts.message_stop + 1,
			);
			return;
		case "error":
			counts.error = Math.min(Number.MAX_SAFE_INTEGER, counts.error + 1);
			return;
		case "malformed":
			counts.malformed = Math.min(
				Number.MAX_SAFE_INTEGER,
				counts.malformed + 1,
			);
			return;
		case "unknown":
			counts.unknown = Math.min(Number.MAX_SAFE_INTEGER, counts.unknown + 1);
			return;
	}
}

export interface AnthropicSseFrameClassification {
	kind: AnthropicSseFrameKind;
	/** True only for a complete, parsed Anthropic protocol event. */
	validProtocolActivity?: true;
	/**
	 * Content block boundary (#643). "tool_use_start" is a tool call's start,
	 * which carries the generated tool name. "thinking_start" is a thinking or
	 * redacted-thinking block's start: the model is already thinking, though a
	 * summarized block's text arrives later in one burst. "start" is any other
	 * block's start, which can arrive before that block's first token. A
	 * server-side fallback block marks a model switch, not output, so its
	 * start reports nothing.
	 */
	contentBlock?: "tool_use_start" | "thinking_start" | "start" | "stop";
	/** Sanitized nested `error.type`; upstream messages are never retained. */
	errorType?: string;
	/** Sanitized nested machine identifiers; arbitrary values are discarded. */
	errorCode?: string;
	errorParameter?: string;
	/** Epoch seconds the error says its limit lifts at. */
	errorResetsAt?: number;
	transientErrorType?: AnthropicTransientSseErrorType;
	/** Allowlisted unsupported field identifier; arbitrary error text is discarded. */
	unsupportedParameter?: string;
	/** Sanitized boolean only; no upstream error text leaves the classifier. */
	contextOverflow?: true;
	/** True only for the canonical nested context-length error code. */
	authoritativeContextOverflow?: true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function safeErrorType(value: unknown): string | undefined {
	if (
		typeof value !== "string" ||
		value.length === 0 ||
		value.length > MAX_SAFE_ERROR_TYPE_LENGTH ||
		!SAFE_ERROR_TYPE.test(value)
	) {
		return undefined;
	}
	return value;
}

function safeParameterIdentifier(value: unknown): string | undefined {
	return typeof value === "string" &&
		value.length > 0 &&
		value.length <= MAX_SAFE_ERROR_TYPE_LENGTH &&
		SAFE_UNSUPPORTED_PARAMETER.test(value)
		? value
		: undefined;
}

function safeUnsupportedParameter(value: unknown): string | undefined {
	if (
		typeof value !== "string" ||
		!value.startsWith(UNSUPPORTED_PARAMETER_PREFIX)
	) {
		return undefined;
	}
	let parameter = value.slice(UNSUPPORTED_PARAMETER_PREFIX.length).trim();
	if (parameter.endsWith(".")) parameter = parameter.slice(0, -1).trim();
	const first = parameter[0];
	const last = parameter.at(-1);
	if ((first === '"' || first === "'" || first === "`") && last === first) {
		parameter = parameter.slice(1, -1);
	}
	if (
		parameter.length === 0 ||
		parameter.length > MAX_SAFE_ERROR_TYPE_LENGTH ||
		!SAFE_UNSUPPORTED_PARAMETER.test(parameter)
	) {
		return undefined;
	}
	return parameter;
}

function classifyContentDelta(
	parsed: Record<string, unknown>,
): AnthropicSseFrameKind {
	if (!isRecord(parsed.delta)) return "malformed";
	const deltaType =
		typeof parsed.delta.type === "string" ? parsed.delta.type : undefined;
	if (!deltaType) return "malformed";

	switch (deltaType) {
		case "text_delta":
			return typeof parsed.delta.text === "string" &&
				parsed.delta.text.length > 0
				? "meaningful"
				: "structural";
		case "thinking_delta":
			return typeof parsed.delta.thinking === "string" &&
				parsed.delta.thinking.length > 0
				? "meaningful"
				: "structural";
		case "input_json_delta":
			return typeof parsed.delta.partial_json === "string" &&
				parsed.delta.partial_json.length > 0
				? "meaningful"
				: "structural";
		case "encrypted_content_delta":
		case "encrypted_reasoning_delta":
		case "redacted_thinking_delta":
		case "signature_delta":
			// Anthropic emits this integrity signature immediately before the
			// thinking block stops. With `display=omitted`, Opus can emit an empty
			// thinking delta followed only by this metadata, so it proves protocol
			// activity but not client-visible/commit-worthy model progress.
			return "structural";
		default: {
			// Future content delta types are a conservative commitment/progress
			// boundary when they carry any non-empty field. This avoids timing out a
			// valid protocol extension merely because the proxy predates it.
			const hasContent = Object.entries(parsed.delta).some(
				([key, value]) =>
					key !== "type" &&
					key !== "signature" &&
					key !== "encrypted_content" &&
					key !== "encrypted_reasoning" &&
					value !== null &&
					value !== undefined &&
					(typeof value !== "string" || value.length > 0),
			);
			return hasContent ? "meaningful" : "structural";
		}
	}
}

export interface ParsedAnthropicSseFrame {
	classification: AnthropicSseFrameClassification;
	eventType: string | undefined;
	eventFieldSeen: boolean;
	commentSeen: boolean;
	hasData: boolean;
	parsed: unknown;
	dataJsonParsed: boolean;
}

/**
 * Parse and classify one already-bounded Anthropic SSE frame in a single pass,
 * returning both the protocol classification and the parsed JSON payload so
 * downstream observers (liveness, terminal recovery, outcome tracker, usage
 * collector) never re-scan lines or re-run `JSON.parse()` on the same frame.
 */
const CLS_KEEPALIVE_ONLY: AnthropicSseFrameClassification = Object.freeze({
	kind: "keepalive",
});
const CLS_KEEPALIVE_VALID: AnthropicSseFrameClassification = Object.freeze({
	kind: "keepalive",
	validProtocolActivity: true,
});
const CLS_MALFORMED: AnthropicSseFrameClassification = Object.freeze({
	kind: "malformed",
});
const CLS_STRUCTURAL_VALID: AnthropicSseFrameClassification = Object.freeze({
	kind: "structural",
	validProtocolActivity: true,
});
const CLS_STRUCTURAL_START: AnthropicSseFrameClassification = Object.freeze({
	kind: "structural",
	validProtocolActivity: true,
	contentBlock: "start",
});
const CLS_STRUCTURAL_TOOL_USE_START: AnthropicSseFrameClassification =
	Object.freeze({
		kind: "structural",
		validProtocolActivity: true,
		contentBlock: "tool_use_start",
	});
const CLS_STRUCTURAL_THINKING_START: AnthropicSseFrameClassification =
	Object.freeze({
		kind: "structural",
		validProtocolActivity: true,
		contentBlock: "thinking_start",
	});
const CLS_STRUCTURAL_STOP: AnthropicSseFrameClassification = Object.freeze({
	kind: "structural",
	validProtocolActivity: true,
	contentBlock: "stop",
});
const CLS_MEANINGFUL_VALID: AnthropicSseFrameClassification = Object.freeze({
	kind: "meaningful",
	validProtocolActivity: true,
});
const CLS_TERMINAL_DELTA_VALID: AnthropicSseFrameClassification = Object.freeze(
	{
		kind: "terminal_delta",
		validProtocolActivity: true,
	},
);
const CLS_MESSAGE_STOP_VALID: AnthropicSseFrameClassification = Object.freeze({
	kind: "message_stop",
	validProtocolActivity: true,
});
const CLS_UNKNOWN_VALID: AnthropicSseFrameClassification = Object.freeze({
	kind: "unknown",
	validProtocolActivity: true,
});

export function parseAndClassifyAnthropicSseFrame(
	rawFrame: string,
): ParsedAnthropicSseFrame {
	let eventType: string | undefined;
	let firstDataLine: string | undefined;
	let extraDataLines: string[] | undefined;
	let eventFieldSeen = false;
	let commentSeen = false;
	let hasProtocolField = false;
	let keepaliveOnly = true;

	// Scan lines in a single pass with indexOf("\n") instead of rawFrame.split(/\r?\n/)
	// and a dataLines array; 99.9%+ of Anthropic SSE frames have one `event:` and
	// one `data:` line, so this avoids RegExp, array, and join() allocations.
	const len = rawFrame.length;
	let lineStart = 0;
	while (lineStart <= len) {
		const nl = rawFrame.indexOf("\n", lineStart);
		const lineEnd = nl === -1 ? len : nl;
		// Only strip \r immediately preceding \n (matching /\r?\n/), never a
		// lone trailing \r at EOF.
		const contentEnd =
			nl !== -1 &&
			lineEnd > lineStart &&
			rawFrame.charCodeAt(lineEnd - 1) === 0x0d
				? lineEnd - 1
				: lineEnd;
		const lineLen = contentEnd - lineStart;

		if (lineLen > 0) {
			if (rawFrame.charCodeAt(lineStart) === 0x3a) {
				commentSeen = true;
			} else {
				keepaliveOnly = false;
				const colonRaw = rawFrame.indexOf(":", lineStart);
				const colon = colonRaw === -1 || colonRaw >= contentEnd ? -1 : colonRaw;
				const fieldEnd = colon === -1 ? contentEnd : colon;
				const fieldLen = fieldEnd - lineStart;

				if (fieldLen === 5 && rawFrame.startsWith("event", lineStart)) {
					eventFieldSeen = true;
					hasProtocolField = true;
					let valStart = colon === -1 ? contentEnd : colon + 1;
					if (valStart < contentEnd && rawFrame.charCodeAt(valStart) === 0x20) {
						valStart++;
					}
					eventType = rawFrame.slice(valStart, contentEnd);
				} else if (fieldLen === 4 && rawFrame.startsWith("data", lineStart)) {
					hasProtocolField = true;
					let valStart = colon === -1 ? contentEnd : colon + 1;
					if (valStart < contentEnd && rawFrame.charCodeAt(valStart) === 0x20) {
						valStart++;
					}
					const value = rawFrame.slice(valStart, contentEnd);
					if (firstDataLine === undefined) {
						firstDataLine = value;
					} else if (extraDataLines === undefined) {
						extraDataLines = [firstDataLine, value];
					} else {
						extraDataLines.push(value);
					}
				}
			}
		}

		if (nl === -1) break;
		lineStart = nl + 1;
	}

	const hasData = firstDataLine !== undefined;

	if (!hasProtocolField) {
		return {
			classification: keepaliveOnly ? CLS_KEEPALIVE_ONLY : CLS_MALFORMED,
			eventType,
			eventFieldSeen,
			commentSeen,
			hasData,
			parsed: undefined,
			dataJsonParsed: false,
		};
	}
	if (!hasData) {
		return {
			classification: CLS_MALFORMED,
			eventType,
			eventFieldSeen,
			commentSeen,
			hasData,
			parsed: undefined,
			dataJsonParsed: false,
		};
	}

	let parsed: unknown;
	let dataJsonParsed = false;
	try {
		parsed = JSON.parse(
			extraDataLines ? extraDataLines.join("\n") : (firstDataLine as string),
		) as unknown;
		dataJsonParsed = true;
	} catch {
		return {
			classification: CLS_MALFORMED,
			eventType,
			eventFieldSeen,
			commentSeen,
			hasData,
			parsed: undefined,
			dataJsonParsed: false,
		};
	}

	let classification: AnthropicSseFrameClassification;
	if (!isRecord(parsed)) {
		classification = CLS_MALFORMED;
	} else {
		const dataType = typeof parsed.type === "string" ? parsed.type : undefined;
		if (!dataType || (eventType !== undefined && eventType !== dataType)) {
			classification = CLS_MALFORMED;
		} else {
			const resolvedType = eventType ?? dataType;
			switch (resolvedType) {
				case "content_block_delta": {
					const kind = classifyContentDelta(parsed);
					classification =
						kind === "meaningful"
							? CLS_MEANINGFUL_VALID
							: kind === "structural"
								? CLS_STRUCTURAL_VALID
								: CLS_MALFORMED;
					break;
				}
				case "ping":
					classification = CLS_KEEPALIVE_VALID;
					break;
				case "content_block_start":
					if (!isRecord(parsed.content_block)) {
						classification = CLS_MALFORMED;
					} else {
						switch (parsed.content_block.type) {
							case "fallback":
								classification = CLS_STRUCTURAL_VALID;
								break;
							case "tool_use":
							case "server_tool_use":
								classification = CLS_STRUCTURAL_TOOL_USE_START;
								break;
							case "thinking":
							case "redacted_thinking":
								classification = CLS_STRUCTURAL_THINKING_START;
								break;
							default:
								classification = CLS_STRUCTURAL_START;
								break;
						}
					}
					break;
				case "content_block_stop":
					classification = CLS_STRUCTURAL_STOP;
					break;
				case "message_start": {
					const message = isRecord(parsed.message) ? parsed.message : undefined;
					classification = !message
						? CLS_MALFORMED
						: message.stop_reason !== null && message.stop_reason !== undefined
							? CLS_TERMINAL_DELTA_VALID
							: CLS_STRUCTURAL_VALID;
					break;
				}
				case "message_delta":
					classification = !isRecord(parsed.delta)
						? CLS_MALFORMED
						: parsed.delta.stop_reason !== null &&
								parsed.delta.stop_reason !== undefined
							? CLS_TERMINAL_DELTA_VALID
							: CLS_STRUCTURAL_VALID;
					break;
				case "message_stop":
					classification = CLS_MESSAGE_STOP_VALID;
					break;
				case "error": {
					const nestedError = isRecord(parsed.error) ? parsed.error : undefined;
					if (
						!nestedError ||
						typeof nestedError.type !== "string" ||
						nestedError.type.length === 0
					) {
						classification = CLS_MALFORMED;
					} else {
						const errorType = safeErrorType(nestedError.type);
						const transientErrorType =
							errorType && transientErrorTypes.has(errorType)
								? (errorType as AnthropicTransientSseErrorType)
								: undefined;
						const errorCode = safeErrorType(nestedError.code);
						const errorParameter = safeParameterIdentifier(
							nestedError.param ?? nestedError.parameter,
						);
						const unsupportedParameter = safeUnsupportedParameter(
							nestedError.message,
						);
						const authoritativeContextOverflow =
							errorCode === "context_length_exceeded";
						const contextOverflow =
							authoritativeContextOverflow ||
							(typeof nestedError.message === "string" &&
								/^Prompt is too long\. Codex reported:/i.test(
									nestedError.message,
								));
						classification = {
							kind: "error",
							validProtocolActivity: true,
							...(errorType ? { errorType } : {}),
							...(errorCode ? { errorCode } : {}),
							...(errorParameter ? { errorParameter } : {}),
							...(Number.isSafeInteger(nestedError.resets_at)
								? { errorResetsAt: nestedError.resets_at as number }
								: {}),
							...(transientErrorType ? { transientErrorType } : {}),
							...(unsupportedParameter ? { unsupportedParameter } : {}),
							...(contextOverflow ? { contextOverflow: true as const } : {}),
							...(authoritativeContextOverflow
								? { authoritativeContextOverflow: true as const }
								: {}),
						};
					}
					break;
				}
				default:
					classification = CLS_UNKNOWN_VALID;
					break;
			}
		}
	}

	return {
		classification,
		eventType,
		eventFieldSeen,
		commentSeen,
		hasData,
		parsed,
		dataJsonParsed,
	};
}

const FAST_DELTA_ENCODER = new TextEncoder();
const FAST_DELTA_EVENT_LINE = FAST_DELTA_ENCODER.encode(
	"event: content_block_delta",
);
const FAST_DELTA_DATA_PREFIX = FAST_DELTA_ENCODER.encode("data:");
const FAST_DELTA_TYPE_KEY = FAST_DELTA_ENCODER.encode('"type"');
const FAST_DELTA_TYPE_VAL = FAST_DELTA_ENCODER.encode('"content_block_delta"');
const FAST_DELTA_INDEX_KEY = FAST_DELTA_ENCODER.encode('"index"');
const FAST_DELTA_DELTA_KEY = FAST_DELTA_ENCODER.encode('"delta"');
const FAST_DELTA_TEXT_TYPE = FAST_DELTA_ENCODER.encode('"text_delta"');
const FAST_DELTA_TEXT_KEY = FAST_DELTA_ENCODER.encode('"text"');
const FAST_DELTA_THINKING_TYPE = FAST_DELTA_ENCODER.encode('"thinking_delta"');
const FAST_DELTA_THINKING_KEY = FAST_DELTA_ENCODER.encode('"thinking"');
const FAST_DELTA_JSON_TYPE = FAST_DELTA_ENCODER.encode('"input_json_delta"');
const FAST_DELTA_JSON_KEY = FAST_DELTA_ENCODER.encode('"partial_json"');

function matchAsciiBytes(
	buf: Uint8Array,
	needle: Uint8Array,
	offset: number,
	len: number,
): boolean {
	const nLen = needle.byteLength;
	if (offset + nLen > len) return false;
	for (let i = 0; i < nLen; i++) {
		if (buf[offset + i] !== needle[i]) return false;
	}
	return true;
}

/**
 * Strict, RFC-8259-exact byte recognizer for chunks made entirely of one or
 * more complete, bounded, pure-ASCII `content_block_delta` SSE frames with a
 * non-empty `text_delta`, `thinking_delta`, or `input_json_delta` payload and
 * no extra fields (`usage`, `message`, etc.).
 *
 * Returns the exact frame count (>= 1) when 100% of `chunk` matches, or `0` to
 * fall back to the full `SseFrameBuffer` + `TextDecoder` + `JSON.parse` path
 * on any non-ASCII byte, `\uXXXX` escape, empty payload, split frame, extra
 * key, oversized frame, or other event type.
 */
export function scanFastMeaningfulContentDeltaChunk(
	chunk: Uint8Array,
	maxFrameBytes: number,
): number {
	const len = chunk.byteLength;
	if (len < 64 || chunk[0] !== 0x65 || chunk[len - 1] !== 0x0a) return 0;
	// O(1) suffix guard: reject mid-frame TCP splits and non-`}}` frames before
	// scanning a single byte of multi-frame chunks.
	const endsLfLf =
		chunk[len - 2] === 0x0a &&
		chunk[len - 3] === 0x7d &&
		chunk[len - 4] === 0x7d;
	const endsCrLfCrLf =
		!endsLfLf &&
		chunk[len - 2] === 0x0d &&
		chunk[len - 3] === 0x0a &&
		chunk[len - 4] === 0x0d &&
		chunk[len - 5] === 0x7d &&
		chunk[len - 6] === 0x7d;
	const endsMixed =
		!endsLfLf &&
		!endsCrLfCrLf &&
		((chunk[len - 2] === 0x0a &&
			chunk[len - 3] === 0x0d &&
			chunk[len - 4] === 0x7d &&
			chunk[len - 5] === 0x7d) ||
			(chunk[len - 2] === 0x0d &&
				chunk[len - 3] === 0x0a &&
				chunk[len - 4] === 0x7d &&
				chunk[len - 5] === 0x7d));
	if (!endsLfLf && !endsCrLfCrLf && !endsMixed) return 0;

	let pos = 0;
	let count = 0;

	while (pos < len) {
		const frameStart = pos;
		// Line 1: `event: content_block_delta\r?\n`
		if (!matchAsciiBytes(chunk, FAST_DELTA_EVENT_LINE, pos, len)) return 0;
		pos += FAST_DELTA_EVENT_LINE.byteLength;
		if (pos < len && chunk[pos] === 0x0d) pos++;
		if (pos >= len || chunk[pos] !== 0x0a) return 0;
		pos++;

		// Line 2: `data: ?{`
		if (!matchAsciiBytes(chunk, FAST_DELTA_DATA_PREFIX, pos, len)) return 0;
		pos += FAST_DELTA_DATA_PREFIX.byteLength;
		if (pos < len && chunk[pos] === 0x20) pos++;
		if (pos >= len || chunk[pos] !== 0x7b) return 0; // '{'
		pos++;
		if (pos < len && chunk[pos] === 0x20) pos++;

		// `"type": "content_block_delta",`
		if (!matchAsciiBytes(chunk, FAST_DELTA_TYPE_KEY, pos, len)) return 0;
		pos += FAST_DELTA_TYPE_KEY.byteLength;
		if (pos < len && chunk[pos] === 0x20) pos++;
		if (pos >= len || chunk[pos] !== 0x3a) return 0; // ':'
		pos++;
		if (pos < len && chunk[pos] === 0x20) pos++;
		if (!matchAsciiBytes(chunk, FAST_DELTA_TYPE_VAL, pos, len)) return 0;
		pos += FAST_DELTA_TYPE_VAL.byteLength;
		if (pos < len && chunk[pos] === 0x20) pos++;
		if (pos >= len || chunk[pos] !== 0x2c) return 0; // ','
		pos++;
		if (pos < len && chunk[pos] === 0x20) pos++;

		// Optional `"index": <strict non-negative integer>,`
		if (matchAsciiBytes(chunk, FAST_DELTA_INDEX_KEY, pos, len)) {
			pos += FAST_DELTA_INDEX_KEY.byteLength;
			if (pos < len && chunk[pos] === 0x20) pos++;
			if (pos >= len || chunk[pos] !== 0x3a) return 0; // ':'
			pos++;
			if (pos < len && chunk[pos] === 0x20) pos++;
			if (pos >= len) return 0;
			const firstDigit = chunk[pos] as number;
			if (firstDigit === 0x30) {
				pos++;
			} else if (firstDigit >= 0x31 && firstDigit <= 0x39) {
				pos++;
				while (
					pos < len &&
					(chunk[pos] as number) >= 0x30 &&
					(chunk[pos] as number) <= 0x39
				) {
					pos++;
				}
			} else {
				return 0;
			}
			if (pos < len && chunk[pos] === 0x20) pos++;
			if (pos >= len || chunk[pos] !== 0x2c) return 0; // ','
			pos++;
			if (pos < len && chunk[pos] === 0x20) pos++;
		}

		// `"delta": {"type":`
		if (!matchAsciiBytes(chunk, FAST_DELTA_DELTA_KEY, pos, len)) return 0;
		pos += FAST_DELTA_DELTA_KEY.byteLength;
		if (pos < len && chunk[pos] === 0x20) pos++;
		if (pos >= len || chunk[pos] !== 0x3a) return 0; // ':'
		pos++;
		if (pos < len && chunk[pos] === 0x20) pos++;
		if (pos >= len || chunk[pos] !== 0x7b) return 0; // '{'
		pos++;
		if (pos < len && chunk[pos] === 0x20) pos++;
		if (!matchAsciiBytes(chunk, FAST_DELTA_TYPE_KEY, pos, len)) return 0;
		pos += FAST_DELTA_TYPE_KEY.byteLength;
		if (pos < len && chunk[pos] === 0x20) pos++;
		if (pos >= len || chunk[pos] !== 0x3a) return 0; // ':'
		pos++;
		if (pos < len && chunk[pos] === 0x20) pos++;

		// One of the three hot meaningful delta types + matching payload key
		let payloadKey: Uint8Array;
		if (matchAsciiBytes(chunk, FAST_DELTA_TEXT_TYPE, pos, len)) {
			pos += FAST_DELTA_TEXT_TYPE.byteLength;
			payloadKey = FAST_DELTA_TEXT_KEY;
		} else if (matchAsciiBytes(chunk, FAST_DELTA_THINKING_TYPE, pos, len)) {
			pos += FAST_DELTA_THINKING_TYPE.byteLength;
			payloadKey = FAST_DELTA_THINKING_KEY;
		} else if (matchAsciiBytes(chunk, FAST_DELTA_JSON_TYPE, pos, len)) {
			pos += FAST_DELTA_JSON_TYPE.byteLength;
			payloadKey = FAST_DELTA_JSON_KEY;
		} else {
			return 0;
		}
		if (pos < len && chunk[pos] === 0x20) pos++;
		if (pos >= len || chunk[pos] !== 0x2c) return 0; // ','
		pos++;
		if (pos < len && chunk[pos] === 0x20) pos++;
		if (!matchAsciiBytes(chunk, payloadKey, pos, len)) return 0;
		pos += payloadKey.byteLength;
		if (pos < len && chunk[pos] === 0x20) pos++;
		if (pos >= len || chunk[pos] !== 0x3a) return 0; // ':'
		pos++;
		if (pos < len && chunk[pos] === 0x20) pos++;
		if (pos >= len || chunk[pos] !== 0x22) return 0; // opening '"'
		pos++;

		// Strict RFC 8259 non-empty ASCII JSON string (non-ASCII and \uXXXX fall back)
		let hasChar = false;
		while (pos < len) {
			const b = chunk[pos] as number;
			if (b === 0x22) break; // closing '"'
			if (b === 0x5c) {
				pos++;
				if (pos >= len) return 0;
				const esc = chunk[pos] as number;
				if (
					esc === 0x22 ||
					esc === 0x5c ||
					esc === 0x2f ||
					esc === 0x62 ||
					esc === 0x66 ||
					esc === 0x6e ||
					esc === 0x72 ||
					esc === 0x74
				) {
					pos++;
					hasChar = true;
					continue;
				}
				return 0;
			}
			if (b < 0x20 || b >= 0x80) return 0;
			pos++;
			hasChar = true;
		}
		if (!hasChar || pos >= len || chunk[pos] !== 0x22) return 0;
		pos++; // closing '"'

		// Closing `}}` with no extra keys
		if (pos + 2 > len || chunk[pos] !== 0x7d || chunk[pos + 1] !== 0x7d) {
			return 0;
		}
		pos += 2;

		if (pos - frameStart > maxFrameBytes) return 0;

		// Blank-line SSE frame delimiter (`\r?\n\r?\n`)
		if (pos < len && chunk[pos] === 0x0d) pos++;
		if (pos >= len || chunk[pos] !== 0x0a) return 0;
		pos++;
		if (pos < len && chunk[pos] === 0x0d) pos++;
		if (pos >= len || chunk[pos] !== 0x0a) return 0;
		pos++;

		count++;
	}

	return count;
}

/**
 * Classify one already-bounded Anthropic SSE frame without retaining payload
 * text. Callers own byte/frame limits through their incremental frame buffer.
 */
export function classifyAnthropicSseFrame(
	rawFrame: string,
): AnthropicSseFrameClassification {
	return parseAndClassifyAnthropicSseFrame(rawFrame).classification;
}
