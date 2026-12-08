import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { HttpError } from "./errors";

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
		throw new HttpError(
			400,
			"invalid_request_error",
			"the request does not name Claude Code's project folder (no 'Primary working directory' line); refusing",
		);
	if (!reported.startsWith("/"))
		throw new HttpError(
			400,
			"invalid_request_error",
			`Claude Code project folder ${reported} is not an absolute path`,
		);
	let real: string;
	try {
		real = realpathSync(reported);
	} catch {
		throw new HttpError(
			400,
			"invalid_request_error",
			`Claude Code project folder ${reported} does not exist on the host that runs the Antigravity adapter`,
		);
	}
	if (!statSync(real).isDirectory())
		throw new HttpError(
			400,
			"invalid_request_error",
			`Claude Code project folder ${reported} is not a directory`,
		);
	for (const root of roots) {
		if (real !== root && real.startsWith(root + sep)) return real;
	}
	throw new HttpError(
		400,
		"invalid_request_error",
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
