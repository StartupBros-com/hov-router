import {
	attachRequestBodyMetadata,
	getRequestBodyMetadata,
	mapModelName,
} from "@hov-router/core";
import { Logger } from "@hov-router/logger";
import type { Account } from "@hov-router/types";
import { stripCodexReasoningRetention } from "./codex-reasoning-retention";
import {
	applySkillElision,
	resolveSkillElisionBlockedSkills,
} from "./skill-elision";

const log = new Logger("ModelMappingUtils");
const bodyDecoder = new TextDecoder();

export interface TransformRequestBody {
	model?: string;
	messages?: Array<{
		role: string;
		content: string | Array<{ type: string; text: string }>;
	}>;
	max_tokens?: number;
	temperature?: number;
	top_p?: number;
	top_k?: number;
	stop_sequences?: string[] | null;
	stream?: boolean;
	tools?: Array<{
		name: string;
		description: string;
		input_schema: Record<string, unknown>;
	}>;
	tool_choice?: {
		type: string;
		name?: string;
	} | null;
	system?: string;
	// Add other common fields as needed
}

/**
 * Standardized model mapping utility for all providers
 * Ensures consistent behavior across different provider implementations
 * Optimized for performance: O(1) exact match + O(k) pattern matching where k is the number of known patterns
 *
 * @param anthropicModel - The original Anthropic model name
 * @param account - The account containing model_mappings configuration
 * @returns The mapped model name or the original if no mapping exists
 *
 * @example
 * const mapped = getModelName("claude-sonnet-4-5", account);
 * // Returns "custom-sonnet" if account has mapping: {"claude-sonnet-4-5": "custom-sonnet"}
 */
export function getModelName(
	anthropicModel: string,
	account: Account | undefined,
): string {
	if (!anthropicModel || !account) {
		return anthropicModel;
	}
	return mapModelName(anthropicModel, account);
}

/**
 * Read a request body ONCE (without `request.clone()`) for model transformation,
 * returning the raw bytes plus a `rebuild` helper that constructs a forwardable
 * Request from a body.
 *
 * Why this exists: `request.clone()` on a body-bearing Request forces Bun to
 * buffer the entire body natively to feed the tee, and that native buffer is
 * never returned to the OS in a long-lived process, leaking ~1x the request
 * body size on every proxied request. Consuming the body with `arrayBuffer()`
 * and rebuilding the Request from the bytes avoids the tee entirely. Because the
 * original body is consumed, callers MUST forward the returned Request.
 */
async function readBodyForTransform(request: Request): Promise<{
	bytes: ArrayBuffer | null;
	rebuild: (body: BodyInit) => Request;
}> {
	// Rebuilding from `request.url` (a string) does not inherit the signal, so
	// it is carried over explicitly — otherwise a client disconnect can no
	// longer abort the upstream fetch for every caller of this helper.
	// The inbound content-length must not ride along either: every transform
	// that reaches rebuild() changed the body's byte length (model rename,
	// reasoning strip, skill elision), and a Request constructed with an
	// explicit content-length keeps it verbatim rather than recomputing, so
	// the upstream fetch would see wrong framing. Deleting it lets the length
	// be derived from the actual bytes (same fix muse-spark applies locally).
	const rebuild = (body: BodyInit): Request => {
		const headers = new Headers(request.headers);
		headers.delete("content-length");
		return new Request(request.url, {
			method: request.method,
			headers,
			body,
			signal: request.signal,
		});
	};
	try {
		return { bytes: await request.arrayBuffer(), rebuild };
	} catch (error) {
		log.debug("Failed to read request body for model transform:", error);
		return { bytes: null, rebuild };
	}
}

/**
 * Generic model transformation function that can be used by all providers
 * Handles the common pattern of transforming request body models
 *
 * @param request - The incoming request object to transform
 * @param account - The account containing model_mappings configuration
 * @param providerSpecificMapping - Optional provider-specific mapping function
 * @returns A new Request object with transformed body, or the original if no changes needed
 *
 * @example
 * const transformed = await transformRequestBodyModel(request, account);
 * // Transforms the request body model based on account mappings
 */
export async function transformRequestBodyModel<T extends TransformRequestBody>(
	request: Request,
	account?: Account | undefined,
	providerSpecificMapping?: (model: string, account?: Account) => string,
	providerName?: string,
): Promise<Request> {
	// Only JSON bodies carry a model to map; anything else passes through
	// untouched (and is left un-consumed so identity is preserved), matching the
	// openai/codex providers' content-type guard.
	const contentType = request.headers.get("content-type");
	if (!contentType?.includes("application/json")) {
		return request;
	}

	const meta = getRequestBodyMetadata(request);
	const rebuildFromRequest = (body: BodyInit): Request => {
		const headers = new Headers(request.headers);
		headers.delete("content-length");
		return new Request(request.url, {
			method: request.method,
			headers,
			body,
			signal: request.signal,
		});
	};

	let bytes: ArrayBuffer | null = meta?.buffer ?? null;
	let rebuild = rebuildFromRequest;
	let rawParsedBody: T | undefined = meta?.parsed as T | undefined;
	let sharedParsed = rawParsedBody !== undefined && !meta?.parsedMutable;

	if (rawParsedBody === undefined) {
		// Read the body ONCE via arrayBuffer rather than `request.clone()` + `.json()`.
		// Cloning a body-bearing Request forces Bun to buffer the entire body natively
		// to feed the tee, and that native buffer is never returned to the OS in this
		// long-lived process, a leak of ~1x the request-body size on EVERY proxied
		// request (the dominant proxy memory leak). Consuming + rebuilding avoids the
		// tee entirely. The original `request` body is consumed here, so callers must
		// use the returned Request (the existing contract, every caller already does).
		const read = await readBodyForTransform(request);
		bytes = read.bytes;
		rebuild = read.rebuild;
		if (!bytes) return request;
	}

	try {
		if (rawParsedBody === undefined) {
			rawParsedBody = JSON.parse(
				meta?.text ?? bodyDecoder.decode(bytes as ArrayBuffer),
			) as T;
			sharedParsed = false;
		}
		// The Responses adapter's Codex carrier belongs solely to Codex. A later
		// provider failover must not forward private adapter metadata upstream.
		const carrierStripped = "__hov_router_codex_passthrough" in rawParsedBody;
		let carrierSafeBody: T = rawParsedBody;
		if (carrierStripped) {
			const {
				__hov_router_codex_passthrough: _codexPassthrough,
				...withoutCodexPassthrough
			} = rawParsedBody as T & {
				__hov_router_codex_passthrough?: unknown;
			};
			carrierSafeBody = withoutCodexPassthrough as T;
			sharedParsed = false;
		}
		const parsedBody: T = providerName
			? applySkillElision(
					providerName,
					carrierSafeBody,
					resolveSkillElisionBlockedSkills(),
				)
			: carrierSafeBody;
		const bodyChangedByElision = parsedBody !== rawParsedBody;
		if (parsedBody !== carrierSafeBody) sharedParsed = false;
		const { body: strippedBody, strippedCount } =
			stripCodexReasoningRetention(parsedBody);
		let body = strippedBody;
		if (strippedBody !== parsedBody) sharedParsed = false;
		let modelChanged = false;

		// Only transform if model field exists
		if (body.model) {
			const originalModel = body.model;
			const mappedModel = providerSpecificMapping
				? providerSpecificMapping(originalModel, account)
				: getModelName(originalModel, account);

			// Only rewrite the body if the model actually changed
			if (mappedModel !== originalModel) {
				if (sharedParsed) {
					body = { ...body, model: mappedModel };
					sharedParsed = false;
				} else {
					body.model = mappedModel;
				}
				modelChanged = true;
				log.debug(
					`Mapped model in request: ${originalModel} -> ${mappedModel}`,
				);
			}
		}

		if (modelChanged || strippedCount > 0 || bodyChangedByElision) {
			const serialized = JSON.stringify(body);
			const out = rebuild(serialized);
			attachRequestBodyMetadata(out, {
				text: serialized,
				parsed: body as unknown as Record<string, unknown>,
				parsedMutable: false,
			});
			return out;
		}

		// No model, elision, carrier, or reasoning change.
		if (meta?.parsed !== undefined) {
			if (!request.headers.has("content-length")) {
				return request;
			}
			const out = rebuild(
				meta.buffer ? new Uint8Array(meta.buffer) : (meta.text ?? ""),
			);
			attachRequestBodyMetadata(out, {
				buffer: meta.buffer,
				text: meta.text,
				parsed: meta.parsed,
				parsedMutable: false,
			});
			return out;
		}

		// Forward the original bytes untouched and attach the parsed body so
		// downstream callers do not re-clone or re-parse it.
		const out = rebuild(bytes as ArrayBuffer);
		if (
			rawParsedBody &&
			typeof rawParsedBody === "object" &&
			!Array.isArray(rawParsedBody)
		) {
			attachRequestBodyMetadata(out, {
				buffer: bytes as ArrayBuffer,
				parsed: rawParsedBody as unknown as Record<string, unknown>,
				parsedMutable: false,
			});
		}
		return out;
	} catch (error) {
		log.debug("Failed to transform request body model:", error);
		// Non-JSON / unexpected body, forward the raw bytes unchanged.
		return bytes ? rebuild(bytes) : request;
	}
}

/**
 * Optimized model transformation for providers that need to force all models to a specific one
 * Uses direct body object mutation for better performance while creating a new Request object
 *
 * @param request - The incoming request object to transform
 * @param targetModel - The target model name to force all requests to
 * @returns A new Request object with the model forced to targetModel, or the original if no changes needed
 *
 * @example
 * const transformed = await transformRequestBodyModelForce(request, "MiniMax-M2");
 * // Forces all models in the request to "MiniMax-M2"
 */
export async function transformRequestBodyModelForce(
	request: Request,
	targetModel: string,
): Promise<Request> {
	// Non-JSON bodies pass through untouched (un-consumed, identity preserved).
	const contentType = request.headers.get("content-type");
	if (!contentType?.includes("application/json")) {
		return request;
	}

	const meta = getRequestBodyMetadata(request);
	if (meta?.parsed !== undefined) {
		const cached = meta.parsed;
		if (cached.model) {
			const updated = meta.parsedMutable
				? Object.assign(cached, { model: targetModel })
				: { ...cached, model: targetModel };
			log.debug(`Forced model mapping to: ${targetModel}`);
			const serialized = JSON.stringify(updated);
			const headers = new Headers(request.headers);
			headers.delete("content-length");
			const out = new Request(request.url, {
				method: request.method,
				headers,
				body: serialized,
				signal: request.signal,
			});
			attachRequestBodyMetadata(out, {
				text: serialized,
				parsed: updated,
				parsedMutable: false,
			});
			return out;
		}
		return request;
	}

	// Same no-clone rationale as transformRequestBodyModel above: avoid the native
	// body-buffer leak from `request.clone()` by reading the body once and
	// rebuilding the forwardable Request from the bytes.
	const { bytes, rebuild } = await readBodyForTransform(request);
	if (!bytes) return request;

	try {
		const body = JSON.parse(bodyDecoder.decode(bytes));

		// Direct body mutation for performance - avoids object spreading overhead
		if (body && typeof body === "object" && body.model) {
			body.model = targetModel;
			log.debug(`Forced model mapping to: ${targetModel}`);
			const serialized = JSON.stringify(body);
			const out = rebuild(serialized);
			attachRequestBodyMetadata(out, {
				text: serialized,
				parsed: body as Record<string, unknown>,
				parsedMutable: false,
			});
			return out;
		}

		// No model field, forward the original bytes untouched.
		const out = rebuild(bytes);
		if (body && typeof body === "object" && !Array.isArray(body)) {
			attachRequestBodyMetadata(out, {
				buffer: bytes,
				parsed: body as Record<string, unknown>,
				parsedMutable: false,
			});
		}
		return out;
	} catch (error) {
		log.debug("Failed to force model mapping:", error);
		// Non-JSON / unexpected body, forward the raw bytes unchanged.
		return rebuild(bytes);
	}
}
