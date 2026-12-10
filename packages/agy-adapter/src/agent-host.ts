import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type * as acp from "@agentclientprotocol/sdk";
import { PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import { type AgentProcess, startAgent, type Trace } from "./acp-process";
import {
	agyNotice,
	classifyNotice,
	classifyRpcError,
	type Fault,
	finalNotice,
	noRetryHeaders,
	quotaMessage,
	refusal,
	refusalFor,
	refusalResponse,
	SUSPENDED_MESSAGE,
} from "./agy-errors";
import type { AdapterConfig } from "./config";
import { HttpError } from "./errors";
import {
	buildHandoffDigest,
	type HandoffReason,
	handoffPointerLine,
	hasSubstantiveUserTurn,
} from "./handoff";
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
import { compactionContinuationText, type PromptImage } from "./request";
import { escapeCommands } from "./slash";
import { BlockStream, messageEnd, messageStart, msgId, sse } from "./sse";
import { type AdapterState, keyHash, sha } from "./state";
import {
	asWritten,
	finishedToolText,
	runningToolText,
	stillRunningToolText,
	toolFileName,
} from "./tool-lines";
import { inspectCompactionOrigin } from "./workspace";

// biome-ignore lint/suspicious/noExplicitAny: ACP update frames are loosely typed.
type Frame = Record<string, any>;

export const SIGN_IN_HINT =
	"Sign in again with agy itself; Claude Code's /login does not apply to this route.";

export type Ev =
	| { k: "text"; text: string }
	| { k: "thought"; text: string }
	| { k: "progress"; text: string }
	| { k: "ask"; text: string }
	| { k: "end"; stop: string; usage?: TurnUsage }
	// status is what the non-streaming resend of the same turn gets (see agy-errors.ts).
	| { k: "error"; etype: string; message: string; status: number };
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
	// Serializes concurrent ACP permission requests on the same turn so a second ask never overwrites task.pending.
	pendingQueue: Array<() => void>;
	cancelling: boolean;
	toolTitles: Map<string, string>;
	toolStatus: Map<string, string>;
	// What the tool_call frames said about each tool id: real permission requests can be sparse (agy #2079, 1.5.20).
	tools: Map<string, ToolSeen>;
	// Files read since the last other event: consecutive reads share one status line.
	reads: string[];
	// Commands that get a "Running" line if they are still going after cfg.runningLineMs.
	running: Map<string, ReturnType<typeof setTimeout>>;
	// Tools currently in_progress, for periodic active-tool heartbeats that reset Claude Code's ping cap.
	inProgress: Map<string, { call: Frame; startedAt: number }>;
	// Tools whose permission was refused, by policy or by the user: the refusal already shows, so their failed update prints nothing.
	refused: Set<string>;
	thoughtChars: number;
	tail: string;
	/** First ~600 chars of non-empty prose from agent_message_chunk, used for clean turnDigests replies. */
	replyHead: string;
	askedPreview: string;
	/** The last non-blank agent_message_chunk's text: agy's failure notice is a chunk of its own. */
	lastChunk: string;
	lastActivity: number;
	/** Last time a visible SSE frame (prose, thought, progress, ask) was queued for this turn. */
	lastVisibleAt: number;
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
	availableModels: string[];
	clampNotice: string | null;
	/** Highest messages index dispatched to Antigravity; -1 before first turn; null for legacy resumed bindings. */
	lastUserIndex: number | null;
	current: Task | null;
	segments: Map<string, Segment>;
	/** Last user index when a local compaction/precompact prompt was answered (hint only; never permits non-compaction rewinds). */
	localCompactedAtIndex: number | null;
	/** Fingerprint of messages[0]'s compaction continuation text already seen by this ACP session. */
	compactionSig: string | null;
	humanLog: string[];
	turnDigests: Array<{ asked: string; reply: string }>;
	editedFiles: string[];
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
	images: PromptImage[];
	// biome-ignore lint/suspicious/noExplicitAny: Anthropic tool_result blocks are untyped JSON.
	mergedToolResults?: any[];
	prevAssistant: string;
	// biome-ignore lint/suspicious/noExplicitAny: Anthropic messages array is untyped JSON.
	messages?: any[];
	/** Resolved Claude Code transcript path for this session, when available on host. */
	transcriptPath?: string | null;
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

/** A failed turn: 409 with x-should-retry: false for the resend, or 403 for a suspension. */
function failure(message: string, status = 409): Ev {
	return {
		k: "error",
		etype: status === 403 ? "permission_error" : "api_error",
		message,
		status,
	};
}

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
	task.lastVisibleAt = Date.now();
	task.reads = [];
	wake(task);
}
function push(task: Task, ev: Ev) {
	flushReads(task);
	task.events.push(ev);
	if (
		ev.k === "text" ||
		ev.k === "thought" ||
		ev.k === "progress" ||
		ev.k === "ask"
	) {
		task.lastVisibleAt = Date.now();
	}
	wake(task);
}

/** Collapse whitespace and truncate to <= maxChars on a word boundary when possible. */
export function truncateWordBoundary(text: string, maxChars: number): string {
	const clean = text.replace(/\s+/g, " ").trim();
	if (clean.length <= maxChars) return clean;
	if (maxChars <= 1) return clean.slice(0, Math.max(0, maxChars));
	const budget = maxChars - 1;
	const slice = clean.slice(0, budget);
	if (clean[budget] === " ") return `${slice.trimEnd()}…`;
	const lastSpace = slice.lastIndexOf(" ");
	const cut =
		lastSpace >= Math.floor(budget * 0.5)
			? slice.slice(0, lastSpace).trimEnd()
			: slice.trimEnd();
	return `${cut}…`;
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
const noRetry = (status: number, message: string, cause?: unknown) =>
	new HttpError(
		status,
		status === 403 ? "permission_error" : "api_error",
		message,
		{
			headers: noRetryHeaders(),
			...(cause === undefined ? {} : { cause }),
		},
	);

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

const EFFORT_LADDER = [
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
	"ultra",
] as const;
const EFFORT_RANK = new Map<string, number>(
	EFFORT_LADDER.map((v, i) => [v, i]),
);

/**
 * Clamp a requested effort level to the nearest value agy advertises for the active model.
 * Exact matches stay unclamped; empty offered lists return value: null (skip thought_level);
 * unrecognized strings return null so the caller still refuses them with 409.
 */
export function clampEffort(
	requested: string,
	offeredValues: readonly string[],
): { value: string | null; clamped: boolean } | null {
	if (offeredValues.includes(requested))
		return { value: requested, clamped: false };
	if (offeredValues.length === 0) return { value: null, clamped: true };
	const reqRank = EFFORT_RANK.get(requested);
	if (reqRank === undefined) return null;
	let best: string | null = null;
	let bestDist = Number.POSITIVE_INFINITY;
	let bestRank = Number.POSITIVE_INFINITY;
	for (const v of offeredValues) {
		const rank = EFFORT_RANK.get(v);
		if (rank === undefined) continue;
		const dist = Math.abs(rank - reqRank);
		if (dist < bestDist || (dist === bestDist && rank < bestRank)) {
			best = v;
			bestDist = dist;
			bestRank = rank;
		}
	}
	return best ? { value: best, clamped: true } : null;
}

function extractAvailableModels(r: unknown): string[] {
	const list = (
		r as { models?: { availableModels?: Array<{ modelId?: unknown }> } }
	)?.models?.availableModels;
	if (!Array.isArray(list)) return [];
	return list
		.map((m) => (typeof m?.modelId === "string" ? m.modelId : ""))
		.filter(Boolean);
}

function offeredEffortsForModel(
	s: Sess,
	model: string,
): { current: string | null; values: string[] } {
	const t = offered(s.cfg, "thought_level");
	if (s.availableModels.length === 0) return t;
	const prefix = `${model}-`;
	const fromModels = s.availableModels
		.filter((id) => id.startsWith(prefix))
		.map((id) => id.slice(prefix.length))
		.filter((suffix) => EFFORT_RANK.has(suffix));
	if (fromModels.length > 0) {
		const ordered = EFFORT_LADDER.filter((v) => fromModels.includes(v));
		return { current: t.current, values: [...ordered] };
	}
	if (s.availableModels.includes(model))
		return { current: t.current, values: [] };
	return t;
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
	private supportsImage = false;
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

	private privateTmpDir(): string {
		return join(this.deps.state.stateDir, "tmp", keyHash(this.workspace));
	}

	private log(ev: string, data: Record<string, unknown> = {}) {
		this.deps.state.log(ev, { workspace: this.workspace, ...data });
	}

	private latchSuspension(why: string) {
		this.deps.state.latchBan(why);
		this.log("ban-latched", { why: why.slice(0, 200) });
	}

	/**
	 * The HTTP error for a failed ACP request, or null when its JSON-RPC error is none of the known shapes. A suspension
	 * latches the ban; a quota with a stated reset starts a hold on the model.
	 */
	private rpcError(
		e: unknown,
		what: string,
		acpSession: string | null,
		model: string | null,
	): HttpError | null {
		const f = classifyRpcError(e);
		if (!f) return null;
		const said = f.detail.slice(0, 200);
		switch (f.kind) {
			case "suspended":
				this.latchSuspension(`${what}: ${said}`);
				return noRetry(403, SUSPENDED_MESSAGE);
			case "auth":
				return noRetry(
					409,
					`Antigravity is not signed in (agy: ${said}). ${SIGN_IN_HINT}`,
				);
			case "session-gone":
				return noRetry(
					409,
					`Antigravity no longer has session ${acpSession ?? "(unknown)"} (${what}); its sessions live in its own GEMINI_HOME. Start a new Claude Code conversation (/clear) to continue.`,
				);
			case "rejected":
				return noRetry(409, `Antigravity rejected ${what} (agy: ${said})`);
			case "quota":
				return noRetry(409, this.quotaFault(f, model));
			default:
				return noRetry(409, `Antigravity's ${what} failed (agy: ${said})`);
		}
	}

	/** The message for a quota fault. With a stated reset and a known model it also starts that model's hold. */
	private quotaFault(f: Fault, model: string | null): string {
		if (f.resetMs === null || !model)
			return quotaMessage(model, f.detail, null);
		const now = Date.now();
		const hold = {
			until: now + Math.min(f.resetMs, this.deps.cfg.quotaHoldMaxMs),
			resetAt: now + f.resetMs,
			notice: f.detail,
			since: new Date(now).toISOString(),
		};
		try {
			this.deps.state.holdQuota(model, hold);
		} catch (e) {
			this.log("quota-hold-unwritten", {
				model,
				error: String(e).slice(0, 200),
			});
			return quotaMessage(model, f.detail, null);
		}
		this.log("quota-hold", {
			model,
			until: new Date(hold.until).toISOString(),
			resetAt: new Date(hold.resetAt).toISOString(),
		});
		return quotaMessage(model, f.detail, hold);
	}

	/** The message for a turn that ended on one of agy's failure notices. */
	private noticeMessage(f: Fault, model: string): string {
		if (f.kind === "quota") return this.quotaFault(f, model);
		const line = `Antigravity ended the turn with an error: ${f.detail.slice(0, 300)}`;
		return f.kind === "auth" ? `${line} ${SIGN_IN_HINT}` : line;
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
			cfg.trustHooks,
			[this.privateTmpDir()],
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
		if (decision === "allow" || decision === "allow-in-workspace") {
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
				text: `› Permission denied (${asWritten(why)}): ${asWritten(title)}\n`,
			});
			return o
				? { outcome: { outcome: "selected", optionId: o.optionId } }
				: cancelled;
		}
		if (shownOptions(req).length === 0) {
			task.refused.add(req.toolCall.toolCallId);
			push(task, {
				k: "progress",
				text: `› Permission request cancelled: Antigravity offered only a standing approval for ${asWritten(title)}\n`,
			});
			return cancelled;
		}
		return new Promise((res) => {
			const present = () => {
				if (terminal(task) || task.cancelling || signal.aborted) {
					res(cancelled);
					return;
				}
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
					if (!task.pending && task.pendingQueue.length > 0) {
						task.pendingQueue.shift()?.();
					}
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
			};
			if (!task.pending) {
				present();
				return;
			}
			const onQueuedAbort = () => {
				const i = task.pendingQueue.indexOf(runQueued);
				if (i >= 0) task.pendingQueue.splice(i, 1);
				res(cancelled);
			};
			const runQueued = () => {
				signal.removeEventListener("abort", onQueuedAbort);
				present();
			};
			signal.addEventListener("abort", onQueuedAbort, { once: true });
			task.pendingQueue.push(runQueued);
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
				// Failure and suspension notices are read from the end of this tail when the turn ends (finish).
				task.tail = (task.tail + text).slice(-1000);
				if (text.trim() !== "") task.lastChunk = text;
				if (task.replyHead.length < 600 && !agyNotice(text)) {
					const candidate =
						task.replyHead.length === 0 ? text.trimStart() : text;
					if (candidate) {
						task.replyHead = (task.replyHead + candidate).slice(0, 600);
					}
				}
				push(task, { k: "text", text });
				return;
			}
			case "agent_thought_chunk": {
				// The model is working again, so a notice before this was a retry agy recovered from.
				task.lastChunk = "";
				const text = String(u.content?.text ?? "");
				task.thoughtChars += text.length;
				if (text) push(task, { k: "thought", text });
				return;
			}
			case "tool_call": {
				task.lastChunk = "";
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
		if (status !== "in_progress") {
			task.inProgress.delete(id);
		}
		if (status === "failed" && task.refused.has(id)) return;
		if (status === "in_progress") {
			const existing = task.inProgress.get(id);
			if (existing) existing.call = call;
			else task.inProgress.set(id, { call, startedAt: Date.now() });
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
		if (
			status === "completed" &&
			(call.kind === "edit" || call.kind === "delete" || call.kind === "move")
		) {
			const edited = toolFileName(call, u);
			if (edited && !task.sess.editedFiles.includes(edited)) {
				task.sess.editedFiles = [...task.sess.editedFiles, edited].slice(-30);
			}
		}
		if (call.kind === "read" && status === "completed")
			task.reads.push(toolFileName(call, u));
		else push(task, { k: "progress", text: finishedToolText(call, u) });
	}

	private finish(task: Task, state: State, ev: Ev) {
		if (terminal(task)) return;
		// However the turn ended (end_turn, refusal, cancel, a failed prompt, the process exiting), agy's suspension
		// notice as its last output latches the ban. Only the final notice counts, so a quote mid-reply does not.
		let endState = state;
		let endEv = ev;
		const notice = finalNotice(task.tail);
		if (
			notice &&
			classifyNotice(notice)?.kind === "suspended" &&
			!(ev.k === "error" && ev.status === 403)
		) {
			this.latchSuspension(
				`suspension notice on ACP session ${task.sess.acpId}: ${notice}`,
			);
			endState = "failed";
			endEv = failure(SUSPENDED_MESSAGE, 403);
		}
		task.state = endState;
		for (const timer of task.running.values()) clearTimeout(timer);
		task.running.clear();
		task.inProgress.clear();
		if (endState === "completed" && task.askedPreview) {
			const cleanReply = truncateWordBoundary(task.replyHead || task.tail, 280);
			task.sess.turnDigests = [
				...task.sess.turnDigests,
				{ asked: task.askedPreview, reply: cleanReply },
			].slice(-12);
		}
		if (task.pending)
			task.pending.resolve({ outcome: { outcome: "cancelled" } });
		while (task.pendingQueue.length > 0) task.pendingQueue.shift()?.();
		push(task, endEv);
		this.deps.state.journal({
			fpTask: task.id,
			sessionKey: task.sess.key.slice(0, 8),
			acpSession: task.sess.acpId,
			state: endState,
			thoughtChars: task.thoughtChars,
		});
		for (const [fp, seg] of task.sess.segments)
			if (seg.task === task) this.deps.state.journal({ fp, state: endState });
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
						this.finish(
							s.current,
							"interrupted-unknown",
							failure(
								"the Antigravity process exited during the turn; outcome unknown",
							),
						);
				this.sessions.clear();
				this.byAcp.clear();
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
				this.rpcError(e, "initialize", null, null) ??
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
	// cancel. While an ACP tool is in_progress and no visible frame has streamed for activeToolHeartbeatMs, emits a
	// periodic "Still running" progress line without touching lastActivity (so idleTurnMs still bounds hung agents).
	// A pending permission request has its own expiry and is skipped here.
	private startWatchdog() {
		const { idleTurnMs, cancelWaitMs, activeToolHeartbeatMs } = this.deps.cfg;
		if (this.watchdog) clearInterval(this.watchdog);
		const tickTarget =
			activeToolHeartbeatMs > 0
				? Math.min(idleTurnMs, activeToolHeartbeatMs)
				: idleTurnMs;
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

	private async cancelTask(task: Task, why: string, fault = true) {
		if (terminal(task)) return;
		task.cancelling = true;
		if (fault && !task.cancelFault) task.cancelFault = why;
		this.log("cancel", { acpSession: task.sess.acpId, why });
		if (task.pending)
			task.pending.resolve({ outcome: { outcome: "cancelled" } });
		while (task.pendingQueue.length > 0) task.pendingQueue.shift()?.();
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
				{ headers: noRetryHeaders() },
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
			throw noRetry(
				503,
				"Antigravity did not answer the session setup in time; its process was stopped",
				e,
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
			const binding = this.deps.state.binding(key);
			const persisted = binding?.acpId ?? null;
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
						this.rpcError(e, "session/resume", persisted, model) ??
						noRetry(
							409,
							`could not resume Antigravity session ${persisted}; start a new Claude Code conversation (/clear) to continue`,
						)
					);
				}
				// A new-process resume reverts model, thought_level and mode to defaults (agy #1460); the checks below
				// re-apply model, effort and mode from these defaults.
				const persistedLastUserIndex =
					typeof binding?.lastUserIndex === "number"
						? binding.lastUserIndex
						: null;
				s = {
					key,
					acpId: persisted,
					cfg: r.configOptions ?? [],
					availableModels: extractAvailableModels(r),
					clampNotice: null,
					lastUserIndex: persistedLastUserIndex,
					current: null,
					segments: new Map(),
					localCompactedAtIndex:
						typeof binding?.localCompactedAtIndex === "number"
							? binding.localCompactedAtIndex
							: null,
					compactionSig: binding?.compactionSig ?? null,
					humanLog: [],
					turnDigests: [],
					editedFiles: [],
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
					throw (
						this.rpcError(e, "session/new", null, model) ??
						noRetry(
							409,
							`Antigravity could not open a session (agy: ${String(e).slice(0, 200)})`,
						)
					);
				}
				s = {
					key,
					acpId: r.sessionId,
					cfg: r.configOptions ?? [],
					availableModels: extractAvailableModels(r),
					clampNotice: null,
					lastUserIndex: -1,
					current: null,
					segments: new Map(),
					localCompactedAtIndex: null,
					compactionSig: binding?.compactionSig ?? null,
					humanLog: [],
					turnDigests: [],
					editedFiles: [],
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
					lastUserIndex: -1,
					...(binding?.compactionSig
						? { compactionSig: binding.compactionSig }
						: {}),
				});
			}
			this.sessions.set(key, s);
			this.byAcp.set(s.acpId, s);
		}
		const m = offered(s.cfg, "model");
		if (!m.values.includes(model))
			throw refusal(
				`model ${model} is not offered by Antigravity (offered: ${m.values.join(", ")})`,
			);
		if (m.current !== model) {
			await this.setConfig(a, s, "model", model);
			this.log("config", { acpSession: s.acpId, model });
		}
		s.clampNotice = null;
		if (effort) {
			const t = offeredEffortsForModel(s, model);
			const chosen = clampEffort(effort, t.values);
			if (!chosen)
				throw refusal(
					`effort ${effort} is not offered by Antigravity (offered: ${t.values.join(", ")})`,
				);
			if (chosen.value === null) {
				s.clampNotice = `› Effort ignored: ${model} offers no thought levels (requested ${effort})\n`;
				this.log("effort-clamped", {
					acpSession: s.acpId,
					model,
					requested: effort,
					applied: null,
					offered: t.values,
				});
			} else {
				if (chosen.clamped) {
					s.clampNotice = `› Effort clamped: ${effort} -> ${chosen.value} (${model} offers ${t.values.join(", ")})\n`;
					this.log("effort-clamped", {
						acpSession: s.acpId,
						model,
						requested: effort,
						applied: chosen.value,
						offered: t.values,
					});
				}
				if (t.current !== chosen.value) {
					await this.setConfig(a, s, "thought_level", chosen.value);
					this.log("config", {
						acpSession: s.acpId,
						thought_level: chosen.value,
					});
				}
			}
		}
		if (cfg.mode) {
			const md = offered(s.cfg, "mode");
			if (!md.values.includes(cfg.mode))
				throw refusal(
					`mode ${cfg.mode} is not offered (offered: ${md.values.join(", ")})`,
				);
			if (md.current !== cfg.mode) {
				await this.setConfig(a, s, "mode", cfg.mode);
				this.log("config", {
					acpSession: s.acpId,
					mode: cfg.mode,
					after: offered(s.cfg, "mode").current,
				});
			}
		}
		return s;
	}

	// A value agy lists can still be refused (-32602 "Unknown config option"). Unanswered, the raw error became a 500 that
	// Claude Code retried ten times, each retry asking agy again.
	private async setConfig(
		a: AgentProcess,
		s: Sess,
		configId: string,
		value: string,
	) {
		let r: Parameters<typeof applyConfig>[1];
		try {
			r = await a.conn.agent.request("session/set_config_option", {
				sessionId: s.acpId,
				configId,
				value,
			});
		} catch (e) {
			this.log("config-failed", {
				acpSession: s.acpId,
				configId,
				value,
				code: acpCode(e),
				error: String(e).slice(0, 200),
			});
			throw (
				this.rpcError(e, `${configId}=${value}`, s.acpId, null) ??
				noRetry(
					409,
					`Antigravity rejected ${configId}=${value} (agy: ${String(e).slice(0, 200)})`,
				)
			);
		}
		applyConfig(s, r, configId, value);
	}

	/** Whether this conversation's turn is waiting on a permission answer: its next message continues that turn. */
	awaitingAnswer(key: string): boolean {
		return Boolean(this.sessions.get(key)?.current?.pending);
	}

	/** What a compaction summary can say about this conversation without asking Antigravity. */
	compactionInfo(key: string): {
		acpId: string;
		turns: string[];
		digests: Array<{ asked: string; reply: string }>;
		editedFiles: string[];
		lastUserIndex: number | null;
	} {
		const sess = this.sessions.get(key);
		const binding = this.deps.state.binding(key);
		const lastUserIndex =
			sess !== undefined
				? sess.lastUserIndex
				: typeof binding?.lastUserIndex === "number"
					? binding.lastUserIndex
					: null;
		if (sess && lastUserIndex !== null && lastUserIndex >= 0) {
			sess.localCompactedAtIndex = lastUserIndex;
		}
		return {
			acpId: sess?.acpId ?? binding?.acpId ?? "(none yet)",
			turns: sess?.humanLog ?? [],
			digests: sess?.turnDigests ?? [],
			editedFiles: sess?.editedFiles ?? [],
			lastUserIndex,
		};
	}

	async turn(a: TurnArgs): Promise<Response> {
		const { state, cfg } = this.deps;
		const {
			key,
			model,
			effort,
			idx,
			fp,
			parts,
			images,
			mergedToolResults,
			prevAssistant,
			messages,
			transcriptPath,
		} = a;
		this.lastUsed = Date.now();
		let sess = this.sessions.get(key);
		let justResetAfterCompaction = false;
		let compactionResetReason:
			| "remote-compaction"
			| "manual-compaction"
			| null = null;
		let detachedForRemoteCompaction: Sess | undefined;
		const persistedBinding = state.binding(key);
		const priorLastIdx =
			sess !== undefined
				? sess.lastUserIndex
				: typeof persistedBinding?.lastUserIndex === "number"
					? persistedBinding.lastUserIndex
					: null;
		const localCompactedAtIndex =
			sess !== undefined
				? sess.localCompactedAtIndex
				: typeof persistedBinding?.localCompactedAtIndex === "number"
					? persistedBinding.localCompactedAtIndex
					: null;
		const contText = Array.isArray(messages)
			? compactionContinuationText(messages)
			: null;
		const contSig = contText ? sha(contText).slice(0, 16) : null;
		const priorCompactionSig =
			sess !== undefined
				? sess.compactionSig
				: (persistedBinding?.compactionSig ?? null);
		const priorAcpId = sess?.acpId ?? persistedBinding?.acpId ?? null;
		const isOwnLocalStub =
			contText !== null &&
			priorAcpId !== null &&
			contText.includes(`Antigravity session: ${priorAcpId}`) &&
			contText.includes("Its context is unchanged by this compaction");
		const hasNewCompaction = contSig !== null && contSig !== priorCompactionSig;

		if (priorLastIdx !== null && priorLastIdx >= 0 && hasNewCompaction) {
			const origin = inspectCompactionOrigin(transcriptPath);
			const keepWarm =
				origin === "local-auto-idle" ||
				(origin !== "remote" &&
					(isOwnLocalStub ||
						(origin === "unknown" && localCompactedAtIndex === priorLastIdx)));
			if (keepWarm) {
				this.log("history-reset-after-compaction", {
					sessionKey: key.slice(0, 8),
					from: priorLastIdx,
					to: idx,
					origin,
				});
				justResetAfterCompaction = true;
				if (sess) {
					sess.localCompactedAtIndex = null;
					sess.lastUserIndex = -1;
					sess.compactionSig = contSig;
				}
				state.setLastUserIndex(key, -1, contSig);
				state.forgetDelivered(keyHash(key));
				state.journal({ kh: keyHash(key), state: "history-reset" });
			} else {
				const isManual = origin === "local-manual";
				compactionResetReason = isManual
					? "manual-compaction"
					: "remote-compaction";
				this.log(
					isManual ? "manual-compaction-reset" : "remote-compaction-detected",
					{
						sessionKey: key.slice(0, 8),
						from: priorLastIdx,
						to: idx,
						origin,
					},
				);
				if (sess) {
					detachedForRemoteCompaction = sess;
					this.sessions.delete(key);
					this.byAcp.delete(sess.acpId);
					sess = undefined;
				}
				state.setBinding(key, {
					workspace: this.workspace,
					acpId: null,
					lastUserIndex: -1,
					compactionSig: contSig,
				});
				state.forgetDelivered(keyHash(key));
				state.journal({ kh: keyHash(key), state: "history-reset" });
			}
		} else if (
			priorLastIdx !== null &&
			priorLastIdx >= 0 &&
			idx < priorLastIdx
		) {
			return refusalResponse(
				"conversation history moved backwards without a compaction (rewind or edit); not supported on this route",
			);
		}
		// Send only the blocks Antigravity has not received (a failed earlier turn's text arrives merged into this one).
		const kh = keyHash(key);
		const fresh = state.undelivered(kh, idx, parts);
		const imageTokens = images.map(
			(img) => `image:${img.mimeType}:${sha(img.data)}`,
		);
		const freshImageTokens = state.undelivered(kh, idx, imageTokens);
		const freshImages: PromptImage[] = [];
		const wantCounts = new Map<string, number>();
		for (const tok of freshImageTokens)
			wantCounts.set(tok, (wantCounts.get(tok) ?? 0) + 1);
		for (let i = 0; i < images.length; i++) {
			const tok = imageTokens[i];
			const n = wantCounts.get(tok) ?? 0;
			if (n > 0) {
				wantCounts.set(tok, n - 1);
				freshImages.push(images[i]);
			}
		}
		if (fresh.length === 0 && freshImages.length === 0)
			return refusalResponse(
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
		const freshHashes = [...fresh.map(sha), ...freshImageTokens.map(sha)];
		// A pending permission request: this message either answers it or cancels it.
		const cur = (sess ?? detachedForRemoteCompaction)?.current;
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
				const nextCompactionSig = contSig ?? sess.compactionSig;
				sess.lastUserIndex = idx;
				sess.localCompactedAtIndex = null;
				sess.compactionSig = nextCompactionSig;
				state.setLastUserIndex(key, idx, nextCompactionSig);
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
					text: `› answered permission request #${p.askId}: ${asWritten(choice.name)}\n`,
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
			return refusalResponse(
				"the previous Antigravity turn did not stop after cancellation and its process did not exit; not starting another",
			);
		// A new prompt for a suspended account or a model on hold stops here, before agy starts or opens a session. A
		// permission answer returned above: it continues a turn agy already has.
		const held = refusalFor(state, model);
		if (held) {
			this.log("refused-held", { sessionKey: key.slice(0, 8), model });
			throw held;
		}
		// Busy from the open until the task is claimed below (no await in between); a failed open wakes the queue.
		this.opening += 1;
		try {
			sess = await this.ensureSession(key, model, effort);
		} catch (e) {
			this.opening -= 1;
			this.deps.onChange();
			throw e;
		}
		// The session open can wait on another turn; that turn may have hit the quota meanwhile.
		const refused = refusalFor(state, model);
		if (refused) {
			this.opening -= 1;
			this.deps.onChange();
			throw refused;
		}
		if (freshImages.length > 0 && !this.supportsImage) {
			this.opening -= 1;
			this.deps.onChange();
			throw refusal(
				"Antigravity did not advertise image prompt support (promptCapabilities.image)",
			);
		}
		const agent = this.agent;
		if (!agent) {
			this.opening -= 1;
			this.deps.onChange();
			throw noRetry(503, "Antigravity process is not running");
		}
		// Compute optional one-time TMPDIR handoff digest for mid-conversation switches (session/new with idx > 0)
		// or switch-away-and-back gaps (idx > lastUserIndex + 2, or unanswered tool_result blocks from another model
		// merged into the newest user turn). Never uses systemPrompt.append.
		let handoffPointer: string | null = null;
		let handoffNotice: string | null = null;
		let handoffLog: Record<string, unknown> | null = null;
		const hasMergedTools =
			Array.isArray(mergedToolResults) && mergedToolResults.length > 0;
		if (!justResetAfterCompaction && Array.isArray(messages) && idx > 0) {
			let reason: HandoffReason | null = null;
			let unseenStart = 0;
			if (compactionResetReason) {
				reason = compactionResetReason;
				unseenStart = 0;
			} else if (sess.lastUserIndex !== null && sess.lastUserIndex < 0) {
				reason = "mid-chat";
				unseenStart = 0;
			} else if (
				sess.lastUserIndex !== null &&
				sess.lastUserIndex >= 0 &&
				(idx > sess.lastUserIndex + 2 || hasMergedTools)
			) {
				reason = "return-gap";
				unseenStart =
					messages[sess.lastUserIndex + 1]?.role === "assistant"
						? sess.lastUserIndex + 2
						: sess.lastUserIndex + 1;
			} else if (hasMergedTools) {
				reason = "return-gap";
				unseenStart =
					idx > 0 && messages[idx - 1]?.role === "assistant" ? idx - 1 : idx;
			}
			if (reason && (unseenStart < idx || hasMergedTools)) {
				const unseen = [
					...(unseenStart < idx ? messages.slice(unseenStart, idx) : []),
					...(hasMergedTools
						? [{ role: "user", content: mergedToolResults }]
						: []),
				];
				const digest =
					reason === "return-gap" && !hasSubstantiveUserTurn(unseen)
						? null
						: buildHandoffDigest(unseen, {
								reason,
								maxChars: cfg.handoffMaxChars,
							});
				if (digest) {
					const tmpDir = this.privateTmpDir();
					mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
					const prefix = `handoff-${kh}-`;
					try {
						for (const name of readdirSync(tmpDir)) {
							if (name.startsWith(prefix) && name.endsWith(".md")) {
								try {
									unlinkSync(join(tmpDir, name));
								} catch {}
							}
						}
					} catch {}
					const handoffPath = join(tmpDir, `${prefix}${idx}.md`);
					writeFileSync(handoffPath, digest.markdown, { mode: 0o600 });
					handoffPointer = handoffPointerLine(handoffPath);
					const reasonLabel =
						reason === "mid-chat"
							? "mid-conversation switch"
							: reason === "remote-compaction"
								? "compacted on another model"
								: reason === "manual-compaction"
									? "manual /compact"
									: "turns since last Antigravity reply";
					const omitNote =
						digest.omittedMessages > 0
							? `, ${digest.omittedMessages} earlier omitted`
							: "";
					handoffNotice = `› Context handoff (${reasonLabel}): ${digest.includedMessages} message(s)${omitNote} saved for Antigravity\n`;
					handoffLog = {
						acpSession: sess.acpId,
						sessionKey: key.slice(0, 8),
						reason,
						handoffMessages: digest.includedMessages,
						handoffChars: digest.chars,
						handoffOmitted: digest.omittedMessages,
					};
				}
			}
		}
		let markDone = () => {};
		const done = new Promise<void>((r) => {
			markDone = r;
		});
		const now = Date.now();
		const task: Task = {
			id: fp.slice(0, 12),
			sess,
			events: [],
			state: "dispatched",
			waiters: new Set(),
			pending: null,
			pendingQueue: [],
			cancelling: false,
			toolTitles: new Map(),
			toolStatus: new Map(),
			tools: new Map(),
			reads: [],
			running: new Map(),
			inProgress: new Map(),
			refused: new Set(),
			thoughtChars: 0,
			tail: "",
			replyHead: "",
			askedPreview: sendText.replace(/\s+/g, " ").trim().slice(0, 200),
			lastChunk: "",
			lastActivity: now,
			lastVisibleAt: now,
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
		const nextCompactionSig = contSig ?? sess.compactionSig;
		sess.lastUserIndex = idx;
		sess.localCompactedAtIndex = null;
		sess.compactionSig = nextCompactionSig;
		state.setLastUserIndex(key, idx, nextCompactionSig);
		sess.humanLog = [...sess.humanLog, sendText.slice(0, 200)].slice(-20);
		if (sess.clampNotice) {
			push(task, { k: "progress", text: sess.clampNotice });
			sess.clampNotice = null;
		}
		if (handoffNotice) {
			push(task, { k: "progress", text: handoffNotice });
		}
		if (handoffLog) {
			this.log("context-handoff", handoffLog);
		}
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
		task.state = "running";
		const acpSession = sess.acpId;
		const escapedText = sendText ? escapeCommands(sendText) : "";
		const promptText =
			handoffPointer && escapedText
				? `${handoffPointer}\n\n${escapedText}`
				: (handoffPointer ?? escapedText);
		const promptBlocks: acp.ContentBlock[] = [
			...freshImages.map((img) => ({
				type: "image" as const,
				data: img.data,
				mimeType: img.mimeType,
			})),
			...(promptText ? [{ type: "text" as const, text: promptText }] : []),
		];
		agent.conn.agent
			.request("session/prompt", {
				sessionId: acpSession,
				prompt: promptBlocks,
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
							? failure(
									task.refusedTool
										? `Antigravity turn stopped: ${task.refusedTool} is refused on this route`
										: `Antigravity turn cancelled by the adapter: ${task.cancelFault}`,
								)
							: { k: "end", stop: "cancelled" },
					);
				else if (r.stopReason === "refusal")
					this.finish(
						task,
						"failed",
						failure("Antigravity refused the request"),
					);
				else {
					// A turn fails only when its last chunk is one of agy's own failure notices, not a ⚠ line the model
					// wrote to close its reply; a suspension notice is handled in finish. In-stream errors are api_error:
					// the Router benches the account on rate_limit_error and overloaded_error, and Claude Code rendered an
					// authentication error as "Please run /login".
					const notice = agyNotice(task.lastChunk);
					const fault = notice ? classifyNotice(notice) : null;
					if (!notice) {
						// agy's format string writes a notice as a chunk of its own. Log a turn the old last-line rule would
						// have failed, so a live notice that shares a chunk with other text shows up.
						const tailLine = finalNotice(task.tail);
						const tailFault = tailLine ? classifyNotice(tailLine) : null;
						if (tailFault && tailFault.kind !== "suspended")
							this.log("notice-not-own-chunk", {
								acpSession,
								kind: tailFault.kind,
								line: tailFault.detail.slice(0, 200),
							});
					}
					if (fault && fault.kind !== "suspended") {
						this.log("agent-error-text", {
							acpSession,
							kind: fault.kind,
							line: fault.detail.slice(0, 200),
						});
						this.finish(
							task,
							"failed",
							failure(this.noticeMessage(fault, model)),
						);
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
					this.finish(
						task,
						"interrupted-unknown",
						failure(
							task.killRequested
								? "Antigravity ignored cancellation and its process was stopped; this turn's outcome is unknown"
								: "the Antigravity process exited during the turn; outcome unknown",
						),
					);
					return;
				}
				const mapped = this.rpcError(e, "session/prompt", acpSession, model);
				this.finish(
					task,
					"failed",
					failure(
						mapped?.message ??
							`Antigravity prompt failed: ${String(e).slice(0, 300)}`,
						mapped?.status ?? 409,
					),
				);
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
		const pingMs = this.deps.cfg.keepalivePingMs;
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
					this.log("stream-error", { error: String(e) });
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

export const fingerprint = (
	key: string,
	idx: number,
	human: string,
	images: readonly PromptImage[] = [],
) => {
	const h = createHash("sha256").update(`${key}\u0000${idx}\u0000${human}`);
	for (const img of images)
		h.update(`\u0000img:${img.mimeType}:${sha(img.data)}`);
	return h.digest("hex");
};
