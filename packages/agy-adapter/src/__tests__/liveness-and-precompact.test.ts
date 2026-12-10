import { afterEach, describe, expect, test } from "bun:test";
import {
	appendFileSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	buildConfig,
	DEFAULT_ACTIVE_TOOL_HEARTBEAT_MS,
	DEFAULT_KEEPALIVE_PING_MS,
} from "../config";
import { stillRunningToolText } from "../tool-lines";
import { claudeProjectSlug, inspectCompactionOrigin } from "../workspace";
import {
	adapterLog,
	assistant,
	type Env,
	fakeLog,
	mainBody,
	makeEnv,
	makeProject,
	post,
	user,
} from "./fixtures/harness";

const envs: Env[] = [];
const tmpDirs: string[] = [];
const mk = (o = {}) => {
	const e = makeEnv(o);
	envs.push(e);
	return e;
};
const mkTmp = () => {
	const d = mkdtempSync(join(tmpdir(), "agy-liveness-test-"));
	tmpDirs.push(d);
	return d;
};
afterEach(async () => {
	while (envs.length) await envs.pop()?.cleanup();
	while (tmpDirs.length) {
		const d = tmpDirs.pop();
		if (d) rmSync(d, { recursive: true, force: true });
	}
});

const SID = (tag: string) => `live-${tag}-0000-0000-000000000001`;
const COMPACT_PROMPT =
	"CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.\nYour task is to create a detailed summary of the conversation so far.";
const POINTER_RE =
	/^Earlier conversation context is saved at ([^\n;]+); read it if needed to answer the request below\.\n\n/;

function transcriptPathFor(env: Env, ws: string, sid: string): string {
	return join(env.claudeDir, "projects", claudeProjectSlug(ws), `${sid}.jsonl`);
}

function appendTranscriptEntries(
	path: string,
	entries: Array<Record<string, unknown>>,
) {
	appendFileSync(path, `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`);
}

describe("liveness config defaults and tool heartbeat formatting", () => {
	test("exports 25s keepalive ping and 120s active tool heartbeat defaults", () => {
		expect(DEFAULT_KEEPALIVE_PING_MS).toBe(25_000);
		expect(DEFAULT_ACTIVE_TOOL_HEARTBEAT_MS).toBe(120_000);
		const home = mkTmp();
		const cfg = buildConfig([], {}, home);
		expect(cfg.keepalivePingMs).toBe(25_000);
		expect(cfg.activeToolHeartbeatMs).toBe(120_000);
	});

	test("stillRunningToolText formats execute commands as inline code and other tools as written with elapsed time", () => {
		expect(
			stillRunningToolText(
				{ kind: "execute", title: "make build", toolCallId: "c1" },
				120_000,
			),
		).toBe("› Still running `make build` (2m) …\n");
		expect(
			stillRunningToolText(
				{ kind: "execute", title: "bun test", toolCallId: "c2" },
				150_000,
			),
		).toBe("› Still running `bun test` (2m 30s) …\n");
		expect(
			stillRunningToolText(
				{ kind: "execute", title: "cargo check", toolCallId: "c3" },
				45_000,
			),
		).toBe("› Still running `cargo check` (45s) …\n");
		expect(
			stillRunningToolText(
				{ kind: "other", title: "Run invoke_subagent", toolCallId: "c4" },
				120_000,
			),
		).toBe("› Still running Run invoke\\_subagent (2m) …\n");
	});
});

describe("silence-gated SSE keepalive and active tool heartbeat", () => {
	test("active streaming resets silence-gated ping timer so zero pings fire while chunks flow", async () => {
		const env = mk({ keepalivePingMs: 350 });
		const ws = makeProject(env, "streamy", SID("streamy"));
		// STREAMY sends 10 chunks 150ms apart (~1500ms total); 150ms < 350ms so zero pings should fire.
		const r = await post(env, SID("streamy"), mainBody(ws, [user("STREAMY")]));
		expect(r.status).toBe(200);
		expect(r.text).toContain("chunk-10");
		expect(r.events.filter((e) => e === "ping")).toHaveLength(0);
	});

	test("LONGCMD emits silence-gated ping and Still running heartbeat while in_progress", async () => {
		const env = mk({
			keepalivePingMs: 180,
			runningLineMs: 120,
			activeToolHeartbeatMs: 320,
		});
		const ws = makeProject(env, "longcmd", SID("longcmd"));
		const r = await post(env, SID("longcmd"), mainBody(ws, [user("LONGCMD")]));
		expect(r.status).toBe(200);
		expect(r.events.filter((e) => e === "ping").length).toBeGreaterThanOrEqual(
			1,
		);
		expect(r.text).toContain("› Running `make build` …\n");
		expect(r.text).toMatch(/› Still running `make build` \(\d+s\) …\n/);
		expect(r.text).toContain("› Ran `make build`\n");
		expect(r.text).toContain("Built.");
	});

	test("planted negative: SILENT turn with no in_progress tool gets zero heartbeats and trips idleTurnMs", async () => {
		const env = mk({
			keepalivePingMs: 120,
			activeToolHeartbeatMs: 150,
			idleTurnMs: 450,
			cancelWaitMs: 800,
		});
		const ws = makeProject(env, "silent", SID("silent"));
		const r = await post(env, SID("silent"), mainBody(ws, [user("SILENT")]));
		expect(r.status).toBe(200);
		expect(r.text).not.toContain("Still running");
		expect(r.text).toContain("no output from Antigravity");
		expect(r.error?.message).toContain("no agent output");
	});
});

describe("inspectCompactionOrigin (unit)", () => {
	test("classifies local-auto-idle, local-manual, remote, and unknown from transcript tail", () => {
		const dir = mkTmp();
		expect(inspectCompactionOrigin(null)).toBe("unknown");
		expect(inspectCompactionOrigin(join(dir, "missing.jsonl"))).toBe("unknown");

		const empty = join(dir, "empty.jsonl");
		writeFileSync(empty, "{}\n");
		expect(inspectCompactionOrigin(empty)).toBe("unknown");

		// Earlier remote turn -> switched to agy -> synthetic error -> idle boundary => local-auto-idle
		const idleFile = join(dir, "idle.jsonl");
		writeFileSync(idleFile, "");
		appendTranscriptEntries(idleFile, [
			{
				type: "assistant",
				message: { id: "msg_011PriorOpus", model: "claude-opus-5-5" },
			},
			{
				type: "assistant",
				message: { id: "msg_agy_aaaa1111bbbb2222", model: "gemini-4-neon" },
			},
			{
				type: "assistant",
				message: {
					id: "msg_cut_msg_agy_aaaa1111bbbb2222",
					model: "gemini-4-neon",
				},
			},
			{
				type: "assistant",
				isApiErrorMessage: true,
				message: { id: "synthetic-uuid", model: "<synthetic>" },
			},
			{
				type: "system",
				subtype: "compact_boundary",
				compactMetadata: { trigger: "idle" },
			},
		]);
		expect(inspectCompactionOrigin(idleFile)).toBe("local-auto-idle");

		// auto trigger with only agy after last remote => local-auto-idle
		const autoFile = join(dir, "auto.jsonl");
		writeFileSync(autoFile, "");
		appendTranscriptEntries(autoFile, [
			{
				type: "assistant",
				message: { id: "msg_agy_1234567890abcdef", model: "gemini-4-neon" },
			},
			{
				type: "system",
				subtype: "compact_boundary",
				compactMetadata: { trigger: "auto" },
			},
		]);
		expect(inspectCompactionOrigin(autoFile)).toBe("local-auto-idle");

		// manual trigger on agy => local-manual
		const manualFile = join(dir, "manual.jsonl");
		writeFileSync(manualFile, "");
		appendTranscriptEntries(manualFile, [
			{
				type: "assistant",
				message: { id: "msg_agy_1234567890abcdef", model: "gemini-4-neon" },
			},
			{
				type: "system",
				subtype: "compact_boundary",
				compactMetadata: { trigger: "manual" },
			},
		]);
		expect(inspectCompactionOrigin(manualFile)).toBe("local-manual");

		// agy turn followed by non-agy assistant turn before compact_boundary => remote
		const remoteFile = join(dir, "remote.jsonl");
		writeFileSync(remoteFile, "");
		appendTranscriptEntries(remoteFile, [
			{
				type: "assistant",
				message: { id: "msg_agy_1234567890abcdef", model: "gemini-4-neon" },
			},
			{
				type: "assistant",
				message: { id: "msg_011LaterOpus", model: "claude-opus-5-5" },
			},
			{
				type: "system",
				subtype: "compact_boundary",
				compactMetadata: { trigger: "auto" },
			},
		]);
		expect(inspectCompactionOrigin(remoteFile)).toBe("remote");

		// Large (>2MB) transcript tail-bounded read still finds trailing compact_boundary
		const bigFile = join(dir, "big.jsonl");
		const filler = `${JSON.stringify({ type: "user", text: "x".repeat(4000) })}\n`;
		writeFileSync(bigFile, filler.repeat(600)); // ~2.4 MB
		appendTranscriptEntries(bigFile, [
			{
				type: "assistant",
				message: { id: "msg_agy_feedface01234567", model: "gemini-4-neon" },
			},
			{
				type: "system",
				subtype: "compact_boundary",
				compactMetadata: { trigger: "idle" },
			},
		]);
		expect(inspectCompactionOrigin(bigFile)).toBe("local-auto-idle");
	});
});

describe("precompact state integrity and committed compaction origin (integration)", () => {
	test("speculative precompact does not set compacted, refuses non-compaction rewind with 409, and does not suppress return-gap handoff", async () => {
		const env = mk();
		const sid = SID("spec-pre");
		const ws = makeProject(env, "spec-pre", sid);

		const r0 = await post(env, sid, mainBody(ws, [user("turn 0")]));
		expect(r0.status).toBe(200);
		const r1 = await post(
			env,
			sid,
			mainBody(ws, [user("turn 0"), assistant(r0.text), user("turn 1")]),
		);
		expect(r1.status).toBe(200);

		// Speculative precompact.json call arrives right after turn 1
		const pre = await post(
			env,
			sid,
			mainBody(ws, [
				user("turn 0"),
				assistant(r0.text),
				user("turn 1"),
				assistant(r1.text),
				user(COMPACT_PROMPT),
			]),
		);
		expect(pre.status).toBe(200);
		expect(
			adapterLog(env).filter((e) => e.ev === "compaction-local"),
		).toHaveLength(1);

		// Binding must NOT have legacy eager compacted: true
		const sessionsPath = join(env.stateDir, "sessions.json");
		const saved = JSON.parse(readFileSync(sessionsPath, "utf8"));
		expect(saved[sid].compacted).toBeUndefined();
		expect(saved[sid].localCompactedAtIndex).toBe(2);

		// Planted negative: non-compaction rewind (idx 0 < priorLastIdx 2) MUST still be refused with 409
		const rewind = await post(
			env,
			sid,
			mainBody(ws, [user("rewound without compaction")]),
		);
		expect(rewind.status).toBe(409);
		expect(rewind.error?.message).toContain("without a compaction");

		// Delivered dedup state at idx = 2 must NOT have been wiped by speculative precompact:
		// a merged retry at the same idx sends only the undelivered block, not "turn 1" again
		const merged = await post(
			env,
			sid,
			mainBody(ws, [
				user("turn 0"),
				assistant(r0.text),
				user("turn 1", "ONLY_NEW_BLOCK_AFTER_PRECOMPACT"),
			]),
		);
		expect(merged.status).toBe(200);
		const promptsAfterMerge = fakeLog(env).filter((e) => e.ev === "prompt");
		expect(promptsAfterMerge).toHaveLength(3);
		expect(promptsAfterMerge[2].text).toBe("ONLY_NEW_BLOCK_AFTER_PRECOMPACT");
		expect(
			adapterLog(env).filter((e) => e.ev === "history-reset-after-compaction"),
		).toHaveLength(0);

		// Re-run speculative precompact at idx = 2, then switch away to another model without committing compaction:
		// return-gap handoff MUST NOT be suppressed and NO phantom history-reset-after-compaction may occur
		await post(
			env,
			sid,
			mainBody(ws, [
				user("turn 0"),
				assistant(r0.text),
				user("turn 1", "ONLY_NEW_BLOCK_AFTER_PRECOMPACT"),
				assistant(merged.text),
				user(COMPACT_PROMPT),
			]),
		);
		const back = await post(
			env,
			sid,
			mainBody(ws, [
				user("turn 0"),
				assistant(r0.text),
				user("turn 1", "ONLY_NEW_BLOCK_AFTER_PRECOMPACT"),
				assistant(merged.text),
				user("AWAY_TURN_AFTER_SPECULATIVE"),
				assistant("AWAY_REPLY_AFTER_SPECULATIVE"),
				user("back on neon after speculative precompact"),
			]),
		);
		expect(back.status).toBe(200);
		expect(back.text).toContain("› Context handoff");
		expect(
			adapterLog(env).filter((e) => e.ev === "history-reset-after-compaction"),
		).toHaveLength(0);

		const prompts = fakeLog(env).filter((e) => e.ev === "prompt");
		expect(prompts).toHaveLength(4);
		const m = POINTER_RE.exec(prompts[3].text);
		expect(m).not.toBeNull();
		const digest = readFileSync(m?.[1] ?? "", "utf8");
		expect(digest).toContain("AWAY_TURN_AFTER_SPECULATIVE");
		expect(digest).toContain("AWAY_REPLY_AFTER_SPECULATIVE");
	});

	test("committed idle compaction with only msg_agy_* turns keeps warm ACP session without magic string", async () => {
		const env = mk();
		const sid = SID("idle-keep");
		const ws = makeProject(env, "idle-keep", sid);

		const r0 = await post(env, sid, mainBody(ws, [user("turn 0")]));
		expect(r0.status).toBe(200);
		const r1 = await post(
			env,
			sid,
			mainBody(ws, [user("turn 0"), assistant(r0.text), user("turn 1")]),
		);
		expect(r1.status).toBe(200);
		const firstAcpId = fakeLog(env).find((e) => e.ev === "session-new").session;

		// Simulate Claude Code committing idle compaction using an external helper summary
		// (adapter never saw the compaction call, and summary has no magic Antigravity string).
		appendTranscriptEntries(transcriptPathFor(env, ws, sid), [
			{
				type: "assistant",
				message: { id: "msg_agy_1111222233334444", model: "gemini-4-neon" },
			},
			{
				type: "system",
				subtype: "compact_boundary",
				compactMetadata: { trigger: "idle" },
			},
		]);

		const after = await post(
			env,
			sid,
			mainBody(ws, [
				user(
					"This session is being continued from a previous conversation.\nHelper-generated idle summary with no magic string.",
				),
				assistant("Ready."),
				user("continue seamlessly"),
			]),
		);
		expect(after.status).toBe(200);
		expect(after.text).not.toContain("› Context handoff");
		expect(after.text).toContain(`FAKE prompt #3 in session ${firstAcpId}`);
		expect(
			adapterLog(env).filter((e) => e.ev === "acp-session-new"),
		).toHaveLength(1);
		expect(
			adapterLog(env).filter((e) => e.ev === "history-reset-after-compaction"),
		).toHaveLength(1);
		expect(
			adapterLog(env).filter((e) => e.ev === "remote-compaction-detected"),
		).toHaveLength(0);
	});

	test("committed manual /compact with external LLM summary opens fresh session/new and hands off summary", async () => {
		const env = mk();
		const sid = SID("manual-reset");
		const ws = makeProject(env, "manual-reset", sid);

		const r0 = await post(env, sid, mainBody(ws, [user("turn 0")]));
		expect(r0.status).toBe(200);
		const r1 = await post(
			env,
			sid,
			mainBody(ws, [user("turn 0"), assistant(r0.text), user("turn 1")]),
		);
		expect(r1.status).toBe(200);
		const firstAcpId = fakeLog(env).find((e) => e.ev === "session-new").session;

		// Manual /compact summarized by an external helper LLM (real summary, not adapter's own stub)
		appendTranscriptEntries(transcriptPathFor(env, ws, sid), [
			{
				type: "assistant",
				message: { id: "msg_agy_aaaa9999bbbb8888", model: "gemini-4-neon" },
			},
			{
				type: "system",
				subtype: "compact_boundary",
				compactMetadata: { trigger: "manual" },
			},
		]);

		const after = await post(
			env,
			sid,
			mainBody(ws, [
				user(
					"This session is being continued from a previous conversation.\nMANUAL_SUMMARY_TOKEN: distilled architecture plan and remaining tasks.",
				),
				assistant("Understood."),
				user("proceed with fresh context"),
			]),
		);
		expect(after.status).toBe(200);
		expect(after.text).toContain("› Context handoff (manual /compact):");
		const news = adapterLog(env).filter((e) => e.ev === "acp-session-new");
		expect(news).toHaveLength(2);
		expect(news[1].acpSession).not.toBe(firstAcpId);
		const prompts = fakeLog(env).filter((e) => e.ev === "prompt");
		expect(prompts).toHaveLength(3);
		const handoffPath = POINTER_RE.exec(prompts[2].text)?.[1] ?? "";
		expect(existsSync(handoffPath)).toBe(true);
		expect(readFileSync(handoffPath, "utf8")).toContain("MANUAL_SUMMARY_TOKEN");
	});

	test("committed compaction after non-msg_agy_* turn triggers remote-compaction-detected", async () => {
		const env = mk();
		const sid = SID("remote-origin");
		const ws = makeProject(env, "remote-origin", sid);

		const r0 = await post(env, sid, mainBody(ws, [user("turn 0")]));
		expect(r0.status).toBe(200);
		const r1 = await post(
			env,
			sid,
			mainBody(ws, [user("turn 0"), assistant(r0.text), user("turn 1")]),
		);
		expect(r1.status).toBe(200);

		// Even if a speculative precompact ran earlier on agy...
		await post(
			env,
			sid,
			mainBody(ws, [
				user("turn 0"),
				assistant(r0.text),
				user("turn 1"),
				assistant(r1.text),
				user(COMPACT_PROMPT),
			]),
		);

		// ...a non-msg_agy_* turn then happened before compact_boundary
		appendTranscriptEntries(transcriptPathFor(env, ws, sid), [
			{
				type: "assistant",
				message: { id: "msg_agy_1111222233334444", model: "gemini-4-neon" },
			},
			{
				type: "assistant",
				message: { id: "msg_011ClaudeOpusTurn", model: "claude-opus-5-5" },
			},
			{
				type: "system",
				subtype: "compact_boundary",
				compactMetadata: { trigger: "auto" },
			},
		]);

		const after = await post(
			env,
			sid,
			mainBody(ws, [
				user(
					"This session is being continued from a previous conversation.\nREMOTE_OPUS_SUMMARY: finished billing audit.",
				),
				assistant("Ready."),
				user("resume on neon"),
			]),
		);
		expect(after.status).toBe(200);
		expect(after.text).toContain(
			"› Context handoff (compacted on another model):",
		);
		expect(
			adapterLog(env).filter((e) => e.ev === "remote-compaction-detected"),
		).toHaveLength(1);
		expect(
			adapterLog(env).filter((e) => e.ev === "acp-session-new"),
		).toHaveLength(2);
	});
});

describe("turnDigests replyHead word-boundary truncation", () => {
	test("LONGREPLY (>1400 chars) captures clean opening prose truncated at a word boundary, never a mid-word tail slice", async () => {
		const env = mk();
		const sid = SID("longreply");
		const ws = makeProject(env, "longreply", sid);

		const r1 = await post(
			env,
			sid,
			mainBody(ws, [user("LONGREPLY audit everything")]),
		);
		expect(r1.status).toBe(200);
		expect(r1.text.length).toBeGreaterThan(1400);

		const comp = await post(
			env,
			sid,
			mainBody(ws, [
				user("LONGREPLY audit everything"),
				assistant(r1.text),
				user(COMPACT_PROMPT),
			]),
		);
		expect(comp.status).toBe(200);
		const replyMatch = /Reply: ([^\n]+)/.exec(comp.text);
		expect(replyMatch).not.toBeNull();
		const reply = replyMatch?.[1] ?? "";
		expect(reply.startsWith("OPENING_SUMMARY_START Completed the full")).toBe(
			true,
		);
		expect(reply.length).toBeLessThanOrEqual(280);
		expect(reply.endsWith("…")).toBe(true);
		expect(reply).not.toContain("TAIL_END_MARKER");
		// Verify word-boundary truncation: the token immediately before "…" is a complete word from the reply
		const bodyWithoutEllipsis = reply.slice(0, -1);
		const lastWord = bodyWithoutEllipsis.split(" ").pop() ?? "";
		expect(
			r1.text.includes(` ${lastWord} `) || r1.text.includes(` ${lastWord}.`),
		).toBe(true);
	});
});
