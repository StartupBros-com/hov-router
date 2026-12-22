import { basename } from "node:path";
import { AgentHost, type HostDeps } from "./agent-host";
import { noRetryHeaders } from "./agy-errors";
import { HttpError } from "./errors";
import { OpenLock } from "./open-lock";

/**
 * One agy process per workspace, at most maxProcesses alive at once. A request for a workspace without a
 * process takes a free slot, else evicts the least recently used idle process, else waits in a bounded queue.
 * A full queue, or a wait past queueWaitMs, is an overloaded error: the request is never re-routed. A process that
 * is still starting or opening a session counts as busy, so it is never stopped mid-start, and starts and opens across
 * the pool take turns through one OpenLock.
 */
export class HostPool {
	private readonly hosts = new Map<string, AgentHost>();
	private waiters = new Set<() => void>();
	private queued = 0;
	private readonly openLock = new OpenLock();

	constructor(private readonly deps: Omit<HostDeps, "onChange" | "openLock">) {}

	/** Have every queued request check again now, instead of at the next process change. */
	wake = () => {
		const w = [...this.waiters];
		this.waiters.clear();
		for (const f of w) f();
	};

	/** The host for a workspace if its process slot is already held. */
	peek(workspace: string): AgentHost | undefined {
		const h = this.hosts.get(workspace);
		return h?.live ? h : undefined;
	}

	get liveCount(): number {
		let n = 0;
		for (const h of this.hosts.values()) if (h.live) n++;
		return n;
	}

	get queueLength(): number {
		return this.queued;
	}

	/** True while a finished answer waits for the user to come back for it. */
	get holdsAnswer(): boolean {
		return [...this.hosts.values()].some((h) => h.holdsAnswer);
	}

	/** Structured snapshot of live processes, active turns, and workspaces for /health and /status. */
	statusSnapshot(): {
		activeTurns: number;
		liveProcesses: number;
		workspaces: Array<{
			workspace: string;
			live: boolean;
			busy: boolean;
			activeTurns: number;
			sessions: number;
		}>;
	} {
		let activeTurns = 0;
		let liveProcesses = 0;
		const workspaces: Array<{
			workspace: string;
			live: boolean;
			busy: boolean;
			activeTurns: number;
			sessions: number;
		}> = [];
		for (const h of this.hosts.values()) {
			if (!h.live) continue;
			liveProcesses += 1;
			const turns = h.activeTurnCount;
			activeTurns += turns;
			workspaces.push({
				workspace: h.workspace,
				live: h.live,
				busy: h.busy,
				activeTurns: turns,
				sessions: h.sessions.size,
			});
		}
		return { activeTurns, liveProcesses, workspaces };
	}

	private hostFor(workspace: string): AgentHost {
		let h = this.hosts.get(workspace);
		if (!h) {
			h = new AgentHost(workspace, {
				...this.deps,
				onChange: this.wake,
				openLock: this.openLock,
			});
			this.hosts.set(workspace, h);
		}
		return h;
	}

	private busySummary(): string {
		const names = [...this.hosts.entries()]
			.filter(([, h]) => h.live && h.busy)
			.map(([ws]) => basename(ws) || ws);
		if (names.length === 0) return "";
		const shown = names.slice(0, 4).join(", ");
		const extra = names.length > 4 ? ` +${names.length - 4} more` : "";
		return `, busy: ${shown}${extra}`;
	}

	/** `key` is the conversation asking, for the refusal it gets when a stop is draining. */
	async acquire(workspace: string, key: string): Promise<AgentHost> {
		const { maxProcesses, maxQueue, queueWaitMs } = this.deps.cfg;
		const host = this.hostFor(workspace);
		let counted = false;
		const deadline = Date.now() + queueWaitMs;
		try {
			for (;;) {
				if (host.live) {
					// A process that is being stopped still holds its slot until it exits. Wait, then take the cap
					// check again: the slot may have gone to another workspace meanwhile, and a restart must not
					// start a second process beside it.
					if (host.stopping) {
						await host.waitForStop();
						host.releaseIfUnused();
						continue;
					}
					return host;
				}
				// A stop is draining, so this message goes to the restarted adapter: it must not wait out the queue, nor
				// cost another conversation its process and the answer held there.
				const refused = this.deps.drainRefusal(key);
				if (refused) throw refused;
				if (this.liveCount < maxProcesses) {
					host.reserve();
					return host;
				}
				// Evict the least recently used idle process of another workspace, one with an undelivered answer last.
				const idle = [...this.hosts.values()]
					.filter((h) => h.hasProcess && h !== host && !h.busy)
					.sort(
						(a, b) =>
							Number(a.holdsAnswer) - Number(b.holdsAnswer) ||
							a.lastUsed - b.lastUsed,
					)[0];
				if (idle) {
					await idle.stopIdle("slot needed by another workspace");
					continue;
				}
				if (!counted) {
					if (this.queued >= maxQueue)
						throw new HttpError(
							529,
							"overloaded_error",
							`the Antigravity adapter is at its limit (${maxProcesses} process(es)${this.busySummary()}, ${this.queued} queued); try again later or raise --max-processes`,
							{ headers: noRetryHeaders() },
						);
					counted = true;
					this.queued += 1;
					this.deps.state.log("queued", { queued: this.queued });
				}
				const left = deadline - Date.now();
				if (left <= 0)
					throw new HttpError(
						529,
						"overloaded_error",
						`the Antigravity adapter stayed at its limit (${maxProcesses} process(es)${this.busySummary()}) for ${Math.round(queueWaitMs / 1000)} s; try again later or raise --max-processes`,
						{ headers: noRetryHeaders() },
					);
				await new Promise<void>((resolve) => {
					const w = () => done();
					const done = () => {
						clearTimeout(t);
						this.waiters.delete(w);
						resolve();
					};
					const t = setTimeout(done, left);
					this.waiters.add(w);
				});
			}
		} finally {
			if (counted) this.queued -= 1;
		}
	}

	/** Stop processes idle longer than idleMs, except one whose finished answer still waits for a continuation. */
	async sweepIdle(idleMs: number) {
		const now = Date.now();
		for (const h of this.hosts.values())
			if (
				h.hasProcess &&
				!h.busy &&
				!h.holdsAnswer &&
				now - h.lastUsed > idleMs
			)
				await h.stopIdle("idle timeout");
	}

	async shutdown() {
		await Promise.all([...this.hosts.values()].map((h) => h.shutdown()));
	}
}
