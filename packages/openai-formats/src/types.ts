// OpenAI API Requests/Response Types

/** Gemini's thought signature on a tool call (see gemini.ts). */
export interface OpenAIToolCallExtraContent {
	google?: { thought_signature?: string };
}

export interface OpenAIToolCall {
	id: string;
	type: "function";
	function: {
		name: string;
		arguments: string;
	};
	extra_content?: OpenAIToolCallExtraContent;
}

export interface OpenAIContentPart {
	type: string;
	text?: string;
	cache_control?: { type: string };
	image_url?: { url: string };
}

export interface OpenAIMessage {
	role: "system" | "user" | "assistant" | "tool";
	content: string | null | OpenAIContentPart[];
	tool_calls?: OpenAIToolCall[];
	tool_call_id?: string;
	reasoning_content?: string;
}

export interface OpenAITool {
	type: "function";
	function: {
		name: string;
		description?: string;
		parameters?: Record<string, unknown>;
	};
}

export type OpenAIToolChoice =
	| "auto"
	| "none"
	| "required"
	| { type: "function"; function: { name: string } };

export interface OpenAIJsonSchemaResponseFormat {
	type: "json_schema";
	json_schema: {
		name: string;
		schema: Record<string, unknown>;
		strict: boolean;
	};
}

export interface OpenAIRequest {
	model: string;
	messages: OpenAIMessage[];
	max_tokens?: number;
	/** The name OpenAI's current models require in place of `max_tokens`. */
	max_completion_tokens?: number;
	temperature?: number;
	top_p?: number;
	stop?: string | string[];
	stream?: boolean;
	stream_options?: { include_usage: boolean };
	tools?: OpenAITool[];
	tool_choice?: OpenAIToolChoice;
	response_format?: OpenAIJsonSchemaResponseFormat;
	reasoning?: { effort?: string };
	/** Chat Completions' flat effort field (xAI, Gemini). */
	reasoning_effort?: string;
	/** Request-level chat-template kwargs (oMLX/vLLM-style servers). */
	chat_template_kwargs?: Record<string, unknown>;
}

export interface AnthropicTextContent {
	type: "text";
	text: string;
	cache_control?: { type: string };
}

export interface AnthropicThinkingContent {
	type: "thinking";
	thinking: string;
}

export interface AnthropicImageContent {
	type: "image";
	source: {
		type: "base64" | "url";
		media_type?: string;
		data?: string;
		url?: string;
	};
}

export interface AnthropicToolUse {
	type: "tool_use";
	id: string;
	name: string;
	input?: Record<string, unknown>;
}

export interface AnthropicToolResult {
	type: "tool_result";
	tool_use_id: string;
	content?: string | AnthropicContent[];
}

/**
 * Union of all Anthropic content block types that can appear in tool results
 * or message content arrays.
 */
export type AnthropicContent =
	| AnthropicTextContent
	| AnthropicImageContent
	| AnthropicThinkingContent
	| AnthropicToolUse
	| AnthropicToolResult;

export type AnthropicContentBlock =
	| AnthropicTextContent
	| AnthropicThinkingContent
	| AnthropicToolUse
	| AnthropicToolResult;

export interface AnthropicMessage {
	role: "user" | "assistant";
	content: string | AnthropicContentBlock[];
}

export interface AnthropicTool {
	name: string;
	description?: string;
	input_schema?: Record<string, unknown>;
}

export type AnthropicToolChoice =
	| { type: "auto" }
	| { type: "any" }
	| { type: "none" }
	| { type: "tool"; name: string };

export interface AnthropicOutputFormat {
	type: string;
	schema?: Record<string, unknown>;
	name?: string;
}

export interface AnthropicRequest {
	model: string;
	max_tokens: number;
	messages: AnthropicMessage[];
	system?:
		| string
		| Array<{
				type: string;
				text?: string;
				cache_control?: { type: string };
		  }>;
	temperature?: number;
	top_p?: number;
	stop_sequences?: string[];
	stream?: boolean;
	tools?: AnthropicTool[];
	tool_choice?: AnthropicToolChoice;
	output_config?: {
		effort?: string;
		format?: AnthropicOutputFormat;
	};
	reasoning?: { effort?: string };
}

export interface OpenAIUsage {
	prompt_tokens?: number;
	completion_tokens?: number;
	total_tokens?: number;
	prompt_tokens_details?: Record<string, unknown>;
}

export interface TransformStreamContext {
	buffer: string;
	hasStarted: boolean;
	extractedModel: string;
	contextWindowSize?: number;
	hasSentStart: boolean;
	/**
	 * The thinking or text block currently open, if any. A delta of the other
	 * kind closes it and opens a fresh block at the next index; a stopped block
	 * is never written to again. tool_use blocks are tracked separately in
	 * toolCallBlockIndices and stay open until the stream ends.
	 */
	openBlock: { kind: "thinking" | "text"; index: number } | null;
	/**
	 * Thinking/text that arrived after a tool_use block started, in arrival
	 * order with same-kind runs merged. Tool blocks stay open until their
	 * buffered arguments are emitted at stream end, and an Anthropic stream
	 * completes each block before the next starts, so these are replayed as
	 * fresh blocks once the tool blocks have closed.
	 */
	deferredBlocks: Array<{ kind: "thinking" | "text"; content: string }>;
	promptTokens?: number;
	completionTokens: number;
	cacheReadInputTokens?: number;
	cacheCreationInputTokens?: number;
	encounteredToolCall: boolean;
	/** Explicit upstream choice finish_reason observed on this stream, if any. */
	finishReason?: string;
	/** Whether the explicit SSE `[DONE]` sentinel has been observed. */
	doneSeen: boolean;
	/** Whether any terminal Anthropic event (`message_stop` or `error`) was emitted. */
	terminalEmitted: boolean;
	/** A provider error terminal was emitted; no synthetic success may follow. */
	terminalErrorSeen: boolean;
	toolCallAccumulators: Record<number, string>;
	/** Tool-call slots whose cumulative arguments exceeded maxToolCallLength. */
	toolCallOverflowed: Record<number, boolean>;
	/**
	 * Monotonic counter for Anthropic content_block indices.
	 * Each new content block (text, thinking, tool_use) gets the next value.
	 * OpenAI tool_calls[].index is used only to identify the accumulator slot,
	 * NOT as the Anthropic block index.
	 */
	nextBlockIndex: number;
	/** Maps OpenAI tool_call delta index → Anthropic content_block index. */
	toolCallBlockIndices: Record<number, number>;
	/** Provider tool-call id → accumulator slot. */
	toolCallIdSlots: Record<string, number>;
	/** Accumulator slot → the provider tool-call id that opened it. */
	toolCallSlotIds: Record<number, string>;
	/**
	 * Provider index → slot, for a call moved off a provider index already
	 * holding another complete call; later id-less deltas at that index follow.
	 */
	toolCallIndexRemaps: Record<number, number>;
	/**
	 * Count output as total_tokens - prompt_tokens when that is larger than
	 * completion_tokens (Gemini leaves thinking tokens out of completion_tokens).
	 */
	outputTokensFromTotal: boolean;
	maxToolCallLength: number;
	maxToolCallIndex: number;
}

export interface OpenAIStreamDelta {
	content?: string;
	reasoning_content?: string;
	tool_calls?: Array<{
		/** Gemini omits it: each of its tool calls arrives whole in one delta. */
		index?: number;
		id?: string;
		type?: "function";
		function?: {
			name?: string;
			arguments?: string;
		};
		extra_content?: OpenAIToolCallExtraContent;
	}>;
}

export interface OpenAIResponse {
	id?: string;
	object?: string;
	model?: string;
	choices?: Array<{
		message?: {
			content?: string | null;
			role?: string;
			reasoning_content?: string;
			tool_calls?: OpenAIToolCall[];
		};
		delta?: OpenAIStreamDelta;
		finish_reason?: string;
	}>;
	usage?: OpenAIUsage;
	/** Some upstreams send the reason as a string, with `code` beside it. */
	error?:
		| string
		| {
				message?: string;
				type?: string;
				code?: string;
		  };
	code?: string;
}

export interface AnthropicResponse {
	type: "message" | "error";
	id?: string;
	role?: string;
	content?: AnthropicContentBlock[];
	model?: string;
	stop_reason?: string;
	stop_sequence?: string;
	usage?: {
		input_tokens: number;
		output_tokens: number;
		cache_read_input_tokens?: number;
		cache_creation_input_tokens?: number;
	};
	error?: {
		type: string;
		message: string;
		/** Bounded provider discriminator retained for diagnostics and clients. */
		code?: string;
	};
}
