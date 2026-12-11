import { afterAll, describe, expect, test } from "bun:test";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { YIELD_LINE, YIELD_WAIT_LINE } from "../sse-streamer";
import { claudeProjectSlug } from "../workspace";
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
	type Res,
	sleep,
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

/** Claude Code's side of a turn: continue after max_tokens, type `continue` after the wait line, stop at end_turn. */
async function drive(
	env: Env,
	sid: string,
	ws: string,
	first: string,
	opts: { compactEachTime?: boolean; typedContinues?: number } = {},
) {
	let history = [user(first)];
	const responses: Res[] = [];
	let typed = opts.typedContinues ?? 0;
	for (let i = 0; i < 20; i++) {
		const r = await post(env, sid, mainBody(ws, history));
		expect(r.status).toBe(200);
		responses.push(r);
		if (r.stop === "max_tokens") {
			history = opts.compactEachTime
				? [user(SUMMARY(i), OUTPUT_LIMIT)]
				: [...history, assistant(r.text), user(OUTPUT_LIMIT)];
			continue;
		}
		if (r.text.includes(YIELD_WAIT_LINE.trim()) && typed-- > 0) {
			history = [...history, assistant(r.text), user("continue")];
			continue;
		}
		break;
	}
	return {
		responses,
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
		const { stops, responses, text } = await drive(env, sid, ws, "DRIP22", {
			typedContinues: 1,
		});
		expect(stops.slice(0, 4)).toEqual([
			"max_tokens",
			"max_tokens",
			"max_tokens",
			"end_turn",
		]);
		expect(responses[3].text).toContain(YIELD_WAIT_LINE.trim());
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
		const { stops, text } = await drive(env, sid, ws, "DRIP21", {
			compactEachTime: true,
		});
		expect(stops.slice(0, 3)).toEqual([
			"max_tokens",
			"max_tokens",
			"max_tokens",
		]);
		expect(stops.at(-1)).toBe("end_turn");
		expectEachOnce(text, 21);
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
		const r1 = await post(env, sid, mainBody(ws, [user("DRIP7")]));
		expect(r1.stop).toBe("max_tokens");
		const resumed = [user(SUMMARY(1), OUTPUT_LIMIT)];
		const r2 = await post(env, sid, mainBody(ws, resumed));
		expect(r2.stop).toBe("end_turn");
		expect(r2.text).toContain("drip done.");
		const r3 = await post(
			env,
			sid,
			mainBody(ws, [...resumed, assistant(r2.text), user("next please")]),
		);
		expect(r3.status).toBe(200);
		const acp = fakeLog(env).find((e) => e.ev === "session-new")?.session;
		expect(r3.text).toContain(`FAKE prompt #2 in session ${acp}`);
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
		expect(why).toContain("did not continue");
	});

	test("an end_turn yield waits for the human: no grace cancel", async () => {
		const env = mk({ yieldAfterMs: 200, yieldGraceMs: 300 });
		const sid = SID("wait");
		const ws = makeProject(env, "wait", sid);
		const { stops } = await drive(env, sid, ws, "DRIP40");
		expect(stops).toEqual([
			"max_tokens",
			"max_tokens",
			"max_tokens",
			"end_turn",
		]);
		await sleep(600);
		expect(fakeLog(env).some((e) => e.ev === "cancel")).toBe(false);
	});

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
	test("sends a short nudge to Antigravity (a restart, or agy's own max_tokens)", async () => {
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
