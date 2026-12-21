import type { AdapterConfig } from "./config";
import {
	MAX_AUTO_RESUMES,
	push,
	type ResponseCtx,
	type Segment,
	type Task,
	type TurnUsage,
	terminal,
	waitForEvent,
	type Yield,
} from "./host-types";
import { BlockStream, messageEnd, messageStart, msgId, sse } from "./sse";

export interface SseStreamerDeps {
	cfg: AdapterConfig;
	log: (ev: string, data?: Record<string, unknown>) => void;
	cancelTask: (task: Task, why: string, fault?: boolean) => Promise<void>;
}

/** The line that ends a max_tokens yield: Claude Code continues the response at once. */
export const YIELD_LINE =
	"› Antigravity is still working; the reply continues in the next response\n";
/** How the line that ends an end_turn yield starts, after Claude Code's automatic continuations are spent. */
export const YIELD_WAIT_PREFIX =
	"› Antigravity is still working. Reply `continue`";
const span = (ms: number) => {
	if (ms >= 2 * 3_600_000) return `${Math.round(ms / 3_600_000)} hours`;
	if (ms >= 60_000) return `${Math.round(ms / 60_000)} min`;
	return `${Math.round(ms / 1000)} s`;
};
export const yieldWaitLine = (waitMs: number) =>
	`${YIELD_WAIT_PREFIX} within ${span(waitMs)} to keep watching; any other message, or none, stops it.\n`;
/** Pushed when the wait runs out, so the `continue` that comes too late shows it after what the turn wrote meanwhile. */
export const yieldStoppedLine = (waitMs: number) =>
	`\n› Antigravity was stopped: nothing continued the turn for ${span(waitMs)}. Reply \`continue\` again to pick the work up.\n`;
/** Opens a reattached response that has nothing new yet: the Router holds a response until its first text. */
export const RESUMED_LINE = "› Antigravity is still working\n";

/**
 * Attach (or re-attach after a client retry) an HTTP SSE response to a dispatched turn.
 * Uses silence-gated keepalive pings (reset on every non-ping write) and a disconnect
 * retry grace timer before cancelling the underlying ACP turn.
 *
 * A response older than cfg.yieldAfterMs ends early while the turn keeps running (a yield): the Router guard cuts every
 * response at a fixed age, and a cut looks like Esc. The yield ends with max_tokens, which Claude Code answers by
 * continuing at once, or with end_turn once MAX_AUTO_RESUMES continuations followed the last human message. The next
 * request that attaches (turn-runner attachYielded) streams from where this one stopped.
 */
export function streamSegment(
	seg: Segment,
	model: string,
	deps: SseStreamerDeps,
	ctx: ResponseCtx,
	opts: { resumed?: boolean } = {},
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
		if (
			why === "yield" ||
			seg.open > 0 ||
			terminal(task) ||
			task.state === "awaiting-permission"
		)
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
	const yieldAt =
		deps.cfg.yieldAfterMs > 0
			? ctx.acceptedAt + deps.cfg.yieldAfterMs
			: Number.POSITIVE_INFINITY;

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
			if (opts.resumed && i >= task.events.length && !terminal(task))
				blocks.line(RESUMED_LINE);
			const end = (stop: string, usage?: TurnUsage, why = "complete") => {
				blocks.close();
				for (const e of messageEnd(
					stop,
					blocks.chars,
					ctx.requestTokens,
					usage,
				))
					write(e);
				closed = true;
				clearPing();
				ctl.close();
				detach(why);
			};
			const yieldNow = (now: number) => {
				const stop =
					task.yieldsSinceHuman < MAX_AUTO_RESUMES ? "max_tokens" : "end_turn";
				if (stop === "max_tokens") task.yieldsSinceHuman += 1;
				const waitMs =
					stop === "max_tokens"
						? deps.cfg.yieldGraceMs
						: deps.cfg.yieldHumanWaitMs;
				blocks.line(stop === "max_tokens" ? YIELD_LINE : yieldWaitLine(waitMs));
				const y: Yield = {
					deliveredTo: i,
					stop,
					at: now,
					until: now + waitMs,
					grace: null,
				};
				task.yielded = y;
				deps.log("turn-yield", {
					fp: seg.fp.slice(0, 12),
					stop,
					depth: task.yieldsSinceHuman,
					ageMs: now - ctx.acceptedAt,
					events: i,
				});
				end(stop, undefined, "yield");
				// Claude Code continues a max_tokens stop within seconds, or after a compaction it runs first; an end_turn
				// one waits much longer, for a typed continue. Either way a client that never comes back (Esc between the
				// responses, a closed terminal) must not leave agy working unwatched for good.
				y.grace = setTimeout(() => {
					y.grace = null;
					if (task.yielded !== y || terminal(task)) return;
					push(task, { k: "progress", text: yieldStoppedLine(waitMs) });
					void deps.cancelTask(
						task,
						`no request continued the turn within ${waitMs} ms of a ${stop} yield`,
						false,
					);
				}, waitMs);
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
							// agy's own max_tokens is continued by Claude Code too, which would be one past its limit.
							return end(
								ev.stop === "max_tokens" &&
									task.yieldsSinceHuman < MAX_AUTO_RESUMES
									? "max_tokens"
									: "end_turn",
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
					const now = Date.now();
					if (
						now >= yieldAt &&
						!terminal(task) &&
						task.state !== "awaiting-permission"
					)
						return yieldNow(now);
					await waitForEvent(
						task,
						Math.max(1, Math.min(10_000, yieldAt - now)),
					);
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
