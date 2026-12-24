import { createHash } from "node:crypto";
import type * as acp from "@agentclientprotocol/sdk";
import type { Trace } from "./acp-process";
import { noRetryHeaders } from "./agy-errors";
import type { AdapterConfig } from "./config";
import { HttpError } from "./errors";
import type { OpenLock } from "./open-lock";
import type { ToolSeen } from "./permissions";
import type { PromptImage, ResumeKind } from "./request";
import { type AdapterState, sha } from "./state";

// biome-ignore lint/suspicious/noExplicitAny: ACP update frames are loosely typed.
export type Frame = Record<string, any>;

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

export interface PendingAsk {
	askId: string;
	req: acp.RequestPermissionRequest;
	resolve: (r: acp.RequestPermissionResponse) => void;
	askedAt: number;
	timer: ReturnType<typeof setTimeout>;
}

export interface Task {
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
	/** Set while the turn runs on with no response attached because the adapter ended one early (see Yield). */
	yielded: Yield | null;
	/** Responses ended with max_tokens since the last human message; Claude Code continues MAX_AUTO_RESUMES of them. */
	yieldsSinceHuman: number;
	done: Promise<void>;
	markDone: () => void;
}

/**
 * Claude Code 2.1.346 answers stop_reason max_tokens by sending the conversation back with an "Output token limit hit"
 * reminder, up to 3 times per human message; a 4th shows "API Error: Claude's response exceeded the 128000 output
 * token maximum". The count survives compaction, and the reminder does not, so the adapter keeps its own count.
 */
export const MAX_AUTO_RESUMES = 3;

/**
 * A response that ended before the turn did. The adapter ends one so the Router guard's fixed response cap never cuts
 * it: max_tokens asks Claude Code to continue at once, end_turn (after MAX_AUTO_RESUMES) waits for the human. One that
 * dropped because the Router stopped is router-lost, and waits for the human too. The turn keeps running; the next
 * response that attaches streams from deliveredTo.
 */
export interface Yield {
	/** Index of the first event the ended response did not deliver. */
	deliveredTo: number;
	stop: "max_tokens" | "end_turn" | "router-lost";
	at: number;
	/** When the wait for a continuation ends: a running turn is cancelled, a finished answer is no longer kept. */
	until: number;
	/** Cancels the turn at `until`; cleared when a continuation attaches or the turn ends. */
	grace: ReturnType<typeof setTimeout> | null;
}

/** What a response being streamed knows about its own HTTP request. */
export interface ResponseCtx {
	/** When the adapter accepted the request: the yield clock starts here. */
	acceptedAt: number;
	/** The request's own size in tokens (estimated), reported to Claude Code as input_tokens. */
	requestTokens: number;
	/** The port the Router answered on when the request came in, or 0: a port that never does has no Router behind it. */
	routerPort: Promise<number>;
}

export interface Segment {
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
	/** True once -32002 recovery transparently opened a fresh ACP session and awaits one-time handoff notice. */
	recoveredFromLostSession: boolean;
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
	ctx: ResponseCtx;
	/**
	 * Set when the newest user message carries no human text but is Claude Code continuing on its own (after a
	 * max_tokens stop, or after a compaction); parts then hold a substituted "Continue from where we left off.".
	 */
	resume: ResumeKind | null;
}

export interface HostDeps {
	cfg: AdapterConfig;
	state: AdapterState;
	trace: Trace;
	/** The retryable 409 for a new prompt while a stop is draining, else null. */
	drainRefusal: (key: string) => HttpError | null;
	/** A slot or task changed: the pool re-checks its queue. */
	onChange: () => void;
	/** Shared by the pool's hosts: one agy start or session open at a time. */
	openLock: OpenLock;
}

export const terminal = (t: Task) =>
	t.state === "completed" ||
	t.state === "failed" ||
	t.state === "cancelled" ||
	t.state === "interrupted-unknown";

export class AcpTimeout extends Error {}

/** Reject after ms so a silent agent cannot hold a request or a process slot forever. */
export function withTimeout<T>(
	p: Promise<T>,
	ms: number,
	what: string,
): Promise<T> {
	let t: ReturnType<typeof setTimeout>;
	const timeout = new Promise<never>((_, rej) => {
		t = setTimeout(
			() => rej(new AcpTimeout(`${what} timed out after ${ms} ms`)),
			ms,
		);
	});
	return Promise.race([p, timeout]).finally(() => clearTimeout(t));
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A failed turn: 409 with x-should-retry: false for the resend, or 403 for a suspension. */
export function failure(message: string, status = 409): Ev {
	return {
		k: "error",
		etype: status === 403 ? "permission_error" : "api_error",
		message,
		status,
	};
}

const MAX_READ_NAMES = 6;
export function readsLine(names: string[]): string {
	const shown = names.slice(0, MAX_READ_NAMES).join(", ");
	const more = names.length - MAX_READ_NAMES;
	return `› Read ${shown}${more > 0 ? ` and ${more} more` : ""}\n`;
}

export function wake(task: Task) {
	for (const w of task.waiters) w();
	task.waiters.clear();
}

/** Show the reads that are waiting for their shared line. Every other event shows them first. */
export function flushReads(task: Task) {
	if (!task.reads.length) return;
	task.events.push({ k: "progress", text: readsLine(task.reads) });
	task.lastVisibleAt = Date.now();
	task.reads = [];
	wake(task);
}

export function push(task: Task, ev: Ev) {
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

export function waitForEvent(task: Task, ms: number): Promise<void> {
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
export const acpCode = (e: unknown): number | null =>
	typeof (e as { code?: unknown })?.code === "number"
		? (e as { code: number }).code
		: null;

export const noRetry = (status: number, message: string, cause?: unknown) =>
	new HttpError(
		status,
		status === 403 ? "permission_error" : "api_error",
		message,
		{
			headers: noRetryHeaders(),
			...(cause === undefined ? {} : { cause }),
		},
	);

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
