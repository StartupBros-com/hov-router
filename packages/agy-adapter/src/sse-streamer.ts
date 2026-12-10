import type { AdapterConfig } from "./config";
import {
	type Segment,
	type Task,
	type TurnUsage,
	terminal,
	waitForEvent,
} from "./host-types";
import { BlockStream, messageEnd, messageStart, msgId, sse } from "./sse";

export interface SseStreamerDeps {
	cfg: AdapterConfig;
	log: (ev: string, data?: Record<string, unknown>) => void;
	cancelTask: (task: Task, why: string, fault?: boolean) => Promise<void>;
}

/**
 * Attach (or re-attach after a client retry) an HTTP SSE response to a dispatched turn.
 * Uses silence-gated keepalive pings (reset on every non-ping write) and a disconnect
 * retry grace timer before cancelling the underlying ACP turn.
 */
export function streamSegment(
	seg: Segment,
	model: string,
	deps: SseStreamerDeps,
): Response {
	const task = seg.task;
	const id = msgId();
	seg.open += 1;
	if (seg.graceTimer) {
		clearTimeout(seg.graceTimer);
		seg.graceTimer = null;
	}
	const graceMs = deps.cfg.retryGraceMs;
	let detached = false;
	const detach = (why: string) => {
		if (detached) return;
		detached = true;
		seg.open -= 1;
		deps.log("http-detach", {
			fp: seg.fp.slice(0, 12),
			why,
			open: seg.open,
			taskState: task.state,
		});
		if (seg.open > 0 || terminal(task) || task.state === "awaiting-permission")
			return;
		seg.graceTimer = setTimeout(() => {
			seg.graceTimer = null;
			if (
				seg.open === 0 &&
				!terminal(task) &&
				task.state !== "awaiting-permission"
			)
				void deps.cancelTask(
					task,
					`client disconnected (${why}) and did not retry within ${graceMs} ms`,
				);
		}, graceMs);
	};

	const pingMs = deps.cfg.keepalivePingMs;
	let pinger: ReturnType<typeof setTimeout> | null = null;
	let closed = false;
	const clearPing = () => {
		if (pinger) {
			clearTimeout(pinger);
			pinger = null;
		}
	};

	const body = new ReadableStream<Uint8Array>({
		start: async (ctl) => {
			const armPing = () => {
				clearPing();
				if (closed || pingMs <= 0) return;
				pinger = setTimeout(() => {
					pinger = null;
					if (closed) return;
					try {
						ctl.enqueue(sse("ping", { type: "ping" }));
					} catch {
						closed = true;
						clearPing();
						return;
					}
					armPing();
				}, pingMs);
			};
			const write = (b: Uint8Array) => {
				if (closed) return;
				ctl.enqueue(b);
				armPing();
			};
			write(messageStart(id, model));
			const blocks = new BlockStream(write);
			let i = seg.start;
			const end = (stop: string, usage?: TurnUsage) => {
				blocks.close();
				for (const e of messageEnd(stop, blocks.chars, usage)) write(e);
				closed = true;
				clearPing();
				ctl.close();
				detach("complete");
			};
			try {
				for (;;) {
					while (i < task.events.length && !closed) {
						const ev = task.events[i++];
						if (ev.k === "thought") blocks.thinking(ev.text);
						if (ev.k === "text") blocks.prose(ev.text);
						if (ev.k === "progress" || ev.k === "ask") blocks.line(ev.text);
						if (ev.k === "ask") return end("end_turn");
						if (ev.k === "end") {
							if (ev.stop === "cancelled")
								blocks.line(
									task.refusedTool
										? `(Antigravity turn stopped: ${task.refusedTool} is refused on this route)`
										: "(Antigravity turn cancelled)",
								);
							return end(
								ev.stop === "max_tokens" ? "max_tokens" : "end_turn",
								ev.usage,
							);
						}
						if (ev.k === "error") {
							// Before any text, a proxy may treat an api_error as a failed upstream and retry the route (HoV
							// Router did for about 3 minutes); the same message as text first makes it content.
							if (blocks.textChars === 0) blocks.prose(ev.message);
							blocks.close();
							write(
								sse("error", {
									type: "error",
									error: { type: ev.etype, message: ev.message },
								}),
							);
							closed = true;
							clearPing();
							ctl.close();
							detach("complete");
							return;
						}
					}
					if (closed) return;
					await waitForEvent(task, 10_000);
				}
			} catch (e) {
				closed = true;
				clearPing();
				deps.log("stream-error", { error: String(e) });
			}
		},
		cancel: (reason) => {
			closed = true;
			clearPing();
			detach(`client cancel: ${String(reason).slice(0, 80)}`);
		},
	});

	return new Response(body, {
		headers: {
			"content-type": "text/event-stream",
			"cache-control": "no-cache",
		},
	});
}
