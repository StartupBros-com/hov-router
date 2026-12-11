import { afterAll, describe, expect, test } from "bun:test";
import { estimateRequestTokens } from "../request";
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

// Claude Code reads the final message_delta usage as the size of its own context and compacts its conversation when
// that nears the model's window. agy keeps the real context in its own session and trims it itself, so input is the size
// of the request Claude Code sent, never agy's figure: reporting agy's context (up to 515k) made Claude Code compact a
// 33k-65k history every 10-35 minutes.
describe("token usage", () => {
	test("reports the request's own size as input and agy's output tokens", async () => {
		const env = mk();
		const ws = makeProject(env, "u1", SID("u1"));
		const body = mainBody(ws, [user("USAGE please")]);
		const r = await post(env, SID("u1"), body);
		expect(r.status).toBe(200);
		expect(r.usage).toEqual({
			input_tokens: estimateRequestTokens(body),
			output_tokens: 248,
		});
		// agy reported 20500 tokens of context for this turn
		expect(r.usage?.input_tokens).toBeLessThan(1000);
	});

	test("grows with Claude Code's history, whatever agy's context says", async () => {
		const env = mk();
		const ws = makeProject(env, "u3", SID("u3"));
		await post(env, SID("u3"), mainBody(ws, [user("USAGE please")]));
		const long = "a long earlier answer. ".repeat(10_000);
		const r = await post(
			env,
			SID("u3"),
			mainBody(ws, [
				user("USAGE please"),
				assistant(long),
				user("USAGENOCTX again"),
			]),
		);
		expect(r.status).toBe(200);
		expect(r.usage?.input_tokens).toBeGreaterThan(long.length / 4);
		expect(r.usage?.input_tokens).not.toBe(20500);
		expect(r.usage?.output_tokens).toBe(248);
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

	test("estimates output when agy sends no usage", async () => {
		const env = mk();
		const ws = makeProject(env, "u5", SID("u5"));
		const body = mainBody(ws, [user("hello there")]);
		const r = await post(env, SID("u5"), body);
		expect(r.status).toBe(200);
		expect(r.usage?.input_tokens).toBe(estimateRequestTokens(body));
		expect(r.usage?.output_tokens).toBe(Math.ceil(r.text.length / 4));
	});
});

describe("estimateRequestTokens", () => {
	test("counts system, tools, text, tool calls and results, and images at a fixed size", () => {
		const img = {
			type: "image",
			source: { type: "base64", data: "x".repeat(400_000) },
		};
		const n = estimateRequestTokens({
			system: [{ type: "text", text: "s".repeat(400) }],
			tools: [{ name: "Bash", input_schema: { type: "object" } }],
			messages: [
				{
					role: "user",
					content: [{ type: "text", text: "u".repeat(800) }, img],
				},
				{
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "t".repeat(400) },
						{
							type: "tool_use",
							id: "1",
							name: "Bash",
							input: { command: "ls" },
						},
					],
				},
				{
					role: "user",
					content: [
						{
							type: "tool_result",
							tool_use_id: "1",
							content: [{ type: "text", text: "r".repeat(400) }],
						},
					],
				},
			],
		});
		// 400 + 800 + 400 + 400 characters of text is 500 tokens; the image counts 1600, not its 100k-token base64
		expect(n).toBeGreaterThan(500 + 1600);
		expect(n).toBeLessThan(500 + 1600 + 100);
	});
});
