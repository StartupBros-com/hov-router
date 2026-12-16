/**
 * After a compaction Claude Code's history is short again, so message positions restart. A message typed after it
 * with the same text at the same position as an answered one is a new prompt, not a replay of the old answer (#1288).
 */
import { afterAll, expect, test } from "bun:test";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { claudeProjectSlug } from "../workspace";
import {
	adapterLog,
	assistant,
	type Env,
	fakeLog,
	mainBody,
	makeEnv,
	makeProject,
	post,
	startIn,
	user,
} from "./fixtures/harness";

const COMPACT =
	"CRITICAL: Respond with TEXT ONLY. Do NOT call any tools. Your task is to create a detailed summary of the conversation so far.";
const CONTINUED =
	"This session is being continued from a previous conversation.";
const envs: Env[] = [];
afterAll(async () => {
	for (const e of envs) await e.cleanup();
});
const prompts = (env: Env) =>
	fakeLog(env).filter((e) => e.ev === "prompt").length;
const attaches = (env: Env) =>
	adapterLog(env).filter((e) => e.ev === "attach").length;

/** Two answered turns, then a compaction with its boundary in the transcript. Returns the summary text. */
async function compactedSession(env: Env, id: string, trigger: string) {
	const ws = makeProject(env, id.slice(0, 8), id);
	const transcript = join(
		env.claudeDir,
		"projects",
		claudeProjectSlug(ws),
		`${id}.jsonl`,
	);
	const r1 = await post(env, id, mainBody(ws, [user("start")]));
	const m2 = [user("start"), assistant(r1.text), user("add the tests")];
	const r2 = await post(env, id, mainBody(ws, m2));
	const c = await post(
		env,
		id,
		mainBody(ws, [...m2, assistant(r2.text), user(COMPACT)]),
	);
	const boundary = () =>
		appendFileSync(
			transcript,
			`${JSON.stringify({ type: "system", subtype: "compact_boundary", compactMetadata: { trigger }, timestamp: new Date().toISOString() })}\n`,
		);
	boundary();
	return { ws, summary: c.text, boundary };
}

for (const trigger of ["auto", "manual"]) {
	test(`${trigger} compaction: the same text at the same position is a new prompt`, async () => {
		const env = makeEnv({});
		envs.push(env);
		const id = `bnd-${trigger}-0123456789abcdef`;
		const { ws, summary } = await compactedSession(env, id, trigger);
		const before = prompts(env);
		const after = [
			user(`${CONTINUED}\n${summary}`),
			assistant("ok"),
			user("add the tests"),
		];
		const r4 = await post(env, id, mainBody(ws, after));
		expect(r4.status).toBe(200);
		expect(prompts(env)).toBe(before + 1);

		// The same request sent again is still the same turn: it attaches and sends nothing more.
		const attachedBefore = attaches(env);
		const again = await post(env, id, mainBody(ws, after), { retry: "1" });
		expect(again.status).toBe(200);
		expect(again.text).toBe(r4.text);
		expect(prompts(env)).toBe(before + 1);
		expect(attaches(env)).toBe(attachedBefore + 1);
	}, 30000);
}

test("a second compaction: the same text at the same position after it is a new prompt again", async () => {
	const env = makeEnv({});
	envs.push(env);
	const id = "bnd-twice-0123456789abcdef";
	const { ws, summary, boundary } = await compactedSession(env, id, "auto");
	const first = [
		user(`${CONTINUED}\n${summary}`),
		assistant("ok"),
		user("add the tests"),
	];
	const r4 = await post(env, id, mainBody(ws, first));
	const c2 = await post(
		env,
		id,
		mainBody(ws, [...first, assistant(r4.text), user(COMPACT)]),
	);
	boundary();
	expect(c2.text).not.toBe(summary);
	const before = prompts(env);
	const r6 = await post(
		env,
		id,
		mainBody(ws, [
			user(`${CONTINUED}\n${c2.text}`),
			assistant("ok"),
			user("add the tests"),
		]),
	);
	expect(r6.status).toBe(200);
	expect(prompts(env)).toBe(before + 1);
}, 30000);

test("after an adapter restart the same text at the same position is still a new prompt, not 'already dispatched'", async () => {
	const env = makeEnv({});
	envs.push(env);
	const id = "bnd-restart-0123456789abcdef";
	const { ws, summary } = await compactedSession(env, id, "auto");
	await env.adapter?.stop();
	startIn(env);
	const before = prompts(env);
	const r = await post(
		env,
		id,
		mainBody(ws, [
			user(`${CONTINUED}\n${summary}`),
			assistant("ok"),
			user("add the tests"),
		]),
	);
	expect(r.error?.message ?? "").not.toContain("already dispatched");
	expect(r.status).toBe(200);
	expect(prompts(env)).toBe(before + 1);
}, 30000);

test("with no compaction, the same request sent again still attaches to its turn", async () => {
	const env = makeEnv({});
	envs.push(env);
	const id = "bnd-plain-0123456789abcdef";
	const ws = makeProject(env, "bplain", id);
	const r1 = await post(env, id, mainBody(ws, [user("start")]));
	const before = prompts(env);
	const again = await post(env, id, mainBody(ws, [user("start")]), {
		retry: "1",
	});
	expect(again.text).toBe(r1.text);
	expect(prompts(env)).toBe(before);
}, 30000);
