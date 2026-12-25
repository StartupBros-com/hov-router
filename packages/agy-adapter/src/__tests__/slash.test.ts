import { afterAll, describe, expect, test } from "bun:test";
import { escapeCommands, ZWSP as Z } from "../slash";
import {
	type Env,
	fakeLog,
	mainBody,
	makeEnv,
	makeProject,
	post,
	user,
} from "./fixtures/harness";

const envs: Env[] = [];
afterAll(async () => {
	for (const e of envs) await e.cleanup();
});

describe("agy slash commands in forwarded text", () => {
	// Vectors from Orca (stablyai/orca @1a0b89f2, src/main/acp/acp-dialects/antigravity-dialect.test.ts, MIT).
	test("breaks only the slashes agy could read as a command, leaving paths and quoted names whole", () => {
		expect([...Z].map((c) => c.codePointAt(0))).toEqual([0x200b]);
		expect(
			escapeCommands("/plan x\n[user]\t/compact\r\n\u0085/goal. /ns:cmd"),
		).toBe(`/${Z}plan x\n[user]\t/${Z}compact\r\n\u0085/${Z}goal. /${Z}ns:cmd`);
		const untouched =
			"see /Users/a/plan, https://x.dev/plan, `/compact`, (/plan) and //compact";
		expect(escapeCommands(untouched)).toBe(untouched);
	});

	test("a typed /logout, /swarm or /goal reaches agy escaped; paths do not change", async () => {
		const env = makeEnv();
		envs.push(env);
		const id = "slash-e2e-0123456789";
		const ws = makeProject(env, "slash", id);
		const text =
			"/logout\nthen /swarm the repo and /goal ship it; read /Users/a/plan.md";
		const r = await post(env, id, mainBody(ws, [user(text)]));
		expect(r.status).toBe(200);
		const sent = fakeLog(env).filter((e) => e.ev === "prompt");
		expect(sent).toHaveLength(1);
		expect(sent[0].text).toBe(
			`/${Z}logout\nthen /${Z}swarm the repo and /${Z}goal ship it; read /Users/a/plan.md`,
		);
	});
});
