import { afterAll, describe, expect, test } from "bun:test";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { childEnv } from "../acp-process";
import { startAdapter } from "../adapter";
import {
	AdapterUsageError,
	buildConfig,
	DEFAULT_DENY_TOOLS,
	DEFAULT_POLICY,
} from "../config";
import { PreconditionError } from "../errors";
import {
	checkGuardPrecondition,
	commandProblem,
	protectedPaths,
} from "../guard-check";
import { decide } from "../permissions";
import { claudeProjectSlug, findTranscript } from "../workspace";
import { makeEnv, writeHooksFile } from "./fixtures/harness";

const dirs: string[] = [];
const tmp = () => {
	const d = realpathSync(mkdtempSync(join(tmpdir(), "agy-guard-test-")));
	dirs.push(d);
	return d;
};
afterAll(() => {
	for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const hooksWith = (file: string, groups: unknown) =>
	writeFileSync(file, JSON.stringify(groups));

describe("guard precondition", () => {
	test("a complete hooks file whose commands resolve passes", () => {
		const root = tmp();
		const file = join(root, "hooks.json");
		writeHooksFile(root, file);
		const r = checkGuardPrecondition(file);
		expect(r.commands).toHaveLength(2);
	});

	test("a missing hooks file refuses", () => {
		expect(() => checkGuardPrecondition(join(tmp(), "nope.json"))).toThrow(
			PreconditionError,
		);
	});

	test("invalid JSON refuses", () => {
		const f = join(tmp(), "h.json");
		writeFileSync(f, "{not json");
		expect(() => checkGuardPrecondition(f)).toThrow("not valid JSON");
	});

	test("a file with only dcg is incomplete: the agy guard is missing", () => {
		const root = tmp();
		const file = join(root, "hooks.json");
		writeHooksFile(root, file);
		hooksWith(file, {
			dcg: {
				PreToolUse: [
					{
						matcher: "run_command",
						hooks: [{ type: "command", command: join(root, "bin", "dcg") }],
					},
				],
			},
		});
		expect(() => checkGuardPrecondition(file)).toThrow(
			"no PreToolUse hook runs the agy guard",
		);
	});

	test("a file with only the guard is incomplete: dcg is missing", () => {
		const root = tmp();
		const file = join(root, "hooks.json");
		writeHooksFile(root, file);
		hooksWith(file, {
			g: {
				PreToolUse: [
					{
						matcher: "*",
						hooks: [
							{
								type: "command",
								command: `/bin/sh ${join(root, "hooks", "agy", "agy-guard.sh")}`,
							},
						],
					},
				],
			},
		});
		expect(() => checkGuardPrecondition(file)).toThrow(
			"no PreToolUse hook runs dcg",
		);
	});

	test("with hov-guard on, the agy guard and hov-guard's checker are enough", () => {
		const root = tmp();
		const file = join(root, "hooks.json");
		writeHooksFile(root, file);
		const guard = {
			PreToolUse: [
				{
					matcher: "*",
					hooks: [
						{
							type: "command",
							command: `/bin/sh ${join(root, "hooks", "agy", "agy-guard.sh")}`,
						},
					],
				},
			],
		};
		const goneDcg = {
			PreToolUse: [
				{
					matcher: "run_command",
					hooks: [{ command: join(root, "gone", "dcg") }],
				},
			],
		};
		const env = { HOME: root, PATH: "", HOV_GUARD_COMMANDS: "on" };
		const checker = join(root, ".local", "lib", "hov-guard", "decide");
		hooksWith(file, { g: guard });
		expect(() => checkGuardPrecondition(file, env)).toThrow(
			`${checker} is not there to run`,
		);
		mkdirSync(checker, { recursive: true });
		expect(() => checkGuardPrecondition(file, env)).toThrow("not there to run");
		rmSync(checker, { recursive: true });
		writeFileSync(checker, "#!/bin/sh\n");
		expect(() => checkGuardPrecondition(file, env)).toThrow("not there to run");
		chmodSync(checker, 0o755);
		expect(checkGuardPrecondition(file, env).commands).toHaveLength(1);
		expect(protectedPaths(file, join(root, "state"), env).files).toContain(
			checker,
		);
		// A dcg hook left behind does not matter then, and does without it.
		hooksWith(file, { dcg: goneDcg, g: guard });
		expect(checkGuardPrecondition(file, env).commands).toHaveLength(1);
		for (const other of ["off", "", undefined])
			expect(() =>
				checkGuardPrecondition(file, { ...env, HOV_GUARD_COMMANDS: other }),
			).toThrow("not found or not executable");
		// hov-guard is asked by the agy guard, so without that for commands nothing is checked.
		const some = { ...guard.PreToolUse[0], matcher: "write_file|\\*" };
		hooksWith(file, { g: { PreToolUse: [some] } });
		expect(() => checkGuardPrecondition(file, env)).toThrow(
			"no PreToolUse hook runs the agy guard",
		);
		hooksWith(file, { dcg: goneDcg });
		expect(() => checkGuardPrecondition(file, env)).toThrow(
			"no PreToolUse hook runs the agy guard",
		);
	});

	test("a guard that matches only some tools does not count", () => {
		const root = tmp();
		const file = join(root, "hooks.json");
		writeHooksFile(root, file);
		hooksWith(file, {
			dcg: {
				PreToolUse: [
					{
						matcher: "run_command",
						hooks: [{ command: join(root, "bin", "dcg") }],
					},
				],
			},
			g: {
				PreToolUse: [
					{
						matcher: "run_command",
						hooks: [
							{
								command: `/bin/sh ${join(root, "hooks", "agy", "agy-guard.sh")}`,
							},
						],
					},
				],
			},
		});
		expect(() => checkGuardPrecondition(file)).toThrow("agy guard");
	});

	test("a hook command that does not resolve refuses (agy would fail open on it)", () => {
		const root = tmp();
		const file = join(root, "hooks.json");
		writeHooksFile(root, file);
		hooksWith(file, {
			dcg: {
				PreToolUse: [
					{
						matcher: "run_command",
						hooks: [{ command: join(root, "gone", "dcg") }],
					},
				],
			},
			g: {
				PreToolUse: [
					{
						matcher: "*",
						hooks: [
							{
								command: `/bin/sh ${join(root, "hooks", "agy", "agy-guard.sh")}`,
							},
						],
					},
				],
			},
		});
		expect(() => checkGuardPrecondition(file)).toThrow(
			"not found or not executable",
		);
	});

	test("a guard whose script file is missing refuses, and a non-executable dcg refuses", () => {
		const root = tmp();
		const file = join(root, "hooks.json");
		writeHooksFile(root, file);
		const dcg = join(root, "bin", "dcg");
		chmodSync(dcg, 0o644);
		expect(() => checkGuardPrecondition(file)).toThrow("not executable");
		chmodSync(dcg, 0o755);
		rmSync(join(root, "hooks", "agy", "agy-guard.sh"));
		expect(() => checkGuardPrecondition(file)).toThrow("does not exist");
	});

	test("commands on PATH resolve; unknown names do not", () => {
		const root = tmp();
		mkdirSync(join(root, "bin"));
		writeFileSync(join(root, "bin", "mydcg"), "#!/bin/sh\n");
		chmodSync(join(root, "bin", "mydcg"), 0o755);
		expect(commandProblem("mydcg", join(root, "bin"))).toBeNull();
		expect(commandProblem("mydcg", "/nonexistent")).toContain("not found");
	});

	test("the adapter refuses to start without the hooks, before binding a port", () => {
		const env = makeEnv({}, false);
		try {
			rmSync(env.hooksFile);
			expect(() => startAdapter(env.cfg)).toThrow(PreconditionError);
		} finally {
			void env.cleanup();
		}
	});

	test("the adapter refuses to start when the agent binary is missing", () => {
		const env = makeEnv({ agentCommand: ["/nonexistent/agy", "acp"] }, false);
		try {
			expect(() => startAdapter(env.cfg)).toThrow("was not found");
		} finally {
			void env.cleanup();
		}
	});
});

describe("config", () => {
	const home = () => {
		const h = tmp();
		return h;
	};

	test("defaults: loopback, port 8793, home as the only root, auto mode, cap 1, schedule/swarm/run_workflow denied", () => {
		const h = home();
		const cfg = buildConfig([], {}, h);
		expect(cfg.host).toBe("127.0.0.1");
		expect(cfg.port).toBe(8793);
		expect(cfg.projectRoots).toEqual([h]);
		expect(cfg.claudeConfigDirs).toEqual([join(h, ".claude")]);
		expect(cfg.hooksFile).toBe(join(h, ".gemini", "config", "hooks.json"));
		expect(cfg.mode).toBe("auto");
		expect(cfg.sandbox).toBe(true);
		expect(cfg.trustHooks).toBe(false);
		expect(cfg.maxProcesses).toBe(1);
		expect(cfg.denyTools).toEqual(DEFAULT_DENY_TOOLS);
		expect(cfg.agentCommand).toEqual([
			"agy",
			"acp",
			"--disable-telemetry",
			"--sandbox",
		]);
		expect(cfg.stateDir).toBe(
			join(h, ".local", "state", "hov-router", "agy-adapter"),
		);
	});

	test("the key file is created with mode 0600 and reused", () => {
		const h = home();
		const a = buildConfig([], {}, h);
		const b = buildConfig([], {}, h);
		expect(a.apiKey).toHaveLength(64);
		expect(b.apiKey).toBe(a.apiKey);
		expect(Bun.file(join(a.stateDir, "adapter-key")).size).toBeGreaterThan(0);
		expect(
			require("node:fs").statSync(join(a.stateDir, "adapter-key")).mode & 0o777,
		).toBe(0o600);
	});

	test("flags and HOV_ROUTER_AGY_ADAPTER_* env set options; flags win", () => {
		const h = home();
		const cfg = buildConfig(
			[
				"--port",
				"9100",
				"--mode",
				"default",
				"--max-processes=2",
				"--project-root",
				h,
			],
			{
				HOV_ROUTER_AGY_ADAPTER_PORT: "9999",
				HOV_ROUTER_AGY_ADAPTER_MAX_QUEUE: "7",
				HOV_ROUTER_AGY_ADAPTER_CLAUDE_CONFIG_DIR: "/a:/b",
			},
			h,
		);
		expect(cfg.port).toBe(9100);
		expect(cfg.mode).toBe("default");
		expect(cfg.maxProcesses).toBe(2);
		expect(cfg.maxQueue).toBe(7);
		expect(cfg.claudeConfigDirs).toEqual(["/a", "/b"]);
	});

	test("bad input is a usage error", () => {
		const h = home();
		expect(() => buildConfig(["--nope"], {}, h)).toThrow(AdapterUsageError);
		expect(() => buildConfig(["--port"], {}, h)).toThrow("requires a value");
		expect(() => buildConfig(["--max-processes", "0"], {}, h)).toThrow(">= 1");
		expect(() => buildConfig(["--router-port", "70000"], {}, h)).toThrow(
			"<= 65535",
		);
		expect(() => buildConfig(["--host-binding", "header"], {}, h)).toThrow(
			"'transcript' or 'off'",
		);
	});

	test("--router-port replaces the ports the Router is looked for on, and 0 turns the look off", () => {
		const h = tmp();
		const ports = (...argv: string[]) => buildConfig(argv, {}, h).routerPorts;
		expect(ports()).toEqual([8788, 8080]);
		expect(ports("--router-port", "9000")).toEqual([9000]);
		expect(ports("--router-port", "0")).toEqual([]);
	});

	test("a missing or malformed policy file is a usage error that names the file", () => {
		const h = tmp();
		const f = join(h, "policy.json");
		const load = () => buildConfig(["--policy-file", f], {}, h);
		expect(load).toThrow(AdapterUsageError);
		expect(load).toThrow(f);
		for (const content of ["{not json", "null"]) {
			writeFileSync(f, content);
			expect(load).toThrow(AdapterUsageError);
			expect(load).toThrow(f);
		}
	});

	test("a policy file overrides single kinds and rejects unknown decisions", () => {
		const h = home();
		const f = join(h, "policy.json");
		writeFileSync(f, JSON.stringify({ edit: "ask", execute: "allow" }));
		expect(buildConfig(["--policy-file", f], {}, h).policy.edit).toBe("ask");
		expect(buildConfig(["--policy-file", f], {}, h).policy.execute).toBe(
			"allow",
		);
		expect(buildConfig(["--policy-file", f], {}, h).policy.read).toBe(
			"allow-in-workspace",
		);
		writeFileSync(f, JSON.stringify({ edit: "yes" }));
		expect(() => buildConfig(["--policy-file", f], {}, h)).toThrow(
			"is not allow-in-workspace",
		);
	});

	test("--no-sandbox and --trust-hooks (and env equivalents) disable --sandbox and enable hook-trusted permissions", () => {
		const h = home();
		const byFlags = buildConfig(["--no-sandbox", "--trust-hooks"], {}, h);
		expect(byFlags.sandbox).toBe(false);
		expect(byFlags.trustHooks).toBe(true);
		expect(byFlags.agentCommand).toEqual(["agy", "acp", "--disable-telemetry"]);

		const byEnv = buildConfig(
			[],
			{
				HOV_ROUTER_AGY_ADAPTER_NO_SANDBOX: "1",
				HOV_ROUTER_AGY_ADAPTER_TRUST_HOOKS: "1",
			},
			h,
		);
		expect(byEnv.sandbox).toBe(false);
		expect(byEnv.trustHooks).toBe(true);
		expect(byEnv.agentCommand).toEqual(["agy", "acp", "--disable-telemetry"]);
	});

	test("decide under trustHooks auto-allows tools that passed hooks, keeps question asking, and keeps denyTools and explicit policy denies refused", () => {
		const ws = tmp();
		const seenCmd = {
			kinds: new Set(["execute"]),
			paths: new Set<string>(),
			rawInput: { CommandLine: "git status", BypassSandbox: true },
			names: new Set(["run_command"]),
		};
		expect(
			decide(
				{ toolCallId: "1", kind: "execute", title: "git status" },
				seenCmd,
				ws,
				DEFAULT_POLICY,
				DEFAULT_DENY_TOOLS,
				true,
			).decision,
		).toBe("allow");

		// Even sparse requests with no earlier tool_call auto-allow under trustHooks.
		expect(
			decide(
				{ toolCallId: "2", kind: "execute", title: "gh pr view" },
				undefined,
				ws,
				DEFAULT_POLICY,
				DEFAULT_DENY_TOOLS,
				true,
			).decision,
		).toBe("allow");

		// User questions still ask.
		expect(
			decide(
				{ toolCallId: "3", kind: "question", title: "Choose an option" },
				undefined,
				ws,
				DEFAULT_POLICY,
				DEFAULT_DENY_TOOLS,
				true,
			).decision,
		).toBe("ask");

		// Denied tools stay denied.
		expect(
			decide(
				{ toolCallId: "4", kind: "other", title: "Run schedule" },
				undefined,
				ws,
				DEFAULT_POLICY,
				DEFAULT_DENY_TOOLS,
				true,
			).decision,
		).toBe("deny");

		// Explicit policy deny stays denied.
		expect(
			decide(
				{ toolCallId: "5", kind: "delete", title: "Delete file" },
				undefined,
				ws,
				{ ...DEFAULT_POLICY, delete: "deny" },
				DEFAULT_DENY_TOOLS,
				true,
			).decision,
		).toBe("deny");
	});
});

describe("claude transcript lookup", () => {
	test("the slug replaces every non-alphanumeric character with a dash", () => {
		expect(claudeProjectSlug("/home/u/SITES/my_app")).toBe(
			"-home-u-SITES-my-app",
		);
		expect(claudeProjectSlug("/home/u/.hidden dir")).toBe(
			"-home-u--hidden-dir",
		);
	});

	test("an over-long slug is matched by its first 200 characters", () => {
		const root = tmp();
		const long = `/${"a".repeat(260)}`;
		const slug = claudeProjectSlug(long);
		const dir = join(root, "projects", `${slug.slice(0, 200)}-hash123`);
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "session-0123456789.jsonl"), "{}");
		expect(findTranscript([root], [long], "session-0123456789")).toBe(
			join(dir, "session-0123456789.jsonl"),
		);
		expect(findTranscript([root], [long], "session-other-00000")).toBeNull();
	});
});

describe("agent environment", () => {
	test("the guards' own switches pass through only when set; unrelated secrets never do", () => {
		const names = [
			"HOV_AGY_BYPASS",
			"HOV_GUARD_COMMANDS",
			"DCG_BYPASS",
			"SOME_SECRET_TOKEN",
		];
		const keep = names.map((n) => process.env[n]);
		try {
			process.env.SOME_SECRET_TOKEN = "x";
			process.env.HOV_AGY_BYPASS = "allow";
			process.env.HOV_GUARD_COMMANDS = "on";
			process.env.DCG_BYPASS = "1";
			const e = childEnv({ TMPDIR: "/t" });
			expect(e.HOV_AGY_BYPASS).toBe("allow");
			expect(e.HOV_GUARD_COMMANDS).toBe("on");
			expect(e.DCG_BYPASS).toBe("1");
			expect(e.SOME_SECRET_TOKEN).toBeUndefined();
			expect(e.TMPDIR).toBe("/t");
			delete process.env.HOV_AGY_BYPASS;
			delete process.env.HOV_GUARD_COMMANDS;
			delete process.env.DCG_BYPASS;
			expect(childEnv({}).HOV_AGY_BYPASS).toBeUndefined();
			expect(childEnv({}).HOV_GUARD_COMMANDS).toBeUndefined();
			expect(childEnv({}).DCG_BYPASS).toBeUndefined();
		} finally {
			names.forEach((n, i) => {
				if (keep[i] === undefined) delete process.env[n];
				else process.env[n] = keep[i];
			});
		}
	});
});

describe("guard command identity", () => {
	const mkHooks = (dcgCmd: string, guardCmd: string) => {
		const root = tmp();
		const file = join(root, "h.json");
		hooksWith(file, {
			a: {
				PreToolUse: [
					{ matcher: "run_command", hooks: [{ command: dcgCmd }] },
					{ matcher: "*", hooks: [{ command: guardCmd }] },
				],
			},
		});
		return file;
	};

	test("the guard name in a later argument of another program does not count", () => {
		const root = tmp();
		writeHooksFile(root, join(root, "ok.json"));
		const file = mkHooks(
			join(root, "bin", "dcg"),
			"/bin/true /nonexistent/agy-guard.sh",
		);
		expect(() => checkGuardPrecondition(file)).toThrow("agy guard");
	});

	test("an interpreter running a missing agy-guard script refuses, and the real shape passes", () => {
		const root = tmp();
		writeHooksFile(root, join(root, "ok.json"));
		const dcg = join(root, "bin", "dcg");
		const guard = join(root, "hooks", "agy", "agy-guard.sh");
		expect(() =>
			checkGuardPrecondition(mkHooks(dcg, `/bin/sh ${guard}`)),
		).not.toThrow();
		expect(() =>
			checkGuardPrecondition(mkHooks(dcg, "/bin/sh /nonexistent/agy-guard.sh")),
		).toThrow("does not exist");
	});
});
