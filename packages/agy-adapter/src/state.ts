import { createHash } from "node:crypto";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";

export const sha = (s: string) => createHash("sha256").update(s).digest("hex");
export const keyHash = (key: string) => sha(`session\u0000${key}`).slice(0, 16);

/** A quota hold on one agy model: new turns for it are refused before Antigravity until `until`. */
export interface QuotaHold {
	/** Epoch ms when the hold ends: agy's stated reset, or the adapter's cap if that comes first. */
	until: number;
	/** Epoch ms of the reset agy stated. */
	resetAt: number;
	/** agy's notice, as it said it. */
	notice: string;
	since: string;
}

export interface SessionBinding {
	/** Symlink-resolved project folder the conversation bound to on its first turn. */
	workspace: string;
	/** The Antigravity ACP session id, once one exists. */
	acpId: string | null;
	/** Highest Claude Code messages index already dispatched to Antigravity (-1 before first turn / after compaction). */
	lastUserIndex?: number;
	/**
	 * Hint recording lastUserIndex when a local compaction/precompact prompt was answered.
	 * Consulted only when messages[0] carries a NEW compactionSig and transcript origin is unavailable.
	 */
	localCompactedAtIndex?: number;
	/** Short SHA-256 fingerprint of messages[0]'s compaction continuation text once observed for this ACP session. */
	compactionSig?: string;
}

/**
 * Durable adapter state: the crash journal (a fingerprint sent before a crash is
 * never re-dispatched), the per-message delivered-block counts, the
 * conversation-to-folder bindings with their ACP session ids, the ban latch and the quota holds. The latch and the
 * holds are files read on every check, so removing one takes effect without a restart.
 * The journal never stores prompt text, only hashes.
 */
export class AdapterState {
	readonly priorRuns = new Map<string, string>();
	private readonly delivered = new Map<string, Map<string, number>>();
	private bindings: Record<string, SessionBinding> = {};
	private readonly dir: string;
	private readonly banFile: string;
	private readonly holdFile: string;
	// Set only when writing BANNED failed (disk full, permissions): the latch then holds in memory until a restart.
	private banUnwritten: string | null = null;
	private readonly sessionsFile: string;
	private readonly journalFile: string;
	private readonly logFile: string;

	constructor(dir: string) {
		this.dir = dir;
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		this.banFile = join(dir, "BANNED");
		this.holdFile = join(dir, "quota-hold.json");
		this.sessionsFile = join(dir, "sessions.json");
		this.journalFile = join(dir, "journal.ndjson");
		this.logFile = join(dir, "adapter.ndjson");
		if (existsSync(this.sessionsFile)) {
			try {
				this.bindings = JSON.parse(readFileSync(this.sessionsFile, "utf8"));
			} catch {
				this.bindings = {};
			}
		}
		if (existsSync(this.journalFile)) {
			for (const line of readFileSync(this.journalFile, "utf8").split("\n")) {
				if (!line.trim()) continue;
				// biome-ignore lint/suspicious/noExplicitAny: journal lines are untyped JSON
				let r: Record<string, any>;
				try {
					r = JSON.parse(line);
				} catch {
					continue;
				}
				if (r.fp) this.priorRuns.set(r.fp, r.state);
				if (r.kh && Array.isArray(r.parts))
					this.markDelivered(r.kh, r.idx, r.parts);
				if (r.kh && r.state === "history-reset") this.forgetDelivered(r.kh);
			}
		}
	}

	get stateDir(): string {
		return this.dir;
	}

	log(ev: string, data: Record<string, unknown> = {}) {
		try {
			appendFileSync(
				this.logFile,
				`${JSON.stringify({ t: new Date().toISOString(), ev, ...data })}\n`,
			);
		} catch {}
	}

	journal(rec: Record<string, unknown>) {
		// A fingerprint journaled in this process is as final as one from an earlier process: once its live
		// segment is gone (agent crash, idle stop), nothing may dispatch it again.
		if (typeof rec.fp === "string" && typeof rec.state === "string")
			this.priorRuns.set(rec.fp, rec.state);
		appendFileSync(
			this.journalFile,
			`${JSON.stringify({ t: new Date().toISOString(), ...rec })}\n`,
		);
	}

	get banned(): boolean {
		return this.banUnwritten !== null || existsSync(this.banFile);
	}

	/** Never throws: a latch that fails to reach the disk still refuses every prompt until the adapter restarts. */
	latchBan(why: string) {
		try {
			writeFileSync(this.banFile, `${new Date().toISOString()} ${why}\n`);
		} catch (e) {
			this.banUnwritten = why;
			this.log("ban-latch-unwritten", {
				path: this.banFile,
				error: String(e).slice(0, 200),
			});
		}
	}

	get banFilePath(): string {
		return this.banFile;
	}

	get holdFilePath(): string {
		return this.holdFile;
	}

	private readHolds(): Record<string, QuotaHold> {
		try {
			const v = JSON.parse(readFileSync(this.holdFile, "utf8"));
			return v && typeof v === "object" ? v : {};
		} catch {
			return {};
		}
	}

	/** The hold in force for this agy model, or null. */
	quotaHold(model: string, now = Date.now()): QuotaHold | null {
		const h = this.readHolds()[model];
		return h && typeof h.until === "number" && h.until > now ? h : null;
	}

	holdQuota(model: string, hold: QuotaHold) {
		const now = Date.now();
		const holds = Object.fromEntries(
			Object.entries(this.readHolds()).filter(([, h]) => h?.until > now),
		);
		holds[model] = hold;
		const tmp = `${this.holdFile}.tmp`;
		writeFileSync(tmp, `${JSON.stringify(holds, null, 2)}\n`);
		renameSync(tmp, this.holdFile);
	}

	// Claude Code merges the texts of failed turns into the next user message, so per
	// (session, user-message index) the adapter remembers which text blocks
	// Antigravity already received and sends only the rest. It counts copies, so a
	// user who retypes the exact prompt of a failed turn still gets it sent once more.
	private dk = (kh: string, idx: number) => `${kh}\u0000${idx}`;
	markDelivered(kh: string, idx: number, partHashes: string[]) {
		const k = this.dk(kh, idx);
		const m = this.delivered.get(k) ?? new Map<string, number>();
		for (const h of partHashes) m.set(h, (m.get(h) ?? 0) + 1);
		this.delivered.set(k, m);
	}
	undelivered(kh: string, idx: number, parts: string[]): string[] {
		const left = new Map(this.delivered.get(this.dk(kh, idx)) ?? []);
		const fresh: string[] = [];
		for (const p of parts) {
			const h = sha(p);
			const n = left.get(h) ?? 0;
			if (n > 0) left.set(h, n - 1);
			else fresh.push(p);
		}
		return fresh;
	}
	forgetDelivered(kh: string) {
		for (const k of [...this.delivered.keys()])
			if (k.startsWith(`${kh}\u0000`)) this.delivered.delete(k);
	}

	binding(key: string): SessionBinding | undefined {
		return this.bindings[key];
	}
	setBinding(key: string, b: SessionBinding) {
		this.bindings[key] = b;
		const tmp = `${this.sessionsFile}.tmp`;
		writeFileSync(tmp, JSON.stringify(this.bindings, null, 1), { mode: 0o600 });
		renameSync(tmp, this.sessionsFile);
	}
	setLastUserIndex(key: string, idx: number, compactionSig?: string | null) {
		const cur = this.bindings[key];
		if (!cur) return;
		const nextSig =
			compactionSig === undefined
				? cur.compactionSig
				: (compactionSig ?? undefined);
		if (
			cur.lastUserIndex === idx &&
			cur.localCompactedAtIndex === undefined &&
			cur.compactionSig === nextSig
		)
			return;
		this.setBinding(key, {
			workspace: cur.workspace,
			acpId: cur.acpId,
			lastUserIndex: idx,
			...(nextSig ? { compactionSig: nextSig } : {}),
		});
	}
	setLocalCompactedAtIndex(key: string, atIndex: number | null) {
		const cur = this.bindings[key];
		if (!cur) return;
		const next = atIndex === null ? undefined : atIndex;
		if (cur.localCompactedAtIndex === next) return;
		this.setBinding(key, {
			workspace: cur.workspace,
			acpId: cur.acpId,
			...(typeof cur.lastUserIndex === "number"
				? { lastUserIndex: cur.lastUserIndex }
				: {}),
			...(next !== undefined ? { localCompactedAtIndex: next } : {}),
			...(cur.compactionSig ? { compactionSig: cur.compactionSig } : {}),
		});
	}
}
