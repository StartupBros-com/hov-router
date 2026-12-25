import { isClaudeCodeBillingLine, mapModelName } from "@hov-router/core";
import { Logger } from "@hov-router/logger";
import type { Account } from "@hov-router/types";
import {
	decodeToolUseId,
	encodeToolUseId,
	GEMINI_SKIP_THOUGHT_SIGNATURE,
	readThoughtSignature,
} from "./gemini";
import { resolveAnthropicReasoningEffort } from "./reasoning";
import type {
	AnthropicContent,
	AnthropicContentBlock,
	AnthropicImageContent,
	AnthropicRequest,
	AnthropicResponse,
	AnthropicTextContent,
	AnthropicThinkingContent,
	AnthropicToolResult,
	AnthropicToolUse,
	OpenAIContentPart,
	OpenAIMessage,
	OpenAIRequest,
	OpenAIResponse,
	OpenAIToolCall,
} from "./types";
import { normalizeOpenAIInputUsage, resolveOpenAIOutputTokens } from "./usage";
import {
	mapOpenAIFinishReason,
	markContextOverflow,
	sanitizeSchemaForOpenAI,
	stringErrorObject,
	translateAnthropicOutputFormat,
} from "./utils";

const log = new Logger("openai-formats/converters");

const SAFE_UPSTREAM_ERROR_TYPE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const SAFE_UPSTREAM_ERROR_CODE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MAX_UPSTREAM_ERROR_MESSAGE_LENGTH = 1_024;

/**
 * Preserve only a bounded machine-readable provider code. Error codes are
 * useful for routing diagnostics (for example `usage_not_included` versus
 * `login_required`), but arbitrary upstream strings must never become an
 * unbounded response field or a place to reflect control characters.
 */
function safeUpstreamErrorCode(value: unknown): string | undefined {
	return typeof value === "string" && SAFE_UPSTREAM_ERROR_CODE.test(value)
		? value
		: undefined;
}

function safeUpstreamErrorType(value: unknown): string {
	return typeof value === "string" && SAFE_UPSTREAM_ERROR_TYPE.test(value)
		? value
		: "api_error";
}

function safeUpstreamErrorMessage(value: unknown): string {
	if (typeof value !== "string") return "An error occurred";
	return (
		value.slice(0, MAX_UPSTREAM_ERROR_MESSAGE_LENGTH) || "An error occurred"
	);
}

/**
 * Safely parse JSON with error handling
 */
export function safeParseJSON(jsonString: string): unknown {
	try {
		return JSON.parse(jsonString);
	} catch (error) {
		log.warn(`Failed to parse JSON: ${jsonString}`, error);
		return {};
	}
}

const DOCUMENT_NOT_SENT =
	"[document not sent: this route cannot read PDF or document attachments]";
const IMAGE_SOURCE_NOT_SENT = "[image not sent: unsupported image source]";
const IMAGE_REJECTED =
	"[image not sent: the upstream rejected this request with images]";

/** What a translated route can send of an Anthropic `document` block. */
export function documentBlockText(block: unknown): string {
	const source = (block as { source?: { type?: unknown; data?: unknown } })
		.source;
	return source?.type === "text" && typeof source.data === "string"
		? source.data
		: DOCUMENT_NOT_SENT;
}

function toOpenAIImagePart(block: unknown): OpenAIContentPart {
	const source = (block as Partial<AnthropicImageContent>).source;
	let url: string | undefined;
	if (
		source?.type === "base64" &&
		source.data &&
		source.media_type?.startsWith("image/")
	) {
		url = `data:${source.media_type};base64,${source.data}`;
	} else if (
		source?.type === "url" &&
		/^(https?:\/\/|data:image\/)/.test(source.url ?? "")
	) {
		url = source.url;
	}
	return url
		? { type: "image_url", image_url: { url } }
		: { type: "text", text: IMAGE_SOURCE_NOT_SENT };
}

/**
 * Join an array left with nothing but text: some servers take only a string.
 * Parts that carry a cache marker stay parts.
 */
function joinTextOnly(
	parts: OpenAIContentPart[],
): string | OpenAIContentPart[] {
	return parts.every((part) => part.type === "text" && !part.cache_control)
		? parts.map((part) => part.text).join("")
		: parts;
}

/**
 * Replace every image part with a note, for an upstream that rejected them.
 * Returns whether the request had any.
 */
export function omitImagesFromOpenAIRequest(body: OpenAIRequest): boolean {
	let omitted = false;
	for (const msg of Array.isArray(body.messages) ? body.messages : []) {
		if (!Array.isArray(msg.content)) continue;
		if (!msg.content.some((part) => part.type === "image_url")) continue;
		omitted = true;
		msg.content = joinTextOnly(
			msg.content.map((part) =>
				part.type === "image_url"
					? { type: "text", text: IMAGE_REJECTED }
					: part,
			),
		);
	}
	return omitted;
}

/**
 * Strip cache_control from all system message content blocks and user/assistant
 * message content blocks in an already-converted OpenAI request body.
 * Used for providers that reject unknown fields (e.g. GLM-5.1).
 */
export function stripCacheControlFromOpenAIRequest(body: OpenAIRequest): void {
	if (!Array.isArray(body.messages)) return;
	for (const msg of body.messages) {
		if (Array.isArray(msg.content)) {
			for (const part of msg.content) {
				if (typeof part === "object" && part !== null) {
					delete part.cache_control;
				}
			}
		}
	}
}

export interface ConvertAnthropicRequestOptions {
	/**
	 * Send each tool call's thought signature as Gemini's
	 * `extra_content.google.thought_signature`, and Google's placeholder on the
	 * first call of an assistant message that has none. Only Gemini accepts the
	 * field; every endpoint gets the provider's own call id back either way.
	 */
	geminiThoughtSignatures?: boolean;
}

/**
 * Convert Anthropic request format to OpenAI format
 */
export function convertAnthropicRequestToOpenAI(
	anthropicData: AnthropicRequest,
	account?: Account,
	options: ConvertAnthropicRequestOptions = {},
): OpenAIRequest {
	// Map model name if account has custom mappings, otherwise forward as-is
	const mappedModel = account
		? mapModelName(anthropicData.model, account)
		: anthropicData.model;

	const openaiRequest: OpenAIRequest = {
		model: mappedModel,
		messages: [],
	};

	// Map parameters
	if (anthropicData.max_tokens !== undefined) {
		openaiRequest.max_tokens = anthropicData.max_tokens;
	}
	if (anthropicData.temperature !== undefined) {
		openaiRequest.temperature = anthropicData.temperature;
	}
	if (anthropicData.top_p !== undefined) {
		openaiRequest.top_p = anthropicData.top_p;
	}
	if (anthropicData.stop_sequences !== undefined) {
		openaiRequest.stop = anthropicData.stop_sequences;
	}
	if (anthropicData.stream !== undefined) {
		openaiRequest.stream = anthropicData.stream;
		if (anthropicData.stream) {
			openaiRequest.stream_options = { include_usage: true };
		}
	}
	const reasoningResolution = resolveAnthropicReasoningEffort(anthropicData, {
		sourceModel: anthropicData.model,
		targetModel: mappedModel,
	});
	if (reasoningResolution.downgrades.length > 0) {
		for (const downgrade of reasoningResolution.downgrades) {
			log.warn(
				`Downgraded reasoning effort for model ${downgrade.model}: ${downgrade.from} -> ${downgrade.to}`,
			);
		}
	}
	if (reasoningResolution.effort !== undefined) {
		openaiRequest.reasoning = { effort: reasoningResolution.effort };
	}
	const outputFormat = translateAnthropicOutputFormat(
		anthropicData.output_config,
	);
	if (outputFormat !== undefined) {
		openaiRequest.response_format = {
			type: "json_schema",
			json_schema: outputFormat,
		};
	}

	// Convert tools (only if non-empty — Qwen/DashScope rejects empty tools array)
	if (
		anthropicData.tools &&
		Array.isArray(anthropicData.tools) &&
		anthropicData.tools.length > 0
	) {
		openaiRequest.tools = anthropicData.tools.map((tool) => ({
			type: "function",
			function: {
				name: tool.name,
				description: tool.description,
				parameters: sanitizeSchemaForOpenAI(tool.input_schema) as Record<
					string,
					unknown
				>,
			},
		}));
	}

	// Convert tool_choice — only emit when tools are present (OpenAI spec requirement)
	if (anthropicData.tool_choice !== undefined && openaiRequest.tools?.length) {
		const tc = anthropicData.tool_choice;
		if (tc.type === "auto") {
			openaiRequest.tool_choice = "auto";
		} else if (tc.type === "any") {
			openaiRequest.tool_choice = "required";
		} else if (tc.type === "none") {
			openaiRequest.tool_choice = "none";
		} else if (tc.type === "tool") {
			openaiRequest.tool_choice = {
				type: "function",
				function: { name: tc.name },
			};
		}
	}

	// Handle system message (Anthropic has it as top-level, OpenAI has it in messages array)
	const messages: OpenAIMessage[] = [];
	if (anthropicData.system) {
		const content =
			typeof anthropicData.system === "string"
				? anthropicData.system
				: anthropicData.system
						.filter(
							(
								b,
							): b is {
								type: string;
								text: string;
								cache_control?: { type: string };
							} =>
								b.type === "text" &&
								typeof b.text === "string" &&
								!isClaudeCodeBillingLine(b.text),
						)
						.map((b) => {
							// Preserve cache_control for prompt caching.
							// DashScope (Qwen) uses this for ephemeral cache.
							// Other OpenAI-compatible providers that don't
							// support it should safely ignore the unknown field.
							const part: {
								type: string;
								text: string;
								cache_control?: { type: string };
							} = { type: "text", text: b.text };
							if (b.cache_control) part.cache_control = b.cache_control;
							return part;
						});
		if (content.length > 0) messages.push({ role: "system", content });
	}

	// Add user/assistant messages
	if (anthropicData.messages && Array.isArray(anthropicData.messages)) {
		for (const message of anthropicData.messages) {
			// Handle content arrays (Anthropic supports rich content)
			if (Array.isArray(message.content)) {
				// Extract tool_use blocks
				const toolUseBlocks = message.content.filter(
					(item): item is AnthropicToolUse => item.type === "tool_use",
				);

				// A document travels as text: its own, or a note that it was dropped.
				const toTextBlock = (
					part: AnthropicContentBlock,
				): AnthropicTextContent | undefined => {
					if (part.type === "text") return part;
					const block = part as { type: string; cache_control?: never };
					return block.type === "document"
						? {
								type: "text",
								text: documentBlockText(block),
								cache_control: block.cache_control,
							}
						: undefined;
				};

				// Extract text content, preserving cache_control if present
				const textBlocks = message.content.flatMap(
					(part) => toTextBlock(part) ?? [],
				);
				const hasCacheControl = textBlocks.some((part) => part.cache_control);
				const hasImage =
					message.role === "user" &&
					message.content.some(
						(part) => (part as { type: string }).type === "image",
					);

				// Extract thinking blocks — needed for DeepSeek/reasoning providers
				// that require reasoning_content to be passed back in conversation history
				const thinkingBlocks = message.content.filter(
					(part): part is AnthropicThinkingContent => part.type === "thinking",
				);

				const toTextPart = (part: AnthropicTextContent) => {
					const block: OpenAIContentPart = { type: "text", text: part.text };
					if (part.cache_control) block.cache_control = part.cache_control;
					return block;
				};

				let content: OpenAIMessage["content"];
				if (hasImage) {
					content = joinTextOnly(
						message.content.flatMap((part) => {
							if ((part as { type: string }).type === "image") {
								return toOpenAIImagePart(part);
							}
							const text = toTextBlock(part);
							return text ? toTextPart(text) : [];
						}),
					);
				} else if (hasCacheControl) {
					content = textBlocks.map(toTextPart);
				} else {
					content = textBlocks.map((part) => part.text).join("") || null;
				}

				// Create OpenAI message with tool calls if present
				const openaiMessage: OpenAIMessage = {
					role: message.role,
					content,
				};

				if (toolUseBlocks.length > 0) {
					const decoded = toolUseBlocks.map((toolCall) =>
						decodeToolUseId(toolCall.id),
					);
					const anySigned = decoded.some((d) => d.thoughtSignature);
					openaiMessage.tool_calls = toolUseBlocks.map((toolCall, i) => {
						const openaiToolCall: OpenAIToolCall = {
							id: decoded[i].id,
							type: "function",
							function: {
								name: toolCall.name,
								arguments: JSON.stringify(toolCall.input || {}),
							},
						};
						if (options.geminiThoughtSignatures) {
							// Parallel calls go back exactly as Gemini sent them: it signs
							// only the first. A message with no signature at all was
							// written by another model, so its first call gets the
							// placeholder Gemini documents for that case.
							const signature =
								decoded[i].thoughtSignature ??
								(!anySigned && i === 0
									? GEMINI_SKIP_THOUGHT_SIGNATURE
									: undefined);
							if (signature) {
								openaiToolCall.extra_content = {
									google: { thought_signature: signature },
								};
							}
						}
						return openaiToolCall;
					});
				}

				// Pass reasoning_content back for providers that require it (e.g. DeepSeek)
				if (thinkingBlocks.length > 0) {
					openaiMessage.reasoning_content = thinkingBlocks
						.map((b) => b.thinking)
						.join("");
				}

				// Handle tool_result blocks as separate 'tool' role messages.
				// Must be pushed BEFORE any accompanying text content so that
				// tool messages immediately follow the assistant's tool_calls message
				// (required by DeepSeek and OpenAI spec).
				const toolResults = message.content.filter(
					(item): item is AnthropicToolResult => item.type === "tool_result",
				);
				// Tool messages carry no images, so they follow in the user turn,
				// after every tool message, which must stay next to the calls.
				const resultImages: OpenAIContentPart[] = [];
				for (const toolResult of toolResults) {
					const callId = decodeToolUseId(toolResult.tool_use_id).id;
					let toolContent: string;
					if (typeof toolResult.content === "string") {
						toolContent = toolResult.content;
					} else if (Array.isArray(toolResult.content)) {
						const parts: string[] = [];
						const images: OpenAIContentPart[] = [];
						for (const block of toolResult.content as AnthropicContent[]) {
							if (block.type === "text") {
								parts.push(block.text);
							} else if (block.type === "image") {
								const image = toOpenAIImagePart(block);
								if (image.image_url) images.push(image);
								parts.push(
									image.text ?? "[image attached in the next message]",
								);
							} else if ((block as { type: string }).type === "document") {
								parts.push(documentBlockText(block));
							} else {
								// Other structured blocks (tool_use, tool_result, etc.) — serialize as JSON
								parts.push(JSON.stringify(block));
							}
						}
						toolContent = parts.join("\n");
						if (images.length > 0) {
							resultImages.push(
								{ type: "text", text: `Image from tool result ${callId}` },
								...images,
							);
						}
					} else {
						toolContent = "";
					}
					messages.push({
						role: "tool",
						content: toolContent,
						tool_call_id: callId,
					});
				}

				if (resultImages.length > 0) {
					const own = openaiMessage.content;
					openaiMessage.content = [
						...resultImages,
						...(typeof own === "string"
							? [{ type: "text", text: own }]
							: (own ?? [])),
					];
				}

				if (
					openaiMessage.content === null &&
					!openaiMessage.tool_calls &&
					thinkingBlocks.length > 0
				) {
					// Preserve thinking-only assistant turns while keeping
					// OpenAI assistant content non-null.
					openaiMessage.content = "";
				}

				if (
					(openaiMessage.content !== null &&
						openaiMessage.content !== undefined) ||
					openaiMessage.tool_calls
				) {
					messages.push(openaiMessage);
				}
			} else {
				// Simple string content
				messages.push({
					role: message.role,
					content: message.content,
				});
			}
		}
	}

	openaiRequest.messages = messages;
	return openaiRequest;
}

function unwrapErrorArray(data: OpenAIResponse): OpenAIResponse {
	const items: unknown = data;
	if (Array.isArray(items) && items.length === 1) {
		const only = items[0] as OpenAIResponse | null;
		if (only && typeof only === "object" && only.error) return only;
	}
	return data;
}

/**
 * Convert OpenAI response format to Anthropic format
 */
export interface ConvertOpenAIResponseOptions {
	/**
	 * Count output as total_tokens - prompt_tokens when that is larger than
	 * completion_tokens. Gemini leaves thinking tokens out of completion_tokens
	 * but bills them as output, and reports them only inside total_tokens.
	 */
	outputTokensFromTotal?: boolean;
}

export function convertOpenAIResponseToAnthropic(
	response: OpenAIResponse,
	options: ConvertOpenAIResponseOptions = {},
): AnthropicResponse {
	// Google's endpoint wraps an error object in a one-element array.
	const openaiData = unwrapErrorArray(response);

	// Handle error responses
	if (openaiData.error) {
		const error =
			typeof openaiData.error === "string"
				? stringErrorObject(openaiData.error, openaiData.code)
				: openaiData.error;
		const code = safeUpstreamErrorCode(error.code);
		return {
			type: "error",
			error: {
				...markContextOverflow(
					safeUpstreamErrorType(error.type),
					safeUpstreamErrorMessage(error.message),
					code,
				),
				...(code ? { code } : {}),
			},
		};
	}

	// Handle successful responses
	const choice = openaiData.choices?.[0];
	if (!choice) {
		return {
			type: "error",
			error: {
				type: "invalid_response",
				message: "Invalid response format from OpenAI provider",
			},
		};
	}

	// Build content array with reasoning, text and tool calls
	const content: AnthropicContentBlock[] = [];

	// Add reasoning content if present. Ordered ahead of text to match the
	// streaming path, where reasoning_content arrives before content and the
	// thinking block is opened first (see stream.ts).
	if (choice.message?.reasoning_content) {
		content.push({
			type: "thinking",
			thinking: choice.message.reasoning_content,
		});
	}

	// Add text content if present
	if (choice.message?.content) {
		content.push({
			type: "text",
			text: choice.message.content,
		});
	}

	// Add tool calls if present
	const toolCalls = choice.message?.tool_calls || [];
	for (const toolCall of toolCalls) {
		content.push({
			type: "tool_use",
			id: encodeToolUseId(toolCall.id, readThoughtSignature(toolCall)),
			name: toolCall.function.name,
			// Tool call arguments are always a JSON object per the OpenAI spec;
			// safeParseJSON is intentionally generic (used with arbitrary JSON
			// elsewhere), so narrow the known-object shape here.
			input: safeParseJSON(toolCall.function.arguments || "{}") as Record<
				string,
				unknown
			>,
		});
	}

	const promptTokenDetails = openaiData.usage?.prompt_tokens_details;
	const normalizedInput = normalizeOpenAIInputUsage(
		openaiData.usage?.prompt_tokens,
		promptTokenDetails?.cached_tokens,
		promptTokenDetails?.cache_creation_input_tokens,
	);

	return {
		id: openaiData.id || `msg_${Date.now()}`,
		type: "message",
		role: "assistant",
		content,
		model: openaiData.model,
		// Gemini finishes a tool-calling turn with "stop", not "tool_calls";
		// Claude Code runs the calls only on a tool_use stop. A "length" stop
		// keeps max_tokens: its calls may be cut off.
		stop_reason:
			toolCalls.length > 0 &&
			(choice.finish_reason === "stop" || !choice.finish_reason)
				? "tool_use"
				: mapOpenAIFinishReason(choice.finish_reason),
		stop_sequence: undefined,
		usage: {
			input_tokens: normalizedInput.inputTokens,
			output_tokens: resolveOpenAIOutputTokens(
				openaiData.usage,
				options.outputTokensFromTotal,
			),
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
	};
}
