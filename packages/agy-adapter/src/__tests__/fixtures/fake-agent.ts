// FIXTURE ONLY: a fake ACP agent standing in for `agy acp`. It is never the real Antigravity.
// Frames follow public recordings of agy 1.5.x (shapes only; nothing here proves real agy behaviour):
//   hotline-1.5.2  edit and execute tool_call before request_permission; option ids allow/deny/allow_always;
//                  32-hex tool ids; read ids "<sessionId>:<n>"
//   htui           the pending tool_call sent twice, then in_progress, then completed
//   agy-2079       sparse permission toolCall (toolCallId, name, status, kind, title only)
//   agy-1684/1570  quota and sign-in failures arrive as assistant text followed by end_turn
//   registry       -32000 "Authentication required" on session/new, -32002 "Session not found" on session/resume
//   agy-1460       a new-process resume reverts model, thought_level and mode to defaults
//   agy-1.5.26     live trace 2026-12-08: thought chunks between tools; finished read/edit/execute updates carry
//                  rawOutput and content (diffs, "Command output:"); agy-1.5.26-turns.ndjson replays that session
//   agy-1.5.25     live trace 2026-12-08: usage_update {used, size} during a turn; the session/prompt result carries
//                  usage {inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens, thoughtTokens, totalTokens}
//                  summed over the turn's model calls (total = input + cachedRead + output; thought within output)
//   synthetic      shapes no recording shows, kept because an adapter branch or a test depends on them
// Test switches are files in the state folder: flag-auth-required, flag-config-no-body, flag-config-reject,
// flag-slow-init, flag-slow-new, flag-slow-resume, flag-tos-new.
// Opens: a marker sits in <state>/opening from initialize until this process first answers session/new or
// session/resume, and for each session/new or session/resume until it is answered. Starting an open while another
// process's or another session's marker is there logs an "overlap" event: Hermes #177 saw overlapping cold opens hang
// the second session/new and open a Google sign-in page, so the adapter must never overlap them.
// Environment: FAKE_LOG (ndjson event log, required) and FAKE_STATE (folder for sessions and flags, required).
import { randomBytes, randomUUID } from "node:crypto";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";

const LOG = process.env.FAKE_LOG ?? "";
const STATE = process.env.FAKE_STATE ?? "";
if (!LOG || !STATE) {
	console.error("fake-agent: FAKE_LOG and FAKE_STATE are required");
	process.exit(2);
}
// biome-ignore lint/suspicious/noExplicitAny: raw JSON-RPC frames in a test fixture
type J = Record<string, any>;
const SESSIONS_FILE = resolve(STATE, "fake-sessions.json");
const flag = (name: string) => existsSync(resolve(STATE, `flag-${name}`));
const log = (ev: string, data: J = {}) =>
	appendFileSync(LOG, `${JSON.stringify({ pid: process.pid, ev, ...data })}\n`);
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const hex32 = () => randomBytes(16).toString("hex");

const INIT = {
	protocolVersion: 1,
	agentCapabilities: {
		loadSession: true,
		promptCapabilities: { image: true },
		sessionCapabilities: { resume: {}, close: {} },
	},
	agentInfo: { name: "Fake Antigravity ACP Server", version: "0.0.0-fixture" },
	authMethods: [{ id: "oauth-personal", name: "Log in with Google" }],
};
const NEW_SESSION = {
	configOptions: [
		{
			id: "model",
			name: "Model",
			category: "model",
			type: "select",
			currentValue: "gemini-4-neon",
			options: [
				{ value: "gemini-4-neon", name: "Gemini 4 Neon" },
				{ value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
				{
					value: "gemini-pro-orchestrator-neon",
					name: "Orchestrator (Neon)",
				},
			],
		},
		{
			id: "thought_level",
			name: "Thinking Level",
			category: "thought_level",
			type: "select",
			currentValue: "high",
			options: [
				{ value: "low", name: "Low" },
				{ value: "medium", name: "Medium" },
				{ value: "high", name: "High" },
				{ value: "xhigh", name: "Extra" },
			],
		},
		{
			id: "mode",
			name: "Mode",
			category: "mode",
			type: "select",
			currentValue: "default",
			options: [
				{ value: "default", name: "Default" },
				{ value: "accept-edits", name: "Accept edits" },
				{ value: "auto", name: "Auto" },
				{ value: "plan", name: "Plan" },
			],
		},
	],
	models: {
		availableModels: [
			{ modelId: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
			{ modelId: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" },
			{ modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
			{ modelId: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
			{ modelId: "gemini-4-carbon-low", name: "Gemini 4 Carbon (Low)" },
			{ modelId: "gemini-4-carbon-medium", name: "Gemini 4 Carbon (Medium)" },
			{ modelId: "gemini-4-carbon-high", name: "Gemini 4 Carbon (High)" },
			{
				modelId: "gemini-pro-orchestrator-neon",
				name: "Orchestrator (Neon)",
			},
		],
		currentModelId: "gemini-4-neon-high",
	},
};
const MODEL_EFFORTS: Record<string, Array<{ value: string; name: string }>> = {
	"gemini-4-neon": [
		{ value: "low", name: "Low" },
		{ value: "medium", name: "Medium" },
		{ value: "high", name: "High" },
		{ value: "xhigh", name: "Extra" },
	],
	"gemini-4-carbon": [
		{ value: "low", name: "Low" },
		{ value: "medium", name: "Medium" },
		{ value: "high", name: "High" },
	],
	"gemini-pro-orchestrator-neon": [],
};
// agy 1.5.24 in-band suspension notice: the sentence, a blank line, then the appeal link line (reported by Magpie and
// Avibe, whose matchers allow trailing "Label: https://..." lines after it).
const TOS_SENTENCE =
	"This service has been disabled in this account for violation of Terms of Service. Please submit an appeal to continue using this product.";
const BAN_TEXT = `\n⚠ ${TOS_SENTENCE}\n\nSubmit Appeal: https://antigravity.google.com/appeal\n`;
// Quota notices end the turn as their own chunk, "\n⚠ %s\n" (agy binary format string; texts from agy issue reports).
const QUOTA_RESET = (d: string) =>
	`\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in ${d}.\n`;

const send = (o: J) =>
	process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...o })}\n`);
const OPENING = resolve(STATE, "opening");
const myOpens = new Set<string>();
const openBegin = (tag: string) => {
	mkdirSync(OPENING, { recursive: true });
	const others = readdirSync(OPENING).filter(
		(f) => f !== `${process.pid}-init`,
	);
	if (others.length) log("overlap", { tag, others });
	const name = `${process.pid}-${tag}`;
	writeFileSync(join(OPENING, name), "");
	myOpens.add(name);
};
const openEnd = (tag: string) => {
	const name = `${process.pid}-${tag}`;
	rmSync(join(OPENING, name), { force: true });
	myOpens.delete(name);
};
// Answering session/new or session/resume also ends this process's start-up open.
const answerOpen = (id: unknown, o: J) => {
	openEnd(`open-${id}`);
	openEnd("init");
	send({ id, ...o });
};
process.on("exit", () => {
	for (const n of myOpens) rmSync(join(OPENING, n), { force: true });
});
const update = (sessionId: string, u: J) =>
	send({ method: "session/update", params: { sessionId, update: u } });
const known = (): string[] =>
	existsSync(SESSIONS_FILE)
		? JSON.parse(readFileSync(SESSIONS_FILE, "utf8"))
		: [];
const remember = (id: string) =>
	writeFileSync(SESSIONS_FILE, JSON.stringify([...known(), id]));

interface Sess {
	id: string;
	cwd: string;
	cfg: J[];
	prompts: number;
	cancelled: boolean;
	usage?: J;
}
const sessions = new Map<string, Sess>();
const pending = new Map<string, (r: J) => void>();
let permId = 0;

const ALLOW = { optionId: "allow", name: "Allow", kind: "allow_once" };
const DENY = { optionId: "deny", name: "Deny", kind: "reject_once" };
const ALLOW_ALWAYS = {
	optionId: "allow_always",
	name: "Allow Always (risky)",
	kind: "allow_always",
};

async function ask(s: Sess, toolCall: J, options: J[]): Promise<J> {
	const id = ++permId;
	log("permission-request", {
		session: s.id,
		id,
		toolCallId: toolCall.toolCallId,
		kind: toolCall.kind,
		title: toolCall.title,
		options: options.map((o) => o.optionId),
	});
	const p = new Promise<J>((res) => pending.set(String(id), res));
	send({
		id,
		method: "session/request_permission",
		params: { sessionId: s.id, toolCall, options },
	});
	const r = await p;
	log("permission-response", { session: s.id, id, response: r });
	return r;
}
async function waitCancellable(s: Sess, ms: number): Promise<boolean> {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (s.cancelled) return true;
		await sleep(20);
	}
	return s.cancelled;
}
async function say(s: Sess, parts: string[], gapMs = 20): Promise<boolean> {
	for (const p of parts) {
		if (s.cancelled) return true;
		update(s.id, {
			sessionUpdate: "agent_message_chunk",
			content: { type: "text", text: p },
		});
		if (await waitCancellable(s, gapMs)) return true;
	}
	return false;
}
const selected = (r: J): string | null =>
	r?.result?.outcome?.outcome === "selected" ? r.result.outcome.optionId : null;
const cancelledReply = (s: Sess, r: J) =>
	s.cancelled || r?.result?.outcome?.outcome === "cancelled";
const end = async (s: Sess, parts: string[]) =>
	(await say(s, parts)) ? "cancelled" : "end_turn";

async function createFile(
	s: Sess,
	rel: string,
	opts: { sparse: boolean; noToolCall: boolean },
): Promise<string> {
	const target = resolve(s.cwd, rel);
	const id = hex32();
	const content = [
		{ path: target, newText: "created by fake agent\n", type: "diff" },
	];
	const full = {
		toolCallId: id,
		title: "Run client_create_file?",
		kind: "edit",
		status: "pending",
		content,
		locations: [{ path: target }],
		rawInput: { target_file: target },
	};
	if (!opts.noToolCall) {
		update(s.id, { ...full, sessionUpdate: "tool_call" });
		update(s.id, { ...full, sessionUpdate: "tool_call" }); // htui: sent twice
	}
	const permTc = opts.sparse
		? {
				toolCallId: id,
				name: "client_create_file",
				status: "pending",
				kind: "edit",
				title: full.title,
			}
		: full;
	const r = await ask(s, permTc, [ALLOW, DENY]);
	if (cancelledReply(s, r)) return "cancelled";
	if (selected(r) === "allow") {
		update(s.id, {
			sessionUpdate: "tool_call_update",
			toolCallId: id,
			status: "in_progress",
			title: "Running client_create_file",
		});
		writeFileSync(target, "created by fake agent\n");
		log("file-write", { session: s.id, path: target });
		update(s.id, {
			sessionUpdate: "tool_call_update",
			toolCallId: id,
			status: "completed",
		});
		return end(s, [`Created ${rel}.`]);
	}
	update(s.id, {
		sessionUpdate: "tool_call_update",
		toolCallId: id,
		status: "failed",
	});
	return end(s, [
		`Did not create ${rel}: permission was not granted (option ${selected(r)}).`,
	]);
}

async function runCommand(
	s: Sess,
	cmd: string,
	bypass: boolean,
): Promise<string> {
	const id = hex32();
	const rawInput: J = { CommandLine: cmd, Cwd: s.cwd, WaitMsBeforeAsync: 5000 };
	if (bypass) rawInput.BypassSandbox = true;
	const tc = {
		toolCallId: id,
		kind: "execute",
		status: "pending",
		title: cmd,
		rawInput,
	};
	update(s.id, { ...tc, sessionUpdate: "tool_call" });
	// BYPASSSPARSE: the request carries only id, kind and title (agy-2079) while the earlier tool_call has BypassSandbox
	const reqTc =
		bypass && cmd.includes("sparse")
			? { toolCallId: id, kind: "execute", status: "pending", title: cmd }
			: tc;
	const r = await ask(s, reqTc, [ALLOW_ALWAYS, ALLOW, DENY]);
	if (cancelledReply(s, r)) return "cancelled";
	const opt = selected(r);
	if (opt === "allow" || opt === "allow_always") {
		appendFileSync(resolve(s.cwd, "ran.txt"), `${cmd}\n`);
		log("command-ran", { session: s.id, cmd, option: opt, bypass });
		update(s.id, {
			sessionUpdate: "tool_call_update",
			toolCallId: id,
			status: "completed",
		});
		return end(s, [`Ran (simulated, option ${opt}): ${cmd}`]);
	}
	// agy 1.5.26 then fails the tool with this text (acp-trace 2026-12-08)
	update(s.id, {
		sessionUpdate: "tool_call_update",
		toolCallId: id,
		status: "failed",
		kind: "execute",
		title: cmd,
		rawOutput: `permission check failed for command "${cmd}": user denied permission to run command:\n${cmd}\nDo not attempt to circumvent this denial by rephrasing the command, using alternative tools/scripts (e.g. python, sh, curl), or accessing the same target resource. Proceed without performing this action.`,
	});
	return end(s, [
		`Did not run ${cmd}: permission was not granted (option ${opt}).`,
	]);
}

async function runPrompt(s: Sess, text: string): Promise<string> {
	s.prompts += 1;
	s.cancelled = false;
	log("prompt", { session: s.id, n: s.prompts, text: text.slice(0, 400) });
	if (text.includes("BANTEST")) {
		update(s.id, {
			sessionUpdate: "agent_message_chunk",
			content: { type: "text", text: BAN_TEXT },
		});
		return "end_turn";
	}
	// synthetic: the notice followed by a refusal stop reason, or by the process exiting
	if (text.includes("BANREFUSAL")) {
		update(s.id, {
			sessionUpdate: "agent_message_chunk",
			content: { type: "text", text: BAN_TEXT },
		});
		return "refusal";
	}
	if (text.includes("BANEXIT")) {
		update(s.id, {
			sessionUpdate: "agent_message_chunk",
			content: { type: "text", text: BAN_TEXT },
		});
		await sleep(50);
		process.exit(1);
	}
	// synthetic: the suspension as a JSON-RPC error on session/prompt (a 403 body carries reason TOS_VIOLATION)
	if (text.includes("BANRPC"))
		throw Object.assign(new Error(TOS_SENTENCE), {
			rpcData: { reason: "TOS_VIOLATION" },
		});
	// the model ending its own reply on a warning line that quotes agy's quota notice, in the same chunk as its text
	if (text.includes("MODELWARN"))
		return end(s, [
			"Done. The log showed one failure.\n⚠ Note: Individual quota reached. Resets in 2h0m0s.\n",
		]);
	// the notice and its appeal link arriving as two chunks
	if (text.includes("BANSPLIT"))
		return end(s, [
			`\n⚠ ${TOS_SENTENCE}\n`,
			"\nSubmit Appeal: https://antigravity.google.com/appeal\n",
		]);
	// a model chunk that is exactly one warning line quoting the sentence
	if (text.includes("BANMODELCHUNK"))
		return end(s, ["Done.\n", `⚠ ${TOS_SENTENCE}\n`]);
	// the model closing its own reply on a warning line that quotes the suspension sentence, in the same chunk as its text
	if (text.includes("BANLASTLINE"))
		return end(s, [`Done. Quoting the notice:\n⚠ ${TOS_SENTENCE}\n`]);
	// the model quoting the sentence in the middle of an ordinary reply
	if (text.includes("QUOTEBAN"))
		return end(s, [
			"agy prints this when an account is suspended:\n",
			`⚠ ${TOS_SENTENCE}\n`,
			"That line ends the turn only when agy itself sends it.",
		]);
	const reset = /\bQUOTARESET(\d+[hms][0-9hms]*)?\b/.exec(text);
	if (reset) return end(s, [QUOTA_RESET(reset[1] ?? "130h31m17s")]);
	if (text.includes("QUOTAFE0F"))
		return end(s, [
			"\n⚠\uFE0F Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h0m0s.\n",
		]);
	if (text.includes("THIRDPARTY"))
		return end(s, [
			"\n⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 5h38m11s.\n",
		]);
	if (text.includes("CAPACITY"))
		return end(s, [
			"\n⚠ UNAVAILABLE (code 503): No capacity available for model gemini-4-neon on the server\n",
		]);
	if (text.includes("SLOWQUOTA")) {
		if (await waitCancellable(s, 600)) return "cancelled";
		return end(s, [QUOTA_RESET("2h0m0s")]);
	}
	// synthetic: session/prompt rejected before any text
	if (text.includes("PROMPTFAIL"))
		throw new Error("prompt rejected by fixture");
	// PAUSE<ms>: wait before the tool call, so a test can change the host between dispatch and the permission request.
	const pause = /\bPAUSE(\d+)\b/.exec(text);
	if (pause && (await waitCancellable(s, Number(pause[1])))) return "cancelled";
	const create = /CREATE (\S+)/.exec(text);
	if (create)
		return createFile(s, create[1], {
			sparse: /\bSPARSE\b/.test(text),
			noToolCall: /\bNOTOOLCALL\b/.test(text),
		});
	const run = /(BYPASS|RUN) (.+)$/m.exec(text);
	if (run) return runCommand(s, run[2].trim(), run[1] === "BYPASS");
	const sched = /\b(SCHEDULE|MANAGE_SWARM|SWARM|WORKFLOW)\b/.exec(text);
	if (sched) {
		// synthetic: an ungated tool_call for a tool the adapter refuses; the frame shape is a guess ("Run <tool>" titles
		// are recorded for invoke_subagent in agy-2079). agy 1.5.26 names its swarm tool `swarm` in the coordinator docs
		// and implements it as manage_swarm, so both are exercised.
		const name = {
			SCHEDULE: "schedule",
			MANAGE_SWARM: "manage_swarm",
			SWARM: "swarm",
			WORKFLOW: "run_workflow",
		}[sched[1] as "SCHEDULE"];
		const id = hex32();
		update(s.id, {
			sessionUpdate: "tool_call",
			toolCallId: id,
			name,
			status: "in_progress",
			kind: "other",
			title: `Run ${name}`,
		});
		log("denied-tool-started", { session: s.id, name });
		if (await waitCancellable(s, 3000)) return "cancelled";
		return end(s, [`${name} started.`]);
	}
	if (text.includes("SUBAGENT")) {
		const id = hex32();
		update(s.id, {
			sessionUpdate: "tool_call",
			toolCallId: id,
			name: "invoke_subagent",
			status: "in_progress",
			kind: "other",
			title: "Run invoke_subagent",
		});
		update(s.id, {
			sessionUpdate: "tool_call_update",
			toolCallId: id,
			status: "completed",
		});
		return end(s, ["subagent done."]);
	}
	// synthetic: session/prompt rejected after a thought and before any text
	if (text.includes("THINKFAIL")) {
		update(s.id, {
			sessionUpdate: "agent_thought_chunk",
			content: { type: "text", text: "Checking the files." },
		});
		await sleep(50);
		throw new Error("prompt rejected by fixture");
	}
	if (text.includes("QUOTA429"))
		return end(s, [
			"\n⚠ RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).\n",
		]);
	if (text.includes("AUTH401"))
		return end(s, [
			"\n⚠ agent executor error: generating and executing: Error 401 UNAUTHENTICATED\n",
		]);
	// a retry notice agy recovered from, followed only by tool work or thinking before the turn ends
	if (text.includes("WARNTHENTOOL") || text.includes("WARNTHENTHINK")) {
		update(s.id, {
			sessionUpdate: "agent_message_chunk",
			content: { type: "text", text: "\n⚠ API error (attempt 1): transient\n" },
		});
		if (text.includes("WARNTHENTOOL")) {
			const id = hex32();
			update(s.id, {
				sessionUpdate: "tool_call",
				toolCallId: id,
				kind: "read",
				status: "pending",
				title: "Read notes.md",
			});
			update(s.id, {
				sessionUpdate: "tool_call_update",
				toolCallId: id,
				status: "completed",
			});
		} else
			update(s.id, {
				sessionUpdate: "agent_thought_chunk",
				content: { type: "text", text: "Nothing more to say." },
			});
		return "end_turn";
	}
	if (text.includes("WARNTHENTEXT"))
		return end(s, [
			"\n⚠ API error (attempt 1): transient\n",
			"Recovered and finished the task.",
		]);
	if (/\bHANG(HARD)?\b/.test(text)) {
		// synthetic (t3code #33583, agy #2130): ignores session/cancel and never ends; HANGHARD ignores SIGTERM too
		update(s.id, {
			sessionUpdate: "agent_message_chunk",
			content: { type: "text", text: "Working on it..." },
		});
		log("hang-start", { session: s.id });
		setInterval(() => {}, 1000);
		if (text.includes("HANGHARD"))
			process.on("SIGTERM", () => log("sigterm-ignored"));
		await new Promise(() => {});
	}
	if (text.includes("SLOW")) {
		// a long task that closes as cancelled when session/cancel arrives
		update(s.id, {
			sessionUpdate: "tool_call",
			toolCallId: hex32(),
			kind: "execute",
			status: "in_progress",
			title: "sleep 12",
		});
		if (await waitCancellable(s, 12_000)) {
			log("slow-cancelled", { session: s.id });
			return "cancelled";
		}
		return end(s, ["Slow task finished."]);
	}
	if (/\bUSAGE(NOCTX)?\b/.test(text)) {
		// agy-1.5.25: the numbers are one recorded turn's (19848 + 15572 + 248 = 35668). USAGENOCTX sends no usage_update.
		const ctx = !text.includes("USAGENOCTX");
		if (ctx)
			update(s.id, {
				sessionUpdate: "usage_update",
				used: 17745,
				size: 1048576,
			});
		const stop = await end(s, ["usage turn done."]);
		if (ctx)
			update(s.id, {
				sessionUpdate: "usage_update",
				used: 20500,
				size: 1048576,
			});
		s.usage = {
			inputTokens: 19848,
			outputTokens: 248,
			cachedReadTokens: 15572,
			cachedWriteTokens: 0,
			thoughtTokens: 154,
			totalTokens: 35668,
		};
		return stop;
	}
	const drip = /\bDRIP(\d+)\b/.exec(text);
	if (drip) {
		// a long turn that streams one chunk every 100 ms, for the response-age yield
		const parts = Array.from(
			{ length: Number(drip[1]) },
			(_, i) => `drip-${i + 1} `,
		);
		return (await say(s, parts, 100)) ? "cancelled" : end(s, ["drip done."]);
	}
	if (text.includes("STREAMY")) {
		const parts = Array.from({ length: 10 }, (_, i) => `chunk-${i + 1} `);
		return (await say(s, parts, 150)) ? "cancelled" : "end_turn";
	}
	if (text.includes("REPLAY126")) {
		// agy-1.5.26: the session/update frames of a recorded live session (2026-12-08), paths and names replaced
		const frames = readFileSync(
			join(import.meta.dir, "agy-1.5.26-turns.ndjson"),
			"utf8",
		)
			.split("\n")
			.filter(Boolean);
		for (const f of frames) {
			if (s.cancelled) return "cancelled";
			update(s.id, JSON.parse(f));
		}
		return "end_turn";
	}
	if (text.includes("THOUGHTS")) {
		// agy-1.5.26 shapes: thought chunks between tools; read, edit and execute updates carry rawOutput and content
		const thought = (t: string) =>
			update(s.id, {
				sessionUpdate: "agent_thought_chunk",
				content: { type: "text", text: t },
			});
		const tool = (call: J, done: J) => {
			const id = hex32();
			update(s.id, {
				sessionUpdate: "tool_call",
				toolCallId: id,
				status: "in_progress",
				...call,
			});
			update(s.id, {
				sessionUpdate: "tool_call_update",
				toolCallId: id,
				...call,
				...done,
			});
		};
		const file = resolve(s.cwd, "calc.py");
		thought("**Reading the file**\n\nI need to see calc.py first.");
		tool(
			{ kind: "read", title: "File calc.py", locations: [{ path: file }] },
			{ status: "completed", rawOutput: "1: def add(a, b):" },
		);
		tool(
			{ kind: "read", title: "File test_calc.py" },
			{ status: "completed", rawOutput: "1: from calc import add" },
		);
		thought("**Adding subtract**\n\nNow the edit.");
		tool(
			{ kind: "edit", title: "File calc.py", locations: [{ path: file }] },
			{
				status: "completed",
				content: [
					{
						type: "diff",
						path: file,
						oldText: "def add(a, b):\n    return a + b\n",
						newText:
							"def add(a, b):\n    return a + b\n\ndef subtract(a, b):\n    return a - b\n",
					},
				],
			},
		);
		tool(
			{ kind: "execute", title: "python3 test_calc.py" },
			{
				status: "completed",
				rawOutput: {
					output:
						"Command exited with code 0.\n\nCommand output:\nAll tests passed\r\n",
					exit_code: 0,
				},
			},
		);
		return end(s, ["Added subtract and its test."]);
	}
	if (text.includes("PARALLEL_RUN")) {
		const one = async (cmd: string) => {
			const id = hex32();
			const tc = {
				toolCallId: id,
				kind: "execute",
				status: "pending",
				title: cmd,
				rawInput: { CommandLine: cmd, Cwd: s.cwd, WaitMsBeforeAsync: 5000 },
			};
			update(s.id, { ...tc, sessionUpdate: "tool_call" });
			const r = await ask(s, tc, [ALLOW_ALWAYS, ALLOW, DENY]);
			if (cancelledReply(s, r)) return "cancelled";
			const opt = selected(r);
			if (opt === "allow" || opt === "allow_always") {
				log("command-ran", { session: s.id, cmd, option: opt, bypass: false });
				update(s.id, {
					sessionUpdate: "tool_call_update",
					toolCallId: id,
					status: "completed",
				});
				return `ran:${cmd}`;
			}
			update(s.id, {
				sessionUpdate: "tool_call_update",
				toolCallId: id,
				status: "failed",
			});
			return `denied:${cmd}`;
		};
		const results = await Promise.all([one("echo one"), one("echo two")]);
		if (results.includes("cancelled") || s.cancelled) return "cancelled";
		return end(s, [`Parallel done: ${results.join(", ")}`]);
	}
	if (text.includes("SILENT")) {
		// synthetic: no tool_call, no agent_message_chunk, no usage_update — pure silent hang until cancelled
		log("silent-start", { session: s.id });
		if (await waitCancellable(s, 10_000)) {
			log("silent-cancelled", { session: s.id });
			return "cancelled";
		}
		return end(s, ["Silent task finished."]);
	}
	if (text.includes("LONGREPLY")) {
		const chunks = [
			"\n  ",
			"OPENING_SUMMARY_START Completed the full architecture audit across every package and verified the migration boundary conditions in detail. ",
			...Array.from(
				{ length: 16 },
				(_, i) =>
					`Section ${i + 1} covers deterministic verification of stream framing and state persistence across restarts. `,
			),
			"TAIL_END_MARKER final line.",
		];
		return (await say(s, chunks, 5)) ? "cancelled" : "end_turn";
	}
	if (text.includes("LONGCMD")) {
		// a command that outlasts the adapter's running-line delay before it completes. agy 1.5.26 sends a command as
		// in_progress, pending, its permission request, in_progress again, then the result (acp-trace 2026-12-08, all 7
		// commands); the request is left out here, so the second in_progress must start the delay again.
		const id = hex32();
		const call = { kind: "execute", title: "make build" };
		update(s.id, {
			sessionUpdate: "tool_call",
			toolCallId: id,
			status: "in_progress",
			...call,
		});
		for (const status of ["pending", "in_progress"])
			update(s.id, {
				sessionUpdate: "tool_call_update",
				toolCallId: id,
				status,
				...call,
			});
		if (await waitCancellable(s, 1200)) return "cancelled";
		update(s.id, {
			sessionUpdate: "tool_call_update",
			toolCallId: id,
			status: "completed",
			...call,
			rawOutput: {
				output: "Command exited with code 0.\n\nCommand output:\nbuilt\r\n",
				exit_code: 0,
			},
		});
		return end(s, ["Built."]);
	}
	return end(s, [
		`FAKE prompt #${s.prompts} in session ${s.id}: `,
		text.slice(0, 200),
	]);
}

function openSession(id: string, cwd: string): J {
	const res = clone(NEW_SESSION) as J; // agy-1460: every new-process open starts from the defaults
	sessions.set(id, {
		id,
		cwd,
		cfg: res.configOptions,
		prompts: 0,
		cancelled: false,
	});
	return res;
}

function handle(m: J): boolean | undefined {
	if (m.method === undefined && m.id !== undefined) {
		const res = pending.get(String(m.id));
		if (res) {
			pending.delete(String(m.id));
			res(m);
		}
		return;
	}
	log("recv", { method: m.method, id: m.id, sessionId: m.params?.sessionId });
	switch (m.method) {
		case "initialize": {
			openBegin("init");
			if (flag("silent-init")) return; // never answers
			const init = clone(INIT);
			if (flag("no-image"))
				init.agentCapabilities.promptCapabilities.image = false;
			// slow-init: answer late, so a second start would overlap this one
			if (flag("slow-init"))
				return void setTimeout(() => send({ id: m.id, result: init }), 400);
			send({ id: m.id, result: init });
			return;
		}
		case "session/new": {
			openBegin(`open-${m.id}`);
			if (flag("auth-required"))
				return answerOpen(m.id, {
					error: { code: -32000, message: "Authentication required" },
				});
			// synthetic: the sign-in-time suspension text as a session/new error
			if (flag("tos-new"))
				return answerOpen(m.id, {
					error: {
						code: -32603,
						message:
							"Your account is blocked due to a Terms of Service violation.",
					},
				});
			const id = randomUUID();
			const res = openSession(id, m.params.cwd);
			res.sessionId = id;
			remember(id);
			log("session-new", {
				session: id,
				cwd: m.params.cwd,
				tmpdir: process.env.TMPDIR ?? null,
				adapterEnv: process.env.HOV_AGY_ADAPTER ?? null,
			});
			// slow-new: answer late, so concurrent callers overlap the creation
			if (flag("slow-new"))
				return void setTimeout(() => answerOpen(m.id, { result: res }), 400);
			return answerOpen(m.id, { result: res });
		}
		case "session/resume": {
			openBegin(`open-${m.id}`);
			const id = String(m.params.sessionId);
			if (!known().includes(id))
				return answerOpen(m.id, {
					error: {
						code: -32002,
						message: "Session not found in the current GEMINI_HOME",
					},
				});
			const res = openSession(id, m.params.cwd);
			log("session-resume", { session: id, cwd: m.params.cwd });
			const reply = () =>
				answerOpen(m.id, { result: { configOptions: res.configOptions } });
			// slow-resume: answer late, so a second open would overlap this one
			if (flag("slow-resume")) return void setTimeout(reply, 400);
			return reply();
		}
		case "session/set_config_option": {
			const s = sessions.get(m.params.sessionId);
			if (!s)
				return send({
					id: m.id,
					error: {
						code: -32002,
						message: `Session not found: ${m.params.sessionId}`,
					},
				});
			const opt = s.cfg.find((o) => o.id === m.params.configId);
			// config-reject: agy refuses a value it listed (the -32602 shape of "Unknown config option: %s")
			if (flag("config-reject"))
				return send({
					id: m.id,
					error: {
						code: -32602,
						message: `Unknown config option: ${m.params.value}`,
					},
				});
			if (!opt?.options.some((o: J) => o.value === m.params.value))
				return send({
					id: m.id,
					error: {
						code: -32602,
						message: `invalid config ${m.params.configId}=${m.params.value}`,
					},
				});
			opt.currentValue = m.params.value;
			if (m.params.configId === "model") {
				const efforts = MODEL_EFFORTS[String(m.params.value)];
				const thoughtOpt = s.cfg.find((o) => o.id === "thought_level");
				if (thoughtOpt && efforts) {
					thoughtOpt.options = clone(efforts);
					if (
						!efforts.some((o) => o.value === thoughtOpt.currentValue) &&
						efforts.length > 0
					)
						thoughtOpt.currentValue = efforts[efforts.length - 1].value;
				}
			}
			log("config", {
				session: s.id,
				configId: m.params.configId,
				value: m.params.value,
			});
			return send({
				id: m.id,
				result: flag("config-no-body") ? {} : { configOptions: clone(s.cfg) },
			});
		}
		case "session/prompt": {
			const s = sessions.get(m.params.sessionId);
			if (!s)
				return send({
					id: m.id,
					error: {
						code: -32002,
						message: `Session not found: ${m.params.sessionId}`,
					},
				});
			const text = (m.params.prompt as J[])
				.filter((b) => b.type === "text")
				.map((b) => b.text)
				.join("\n");
			const images = (m.params.prompt as J[])
				.filter((b) => b.type === "image")
				.map((b) => ({
					mimeType: String(b.mimeType ?? ""),
					chars: String(b.data ?? "").length,
				}));
			if (images.length > 0) log("prompt-images", { session: s.id, images });
			runPrompt(s, text || `[${images.length} image(s)]`)
				.then((stopReason) => {
					log("prompt-end", { session: s.id, n: s.prompts, stopReason });
					const usage = s.usage;
					s.usage = undefined;
					send({
						id: m.id,
						result: usage ? { stopReason, usage } : { stopReason },
					});
				})
				.catch((e) =>
					send({
						id: m.id,
						error: {
							code: -32603,
							message: String(e?.message ?? e),
							...(e?.rpcData ? { data: e.rpcData } : {}),
						},
					}),
				);
			return;
		}
		case "session/cancel": {
			const s = sessions.get(m.params.sessionId);
			if (s) s.cancelled = true;
			log("cancel", { session: m.params.sessionId });
			return;
		}
		default:
			if (m.id !== undefined)
				send({
					id: m.id,
					error: { code: -32601, message: `method not found: ${m.method}` },
				});
	}
}

const dec = new TextDecoder();
let buf = "";
for await (const chunk of Bun.stdin.stream()) {
	buf += dec.decode(chunk, { stream: true });
	let i = buf.indexOf("\n");
	while (i >= 0) {
		const line = buf.slice(0, i).trim();
		buf = buf.slice(i + 1);
		if (line) handle(JSON.parse(line));
		i = buf.indexOf("\n");
	}
}
log("stdin-closed");
// A process that takes a while to exit after its input closes, so a test can act during a stop.
if (flag("slow-exit")) await sleep(500);
