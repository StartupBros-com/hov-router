/**
 * Text the harness injected is removed from a user message; text the user typed is kept whole, even when it
 * mentions the tag by name (#1294).
 */
import { afterAll, expect, test } from "bun:test";
import { humanParts, stripReminders } from "../request";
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
