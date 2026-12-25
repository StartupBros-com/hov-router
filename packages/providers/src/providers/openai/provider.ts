import { getChatTemplateReasoningAccountIds } from "@hov-router/config";
import {
	AuthError,
	attachRequestBodyMetadata,
	getRequestBodyMetadata,
	resolveCompatibleEndpoint,
	ValidationError,
} from "@hov-router/core";
import { Logger } from "@hov-router/logger";
import {
	type AnthropicRequest,
	convertAnthropicPathToOpenAI,
	convertAnthropicRequestToOpenAI,
	convertOpenAIResponseToAnthropic,
	isGeminiOpenAIEndpoint,
	type OpenAIRequest,
	sanitizeHeaders,
	toGeminiReasoningEffort,
	transformStreamingResponse,
} from "@hov-router/openai-formats";
import type { Account } from "@hov-router/types";
import { BaseProvider } from "../../base";
import type {
	ProviderPathCapability,
	RateLimitInfo,
	TokenRefreshResult,
} from "../../types";
import {
	drainReader,
	transferResponseDrainTransport,
} from "../../utils/stream-drain";

const log = new Logger("OpenAICompatibleProvider");

/** Rounds up onto the chat template's off/low/high/max ladder; `ultra`, above
 * its top, takes `max`. */
const CHAT_TEMPLATE_EFFORT_MAP: Readonly<Record<string, string>> = {
	low: "low",
	medium: "high",
	high: "high",
	xhigh: "max",
	max: "max",
	ultra: "max",
};

export class OpenAICompatibleProvider extends BaseProvider {
	name = "openai-compatible";
	override readonly cacheReplayModelStrategy = "transformed-body" as const;

	canHandle(_path: string): boolean {
		return true;
	}

	getPathCapability(path: string): ProviderPathCapability {
		// Compatible endpoint configuration is not proof of a structured count API.
		return {
			operation:
				path === "/v1/messages/count_tokens"
					? "count_tokens"
					: path === "/v1/messages" ||
							path === "/v1/chat/completions" ||
							path === "/v1/responses"
						? "generation"
						: "other",
			support: "unknown",
		};
	}

	async refreshToken(
		account: Account,
		_clientId: string,
	): Promise<TokenRefreshResult> {
		// KTD4/R2: resolve the static credential from the canonical `api_key`
		// column, falling back to a legacy row that mirrors its key into
		// `refresh_token` (older CLI-created accounts). A CLI-created compatible
		// account never carries an OAuth-shaped refresh token, so reading
		// `api_key` first is the correct contract.
		const rawApiKey = account.api_key ?? account.refresh_token;

		if (!rawApiKey) {
			throw new AuthError(`No API key available for account ${account.name}`, {
				accountId: account.id,
				provider: account.provider,
			});
		}
		const apiKey: string = rawApiKey;

		// For API key based providers, we don't need to refresh tokens
		// Just return the existing API key as both access and refresh token
		return {
			accessToken: apiKey,
			expiresAt: Date.now() + 365 * 24 * 60 * 60 * 1000, // 1 year from now
			refreshToken: "", // Empty string prevents DB update for API key accounts
		};
	}

	buildUrl(path: string, query: string, account?: Account): string {
		// Fail-closed endpoint resolution (R3): a compatible account with a
		// missing or invalid endpoint must become unavailable rather than
		// silently routing to the default OpenAI host.
		if (!account) {
			throw new ValidationError(
				"compatible account is required to resolve an endpoint",
				"account",
			);
		}
		const resolution = resolveCompatibleEndpoint(account);
		if (!resolution.ok) {
			throw new ValidationError(
				`account '${account.name}' has no valid custom endpoint — cannot route to a compatible provider`,
				"custom_endpoint",
			);
		}
		const endpoint = resolution.endpoint;

		// Convert Anthropic paths to OpenAI-compatible paths
		// Anthropic: /v1/messages → OpenAI: /v1/chat/completions
		// Google's endpoint carries its own version (`/v1beta/openai`), so it
		// takes the path without `/v1`, like an endpoint ending in `/v1`.
		const gemini = isGeminiOpenAIEndpoint(endpoint);
		let openaiPath = convertAnthropicPathToOpenAI(path);
		if ((endpoint.endsWith("/v1") || gemini) && openaiPath.startsWith("/v1/")) {
			openaiPath = openaiPath.replace(/^\/v1/, "");
		}

		// Google binds query parameters to request fields and answers 400 for
		// unknown ones, such as Claude Code's `?beta=true`. Router
		// authenticates by header, so Google's endpoint gets no query.
		return `${endpoint}${openaiPath}${gemini ? "" : query}`;
	}

	prepareHeaders(
		headers: Headers,
		_accessToken?: string,
		apiKey?: string,
	): Headers {
		const newHeaders = new Headers(headers);

		// SECURITY: Remove the client's credentials when we have provider credentials
		// to prevent credential leakage. A client presents the router's own API key
		// in either `authorization` or `x-api-key`; an OpenAI-compatible endpoint
		// ignores the second header, but it still receives it, so both go. If no
		// credentials provided (passthrough mode), preserve the client's own for
		// direct API access.
		// Use explicit undefined checks to handle empty strings correctly.
		if (_accessToken !== undefined || apiKey !== undefined) {
			newHeaders.delete("authorization");
			newHeaders.delete("x-api-key");
		}

		// OpenAI uses Bearer token authentication with API key
		if (apiKey) {
			newHeaders.set("Authorization", `Bearer ${apiKey}`);
		} else if (_accessToken) {
			newHeaders.set("Authorization", `Bearer ${_accessToken}`);
		}

		newHeaders.delete("host");

		// Remove Anthropic-specific headers
		newHeaders.delete("anthropic-version");
		newHeaders.delete("anthropic-dangerous-direct-browser-access");

		return newHeaders;
	}

	parseRateLimit(response: Response): RateLimitInfo {
		// OpenAI-compatible providers (OpenRouter, etc.) should never be marked as rate-limited
		// by our load balancer. They handle their own rate limiting and return errors inline.
		// We always return isRateLimited: false to prevent the account from being marked unavailable.

		// Extract rate limit info headers if present (for informational purposes only)
		const resetHeader = response.headers.get("x-ratelimit-reset-requests");
		const remainingHeader = response.headers.get(
			"x-ratelimit-remaining-requests",
		);

		const resetTime = resetHeader ? Number(resetHeader) * 1000 : undefined;
		const remaining = remainingHeader ? Number(remainingHeader) : undefined;

		// Always return isRateLimited: false - do not block OpenAI-compatible accounts
		return {
			isRateLimited: false,
			resetTime,
			statusHeader: "allowed",
			remaining,
		};
	}

	protected resolveStreamContextWindow(
		_model: string,
		_account: Account | null,
	): number | undefined {
		return undefined;
	}

	async processResponse(
		response: Response,
		account: Account | null,
	): Promise<Response> {
		// Convert OpenAI response format back to Anthropic format
		const contentType = response.headers.get("content-type");

		const outputTokensFromTotal = this.isGeminiAccount(account);

		if (contentType?.includes("application/json")) {
			try {
				const clone = response.clone();
				const data = await clone.json();
				const anthropicData = convertOpenAIResponseToAnthropic(data, {
					outputTokensFromTotal,
				});

				// Success path: callers receive the converted response, so the
				// original is discarded here. `clone()` teed the body — leaving
				// the original branch unread keeps the tee buffering for a body
				// nobody will ever consume, on every JSON response this provider
				// converts. `reader.cancel()` is a no-op on released Bun versions;
				// draining to `done` releases the native buffer. The promise is not
				// awaited because nothing downstream depends on it. Only the success
				// path may do this: the catch below returns the original intact.
				const discardedBody = response.body;
				if (discardedBody && !discardedBody.locked) {
					void drainReader(discardedBody.getReader());
				}

				return new Response(JSON.stringify(anthropicData), {
					status: response.status,
					statusText: response.statusText,
					headers: sanitizeHeaders(response.headers),
				});
			} catch (error) {
				log.error(
					"Failed to convert OpenAI response to Anthropic format:",
					error,
				);
				// If conversion fails, return original response
			}
		}

		// For streaming responses, we need to transform the SSE stream
		if (contentType?.includes("text/event-stream")) {
			const transformed = transformStreamingResponse(response, {
				contextWindowForModel: (model) =>
					this.resolveStreamContextWindow(model, account),
				outputTokensFromTotal,
			});
			transferResponseDrainTransport(response, transformed);
			return transformed;
		}

		// For non-JSON responses, return as-is with sanitized headers
		const sanitized = new Response(response.body, {
			status: response.status,
			statusText: response.statusText,
			headers: sanitizeHeaders(response.headers),
		});
		transferResponseDrainTransport(response, sanitized);
		return sanitized;
	}

	/**
	 * Transform request body from Anthropic format to OpenAI format
	 */
	async transformRequestBody(
		request: Request,
		account?: Account,
	): Promise<Request> {
		const contentType = request.headers.get("content-type");

		if (!contentType?.includes("application/json")) {
			return request; // Not a JSON request, return as-is
		}

		try {
			const requestMeta = getRequestBodyMetadata(request);
			const body =
				requestMeta?.parsed !== undefined
					? { ...requestMeta.parsed }
					: requestMeta?.text !== undefined
						? (JSON.parse(requestMeta.text) as Record<string, unknown>)
						: ((await request.json()) as Record<string, unknown>);

			// Derive endpoint + model from this request's own account/body — never
			// from shared instance state. The provider instance is a long-lived
			// singleton reused across every in-flight request, and buildUrl() runs
			// before this await, so a concurrent request for a different account
			// can interleave in between. Reading instance fields here would let
			// that other request's endpoint/model win the race and cause
			// DashScope-only cache_control/enable_thinking to land on the wrong
			// provider or get dropped entirely.
			//
			// Fail-closed endpoint resolution (R3): if the endpoint is missing or
			// invalid, endpoint stays undefined and the DashScope hooks are
			// skipped. This does not throw — the actual URL is built by
			// buildUrl, which does throw when the endpoint is invalid.
			let endpoint: string | undefined;
			if (account) {
				const resolution = resolveCompatibleEndpoint(account);
				if (resolution.ok) {
					endpoint = resolution.endpoint;
				}
			}
			const gemini = isGeminiOpenAIEndpoint(endpoint);
			const effectiveAccount = this.beforeConvert(body, account);
			const openaiBody = convertAnthropicRequestToOpenAI(
				body as unknown as AnthropicRequest,
				effectiveAccount,
				{ geminiThoughtSignatures: gemini },
			);
			const physicalModel = openaiBody.model;
			this.afterConvert(openaiBody, endpoint, physicalModel);

			// Inject enable_thinking for reasoning models on DashScope
			this.injectDashScopeReasoning(openaiBody, body, endpoint, physicalModel);

			// Opt-in: route effort through the chat template for allowlisted accounts
			this.injectChatTemplateReasoning(openaiBody, account);

			if (gemini) this.applyGeminiReasoningEffort(openaiBody);

			// OpenAI's own current models refuse `max_tokens`; other
			// compatible servers may only know that name.
			if (endpoint && new URL(endpoint).hostname === "api.openai.com") {
				openaiBody.max_completion_tokens = openaiBody.max_tokens;
				delete openaiBody.max_tokens;
			}

			const newHeaders = new Headers(request.headers);
			newHeaders.set("content-type", "application/json");
			newHeaders.delete("content-length");

			const serializedBody = JSON.stringify(openaiBody);
			return attachRequestBodyMetadata(
				new Request(request.url, {
					method: request.method,
					headers: newHeaders,
					body: serializedBody,
				}),
				{
					text: serializedBody,
					parsed: openaiBody as unknown as Record<string, unknown>,
					parsedMutable: false,
				},
			);
		} catch (error) {
			if (error instanceof ValidationError) {
				throw error;
			}
			log.error(
				"Failed to transform Anthropic request to OpenAI format:",
				error,
			);
			return request; // Return original request if transformation fails
		}
	}

	private isGeminiAccount(account: Account | null | undefined): boolean {
		if (!account) return false;
		const resolution = resolveCompatibleEndpoint(account);
		return resolution.ok && isGeminiOpenAIEndpoint(resolution.endpoint);
	}

	/**
	 * Google's OpenAI-compatible endpoint answers the nested `reasoning` object
	 * with HTTP 400 ("Unknown name") and reads only the flat
	 * `reasoning_effort`, whose top value is `xhigh` (it refuses `max`).
	 * Probed live on gemini-4-neon, 2026-12-06 (#1132).
	 */
	private applyGeminiReasoningEffort(openaiBody: OpenAIRequest): void {
		const effort = openaiBody.reasoning?.effort;
		delete openaiBody.reasoning;
		if (effort === undefined) return;
		openaiBody.reasoning_effort = toGeminiReasoningEffort(effort);
	}

	/**
	 * Check if this provider supports OAuth
	 */
	supportsOAuth(): boolean {
		return false; // OpenAI-compatible providers use API keys
	}

	/**
	 * Check if this provider supports usage tracking
	 */
	supportsUsageTracking(): boolean {
		return true; // OpenAI-compatible providers support usage tracking via response body
	}

	/**
	 * Hook called after converting Anthropic request to OpenAI format.
	 * Override to inject provider-specific fields (e.g., cache_control, vision flags).
	 */
	protected afterConvert(
		body: OpenAIRequest,
		endpoint?: string,
		model?: string,
	): void {
		// Inject cache_control for Alibaba/DashScope endpoints
		if (this.shouldInjectAlibabaCaching(endpoint, model)) {
			this.injectAlibabaCaching(body);
		}
	}

	/**
	 * Hook called before converting Anthropic request to OpenAI format.
	 * Override to adjust the account (e.g., inject default model mappings).
	 * Returns the account to use for model mapping.
	 */
	protected beforeConvert(
		_body: Record<string, unknown>,
		account?: Account,
	): Account | undefined {
		return account;
	}

	/**
	 * Check if we should inject Alibaba-style prompt caching.
	 * Only triggered for Qwen models on DashScope or OpenCode Go endpoints.
	 * These endpoints support Alibaba's cacheControl format for Qwen models only.
	 */
	private shouldInjectAlibabaCaching(
		endpointParam?: string,
		modelParam?: string,
	): boolean {
		// Check if current request is for a DashScope or OpenCode Go endpoint
		const endpoint = endpointParam?.toLowerCase() || "";
		const isDashScopeEndpoint =
			endpoint.includes("dashscope.aliyuncs.com") ||
			endpoint.includes("opencode.ai/zen/go");

		if (!isDashScopeEndpoint) return false;

		// Only apply caching for Qwen models (qwen3.5-plus, qwen3.6-plus, etc.)
		// Other models on these endpoints use different SDKs (openai-compatible, anthropic)
		const model = modelParam?.toLowerCase() || "";
		return model.includes("qwen");
	}

	/**
	 * Inject Alibaba-style cache_control on system and final messages.
	 * Uses OpenAI-compatible format (snake_case) since DashScope endpoint is /compatible-mode/v1.
	 * Mirrors opencode's applyCaching logic for prompt caching.
	 */
	private injectAlibabaCaching(body: OpenAIRequest): void {
		if (!body.messages || body.messages.length === 0) return;

		// Find system messages (first 2) and final messages (last 2)
		const systemMessages = body.messages
			.filter((msg) => msg.role === "system")
			.slice(0, 2);

		const nonSystemMessages = body.messages.filter(
			(msg) => msg.role !== "system",
		);
		const finalMessages = nonSystemMessages.slice(-2);

		// Apply caching to these messages
		const messagesToCache = [...systemMessages, ...finalMessages];

		for (const msg of messagesToCache) {
			// DashScope OpenAI-compatible endpoint expects snake_case cache_control
			if (Array.isArray(msg.content)) {
				// Find last valid content part
				const lastPart = msg.content[msg.content.length - 1];
				if (
					lastPart &&
					typeof lastPart === "object" &&
					lastPart.type === "text"
				) {
					// Inject cache_control (snake_case for OpenAI-compatible API)
					lastPart.cache_control = { type: "ephemeral" };
				}
			} else if (typeof msg.content === "string" && msg.content.length > 0) {
				// Convert string content to array with cache_control
				msg.content = [
					{
						type: "text",
						text: msg.content,
						cache_control: { type: "ephemeral" },
					},
				];
			}
		}

		log.debug(
			`Injected cache_control for ${messagesToCache.length} messages on DashScope endpoint`,
		);
	}

	/**
	 * For allowlisted accounts only, move the resolved reasoning effort from the
	 * nested OpenAI `reasoning.effort` to request-level
	 * `chat_template_kwargs.reasoning_effort`. oMLX/vLLM-style servers (e.g.
	 * GLM behind LiteLLM) ignore nested `reasoning` and honour only the
	 * chat-template kwarg, whose template accepts off/low/high/max. Efforts are
	 * rounded UP to that ladder (never lowered). This is opt-in via
	 * HOV_ROUTER_CHAT_TEMPLATE_REASONING_ACCOUNTS (account IDs) because real OpenAI
	 * endpoints 400 on unknown request parameters.
	 */
	private injectChatTemplateReasoning(
		openaiBody: OpenAIRequest,
		account?: Account,
	): void {
		if (!account || !getChatTemplateReasoningAccountIds().has(account.id)) {
			return;
		}
		const from = openaiBody.reasoning?.effort;
		if (from === undefined) return;
		const to = Object.hasOwn(CHAT_TEMPLATE_EFFORT_MAP, from)
			? CHAT_TEMPLATE_EFFORT_MAP[from]
			: undefined;
		if (to === undefined) {
			log.debug(
				`Chat-template reasoning: unmapped effort "${from}" for account ${account.id}; body left unchanged`,
			);
			return;
		}
		openaiBody.chat_template_kwargs = {
			...openaiBody.chat_template_kwargs,
			reasoning_effort: to,
		};
		delete openaiBody.reasoning;
		log.debug(
			`Chat-template reasoning for account ${account.id}: ${from} -> ${to}`,
		);
	}

	/**
	 * Inject enable_thinking for reasoning models on DashScope.
	 * DashScope's OpenAI-compatible API requires this flag to return reasoning_content.
	 * Without it, reasoning models like Qwen-Plus, Qwen3, qwq, etc. never output thinking tokens.
	 */
	private injectDashScopeReasoning(
		openaiBody: OpenAIRequest,
		anthropicBody: Record<string, unknown>,
		endpointParam?: string,
		modelParam?: string,
	): void {
		// Only apply for DashScope endpoints
		const endpoint = endpointParam?.toLowerCase() || "";
		if (
			!endpoint.includes("dashscope.aliyuncs.com") &&
			!endpoint.includes("opencode.ai/zen/go")
		)
			return;

		// Check if model is a reasoning model (has thinking/reasoning capabilities)
		const modelId = modelParam?.toLowerCase() || "";
		// `thinking` is an Anthropic extension outside this method's broad input
		// type; narrow only the property used here without reintroducing shared
		// provider-instance request state.
		const anthropicThinking = anthropicBody as {
			thinking?: { type?: string };
		};
		const isReasoningModel =
			modelId.includes("qwen") ||
			modelId.includes("qwq") ||
			modelId.includes("deepseek-r1") ||
			// Also check if anthropic request indicates thinking
			anthropicThinking.thinking?.type === "enabled";

		// Skip if it's kimi-k2-thinking (returns reasoning_content by default)
		if (modelId.includes("kimi-k2-thinking")) return;

		// Inject enable_thinking flag
		if (isReasoningModel) {
			(
				openaiBody as OpenAIRequest & { enable_thinking?: boolean }
			).enable_thinking = true;
			log.debug(
				`Injected enable_thinking for DashScope reasoning model: ${modelId}`,
			);
		}
	}
}
