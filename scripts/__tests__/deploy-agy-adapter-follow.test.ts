import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repoRoot } from "./runner-transaction-fixture";

const lib = join(repoRoot, "scripts/deploy-hov-router-lib.sh");
const hash = "a".repeat(64);
let root: string;
let repo: string;
const sha: Record<"base" | "docs" | "adapter" | "core", string> = {
	base: "",
	docs: "",
	adapter: "",
	core: "",
};

function git(...args: string[]): string {
	const r = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
	if (r.status !== 0) throw new Error(r.stderr);
	return r.stdout.trim();
}

function commit(path: string, body: string): string {
	mkdirSync(join(repo, path, ".."), { recursive: true });
	writeFileSync(join(repo, path), body);
	git("add", "-A");
	git("commit", "-q", "-m", path);
	return git("rev-parse", "HEAD");
}

function exe(full: string, suffix = ""): string {
	return `/home/u/.config/hov-router/hov-router-v8.4.0-${full.slice(0, 8)}-${hash}${suffix}`;
}

function verdict(running: string, target: string): string {
	const r = spawnSync(
		"bash",
		["-c", 'source "$1"; agy_adapter_follow_verdict "$2" "$3" "$4"', "t", lib, running, target, repo],
		{ encoding: "utf8" },
	);
	expect(r.status).toBe(0);
	return r.stdout.trim();
}

beforeAll(() => {
	root = mkdtempSync(join(tmpdir(), "hov-agy-follow-"));
	repo = join(root, "repo");
	mkdirSync(repo);
	git("init", "-q");
	git("config", "user.email", "t@example.invalid");
	git("config", "user.name", "t");
	sha.base = commit("packages/agy-adapter/src/adapter.ts", "export const a = 1;\n");
	sha.docs = commit("docs/readme.md", "docs only\n");
	sha.adapter = commit("packages/agy-adapter/src/adapter.ts", "export const a = 2;\n");
	sha.core = commit("packages/core/src/claude-code.ts", "export const c = 1;\n");
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("agy_adapter_follow_verdict", () => {
	test("an adapter that is not running needs nothing", () => {
		expect(verdict("", sha.core)).toBe("not-running");
	});

	test("an adapter already on the target build is current", () => {
		expect(verdict(exe(sha.core), sha.core)).toBe("current");
	});

	test("a deploy that changes neither adapter nor core leaves it running", () => {
		expect(verdict(exe(sha.base), sha.docs)).toBe(
			`unchanged ${sha.base.slice(0, 8)}`,
		);
	});

	test("a change to packages/agy-adapter restarts it", () => {
		expect(verdict(exe(sha.docs), sha.adapter)).toBe(
			`restart ${sha.docs.slice(0, 8)}`,
		);
	});

	test("a change to packages/core restarts it", () => {
		expect(verdict(exe(sha.adapter), sha.core)).toBe(
			`restart ${sha.adapter.slice(0, 8)}`,
		);
	});

	test("a pruned binary still names its build", () => {
		expect(verdict(exe(sha.base, " (deleted)"), sha.core)).toBe(
			`restart ${sha.base.slice(0, 8)}`,
		);
	});

	test("a binary that is not a deployed build is reported, not restarted", () => {
		expect(verdict("/usr/local/bin/hov-router", sha.core)).toStartWith(
			"unknown it runs /usr/local/bin/hov-router",
		);
	});

	test("a build missing from the repository is reported, not restarted", () => {
		expect(verdict(exe("0123456789abcdef"), sha.core)).toStartWith(
			"unknown its build 01234567 is not in",
		);
	});
});

describe("follow_agy_adapter", () => {
	function follow(mode: string, running: string, target: string) {
		const bin = join(root, `bin-${mode}-${target.slice(0, 6)}`);
		mkdirSync(bin, { recursive: true });
		const log = join(bin, "systemctl.log");
		writeFileSync(log, "");
		const fake = join(bin, "systemctl");
		writeFileSync(fake, `#!/bin/sh\necho "$*" >> "${log}"\n`);
		chmodSync(fake, 0o755);
		const r = spawnSync(
			"bash",
			[
				"-c",
				'source "$1"; RUNNING="$2"; agy_adapter_running_exe() { printf "%s\\n" "$RUNNING"; }; follow_agy_adapter "$5" "$3" "$4"',
				"t",
				lib,
				running,
				target,
				repo,
				mode,
			],
			{ encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } },
		);
		expect(r.status).toBe(0);
		return { out: r.stdout.trim(), calls: readFileSync(log, "utf8").trim() };
	}

	test("plan reports a restart without touching systemd", () => {
		const { out, calls } = follow("plan", exe(sha.docs), sha.adapter);
		expect(out).toBe(
			`agy adapter: restart (on ${sha.docs.slice(0, 8)}; its source changed since)`,
		);
		expect(calls).toBe("");
	});

	test("apply restarts without blocking when the source changed", () => {
		const { out, calls } = follow("apply", exe(sha.docs), sha.adapter);
		expect(out).toStartWith("agy adapter: restarting");
		expect(calls).toBe("--user restart --no-block hov-router-agy-adapter.service");
	});

	test("apply leaves an unchanged adapter alone", () => {
		const { out, calls } = follow("apply", exe(sha.base), sha.docs);
		expect(out).toBe(
			`agy adapter: stays on ${sha.base.slice(0, 8)} (its source is unchanged since)`,
		);
		expect(calls).toBe("");
	});
});
