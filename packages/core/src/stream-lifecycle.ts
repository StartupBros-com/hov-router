export type StreamSettleOutcome = "close" | "error" | "cancel";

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
	 * chunk directly downstream (bypassing observers), cancel the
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
	 * Notify chunk observers and enqueue a chunk downstream. Returns false when the
	 * stream already settled.
	 */
	emitChunk(chunk: Uint8Array): boolean;
	/** Fire settle hooks and close downstream. */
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
 * Create a lifecycle controller that lets outer wrappers (degraded
 * telemetry, body-admission lease, shutdown drain tracking, managed ingress)
 * attach hooks and force-termination handlers directly to a single
 * `ReadableStream` instead of stacking nested `ReadableStream` wrappers.
 */
export function createStreamLifecycleController(
	cancelSource: (reason: unknown) => Promise<void> | void,
): StreamLifecycleController {
	let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
	let settledOutcome: StreamSettleOutcome | null = null;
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

		emitChunk: enqueueObserved,

		close() {
			if (settledOutcome !== null) return;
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
