import { afterAll, describe, expect, test } from "bun:test";
import {
	chmodSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	API_KEY,
	adapterLog,
	FAKE_AGENT,
	fakeLog,
	mainBody,
	makeEnv,
	makeProject,
	post,
	user,
	waitFor,
	writeHooksFile,
} from "../../../../packages/agy-adapter/src/__tests__/fixtures/harness";

const MAIN_PATH = join(import.meta.dir, "..", "main.ts");
const roots: string[] = [];
afterAll(() => {
	for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function scratch() {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "agy-adapter-cli-")));
	roots.push(root);
	return root;
}

async function run(args: string[], home: string, deadlineMs = 8000) {
	const child = Bun.spawn(["bun", "run", MAIN_PATH, "agy-adapter", ...args], {
		env: {
			PATH: process.env.PATH ?? "",
			HOME: home,
			XDG_CONFIG_HOME: join(home, ".config"),
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	const timer = setTimeout(() => child.kill(), deadlineMs);
	const [stdout, stderr] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	const code = await child.exited;
	clearTimeout(timer);
	return { code, stdout, stderr };
}

describe("hov-router agy-adapter", () => {
	test("--help prints the options and exits 0 without starting anything", async () => {
		const home = scratch();
		const r = await run(["--help"], home);
		expect(r.code).toBe(0);
		expect(r.stdout).toContain("hov-router agy-adapter");
		expect(r.stdout).toContain("--project-root");
	});

	test("an unknown option exits 2", async () => {
		const r = await run(["--nope"], scratch());
		expect(r.code).toBe(2);
		expect(r.stderr).toContain("unknown option '--nope'");
	});

	test("it refuses to start (exit 78) when agy's hooks file is missing", async () => {
		const home = scratch();
		const r = await run(
			[
				"--hooks-file",
				join(home, "none.json"),
				"--agy-bin",
				"sh",
				"--port",
				"0",
			],
			home,
		);
		expect(r.code).toBe(78);
		expect(r.stderr).toContain("refusing to start");
		expect(r.stderr).toContain("hooks file");
	});

	test("with a complete hooks file it serves on loopback and demands its key", async () => {
		const home = scratch();
		const hooks = join(home, "hooks.json");
		writeHooksFile(home, hooks);
		const port = 30000 + Math.floor(Math.random() * 20000);
		const child = Bun.spawn(
			[
				"bun",
				"run",
				MAIN_PATH,
				"agy-adapter",
				"--hooks-file",
				hooks,
				"--agy-bin",
				"sh",
				"--port",
				String(port),
				"--state-dir",
				join(home, "state"),
			],
			{
				env: { PATH: process.env.PATH ?? "", HOME: home },
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		try {
			let up = false;
			for (let i = 0; i < 100 && !up; i++) {
				try {
					const r = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
						method: "POST",
						body: "{}",
					});
					expect(r.status).toBe(401);
					up = true;
				} catch {
					await new Promise((r) => setTimeout(r, 100));
				}
			}
			expect(up).toBe(true);
			const key = readFileSync(
				join(home, "state", "adapter-key"),
				"utf8",
			).trim();
			const ok = await fetch(`http://127.0.0.1:${port}/nothing`, {
				method: "POST",
				headers: { "x-api-key": key },
			});
			expect(ok.status).toBe(404);
		} finally {
			child.kill();
			await child.exited;
		}
	});

	// The adapter's own drain tests call drain() directly; only the real command also runs startCli()'s signal handlers.
	test("SIGTERM lets a running turn finish before the process exits", async () => {
		const env = makeEnv({}, false);
		const agy = join(env.root, "agy");
		writeFileSync(
			agy,
			`#!/bin/sh\nFAKE_LOG='${env.logFile}' FAKE_STATE='${env.fakeState}' exec '${process.execPath}' '${FAKE_AGENT}' "$@"\n`,
		);
		chmodSync(agy, 0o755);
		const key = join(env.root, "key");
		writeFileSync(key, API_KEY, { mode: 0o600 });
		const port = 30000 + Math.floor(Math.random() * 20000);
		env.url = `http://127.0.0.1:${port}`;
		const child = Bun.spawn(
			[
				process.execPath,
				"run",
				MAIN_PATH,
				"agy-adapter",
				...["--port", String(port)],
				...["--state-dir", env.stateDir],
				...["--key-file", key],
				...["--project-root", env.home],
				...["--claude-config-dir", env.claudeDir],
				...["--hooks-file", env.hooksFile],
				...["--agy-bin", agy],
			],
			{
				env: {
					PATH: process.env.PATH ?? "",
					HOME: env.home,
					HOV_ROUTER_LOG_DIR: join(env.root, "logs"),
				},
				stdout: "ignore",
				stderr: "ignore",
			},
		);
		try {
			let up = false;
			for (let i = 0; i < 100 && !up; i++) {
				up = await fetch(env.url).then(
					() => true,
					() => false,
				);
				if (!up) await Bun.sleep(100);
			}
			expect(up).toBe(true);
			const sid = "sigterm-0000-0000-0000-000000000001";
			const ws = makeProject(env, "sigterm", sid);
			const turn = post(env, sid, mainBody(ws, [user("DRIP15")])).catch(
				(e) => `response cut: ${e}`,
			);
			expect(
				await waitFor(() => fakeLog(env).some((e) => e.ev === "prompt"), 5000),
			).toBe(true);
			child.kill("SIGTERM");
			expect(await turn).toMatchObject({ status: 200, stop: "end_turn" });
			expect(await child.exited).toBe(0);
			expect(
				adapterLog(env)
					.filter((e) => e.ev.startsWith("drain-"))
					.map((e) => [e.ev, e.activeTurns]),
			).toEqual([
				["drain-start", 1],
				["drain-end", 0],
			]);
		} finally {
			child.kill("SIGKILL");
			await child.exited;
			await env.cleanup();
		}
	}, 30_000);
});
