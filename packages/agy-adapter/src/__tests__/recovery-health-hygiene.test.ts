import { afterEach, describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildConfig } from "../config";
import { planTurnHistory } from "../history-sync";
import {
	AdapterState,
	DEFAULT_JOURNAL_MAX_LINES,
	keyHash,
	sha,
} from "../state";
import {
	API_KEY,
	adapterLog,
	assistant,
	type Env,
	fakeLog,
	mainBody,
	makeEnv,
	makeProject,
	post,
	promptsWith,
	startIn,
	user,
	waitFor,
} from "./fixtures/harness";

const envs: Env[] = [];
const tmpDirs: string[] = [];
const mk = (o = {}) => {
	const e = makeEnv(o);
	envs.push(e);
	return e;
};
const mkTmp = () => {
	const d = mkdtempSync(join(tmpdir(), "agy-pr3-test-"));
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

const SID = (tag: string) => `pr3-${tag}-0000-0000-000000000001`;
const POINTER_RE =
	/^Earlier conversation context is saved at ([^\n;]+); read it if needed to answer the request below\.\n\n/;

describe("-32002 session recovery config and self-healing (Refs #1177)", () => {
	test("recoverLostSession defaults to true and supports --no-recover-lost-session flag and env opt-out", () => {
		const h = mkTmp();
		expect(buildConfig([], {}, h).recoverLostSession).toBe(true);
		expect(
			buildConfig(["--no-recover-lost-session"], {}, h).recoverLostSession,
		).toBe(false);
		expect(
			buildConfig(
				[],
				{ HOV_ROUTER_AGY_ADAPTER_NO_RECOVER_LOST_SESSION: "1" },
				h,
			).recoverLostSession,
		).toBe(false);
	});

	test("transparently recovers -32002 lost session via fresh session/new + private TMPDIR handoff without systemPrompt.append", async () => {
		const env = mk({ trace: true });
		const sid = SID("recover");
		const ws = makeProject(env, "recover", sid);

		const r0 = await post(
			env,
			sid,
			mainBody(ws, [user("RECOVERY_GOAL: design payment retry queue")]),
		);
		expect(r0.status).toBe(200);
		const firstAcpId = fakeLog(env).find((e) => e.ev === "session-new").session;

		const m1 = [
			user("RECOVERY_GOAL: design payment retry queue"),
			assistant(r0.text),
			user("Add jittered exponential backoff"),
		];
		const r1 = await post(env, sid, mainBody(ws, m1));
		expect(r1.status).toBe(200);

		// Stop adapter and delete fake-agent's session store so session/resume returns -32002
		await env.adapter?.stop();
		rmSync(join(env.fakeState, "fake-sessions.json"));
		startIn(env);

		const m2 = [...m1, assistant(r1.text), user("Now write the unit tests")];
		const r2 = await post(env, sid, mainBody(ws, m2));
		expect(r2.status).toBe(200);
		expect(r2.text).toContain(
			"› Recovered expired Antigravity session (context handed off)",
		);

		const news = fakeLog(env).filter((e) => e.ev === "session-new");
		expect(news).toHaveLength(2);
		const recoveredAcpId = news[1].session;
		expect(recoveredAcpId).not.toBe(firstAcpId);

		// sessions.json updated to the new ACP id
		const bindings = JSON.parse(
			readFileSync(join(env.stateDir, "sessions.json"), "utf8"),
		);
		expect(bindings[sid].acpId).toBe(recoveredAcpId);
		expect(adapterLog(env).some((e) => e.ev === "acp-session-recovered")).toBe(
			true,
		);

		// Handoff digest written to private TMPDIR contains prior conversation context
		const prompts = fakeLog(env).filter((e) => e.ev === "prompt");
		expect(prompts).toHaveLength(3);
		const m = POINTER_RE.exec(prompts[2].text);
		expect(m).not.toBeNull();
		const handoffPath = m?.[1] ?? "";
		expect(existsSync(handoffPath)).toBe(true);
		const digest = readFileSync(handoffPath, "utf8");
		expect(digest).toContain("recovering expired Antigravity session");
		expect(digest).toContain("RECOVERY_GOAL: design payment retry queue");
		expect(digest).toContain("Add jittered exponential backoff");

		// Planted negative (#1216): MUST NEVER send _meta.antigravity.systemPrompt.append to agy
		const tracePath = join(env.stateDir, "acp-trace.ndjson");
		expect(existsSync(tracePath)).toBe(true);
		const rawTrace = readFileSync(tracePath, "utf8");
		expect(rawTrace).not.toContain("systemPrompt");
		expect(rawTrace).not.toContain("antigravity.systemPrompt");

		// Next turn continues normally on the recovered session without a second handoff
		const r3 = await post(
			env,
			sid,
			mainBody(ws, [...m2, assistant(r2.text), user("run the tests")]),
		);
		expect(r3.status).toBe(200);
		expect(r3.text).not.toContain("Recovered expired Antigravity session");
		expect(r3.text).not.toContain("Context handoff");
		expect(fakeLog(env).filter((e) => e.ev === "session-new")).toHaveLength(2);
	});

	test("preserves 409 fail-closed behavior on -32002 when recoverLostSession is false", async () => {
		const env = mk({ recoverLostSession: false });
		const sid = SID("norecover");
		const ws = makeProject(env, "norecover", sid);
		const r0 = await post(env, sid, mainBody(ws, [user("start")]));
		expect(r0.status).toBe(200);

		await env.adapter?.stop();
		rmSync(join(env.fakeState, "fake-sessions.json"));
		startIn(env);

		const r1 = await post(
			env,
			sid,
			mainBody(ws, [user("start"), assistant(r0.text), user("continue")]),
		);
		expect(r1.status).toBe(409);
		expect(r1.error?.message).toContain("no longer has session");
		expect(fakeLog(env).filter((e) => e.ev === "session-new")).toHaveLength(1);
	});
});

describe("authenticated loopback /health and /status", () => {
	test("requires adapter-key auth and returns structured runtime snapshot", async () => {
		const env = mk({ queueWaitMs: 8000 });
		const sidA = SID("health-a");
		const sidB = SID("health-b");
		const wsA = makeProject(env, "healthA", sidA);
		const wsB = makeProject(env, "healthB", sidB);

		// Unauthenticated requests get 401
		const noAuthH = await fetch(`${env.url}/health`);
		expect(noAuthH.status).toBe(401);
		const badAuthS = await fetch(`${env.url}/status`, {
			headers: { "x-api-key": "wrong-key" },
		});
		expect(badAuthS.status).toBe(401);

		// Idle state
		const idleRes = await fetch(`${env.url}/health`, {
			headers: { "x-api-key": API_KEY },
		});
		expect(idleRes.status).toBe(200);
		const idle = (await idleRes.json()) as Record<string, unknown>;
		expect(idle.ok).toBe(true);
		expect(typeof idle.version).toBe("string");
		expect((idle.version as string).length).toBeGreaterThan(0);
		expect(idle.banned).toBe(false);
		expect(idle.activeTurns).toBe(0);
		expect(idle.liveProcesses).toBe(0);
		expect(idle.maxProcesses).toBe(1);
		expect(idle.queueLength).toBe(0);
		expect(idle.workspaces).toEqual([]);
		expect(idle.quotaHolds).toEqual({});

		// While a SLOW turn is running in A and B is queued
		const running = post(env, sidA, mainBody(wsA, [user("SLOW work")]));
		expect(await waitFor(() => promptsWith(env, "SLOW") === 1)).toBe(true);
		const queued = post(env, sidB, mainBody(wsB, [user("queued B")]));
		expect(
			await waitFor(() => (env.adapter?.pool.queueLength ?? 0) === 1),
		).toBe(true);

		const busyRes = await fetch(`${env.url}/status`, {
			headers: { "x-api-key": API_KEY },
		});
		expect(busyRes.status).toBe(200);
		const busy = (await busyRes.json()) as {
			ok: boolean;
			activeTurns: number;
			liveProcesses: number;
			queueLength: number;
			workspaces: Array<{
				workspace: string;
				busy: boolean;
				activeTurns: number;
			}>;
		};
		expect(busy.ok).toBe(true);
		expect(busy.activeTurns).toBe(1);
		expect(busy.liveProcesses).toBe(1);
		expect(busy.queueLength).toBe(1);
		expect(busy.workspaces.some((w) => w.workspace === wsA && w.busy)).toBe(
			true,
		);

		// Cancel A so test finishes cleanly
		await post(
			env,
			sidA,
			mainBody(wsA, [user("SLOW work"), assistant("..."), user("stop")]),
		);
		await Promise.all([running, queued]);

		// Quota hold and BANNED status are reflected
		env.adapter?.state.holdQuota("gemini-4-neon", {
			until: Date.now() + 60_000,
			resetAt: Date.now() + 60_000,
			notice: "Quota reached",
			since: new Date().toISOString(),
		});
		env.adapter?.state.latchBan("test-ban");
		const bannedRes = await fetch(`${env.url}/health`, {
			headers: { "x-api-key": API_KEY },
		});
		const bannedJson = (await bannedRes.json()) as {
			ok: boolean;
			banned: boolean;
			quotaHolds: Record<string, unknown>;
		};
		expect(bannedJson.ok).toBe(false);
		expect(bannedJson.banned).toBe(true);
		expect(bannedJson.quotaHolds["gemini-4-neon"]).toBeDefined();
	});
});

describe("runtime hygiene: late-tool-update, pool waiter cleanup, journal compaction, history-sync", () => {
	test("logs post-end_turn tool_call_update as late-tool-update separate from orphan-agent-chunk", async () => {
		const env = mk();
		const sid = SID("late");
		const ws = makeProject(env, "late", sid);
		const r1 = await post(env, sid, mainBody(ws, [user("hello")]));
		expect(r1.status).toBe(200);
		const acp = fakeLog(env).find((e) => e.ev === "session-new").session;
		const host = env.adapter?.pool.peek(ws) as unknown as {
			onUpdate(n: unknown): void;
		};

		// Benign late tool_call_update after end_turn -> late-tool-update, NOT orphanChunks
		host.onUpdate({
			sessionId: acp,
			update: {
				sessionUpdate: "tool_call_update",
				toolCallId: "late-tc-1",
				status: "completed",
			},
		});
		const r2 = await post(
			env,
			sid,
			mainBody(ws, [user("hello"), assistant(r1.text), user("next turn")]),
		);
		expect(r2.status).toBe(200);
		expect(r2.text).not.toContain("while no turn was open");
		expect(
			adapterLog(env).some(
				(e) => e.ev === "late-tool-update" && e.toolCallId === "late-tc-1",
			),
		).toBe(true);
		expect(adapterLog(env).some((e) => e.ev === "orphan-agent-chunk")).toBe(
			false,
		);

		// Real orphan agent_message_chunk -> orphan-agent-chunk and reported on next turn
		host.onUpdate({
			sessionId: acp,
			update: {
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: "background cron message" },
			},
		});
		expect(adapterLog(env).some((e) => e.ev === "orphan-agent-chunk")).toBe(
			true,
		);
		const r3 = await post(
			env,
			sid,
			mainBody(ws, [
				user("hello"),
				assistant(r1.text),
				user("next turn"),
				assistant(r2.text),
				user("after orphan"),
			]),
		);
		expect(r3.text).toContain("sent 1 message(s) while no turn was open");
	});

	test("pool.ts removes timed-out waiters from waiters Set inside done()", async () => {
		const env = mk({ queueWaitMs: 120 });
		const sidA = SID("wait-a");
		const sidB = SID("wait-b");
		const wsA = makeProject(env, "waitA", sidA);
		const wsB = makeProject(env, "waitB", sidB);

		const running = post(env, sidA, mainBody(wsA, [user("SLOW work")]));
		expect(await waitFor(() => promptsWith(env, "SLOW") === 1)).toBe(true);

		// Second workspace times out waiting for the slot -> 529
		const timedOut = await post(env, sidB, mainBody(wsB, [user("late")]));
		expect(timedOut.status).toBe(529);

		// Internal waiters Set must NOT leak the timed-out callback while A is still running
		const waiters = (
			env.adapter?.pool as unknown as { waiters: Set<() => void> }
		).waiters;
		expect(waiters.size).toBe(0);

		await post(
			env,
			sidA,
			mainBody(wsA, [user("SLOW work"), assistant("..."), user("stop")]),
		);
		await running;
	});

	test("compacts journal.ndjson on startup when >5,000 lines or past retention while preserving recent state", () => {
		expect(DEFAULT_JOURNAL_MAX_LINES).toBe(5_000);
		const dir = mkTmp();
		const journalPath = join(dir, "journal.ndjson");
		const sessionsPath = join(dir, "sessions.json");
		const activeKey = SID("journal-active");
		const kh = keyHash(activeKey);
		writeFileSync(
			sessionsPath,
			JSON.stringify({ [activeKey]: { workspace: "/tmp/ws", acpId: "a1" } }),
		);

		const nowIso = new Date().toISOString();
		const oldIso = new Date(Date.now() - 30 * 24 * 60 * 60_000).toISOString();
		const lines: string[] = [];
		// 4,900 old/redundant lines + 200 recent state updates for 50 fingerprints + active session deliveries
		for (let i = 0; i < 4_900; i++) {
			lines.push(
				JSON.stringify({
					t: oldIso,
					fp: `old-fp-${i % 100}`,
					state: "completed",
				}),
			);
		}
		lines.push(
			JSON.stringify({
				t: nowIso,
				kh,
				idx: 0,
				parts: [sha("before-reset")],
			}),
		);
		lines.push(JSON.stringify({ t: nowIso, kh, state: "history-reset" }));
		lines.push(
			JSON.stringify({
				t: nowIso,
				kh,
				idx: 2,
				parts: [sha("delivered-block-a"), sha("delivered-block-b")],
			}),
		);
		for (let i = 0; i < 150; i++) {
			const fp = `recent-fp-${i % 30}`;
			lines.push(
				JSON.stringify({
					t: nowIso,
					fp,
					state: i >= 120 ? "completed" : "dispatched",
				}),
			);
		}
		writeFileSync(journalPath, `${lines.join("\n")}\n`);

		const st1 = new AdapterState(dir);
		const compactedLines = readFileSync(journalPath, "utf8")
			.split("\n")
			.filter(Boolean);
		expect(compactedLines.length).toBeLessThan(100);
		expect(st1.priorRuns.get("recent-fp-0")).toBe("completed");
		expect(st1.priorRuns.has("old-fp-0")).toBe(false);
		expect(
			st1.undelivered(kh, 2, [
				"delivered-block-a",
				"delivered-block-b",
				"fresh-block-c",
			]),
		).toEqual(["fresh-block-c"]);

		// Second startup reads the compacted journal and reconstructs identical state
		const st2 = new AdapterState(dir);
		expect(st2.priorRuns.get("recent-fp-0")).toBe("completed");
		expect(
			st2.undelivered(kh, 2, [
				"delivered-block-a",
				"delivered-block-b",
				"fresh-block-c",
			]),
		).toEqual(["fresh-block-c"]);
	});

	test("history-sync planTurnHistory refuses rewind without new compactionSig", () => {
		const plan = planTurnHistory({
			idx: 0,
			priorLastIdx: 4,
			localCompactedAtIndex: 4,
			priorCompactionSig: null,
			priorAcpId: "acp-1",
			messages: [user("rewound")],
			transcriptPath: null,
		});
		expect(plan.action).toBe("refuse-rewind");
	});
});
