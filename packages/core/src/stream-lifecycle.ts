export type StreamSettleOutcome = "close" | "error" | "cancel";

export interface StreamChunkTransform {
	push(chunk: Uint8Array): Uint8Array[];
	flush(): Uint8Array | null;
	failOpen(): Uint8Array | null;
	/**
	 * When true, clean complete Anthropic SSE chunks proven to contain no
	 * `event: ping` frames may bypass `push()` while `isIdle()` is true.
	 */
	readonly skipsCleanNonPingAnthropicSse?: boolean;
	isIdle?(): boolean;
}

export interface StreamSettleOptions {
	/**
	 * When true, cancel/force-termination invokes the callback only after the
	 * underlying source cancellation promise settles (needed by shutdown drain
	 * tracking so `abortInflightStreams().settled` waits for teardown).
	 */
	waitForCancel?: boolean;
}

export interface StreamLifecycleHandle {
	readonly settled: boolean;
	/** Register an idempotent settle callback; fires immediately if already settled. */
	onSettle(
		callback: (outcome: StreamSettleOutcome) => void,
		options?: StreamSettleOptions,
	): void;
	/** Register an observer called right before each emitted chunk is enqueued downstream. */
	onChunk(callback: (chunk: Uint8Array) => void): void;
	/**
	 * Attach a synchronous outgoing chunk transform (e.g. Claude Code ping rewrite).
	 * Returns false if chunks were already enqueued, a transform is already attached,
	 * or the stream already settled.
	 */
	attachChunkTransform(transform: StreamChunkTransform): boolean;
	/**
	 * Wrap the stream's cancel teardown promise (used by managed-ingress to apply a
	 * bounded cleanup timer without creating an extra ReadableStream wrapper).
	 */
	addCancelWrapper(
		wrapper: (cancel: () => Promise<void>) => Promise<void>,
	): void;
	/**
	 * Force-error the stream immediately (e.g. shutdown drain deadline), cancel the
	 * underlying source, and resolve once teardown settles.
	 */
	forceError(error: Error, cancelReason?: unknown): Promise<void>;
	/**
	 * Force-close the stream immediately, optionally enqueuing one final terminal
	 * chunk directly downstream (bypassing transforms/observers), cancel the
	 * underlying source, and resolve once teardown settles.
	 */
	forceCloseWithChunk(
		finalChunk: Uint8Array | null,
		cancelReason?: unknown,
	): Promise<void>;
}

export interface StreamLifecycleController {
	readonly handle: StreamLifecycleHandle;
	readonly settled: boolean;
	/** Bind the stream's ReadableStreamDefaultController inside `start(controller)`. */
	bindController(controller: ReadableStreamDefaultController<Uint8Array>): void;
	/**
	 * Emit an upstream chunk through any attached chunk transform and chunk
	 * observers, enqueuing resulting chunks downstream. Returns true if at least
	 * one chunk was enqueued downstream (false when a transform buffered the whole
	 * chunk or the stream already settled).
	 */
	emitChunk(chunk: Uint8Array): boolean;
	/**
	 * Enqueue a clean complete non-ping Anthropic SSE chunk. Bypasses an
	 * attached ping-only chunk transform when idle (zero array/scan overhead),
	 * while still passing through any general transform or buffered ping state.
	 */
	emitCleanNonPingChunk(chunk: Uint8Array): boolean;
	/**
	 * Enqueue a chunk directly without passing through `chunkTransform` (still
	 * notifies chunk observers and advances `enqueuedCount`). Used for synthetic
	 * frames already produced in their final wire format (e.g. pre-adapted pings).
	 */
	emitPreformattedChunk(chunk: Uint8Array): boolean;
	/** Flush any attached chunk transform, fire settle hooks, and close downstream. */
	close(): void;
	/** Fire settle hooks and error downstream. */
	error(err: unknown): void;
	/** Run downstream cancel handling, fire settle hooks, and return wrapped teardown. */
	cancel(reason?: unknown): Promise<void>;
}

const streamLifecycleMap = new WeakMap<
	ReadableStream<Uint8Array>,
	StreamLifecycleHandle
>();

/** Attach a `StreamLifecycleHandle` to a `ReadableStream` by object identity. */
export function registerStreamLifecycle(
	stream: ReadableStream<Uint8Array>,
	handle: StreamLifecycleHandle,
): ReadableStream<Uint8Array> {
	streamLifecycleMap.set(stream, handle);
	return stream;
}

/** Look up the `StreamLifecycleHandle` registered for a `ReadableStream`, if any. */
export function getStreamLifecycleHandle(
	stream: ReadableStream<Uint8Array> | null | undefined,
): StreamLifecycleHandle | undefined {
	return stream ? streamLifecycleMap.get(stream) : undefined;
}

/**
 * Create a lifecycle controller that lets outer wrappers (ping compat, degraded
 * telemetry, body-admission lease, shutdown drain tracking, managed ingress)
 * attach hooks and force-termination handlers directly to a single
 * `ReadableStream` instead of stacking nested `ReadableStream` wrappers.
 */
export function createStreamLifecycleController(
	cancelSource: (reason: unknown) => Promise<void> | void,
): StreamLifecycleController {
	let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
	let settledOutcome: StreamSettleOutcome | null = null;
	let enqueuedCount = 0;
	let chunkTransform: StreamChunkTransform | null = null;
	const chunkObservers: Array<(chunk: Uint8Array) => void> = [];
	const syncSettleCallbacks: Array<(outcome: StreamSettleOutcome) => void> = [];
	const afterCancelSettleCallbacks: Array<
		(outcome: StreamSettleOutcome) => void
	> = [];
	const cancelWrappers: Array<(cancel: () => Promise<void>) => Promise<void>> =
		[];
	let teardownPromise: Promise<void> | null = null;

	const invokeCallback = <T>(fn: (arg: T) => void, arg: T): void => {
		try {
			fn(arg);
		} catch {
			// Lifecycle observers must never corrupt the client stream.
		}
	};

	const fireList = (
		list: Array<(outcome: StreamSettleOutcome) => void>,
		outcome: StreamSettleOutcome,
	): void => {
		if (list.length === 0) return;
		const snapshot = list.splice(0, list.length);
		for (let i = 0; i < snapshot.length; i++) {
			const cb = snapshot[i];
			if (cb) invokeCallback(cb, outcome);
		}
	};

	const runCancelSource = (reason: unknown): Promise<void> => {
		if (teardownPromise) return teardownPromise;
		let invoke = (): Promise<void> => {
			try {
				return Promise.resolve(cancelSource(reason)).then(
					() => undefined,
					() => undefined,
				);
			} catch {
				return Promise.resolve();
			}
		};
		for (let i = 0; i < cancelWrappers.length; i++) {
			const wrapper = cancelWrappers[i];
			if (!wrapper) continue;
			const inner = invoke;
			invoke = () =>
				Promise.resolve(wrapper(inner)).then(
					() => undefined,
					() => undefined,
				);
		}
		teardownPromise = invoke();
		return teardownPromise;
	};

	const enqueueObserved = (chunk: Uint8Array): boolean => {
		if (!controller || settledOutcome !== null) return false;
		for (let i = 0; i < chunkObservers.length; i++) {
			const obs = chunkObservers[i];
			if (obs) invokeCallback(obs, chunk);
		}
		controller.enqueue(chunk);
		enqueuedCount++;
		return true;
	};

	const handle: StreamLifecycleHandle = {
		get settled() {
			return settledOutcome !== null;
		},

		onSettle(callback, options) {
			if (settledOutcome !== null) {
				const outcome = settledOutcome;
				if (options?.waitForCancel && teardownPromise) {
					void teardownPromise.finally(() => invokeCallback(callback, outcome));
				} else {
					invokeCallback(callback, outcome);
				}
				return;
			}
			if (options?.waitForCancel) {
				afterCancelSettleCallbacks.push(callback);
			} else {
				syncSettleCallbacks.push(callback);
			}
		},

		onChunk(callback) {
			if (settledOutcome !== null) return;
			chunkObservers.push(callback);
		},

		attachChunkTransform(transform) {
			if (
				settledOutcome !== null ||
				chunkTransform !== null ||
				enqueuedCount > 0
			) {
				return false;
			}
			chunkTransform = transform;
			return true;
		},

		addCancelWrapper(wrapper) {
			if (settledOutcome !== null) return;
			cancelWrappers.push(wrapper);
		},

		forceError(err, cancelReason) {
			if (settledOutcome !== null) {
				return teardownPromise ?? Promise.resolve();
			}
			settledOutcome = "error";
			if (controller) {
				try {
					controller.error(err);
				} catch {
					// already closed or errored
				}
			}
			fireList(syncSettleCallbacks, "error");
			const done = runCancelSource(cancelReason ?? err);
			void done.finally(() => fireList(afterCancelSettleCallbacks, "error"));
			return done;
		},

		forceCloseWithChunk(finalChunk, cancelReason) {
			if (settledOutcome !== null) {
				return teardownPromise ?? Promise.resolve();
			}
			settledOutcome = "cancel";
			if (controller) {
				try {
					if (finalChunk && finalChunk.byteLength > 0) {
						controller.enqueue(finalChunk);
						enqueuedCount++;
					}
					controller.close();
				} catch {
					// already closed or errored
				}
			}
			fireList(syncSettleCallbacks, "cancel");
			const done = runCancelSource(cancelReason);
			void done.finally(() => fireList(afterCancelSettleCallbacks, "cancel"));
			return done;
		},
	};

	return {
		handle,
		get settled() {
			return settledOutcome !== null;
		},

		bindController(c) {
			controller = c;
		},

		emitChunk(chunk) {
			if (!controller || settledOutcome !== null) return false;
			if (!chunkTransform) {
				return enqueueObserved(chunk);
			}
			let outputs: Uint8Array[];
			try {
				outputs = chunkTransform.push(chunk);
			} catch {
				const pending = chunkTransform.failOpen();
				return pending ? enqueueObserved(pending) : false;
			}
			if (outputs.length === 0) return false;
			let emitted = false;
			for (let i = 0; i < outputs.length; i++) {
				const out = outputs[i];
				if (out && enqueueObserved(out)) emitted = true;
			}
			return emitted;
		},

		emitCleanNonPingChunk(chunk) {
			if (!controller || settledOutcome !== null) return false;
			if (
				!chunkTransform ||
				(chunkTransform.skipsCleanNonPingAnthropicSse === true &&
					chunkTransform.isIdle?.() === true)
			) {
				return enqueueObserved(chunk);
			}
			return this.emitChunk(chunk);
		},

		emitPreformattedChunk(chunk) {
			return enqueueObserved(chunk);
		},

		close() {
			if (settledOutcome !== null) return;
			if (chunkTransform && controller) {
				let tail: Uint8Array | null = null;
				try {
					tail = chunkTransform.flush();
				} catch {
					tail = chunkTransform.failOpen();
				}
				if (tail) {
					enqueueObserved(tail);
				}
			}
			settledOutcome = "close";
			fireList(syncSettleCallbacks, "close");
			fireList(afterCancelSettleCallbacks, "close");
			if (controller) {
				try {
					controller.close();
				} catch {
					// already closed
				}
			}
		},

		error(err) {
			if (settledOutcome !== null) return;
			settledOutcome = "error";
			fireList(syncSettleCallbacks, "error");
			fireList(afterCancelSettleCallbacks, "error");
			if (controller) {
				try {
					controller.error(err);
				} catch {
					// already errored or closed
				}
			}
		},

		cancel(reason) {
			if (settledOutcome !== null) {
				return teardownPromise ?? Promise.resolve();
			}
			settledOutcome = "cancel";
			fireList(syncSettleCallbacks, "cancel");
			const done = runCancelSource(reason);
			void done.finally(() => fireList(afterCancelSettleCallbacks, "cancel"));
			return done;
		},
	};
}
