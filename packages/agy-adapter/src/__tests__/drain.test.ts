import { afterAll, describe, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stopOnSignal } from "../cli";
import {
	API_KEY,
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
	type Res,
	startIn,
	user,
	waitFor,
} from "./fixtures/harness";

// A stop drains: running turns finish, new turns are refused with a retry-after Claude Code honours (2.1.346 resends a
// 409 10 times, waiting at least a retry-after of up to 60 s; measured 2026-12-11), and the turns still running when
// the drain ends are stopped with the adapter.
const OUTPUT_LIMIT =
	"<system-reminder>\nOutput token limit hit. Resume directly — no apology, no recap of what you were doing. Pick up mid-thought if that is where the cut happened. Break remaining work into smaller pieces.\n</system-reminder>";

const envs: Env[] = [];
const mk = (...a: Parameters<typeof makeEnv>) => {
	const e = makeEnv(...a);
	envs.push(e);
	return e;
};
afterAll(async () => {
	for (const e of envs) await e.cleanup();
});
const SID = (n: string) => `drain-${n}-0000-0000-000000000001`;
const status = async (env: Env) =>
	(await (
		await fetch(`${env.url}/status`, { headers: { "x-api-key": API_KEY } })
	).json()) as { activeTurns: number; draining: boolean };
const prompted = (env: Env) =>
	fakeLog(env).filter((e) => e.ev === "prompt").length;

describe("a stop drains running turns", () => {
	test("a running turn finishes before the drain ends, and the drain ends when it does", async () => {
		const env = mk();
		const sid = SID("finish");
		const ws = makeProject(env, "finish", sid);
		const running = post(env, sid, mainBody(ws, [user("DRIP15")]));
		await waitFor(() => prompted(env) === 1);
		const t0 = Date.now();
		const left = await env.adapter?.drain(20_000);
		const took = Date.now() - t0;
		const r = await running;
		expect(left).toBe(0);
		expect(r.status).toBe(200);
		expect(r.stop).toBe("end_turn");
		expect(r.text).toContain("drip done.");
		expect(took).toBeLessThan(10_000);
		expect(fakeLog(env).some((e) => e.ev === "cancel")).toBe(false);
		const log = adapterLog(env);
		expect(log.find((e) => e.ev === "drain-start")?.activeTurns).toBe(1);
		expect(log.find((e) => e.ev === "drain-end")?.activeTurns).toBe(0);
	});

	test("a new turn during the drain is refused with a retry-after under 60 s and never reaches agy", async () => {
		const env = mk();
		const a = SID("busy");
		const wsA = makeProject(env, "busy", a);
		const b = "drain-newt-0000-0000-000000000001";
		const wsB = makeProject(env, "newt", b);
		const running = post(env, a, mainBody(wsA, [user("DRIP15")]));
		await waitFor(() => prompted(env) === 1);
		const drained = env.adapter?.drain(20_000);
		expect((await status(env)).draining).toBe(true);
		const r = await post(env, b, mainBody(wsB, [user("a new question")]));
		expect(r.status).toBe(409);
		expect(r.headers["x-should-retry"]).toBe("true");
		const after = Number(r.headers["retry-after"]);
		expect(after).toBeGreaterThan(0);
		expect(after).toBeLessThanOrEqual(60);
		expect(r.error?.message).toContain("restarting");
		expect(r.error?.message).toContain("sends this message again by itself");
		expect(promptsWith(env, "a new question")).toBe(0);
		expect(await drained).toBe(0);
		expect((await running).text).toContain("drip done.");
		expect(
			adapterLog(env).filter((e) => e.ev === "refused-draining"),
		).toHaveLength(1);
	});

	const expectResendable = (r: Res) => {
		expect(r.status).toBe(409);
		expect(r.headers["x-should-retry"]).toBe("true");
		expect(Number(r.headers["retry-after"])).toBeGreaterThan(0);
		expect(Number(r.headers["retry-after"])).toBeLessThanOrEqual(60);
		expect(r.error?.message).toContain("restarting");
	};

	test("new turns already waiting for a process when the drain starts never reach agy, and run once after the restart", async () => {
		const env = mk({ maxProcesses: 1, maxQueue: 2, queueWaitMs: 20_000 });
		const a = SID("slot");
		const wsA = makeProject(env, "slot", a);
		const waiting = ["q-one", "q-two"].map((n) => {
			const sid = SID(n);
			return {
				sid,
				text: `question ${n}`,
				body: mainBody(makeProject(env, n, sid), [user(`question ${n}`)]),
			};
		});
		const running = post(env, a, mainBody(wsA, [user("DRIP15")]));
		await waitFor(() => prompted(env) === 1);
		const queued = waiting.map((w) => post(env, w.sid, w.body));
		await waitFor(() => env.adapter?.pool.queueLength === 2);
		expect(env.adapter?.pool.queueLength).toBe(2);
		expect((await status(env)).activeTurns).toBe(1);
		const drained = env.adapter?.drain(20_000);
		for (const r of await Promise.all(queued)) expectResendable(r);
		// Told at once, not when the running turn ends: a long one would outlast their queue wait.
		expect((await status(env)).activeTurns).toBe(1);
		expect((await running).text).toContain("drip done.");
		expect(await drained).toBe(0);
		expect(env.adapter?.pool.queueLength).toBe(0);
		expect(env.adapter?.pool.statusSnapshot().activeTurns).toBe(0);
		expect(prompted(env)).toBe(1);

		await env.adapter?.stop();
		startIn(env);
		for (const w of waiting) {
			const r = await post(env, w.sid, w.body);
			expect(r.status).toBe(200);
			expect(promptsWith(env, w.text)).toBe(1);
		}
	});

	test("a message waiting for a process does not cost another chat the answer held for it", async () => {
		const env = mk({
			maxProcesses: 1,
			maxQueue: 1,
			queueWaitMs: 20_000,
			yieldAfterMs: 400,
		});
		const a = SID("keeps");
		const wsA = makeProject(env, "keeps", a);
		const first = user("DRIP15");
		const r1 = await post(env, a, mainBody(wsA, [first]));
		expect(r1.stop).toBe("max_tokens");
		const b = SID("waits");
		const queued = post(
			env,
			b,
			mainBody(makeProject(env, "waits", b), [user("waits its turn")]),
		);
		await waitFor(() => env.adapter?.pool.queueLength === 1);
		expect(env.adapter?.pool.queueLength).toBe(1);
		const drained = env.adapter?.drain(20_000);
		expectResendable(await queued);
		await waitFor(
			() => env.adapter?.pool.statusSnapshot().activeTurns === 0,
			10_000,
		);
		const r2 = await post(
			env,
			a,
			mainBody(wsA, [first, assistant(r1.text), user(OUTPUT_LIMIT)]),
		);
		expect(r2.status).toBe(200);
		expect(r1.text + r2.text).toContain("drip done.");
		expect(await drained).toBe(0);
		expect(prompted(env)).toBe(1);
		expect(adapterLog(env).some((e) => e.ev === "agent-stop-idle")).toBe(false);
	});

	test("a message whose turn to open a session does not come during the drain is resent", async () => {
		const env = mk({ maxProcesses: 2, queueWaitMs: 300 });
		const flag = join(env.fakeState, "flag-slow-new");
		writeFileSync(flag, "");
		const ask = (n: string) => {
			const sid = SID(n);
			return post(
				env,
				sid,
				mainBody(makeProject(env, n, sid), [user(`ask ${n}`)]),
			);
		};
		const slow = ask("slowopen");
		await waitFor(() => adapterLog(env).some((e) => e.ev === "agent-start"));
		const behind = ask("behind");
		await waitFor(() => env.adapter?.pool.liveCount === 2);
		expect(env.adapter?.pool.liveCount).toBe(2);
		const drained = env.adapter?.drain(20_000);
		expectResendable(await behind);
		expectResendable(await slow);
		expect(await drained).toBe(0);
		expect(prompted(env)).toBe(0);
		rmSync(flag, { force: true });
	});

	test("a drain that starts while a new turn's session is opening refuses that turn", async () => {
		const env = mk();
		const flag = join(env.fakeState, "flag-slow-new");
		writeFileSync(flag, "");
		const sid = SID("opening");
		const ws = makeProject(env, "opening", sid);
		const opening = post(env, sid, mainBody(ws, [user("asked too late")]));
		await waitFor(() => adapterLog(env).some((e) => e.ev === "agent-start"));
		const drained = env.adapter?.drain(20_000);
		expectResendable(await opening);
		expect(await drained).toBe(0);
		expect(promptsWith(env, "asked too late")).toBe(0);
		rmSync(flag, { force: true });
	});

	test("Claude Code's continuation of a yielded turn is served during the drain", async () => {
		const env = mk({ yieldAfterMs: 400 });
		const sid = SID("cont");
		const ws = makeProject(env, "cont", sid);
		const first = user("DRIP25");
		const r1 = await post(env, sid, mainBody(ws, [first]));
		expect(r1.stop).toBe("max_tokens");
		const drained = env.adapter?.drain(20_000);
		let history = [first, assistant(r1.text), user(OUTPUT_LIMIT)];
		let text = r1.text;
		for (let i = 0; i < 10; i++) {
			const r = await post(env, sid, mainBody(ws, history));
			expect(r.status).toBe(200);
			text += r.text;
			if (r.text.includes("drip done.")) break;
			history = [
				...history,
				assistant(r.text),
				user(r.stop === "max_tokens" ? OUTPUT_LIMIT : "continue"),
			];
		}
		expect(text).toContain("drip done.");
		expect(await drained).toBe(0);
		expect(prompted(env)).toBe(1);
		expect(adapterLog(env).some((e) => e.ev === "refused-draining")).toBe(
			false,
		);
	});

	test("an answer to a permission card is served during the drain", async () => {
		const env = mk();
		const sid = SID("perm");
		const ws = makeProject(env, "perm", sid);
		const first = user("RUN npm test");
		const r1 = await post(env, sid, mainBody(ws, [first]));
		expect(askId(r1.text)).not.toBeNull();
		const drained = env.adapter?.drain(20_000);
		const r2 = await post(
			env,
			sid,
			mainBody(ws, [first, assistant(r1.text), user("1")]),
		);
		expect(r2.status).toBe(200);
		expect(r2.text).toContain("Ran (simulated, option allow): npm test");
		expect(await drained).toBe(0);
	});

	test("a turn still running when the drain ends is left to stop with the adapter", async () => {
		const env = mk();
		const sid = SID("hang");
		const ws = makeProject(env, "hang", sid);
		// the stop closes the response mid-stream
		const hung = post(env, sid, mainBody(ws, [user("HANG")])).catch(
			() => "closed",
		);
		await waitFor(() => prompted(env) === 1);
		const t0 = Date.now();
		const left = await env.adapter?.drain(1500);
		const took = Date.now() - t0;
		expect(left).toBe(1);
		expect(took).toBeGreaterThanOrEqual(1400);
		expect(took).toBeLessThan(3000);
		expect(adapterLog(env).find((e) => e.ev === "drain-end")?.activeTurns).toBe(
			1,
		);
		await env.adapter?.stop();
		env.adapter = null;
		expect(await hung).toBe("closed");
	});

	test("an answer that finishes during the drain holds it for drainAnswerMs from then, and no longer", async () => {
		const env = mk({ yieldAfterMs: 400, drainAnswerMs: 1000 });
		const sid = SID("held");
		const ws = makeProject(env, "held", sid);
		const r = await post(env, sid, mainBody(ws, [user("DRIP40")]));
		expect(r.stop).toBe("max_tokens");
		const t0 = Date.now();
		const drained = env.adapter?.drain(30_000);
		while ((await status(env)).activeTurns > 0)
			await new Promise((done) => setTimeout(done, 50));
		// the turn itself outlasts drainAnswerMs
		expect(Date.now() - t0).toBeGreaterThan(1000);
		const finished = Date.now();
		expect(await drained).toBe(0);
		expect(Date.now() - finished).toBeGreaterThanOrEqual(700);
		expect(Date.now() - finished).toBeLessThan(5000);
	});

	test("a request the adapter is still answering holds the drain", async () => {
		const env = mk({ transcriptWaitMs: 1500 });
		// no transcript: the adapter looks for one for transcriptWaitMs, then refuses
		const refused = post(
			env,
			SID("pending"),
			mainBody(makeProject(env, "pending"), [user("hello")]),
		);
		await new Promise((done) => setTimeout(done, 300));
		await env.adapter?.drain(20_000);
		await env.adapter?.stop();
		env.adapter = null;
		expect((await refused).status).toBe(409);
	});

	test("a drain with nothing running ends at once", async () => {
		const env = mk();
		const t0 = Date.now();
		expect(await env.adapter?.drain(20_000)).toBe(0);
		expect(Date.now() - t0).toBeLessThan(500);
	});
});

describe("the stop signal", () => {
	const fakeRunning = (drain: () => Promise<number>) => {
		const calls: string[] = [];
		return {
			calls,
			running: {
				drain: async (ms: number) => {
					calls.push(`drain ${ms}`);
					return drain();
				},
				stop: async () => {
					calls.push("stop");
				},
			},
		};
	};
	const exitInto = (codes: number[]) =>
		((c: number) => {
			codes.push(c);
			return undefined as never;
		}) as (c: number) => never;

	test("the first signal drains, then stops and exits 0", async () => {
		const { calls, running } = fakeRunning(async () => 2);
		const codes: number[] = [];
		const lines: string[] = [];
		await stopOnSignal(running, 600_000, exitInto(codes), (l) =>
			lines.push(l),
		)();
		expect(calls).toEqual(["drain 600000", "stop"]);
		expect(codes).toEqual([0]);
		expect(lines.join("\n")).toContain("2 turn(s) still running");
	});

	test("a second signal during the drain skips it", async () => {
		const { calls, running } = fakeRunning(() => new Promise(() => {}));
		const codes: number[] = [];
		const onSignal = stopOnSignal(running, 600_000, exitInto(codes), () => {});
		void onSignal();
		const t0 = Date.now();
		await onSignal();
		expect(Date.now() - t0).toBeLessThan(500);
		expect(calls).toEqual(["drain 600000", "stop"]);
		expect(codes).toEqual([0]);
	});
});
