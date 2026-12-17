/**
 * A message for a folder whose idle process is being stopped for another folder must wait for the stop and start a
 * fresh process: it is not handed the closing one, and sending it again is not refused (#1293).
 */
import { afterAll, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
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
afterAll(async () => {
	for (const e of envs) await e.cleanup();
});

/** Folder A answered once; folder B's first message then stops A's idle process (the default cap is one). */
async function stoppingFolderA(id: string) {
	const env = makeEnv();
	envs.push(env);
	const a = `${id}-a-0123456789`;
	const b = `${id}-b-0123456789`;
	const wsA = makeProject(env, "A", a);
	const wsB = makeProject(env, "B", b);
	const a1 = await post(env, a, mainBody(wsA, [user("in A")]));
	expect(a1.status).toBe(200);
	const pb = post(env, b, mainBody(wsB, [user("in B")]));
	const msgs = [user("in A"), assistant(a1.text)];
	return { env, a, wsA, pb, msgs };
}

test("a message sent while its folder's idle process is being stopped is delivered", async () => {
	const { env, a, wsA, pb, msgs } = await stoppingFolderA("stop-race-1");
	const next = [...msgs, user("second message in A")];
	const first = await post(env, a, mainBody(wsA, next));
	await pb;
	expect(first.error).toBeFalsy();
	expect(first.status).toBe(200);
	expect(promptsWith(env, "second message in A")).toBe(1);
});

test("sending that message again after it failed is not refused, and it is answered once", async () => {
	const { env, a, wsA, pb, msgs } = await stoppingFolderA("stop-race-2");
	const next = [...msgs, user("second message in A")];
	const first = await post(env, a, mainBody(wsA, next));
	await pb;
	const last = first.error
		? await post(env, a, mainBody(wsA, next), { retry: "1" })
		: first;
	expect(last.error).toBeFalsy();
	expect(promptsWith(env, "second message in A")).toBe(1);
});

test("a second message arriving in the same window is also delivered, once", async () => {
	const { env, a, wsA, pb, msgs } = await stoppingFolderA("stop-race-3");
	const p1 = post(env, a, mainBody(wsA, [...msgs, user("first message in A")]));
	const p2 = post(env, a, mainBody(wsA, [...msgs, user("other message in A")]));
	const [r1, r2] = await Promise.all([p1, p2]);
	await pb;
	// Two different messages in one conversation: at most one runs; the other is told to retry, never lost.
	const delivered = [
		promptsWith(env, "first message in A"),
		promptsWith(env, "other message in A"),
	];
	expect(delivered.every((n) => n <= 1)).toBe(true);
	expect(delivered.reduce((s, n) => s + n, 0)).toBeGreaterThanOrEqual(1);
	for (const [r, n] of [
		[r1, delivered[0]],
		[r2, delivered[1]],
	] as const)
		if (n === 0) expect(r.error).toBeTruthy();
		else expect(r.error).toBeFalsy();
});

/**
 * The stop is held open (the fake agent lingers after its input closes) and the second message is sent only once the
 * adapter has logged the stop, so the message is certain to arrive during it. maxProcesses stays 1 throughout: the
 * restarted process for A waits for a slot instead of starting beside B's.
 */
test("a message that arrives during the stop is delivered, and the process cap holds", async () => {
	const env = makeEnv({ queueWaitMs: 8000, maxQueue: 4 });
	envs.push(env);
	writeFileSync(join(env.fakeState, "flag-slow-exit"), "");
	const a = "stop-race-4-a-0123456789";
	const b = "stop-race-4-b-0123456789";
	const wsA = makeProject(env, "A", a);
	const wsB = makeProject(env, "B", b);
	const a1 = await post(env, a, mainBody(wsA, [user("in A")]));
	expect(a1.status).toBe(200);
	const pb = post(env, b, mainBody(wsB, [user("in B")]));
	expect(
		await waitFor(
			() => adapterLog(env).some((e) => e.ev === "agent-stop-idle"),
			5000,
		),
	).toBe(true);
	const second = await post(
		env,
		a,
		mainBody(wsA, [user("in A"), assistant(a1.text), user("during the stop")]),
	);
	const rb = await pb;
	expect(second.error).toBeFalsy();
	expect(second.status).toBe(200);
	expect(rb.status).toBe(200);
	expect(promptsWith(env, "during the stop")).toBe(1);
	const pids = [...new Set(fakeLog(env).map((e) => e.pid as number))];
	expect(pids.filter(alive).length).toBeLessThanOrEqual(1);
});
