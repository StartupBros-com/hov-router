import { afterAll, describe, expect, test } from "bun:test";
import {
	adapterLog,
	askId,
	assistant,
	type Env,
	fakeLog,
	mainBody,
	makeEnv,
	makeProject,
	post,
	promptsWith,
	user,
} from "./fixtures/harness";

const envs: Env[] = [];
afterAll(async () => {
	for (const e of envs) await e.cleanup();
});

let n = 0;
const setup = (label: string) => {
	const env = makeEnv();
	envs.push(env);
	const id = `side-${label}-${++n}-0123456789`;
	const ws = makeProject(env, label, id);
	return { env, id, ws };
};

// Claude Code 2.1.339's away summary, as it reached agy on 2026-12-08 (agy step 145): the instruction, then the
// advisor line Claude Code appends to side requests, as separate text blocks of one user message.
const RECAP =
	"The user stepped away and is coming back. Recap in under 40 words, 1-2 plain sentences, no markdown. Lead with the overall goal and current task, then the one next action. Skip root-cause narrative, fix internals, secondary to-dos, and em-dash tangents.";
const ADVISOR_LINE = "Never consult the advisor tool.";

// Ultracode attaches Claude Code's bundled workflow-authoring skill to every user turn as its own text block.
const WORKFLOW_BODY = [
	"# Workflow authoring reference",
	"",
	"A workflow structures work across many agents — to be comprehensive (decompose and cover in parallel).",
	"Every script must begin with `export const meta = {...}`.",
].join("\n");
const TYPED_WORKFLOW = [
	"<command-message>workflow-authoring</command-message>",
	"<command-name>/workflow-authoring</command-name>",
	"<command-args></command-args>",
].join("\n");
// The block Claude Code puts before that attachment, as recorded in its wire requests from 2.1.336 to 2.1.340: a
// loaded skill, named without the slash a typed command carries.
const LOADED_WORKFLOW = [
	"<command-message>workflow-authoring</command-message>",
	"<command-name>workflow-authoring</command-name>",
	"<skill-format>true</skill-format>",
	"",
].join("\n");

const prompts = (env: Env) => fakeLog(env).filter((e) => e.ev === "prompt");

describe("Claude Code's away-summary recap", () => {
	test("is answered locally from the conversation and never reaches the agent", async () => {
		const { env, id, ws } = setup("recap");
		const first = user("build the parser for the config files");
		const r1 = await post(env, id, mainBody(ws, [first]));
		expect(r1.status).toBe(200);
		const recap = await post(
			env,
			id,
			mainBody(ws, [first, assistant(r1.text), user(RECAP, ADVISOR_LINE)]),
		);
		expect(recap.status).toBe(200);
		expect(recap.events.at(-1)).toBe("message_stop");
		expect(recap.text).toContain("build the parser for the config files");
		expect(recap.text).toContain("FAKE prompt #1");
		expect(recap.text.split(/\s+/).filter(Boolean).length).toBeLessThanOrEqual(
			40,
		);
		expect(prompts(env)).toHaveLength(1);
		expect(promptsWith(env, "stepped away")).toBe(0);
		expect(adapterLog(env).some((e) => e.kind === "recap-local")).toBe(true);
	});

	test("leaves a pending permission card pending, so the user's real answer still settles it", async () => {
		const { env, id, ws } = setup("recap-perm");
		const first = user("RUN npm test");
		const r1 = await post(env, id, mainBody(ws, [first]));
		expect(askId(r1.text)).not.toBeNull();
		const recap = await post(
			env,
			id,
			mainBody(ws, [first, assistant(r1.text), user(RECAP, ADVISOR_LINE)]),
		);
		expect(recap.status).toBe(200);
		expect(fakeLog(env).filter((e) => e.ev === "command-ran")).toHaveLength(0);
		const r2 = await post(
			env,
			id,
			mainBody(ws, [first, assistant(r1.text), user("1")]),
		);
		expect(r2.status).toBe(200);
		expect(r2.text).toContain("answered permission request");
		expect(fakeLog(env).filter((e) => e.ev === "command-ran")).toHaveLength(1);
		expect(promptsWith(env, "stepped away")).toBe(0);
	});

	test("quotes the reply's prose, not its status lines, diffs or command output", async () => {
		const { env, id, ws } = setup("recap-tools");
		const first = user("add subtract to calc.py");
		const r1 = await post(env, id, mainBody(ws, [user("THOUGHTS")]));
		// sent back as Claude Code keeps it: thinking blocks (unsigned on this route) between text blocks
		const reply = {
			role: "assistant",
			content: r1.blocks.map((b) =>
				b.type === "thinking"
					? { type: "thinking", thinking: b.text, signature: "" }
					: { type: "text", text: b.text },
			),
		};
		const recap = await post(
			env,
			id,
			mainBody(ws, [first, reply, user(RECAP, ADVISOR_LINE)]),
		);
		expect(recap.status).toBe(200);
		expect(recap.text).toContain(
			"Antigravity's last reply: Added subtract and its test.",
		);
		expect(recap.text).not.toContain("tests passed");
		expect(recap.text).not.toContain("subtract(a, b)");
	});

	test("a user message that only quotes the recap sentence still goes to the agent", async () => {
		const { env, id, ws } = setup("recap-quoted");
		const text = `What does this prompt do? ${RECAP}`;
		const r = await post(env, id, mainBody(ws, [user(text)]));
		expect(r.status).toBe(200);
		expect(r.text).toContain("FAKE prompt #1");
		expect(promptsWith(env, "What does this prompt do?")).toBe(1);
	});

	test("away-summary recap merged after a previously delivered turn is still answered locally", async () => {
		const { env, id, ws } = setup("recap-merged");
		const r1 = await post(env, id, mainBody(ws, [user("continue")]));
		expect(r1.status).toBe(200);
		// Simulate Claude Code merging the prior turn's text block ahead of the away-summary recap at the same index.
		const recap = await post(
			env,
			id,
			mainBody(ws, [user("continue", RECAP, ADVISOR_LINE)]),
		);
		expect(recap.status).toBe(200);
		expect(prompts(env)).toHaveLength(1);
		expect(promptsWith(env, "stepped away")).toBe(0);
		expect(adapterLog(env).some((e) => e.kind === "recap-local")).toBe(true);
	});

	test("strips stacked markdown/ordinal headings, skips synthetic API Error turns, and walks past repeated continue retries", async () => {
		const { env, id, ws } = setup("recap-hardened");
		const recap = await post(
			env,
			id,
			mainBody(ws, [
				user("audit the model backup strategy across storage nodes"),
				assistant(
					"### 1. What DeepSeek model we are running now\n\nAssuming DeepSeek-V4.1: mac-studio serves the 4-bit quant.",
				),
				user("continue", "continue", "continue"),
				assistant(
					"API Error: 409 non-streaming requests are not supported on the Antigravity route",
				),
				user(RECAP, ADVISOR_LINE),
			]),
		);
		expect(recap.status).toBe(200);
		expect(recap.text).toContain(
			"audit the model backup strategy across storage nodes",
		);
		expect(recap.text).toContain("What DeepSeek model we are running now");
		expect(recap.text).not.toContain("continue continue");
		expect(recap.text).not.toContain("last reply: 1.");
		expect(recap.text).not.toContain("API Error:");
		expect(recap.text.split(/\s+/).filter(Boolean).length).toBeLessThanOrEqual(
			40,
		);
		expect(prompts(env)).toHaveLength(0);
	});

	test("away-summary recap merged after an undelivered failed turn is still answered locally and surfaces that prompt", async () => {
		const { env, id, ws } = setup("recap-undelivered-merged");
		const recap = await post(
			env,
			id,
			mainBody(ws, [
				user("initial setup"),
				assistant("Setup complete and verified."),
				user(
					"back up the weights to disk3 before Hugging Face pulls them",
					"continue",
					RECAP,
					ADVISOR_LINE,
				),
			]),
		);
		expect(recap.status).toBe(200);
		expect(recap.text).toContain("back up the weights to disk3");
		expect(recap.text).toContain("Setup complete and verified.");
		expect(recap.text).not.toContain("stepped away");
		expect(recap.text).not.toContain("advisor tool");
		expect(prompts(env)).toHaveLength(0);
	});

	test("a user message that only quotes the compaction sentence mid-sentence still goes to the agent", async () => {
		const { env, id, ws } = setup("compact-quoted");
		const text =
			'Explain why "Your task is to create a detailed summary of the conversation" appeared in logs.';
		const r = await post(env, id, mainBody(ws, [user(text)]));
		expect(r.status).toBe(200);
		expect(r.text).toContain("FAKE prompt #1");
		expect(promptsWith(env, "Explain why")).toBe(1);
		expect(adapterLog(env).some((e) => e.ev === "compaction-local")).toBe(
			false,
		);
	});

	test("compaction merged after a previously delivered turn is still answered locally", async () => {
		const { env, id, ws } = setup("compact-merged");
		const r1 = await post(env, id, mainBody(ws, [user("continue")]));
		expect(r1.status).toBe(200);
		const comp = await post(
			env,
			id,
			mainBody(ws, [
				user(
					"continue",
					"CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.\nSummarize.",
				),
			]),
		);
		expect(comp.status).toBe(200);
		expect(prompts(env)).toHaveLength(1);
		expect(adapterLog(env).some((e) => e.ev === "compaction-local")).toBe(true);
	});
});

describe("ultracode's attached workflow manual", () => {
	test("is dropped from the prompt; the user's own text still reaches the agent", async () => {
		const { env, id, ws } = setup("wf-drop");
		const r = await post(
			env,
			id,
			mainBody(ws, [user("run git log --oneline -1", WORKFLOW_BODY)]),
		);
		expect(r.status).toBe(200);
		const sent = prompts(env);
		expect(sent).toHaveLength(1);
		expect(String(sent[0].text)).toContain("run git log --oneline -1");
		expect(String(sent[0].text)).not.toContain("Workflow authoring reference");
		const main = adapterLog(env).find((e) => e.kind === "main");
		expect(main.droppedAttachments).toBe(1);
		expect(main.humanChars).toBe("run git log --oneline -1".length);
	});

	test("is dropped with its loaded-skill wrapper, as Claude Code sends it", async () => {
		const { env, id, ws } = setup("wf-loaded");
		const typed = "tidy the alerts channel";
		const r = await post(
			env,
			id,
			mainBody(ws, [user(typed, LOADED_WORKFLOW, WORKFLOW_BODY)]),
		);
		expect(r.status).toBe(200);
		expect(promptsWith(env, "Workflow authoring reference")).toBe(0);
		expect(promptsWith(env, "skill-format")).toBe(0);
		const main = adapterLog(env).find((e) => e.kind === "main");
		expect(main.droppedAttachments).toBe(1);
		expect(main.humanChars).toBe(typed.length);
	});

	test("is kept when the user typed /workflow-authoring", async () => {
		const { env, id, ws } = setup("wf-typed");
		const r = await post(
			env,
			id,
			mainBody(ws, [user(TYPED_WORKFLOW, WORKFLOW_BODY)]),
		);
		expect(r.status).toBe(200);
		expect(promptsWith(env, "Workflow authoring reference")).toBe(1);
		const main = adapterLog(env).find((e) => e.kind === "main");
		expect(main.droppedAttachments ?? 0).toBe(0);
	});

	test("a message that is only the attachment is refused instead of sending the manual", async () => {
		const { env, id, ws } = setup("wf-only");
		const r = await post(env, id, mainBody(ws, [user(WORKFLOW_BODY)]));
		expect(r.status).toBe(409);
		expect(prompts(env)).toHaveLength(0);
	});
});
