// The adapter's own confinement checks: where a path is judged to land, which files no agent tool may change, and
// whether agy's hooks are still in place when a turn starts. Fake agent and temporary folders only.
import { afterAll, describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildConfig, DEFAULT_DENY_TOOLS, DEFAULT_POLICY } from "../config";
import {
	geminiHomeNote,
	guardProblem,
	type ProtectedPaths,
	protectedPaths,
} from "../guard-check";
import { decide, type GuardSurface } from "../permissions";
import { canonicalPath, pathReadings, walkedPath } from "../workspace";
import {
	adapterLog,
	addTranscript,
	type Env,
	fakeLog,
	mainBody,
	makeEnv,
	makeProject,
	post,
	startIn,
	user,
	waitFor,
	writeHooksFile,
} from "./fixtures/harness";

const dirs: string[] = [];
const envs: Env[] = [];
const tmp = () => {
	const d = realpathSync(mkdtempSync(join(tmpdir(), "agy-surface-test-")));
	dirs.push(d);
	return d;
};
afterAll(async () => {
	for (const e of envs) await e.cleanup();
	for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** decide() for one tool call that names one path, as the earlier tool_call and the request both report it. */
function judge(
	kind: string,
	path: string,
	workspace: string,
	opts: { trust?: boolean; guard?: GuardSurface; readDirs?: string[] } = {},
) {
	const seen = {
		kinds: new Set([kind]),
		paths: new Set([path]),
		rawInput: null,
		names: new Set<string>(),
	};
	return decide(
		{ toolCallId: "t1", kind, locations: [{ path }] } as never,
		seen,
		workspace,
		DEFAULT_POLICY,
		DEFAULT_DENY_TOOLS,
		opts.trust ?? false,
		opts.readDirs ?? [],
		opts.guard ?? {},
	).decision;
}

/** A workspace with an `outside` folder beside it. */
function site() {
	const root = tmp();
	const ws = join(root, "ws");
	const outside = join(root, "outside");
	mkdirSync(join(ws, "sub"), { recursive: true });
	mkdirSync(join(outside, "deep"), { recursive: true });
	return { root, ws, outside };
}

describe("a path is inside the workspace only when every reading of it is", () => {
	test("a workspace symlink followed by '..' is refused: the operating system writes it outside", () => {
		const { ws, outside } = site();
		symlinkSync(join(outside, "deep"), join(ws, "link"));
		const raw = `${ws}/link/../escaped.txt`;
		// The two readings disagree, and the operating system sides with the walk.
		expect(canonicalPath(raw, ws)).toBe(join(ws, "escaped.txt"));
		expect(walkedPath(raw, ws)).toBe(join(outside, "escaped.txt"));
		writeFileSync(raw, "x");
		expect(existsSync(join(outside, "escaped.txt"))).toBe(true);
		expect(existsSync(join(ws, "escaped.txt"))).toBe(false);

		expect(judge("edit", raw, ws)).toBe("deny");
		expect(judge("edit", "link/../escaped.txt", ws)).toBe("deny");
		expect(judge("read", raw, ws)).toBe("deny");
	});

	test("the mirror case is refused too: a tool that tidies the path first would write it outside", () => {
		const { root, ws } = site();
		mkdirSync(join(ws, "d1", "d2"), { recursive: true });
		symlinkSync(join(ws, "d1", "d2"), join(ws, "up"));
		const raw = `${ws}/up/../../x.txt`;
		expect(walkedPath(raw, ws)).toBe(join(ws, "x.txt"));
		expect(canonicalPath(raw, ws)).toBe(join(root, "x.txt"));
		expect(judge("edit", raw, ws)).toBe("deny");
	});

	test("ordinary paths are judged as before", () => {
		const { ws, outside } = site();
		symlinkSync(join(ws, "sub"), join(ws, "in"));
		symlinkSync(join(outside, "deep"), join(ws, "out"));
		for (const p of [
			`${ws}/a.txt`,
			"a.txt",
			`${ws}/sub/../a.txt`,
			`${ws}/new/deeper/file.txt`,
			`${ws}/in/file.txt`,
			`${ws}/in/../a.txt`,
			`${ws}/~draft.txt`,
		])
			expect([p, judge("edit", p, ws)]).toEqual([p, "allow-in-workspace"]);
		for (const p of [
			join(outside, "a.txt"),
			"../outside/a.txt",
			`${ws}/out/file.txt`,
		])
			expect([p, judge("edit", p, ws)]).toEqual([p, "deny"]);
	});

	test("a symlink whose target does not exist yet is judged by where the write would create the file", () => {
		const { ws, outside } = site();
		symlinkSync(join(outside, "created.txt"), join(ws, "dangling"));
		const raw = join(ws, "dangling");
		expect(walkedPath(raw, ws)).toBe(join(outside, "created.txt"));
		expect(judge("edit", raw, ws)).toBe("deny");
		writeFileSync(raw, "x");
		expect(existsSync(join(outside, "created.txt"))).toBe(true);
	});

	test("links that loop are refused", () => {
		const { ws } = site();
		symlinkSync(join(ws, "b"), join(ws, "a"));
		symlinkSync(join(ws, "a"), join(ws, "b"));
		expect(walkedPath(join(ws, "a", "x"), ws)).toBeNull();
		expect(pathReadings(join(ws, "a", "x"), ws)).toBeNull();
		expect(judge("edit", join(ws, "a", "x"), ws)).toBe("deny");
	});

	test("'~' and file:// spellings are read where a tool that expands them would write", () => {
		const { root, ws, outside } = site();
		const home = join(root, "home");
		mkdirSync(home);
		const guard = { home };
		expect(pathReadings("~/notes.txt", ws, home)).toContain(
			join(home, "notes.txt"),
		);
		expect(judge("edit", "~/notes.txt", ws, { guard })).toBe("deny");
		expect(judge("edit", "~", ws, { guard })).toBe("deny");
		// With no home folder known the expanded reading cannot be worked out, so the path is refused.
		expect(judge("edit", "~/notes.txt", ws)).toBe("deny");
		expect(judge("edit", `file://${outside}/a.txt`, ws, { guard })).toBe(
			"deny",
		);
		expect(judge("edit", `file://${ws}/a.txt`, ws, { guard })).toBe(
			"allow-in-workspace",
		);
		expect(judge("edit", "file://other-host/etc/x", ws, { guard })).toBe(
			"deny",
		);
	});

	test("reads from the agent's private temporary folder are still allowed", () => {
		const { root, ws } = site();
		const priv = join(root, "state", "tmp", "abc");
		mkdirSync(priv, { recursive: true });
		expect(judge("read", join(priv, "out.txt"), ws, { readDirs: [priv] })).toBe(
			"allow-in-workspace",
		);
		expect(judge("edit", join(priv, "out.txt"), ws, { readDirs: [priv] })).toBe(
			"deny",
		);
	});
});

describe("the guard's own files are not changed by an agent tool, in either mode", () => {
	function guarded() {
		const { root, ws } = site();
		const hooksFile = join(root, "cfg", "hooks.json");
		writeHooksFile(root, hooksFile);
		const stateDir = join(root, "state");
		mkdirSync(join(stateDir, "tmp", "abc"), { recursive: true });
		const protect = protectedPaths(hooksFile, stateDir);
		return { root, ws, hooksFile, stateDir, protect, guard: { protect } };
	}

	test("the list holds the hooks file, what the hooks run, the guard script's folder and the state folder", () => {
		const { root, hooksFile, stateDir, protect } = guarded();
		expect(protect.files).toContain(hooksFile);
		expect(protect.files).toContain(join(root, "bin", "dcg"));
		expect(protect.files).toContain(join(root, "hooks", "agy", "agy-guard.sh"));
		expect(protect.dirs).toContain(join(root, "hooks", "agy"));
		expect(protect.dirs).toContain(stateDir);
		expect(protect.except).toEqual([join(stateDir, "tmp")]);
	});

	test("under --trust-hooks a tool that changes files is refused on each of them", () => {
		const { root, ws, hooksFile, stateDir, guard } = guarded();
		const trusted = (kind: string, p: string) =>
			judge(kind, p, ws, { trust: true, guard });
		symlinkSync(join(root, "cfg"), join(ws, "l"));
		for (const [kind, p] of [
			["edit", hooksFile],
			["edit", `${ws}/l/hooks.json`],
			["edit", `${ws}/l/../cfg/hooks.json`],
			["edit", "l/../cfg/hooks.json"],
			["delete", hooksFile],
			["delete", join(root, "cfg")],
			["move", join(root, "hooks")],
			["edit", join(root, "bin", "dcg")],
			["edit", join(root, "hooks", "agy", "agy-guard.sh")],
			["edit", join(root, "hooks", "agy", "agy-guard.js")],
			["edit", join(stateDir, "sessions.json")],
			["delete", join(stateDir, "BANNED")],
			["other", hooksFile],
		])
			expect([kind, p, trusted(kind, p)]).toEqual([kind, p, "deny"]);
		// What the hooks are trusted with is untouched: other files, reads, and a command's working folder.
		for (const [kind, p] of [
			["edit", join(root, "cfg", "other.json")],
			["edit", join(ws, "a.txt")],
			["read", hooksFile],
			["execute", join(root, "cfg")],
			["edit", join(stateDir, "tmp", "abc", "scratch.txt")],
			["delete", join(stateDir, "tmp", "abc")],
		])
			expect([kind, p, trusted(kind, p)]).toEqual([kind, p, "allow"]);
	});

	test("a request that names the hooks file but no kind is refused", () => {
		const { ws, hooksFile, guard } = guarded();
		const r = decide(
			{ toolCallId: "t2", rawInput: { target_file: hooksFile } } as never,
			undefined,
			ws,
			DEFAULT_POLICY,
			DEFAULT_DENY_TOOLS,
			true,
			[],
			guard,
		);
		expect(r.decision).toBe("deny");
		expect(r.why).toContain("guard's own files");
	});

	test("without --trust-hooks a workspace that holds the hooks file cannot rewrite it", () => {
		const { root, hooksFile, guard } = guarded();
		const ws = join(root, "cfg");
		expect(judge("edit", hooksFile, ws, { guard })).toBe("deny");
		expect(judge("edit", "hooks.json", ws, { guard })).toBe("deny");
		expect(judge("edit", join(ws, "other.json"), ws, { guard })).toBe(
			"allow-in-workspace",
		);
	});

	test("a hooks file that is a symlink is protected under both names", () => {
		const root = tmp();
		const real = join(root, "real", "hooks.json");
		writeHooksFile(root, real);
		mkdirSync(join(root, "cfg"));
		const link = join(root, "cfg", "hooks.json");
		symlinkSync(real, link);
		const stateDir = join(root, "state");
		mkdirSync(stateDir);
		const protect = protectedPaths(link, stateDir);
		const ws = join(root, "ws");
		mkdirSync(ws);
		const trusted = (kind: string, p: string) =>
			judge(kind, p, ws, { trust: true, guard: { protect } });
		expect(trusted("edit", real)).toBe("deny");
		expect(trusted("edit", link)).toBe("deny");
		expect(trusted("delete", join(root, "cfg"))).toBe("deny");
		expect(trusted("delete", join(root, "real"))).toBe("deny");
	});

	test("an unreadable hooks file still protects itself and the state folder", () => {
		const root = tmp();
		const hooksFile = join(root, "cfg", "hooks.json");
		const stateDir = join(root, "state");
		let protect: ProtectedPaths | null = null;
		expect(() => {
			protect = protectedPaths(hooksFile, stateDir);
		}).not.toThrow();
		expect(protect as ProtectedPaths | null).toEqual({
			files: [hooksFile],
			dirs: [stateDir],
			except: [join(stateDir, "tmp")],
		});
	});

	test("end to end: a conversation opened in the hooks file's folder cannot replace the file", async () => {
		const env = makeEnv({}, false);
		envs.push(env);
		const ws = join(env.home, ".gemini", "config");
		mkdirSync(ws, { recursive: true });
		env.cfg.hooksFile = join(ws, "hooks.json");
		writeHooksFile(env.root, env.cfg.hooksFile);
		startIn(env);
		const id = "surface-b-0123456789abcdef";
		addTranscript(env, ws, id);
		const before = readFileSync(env.cfg.hooksFile, "utf8");
		const r = await post(env, id, mainBody(ws, [user("CREATE hooks.json")]));
		expect(r.status).toBe(200);
		expect(readFileSync(env.cfg.hooksFile, "utf8")).toBe(before);
		expect(fakeLog(env).filter((e) => e.ev === "file-write")).toHaveLength(0);
		expect(guardProblem(env.cfg.hooksFile)).toBeNull();
		const perm = adapterLog(env).find((e) => e.ev === "permission");
		expect(perm?.decision).toBe("deny");
		// A neighbouring file in the same folder is still an ordinary in-workspace edit.
		const id2 = "surface-b2-0123456789abcdef";
		addTranscript(env, ws, id2);
		await post(env, id2, mainBody(ws, [user("CREATE notes.txt")]));
		expect(existsSync(join(ws, "notes.txt"))).toBe(true);
	}, 20000);
});

describe("agy's hooks are checked when a turn starts, not only when the adapter starts", () => {
	test("with the hooks file gone, a new turn is refused and no prompt reaches the agent; put back, it runs", async () => {
		const env = makeEnv({});
		envs.push(env);
		const id = "surface-c-0123456789abcdef";
		const ws = makeProject(env, "c", id);
		const parked = `${env.cfg.hooksFile}.parked`;
		renameSync(env.cfg.hooksFile, parked);
		const body = mainBody(ws, [user("hello")]);
		const refused = await post(env, id, body);
		expect(refused.status).toBe(409);
		expect(refused.headers["x-should-retry"]).toBe("false");
		expect(refused.error?.message).toContain("does not exist");
		expect(refused.error?.message).toContain("Nothing was sent to Antigravity");
		expect(fakeLog(env).filter((e) => e.ev === "prompt")).toHaveLength(0);
		expect(adapterLog(env).some((e) => e.ev === "refused-guard")).toBe(true);

		renameSync(parked, env.cfg.hooksFile);
		const ok = await post(env, id, body);
		expect(ok.status).toBe(200);
		expect(fakeLog(env).filter((e) => e.ev === "prompt")).toHaveLength(1);
	}, 20000);

	test("a hook command that stops resolving refuses the turn the same way", async () => {
		const env = makeEnv({});
		envs.push(env);
		const id = "surface-c2-0123456789abcdef";
		const ws = makeProject(env, "c2", id);
		rmSync(join(env.root, "bin", "dcg"));
		const r = await post(env, id, mainBody(ws, [user("hello")]));
		expect(r.status).toBe(409);
		expect(r.error?.message).toContain("not found or not executable");
		expect(fakeLog(env).filter((e) => e.ev === "prompt")).toHaveLength(0);
	}, 20000);

	test("--trust-hooks stops answering for the hooks once they are gone or broken mid-turn: the request is judged by the policy", async () => {
		const run = async (change: ((file: string) => void) | null) => {
			const env = makeEnv({ trustHooks: true });
			envs.push(env);
			const id = `surface-t${envs.length}-0123456789abcdef`;
			const ws = makeProject(env, "t", id);
			const turn = post(env, id, mainBody(ws, [user("PAUSE700 RUN echo hi")]));
			// The prompt has reached the agent, which now pauses before it asks to run the command.
			expect(
				await waitFor(() => fakeLog(env).some((e) => e.ev === "prompt")),
			).toBe(true);
			change?.(env.cfg.hooksFile);
			await turn;
			return {
				ran: fakeLog(env).filter((e) => e.ev === "command-ran").length,
				decision: adapterLog(env).find((e) => e.ev === "permission")?.decision,
				suspended: adapterLog(env).some(
					(e) => e.ev === "trust-hooks-suspended",
				),
			};
		};
		expect(await run(null)).toEqual({
			ran: 1,
			decision: "allow",
			suspended: false,
		});
		const stopped = { ran: 0, decision: "ask", suspended: true };
		expect(await run((f) => rmSync(f))).toEqual(stopped);
		expect(
			await run((f) => writeFileSync(f, '{"hooks":{"PreToolUse":[')),
		).toEqual(stopped);
		// A shape the check cannot read through is a problem to report, not a crash that leaves the request unanswered.
		expect(
			await run((f) =>
				writeFileSync(f, '{"hooks":{"PreToolUse":[{"hooks":5}]}}'),
			),
		).toEqual(stopped);
	}, 60000);

	test("a hooks file that exists but cannot be read through is a problem with a message, never a throw", async () => {
		const root = tmp();
		const file = join(root, "hooks.json");
		for (const body of [
			'{"hooks":{"PreToolUse":[',
			"null",
			"42",
			'{"hooks":{"PreToolUse":[{"hooks":5}]}}',
			'{"hooks":{"PreToolUse":[null,7,{"matcher":3,"hooks":[null,{"command":9}]}]}}',
		]) {
			writeFileSync(file, body);
			expect([body, typeof guardProblem(file)]).toEqual([body, "string"]);
			expect(() => protectedPaths(file, join(root, "state"))).not.toThrow();
		}
		const asFolder = join(root, "folder.json");
		mkdirSync(asFolder);
		expect(typeof guardProblem(asFolder)).toBe("string");
		expect(() => protectedPaths(asFolder, join(root, "state"))).not.toThrow();

		// End to end: a turn against such a hooks file is the same 409, not a 500.
		const env = makeEnv({});
		envs.push(env);
		const id = "surface-c3-0123456789abcdef";
		const ws = makeProject(env, "c3", id);
		writeFileSync(env.cfg.hooksFile, '{"hooks":{"PreToolUse":[{"hooks":5}]}}');
		const r = await post(env, id, mainBody(ws, [user("hello")]));
		expect(r.status).toBe(409);
		expect(r.error?.message).toContain("Nothing was sent to Antigravity");
		expect(fakeLog(env).filter((e) => e.ev === "prompt")).toHaveLength(0);
	}, 20000);
});

describe("GEMINI_HOME", () => {
	test("a note names the checked hooks file when GEMINI_HOME points somewhere else; the adapter still starts", () => {
		const home = tmp();
		const dflt = join(home, ".gemini", "config", "hooks.json");
		// buildConfig does not refuse: whether GEMINI_HOME moves agy's hooks file was not measured.
		expect(buildConfig([], { GEMINI_HOME: "/elsewhere" }, home).hooksFile).toBe(
			dflt,
		);
		expect(geminiHomeNote(dflt, undefined)).toBeNull();
		expect(geminiHomeNote(dflt, join(home, ".gemini"))).toBeNull();
		expect(
			geminiHomeNote("/elsewhere/config/hooks.json", "/elsewhere"),
		).toBeNull();
		const note = geminiHomeNote(dflt, "/elsewhere");
		expect(note).toContain("--hooks-file");
		expect(note).toContain(dflt);
		expect(note).toContain("/elsewhere");
		// A folder whose name merely starts the same way is not inside.
		expect(
			geminiHomeNote("/elsewhere-2/hooks.json", "/elsewhere"),
		).not.toBeNull();
	});
});
