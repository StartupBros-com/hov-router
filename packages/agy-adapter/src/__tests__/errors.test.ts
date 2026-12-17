import { afterAll, describe, expect, test } from "bun:test";
import {
	existsSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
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
	promptsWith,
	sleep,
	startIn,
	user,
	waitFor,
} from "./fixtures/harness";

// How an agy failure reaches Claude Code. Measured 2026-12-08 with Claude Code 2.1.340 behind HoV Router's guard and
// an exclusive route profile: a 409 with x-should-retry: false is shown once as "API Error: 409 <message>" and does not
// bench the account; a 403 with it is shown once; an in-stream api_error is followed by one non-streaming resend whose
// answer is what Claude Code shows.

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
const sid = (label: string) => `errs-${label}-${++n}-0123456789`;
const setup = (
	label: string,
	overrides: Parameters<typeof makeEnv>[0] = {},
) => {
	const env = mk(overrides);
	const id = sid(label);
	const ws = makeProject(env, label, id);
	return { env, id, ws };
};
const flag = (env: Env, name: string) =>
	writeFileSync(join(env.fakeState, `flag-${name}`), "");
const holdFile = (env: Env) => join(env.stateDir, "quota-hold.json");
const noRetry = (h: Record<string, string>) => h["x-should-retry"] === "false";
const nonStream = (body: Record<string, unknown>) => ({
	...body,
	stream: false,
});

describe("quota with a reset", () => {
	test("fails the turn, holds new turns before Antigravity, survives a restart, and clears when the file goes", async () => {
		const { env, id, ws } = setup("quota-reset");
		const body = mainBody(ws, [user("QUOTARESET")]);
		const r = await post(env, id, body);
		expect(r.status).toBe(200);
		expect(r.error?.type).toBe("api_error");
		expect(r.error?.message).toContain("Individual quota reached");
		expect(r.error?.message).toContain("130h31m17s");

		// Claude Code's non-streaming resend of the same turn: one 409 it will not retry, with the hold's wait.
		const fb = await post(env, id, nonStream(body));
		expect(fb.status).toBe(409);
		expect(noRetry(fb.headers)).toBe(true);
		const wait = Number(fb.headers["retry-after"]);
		expect(wait).toBeGreaterThan(800);
		expect(wait).toBeLessThanOrEqual(900);
		expect(fb.error?.message).toContain("Individual quota reached");

		const next = await post(
			env,
			id,
			mainBody(ws, [user("QUOTARESET"), assistant("x"), user("next one")]),
		);
		expect(next.status).toBe(409);
		expect(noRetry(next.headers)).toBe(true);
		expect(Number(next.headers["retry-after"])).toBeGreaterThan(0);
		expect(next.error?.message).toContain("quota");
		expect(promptsWith(env, "next one")).toBe(0);

		await env.adapter?.stop();
		startIn(env);
		const afterRestart = await post(
			env,
			id,
			mainBody(ws, [user("QUOTARESET"), assistant("x"), user("after restart")]),
		);
		expect(afterRestart.status).toBe(409);
		expect(promptsWith(env, "after restart")).toBe(0);

		rmSync(holdFile(env));
		const cleared = await post(
			env,
			id,
			mainBody(ws, [user("QUOTARESET"), assistant("x"), user("cleared")]),
		);
		expect(cleared.status).toBe(200);
		expect(cleared.error).toBeNull();
		expect(promptsWith(env, "cleared")).toBe(1);
	});

	test("a hold ends at the reset agy gave, or at the cap if that comes first", async () => {
		const short = setup("quota-1s");
		const r = await post(
			short.env,
			short.id,
			mainBody(short.ws, [user("QUOTARESET1s")]),
		);
		expect(r.error?.message).toContain("Individual quota reached");
		await sleep(1100);
		const later = await post(
			short.env,
			short.id,
			mainBody(short.ws, [user("QUOTARESET1s"), assistant("x"), user("later")]),
		);
		expect(later.status).toBe(200);
		expect(promptsWith(short.env, "later")).toBe(1);

		const capped = setup("quota-cap", { quotaHoldMaxMs: 1000 });
		const c = await post(
			capped.env,
			capped.id,
			mainBody(capped.ws, [user("QUOTARESET")]),
		);
		expect(c.error?.message).toContain("130h31m17s");
		const hold = JSON.parse(readFileSync(holdFile(capped.env), "utf8"))[
			"gemini-4-neon"
		];
		const since = Date.parse(hold.since);
		expect(hold.until - since).toBe(1000);
		expect(hold.resetAt - since).toBe((130 * 3600 + 31 * 60 + 17) * 1000);
		await sleep(Math.max(0, hold.until - Date.now()) + 100);
		const probe = await post(
			capped.env,
			capped.id,
			mainBody(capped.ws, [user("QUOTARESET"), assistant("x"), user("probe")]),
		);
		expect(probe.status).toBe(200);
		expect(promptsWith(capped.env, "probe")).toBe(1);
	});

	test("the hold is per model: another model agy offers still runs", async () => {
		const { env, id, ws } = setup("quota-model");
		await post(env, id, mainBody(ws, [user("QUOTARESET")]));
		const other = await post(
			env,
			id,
			mainBody(ws, [user("QUOTARESET"), assistant("x"), user("on carbon")], {
				model: "gemini-4-carbon",
			}),
		);
		expect(other.status).toBe(200);
		expect(promptsWith(env, "on carbon")).toBe(1);
	});

	test("a permission answer in another conversation on the held model still goes through", async () => {
		const env = mk({ maxProcesses: 2 });
		const idA = sid("perm-a");
		const idB = sid("perm-b");
		const wsA = makeProject(env, "perm-a", idA);
		const wsB = makeProject(env, "perm-b", idB);
		const first = user("RUN npm test");
		const r1 = await post(env, idA, mainBody(wsA, [first]));
		expect(r1.text).toContain("permission request #");
		await post(env, idB, mainBody(wsB, [user("QUOTARESET")]));
		expect(existsSync(holdFile(env))).toBe(true);
		const answer = await post(
			env,
			idA,
			mainBody(wsA, [first, assistant(r1.text), user("1")]),
		);
		expect(answer.status).toBe(200);
		expect(answer.text).toContain("answered permission request");
		const fresh = await post(
			env,
			idA,
			mainBody(wsA, [
				first,
				assistant(r1.text),
				user("1"),
				assistant(answer.text),
				user("a new prompt"),
			]),
		);
		expect(fresh.status).toBe(409);
		expect(promptsWith(env, "a new prompt")).toBe(0);
	});

	test("the emoji-presentation ⚠️ and the third-party notice are quota too", async () => {
		const a = setup("quota-fe0f");
		const r = await post(a.env, a.id, mainBody(a.ws, [user("QUOTAFE0F")]));
		expect(r.error?.message).toContain("Individual quota reached");
		expect(existsSync(holdFile(a.env))).toBe(true);
		const b = setup("quota-3p");
		const t = await post(b.env, b.id, mainBody(b.ws, [user("THIRDPARTY")]));
		expect(t.error?.message).toContain("Third-party quota reached");
		expect(existsSync(holdFile(b.env))).toBe(true);
	});

	test("a turn queued behind the one that hit the quota is refused at dispatch and starts no agy", async () => {
		const env = mk({ maxProcesses: 1, maxQueue: 2, queueWaitMs: 5000 });
		const idA = sid("queue-a");
		const idB = sid("queue-b");
		const wsA = makeProject(env, "queue-a", idA);
		const wsB = makeProject(env, "queue-b", idB);
		const a = post(env, idA, mainBody(wsA, [user("SLOWQUOTA")]));
		expect(await waitFor(() => promptsWith(env, "SLOWQUOTA") === 1)).toBe(true);
		const b = await post(env, idB, mainBody(wsB, [user("queued behind")]));
		const ra = await a;
		expect(ra.error?.message).toContain("Individual quota reached");
		expect(b.status).toBe(409);
		expect(noRetry(b.headers)).toBe(true);
		expect(promptsWith(env, "queued behind")).toBe(0);
		expect(
			fakeLog(env).filter((e) => e.ev === "session-new" && e.cwd === wsB),
		).toHaveLength(0);
	});
});

describe("failures with no hold", () => {
	test("a bare RESOURCE_EXHAUSTED fails the turn with a 409 resend; the next turn goes through", async () => {
		const { env, id, ws } = setup("bare429");
		const body = mainBody(ws, [user("QUOTA429")]);
		const r = await post(env, id, body);
		expect(r.error?.type).toBe("api_error");
		expect(r.error?.message).toContain("RESOURCE_EXHAUSTED");
		const fb = await post(env, id, nonStream(body));
		expect(fb.status).toBe(409);
		expect(noRetry(fb.headers)).toBe(true);
		expect(fb.headers["retry-after"]).toBeUndefined();
		expect(existsSync(holdFile(env))).toBe(false);
		const next = await post(
			env,
			id,
			mainBody(ws, [user("QUOTA429"), assistant("x"), user("goes through")]),
		);
		expect(next.status).toBe(200);
		expect(promptsWith(env, "goes through")).toBe(1);
	});

	test("the model's own closing ⚠ line quoting quota text is part of the reply, not a failure", async () => {
		const { env, id, ws } = setup("modelwarn");
		const r = await post(env, id, mainBody(ws, [user("MODELWARN")]));
		expect(r.status).toBe(200);
		expect(r.error).toBeNull();
		expect(r.text).toContain("Individual quota reached");
		expect(existsSync(holdFile(env))).toBe(false);
	});

	test("a retry notice followed only by tool work or thinking does not fail the turn", async () => {
		for (const word of ["WARNTHENTOOL", "WARNTHENTHINK"]) {
			const { env, id, ws } = setup(word.toLowerCase());
			const r = await post(env, id, mainBody(ws, [user(word)]));
			expect(r.status).toBe(200);
			expect(r.error).toBeNull();
		}
	});

	test("no capacity fails the turn and holds nothing", async () => {
		const { env, id, ws } = setup("capacity");
		const r = await post(env, id, mainBody(ws, [user("CAPACITY")]));
		expect(r.error?.message).toContain("No capacity available");
		expect(existsSync(holdFile(env))).toBe(false);
	});

	test("an error before any text is preceded by the same message as text, so a proxy has content to pass on", async () => {
		const { env, id, ws } = setup("notext");
		const r = await post(env, id, mainBody(ws, [user("PROMPTFAIL")]));
		expect(r.status).toBe(200);
		const delta = r.events.indexOf("content_block_delta");
		expect(delta).toBeGreaterThan(-1);
		expect(delta).toBeLessThan(r.events.indexOf("error"));
		expect(r.text).toContain("prompt rejected by fixture");
		expect(r.error?.type).toBe("api_error");
	});

	test("a config value agy rejects (-32602) is one 409, not an internal error Claude Code retries", async () => {
		const { env, id, ws } = setup("cfgreject");
		flag(env, "config-reject");
		const r = await post(env, id, mainBody(ws, [user("hello")]));
		expect(r.status).toBe(409);
		expect(noRetry(r.headers)).toBe(true);
		expect(r.error?.message).toContain("rejected");
		expect(r.error?.message).toContain("mode");
		for (const phrase of [
			"model not found",
			"does not exist",
			"model is not supported",
			"model is unavailable",
		])
			expect(r.error?.message.toLowerCase()).not.toContain(phrase);
		expect(promptsWith(env, "hello")).toBe(0);
	});

	test("an adapter-side 503 tells Claude Code not to retry", async () => {
		const env = mk({ acpRequestMs: 300 });
		flag(env, "silent-init");
		const id = sid("silent");
		const ws = makeProject(env, "silent", id);
		const r = await post(env, id, mainBody(ws, [user("hello")]));
		expect(r.status).toBe(503);
		expect(noRetry(r.headers)).toBe(true);
	});
});

describe("the suspension latch", () => {
	test("the agy notice with its appeal link latches; the refusal is a 403 Claude Code will not retry", async () => {
		const { env, id, ws } = setup("ban");
		const r = await post(env, id, mainBody(ws, [user("BANTEST")]));
		expect(r.error?.type).toBe("permission_error");
		expect(existsSync(join(env.stateDir, "BANNED"))).toBe(true);
		const next = await post(
			env,
			id,
			mainBody(ws, [user("BANTEST"), assistant("x"), user("again")]),
		);
		expect(next.status).toBe(403);
		expect(noRetry(next.headers)).toBe(true);
		expect(promptsWith(env, "again")).toBe(0);
		expect(adapterLog(env).some((e) => e.ev === "refused-suspended")).toBe(
			true,
		);
	});

	test("a latch that cannot be written still refuses every prompt", async () => {
		const { env, id, ws } = setup("ban-unwritten");
		// A dangling link into a missing folder: the file does not exist and writing it fails.
		symlinkSync(
			join(env.stateDir, "missing-folder", "BANNED"),
			join(env.stateDir, "BANNED"),
		);
		const r = await post(env, id, mainBody(ws, [user("BANTEST")]));
		expect(r.error?.type).toBe("permission_error");
		expect(adapterLog(env).some((e) => e.ev === "ban-latch-unwritten")).toBe(
			true,
		);
		const next = await post(
			env,
			id,
			mainBody(ws, [user("BANTEST"), assistant("x"), user("again")]),
		);
		expect(next.status).toBe(403);
		expect(promptsWith(env, "again")).toBe(0);
	});

	test("removing BANNED clears the latch without a restart", async () => {
		const { env, id, ws } = setup("ban-clear");
		await post(env, id, mainBody(ws, [user("BANTEST")]));
		rmSync(join(env.stateDir, "BANNED"));
		const next = await post(
			env,
			id,
			mainBody(ws, [user("BANTEST"), assistant("x"), user("cleared")]),
		);
		expect(next.status).toBe(200);
		expect(promptsWith(env, "cleared")).toBe(1);
	});

	test("the sentence quoted in the middle of a reply does not latch", async () => {
		const { env, id, ws } = setup("ban-quote");
		const r = await post(env, id, mainBody(ws, [user("QUOTEBAN")]));
		expect(r.error).toBeNull();
		expect(r.text).toContain("ends the turn only when agy itself sends it");
		expect(existsSync(join(env.stateDir, "BANNED"))).toBe(false);
	});

	test("the sentence on the closing line of a reply, in the same chunk as its text, does not latch", async () => {
		const { env, id, ws } = setup("ban-lastline");
		const r = await post(env, id, mainBody(ws, [user("BANLASTLINE")]));
		expect(r.error).toBeNull();
		expect(r.text).toContain("Quoting the notice");
		expect(existsSync(join(env.stateDir, "BANNED"))).toBe(false);
		const next = await post(
			env,
			id,
			mainBody(ws, [user("BANLASTLINE"), assistant("x"), user("again")]),
		);
		expect(next.status).toBe(200);
		expect(promptsWith(env, "again")).toBe(1);
	});

	test("the notice and its appeal link in two chunks still latches", async () => {
		const { env, id, ws } = setup("ban-split");
		await post(env, id, mainBody(ws, [user("BANSPLIT")]));
		expect(existsSync(join(env.stateDir, "BANNED"))).toBe(true);
	});

	test("a model chunk that is one warning line quoting the sentence does not latch", async () => {
		const { env, id, ws } = setup("ban-modelchunk");
		const r = await post(env, id, mainBody(ws, [user("BANMODELCHUNK")]));
		expect(r.error).toBeNull();
		expect(existsSync(join(env.stateDir, "BANNED"))).toBe(false);
	});

	test("the notice latches also when the turn ends as a refusal or the process exits", async () => {
		const a = setup("ban-refusal");
		const r = await post(a.env, a.id, mainBody(a.ws, [user("BANREFUSAL")]));
		expect(r.error?.type).toBe("permission_error");
		expect(existsSync(join(a.env.stateDir, "BANNED"))).toBe(true);
		const b = setup("ban-exit");
		const x = await post(b.env, b.id, mainBody(b.ws, [user("BANEXIT")]));
		expect(x.error?.type).toBe("permission_error");
		expect(existsSync(join(b.env.stateDir, "BANNED"))).toBe(true);
	});

	test("the suspension as a JSON-RPC error on session/prompt or session/new latches", async () => {
		const a = setup("ban-rpc");
		const r = await post(a.env, a.id, mainBody(a.ws, [user("BANRPC")]));
		expect(r.error?.type).toBe("permission_error");
		expect(existsSync(join(a.env.stateDir, "BANNED"))).toBe(true);
		const b = setup("ban-new");
		flag(b.env, "tos-new");
		const s = await post(b.env, b.id, mainBody(b.ws, [user("hello")]));
		expect(s.status).toBe(403);
		expect(noRetry(s.headers)).toBe(true);
		expect(existsSync(join(b.env.stateDir, "BANNED"))).toBe(true);
		expect(adapterLog(b.env).some((e) => e.ev === "ban-latched")).toBe(true);
	});
});
