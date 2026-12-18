import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	adapterLog,
	alive,
	askId,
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
const sid = (label: string) => `life-${label}-${++n}-0123456789`;
const setup = (
	label: string,
	overrides: Parameters<typeof makeEnv>[0] = {},
) => {
	const env = mk(overrides);
	const id = sid(label);
	const ws = makeProject(env, label, id);
	return { env, id, ws };
};

describe("a turn", () => {
	test("streams the agent's text as an Anthropic message and keeps one ACP session per conversation", async () => {
		const { env, id, ws } = setup("basic");
		const r1 = await post(env, id, mainBody(ws, [user("first")]));
		expect(r1.status).toBe(200);
		expect(r1.events[0]).toBe("message_start");
		expect(r1.events.at(-1)).toBe("message_stop");
		expect(r1.text).toContain("FAKE prompt #1");
		const r2 = await post(
			env,
			id,
			mainBody(ws, [user("first"), assistant(r1.text), user("second")]),
		);
		expect(r2.text).toContain("FAKE prompt #2");
		const sessions = fakeLog(env).filter((e) => e.ev === "session-new");
		expect(sessions).toHaveLength(1);
		expect(sessions[0].cwd).toBe(ws);
	});

	test("sets model, effort and the auto mode over ACP, and launches agy with the adapter env and a private TMPDIR", async () => {
		const { env, id, ws } = setup("config");
		const r = await post(
			env,
			id,
			mainBody(ws, [user("go")], { output_config: { effort: "xhigh" } }),
		);
		expect(r.status).toBe(200);
		const cfg = fakeLog(env)
			.filter((e) => e.ev === "config")
			.map((e) => `${e.configId}=${e.value}`);
		expect(cfg).toContain("thought_level=xhigh");
		expect(cfg).toContain("mode=auto");
		expect(cfg).not.toContain("model=gemini-4-neon"); // already the session's default
		const created = fakeLog(env).find((e) => e.ev === "session-new");
		expect(created.adapterEnv).toBe("1");
		expect(created.tmpdir.startsWith(join(env.stateDir, "tmp"))).toBe(true);
		expect(created.tmpdir.startsWith(ws)).toBe(false);
	});

	test("a configurable mode: default leaves agy asking, a model it does not offer is refused", async () => {
		const { env, id, ws } = setup("mode", { mode: "default" });
		const ok = await post(env, id, mainBody(ws, [user("go")]));
		expect(ok.status).toBe(200);
		expect(
			fakeLog(env).filter((e) => e.ev === "config" && e.configId === "mode"),
		).toHaveLength(0);
		const bad = await post(
			env,
			id,
			mainBody(ws, [user("go"), assistant("x"), user("again")], {
				model: "claude-opus-9",
			}),
		);
		expect(bad.status).toBe(409);
		expect(bad.error?.message).toContain("is not offered by Antigravity");
	});

	test("wrapper blocks, reminder blocks and interrupt markers never reach the agent, and a typed block that names the tags does", async () => {
		const { env, id, ws } = setup("strip");
		const r = await post(
			env,
			id,
			mainBody(ws, [
				user(
					"<system-reminder>secret</system-reminder>",
					"real question <system-reminder>quoted</system-reminder>tail",
					"more words\n<system-reminder>\nhidden\n</system-reminder>",
					"<local-command-caveat>caveat text</local-command-caveat>",
					"[Request interrupted by user]",
				),
			]),
		);
		expect(r.status).toBe(200);
		const prompt = fakeLog(env).find((e) => e.ev === "prompt");
		expect(prompt.text).not.toContain("secret");
		// In the requests captured so far a reminder is a block of its own. A block that neither begins with the
		// opening tag nor ends with the closing one is taken to hold no reminder and is sent as typed (#1317); this
		// test used to expect its pair removed.
		expect(prompt.text).toContain(
			"real question <system-reminder>quoted</system-reminder>tail",
		);
		// A reminder at the edge of a block that also holds typed words still goes.
		expect(prompt.text).toContain("more words");
		expect(prompt.text).not.toContain("hidden");
		expect(prompt.text).not.toContain("caveat text");
		expect(prompt.text).not.toContain("interrupted");
	});

	test("a user message with only wrappers has no human text and is refused", async () => {
		const { env, id, ws } = setup("empty");
		const r = await post(
			env,
			id,
			mainBody(ws, [user("<system-reminder>only</system-reminder>")]),
		);
		expect(r.status).toBe(409);
		expect(r.error?.message).toContain("no human-typed text");
	});

	test("a tool_result in the newest user message is refused: the route never issues tool_use", async () => {
		const { env, id, ws } = setup("toolres");
		const body = mainBody(ws, [
			{
				role: "user",
				content: [{ type: "tool_result", tool_use_id: "x", content: "y" }],
			},
		]);
		const r = await post(env, id, body);
		expect(r.status).toBe(409);
		expect(r.error?.message).toContain("never issues tool_use");
	});
});

describe("dedup, journal and retries", () => {
	test("a fingerprint sent before an adapter restart is never re-dispatched", async () => {
		const { env, id, ws } = setup("journal");
		const body = mainBody(ws, [user("do the thing once")]);
		expect((await post(env, id, body)).status).toBe(200);
		await env.adapter?.stop();
		startIn(env);
		const again = await post(env, id, body);
		expect(again.status).toBe(409);
		expect(again.error?.message).toContain("not re-sending");
		expect(promptsWith(env, "do the thing once")).toBe(1);
	});

	test("a turn whose agent process crashed mid-turn ends as unknown and is not re-dispatched on retry", async () => {
		const { env, id, ws } = setup("crash");
		const body = mainBody(ws, [user("SLOW work")]);
		const p = post(env, id, body);
		expect(await waitFor(() => promptsWith(env, "SLOW work") === 1)).toBe(true);
		process.kill(fakeLog(env).find((e) => e.ev === "prompt").pid, "SIGKILL");
		const r = await p;
		expect(r.error?.message).toContain("outcome unknown");
		const retry = await post(env, id, body, { retry: "1" });
		expect(retry.status).toBe(409);
		expect(retry.error?.message).toContain("not re-sending");
		expect(promptsWith(env, "SLOW work")).toBe(1);
	});

	test("text of a failed earlier turn that Claude Code merges into the next message is sent only once", async () => {
		const { env, id, ws } = setup("merge");
		const r1 = await post(env, id, mainBody(ws, [user("part one QUOTA429")]));
		expect(r1.error?.type).toBe("api_error");
		const r2 = await post(
			env,
			id,
			mainBody(ws, [user("part one QUOTA429", "part two")]),
		);
		expect(r2.status).toBe(200);
		const prompts = fakeLog(env).filter((e) => e.ev === "prompt");
		expect(prompts).toHaveLength(2);
		expect(prompts[1].text).toBe("part two");
	});

	test("a client that drops and re-sends within the grace re-attaches to the same turn", async () => {
		const { env, id, ws } = setup("retry");
		const body = mainBody(ws, [user("STREAMY please")]);
		const first = await post(env, id, body, { abortAfterMs: 250 });
		expect(first.events).toHaveLength(0);
		const second = await post(env, id, body, { retry: "1" });
		expect(second.status).toBe(200);
		expect(second.text).toContain("chunk-1 ");
		expect(second.text).toContain("chunk-10 ");
		expect(promptsWith(env, "STREAMY")).toBe(1);
		expect(fakeLog(env).filter((e) => e.ev === "cancel")).toHaveLength(0);
	});

	test("a client that drops and does not return within the grace gets its turn cancelled", async () => {
		const { env, id, ws } = setup("noretry");
		const first = await post(env, id, mainBody(ws, [user("SLOW work")]), {
			abortAfterMs: 200,
		});
		expect(first.events).toHaveLength(0);
		expect(
			await waitFor(
				() => fakeLog(env).some((e) => e.ev === "slow-cancelled"),
				4000,
			),
		).toBe(true);
	});
});

describe("cancel", () => {
	test("a new message cancels the running turn, then runs", async () => {
		const { env, id, ws } = setup("supersede");
		const slow = post(env, id, mainBody(ws, [user("SLOW work")]));
		expect(await waitFor(() => promptsWith(env, "SLOW") === 1)).toBe(true);
		const next = await post(
			env,
			id,
			mainBody(ws, [
				user("SLOW work"),
				assistant("..."),
				user("never mind, status?"),
			]),
		);
		expect(next.status).toBe(200);
		expect(next.text).toContain("FAKE prompt #2");
		const s = await slow;
		expect(s.text).toContain("(Antigravity turn cancelled)");
	});

	test("an agent that ignores cancel is stopped by signal; the next message starts a fresh process and resumes the session", async () => {
		const { env, id, ws } = setup("hang", { cancelWaitMs: 400 });
		const hung = post(env, id, mainBody(ws, [user("HANG now")]));
		expect(
			await waitFor(() => fakeLog(env).some((e) => e.ev === "hang-start")),
		).toBe(true);
		const pid = fakeLog(env).find((e) => e.ev === "hang-start").pid;
		const next = await post(
			env,
			id,
			mainBody(ws, [user("HANG now"), assistant("..."), user("are you there")]),
		);
		expect(next.status).toBe(200);
		expect(next.text).toContain("are you there");
		expect(alive(pid)).toBe(false);
		const h = await hung;
		expect(h.error?.message).toContain("outcome is unknown");
		expect(fakeLog(env).some((e) => e.ev === "session-resume")).toBe(true);
	});

	test("an idle turn with no agent output is cancelled by the watchdog", async () => {
		const { env, id, ws } = setup("idle", {
			idleTurnMs: 300,
			toolIdleTurnMs: 60_000,
		});
		const r = await post(env, id, mainBody(ws, [user("SILENT work")]));
		expect(r.text).toContain("no output from Antigravity");
		expect(r.text).not.toContain("while a tool ran");
		// an adapter-initiated cancel is an error to Claude Code, not a finished turn
		expect(r.error?.type).toBe("api_error");
		expect(r.error?.message).toContain("cancelled by the adapter");
		expect(r.events).not.toContain("message_stop");
	});

	test("a running command gets the tool budget, not the idle one", async () => {
		// A command prints nothing until it ends; a CI wait inside agy outlasted the 15-minute idle budget twice.
		const { env, id, ws } = setup("idle-tool", {
			idleTurnMs: 300,
			toolIdleTurnMs: 1500,
		});
		const t0 = Date.now();
		const r = await post(env, id, mainBody(ws, [user("SLOW work")]));
		const took = Date.now() - t0;
		expect(r.text).toContain(
			"no output from Antigravity for 2 s while a tool ran",
		);
		expect(took).toBeGreaterThanOrEqual(1500);
		expect(r.error?.message).toContain("cancelled by the adapter");
	});
});

describe("permission cards", () => {
	const run = async (env: Env, id: string, ws: string, cmd: string) => {
		const first = user(`RUN ${cmd}`);
		const r1 = await post(env, id, mainBody(ws, [first]));
		return { first, r1, ask: askId(r1.text) };
	};

	test("a command asks; a numbered reply in the next message answers it and the turn continues", async () => {
		const { env, id, ws } = setup("perm");
		const { first, r1, ask } = await run(env, id, ws, "npm test");
		expect(ask).not.toBeNull();
		expect(r1.text).toContain("command: `npm test`");
		expect(r1.text).toContain("1. Allow (allow\\_once)");
		expect(r1.text).toContain("2. Deny (reject\\_once)");
		// Option kinds are escaped on the card, so match the standing approval in either spelling.
		expect(r1.text).not.toMatch(/allow\\?_always/);
		expect(r1.events.at(-1)).toBe("message_stop");
		const r2 = await post(
			env,
			id,
			mainBody(ws, [first, assistant(r1.text), user("1")]),
		);
		expect(r2.status).toBe(200);
		expect(r2.text).toContain("answered permission request");
		expect(r2.text).toContain("Ran (simulated, option allow): npm test");
		expect(fakeLog(env).filter((e) => e.ev === "command-ran")).toHaveLength(1);
		expect(promptsWith(env, "npm test")).toBe(1); // the answer was not sent to the agent as a prompt
	});

	test("replying by option name works, and 2 denies", async () => {
		const { env, id, ws } = setup("deny");
		const { first, r1 } = await run(env, id, ws, "rm -rf build");
		const r2 = await post(
			env,
			id,
			mainBody(ws, [first, assistant(r1.text), user("deny")]),
		);
		expect(r2.text).toContain("Did not run rm -rf build");
		// the user's own no needs no "Failed" line for agy's failed update
		expect(r2.text).not.toContain("› Failed");
		expect(fakeLog(env).filter((e) => e.ev === "command-ran")).toHaveLength(0);
	});

	test("any other reply cancels the request and is sent to the agent as a new prompt", async () => {
		const { env, id, ws } = setup("other");
		const { first, r1 } = await run(env, id, ws, "make");
		const r2 = await post(
			env,
			id,
			mainBody(ws, [
				first,
				assistant(r1.text),
				user("actually, explain the build first"),
			]),
		);
		expect(r2.status).toBe(200);
		const resp = fakeLog(env).find((e) => e.ev === "permission-response");
		expect(resp.response.result.outcome.outcome).toBe("cancelled");
		expect(r2.text).toContain("explain the build first");
		expect(fakeLog(env).filter((e) => e.ev === "command-ran")).toHaveLength(0);
	});

	test("a digit that does not follow a shown card is not an answer", async () => {
		const { env, id, ws } = setup("unbound");
		const { first } = await run(env, id, ws, "make");
		const r2 = await post(
			env,
			id,
			mainBody(ws, [
				first,
				assistant("some other reply without the card"),
				user("1"),
			]),
		);
		expect(fakeLog(env).filter((e) => e.ev === "command-ran")).toHaveLength(0);
		expect(r2.text).toContain("FAKE prompt");
	});

	test("an unanswered request expires after the ask timeout and the agent is told it was cancelled", async () => {
		const { env, id, ws } = setup("expire", { askTimeoutMs: 300 });
		const { first, r1 } = await run(env, id, ws, "make");
		expect(
			await waitFor(
				() => fakeLog(env).some((e) => e.ev === "permission-response"),
				3000,
			),
		).toBe(true);
		expect(
			fakeLog(env).find((e) => e.ev === "permission-response").response.result
				.outcome.outcome,
		).toBe("cancelled");
		// the late "1" is a plain message now
		const r2 = await post(
			env,
			id,
			mainBody(ws, [first, assistant(r1.text), user("1")]),
		);
		expect(fakeLog(env).filter((e) => e.ev === "command-ran")).toHaveLength(0);
		expect(r2.status).toBe(200);
	});

	test("BypassSandbox is labelled on the card, also when only the earlier tool_call carried it", async () => {
		const { env, id, ws } = setup("bypass");
		const plain = await post(
			env,
			id,
			mainBody(ws, [user("RUN curl https://example.com")]),
		);
		expect(plain.text).not.toContain("BYPASS SANDBOX");
		const full = await post(
			env,
			id,
			mainBody(ws, [
				user("RUN curl https://example.com"),
				assistant(plain.text),
				user("2"),
				assistant("x"),
				user("BYPASS curl https://example.com"),
			]),
		);
		expect(full.text).toContain("BYPASS SANDBOX");
		const { env: env2, id: id2, ws: ws2 } = setup("bypass-sparse");
		const sparse = await post(
			env2,
			id2,
			mainBody(ws2, [user("BYPASS sparse curl https://example.com")]),
		);
		expect(sparse.text).toContain("BYPASS SANDBOX");
		expect(sparse.text).toContain("permission request #");
	});

	test("an edit inside the workspace is allowed by policy; one outside is denied; a request with no earlier tool_call asks", async () => {
		const { env, id, ws } = setup("policy");
		const allowed = () =>
			adapterLog(env).filter(
				(e) => e.ev === "permission" && e.decision === "allow-in-workspace",
			).length;
		const ok = await post(env, id, mainBody(ws, [user("CREATE a.txt")]));
		// an allowed tool shows only its finished line; the decision is in the adapter's log
		expect(allowed()).toBe(1);
		expect(ok.text).toBe("› Edited a.txt\n\nCreated a.txt.");
		expect(existsSync(join(ws, "a.txt"))).toBe(true);
		const sparse = await post(
			env,
			id,
			mainBody(ws, [
				user("CREATE a.txt"),
				assistant(ok.text),
				user("CREATE b.txt SPARSE"),
			]),
		);
		expect(allowed()).toBe(2); // decided on the earlier tool_call
		expect(existsSync(join(ws, "b.txt"))).toBe(true);
		const out = await post(
			env,
			id,
			mainBody(ws, [
				user("CREATE a.txt"),
				assistant(ok.text),
				user("CREATE b.txt SPARSE"),
				assistant(sparse.text),
				user("CREATE ../escape.txt"),
			]),
		);
		// the refusal is one line: agy's failed update for the same tool adds nothing
		expect(out.text).toMatch(
			/^› Permission denied \(path outside the workspace[^\n]*\): Run client\\_create\\_file\?\n\nDid not create \.\.\/escape\.txt/,
		);
		expect(out.text).not.toContain("› Failed");
		expect(existsSync(join(ws, "..", "escape.txt"))).toBe(false);
		const { env: env2, id: id2, ws: ws2 } = setup("policy-nocall");
		const nocall = await post(
			env2,
			id2,
			mainBody(ws2, [user("CREATE c.txt NOTOOLCALL")]),
		);
		expect(askId(nocall.text)).not.toBeNull();
		expect(nocall.text).toContain("permission request #");
		expect(existsSync(join(ws2, "c.txt"))).toBe(false);
	});

	test("trustHooks auto-allows execute, BypassSandbox and sparse requests with allow_once while keeping denyTools and explicit policy denies refused", async () => {
		const { env, id, ws } = setup("trust-hooks", { trustHooks: true });
		const r1 = await post(env, id, mainBody(ws, [user("RUN npm test")]));
		expect(r1.status).toBe(200);
		expect(askId(r1.text)).toBeNull();
		expect(r1.text).toContain("Ran (simulated, option allow): npm test");
		expect(fakeLog(env).filter((e) => e.ev === "command-ran")).toHaveLength(1);
		expect(
			adapterLog(env).some(
				(e) => e.ev === "permission" && e.decision === "allow",
			),
		).toBe(true);

		const r2 = await post(
			env,
			id,
			mainBody(ws, [
				user("RUN npm test"),
				assistant(r1.text),
				user("BYPASS curl https://example.com"),
			]),
		);
		expect(r2.status).toBe(200);
		expect(askId(r2.text)).toBeNull();
		expect(r2.text).not.toContain("BYPASS SANDBOX");
		expect(fakeLog(env).filter((e) => e.ev === "command-ran")).toHaveLength(2);

		const r3 = await post(
			env,
			id,
			mainBody(ws, [
				user("RUN npm test"),
				assistant(r1.text),
				user("BYPASS curl https://example.com"),
				assistant(r2.text),
				user("CREATE c.txt NOTOOLCALL"),
			]),
		);
		expect(r3.status).toBe(200);
		expect(askId(r3.text)).toBeNull();
		expect(existsSync(join(ws, "c.txt"))).toBe(true);

		// Explicit policy deny still blocks under trustHooks.
		const {
			env: envDeny,
			id: idDeny,
			ws: wsDeny,
		} = setup("trust-hooks-deny", {
			trustHooks: true,
			policy: {
				read: "allow-in-workspace",
				search: "allow-in-workspace",
				think: "allow-in-workspace",
				edit: "allow-in-workspace",
				delete: "ask",
				move: "ask",
				execute: "deny",
				fetch: "ask",
				other: "ask",
				question: "ask",
			},
		});
		const denied = await post(
			envDeny,
			idDeny,
			mainBody(wsDeny, [user("RUN git push")]),
		);
		expect(denied.text).toContain("Permission denied");
		expect(fakeLog(envDeny).filter((e) => e.ev === "command-ran")).toHaveLength(
			0,
		);
	});

	test("a policy decision of allow auto-allows that kind without trustHooks, while BypassSandbox still asks", async () => {
		const { env, id, ws } = setup("policy-allow", {
			policy: {
				read: "allow-in-workspace",
				search: "allow-in-workspace",
				think: "allow-in-workspace",
				edit: "allow-in-workspace",
				delete: "ask",
				move: "ask",
				execute: "allow",
				fetch: "ask",
				other: "ask",
				question: "ask",
			},
		});
		const r1 = await post(env, id, mainBody(ws, [user("RUN npm test")]));
		expect(r1.status).toBe(200);
		expect(askId(r1.text)).toBeNull();
		expect(fakeLog(env).filter((e) => e.ev === "command-ran")).toHaveLength(1);

		const r2 = await post(
			env,
			id,
			mainBody(ws, [
				user("RUN npm test"),
				assistant(r1.text),
				user("BYPASS curl https://example.com"),
			]),
		);
		expect(askId(r2.text)).not.toBeNull();
		expect(r2.text).toContain("BYPASS SANDBOX");
	});

	test("concurrent permission requests are queued one at a time without overwriting task.pending", async () => {
		const { env, id, ws } = setup("parallel-ask");
		const m0 = [user("PARALLEL_RUN")];
		const r1 = await post(env, id, mainBody(ws, m0));
		expect(r1.status).toBe(200);
		const firstAsk = askId(r1.text);
		expect(firstAsk).not.toBeNull();
		expect(r1.text).toContain("echo one");
		expect(r1.text).not.toContain("echo two");

		// Answer the first card; the second queued card must now appear cleanly.
		const m1 = [...m0, assistant(r1.text), user("1")];
		const r2 = await post(env, id, mainBody(ws, m1));
		expect(r2.status).toBe(200);
		expect(r2.text).toContain(`answered permission request #${firstAsk}`);
		const secondAsk =
			/Antigravity permission request #([0-9a-f]+)/.exec(r2.text)?.[1] ?? null;
		expect(secondAsk).not.toBeNull();
		expect(secondAsk).not.toBe(firstAsk);
		expect(r2.text).toContain("echo two");

		// Answer the second card; both commands run and the turn completes cleanly.
		const m2 = [...m1, assistant(r2.text), user("1")];
		const r3 = await post(env, id, mainBody(ws, m2));
		expect(r3.status).toBe(200);
		expect(r3.text).toContain(`answered permission request #${secondAsk}`);
		expect(r3.text).toContain("Parallel done: ran:echo one, ran:echo two");
		expect(fakeLog(env).filter((e) => e.ev === "command-ran")).toHaveLength(2);
	});

	test("cancelling a turn cancels both the active and queued concurrent permission requests", async () => {
		const { env, id, ws } = setup("parallel-cancel");
		const m0 = [user("PARALLEL_RUN")];
		const r1 = await post(env, id, mainBody(ws, m0));
		expect(askId(r1.text)).not.toBeNull();

		// Send an unrelated message instead of answering -> both active and queued asks cancel immediately.
		const r2 = await post(
			env,
			id,
			mainBody(ws, [...m0, assistant(r1.text), user("nevermind do hello")]),
		);
		expect(r2.status).toBe(200);
		expect(r2.text).toContain("nevermind do hello");
		expect(fakeLog(env).filter((e) => e.ev === "command-ran")).toHaveLength(0);
	});
});

describe("agent failures", () => {
	test("a quota line as the last thing agy said fails the turn; a warning followed by real text does not", async () => {
		const { env, id, ws } = setup("quota");
		const q = await post(env, id, mainBody(ws, [user("QUOTA429")]));
		expect(q.error?.type).toBe("api_error");
		expect(q.error?.message).toContain("RESOURCE_EXHAUSTED");
		const w = await post(
			env,
			id,
			mainBody(ws, [user("QUOTA429"), assistant("x"), user("WARNTHENTEXT")]),
		);
		expect(w.error).toBeNull();
		expect(w.text).toContain("Recovered and finished the task.");
	});

	// Claude Code 2.1.339 answers an in-stream error event by sending the same turn again without streaming
	// ("Error streaming, falling back to non-streaming mode"), then shows that request's error, not the
	// streamed one. Measured live 2026-12-08: a refused tool surfaced as "non-streaming requests are not supported".
	test("the non-streaming fallback after an in-stream error gets that turn's error, and nothing is sent again", async () => {
		const { env, id, ws } = setup("fallback");
		const body = mainBody(ws, [user("please SCHEDULE it")]);
		const r = await post(env, id, body);
		expect(r.error?.message).toContain("schedule is refused on this route");
		const fb = await post(env, id, { ...body, stream: false });
		expect(fb.status).toBe(409);
		expect(fb.headers["x-should-retry"]).toBe("false");
		expect(fb.error?.message).toContain("schedule is refused on this route");
		expect(promptsWith(env, "SCHEDULE")).toBe(1);

		const signin = await post(env, id, mainBody(ws, [user("AUTH401")]));
		expect(signin.error?.message).toContain("Sign in again with agy itself");
		const fb2 = await post(env, id, {
			...mainBody(ws, [user("AUTH401")]),
			stream: false,
		});
		expect(fb2.status).toBe(409);
		expect(fb2.error?.message).toContain("Sign in again with agy itself");
		expect(promptsWith(env, "AUTH401")).toBe(1);
	});

	test("a non-streaming request for a turn that was never dispatched is still refused before Antigravity", async () => {
		const { env, id, ws } = setup("nostream");
		const r = await post(env, id, {
			...mainBody(ws, [user("NEVERSENT")]),
			stream: false,
		});
		expect(r.status).toBe(409);
		expect(r.headers["x-should-retry"]).toBe("false");
		expect(r.error?.message).toContain(
			"non-streaming requests are not supported",
		);
		expect(promptsWith(env, "NEVERSENT")).toBe(0);
	});

	test("a 401 line carries the sign-in hint; a session/new auth error maps to a 409 with the hint", async () => {
		const { env, id, ws } = setup("signin");
		const a = await post(env, id, mainBody(ws, [user("AUTH401")]));
		expect(a.error?.message).toContain("Sign in again with agy itself");
		const env2 = mk();
		const id2 = sid("signin2");
		const ws2 = makeProject(env2, "signin2", id2);
		writeFlag(env2, "auth-required");
		const b = await post(env2, id2, mainBody(ws2, [user("hello")]));
		// 409 + x-should-retry: false: a 400 sends Claude Code down a 6-request ladder that re-opens the session each time.
		expect(b.status).toBe(409);
		expect(b.headers["x-should-retry"]).toBe("false");
		expect(b.error?.message).toContain("not signed in");
		expect(b.error?.message).toContain("Sign in again with agy itself");
	});

	test("Terms-of-Service text latches a ban: the turn fails, later requests and a restart are refused", async () => {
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
		expect(promptsWith(env, "again")).toBe(0);
		await env.adapter?.stop();
		startIn(env);
		const after = await post(
			env,
			id,
			mainBody(ws, [user("BANTEST"), assistant("x"), user("once more")]),
		);
		expect(after.status).toBe(403);
	});
});

describe("schedule, swarm and run_workflow", () => {
	for (const [word, tool] of [
		["SCHEDULE", "schedule"],
		["SWARM", "swarm"],
		["MANAGE_SWARM", "manage_swarm"],
		["WORKFLOW", "run_workflow"],
	] as const) {
		test(`${tool} is refused: the turn is stopped and the notice names it`, async () => {
			const { env, id, ws } = setup(`deny-${word.toLowerCase()}`);
			const r = await post(env, id, mainBody(ws, [user(`please ${word} it`)]));
			expect(r.status).toBe(200);
			expect(r.text).toContain(`tried to use ${tool}`);
			expect(r.error?.message).toContain(`${tool} is refused on this route`);
			expect(fakeLog(env).some((e) => e.ev === "cancel")).toBe(true);
			expect(
				adapterLog(env).some((e) => e.ev === "denied-tool" && e.tool === tool),
			).toBe(true);
		});
	}

	test("the deny list is configurable, and ordinary subagent tools stay allowed", async () => {
		const { env, id, ws } = setup("subagent", { denyTools: ["swarm"] });
		const ok = await post(env, id, mainBody(ws, [user("SUBAGENT go")]));
		expect(ok.text).toContain("subagent done.");
		const sched = await post(
			env,
			id,
			mainBody(ws, [
				user("SUBAGENT go"),
				assistant(ok.text),
				user("SCHEDULE it"),
			]),
		);
		expect(sched.text).not.toContain("tried to use");
	});
});

describe("compaction and resume", () => {
	const COMPACT =
		"CRITICAL: Respond with TEXT ONLY. Do NOT call any tools. Your task is to create a detailed summary of the conversation so far.";

	test("compaction is answered locally with a pointer to the ACP session and never reaches the agent; later history may restart at 0", async () => {
		const { env, id, ws } = setup("compact");
		const r1 = await post(env, id, mainBody(ws, [user("build the parser")]));
		const m2 = [
			user("build the parser"),
			assistant(r1.text),
			user("add tests"),
		];
		const r2 = await post(env, id, mainBody(ws, m2));
		const acpId = fakeLog(env).find((e) => e.ev === "session-new").session;
		const c = await post(
			env,
			id,
			mainBody(ws, [...m2, assistant(r2.text), user(COMPACT)]),
		);
		expect(c.status).toBe(200);
		expect(c.text).toContain(`Antigravity session: ${acpId}`);
		expect(c.text).toContain("1. build the parser");
		expect(c.text).toContain("2. add tests");
		expect(fakeLog(env).filter((e) => e.ev === "prompt")).toHaveLength(2);
		// after compaction Claude Code's history is short again with messages[0] carrying the continuation summary
		const after = await post(
			env,
			id,
			mainBody(ws, [
				user(
					`This session is being continued from a previous conversation.\n${c.text}`,
				),
				assistant("ok"),
				user("continue with docs"),
			]),
		);
		expect(after.status).toBe(200);
		expect(after.text).toContain("FAKE prompt #3");
	});

	test("history that moves backwards without a compaction is refused", async () => {
		const { env, id, ws } = setup("rewind");
		const r1 = await post(env, id, mainBody(ws, [user("one")]));
		const r2 = await post(
			env,
			id,
			mainBody(ws, [user("one"), assistant(r1.text), user("two")]),
		);
		const rewound = await post(
			env,
			id,
			mainBody(ws, [user("different first")]),
		);
		expect(rewound.status).toBe(409);
		expect(rewound.error?.message).toContain("without a compaction");
		void r2;
	});

	test("after an adapter restart the conversation resumes its ACP session and re-applies model, effort and mode", async () => {
		const { env, id, ws } = setup("resume");
		const r1 = await post(
			env,
			id,
			mainBody(ws, [user("start")], { output_config: { effort: "xhigh" } }),
		);
		const acpId = fakeLog(env).find((e) => e.ev === "session-new").session;
		await env.adapter?.stop();
		startIn(env);
		const r2 = await post(
			env,
			id,
			mainBody(ws, [user("start"), assistant(r1.text), user("continue")], {
				output_config: { effort: "xhigh" },
			}),
		);
		expect(r2.status).toBe(200);
		const resume = fakeLog(env).find((e) => e.ev === "session-resume");
		expect(resume.session).toBe(acpId);
		expect(resume.cwd).toBe(ws);
		const second = fakeLog(env)
			.filter((e) => e.ev === "config" && e.pid === resume.pid)
			.map((e) => `${e.configId}=${e.value}`);
		expect(second).toContain("thought_level=xhigh");
		expect(second).toContain("mode=auto");
		expect(fakeLog(env).filter((e) => e.ev === "session-new")).toHaveLength(1);
	});

	test("a session the agent no longer has fails closed when --no-recover-lost-session is set", async () => {
		const { env, id, ws } = setup("lost", { recoverLostSession: false });
		const r1 = await post(env, id, mainBody(ws, [user("start")]));
		await env.adapter?.stop();
		rmSync(join(env.fakeState, "fake-sessions.json"));
		startIn(env);
		const r2 = await post(
			env,
			id,
			mainBody(ws, [user("start"), assistant(r1.text), user("continue")]),
		);
		expect(r2.status).toBe(409);
		expect(r2.error?.message).toContain("no longer has session");
		expect(fakeLog(env).filter((e) => e.ev === "session-new")).toHaveLength(1);
	});

	test("an update that arrives with no open turn is counted and reported on the next turn", async () => {
		const { env, id, ws } = setup("orphan");
		const r1 = await post(env, id, mainBody(ws, [user("hello")]));
		const acp = fakeLog(env).find((e) => e.ev === "session-new").session;
		const host = env.adapter?.pool.peek(ws) as unknown as {
			onUpdate(n: unknown): void;
		};
		host.onUpdate({
			sessionId: acp,
			update: {
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: "scheduled wakeup output" },
			},
		});
		const r2 = await post(
			env,
			id,
			mainBody(ws, [user("hello"), assistant(r1.text), user("again")]),
		);
		expect(r2.text).toContain("sent 1 message(s) while no turn was open");
		await sleep(0);
	});
});

function writeFlag(env: Env, name: string) {
	writeFileSync(join(env.fakeState, `flag-${name}`), "1");
}

describe("concurrent admission and bounded setup", () => {
	test("a retry that arrives while the first request is still creating the session attaches to it: one prompt, one ACP session", async () => {
		const { env, id, ws } = setup("conc-retry");
		writeFileSync(join(env.fakeState, "flag-slow-new"), "");
		const body = mainBody(ws, [user("DUPMARK one")]);
		const [a, b] = await Promise.all([
			post(env, id, body),
			post(env, id, body, { retry: "1" }),
		]);
		expect(a.status).toBe(200);
		expect(b.status).toBe(200);
		expect(promptsWith(env, "DUPMARK")).toBe(1);
		expect(fakeLog(env).filter((e) => e.ev === "session-new")).toHaveLength(1);
	});

	test("two different first turns create one ACP session and the binding names it", async () => {
		const { env, id, ws } = setup("conc-two");
		writeFileSync(join(env.fakeState, "flag-slow-new"), "");
		const [x, y] = await Promise.all([
			post(env, id, mainBody(ws, [user("TURNX")])),
			post(env, id, mainBody(ws, [user("TURNY")])),
		]);
		expect(x.status).toBe(200);
		expect(y.status).toBe(200);
		const created = fakeLog(env).filter((e) => e.ev === "session-new");
		expect(created).toHaveLength(1);
		expect(env.adapter?.state.binding(id)?.acpId).toBe(created[0].session);
	});

	test("an agent that never answers initialize is refused with 503 and its process slot is freed", async () => {
		const env = mk({ acpRequestMs: 300 });
		writeFileSync(join(env.fakeState, "flag-silent-init"), "");
		const id = sid("silent");
		const ws = makeProject(env, "silent", id);
		const r = await post(env, id, mainBody(ws, [user("hello")]));
		expect(r.status).toBe(503);
		expect(r.error?.message).toContain("initialize");
		expect(await waitFor(() => env.adapter?.pool.liveCount === 0)).toBe(true);
	});

	test("a session setup that outlasts acpRequestMs is refused with 503 and the process is stopped", async () => {
		const env = mk({ acpRequestMs: 150 });
		writeFileSync(join(env.fakeState, "flag-slow-new"), "");
		const id = sid("slownew");
		const ws = makeProject(env, "slownew", id);
		const r = await post(env, id, mainBody(ws, [user("hello")]));
		expect(r.status).toBe(503);
		expect(r.error?.message).toContain("session setup");
		expect(await waitFor(() => env.adapter?.pool.liveCount === 0)).toBe(true);
	});
});
