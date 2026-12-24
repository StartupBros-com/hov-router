import { afterAll, describe, expect, test } from "bun:test";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_YIELD_HUMAN_WAIT_MS } from "../config";
import { YIELD_LINE, YIELD_WAIT_PREFIX, yieldWaitLine } from "../sse-streamer";
import { claudeProjectSlug } from "../workspace";
import {
	API_KEY,
	adapterLog,
	addTranscript,
	assistant,
	type Env,
	fakeLog,
	mainBody,
	makeEnv,
	makeProject,
	post,
	promptsWith,
	type Res,
	sleep,
	startIn,
	user,
	waitFor,
} from "./fixtures/harness";

// The Router guard ends every response at a fixed age (24.5 min). A response older than yieldAfterMs ends early with
// max_tokens while agy keeps working, and Claude Code 2.1.346 continues it at once with this reminder as the newest user
// message, 3 times per human message (probed against a local fake endpoint, 2026-12-11).
const OUTPUT_LIMIT =
	"<system-reminder>\nOutput token limit hit. Resume directly — no apology, no recap of what you were doing. Pick up mid-thought if that is where the cut happened. Break remaining work into smaller pieces.\n</system-reminder>";
const SUMMARY = (n: number) =>
	`This session is being continued from a previous conversation that ran out of context.\nSummary ${n}: dripping.`;

const envs: Env[] = [];
const mk = (...a: Parameters<typeof makeEnv>) => {
	const e = makeEnv(...a);
	envs.push(e);
	return e;
};
afterAll(async () => {
	for (const e of envs) await e.cleanup();
});
const SID = (n: string) => `yield-${n}-0000-0000-000000000001`;

const drips = (text: string) => text.match(/drip-\d+ /g) ?? [];
const expectEachOnce = (text: string, n: number) => {
	expect(drips(text)).toEqual(
		Array.from({ length: n }, (_, i) => `drip-${i + 1} `),
	);
	expect(text.split("drip done.")).toHaveLength(2);
};
const sessionsOpened = (env: Env) =>
	adapterLog(env).filter((e) => e.ev === "acp-session-new").length;
const activeTurns = async (env: Env) =>
	(
		(await (
			await fetch(`${env.url}/status`, { headers: { "x-api-key": API_KEY } })
		).json()) as { activeTurns: number }
	).activeTurns;

/**
 * Claude Code's side of a turn: continue after max_tokens, type `continue` after the wait line, stop at any other
 * end_turn. Tests assert only the first stops, which the yield timings fix; where the turn then ends varies with load.
 */
async function drive(
	env: Env,
	sid: string,
	ws: string,
	first: string,
	opts: { compactEachTime?: boolean; stopAtWait?: boolean } = {},
) {
	let history = [user(first)];
	const responses: Res[] = [];
	for (let i = 0; i < 40; i++) {
		const r = await post(env, sid, mainBody(ws, history));
		expect(r.status).toBe(200);
		responses.push(r);
		if (r.stop === "max_tokens") {
			history = opts.compactEachTime
				? [user(SUMMARY(i), OUTPUT_LIMIT)]
				: [...history, assistant(r.text), user(OUTPUT_LIMIT)];
			continue;
		}
		if (r.text.includes(YIELD_WAIT_PREFIX) && !opts.stopAtWait) {
			history = [...history, assistant(r.text), user("continue")];
			continue;
		}
		history = [...history, assistant(r.text)];
		break;
	}
	return {
		responses,
		history,
		stops: responses.map((r) => r.stop),
		text: responses.map((r) => r.text).join(""),
	};
}

describe("a turn that outlives a response", () => {
	test("ends the response with max_tokens and the continuation streams the rest, with no new prompt", async () => {
		const env = mk({ yieldAfterMs: 500 });
		const sid = SID("basic");
		const ws = makeProject(env, "basic", sid);
		const { stops, text, responses } = await drive(env, sid, ws, "DRIP8");
		expect(stops[0]).toBe("max_tokens");
		expect(responses[0].text).toContain(YIELD_LINE.trim());
		expect(responses[0].text).not.toContain("drip done.");
		expect(stops.at(-1)).toBe("end_turn");
		expectEachOnce(text, 8);
		expect(fakeLog(env).filter((e) => e.ev === "prompt")).toHaveLength(1);
		expect(fakeLog(env).some((e) => e.ev === "cancel")).toBe(false);
		const log = adapterLog(env);
		expect(log.filter((e) => e.ev === "turn-yield").length).toBe(
			stops.length - 1,
		);
		expect(log.filter((e) => e.ev === "turn-resume").length).toBe(
			stops.length - 1,
		);
	});

	test("after three continuations it ends with end_turn, and a typed continue keeps watching", async () => {
		const env = mk({ yieldAfterMs: 300 });
		const sid = SID("depth");
		const ws = makeProject(env, "depth", sid);
		const { stops, responses, text } = await drive(env, sid, ws, "DRIP22");
		expect(stops.slice(0, 4)).toEqual([
			"max_tokens",
			"max_tokens",
			"max_tokens",
			"end_turn",
		]);
		expect(responses[3].text).toContain(YIELD_WAIT_PREFIX);
		// the typed continue starts a new count: Claude Code continues max_tokens again
		expect(stops[4]).toBe("max_tokens");
		expect(stops.at(-1)).toBe("end_turn");
		expectEachOnce(text, 22);
		expect(fakeLog(env).filter((e) => e.ev === "prompt")).toHaveLength(1);
		expect(promptsWith(env, "continue")).toBe(0);
	});

	test("a compaction before each continuation keeps the same Antigravity session", async () => {
		const env = mk({ yieldAfterMs: 600 });
		const sid = SID("compact");
		const ws = makeProject(env, "compact", sid);
		// An old manual /compact on disk must not turn Claude Code's own continuation into a reset.
		appendFileSync(
			join(env.claudeDir, "projects", claudeProjectSlug(ws), `${sid}.jsonl`),
			`${JSON.stringify({ type: "system", subtype: "compact_boundary", compactMetadata: { trigger: "manual" } })}\n`,
		);
		const { stops, text } = await drive(env, sid, ws, "DRIP24", {
			compactEachTime: true,
		});
		expect(stops.slice(0, 3)).toEqual([
			"max_tokens",
			"max_tokens",
			"max_tokens",
		]);
		expect(stops.at(-1)).toBe("end_turn");
		expectEachOnce(text, 24);
		expect(text).not.toContain("Context handoff");
		expect(sessionsOpened(env)).toBe(1);
		expect(fakeLog(env).filter((e) => e.ev === "prompt")).toHaveLength(1);
		expect(
			adapterLog(env).filter((e) => e.ev === "turn-resume").length,
		).toBeGreaterThanOrEqual(3);
	});

	test("the next human message after a compacted continuation is an ordinary turn in the same session", async () => {
		const env = mk({ yieldAfterMs: 400 });
		const sid = SID("after");
		const ws = makeProject(env, "after", sid);
		const { stops, history, text } = await drive(env, sid, ws, "DRIP7", {
			compactEachTime: true,
		});
		expect(stops[0]).toBe("max_tokens");
		expect(text).toContain("drip done.");
		const r = await post(
			env,
			sid,
			mainBody(ws, [...history, user("next please")]),
		);
		expect(r.status).toBe(200);
		const acp = fakeLog(env).find((e) => e.ev === "session-new")?.session;
		expect(r.text).toContain(`FAKE prompt #2 in session ${acp}`);
		expect(sessionsOpened(env)).toBe(1);
	});

	test("a typed message other than continue stops the yielded turn and starts its own", async () => {
		const env = mk({ yieldAfterMs: 300 });
		const sid = SID("other");
		const ws = makeProject(env, "other", sid);
		const r1 = await post(env, sid, mainBody(ws, [user("DRIP30")]));
		expect(r1.stop).toBe("max_tokens");
		const r2 = await post(
			env,
			sid,
			mainBody(ws, [
				user("DRIP30"),
				assistant(r1.text),
				user("do something else"),
			]),
		);
		expect(r2.status).toBe(200);
		expect(r2.text).toContain("do something else");
		expect(fakeLog(env).some((e) => e.ev === "cancel")).toBe(true);
		expect(promptsWith(env, "do something else")).toBe(1);
	});

	test("a yielded turn that Claude Code never continues is stopped after the grace", async () => {
		const env = mk({ yieldAfterMs: 300, yieldGraceMs: 400 });
		const sid = SID("grace");
		const ws = makeProject(env, "grace", sid);
		const r1 = await post(env, sid, mainBody(ws, [user("DRIP40")]));
		expect(r1.stop).toBe("max_tokens");
		expect(fakeLog(env).some((e) => e.ev === "cancel")).toBe(false);
		expect(
			await waitFor(() => fakeLog(env).some((e) => e.ev === "cancel"), 3000),
		).toBe(true);
		const why = adapterLog(env).find((e) => e.ev === "cancel")?.why;
		expect(why).toContain("of a max_tokens yield");
	});

	test("an end_turn yield keeps the turn counted while it waits for a human, then stops it", async () => {
		const env = mk({ yieldAfterMs: 200, yieldHumanWaitMs: 800 });
		const sid = SID("wait");
		const ws = makeProject(env, "wait", sid);
		const { stops, responses } = await drive(env, sid, ws, "DRIP60", {
			stopAtWait: true,
		});
		expect(stops).toEqual([
			"max_tokens",
			"max_tokens",
			"max_tokens",
			"end_turn",
		]);
		expect(responses[3].text).toContain("within 1 s to keep watching");
		// a deploy waits for activeTurns 0: a turn nobody is attached to still counts
		expect(await activeTurns(env)).toBe(1);
		expect(fakeLog(env).some((e) => e.ev === "cancel")).toBe(false);
		expect(
			await waitFor(() => fakeLog(env).some((e) => e.ev === "cancel"), 3000),
		).toBe(true);
		expect(adapterLog(env).find((e) => e.ev === "cancel")?.why).toContain(
			"of a end_turn yield",
		);
		let turns = 1;
		for (let i = 0; i < 100 && turns > 0; i++) {
			turns = await activeTurns(env);
			if (turns > 0) await sleep(30);
		}
		expect(turns).toBe(0);
	});

	test("the wait for a human outlasts the wait for Claude Code, and the line says how long it is", async () => {
		const env = mk({ yieldAfterMs: 200, yieldGraceMs: 400 });
		const sid = SID("longwait");
		const ws = makeProject(env, "longwait", sid);
		const { stops } = await drive(env, sid, ws, "DRIP60", {
			stopAtWait: true,
		});
		expect(stops.at(-1)).toBe("end_turn");
		await sleep(1000);
		expect(fakeLog(env).some((e) => e.ev === "cancel")).toBe(false);
		expect(await activeTurns(env)).toBe(1);
		expect(yieldWaitLine(DEFAULT_YIELD_HUMAN_WAIT_MS)).toContain(
			"within 4 hours to keep watching",
		);
	});

	test("a continue after the wait stopped the turn shows what it wrote and why it stopped; the next one goes to agy", async () => {
		const env = mk({ yieldAfterMs: 200, yieldHumanWaitMs: 300 });
		const sid = SID("late");
		const ws = makeProject(env, "late", sid);
		const { responses, history } = await drive(env, sid, ws, "DRIP60", {
			stopAtWait: true,
		});
		expect(
			await waitFor(() => fakeLog(env).some((e) => e.ev === "cancel"), 3000),
		).toBe(true);
		const asked = [...history, user("continue")];
		const late = await post(env, sid, mainBody(ws, asked));
		const seen = drips([...responses, late].map((x) => x.text).join(""));
		expect(drips(late.text).length).toBeGreaterThan(0);
		expect(seen).toEqual(seen.map((_, i) => `drip-${i + 1} `));
		expect(late.text).toContain("Reply `continue` again");
		expect(promptsWith(env, "continue")).toBe(0);
		const r = await post(
			env,
			sid,
			mainBody(ws, [...asked, assistant(late.text), user("continue")]),
		);
		expect(r.status).toBe(200);
		expect(r.text).toContain("FAKE prompt #2");
		expect(promptsWith(env, "continue")).toBe(1);
		expect(sessionsOpened(env)).toBe(1);
	});

	test("an answer that finished while it waited survives the idle sweep and is delivered", async () => {
		const env = mk({ yieldAfterMs: 200 });
		const sid = SID("held");
		const ws = makeProject(env, "held", sid);
		const { responses, history } = await drive(env, sid, ws, "DRIP20", {
			stopAtWait: true,
		});
		expect(responses.at(-1)?.text).toContain(YIELD_WAIT_PREFIX);
		expect(
			await waitFor(
				() => adapterLog(env).some((e) => e.ev === "prompt-result"),
				5000,
			),
		).toBe(true);
		await sleep(60);
		await env.adapter?.pool.sweepIdle(10);
		const r = await post(
			env,
			sid,
			mainBody(ws, [...history, user("continue")]),
		);
		expectEachOnce([...responses, r].map((x) => x.text).join(""), 20);
		expect(fakeLog(env).filter((e) => e.ev === "prompt")).toHaveLength(1);
		// Delivered: the process is an ordinary idle one again.
		await sleep(60);
		await env.adapter?.pool.sweepIdle(10);
		expect(env.adapter?.pool.liveCount).toBe(0);
	});

	test("another folder that needs a slot takes an ordinary idle process before one that holds an answer", async () => {
		const env = mk({ yieldAfterMs: 200, maxProcesses: 2 });
		const sid = SID("evict");
		const ws = makeProject(env, "evict", sid);
		const { responses, history } = await drive(env, sid, ws, "DRIP20", {
			stopAtWait: true,
		});
		expect(
			await waitFor(
				() => adapterLog(env).some((e) => e.ev === "prompt-result"),
				5000,
			),
		).toBe(true);
		// Used last, so by age alone the held process would go first.
		for (const name of ["idle", "third"]) {
			const other = SID(name);
			// To its end: a slow start can make this turn yield too, and then it holds an answer of its own.
			await drive(env, other, makeProject(env, name, other), "hello");
		}
		const r = await post(
			env,
			sid,
			mainBody(ws, [...history, user("continue")]),
		);
		expectEachOnce([...responses, r].map((x) => x.text).join(""), 20);
	});

	test("an answer nobody comes back for is kept only until the wait ends", async () => {
		const env = mk({ yieldAfterMs: 200, yieldHumanWaitMs: 4000 });
		const sid = SID("unheld");
		const ws = makeProject(env, "unheld", sid);
		await drive(env, sid, ws, "DRIP20", { stopAtWait: true });
		expect(
			await waitFor(
				() => adapterLog(env).some((e) => e.ev === "prompt-result"),
				5000,
			),
		).toBe(true);
		await sleep(60);
		await env.adapter?.pool.sweepIdle(10);
		expect(env.adapter?.pool.liveCount).toBe(1);
		await sleep(4000);
		await env.adapter?.pool.sweepIdle(10);
		expect(env.adapter?.pool.liveCount).toBe(0);
		expect(fakeLog(env).some((e) => e.ev === "cancel")).toBe(false);
	}, 15_000);

	test("never yields when yieldAfterMs is 0", async () => {
		const env = mk({ yieldAfterMs: 0 });
		const sid = SID("off");
		const ws = makeProject(env, "off", sid);
		const r = await post(env, sid, mainBody(ws, [user("DRIP6")]));
		expect(r.stop).toBe("end_turn");
		expectEachOnce(r.text, 6);
		expect(adapterLog(env).some((e) => e.ev === "turn-yield")).toBe(false);
	});
});

describe("a continuation with no yielded turn", () => {
	test("sends a short nudge to Antigravity after agy's own end", async () => {
		const env = mk({ yieldAfterMs: 300 });
		const sid = SID("nudge");
		const ws = makeProject(env, "nudge", sid);
		const r0 = await post(env, sid, mainBody(ws, [user("turn 0")]));
		const r1 = await post(
			env,
			sid,
			mainBody(ws, [user("turn 0"), assistant(r0.text), user(OUTPUT_LIMIT)]),
		);
		expect(r1.status).toBe(200);
		expect(promptsWith(env, "Continue from where we left off.")).toBe(1);
		expect(promptsWith(env, "Output token limit")).toBe(0);
	});

	test("after an adapter restart sends a short nudge in the resumed session", async () => {
		const env = mk({ yieldAfterMs: 300 });
		const sid = SID("restart");
		const ws = makeProject(env, "restart", sid);
		const r1 = await post(env, sid, mainBody(ws, [user("DRIP30")]));
		expect(r1.stop).toBe("max_tokens");
		const continued = [user("DRIP30"), assistant(r1.text), user(OUTPUT_LIMIT)];
		const r2 = await post(env, sid, mainBody(ws, continued));
		expect(r2.status).toBe(200);
		await env.adapter?.stop();
		startIn(env);
		const r3 = await post(
			env,
			sid,
			mainBody(ws, [...continued, assistant(r2.text), user(OUTPUT_LIMIT)]),
		);
		expect(r3.status).toBe(200);
		expect(promptsWith(env, "Continue from where we left off.")).toBe(1);
		expect(fakeLog(env).some((e) => e.ev === "session-resume")).toBe(true);
		// The journal's resume record survived the restart: the same continuation again is not re-sent.
		const again = await post(env, sid, mainBody(ws, continued));
		expect(again.status).not.toBe(200);
		expect(again.error?.message).toContain("last state");
		expect(promptsWith(env, "Continue from where we left off.")).toBe(1);
	});

	test("a different reminder-only message is still refused", async () => {
		const env = mk();
		const sid = SID("refuse");
		const ws = makeProject(env, "refuse", sid);
		const r0 = await post(env, sid, mainBody(ws, [user("turn 0")]));
		const r1 = await post(
			env,
			sid,
			mainBody(ws, [
				user("turn 0"),
				assistant(r0.text),
				user("<system-reminder>\nThe user opened a file.\n</system-reminder>"),
			]),
		);
		expect(r1.status).not.toBe(200);
		expect(fakeLog(env).filter((e) => e.ev === "prompt")).toHaveLength(1);
	});

	test("a second continuation while the first streams the turn is refused, not prompted", async () => {
		const env = mk({ yieldAfterMs: 300 });
		const sid = SID("dup");
		const ws = makeProject(env, "dup", sid);
		const r1 = await post(env, sid, mainBody(ws, [user("DRIP20")]));
		expect(r1.stop).toBe("max_tokens");
		const a = post(
			env,
			sid,
			mainBody(ws, [user("DRIP20"), assistant(r1.text), user(OUTPUT_LIMIT)]),
		);
		await sleep(50);
		const b = await post(
			env,
			sid,
			mainBody(ws, [
				user("DRIP20"),
				assistant("another reply"),
				user(OUTPUT_LIMIT),
			]),
		);
		expect(b.status).not.toBe(200);
		expect((await a).status).toBe(200);
		expect(fakeLog(env).filter((e) => e.ev === "prompt")).toHaveLength(1);
	});
});

// A deploy closes the Router's port, then ends the streams still open. The two turns running at a restart on 2026-12-22
// were cancelled 3 s later, and both chats came back 30 s after that with a typed "continue".
describe("a turn whose Router stopped", () => {
	const listen = () =>
		Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });

	const site = (answer: () => Response) =>
		Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: answer });
	/** Listens and answers its health page, as a Router does. */
	const routerSite = () =>
		site(() => Response.json({ version: "9.1.0", strategy: "session" }));

	/** Start a turn and read four drips, then drop the response, closing the Router's port first when it is given. */
	async function drop(
		env: Env,
		sid: string,
		body: ReturnType<typeof mainBody>,
		router?: { stop(force: boolean): unknown },
	) {
		const ac = new AbortController();
		const res = await fetch(`${env.url}/v1/messages?beta=true`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-api-key": API_KEY,
				"x-claude-code-session-id": sid,
			},
			body: JSON.stringify(body),
			signal: ac.signal,
		});
		const reader = res.body?.getReader();
		const decoder = new TextDecoder();
		let raw = "";
		while (reader && drips(raw).length < 4) {
			const { done, value } = await reader.read();
			if (done) break;
			raw += decoder.decode(value, { stream: true });
		}
		router?.stop(true);
		ac.abort();
		return drips(raw);
	}
	const events = (env: Env, name: string) =>
		adapterLog(env).filter((e) => e.ev === name);
	const parked = (env: Env) =>
		waitFor(() => events(env, "router-lost").length === 1, 5000);
	const cancelled = (env: Env) =>
		waitFor(() => events(env, "cancel").length === 1, 3000);

	/** A typed continue picks the turn up where the client's text stops, and agy got one prompt in all. */
	const expectRest = (env: Env, text: string, before: string[], n: number) => {
		expect(text).toContain("drip done.");
		const seen = drips(text).map((d) => Number(d.match(/\d+/)?.[0]));
		// a drip can be on its way when the connection goes
		expect(seen[0]).toBeGreaterThan(before.length);
		expect(seen[0]).toBeLessThanOrEqual(before.length + 2);
		expect(seen).toEqual(seen.map((_, i) => seen[0] + i));
		expect(seen.at(-1)).toBe(n);
		expect(fakeLog(env).filter((e) => e.ev === "prompt")).toHaveLength(1);
		expect(events(env, "cancel")).toHaveLength(0);
	};

	test("keeps running, and a typed continue picks it up where it stopped", async () => {
		const router = listen();
		const env = mk({ routerPorts: [router.port] });
		const sid = SID("lost");
		const ws = makeProject(env, "lost", sid);
		const before = await drop(env, sid, mainBody(ws, [user("DRIP30")]), router);
		expect(await parked(env)).toBe(true);
		// past the 300 ms a dropped client gets while the Router is up
		await sleep(600);
		expect(await activeTurns(env)).toBe(1);
		const r = await post(
			env,
			sid,
			mainBody(ws, [
				user("DRIP30"),
				assistant(before.join("")),
				user("continue"),
			]),
		);
		expect(r.status).toBe(200);
		expectRest(env, r.text, before, 30);
	});

	test("is found on the second port it can be on when nothing listens on the first", async () => {
		const unused = listen();
		const { port } = unused;
		unused.stop(true);
		const router = listen();
		const env = mk({ routerPorts: [port, router.port] });
		const sid = SID("second");
		const ws = makeProject(env, "second", sid);
		await drop(env, sid, mainBody(ws, [user("DRIP30")]), router);
		expect(await parked(env)).toBe(true);
	});

	test.each([
		["a web site", () => site(() => new Response("<h1>my site</h1>"))],
		["a program that never answers", listen],
	])("is found behind %s on the first port", async (_, start) => {
		const other = start();
		const router = routerSite();
		const env = mk({
			routerPorts: [other.port, router.port],
			retryGraceMs: 3000,
		});
		const sid = SID("behind");
		const ws = makeProject(env, "behind", sid);
		await drop(env, sid, mainBody(ws, [user("DRIP30")]), router);
		expect(await parked(env)).toBe(true);
		other.stop(true);
	});

	test("whose port closes just after its connections is still seen to stop", async () => {
		const router = listen();
		const env = mk({ routerPorts: [router.port], retryGraceMs: 2000 });
		const sid = SID("late");
		const ws = makeProject(env, "late", sid);
		await drop(env, sid, mainBody(ws, [user("DRIP30")]));
		await waitFor(() => events(env, "http-detach").length === 1);
		await Bun.sleep(150);
		router.stop(true);
		expect(await parked(env)).toBe(true);
	});

	test("is not taken for stopped when another program leaves the second port", async () => {
		const router = routerSite();
		const other = site(() => new Response("<h1>my site</h1>"));
		const env = mk({ routerPorts: [router.port, other.port] });
		const sid = SID("other");
		const ws = makeProject(env, "other", sid);
		await drop(env, sid, mainBody(ws, [user("DRIP60")]), other);
		expect(await cancelled(env)).toBe(true);
		expect(events(env, "router-lost")).toHaveLength(0);
		router.stop(true);
	});

	test("that finishes meanwhile keeps its answer, also while the adapter itself restarts", async () => {
		const router = listen();
		const env = mk({ routerPorts: [router.port] });
		const sid = SID("done");
		const ws = makeProject(env, "done", sid);
		const before = await drop(env, sid, mainBody(ws, [user("DRIP12")]), router);
		expect(await parked(env)).toBe(true);
		const t0 = Date.now();
		while ((await activeTurns(env)) > 0 && Date.now() - t0 < 5000)
			await sleep(50);
		expect(await activeTurns(env)).toBe(0);
		let drained = false;
		const drain = env.adapter?.drain(20_000).then(() => {
			drained = true;
		});
		await sleep(600);
		expect(drained).toBe(false);
		const r = await post(
			env,
			sid,
			mainBody(ws, [
				user("DRIP12"),
				assistant(before.join("")),
				user("continue"),
			]),
		);
		expect(r.stop).toBe("end_turn");
		expectRest(env, r.text, before, 12);
		await drain;
	});

	test.each([
		["continue"],
		["continue", "continue"],
	])("a continue that Claude Code merged into the prompt picks it up too (%s %s)", async (...typed) => {
		const router = listen();
		const env = mk({ routerPorts: [router.port] });
		const sid = SID("merged");
		const ws = makeProject(env, "merged", sid);
		const before = await drop(env, sid, mainBody(ws, [user("DRIP30")]), router);
		expect(await parked(env)).toBe(true);
		const r = await post(env, sid, mainBody(ws, [user("DRIP30", ...typed)]));
		expectRest(env, r.text, before, 30);
	});

	test.each([
		["before", 300_000],
		["just after", 1000],
	])("a max_tokens stop %s which it stopped waits as long as a dropped one", async (when, yieldGraceMs) => {
		// the adapter's own look at the port, when it accepts the request, is the first connection
		const router = Bun.listen({
			hostname: "127.0.0.1",
			port: 0,
			socket: {
				data() {},
				open() {
					if (when === "before") router.stop();
				},
			},
		});
		const env = mk({
			routerPorts: [router.port],
			yieldAfterMs: 400,
			yieldGraceMs,
		});
		const sid = SID("max");
		const ws = makeProject(env, "max", sid);
		const r = await post(env, sid, mainBody(ws, [user("DRIP60")]));
		expect(r.stop).toBe("max_tokens");
		router.stop(true);
		expect(await parked(env)).toBe(true);
		expect(events(env, "cancel")).toHaveLength(0);
		expect(await activeTurns(env)).toBe(1);
	});

	test("a max_tokens stop nobody continues still ends the turn while the Router is up", async () => {
		const router = listen();
		const env = mk({
			routerPorts: [router.port],
			yieldAfterMs: 400,
			yieldGraceMs: 300,
		});
		const sid = SID("maxup");
		const ws = makeProject(env, "maxup", sid);
		const r = await post(env, sid, mainBody(ws, [user("DRIP60")]));
		expect(r.stop).toBe("max_tokens");
		expect(await cancelled(env)).toBe(true);
		expect(events(env, "router-lost")).toHaveLength(0);
		router.stop(true);
	});

	test("while the request still waited to start keeps running too", async () => {
		const router = listen();
		const env = mk({ routerPorts: [router.port], transcriptWaitMs: 10_000 });
		const sid = SID("early");
		const ws = makeProject(env, "early");
		const dropped = drop(env, sid, mainBody(ws, [user("DRIP30")]));
		await sleep(300);
		router.stop(true);
		addTranscript(env, ws, sid);
		await dropped;
		expect(await parked(env)).toBe(true);
	});

	test("a client that retries the same request gets the whole response, and the wait no longer stops the turn", async () => {
		const router = listen();
		const env = mk({ routerPorts: [router.port], yieldHumanWaitMs: 1000 });
		const sid = SID("retry");
		const ws = makeProject(env, "retry", sid);
		const body = mainBody(ws, [user("DRIP40")]);
		await drop(env, sid, body, router);
		expect(await parked(env)).toBe(true);
		const r = await post(env, sid, body, { retry: "3" });
		expect(r.stop).toBe("end_turn");
		expectEachOnce(r.text, 40);
		expect(events(env, "cancel")).toHaveLength(0);
	});

	test("an answer a retry has collected no longer holds up a stop", async () => {
		const router = listen();
		const env = mk({ routerPorts: [router.port] });
		const sid = SID("collected");
		const ws = makeProject(env, "collected", sid);
		const body = mainBody(ws, [user("DRIP12")]);
		await drop(env, sid, body, router);
		expect(await parked(env)).toBe(true);
		expectEachOnce((await post(env, sid, body, { retry: "1" })).text, 12);
		const t0 = Date.now();
		await env.adapter?.drain(8000);
		expect(Date.now() - t0).toBeLessThan(4000);
	});

	test("is stopped when nobody comes back", async () => {
		const router = listen();
		const env = mk({ routerPorts: [router.port], yieldHumanWaitMs: 500 });
		const sid = SID("gone");
		const ws = makeProject(env, "gone", sid);
		await drop(env, sid, mainBody(ws, [user("DRIP60")]), router);
		expect(await cancelled(env)).toBe(true);
		expect(events(env, "cancel")[0]?.why).toContain("of a router-lost yield");
	});

	test("a client that leaves while the Router is up still stops the turn at once", async () => {
		const router = listen();
		const env = mk({ routerPorts: [router.port] });
		const sid = SID("esc");
		const ws = makeProject(env, "esc", sid);
		await drop(env, sid, mainBody(ws, [user("DRIP60")]));
		expect(await cancelled(env)).toBe(true);
		expect(events(env, "cancel")[0]?.why).toContain(
			"did not retry within 300 ms",
		);
		expect(events(env, "router-lost")).toHaveLength(0);
		router.stop(true);
	});

	test("a port already closed when the response began says nothing about the Router", async () => {
		const router = listen();
		const { port } = router;
		router.stop(true);
		const env = mk({ routerPorts: [port] });
		const sid = SID("noport");
		const ws = makeProject(env, "noport", sid);
		await drop(env, sid, mainBody(ws, [user("DRIP60")]));
		expect(await cancelled(env)).toBe(true);
		expect(events(env, "router-lost")).toHaveLength(0);
	});
});
