import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildConfig, DEFAULT_POLICY } from "../config";
import { buildHandoffDigest, DEFAULT_HANDOFF_MAX_CHARS } from "../handoff";
import { decide } from "../permissions";
import { keyHash } from "../state";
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

const envs: Env[] = [];
const mk = (o = {}) => {
	const e = makeEnv(o);
	envs.push(e);
	return e;
};
afterEach(async () => {
	while (envs.length) await envs.pop()?.cleanup();
});

const SID = (tag: string) => `handoff-${tag}-0000-0000-000000000001`;
const POINTER_RE =
	/^Earlier conversation context is saved at ([^\n;]+); read it if needed to answer the request below\.\n\n/;

describe("buildHandoffDigest (unit)", () => {
	test("strips reminder blocks, wrappers, ultracode workflow attachment, and thinking; keeps a typed block that names the tags; compacts tools and marks omitted media", () => {
		const messages = [
			{
				role: "user",
				content: [
					{
						type: "text",
						text: "<local-command-caveat>ignore me</local-command-caveat>",
					},
					{
						type: "text",
						text: "# Workflow authoring reference\n17KB of bundled docs",
					},
					{
						type: "text",
						text: "Investigate auth bug <system-reminder>quoted note</system-reminder> in login.ts",
					},
					{
						type: "text",
						text: "Start with the null check\n<system-reminder>\nsecret reminder\n</system-reminder>",
					},
					{
						type: "image",
						source: { type: "base64", media_type: "image/png", data: "AAAA" },
					},
				],
			},
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "private chain of thought" },
					{ type: "redacted_thinking", data: "redacted" },
					{ type: "text", text: "Let me check login.ts." },
					{
						type: "tool_use",
						id: "toolu_1",
						name: "Read",
						input: { file_path: "src/login.ts" },
					},
				],
			},
			{
				role: "user",
				content: [
					{
						type: "tool_result",
						tool_use_id: "toolu_1",
						content: `export function login() {}\n${"x".repeat(800)}`,
					},
				],
			},
			{
				role: "assistant",
				content: [{ type: "text", text: "Found a null check bug on line 42." }],
			},
		];

		const digest = buildHandoffDigest(messages, { reason: "mid-chat" });
		expect(digest).not.toBeNull();
		expect(digest?.includedMessages).toBe(4);
		expect(digest?.omittedMessages).toBe(0);
		const md = digest?.markdown ?? "";
		// A block that neither begins with the opening reminder tag nor ends with the closing one is taken to hold no
		// reminder and is kept as typed (#1317); this test used to expect "Investigate auth bug  in login.ts". A reminder at the edge of a
		// block still goes: see "secret reminder" below.
		expect(md).toContain(
			"Investigate auth bug <system-reminder>quoted note</system-reminder> in login.ts",
		);
		expect(md).toContain("Start with the null check");
		expect(md).toContain("[image omitted: image/png]");
		expect(md).toContain("Let me check login.ts.");
		expect(md).toContain("Read(src/login.ts)");
		expect(md).toContain("Result (Read):");
		expect(md).toContain("truncated");
		expect(md).toContain("Found a null check bug on line 42.");
		expect(md).not.toContain("local-command-caveat");
		expect(md).not.toContain("Workflow authoring reference");
		expect(md).not.toContain("secret reminder");
		expect(md).not.toContain("private chain of thought");
		expect(md).not.toContain("redacted");
	});

	// Covers behaviour #1315 changed and left without a test. The digest uses the plain strip, so this passes with or
	// without the whole-block rule in `stripBlockReminders`.
	test("leaves a reminder that follows a tool result or stands in an assistant message out of the digest, and keeps file text after a tag nothing closes", () => {
		const reminder = (note: string) =>
			`<system-reminder>\n${note}\n</system-reminder>`;
		const messages = [
			{ role: "user", content: [{ type: "text", text: "Read the config" }] },
			{
				role: "assistant",
				content: [
					{
						type: "text",
						text: `Reading it now.\n${reminder("ASSISTANT_NOTE")}`,
					},
					{
						type: "tool_use",
						id: "toolu_1",
						name: "Read",
						input: { file_path: "config.ts" },
					},
					{
						type: "tool_use",
						id: "toolu_2",
						name: "Read",
						input: { file_path: "hook.md" },
					},
				],
			},
			{
				role: "user",
				content: [
					{
						type: "tool_result",
						tool_use_id: "toolu_1",
						content: `port = 8080\n\n${reminder("TOOL_STRING_NOTE")}`,
					},
					{
						type: "tool_result",
						tool_use_id: "toolu_2",
						// The file's own text names the opening tag and nothing closes it: the lines after it are
						// file text, and they stay.
						content: [
							{
								type: "text",
								text: "The hook prints this line:\n<system-reminder>\nand the log keeps growing after it",
							},
							{ type: "text", text: reminder("TOOL_BLOCK_NOTE") },
						],
					},
				],
			},
			{ role: "assistant", content: [{ type: "text", text: "Port is 8080." }] },
		];
		const md = buildHandoffDigest(messages, { reason: "mid-chat" })?.markdown;
		expect(md).toContain("Reading it now.");
		expect(md).toContain("port = 8080");
		expect(md).toContain("and the log keeps growing after it");
		expect(md).not.toContain("_NOTE");
		expect(md).not.toContain("</system-reminder>");
	});

	test("truncates earliest turns first when exceeding maxChars and notes omitted count", () => {
		const messages = [
			user(`OLDEST_UNIQUE_TOKEN ${"a".repeat(600)}`),
			assistant(`MIDDLE_UNIQUE_TOKEN ${"b".repeat(600)}`),
			user("RECENT_QUESTION about deployment"),
			assistant("RECENT_ANSWER confirming backend-only"),
		];
		const digest = buildHandoffDigest(messages, {
			reason: "mid-chat",
			maxChars: 900,
		});
		expect(digest).not.toBeNull();
		expect(digest?.omittedMessages).toBeGreaterThan(0);
		expect(digest?.includedMessages).toBeGreaterThan(0);
		expect(digest?.chars).toBeLessThanOrEqual(900);
		expect(digest?.markdown).toContain("RECENT_QUESTION");
		expect(digest?.markdown).toContain("RECENT_ANSWER");
		expect(digest?.markdown).not.toContain("OLDEST_UNIQUE_TOKEN");
		expect(digest?.markdown).toContain("omitted");
	});

	test("anchors opening user goal when trimming long mid-chat histories above minimum budget", () => {
		const messages = [
			user("ANCHOR_GOAL: migrate payment webhooks to idempotent queue"),
			assistant(`MIDDLE_FILLER_1 ${"a".repeat(900)}`),
			user(`MIDDLE_FILLER_2 ${"b".repeat(900)}`),
			assistant(`MIDDLE_FILLER_3 ${"c".repeat(900)}`),
			user("LATEST_QUESTION: should we retry 429s?"),
			assistant("LATEST_ANSWER: yes, with jittered backoff."),
		];
		const digest = buildHandoffDigest(messages, {
			reason: "mid-chat",
			maxChars: 2_400,
		});
		expect(digest).not.toBeNull();
		expect(digest?.chars).toBeLessThanOrEqual(2_400);
		expect(digest?.omittedMessages).toBeGreaterThan(0);
		expect(digest?.markdown).toContain("ANCHOR_GOAL: migrate payment webhooks");
		expect(digest?.markdown).toContain("LATEST_QUESTION");
		expect(digest?.markdown).toContain("LATEST_ANSWER");
		expect(digest?.markdown).not.toContain("MIDDLE_FILLER_1");
		expect(digest?.markdown).toContain("opening goal retained");
	});

	test("collapses routine Read outputs to 1-line receipts and preserves longer tails for error tool_results", () => {
		const errPrefix = "ok setup line\n".repeat(40); // ~560 chars before actual error
		const errTail =
			"AssertionError: expected webhook status 200 got 500 at test.ts:88";
		const messages = [
			user("run the tests"),
			{
				role: "assistant",
				content: [
					{
						type: "tool_use",
						id: "t_read",
						name: "Read",
						input: { file_path: "src/huge.ts" },
					},
					{
						type: "tool_use",
						id: "t_bash",
						name: "Bash",
						input: { command: "bun test" },
					},
				],
			},
			{
				role: "user",
				content: [
					{
						type: "tool_result",
						tool_use_id: "t_read",
						content: `RAW_READ_FILE_BODY_MARKER\n${"z".repeat(1200)}`,
					},
					{
						type: "tool_result",
						tool_use_id: "t_bash",
						is_error: true,
						content: `${errPrefix}${errTail}`,
					},
				],
			},
		];
		const digest = buildHandoffDigest(messages, { reason: "mid-chat" });
		expect(digest).not.toBeNull();
		const md = digest?.markdown ?? "";
		expect(md).toContain("Result (Read):");
		expect(md).not.toContain("RAW_READ_FILE_BODY_MARKER");
		expect(md).toContain("Result (Bash (error)):");
		expect(md).toContain(errTail);
		expect(DEFAULT_HANDOFF_MAX_CHARS).toBe(64_000);
	});

	test("returns null when unseen messages contain only stripped wrappers", () => {
		const messages = [
			user("<system-reminder>only reminder</system-reminder>"),
			{
				role: "assistant",
				content: [{ type: "thinking", thinking: "only thought" }],
			},
		];
		expect(buildHandoffDigest(messages, { reason: "mid-chat" })).toBeNull();
		expect(DEFAULT_HANDOFF_MAX_CHARS).toBeGreaterThan(4000);
	});
});

describe("permission policy for private TMPDIR handoff reads", () => {
	test("allows read inside privateTmpDir even without trustHooks, while denying edit outside workspace", () => {
		const env = mk();
		const ws = makeProject(env, "perm");
		const tmpDir = join(env.stateDir, "tmp", keyHash(ws));
		const handoffFile = join(tmpDir, "handoff-test.md");
		const seenRead = {
			kinds: new Set(["read"]),
			paths: new Set([handoffFile]),
			rawInput: { absolute_path: handoffFile },
			names: new Set(["read_file"]),
		};
		const rRead = decide(
			{ toolCallId: "t1", kind: "read", title: "read_file" },
			seenRead,
			ws,
			DEFAULT_POLICY,
			[],
			false,
			[tmpDir],
		);
		expect(rRead.decision).toBe("allow-in-workspace");

		const seenEdit = {
			kinds: new Set(["edit"]),
			paths: new Set([handoffFile]),
			rawInput: { target_file: handoffFile },
			names: new Set(["edit_file"]),
		};
		const rEdit = decide(
			{ toolCallId: "t2", kind: "edit", title: "edit_file" },
			seenEdit,
			ws,
			DEFAULT_POLICY,
			[],
			false,
			[tmpDir],
		);
		expect(rEdit.decision).toBe("deny");
	});
});

describe("mid-conversation /model switch handoff (integration)", () => {
	test("normal turn 0 does not create a handoff or prepend a pointer", async () => {
		const env = mk();
		const ws = makeProject(env, "turn0", SID("turn0"));
		const r = await post(env, SID("turn0"), mainBody(ws, [user("first turn")]));
		expect(r.status).toBe(200);
		const prompts = fakeLog(env).filter((e) => e.ev === "prompt");
		expect(prompts).toHaveLength(1);
		expect(prompts[0].text).toBe("first turn");
		expect(r.text).not.toContain("Context handoff");
		expect(adapterLog(env).filter((e) => e.ev === "context-handoff")).toEqual(
			[],
		);
	});

	test("mid-conversation switch (session/new with idx > 0) writes TMPDIR handoff once and logs only counts", async () => {
		const env = mk();
		const ws = makeProject(env, "mid", SID("mid"));
		const priorMessages = [
			user("Design the cache invalidation strategy for SECRET_PROJECT_ALPHA"),
			assistant("I propose an event-driven invalidation queue."),
			user("Sounds good, what about TTL fallback?"),
			assistant("Use a 5-minute TTL safety net."),
		];
		const r1 = await post(
			env,
			SID("mid"),
			mainBody(ws, [
				...priorMessages,
				user("Now write the implementation and /logout safely"),
			]),
		);
		expect(r1.status).toBe(200);
		expect(r1.text).toContain("› Context handoff (mid-conversation switch):");

		const prompts1 = fakeLog(env).filter((e) => e.ev === "prompt");
		expect(prompts1).toHaveLength(1);
		const m = POINTER_RE.exec(prompts1[0].text);
		expect(m).not.toBeNull();
		const handoffPath = m?.[1] ?? "";
		expect(handoffPath.startsWith(join(env.stateDir, "tmp", keyHash(ws)))).toBe(
			true,
		);
		expect(existsSync(handoffPath)).toBe(true);
		const fileContent = readFileSync(handoffPath, "utf8");
		expect(fileContent).toContain("SECRET_PROJECT_ALPHA");
		expect(fileContent).toContain("5-minute TTL safety net.");
		// Slash command in user text is still escaped without breaking the handoff path
		expect(prompts1[0].text).toContain("/\u200blogout");
		expect(prompts1[0].text).not.toContain("/\u200bhome");

		// adapter.ndjson logs counts only, never prompt text
		const handoffLogs = adapterLog(env).filter(
			(e) => e.ev === "context-handoff",
		);
		expect(handoffLogs).toHaveLength(1);
		expect(handoffLogs[0].handoffMessages).toBe(4);
		expect(handoffLogs[0].handoffOmitted).toBe(0);
		expect(handoffLogs[0].handoffChars).toBe(fileContent.length);
		expect(JSON.stringify(handoffLogs[0])).not.toContain(
			"SECRET_PROJECT_ALPHA",
		);

		// Subsequent normal turn on agy must NOT repeat the handoff
		const r2 = await post(
			env,
			SID("mid"),
			mainBody(ws, [
				...priorMessages,
				user("Now write the implementation and /logout safely"),
				assistant(r1.text),
				user("Add unit tests too"),
			]),
		);
		expect(r2.status).toBe(200);
		const prompts2 = fakeLog(env).filter((e) => e.ev === "prompt");
		expect(prompts2).toHaveLength(2);
		expect(prompts2[1].text).toBe("Add unit tests too");
		expect(r2.text).not.toContain("Context handoff");
	});

	test("switch-away-and-back gap (idx > lastUserIndex + 2) hands off only unseen gap turns", async () => {
		const env = mk();
		const ws = makeProject(env, "gap", SID("gap"));
		const t0 = [user("AGY_ALREADY_SAW_THIS")];
		const r0 = await post(env, SID("gap"), mainBody(ws, t0));
		expect(r0.status).toBe(200);

		// Simulate switching away to Claude for 2 turns, then returning to agy
		const withGap = [
			...t0,
			assistant("AGY_OWN_REPLY"),
			user("OTHER_MODEL_TURN_1"),
			assistant("OTHER_MODEL_REPLY_1"),
			user("OTHER_MODEL_TURN_2"),
			assistant("OTHER_MODEL_REPLY_2"),
			user("Back on Neon, continue"),
		];
		const rBack = await post(env, SID("gap"), mainBody(ws, withGap));
		expect(rBack.status).toBe(200);
		expect(rBack.text).toContain("› Context handoff");

		const prompts = fakeLog(env).filter((e) => e.ev === "prompt");
		expect(prompts).toHaveLength(2);
		const m = POINTER_RE.exec(prompts[1].text);
		expect(m).not.toBeNull();
		const md = readFileSync(m?.[1] ?? "", "utf8");
		expect(md).toContain("OTHER_MODEL_TURN_1");
		expect(md).toContain("OTHER_MODEL_REPLY_2");
		expect(md).not.toContain("AGY_ALREADY_SAW_THIS");
		expect(md).not.toContain("AGY_OWN_REPLY");
	});

	test("persists lastUserIndex across restart/resume: no duplicate handoff on normal resume, catches gap after restart", async () => {
		const env = mk();
		const ws = makeProject(env, "restart", SID("restart"));
		const r0 = await post(env, SID("restart"), mainBody(ws, [user("turn 0")]));
		expect(r0.status).toBe(200);

		// Restart adapter (forces session/resume)
		await env.adapter?.stop();
		startIn(env);

		// Normal next turn (idx = 2 === lastUserIndex + 2): no handoff
		const m1 = [
			user("turn 0"),
			assistant(r0.text),
			user("turn 1 after restart"),
		];
		const r1 = await post(env, SID("restart"), mainBody(ws, m1));
		expect(r1.status).toBe(200);
		const promptsAfterResume = fakeLog(env).filter((e) => e.ev === "prompt");
		expect(promptsAfterResume).toHaveLength(2);
		expect(promptsAfterResume[1].text).toBe("turn 1 after restart");
		expect(r1.text).not.toContain("Context handoff");

		// Restart again, then return with a gap (idx = 6 > 2 + 2): handoff fires for unseen slice
		await env.adapter?.stop();
		startIn(env);
		const mGap = [
			...m1,
			assistant(r1.text),
			user("AWAY_AFTER_RESTART"),
			assistant("AWAY_REPLY_AFTER_RESTART"),
			user("back again"),
		];
		const r2 = await post(env, SID("restart"), mainBody(ws, mGap));
		expect(r2.status).toBe(200);
		const promptsAfterGap = fakeLog(env).filter((e) => e.ev === "prompt");
		expect(promptsAfterGap).toHaveLength(3);
		const m = POINTER_RE.exec(promptsAfterGap[2].text);
		expect(m).not.toBeNull();
		const md = readFileSync(m?.[1] ?? "", "utf8");
		expect(md).toContain("AWAY_AFTER_RESTART");
		expect(md).not.toContain("turn 0");
	});

	test("legacy sessions.json binding without lastUserIndex resumes without spurious handoff", async () => {
		const env = mk();
		const ws = makeProject(env, "legacy", SID("legacy"));
		const r0 = await post(env, SID("legacy"), mainBody(ws, [user("initial")]));
		expect(r0.status).toBe(200);
		await env.adapter?.stop();

		// Strip lastUserIndex from sessions.json to simulate pre-feature binding
		const sessionsPath = join(env.stateDir, "sessions.json");
		const bindings = JSON.parse(readFileSync(sessionsPath, "utf8"));
		delete bindings[SID("legacy")].lastUserIndex;
		writeFileSync(sessionsPath, JSON.stringify(bindings, null, 1));
		startIn(env);

		const r1 = await post(
			env,
			SID("legacy"),
			mainBody(ws, [
				user("initial"),
				assistant(r0.text),
				user("resumed from legacy"),
			]),
		);
		expect(r1.status).toBe(200);
		const prompts = fakeLog(env).filter((e) => e.ev === "prompt");
		expect(prompts).toHaveLength(2);
		expect(prompts[1].text).toBe("resumed from legacy");
	});

	test("watermark does not advance when a turn fails before dispatch", async () => {
		const env = mk();
		const ws = makeProject(env, "failpre", SID("failpre"));
		const prior = [user("prior context"), assistant("prior answer")];

		// First attempt uses an unoffered model -> 409 before dispatch
		const bad = await post(
			env,
			SID("failpre"),
			mainBody(ws, [...prior, user("do the thing")], {
				model: "not-a-real-model",
			}),
		);
		expect(bad.status).toBe(409);

		// Retry with valid model must still receive the initial mid-chat handoff
		const ok = await post(
			env,
			SID("failpre"),
			mainBody(ws, [...prior, user("do the thing")]),
		);
		expect(ok.status).toBe(200);
		const prompts = fakeLog(env).filter((e) => e.ev === "prompt");
		expect(prompts).toHaveLength(1);
		const m = POINTER_RE.exec(prompts[0].text);
		expect(m).not.toBeNull();
		expect(readFileSync(m?.[1] ?? "", "utf8")).toContain("prior context");
	});

	test("compaction does not trigger a spurious handoff on the post-compaction turn", async () => {
		const env = mk();
		const ws = makeProject(env, "compact", SID("compact"));
		const r0 = await post(env, SID("compact"), mainBody(ws, [user("turn 0")]));
		expect(r0.status).toBe(200);
		const r1 = await post(
			env,
			SID("compact"),
			mainBody(ws, [user("turn 0"), assistant(r0.text), user("turn 1")]),
		);
		expect(r1.status).toBe(200);

		const comp = await post(
			env,
			SID("compact"),
			mainBody(ws, [
				user("turn 0"),
				assistant(r0.text),
				user("turn 1"),
				assistant(r1.text),
				user(
					"CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.\nSummarize",
				),
			]),
		);
		expect(comp.status).toBe(200);

		// Post-compaction turn arrives at idx = 2 with summary at idx 0..1
		const after = await post(
			env,
			SID("compact"),
			mainBody(ws, [
				user("This session is being continued from a previous conversation"),
				assistant("Understood."),
				user("continue after compact"),
			]),
		);
		expect(after.status).toBe(200);
		const prompts = fakeLog(env).filter((e) => e.ev === "prompt");
		expect(prompts).toHaveLength(3);
		expect(prompts[2].text).toBe("continue after compact");
	});

	test("return-gap does not fire when intervening messages have only assistant chunks or wrapper-only user turns", async () => {
		const env = mk();
		const ws = makeProject(env, "nogap", SID("nogap"));
		const r0 = await post(env, SID("nogap"), mainBody(ws, [user("first")]));
		expect(r0.status).toBe(200);

		const r1 = await post(
			env,
			SID("nogap"),
			mainBody(ws, [
				user("first"),
				assistant("agy part 1"),
				user("<local-command-caveat>wrapper only</local-command-caveat>"),
				assistant("agy part 2"),
				user("continue normally"),
			]),
		);
		expect(r1.status).toBe(200);
		expect(r1.text).not.toContain("Context handoff");
		const prompts = fakeLog(env).filter((e) => e.ev === "prompt");
		expect(prompts).toHaveLength(2);
		expect(prompts[1].text).toBe("continue normally");
		expect(adapterLog(env).filter((e) => e.ev === "context-handoff")).toEqual(
			[],
		);
	});

	test("numbers rendered digest messages sequentially and removes stale handoff files for the same session", async () => {
		const env = mk();
		const ws = makeProject(env, "stale", SID("stale"));
		const priorWithWrapper = [
			user("<local-command-caveat>ignored wrapper</local-command-caveat>"),
			user("REAL_PRIOR_USER"),
			assistant("REAL_PRIOR_ASSISTANT"),
		];
		const r1 = await post(
			env,
			SID("stale"),
			mainBody(ws, [...priorWithWrapper, user("switch to neon")]),
		);
		expect(r1.status).toBe(200);
		const prompts1 = fakeLog(env).filter((e) => e.ev === "prompt");
		const firstPath = POINTER_RE.exec(prompts1[0].text)?.[1] ?? "";
		expect(existsSync(firstPath)).toBe(true);
		const firstMd = readFileSync(firstPath, "utf8");
		expect(firstMd).toContain("### Message 1 (User)");
		expect(firstMd).toContain("### Message 2 (Assistant)");
		expect(firstMd).not.toContain("### Message 3");

		// Switch away to another model, then come back -> new handoff should clean up the older file
		const r2 = await post(
			env,
			SID("stale"),
			mainBody(ws, [
				...priorWithWrapper,
				user("switch to neon"),
				assistant(r1.text),
				user("AWAY_TURN"),
				assistant("AWAY_REPLY"),
				user("back on neon"),
			]),
		);
		expect(r2.status).toBe(200);
		const prompts2 = fakeLog(env).filter((e) => e.ev === "prompt");
		const secondPath = POINTER_RE.exec(prompts2[1].text)?.[1] ?? "";
		expect(secondPath).not.toBe(firstPath);
		expect(existsSync(secondPath)).toBe(true);
		expect(existsSync(firstPath)).toBe(false);
	});

	test("recovers cleanly from remote compaction while away on another model and opens a fresh ACP session", async () => {
		const env = mk();
		const ws = makeProject(env, "remcompact", SID("remcompact"));
		// Run three turns on agy so lastUserIndex reaches 4
		const r0 = await post(
			env,
			SID("remcompact"),
			mainBody(ws, [user("turn 0")]),
		);
		expect(r0.status).toBe(200);
		const m1 = [user("turn 0"), assistant(r0.text), user("turn 1")];
		const r1 = await post(env, SID("remcompact"), mainBody(ws, m1));
		expect(r1.status).toBe(200);
		const m2 = [...m1, assistant(r1.text), user("turn 2")];
		const r2 = await post(env, SID("remcompact"), mainBody(ws, m2));
		expect(r2.status).toBe(200);
		const initialNews = adapterLog(env).filter(
			(e) => e.ev === "acp-session-new",
		);
		expect(initialNews).toHaveLength(1);

		// User switches away to Claude, Claude compacts (history shrinks to idx = 2 with continuation summary),
		// then user switches back to Neon. Adapter never saw /compact, so wasCompacted is false.
		const compactedBack = await post(
			env,
			SID("remcompact"),
			mainBody(ws, [
				user(
					"This session is being continued from a previous conversation that ran out of context.\nSummary: migrated auth middleware and left test_refresh failing.",
				),
				assistant("Got it, ready to continue."),
				user("Fix test_refresh now"),
			]),
		);
		expect(compactedBack.status).toBe(200);
		expect(compactedBack.text).toContain(
			"› Context handoff (compacted on another model):",
		);

		// A fresh ACP session was opened so stale pre-compaction context does not collide
		const afterNews = adapterLog(env).filter((e) => e.ev === "acp-session-new");
		expect(afterNews).toHaveLength(2);
		const prompts = fakeLog(env).filter((e) => e.ev === "prompt");
		expect(prompts).toHaveLength(4);
		const handoffPath = POINTER_RE.exec(prompts[3].text)?.[1] ?? "";
		expect(existsSync(handoffPath)).toBe(true);
		const digest = readFileSync(handoffPath, "utf8");
		expect(digest).toContain(
			"migrated auth middleware and left test_refresh failing",
		);
		expect(
			adapterLog(env).some((e) => e.ev === "remote-compaction-detected"),
		).toBe(true);
	});

	test("local /compact summary retains assistant reply excerpts and edited files for return switches", async () => {
		const env = mk();
		const ws = makeProject(env, "compact-rich", SID("compact-rich"));
		const r1 = await post(
			env,
			SID("compact-rich"),
			mainBody(ws, [user("THOUGHTS update calc.py")]),
		);
		expect(r1.status).toBe(200);
		const r2 = await post(
			env,
			SID("compact-rich"),
			mainBody(ws, [
				user("THOUGHTS update calc.py"),
				assistant(r1.text),
				user("verify edge cases"),
			]),
		);
		expect(r2.status).toBe(200);
		const comp = await post(
			env,
			SID("compact-rich"),
			mainBody(ws, [
				user("THOUGHTS update calc.py"),
				assistant(r1.text),
				user("verify edge cases"),
				assistant(r2.text),
				user(
					"CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.\nYour task is to create a detailed summary of the conversation so far.",
				),
			]),
		);
		expect(comp.status).toBe(200);
		expect(comp.text).toContain("1. THOUGHTS update calc.py");
		expect(comp.text).toContain("2. verify edge cases");
		expect(comp.text).toContain("Reply:");
		expect(comp.text).toContain("FAKE prompt #2");
		expect(comp.text).toContain("Files modified in Antigravity:");
		expect(comp.text).toContain("calc.py");
	});

	test("handoffMaxChars defaults to 64000 and is configurable via flag and env", () => {
		const env = mk();
		expect(buildConfig([], {}, env.home).handoffMaxChars).toBe(64_000);
		expect(
			buildConfig(["--handoff-max-chars", "16384"], {}, env.home)
				.handoffMaxChars,
		).toBe(16_384);
		expect(
			buildConfig(
				[],
				{ HOV_ROUTER_AGY_ADAPTER_HANDOFF_MAX_CHARS: "24576" },
				env.home,
			).handoffMaxChars,
		).toBe(24_576);
	});

	test("mid-conversation switch after prior model failed mid-tool-loop admits merged tool_result + human text and folds tool results into handoff", async () => {
		const env = mk();
		const ws = makeProject(env, "tool402", SID("tool402"));
		// Prior model ran a tool call, Claude Code appended tool_result, prior model hit 402 before replying,
		// user switched /model to gemini-neon and typed "continue" -> merged into the same final user message.
		const messages = [
			user("Inspect the SSH host inventory"),
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "Checking ssh-local skill" },
					{
						type: "tool_use",
						id: "toolu_read_1",
						name: "Read",
						input: { file_path: "/home/will/.ssh/config" },
					},
				],
			},
			{
				role: "user",
				content: [
					{
						type: "tool_result",
						tool_use_id: "toolu_read_1",
						content: "Host mac-mini\n  HostName 100.64.0.10",
					},
					{
						type: "text",
						text: "<local-command-caveat>Set model to gemini-4-neon</local-command-caveat>",
					},
					{ type: "text", text: "continue" },
				],
			},
		];

		const r = await post(env, SID("tool402"), mainBody(ws, messages));
		expect(r.status).toBe(200);
		expect(r.text).toContain("› Context handoff (mid-conversation switch):");

		const prompts = fakeLog(env).filter((e) => e.ev === "prompt");
		expect(prompts).toHaveLength(1);
		const m = POINTER_RE.exec(prompts[0].text);
		expect(m).not.toBeNull();
		expect(prompts[0].text.endsWith("\n\ncontinue")).toBe(true);
		const md = readFileSync(m?.[1] ?? "", "utf8");
		expect(md).toContain("Inspect the SSH host inventory");
		expect(md).toContain("Read(/home/will/.ssh/config)");
		expect(md).toContain("Result (Read): Host mac-mini");
		expect(md).not.toContain("local-command-caveat");
	});

	test("switch-away-and-back after another model failed mid-tool-loop folds merged tool_result into return-gap handoff", async () => {
		const env = mk();
		const ws = makeProject(env, "gap402", SID("gap402"));
		const r0 = await post(env, SID("gap402"), mainBody(ws, [user("turn 0")]));
		expect(r0.status).toBe(200);

		const messages = [
			user("turn 0"),
			assistant(r0.text),
			user("check server logs on another model"),
			{
				role: "assistant",
				content: [
					{
						type: "tool_use",
						id: "toolu_bash_1",
						name: "Bash",
						input: { command: "journalctl -n 5" },
					},
				],
			},
			{
				role: "user",
				content: [
					{
						type: "tool_result",
						tool_use_id: "toolu_bash_1",
						content: "ERROR: connection refused on port 8080",
					},
					{ type: "text", text: "continue on neon" },
				],
			},
		];

		const r1 = await post(env, SID("gap402"), mainBody(ws, messages));
		expect(r1.status).toBe(200);
		expect(r1.text).toContain("› Context handoff");
		const prompts = fakeLog(env).filter((e) => e.ev === "prompt");
		expect(prompts).toHaveLength(2);
		const m = POINTER_RE.exec(prompts[1].text);
		expect(m).not.toBeNull();
		const md = readFileSync(m?.[1] ?? "", "utf8");
		expect(md).toContain("Bash(journalctl -n 5)");
		expect(md).toContain("Result (Bash): ERROR: connection refused");
		expect(md).not.toContain("turn 0");
	});

	test("tool_result-only newest user message or tool_result at idx 0 still fails closed with 409", async () => {
		const env = mk();
		const ws = makeProject(env, "toolrefuse", SID("toolrefuse"));

		// Pure tool_result at idx > 0 with no human text or image must still be refused.
		const r1 = await post(
			env,
			SID("toolrefuse"),
			mainBody(ws, [
				user("hello"),
				{
					role: "assistant",
					content: [
						{ type: "tool_use", id: "toolu_1", name: "Read", input: {} },
					],
				},
				{
					role: "user",
					content: [
						{ type: "tool_result", tool_use_id: "toolu_1", content: "ok" },
						{
							type: "text",
							text: "<system-reminder>wrapper only</system-reminder>",
						},
					],
				},
			]),
		);
		expect(r1.status).toBe(409);
		expect(r1.error?.message).toContain("never issues tool_use");

		// tool_result at idx 0 even with text must still be refused (no prior model turn).
		const r2 = await post(
			env,
			SID("toolrefuse"),
			mainBody(ws, [
				{
					role: "user",
					content: [
						{ type: "tool_result", tool_use_id: "toolu_0", content: "ok" },
						{ type: "text", text: "continue" },
					],
				},
			]),
		);
		expect(r2.status).toBe(409);
		expect(r2.error?.message).toContain("never issues tool_use");
	});

	test("detects remote compaction when idx === priorLastIdx, does not re-trigger on follow-up, and still refuses rewind with same summary", async () => {
		const env = mk();
		const ws = makeProject(env, "rem-eq", SID("rem-eq"));
		// Run two turns on agy so lastUserIndex === 2
		const r0 = await post(env, SID("rem-eq"), mainBody(ws, [user("turn 0")]));
		expect(r0.status).toBe(200);
		const r1 = await post(
			env,
			SID("rem-eq"),
			mainBody(ws, [user("turn 0"), assistant(r0.text), user("turn 1")]),
		);
		expect(r1.status).toBe(200);

		const summaryMsg = user(
			"This session is being continued from a previous conversation that ran out of context.\nSummary: fixed token cache TTL.",
		);
		// Switch back after compaction on Claude at idx === 2 (matches priorLastIdx)
		const back = await post(
			env,
			SID("rem-eq"),
			mainBody(ws, [summaryMsg, assistant("Ready."), user("now add metrics")]),
		);
		expect(back.status).toBe(200);
		expect(back.text).toContain(
			"› Context handoff (compacted on another model):",
		);
		expect(
			adapterLog(env).filter((e) => e.ev === "acp-session-new"),
		).toHaveLength(2);
		expect(
			adapterLog(env).filter((e) => e.ev === "remote-compaction-detected"),
		).toHaveLength(1);

		// Follow-up turn at idx = 4 with same messages[0] stays on the new ACP session (no second reset)
		const follow = await post(
			env,
			SID("rem-eq"),
			mainBody(ws, [
				summaryMsg,
				assistant("Ready."),
				user("now add metrics"),
				assistant(back.text),
				user("and check alerting"),
			]),
		);
		expect(follow.status).toBe(200);
		expect(follow.text).not.toContain("› Context handoff");
		expect(
			adapterLog(env).filter((e) => e.ev === "acp-session-new"),
		).toHaveLength(2);
		expect(
			adapterLog(env).filter((e) => e.ev === "remote-compaction-detected"),
		).toHaveLength(1);

		// Rewinding back to idx = 2 with the SAME messages[0] summary is still refused as a rewind
		const rewound = await post(
			env,
			SID("rem-eq"),
			mainBody(ws, [
				summaryMsg,
				assistant("Ready."),
				user("different edited prompt"),
			]),
		);
		expect(rewound.status).toBe(409);
		expect(rewound.error?.message).toContain("without a compaction");
	});

	test("detects remote compaction when idx > priorLastIdx and hands off messages[0] summary on a fresh ACP session", async () => {
		const env = mk();
		const ws = makeProject(env, "rem-gt", SID("rem-gt"));
		// Single turn on agy -> lastUserIndex === 0
		const r0 = await post(env, SID("rem-gt"), mainBody(ws, [user("turn 0")]));
		expect(r0.status).toBe(200);

		// User switches away to Claude, Claude compacts AND runs a turn, then switches back at idx = 4 (> 0)
		const back = await post(
			env,
			SID("rem-gt"),
			mainBody(ws, [
				user(
					"This session is being continued from a previous conversation that ran out of context.\nSummary: migrated billing webhooks to idempotency keys.",
				),
				assistant("Understood."),
				user("Run webhook smoke test"),
				assistant("Webhook smoke test passed except retry-after header."),
				user("Fix the retry-after header"),
			]),
		);
		expect(back.status).toBe(200);
		expect(back.text).toContain(
			"› Context handoff (compacted on another model):",
		);
		expect(
			adapterLog(env).filter((e) => e.ev === "acp-session-new"),
		).toHaveLength(2);
		const prompts = fakeLog(env).filter((e) => e.ev === "prompt");
		expect(prompts).toHaveLength(2);
		const handoffPath = POINTER_RE.exec(prompts[1].text)?.[1] ?? "";
		expect(existsSync(handoffPath)).toBe(true);
		const digest = readFileSync(handoffPath, "utf8");
		expect(digest).toContain("migrated billing webhooks to idempotency keys");
		expect(digest).toContain("retry-after header");
	});

	test("follow-up after local /compact keeps compactionSig and only triggers remote compaction on a newer summary", async () => {
		const env = mk();
		const ws = makeProject(env, "loc-then-rem", SID("loc-then-rem"));
		const r0 = await post(
			env,
			SID("loc-then-rem"),
			mainBody(ws, [user("turn 0")]),
		);
		expect(r0.status).toBe(200);
		const r1 = await post(
			env,
			SID("loc-then-rem"),
			mainBody(ws, [user("turn 0"), assistant(r0.text), user("turn 1")]),
		);
		expect(r1.status).toBe(200);

		const comp = await post(
			env,
			SID("loc-then-rem"),
			mainBody(ws, [
				user("turn 0"),
				assistant(r0.text),
				user("turn 1"),
				assistant(r1.text),
				user(
					"CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.\nSummarize.",
				),
			]),
		);
		expect(comp.status).toBe(200);

		const localSummary = user(
			`This session is being continued from a previous conversation.\n${comp.text}`,
		);
		const after1 = await post(
			env,
			SID("loc-then-rem"),
			mainBody(ws, [localSummary, assistant("Ok."), user("post compact 1")]),
		);
		expect(after1.status).toBe(200);
		expect(after1.text).not.toContain("› Context handoff");

		// Second turn after local compact with the SAME localSummary must NOT falsely trigger remote compaction
		const after2 = await post(
			env,
			SID("loc-then-rem"),
			mainBody(ws, [
				localSummary,
				assistant("Ok."),
				user("post compact 1"),
				assistant(after1.text),
				user("post compact 2"),
			]),
		);
		expect(after2.status).toBe(200);
		expect(after2.text).not.toContain("› Context handoff");
		expect(
			adapterLog(env).filter((e) => e.ev === "acp-session-new"),
		).toHaveLength(1);

		// Now switch away to Claude, Claude compacts AGAIN with a NEW summary -> triggers remote compaction!
		const afterRemote = await post(
			env,
			SID("loc-then-rem"),
			mainBody(ws, [
				user(
					"This session is being continued from a previous conversation.\nSummary #2 from Claude: finished DB schema rollout.",
				),
				assistant("Ready."),
				user("Verify rollout"),
			]),
		);
		expect(afterRemote.status).toBe(200);
		expect(afterRemote.text).toContain(
			"› Context handoff (compacted on another model):",
		);
		expect(
			adapterLog(env).filter((e) => e.ev === "acp-session-new"),
		).toHaveLength(2);
	});

	test("local /compact after an adapter restart reconstructs a bounded summary from request history", async () => {
		const env = mk();
		const ws = makeProject(env, "compact-restart", SID("compact-restart"));
		const r0 = await post(
			env,
			SID("compact-restart"),
			mainBody(ws, [user("refactor auth_middleware.ts")]),
		);
		expect(r0.status).toBe(200);

		// Restart adapter so in-memory sess.turnDigests / editedFiles are empty
		await env.adapter?.stop();
		startIn(env);

		const comp = await post(
			env,
			SID("compact-restart"),
			mainBody(ws, [
				user("refactor auth_middleware.ts"),
				assistant(r0.text),
				user(
					"CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.\nYour task is to create a detailed summary of the conversation so far.",
				),
			]),
		);
		expect(comp.status).toBe(200);
		expect(comp.text).toContain("Recent conversation digest");
		expect(comp.text).toContain("refactor auth_middleware.ts");
		expect(comp.text).not.toContain(
			"No requests have been sent to Antigravity yet.",
		);
		const compEvent = adapterLog(env).find((e) => e.ev === "compaction-local");
		expect(compEvent?.fallbackChars).toBeGreaterThan(0);
	});
});
