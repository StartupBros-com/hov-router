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
		expect(r.status).toBe(400);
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
		expect(r.status).toBe(400);
		expect(r.error?.message).toContain("does not exist");
	});

	test("refuses the home folder itself (a root is never a workspace)", async () => {
		const env = mk();
		addTranscript(env, env.home, SID("home"));
		const r = await post(env, SID("home"), mainBody(env.home, [user("hi")]));
		expect(r.status).toBe(400);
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
		expect(r.status).toBe(400);
		expect(r.error?.message).toContain("outside the adapter's project roots");
	});

	test("refuses a request that names no project folder", async () => {
		const env = mk();
		const body = mainBody("/x", [user("hi")]);
		body.system = [{ type: "text", text: "You are Claude Code" }];
		const r = await post(env, SID("nodir"), body);
		expect(r.status).toBe(400);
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
		expect(r2.status).toBe(400);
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
		expect(r2.status).toBe(400);
		expect(r2.error?.message).toContain("is bound to");
	});
});

describe("host binding", () => {
	test("refuses a conversation with no Claude Code transcript on this host", async () => {
		const env = mk();
		const ws = makeProject(env, "alpha"); // no transcript
		const r = await post(env, SID("notx"), mainBody(ws, [user("hi")]));
		expect(r.status).toBe(400);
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
		expect(r.status).toBe(400);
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
		expect(r.status).toBe(400);
		expect(fakeLog(env).filter((e) => e.ev === "prompt")).toHaveLength(0);
	});

	test("a request that is not the main thread is refused (fail closed)", async () => {
		const env = mk();
		const ws = makeProject(env, "sub", SID("sub"));
		const sub = mainBody(ws, [user("hi")]);
		sub.system = [{ type: "text", text: "You are a file search specialist." }];
		const r = await post(env, SID("sub"), sub);
		expect(r.status).toBe(400);
		expect(r.error?.message).toContain(
			"not supported on the Antigravity route",
		);
		const noTools = mainBody(ws, [user("hi")], { tools: [] });
		expect((await post(env, SID("sub"), noTools)).status).toBe(400);
		expect(fakeLog(env).filter((e) => e.ev === "prompt")).toHaveLength(0);
	});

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
