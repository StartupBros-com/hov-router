export const SSE_KEEPALIVE_INTERVAL_MS = 20_000;

const PING = new TextEncoder().encode(": ping\n\n");

const openStreams = new Set<() => void>();

/**
 * End every open dashboard feed. They never end by themselves, so a stopping
 * server would otherwise wait its whole drain for one open dashboard (#1101).
 * Browsers reconnect.
 */
export function endDashboardStreams(): void {
	for (const end of [...openStreams]) end();
}

// Comments keep idle intermediaries alive without growing an unread queue.
// The caller owns stream/listener cleanup when enqueue fails or the server
// stops: `end` must close the stream and call the returned stop function.
export function startSseKeepalive(
	controller: ReadableStreamDefaultController<Uint8Array>,
	end: () => void,
): () => void {
	const timer = setInterval(() => {
		if (controller.desiredSize !== null && controller.desiredSize <= 0) return;
		try {
			controller.enqueue(PING);
		} catch {
			stop();
			end();
		}
	}, SSE_KEEPALIVE_INTERVAL_MS);
	const stop = () => {
		clearInterval(timer);
		openStreams.delete(end);
	};
	openStreams.add(end);
	return stop;
}
