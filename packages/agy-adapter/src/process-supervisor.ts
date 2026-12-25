import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type * as acp from "@agentclientprotocol/sdk";
import { PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import { type AgentProcess, startAgent } from "./acp-process";
import type { HttpError } from "./errors";
import {
	AcpTimeout,
	type HostDeps,
	noRetry,
	push,
	type Sess,
	type Task,
	terminal,
	withTimeout,
} from "./host-types";
import { keyHash } from "./state";
import { stillRunningToolText } from "./tool-lines";

export interface ProcessSupervisorCallbacks {
	getSessions: () => Iterable<Sess>;
	onUpdate: (n: acp.SessionNotification) => void;
	onPermission: (
		r: acp.RequestPermissionRequest,
		signal: AbortSignal,
	) => Promise<acp.RequestPermissionResponse>;
	onAgentExit: () => void;
	cancelTask: (task: Task, why: string, fault?: boolean) => Promise<void>;
	mapRpcError: (
		e: unknown,
		what: string,
		acpSession: string | null,
		model: string | null,
	) => HttpError | null;
}

/**
 * Owns one `agy acp` child process for one workspace: spawn/initialize, private
 * TMPDIR, idle watchdog + active-tool heartbeat timer, and stuck-agent SIGKILL.
 */
export class ProcessSupervisor {
	/** True from the moment the pool reserves a process slot until the process has exited. */
	live = false;
	lastUsed = Date.now();
	supportsImage = false;
	// Turns between their session open and claiming the session. A start has a process and no task yet, so without
	// this another folder's request read it as idle and stopped it mid-start.
	opening = 0;

	private agent: AgentProcess | null = null;
	private agentReady: Promise<void> | null = null;
	// Set while a stuck agent is being stopped; ensureAgent waits on it so no request reaches the closing connection
	// and no second agy starts beside the old one. agentWedged latches if the process outlives SIGKILL.
	private agentStopping: Promise<void> | null = null;
	private agentWedged = false;
	private watchdog: ReturnType<typeof setInterval> | null = null;

	constructor(
		readonly workspace: string,
		private readonly deps: HostDeps,
		private readonly cb: ProcessSupervisorCallbacks,
	) {}

	privateTmpDir(): string {
		return join(this.deps.state.stateDir, "tmp", keyHash(this.workspace));
	}

	private log(ev: string, data: Record<string, unknown> = {}) {
		this.deps.state.log(ev, { workspace: this.workspace, ...data });
	}

	/** Mark the slot taken. The pool calls this synchronously before anything awaits. */
	reserve() {
		this.live = true;
		this.lastUsed = Date.now();
	}

	get currentAgent(): AgentProcess | null {
		return this.agent;
	}

	get hasProcess(): boolean {
		return this.agent !== null;
	}

	get isReady(): boolean {
		return this.agentReady !== null;
	}

	get isStopping(): boolean {
		return this.agentStopping !== null;
	}

	async waitForStop(): Promise<void> {
		while (this.agentStopping) await this.agentStopping;
	}

	get activeTurnCount(): number {
		let count = 0;
		for (const s of this.cb.getSessions()) {
			if (s.current && !terminal(s.current)) count += 1;
		}
		return count;
	}

	/** A running turn, a pending permission request, a start or session open, or a stop in progress. */
	get busy(): boolean {
		if (this.agentStopping || this.opening > 0) return true;
		return this.activeTurnCount > 0;
	}

	/** A turn finished while it waited for a continuation; its answer lives in the process's sessions until then. */
	get holdsAnswer(): boolean {
		const now = Date.now();
		for (const { current } of this.cb.getSessions())
			if (current?.yielded && terminal(current) && now < current.yielded.until)
				return true;
		return false;
	}

	/** Give the slot back when a reservation never produced a process (the request failed first). */
	releaseIfUnused() {
		if (!this.agent) {
			this.live = false;
			this.deps.onChange();
		}
	}

	async ensureAgent(): Promise<AgentProcess> {
		if (this.agentStopping) await this.agentStopping;
		if (this.agentWedged)
			throw noRetry(
				503,
				"a stuck Antigravity process did not exit after SIGKILL; restart the adapter",
			);
		const cfg = this.deps.cfg;
		if (!this.agentReady) {
			// A private temporary folder off the workspace keeps `default` mode asking before edits (measured: agy's
			// default TMPDIR=/tmp is writable unasked). One process serves one workspace, so one folder per process.
			const tmp = this.privateTmpDir();
			mkdirSync(tmp, { recursive: true, mode: 0o700 });
			const a = startAgent({
				cmd: cfg.agentCommand,
				cwd: this.workspace,
				env: { ...cfg.agentEnv, TMPDIR: tmp, HOV_AGY_ADAPTER: "1" },
				trace: this.deps.trace,
				handlers: {
					onUpdate: (n) => this.cb.onUpdate(n),
					onPermission: (r, s) => this.cb.onPermission(r, s),
				},
			});
			this.agent = a;
			this.live = true;
			this.log("agent-start", { pid: a.pid });
			a.exited.then((code) => {
				this.log("agent-exit", { pid: a.pid, code });
				if (this.agent !== a) return;
				this.cb.onAgentExit();
				this.agent = null;
				this.agentReady = null;
				this.supportsImage = false;
				this.live = false;
				if (this.watchdog) clearInterval(this.watchdog);
				this.watchdog = null;
				this.deps.onChange();
			});
			this.agentReady = (async () => {
				const init = await withTimeout(
					a.conn.agent.request("initialize", {
						protocolVersion: PROTOCOL_VERSION,
						clientCapabilities: {
							fs: { readTextFile: false, writeTextFile: false },
							terminal: false,
						},
						clientInfo: {
							name: "hov-router-agy-adapter",
							title: "HoV Router Antigravity adapter",
							version: "0.1.0",
						},
					}),
					cfg.acpRequestMs,
					"initialize",
				);
				this.supportsImage =
					(
						init.agentCapabilities as
							| { promptCapabilities?: { image?: unknown } }
							| undefined
					)?.promptCapabilities?.image === true;
				this.log("agent-initialized", {
					protocolVersion: init.protocolVersion,
					agentInfo: init.agentInfo,
					supportsImage: this.supportsImage,
				});
			})();
			this.startWatchdog();
		}
		try {
			await this.agentReady;
		} catch (e) {
			// initialize failed: do not leave a half-started process behind
			const a = this.agent;
			if (a) await a.stop();
			if (e instanceof AcpTimeout)
				throw noRetry(
					503,
					"Antigravity did not answer initialize in time; its process was stopped",
					e,
				);
			throw (
				this.cb.mapRpcError(e, "initialize", null, null) ??
				noRetry(
					503,
					`Antigravity did not initialize: ${String(e).slice(0, 200)}`,
				)
			);
		}
		if (!this.agent) throw noRetry(503, "Antigravity process is not running");
		return this.agent;
	}

	/** Stop an idle process (eviction or idle timeout). No-op while a turn runs. */
	async stopIdle(why: string): Promise<boolean> {
		if (this.busy || !this.agent) return false;
		this.log("agent-stop-idle", { why });
		const a = this.agent;
		// Marked like a stuck stop: a request for this folder that arrives meanwhile waits in ensureAgent and starts a
		// fresh process, instead of being handed the closing one and losing its prompt (#1293).
		const stopping: Promise<void> = a
			.stop()
			.then(() => undefined)
			.finally(() => {
				if (this.agentStopping === stopping) this.agentStopping = null;
			});
		this.agentStopping = stopping;
		await stopping;
		return true;
	}

	/** Stop regardless of state (adapter shutdown). */
	async shutdown() {
		if (this.watchdog) clearInterval(this.watchdog);
		this.watchdog = null;
		const a = this.agent;
		if (a) await a.stop();
	}

	// Idle watchdog: a running turn with no agent frame for idleTurnMs is cancelled, then stopped if it ignores the
	// cancel. While an ACP tool is in_progress the budget is toolIdleTurnMs instead: a command prints nothing until it
	// ends (a CI wait ran past 15 min twice on 2026-12-11 and was cancelled mid-wait). While a tool is in_progress and
	// no visible frame has streamed for activeToolHeartbeatMs, emits a periodic "Still running" progress line without
	// touching lastActivity (so the budget still bounds hung agents).
	// A pending permission request has its own expiry and is skipped here.
	private startWatchdog() {
		const { idleTurnMs, toolIdleTurnMs, cancelWaitMs, activeToolHeartbeatMs } =
			this.deps.cfg;
		if (this.watchdog) clearInterval(this.watchdog);
		const tickTarget =
			activeToolHeartbeatMs > 0
				? Math.min(idleTurnMs, activeToolHeartbeatMs)
				: idleTurnMs;
		this.watchdog = setInterval(
			() => {
				const now = Date.now();
				for (const s of this.cb.getSessions()) {
					const t = s.current;
					if (!t || terminal(t) || t.state === "awaiting-permission") continue;
					const budget = t.inProgress.size > 0 ? toolIdleTurnMs : idleTurnMs;
					if (t.idleCancelAt === null && now - t.lastActivity > budget) {
						t.idleCancelAt = now;
						const what = t.inProgress.size > 0 ? " while a tool ran" : "";
						push(t, {
							k: "progress",
							text: `\n› no output from Antigravity for ${Math.round(budget / 1000)} s${what}; cancelling the turn\n`,
						});
						void this.cb.cancelTask(
							t,
							`no agent output for ${budget} ms${what}`,
						);
					} else if (
						t.idleCancelAt !== null &&
						now - t.idleCancelAt > cancelWaitMs
					) {
						void this.stopStuckAgent(t, "idle turn ignored cancellation");
					} else if (
						t.idleCancelAt === null &&
						activeToolHeartbeatMs > 0 &&
						t.inProgress.size > 0 &&
						now - t.lastVisibleAt >= activeToolHeartbeatMs
					) {
						const oldest = t.inProgress.values().next().value;
						if (oldest) {
							push(t, {
								k: "progress",
								text: stillRunningToolText(oldest.call, now - oldest.startedAt),
							});
						}
					}
				}
			},
			Math.max(20, Math.min(5000, tickTarget / 4)),
		);
		(this.watchdog as { unref?: () => void }).unref?.();
	}

	// agy can ignore session/cancel and hold a prompt forever (t3code #33583, agy #2130). Stop the process and leave
	// it stopped: only the next human message starts a new one (ensureAgent), so two agy processes never share its
	// app-data folder (t3code #48159). agent/agentReady are cleared only by the exit handler, which also fails the
	// stuck turn; if the process does not exit, both stay set and callers keep refusing.
	async stopStuckAgent(task: Task, why: string): Promise<void> {
		if (terminal(task) || task.killRequested) return;
		if (this.agentStopping) return this.agentStopping;
		if (!this.agent) return;
		task.killRequested = true;
		this.log("agent-kill", { acpSession: task.sess.acpId, why });
		push(task, {
			k: "progress",
			text: `\n› Antigravity did not stop after cancellation; stopping its process (${why})\n`,
		});
		const a = this.agent;
		this.agentStopping = (async () => {
			const r = await a.stop();
			if (r.exitCode === null) this.agentWedged = true;
			this.log("agent-killed", {
				...r,
				taskState: task.state,
				wedged: this.agentWedged,
			});
		})().finally(() => {
			this.agentStopping = null;
		});
		return this.agentStopping;
	}
}
