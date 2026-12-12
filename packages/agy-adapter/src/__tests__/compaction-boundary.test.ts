import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { planTurnHistory } from "../history-sync";
import { COMPACTION_BOUNDARY_WAIT_MS } from "../turn-runner";
import { claudeProjectSlug, inspectCompaction } from "../workspace";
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

// Claude Code can send the first request after an auto compaction before that compaction's boundary reaches the
// transcript. The tail then still ends in an older manual boundary, which read as "manual /compact" and reset a warm
// Antigravity session. A boundary older than the conversation's last turn here cannot belong to this request.

const envs: Env[] = [];
const tmpDirs: string[] = [];
const mk = (o = {}) => {
	const e = makeEnv(o);
	envs.push(e);
	return e;
};
afterEach(async () => {
	while (envs.length) await envs.pop()?.cleanup();
	while (tmpDirs.length) {
		const d = tmpDirs.pop();
		if (d) rmSync(d, { recursive: true, force: true });
	}
});

const SID = (tag: string) => `cbnd-${tag}-0000-0000-000000000001`;
const HOUR = 3_600_000;
/** When this compaction's own boundary reaches the transcript in the race tests: inside the wait, well after the read. */
const LATE_MS = 700;
const iso = (ms: number) => new Date(ms).toISOString();
const agyEntry = (n: number) => ({
	type: "assistant",
	message: {
		id: `msg_agy_${String(n).padStart(16, "0")}`,
		model: "gemini-4-neon",
	},
});
const boundary = (trigger: string, ms: number | null) => ({
	type: "system",
	subtype: "compact_boundary",
	compactMetadata: { trigger },
	...(ms === null ? {} : { timestamp: iso(ms) }),
});
const summary = (text: string) =>
	user(
		`This session is being continued from a previous conversation.\n${text}`,
	);

function transcriptPathFor(env: Env, ws: string, sid: string): string {
	return join(env.claudeDir, "projects", claudeProjectSlug(ws), `${sid}.jsonl`);
}
function append(path: string, entries: Array<Record<string, unknown>>) {
	appendFileSync(path, `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`);
}

/** Two dispatched turns, so the conversation has an ACP session and a last-activity time in the journal. */
async function twoTurns(env: Env, tag: string) {
	const sid = SID(tag);
	const ws = makeProject(env, tag, sid);
	const r0 = await post(env, sid, mainBody(ws, [user("turn 0")]));
	expect(r0.status).toBe(200);
	const r1 = await post(
		env,
		sid,
		mainBody(ws, [user("turn 0"), assistant(r0.text), user("turn 1")]),
	);
	expect(r1.status).toBe(200);
	const acpId = fakeLog(env)
		.filter((e) => e.ev === "session-new")
		.at(-1).session;
	return { sid, ws, path: transcriptPathFor(env, ws, sid), acpId };
}

const waits = (env: Env) =>
	adapterLog(env).filter((e) => e.ev === "compaction-boundary-wait");
const evs = (env: Env, ev: string) =>
	adapterLog(env).filter((e) => e.ev === ev);

describe("planTurnHistory: a manual boundary older than the last turn (unit)", () => {
	const mkTranscript = (entries: Array<Record<string, unknown>>) => {
		const d = mkdtempSync(join(tmpdir(), "agy-cbnd-"));
		tmpDirs.push(d);
		const p = join(d, "t.jsonl");
		writeFileSync(p, `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`);
		return p;
	};
	const now = Date.now();
	const base = {
		idx: 2,
		priorLastIdx: 4,
		localCompactedAtIndex: null,
		priorCompactionSig: null,
		priorAcpId: "acp-1",
		messages: [summary("auto summary"), assistant("ok"), user("next")],
	};

	test("inspectCompaction reports the last boundary's time, and null without one", () => {
		const p = mkTranscript([agyEntry(1), boundary("manual", now - HOUR)]);
		expect(inspectCompaction(p)).toEqual({
			origin: "local-manual",
			boundaryMs: now - HOUR,
		});
		const q = mkTranscript([agyEntry(1), boundary("auto", null)]);
		expect(inspectCompaction(q)).toEqual({
			origin: "local-auto-idle",
			boundaryMs: null,
		});
	});

	test("stale manual asks to wait; a continuation never does; still stale after the wait keeps a bound session warm", () => {
		const p = mkTranscript([agyEntry(1), boundary("manual", now - HOUR)]);
		const input = { ...base, transcriptPath: p, lastActivityMs: now - 60_000 };
		expect(planTurnHistory(input).action).toBe("await-compaction-boundary");
		expect(planTurnHistory({ ...input, continuation: true }).action).toBe(
			"keep-warm-compaction",
		);
		const after = inspectCompaction(p);
		expect(planTurnHistory({ ...input, inspection: after }).action).toBe(
			"keep-warm-compaction",
		);
		// Nothing bound: nothing to keep warm, so the reading stands.
		expect(
			planTurnHistory({ ...input, priorAcpId: null, inspection: after }).action,
		).toBe("reset-manual-compaction");
	});

	test("planted negatives: a manual boundary newer than the last turn, one without a time, and no transcript plan as before", () => {
		const fresh = mkTranscript([agyEntry(1), boundary("manual", now - 1_000)]);
		expect(
			planTurnHistory({
				...base,
				transcriptPath: fresh,
				lastActivityMs: now - HOUR,
			}).action,
		).toBe("reset-manual-compaction");
		const untimed = mkTranscript([agyEntry(1), boundary("manual", null)]);
		expect(
			planTurnHistory({
				...base,
				transcriptPath: untimed,
				lastActivityMs: now,
			}).action,
		).toBe("reset-manual-compaction");
		for (const transcriptPath of [
			null,
			join(tmpdir(), "no-such-transcript.jsonl"),
		])
			expect(
				planTurnHistory({ ...base, transcriptPath, lastActivityMs: now }),
			).toEqual(planTurnHistory({ ...base, transcriptPath }));
	});
});

describe("the first request after a compaction waits for its own boundary (integration)", () => {
	test("an auto boundary that lands after the request keeps the warm session; the old manual one is not read as /compact", async () => {
		const env = mk();
		const { sid, ws, path, acpId } = await twoTurns(env, "race");
		// An earlier manual /compact, an hour before the turns above.
		append(path, [agyEntry(1), boundary("manual", Date.now() - HOUR)]);
		// This compaction's own boundary reaches the transcript 300 ms after the request.
		const late = setTimeout(
			() => append(path, [agyEntry(2), boundary("auto", Date.now())]),
			LATE_MS,
		);
		const r = await post(
			env,
			sid,
			mainBody(ws, [
				summary("AUTO_SUMMARY"),
				assistant("Ready."),
				user("go on"),
			]),
		);
		clearTimeout(late);
		expect(r.status).toBe(200);
		expect(r.text).toContain(`FAKE prompt #3 in session ${acpId}`);
		expect(r.text).not.toContain("› Context handoff");
		const [w] = waits(env);
		expect(w).toMatchObject({ found: true, origin: "local-auto-idle" });
		expect(w.waitedMs).toBeGreaterThan(0);
		expect(w.waitedMs).toBeLessThan(COMPACTION_BOUNDARY_WAIT_MS);
		expect(evs(env, "manual-compaction-reset")).toHaveLength(0);
		expect(evs(env, "history-reset-after-compaction")).toHaveLength(1);
		expect(evs(env, "acp-session-new")).toHaveLength(1);
	});

	test("planted negative: a manual boundary written after the last turn resets at once, with no wait", async () => {
		const env = mk();
		const { sid, ws, path, acpId } = await twoTurns(env, "fresh-manual");
		append(path, [agyEntry(1), boundary("manual", Date.now())]);
		const r = await post(
			env,
			sid,
			mainBody(ws, [
				summary("MANUAL_SUMMARY"),
				assistant("Ok."),
				user("go on"),
			]),
		);
		expect(r.status).toBe(200);
		expect(r.text).toContain("› Context handoff (manual /compact):");
		expect(waits(env)).toHaveLength(0);
		expect(evs(env, "manual-compaction-reset")).toHaveLength(1);
		const news = evs(env, "acp-session-new");
		expect(news).toHaveLength(2);
		expect(news[1].acpSession).not.toBe(acpId);
	});

	test("the journal dates the last turn across a restart: a manual /compact during the restart resets, a stale one waits", async () => {
		const env = mk();
		const a = await twoTurns(env, "restart-manual");
		const b = await twoTurns(env, "restart-stale");
		await env.adapter?.stop();
		// While the adapter is down: conversation a runs /compact; b's tail still ends in an hour-old manual boundary.
		append(a.path, [agyEntry(1), boundary("manual", Date.now())]);
		append(b.path, [agyEntry(1), boundary("manual", Date.now() - HOUR)]);
		startIn(env);

		const ra = await post(
			env,
			a.sid,
			mainBody(a.ws, [
				summary("MANUAL_SUMMARY"),
				assistant("Ok."),
				user("go on"),
			]),
		);
		expect(ra.status).toBe(200);
		expect(ra.text).toContain("› Context handoff (manual /compact):");
		expect(waits(env)).toHaveLength(0);

		const late = setTimeout(
			() => append(b.path, [agyEntry(2), boundary("auto", Date.now())]),
			LATE_MS,
		);
		const rb = await post(
			env,
			b.sid,
			mainBody(b.ws, [
				summary("AUTO_SUMMARY"),
				assistant("Ready."),
				user("go on"),
			]),
		);
		clearTimeout(late);
		expect(rb.status).toBe(200);
		expect(rb.text).not.toContain("› Context handoff");
		expect(rb.text).toContain(`in session ${b.acpId}`);
		expect(waits(env)).toHaveLength(1);
		expect(waits(env)[0]).toMatchObject({
			found: true,
			origin: "local-auto-idle",
		});
		expect(evs(env, "manual-compaction-reset")).toHaveLength(1);
	});

	test("a typed continue after an auto compaction attaches to the yielded turn: no reset, no cancel, no new prompt", async () => {
		const env = mk({ yieldAfterMs: 300 });
		const sid = SID("yielded");
		const ws = makeProject(env, "yielded", sid);
		const path = transcriptPathFor(env, ws, sid);
		const r1 = await post(env, sid, mainBody(ws, [user("DRIP30")]));
		expect(r1.stop).toBe("max_tokens");
		append(path, [agyEntry(1), boundary("manual", Date.now() - HOUR)]);
		const late = setTimeout(
			() => append(path, [agyEntry(2), boundary("auto", Date.now())]),
			LATE_MS,
		);
		const r2 = await post(
			env,
			sid,
			mainBody(ws, [
				summary("AUTO_SUMMARY"),
				assistant("Ready."),
				user("continue"),
			]),
		);
		clearTimeout(late);
		expect(r2.status).toBe(200);
		expect(r2.text).not.toContain("› Context handoff");
		const [w] = waits(env);
		expect(w).toMatchObject({ found: true, origin: "local-auto-idle" });
		expect(evs(env, "turn-resume")).toMatchObject([{ human: true }]);
		expect(evs(env, "manual-compaction-reset")).toHaveLength(0);
		expect(fakeLog(env).some((e) => e.ev === "cancel")).toBe(false);
		expect(fakeLog(env).filter((e) => e.ev === "prompt")).toHaveLength(1);
		expect(fakeLog(env).filter((e) => e.ev === "session-new")).toHaveLength(1);
	});

	test("planted negative: a boundary that never lands ends the wait at the cap and keeps the session warm", async () => {
		const env = mk();
		const { sid, ws, path, acpId } = await twoTurns(env, "never");
		append(path, [agyEntry(1), boundary("manual", Date.now() - HOUR)]);
		const started = Date.now();
		const r = await post(
			env,
			sid,
			mainBody(ws, [
				summary("AUTO_SUMMARY"),
				assistant("Ready."),
				user("go on"),
			]),
		);
		expect(r.status).toBe(200);
		expect(Date.now() - started).toBeLessThan(
			COMPACTION_BOUNDARY_WAIT_MS + 3_000,
		);
		expect(r.text).toContain(`FAKE prompt #3 in session ${acpId}`);
		const [w] = waits(env);
		expect(w).toMatchObject({ found: false, origin: "local-manual" });
		expect(w.waitedMs).toBeGreaterThanOrEqual(COMPACTION_BOUNDARY_WAIT_MS);
		expect(evs(env, "manual-compaction-reset")).toHaveLength(0);
	});

	test("planted negative: a compaction after another model's turn still resets as remote, with no wait", async () => {
		const env = mk();
		const { sid, ws, path } = await twoTurns(env, "remote");
		append(path, [
			agyEntry(1),
			{
				type: "assistant",
				message: { id: "msg_01OtherModel", model: "claude-opus" },
			},
			boundary("manual", Date.now() - HOUR),
		]);
		const r = await post(
			env,
			sid,
			mainBody(ws, [
				summary("REMOTE_SUMMARY"),
				assistant("Ok."),
				user("go on"),
			]),
		);
		expect(r.status).toBe(200);
		expect(waits(env)).toHaveLength(0);
		expect(evs(env, "remote-compaction-detected")).toHaveLength(1);
	});
});
