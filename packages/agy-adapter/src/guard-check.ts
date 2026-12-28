import {
	accessSync,
	constants,
	existsSync,
	readFileSync,
	realpathSync,
	statSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { PreconditionError } from "./errors";

interface HookCommand {
	matcher: string;
	command: string;
}

/**
 * agy fails open when a hook crashes, times out or its command is missing
 * (measured: Unit 1 hooks report), so the adapter refuses to start unless the
 * hooks that confine a run are installed and every hook command resolves. This
 * checks the user hooks file's shape and the commands, not agy's behaviour.
 */
function collectPreToolUse(node: unknown, depth = 0): HookCommand[] {
	const out: HookCommand[] = [];
	if (!node || typeof node !== "object" || depth > 3) return out;
	for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
		if (key === "PreToolUse" && Array.isArray(value)) {
			for (const entry of value) {
				const e = entry as {
					matcher?: unknown;
					hooks?: Array<{ type?: unknown; command?: unknown }>;
				};
				const matcher = typeof e?.matcher === "string" ? e.matcher : "*";
				for (const h of e?.hooks ?? []) {
					if (
						(h?.type === undefined || h.type === "command") &&
						typeof h?.command === "string"
					)
						out.push({ matcher, command: h.command });
				}
			}
		} else out.push(...collectPreToolUse(value, depth + 1));
	}
	return out;
}

function matcherCovers(matcher: string, tool: string): boolean {
	if (matcher === "*" || matcher === "" || matcher === ".*") return true;
	if (matcher.split("|").includes(tool)) return true;
	try {
		return new RegExp(`^(?:${matcher})$`).test(tool);
	} catch {
		return false;
	}
}

const INTERPRETERS = new Set(["sh", "bash", "dash", "zsh", "node", "bun"]);

function isExecutable(p: string): boolean {
	try {
		accessSync(p, constants.X_OK);
		return statSync(p).isFile();
	} catch {
		return false;
	}
}

function resolveOnPath(exe: string, pathEnv: string): string | null {
	if (exe.includes("/")) return isExecutable(exe) ? exe : null;
	for (const dir of pathEnv.split(":")) {
		if (dir && isExecutable(join(dir, exe))) return join(dir, exe);
	}
	return null;
}

/** Why a hook command does not resolve, or null when it does. */
export function commandProblem(
	command: string,
	pathEnv: string,
): string | null {
	const tokens = command.trim().split(/\s+/).filter(Boolean);
	if (tokens.length === 0) return "empty command";
	const exe = resolveOnPath(tokens[0], pathEnv);
	if (!exe) return `executable '${tokens[0]}' not found or not executable`;
	if (INTERPRETERS.has(basename(tokens[0]))) {
		const script = tokens.slice(1).find((t) => !t.startsWith("-"));
		if (script && !existsSync(script))
			return `script '${script}' does not exist`;
	}
	return null;
}

const GUARD_NAME = /^agy-guard(\.sh|\.js)?$/;

/**
 * True only when the command IS the guard: its program, or the script handed to
 * an interpreter, is named agy-guard. The name in any other argument position
 * (`/bin/true x/agy-guard.sh`) does not count.
 */
export function isGuardCommand(command: string): boolean {
	const tokens = command.trim().split(/\s+/).filter(Boolean);
	if (tokens.length === 0) return false;
	if (GUARD_NAME.test(basename(tokens[0]))) return true;
	if (!INTERPRETERS.has(basename(tokens[0]))) return false;
	const script = tokens.slice(1).find((t) => !t.startsWith("-"));
	return script !== undefined && GUARD_NAME.test(basename(script));
}

type Env = Record<string, string | undefined>;

/**
 * hov-stack's checker for commands, when this service has the agy guard use it, or null. The guard runs it from the
 * home folder that agy gets.
 */
function hovGuardProgram(env: Env): string | null {
	return env.HOV_GUARD_COMMANDS === "on"
		? join(env.HOME ?? homedir(), ".local", "lib", "hov-guard", "decide")
		: null;
}

export interface GuardCheckResult {
	hooksFile: string;
	commands: string[];
}

/** Throws a PreconditionError naming every problem found. */
export function checkGuardPrecondition(
	hooksFile: string,
	env: Env = process.env,
): GuardCheckResult {
	const pathEnv = env.PATH ?? "";
	const hovGuard = hovGuardProgram(env);
	const problems: string[] = [];
	if (!existsSync(hooksFile))
		throw new PreconditionError(
			`agy hooks file ${hooksFile} does not exist; install the agy guard for agy, and dcg or hov-guard, before starting the adapter`,
		);
	let json: unknown;
	try {
		json = JSON.parse(readFileSync(hooksFile, "utf8"));
	} catch (e) {
		throw new PreconditionError(
			`agy hooks file ${hooksFile} is not valid JSON: ${String(e).slice(0, 120)}`,
			{ cause: e },
		);
	}
	const hooks = collectPreToolUse(json);
	// With hov-guard on, the agy guard checks commands, and a dcg hook is neither needed nor looked at.
	const dcg = hovGuard
		? []
		: hooks.filter((h) => {
				const exe = h.command.trim().split(/\s+/)[0] ?? "";
				return (
					basename(exe) === "dcg" && matcherCovers(h.matcher, "run_command")
				);
			});
	const guard = hooks.filter(
		(h) =>
			isGuardCommand(h.command) &&
			["*", "write_file", "run_command"].every((tool) =>
				matcherCovers(h.matcher, tool),
			),
	);
	if (hovGuard && !isExecutable(hovGuard))
		problems.push(
			`HOV_GUARD_COMMANDS is on, and hov-guard's checker ${hovGuard} is not there to run`,
		);
	if (!hovGuard && dcg.length === 0)
		problems.push(
			"no PreToolUse hook runs dcg for run_command, and HOV_GUARD_COMMANDS=on is not set, which has the agy guard check commands with hov-guard",
		);
	if (guard.length === 0)
		problems.push(
			"no PreToolUse hook runs the agy guard (agy-guard.sh) for all tools",
		);
	for (const h of [...dcg, ...guard]) {
		const p = commandProblem(h.command, pathEnv);
		if (p) problems.push(`hook command '${h.command}': ${p}`);
	}
	if (problems.length)
		throw new PreconditionError(
			`agy hooks file ${hooksFile} does not confine an adapter run: ${problems.join("; ")}`,
		);
	return { hooksFile, commands: [...dcg, ...guard].map((h) => h.command) };
}

/** Why agy's hooks no longer confine an adapter run, or null while they do. */
export function guardProblem(
	hooksFile: string,
	env: Env = process.env,
): string | null {
	try {
		checkGuardPrecondition(hooksFile, env);
		return null;
	} catch (e) {
		if (e instanceof PreconditionError) return e.message;
		// A hooks file the check cannot even read through (an odd shape, say) leaves the hooks unproven. This runs
		// on every turn and permission request, so that is an answer to give, not an error to throw.
		return `agy hooks file ${hooksFile} could not be checked: ${String(e).slice(0, 160)}`;
	}
}

/**
 * A note for the log when GEMINI_HOME points agy at a folder the checked hooks file is not in. GEMINI_HOME passes
 * through to agy and moves where it looks for its files (acp-process.ts). Whether that moves the hooks file too was
 * not measured, so the adapter does not refuse to start; it says which file it checked and how to name another.
 */
export function geminiHomeNote(
	hooksFile: string,
	geminiHome: string | undefined,
): string | null {
	if (!geminiHome) return null;
	const home = resolve(geminiHome);
	if (resolve(hooksFile).startsWith(`${home}/`)) return null;
	return `GEMINI_HOME is ${home}, and the hooks check reads ${hooksFile}, which is outside it. If agy reads its hooks from another file, the check says nothing about them: pass --hooks-file.`;
}

export interface ProtectedPaths {
	/** Files no agent tool may change. */
	files: string[];
	/** Folders no agent tool may change anything under. */
	dirs: string[];
	/** Folders under a protected one that stay writable: the agents' private temporary folders. */
	except: string[];
}

/** A path as written and with its symlinks resolved, so a match holds whichever way a tool names it. */
function bothForms(p: string): string[] {
	const abs = resolve(p);
	try {
		return [...new Set([abs, realpathSync(abs)])];
	} catch {
		return [abs];
	}
}

/**
 * What an agent tool must not change, in either permission mode: agy's hooks file, the programs and scripts its
 * PreToolUse hooks run, hov-guard's checker when it is on, the folder that holds the agy guard script (a script loads its neighbours), and the adapter's
 * state folder apart from the agents' temporary folders. A turn that could rewrite these would be switching off its
 * own confinement. Never throws: with an unreadable hooks file the file itself and the state folder stay protected.
 */
export function protectedPaths(
	hooksFile: string,
	stateDir: string,
	env: Env = process.env,
): ProtectedPaths {
	const pathEnv = env.PATH ?? "";
	const files = new Set(bothForms(hooksFile));
	const dirs = new Set(bothForms(stateDir));
	let hooks: HookCommand[] = [];
	try {
		hooks = collectPreToolUse(JSON.parse(readFileSync(hooksFile, "utf8")));
	} catch {
		// Unreadable or not JSON: guardProblem() reports it; nothing more to list here.
	}
	for (const h of hooks) {
		const tokens = h.command.trim().split(/\s+/).filter(Boolean);
		if (tokens.length === 0) continue;
		const exe = resolveOnPath(tokens[0], pathEnv);
		const script = INTERPRETERS.has(basename(tokens[0]))
			? tokens.slice(1).find((t) => !t.startsWith("-"))
			: undefined;
		for (const f of [exe, script])
			if (f) for (const form of bothForms(f)) files.add(form);
		const guard = isGuardCommand(h.command) ? (script ?? exe) : null;
		if (guard) for (const form of bothForms(guard)) dirs.add(dirname(form));
	}
	const hovGuard = hovGuardProgram(env);
	if (hovGuard) for (const form of bothForms(hovGuard)) files.add(form);
	return {
		files: [...files],
		dirs: [...dirs],
		except: bothForms(join(stateDir, "tmp")),
	};
}
