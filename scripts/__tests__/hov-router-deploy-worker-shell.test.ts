import { expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
	WORKER_MODULES,
	fileHash,
} from "../hov-router-deployment-transaction.mjs";
import {
	repoRoot,
	startRunner,
	stopRunnerChecked,
} from "./runner-transaction-fixture";

const quote = (s) => "'" + s.replaceAll("'", "'\\''") + "'";
test.each([
	"forward",
	"rollback",
])("production deploy shell worker branch: %s", async (mode) => {
	const root = mkdtempSync(join(tmpdir(), "hov-shell-worker-"));
	const repo = join(root, "source"),
		bundle = join(root, "installed-A"),
		dest = join(root, "dest");
	for (const path of [
		join(repo, "scripts"),
		bundle,
		dest,
		join(repo, "packages/database/src"),
	])
		mkdirSync(path, { recursive: true });
	const git = (...args) => {
		const r = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
		if (r.status !== 0) throw Error(r.stderr);
		return r.stdout.trim();
	};
	const shell = (code) => {
		const r = spawnSync("bash", ["-c", code], {
			cwd: repo,
			encoding: "utf8",
			timeout: 20000,
		});
		if (r.status !== 0) throw Error(r.stdout + "\n" + r.stderr);
		return r.stdout.trim();
	};
	const names = [
		...new Set([
			...WORKER_MODULES,
			"hov-router-guard-owner.mjs",
			"hov-router-deployment-transaction.mjs",
			"run-hov-router.sh",
			"deploy-hov-router.sh",
			"deploy-hov-router-lib.sh",
		]),
	];
	for (const name of names) {
		copyFileSync(join(repoRoot, "scripts", name), join(repo, "scripts", name));
		copyFileSync(join(repoRoot, "scripts", name), join(bundle, name));
		chmodSync(
			join(bundle, name),
			name.endsWith(".sh") || name === "hov-router-guard.mjs" ? 0o555 : 0o444,
		);
	}
	// The deploy classifier runs only from the target source snapshot, never from the installed bundle.
	copyFileSync(
		join(repoRoot, "scripts", "hov-router-deploy-classifier.mjs"),
		join(repo, "scripts", "hov-router-deploy-classifier.mjs"),
	);
	writeFileSync(
		join(repo, "packages/database/src/migrations.ts"),
		"export const fixtureSchema = 1;\n",
	);
	git("init", "-b", "fixture");
	git("config", "user.name", "Fixture");
	git("config", "user.email", "fixture@example.invalid");
	git("add", "scripts", "packages");
	git("commit", "-m", "chore: installed source");
	const a = git("rev-parse", "HEAD");
	writeFileSync(
		join(repo, "scripts/hov-router-guard-worker.mjs"),
		readFileSync(join(repo, "scripts/hov-router-guard-worker.mjs"), "utf8") +
			"\n// candidate B implementation\n",
	);
	git("add", "scripts/hov-router-guard-worker.mjs");
	git("commit", "-m", "fix: worker B");
	const b = git("rev-parse", "HEAD");
	const layout = {
		scratch: join(root, "scratch"),
		state: join(root, "state"),
		tmp: join(root, "tmp"),
	};
	for (const path of Object.values(layout)) mkdirSync(path);
	const pin = join(layout.state, "pin"),
		lib = join(repo, "scripts/deploy-hov-router-lib.sh");
	const schema = shell(
		`source ${quote(lib)}; deploy_schema_digest ${quote(repo)}`,
	);
	writeFileSync(pin, "");
	const rendered = join(root, "initial-pin");
	shell(
		`source ${quote(lib)}; render_systemd_pin ${quote(pin)} ${quote(rendered)} ${quote(join(layout.scratch, "fake-backend"))} ${quote(join(bundle, "run-hov-router.sh"))} ${quote(join(bundle, "hov-router-guard.mjs"))} ${a} pool-exhaustion-finite-recovery-v1 ${quote(join(bundle, "hov-router-guard-policy.mjs"))} ${a} ${schema}`,
	);
	copyFileSync(rendered, pin);
	const extra = {
		FIXTURE_COMPILED_BACKEND: "1",
		FIXTURE_DEPLOY_HEALTH: "1",
		FIXTURE_RUNNER_SCRIPT: join(bundle, "run-hov-router.sh"),
		GUARD_SCRIPT: join(bundle, "hov-router-guard.mjs"),
		GUARD_SOURCE_ID: a,
		HOV_ROUTER_SOURCE_SHA: a,
		HOV_ROUTER_GIT_SHA: a,
		HOV_ROUTER_WORKER_SOURCE_SHA: a,
		HOV_ROUTER_SCHEMA_DIGEST: schema,
		HOV_ROUTER_GUARD_MANAGED_WORKERS: "1",
		GUARD_TOTAL_DEADLINE_MS: "600000",
		GUARD_RETRY_ATTEMPT_HEADROOM_MS: "30000",
		GUARD_MAX_RECOVERY_SLEEP_MS: "120000",
		GUARD_SHUTDOWN_GRACE_MS: "600000",
	};
	let runner;
	let failure: unknown;
	try {
		runner = await startRunner(layout, extra);
		await runner.waitForOutput("hov-router stack ready");
		const runtimePath = join(runner.handoff, "runtime.json");
		for (
			let i = 0;
			i < 500 &&
			(!existsSync(runtimePath) ||
				!existsSync(
					join(
						JSON.parse(readFileSync(runtimePath, "utf8")).controlDir,
						"deploy.sock",
					),
				));
			i++
		)
			await Bun.sleep(20);
		const before = JSON.parse(readFileSync(runtimePath, "utf8"));
		const priorProxy = await (
			await fetch(`http://127.0.0.1:${runner.guardPort}/health`)
		).json();
		const priorGuard = await (
			await fetch(`http://127.0.0.1:${runner.guardPort}/_guard/health`)
		).json();
		const retained = (proxy, guard = priorGuard) =>
			spawnSync(
				"bash",
				[
					"-c",
					'source "$1"; IFS= read -r proxy; IFS= read -r guard; retained_backend_build_identity "$2" "$3" "$proxy" "$guard"',
					"fixture",
					lib,
					join(repo, "scripts/hov-router-deployment-transaction.mjs"),
					runtimePath,
				],
				{
					encoding: "utf8",
					input: `${JSON.stringify(proxy)}\n${JSON.stringify(guard)}\n`,
				},
			);
		const retainedProof = retained(priorProxy);
		expect({
			status: retainedProof.status,
			stderr: retainedProof.stderr,
		}).toEqual({ status: 0, stderr: "" });
		expect(retainedProof.stdout).toBe(priorProxy.git_sha);
		expect(
			retained({ ...priorProxy, git_sha: b.slice(0, 12) }).status,
		).not.toBe(0);
		expect(
			retained(priorProxy, {
				...priorGuard,
				runtime: {
					...priorGuard.runtime,
					process: { ...priorGuard.runtime.process, upstreamPid: 1 },
				},
			}).status,
		).not.toBe(0);
		expect(
			retained(priorProxy, {
				...priorGuard,
				runtime: {
					...priorGuard.runtime,
					artifacts: {
						...priorGuard.runtime.artifacts,
						binary: {
							...priorGuard.runtime.artifacts.binary,
							sha256: "f".repeat(64),
						},
					},
				},
			}).status,
		).not.toBe(0);
		const originalPin = readFileSync(pin, "utf8"),
			backendHash = fileHash(before.binary);
		// Execute the production packaging, classification, pin CAS, receipt,
		// selection, health identity verification and release code unchanged.
		// Bootstrap, source gating and the product build are outside this rehearsal.
		// Packaging receives a source-consistent local git tree and a separately
		// compiled sentinel candidate; it must retain the installed backend.
		mkdirSync(join(repo, "apps/cli/dist"), { recursive: true });
		const candidateSource = join(root, "candidate.ts");
		writeFileSync(candidateSource, `console.log(${JSON.stringify(b)});`);
		const build = spawnSync(
			"bun",
			[
				"build",
				"--compile",
				candidateSource,
				"--outfile",
				join(repo, "apps/cli/dist/hov-router"),
			],
			{ encoding: "utf8" },
		);
		if (build.status !== 0) throw Error(build.stderr);
		const source = readFileSync(
			join(repo, "scripts/deploy-hov-router.sh"),
			"utf8",
		);
		const functions = source.slice(
			source.indexOf("poll_stack_health() {"),
			source.indexOf("trap 'rollback_on_failure"),
		);
		const setup = source.slice(
			source.indexOf('GUARDS_ROOT="'),
			source.indexOf('echo "==> Building hov-router'),
		);
		const body = source.slice(
			source.indexOf('BUILT_BIN="$BUILD_SOURCE_ROOT/apps/cli/dist/hov-router"'),
			source.indexOf("# 8) Prune old artifacts"),
		);
		const script = join(root, "rehearsal.sh");
		const host = `systemctl() { case "$*" in *MainPID*) echo ${runner.child.pid};; *KillMode*) echo mixed;; *TimeoutStopUSec*) echo 720s;; *RestartPreventExitStatus*) echo '143 78';; *RestartUSec*) echo 5s;; *StartLimitIntervalUSec*) echo 300s;; *StartLimitBurst*) echo 5;; *Restart*) echo on-failure;; *Environment*) sed -n 's/^Environment=//p' "$PIN" | tr '\\n' ' ';; daemon-reload) ${mode === "rollback" ? "return 1" : ":"};; *) return 1;; esac; }; sudo() { "$@"; }`;
		writeFileSync(
			script,
			[
				"set -Eeuo pipefail",
				`source ${quote(lib)}`,
				`REPO_ROOT=${quote(repo)}; BUILD_SOURCE_ROOT=${quote(repo)}; HEAD_SHA=${b}; SHORT=${b.slice(0, 12)}; VERSION=8.0.0; DEST=${quote(dest)}; PIN=${quote(pin)}; HANDOFF_DIR=${quote(runner.handoff)}`,
				`HEALTH_URL=http://127.0.0.1:${runner.guardPort}/health; GUARD_HEALTH_URL=http://127.0.0.1:${runner.guardPort}/_guard/health; HEALTH_WAIT_SECS=10; GUARD_POLICY_ID=pool-exhaustion-finite-recovery-v1`,
				"PIN_BACKUP=''; PIN_RENDERED=''; PIN_STAGED=''; PIN_ROLLBACK_ARMED=0; BOOTSTRAP_ROLLBACK_SNAPSHOT=''; BOOTSTRAP_ROLLBACK_DIGEST=''; SERVICE_RESTART_ATTEMPTED=0; BACKEND_DEPLOYMENT=0; WORKER_DEPLOYMENT=0; WORKER_PREPARED=0; GUARD_STAGE_DIR=''; RUNNER_STAGE_DIR=''; BOOTSTRAP_ROOT=''; BOOTSTRAP_PARENT=''; BUILD_SOURCE_REGISTERED=0; BUILD_SNAPSHOT_PARENT=''; PRIOR_PROXY_HEALTH_JSON=''; PRIOR_GUARD_HEALTH_JSON=''; ROLLBACK_HARD_FAILURE=70",
				host,
				functions,
				"trap 'rollback_on_failure $?' EXIT",
				setup,
				body,
				"trap - EXIT",
			].join("\n"),
		);
		writeFileSync(join(repo, ".bun-version"), shell("bun --version"));
		const child = spawn("bash", ["-x", script], {
			cwd: repo,
			env: {
				...process.env,
				HOME: join(layout.state, "home"),
				TMPDIR: layout.tmp,
			},
			stdio: ["ignore", "pipe", "pipe"],
		});
		let output = "";
		child.stdout.on("data", (c) => (output += c));
		child.stderr.on("data", (c) => (output += c));
		const status = await new Promise((resolve) => child.once("exit", resolve));
		if (mode === "forward")
			expect({ status, output: status === 0 ? "" : output }).toEqual({
				status: 0,
				output: "",
			});
		else {
			expect(status).not.toBe(0);
			expect(readFileSync(pin, "utf8")).toBe(originalPin);
		}
		const after = JSON.parse(readFileSync(runtimePath, "utf8"));
		for (const key of [
			"oldPid",
			"oldStartTime",
			"binary",
			"binaryHash",
			"backendSourceSha",
		])
			expect(after[key]).toBe(before[key]);
		expect(fileHash(before.binary)).toBe(backendHash);
		expect(after.managedWorkers.owner.runner).toEqual(
			before.managedWorkers.owner.runner,
		);
		expect(after.managedWorkers.owner.process).toEqual(
			before.managedWorkers.owner.process,
		);
		expect(after.managedWorkers.selected.sourceId).toBe(
			mode === "forward" ? b : a,
		);
		expect(
			(await (await fetch(`http://127.0.0.1:${runner.guardPort}/fresh`)).json())
				.status,
		).toBe("ok");
		if (mode === "forward") {
			expect(after.managedWorkers.selected.pid).not.toBe(
				before.managedWorkers.selected.pid,
			);
			expect(readFileSync(pin, "utf8")).toContain(`HOV_ROUTER_SOURCE_SHA=${a}`);
			await stopRunnerChecked(runner, layout);
			runner = await startRunner(layout, extra);
			await runner.waitForOutput("hov-router stack ready");
			const cold = await (
				await fetch(`http://127.0.0.1:${runner.guardPort}/_guard/health`)
			).json();
			expect(cold.managedWorkers.selected.sourceId).toBe(b);
		}
	} catch (error) {
		failure = error;
		throw error;
	} finally {
		try {
			if (runner) await stopRunnerChecked(runner, layout);
		} catch (cleanup) {
			throw new AggregateError(
				failure ? [failure, cleanup] : [cleanup],
				"runner cleanup failed",
			);
		}
		rmSync(root, { recursive: true, force: true });
	}
}, 60000);
