/**
 * Text the harness injected is removed from a user message; text the user typed is kept whole, even when it
 * mentions the tag by name (#1294).
 */
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareHandoff } from "../history-sync";
import {
	compactionContinuationInMessage,
	humanParts,
	isRecap,
	stripReminders,
} from "../request";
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

const MENTION =
	"Our hook prints <system-reminder> into the log. Do NOT delete the log, just fix the hook.";

test("text after a literal <system-reminder> mention is kept", () => {
	const typed =
		"why does my prompt contain a <system-reminder> tag? please explain what it is for";
	expect(stripReminders(typed)).toContain("please explain what it is for");
	expect(stripReminders(MENTION)).toBe(MENTION);
});

test("a complete injected block is still removed", () => {
	expect(
		stripReminders("<system-reminder>hook note</system-reminder>\nfix the bug"),
	).toBe("\nfix the bug");
	expect(
		stripReminders(
			"fix it<system-reminder>a</system-reminder> now <system-reminder>b</system-reminder>",
		),
	).toBe("fix it now ");
});

test("an injected block and a typed mention in one message: the block goes, the typed text stays", () => {
	const both = `<system-reminder>ctx</system-reminder>\n${MENTION}`;
	expect(stripReminders(both).trim()).toBe(MENTION);
	const mentionFirst = `${MENTION}\n<system-reminder>ctx</system-reminder>`;
	expect(stripReminders(mentionFirst).trim()).toBe(MENTION);
});

// The shape Claude Code writes: each tag alone on its own line. This block's own text names the tag.
const NAMING_BLOCK =
	"<system-reminder>\nINJECTED_HEAD: notes inside <system-reminder> blocks are background context.\nINJECTED_TAIL\n</system-reminder>";

test("an injected block whose own text names the tag is removed whole", () => {
	expect(stripReminders(NAMING_BLOCK)).toBe("");
	expect(stripReminders(`fix the bug\n${NAMING_BLOCK}`)).toBe("fix the bug\n");
	expect(stripReminders(`${NAMING_BLOCK}\n${MENTION}`).trim()).toBe(MENTION);
});

test("a typed message that begins with the tag is kept whole", () => {
	const typed =
		"<system-reminder> keeps showing up in my prompt. What writes it?";
	expect(humanParts([{ type: "text", text: typed }]).parts).toEqual([typed]);
	// The other side of that choice: a block cut off before its closing tag cannot be told from typed words that
	// begin with the tag, so it reaches the agent as text.
	const cut = "<system-reminder>\nctx with no end";
	expect(humanParts([{ type: "text", text: cut }]).parts).toEqual([cut]);
});

// A reminder's own text is not escaped: it can hold either tag alone on a line. Each of these is laid out as Claude
// Code lays out a reminder, its first line the opening tag alone and its last line the closing tag alone.
const REMINDERS_HOLDING_A_TAG: Array<[string, string]> = [
	[
		"a closing tag alone on a line",
		"<system-reminder>\nhead\n</system-reminder>\nINJECTED_TAIL\n</system-reminder>",
	],
	[
		"an opening tag alone on a line",
		"<system-reminder>\nINJECTED_HEAD\nwrap a note with\n<system-reminder>\nmore\n</system-reminder>",
	],
	[
		"a closing line and then an opening line",
		"<system-reminder>\nhead\n</system-reminder>\nINJECTED_MIDDLE\n<system-reminder>\ntail\n</system-reminder>",
	],
];

test("a reminder block whose own text holds a tag is removed whole, as it was before #1315", () => {
	for (const [inside, reminder] of REMINDERS_HOLDING_A_TAG) {
		const { parts } = humanParts([
			{ type: "text", text: reminder },
			{ type: "text", text: "typed question" },
		]);
		expect([inside, parts]).toEqual([inside, ["typed question"]]);
	}
});

test("the agent gets none of a reminder block whose own text holds a tag", async () => {
	const env = makeEnv();
	envs.push(env);
	for (const [n, [, reminder]] of REMINDERS_HOLDING_A_TAG.entries()) {
		const id = `reminder-holds-tag-${n}-0123456789`;
		const ws = makeProject(env, `rh${n}`, id);
		await post(env, id, mainBody(ws, [user(reminder, "typed question")]));
	}
	const prompts = fakeLog(env)
		.filter((e) => e.ev === "prompt")
		.map((e) => e.text as string);
	expect(prompts).toEqual(REMINDERS_HOLDING_A_TAG.map(() => "typed question"));
});

test("a message sent as one string in that layout is dropped, as it was before #1315", () => {
	// The adapter reads a string as one block. Before #1315 it dropped any string that began with the tag.
	for (const [inside, reminder] of REMINDERS_HOLDING_A_TAG)
		expect([inside, humanParts(reminder).parts]).toEqual([inside, []]);
	// The cost: typed words between two reminders in one string go too, as they did then.
	expect(
		humanParts(
			"<system-reminder>\nnote\n</system-reminder>\ntyped question\n<system-reminder>\nnote\n</system-reminder>",
		).parts,
	).toEqual([]);
});

// In the requests captured so far a typed message is a text block of its own, and each reminder Claude Code writes
// is another. A block that neither begins with the opening tag nor ends with the closing one is therefore taken to
// hold no reminder, and is sent as typed (#1317).
const TYPED_WITH_TAGS_INSIDE = [
	// Mentions: two opening tags before two closing tags.
	"alpha <system-reminder> bravo <system-reminder> charlie </system-reminder> delta </system-reminder> echo",
	// A note pasted from a log, each tag on its own line.
	"My log shows this:\n<system-reminder>\nPASTED_NOTE\n</system-reminder>\nIs PASTED_NOTE where the hook writes?",
	// A pair inside a sentence.
	"what does <system-reminder>x</system-reminder> mean in your prompt?",
];

test("a typed block with reminder tags between its other words is kept as typed", () => {
	for (const typed of TYPED_WITH_TAGS_INSIDE) {
		const { parts } = humanParts([
			{ type: "text", text: NAMING_BLOCK },
			{ type: "text", text: typed },
			{ type: "text", text: "<system-reminder>\nINJECTED\n</system-reminder>" },
		]);
		expect(parts).toEqual([typed]);
	}
});

test("a reminder at the edge of a block that also holds typed words is removed, and the typed words stay", () => {
	const typed =
		"Is </system-reminder> the end of what <system-reminder> starts? I saw <system-reminder> twice.";
	// The second reminder names the opening tag in its own text: that tag is not left open for the typed
	// closing tag after the block to close.
	for (const reminder of [
		"<system-reminder>\nINJECTED\n</system-reminder>",
		NAMING_BLOCK,
	])
		for (const text of [`${reminder}\n${typed}`, `${typed}\n${reminder}`])
			expect(humanParts([{ type: "text", text }]).parts).toEqual([typed]);
});

test("known limit: in a block with a tag at its edge, a typed pair goes like a reminder", () => {
	// Nothing in the text tells whose pair it is. On a later turn Claude Code itself sends a pair typed at the start
	// of a message as a block of its own, the shape of the reminders it writes.
	const atStart = "<system-reminder>x</system-reminder> is in my prompt. Why?";
	expect(humanParts([{ type: "text", text: atStart }]).parts).toEqual([
		"is in my prompt. Why?",
	]);
	const atEnd =
		"My prompt has a <system-reminder> in it, and ends with <system-reminder>x</system-reminder>";
	expect(humanParts([{ type: "text", text: atEnd }]).parts).toEqual([
		"My prompt has a <system-reminder> in it, and ends with",
	]);
	// A message typed as a whole reminder-shaped block is dropped, as it was before #1294: the request carries
	// no mark of who wrote a block.
	const whole = "<system-reminder>\ntyped by the person\n</system-reminder>";
	expect(humanParts([{ type: "text", text: whole }]).parts).toEqual([]);
});

test("a compaction summary loses the reminder inside it and keeps the words around tags that do not pair", () => {
	// A block Claude Code writes with a reminder between other text. Its prose names the tags too: an opening
	// tag before the reminder and a closing tag after it, which are not a block and must not be paired.
	const head =
		"This session is being continued from a previous conversation that ran out of context.\nSUMMARY_HEAD: the tag <system-reminder> opens a block.";
	const tail =
		"SUMMARY_TAIL: a lone </system-reminder> closes one, and this line stays.";
	const summary = `${head}\n<system-reminder>\nINJECTED\n</system-reminder>\n${tail}`;
	const cleaned = compactionContinuationInMessage({
		role: "user",
		content: [{ type: "text", text: summary }],
	});
	expect(cleaned).toBe(`${head}\n\n${tail}`);
	expect(humanParts([{ type: "text", text: summary }]).parts).toEqual([
		`${head}\n\n${tail}`,
	]);
	// Known limit: an opening tag whose next tag is a closing tag is a block wherever it stands, so a summary
	// sentence that names the two in that order loses the words between them.
	const naming = `${head}\nThe code strips blocks between <system-reminder> and </system-reminder> tags; SUMMARY_WORDS_AFTER stay.`;
	expect(
		compactionContinuationInMessage({
			role: "user",
			content: [{ type: "text", text: naming }],
		}),
	).toBe(
		`${head}\nThe code strips blocks between  tags; SUMMARY_WORDS_AFTER stay.`,
	);
});

// Reminders in layouts Claude Code is not known to write. Each holds a whole block in its own text.
const PAIR = "<system-reminder>x</system-reminder>";
const OFF_LAYOUT_REMINDERS = [
	`<system-reminder>Context line one\nSee ${PAIR} for the shape\nINJECTED\n</system-reminder>`,
	`<system-reminder>\nNote. Example: ${PAIR} is a block.\nINJECTED\n</system-reminder> `,
	`<system-reminder>\r\nNote. Example: ${PAIR} is a block.\r\nINJECTED\r\n</system-reminder>\r`,
	`<system-reminder>INJECTED ${PAIR} end</system-reminder><system-reminder>second note</system-reminder>`,
	`<system-reminder>See ${PAIR}\nINJECTED\n</system-reminder>`,
];
const RECAP =
	"The user stepped away and is coming back. Recap in under 40 words, 1-2 plain sentences, no markdown.";

test("a reminder outside the written layout is removed whole, as a block of its own or beside typed words", () => {
	for (const reminder of OFF_LAYOUT_REMINDERS) {
		const sent = (text: string) => humanParts([{ type: "text", text }]).parts;
		expect(sent(reminder)).toEqual([]);
		expect(sent(`please fix the bug\n${reminder}`)).toEqual([
			"please fix the bug",
		]);
		expect(sent(`${reminder}\nplease fix the bug`)).toEqual([
			"please fix the bug",
		]);
		// The recap prompt behind it in the same block is still seen as one.
		expect(isRecap(sent(`${reminder}\n${RECAP}`))).toBe(true);
	}
});

test("a reminder at the edge of a block is removed whatever blank lines surround it", () => {
	const reminder = "<system-reminder>\nINJECTED\n</system-reminder>";
	for (const text of [
		`typed words\n${reminder}\n`,
		`\n${reminder}\ntyped words`,
		`typed words\r\n${reminder.replaceAll("\n", "\r\n")}\r\n`,
	])
		expect(humanParts([{ type: "text", text }]).parts).toEqual(["typed words"]);
});

test("typed text that begins or ends with a tag keeps the words between tags that are mentions", () => {
	const sent = (text: string) => humanParts([{ type: "text", text }]).parts;
	// Two opening tags before two closing tags, the text ending at the last one: "delta" stays.
	expect(
		sent(
			"alpha <system-reminder> bravo <system-reminder> charlie </system-reminder> delta </system-reminder>",
		),
	).toEqual(["alpha <system-reminder> bravo  delta </system-reminder>"]);
	expect(
		sent(
			"<system-reminder> bravo <system-reminder> charlie </system-reminder> delta </system-reminder> echo",
		),
	).toEqual(["<system-reminder> bravo  delta </system-reminder> echo"]);
	// The closing tag at the start and the opening tag at the end are not a block's edges: kept as typed.
	const backwards =
		"</system-reminder> then a pair <system-reminder>x</system-reminder> then <system-reminder>";
	expect(sent(backwards)).toEqual([backwards]);
});

test("known limit: a reminder between two typed parts of one block reaches the agent", () => {
	// No captured request holds this shape: in each of them a reminder is a block of its own. A block with
	// other text on both sides of its tags is kept as sent, so that a pasted note or a sentence naming both tags
	// keeps its words (#1317), and a reminder in that place would be kept with it.
	const text =
		"first typed part\n<system-reminder>\nINJECTED\n</system-reminder>\nsecond typed part";
	expect(humanParts([{ type: "text", text }]).parts).toEqual([text]);
});

test("the handoff digest strips a compaction summary once: words between tags the summary quotes stay", () => {
	// The summary quotes two opening tags before two closing tags. One strip takes the inner pair and leaves the
	// outer tags as text; a second strip would pair those and take "delta".
	const summary =
		'This session is being continued from a previous conversation that ran out of context.\nThe user asked about the text "alpha <system-reminder> bravo <system-reminder> charlie </system-reminder> delta </system-reminder> echo".';
	const tmpDir = mkdtempSync(join(tmpdir(), "handoff-once-"));
	try {
		const out = prepareHandoff({
			tmpDir,
			kh: "kh",
			key: "key",
			acpId: "acp",
			idx: 0,
			sessLastUserIndex: -1,
			justResetAfterCompaction: false,
			compactionResetReason: "remote-compaction",
			recoveredFromLostSession: false,
			messages: [
				{
					role: "user",
					content: [
						{ type: "text", text: summary },
						{ type: "text", text: "carry on with the fix" },
					],
				},
			],
			mergedToolResults: [],
			handoffMaxChars: 64000,
		});
		const path = /saved at ([^;]+);/.exec(out.pointer ?? "")?.[1] as string;
		expect(readFileSync(path, "utf8")).toContain(
			"alpha <system-reminder> bravo  delta </system-reminder> echo",
		);
	} finally {
		rmSync(tmpDir, { recursive: true, force: true });
	}
});

test("the agent gets a typed block with tags inside it as typed, and none of the reminder sent beside it", async () => {
	const env = makeEnv();
	envs.push(env);
	for (const [n, typed] of TYPED_WITH_TAGS_INSIDE.entries()) {
		const id = `reminder-inside-${n}-0123456789`;
		const ws = makeProject(env, `ri${n}`, id);
		await post(env, id, mainBody(ws, [user(NAMING_BLOCK, typed)]));
	}
	const prompts = fakeLog(env)
		.filter((e) => e.ev === "prompt")
		.map((e) => e.text as string);
	expect(prompts).toEqual(TYPED_WITH_TAGS_INSIDE);
});

test("a wrapper that follows an injected block in the same text is still dropped", () => {
	const wrappers = [
		"<command-name>/foo</command-name>\n<command-args>x</command-args>",
		"<local-command-caveat>Caveat: ignore</local-command-caveat>",
	];
	for (const wrapper of wrappers) {
		const text = `<system-reminder>\nctx\n</system-reminder>\n${wrapper}`;
		const { parts } = humanParts([
			{ type: "text", text },
			{ type: "text", text: "fix the bug" },
		]);
		expect(parts).toEqual(["fix the bug"]);
	}
});

test("the agent gets none of an injected block that names the tag, as its own text block or beside typed text", async () => {
	const env = makeEnv();
	envs.push(env);
	const cases: Array<[string, ReturnType<typeof user>]> = [
		["reminder-naming-own-0123456789", user(NAMING_BLOCK, "fix the bug")],
		["reminder-naming-with-0123456789", user(`fix the bug\n${NAMING_BLOCK}`)],
	];
	for (const [id, message] of cases) {
		const ws = makeProject(env, id.slice(0, 19), id);
		await post(env, id, mainBody(ws, [message]));
	}
	const prompts = fakeLog(env)
		.filter((e) => e.ev === "prompt")
		.map((e) => e.text as string);
	expect(prompts).toHaveLength(2);
	for (const sent of prompts) {
		expect(sent).toContain("fix the bug");
		expect(sent).not.toContain("INJECTED_");
		expect(sent).not.toContain("system-reminder");
	}
});

test("the agent receives the whole typed prompt that mentions <system-reminder>", async () => {
	const env = makeEnv();
	envs.push(env);
	const id = "reminder-mention-0123456789";
	const ws = makeProject(env, "rm", id);
	await post(env, id, mainBody(ws, [user(MENTION)]));
	expect(fakeLog(env).find((e) => e.ev === "prompt")?.text).toBe(MENTION);
});

test("the agent gets the typed text and not the injected block when one message carries both", async () => {
	const env = makeEnv();
	envs.push(env);
	const id = "reminder-both-0123456789";
	const ws = makeProject(env, "rb", id);
	await post(
		env,
		id,
		mainBody(ws, [
			user(`<system-reminder>ctx note</system-reminder>\n${MENTION}`),
		]),
	);
	const sent = fakeLog(env).find((e) => e.ev === "prompt")?.text as string;
	expect(sent).toContain(MENTION);
	expect(sent).not.toContain("ctx note");
});
