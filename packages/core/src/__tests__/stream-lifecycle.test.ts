import { describe, expect, it } from "bun:test";
import {
	createStreamLifecycleController,
	getStreamLifecycleHandle,
	registerStreamLifecycle,
	type StreamSettleOutcome,
} from "../stream-lifecycle";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

describe("stream-lifecycle", () => {
	it("runs attached chunk transform, observers, and settle hooks on a single ReadableStream", async () => {
		const sourceChunks = [encoder.encode("he"), encoder.encode("llo")];
		let idx = 0;
		const lifecycle = createStreamLifecycleController(() => {});
		const stream = registerStreamLifecycle(
			new ReadableStream<Uint8Array>({
				start(controller) {
					lifecycle.bindController(controller);
				},
				pull() {
					while (true) {
						if (lifecycle.settled) return;
						if (idx >= sourceChunks.length) {
							lifecycle.close();
							return;
						}
						const next = sourceChunks[idx++];
						if (next && lifecycle.emitChunk(next)) return;
					}
				},
				cancel(reason) {
					return lifecycle.cancel(reason);
				},
			}),
			lifecycle.handle,
		);

		const handle = getStreamLifecycleHandle(stream);
		expect(handle).toBeDefined();

		// Transform buffers the first chunk and emits uppercase combined text on the second
		let buf = "";
		const attached = handle?.attachChunkTransform({
			push(chunk) {
				buf += decoder.decode(chunk);
				if (buf.length < 5) return [];
				const out = buf.toUpperCase();
				buf = "";
				return [encoder.encode(out)];
			},
			flush() {
				return buf ? encoder.encode(buf.toUpperCase()) : null;
			},
			failOpen() {
				return null;
			},
		});
		expect(attached).toBe(true);

		const observed: string[] = [];
		const outcomes: StreamSettleOutcome[] = [];
		handle?.onChunk((c) => observed.push(decoder.decode(c)));
		handle?.onSettle((o) => outcomes.push(o));

		const reader = stream.getReader();
		const received: string[] = [];
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			received.push(decoder.decode(value));
		}

		expect(received).toEqual(["HELLO"]);
		expect(observed).toEqual(["HELLO"]);
		expect(outcomes).toEqual(["close"]);
		expect(handle?.settled).toBe(true);

		// Late onSettle fires immediately with the settled outcome
		const lateOutcomes: StreamSettleOutcome[] = [];
		handle?.onSettle((o) => lateOutcomes.push(o));
		expect(lateOutcomes).toEqual(["close"]);
	});

	it("waits for async cancel teardown when waitForCancel is set on forceError", async () => {
		let releaseCancel!: () => void;
		const cancelGate = new Promise<void>((resolve) => {
			releaseCancel = resolve;
		});
		let cancelReasonSeen: unknown;
		const lifecycle = createStreamLifecycleController((reason) => {
			cancelReasonSeen = reason;
			return cancelGate;
		});

		const stream = registerStreamLifecycle(
			new ReadableStream<Uint8Array>({
				start(controller) {
					lifecycle.bindController(controller);
				},
				pull() {
					// stay pending until forceError
					return new Promise(() => {});
				},
				cancel(reason) {
					return lifecycle.cancel(reason);
				},
			}),
			lifecycle.handle,
		);

		const handle = getStreamLifecycleHandle(stream);
		expect(handle).toBeDefined();
		if (!handle) throw new Error("expected lifecycle handle");
		const events: string[] = [];
		handle.onSettle((o) => events.push(`sync:${o}`));
		handle.onSettle((o) => events.push(`after:${o}`), { waitForCancel: true });

		const reader = stream.getReader();
		const readPromise = reader.read().catch((err: Error) => err.message);
		const teardown = handle.forceError(
			new Error("server shutdown: drain deadline"),
		);

		expect(await readPromise).toBe("server shutdown: drain deadline");
		expect(events).toEqual(["sync:error"]);
		expect((cancelReasonSeen as Error).message).toBe(
			"server shutdown: drain deadline",
		);

		releaseCancel();
		await teardown;
		expect(events).toEqual(["sync:error", "after:error"]);
	});

	it("enqueues final terminal chunk and applies cancel wrapper on forceCloseWithChunk", async () => {
		let wrapperInvoked = false;
		let sourceCancelled = false;
		const lifecycle = createStreamLifecycleController(() => {
			sourceCancelled = true;
		});
		const stream = registerStreamLifecycle(
			new ReadableStream<Uint8Array>({
				start(controller) {
					lifecycle.bindController(controller);
				},
				pull() {
					return new Promise(() => {});
				},
				cancel(reason) {
					return lifecycle.cancel(reason);
				},
			}),
			lifecycle.handle,
		);

		const handle = getStreamLifecycleHandle(stream);
		expect(handle).toBeDefined();
		if (!handle) throw new Error("expected lifecycle handle");
		handle.addCancelWrapper(async (inner) => {
			wrapperInvoked = true;
			await inner();
		});

		const outcomes: StreamSettleOutcome[] = [];
		handle.onSettle((o) => outcomes.push(o));

		const reader = stream.getReader();
		const pendingRead = reader.read();
		await handle.forceCloseWithChunk(
			encoder.encode('event: error\ndata: {"type":"error"}\n\n'),
			"accepted_request_deadline",
		);

		const first = await pendingRead;
		expect(first.done).toBe(false);
		expect(decoder.decode(first.value)).toBe(
			'event: error\ndata: {"type":"error"}\n\n',
		);
		const second = await reader.read();
		expect(second.done).toBe(true);
		expect(wrapperInvoked).toBe(true);
		expect(sourceCancelled).toBe(true);
		expect(outcomes).toEqual(["cancel"]);
	});

	it("refuses attachChunkTransform after bytes have already been enqueued", () => {
		const lifecycle = createStreamLifecycleController(() => {});
		const stream = registerStreamLifecycle(
			new ReadableStream<Uint8Array>({
				start(controller) {
					lifecycle.bindController(controller);
					lifecycle.emitPreformattedChunk(encoder.encode("event: ping\n\n"));
				},
			}),
			lifecycle.handle,
		);
		const handle = getStreamLifecycleHandle(stream);
		expect(handle).toBeDefined();
		if (!handle) throw new Error("expected lifecycle handle");
		expect(
			handle.attachChunkTransform({
				push: (c) => [c],
				flush: () => null,
				failOpen: () => null,
			}),
		).toBe(false);
	});
});
