import { afterAll, describe, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
	waitFor,
} from "./fixtures/harness";

// Hermes #177 (hermes-antigravity-acp 1b07928): two near-simultaneous cold opens hung the second session/new for 60 s
// and opened a Google sign-in page. The fake logs "overlap" when an open starts while another is in progress.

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
const sid = (label: string) => `open-${label}-${++n}-0123456789`;
const flagOn = (env: Env, name: string) =>
	writeFileSync(join(env.fakeState, `flag-${name}`), "");
const flagOff = (env: Env, name: string) =>
	rmSync(join(env.fakeState, `flag-${name}`), { force: true });
const overlaps = (env: Env) => fakeLog(env).filter((e) => e.ev === "overlap");
const initsReceived = (env: Env) =>
	fakeLog(env).filter((e) => e.ev === "recv" && e.method === "initialize");

describe("one agy start or session open at a time", () => {
	test("two folders starting together under maxProcesses 2 start one after the other", async () => {
		const env = mk({ maxProcesses: 2 });
		flagOn(env, "slow-init");
		const a = sid("a");
		const b = sid("b");
		const wsA = makeProject(env, "A", a);
		const wsB = makeProject(env, "B", b);
		const [ra, rb] = await Promise.all([
			post(env, a, mainBody(wsA, [user("in A")])),
			post(env, b, mainBody(wsB, [user("in B")])),
		]);
		expect(ra.status).toBe(200);
		expect(rb.status).toBe(200);
		expect(new Set(initsReceived(env).map((e) => e.pid)).size).toBe(2);
		expect(overlaps(env)).toEqual([]);
	});

	test("two conversations opening together in one folder send session/new one at a time", async () => {
		const env = mk();
		flagOn(env, "slow-new");
		const a = sid("a");
		const b = sid("b");
		const ws = makeProject(env, "shared", a);
		makeProject(env, "shared", b);
		const [ra, rb] = await Promise.all([
			post(env, a, mainBody(ws, [user("one")])),
			post(env, b, mainBody(ws, [user("two")])),
		]);
		expect(ra.status).toBe(200);
		expect(rb.status).toBe(200);
		expect(fakeLog(env).filter((e) => e.ev === "session-new")).toHaveLength(2);
		expect(overlaps(env)).toEqual([]);
	});

	test("at the default cap, another folder's request waits for a start in progress instead of stopping it", async () => {
		const env = mk({ queueWaitMs: 8000, acpRequestMs: 3000 });
		flagOn(env, "slow-init");
		const a = sid("a");
		const b = sid("b");
		const wsA = makeProject(env, "A", a);
		const wsB = makeProject(env, "B", b);
		const pa = post(env, a, mainBody(wsA, [user("in A")]));
		expect(await waitFor(() => initsReceived(env).length === 1)).toBe(true);
		const rb = await post(env, b, mainBody(wsB, [user("in B")]));
		const ra = await pa;
		expect(ra.status).toBe(200);
		expect(rb.status).toBe(200);
		expect(overlaps(env)).toEqual([]);
	});

	test("a conversation with an open session does not wait behind another folder's start", async () => {
		const env = mk({ maxProcesses: 2 });
		const a = sid("a");
		const b = sid("b");
		const wsA = makeProject(env, "A", a);
		const wsB = makeProject(env, "B", b);
		const a1 = await post(env, a, mainBody(wsA, [user("first in A")]));
		expect(a1.status).toBe(200);
		flagOn(env, "slow-init");
		let bDone = false;
		const pb = post(env, b, mainBody(wsB, [user("in B")])).then((r) => {
			bDone = true;
			return r;
		});
		expect(await waitFor(() => initsReceived(env).length === 2)).toBe(true);
		const a2 = await post(
			env,
			a,
			mainBody(wsA, [
				user("first in A"),
				assistant(a1.text),
				user("second in A"),
			]),
		);
		expect(a2.status).toBe(200);
		expect(bDone).toBe(false);
		expect((await pb).status).toBe(200);
	});

	test("a start that fails gives the lock back", async () => {
		const env = mk({ acpRequestMs: 300 });
		flagOn(env, "silent-init");
		const a = sid("a");
		const b = sid("b");
		const ws = makeProject(env, "w", a);
		makeProject(env, "w", b);
		const r1 = await post(env, a, mainBody(ws, [user("hello")]));
		expect(r1.status).toBe(503);
		flagOff(env, "silent-init");
		const r2 = await post(env, b, mainBody(ws, [user("hello again")]));
		expect(r2.status).toBe(200);
	});

	test("a conversation whose next turn arrives while a stuck agent is being stopped reopens under the lock", async () => {
		const env = mk({ cancelWaitMs: 300 });
		const a = sid("a");
		const b = sid("b");
		const ws = makeProject(env, "w", a);
		makeProject(env, "w", b);
		const b1 = await post(env, b, mainBody(ws, [user("hello B")]));
		expect(b1.status).toBe(200);
		const hung = post(env, a, mainBody(ws, [user("HANG now")]));
		expect(
			await waitFor(() => fakeLog(env).some((e) => e.ev === "hang-start")),
		).toBe(true);
		flagOn(env, "slow-resume");
		const nextA = post(
			env,
			a,
			mainBody(ws, [user("HANG now"), assistant("..."), user("are you there")]),
		);
		expect(
			await waitFor(() => adapterLog(env).some((e) => e.ev === "agent-kill")),
		).toBe(true);
		const b2 = await post(
			env,
			b,
			mainBody(ws, [user("hello B"), assistant(b1.text), user("again B")]),
		);
		expect(b2.status).toBe(200);
		expect((await nextA).status).toBe(200);
		await hung;
		expect(fakeLog(env).filter((e) => e.ev === "session-resume")).toHaveLength(
			2,
		);
		expect(overlaps(env)).toEqual([]);
	});

	test("a request kept waiting by another open past queueWaitMs is refused as overloaded", async () => {
		const env = mk({ acpRequestMs: 3000, queueWaitMs: 300 });
		flagOn(env, "silent-init");
		const a = sid("a");
		const b = sid("b");
		const ws = makeProject(env, "w", a);
		makeProject(env, "w", b);
		const pa = post(env, a, mainBody(ws, [user("first")]));
		expect(await waitFor(() => initsReceived(env).length === 1)).toBe(true);
		const rb = await post(env, b, mainBody(ws, [user("second")]));
		expect(rb.status).toBe(529);
		expect(rb.headers["x-should-retry"]).toBe("false");
		expect(rb.error?.message).toContain("opening");
		expect((await pa).status).toBe(503);
	});
});
