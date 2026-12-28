import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type RunningAdapter, startAdapter } from "../../adapter";
import {
	type AdapterConfig,
	DEFAULT_ACTIVE_TOOL_HEARTBEAT_MS,
	DEFAULT_DENY_TOOLS,
	DEFAULT_DRAIN_ANSWER_MS,
	DEFAULT_DRAIN_MS,
	DEFAULT_KEEPALIVE_PING_MS,
	DEFAULT_MAX_IMAGE_BYTES,
	DEFAULT_POLICY,
	DEFAULT_TOOL_IDLE_TURN_MS,
	DEFAULT_YIELD_AFTER_MS,
	DEFAULT_YIELD_GRACE_MS,
	DEFAULT_YIELD_HUMAN_WAIT_MS,
} from "../../config";
import { DEFAULT_HANDOFF_MAX_CHARS } from "../../handoff";
import { claudeProjectSlug } from "../../workspace";

export const FAKE_AGENT = join(import.meta.dir, "fake-agent.ts");
export const API_KEY = "test-key-0123456789abcdef";

// biome-ignore lint/suspicious/noExplicitAny: test request bodies are untyped JSON.
type J = Record<string, any>;

export interface Env {
	root: string;
	home: string;
	projects: string;
	claudeDir: string;
	stateDir: string;
	hooksFile: string;
	logFile: string;
	fakeState: string;
	cfg: AdapterConfig;
	adapter: RunningAdapter | null;
	url: string;
	cleanup(): Promise<void>;
}

// A developer's shell can have hov-guard on, and the adapter reads this environment.
delete process.env.HOV_GUARD_COMMANDS;

/** A valid hooks file whose commands resolve: a fake dcg and a fake agy-guard.sh in the temp tree. */
export function writeHooksFile(root: string, file: string): void {
	const bin = join(root, "bin");
	const guardDir = join(root, "hooks", "agy");
	mkdirSync(bin, { recursive: true });
	mkdirSync(guardDir, { recursive: true });
	writeFileSync(join(bin, "dcg"), "#!/bin/sh\nexit 0\n");
	chmodSync(join(bin, "dcg"), 0o755);
	writeFileSync(join(guardDir, "agy-guard.sh"), "#!/bin/sh\nexit 0\n");
	mkdirSync(join(file, ".."), { recursive: true });
	writeFileSync(
		file,
		JSON.stringify({
			dcg: {
				PreToolUse: [
					{
						matcher: "run_command",
						hooks: [{ type: "command", command: join(bin, "dcg") }],
					},
				],
			},
			"hov-stack-guard": {
				PreToolUse: [
					{
						matcher: "*",
						hooks: [
							{
								type: "command",
								command: `/bin/sh ${join(guardDir, "agy-guard.sh")}`,
								timeout: 30,
							},
						],
					},
				],
			},
		}),
	);
}

export function makeEnv(
	overrides: Partial<AdapterConfig> = {},
	start = true,
): Env {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "agy-adapter-test-")));
	const home = join(root, "home");
	const projects = join(home, "projects");
	const claudeDir = join(home, ".claude");
	const stateDir = join(root, "state");
	const fakeState = join(root, "fake-state");
	for (const d of [projects, claudeDir, fakeState])
		mkdirSync(d, { recursive: true });
	const hooksFile = join(root, "hooks.json");
	writeHooksFile(root, hooksFile);
	const logFile = join(root, "fake.ndjson");
	const cfg: AdapterConfig = {
		host: "127.0.0.1",
		port: 0,
		stateDir,
		apiKey: API_KEY,
		projectRoots: [home],
		claudeConfigDirs: [claudeDir],
		hostBinding: "transcript",
		transcriptWaitMs: 150,
		hooksFile,
		agentCommand: [process.execPath, FAKE_AGENT],
		agentEnv: { FAKE_LOG: logFile, FAKE_STATE: fakeState },
		mode: "auto",
		sandbox: true,
		trustHooks: false,
		recoverLostSession: true,
		maxProcesses: 1,
		maxQueue: 1,
		queueWaitMs: 500,
		idleProcessMs: 60_000,
		retryGraceMs: 300,
		routerPorts: [],
		runningLineMs: 400,
		keepalivePingMs: DEFAULT_KEEPALIVE_PING_MS,
		activeToolHeartbeatMs: DEFAULT_ACTIVE_TOOL_HEARTBEAT_MS,
		askTimeoutMs: 800,
		cancelWaitMs: 800,
		acpRequestMs: 30_000,
		idleTurnMs: 600_000,
		toolIdleTurnMs: DEFAULT_TOOL_IDLE_TURN_MS,
		yieldAfterMs: DEFAULT_YIELD_AFTER_MS,
		yieldGraceMs: DEFAULT_YIELD_GRACE_MS,
		yieldHumanWaitMs: DEFAULT_YIELD_HUMAN_WAIT_MS,
		drainMs: DEFAULT_DRAIN_MS,
		drainAnswerMs: DEFAULT_DRAIN_ANSWER_MS,
		quotaHoldMaxMs: 15 * 60_000,
		maxImageBytes: DEFAULT_MAX_IMAGE_BYTES,
		handoffMaxChars: DEFAULT_HANDOFF_MAX_CHARS,
		policy: { ...DEFAULT_POLICY },
		denyTools: [...DEFAULT_DENY_TOOLS],
		trace: false,
		...overrides,
	};
	const env: Env = {
		root,
		home,
		projects,
		claudeDir,
		stateDir,
		hooksFile,
		logFile,
		fakeState,
		cfg,
		adapter: null,
		url: "",
		async cleanup() {
			if (env.adapter) await env.adapter.stop();
			rmSync(root, { recursive: true, force: true });
		},
	};
	if (start) startIn(env);
	return env;
}

export function startIn(env: Env) {
	env.adapter = startAdapter(env.cfg);
	env.url = `http://127.0.0.1:${env.adapter.port}`;
}

/** A project folder on this host, with Claude Code's transcript for the session when sessionId is given. */
export function makeProject(
	env: Env,
	name: string,
	sessionId?: string,
): string {
	const dir = join(env.projects, name);
	mkdirSync(dir, { recursive: true });
	if (sessionId) addTranscript(env, dir, sessionId);
	return dir;
}
export function addTranscript(env: Env, folder: string, sessionId: string) {
	const tdir = join(env.claudeDir, "projects", claudeProjectSlug(folder));
	mkdirSync(tdir, { recursive: true });
	writeFileSync(join(tdir, `${sessionId}.jsonl`), "{}\n");
}

// Request bodies shaped like Claude Code's main-thread requests.
export const user = (...t: string[]) => ({
	role: "user",
	content: t.map((text) => ({ type: "text", text })),
});
export const assistant = (text: string) => ({
	role: "assistant",
	content: [{ type: "text", text }],
});

export function mainBody(workspace: string, messages: J[], extra: J = {}): J {
	return {
		model: "gemini-4-neon",
		stream: true,
		max_tokens: 4096,
		system: [
			{
				type: "text",
				text: "You are Claude Code, Anthropic's official CLI for Claude.",
			},
			{
				type: "text",
				text: `# Environment\n - Primary working directory: ${workspace}\n - Is a git repository: true`,
			},
		],
		tools: [
			{ name: "Bash", description: "x", input_schema: { type: "object" } },
		],
		messages,
		...extra,
	};
}

export interface Res {
	status: number;
	/** The text blocks' text, joined. */
	text: string;
	/** The thinking blocks' thinking, joined. */
	thinking: string;
	/** Each content block in order: its type and what it carried. */
	blocks: Array<{ type: string; text: string }>;
	events: string[];
	error: { type: string; message: string } | null;
	/** The usage on the final message_delta, as Claude Code reads it. */
	usage: J | null;
	/** The stop_reason on the final message_delta. */
	stop: string | null;
	/** Response headers (lower-case names). */
	headers: Record<string, string>;
	ms: number;
}

export async function post(
	env: Env,
	sessionId: string,
	body: J,
	opts: {
		retry?: string;
		abortAfterMs?: number;
		key?: string;
		path?: string;
		headers?: Record<string, string>;
	} = {},
): Promise<Res> {
	const t0 = Date.now();
	const ac = new AbortController();
	if (opts.abortAfterMs) setTimeout(() => ac.abort(), opts.abortAfterMs);
	let raw = "";
	let status = 0;
	const headers: Record<string, string> = {};
	try {
		const r = await fetch(
			`${env.url}${opts.path ?? "/v1/messages?beta=true"}`,
			{
				method: "POST",
				headers: {
					"content-type": "application/json",
					"x-api-key": opts.key ?? API_KEY,
					"x-claude-code-session-id": sessionId,
					"x-stainless-retry-count": opts.retry ?? "0",
					...opts.headers,
				},
				body: JSON.stringify(body),
				signal: ac.signal,
			},
		);
		status = r.status;
		r.headers.forEach((v, k) => {
			headers[k] = v;
		});
		raw = await r.text();
	} catch (e) {
		if (!ac.signal.aborted) throw e;
	}
	const events: string[] = [];
	let text = "";
	let thinking = "";
	const blocks: Res["blocks"] = [];
	let error: Res["error"] = null;
	let usage: J | null = null;
	let stop: string | null = null;
	if (status === 200) {
		for (const block of raw.split("\n\n")) {
			const ev = /^event: (\S+)/m.exec(block)?.[1];
			const data = /^data: (.*)$/m.exec(block)?.[1];
			if (!ev) continue;
			events.push(ev);
			const d = data ? JSON.parse(data) : {};
			if (ev === "content_block_start")
				blocks[d.index] = { type: d.content_block?.type, text: "" };
			if (ev === "content_block_delta") {
				text += d.delta?.text ?? "";
				thinking += d.delta?.thinking ?? "";
				const b = blocks[d.index];
				if (b) b.text += d.delta?.text ?? d.delta?.thinking ?? "";
			}
			if (ev === "message_delta") {
				usage = d.usage ?? null;
				stop = d.delta?.stop_reason ?? null;
			}
			if (ev === "error") error = d.error;
		}
	} else if (raw) {
		try {
			error = JSON.parse(raw).error;
		} catch {
			error = { type: "unparsed", message: raw.slice(0, 300) };
		}
	}
	return {
		status,
		text,
		thinking,
		blocks,
		events,
		error,
		usage,
		stop,
		headers,
		ms: Date.now() - t0,
	};
}

export const fakeLog = (env: Env): J[] =>
	existsSync(env.logFile)
		? readFileSync(env.logFile, "utf8")
				.split("\n")
				.filter(Boolean)
				.map((l) => JSON.parse(l))
		: [];
export const promptsWith = (env: Env, s: string) =>
	fakeLog(env).filter((e) => e.ev === "prompt" && String(e.text).includes(s))
		.length;
export const adapterLog = (env: Env): J[] => {
	const f = join(env.stateDir, "adapter.ndjson");
	return existsSync(f)
		? readFileSync(f, "utf8")
				.split("\n")
				.filter(Boolean)
				.map((l) => JSON.parse(l))
		: [];
};
export const askId = (t: string) =>
	/permission request #([0-9a-f]+)/.exec(t)?.[1] ?? null;
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};
export async function waitFor(
	cond: () => boolean,
	ms = 3000,
): Promise<boolean> {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (cond()) return true;
		await sleep(20);
	}
	return cond();
}
