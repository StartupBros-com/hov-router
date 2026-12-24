/**
 * WeakMap-backed request/buffer body metadata so ingress, provider transforms,
 * and transport retry/staging code share one parsed JSON representation and
 * raw payload without redundant TextDecoder/JSON.parse or Request.clone() tee
 * allocations across opaque Request boundaries.
 *
 * Safety invariants:
 * - Keyed strictly by `Request` or `ArrayBuffer` object identity via WeakMap:
 *   any newly constructed `Request` or `ArrayBuffer` starts with no metadata
 *   unless explicitly attached by the code that produced it.
 * - Callers that mutate `parsed` MUST either own it (`parsedMutable === true`
 *   and replace/detach metadata on the carrier) or copy before mutating.
 */
export interface RequestBodyMetadata {
	/** Exact serialized UTF-8 JSON text matching the Request body, when known. */
	readonly text?: string;
	/** Exact raw UTF-8 bytes matching the Request body, when known. */
	readonly buffer?: ArrayBuffer;
	/** Already-parsed top-level JSON object matching the Request body, when known. */
	readonly parsed?: Record<string, unknown>;
	/** True only when `parsed` is exclusively owned by this Request and safe to mutate in place. */
	readonly parsedMutable?: boolean;
}

const requestBodyMetadataMap = new WeakMap<Request, RequestBodyMetadata>();
const bufferParsedJsonMap = new WeakMap<ArrayBuffer, Record<string, unknown>>();

export function attachRequestBodyMetadata(
	request: Request,
	metadata: RequestBodyMetadata,
): Request {
	requestBodyMetadataMap.set(request, metadata);
	if (metadata.buffer && metadata.parsed) {
		bufferParsedJsonMap.set(metadata.buffer, metadata.parsed);
	}
	return request;
}

export function getRequestBodyMetadata(
	request: Request,
): RequestBodyMetadata | undefined {
	return requestBodyMetadataMap.get(request);
}

export function associateBufferParsedJson(
	buffer: ArrayBuffer,
	parsed: Record<string, unknown>,
): void {
	bufferParsedJsonMap.set(buffer, parsed);
}

export function detachBufferParsedJson(
	buffer: ArrayBuffer | null | undefined,
): void {
	if (buffer) {
		bufferParsedJsonMap.delete(buffer);
	}
}

export function getBufferParsedJson(
	buffer: ArrayBuffer,
): Record<string, unknown> | undefined {
	return bufferParsedJsonMap.get(buffer);
}
