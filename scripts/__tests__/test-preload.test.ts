import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { getPlatformConfigDir } from "@hov-router/config";
import { resolveDbPath } from "@hov-router/database";

// Guards bunfig.toml's [test] preload: without it tests share /tmp paths with
// the production service (pricing cache, model catalog cache, app.log), and a
// test that sets no DB path opens the default database, production's on this host.
describe("bun test preload", () => {
	test("tmpdir() is a per-process directory", () => {
		expect(basename(tmpdir()).startsWith("hov-router-test-")).toBe(true);
		expect(dirname(tmpdir())).not.toBe(tmpdir());
	});

	test("every variable tmpdir() may read points at the per-process dir", () => {
		// Windows reads TEMP/TMP, not TMPDIR.
		expect(process.env.TMPDIR).toBe(tmpdir());
		expect(process.env.TEMP).toBe(tmpdir());
		expect(process.env.TMP).toBe(tmpdir());
	});

	test("log and model-cache overrides resolve under the per-process dir", () => {
		const root = tmpdir() + sep;
		expect(process.env.HOV_ROUTER_LOG_DIR?.startsWith(root)).toBe(true);
		expect(process.env.HOV_ROUTER_MODELS_CACHE_DIR?.startsWith(root)).toBe(
			true,
		);
		expect(join(tmpdir(), "x").startsWith(root)).toBe(true);
	});

	test("spawned children get a home directory under the per-process dir", () => {
		expect(process.env.HOME?.startsWith(tmpdir() + sep)).toBe(true);
	});

	test("the default config directory and database resolve under the per-process dir", () => {
		const root = tmpdir() + sep;
		const saved = { HOV_ROUTER_DB_PATH: process.env.HOV_ROUTER_DB_PATH };
		delete process.env.HOV_ROUTER_DB_PATH;
		try {
			expect(process.env.XDG_CONFIG_HOME?.startsWith(root)).toBe(true);
			if (process.platform !== "win32") {
				expect(getPlatformConfigDir().startsWith(root)).toBe(true);
				expect(resolveDbPath().startsWith(root)).toBe(true);
			}
		} finally {
			for (const [name, value] of Object.entries(saved)) {
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
		}
	});
});

test("test preload restores private directories across reruns and cleans up afterward", () => {
	const root = mkdtempSync(join(tmpdir(), "preload-rerun-"));
	try {
		const fixture = join(root, "repeated.test.ts");
		writeFileSync(
			fixture,
			`import { expect, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const isolatedHome = join(tmpdir(), "home");
process.env.HOME = "test-specific-home";
test("private temporary root survives each iteration", () => {
  const root = tmpdir();
  console.log("preload-root=" + root);
  expect(process.env.TEMP).toBe(root);
  expect(process.env.TMP).toBe(root);
  expect(process.env.XDG_CONFIG_HOME).toBe(join(root, "config"));
  expect(process.env.HOV_ROUTER_LOG_DIR).toBe(join(root, "logs"));
  expect(process.env.HOV_ROUTER_MODELS_CACHE_DIR).toBe(join(root, "models-cache"));
  expect(process.env.HOME).toBe("test-specific-home");
  expect(existsSync(isolatedHome)).toBe(true);
  expect(mkdtempSync(join(root, "iteration-"))).toStartWith(root);
});
`,
		);
		const result = spawnSync(
			process.execPath,
			["test", "--rerun-each", "2", fixture],
			{
				cwd: resolve(import.meta.dir, "../.."),
				env: { PATH: process.env.PATH, TMPDIR: root, TMP: root, TEMP: root },
				encoding: "utf8",
				timeout: 15_000,
			},
		);
		expect(result.error).toBeUndefined();
		expect(result.status, result.stdout + result.stderr).toBe(0);
		const roots = result.stdout
			.split("\n")
			.filter((line) => line.startsWith("preload-root="))
			.map((line) => line.slice("preload-root=".length));
		expect(roots).toHaveLength(2);
		for (const directory of roots) {
			expect(directory.startsWith(root + sep)).toBe(true);
			expect(existsSync(directory)).toBe(false);
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
