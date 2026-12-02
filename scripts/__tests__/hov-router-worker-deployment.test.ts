import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawn, spawnSync } from "node:child_process";
import {
	copyFileSync,
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	writeFileSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import {
	WORKER_MODULES,
	workerArtifact,
	fileHash,
	commitWorkerTransaction,
	durableWrite,
	prepareBootstrap,
} from "../hov-router-deployment-transaction.mjs";
import {
	startRunner,
	repoRoot,
	transactionModule,
	stopRunnerChecked,
} from "./runner-transaction-fixture";
import { resolveNodeExecutable } from "./node-runtime";

async function until(check) {
	const deadline = Date.now() + 10000;
	while (Date.now() < deadline) {
		try {
			const value = await check();
			if (value) return value;
		} catch {}
		await Bun.sleep(20);
	}
	throw new Error("worker deployment condition timed out");
}
test.each([
	"normal",
	"full-bootstrap-after-worker",
	"watchdog-prepared",
	"owner-before-receipt",
	"owner-after-receipt",
	"owner-after-select",
	"owner-after-pin",
	"owner-after-verify",
	"rollback",
	"rollback-after-A-exit",
	"backend-after-worker",
	"wrong-backend-nonce",
	"stale-worker-pid",
	"external-pin",
	"backend-while-A-streams",
	"backend-overlap-while-A-streams",
	"owner-before-readiness",
	"owner-after-release",
	"deployer-after-commit",
	"deployer-before-rollback",
])("real runner durable worker deployment: %s", async (mode) => {
	const root = mkdtempSync(join(tmpdir(), "hov-worker-runner-"));
	const bundle = join(root, "bundle");
	mkdirSync(bundle);
	for (const name of [
		...WORKER_MODULES,
		"hov-router-guard-owner.mjs",
		"hov-router-deployment-transaction.mjs",
	]) {
		copyFileSync(join(repoRoot, "scripts", name), join(bundle, name));
		chmodSync(
			join(bundle, name),
			name === "hov-router-guard.mjs" ? 0o555 : 0o444,
		);
	}
	const layout = {
		scratch: join(root, "scratch"),
		state: join(root, "state"),
		tmp: join(root, "tmp"),
	};
	mkdirSync(layout.scratch);
	mkdirSync(layout.state);
	mkdirSync(layout.tmp);
	const extra = {
		FIXTURE_COMPILED_BACKEND: "1",
		HOV_ROUTER_GUARD_MANAGED_WORKERS: "1",
		GUARD_SCRIPT: join(bundle, "hov-router-guard.mjs"),
		HOV_ROUTER_WORKER_SOURCE_SHA: "a".repeat(40),
		...(mode === "backend-overlap-while-A-streams"
			? { FIXTURE_QUIESCE_BACKEND: "1" }
			: {}),
	};
	let runner;
	let originalError;
	const node = resolveNodeExecutable();
	try {
		runner = await startRunner(layout, {
			...extra,
			...(mode === "watchdog-prepared"
				? {
						RUNNER_RSS_THRESHOLD_BYTES: "1",
						RUNNER_RSS_POLL_INTERVAL_MS: "100",
						RUNNER_RSS_MIN_UPTIME_MS: "2000",
						RUNNER_RSS_CONSECUTIVE_SAMPLES: "1",
						RUNNER_RSS_RECYCLE_COOLDOWN_MS: "0",
						RUNNER_RSS_MAX_RECYCLES: "1",
						RUNNER_RSS_RECYCLE_WINDOW_MS: "60000",
					}
				: {}),
		});
		await runner.waitForOutput("hov-router stack ready");
		const runtimePath = join(runner.handoff, "runtime.json");
		let runtime = await until(() =>
			JSON.parse(readFileSync(runtimePath, "utf8")),
		);
		await until(() => existsSync(join(runtime.controlDir, "deploy.sock")));
		const backend = runtime.oldPid;
		const owner = runtime.managedWorkers.owner;
		const pin = join(layout.state, "pin");
		const previousPin = readFileSync(pin, "utf8");
		const artifact = workerArtifact(
			join(bundle, "hov-router-guard-worker.mjs"),
			"b".repeat(40),
		);
		const candidatePin = `Environment=HOV_ROUTER_WORKER_PATH=${artifact.path}\nEnvironment=HOV_ROUTER_WORKER_SOURCE_SHA=${artifact.sourceSha}\n`;
		const manifest = {
			kind: "worker",
			transactionId: randomUUID(),
			candidateNonce: "b".repeat(32),
			previousPinHash: runtime.pinHash,
			candidatePinHash: createHash("sha256").update(candidatePin).digest("hex"),
			worker: artifact,
			owner: owner.process,
			binding: owner.binding,
			protocol: owner.protocol,
			configHash: owner.configHash,
		};
		const commandPath = join(root, "command.json");
		const held =
			mode.includes("while-A-streams") || mode === "owner-after-release"
				? await fetch(`http://127.0.0.1:${runner.guardPort}/held`)
				: null;
		const heldReader = held?.body?.getReader();
		const runnerPid = runner.child.pid;
		if (heldReader)
			expect(new TextDecoder().decode((await heldReader.read()).value)).toBe(
				"first\n",
			);
		const command = (value) => {
			writeFileSync(commandPath, JSON.stringify(value));
			const result = spawnSync(
				node,
				[transactionModule, "client", runner.handoff, commandPath],
				{ encoding: "utf8", timeout: 10000 },
			);
			if (result.status !== 0)
				throw new Error(
					`${result.stdout}\n${result.stderr}\n${runner.output()}`,
				);
			return JSON.parse(result.stdout);
		};
		if (mode === "wrong-backend-nonce") {
			expect(() =>
				command({
					command: "worker-prepare",
					manifest: {
						...manifest,
						binding: { ...manifest.binding, nonce: "f".repeat(32) },
					},
				}),
			).toThrow();
			expect(JSON.parse(readFileSync(runtimePath, "utf8")).oldPid).toBe(
				backend,
			);
			return;
		}
		if (mode === "owner-before-readiness") {
			// Delay the actual candidate executable before its boot/ready reply.
			const wrapper = join(layout.scratch, "node-wrapper.sh");
			writeFileSync(
				wrapper,
				readFileSync(wrapper, "utf8").replace(
					"#!/usr/bin/env bash",
					`#!/usr/bin/env bash\nif [[ "$1" == *hov-router-guard-worker.mjs ]]; then : >"$CAPTURE_DIR/candidate-started"; sleep 30; fi`,
				),
			);
			writeFileSync(
				commandPath,
				JSON.stringify({ command: "worker-prepare", manifest }),
			);
			const client = spawn(
				node,
				[transactionModule, "client", runner.handoff, commandPath],
				{ stdio: "ignore" },
			);
			const clientExit = new Promise((resolve) => client.once("exit", resolve));
			await until(() => existsSync(join(runner.capture, "candidate-started")));
			expect(
				JSON.parse(readFileSync(join(runner.handoff, "intent.json"), "utf8"))
					.phase,
			).toBe("prepared");
			expect(existsSync(join(runner.handoff, "commit.json"))).toBe(false);
			const before = await (
				await fetch(`http://127.0.0.1:${runner.guardPort}/_guard/health`)
			).json();
			expect(before.managedWorkers.selected.sourceId).toBe("a".repeat(40));
			const family = runner.ownedProcesses().filter((pid) => pid !== runnerPid);
			process.kill(owner.process.pid, "SIGKILL");
			await clientExit;
			// Remove only the injected startup delay before reconciled cold start.
			writeFileSync(
				wrapper,
				readFileSync(wrapper, "utf8").replace(
					/if \[\[ "\$1" == \*hov-router-guard-worker\.mjs \]\]; then[^\n]*\n/,
					"",
				),
			);
			await runner.waitForOutput("hov-router stack ready", { times: 2 });
			expect(runner.count("starting hov-router upstream")).toBe(2);
			for (const pid of family)
				expect(runner.ownedProcesses()).not.toContain(pid);
			expect(fileHash(pin)).toBe(manifest.previousPinHash);
			await stopRunnerChecked(runner, layout);
			expect(JSON.parse(runner.recover().stdout).action).toBe("start_previous");
			return;
		}
		const prepared = command({ command: "worker-prepare", manifest });
		expect(prepared.ok).toBe(true);
		if (mode === "watchdog-prepared") {
			await runner.waitForOutput("hov-router stack ready", { times: 2 });
			expect(
				JSON.parse(readFileSync(join(runner.handoff, "intent.json"), "utf8"))
					.phase,
			).toBe("rolled_back");
			const recycled = await (
				await fetch(`http://127.0.0.1:${runner.guardPort}/_guard/health`)
			).json();
			expect(recycled.managedWorkers.owner.pid).toBe(owner.process.pid);
			expect(recycled.runtime.process.upstreamPid).not.toBe(backend);
			expect(recycled.managedWorkers.selected.sourceId).toBe("a".repeat(40));
			return;
		}
		if (mode === "owner-before-receipt") {
			process.kill(owner.process.pid, "SIGKILL");
			await until(
				() => runner.count("hov-router stack ready") >= 2 || runner.exited(),
			);
			await runner.stop();
			expect(runner.recover().status).toBe(0);
			expect(JSON.parse(runner.recover().stdout).action).toBe("start_previous");
			return;
		}
		writeFileSync(pin, candidatePin);
		if (mode === "owner-after-pin") {
			process.kill(owner.process.pid, "SIGKILL");
			await until(
				() =>
					runner.exited() ||
					runner
						.output()
						.includes("cold startup held by transaction reconciliation"),
			);
			expect(runner.count("hov-router stack ready")).toBe(1);
			expect(runner.recover().status).not.toBe(0);
			return;
		}
		if (mode !== "deployer-after-commit" && mode !== "deployer-before-rollback")
			commitWorkerTransaction(runner.handoff, manifest.transactionId);
		if (
			mode === "deployer-after-commit" ||
			mode === "deployer-before-rollback"
		) {
			// A real deployer process dies after the durable write, leaving the
			// runner/owner untouched. Reconciliation must use the exact receipt.
			const deployer = spawn(
				node,
				[
					"--input-type=module",
					"-e",
					`import {commitWorkerTransaction} from ${JSON.stringify(transactionModule)}; import {writeFileSync} from "node:fs"; commitWorkerTransaction(${JSON.stringify(runner.handoff)},${JSON.stringify(manifest.transactionId)}); ${mode === "deployer-before-rollback" ? `writeFileSync(${JSON.stringify(pin)},${JSON.stringify(previousPin)});` : ""} process.stdout.write("boundary reached"); setInterval(()=>{},1000);`,
				],
				{ stdio: ["ignore", "pipe", "inherit"] },
			);
			await new Promise<void>((resolve, reject) => {
				deployer.stdout.once("data", () => resolve());
				deployer.once("error", reject);
			});
			const gone = new Promise((resolve) => deployer.once("exit", resolve));
			deployer.kill("SIGKILL");
			await gone;
			expect(runner.exited()).toBe(null);
			expect(runner.child.pid).toBe(runnerPid);
			expect(JSON.parse(runner.recover().stdout)).toEqual({
				action: "hold",
				reason: "unreaped_or_ambiguous_owner",
			});
			if (mode === "deployer-before-rollback") {
				expect(fileHash(pin)).toBe(manifest.previousPinHash);
				expect(runner.recover().status).not.toBe(0);
				expect(() =>
					command({ command: "worker-select", id: prepared.id }),
				).toThrow();
				const unchanged = await (
					await fetch(`http://127.0.0.1:${runner.guardPort}/_guard/health`)
				).json();
				expect(unchanged.managedWorkers.owner.pid).toBe(owner.process.pid);
				expect(unchanged.managedWorkers.selected.sourceId).toBe("a".repeat(40));
				expect(unchanged.runtime.process.upstreamPid).toBe(backend);
				return;
			}
		}
		if (mode === "stale-worker-pid" || mode === "external-pin") {
			if (mode === "stale-worker-pid") {
				process.kill(prepared.identity.pid, "SIGKILL");
				await until(() => !existsSync(`/proc/${prepared.identity.pid}`));
			} else writeFileSync(pin, "external-pin");
			expect(() =>
				command({ command: "worker-select", id: prepared.id }),
			).toThrow();
			const unchanged = await (
				await fetch(`http://127.0.0.1:${runner.guardPort}/_guard/health`)
			).json();
			expect(unchanged.managedWorkers.selected.sourceId).toBe("a".repeat(40));
			expect(unchanged.runtime.process.upstreamPid).toBe(backend);
			return;
		}
		if (mode !== "owner-after-receipt")
			expect(command({ command: "worker-select", id: prepared.id }).ok).toBe(
				true,
			);
		if (mode === "owner-after-receipt" || mode === "owner-after-select") {
			process.kill(owner.process.pid, "SIGKILL");
			await until(
				() => runner.count("hov-router stack ready") >= 2 || runner.exited(),
			);
			if (runner.exited()) throw new Error(runner.output());
			const replacement = await (
				await fetch(`http://127.0.0.1:${runner.guardPort}/_guard/health`)
			).json();
			expect(replacement.managedWorkers.owner.pid).not.toBe(owner.process.pid);
			expect(replacement.runtime.process.upstreamPid).not.toBe(backend);
			expect(replacement.managedWorkers.selected.sourceId).toBe("b".repeat(40));
			return;
		}
		expect(command({ command: "worker-verify", id: prepared.id }).ok).toBe(
			true,
		);
		if (mode === "owner-after-verify") {
			process.kill(owner.process.pid, "SIGKILL");
			await until(
				() => runner.count("hov-router stack ready") >= 2 || runner.exited(),
			);
			if (runner.exited()) throw new Error(runner.output());
			const recovered = await (
				await fetch(`http://127.0.0.1:${runner.guardPort}/_guard/health`)
			).json();
			expect(recovered.managedWorkers.selected.sourceId).toBe("b".repeat(40));
			expect(recovered.runtime.process.upstreamPid).not.toBe(backend);
			return;
		}
		runtime = JSON.parse(readFileSync(runtimePath, "utf8"));
		if (mode === "rollback" || mode === "rollback-after-A-exit") {
			const old = runtime.managedWorkers.retiring;
			if (mode === "rollback-after-A-exit") {
				process.kill(old.pid, "SIGKILL");
				await until(() => !existsSync(`/proc/${old.pid}`));
			}
			writeFileSync(pin, previousPin);
			if (mode === "rollback-after-A-exit") {
				expect(() =>
					command({ command: "worker-rollback", id: old.id }),
				).toThrow();
				expect(
					JSON.parse(readFileSync(join(runner.handoff, "intent.json"), "utf8"))
						.phase,
				).toBe("worker_verified");
			} else {
				expect(command({ command: "worker-rollback", id: old.id }).ok).toBe(
					true,
				);
				const restored = await (
					await fetch(`http://127.0.0.1:${runner.guardPort}/_guard/health`)
				).json();
				expect(restored.managedWorkers.selected.pid).toBe(old.pid);
				expect(restored.managedWorkers.selected.sourceId).toBe("a".repeat(40));
			}
			return;
		}
		expect(
			command({
				command: "worker-release",
				id: runtime.managedWorkers.retiring.id,
			}).ok,
		).toBe(true);
		expect(JSON.parse(readFileSync(runtimePath, "utf8")).oldPid).toBe(backend);
		const health = await (
			await fetch(`http://127.0.0.1:${runner.guardPort}/_guard/health`)
		).json();
		expect(health.managedWorkers.selected.sourceId).toBe("b".repeat(40));
		if (mode === "owner-after-release") {
			const oldWorker = runtime.managedWorkers.retiring.pid;
			expect(health.managedWorkers.retiring.pid).toBe(oldWorker);
			const interrupted = heldReader.read().then(
				(result) => (result.done ? "cut" : "data"),
				() => "cut",
			);
			const family = runner.ownedProcesses().filter((pid) => pid !== runnerPid);
			process.kill(owner.process.pid, "SIGKILL");
			expect(await interrupted).toBe("cut");
			await runner.waitForOutput("hov-router stack ready", { times: 2 });
			for (const pid of family)
				expect(runner.ownedProcesses()).not.toContain(pid);
			expect(fileHash(pin)).toBe(manifest.candidatePinHash);
			const recovered = await (
				await fetch(`http://127.0.0.1:${runner.guardPort}/_guard/health`)
			).json();
			expect(recovered.managedWorkers.selected.sourceId).toBe("b".repeat(40));
			expect(recovered.runtime.process.upstreamPid).not.toBe(backend);
			await stopRunnerChecked(runner, layout);
			expect(JSON.parse(runner.recover().stdout).action).toBe(
				"start_candidate",
			);
			return;
		}
		if (mode === "backend-after-worker" || mode.includes("while-A-streams")) {
			if (heldReader) {
				expect(() =>
					command({
						command: "worker-prepare",
						manifest: {
							...manifest,
							transactionId: randomUUID(),
							previousPinHash: fileHash(pin),
						},
					}),
				).toThrow();
				const during = await (
					await fetch(`http://127.0.0.1:${runner.guardPort}/_guard/health`)
				).json();
				expect(during.managedWorkers.retiring.pid).toBe(
					runtime.managedWorkers.retiring.pid,
				);
				expect(during.managedWorkers.selected.sourceId).toBe("b".repeat(40));
				expect(
					(
						await (
							await fetch(
								`http://127.0.0.1:${runner.guardPort}/fresh-before-backend`,
							)
						).json()
					).status,
				).toBe("ok");
			}
			chmodSync(runtime.binary, 0o555);
			command({ command: "worker-status" });
			runtime = JSON.parse(readFileSync(runtimePath, "utf8"));
			const backendPin = candidatePin + "# backend commit\n";
			const backendManifest = {
				transactionId: randomUUID(),
				expectedGeneration: runtime.generation,
				oldPid: runtime.oldPid,
				oldStartTime: runtime.oldStartTime,
				previousPinHash: runtime.pinHash,
				candidatePinHash: createHash("sha256").update(backendPin).digest("hex"),
				candidateBinary: runtime.binary,
				candidateHash: runtime.binaryHash,
				candidateSourceSha: "a".repeat(40),
				candidateNonce: "c".repeat(32),
				schemaDigest: runtime.schemaDigest,
				ingress: runtime.ingress,
			};
			command({ command: "prepare", manifest: backendManifest });
			if (heldReader && mode !== "backend-overlap-while-A-streams") {
				await runner.waitForOutput("guard_recycle_begin");
				expect(
					JSON.parse(readFileSync(join(runner.handoff, "intent.json"), "utf8"))
						.phase,
				).toBe("draining");
				expect(runner.count("starting hov-router upstream")).toBe(1);
				writeFileSync(join(runner.capture, "release-stream"), "release");
				expect(new TextDecoder().decode((await heldReader.read()).value)).toBe(
					"last\n",
				);
				expect((await heldReader.read()).done).toBe(true);
			}
			await until(
				() =>
					JSON.parse(readFileSync(join(runner.handoff, "intent.json"), "utf8"))
						.phase === "candidate_verified",
			).catch((error) => {
				throw new Error(
					`${error.message}\n${runner.output()}\n${readFileSync(join(runner.handoff, "intent.json"), "utf8")}`,
				);
			});
			writeFileSync(pin, backendPin);
			durableWrite(join(runner.handoff, "commit.json"), {
				transactionId: backendManifest.transactionId,
				pinHash: backendManifest.candidatePinHash,
			});
			await runner.waitForOutput("hov-router stack ready", { times: 2 });
			const replaced = await (
				await fetch(`http://127.0.0.1:${runner.guardPort}/_guard/health`)
			).json();
			expect(replaced.managedWorkers.owner.pid).toBe(owner.process.pid);
			expect(replaced.managedWorkers.selected.sourceId).toBe("b".repeat(40));
			if (mode === "backend-overlap-while-A-streams") {
				expect(runner.child.pid).toBe(runnerPid);
				expect(replaced.runtime.process.upstreamPid).not.toBe(backend);
				expect(replaced.managedWorkers.retiring.pid).toBe(
					runtime.managedWorkers.retiring.pid,
				);
				expect(existsSync(join(runner.capture, "release-stream"))).toBe(false);
				const fresh = await (
					await fetch(
						`http://127.0.0.1:${runner.guardPort}/fresh-after-backend`,
					)
				).json();
				expect(fresh.generation).toBe(backendManifest.expectedGeneration + 1);
				expect(fresh.pid).toBe(replaced.runtime.process.upstreamPid);
				const inspection = new Database(join(runner.capture, "fixture.db"), {
					readonly: true,
				});
				try {
					expect(
						inspection
							.query("SELECT generation FROM calls WHERE path='/held'")
							.all(),
					).toEqual([{ generation: backendManifest.expectedGeneration }]);
					expect(
						inspection
							.query(
								"SELECT generation FROM calls WHERE path='/fresh-after-backend'",
							)
							.all(),
					).toEqual([{ generation: backendManifest.expectedGeneration + 1 }]);
				} finally {
					inspection.close();
				}
				expect(existsSync(`/proc/${backend}`)).toBe(true);
				expect(() =>
					command({
						command: "worker-prepare",
						manifest: {
							...manifest,
							transactionId: randomUUID(),
							previousPinHash: fileHash(pin),
						},
					}),
				).toThrow();
				writeFileSync(join(runner.capture, "release-stream"), "release");
				expect(new TextDecoder().decode((await heldReader.read()).value)).toBe(
					"last\n",
				);
				expect((await heldReader.read()).done).toBe(true);
				await until(() => !existsSync(`/proc/${backend}`));
				await until(
					() => !existsSync(`/proc/${runtime.managedWorkers.retiring.pid}`),
				);
			}
		}
		await runner.stop();
		expect(runner.recover().status).toBe(0);
		if (mode === "full-bootstrap-after-worker") {
			const oldRuntime = JSON.parse(readFileSync(runtimePath, "utf8"));
			const nextBinary = join(root, "next-backend");
			copyFileSync(oldRuntime.binary, nextBinary);
			chmodSync(nextBinary, 0o555);
			writeFileSync(pin, "full-bootstrap-pin");
			prepareBootstrap(runner.handoff, {
				binary: nextBinary,
				binaryHash: fileHash(nextBinary),
				sourceSha: "d".repeat(40),
				schemaDigest: oldRuntime.schemaDigest,
				pinHash: fileHash(pin),
			});
			runner = await startRunner(layout, {
				...extra,
				HOV_ROUTER_BIN: nextBinary,
				HOV_ROUTER_SOURCE_SHA: "d".repeat(40),
				HOV_ROUTER_GIT_SHA: "d".repeat(40),
			});
			await runner.waitForOutput("hov-router stack ready");
			const fresh = await (
				await fetch(`http://127.0.0.1:${runner.guardPort}/_guard/health`)
			).json();
			expect(fresh.runtime.process.upstreamPid).not.toBe(backend);
			expect(fresh.managedWorkers.owner.pid).not.toBe(owner.process.pid);
			expect(fresh.backendSourceSha).toBe("d".repeat(40));
			return;
		}
		runner = await startRunner(layout, extra);
		await runner.waitForOutput("hov-router stack ready");
		const cold = await (
			await fetch(`http://127.0.0.1:${runner.guardPort}/_guard/health`)
		).json();
		expect(cold.managedWorkers.selected.sourceId).toBe("b".repeat(40));
	} catch (error) {
		originalError = error;
		throw error;
	} finally {
		if (runner) {
			try {
				await stopRunnerChecked(runner, layout);
			} catch (cleanup) {
				throw originalError
					? new AggregateError(
							[originalError, cleanup],
							"worker test and cleanup failed",
						)
					: cleanup;
			}
		}
		rmSync(root, { recursive: true, force: true });
	}
}, 40000);
