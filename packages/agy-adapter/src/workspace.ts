import {
	closeSync,
	existsSync,
	fstatSync,
	lstatSync,
	openSync,
	readdirSync,
	readlinkSync,
	readSync,
	realpathSync,
	statSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { refusal } from "./agy-errors";

/**
 * Resolve a path through symlinks even when its tail does not exist yet: the
 * longest existing ancestor is resolved and the missing tail is re-appended.
 * Returns null when nothing resolves.
 */
export function canonicalPath(p: string, base: string): string | null {
	let cur = resolve(base, p);
	const rest: string[] = [];
	for (let i = 0; i < 64; i++) {
		try {
			const r = realpathSync(cur);
			return rest.length ? resolve(r, ...rest.reverse()) : r;
		} catch {
			const parent = dirname(cur);
			if (parent === cur) return null;
			rest.push(cur.slice(parent.length).replace(/^\/+/, ""));
			cur = parent;
		}
	}
	return null;
}

export function isInside(path: string, folder: string): boolean {
	return path === folder || path.startsWith(folder + sep);
}

/** Linux follows at most 40 symlinks in one lookup; past that the path is refused, as the kernel refuses it. */
const MAX_LINK_HOPS = 40;

/**
 * Where the operating system puts a path: it follows each symlink before it applies a later '..', so
 * `link/../x` lands beside the link's target, not beside the link. {@link canonicalPath} drops the '..' first.
 * A symlink whose target does not exist resolves to that target, where a write would create the file. Parts that
 * do not exist yet stay as written. Returns null when a part cannot be examined or the links loop.
 */
export function walkedPath(p: string, base: string): string | null {
	const raw = isAbsolute(p) ? p : `${resolve(base)}${sep}${p}`;
	const parts = (s: string) => s.split(sep).filter((x) => x && x !== ".");
	const todo = parts(raw);
	let cur: string = sep;
	let hops = 0;
	while (todo.length) {
		const part = todo.shift() as string;
		if (part === "..") {
			cur = dirname(cur);
			continue;
		}
		const next = join(cur, part);
		let target: string | null = null;
		try {
			if (lstatSync(next).isSymbolicLink()) target = readlinkSync(next);
		} catch (e) {
			const code = (e as NodeJS.ErrnoException).code;
			if (code !== "ENOENT" && code !== "ENOTDIR") return null;
		}
		if (target === null) {
			cur = next;
			continue;
		}
		if (++hops > MAX_LINK_HOPS) return null;
		if (isAbsolute(target)) cur = sep;
		todo.unshift(...parts(target));
	}
	return cur;
}

/**
 * Every place a tool could put the file a path names. The adapter sees the path a tool reports, not what the tool
 * does with it, so it works out each reading and the caller must be satisfied by all of them:
 * - a tool that tidies the path first lands where {@link canonicalPath} says, and one that hands it to the
 *   operating system lands where {@link walkedPath} says; the two differ only for a symlink followed by '..';
 * - `~` and `~/x` are also read from the home folder, in case the tool expands them;
 * - a `file://` address is read as the path it holds.
 * Returns null when a reading cannot be worked out.
 */
export function pathReadings(
	p: string,
	base: string,
	home?: string,
): string[] | null {
	if (p.includes("\0")) return null;
	const spellings = [p];
	if (p.startsWith("file://")) {
		try {
			spellings[0] = fileURLToPath(p);
		} catch {
			return null;
		}
	} else if (p === "~" || p.startsWith("~/")) {
		if (!home) return null;
		spellings.push(join(home, p.slice(1)));
	}
	const out = new Set<string>();
	for (const s of spellings) {
		const tidied = canonicalPath(s, base);
		const walked = walkedPath(s, base);
		if (tidied === null || walked === null) return null;
		out.add(tidied);
		out.add(walked);
	}
	return [...out];
}

/**
 * Claude Code names a project's transcript folder after the project path with
 * every character that is not a letter or digit replaced by '-' (checked
 * against a real ~/.claude/projects listing: '/', '.', '_' and ' ' all become
 * '-'). Claude Code shortens slugs past 200 characters with a hash suffix it
 * does not document; {@link findTranscript} matches those by prefix.
 */
export function claudeProjectSlug(path: string): string {
	return path.replace(/[^a-zA-Z0-9]/g, "-");
}

const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{7,127}$/;
export const isValidSessionId = (id: string): boolean => SESSION_ID_RE.test(id);

/**
 * The folder a Claude Code conversation names must exist on this host and sit
 * strictly under one of the configured project roots (not equal to one, so the
 * home folder itself is never a workspace). Returns the symlink-resolved path.
 */
export function resolveWorkspace(
	reported: string | null,
	roots: string[],
): string {
	if (!reported)
		throw refusal(
			"the request does not name Claude Code's project folder (no 'Primary working directory' line); refusing",
		);
	if (!reported.startsWith("/"))
		throw refusal(
			`Claude Code project folder ${reported} is not an absolute path`,
		);
	let real: string;
	try {
		real = realpathSync(reported);
	} catch {
		throw refusal(
			`Claude Code project folder ${reported} does not exist on the host that runs the Antigravity adapter`,
		);
	}
	if (!statSync(real).isDirectory())
		throw refusal(`Claude Code project folder ${reported} is not a directory`);
	for (const root of roots) {
		if (real !== root && real.startsWith(root + sep)) return real;
	}
	throw refusal(
		`Claude Code project folder ${reported} is outside the adapter's project roots (or is a root itself)`,
	);
}

/**
 * Host binding: Claude Code's own transcript for this session id must exist on
 * this host under <config dir>/projects/<slug of the project folder>/. A
 * request that came from another machine cannot satisfy this for a folder of
 * the same name here. Both the folder as Claude Code reported it and its
 * symlink-resolved form are tried.
 */
export function findTranscript(
	configDirs: string[],
	folders: string[],
	sessionId: string,
): string | null {
	if (!isValidSessionId(sessionId)) return null;
	for (const dir of configDirs) {
		for (const folder of folders) {
			const slug = claudeProjectSlug(folder);
			const exact = join(dir, "projects", slug, `${sessionId}.jsonl`);
			if (existsSync(exact)) return exact;
			if (slug.length > 200) {
				const projects = join(dir, "projects");
				try {
					for (const name of readdirSync(projects)) {
						if (!name.startsWith(slug.slice(0, 200))) continue;
						const p = join(projects, name, `${sessionId}.jsonl`);
						if (existsSync(p)) return p;
					}
				} catch {}
			}
		}
	}
	return null;
}

/** Poll for the transcript for up to waitMs (Claude Code may write it just after the request). */
export async function waitForTranscript(
	configDirs: string[],
	folders: string[],
	sessionId: string,
	waitMs: number,
): Promise<string | null> {
	const deadline = Date.now() + waitMs;
	for (;;) {
		const found = findTranscript(configDirs, folders, sessionId);
		if (found || Date.now() >= deadline) return found;
		await new Promise((r) => setTimeout(r, Math.min(100, waitMs)));
	}
}

export type CompactionOrigin =
	| "local-auto-idle"
	| "local-manual"
	| "remote"
	| "unknown";

const COMPACTION_TAIL_BYTES = 2 * 1024 * 1024;

export interface CompactionInspection {
	origin: CompactionOrigin;
	/** When Claude Code wrote the last `compact_boundary` (its `timestamp`, ms); null without one or without a time. */
	boundaryMs: number | null;
}

/**
 * Inspect the tail (last 2 MB) of Claude Code's session transcript JSONL to classify
 * the origin of the most recent committed compaction:
 * - `"remote"` when any non-synthetic assistant entry after the last `msg_agy_*` /
 *   `msg_cut_msg_agy_*` entry came from another model.
 * - `"local-manual"` when `compactMetadata.trigger === "manual"` with no newer remote turn.
 * - `"local-auto-idle"` when `compactMetadata.trigger` is `"auto"` or `"idle"` after
 *   only `msg_agy_*` turns.
 * - `"unknown"` when no transcript or `compact_boundary` is present.
 */
export function inspectCompactionOrigin(
	transcriptPath: string | null | undefined,
): CompactionOrigin {
	return inspectCompaction(transcriptPath).origin;
}

/** {@link inspectCompactionOrigin} plus when the last boundary was written. */
export function inspectCompaction(
	transcriptPath: string | null | undefined,
): CompactionInspection {
	const unknown: CompactionInspection = { origin: "unknown", boundaryMs: null };
	if (!transcriptPath) return unknown;
	let text = "";
	let fd: number | null = null;
	try {
		fd = openSync(transcriptPath, "r");
		const size = fstatSync(fd).size;
		if (size <= 0) return unknown;
		const len = Math.min(size, COMPACTION_TAIL_BYTES);
		const offset = size - len;
		const buf = Buffer.allocUnsafe(len);
		const read = readSync(fd, buf, 0, len, offset);
		text = buf.subarray(0, read).toString("utf8");
		if (offset > 0) {
			const nl = text.indexOf("\n");
			text = nl >= 0 ? text.slice(nl + 1) : "";
		}
	} catch {
		return unknown;
	} finally {
		if (fd !== null) {
			try {
				closeSync(fd);
			} catch {}
		}
	}

	let lastBoundaryIdx = -1;
	let lastBoundaryTrigger: string | null = null;
	let lastBoundaryMs: number | null = null;
	let lastAgyIdx = -1;
	let lastNonAgyIdx = -1;

	const lines = text.split("\n");
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		if (!line) continue;
		if (!line.includes("compact_boundary") && !line.includes('"assistant"'))
			continue;
		let entry: Record<string, unknown>;
		try {
			entry = JSON.parse(line) as Record<string, unknown>;
		} catch {
			continue;
		}
		if (entry.type === "system" && entry.subtype === "compact_boundary") {
			lastBoundaryIdx = i;
			const meta = entry.compactMetadata as Record<string, unknown> | undefined;
			lastBoundaryTrigger =
				typeof meta?.trigger === "string" ? meta.trigger : null;
			const ms =
				typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : NaN;
			lastBoundaryMs = Number.isFinite(ms) ? ms : null;
		} else if (entry.type === "assistant") {
			if (entry.isSynthetic === true || entry.isApiErrorMessage === true)
				continue;
			const msg = entry.message as Record<string, unknown> | undefined;
			if (!msg || typeof msg !== "object") continue;
			if (msg.model === "<synthetic>") continue;
			const id = typeof msg.id === "string" ? msg.id : "";
			if (!id) continue;
			if (id.startsWith("msg_agy_") || id.startsWith("msg_cut_msg_agy_")) {
				lastAgyIdx = i;
			} else {
				lastNonAgyIdx = i;
			}
		}
	}

	if (lastBoundaryIdx < 0) return unknown;
	const at = (origin: CompactionOrigin): CompactionInspection => ({
		origin,
		boundaryMs: lastBoundaryMs,
	});
	if (lastNonAgyIdx > lastAgyIdx) return at("remote");
	if (lastAgyIdx >= 0) {
		if (lastBoundaryTrigger === "manual") return at("local-manual");
		if (lastBoundaryTrigger === "auto" || lastBoundaryTrigger === "idle")
			return at("local-auto-idle");
		return at("unknown");
	}
	if (lastBoundaryTrigger === "manual") return at("local-manual");
	return at("unknown");
}

/**
 * Claude Code sends the first request after a compaction before the new `compact_boundary` always reaches the
 * transcript, so the tail can still end in an older boundary. Re-read it every `pollMs` until its last boundary was
 * written after `afterMs` (the conversation's last turn here) or `waitMs` passes; returns the last reading.
 */
export async function waitForBoundaryAfter(
	transcriptPath: string | null | undefined,
	afterMs: number,
	waitMs: number,
	pollMs = 50,
): Promise<{ inspection: CompactionInspection; waitedMs: number }> {
	const started = Date.now();
	for (;;) {
		const inspection = inspectCompaction(transcriptPath);
		const waitedMs = Date.now() - started;
		if (
			(inspection.boundaryMs !== null && inspection.boundaryMs > afterMs) ||
			waitedMs >= waitMs
		)
			return { inspection, waitedMs };
		await new Promise((r) => setTimeout(r, pollMs));
	}
}
