/**
 * Text the harness injected is removed from a user message; text the user typed is kept whole, even when it
 * mentions the tag by name (#1294).
 */
import { afterAll, expect, test } from "bun:test";
import { stripReminders } from "../request";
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
