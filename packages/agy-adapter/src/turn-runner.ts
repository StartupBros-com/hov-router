import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import type * as acp from "@agentclientprotocol/sdk";
import {
	agyNotice,
	classifyNotice,
	classifyRpcError,
	type Fault,
	finalNotice,
	isLinkOnly,
	quotaMessage,
	refusal,
	refusalFor,
	refusalResponse,
	SUSPENDED_MESSAGE,
} from "./agy-errors";
import type { HttpError } from "./errors";
import { guardProblem, protectedPaths } from "./guard-check";
import {
	filterUndelivered,
	planTurnHistory,
	prepareHandoff,
	type TurnHistoryPlan,
	type TurnHistoryPlanInput,
} from "./history-sync";
import {
	acpCode,
	type Ev,
	type Frame,
	failure,
	flushReads,
	type HostDeps,
	MAX_AUTO_RESUMES,
	noRetry,
	push,
	type ResponseCtx,
	type Segment,
	type Sess,
	SIGN_IN_HINT,
	type State,
	sleep,
	type Task,
	type TurnArgs,
	terminal,
	truncateWordBoundary,
	turnUsage,
} from "./host-types";
import {
	allows,
	decide,
	denyToolIn,
	describeAsk,
	frameToolNames,
	pick,
	rememberTool,
	shownOptions,
} from "./permissions";
import type { ProcessSupervisor } from "./process-supervisor";
import type { SessionManager } from "./session-manager";
import { escapeCommands } from "./slash";
import { streamSegment as streamSseSegment } from "./sse-streamer";
import { keyHash } from "./state";
import {
	asWritten,
	finishedToolText,
	runningToolText,
	toolFileName,
} from "./tool-lines";
import { waitForBoundaryAfter } from "./workspace";

/**
 * How long a request whose transcript still ends in an older manual boundary waits for its own compaction's boundary.
 * In production the missing boundaries were stamped 37-64 ms before the adapter logged its reset; when they reached
 * the disk is not known, and the compaction-boundary-wait log line's waitedMs measures it.
 */
export const COMPACTION_BOUNDARY_WAIT_MS = 1_500;

/**
 * Executes turns over ACP: `session/prompt` dispatch, ACP update reducer,
 * tool status & read batching, FIFO permission broker, fault/quota/ban handling,
 * and delegation to `sse-streamer.ts`.
 */
export class TurnRunner {
	constructor(
		readonly workspace: string,
		private readonly deps: HostDeps,
		private readonly supervisor: ProcessSupervisor,
		private readonly sessions: SessionManager,
	) {}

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
	rpcError(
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

	async onPermission(
		req: acp.RequestPermissionRequest,
		signal: AbortSignal,
	): Promise<acp.RequestPermissionResponse> {
		const cfg = this.deps.cfg;
		const sess = this.sessions.getByAcp(req.sessionId);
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
		// --trust-hooks rests on agy's hooks having judged the call. They fail open, so once they are no longer in
		// place the request is judged by the policy instead.
		let trustHooks = cfg.trustHooks;
		if (trustHooks) {
			const problem = guardProblem(cfg.hooksFile);
			if (problem) {
				trustHooks = false;
				this.log("trust-hooks-suspended", { why: problem.slice(0, 300) });
			}
		}
		const { decision, why } = decide(
			req.toolCall,
			seen,
			this.workspace,
			cfg.policy,
			cfg.denyTools,
			trustHooks,
			[this.supervisor.privateTmpDir()],
			{
				home: process.env.HOME ?? homedir(),
				protect: protectedPaths(cfg.hooksFile, cfg.stateDir),
			},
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

	onUpdate(n: acp.SessionNotification) {
		const sess = this.sessions.getByAcp(n.sessionId);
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
			// Distinguish benign post-end_turn tool_call_update frames from real orphan agent_message_chunk output.
			if (u.sessionUpdate === "tool_call_update") {
				this.log("late-tool-update", {
					session: n.sessionId,
					toolCallId: u.toolCallId,
					status: u.status,
				});
				return;
			}
			if (u.sessionUpdate === "agent_message_chunk") {
				if (sess) sess.orphanChunks += 1;
				this.log("orphan-agent-chunk", {
					session: n.sessionId,
					kind: u.sessionUpdate,
				});
				return;
			}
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
				// A link-only chunk after the notice (its appeal link) leaves the notice as the last chunk.
				const linkOnly = isLinkOnly(text);
				if (text.trim() !== "" && !linkOnly) task.lastChunk = text;
				if (task.replyHead.length < 600 && !agyNotice(text) && !linkOnly) {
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

	finish(task: Task, state: State, ev: Ev) {
		if (terminal(task)) return;
		let endState = state;
		let endEv = ev;
		// Only agy's own notice latches: a chunk of its own, as the completion path reads it. A closing line the model
		// writes arrives with the rest of its text, so it does not suspend every other conversation.
		const own = agyNotice(task.lastChunk);
		// A model that streams a lone warning line after its own text is not agy: nothing the model said came before it.
		const notice =
			own && own === finalNotice(task.tail) && task.replyHead === ""
				? own
				: null;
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
		if (task.yielded?.grace) {
			clearTimeout(task.yielded.grace);
			task.yielded.grace = null;
		}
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
		this.supervisor.lastUsed = Date.now();
		this.deps.onChange();
	}

	failAllActiveOnAgentExit() {
		for (const s of this.sessions.sessions.values()) {
			if (s.current && !terminal(s.current)) {
				this.finish(
					s.current,
					"interrupted-unknown",
					failure(
						"the Antigravity process exited during the turn; outcome unknown",
					),
				);
			}
		}
		this.sessions.clearAll();
	}

	async cancelTask(task: Task, why: string, fault = true) {
		if (terminal(task)) return;
		task.cancelling = true;
		if (fault && !task.cancelFault) task.cancelFault = why;
		if (task.yielded?.grace) {
			clearTimeout(task.yielded.grace);
			task.yielded.grace = null;
		}
		this.log("cancel", { acpSession: task.sess.acpId, why });
		if (task.pending)
			task.pending.resolve({ outcome: { outcome: "cancelled" } });
		while (task.pendingQueue.length > 0) task.pendingQueue.shift()?.();
		try {
			await this.supervisor.currentAgent?.conn.agent.notify("session/cancel", {
				sessionId: task.sess.acpId,
			});
		} catch (e) {
			this.log("cancel-notify-failed", { error: String(e) });
		}
	}

	streamSegment(
		seg: Segment,
		model: string,
		ctx: ResponseCtx,
		opts: { resumed?: boolean } = {},
	): Response {
		return streamSseSegment(
			seg,
			model,
			{
				cfg: this.deps.cfg,
				log: (ev, data) => this.log(ev, data),
				cancelTask: (t, why, fault) => this.cancelTask(t, why, fault),
			},
			ctx,
			opts,
		);
	}

	/** After an automatic compaction the Antigravity session stays as it is; only the index bookkeeping restarts. */
	private keepWarm(
		key: string,
		sess: Sess | undefined,
		plan: TurnHistoryPlan & { action: "keep-warm-compaction" },
		from: number | null,
		to: number,
	) {
		const { state } = this.deps;
		this.log("history-reset-after-compaction", {
			sessionKey: key.slice(0, 8),
			from,
			to,
			origin: plan.origin,
		});
		if (sess) {
			sess.localCompactedAtIndex = null;
			sess.lastUserIndex = -1;
			sess.compactionSig = plan.contSig;
		}
		state.setLastUserIndex(key, -1, plan.contSig);
		state.forgetDelivered(keyHash(key));
		state.journal({ kh: keyHash(key), state: "history-reset" });
	}

	/**
	 * Attach a request to the turn its conversation left running when a response yielded (sse-streamer): Claude Code's
	 * own continuation (no human text), or a typed "continue" (human). Nothing is sent to Antigravity; the new response
	 * streams the events the last one did not deliver, including the end of a turn that finished meanwhile. Returns
	 * null when there is no yielded turn, or when a typed message follows a manual or remote compaction (the normal
	 * path then stops the yielded turn and resets).
	 */
	async attachYielded(a: {
		key: string;
		fp: string;
		idx: number;
		model: string;
		human: boolean;
		// biome-ignore lint/suspicious/noExplicitAny: Anthropic messages array is untyped JSON.
		messages?: any[];
		transcriptPath?: string | null;
		ctx: ResponseCtx;
	}): Promise<Response | null> {
		const { state } = this.deps;
		const sess = this.sessions.get(a.key);
		const task = sess?.current;
		const y = task?.yielded;
		if (!sess || !task || !y) return null;
		const plan = await this.planHistory(a.key, {
			idx: a.idx,
			priorLastIdx: sess.lastUserIndex,
			localCompactedAtIndex: sess.localCompactedAtIndex,
			priorCompactionSig: sess.compactionSig,
			priorAcpId: sess.acpId,
			messages: a.messages,
			transcriptPath: a.transcriptPath,
			continuation: !a.human,
			lastActivityMs: state.lastActivityMs(keyHash(a.key)),
		});
		if (plan.action !== "normal" && plan.action !== "keep-warm-compaction")
			return null;
		// The wait for a compaction boundary can outlast the yield (the turn ended or was cancelled meanwhile).
		if (
			this.sessions.get(a.key) !== sess ||
			sess.current !== task ||
			task.yielded !== y
		)
			return null;
		if (plan.action === "keep-warm-compaction")
			this.keepWarm(a.key, sess, plan, sess.lastUserIndex, a.idx);
		if (y.grace) clearTimeout(y.grace);
		task.yielded = null;
		this.supervisor.lastUsed = Date.now();
		if (a.human) task.yieldsSinceHuman = 0;
		const seg: Segment = {
			fp: a.fp,
			task,
			start: y.deliveredTo,
			open: 0,
			graceTimer: null,
		};
		sess.segments.set(a.fp, seg);
		const nextCompactionSig = plan.contSig ?? sess.compactionSig;
		sess.lastUserIndex = a.idx;
		sess.localCompactedAtIndex = null;
		sess.compactionSig = nextCompactionSig;
		state.setLastUserIndex(a.key, a.idx, nextCompactionSig);
		state.journal({
			fp: a.fp,
			sessionKey: a.key.slice(0, 8),
			kh: keyHash(a.key),
			idx: a.idx,
			acpSession: sess.acpId,
			state: "resume",
			human: a.human,
		});
		this.log("turn-resume", {
			fp: a.fp.slice(0, 12),
			task: task.id,
			human: a.human,
			from: y.deliveredTo,
			events: task.events.length,
			taskState: task.state,
			gapMs: Date.now() - y.at,
			depth: task.yieldsSinceHuman,
		});
		return this.streamSegment(seg, a.model, a.ctx, { resumed: true });
	}

	/**
	 * planTurnHistory, waiting first for this compaction's own boundary when the transcript still ends in a manual
	 * boundary older than the conversation's last turn (await-compaction-boundary).
	 */
	private async planHistory(
		key: string,
		input: TurnHistoryPlanInput,
	): Promise<TurnHistoryPlan> {
		const plan = planTurnHistory(input);
		if (plan.action !== "await-compaction-boundary") return plan;
		const after = input.lastActivityMs ?? 0;
		const { inspection, waitedMs } = await waitForBoundaryAfter(
			input.transcriptPath,
			after,
			COMPACTION_BOUNDARY_WAIT_MS,
		);
		this.log("compaction-boundary-wait", {
			sessionKey: key.slice(0, 8),
			waitedMs,
			found: inspection.boundaryMs !== null && inspection.boundaryMs > after,
			origin: inspection.origin,
		});
		return planTurnHistory({ ...input, inspection });
	}

	async runTurn(a: TurnArgs): Promise<Response> {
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
			ctx,
			resume,
		} = a;
		this.supervisor.lastUsed = Date.now();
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
		const priorCompactionSig =
			sess !== undefined
				? sess.compactionSig
				: (persistedBinding?.compactionSig ?? null);
		const priorAcpId = sess?.acpId ?? persistedBinding?.acpId ?? null;

		const plan = await this.planHistory(key, {
			idx,
			priorLastIdx,
			localCompactedAtIndex,
			priorCompactionSig,
			priorAcpId,
			messages,
			transcriptPath,
			lastActivityMs: state.lastActivityMs(keyHash(key)),
		});
		const contSig = plan.contSig;

		if (plan.action === "refuse-rewind") {
			return refusalResponse(
				"conversation history moved backwards without a compaction (rewind or edit); not supported on this route",
			);
		}
		if (plan.action === "keep-warm-compaction") {
			justResetAfterCompaction = true;
			this.keepWarm(key, sess, plan, priorLastIdx, idx);
		} else if (
			plan.action === "reset-manual-compaction" ||
			plan.action === "reset-remote-compaction"
		) {
			const isManual = plan.action === "reset-manual-compaction";
			compactionResetReason = isManual
				? "manual-compaction"
				: "remote-compaction";
			this.log(
				isManual ? "manual-compaction-reset" : "remote-compaction-detected",
				{
					sessionKey: key.slice(0, 8),
					from: priorLastIdx,
					to: idx,
					origin: plan.origin,
				},
			);
			if (sess) {
				detachedForRemoteCompaction = this.sessions.detach(key);
				sess = undefined;
			}
			state.setBinding(key, {
				workspace: this.workspace,
				acpId: null,
				lastUserIndex: -1,
				compactionSig: plan.contSig,
			});
			state.forgetDelivered(keyHash(key));
			state.journal({ kh: keyHash(key), state: "history-reset" });
		}

		// Send only the blocks Antigravity has not received (a failed earlier turn's text arrives merged into this one).
		const kh = keyHash(key);
		const { fresh, freshImages, freshHashes } = filterUndelivered(
			state,
			kh,
			idx,
			parts,
			images,
		);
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

		// A pending permission request: this message either answers it or cancels it.
		const cur = (sess ?? detachedForRemoteCompaction)?.current;
		// Claude Code continuing on its own never stops a turn: a yielded turn it continues was attached before this
		// point, so a turn still running here belongs to another response (a duplicate continuation).
		if (resume && cur && !terminal(cur))
			return refusalResponse(
				"Antigravity is still working on this conversation's turn and no response of it is waiting to be continued; not starting another",
			);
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
				return this.streamSegment(seg, model, ctx);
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
			await this.supervisor.stopStuckAgent(
				cur,
				"a new message arrived and the previous turn ignored cancellation",
			);
		if (cur && !terminal(cur))
			return refusalResponse(
				"the previous Antigravity turn did not stop after cancellation and its process did not exit; not starting another",
			);

		// A new prompt for a suspended account or a model on hold stops here, before agy starts or opens a session.
		const held = refusalFor(state, model);
		if (held) {
			this.log("refused-held", { sessionKey: key.slice(0, 8), model });
			throw held;
		}

		// Busy from the open until the task is claimed below (no await in between); a failed open wakes the queue.
		this.supervisor.opening += 1;
		try {
			sess = await this.sessions.ensureSession(key, model, effort);
		} catch (e) {
			this.supervisor.opening -= 1;
			this.deps.onChange();
			throw e;
		}
		// The wait for a process and the session open can outlast the start of a stop, or a turn that hit the quota.
		// Nothing is recorded for this message yet, so the restarted adapter takes it as new.
		const refused = this.deps.drainRefusal(key) ?? refusalFor(state, model);
		if (refused) {
			this.supervisor.opening -= 1;
			this.deps.onChange();
			throw refused;
		}
		if (freshImages.length > 0 && !this.supervisor.supportsImage) {
			this.supervisor.opening -= 1;
			this.deps.onChange();
			throw refusal(
				"Antigravity did not advertise image prompt support (promptCapabilities.image)",
			);
		}
		const agent = this.supervisor.currentAgent;
		if (!agent) {
			this.supervisor.opening -= 1;
			this.deps.onChange();
			throw noRetry(503, "Antigravity process is not running");
		}

		const recoveredFromLostSession = sess.recoveredFromLostSession;
		sess.recoveredFromLostSession = false;
		const handoff = prepareHandoff({
			tmpDir: this.supervisor.privateTmpDir(),
			kh,
			key,
			acpId: sess.acpId,
			idx,
			sessLastUserIndex: sess.lastUserIndex,
			justResetAfterCompaction,
			compactionResetReason,
			recoveredFromLostSession,
			messages,
			mergedToolResults,
			handoffMaxChars: cfg.handoffMaxChars,
		});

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
			yielded: null,
			// Claude Code's own count is unknown when it is the one asking: yield only with end_turn.
			yieldsSinceHuman: resume ? MAX_AUTO_RESUMES : 0,
			done,
			markDone,
		};
		sess.current = task;
		this.supervisor.opening -= 1;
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
		if (handoff.notice) {
			push(task, { k: "progress", text: handoff.notice });
		}
		if (handoff.log) {
			this.log("context-handoff", handoff.log);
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
			handoff.pointer && escapedText
				? `${handoff.pointer}\n\n${escapedText}`
				: (handoff.pointer ?? escapedText);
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
					const notice = agyNotice(task.lastChunk);
					const fault = notice ? classifyNotice(notice) : null;
					if (!notice) {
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
		return this.streamSegment(seg, model, ctx);
	}
}
