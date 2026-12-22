import { randomBytes } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { NETWORK } from "@hov-router/core";
import { DEFAULT_HANDOFF_MAX_CHARS } from "./handoff";

export type Decision = "allow" | "allow-in-workspace" | "ask" | "deny";

export interface AdapterConfig {
	/** Always loopback. */
	host: string;
	port: number;
	stateDir: string;
	/** The account's API key: the adapter accepts only requests that carry it. */
	apiKey: string;
	/** Symlink-resolved folders a conversation's project folder must sit strictly under. */
	projectRoots: string[];
	claudeConfigDirs: string[];
	/** "transcript" requires Claude Code's transcript for the session; "off" disables host binding. */
	hostBinding: "transcript" | "off";
	transcriptWaitMs: number;
	hooksFile: string;
	/** Full argv of the agent process. Tests substitute a fake ACP agent here. */
	agentCommand: string[];
	/** Extra environment for the agent process, on top of the allowlisted inherited one. */
	agentEnv: Record<string, string>;
	/** ACP session mode to set ("auto" by default); null leaves agy's own default. */
	mode: string | null;
	/** Pass --sandbox to agy acp (true by default; disable with --no-sandbox when relying on hooks). */
	sandbox: boolean;
	/** Auto-allow ACP permission requests that already passed dcg and agy-guard PreToolUse hooks (false by default). */
	trustHooks: boolean;
	/** Transparently recover lost ACP sessions (-32002) via fresh session/new + TMPDIR handoff (true by default). */
	recoverLostSession: boolean;
	maxProcesses: number;
	maxQueue: number;
	queueWaitMs: number;
	idleProcessMs: number;
	retryGraceMs: number;
	/**
	 * Where the Router can listen on this host. When a request comes in, findRouter picks the one it is on. When the
	 * response drops and that port refuses connections, the Router stopped rather than the client: the turn waits for
	 * its client like after an end_turn yield. Empty never checks.
	 */
	routerPorts: readonly number[];
	askTimeoutMs: number;
	cancelWaitMs: number;
	/** Longest wait for the agent's answer to initialize or a session request before its process is stopped. */
	acpRequestMs: number;
	idleTurnMs: number;
	/** Silence allowed while an ACP tool is in_progress (a long command prints nothing until it ends). */
	toolIdleTurnMs: number;
	/**
	 * Age of a response at which the adapter ends it with stop_reason max_tokens (or end_turn after
	 * MAX_AUTO_RESUMES) and keeps the turn running for Claude Code's automatic continuation; 0 never yields.
	 * Keep it under the Router guard's accepted-response cap (1 470 000 ms, of which 30 000 ms is cleanup reserve).
	 */
	yieldAfterMs: number;
	/** After a max_tokens yield, how long the turn waits for Claude Code's own continuation before it is cancelled. */
	yieldGraceMs: number;
	/** After an end_turn yield, how long the turn (or its finished answer) waits for a typed `continue`. */
	yieldHumanWaitMs: number;
	/**
	 * On the first stop signal, how long running turns get to finish before the adapter stops anyway; new turns are
	 * refused meanwhile with a retry-after Claude Code honours. 0 does not wait.
	 */
	drainMs: number;
	/** The part of that wait a finished answer also gets when nobody has come back for it yet. */
	drainAnswerMs: number;
	/** How long a command runs before it gets a "Running" line; shorter commands get only their finished line. */
	runningLineMs: number;
	/** Downstream SSE silence before emitting an Anthropic keepalive ping (reset on every non-ping write). */
	keepalivePingMs: number;
	/** Elapsed silence before emitting a periodic "Still running" progress line for an active in_progress tool. */
	activeToolHeartbeatMs: number;
	/** Longest quota hold: after it the next turn reaches agy again, even when agy's stated reset is days away. */
	quotaHoldMaxMs: number;
	/** Maximum serialized prompt size (bytes) when image blocks are attached (guards against agy prompt truncation). */
	maxImageBytes: number;
	/** Maximum characters written to a TMPDIR handoff digest on mid-chat, return-gap, or remote-compaction switches. */
	handoffMaxChars: number;
	policy: Record<string, Decision>;
	/** Antigravity tools an adapter run refuses (their work cannot be shown in Claude Code). */
	denyTools: string[];
	/** Write the raw ACP traffic to <stateDir>/acp-trace.ndjson (contains prompts; off by default). */
	trace: boolean;
}

export const DEFAULT_POLICY: Record<string, Decision> = {
	read: "allow-in-workspace",
	search: "allow-in-workspace",
	think: "allow-in-workspace",
	edit: "allow-in-workspace",
	delete: "ask",
	move: "ask",
	execute: "ask",
	fetch: "ask",
	other: "ask",
	question: "ask",
};

/**
 * schedule: one-shot or cron wakeups of the same conversation that keep firing
 * after the turn ends; run_workflow and swarm start parallel work. None of
 * their output can be shown in Claude Code, so adapter runs refuse them.
 * agy 1.5.26 calls its swarm tool `swarm` in its coordinator docs and
 * implements it as manage_swarm, so both names are listed.
 */
export const DEFAULT_DENY_TOOLS = [
	"schedule",
	"run_workflow",
	"swarm",
	"manage_swarm",
];

export const DEFAULT_AGENT_ARGV = ["acp", "--disable-telemetry", "--sandbox"];

/** Conservative image prompt size guard, safely below the unverified ~192 KB agy truncation report (Hermes #166). */
export const DEFAULT_MAX_IMAGE_BYTES = 160_000;

/**
 * Silence-gated SSE keepalive ping interval. Matches packages/openai-formats/src/stream.ts:
 * Claude Code caps consecutive pings at 30 before its 300 s idle watchdog, so 25 s covers ~17.5 min.
 */
export const DEFAULT_KEEPALIVE_PING_MS = 25_000;

/** Periodic visible heartbeat while an ACP tool stays in_progress, resetting Claude Code's consecutive-ping counter. */
export const DEFAULT_ACTIVE_TOOL_HEARTBEAT_MS = 120_000;

/**
 * The Router guard ends every response 1 440 s after it accepted the request (DEFAULT_ACCEPTED_CAP_MS 1 470 000 less
 * its 30 s cleanup reserve, hov-router-managed-timing.mjs). Yielding 120 s before that leaves room for the guard to
 * proxy to adapter lag and the adapter's own queue wait.
 */
export const DEFAULT_YIELD_AFTER_MS = 1_320_000;
/** The front guard's port, then the one a Router without the guard listens on by default. */
export const DEFAULT_ROUTER_PORTS = [8788, NETWORK.DEFAULT_PORT];
/** A compaction can run before Claude Code's continuation (one Router helper compaction took 76 s). */
export const DEFAULT_YIELD_GRACE_MS = 300_000;
/**
 * A human types the next `continue`. With 5 minutes here, 14 of the 19 turns that got this far (2026-12-12 to 12-21)
 * were cancelled while still working; the human was back within 4 hours for 11 of those 14.
 */
export const DEFAULT_YIELD_HUMAN_WAIT_MS = 4 * 60 * 60_000;
/**
 * Claude Code 2.1.346 resends a refused request 10 times and waits at least the retry-after between sends when it is
 * 60 s or less (it does not resend at all after a retry-after of 120 s; measured 2026-12-11), so 10 minutes is the
 * longest drain a new message rides out by itself.
 */
export const DEFAULT_DRAIN_MS = 600_000;
/** Long enough for a client the Router dropped to reconnect or for its user to type `continue`. */
export const DEFAULT_DRAIN_ANSWER_MS = 120_000;
/** A quiet command such as a CI wait can run for an hour or more; the turn still has a bound. */
export const DEFAULT_TOOL_IDLE_TURN_MS = 2 * 60 * 60_000;

const ENV_PREFIX = "HOV_ROUTER_AGY_ADAPTER_";

export function defaultStateDir(
	env: Record<string, string | undefined> = process.env,
	home: string = homedir(),
): string {
	return join(
		env.XDG_STATE_HOME || join(home, ".local", "state"),
		"hov-router",
		"agy-adapter",
	);
}

export class AdapterUsageError extends Error {
	override name = "AdapterUsageError";
}

const VALUE_FLAGS = new Set([
	"port",
	"state-dir",
	"key-file",
	"project-root",
	"claude-config-dir",
	"host-binding",
	"transcript-wait-ms",
	"hooks-file",
	"agy-bin",
	"mode",
	"max-processes",
	"max-queue",
	"queue-wait-ms",
	"max-image-bytes",
	"handoff-max-chars",
	"yield-after-ms",
	"router-port",
	"drain-ms",
	"policy-file",
	"deny-tool",
]);
const BOOL_FLAGS = new Set([
	"no-sandbox",
	"trust-hooks",
	"no-recover-lost-session",
	"trace",
	"help",
]);
const _LIST_FLAGS = new Set(["project-root", "claude-config-dir", "deny-tool"]);

export const ADAPTER_HELP = `hov-router agy-adapter: serve Anthropic Messages on loopback and drive the unmodified Antigravity CLI over ACP.

Usage: hov-router agy-adapter [options]

  --port <n>                  Loopback port (default 8793)
  --state-dir <dir>           Journal, bindings, ban latch, quota holds (default ~/.local/state/hov-router/agy-adapter)
  --key-file <file>           File holding the API key requests must carry (created, mode 0600, when missing)
  --project-root <dir>        Folder a project must sit strictly under (repeatable; default: home)
  --claude-config-dir <dir>   Claude Code config dir to find session transcripts in (repeatable; default ~/.claude)
  --host-binding <mode>       transcript (default) or off
  --transcript-wait-ms <n>    How long to wait for the transcript before the first turn (default 2000)
  --hooks-file <file>         agy user hooks file (default ~/.gemini/config/hooks.json; name it when
                              GEMINI_HOME moves where agy looks for its files)
  --agy-bin <path>            The agy binary (default: agy on PATH)
  --mode <id>                 ACP session mode (default auto; default, accept-edits, plan are also valid)
  --no-sandbox                Launch agy acp without --sandbox (rely on dcg and agy-guard hooks instead)
  --trust-hooks               Auto-allow ACP permission requests that passed dcg and agy-guard hooks (still asks on question, denies denyTools and explicit policy denies)
  --no-recover-lost-session   Fail closed with 409 on ACP -32002 (session not found) instead of transparently opening a fresh session with TMPDIR handoff
  --max-processes <n>         Concurrent agy processes (default 1)
  --max-queue <n>             Waiting requests before an overloaded error (default 4)
  --queue-wait-ms <n>         How long a request may wait in the queue (default 120000)
  --max-image-bytes <n>       Maximum serialized bytes for a prompt with images (default 160000)
  --handoff-max-chars <n>     Maximum characters in a TMPDIR context handoff digest (default 64000)
  --router-port <n>           The Router's port on this host; a turn whose Router stopped waits for its client (default 8788 or ${NETWORK.DEFAULT_PORT}, whichever is in use, or the Router's if both are; 0 never checks)
  --yield-after-ms <n>        End a response this old with max_tokens and let Claude Code continue the running turn (default 1320000; 0 never)
  --drain-ms <n>              On SIGTERM, let running turns finish this long before stopping; a second signal skips the drain (default 600000)
  --policy-file <file>        JSON object mapping tool kind to allow-in-workspace, allow, ask or deny
  --deny-tool <name>          Antigravity tool to refuse (repeatable; default schedule, run_workflow, swarm, manage_swarm)
  --trace                     Record raw ACP traffic in the state dir (contains prompts)
  --help                      Show this text

Every option can also be set as HOV_ROUTER_AGY_ADAPTER_<FLAG> with dashes as underscores. List options take a colon-separated value there.
`;

export interface ParsedFlags {
	values: Map<string, string[]>;
	bools: Set<string>;
}

export function parseFlags(args: string[]): ParsedFlags {
	const values = new Map<string, string[]>();
	const bools = new Set<string>();
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (!a.startsWith("--"))
			throw new AdapterUsageError(`unexpected argument '${a}'`);
		const eq = a.indexOf("=");
		const name = a.slice(2, eq < 0 ? undefined : eq);
		if (BOOL_FLAGS.has(name)) {
			bools.add(name);
			continue;
		}
		if (!VALUE_FLAGS.has(name))
			throw new AdapterUsageError(`unknown option '--${name}'`);
		const v = eq >= 0 ? a.slice(eq + 1) : args[++i];
		if (v === undefined || (eq < 0 && v.startsWith("--")))
			throw new AdapterUsageError(`--${name} requires a value`);
		values.set(name, [...(values.get(name) ?? []), v]);
	}
	return { values, bools };
}

function intOpt(
	name: string,
	raw: string | undefined,
	dflt: number,
	min = 0,
	max = Number.MAX_SAFE_INTEGER,
): number {
	if (raw === undefined) return dflt;
	const n = Number(raw);
	if (!Number.isInteger(n) || n < min || n > max)
		throw new AdapterUsageError(
			`--${name} must be an integer >= ${min}${max < Number.MAX_SAFE_INTEGER ? ` and <= ${max}` : ""}, got '${raw}'`,
		);
	return n;
}

function realOrResolve(p: string): string {
	try {
		return realpathSync(p);
	} catch {
		return resolve(p);
	}
}

/** Create the key file with a random key when it is missing; never prints the key. */
export function ensureKeyFile(path: string): string {
	if (!existsSync(path)) {
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		writeFileSync(path, `${randomBytes(32).toString("hex")}\n`, {
			mode: 0o600,
			flag: "wx",
		});
	}
	chmodSync(path, 0o600);
	const key = readFileSync(path, "utf8").trim();
	if (key.length < 16)
		throw new AdapterUsageError(
			`key file ${path} holds a key shorter than 16 characters`,
		);
	return key;
}

export function buildConfig(
	args: string[],
	env: Record<string, string | undefined> = process.env,
	home: string = homedir(),
): AdapterConfig {
	const flags = parseFlags(args);
	const get = (name: string): string | undefined =>
		flags.values.get(name)?.[0] ??
		env[ENV_PREFIX + name.toUpperCase().replaceAll("-", "_")];
	const list = (name: string): string[] => {
		const f = flags.values.get(name);
		if (f?.length) return f;
		const e = env[ENV_PREFIX + name.toUpperCase().replaceAll("-", "_")];
		return e ? e.split(":").filter(Boolean) : [];
	};
	const stateDir = resolve(get("state-dir") ?? defaultStateDir(env, home));
	const roots = list("project-root");
	const configDirs = list("claude-config-dir");
	const hostBinding = get("host-binding") ?? "transcript";
	if (hostBinding !== "transcript" && hostBinding !== "off")
		throw new AdapterUsageError(
			`--host-binding must be 'transcript' or 'off', got '${hostBinding}'`,
		);
	const policy = { ...DEFAULT_POLICY };
	const policyFile = get("policy-file");
	if (policyFile) {
		let entries: [string, string][];
		try {
			entries = Object.entries(JSON.parse(readFileSync(policyFile, "utf8")));
		} catch (e) {
			throw new AdapterUsageError(
				`cannot read --policy-file ${policyFile}: ${(e as Error).message}`,
				{ cause: e },
			);
		}
		for (const [k, v] of entries) {
			if (
				v !== "allow-in-workspace" &&
				v !== "allow" &&
				v !== "ask" &&
				v !== "deny"
			)
				throw new AdapterUsageError(
					`policy ${k}='${v}' is not allow-in-workspace, allow, ask or deny`,
				);
			policy[k] = v;
		}
	}
	const agyBin = get("agy-bin") ?? "agy";
	const denyTools = list("deny-tool");
	const sandbox = !(
		flags.bools.has("no-sandbox") || env[`${ENV_PREFIX}NO_SANDBOX`] === "1"
	);
	const trustHooks =
		flags.bools.has("trust-hooks") || env[`${ENV_PREFIX}TRUST_HOOKS`] === "1";
	const recoverLostSession = !(
		flags.bools.has("no-recover-lost-session") ||
		env[`${ENV_PREFIX}NO_RECOVER_LOST_SESSION`] === "1"
	);
	const agentArgv = sandbox
		? DEFAULT_AGENT_ARGV
		: DEFAULT_AGENT_ARGV.filter((a) => a !== "--sandbox");
	return {
		host: "127.0.0.1",
		port: intOpt("port", get("port"), 8793, 0),
		stateDir,
		apiKey: ensureKeyFile(
			resolve(get("key-file") ?? join(stateDir, "adapter-key")),
		),
		projectRoots: (roots.length ? roots : [home]).map(realOrResolve),
		claudeConfigDirs: (configDirs.length
			? configDirs
			: [join(home, ".claude")]
		).map((d) => resolve(d)),
		hostBinding,
		transcriptWaitMs: intOpt(
			"transcript-wait-ms",
			get("transcript-wait-ms"),
			2000,
		),
		hooksFile: resolve(
			get("hooks-file") ?? join(home, ".gemini", "config", "hooks.json"),
		),
		agentCommand: [agyBin, ...agentArgv],
		agentEnv: {},
		mode: get("mode") ?? "auto",
		sandbox,
		trustHooks,
		recoverLostSession,
		maxProcesses: intOpt("max-processes", get("max-processes"), 1, 1),
		maxQueue: intOpt("max-queue", get("max-queue"), 4, 0),
		queueWaitMs: intOpt("queue-wait-ms", get("queue-wait-ms"), 120_000, 0),
		idleProcessMs: 30 * 60_000,
		// Claude Code re-sent a dropped stream 0.57 s after the drop (2026-12-06 fixture run); 3 s covers that.
		retryGraceMs: 3000,
		routerPorts:
			get("router-port") === undefined
				? DEFAULT_ROUTER_PORTS
				: [intOpt("router-port", get("router-port"), 0, 0, 65_535)].filter(
						Boolean,
					),
		askTimeoutMs: 10 * 60_000,
		cancelWaitMs: 15_000,
		acpRequestMs: intOpt("acp-request-ms", get("acp-request-ms"), 30_000, 1),
		// T3 Code cancels and restarts agy after 15 minutes without output (t3code #33583); silent retries alone can last 160 s.
		idleTurnMs: 15 * 60_000,
		toolIdleTurnMs: DEFAULT_TOOL_IDLE_TURN_MS,
		yieldAfterMs: intOpt(
			"yield-after-ms",
			get("yield-after-ms"),
			DEFAULT_YIELD_AFTER_MS,
			0,
		),
		yieldGraceMs: DEFAULT_YIELD_GRACE_MS,
		yieldHumanWaitMs: DEFAULT_YIELD_HUMAN_WAIT_MS,
		drainMs: intOpt("drain-ms", get("drain-ms"), DEFAULT_DRAIN_MS, 0),
		drainAnswerMs: DEFAULT_DRAIN_ANSWER_MS,
		// The Router holds a response until its first text or thinking; a command that opens a turn shows it is alive.
		runningLineMs: 10_000,
		keepalivePingMs: DEFAULT_KEEPALIVE_PING_MS,
		activeToolHeartbeatMs: DEFAULT_ACTIVE_TOOL_HEARTBEAT_MS,
		// Hermes parks an agy lane for a fixed 900 s after a quota error; past the cap the next turn finds a top-up or a
		// shorter window's reset.
		quotaHoldMaxMs: 15 * 60_000,
		maxImageBytes: intOpt(
			"max-image-bytes",
			get("max-image-bytes"),
			DEFAULT_MAX_IMAGE_BYTES,
			1,
		),
		handoffMaxChars: intOpt(
			"handoff-max-chars",
			get("handoff-max-chars"),
			DEFAULT_HANDOFF_MAX_CHARS,
			256,
		),
		policy,
		denyTools: denyTools.length ? denyTools : DEFAULT_DENY_TOOLS,
		trace: flags.bools.has("trace") || env[`${ENV_PREFIX}TRACE`] === "1",
	};
}
