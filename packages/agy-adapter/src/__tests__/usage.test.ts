import { afterAll, describe, expect, test } from "bun:test";
import {
	adapterLog,
	assistant,
	type Env,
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

// Claude Code reads the final message_delta usage as the size of its context: it compacted the conversation once that
// passed its window (1,000,000 for this route) in a 2026-12-08 run against a local fake endpoint. agy's turn totals
// sum every model call in the turn, so a long turn would pass that while agy's real context is far smaller.
describe("token usage", () => {
	test("reports agy's context as input and agy's output tokens", async () => {
		const env = mk();
		const ws = makeProject(env, "u1", SID("u1"));
		const r = await post(env, SID("u1"), mainBody(ws, [user("USAGE please")]));
		expect(r.status).toBe(200);
		expect(r.usage).toEqual({ input_tokens: 20500, output_tokens: 248 });
	});

	test("logs the turn's full consumption for the operator", async () => {
		const env = mk();
		const ws = makeProject(env, "u2", SID("u2"));
		await post(env, SID("u2"), mainBody(ws, [user("USAGE please")]));
		const result = adapterLog(env).find(
			(e) => e.ev === "prompt-result" && e.usage,
		);
		expect(result?.usage).toEqual({
			inputTokens: 19848,
			outputTokens: 248,
			cachedReadTokens: 15572,
			cachedWriteTokens: 0,
			thoughtTokens: 154,
			totalTokens: 35668,
			contextUsed: 20500,
			contextSize: 1048576,
		});
	});

	test("keeps the session's last known context when a turn sends no context update", async () => {
		const env = mk();
		const ws = makeProject(env, "u3", SID("u3"));
		await post(env, SID("u3"), mainBody(ws, [user("USAGE please")]));
		const r = await post(
			env,
			SID("u3"),
			mainBody(ws, [
				user("USAGE please"),
				assistant("usage turn done."),
				user("USAGENOCTX again"),
			]),
		);
		expect(r.status).toBe(200);
		expect(r.usage).toEqual({ input_tokens: 20500, output_tokens: 248 });
	});

	test("reports no input when agy never said how full its context is", async () => {
		const env = mk();
		const ws = makeProject(env, "u4", SID("u4"));
		const r = await post(
			env,
			SID("u4"),
			mainBody(ws, [user("USAGENOCTX please")]),
		);
		expect(r.usage).toEqual({ input_tokens: 0, output_tokens: 248 });
	});

	test("estimates output when agy sends no usage", async () => {
		const env = mk();
		const ws = makeProject(env, "u5", SID("u5"));
		const r = await post(env, SID("u5"), mainBody(ws, [user("hello there")]));
		expect(r.status).toBe(200);
		expect(r.usage?.input_tokens ?? 0).toBe(0);
		expect(r.usage?.output_tokens).toBe(Math.ceil(r.text.length / 4));
	});
});
