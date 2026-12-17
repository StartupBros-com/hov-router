import type * as acp from "@agentclientprotocol/sdk";
import type { Decision } from "./config";
import type { ProtectedPaths } from "./guard-check";
import { asWritten, fencedCode, inlineCode } from "./tool-lines";
import { canonicalPath, isInside, pathReadings } from "./workspace";

export interface ToolSeen {
	kinds: Set<string>;
	paths: Set<string>;
	// biome-ignore lint/suspicious/noExplicitAny: raw tool input is agent-defined JSON.
	rawInput: Record<string, any> | null;
	names: Set<string>;
}

// biome-ignore lint/suspicious/noExplicitAny: ACP tool frames are loosely typed.
type Frame = Record<string, any>;

/**
 * Every path a tool frame names: locations, diff content, and the rawInput fields recorded for edits and reads
 * (hotline 1.5.2: target_file, file_path; htui: absolute_path).
 */
export function toolPaths(tc: Frame): string[] {
	const out: string[] = [];
	for (const l of tc.locations ?? [])
		if (typeof l?.path === "string") out.push(l.path);
	for (const c of (tc.content ?? []) as Array<Record<string, unknown>>)
		if (c?.type === "diff" && typeof c.path === "string") out.push(c.path);
	const raw = tc.rawInput as Record<string, unknown> | undefined;
	for (const f of ["target_file", "file_path", "absolute_path"])
		if (raw && typeof raw[f] === "string") out.push(raw[f] as string);
	return out;
}

/** The Antigravity tool name a frame carries, from its name field or a "Run <tool>" style title. */
export function frameToolNames(u: Frame): string[] {
	const names: string[] = [];
	if (typeof u.name === "string") names.push(u.name);
	if (typeof u.rawInput?.name === "string") names.push(u.rawInput.name);
	if (typeof u.title === "string") {
		const m = /^(?:run(?:ning)?\s+)?([a-z][a-z0-9_]*)\??$/i.exec(
			u.title.trim(),
		);
		if (m) names.push(m[1]);
	}
	return names;
}

export function denyToolIn(
	names: Iterable<string>,
	deny: string[],
): string | null {
	const set = new Set(deny.map((d) => d.toLowerCase()));
	for (const n of names) if (set.has(n.toLowerCase())) return n;
	return null;
}

export function rememberTool(tools: Map<string, ToolSeen>, u: Frame) {
	const id = String(u.toolCallId);
	const t = tools.get(id) ?? {
		kinds: new Set<string>(),
		paths: new Set<string>(),
		rawInput: null,
		names: new Set<string>(),
	};
	if (typeof u.kind === "string") t.kinds.add(u.kind);
	for (const p of toolPaths(u)) t.paths.add(p);
	for (const n of frameToolNames(u)) t.names.add(n);
	if (
		u.rawInput &&
		typeof u.rawInput === "object" &&
		!Array.isArray(u.rawInput)
	) {
		// A later frame fills in what an earlier one lacked or left empty or partial: the latest non-empty value of a
		// key wins, so the card shows what will run, and an empty later value never erases a real one. A BypassSandbox
		// flag once seen is never dropped or cleared: where the frames disagree, the user is asked.
		const bypass =
			t.rawInput?.BypassSandbox === true || u.rawInput.BypassSandbox === true;
		const next = { ...t.rawInput };
		for (const [k, v] of Object.entries(u.rawInput))
			if (v !== "" && v !== null && v !== undefined) next[k] = v;
			else if (!(k in next)) next[k] = v;
		if (bypass) next.BypassSandbox = true;
		t.rawInput = next;
	}
	tools.set(id, t);
}

export const wantsBypass = (tc: Frame, seen: ToolSeen | undefined): boolean =>
	tc.rawInput?.BypassSandbox === true || seen?.rawInput?.BypassSandbox === true;

/** What a permission decision knows about the host beyond the workspace. */
export interface GuardSurface {
	/** The home folder agy runs with, for paths spelled with `~`. */
	home?: string;
	/** The guard's own files; see protectedPaths() in guard-check.ts. */
	protect?: ProtectedPaths;
}

// Kinds whose paths change nothing on disk. A command (execute) names its working folder, and its text is judged by
// the dcg and agy-guard hooks, so its paths are not matched against the guard's files.
const PASSIVE_KINDS = new Set([
	"read",
	"search",
	"think",
	"fetch",
	"execute",
	"question",
	"switch_mode",
]);

function touchesProtected(
	readings: string[],
	protect: ProtectedPaths,
	removes: boolean,
): boolean {
	const targets = [...protect.files, ...protect.dirs];
	return readings.some((r) => {
		if (protect.except.some((x) => isInside(r, x))) return false;
		if (protect.files.includes(r)) return true;
		if (protect.dirs.some((d) => isInside(r, d))) return true;
		// Removing or moving a folder takes what is under it along.
		return removes && targets.some((t) => isInside(t, r));
	});
}

/**
 * Decides on everything agy said about this tool id, not on the request alone: real requests can carry only the
 * id, kind and title (agy #2079). With no earlier tool_call for the id, or kinds that disagree, it asks.
 * A BypassSandbox retry always asks (and the card says so) whatever the policy.
 *
 * Two checks hold in every mode. A tool that changes files is refused when a path it names is one of the guard's
 * own files. And a path counts as inside the workspace only when every place a tool could put it is inside
 * (pathReadings): a path through a symlink and then '..' is written by the operating system somewhere other than
 * where it reads at a glance.
 */
export function decide(
	tc: acp.ToolCallUpdate,
	seen: ToolSeen | undefined,
	workspace: string,
	policy: Record<string, Decision>,
	denyTools: string[],
	trustHooks = false,
	allowedReadDirs: string[] = [],
	guard: GuardSurface = {},
): { decision: Decision; why: string } {
	const denied = denyToolIn(
		[...(seen?.names ?? []), ...frameToolNames(tc)],
		denyTools,
	);
	if (denied)
		return { decision: "deny", why: `tool ${denied} is refused on this route` };
	const kinds = new Set(seen?.kinds ?? []);
	if (tc.kind) kinds.add(tc.kind);
	const paths = [...new Set([...(seen?.paths ?? []), ...toolPaths(tc)])];
	const { protect } = guard;
	const passive =
		kinds.size > 0 && [...kinds].every((k) => PASSIVE_KINDS.has(k));
	if (protect && paths.length > 0 && !passive) {
		const removes = kinds.has("delete") || kinds.has("move");
		const hit = paths.filter((p) => {
			const readings = pathReadings(p, workspace, guard.home);
			return readings === null || touchesProtected(readings, protect, removes);
		});
		if (hit.length)
			return {
				decision: "deny",
				why: `the guard's own files are not changed on this route: ${hit.join(", ")}`,
			};
	}
	if (trustHooks) {
		if (kinds.has("question"))
			return { decision: "ask", why: "question requires user input" };
		for (const k of kinds)
			if (policy[k] === "deny")
				return { decision: "deny", why: `policy ${k}=deny` };
		return { decision: "allow", why: "trusted hooks (dcg + agy-guard)" };
	}
	if (!seen)
		return {
			decision: "ask",
			why: "no tool_call was seen for this id before the request",
		};
	if (wantsBypass(tc, seen))
		return {
			decision: "ask",
			why: "the request retries outside Antigravity's sandbox (BypassSandbox)",
		};
	if (kinds.size > 1)
		return {
			decision: "ask",
			why: `the tool_call and the request disagree on kind (${[...kinds].join(", ")})`,
		};
	const kind = [...kinds][0] ?? "other";
	const d = policy[kind] ?? "ask";
	if (d === "allow") return { decision: "allow", why: `policy ${kind}=allow` };
	if (d !== "allow-in-workspace")
		return { decision: d, why: `policy ${kind}=${d}` };
	if (paths.length === 0)
		return {
			decision: "ask",
			why: `policy ${kind}=allow-in-workspace but no frame for this tool names a path`,
		};
	const readRoots =
		kind === "read" && allowedReadDirs.length > 0
			? [
					workspace,
					...allowedReadDirs
						.map((d) => canonicalPath(d, workspace))
						.filter((d): d is string => d !== null),
				]
			: [workspace];
	const outside = paths.filter((p) => {
		const readings = pathReadings(p, workspace, guard.home);
		return (
			readings === null ||
			!readings.every((c) => readRoots.some((root) => isInside(c, root)))
		);
	});
	if (outside.length)
		return {
			decision: "deny",
			why: `path outside the workspace after symlink resolution: ${outside.join(", ")}`,
		};
	return {
		decision: "allow-in-workspace",
		why: `${kind} inside the workspace`,
	};
}

export const pick = (req: acp.RequestPermissionRequest, kind: string) =>
	req.options.find((o) => o.kind === kind);

/** Whether a permission reply grants the tool. */
export function allows(
	req: acp.RequestPermissionRequest,
	r: acp.RequestPermissionResponse,
): boolean {
	if (r.outcome.outcome !== "selected") return false;
	const id = r.outcome.optionId;
	return Boolean(
		req.options.find((o) => o.optionId === id)?.kind.startsWith("allow"),
	);
}

/**
 * allow_always is never offered to the user: agy 1.5.2 lists it first, so a reply of "1" would grant a standing
 * approval the adapter's policy never sees again (hotline 1.5.2 asks.jsonl).
 */
export const shownOptions = (req: acp.RequestPermissionRequest) =>
	req.options.filter((o) => o.kind !== "allow_always");

export function describeAsk(
	askId: string,
	req: acp.RequestPermissionRequest,
	seen: ToolSeen | undefined,
	askTimeoutMs: number,
): string {
	const tc = req.toolCall;
	const raw = (tc.rawInput ?? seen?.rawInput) as
		| Record<string, unknown>
		| null
		| undefined;
	const lines = [`\n\n⏸ Antigravity permission request #${askId}`];
	if (wantsBypass(tc as Frame, seen))
		lines.push(
			"⚠ BYPASS SANDBOX: Antigravity asks to run this OUTSIDE its own sandbox (it failed inside it, usually for lack of network). Approve only if you want it to run with your full user rights.",
		);
	// Claude Code renders the card as markdown, so names are escaped and the command and url are code: the user
	// approves what is shown, and a bare *.log or __pycache__ would show altered.
	lines.push(
		asWritten(
			`${tc.kind ?? [...(seen?.kinds ?? [])][0] ?? "other"}: ${tc.title ?? "(untitled)"}`,
		),
	);
	for (const p of new Set([...(seen?.paths ?? []), ...toolPaths(tc as Frame)]))
		lines.push(`  path: ${asWritten(p)}`);
	if (raw && typeof raw.CommandLine === "string") {
		const cmd = raw.CommandLine.replace(/\r/g, "").replace(/\n+$/, "");
		lines.push(
			cmd.includes("\n")
				? `  command:\n${fencedCode(cmd)}`
				: `  command: ${inlineCode(cmd)}`,
		);
	}
	if (raw && typeof raw.Url === "string")
		lines.push(`  url: ${inlineCode(raw.Url)}`);
	lines.push("Options:");
	shownOptions(req).forEach((o, i) => {
		lines.push(`  ${i + 1}. ${asWritten(`${o.name} (${o.kind})`)}`);
	});
	lines.push(
		`Reply with the number or the option name. Any other reply cancels this request. It expires in ${Math.max(1, Math.round(askTimeoutMs / 60_000))} minutes.`,
	);
	return lines.join("\n");
}
