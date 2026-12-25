/**
 * The runner fixture's `stop` (#859). Bash 5.2 can drop a stop's handler when
 * the signal lands while the shell parses a command substitution, and the
 * runner parses one right after it says it is ready. A stop sent on "ready"
 * then ended the runner with status 2 instead of 143, in 2 of 33 CI runs.
 * So `stop` waits for the deploy listener the runner starts next.
 */
import { afterEach, expect, test } from "bun:test";
import {
	copyFileSync,
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	processesNaming,
	type RunnerFixture,
	type RunnerLayout,
	startRunner,
	stopRunnerChecked,
	repoRoot,
} from "./runner-transaction-fixture";
import {
	WORKER_MODULES,
	OWNER_MODULES,
} from "../hov-router-deployment-transaction.mjs";

const READY = "hov-router stack ready";
/** The runner's status after a stop it was asked for. */
const STOPPED_EXIT_STATUS = 143;

const roots: string[] = [];
const runners: RunnerFixture[] = [];

test("an aborted managed fixture reaps its isolated owner family and preserves stop failure", async () => {
	const where = layout();
	const bundle = join(where.scratch, "bundle");
	mkdirSync(bundle);
	for (const name of new Set([...WORKER_MODULES, ...OWNER_MODULES])) {
		copyFileSync(join(repoRoot, "scripts", name), join(bundle, name));
		chmodSync(
			join(bundle, name),
			name === "hov-router-guard.mjs" ? 0o555 : 0o444,
		);
	}
	const runner = await startRunner(where, {
		HOV_ROUTER_GUARD_MANAGED_WORKERS: "1",
		GUARD_SCRIPT: join(bundle, "hov-router-guard.mjs"),
	});
	runners.push(runner);
	await runner.waitForOutput(READY);
	const health = await (
		await fetch(`http://127.0.0.1:${runner.guardPort}/_guard/health`)
	).json();
	const owned = [
		runner.child.pid,
		health.managedWorkers.owner.pid,
		health.managedWorkers.selected.pid,
		health.runtime.process.upstreamPid,
	];
	const failure = new Error("injected aborted scratch test stop timeout");
	const aborted = {
		...runner,
		stop: async () => {
			throw failure;
		},
	};
	await expect(stopRunnerChecked(aborted, where)).rejects.toThrow(
		failure.message,
	);
	for (const pid of owned) {
		const deadline = Date.now() + 5000;
		while (existsSync(`/proc/${pid}`) && Date.now() < deadline)
			await Bun.sleep(20);
		expect(existsSync(`/proc/${pid}`)).toBe(false);
	}
}, 30000);

afterEach(async () => {
	for (const runner of runners.splice(0)) runner.destroy();
	for (const root of roots.splice(0)) {
		// A killed process is gone a moment later, not at once.
		const gone = Date.now() + 5_000;
		while (processesNaming(root).length > 0 && Date.now() < gone)
			await Bun.sleep(50);
		rmSync(root, { recursive: true, force: true });
	}
});

function layout(): RunnerLayout {
	const root = mkdtempSync(join(tmpdir(), "hov-router-runner-fixture-"));
	roots.push(root);
	const made = {
		scratch: join(root, "scratch"),
		state: join(root, "state"),
		tmp: join(root, "tmp"),
	};
	for (const dir of [made.scratch, made.state, made.tmp]) mkdirSync(dir);
	return made;
}

test("stop waits until the runner has started its deploy listener", async () => {
	const where = layout();
	// Hold the listener's start back well past "ready". A stop sent at once
	// would end the runner, and the listener with it, before it started.
	const capture = join(where.scratch, "capture");
	mkdirSync(capture, { recursive: true });
	writeFileSync(join(capture, "delay-command-serve"), "2");
	const runner = await startRunner(where);
	runners.push(runner);

	await runner.waitForOutput(READY);
	const exit = await runner.stop();

	const started = join(capture, "started-commands.log");
	const commands = existsSync(started)
		? readFileSync(started, "utf8").split("\n")
		: [];
	expect(commands).toContain("serve");
	expect(exit.code).toBe(STOPPED_EXIT_STATUS);
}, 30_000);

// Two runners of one layout share the log of started commands. Counting the
// first one's listener as the second's sent the second its stop on "ready",
// which is the instant above (#927).
test("stop waits for a second runner's own deploy listener, not the first one's", async () => {
	const where = layout();
	const first = await startRunner(where);
	runners.push(first);
	await first.waitForOutput(READY);
	expect((await first.stop()).code).toBe(STOPPED_EXIT_STATUS);

	const capture = join(where.scratch, "capture");
	writeFileSync(join(capture, "delay-command-serve"), "2");
	const second = await startRunner(where);
	runners.push(second);
	await second.waitForOutput(READY);
	const exit = await second.stop();

	const commands = readFileSync(
		join(capture, "started-commands.log"),
		"utf8",
	).split("\n");
	expect(commands.filter((command) => command === "serve")).toHaveLength(2);
	expect(exit.code).toBe(STOPPED_EXIT_STATUS);
}, 30_000);

function stubRunner(
	overrides: Pick<
		RunnerFixture,
		"stop" | "destroy" | "waitForExit" | "ownedProcesses"
	>,
): RunnerFixture {
	return {
		...overrides,
	} as unknown as RunnerFixture;
}

test("stopRunnerChecked waits for emergency-killed processes to exit after a failed stop (#1124)", async () => {
	const failure = new Error("injected stop timeout");
	let checks = 0;
	let destroyed = 0;
	const runner = stubRunner({
		stop: async () => {
			throw failure;
		},
		destroy: () => {
			destroyed += 1;
		},
		waitForExit: async () => ({ code: null, signal: "SIGKILL" }),
		ownedProcesses: () => (++checks < 3 ? [4242] : []),
	});
	const caught = await stopRunnerChecked(runner, {
		scratch: "/tmp/stub-scratch",
		state: "/tmp/stub-state",
		tmp: "/tmp/stub-tmp",
	}).catch((e) => e);
	expect(caught).toBe(failure);
	expect(destroyed).toBe(1);
	expect(checks).toBe(3);
});

test("stopRunnerChecked reports survivors that outlive emergency cleanup after a failed stop", async () => {
	const failure = new Error("injected stop timeout");
	const runner = stubRunner({
		stop: async () => {
			throw failure;
		},
		destroy: () => {},
		waitForExit: async () => ({ code: null, signal: "SIGKILL" }),
		ownedProcesses: () => [4242],
	});
	const caught = await stopRunnerChecked(
		runner,
		{
			scratch: "/tmp/stub-scratch",
			state: "/tmp/stub-state",
			tmp: "/tmp/stub-tmp",
		},
		{ emergencyReapTimeoutMs: 60 },
	).catch((e) => e);
	expect(caught).toBeInstanceOf(AggregateError);
	const agg = caught as AggregateError;
	expect(agg.message).toBe("runner stop and cleanup failed");
	expect(agg.errors[0]).toBe(failure);
	expect(String(agg.errors[1])).toContain(
		"owned scratch processes survived stop: 4242",
	);
});

test("stopRunnerChecked keeps the immediate survivor check when ordinary stop succeeds", async () => {
	let checks = 0;
	let destroyed = 0;
	const runner = stubRunner({
		stop: async () => ({ code: STOPPED_EXIT_STATUS, signal: null }),
		destroy: () => {
			destroyed += 1;
		},
		waitForExit: async () => ({ code: STOPPED_EXIT_STATUS, signal: null }),
		ownedProcesses: () => (++checks === 1 ? [4242] : []),
	});
	await expect(
		stopRunnerChecked(runner, {
			scratch: "/tmp/stub-scratch",
			state: "/tmp/stub-state",
			tmp: "/tmp/stub-tmp",
		}),
	).rejects.toThrow("owned processes survived ordinary stop: 4242");
	expect(destroyed).toBe(1);
});
