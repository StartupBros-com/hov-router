import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	copyFileSync,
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
	classifyInstalledDeployment,
} from "../hov-router-deployment-transaction.mjs";
import {
	repoRoot,
	startRunner,
	transactionModule,
	stopRunnerChecked,
} from "./runner-transaction-fixture";
import { resolveNodeExecutable } from "./node-runtime";

test("installed classifier uses source-consistent artifacts and refreshes a restarted worker", async () => {
	const root = mkdtempSync(join(tmpdir(), "hov-installed-classifier-"));
	const repo = join(root, "source"),
		bundle = join(root, "bundle");
	mkdirSync(join(repo, "scripts"), { recursive: true });
	mkdirSync(bundle);
	const git = (...args) => {
		const result = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
		if (result.status !== 0) throw new Error(result.stderr);
		return result.stdout.trim();
	};
	const modules = [
		...new Set([
			...WORKER_MODULES,
			"hov-router-guard-owner.mjs",
			"hov-router-deployment-transaction.mjs",
			"run-hov-router.sh",
			"deploy-hov-router.sh",
		]),
	];
	for (const name of modules) {
		copyFileSync(join(repoRoot, "scripts", name), join(repo, "scripts", name));
		copyFileSync(join(repoRoot, "scripts", name), join(bundle, name));
		chmodSync(
			join(bundle, name),
			name === "run-hov-router.sh" || name === "hov-router-guard.mjs"
				? 0o555
				: 0o444,
		);
	}
	git("init", "-b", "fixture");
	git("config", "user.name", "Fixture");
	git("config", "user.email", "fixture@example.invalid");
	git("add", "scripts");
	git("commit", "-m", "chore: fixture source");
	const source = git("rev-parse", "HEAD");
	const layout = {
		scratch: join(root, "scratch"),
		state: join(root, "state"),
		tmp: join(root, "tmp"),
	};
	for (const path of Object.values(layout)) mkdirSync(path);
	let runner;
	let failure: unknown;
	try {
		runner = await startRunner(layout, {
			FIXTURE_COMPILED_BACKEND: "1",
			FIXTURE_RUNNER_SCRIPT: join(bundle, "run-hov-router.sh"),
			GUARD_SCRIPT: join(bundle, "hov-router-guard.mjs"),
			GUARD_SOURCE_ID: source,
			HOV_ROUTER_SOURCE_SHA: source,
			HOV_ROUTER_GIT_SHA: source,
			HOV_ROUTER_WORKER_SOURCE_SHA: source,
			HOV_ROUTER_GUARD_MANAGED_WORKERS: "1",
		});
		await runner.waitForOutput("hov-router stack ready");
		const runtimePath = join(runner.handoff, "runtime.json");
		const wait = async (check) => {
			for (let i = 0; i < 500; i++) {
				try {
					if (await check()) return;
				} catch {}
				await Bun.sleep(20);
			}
			throw new Error(runner.output());
		};
		await wait(
			() => JSON.parse(readFileSync(runtimePath, "utf8")).managedWorkers,
		);
		const runtime = JSON.parse(readFileSync(runtimePath, "utf8"));
		const classify = (target = source) =>
			classifyInstalledDeployment(
				runtimePath,
				repo,
				target,
				runtime.schemaDigest,
			);
		expect(classify().kind).toBe("none");
		// `status` is the deploy's own answer where it differs from this one.
		for (const [path, kind, status] of [
			["scripts/hov-router-guard-owner.mjs", "full"],
			["scripts/run-hov-router.sh", "full"],
			["scripts/hov-router-guard-config.mjs", "full"],
			["scripts/hov-router-guard-runtime.mjs", "full"],
			["scripts/hov-router-managed-timing.mjs", "full"],
			["scripts/hov-router-guard-identity.mjs", "full"],
			["scripts/hov-router-guard-lifecycle.mjs", "full"],
			["scripts/hov-router-guard-admission.mjs", "full"],
			["scripts/hov-router-guard-worker.mjs", "worker"],
			["scripts/hov-router-guard-policy.mjs", "worker"],
			["apps/cli/src/main.ts", "backend"],
			["packages/core/src/version.ts", "backend"],
			["bun.lock", "backend"],
			["package.json", "backend"],
			[".bun-version", "backend"],
			["unknown-build-input", "full", 0],
			["Dockerfile", "full", 0],
			["CONCEPTS.md", "full", 4],
			["scripts/deploy-hov-router.sh", "full", 1],
		]) {
			git("checkout", "--detach", source);
			mkdirSync(join(repo, path, ".."), { recursive: true });
			writeFileSync(
				join(repo, path),
				(path.startsWith("scripts/")
					? readFileSync(join(repo, path), "utf8")
					: "") + "\n// changed fixture input\n",
			);
			git("add", path);
			git("commit", "-m", "chore: input change");
			expect({ path, kind: classify(git("rev-parse", "HEAD")).kind }).toEqual({
				path,
				kind,
			});
			// The command the deploy and --check run, against this live ingress.
			const decision = spawnSync(
				resolveNodeExecutable(),
				[
					join(repoRoot, "scripts/hov-router-deploy-classify.mjs"),
					runtimePath,
					repo,
					git("rev-parse", "HEAD"),
					runtime.schemaDigest,
					`http://127.0.0.1:${runner.guardPort}/_guard/health`,
				],
				{ encoding: "utf8", timeout: 10000 },
			);
			expect({
				path,
				status: decision.status,
				stderr: decision.stderr,
			}).toEqual({
				path,
				status: status ?? { backend: 0, full: 1, worker: 3 }[kind],
				stderr: "",
			});
		}
		git("checkout", "--detach", source);
		writeFileSync(
			join(repo, "scripts/hov-router-guard-worker.mjs"),
			readFileSync(join(repo, "scripts/hov-router-guard-worker.mjs"), "utf8") +
				"\n// compatible candidate\n",
		);
		git("add", "scripts/hov-router-guard-worker.mjs");
		git("commit", "-m", "fix: worker candidate");
		const workerTarget = git("rev-parse", "HEAD");
		expect(mutateProtocol("incompatible")).toBe("full");
		function mutateProtocol(protocol) {
			const r = structuredClone(runtime);
			r.managedWorkers.owner.protocol = protocol;
			writeFileSync(runtimePath, JSON.stringify(r));
			const kind = classify(workerTarget).kind;
			writeFileSync(runtimePath, JSON.stringify(runtime));
			return kind;
		}
		git("checkout", "--detach", source);
		const mutate = (change) => {
			writeFileSync(
				runtimePath,
				JSON.stringify(change(structuredClone(runtime))),
			);
			const result = classify();
			writeFileSync(runtimePath, JSON.stringify(runtime));
			return result;
		};
		expect(mutate((r) => ({ ...r, schemaDigest: "0".repeat(64) })).kind).toBe(
			"full",
		);
		expect(
			mutate((r) => {
				r.managedWorkers.owner.protocol = "incompatible";
				return r;
			}).kind,
		).toBe("none");
		for (const change of [
			(r) => {
				r.oldStartTime = "0";
				return r;
			},
			(r) => {
				r.managedWorkers.owner.sourceId = "missing";
				return r;
			},
			(r) => {
				r.managedWorkers.selected.process.startTime = "0";
				return r;
			},
		])
			expect(mutate(change).kind).toBe("hold");
		const selected = runtime.managedWorkers.selected.pid;
		process.kill(selected, "SIGKILL");
		await wait(async () => {
			const h = await (
				await fetch(`http://127.0.0.1:${runner.guardPort}/_guard/health`, {
					signal: AbortSignal.timeout(1000),
				})
			).json();
			return (
				h.managedWorkers.selected?.pid &&
				h.managedWorkers.selected.pid !== selected
			);
		});
		// No worker-status repair: invoke the same CLI path --check uses.
		const result = spawnSync(
			resolveNodeExecutable(),
			[
				transactionModule,
				"classify",
				runtimePath,
				repo,
				source,
				runtime.schemaDigest,
				`http://127.0.0.1:${runner.guardPort}/_guard/health`,
			],
			{ encoding: "utf8", timeout: 10000 },
		);
		expect({ status: result.status, stderr: result.stderr }).toEqual({
			status: 4,
			stderr: "",
		});
		// --check is read-only. The privileged status command still refreshes
		// the durable record for the deployment listener's existing consumers.
		expect(
			JSON.parse(readFileSync(runtimePath, "utf8")).managedWorkers.selected.pid,
		).toBe(selected);
		const commandPath = join(root, "status.json");
		writeFileSync(commandPath, JSON.stringify({ command: "worker-status" }));
		const refreshed = spawnSync(
			resolveNodeExecutable(),
			[transactionModule, "client", runner.handoff, commandPath],
			{ encoding: "utf8", timeout: 10000 },
		);
		expect({ status: refreshed.status, stderr: refreshed.stderr }).toEqual({
			status: 0,
			stderr: "",
		});
		expect(
			JSON.parse(readFileSync(runtimePath, "utf8")).managedWorkers.selected.pid,
		).not.toBe(selected);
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
}, 40000);
