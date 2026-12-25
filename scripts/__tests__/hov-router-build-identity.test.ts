import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repoRoot } from "./runner-transaction-fixture";

// A separate compile context supplies the health identity; deployment derives
// its expectation independently with the production expression.
for (const width of [7, 8, 9, 15])
	test(`fresh full/backend build identity respects Git abbreviation ${width}`, () => {
		const root = mkdtempSync(join(tmpdir(), "build-sha-"));
		mkdirSync(join(root, "apps/cli"), { recursive: true });
		const run = (cmd: string, args: string[], cwd = root) => {
			const r = spawnSync(cmd, args, { cwd, encoding: "utf8" });
			if (r.status !== 0) throw Error(r.stdout + r.stderr);
			return r.stdout.trim();
		};
		run("git", ["init", "-b", "fixture"]);
		run("git", ["config", "user.name", "Fixture"]);
		run("git", ["config", "user.email", "fixture@example.invalid"]);
		run("git", ["config", "core.abbrev", String(width)]);
		writeFileSync(
			join(root, "input.ts"),
			"process.stdout.write(__HOV_ROUTER_GIT_SHA__);",
		);
		run("git", ["add", "input.ts"]);
		run("git", ["commit", "-m", "chore: fixture"]);
		const build = JSON.parse(
			readFileSync(join(repoRoot, "apps/cli/package.json"), "utf8"),
		).scripts.build as string;
		const defineStart = build.indexOf("--define __HOV_ROUTER_GIT_SHA__=");
		const defineEnd = build.indexOf(
			"$(bun run --silent build-provenance.ts)",
			defineStart,
		);
		expect(defineStart).toBeGreaterThanOrEqual(0);
		expect(defineEnd).toBeGreaterThan(defineStart);
		// Execute the actual CLI recipe's define, not a duplicate Git assumption.
		run(
			"bash",
			[
				"-c",
				`bun build --compile "$1/input.ts" --outfile "$1/binary" ${build.slice(defineStart, defineEnd)}`,
				"fixture",
				root,
			],
			join(root, "apps/cli"),
		);
		const source = readFileSync(
			join(repoRoot, "scripts/deploy-hov-router.sh"),
			"utf8",
		);
		const expression = source
			.split("\n")
			.find((l) => l.startsWith("EXPECTED_BACKEND_BUILD_SHA="));
		expect(expression).toBeDefined();
		const builderStart = source.indexOf('EXPECTED_IDENTITY_JSON="$(');
		const builderEnd = source.indexOf(
			"\nif ! validate_deploy_health",
			builderStart,
		);
		expect(builderStart).toBeGreaterThanOrEqual(0);
		expect(builderEnd).toBeGreaterThan(builderStart);
		const expected = JSON.parse(
			run("bash", [
				"-c",
				[
					'BUILD_SOURCE_ROOT="$1"; BACKEND_SOURCE_SHA="$2";',
					'DEST_BIN="$1/binary"; RUNNER_SCRIPT="$DEST_BIN"; GUARD_SCRIPT="$DEST_BIN"; GUARD_POLICY="$DEST_BIN";',
					expression,
					source.slice(builderStart, builderEnd),
					'printf "%s" "$EXPECTED_IDENTITY_JSON"',
				].join("\n"),
				"fixture",
				root,
				run("git", ["rev-parse", "HEAD"]),
			]),
		).proxyGitSha;
		const observed = run(join(root, "binary"), []);
		expect(expected).toBe(observed);
		expect(observed.length).toBe(width);
		const lib = join(repoRoot, "scripts/deploy-hov-router-lib.sh");
		// Supply identical non-SHA fields to exercise the shared exact comparator.
		const limits = {
			maxRequestBodyBytes: 1024,
			maxBufferedRequestBodyBytes: 2048,
			maxRecoverySleepMs: 1,
			maxRecoveryWaits: 1,
		};
		const guard = {
			maxRequestBodyBytes: 1024,
			maxBufferedRequestBodyBytes: 2048,
			runtime: { limits },
		};
		const validate = (sha: string) =>
			spawnSync(
				"bash",
				[
					"-c",
					'source "$1"; validate_deploy_health "$2" "$4" "$3"',
					"fixture",
					lib,
					JSON.stringify({ git_sha: observed }),
					JSON.stringify({ proxyGitSha: sha, limits }),
					JSON.stringify(guard),
				],
				{ encoding: "utf8" },
			);
		expect(validate(expected).status).toBe(0);
		expect(validate(observed + "0").status).not.toBe(0);
		expect(validate(observed + "0").stderr).toContain("proxy git_sha");
	});
