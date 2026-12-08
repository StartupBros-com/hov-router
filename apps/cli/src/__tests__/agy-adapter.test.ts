import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeHooksFile } from "../../../../packages/agy-adapter/src/__tests__/fixtures/harness";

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
});
