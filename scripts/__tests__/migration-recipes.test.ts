import { afterEach, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renameExdev } from "./fixtures/rename-exdev";

const document = readFileSync(join(import.meta.dir, "../../docs/hov-router-migration.md"), "utf8");
const recipes = document.split("```bash\n").slice(1).map(block => block.split("```")[0] ?? "").filter(block => block.includes("mv -T --update=none-fail"));
// Actual recipe execution needs the documented GNU >=9.5 dependency. Point
// MIGRATION_TEST_MV at a compatible executable; never strip --update=none-fail.
const recipeMv = process.env.MIGRATION_TEST_MV ?? Bun.which("mv");
const recipeMvAvailable = recipeMv !== null && Bun.spawnSync([recipeMv, "--no-copy", "--update=none-fail", "--version"], { stdout: "pipe", stderr: "pipe" }).exitCode === 0;
if (process.env.MIGRATION_TEST_MV && !recipeMvAvailable) throw new Error("MIGRATION_TEST_MV must support --no-copy and --update=none-fail");
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function snapshot(root: string): Record<string, string> {
	const result: Record<string, string> = {};
	function visit(path: string, relative: string) {
		const stat = lstatSync(path);
		if (stat.isSymbolicLink()) result[relative] = `link:${readlinkSync(path)}`;
		else if (stat.isDirectory()) {
			result[relative] = "directory";
			for (const name of readdirSync(path)) visit(join(path, name), `${relative}/${name}`);
		} else result[relative] = readFileSync(path).toString("base64");
	}
	visit(root, "");
	return result;
}

function recipeHost(direction: number) {
	const home = mkdtempSync(join(tmpdir(), "migration-recipe-"));
	roots.push(home);
	const from = direction === 0 ? "better-ccflare" : "hov-router";
	const to = direction === 0 ? "hov-router" : "better-ccflare";
	const base = join(home, "xdg");
	const source = join(base, from);
	mkdirSync(source, { recursive: true });
	mkdirSync(join(home, `.${from}`));
	for (const suffix of ["db", "db-wal", "db-shm", "json"]) writeFileSync(join(source, `${from}.${suffix}`), `${suffix}:original\n`);
	writeFileSync(join(home, `.${from}`, "workspaces.json"), "[]\n");
	const bin = join(home, "bin");
	mkdirSync(bin);
	symlinkSync(recipeMv!, join(bin, "mv"));
	const env = { PATH: `${bin}:${process.env.PATH}`, HOME: home, XDG_CONFIG_HOME: base, LC_ALL: "C" };
	return { home, from, to, base, source, env };
}

for (const direction of [0, 1]) {
	for (const location of ["directory", "db", "db-wal", "workspace"]) {
		test.skipIf(!recipeMvAvailable)(`migration recipe ${direction} refuses synthetic EXDEV for ${location} (requires GNU mv >=9.5)`, () => {
			expect(recipes).toHaveLength(2);
			const host = recipeHost(direction);
			const source = location === "directory" ? host.source : location === "workspace" ? join(host.home, `.${host.from}`) : join(host.base, host.to, `${host.from}.${location}`);
			const original = location === "directory" || location === "workspace" ? source : join(host.source, `${host.from}.${location}`);
			const before = snapshot(original);
			const destination = location === "directory" ? join(host.base, host.to) : location === "workspace" ? join(host.home, `.${host.to}`) : join(host.base, host.to, `${host.to}.${location}`);
			const fault = renameExdev(host.home, source);
			const result = Bun.spawnSync(["bash"], {
				cwd: host.home, env: { ...host.env, ...fault },
				stdin: Buffer.from(recipes[direction]!), stdout: "pipe", stderr: "pipe",
			});
			expect(readFileSync(fault.TEST_RENAME_EXDEV_LOG!, "utf8")).toContain("EXDEV");
			expect(result.exitCode).not.toBe(0);
			expect(snapshot(source)).toEqual(before);
			expect(existsSync(destination)).toBe(false);
		});
	}
}

test.skipIf(!recipeMvAvailable)("actual migration recipes round-trip storage bytes and inodes (requires GNU mv >=9.5)", () => {
	const host = recipeHost(0);
	const before = snapshot(host.source);
	const inode = lstatSync(join(host.source, "better-ccflare.db")).ino;
	const workspaceInode = lstatSync(join(host.home, ".better-ccflare")).ino;
	for (const direction of [0, 1]) {
		const result = Bun.spawnSync(["bash"], {
			cwd: host.home, env: host.env, stdin: Buffer.from(recipes[direction]!), stdout: "pipe", stderr: "pipe",
		});
		expect(result.stderr.toString()).toBe("");
		expect(result.exitCode).toBe(0);
		const name = direction === 0 ? "hov-router" : "better-ccflare";
		expect(lstatSync(join(host.base, name, `${name}.db`)).ino).toBe(inode);
		expect(lstatSync(join(host.home, `.${name}`)).ino).toBe(workspaceInode);
	}
	expect(snapshot(host.source)).toEqual(before);
});

test("the EXDEV fixture reaches real GNU mv's copy fallback without --no-copy", () => {
	const root = mkdtempSync(join(tmpdir(), "migration-fault-control-"));
	roots.push(root);
	const source = join(root, "source");
	const target = join(root, "target");
	writeFileSync(source, "copy fallback control\n");
	const inode = lstatSync(source).ino;
	const fault = renameExdev(root, source);
	const result = Bun.spawnSync(["mv", "-T", source, target], { env: { ...process.env, ...fault }, stdout: "pipe", stderr: "pipe" });
	expect(result.stderr.toString()).toBe("");
	expect(result.exitCode).toBe(0);
	expect(readFileSync(fault.TEST_RENAME_EXDEV_LOG!, "utf8")).toContain("EXDEV");
	expect(existsSync(source)).toBe(false);
	expect(readFileSync(target, "utf8")).toBe("copy fallback control\n");
	expect(lstatSync(target).ino).not.toBe(inode);
});

for (const direction of [0, 1]) {
	for (const location of ["file", "directory", "workspace"]) {
		for (const dangling of [false, true]) {
			test(`migration recipe ${direction} refuses ${location} collision, symlink=${dangling}, before any move`, () => {
				expect(recipes).toHaveLength(2);
				const home = mkdtempSync(join(tmpdir(), "migration-recipe-"));
				roots.push(home);
				const from = direction === 0 ? "better-ccflare" : "hov-router";
				const to = direction === 0 ? "hov-router" : "better-ccflare";
				const base = join(home, "xdg");
				const source = join(base, from);
				mkdirSync(source, { recursive: true });
				mkdirSync(join(home, `.${from}`));
				for (const suffix of ["db", "db-wal", "db-shm", "json"]) writeFileSync(join(source, `${from}.${suffix}`), `${suffix}:original\n`);
				writeFileSync(join(home, `.${from}`, "workspaces.json"), "[]\n");
				const collision = location === "file" ? join(source, `${to}.json`) : location === "directory" ? join(base, to) : join(home, `.${to}`);
				if (dangling) symlinkSync("missing", collision);
				else writeFileSync(collision, "preserve existing bytes\n");
				const before = snapshot(home);
				const result = Bun.spawnSync(["bash"], {
					cwd: home,
					env: { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: base, LC_ALL: "C" },
					stdin: Buffer.from(recipes[direction] ?? ""), stdout: "pipe", stderr: "pipe",
				});
				expect(result.exitCode).not.toBe(0);
				// Preflight must fail before invoking mv, including on older GNU mv.
				expect(result.stderr.toString()).toBe("");
				expect(snapshot(home)).toEqual(before);
			});
		}
	}
}
