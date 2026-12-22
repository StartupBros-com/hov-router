import type * as acp from "@agentclientprotocol/sdk";
import type { AgentProcess } from "./acp-process";
import { classifyRpcError, noRetryHeaders, refusal } from "./agy-errors";
import { HttpError } from "./errors";
import {
	AcpTimeout,
	acpCode,
	type Frame,
	type HostDeps,
	noRetry,
	type Segment,
	type Sess,
	withTimeout,
} from "./host-types";
import type { ProcessSupervisor } from "./process-supervisor";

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

/**
 * Owns ACP sessions for one workspace: `session/new`, `session/resume`,
 * `-32002` self-healing recovery (with `--no-recover-lost-session` opt-out),
 * model/effort clamping, and config sync.
 */
export class SessionManager {
	readonly sessions = new Map<string, Sess>();
	readonly byAcp = new Map<string, Sess>();

	constructor(
		readonly workspace: string,
		private readonly deps: HostDeps,
		private readonly supervisor: ProcessSupervisor,
		private readonly mapRpcError: (
			e: unknown,
			what: string,
			acpSession: string | null,
			model: string | null,
		) => HttpError | null,
	) {}

	private log(ev: string, data: Record<string, unknown> = {}) {
		this.deps.state.log(ev, { workspace: this.workspace, ...data });
	}

	get(key: string): Sess | undefined {
		return this.sessions.get(key);
	}

	getByAcp(acpId: string): Sess | undefined {
		return this.byAcp.get(acpId);
	}

	detach(key: string): Sess | undefined {
		const s = this.sessions.get(key);
		if (!s) return undefined;
		this.sessions.delete(key);
		this.byAcp.delete(s.acpId);
		return s;
	}

	clearAll() {
		this.sessions.clear();
		this.byAcp.clear();
	}

	/** The segment a retried request attaches to, if this host already dispatched its fingerprint. */
	segment(key: string, fp: string): Segment | undefined {
		return this.sessions.get(key)?.segments.get(fp);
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

	// A start, session/new or session/resume waits its turn on the pool's OpenLock, which it holds until its own
	// timeouts and any stop of a silent agent are done; a conversation with an open session skips the lock. The wait
	// is bounded by queueWaitMs, like the slot queue.
	async ensureSession(
		key: string,
		model: string,
		effort: string | null,
	): Promise<Sess> {
		// Wait out a stop first: after it the process is gone, and from this check to ensureAgent's start decision
		// nothing awaits, so the lock-free path never starts agy.
		await this.supervisor.waitForStop();
		if (this.supervisor.isReady && this.sessions.has(key))
			return this.prepareSession(key, model, effort);
		const wait = this.deps.cfg.queueWaitMs;
		const release = await this.deps.openLock.acquire(wait);
		if (!release)
			throw (
				this.deps.drainRefusal(key) ??
				new HttpError(
					529,
					"overloaded_error",
					`another Antigravity session was still opening after ${Math.round(wait / 1000)} s; try again later`,
					{ headers: noRetryHeaders() },
				)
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
		const a = await this.supervisor.ensureAgent();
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

	private async openFreshSession(
		a: AgentProcess,
		key: string,
		model: string,
		compactionSig: string | null,
		recoveredFromLostSession: boolean,
	): Promise<Sess> {
		let r: acp.NewSessionResponse;
		try {
			// NEVER pass _meta.antigravity.systemPrompt.append; context handoff rides strictly via private TMPDIR file.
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
				this.mapRpcError(e, "session/new", null, model) ??
				noRetry(
					409,
					`Antigravity could not open a session (agy: ${String(e).slice(0, 200)})`,
				)
			);
		}
		const s: Sess = {
			key,
			acpId: r.sessionId,
			cfg: r.configOptions ?? [],
			availableModels: extractAvailableModels(r),
			clampNotice: null,
			recoveredFromLostSession,
			lastUserIndex: -1,
			current: null,
			segments: new Map(),
			localCompactedAtIndex: null,
			compactionSig,
			humanLog: [],
			turnDigests: [],
			editedFiles: [],
			orphanChunks: 0,
			context: null,
		};
		this.log("acp-session-new", {
			sessionKey: key.slice(0, 8),
			acpSession: r.sessionId,
			...(recoveredFromLostSession ? { recovered: true } : {}),
		});
		this.deps.state.setBinding(key, {
			workspace: this.workspace,
			acpId: r.sessionId,
			lastUserIndex: -1,
			...(compactionSig ? { compactionSig } : {}),
		});
		return s;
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
			// session. On -32002 (session-gone), recover transparently via fresh session/new + private TMPDIR handoff
			// unless --no-recover-lost-session is set.
			const binding = this.deps.state.binding(key);
			const persisted = binding?.acpId ?? null;
			if (persisted) {
				let r: acp.ResumeSessionResponse | null = null;
				let recovered = false;
				try {
					r = await a.conn.agent.request("session/resume", {
						sessionId: persisted,
						cwd: this.workspace,
						mcpServers: [],
					});
				} catch (e) {
					const fault = classifyRpcError(e);
					if (fault?.kind === "session-gone" && cfg.recoverLostSession) {
						this.log("acp-session-recovered", {
							sessionKey: key.slice(0, 8),
							lostAcpSession: persisted,
							code: acpCode(e),
						});
						// Clear stale acpId before opening fresh session/new.
						this.deps.state.setBinding(key, {
							workspace: this.workspace,
							acpId: null,
							lastUserIndex: -1,
							...(binding?.compactionSig
								? { compactionSig: binding.compactionSig }
								: {}),
						});
						recovered = true;
					} else {
						this.log("acp-session-resume-failed", {
							sessionKey: key.slice(0, 8),
							acpSession: persisted,
							code: acpCode(e),
							error: String(e),
						});
						throw (
							this.mapRpcError(e, "session/resume", persisted, model) ??
							noRetry(
								409,
								`could not resume Antigravity session ${persisted}; start a new Claude Code conversation (/clear) to continue`,
							)
						);
					}
				}
				if (recovered) {
					s = await this.openFreshSession(
						a,
						key,
						model,
						binding?.compactionSig ?? null,
						true,
					);
				} else if (r) {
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
						recoveredFromLostSession: false,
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
				}
			} else {
				s = await this.openFreshSession(
					a,
					key,
					model,
					binding?.compactionSig ?? null,
					false,
				);
			}
			if (!s) throw noRetry(503, "Antigravity session setup failed");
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
				this.mapRpcError(e, `${configId}=${value}`, s.acpId, null) ??
				noRetry(
					409,
					`Antigravity rejected ${configId}=${value} (agy: ${String(e).slice(0, 200)})`,
				)
			);
		}
		applyConfig(s, r, configId, value);
	}
}
