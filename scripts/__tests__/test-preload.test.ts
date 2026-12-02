import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";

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
