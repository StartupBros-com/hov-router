import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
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
		return true;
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

export interface GuardCheckResult {
	hooksFile: string;
	commands: string[];
}

/** Throws a PreconditionError naming every problem found. */
export function checkGuardPrecondition(
	hooksFile: string,
	pathEnv: string = process.env.PATH ?? "",
): GuardCheckResult {
	const problems: string[] = [];
	if (!existsSync(hooksFile))
		throw new PreconditionError(
			`agy hooks file ${hooksFile} does not exist; install dcg and the agy guard for agy before starting the adapter`,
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
	const dcg = hooks.filter((h) => {
		const exe = h.command.trim().split(/\s+/)[0] ?? "";
		return basename(exe) === "dcg" && matcherCovers(h.matcher, "run_command");
	});
	const guard = hooks.filter(
		(h) =>
			isGuardCommand(h.command) &&
			matcherCovers(h.matcher, "*") &&
			matcherCovers(h.matcher, "write_file"),
	);
	if (dcg.length === 0)
		problems.push("no PreToolUse hook runs dcg for run_command");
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
