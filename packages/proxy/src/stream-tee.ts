import {
	BUFFER_SIZES,
	createStreamLifecycleController,
	registerStreamLifecycle,
} from "@hov-router/core";

/**
 * Tees a ReadableStream to capture data without blocking the original stream.
 * Allows buffering stream content for analytics while maintaining streaming performance.
 */
export function teeStream(
	upstream: ReadableStream<Uint8Array>,
	options: {
		onChunk?: (chunk: Uint8Array) => void;
		onClose?: (buffered: Uint8Array[], truncated: boolean) => void;
		onError?: (error: Error) => void;
		onCancel?: (reason: unknown) => void;
		maxBytes?: number; // Max bytes to buffer (default: 1MB)
		collect?: boolean; // Buffer for onClose (default: true)
	} = {},
): ReadableStream<Uint8Array> {
	const {
		onChunk,
		onClose,
		onError,
		onCancel,
		maxBytes = BUFFER_SIZES.STREAM_TEE_MAX_BYTES,
		collect = true,
	} = options;
	const reader = upstream.getReader();
	const buffered: Uint8Array[] = [];
	let totalBytes = 0;
	let truncated = false;
	let terminalState: "active" | "closed" | "errored" | "cancelled" = "active";

	const runCollectorCallback = (callback: () => void): void => {
		try {
			callback();
		} catch {
			// Collector callbacks must not change the client stream lifecycle.
		}
	};

	const cancelUpstream = async (reason: unknown): Promise<void> => {
		if (terminalState !== "active") return;
		terminalState = "cancelled";
		runCollectorCallback(() => onCancel?.(reason));
		// FORK DIVERGENCE from upstream 50ec29ba8d (which drains to `done`
		// here instead of cancelling): in this fork, teeStream wraps the
		// semantic-liveness / terminal-recovery stream chain, not the raw
		// fetch body. Propagating reader.cancel(reason) is load-bearing:
		// (1) it runs createAnthropicTerminalRecoveryStream's cancel()
		// handler, which records streamTerminalState="client_cancelled"
		// (response-handler.ts's onCancel comment documents this contract),
		// and (2) it tears down a STALLED upstream during stall-recovery,
		// where the client is still connected so upstream's drain — bounded
		// only by the fetch abort signal — would hang forever holding the
		// connection. Upstream's Bun cancel-leak rationale (oven-sh/bun#35093)
		// applies to raw fetch bodies; releasing the raw body is the
		// responsibility of the innermost wrapper in this fork's chain.
		// One piece of upstream's change IS adopted: teardown must not
		// throw, so a rejection from cancelling an already-errored inner
		// stream is swallowed rather than propagated.
		try {
			await reader.cancel(reason);
		} catch {
			// Cancellation failure must not surface to the client.
		} finally {
			reader.releaseLock();
		}
	};

	const lifecycle = createStreamLifecycleController(cancelUpstream);

	const stream = new ReadableStream<Uint8Array>(
		{
			start(controller) {
				lifecycle.bindController(controller);
			},

			async pull() {
				while (true) {
					if (terminalState !== "active" || lifecycle.settled) return;
					try {
						const { value, done } = await reader.read();
						if (terminalState !== "active" || lifecycle.settled) return;

						if (done) {
							terminalState = "closed";
							runCollectorCallback(() => onClose?.(buffered, truncated));
							lifecycle.close();
							reader.releaseLock();
							return;
						}

						// Pass through to client immediately
						const emitted = lifecycle.emitChunk(value);

						// Buffer for analytics if under limit
						if (
							collect &&
							!truncated &&
							totalBytes + value.length <= maxBytes
						) {
							buffered.push(value);
							totalBytes += value.length;
						} else if (collect && !truncated) {
							truncated = true;
							// Still buffer this chunk partially to reach exactly maxBytes
							const remaining = maxBytes - totalBytes;
							if (remaining > 0) {
								buffered.push(value.slice(0, remaining));
								totalBytes = maxBytes;
							}
						}

						runCollectorCallback(() => onChunk?.(value));
						if (emitted) return;
					} catch (error) {
						if (terminalState !== "active" || lifecycle.settled) return;
						terminalState = "errored";
						runCollectorCallback(() => onError?.(error as Error));
						lifecycle.error(error);
						reader.releaseLock();
						return;
					}
				}
			},

			cancel(reason) {
				return lifecycle.cancel(reason);
			},
		},
		{ highWaterMark: 0 },
	);

	return registerStreamLifecycle(stream, lifecycle.handle);
}

/**
 * Combines buffered chunks into a single Buffer
 */
export function combineChunks(chunks: Uint8Array[]): Buffer {
	const totalLength = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
	const combined = Buffer.allocUnsafe(totalLength);
	let offset = 0;

	for (const chunk of chunks) {
		combined.set(chunk, offset);
		offset += chunk.length;
	}

	return combined;
}
