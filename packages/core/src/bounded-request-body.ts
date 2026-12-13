/** Canonical maximum request body accepted for direct proxy and adapter defense. */
export const MAX_REQUEST_BODY_BYTES = 32 * 1024 * 1024;

export type RequestBodyTooLargeSource = "declared" | "streamed";

/** A request body exceeded the configured byte limit before it could be replayed. */
export class RequestBodyTooLargeError extends Error {
	readonly source: RequestBodyTooLargeSource;
	readonly limit: number;

	constructor(
		source: RequestBodyTooLargeSource,
		limit: number,
		options?: ErrorOptions,
	) {
		super(`Request body exceeds the ${limit}-byte limit.`, options);
		this.name = "RequestBodyTooLargeError";
		this.source = source;
		this.limit = limit;
	}
}

/** JSON serialization crossed its bounded synthetic-body admission limit. */
export class BoundedJsonTooLargeError extends Error {}

function isJsonOmittable(value: unknown): boolean {
	return (
		typeof value === "undefined" ||
		typeof value === "function" ||
		typeof value === "symbol"
	);
}

function jsonStringUtf8ByteLengthExact(str: string): number {
	const len = str.length;
	if (len >= 64) {
		return Buffer.byteLength(JSON.stringify(str), "utf8");
	}
	let bytes = 2; // surrounding '"' quotes
	for (let i = 0; i < len; i += 1) {
		const c = str.charCodeAt(i);
		if (c >= 0x20 && c <= 0x7f) {
			bytes += c === 0x22 || c === 0x5c ? 2 : 1;
		} else if (c < 0x20) {
			bytes +=
				c === 0x08 || c === 0x09 || c === 0x0a || c === 0x0c || c === 0x0d
					? 2
					: 6;
		} else if (c <= 0x7ff) {
			bytes += 2;
		} else if (c >= 0xd800 && c <= 0xdbff) {
			if (i + 1 < len) {
				const next = str.charCodeAt(i + 1);
				if (next >= 0xdc00 && next <= 0xdfff) {
					bytes += 4;
					i += 1;
					continue;
				}
			}
			// ES2019 well-formed JSON.stringify escapes lone surrogates as \udXXX.
			bytes += 6;
		} else if (c >= 0xdc00 && c <= 0xdfff) {
			bytes += 6;
		} else {
			bytes += 3;
		}
	}
	return bytes;
}

function jsonStringUtf8ByteLength(
	str: string,
	remainingBudget: number,
): number {
	// Every UTF-16 code unit expands to at most 6 UTF-8 bytes in JSON (\uXXXX).
	// When the O(1) upper bound fits easily within the remaining budget, skip
	// scanning/serializing the string during pre-flight admission.
	const upperBound = str.length * 6 + 2;
	if (upperBound <= remainingBudget) {
		return upperBound;
	}
	return jsonStringUtf8ByteLengthExact(str);
}

function jsonLeafByteLength(
	value: unknown,
	remainingBudget: number,
): number | undefined {
	if (value === null) return 4;
	switch (typeof value) {
		case "string":
			return jsonStringUtf8ByteLength(value, remainingBudget);
		case "number":
			return Number.isFinite(value) ? String(value).length : 4;
		case "boolean":
			return value ? 4 : 5;
		case "undefined":
		case "function":
		case "symbol":
			return undefined;
		case "bigint":
			throw new TypeError("Cannot serialize bigint as JSON");
		default: {
			const serialized = JSON.stringify(value);
			return serialized === undefined
				? undefined
				: Buffer.byteLength(serialized, "utf8");
		}
	}
}

/**
 * Serializes a synthetic JSON body without materializing output beyond `limit`.
 * It follows JSON.stringify's traversal semantics for values, toJSON methods,
 * omitted properties, arrays, circular references, and bigint values.
 */
export function serializeBoundedJson(value: unknown, limit: number): string {
	if (limit < 0) throw new BoundedJsonTooLargeError();
	const ancestors = new Set<object>();
	// Track a conservative upper bound during traversal so payloads well below
	// `limit` (e.g. <5 MiB under a 32 MiB cap) avoid scanning string contents
	// altogether; if the upper bound ever exceeds `limit`, re-run with exact
	// per-string byte counting before deciding whether to reject.
	const runEstimate = (exact: boolean): number | undefined => {
		const measureString = (str: string, remaining: number): number =>
			exact
				? jsonStringUtf8ByteLengthExact(str)
				: jsonStringUtf8ByteLength(str, remaining);
		const add = (total: number, increment: number): number => {
			if (increment > limit - total) throw new BoundedJsonTooLargeError();
			return total + increment;
		};
		const estimate = (
			current: unknown,
			key: string,
			budget: number,
		): number | undefined => {
			if (current === null || typeof current !== "object") {
				if (typeof current === "string") {
					const len = measureString(current, budget);
					if (len > budget) throw new BoundedJsonTooLargeError();
					return len;
				}
				return jsonLeafByteLength(current, budget);
			}

			// JSON.stringify invokes toJSON before beginning circular-reference
			// tracking for the value it returns. A self-return is therefore traversed
			// once as the original object, not recursively re-serialized through toJSON.
			const toJson = (current as { toJSON?: unknown }).toJSON;
			if (typeof toJson === "function") {
				const replacement = toJson.call(current, key);
				if (replacement !== current) return estimate(replacement, key, budget);
			}

			if (current instanceof String) {
				const len = measureString(String(current), budget);
				if (len > budget) throw new BoundedJsonTooLargeError();
				return len;
			}
			if (current instanceof Number) {
				const primitive = Number(current);
				return Number.isFinite(primitive) ? String(primitive).length : 4;
			}
			if (current instanceof Boolean) {
				return current.valueOf() ? 4 : 5;
			}

			if (ancestors.has(current)) {
				throw new TypeError("Cannot serialize circular JSON");
			}
			ancestors.add(current);
			try {
				if (Array.isArray(current)) {
					let total = 2; // []
					for (let index = 0; index < current.length; index += 1) {
						if (index > 0) total = add(total, 1); // comma
						const item = current[index];
						const remaining = limit - total;
						const itemSize = isJsonOmittable(item)
							? 4
							: estimate(item, String(index), remaining);
						total = add(total, itemSize ?? 4);
					}
					if (total > limit) throw new BoundedJsonTooLargeError();
					return total;
				}

				let total = 2; // {}
				let properties = 0;
				const record = current as Record<string, unknown>;
				for (const property of Object.keys(record)) {
					const propertyValue = record[property];
					if (isJsonOmittable(propertyValue)) continue;
					const propertySize = estimate(propertyValue, property, limit - total);
					if (propertySize === undefined) continue;
					if (properties > 0) total = add(total, 1); // comma
					total = add(total, measureString(property, limit - total));
					total = add(total, 1); // colon
					total = add(total, propertySize);
					properties += 1;
				}
				if (total > limit) throw new BoundedJsonTooLargeError();
				return total;
			} finally {
				ancestors.delete(current);
			}
		};
		return estimate(value, "", limit);
	};

	let total: number | undefined;
	try {
		total = runEstimate(false);
	} catch (error) {
		if (error instanceof BoundedJsonTooLargeError) {
			total = runEstimate(true);
		} else {
			throw error;
		}
	}
	if (total === undefined) throw new TypeError("Cannot serialize JSON body");
	if (total > limit) throw new BoundedJsonTooLargeError();
	const serialized = JSON.stringify(value);
	if (typeof serialized !== "string") {
		throw new TypeError("Cannot serialize JSON body");
	}
	if (
		serialized.length > limit ||
		(serialized.length * 3 > limit &&
			Buffer.byteLength(serialized, "utf8") > limit)
	) {
		throw new BoundedJsonTooLargeError();
	}
	return serialized;
}

function getSafeContentLength(headers: Headers): number | null {
	const value = headers.get("content-length");
	if (value === null || !/^\d+$/.test(value)) return null;

	const length = Number(value);
	return Number.isSafeInteger(length) ? length : null;
}

function abortReason(signal: AbortSignal): unknown {
	return (
		signal.reason ?? new DOMException("The request was aborted.", "AbortError")
	);
}

function cancelReader(reader: ReadableStreamDefaultReader<Uint8Array>): void {
	try {
		void reader.cancel().catch(() => {
			// The primary terminal is authoritative; cancellation is cleanup.
		});
	} catch {
		// The primary terminal is authoritative; cancellation is cleanup.
	}
}

/**
 * Reads a request body into one replayable ArrayBuffer without accepting more
 * than `limit` bytes. Unlike Response.arrayBuffer(), this never retains a
 * prefix once a streamed body crosses the admission ceiling.
 */
export async function readBoundedRequestBody(
	request: Pick<Request, "body" | "headers"> & { signal?: AbortSignal },
	limit = MAX_REQUEST_BODY_BYTES,
): Promise<ArrayBuffer | null> {
	const signal = request.signal;
	if (signal?.aborted) throw abortReason(signal);

	const declaredLength = getSafeContentLength(request.headers);
	if (declaredLength !== null && declaredLength > limit) {
		throw new RequestBodyTooLargeError("declared", limit);
	}

	const body = request.body;
	if (!body) return null;

	const reader = body.getReader();
	const directBuffer =
		declaredLength === null ? undefined : new Uint8Array(declaredLength);
	const chunks: Uint8Array[] = [];
	let totalLength = 0;
	let rejectAbort: ((reason: unknown) => void) | undefined;
	const aborted = signal
		? new Promise<never>((_, reject) => {
				rejectAbort = reject;
			})
		: undefined;
	const onAbort = () => {
		chunks.length = 0;
		if (signal) rejectAbort?.(abortReason(signal));
		cancelReader(reader);
	};
	signal?.addEventListener("abort", onAbort, { once: true });

	try {
		while (true) {
			const read = reader.read();
			const { done, value } = aborted
				? await Promise.race([read, aborted])
				: await read;
			if (done) break;

			// Fetch request bodies are Uint8Array streams. Ignore non-conforming
			// chunks rather than retaining an arbitrary runtime value.
			if (!(value instanceof Uint8Array)) continue;
			if (value.byteLength > limit - totalLength) {
				chunks.length = 0;
				cancelReader(reader);
				throw new RequestBodyTooLargeError("streamed", limit);
			}

			if (
				directBuffer &&
				chunks.length === 0 &&
				value.byteLength <= directBuffer.byteLength - totalLength
			) {
				directBuffer.set(value, totalLength);
			} else {
				// A body that disagrees with a safe Content-Length retains the legacy
				// bounded chunk path rather than turning an under/over-length body into
				// a different admission decision.
				if (chunks.length === 0 && directBuffer && totalLength > 0) {
					chunks.push(directBuffer.subarray(0, totalLength));
				}
				chunks.push(value);
			}
			totalLength += value.byteLength;
		}
	} finally {
		signal?.removeEventListener("abort", onAbort);
		try {
			reader.releaseLock();
		} catch {
			// Native stream cleanup must not replace complete EOF bytes or the
			// authoritative read, abort, or body-size failure. No new read/cancel
			// is started here; cancellation already belongs to its terminal path.
		}
	}

	if (directBuffer && chunks.length === 0) {
		// A matching Content-Length returns its original allocation. On an
		// underlength body, copy only the actual bytes so the unused reservation is
		// not retained by the replayable result.
		return totalLength === directBuffer.byteLength
			? directBuffer.buffer
			: directBuffer.slice(0, totalLength).buffer;
	}

	const buffer = new Uint8Array(totalLength);
	let offset = 0;
	for (const chunk of chunks) {
		buffer.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return buffer.buffer;
}
