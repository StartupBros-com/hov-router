import { afterAll, describe, expect, test } from "bun:test";
import {
	adapterLog,
	alive,
	assistant,
	type Env,
	fakeLog,
	mainBody,
	makeEnv,
	makeProject,
	post,
	promptsWith,
	user,
	waitFor,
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

let n = 0;
const sid = (label: string) => `pool-${label}-${++n}-0123456789`;
const pids = (env: Env) => [
	...new Set(
		fakeLog(env)
			.filter((e) => e.ev === "session-new" || e.ev === "session-resume")
			.map((e) => e.pid as number),
	),
];

describe("process owner and queue", () => {
	test("one agy process per workspace: two conversations in one folder share a process", async () => {
		const env = mk({ maxProcesses: 2 });
		const a = sid("a");
		const b = sid("b");
		const ws = makeProject(env, "shared", a);
		makeProject(env, "shared", b);
		await post(env, a, mainBody(ws, [user("one")]));
		await post(env, b, mainBody(ws, [user("two")]));
		expect(pids(env)).toHaveLength(1);
		expect(fakeLog(env).filter((e) => e.ev === "session-new")).toHaveLength(2);
	});

	test("the default cap of 1 serves a second folder by stopping the idle process of the first, which later resumes", async () => {
		const env = mk();
		const a = sid("a");
		const b = sid("b");
		const wsA = makeProject(env, "A", a);
		const wsB = makeProject(env, "B", b);
		const a1 = await post(env, a, mainBody(wsA, [user("in A")]));
		expect(a1.status).toBe(200);
		const [pidA] = pids(env);
		const b1 = await post(env, b, mainBody(wsB, [user("in B")]));
		expect(b1.status).toBe(200);
		expect(alive(pidA)).toBe(false);
		expect(pids(env)).toHaveLength(2);
		const a2 = await post(
			env,
			a,
			mainBody(wsA, [user("in A"), assistant(a1.text), user("back in A")]),
		);
		expect(a2.status).toBe(200);
		expect(
			fakeLog(env).some((e) => e.ev === "session-resume" && e.cwd === wsA),
		).toBe(true);
		expect(env.adapter?.pool.liveCount).toBe(1);
	});

	test("with a busy process and a free queue slot a request waits, then is served when the turn ends", async () => {
		const env = mk({ queueWaitMs: 8000 });
		const a = sid("a");
		const b = sid("b");
		const wsA = makeProject(env, "A", a);
		const wsB = makeProject(env, "B", b);
		const running = post(env, a, mainBody(wsA, [user("STREAMY go")]));
		expect(await waitFor(() => promptsWith(env, "STREAMY") === 1)).toBe(true);
		const queued = post(env, b, mainBody(wsB, [user("hello from B")]));
		expect(
			await waitFor(() => (env.adapter?.pool.queueLength ?? 0) === 1),
		).toBe(true);
		expect((await running).text).toContain("chunk-10");
		const q = await queued;
		expect(q.status).toBe(200);
		expect(q.text).toContain("hello from B");
		expect(adapterLog(env).some((e) => e.ev === "queued")).toBe(true);
		expect(env.adapter?.pool.queueLength).toBe(0);
	});

	test("a full queue is refused with an overloaded error and nothing reaches the agent", async () => {
		const env = mk({ maxQueue: 1, queueWaitMs: 8000 });
		const ids = [sid("a"), sid("b"), sid("c")];
		const wss = ["A", "B", "C"].map((x, i) => makeProject(env, x, ids[i]));
		const running = post(env, ids[0], mainBody(wss[0], [user("STREAMY go")]));
		expect(await waitFor(() => promptsWith(env, "STREAMY") === 1)).toBe(true);
		const queued = post(env, ids[1], mainBody(wss[1], [user("queued B")]));
		expect(
			await waitFor(() => (env.adapter?.pool.queueLength ?? 0) === 1),
		).toBe(true);
		const refused = await post(
			env,
			ids[2],
			mainBody(wss[2], [user("refused C")]),
		);
		expect(refused.status).toBe(529);
		expect(refused.headers["x-should-retry"]).toBe("false");
		expect(refused.error?.type).toBe("overloaded_error");
		expect(promptsWith(env, "refused C")).toBe(0);
		await running;
		expect((await queued).status).toBe(200);
		expect(promptsWith(env, "refused C")).toBe(0);
	});

	test("a request that waits past the queue wait is refused as overloaded", async () => {
		const env = mk({ queueWaitMs: 300 });
		const a = sid("a");
		const b = sid("b");
		const wsA = makeProject(env, "A", a);
		const wsB = makeProject(env, "B", b);
		const running = post(env, a, mainBody(wsA, [user("SLOW work")]));
		expect(await waitFor(() => promptsWith(env, "SLOW") === 1)).toBe(true);
		const r = await post(env, b, mainBody(wsB, [user("too late")]));
		expect(r.status).toBe(529);
		expect(r.headers["x-should-retry"]).toBe("false");
		expect(r.error?.type).toBe("overloaded_error");
		expect(r.error?.message).toContain("busy: A");
		expect(r.error?.message).toContain("--max-processes");
		expect(env.adapter?.pool.queueLength).toBe(0);
		// Claude Code follows an exhausted streaming 529 with a non-streaming resend of the same turn:
		// replay the real overload reason as a non-retryable 409 instead of "non-streaming requests are not supported".
		const fallback = await post(env, b, {
			...mainBody(wsB, [user("too late")]),
			stream: false,
		});
		expect(fallback.status).toBe(409);
		expect(fallback.headers["x-should-retry"]).toBe("false");
		expect(fallback.error?.message).toContain("stayed at its limit");
		expect(fallback.error?.message).toContain("busy: A");
		expect(fallback.error?.message).not.toContain("non-streaming");
		await post(
			env,
			a,
			mainBody(wsA, [user("SLOW work"), assistant("..."), user("stop it")]),
		);
		await running;
	});

	test("with a cap of 2 two folders run at once in two processes", async () => {
		const env = mk({ maxProcesses: 2 });
		const a = sid("a");
		const b = sid("b");
		const wsA = makeProject(env, "A", a);
		const wsB = makeProject(env, "B", b);
		const [ra, rb] = await Promise.all([
			post(env, a, mainBody(wsA, [user("STREAMY A")])),
			post(env, b, mainBody(wsB, [user("STREAMY B")])),
		]);
		expect(ra.status).toBe(200);
		expect(rb.status).toBe(200);
		const ps = pids(env);
		expect(ps).toHaveLength(2);
		expect(env.adapter?.pool.liveCount).toBe(2);
		// each agent saw only its own folder
		expect(
			fakeLog(env)
				.filter((e) => e.ev === "session-new")
				.map((e) => e.cwd)
				.sort(),
		).toEqual([wsA, wsB].sort());
	});

	test("a request refused before it reaches the agent gives its process slot back", async () => {
		const env = mk();
		const a = sid("a");
		const wsA = makeProject(env, "A", a);
		const bad = await post(
			env,
			a,
			mainBody(wsA, [user("<system-reminder>only</system-reminder>")]),
		);
		expect(bad.status).toBe(409);
		expect(env.adapter?.pool.liveCount).toBe(0);
	});

	test("idle processes are stopped by the sweep", async () => {
		const env = mk();
		const a = sid("a");
		const wsA = makeProject(env, "A", a);
		await post(env, a, mainBody(wsA, [user("hello")]));
		const [pid] = pids(env);
		await new Promise((r) => setTimeout(r, 60));
		await env.adapter?.pool.sweepIdle(10);
		expect(alive(pid)).toBe(false);
		expect(env.adapter?.pool.liveCount).toBe(0);
	});
});
