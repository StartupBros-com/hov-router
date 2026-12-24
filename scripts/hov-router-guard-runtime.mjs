// Stable, metadata-only parent/child protocol. No HTTP handler dependencies.
export const CHANNEL = "hov-router-serving-v1";
export const failure = (code = "GUARD_RECYCLE_UNAVAILABLE") =>
	Object.assign(new Error(code), { code });

export function createPeer(transport, { limit, timeoutMs = 2000, onFailure }) {
	let next = 0;
	let sending = 0;
	const pending = new Map();
	const send = (message, handle) => {
		if (!transport.connected) throw failure("GUARD_IPC_DISCONNECTED");
		if (JSON.stringify(message).length > 16384) throw failure("GUARD_IPC_SIZE");
		if (sending >= limit) {
			onFailure?.();
			throw failure("GUARD_QUEUE_FULL");
		}
		sending++;
		transport.send({ channel: CHANNEL, ...message }, handle, (error) => {
			sending--;
			if (error) onFailure?.(error);
		});
	};
	transport.on("message", (message) => {
		if (message?.channel !== CHANNEL || message.type !== "reply") return;
		const entry = pending.get(message.seq);
		if (!entry) return;
		if (JSON.stringify(message).length > 16384) {
			onFailure?.();
			return;
		}
		pending.delete(message.seq);
		clearTimeout(entry.timer);
		if (message.error) entry.reject(failure(message.error));
		else entry.resolve(message.value);
	});
	const close = () => {
		for (const entry of pending.values()) {
			clearTimeout(entry.timer);
			entry.reject(failure("GUARD_IPC_DISCONNECTED"));
		}
		pending.clear();
	};
	transport.once("disconnect", close);
	return {
		send,
		close,
		request(
			type,
			data = {},
			handle,
			requestTimeoutMs = timeoutMs,
			{ signal, supervise = true } = {},
		) {
			if (pending.size >= limit)
				return Promise.reject(failure("GUARD_QUEUE_FULL"));
			const seq = ++next;
			return new Promise((resolve, reject) => {
				const abort = () => {
					const entry = pending.get(seq);
					if (!entry) return;
					pending.delete(seq);
					clearTimeout(timer);
					entry.reject(signal.reason);
				};
				if (signal?.aborted) {
					reject(signal.reason);
					return;
				}
				const timer =
					signal || requestTimeoutMs === null
						? null
						: setTimeout(() => {
								pending.delete(seq);
								finish(reject)(failure("GUARD_IPC_TIMEOUT"));
								if (supervise) onFailure?.();
							}, requestTimeoutMs);
				const finish = (callback) => (value) => {
					signal?.removeEventListener("abort", abort);
					callback(value);
				};
				pending.set(seq, {
					resolve: finish(resolve),
					reject: finish(reject),
					timer,
				});
				signal?.addEventListener("abort", abort, { once: true });
				try {
					send({ type, seq, ...data }, handle);
				} catch (error) {
					clearTimeout(timer);
					pending.delete(seq);
					finish(reject)(error);
				}
			});
		},
		reply(message, value, error) {
			send({
				type: "reply",
				seq: message.seq,
				value,
				error: error?.code || (error && "GUARD_IPC_ERROR"),
			});
		},
	};
}
