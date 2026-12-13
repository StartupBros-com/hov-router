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
	counts[kind] = Math.min(Number.MAX_SAFE_INTEGER, counts[kind] + 1);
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

/**
 * Classify one already-bounded Anthropic SSE frame without retaining payload
 * text. Callers own byte/frame limits through their incremental frame buffer.
 */
export function classifyAnthropicSseFrame(
	rawFrame: string,
): AnthropicSseFrameClassification {
	let eventType: string | undefined;
	let firstDataLine: string | undefined;
	let extraDataLines: string[] | undefined;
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

		if (lineLen > 0 && rawFrame.charCodeAt(lineStart) !== 0x3a) {
			keepaliveOnly = false;
			const colonRaw = rawFrame.indexOf(":", lineStart);
			const colon = colonRaw === -1 || colonRaw >= contentEnd ? -1 : colonRaw;
			const fieldEnd = colon === -1 ? contentEnd : colon;
			const fieldLen = fieldEnd - lineStart;

			if (fieldLen === 5 && rawFrame.startsWith("event", lineStart)) {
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

		if (nl === -1) break;
		lineStart = nl + 1;
	}

	if (!hasProtocolField) {
		return { kind: keepaliveOnly ? "keepalive" : "malformed" };
	}
	if (firstDataLine === undefined) {
		return { kind: "malformed" };
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(
			extraDataLines ? extraDataLines.join("\n") : firstDataLine,
		) as unknown;
	} catch {
		return { kind: "malformed" };
	}
	if (!isRecord(parsed)) return { kind: "malformed" };

	const dataType = typeof parsed.type === "string" ? parsed.type : undefined;
	if (!dataType || (eventType !== undefined && eventType !== dataType)) {
		return { kind: "malformed" };
	}
	const resolvedType = eventType ?? dataType;

	switch (resolvedType) {
		case "ping":
			return { kind: "keepalive", validProtocolActivity: true };
		case "content_block_start":
			if (!isRecord(parsed.content_block)) return { kind: "malformed" };
			switch (parsed.content_block.type) {
				case "fallback":
					return { kind: "structural", validProtocolActivity: true };
				case "tool_use":
				case "server_tool_use":
					return {
						kind: "structural",
						validProtocolActivity: true,
						contentBlock: "tool_use_start",
					};
				case "thinking":
				case "redacted_thinking":
					return {
						kind: "structural",
						validProtocolActivity: true,
						contentBlock: "thinking_start",
					};
				default:
					return {
						kind: "structural",
						validProtocolActivity: true,
						contentBlock: "start",
					};
			}
		case "content_block_stop":
			return {
				kind: "structural",
				validProtocolActivity: true,
				contentBlock: "stop",
			};
		case "message_start": {
			const message = isRecord(parsed.message) ? parsed.message : undefined;
			if (!message) return { kind: "malformed" };
			return {
				kind:
					message.stop_reason !== null && message.stop_reason !== undefined
						? "terminal_delta"
						: "structural",
				validProtocolActivity: true,
			};
		}
		case "message_delta": {
			if (!isRecord(parsed.delta)) return { kind: "malformed" };
			return {
				kind:
					parsed.delta.stop_reason !== null &&
					parsed.delta.stop_reason !== undefined
						? "terminal_delta"
						: "structural",
				validProtocolActivity: true,
			};
		}
		case "content_block_delta": {
			const kind = classifyContentDelta(parsed);
			return kind === "malformed"
				? { kind }
				: { kind, validProtocolActivity: true };
		}
		case "message_stop":
			return { kind: "message_stop", validProtocolActivity: true };
		case "error": {
			const nestedError = isRecord(parsed.error) ? parsed.error : undefined;
			if (
				!nestedError ||
				typeof nestedError.type !== "string" ||
				nestedError.type.length === 0
			) {
				return { kind: "malformed" };
			}
			const errorType = safeErrorType(nestedError?.type);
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
					/^Prompt is too long\. Codex reported:/i.test(nestedError.message));
			return {
				kind: "error",
				validProtocolActivity: true,
				...(errorType ? { errorType } : {}),
				...(errorCode ? { errorCode } : {}),
				...(errorParameter ? { errorParameter } : {}),
				...(transientErrorType ? { transientErrorType } : {}),
				...(unsupportedParameter ? { unsupportedParameter } : {}),
				...(contextOverflow ? { contextOverflow: true as const } : {}),
				...(authoritativeContextOverflow
					? { authoritativeContextOverflow: true as const }
					: {}),
			};
		}
		default:
			return { kind: "unknown", validProtocolActivity: true };
	}
}
