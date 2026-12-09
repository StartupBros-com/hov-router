import { createHash, randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type * as acp from "@agentclientprotocol/sdk";
import { PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import { type AgentProcess, startAgent, type Trace } from "./acp-process";
import type { AdapterConfig } from "./config";
import { HttpError, jsonError } from "./errors";
import type { OpenLock } from "./open-lock";
import {
	allows,
	decide,
	denyToolIn,
	describeAsk,
	frameToolNames,
	pick,
	rememberTool,
	shownOptions,
	type ToolSeen,
} from "./permissions";
import { escapeCommands } from "./slash";
import { BlockStream, messageEnd, messageStart, msgId, sse } from "./sse";
import { type AdapterState, keyHash, sha } from "./state";
import { finishedToolText, runningToolText, toolFileName } from "./tool-lines";

// biome-ignore lint/suspicious/noExplicitAny: ACP update frames are loosely typed.
type Frame = Record<string, any>;

// agy reports quota, rate-limit and provider failures as ordinary assistant text followed by end_turn (agy #1684 on
// 1.5.13, #1570 on 1.5.8-1.5.9, #2059). The turn fails only when such a line is the last thing agy said.
export const AGENT_ERROR_RE =
	/^(⚠ (RESOURCE_EXHAUSTED|Individual quota reached|agent executor error|API error|The stream was interrupted)|\{Error Unknown: Agent execution terminated due to error\.\})/;
export const BAN_RE =
	/disabled in this account for violation of Terms of Service/i;
export const SIGN_IN_HINT =
	"Sign in again with agy itself; Claude Code's /login does not apply to this route.";

export type Ev =
	| { k: "text"; text: string }
	| { k: "thought"; text: string }
	| { k: "progress"; text: string }
	| { k: "ask"; text: string }
	| { k: "end"; stop: string; usage?: TurnUsage }
	| { k: "error"; etype: string; message: string };
export type State =
	| "dispatched"
	| "running"
	| "awaiting-permission"
	| "completed"
	| "failed"
	| "cancelled"
	| "interrupted-unknown";

interface PendingAsk {
	askId: string;
	req: acp.RequestPermissionRequest;
	resolve: (r: acp.RequestPermissionResponse) => void;
	askedAt: number;
	timer: ReturnType<typeof setTimeout>;
}
interface Task {
	id: string;
	sess: Sess;
	events: Ev[];
	state: State;
	waiters: Set<() => void>;
	pending: PendingAsk | null;
	toolTitles: Map<string, string>;
	toolStatus: Map<string, string>;
	// What the tool_call frames said about each tool id: real permission requests can be sparse (agy #2079, 1.5.20).
	tools: Map<string, ToolSeen>;
	// Files read since the last other event: consecutive reads share one status line.
	reads: string[];
	// Commands that get a "Running" line if they are still going after cfg.runningLineMs.
	running: Map<string, ReturnType<typeof setTimeout>>;
	// Tools whose permission was refused, by policy or by the user: the refusal already shows, so their failed update prints nothing.
	refused: Set<string>;
	thoughtChars: number;
	tail: string;
	lastActivity: number;
	idleCancelAt: number | null;
	killRequested: boolean;
	refusedTool: string | null;
	// Set when the adapter, not Claude Code, cancelled the turn (idle watchdog, ask timeout, denied tool): the
	// client then gets an error instead of a clean end_turn.
	cancelFault: string | null;
	done: Promise<void>;
	markDone: () => void;
}
interface Segment {
	fp: string;
	task: Task;
	start: number;
	open: number;
	graceTimer: ReturnType<typeof setTimeout> | null;
}
/** agy's numbers for one turn: the result's totals over all its model calls, and the context the session holds. */
export interface TurnUsage {
	inputTokens: number;
	outputTokens: number;
	cachedReadTokens: number;
	cachedWriteTokens: number;
	thoughtTokens: number;
	totalTokens: number;
	contextUsed: number | null;
	contextSize: number | null;
}

export interface Sess {
	key: string;
	acpId: string;
	cfg: acp.SessionConfigOption[];
	lastUserIndex: number;
	current: Task | null;
	segments: Map<string, Segment>;
	compacted: boolean;
	humanLog: string[];
	orphanChunks: number;
	// The last usage_update agy sent for this session: how much of its context window is in use.
	context: { used: number; size: number } | null;
}

export interface TurnArgs {
	key: string;
	model: string;
	effort: string | null;
	idx: number;
	fp: string;
	parts: string[];
	prevAssistant: string;
}

const terminal = (t: Task) =>
	t.state === "completed" ||
	t.state === "failed" ||
	t.state === "cancelled" ||
	t.state === "interrupted-unknown";
/** Reject after ms so a silent agent cannot hold a request or a process slot forever. */
function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
	let t: ReturnType<typeof setTimeout>;
	const timeout = new Promise<never>((_, rej) => {
		t = setTimeout(
			() => rej(new AcpTimeout(`${what} timed out after ${ms} ms`)),
			ms,
		);
	});
	return Promise.race([p, timeout]).finally(() => clearTimeout(t));
}
class AcpTimeout extends Error {}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const MAX_READ_NAMES = 6;
function readsLine(names: string[]): string {
	const shown = names.slice(0, MAX_READ_NAMES).join(", ");
	const more = names.length - MAX_READ_NAMES;
	return `› Read ${shown}${more > 0 ? ` and ${more} more` : ""}\n`;
}

function wake(task: Task) {
	for (const w of task.waiters) w();
	task.waiters.clear();
}
/** Show the reads that are waiting for their shared line. Every other event shows them first. */
function flushReads(task: Task) {
	if (!task.reads.length) return;
	task.events.push({ k: "progress", text: readsLine(task.reads) });
	task.reads = [];
	wake(task);
}
function push(task: Task, ev: Ev) {
	flushReads(task);
	task.events.push(ev);
	wake(task);
}
function waitForEvent(task: Task, ms: number): Promise<void> {
	return new Promise((r) => {
		const timer = setTimeout(() => {
			task.waiters.delete(done);
			r();
		}, ms);
		const done = () => {
			clearTimeout(timer);
			r();
		};
		task.waiters.add(done);
	});
}

// JSON-RPC error code of a failed ACP request (the SDK rejects with RequestError{code, message, data}).
const acpCode = (e: unknown): number | null =>
	typeof (e as { code?: unknown })?.code === "number"
		? (e as { code: number }).code
		: null;
// Recorded agy codes: -32000 "Authentication required", -32002 "Session not found" (ACP registry probe of 1.5.2).
function acpHttpError(
	e: unknown,
	what: string,
	acpSession: string | null,
): HttpError | null {
	const code = acpCode(e);
	if (code === -32000)
		return new HttpError(
			400,
			"invalid_request_error",
			`Antigravity is not signed in (agy: ${String((e as Error).message ?? e).slice(0, 120)}). ${SIGN_IN_HINT}`,
		);
	if (code === -32002)
		return new HttpError(
			400,
			"invalid_request_error",
			`Antigravity no longer has session ${acpSession ?? "(unknown)"} (${what}); its sessions live in its own GEMINI_HOME. Start a new Claude Code conversation (/clear) to continue.`,
		);
	return null;
}

function offered(
	cfg: acp.SessionConfigOption[],
	id: string,
): { current: string | null; values: string[] } {
	const o = cfg.find((x) => x.id === id) as Frame | undefined;
	if (!o) return { current: null, values: [] };
	const values: string[] = [];
	for (const v of o.options ?? []) {
		if (typeof v.value === "string") values.push(v.value);
		for (const g of v.options ?? [])
			if (typeof g.value === "string") values.push(g.value);
	}
	return { current: o.currentValue ?? null, values };
}

// set_config_option's 1.5.x response body is unrecorded; when it carries no configOptions, record the value locally.
function applyConfig(
	s: Sess,
	r: { configOptions?: acp.SessionConfigOption[] | null } | null | undefined,
	id: string,
	value: string,
) {
	if (Array.isArray(r?.configOptions)) {
		s.cfg = r.configOptions;
		return;
	}
	const o = s.cfg.find((x) => x.id === id) as
		| Record<string, unknown>
		| undefined;
	if (o) o.currentValue = value;
}

export interface HostDeps {
	cfg: AdapterConfig;
	state: AdapterState;
	trace: Trace;
	/** A slot or task changed: the pool re-checks its queue. */
	onChange: () => void;
	/** Shared by the pool's hosts: one agy start or session open at a time. */
	openLock: OpenLock;
}

/**
 * One agy process for one workspace, and every Claude Code conversation bound to that workspace. Everything
 * the spike kept in module globals lives here.
 */
export class AgentHost {
	/** True from the moment the pool reserves a process slot until the process has exited. */
	live = false;
	lastUsed = Date.now();
	readonly sessions = new Map<string, Sess>();
	private readonly byAcp = new Map<string, Sess>();
	private agent: AgentProcess | null = null;
	private agentReady: Promise<void> | null = null;
	// Set while a stuck agent is being stopped; ensureAgent waits on it so no request reaches the closing connection
	// and no second agy starts beside the old one. agentWedged latches if the process outlives SIGKILL.
	private agentStopping: Promise<void> | null = null;
	private agentWedged = false;
	private watchdog: ReturnType<typeof setInterval> | null = null;
	// Turns between their session open and claiming the session. A start has a process and no task yet, so without
	// this another folder's request read it as idle and stopped it mid-start.
	private opening = 0;

	constructor(
		readonly workspace: string,
		private readonly deps: HostDeps,
	) {}

	private log(ev: string, data: Record<string, unknown> = {}) {
		this.deps.state.log(ev, { workspace: this.workspace, ...data });
	}

	/** A running turn, a pending permission request, a start or session open, or a stop in progress. */
	get busy(): boolean {
		if (this.agentStopping || this.opening > 0) return true;
		for (const s of this.sessions.values())
			if (s.current && !terminal(s.current)) return true;
		return false;
	}

	/** The segment a retried request attaches to, if this host already dispatched its fingerprint. */
	segment(key: string, fp: string): Segment | undefined {
		return this.sessions.get(key)?.segments.get(fp);
	}

	private async onPermission(
		req: acp.RequestPermissionRequest,
		signal: AbortSignal,
	): Promise<acp.RequestPermissionResponse> {
		const cfg = this.deps.cfg;
		const sess = this.byAcp.get(req.sessionId);
		const task = sess?.current;
		const cancelled: acp.RequestPermissionResponse = {
			outcome: { outcome: "cancelled" },
		};
		if (!task || terminal(task)) {
			this.log("permission-no-task", { toolCallId: req.toolCall.toolCallId });
			return cancelled;
		}
		task.lastActivity = Date.now();
		if (!task.toolTitles.has(req.toolCall.toolCallId))
			task.toolTitles.set(
				req.toolCall.toolCallId,
				req.toolCall.title ?? req.toolCall.toolCallId,
			);
		const seen = task.tools.get(req.toolCall.toolCallId);
		const { decision, why } = decide(
			req.toolCall,
			seen,
			this.workspace,
			cfg.policy,
			cfg.denyTools,
		);
		this.log("permission", {
			toolCallId: req.toolCall.toolCallId,
			kind: req.toolCall.kind,
			sparse:
				!req.toolCall.rawInput &&
				!req.toolCall.locations &&
				!req.toolCall.content,
			seenBefore: Boolean(seen),
			decision,
			why,
		});
		const title = req.toolCall.title ?? "";
		if (decision === "allow-in-workspace") {
			// The permission log line above records it; the tool's own line shows when it finishes.
			const o = pick(req, "allow_once");
			return o
				? { outcome: { outcome: "selected", optionId: o.optionId } }
				: cancelled;
		}
		if (decision === "deny") {
			const o = pick(req, "reject_once");
			task.refused.add(req.toolCall.toolCallId);
			push(task, {
				k: "progress",
				text: `› Permission denied (${why}): ${title}\n`,
			});
			return o
				? { outcome: { outcome: "selected", optionId: o.optionId } }
				: cancelled;
		}
		if (shownOptions(req).length === 0) {
			task.refused.add(req.toolCall.toolCallId);
			push(task, {
				k: "progress",
				text: `› Permission request cancelled: Antigravity offered only a standing approval for ${title}\n`,
			});
			return cancelled;
		}
		return new Promise((res) => {
			const askId = randomBytes(3).toString("hex");
			let settled = false;
			const settle = (r: acp.RequestPermissionResponse, how: string) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				if (task.pending?.askId === askId) task.pending = null;
				if (!terminal(task)) task.state = "running";
				if (how === "user" && !allows(req, r))
					task.refused.add(req.toolCall.toolCallId);
				this.log("permission-settled", { askId, how, response: r });
				res(r);
			};
			const timer = setTimeout(() => {
				settle(cancelled, "timeout");
				void this.cancelTask(task, "permission request expired");
			}, cfg.askTimeoutMs);
			task.pending = {
				askId,
				req,
				resolve: (r) => settle(r, "user"),
				askedAt: Date.now(),
				timer,
			};
			task.state = "awaiting-permission";
			signal.addEventListener("abort", () =>
				settle(cancelled, "agent-aborted"),
			);
			push(task, {
				k: "ask",
				text: describeAsk(askId, req, seen, cfg.askTimeoutMs),
			});
		});
	}

	private onUpdate(n: acp.SessionNotification) {
		const sess = this.byAcp.get(n.sessionId);
		const task = sess?.current;
		const u = n.update as Frame;
		if (
			sess &&
			u.sessionUpdate === "config_option_update" &&
			Array.isArray(u.configOptions)
		) {
			sess.cfg = u.configOptions; // none is recorded for agy 1.5.x; the ACP schema defines it
			return;
		}
		if (sess && u.sessionUpdate === "usage_update") {
			const used = Number(u.used);
			const size = Number(u.size);
			if (Number.isFinite(used) && used >= 0)
				sess.context = { used, size: Number.isFinite(size) ? size : 0 };
			if (task && !terminal(task)) task.lastActivity = Date.now();
			return;
		}
		if (!task || terminal(task)) {
			// Output with no open turn (a late frame, or work a schedule or background task started): it cannot be shown.
			if (sess && u.sessionUpdate === "agent_message_chunk")
				sess.orphanChunks += 1;
			this.log("late-or-orphan-update", {
				session: n.sessionId,
				kind: u.sessionUpdate,
			});
			return;
		}
		task.lastActivity = Date.now();
		switch (u.sessionUpdate) {
			case "agent_message_chunk": {
				if (u.content?.type !== "text") return;
				const text = String(u.content.text);
				if (BAN_RE.test(task.tail + text)) {
					this.deps.state.latchBan(
						`ban text seen on ACP session ${n.sessionId}`,
					);
					this.log("ban-latched", { session: n.sessionId });
					void this.cancelTask(task, "ban text seen");
					this.finish(task, "failed", {
						k: "error",
						etype: "permission_error",
						message:
							"Antigravity reports this account is suspended for a Terms of Service violation. The adapter has stopped sending prompts.",
					});
					return;
				}
				task.tail = (task.tail + text).slice(-400);
				push(task, { k: "text", text });
				return;
			}
			case "agent_thought_chunk": {
				const text = String(u.content?.text ?? "");
				task.thoughtChars += text.length;
				if (text) push(task, { k: "thought", text });
				return;
			}
			case "tool_call": {
				rememberTool(task.tools, u);
				const title = String(u.title ?? u.toolCallId);
				task.toolTitles.set(u.toolCallId, title);
				const denied = denyToolIn(frameToolNames(u), this.deps.cfg.denyTools);
				if (denied && !task.refusedTool) {
					// agy ran this tool without asking: stop the turn. The work it may already have started
					// (a schedule) cannot be recalled from here; the guard is the layer that refuses it before it runs.
					task.refusedTool = denied;
					push(task, {
						k: "progress",
						text: `› Antigravity tried to use ${denied}, which starts work Claude Code cannot show; stopping the turn\n`,
					});
					this.log("denied-tool", { tool: denied, toolCallId: u.toolCallId });
					void this.cancelTask(task, `denied tool ${denied}`);
					return;
				}
				if (u.kind !== "read") flushReads(task);
				this.toolStatus(task, u);
				return;
			}
			case "tool_call_update":
				rememberTool(task.tools, u);
				this.toolStatus(task, u);
				return;
			case "plan":
				push(task, {
					k: "progress",
					text: `› Plan: ${(u.entries ?? []).length} steps\n`,
				});
				return;
			default:
				return;
		}
	}

	/**
	 * A tool's status change. A tool gets one line when it finishes (consecutive reads share one), and a command still
	 * running after cfg.runningLineMs gets a "Running" line first, so a long first command still shows the turn is alive.
	 * agy repeats statuses, and can send a sparse failed update before a full one (recorded 2026-12-08): the first
	 * finished update is the one shown.
	 */
	private toolStatus(task: Task, u: Frame) {
		const id = String(u.toolCallId);
		const status = u.status;
		if (typeof status !== "string") return;
		const prev = task.toolStatus.get(id);
		if (prev === status || prev === "completed" || prev === "failed") return;
		task.toolStatus.set(id, status);
		const seen = task.tools.get(id);
		const call = {
			toolCallId: id,
			kind: typeof u.kind === "string" ? u.kind : [...(seen?.kinds ?? [])][0],
			title: task.toolTitles.get(id),
			locations: [...(seen?.paths ?? [])].map((path) => ({ path })),
		};
		const timer = task.running.get(id);
		if (timer && status !== "in_progress") {
			clearTimeout(timer);
			task.running.delete(id);
		}
		if (status === "failed" && task.refused.has(id)) return;
		if (status === "in_progress") {
			if (call.kind === "execute" && !task.running.has(id))
				task.running.set(
					id,
					setTimeout(() => {
						task.running.delete(id);
						if (terminal(task) || task.toolStatus.get(id) !== "in_progress")
							return;
						push(task, { k: "progress", text: runningToolText(call) });
					}, this.deps.cfg.runningLineMs),
				);
			return;
		}
		if (status !== "completed" && status !== "failed") return;
		if (call.kind === "read" && status === "completed")
			task.reads.push(toolFileName(call, u));
		else push(task, { k: "progress", text: finishedToolText(call, u) });
	}

	private finish(task: Task, state: State, ev: Ev) {
		if (terminal(task)) return;
		task.state = state;
		push(task, ev);
		this.deps.state.journal({
			fpTask: task.id,
			sessionKey: task.sess.key.slice(0, 8),
			acpSession: task.sess.acpId,
			state,
			thoughtChars: task.thoughtChars,
		});
		for (const [fp, seg] of task.sess.segments)
			if (seg.task === task) this.deps.state.journal({ fp, state });
		task.markDone();
		this.lastUsed = Date.now();
		this.deps.onChange();
	}

	/** Mark the slot taken. The pool calls this synchronously before anything awaits. */
	reserve() {
		this.live = true;
		this.lastUsed = Date.now();
	}

	get hasProcess(): boolean {
		return this.agent !== null;
	}

	/** Give the slot back when a reservation never produced a process (the request failed first). */
	releaseIfUnused() {
		if (!this.agent) {
			this.live = false;
			this.deps.onChange();
		}
	}

	private async ensureAgent(): Promise<AgentProcess> {
		if (this.agentStopping) await this.agentStopping;
		if (this.agentWedged)
			throw new HttpError(
				503,
				"api_error",
				"a stuck Antigravity process did not exit after SIGKILL; restart the adapter",
			);
		const cfg = this.deps.cfg;
		if (!this.agentReady) {
			// A private temporary folder off the workspace keeps `default` mode asking before edits (measured: agy's
			// default TMPDIR=/tmp is writable unasked). One process serves one workspace, so one folder per process.
			const tmp = join(
				this.deps.state.stateDir,
				"tmp",
				keyHash(this.workspace),
			);
			mkdirSync(tmp, { recursive: true, mode: 0o700 });
			const a = startAgent({
				cmd: cfg.agentCommand,
				cwd: this.workspace,
				env: { ...cfg.agentEnv, TMPDIR: tmp, HOV_AGY_ADAPTER: "1" },
				trace: this.deps.trace,
				handlers: {
					onUpdate: (n) => this.onUpdate(n),
					onPermission: (r, s) => this.onPermission(r, s),
				},
			});
			this.agent = a;
			this.live = true;
			this.log("agent-start", { pid: a.pid });
			a.exited.then((code) => {
				this.log("agent-exit", { pid: a.pid, code });
				if (this.agent !== a) return;
				for (const s of this.sessions.values())
					if (s.current && !terminal(s.current))
						this.finish(s.current, "interrupted-unknown", {
							k: "error",
							etype: "api_error",
							message:
								"the Antigravity process exited during the turn; outcome unknown",
						});
				this.sessions.clear();
				this.byAcp.clear();
				this.agent = null;
				this.agentReady = null;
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
				this.log("agent-initialized", {
					protocolVersion: init.protocolVersion,
					agentInfo: init.agentInfo,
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
				// biome-ignore lint/nursery/useErrorCause: the cause is passed in the options argument
				throw new HttpError(
					503,
					"api_error",
					"Antigravity did not answer initialize in time; its process was stopped",
					{ cause: e },
				);
			throw (
				acpHttpError(e, "initialize failed", null) ??
				new HttpError(
					503,
					"api_error",
					`Antigravity did not initialize: ${String(e).slice(0, 200)}`,
				)
			);
		}
		if (!this.agent)
			throw new HttpError(
				503,
				"api_error",
				"Antigravity process is not running",
			);
		return this.agent;
	}

	/** Stop an idle process (eviction or idle timeout). No-op while a turn runs. */
	async stopIdle(why: string): Promise<boolean> {
		if (this.busy || !this.agent) return false;
		this.log("agent-stop-idle", { why });
		const a = this.agent;
		await a.stop();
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
	// cancel. A pending permission request has its own expiry and is skipped here.
	private startWatchdog() {
		const { idleTurnMs, cancelWaitMs } = this.deps.cfg;
		if (this.watchdog) clearInterval(this.watchdog);
		this.watchdog = setInterval(
			() => {
				const now = Date.now();
				for (const s of this.sessions.values()) {
					const t = s.current;
					if (!t || terminal(t) || t.state === "awaiting-permission") continue;
					if (t.idleCancelAt === null && now - t.lastActivity > idleTurnMs) {
						t.idleCancelAt = now;
						push(t, {
							k: "progress",
							text: `\n› no output from Antigravity for ${Math.round(idleTurnMs / 1000)} s; cancelling the turn\n`,
						});
						void this.cancelTask(t, `no agent output for ${idleTurnMs} ms`);
					} else if (
						t.idleCancelAt !== null &&
						now - t.idleCancelAt > cancelWaitMs
					) {
						void this.stopStuckAgent(t, "idle turn ignored cancellation");
					}
				}
			},
			Math.max(20, Math.min(5000, idleTurnMs / 4)),
		);
		(this.watchdog as { unref?: () => void }).unref?.();
	}

	private async cancelTask(task: Task, why: string, fault = true) {
		if (terminal(task)) return;
		if (fault && !task.cancelFault) task.cancelFault = why;
		this.log("cancel", { acpSession: task.sess.acpId, why });
		if (task.pending)
			task.pending.resolve({ outcome: { outcome: "cancelled" } });
		try {
			await this.agent?.conn.agent.notify("session/cancel", {
				sessionId: task.sess.acpId,
			});
		} catch (e) {
			this.log("cancel-notify-failed", { error: String(e) });
		}
	}

	// agy can ignore session/cancel and hold a prompt forever (t3code #33583, agy #2130). Stop the process and leave
	// it stopped: only the next human message starts a new one (ensureAgent), so two agy processes never share its
	// app-data folder (t3code #48159). agent/agentReady are cleared only by the exit handler, which also fails the
	// stuck turn; if the process does not exit, both stay set and callers keep refusing.
	private async stopStuckAgent(task: Task, why: string): Promise<void> {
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

	// A start, session/new or session/resume waits its turn on the pool's OpenLock, which it holds until its own
	// timeouts and any stop of a silent agent are done; a conversation with an open session skips the lock. The wait
	// is bounded by queueWaitMs, like the slot queue.
	private async ensureSession(
		key: string,
		model: string,
		effort: string | null,
	): Promise<Sess> {
		// Wait out a stop first: after it the process is gone, and from this check to ensureAgent's start decision
		// nothing awaits, so the lock-free path never starts agy.
		while (this.agentStopping) await this.agentStopping;
		if (this.agentReady && this.sessions.has(key))
			return this.prepareSession(key, model, effort);
		const wait = this.deps.cfg.queueWaitMs;
		const release = await this.deps.openLock.acquire(wait);
		if (!release)
			throw new HttpError(
				529,
				"overloaded_error",
				`another Antigravity session was still opening after ${Math.round(wait / 1000)} s; try again later`,
			);
		try {
			return await this.prepareSession(key, model, effort);
		} finally {
			release();
		}
	}

	// session/new, session/resume and set_config_option together get acpRequestMs; a silent agent is stopped so it
	// cannot hold the slot (the exit handler frees it).
	private async prepareSession(
		key: string,
		model: string,
		effort: string | null,
	): Promise<Sess> {
		const a = await this.ensureAgent();
		try {
			return await withTimeout(
				this.setupSession(a, key, model, effort),
				this.deps.cfg.acpRequestMs,
				"Antigravity session setup",
			);
		} catch (e) {
			if (!(e instanceof AcpTimeout)) throw e;
			this.log("acp-setup-timeout", { sessionKey: key.slice(0, 8) });
			await a.stop();
			// biome-ignore lint/nursery/useErrorCause: the cause is passed in the options argument
			throw new HttpError(
				503,
				"api_error",
				"Antigravity did not answer the session setup in time; its process was stopped",
				{ cause: e },
			);
		}
	}

	private async setupSession(
		a: AgentProcess,
		key: string,
		model: string,
		effort: string | null,
	): Promise<Sess> {
		const cfg = this.deps.cfg;
		let s = this.sessions.get(key);
		if (!s) {
			// A Claude Code session this adapter served before (e.g. before a restart or an idle stop) resumes its ACP
			// session; if the agent cannot resume it, fail closed instead of silently starting without the context.
			const persisted = this.deps.state.binding(key)?.acpId ?? null;
			if (persisted) {
				let r: acp.ResumeSessionResponse;
				try {
					r = await a.conn.agent.request("session/resume", {
						sessionId: persisted,
						cwd: this.workspace,
						mcpServers: [],
					});
				} catch (e) {
					this.log("acp-session-resume-failed", {
						sessionKey: key.slice(0, 8),
						acpSession: persisted,
						code: acpCode(e),
						error: String(e),
					});
					throw (
						acpHttpError(e, "resume failed", persisted) ??
						new HttpError(
							400,
							"invalid_request_error",
							`could not resume Antigravity session ${persisted}; start a new Claude Code conversation (/clear) to continue`,
						)
					);
				}
				// A new-process resume reverts model, thought_level and mode to defaults (agy #1460); the checks below
				// re-apply model, effort and mode from these defaults.
				s = {
					key,
					acpId: persisted,
					cfg: r.configOptions ?? [],
					lastUserIndex: -1,
					current: null,
					segments: new Map(),
					compacted: false,
					humanLog: [],
					orphanChunks: 0,
					context: null,
				};
				this.log("acp-session-resumed", {
					sessionKey: key.slice(0, 8),
					acpSession: persisted,
				});
			} else {
				let r: acp.NewSessionResponse;
				try {
					r = await a.conn.agent.request("session/new", {
						cwd: this.workspace,
						mcpServers: [],
					});
				} catch (e) {
					this.log("acp-session-new-failed", {
						sessionKey: key.slice(0, 8),
						code: acpCode(e),
						error: String(e),
					});
					throw acpHttpError(e, "new session failed", null) ?? e;
				}
				s = {
					key,
					acpId: r.sessionId,
					cfg: r.configOptions ?? [],
					lastUserIndex: -1,
					current: null,
					segments: new Map(),
					compacted: false,
					humanLog: [],
					orphanChunks: 0,
					context: null,
				};
				this.log("acp-session-new", {
					sessionKey: key.slice(0, 8),
					acpSession: r.sessionId,
				});
				this.deps.state.setBinding(key, {
					workspace: this.workspace,
					acpId: r.sessionId,
				});
			}
			this.sessions.set(key, s);
			this.byAcp.set(s.acpId, s);
		}
		const m = offered(s.cfg, "model");
		if (!m.values.includes(model))
			throw new HttpError(
				400,
				"invalid_request_error",
				`model ${model} is not offered by Antigravity (offered: ${m.values.join(", ")})`,
			);
		if (m.current !== model) {
			const r = await a.conn.agent.request("session/set_config_option", {
				sessionId: s.acpId,
				configId: "model",
				value: model,
			});
			applyConfig(s, r, "model", model);
			this.log("config", { acpSession: s.acpId, model });
		}
		if (effort) {
			const t = offered(s.cfg, "thought_level");
			if (!t.values.includes(effort))
				throw new HttpError(
					400,
					"invalid_request_error",
					`effort ${effort} is not offered by Antigravity (offered: ${t.values.join(", ")})`,
				);
			if (t.current !== effort) {
				const r = await a.conn.agent.request("session/set_config_option", {
					sessionId: s.acpId,
					configId: "thought_level",
					value: effort,
				});
				applyConfig(s, r, "thought_level", effort);
				this.log("config", { acpSession: s.acpId, thought_level: effort });
			}
		}
		if (cfg.mode) {
			const md = offered(s.cfg, "mode");
			if (!md.values.includes(cfg.mode))
				throw new HttpError(
					400,
					"invalid_request_error",
					`mode ${cfg.mode} is not offered (offered: ${md.values.join(", ")})`,
				);
			if (md.current !== cfg.mode) {
				const r = await a.conn.agent.request("session/set_config_option", {
					sessionId: s.acpId,
					configId: "mode",
					value: cfg.mode,
				});
				applyConfig(s, r, "mode", cfg.mode);
				this.log("config", {
					acpSession: s.acpId,
					mode: cfg.mode,
					after: offered(s.cfg, "mode").current,
				});
			}
		}
		return s;
	}

	/** What a compaction summary can say about this conversation without asking Antigravity. */
	compactionInfo(key: string): { acpId: string; turns: string[] } {
		const sess = this.sessions.get(key);
		if (sess) sess.compacted = true;
		return {
			acpId: sess?.acpId ?? this.deps.state.binding(key)?.acpId ?? "(none yet)",
			turns: sess?.humanLog ?? [],
		};
	}

	async turn(a: TurnArgs): Promise<Response> {
		const { state, cfg } = this.deps;
		const { key, model, effort, idx, fp, parts, prevAssistant } = a;
		this.lastUsed = Date.now();
		let sess = this.sessions.get(key);
		if (sess && idx < sess.lastUserIndex) {
			if (!sess.compacted)
				return jsonError(
					400,
					"invalid_request_error",
					"conversation history moved backwards without a compaction (rewind or edit); not supported on this route",
				);
			this.log("history-reset-after-compaction", {
				sessionKey: key.slice(0, 8),
				from: sess.lastUserIndex,
				to: idx,
			});
			sess.compacted = false;
			sess.lastUserIndex = -1;
			state.forgetDelivered(keyHash(key));
			state.journal({ kh: keyHash(key), state: "history-reset" });
		}
		// Send only the blocks Antigravity has not received (a failed earlier turn's text arrives merged into this one).
		const kh = keyHash(key);
		const fresh = state.undelivered(kh, idx, parts);
		if (fresh.length === 0)
			return jsonError(
				400,
				"invalid_request_error",
				"every block of this message was already delivered to Antigravity; nothing new to send",
			);
		if (fresh.length < parts.length)
			this.log("dedup", {
				sessionKey: key.slice(0, 8),
				idx,
				dropped: parts.length - fresh.length,
				kept: fresh.length,
			});
		const sendText = fresh.join("\n\n");
		const freshHashes = fresh.map(sha);
		// A pending permission request: this message either answers it or cancels it.
		const cur = sess?.current;
		if (sess && cur?.pending) {
			const p = cur.pending;
			const t = sendText.trim().toLowerCase();
			const n = /^\d+$/.test(t) ? Number(t) : 0;
			const opts = shownOptions(p.req);
			const choice =
				n >= 1 && n <= opts.length
					? opts[n - 1]
					: opts.find(
							(o) =>
								o.optionId.toLowerCase() === t || o.name.toLowerCase() === t,
						);
			const boundToShownAsk = prevAssistant.includes(`#${p.askId}`);
			if (
				choice &&
				boundToShownAsk &&
				Date.now() - p.askedAt < cfg.askTimeoutMs
			) {
				this.log("permission-answer", {
					askId: p.askId,
					optionId: choice.optionId,
					kind: choice.kind,
				});
				const seg: Segment = {
					fp,
					task: cur,
					start: cur.events.length,
					open: 0,
					graceTimer: null,
				};
				sess.segments.set(fp, seg);
				sess.lastUserIndex = idx;
				state.markDelivered(kh, idx, freshHashes);
				state.journal({
					fp,
					sessionKey: key.slice(0, 8),
					kh,
					idx,
					parts: freshHashes,
					acpSession: sess.acpId,
					state: "permission-answer",
					optionId: choice.optionId,
				});
				push(cur, {
					k: "progress",
					text: `› answered permission request #${p.askId}: ${choice.name}\n`,
				});
				p.resolve({
					outcome: { outcome: "selected", optionId: choice.optionId },
				});
				return this.streamSegment(seg, model);
			}
			this.log("permission-not-answered", {
				askId: p.askId,
				matched: Boolean(choice),
				boundToShownAsk,
			});
			await this.cancelTask(
				cur,
				"a new message did not answer the pending permission request",
				false,
			);
			await Promise.race([cur.done, sleep(cfg.cancelWaitMs)]);
		} else if (cur && !terminal(cur)) {
			await this.cancelTask(cur, "superseded by a new message", false);
			await Promise.race([cur.done, sleep(cfg.cancelWaitMs)]);
		}
		if (cur && !terminal(cur))
			await this.stopStuckAgent(
				cur,
				"a new message arrived and the previous turn ignored cancellation",
			);
		if (cur && !terminal(cur))
			return jsonError(
				400,
				"invalid_request_error",
				"the previous Antigravity turn did not stop after cancellation and its process did not exit; not starting another",
			);
		// Busy from the open until the task is claimed below (no await in between); a failed open wakes the queue.
		this.opening += 1;
		try {
			sess = await this.ensureSession(key, model, effort);
		} catch (e) {
			this.opening -= 1;
			this.deps.onChange();
			throw e;
		}
		let markDone = () => {};
		const done = new Promise<void>((r) => {
			markDone = r;
		});
		const task: Task = {
			id: fp.slice(0, 12),
			sess,
			events: [],
			state: "dispatched",
			waiters: new Set(),
			pending: null,
			toolTitles: new Map(),
			toolStatus: new Map(),
			tools: new Map(),
			reads: [],
			running: new Map(),
			refused: new Set(),
			thoughtChars: 0,
			tail: "",
			lastActivity: Date.now(),
			idleCancelAt: null,
			killRequested: false,
			refusedTool: null,
			cancelFault: null,
			done,
			markDone,
		};
		sess.current = task;
		this.opening -= 1;
		const seg: Segment = { fp, task, start: 0, open: 0, graceTimer: null };
		sess.segments.set(fp, seg);
		sess.lastUserIndex = idx;
		sess.humanLog = [...sess.humanLog, sendText.slice(0, 200)].slice(-20);
		if (sess.orphanChunks > 0) {
			push(task, {
				k: "progress",
				text: `› Antigravity sent ${sess.orphanChunks} message(s) while no turn was open (a scheduled or background task?); they are not shown\n`,
			});
			sess.orphanChunks = 0;
		}
		state.markDelivered(kh, idx, freshHashes);
		state.journal({
			fp,
			sessionKey: key.slice(0, 8),
			kh,
			idx,
			parts: freshHashes,
			acpSession: sess.acpId,
			state: "dispatched",
			humanChars: sendText.length,
		});
		const agent = this.agent;
		if (!agent)
			throw new HttpError(
				503,
				"api_error",
				"Antigravity process is not running",
			);
		task.state = "running";
		const acpSession = sess.acpId;
		agent.conn.agent
			.request("session/prompt", {
				sessionId: acpSession,
				prompt: [{ type: "text", text: escapeCommands(sendText) }],
			})
			.then((r) => {
				// The stable ACP schema has no usage field; the unstable one defines PromptResponse.usage, which agy sends.
				const usage = turnUsage((r as { usage?: unknown }).usage, sess.context);
				this.log("prompt-result", {
					acpSession,
					stopReason: r.stopReason,
					...(usage ? { usage } : {}),
				});
				if (r.stopReason === "cancelled")
					this.finish(
						task,
						"cancelled",
						task.cancelFault
							? {
									k: "error",
									etype: "api_error",
									message: task.refusedTool
										? `Antigravity turn stopped: ${task.refusedTool} is refused on this route`
										: `Antigravity turn cancelled by the adapter: ${task.cancelFault}`,
								}
							: { k: "end", stop: "cancelled" },
					);
				else if (r.stopReason === "refusal")
					this.finish(task, "failed", {
						k: "error",
						etype: "invalid_request_error",
						message: "Antigravity refused the request",
					});
				else {
					const last =
						task.tail
							.split("\n")
							.map((l) => l.trim())
							.filter(Boolean)
							.at(-1) ?? "";
					if (AGENT_ERROR_RE.test(last)) {
						// api_error, not rate_limit_error or authentication_error: Claude Code rendered a 403 as "Please run /login"
						// (2026-12-06 fixture run), and other types may mislead the same way.
						const hint = /UNAUTHENTICATED|Error 401/.test(last)
							? ` ${SIGN_IN_HINT}`
							: "";
						this.log("agent-error-text", {
							acpSession,
							line: last.slice(0, 200),
						});
						this.finish(task, "failed", {
							k: "error",
							etype: "api_error",
							message: `Antigravity ended the turn with an error: ${last.slice(0, 300)}${hint}`,
						});
					} else
						this.finish(task, "completed", {
							k: "end",
							stop: r.stopReason,
							...(usage ? { usage } : {}),
						});
				}
			})
			.catch((e) => {
				this.log("prompt-error", { code: acpCode(e), error: String(e) });
				// The process died under the turn: the connection closing rejects the prompt before the exit handler runs.
				if (task.killRequested || /connection closed/i.test(String(e))) {
					this.finish(task, "interrupted-unknown", {
						k: "error",
						etype: "api_error",
						message: task.killRequested
							? "Antigravity ignored cancellation and its process was stopped; this turn's outcome is unknown"
							: "the Antigravity process exited during the turn; outcome unknown",
					});
					return;
				}
				const mapped = acpHttpError(e, "prompt refused", acpSession);
				this.finish(task, "failed", {
					k: "error",
					etype: mapped?.etype ?? "api_error",
					message:
						mapped?.message ??
						`Antigravity prompt failed: ${String(e).slice(0, 300)}`,
				});
			});
		return this.streamSegment(seg, model);
	}

	/** Attach (or re-attach after a client retry) an HTTP response to a dispatched turn. */
	streamSegment(seg: Segment, model: string): Response {
		const task = seg.task;
		const id = msgId();
		seg.open += 1;
		if (seg.graceTimer) {
			clearTimeout(seg.graceTimer);
			seg.graceTimer = null;
		}
		const graceMs = this.deps.cfg.retryGraceMs;
		let detached = false;
		const detach = (why: string) => {
			if (detached) return;
			detached = true;
			seg.open -= 1;
			this.log("http-detach", {
				fp: seg.fp.slice(0, 12),
				why,
				open: seg.open,
				taskState: task.state,
			});
			if (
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
					void this.cancelTask(
						task,
						`client disconnected (${why}) and did not retry within ${graceMs} ms`,
					);
			}, graceMs);
		};
		let pinger: ReturnType<typeof setInterval> | null = null;
		let closed = false;
		const body = new ReadableStream<Uint8Array>({
			start: async (ctl) => {
				const write = (b: Uint8Array) => {
					if (!closed) ctl.enqueue(b);
				};
				write(messageStart(id, model));
				const blocks = new BlockStream(write);
				pinger = setInterval(
					() => write(sse("ping", { type: "ping" })),
					10_000,
				);
				let i = seg.start;
				const end = (stop: string, usage?: TurnUsage) => {
					blocks.close();
					for (const e of messageEnd(stop, blocks.chars, usage)) write(e);
					closed = true;
					if (pinger) clearInterval(pinger);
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
								write(
									sse("error", {
										type: "error",
										error: { type: ev.etype, message: ev.message },
									}),
								);
								closed = true;
								if (pinger) clearInterval(pinger);
								ctl.close();
								detach("complete");
								return;
							}
						}
						if (closed) return;
						await waitForEvent(task, 10_000);
					}
				} catch (e) {
					this.log("stream-error", { error: String(e) });
				}
			},
			cancel: (reason) => {
				closed = true;
				if (pinger) clearInterval(pinger);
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
}

const count = (v: unknown) =>
	typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0;

/** agy's result usage for a turn, or null when it sent none. */
export function turnUsage(
	raw: unknown,
	context: Sess["context"],
): TurnUsage | null {
	if (!raw || typeof raw !== "object") return null;
	const u = raw as Record<string, unknown>;
	return {
		inputTokens: count(u.inputTokens),
		outputTokens: count(u.outputTokens),
		cachedReadTokens: count(u.cachedReadTokens),
		cachedWriteTokens: count(u.cachedWriteTokens),
		thoughtTokens: count(u.thoughtTokens),
		totalTokens: count(u.totalTokens),
		contextUsed: context?.used ?? null,
		contextSize: context?.size ?? null,
	};
}

export const fingerprint = (key: string, idx: number, human: string) =>
	createHash("sha256").update(`${key}\u0000${idx}\u0000${human}`).digest("hex");
