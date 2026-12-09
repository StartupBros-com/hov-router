import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	askId,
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
// biome-ignore lint/suspicious/noExplicitAny: recorded ACP frames.
type J = Record<string, any>;

// Claude Code shows a thinking block collapsed ("Thought for 2s") and a text block as markdown (render lab, round 3,
// 2026-12-08). agy's thoughts go in thinking blocks and every tool gets one line when it finishes.
describe("how a turn is shown", () => {
	test("thoughts become thinking blocks; tools become one line each, with an edit's diff and a command's output", async () => {
		const env = mk();
		const ws = makeProject(env, "d1", SID("d1"));
		const r = await post(env, SID("d1"), mainBody(ws, [user("THOUGHTS")]));
		expect(r.status).toBe(200);
		expect(r.blocks).toEqual([
			{
				type: "thinking",
				text: "**Reading the file**\n\nI need to see calc.py first.",
			},
			// names are escaped so markdown shows them as written
			{ type: "text", text: "› Read calc.py, test\\_calc.py\n" },
			{ type: "thinking", text: "**Adding subtract**\n\nNow the edit." },
			{
				type: "text",
				text: [
					"› Edited calc.py",
					"```diff",
					"      return a + b",
					"+ ",
					"+ def subtract(a, b):",
					"+     return a - b",
					"```",
					"› Ran `python3 test_calc.py`",
					"```",
					"All tests passed",
					"```",
					"",
					"Added subtract and its test.",
				].join("\n"),
			},
		]);
		// each thinking block ends with an empty signature, then stops
		const sigs = r.events.filter((e) => e === "content_block_delta").length;
		expect(sigs).toBeGreaterThan(4);
		expect(r.events.filter((e) => e === "content_block_stop").length).toBe(4);
	});

	test("a command still running after the delay gets a Running line before its finished line", async () => {
		const env = mk();
		const ws = makeProject(env, "d2", SID("d2"));
		const r = await post(env, SID("d2"), mainBody(ws, [user("LONGCMD")]));
		expect(r.text).toBe(
			"› Running `make build` …\n› Ran `make build`\n```\nbuilt\n```\n\nBuilt.",
		);
	});

	test("a recorded agy session shows each of its tools once", async () => {
		const frames: J[] = readFileSync(
			join(import.meta.dir, "fixtures", "agy-1.5.26-turns.ndjson"),
			"utf8",
		)
			.split("\n")
			.filter(Boolean)
			.map((l) => JSON.parse(l));
		const finished = new Set(
			frames
				.filter(
					(f) =>
						f.sessionUpdate === "tool_call_update" &&
						(f.status === "completed" || f.status === "failed"),
				)
				.map((f) => f.toolCallId),
		);
		const thoughts = frames
			.filter((f) => f.sessionUpdate === "agent_thought_chunk")
			.map((f) => f.content.text)
			.join("");

		const env = mk();
		const ws = makeProject(env, "d3", SID("d3"));
		const r = await post(env, SID("d3"), mainBody(ws, [user("REPLAY126")]));
		expect(r.status).toBe(200);
		expect(r.thinking).toBe(thoughts);

		const lines = r.blocks
			.filter((b) => b.type === "text")
			.flatMap((b) => b.text.split("\n"))
			.filter((l) => l.startsWith("› "));
		const shown = lines.reduce(
			(n, l) =>
				n + (l.startsWith("› Read ") ? l.slice(7).split(", ").length : 1),
			0,
		);
		expect(finished.size).toBe(15);
		expect(shown).toBe(finished.size);
		// no per-status lines from before: a tool is shown once, when it ends
		expect(r.text).not.toMatch(/\((pending|in_progress)\)/);
	});

	test("an ask is answered from the history Claude Code sends back: thinking with an empty signature, then split text", async () => {
		const env = mk();
		const ws = makeProject(env, "d5", SID("d5"));
		const first = user("RUN npm test");
		const r1 = await post(env, SID("d5"), mainBody(ws, [first]));
		expect(askId(r1.text)).not.toBeNull();
		// Claude Code 2.1.340 echoes each block it was sent, in order (render lab round 4, 2026-12-09)
		const echoed = {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "Looking first.", signature: "" },
				...r1.blocks.map((b) =>
					b.type === "thinking"
						? { type: "thinking", thinking: b.text, signature: "" }
						: { type: "text", text: b.text },
				),
			],
		};
		const r2 = await post(
			env,
			SID("d5"),
			mainBody(ws, [first, echoed, user("1")]),
		);
		expect(r2.status).toBe(200);
		expect(r2.text).toContain("answered permission request");
		expect(r2.text).toContain("Ran (simulated, option allow): npm test");
	});

	test("a turn that fails after thinking and before any text still shows its error as text", async () => {
		const env = mk();
		const ws = makeProject(env, "d4", SID("d4"));
		const r = await post(env, SID("d4"), mainBody(ws, [user("THINKFAIL")]));
		expect(r.status).toBe(200);
		expect(r.blocks.map((b) => b.type)).toEqual(["thinking", "text"]);
		expect(r.thinking).toBe("Checking the files.");
		expect(r.error?.type).toBeDefined();
		// the error's own message is the text, since agy wrote none
		expect(r.text).toBe(r.error?.message);
		// both blocks stop before the error event
		const stops = r.events.filter((e) => e === "content_block_stop").length;
		expect(stops).toBe(2);
		expect(r.events.at(-1)).toBe("error");
	});
});
