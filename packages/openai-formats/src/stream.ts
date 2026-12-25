import { Logger } from "@hov-router/logger";
import { encodeToolUseId, readThoughtSignature } from "./gemini";
import type { TransformStreamContext } from "./types";
import { normalizeOpenAIInputUsage, resolveOpenAIOutputTokens } from "./usage";
import {
	mapOpenAIFinishReason,
	markContextOverflow,
	stringErrorObject,
} from "./utils";

const log = new Logger("openai-formats");

const SAFE_STREAM_ERROR_TYPE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const SAFE_STREAM_ERROR_CODE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MAX_STREAM_ERROR_MESSAGE_LENGTH = 1_024;

/**
 * Downstream silence after which a translated stream sends an Anthropic
 * `ping`. Tool-call arguments are buffered until [DONE], and some upstreams
 * (oMLX behind LiteLLM) send nothing while a tool call is generated, so a
 * long tool call would otherwise leave the client with no bytes until the
 * guard's 120 s body-idle watchdog cuts the stream (#633). Matches the
 * precommit-rescue ping cadence. Claude Code honours at most 30 consecutive
 * pings before its 300 s idle floor applies, so 25 s covers ~17.5 min.
 */
export const DEFAULT_KEEPALIVE_INTERVAL_MS = 25_000;

/**
 * Pings stop once the upstream body has been silent this long, so a hung
 * upstream still trips the guard's idle watchdog. 32k output tokens at
 * ~44 tok/s is ~12 min; LiteLLM's chat lane stream_timeout is 960 s.
 */
export const DEFAULT_KEEPALIVE_MAX_UPSTREAM_SILENCE_MS = 15 * 60_000;

export interface KeepaliveScheduler {
	now(): number;
	setInterval(callback: () => void, intervalMs: number): unknown;
	clearInterval(handle: unknown): void;
}

const defaultKeepaliveScheduler: KeepaliveScheduler = {
	now: () => performance.now(),
	setInterval(callback, intervalMs) {
		const timer = setInterval(callback, intervalMs);
		(timer as { unref?: () => void }).unref?.();
		return timer;
	},
	clearInterval(handle) {
		clearInterval(handle as ReturnType<typeof setInterval>);
	},
};

/**
 * Bun calls the WHATWG transformer `cancel` callback when the readable side
 * is cancelled or the writable side aborts, but neither lib.dom nor bun-types
 * declares it yet.
 */
type CancellableTransformer<I, O> = Transformer<I, O> & {
	cancel?: (reason: unknown) => void | PromiseLike<void>;
};

export interface TransformStreamingResponseOptions {
	contextWindowForModel?: (model: string) => number | undefined;
	/**
	 * Count output as total_tokens - prompt_tokens when that is larger than
	 * completion_tokens (Gemini leaves thinking tokens out of completion_tokens).
	 */
	outputTokensFromTotal?: boolean;
	/** Non-positive disables the keepalive ping. */
	keepaliveIntervalMs?: number;
	keepaliveMaxUpstreamSilenceMs?: number;
	keepaliveScheduler?: KeepaliveScheduler;
}

/**
 * Sanitize headers by removing provider-specific headers
 */
export function sanitizeHeaders(headers: Headers): Headers {
	const sanitized = new Headers();

	for (const [key, value] of headers.entries()) {
		// Skip provider-specific headers
		if (
			!key.startsWith("x-ratelimit-") &&
			!key.startsWith("openai-") &&
			key !== "access-control-expose-headers"
		) {
			sanitized.set(key, value);
		}
	}

	// Add back important headers that should be preserved
	sanitized.set(
		"content-type",
		headers.get("content-type") || "application/json",
	);

	return sanitized;
}

/**
 * Enqueue one complete Anthropic SSE frame (`event: ...\ndata: ...\n\n`) in a
 * single Uint8Array chunk so downstream zero-alloc fast paths (unified SSE
 * pipeline) can match without buffering/re-joining.
 */
function emitSseEvent(
	controller: TransformStreamDefaultController,
	encoder: TextEncoder,
	event: string,
	payload: unknown,
): void {
	controller.enqueue(
		encoder.encode(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`),
	);
}

const PING_FRAME_BYTES = new TextEncoder().encode(
	`event: ping\ndata: {"type":"ping"}\n\n`,
);

function hasAnyKey(record: Record<number, number>): boolean {
	for (const _ in record) {
		return true;
	}
	return false;
}

type ValidatedToolArguments =
	| { valid: true; json: string }
	| { valid: false; reason: "overflow" | "invalid_json" | "non_object" };

/**
 * Validate accumulated tool-call arguments at stream end.
 * Mirrors QwenLM/qwen-code@b754fcab StreamingToolCallParser:
 * - An empty/whitespace buffer is a legal no-argument tool call, normalized to `{}`.
 * - Any non-empty buffer must parse as a complete JSON object; truncated,
 *   unparseable, non-object, or length-overflowed buffers are rejected so a
 *   partial buffer is never certified as a successful `tool_use` completion.
 */
function validateToolCallArguments(
	accumulated: string,
	overflowed: boolean,
): ValidatedToolArguments {
	if (overflowed) {
		return { valid: false, reason: "overflow" };
	}
	if (accumulated.trim().length === 0) {
		return { valid: true, json: "{}" };
	}
	try {
		const parsed: unknown = JSON.parse(accumulated);
		if (
			typeof parsed !== "object" ||
			parsed === null ||
			Array.isArray(parsed)
		) {
			return { valid: false, reason: "non_object" };
		}
		return { valid: true, json: accumulated };
	} catch {
		return { valid: false, reason: "invalid_json" };
	}
}

/**
 * Emit a single content_block_delta event with validated complete JSON.
 */
function emitToolCallJson(
	controller: TransformStreamDefaultController,
	encoder: TextEncoder,
	index: number,
	validJson: string,
) {
	const contentBlockDelta = {
		type: "content_block_delta",
		index,
		delta: {
			type: "input_json_delta",
			partial_json: validJson,
		},
	};
	emitSseEvent(controller, encoder, "content_block_delta", contentBlockDelta);
}

/**
 * Emit message_delta and message_stop events. Callers close every open content
 * block before calling this so every stop_reason (`end_turn`, `max_tokens`,
 * `tool_use`, etc.) preserves strict Anthropic block lifecycle ordering.
 */
function emitStreamEnd(
	controller: TransformStreamDefaultController,
	encoder: TextEncoder,
	contextWindowSize: number | undefined,
	stopReason: string,
	promptTokens: number | undefined,
	completionTokens: number,
	cacheReadInputTokens: number | undefined,
	cacheCreationInputTokens: number | undefined,
) {
	const normalizedInput = normalizeOpenAIInputUsage(
		promptTokens,
		cacheReadInputTokens,
		cacheCreationInputTokens,
	);

	// Send message_delta with appropriate stop_reason
	const advertisedContextWindow =
		typeof promptTokens === "number" &&
		Number.isFinite(promptTokens) &&
		promptTokens >= 0 &&
		typeof contextWindowSize === "number" &&
		Number.isFinite(contextWindowSize) &&
		contextWindowSize > 0
			? contextWindowSize
			: undefined;
	const messageDelta = {
		type: "message_delta",
		delta: {
			stop_reason: stopReason,
			stop_sequence: null,
		},
		usage: {
			input_tokens: normalizedInput.inputTokens,
			output_tokens: completionTokens,
			...(normalizedInput.cacheReadInputTokens !== undefined
				? { cache_read_input_tokens: normalizedInput.cacheReadInputTokens }
				: {}),
			...(normalizedInput.cacheCreationInputTokens !== undefined
				? {
						cache_creation_input_tokens:
							normalizedInput.cacheCreationInputTokens,
					}
				: {}),
		},
		...(advertisedContextWindow
			? {
					context_window: {
						current_usage: {
							input_tokens: normalizedInput.inputTokens,
							cache_read_input_tokens:
								normalizedInput.cacheReadInputTokens ?? 0,
							cache_creation_input_tokens:
								normalizedInput.cacheCreationInputTokens ?? 0,
						},
						context_window_size: advertisedContextWindow,
					},
				}
			: {}),
	};
	emitSseEvent(controller, encoder, "message_delta", messageDelta);

	// Send message_stop
	const messageStop = {
		type: "message_stop",
	};
	emitSseEvent(controller, encoder, "message_stop", messageStop);
}

function emitMessageStart(
	controller: TransformStreamDefaultController,
	encoder: TextEncoder,
	context: TransformStreamContext,
): void {
	if (context.hasSentStart) return;
	context.hasSentStart = true;
	const messageStart = {
		type: "message_start",
		message: {
			id: `msg_${Date.now()}`,
			type: "message",
			role: "assistant",
			content: [],
			model: context.extractedModel,
			stop_reason: null,
			stop_sequence: null,
			usage: {
				input_tokens: 0,
				output_tokens: 0,
			},
		},
	};
	emitSseEvent(controller, encoder, "message_start", messageStart);
	emitPing(controller);
}

function emitPing(controller: TransformStreamDefaultController): void {
	controller.enqueue(PING_FRAME_BYTES);
}

/** Record each downstream write so the keepalive pings only into silence. */
function trackDownstreamWrites(
	controller: TransformStreamDefaultController<Uint8Array>,
	onWrite: () => void,
): TransformStreamDefaultController<Uint8Array> {
	return {
		get desiredSize() {
			return controller.desiredSize;
		},
		enqueue(chunk) {
			onWrite();
			controller.enqueue(chunk);
		},
		error(reason) {
			controller.error(reason);
		},
		terminate() {
			controller.terminate();
		},
	};
}

function emitContentBlockStop(
	controller: TransformStreamDefaultController,
	encoder: TextEncoder,
	index: number,
): void {
	const contentBlockStop = { type: "content_block_stop", index };
	emitSseEvent(controller, encoder, "content_block_stop", contentBlockStop);
}

function closeOpenBlock(
	controller: TransformStreamDefaultController,
	encoder: TextEncoder,
	context: TransformStreamContext,
): void {
	if (!context.openBlock) return;
	emitContentBlockStop(controller, encoder, context.openBlock.index);
	context.openBlock = null;
}

function emitContentBlockStart(
	controller: TransformStreamDefaultController,
	encoder: TextEncoder,
	index: number,
	kind: "thinking" | "text",
): void {
	const contentBlockStart = {
		type: "content_block_start",
		index,
		content_block:
			kind === "thinking"
				? { type: "thinking", thinking: "" }
				: { type: "text", text: "" },
	};
	emitSseEvent(controller, encoder, "content_block_start", contentBlockStart);
}

function emitContentBlockDelta(
	controller: TransformStreamDefaultController,
	encoder: TextEncoder,
	index: number,
	kind: "thinking" | "text",
	value: string,
): void {
	const contentBlockDelta = {
		type: "content_block_delta",
		index,
		delta:
			kind === "thinking"
				? { type: "thinking_delta", thinking: value }
				: { type: "text_delta", text: value },
	};
	emitSseEvent(controller, encoder, "content_block_delta", contentBlockDelta);
}

/**
 * Emit a thinking or text delta, opening a fresh block at the next monotonic
 * index whenever the open block is of the other kind (or none is open).
 * Reasoning providers can switch back and forth within one response (e.g. a
 * leading "\n" of content, then reasoning, then the answer). A delta must never
 * target a block that was already stopped: Claude Code aborts the stream on it.
 *
 * Once a tool_use block has started it stays open until its buffered arguments
 * are emitted at stream end, and an Anthropic stream completes each block
 * before the next one starts, so thinking/text arriving after that point is
 * deferred and replayed by replayDeferredBlocks after the tool blocks close.
 */
function emitContentDelta(
	controller: TransformStreamDefaultController,
	encoder: TextEncoder,
	context: TransformStreamContext,
	kind: "thinking" | "text",
	value: string,
): void {
	if (hasAnyKey(context.toolCallBlockIndices)) {
		const last = context.deferredBlocks.at(-1);
		if (last?.kind === kind) {
			last.content += value;
		} else {
			context.deferredBlocks.push({ kind, content: value });
		}
		return;
	}

	if (context.openBlock?.kind !== kind) {
		closeOpenBlock(controller, encoder, context);
		const index = context.nextBlockIndex++;
		context.openBlock = { kind, index };
		emitContentBlockStart(controller, encoder, index, kind);
	}

	emitContentBlockDelta(
		controller,
		encoder,
		context.openBlock.index,
		kind,
		value,
	);
}

function isCompleteToolArguments(buffer: string): boolean {
	if (!buffer.trim()) return true;
	try {
		JSON.parse(buffer);
		return true;
	} catch {
		return false;
	}
}

/**
 * The accumulator slot for one streamed tool-call delta, by the collision
 * rule of qwen-code's StreamingToolCallParser (QwenLM/qwen-code 4ef193f0): a
 * known id keeps its slot; a new id at a provider index whose slot already
 * holds a different, complete call takes the lowest free slot, and later
 * id-less deltas at that provider index follow it. Everything else keeps the
 * provider index, as before.
 */
function resolveToolCallSlot(
	context: TransformStreamContext,
	providerIdx: number,
	id: string | undefined,
): number {
	if (!id) return context.toolCallIndexRemaps[providerIdx] ?? providerIdx;
	const known = context.toolCallIdSlots[id];
	if (known !== undefined) return known;
	let slot = providerIdx;
	const occupant = context.toolCallSlotIds[providerIdx];
	if (occupant !== undefined && occupant !== id) {
		if (
			isCompleteToolArguments(context.toolCallAccumulators[providerIdx] ?? "")
		) {
			slot = 0;
			while (context.toolCallAccumulators[slot] !== undefined) slot++;
			context.toolCallIndexRemaps[providerIdx] = slot;
		} else {
			log.warn(
				`Tool call ${id} reuses index ${providerIdx} while another call there is incomplete`,
			);
		}
	}
	context.toolCallIdSlots[id] = slot;
	return slot;
}

/**
 * tool_use blocks as [openaiIdx, anthropicIdx] pairs in Anthropic block order.
 * Object iteration order is OpenAI tool_call index order, which only matches
 * block (arrival) order when the provider numbers its tool calls ascending.
 */
function toolCallBlocksInOrder(
	context: TransformStreamContext,
): Array<[number, number]> {
	return Object.entries(context.toolCallBlockIndices)
		.map(([openaiIdx, anthropicIdx]): [number, number] => [
			Number.parseInt(openaiIdx, 10),
			anthropicIdx,
		])
		.sort((a, b) => a[1] - b[1]);
}

/**
 * Replay thinking/text deferred behind open tool_use blocks as fresh,
 * sequential blocks (start, one delta, stop each). Call only after every
 * tool_use block has been closed.
 */
function replayDeferredBlocks(
	controller: TransformStreamDefaultController,
	encoder: TextEncoder,
	context: TransformStreamContext,
): void {
	for (const { kind, content } of context.deferredBlocks) {
		const index = context.nextBlockIndex++;
		emitContentBlockStart(controller, encoder, index, kind);
		emitContentBlockDelta(controller, encoder, index, kind, content);
		emitContentBlockStop(controller, encoder, index);
	}
	context.deferredBlocks = [];
}

function emitStreamError(
	controller: TransformStreamDefaultController,
	encoder: TextEncoder,
	context: TransformStreamContext,
	errorValue: unknown,
): void {
	if (context.terminalErrorSeen || context.terminalEmitted) return;
	emitMessageStart(controller, encoder, context);

	// Close any blocks that were opened before the provider reported the error
	// and replay content held behind them, so every block is complete before
	// the error; never follow the error with a synthetic message_delta/
	// message_stop pair.
	closeOpenBlock(controller, encoder, context);
	for (const [, anthropicIndex] of toolCallBlocksInOrder(context)) {
		emitContentBlockStop(controller, encoder, anthropicIndex);
	}
	replayDeferredBlocks(controller, encoder, context);

	const error =
		typeof errorValue === "object" && errorValue !== null
			? (errorValue as Record<string, unknown>)
			: {};
	const rawType = typeof error.type === "string" ? error.type : "";
	const type = SAFE_STREAM_ERROR_TYPE.test(rawType) ? rawType : "api_error";
	const rawMessage = typeof error.message === "string" ? error.message : "";
	const message =
		rawMessage.slice(0, MAX_STREAM_ERROR_MESSAGE_LENGTH) ||
		"Upstream provider error";
	const rawCode = typeof error.code === "string" ? error.code : "";
	const code = SAFE_STREAM_ERROR_CODE.test(rawCode) ? rawCode : undefined;
	const payload = {
		type: "error",
		error: {
			// The type decides whether a mid-stream error fails over, so only the
			// wording changes here.
			type,
			message: markContextOverflow(type, message, code).message,
			...(code ? { code } : {}),
		},
	};
	emitSseEvent(controller, encoder, "error", payload);
	context.terminalErrorSeen = true;
	context.terminalEmitted = true;
}

/**
 * Emit the terminal Anthropic SSE boundary (`message_delta` + `message_stop`
 * or `error`) from tracked upstream evidence. Guarantees at most one terminal
 * event per stream, maps explicit `finish_reason` via `mapOpenAIFinishReason`,
 * refuses to certify partial/truncated tool JSON or EOF without completion
 * evidence, and preserves sentinel-free providers that sent an explicit finish.
 */
function finalizeStream(
	controller: TransformStreamDefaultController,
	encoder: TextEncoder,
	context: TransformStreamContext,
	trigger: "done" | "eof",
): void {
	if (context.terminalEmitted || context.terminalErrorSeen) {
		return;
	}

	const explicitFinishReason = context.finishReason;

	// Clean or abrupt EOF with neither `[DONE]` nor an explicit `finish_reason`:
	// never manufacture `end_turn` or `tool_use`.
	if (trigger === "eof" && explicitFinishReason === undefined) {
		if (!context.hasSentStart) {
			return;
		}
		log.warn(
			"Stream ended at EOF without finish_reason or [DONE] — surfacing abrupt_stream_eof",
		);
		emitStreamError(controller, encoder, context, {
			type: "abrupt_stream_eof",
			message: "Upstream stream ended before a completion signal.",
		});
		return;
	}

	const toolBlocks = toolCallBlocksInOrder(context);
	const hasToolBlocks = toolBlocks.length > 0;

	if (hasToolBlocks) {
		const validatedTools = toolBlocks.map(([openaiIdx, anthropicIdx]) => {
			const accumulated = context.toolCallAccumulators[openaiIdx] ?? "";
			const overflowed = context.toolCallOverflowed[openaiIdx] === true;
			const result = validateToolCallArguments(accumulated, overflowed);
			return {
				openaiIdx,
				anthropicIdx,
				valid: result.valid,
				json: result.valid ? result.json : undefined,
			};
		});
		const hasInvalidTool = validatedTools.some((t) => !t.valid);

		// Explicit length truncation is a valid protocol completion with
		// `stop_reason: "max_tokens"` (never `"tool_use"` or `"end_turn"`).
		// Frame all open blocks cleanly without fabricating repaired JSON for
		// truncated tool arguments.
		if (explicitFinishReason === "length") {
			closeOpenBlock(controller, encoder, context);
			for (const tool of validatedTools) {
				if (tool.valid && tool.json !== undefined) {
					emitToolCallJson(controller, encoder, tool.anthropicIdx, tool.json);
				}
				emitContentBlockStop(controller, encoder, tool.anthropicIdx);
			}
			replayDeferredBlocks(controller, encoder, context);
			emitStreamEnd(
				controller,
				encoder,
				context.contextWindowSize,
				"max_tokens",
				context.promptTokens,
				context.completionTokens,
				context.cacheReadInputTokens,
				context.cacheCreationInputTokens,
			);
			context.terminalEmitted = true;
			return;
		}

		// Never certify partial/truncated/overflowed tool JSON as a successful
		// `tool_use` completion, even if upstream sent `finish_reason: "tool_calls"`
		// or `[DONE]`.
		if (hasInvalidTool) {
			log.warn(
				"Refusing tool_use completion with incomplete or invalid tool call JSON",
			);
			emitStreamError(controller, encoder, context, {
				type: "incomplete_tool_call",
				message:
					"Upstream tool call arguments were incomplete or invalid JSON.",
			});
			return;
		}

		closeOpenBlock(controller, encoder, context);
		for (const tool of validatedTools) {
			if (tool.json !== undefined) {
				emitToolCallJson(controller, encoder, tool.anthropicIdx, tool.json);
			}
			emitContentBlockStop(controller, encoder, tool.anthropicIdx);
		}
		replayDeferredBlocks(controller, encoder, context);
		// Parity with non-streaming converters.ts: Gemini finishes tool-calling
		// turns with `finish_reason: "stop"`, which maps to `tool_use` when valid
		// tool calls were assembled; other explicit reasons map via
		// `mapOpenAIFinishReason`.
		const stopReason =
			!explicitFinishReason || explicitFinishReason === "stop"
				? "tool_use"
				: mapOpenAIFinishReason(explicitFinishReason);
		emitStreamEnd(
			controller,
			encoder,
			context.contextWindowSize,
			stopReason,
			context.promptTokens,
			context.completionTokens,
			context.cacheReadInputTokens,
			context.cacheCreationInputTokens,
		);
		context.terminalEmitted = true;
		return;
	}

	if (
		explicitFinishReason === "tool_calls" ||
		explicitFinishReason === "function_call"
	) {
		log.warn(
			`Upstream signaled finish_reason=${explicitFinishReason} with zero valid tool calls`,
		);
		emitStreamError(controller, encoder, context, {
			type: "incomplete_tool_call",
			message: "Upstream signaled tool_calls without any valid tool call.",
		});
		return;
	}

	if (context.openBlock) {
		closeOpenBlock(controller, encoder, context);
		emitStreamEnd(
			controller,
			encoder,
			context.contextWindowSize,
			mapOpenAIFinishReason(explicitFinishReason),
			context.promptTokens,
			context.completionTokens,
			context.cacheReadInputTokens,
			context.cacheCreationInputTokens,
		);
		context.terminalEmitted = true;
		return;
	}

	if (context.hasSentStart && explicitFinishReason !== undefined) {
		emitStreamEnd(
			controller,
			encoder,
			context.contextWindowSize,
			mapOpenAIFinishReason(explicitFinishReason),
			context.promptTokens,
			context.completionTokens,
			context.cacheReadInputTokens,
			context.cacheCreationInputTokens,
		);
		context.terminalEmitted = true;
	}
}

/**
 * Transform OpenAI Server-Sent Events (SSE) streaming response to Anthropic SSE format.
 *
 * Tool call handling mirrors qwen-code's StreamingToolCallParser:
 * ALL argument chunks are buffered (appended), no deltas are emitted during streaming.
 * The complete accumulated JSON is emitted as a single input_json_delta at [DONE] or flush.
 */
export function transformStreamingResponse(
	response: Response,
	options: TransformStreamingResponseOptions = {},
): Response {
	if (!response.body) {
		return response;
	}

	const encoder = new TextEncoder();
	const decoder = new TextDecoder();

	// Use pipeThrough to transform the stream while preserving clonability.
	// Streaming state lives in this closure variable (rather than `this` on the
	// handler object) so it can be fully typed without `any` — the DOM lib's
	// Transformer callbacks don't allow attaching arbitrary properties to `this`.
	let streamContext: TransformStreamContext | null = null;

	const scheduler = options.keepaliveScheduler ?? defaultKeepaliveScheduler;
	const keepaliveIntervalMs =
		options.keepaliveIntervalMs ?? DEFAULT_KEEPALIVE_INTERVAL_MS;
	const keepaliveMaxUpstreamSilenceMs =
		options.keepaliveMaxUpstreamSilenceMs ??
		DEFAULT_KEEPALIVE_MAX_UPSTREAM_SILENCE_MS;
	let keepaliveTimer: unknown;
	let lastUpstreamChunkAt = 0;
	let lastDownstreamWriteAt = 0;
	let downstream: TransformStreamDefaultController<Uint8Array> | null = null;
	let cancelled = false;
	const stopKeepalive = () => {
		if (keepaliveTimer === undefined) return;
		scheduler.clearInterval(keepaliveTimer);
		keepaliveTimer = undefined;
	};
	const sendKeepalivePing = () => {
		const context = streamContext;
		if (
			cancelled ||
			!downstream ||
			!context?.hasSentStart ||
			context.terminalEmitted ||
			context.terminalErrorSeen
		) {
			return;
		}
		const now = scheduler.now();
		if (now - lastDownstreamWriteAt < keepaliveIntervalMs) return;
		if (now - lastUpstreamChunkAt > keepaliveMaxUpstreamSilenceMs) return;
		try {
			emitPing(downstream);
		} catch {
			// The readable side is closed or errored; nothing can be sent.
			stopKeepalive();
		}
	};

	const processSseLine = (
		rawLine: string,
		controller: TransformStreamDefaultController<Uint8Array>,
	): void => {
		if (cancelled) return;
		const context = streamContext;
		if (!context) return;
		const trimmed = rawLine.trim();
		if (!trimmed.startsWith("data:")) return;

		const dataStr = trimmed.slice(5).trim();

		// Handle [DONE] marker
		if (dataStr === "[DONE]") {
			stopKeepalive();
			context.doneSeen = true;
			finalizeStream(controller, encoder, context, "done");
			streamContext = null;
			return;
		}

		// Parse OpenAI chunk
		try {
			const data = JSON.parse(dataStr);
			if (context.terminalEmitted || context.terminalErrorSeen) return;

			// Extract model from first chunk
			if (!context.hasStarted && typeof data.model === "string") {
				context.extractedModel = data.model;
				context.contextWindowSize = options.contextWindowForModel?.(data.model);
				context.hasStarted = true;
			}

			// OpenAI-compatible providers can send an error object inside an
			// nominally successful SSE transport. Surface it as an Anthropic
			// terminal error instead of manufacturing a normal completion.
			const error =
				typeof data.error === "string" && data.error
					? stringErrorObject(data.error, data.code)
					: data.error;
			if (error !== null && typeof error === "object") {
				emitStreamError(controller, encoder, context, error);
				stopKeepalive();
				return;
			}

			// Extract usage data if present (typically in last chunk before [DONE],
			// or after finish_reason on a choices: [] chunk).
			if (data.usage) {
				if (data.usage.prompt_tokens !== undefined) {
					context.promptTokens = data.usage.prompt_tokens;
				}
				if (data.usage.completion_tokens !== undefined) {
					context.completionTokens = data.usage.completion_tokens;
				}
				if (context.outputTokensFromTotal) {
					context.completionTokens = resolveOpenAIOutputTokens(
						{
							prompt_tokens: context.promptTokens,
							completion_tokens: context.completionTokens,
							total_tokens: data.usage.total_tokens,
						},
						true,
					);
				}
				// Extract cache statistics from prompt_tokens_details (Qwen/DashScope)
				if (data.usage.prompt_tokens_details) {
					const details = data.usage.prompt_tokens_details as {
						cache_creation_input_tokens?: number;
						cached_tokens?: number;
					};
					if (details.cache_creation_input_tokens !== undefined) {
						context.cacheCreationInputTokens =
							details.cache_creation_input_tokens;
					}
					if (details.cached_tokens !== undefined) {
						context.cacheReadInputTokens = details.cached_tokens;
					}
				}
			}

			// Send message_start on the first ordinary chunk.
			emitMessageStart(controller, encoder, context);

			const choice = data.choices?.[0];
			const delta = choice?.delta;

			// reasoning_content, content and tool_calls can all share one
			// delta. Handle thinking and text first so a combined delta
			// yields thinking, text, tool_use, the non-streaming
			// converter's order for the same message.
			if (delta?.reasoning_content) {
				emitContentDelta(
					controller,
					encoder,
					context,
					"thinking",
					delta.reasoning_content,
				);
			}
			if (delta?.content) {
				emitContentDelta(controller, encoder, context, "text", delta.content);
			}

			// Handle tool call deltas — always buffer, never emit
			if (delta?.tool_calls) {
				for (const toolCall of delta.tool_calls) {
					// Gemini sends no index: each of its calls arrives whole in
					// one delta. Like qwen-code, take 0 and let the slot rules
					// below keep several such calls apart.
					const providerIdx = toolCall.index ?? 0;

					// Validate tool call index bounds
					if (
						!Number.isSafeInteger(providerIdx) ||
						providerIdx < 0 ||
						providerIdx >= context.maxToolCallIndex
					) {
						log.warn(
							`Invalid tool call index: ${providerIdx} (max: ${context.maxToolCallIndex})`,
						);
						continue;
					}
					const idx = resolveToolCallSlot(context, providerIdx, toolCall.id);
					if (idx >= context.maxToolCallIndex) {
						log.warn(
							`Tool call slot ${idx} exceeds max ${context.maxToolCallIndex}`,
						);
						continue;
					}

					// Send content_block_start on first tool call chunk.
					// Assign a monotonic Anthropic block index — do NOT reuse the
					// OpenAI tool_call delta index, which always starts at 0 and
					// would collide with a text content block also at index 0.
					if (context.toolCallAccumulators[idx] === undefined) {
						if (!toolCall.id || !toolCall.function?.name) {
							log.warn(`Missing tool call id or name for index: ${idx}`);
							continue;
						}
						context.encounteredToolCall = true;
						// Close the open thinking/text block before the tool block
						closeOpenBlock(controller, encoder, context);
						context.toolCallAccumulators[idx] = "";
						context.toolCallSlotIds[idx] = toolCall.id;
						const anthropicBlockIdx = context.nextBlockIndex++;
						context.toolCallBlockIndices[idx] = anthropicBlockIdx;
						const contentBlockStart = {
							type: "content_block_start",
							index: anthropicBlockIdx,
							content_block: {
								type: "tool_use",
								// A Gemini thought signature rides in the id
								// Claude Code sees (see gemini.ts).
								id: encodeToolUseId(
									toolCall.id,
									readThoughtSignature(toolCall),
								),
								name: toolCall.function.name,
								input: {},
							},
						};
						emitSseEvent(
							controller,
							encoder,
							"content_block_start",
							contentBlockStart,
						);
					}

					// Buffer argument chunk with cumulative maxToolCallLength
					// enforcement (mirrors qwen-code's StreamingToolCallParser:
					// currentBuffer + chunk, emit complete JSON at stream end).
					if (context.toolCallOverflowed[idx]) {
						continue;
					}
					const newArgs = toolCall.function?.arguments || "";
					const prevArgs = context.toolCallAccumulators[idx] || "";
					const nextLen = prevArgs.length + newArgs.length;
					if (nextLen > context.maxToolCallLength) {
						log.warn(
							`Tool call arguments exceed max length for index ${idx} (${nextLen}/${context.maxToolCallLength})`,
						);
						context.toolCallOverflowed[idx] = true;
						continue;
					}
					context.toolCallAccumulators[idx] = prevArgs + newArgs;
				}
			}

			// Record explicit upstream finish_reason without finalizing early so
			// trailing usage chunks arriving before [DONE] / EOF are preserved.
			const rawFinishReason = choice?.finish_reason;
			if (typeof rawFinishReason === "string" && rawFinishReason.length > 0) {
				if (rawFinishReason === "error" || rawFinishReason === "error_finish") {
					const errorMessage =
						typeof delta?.content === "string" && delta.content.trim()
							? delta.content.trim()
							: `Upstream finished with ${rawFinishReason}`;
					emitStreamError(controller, encoder, context, {
						type: "api_error",
						code: rawFinishReason,
						message: errorMessage,
					});
					stopKeepalive();
					return;
				}
				if (context.finishReason === undefined) {
					context.finishReason = rawFinishReason;
				}
			}
		} catch (_parseError) {
			// Ignore JSON parse errors for malformed chunks
		}
	};

	const transformedBody = response.body.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			start(rawController) {
				downstream = trackDownstreamWrites(rawController, () => {
					lastDownstreamWriteAt = scheduler.now();
				});
				lastUpstreamChunkAt = scheduler.now();
				lastDownstreamWriteAt = lastUpstreamChunkAt;
				if (Number.isFinite(keepaliveIntervalMs) && keepaliveIntervalMs > 0) {
					keepaliveTimer = scheduler.setInterval(
						sendKeepalivePing,
						keepaliveIntervalMs,
					);
				}
				// Initialize context object for streaming state
				streamContext = {
					buffer: "",
					hasStarted: false,
					extractedModel: "unknown",
					contextWindowSize: undefined,
					hasSentStart: false,
					openBlock: null,
					deferredBlocks: [],
					promptTokens: undefined,
					completionTokens: 0,
					encounteredToolCall: false,
					finishReason: undefined,
					doneSeen: false,
					terminalEmitted: false,
					terminalErrorSeen: false,
					toolCallAccumulators: {},
					toolCallOverflowed: {},
					nextBlockIndex: 0,
					toolCallBlockIndices: {},
					toolCallIdSlots: {},
					toolCallSlotIds: {},
					toolCallIndexRemaps: {},
					outputTokensFromTotal: options.outputTokensFromTotal === true,
					maxToolCallLength: 1_000_000,
					maxToolCallIndex: 100,
				};
			},
			transform(chunk, rawController) {
				if (cancelled) return;
				lastUpstreamChunkAt = scheduler.now();
				const controller = downstream ?? rawController;
				try {
					if (!streamContext) {
						return;
					}
					const decoded = decoder.decode(chunk, { stream: true });
					if (!decoded) return;
					const context = streamContext;
					// Linear indexOf scan avoids re-scanning accumulated prefix on every
					// TCP chunk when a long data line spans multiple chunks, and avoids
					// split() array allocation.
					const nlInChunk = decoded.indexOf("\n");
					if (nlInChunk === -1) {
						context.buffer += decoded;
						return;
					}
					const firstLine = context.buffer + decoded.slice(0, nlInChunk);
					context.buffer = "";
					processSseLine(firstLine, controller);
					let pos = nlInChunk + 1;
					while (pos < decoded.length) {
						if (cancelled || !streamContext) return;
						const nextNl = decoded.indexOf("\n", pos);
						if (nextNl === -1) {
							streamContext.buffer = decoded.slice(pos);
							break;
						}
						processSseLine(decoded.slice(pos, nextNl), controller);
						pos = nextNl + 1;
					}
				} catch (error) {
					log.error("Error in transform:", error);
				}
			},
			flush(rawController) {
				stopKeepalive();
				if (cancelled || !streamContext) {
					streamContext = null;
					return;
				}
				const controller = downstream ?? rawController;
				// Flush any remaining UTF-8 bytes and non-newline-terminated trailing
				// SSE line before evaluating terminal evidence so trailing finish_reason,
				// usage, or [DONE] frames are never dropped.
				const tailDecoded = decoder.decode();
				const trailing = streamContext.buffer + tailDecoded;
				streamContext.buffer = "";
				if (trailing.length > 0) {
					let pos = 0;
					while (pos < trailing.length && streamContext && !cancelled) {
						const nextNl = trailing.indexOf("\n", pos);
						if (nextNl === -1) {
							processSseLine(trailing.slice(pos), controller);
							break;
						}
						processSseLine(trailing.slice(pos, nextNl), controller);
						pos = nextNl + 1;
					}
				}
				if (cancelled || !streamContext) {
					streamContext = null;
					return;
				}
				finalizeStream(controller, encoder, streamContext, "eof");
				streamContext = null;
			},
			cancel() {
				cancelled = true;
				stopKeepalive();
				streamContext = null;
			},
		} as CancellableTransformer<Uint8Array, Uint8Array>),
	);

	return new Response(transformedBody, {
		status: response.status,
		statusText: response.statusText,
		headers: sanitizeHeaders(response.headers),
	});
}
