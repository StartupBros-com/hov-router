import { expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import {
	mkdtempSync,
	mkdirSync,
	writeFileSync,
	readFileSync,
	existsSync,
	chmodSync,
	statSync,
	unlinkSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import * as transaction from "../hov-router-deployment-transaction.mjs";
import {
	repoRoot,
	startRunner,
	stopRunnerChecked,
} from "./runner-transaction-fixture";
const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
const source = readFileSync(
	join(repoRoot, "scripts/deploy-hov-router.sh"),
	"utf8",
);
const lib = join(repoRoot, "scripts/deploy-hov-router-lib.sh");
const modulePath = join(
	repoRoot,
	"scripts/hov-router-deployment-transaction.mjs",
);
const legacy = join(import.meta.dir, "fixtures/bootstrap-legacy-10e92df2");
// Frozen runner and transaction module are byte-for-byte git show 10e92df2:<path>.
for (const present of [true, false])
	test(`full bootstrap shell rollback restores ${present ? "valid receipt and legacy startup" : "receipt absence"}`, async () => {
		const root = mkdtempSync(join(tmpdir(), "bootstrap-shell-"));
		const layout = {
			scratch: join(root, "scratch"),
			state: join(root, "state"),
			tmp: join(root, "tmp"),
		};
		for (const p of Object.values(layout)) mkdirSync(p);
		const dir = join(layout.state, "handoff");
		mkdirSync(dir);
		const pin = join(layout.state, "pin"),
			backup = join(root, "pin.backup"),
			binary = join(layout.scratch, "fake-backend.mjs"),
			candidate = join(root, "D");
		writeFileSync(pin, "C");
		writeFileSync(backup, "C");
		writeFileSync(binary, "placeholder");
		writeFileSync(candidate, "D");
		// startRunner creates the controlled backend before entering the old runner.
		let runner = await startRunner(layout, {
			FIXTURE_RUNNER_SCRIPT: join(legacy, "run-hov-router.sh"),
		});
		await runner.waitForOutput("hov-router stack ready");
		await stopRunnerChecked(runner, layout);
		writeFileSync(candidate, readFileSync(binary));
		chmodSync(candidate, 0o755);
		const receipt = {
			version: 1,
			binary,
			binaryHash: transaction.fileHash(binary),
			sourceSha: "a".repeat(40),
			schemaDigest: "c".repeat(64),
			pinHash: transaction.fileHash(pin),
		};
		const receiptPath = join(dir, "bootstrap.json");
		if (present) {
			writeFileSync(receiptPath, JSON.stringify(receipt) + "\n");
			chmodSync(receiptPath, 0o640);
			writeFileSync(
				join(dir, "intent.json"),
				JSON.stringify({
					phase: "attached",
					previous: { pinPath: pin, oldPid: 99999999, oldStartTime: "1" },
					manifest: {
						previousPinHash: "1".repeat(64),
						candidatePinHash: "2".repeat(64),
					},
				}),
			);
		}
		const prior = present ? readFileSync(receiptPath) : null;
		const functions = source.slice(
			source.indexOf("poll_stack_health() {"),
			source.indexOf("trap 'rollback_on_failure"),
		);
		const preparation = source.slice(
			source.indexOf("elif ((!BACKEND_DEPLOYMENT)); then") +
				"elif ((!BACKEND_DEPLOYMENT)); then".length,
			source.indexOf('PIN_STAGED="${PIN}.new-'),
		);
		const script = [
			"set -Eeuo pipefail",
			`source ${quote(lib)}`,
			functions,
			`PIN=${quote(pin)}; PIN_BACKUP=${quote(backup)}; HANDOFF_DIR=${quote(dir)}; SOURCE_TRANSACTION=${quote(modulePath)}; DEST_BIN=${quote(candidate)}; HEAD_SHA=${"d".repeat(40)}; SCHEMA_DIGEST=${"c".repeat(64)}; PIN_RENDERED=${quote(candidate)}`,
			"PIN_STAGED=''; PIN_ROLLBACK_ARMED=0; SERVICE_RESTART_ATTEMPTED=1; BACKEND_DEPLOYMENT=0; WORKER_PREPARED=0; GUARD_STAGE_DIR=''; RUNNER_STAGE_DIR=''; BOOTSTRAP_ROOT=''; BOOTSTRAP_PARENT=''; BUILD_SOURCE_REGISTERED=0; BUILD_SNAPSHOT_PARENT=''; PROXY_HEALTH_JSON=''; PRIOR_PROXY_HEALTH_JSON=''; PRIOR_GUARD_HEALTH_JSON=''; ROLLBACK_HARD_FAILURE=70",
			`sudo() { "$@"; }; systemctl() { :; }; restart_with_deploy_stop_grace() { touch ${quote(join(root, "restart"))}; while [[ ! -f ${quote(join(root, "restarted"))} ]]; do sleep 0.02; done; }; poll_stack_health() { PROXY_HEALTH_JSON="$(cat ${quote(join(root, "proxy.json"))})"; GUARD_HEALTH_JSON="$(cat ${quote(join(root, "guard.json"))})"; }; verify_service_process_identity() { echo 1; }`,
			`PRIOR_PROXY_HEALTH_JSON="$(cat ${quote(join(root, "prior-proxy.json"))})"; PRIOR_GUARD_HEALTH_JSON="$(cat ${quote(join(root, "prior-guard.json"))})"`,
			"trap 'rollback_on_failure $?' EXIT",
			"if true; then",
			preparation,
			`replace_systemd_pin_if_snapshot_current "$PIN" "$PIN_BACKUP" "$PIN_RENDERED" "${pin}.new"`,
			`touch ${quote(join(root, "candidate"))}; while [[ ! -f ${quote(join(root, "verified"))} ]]; do sleep 0.02; done`,
			// Force the real exact-identity validator to reject the candidate response.
			`validate_deploy_health "$(cat ${quote(join(root, "candidate-proxy.json"))})" "$(cat ${quote(join(root, "candidate-guard.json"))})" '{"proxyGitSha":"wrong"}'`,
		].join("\n");
		runner = await startRunner(layout, {
			FIXTURE_RUNNER_SCRIPT: join(legacy, "run-hov-router.sh"),
		});
		await runner.waitForOutput("hov-router stack ready");
		writeFileSync(
			join(root, "prior-proxy.json"),
			JSON.stringify(
				await (
					await fetch(`http://127.0.0.1:${runner.guardPort}/health`)
				).json(),
			),
		);
		writeFileSync(
			join(root, "prior-guard.json"),
			JSON.stringify(
				await (
					await fetch(`http://127.0.0.1:${runner.guardPort}/_guard/health`)
				).json(),
			),
		);
		await stopRunnerChecked(runner, layout);
		const child = spawn("bash", ["-c", script], { env: process.env });
		let stderr = "";
		child.stderr.on("data", (c) => (stderr += c));
		child.stdout.resume();
		const exited = new Promise<number | null>((resolve) =>
			child.on("exit", resolve),
		);
		const waitFile = async (name: string) => {
			const deadline = Date.now() + 15000;
			while (!existsSync(join(root, name))) {
				if (child.exitCode !== null || Date.now() > deadline)
					throw Error(stderr);
				await Bun.sleep(20);
			}
		};
		try {
			await waitFile("candidate");
			// Candidate receipt references D; the controlled backend uses the same bytes
			// and runs through the actual frozen runner recovery, guard and HTTP health.
			runner = await startRunner(layout, {
				FIXTURE_RUNNER_SCRIPT: join(legacy, "run-hov-router.sh"),
				HOV_ROUTER_BIN: candidate,
				HOV_ROUTER_SOURCE_SHA: "d".repeat(40),
			});
			try {
				await runner.waitForOutput("hov-router stack ready");
				const candidateHealth = await (
					await fetch(`http://127.0.0.1:${runner.guardPort}/health`)
				).json();
				expect(candidateHealth.git_sha).toBe("d".repeat(40));
				writeFileSync(
					join(root, "candidate-proxy.json"),
					JSON.stringify(candidateHealth),
				);
				writeFileSync(
					join(root, "candidate-guard.json"),
					JSON.stringify(
						await (
							await fetch(`http://127.0.0.1:${runner.guardPort}/_guard/health`)
						).json(),
					),
				);
				writeFileSync(join(root, "verified"), "");
				// The service shim stops D only when the real rollback requests restart.
				await waitFile("restart");
				expect(readFileSync(pin, "utf8")).toBe("C");
			} finally {
				await stopRunnerChecked(runner, layout);
			}
			// Execute the old recovery/start path even on red, before byte assertions.
			runner = await startRunner(layout, {
				FIXTURE_RUNNER_SCRIPT: join(legacy, "run-hov-router.sh"),
			});
			try {
				await runner.waitForOutput("hov-router stack ready");
				const health = await (
					await fetch(`http://127.0.0.1:${runner.guardPort}/health`)
				).json();
				expect(health.git_sha).toBe("a".repeat(40));
				writeFileSync(join(root, "proxy.json"), JSON.stringify(health));
				writeFileSync(
					join(root, "guard.json"),
					JSON.stringify(
						await (
							await fetch(`http://127.0.0.1:${runner.guardPort}/_guard/health`)
						).json(),
					),
				);
				writeFileSync(join(root, "restarted"), "");
				expect({ status: await exited, stderr }).toEqual({
					status: 1,
					stderr: expect.stringContaining("Rollback identity verified"),
				});
			} finally {
				await stopRunnerChecked(runner, layout);
			}
			expect(existsSync(receiptPath)).toBe(present);
			if (present) {
				expect(readFileSync(receiptPath)).toEqual(prior);
				expect(statSync(receiptPath).mode & 0o777).toBe(0o640);
			}
		} finally {
			// A failed assertion must not leave the fixture shell waiting for a marker.
			if (child.exitCode === null && child.signalCode === null) {
				child.kill("SIGKILL");
				await exited;
			}
		}
	}, 30000);
for (const externalPin of [false, true]) {
	test(`pre-restart policy failure ${externalPin ? "preserves an external pin" : "restores the bootstrap pair"}`, () => {
		const dir = mkdtempSync(join(tmpdir(), "bootstrap-policy-"));
		const pin = join(dir, "pin"),
			backup = join(dir, "backup"),
			binary = join(dir, "binary"),
			snapshot = join(dir, "rollback.json");
		writeFileSync(pin, "C");
		writeFileSync(backup, "C");
		writeFileSync(binary, "D");
		const receiptPath = join(dir, "bootstrap.json");
		writeFileSync(receiptPath, "prior receipt\n");
		const prior = readFileSync(receiptPath);
		const candidate = {
			binary,
			binaryHash: transaction.fileHash(binary),
			sourceSha: "d".repeat(40),
			schemaDigest: "e".repeat(64),
			pinHash: transaction.fileHash(binary),
		};
		const digest = transaction.prepareBootstrapRollback(
			dir,
			candidate,
			pin,
			backup,
			snapshot,
		);
		transaction.prepareBootstrap(dir, candidate, { path: snapshot, digest });
		const prepared = readFileSync(receiptPath);
		writeFileSync(pin, externalPin ? "external" : "D");
		const begin = source.indexOf("PRE_RESTART_POLICY_STATUS=0");
		const policy = source.slice(
			begin,
			source.indexOf("CONFIGURED_GUARD_TOTAL_DEADLINE_MS=", begin),
		);
		const result = spawnSync(
			"bash",
			[
				"-c",
				[
					"set -Eeuo pipefail",
					`source ${quote(lib)}`,
					source.slice(
						source.indexOf("poll_stack_health() {"),
						source.indexOf("trap 'rollback_on_failure"),
					),
					`PIN=${quote(pin)}; PIN_BACKUP=${quote(backup)}; PIN_ROLLBACK_ARMED=1; BOOTSTRAP_ROLLBACK_SNAPSHOT=${quote(snapshot)}; BOOTSTRAP_ROLLBACK_DIGEST=${quote(digest)}; BOOTSTRAP_ROLLBACK_MODULE=${quote(modulePath)}`,
					'sudo() { "$@"; }; systemctl() { :; }; validate_effective_systemd_policy() { [[ "$(cat "$PIN")" == C ]]; }',
					policy,
				].join("\n"),
			],
			{ encoding: "utf8" },
		);
		expect({ status: result.status, stderr: result.stderr }).toEqual({
			status: externalPin ? 70 : 1,
			stderr: expect.any(String),
		});
		expect(readFileSync(pin, "utf8")).toBe(externalPin ? "external" : "C");
		expect(readFileSync(receiptPath)).toEqual(externalPin ? prepared : prior);
	});
}
for (const present of [true, false]) {
	test(`bootstrap rollback preserves prior receipt ${present ? "bytes and mode" : "absence"}`, () => {
		const dir = mkdtempSync(join(tmpdir(), "bootstrap-pair-"));
		const pin = join(dir, "pin"),
			backup = join(dir, "pin.backup"),
			binary = join(dir, "binary"),
			receipt = join(dir, "bootstrap.json");
		writeFileSync(pin, "C");
		writeFileSync(backup, "C");
		writeFileSync(binary, "D");
		if (present) {
			writeFileSync(receipt, '{ "prior": true }\n');
			chmodSync(receipt, 0o640);
		}
		const prior = present ? readFileSync(receipt) : null;
		const candidate = {
			binary,
			binaryHash: transaction.fileHash(binary),
			sourceSha: "d".repeat(40),
			schemaDigest: "e".repeat(64),
			pinHash: transaction.fileHash(binary),
		};
		const snapshot = join(dir, "rollback.json");
		const digest = transaction.prepareBootstrapRollback(
			dir,
			candidate,
			pin,
			backup,
			snapshot,
		);
		transaction.prepareBootstrap(dir, candidate, { path: snapshot, digest });
		writeFileSync(pin, "D");
		transaction.restoreBootstrapRollback(snapshot, digest);
		transaction.restoreBootstrapRollback(snapshot, digest);
		expect(readFileSync(pin, "utf8")).toBe("C");
		expect(existsSync(receipt)).toBe(present);
		if (present) {
			expect(readFileSync(receipt)).toEqual(prior);
			expect(statSync(receipt).mode & 0o777).toBe(0o640);
		}
	});
}
for (const boundary of ["snapshot", "receipt", "pin"])
	test(`bootstrap rollback recovers interruption after ${boundary}`, () => {
		const dir = mkdtempSync(join(tmpdir(), "bootstrap-interrupt-"));
		const pin = join(dir, "pin"),
			backup = join(dir, "backup"),
			binary = join(dir, "binary"),
			snapshot = join(dir, "rollback.json");
		writeFileSync(pin, "C");
		writeFileSync(backup, "C");
		writeFileSync(binary, "D");
		const candidate = {
			binary,
			binaryHash: transaction.fileHash(binary),
			sourceSha: "d".repeat(40),
			schemaDigest: "e".repeat(64),
			pinHash: transaction.fileHash(binary),
		};
		const digest = transaction.prepareBootstrapRollback(
			dir,
			candidate,
			pin,
			backup,
			snapshot,
		);
		if (boundary !== "snapshot")
			transaction.prepareBootstrap(dir, candidate, { path: snapshot, digest });
		if (boundary === "pin") writeFileSync(pin, "D");
		transaction.restoreBootstrapRollback(snapshot, digest);
		transaction.restoreBootstrapRollback(snapshot, digest);
		expect(readFileSync(pin, "utf8")).toBe("C");
		expect(existsSync(join(dir, "bootstrap.json"))).toBe(false);
	});
for (const changed of [
	"candidate source",
	"receipt directory",
	"pin",
	"receipt",
	"backup",
	"snapshot",
]) {
	test(`bootstrap preparation refuses changed ${changed} before writing`, () => {
		const dir = mkdtempSync(join(tmpdir(), "bootstrap-prepare-"));
		const pin = join(dir, "pin"),
			backup = join(dir, "backup"),
			binary = join(dir, "binary"),
			snapshot = join(dir, "rollback.json");
		writeFileSync(pin, "C");
		writeFileSync(backup, "C");
		writeFileSync(binary, "D");
		const receiptPath = join(dir, "bootstrap.json");
		writeFileSync(receiptPath, "prior receipt\n");
		const candidate = {
			binary,
			binaryHash: transaction.fileHash(binary),
			sourceSha: "d".repeat(40),
			schemaDigest: "e".repeat(64),
			pinHash: transaction.fileHash(binary),
		};
		const digest = transaction.prepareBootstrapRollback(
			dir,
			candidate,
			pin,
			backup,
			snapshot,
		);
		let destination = dir;
		if (changed === "candidate source") candidate.sourceSha = "f".repeat(40);
		else if (changed === "receipt directory") {
			destination = join(dir, "different");
			mkdirSync(destination);
		} else {
			writeFileSync(
				{ pin, receipt: receiptPath, backup, snapshot }[changed]!,
				"external",
			);
		}
		const before = readFileSync(receiptPath);
		expect(() =>
			transaction.prepareBootstrap(destination, candidate, {
				path: snapshot,
				digest,
			}),
		).toThrow();
		expect(readFileSync(receiptPath)).toEqual(before);
		if (destination !== dir)
			expect(existsSync(join(destination, "bootstrap.json"))).toBe(false);
	});
}
for (const changed of [
	"pin",
	"receipt",
	"backup",
	"snapshot",
	"missing snapshot",
	"valid snapshot tampering",
	"receipt metadata",
	"missing backup",
])
	test(`bootstrap rollback holds changed ${changed}`, () => {
		const dir = mkdtempSync(join(tmpdir(), "bootstrap-race-"));
		const pin = join(dir, "pin"),
			backup = join(dir, "backup"),
			binary = join(dir, "binary"),
			snapshot = join(dir, "rollback.json");
		writeFileSync(pin, "C");
		writeFileSync(backup, "C");
		writeFileSync(binary, "D");
		const candidate = {
			binary,
			binaryHash: transaction.fileHash(binary),
			sourceSha: "d".repeat(40),
			schemaDigest: "e".repeat(64),
			pinHash: transaction.fileHash(binary),
		};
		const digest = transaction.prepareBootstrapRollback(
			dir,
			candidate,
			pin,
			backup,
			snapshot,
		);
		transaction.prepareBootstrap(dir, candidate, { path: snapshot, digest });
		const target = {
			pin,
			receipt: join(dir, "bootstrap.json"),
			backup,
			snapshot,
			"missing snapshot": snapshot,
			"valid snapshot tampering": snapshot,
			"receipt metadata": join(dir, "bootstrap.json"),
			"missing backup": backup,
		}[changed]!;
		if (changed.startsWith("missing")) unlinkSync(target);
		else if (changed === "valid snapshot tampering") {
			const r = JSON.parse(readFileSync(target, "utf8"));
			r.priorReceipt = null;
			r.candidatePinHash = "f".repeat(64);
			writeFileSync(target, JSON.stringify(r));
		} else if (changed === "receipt metadata") chmodSync(target, 0o644);
		else writeFileSync(target, "external");
		const before = existsSync(target) ? readFileSync(target) : null;
		expect(() =>
			transaction.restoreBootstrapRollback(snapshot, digest),
		).toThrow();
		expect(existsSync(target) ? readFileSync(target) : null).toEqual(before);
	});
