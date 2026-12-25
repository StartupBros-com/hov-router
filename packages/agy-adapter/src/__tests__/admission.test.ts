import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	addTranscript,
	assistant,
	type Env,
	fakeLog,
	mainBody,
	makeEnv,
	makeProject,
	post,
	user,
} from "./fixtures/harness";

const envs: Env[] = [];
const mk = (...a: Parameters<typeof makeEnv>) => {
	const e = makeEnv(...a);
	envs.push(e);
	return e;
};
afterAll(async () => {
	for (const e of envs) await e.cleanup();
});

const SID = (n: string) => `sess-${n}-0123456789`;

describe("workspace admission", () => {
	test("serves a project under the roots when its transcript exists", async () => {
		const env = mk();
		const ws = makeProject(env, "alpha", SID("ok"));
		const r = await post(env, SID("ok"), mainBody(ws, [user("hello there")]));
		expect(r.status).toBe(200);
		expect(r.text).toContain("FAKE prompt #1");
	});

	test("refuses a folder outside the project roots", async () => {
		const env = mk({ projectRoots: [] });
		env.cfg.projectRoots = [join(env.home, "only-here")];
		mkdirSync(env.cfg.projectRoots[0], { recursive: true });
		const ws = makeProject(env, "elsewhere", SID("out"));
		const r = await post(env, SID("out"), mainBody(ws, [user("hi")]));
		expect(r.status).toBe(409);
		// 409 + x-should-retry: false, never 400: Claude Code answers a 400 with a six-request feature-fallback ladder.
		expect(r.headers["x-should-retry"]).toBe("false");
		expect(r.error?.type).toBe("invalid_request_error");
		expect(r.error?.message).toContain("outside the adapter's project roots");
		expect(fakeLog(env).filter((e) => e.ev === "prompt")).toHaveLength(0);
	});

	test("refuses a folder that does not exist", async () => {
		const env = mk();
		const r = await post(
			env,
			SID("none"),
			mainBody(join(env.projects, "nope"), [user("hi")]),
		);
		expect(r.status).toBe(409);
		expect(r.error?.message).toContain("does not exist");
	});

	test("refuses the home folder itself (a root is never a workspace)", async () => {
		const env = mk();
		addTranscript(env, env.home, SID("home"));
		const r = await post(env, SID("home"), mainBody(env.home, [user("hi")]));
		expect(r.status).toBe(409);
		expect(r.error?.message).toContain("or is a root itself");
	});

	test("refuses a symlink that escapes the roots", async () => {
		const env = mk();
		const outside = join(env.root, "outside");
		mkdirSync(outside);
		const link = join(env.projects, "link");
		symlinkSync(outside, link);
		addTranscript(env, link, SID("sym"));
		const r = await post(env, SID("sym"), mainBody(link, [user("hi")]));
		expect(r.status).toBe(409);
		expect(r.error?.message).toContain("outside the adapter's project roots");
	});

	test("refuses a request that names no project folder", async () => {
		const env = mk();
		const body = mainBody("/x", [user("hi")]);
		body.system = [{ type: "text", text: "You are Claude Code" }];
		const r = await post(env, SID("nodir"), body);
		expect(r.status).toBe(409);
		expect(r.error?.message).toContain(
			"does not name Claude Code's project folder",
		);
	});

	test("a conversation stays bound to its folder; a later turn naming another folder is refused", async () => {
		const env = mk();
		const a = makeProject(env, "first", SID("bind"));
		const b = makeProject(env, "second", SID("bind"));
		const r1 = await post(env, SID("bind"), mainBody(a, [user("one")]));
		expect(r1.status).toBe(200);
		const r2 = await post(
			env,
			SID("bind"),
			mainBody(b, [user("one"), assistant(r1.text), user("two")]),
		);
		expect(r2.status).toBe(409);
		expect(r2.error?.message).toContain("is bound to");
		expect(fakeLog(env).filter((e) => e.ev === "prompt")).toHaveLength(1);
	});

	test("the binding survives an adapter restart", async () => {
		const env = mk();
		const a = makeProject(env, "first", SID("persist"));
		const b = makeProject(env, "second", SID("persist"));
		const r1 = await post(env, SID("persist"), mainBody(a, [user("one")]));
		expect(r1.status).toBe(200);
		await env.adapter?.stop();
		const { startIn } = await import("./fixtures/harness");
		startIn(env);
		const r2 = await post(
			env,
			SID("persist"),
			mainBody(b, [user("one"), assistant(r1.text), user("two")]),
		);
		expect(r2.status).toBe(409);
		expect(r2.error?.message).toContain("is bound to");
	});
});

describe("host binding", () => {
	test("refuses a conversation with no Claude Code transcript on this host", async () => {
		const env = mk();
		const ws = makeProject(env, "alpha"); // no transcript
		const r = await post(env, SID("notx"), mainBody(ws, [user("hi")]));
		expect(r.status).toBe(409);
		expect(r.error?.message).toContain("no Claude Code transcript");
		expect(fakeLog(env).filter((e) => e.ev === "prompt")).toHaveLength(0);
	});

	test("a transcript that appears within the wait is accepted", async () => {
		const env = mk({ transcriptWaitMs: 1500 });
		const ws = makeProject(env, "late");
		setTimeout(() => addTranscript(env, ws, SID("late")), 200);
		const r = await post(env, SID("late"), mainBody(ws, [user("hi")]));
		expect(r.status).toBe(200);
	});

	test("a transcript under another config dir counts when that dir is configured", async () => {
		const env = mk();
		const other = join(env.root, "other-claude");
		mkdirSync(other);
		env.cfg.claudeConfigDirs = [env.claudeDir, other];
		const ws = makeProject(env, "multi");
		const slugDir = join(other, "projects", ws.replace(/[^a-zA-Z0-9]/g, "-"));
		mkdirSync(slugDir, { recursive: true });
		writeFileSync(join(slugDir, `${SID("multi")}.jsonl`), "{}\n");
		const r = await post(env, SID("multi"), mainBody(ws, [user("hi")]));
		expect(r.status).toBe(200);
	});

	test("host binding off serves without a transcript", async () => {
		const env = mk({ hostBinding: "off" });
		const ws = makeProject(env, "off");
		const r = await post(env, SID("off"), mainBody(ws, [user("hi")]));
		expect(r.status).toBe(200);
	});

	test("a session id that could climb out of the projects folder is refused", async () => {
		const env = mk();
		const ws = makeProject(env, "trav");
		const r = await post(env, "../../etc/passwd", mainBody(ws, [user("hi")]));
		expect(r.status).toBe(409);
		expect(r.error?.message).toContain("plausible session id");
	});
});

describe("request admission", () => {
	test("a wrong or missing API key is refused before anything else", async () => {
		const env = mk();
		const ws = makeProject(env, "key", SID("key"));
		const r = await post(env, SID("key"), mainBody(ws, [user("hi")]), {
			key: "wrong-wrong-wrong-wrong-xx",
		});
		expect(r.status).toBe(401);
	});

	test("non-streaming requests are refused before dispatch", async () => {
		const env = mk();
		const ws = makeProject(env, "ns", SID("ns"));
		const r = await post(
			env,
			SID("ns"),
			mainBody(ws, [user("hi")], { stream: false }),
		);
		expect(r.status).toBe(409);
		expect(fakeLog(env).filter((e) => e.ev === "prompt")).toHaveLength(0);
	});

	test("a request with no tools is refused (fail closed)", async () => {
		const env = mk();
		const ws = makeProject(env, "notools", SID("notools"));
		const noTools = mainBody(ws, [user("hi")], { tools: [] });
		const r = await post(env, SID("notools"), noTools);
		expect(r.status).toBe(409);
		expect(r.error?.message).toContain(
			"not supported on the Antigravity route",
		);
		expect(fakeLog(env).filter((e) => e.ev === "prompt")).toHaveLength(0);
	});
});

// Request shapes captured from Claude Code 2.1.339 on 2026-12-08, against a local fake Messages endpoint: the
// billing line Claude Code puts first in the system prompt, and the identity line after it. Interactive main
// threads say "You are Claude Code"; headless `claude -p` main threads and every subagent use the Agent SDK line,
// so the identity line cannot tell a headless main thread from a subagent. Only subagents carry the markers.
const billing = (entrypoint: string, extra = "") =>
	`x-anthropic-billing-header: cc_version=2.1.339.abc; cc_entrypoint=${entrypoint};${extra}`;
const SDK_IDENTITY =
	"You are a Claude agent, built on Anthropic's Claude Agent SDK.";
const CLI_IDENTITY =
	"You are Claude Code, Anthropic's official CLI for Claude.";
const SUBAGENT_PROMPT =
	"You are an agent for Claude Code, Anthropic's official CLI for Claude.";
const withSystem = (ws: string, lines: string[]) => {
	const body = mainBody(ws, [user("hi")]);
	body.system = [
		...lines.map((text) => ({ type: "text", text })),
		{
			type: "text",
			text: `# Environment\n - Primary working directory: ${ws}`,
		},
	];
	return body;
};

describe("main thread or subagent", () => {
	test("a headless `claude -p` main thread is served", async () => {
		const env = mk();
		const ws = makeProject(env, "headless", SID("headless"));
		const r = await post(
			env,
			SID("headless"),
			withSystem(ws, [billing("sdk-cli"), SDK_IDENTITY]),
		);
		expect(r.status).toBe(200);
		expect(fakeLog(env).filter((e) => e.ev === "prompt")).toHaveLength(1);
	});

	test("a subagent is refused by Claude Code's own markers, whatever its identity line says", async () => {
		const env = mk();
		const ws = makeProject(env, "sub", SID("sub"));
		const cases: Array<{ lines: string[]; headers?: Record<string, string> }> =
			[
				// The shape Claude Code sends for a subagent, interactive or headless.
				{
					lines: [
						billing("cli", " cc_is_subagent=true;"),
						SDK_IDENTITY,
						SUBAGENT_PROMPT,
					],
					headers: { "x-claude-code-agent-id": "a0123456789abcdef" },
				},
				// Each marker alone is enough, even beside the interactive identity line.
				{
					lines: [billing("cli"), CLI_IDENTITY],
					headers: { "x-claude-code-agent-id": "a0123456789abcdef" },
				},
				{
					lines: [billing("cli"), CLI_IDENTITY],
					headers: { "x-claude-code-parent-agent-id": "a0123456789abcdef" },
				},
				{ lines: [billing("sdk-cli", " cc_is_subagent=true;"), CLI_IDENTITY] },
			];
		for (const c of cases) {
			const r = await post(env, SID("sub"), withSystem(ws, c.lines), {
				headers: c.headers,
			});
			expect(r.status).toBe(409);
			expect(r.error?.message).toContain(
				"not supported on the Antigravity route",
			);
		}
		expect(fakeLog(env).filter((e) => e.ev === "prompt")).toHaveLength(0);
	});
});

describe("local answers", () => {
	test("a title request is answered locally and never reaches Antigravity", async () => {
		const env = mk();

		const body = {
			model: "gemini-4-neon",
			stream: true,
			system: "Generate a title",
			messages: [
				user("<session>\nFix the login bug in auth.ts please\n</session>"),
			],
			output_config: {
				format: {
					type: "json_schema",
					schema: { properties: { title: { type: "string" } } },
				},
			},
		};
		const r = await post(env, SID("title"), body);
		expect(r.status).toBe(200);
		expect(JSON.parse(r.text).title).toBe("Fix the login bug in auth");
		expect(fakeLog(env)).toHaveLength(0); // no agent process was started
	});
});
