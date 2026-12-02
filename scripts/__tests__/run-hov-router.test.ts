import { afterEach, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import {
	chmodSync,
	closeSync,
	existsSync,
	constants as fsConstants,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	readdirSync,
	rmSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveNodeExecutable } from "./node-runtime";

const repoRoot = join(import.meta.dir, "..", "..");
const runnerScript = join(repoRoot, "scripts", "run-hov-router.sh");
// The runner owns PATH; an env-based shebang would select its toolchain shim,
// whose trust state is unavailable under the fixture's isolated HOME.
const nodeExecutable = resolveNodeExecutable();
const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

async function allocatePort(): Promise<number> {
	const server = createServer();
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	const address = server.address();
	if (!address || typeof address === "string") {
		throw new Error("failed to allocate fixture port");
	}
	await new Promise<void>((resolve) => server.close(() => resolve()));
	return address.port;
}

function writeFixturePrograms(dir: string): {
	upstream: string;
	guard: string;
} {
	const upstream = join(dir, "fake-upstream.mjs");
	const guard = join(dir, "fake-guard.mjs");
	writeFileSync(
		upstream,
		[
			`#!${nodeExecutable}`,
			'import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";',
			'import http from "node:http";',
			'const portIndex = process.argv.indexOf("--port");',
			"const port = Number(process.argv[portIndex + 1]);",
			"const procDir = `${process.env.RUNNER_PROC_ROOT}/${process.pid}`;",
			'const procEnabled = process.env.FAKE_PROC_DISABLED !== "1";',
			"if (procEnabled) mkdirSync(procDir, { recursive: true });",
			'const starttime = String(process.env.FAKE_PROC_STARTTIME || "424242");',
			'if (procEnabled) writeFileSync(`${procDir}/stat`, `${process.pid} (fake-upstream) S ${Array(18).fill("0").join(" ")} ${starttime} 0\\n`);',
			"const rssControl = `${process.env.CAPTURE_DIR}/rss-kib`;",
			"const swapControl = `${process.env.CAPTURE_DIR}/swap-kib`;",
			'const omitSwap = process.env.FAKE_PROC_OMIT_SWAP === "1";',
			"const writeStatus = () => {",
			"  if (!procEnabled) return;",
			// RSS must be read before swap: tests corrupt swap before raising RSS.
			'  const rss = existsSync(rssControl) ? readFileSync(rssControl, "utf8").trim() : "1";',
			'  const swap = existsSync(swapControl) ? readFileSync(swapControl, "utf8").trim() : "0";',
			'  const swapLine = omitSwap ? "" : `VmSwap:\\t${swap} kB\\n`;',
			// Publish a complete snapshot without truncating an active shell reader's
			// inode, which could otherwise see RSS but miss the malformed swap line.
			"  writeFileSync(`${procDir}/status.next`, `Name:\\tfake\\nVmRSS:\\t${rss} kB\\n${swapLine}`);",
			"  renameSync(`${procDir}/status.next`, `${procDir}/status`);",
			"};",
			"writeStatus();",
			"const rssTimer = procEnabled ? setInterval(writeStatus, 2) : undefined;",
			'appendFileSync(`${process.env.CAPTURE_DIR}/upstream.json`, JSON.stringify({ pid: process.pid, secret: process.env.HOV_ROUTER_GUARD_CORRELATION_SECRET, logLevel: process.env.LOG_LEVEL, argv: process.argv }) + "\\n");',
			"appendFileSync(`${process.env.CAPTURE_DIR}/lifecycle.log`, `upstream-start ${process.pid}\\n`);",
			"const server = http.createServer((_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); });",
			"server.listen(port, '127.0.0.1');",
			"process.on('SIGTERM', () => { if (rssTimer) clearInterval(rssTimer); appendFileSync(`${process.env.CAPTURE_DIR}/lifecycle.log`, `upstream-term ${process.pid}\\n`); server.close(() => process.exit(0)); });",
		].join("\n"),
	);
	writeFileSync(
		guard,
		[
			'import { appendFileSync } from "node:fs";',
			'import http from "node:http";',
			'appendFileSync(`${process.env.CAPTURE_DIR}/guard.json`, JSON.stringify({ pid: process.pid, secret: process.env.HOV_ROUTER_GUARD_CORRELATION_SECRET, argv: process.argv }) + "\\n");',
			"appendFileSync(`${process.env.CAPTURE_DIR}/lifecycle.log`, `guard-start ${process.pid}\\n`);",
			"const server = http.createServer((_req, res) => {",
			"  res.writeHead(200, { 'content-type': 'application/json' });",
			"  res.end('{}');",
			"});",
			"server.listen(Number(process.env.GUARD_PORT), '127.0.0.1');",
			"process.on('SIGTERM', () => { appendFileSync(`${process.env.CAPTURE_DIR}/lifecycle.log`, `guard-term ${process.pid}\\n`); if (process.env.FAKE_GUARD_IGNORE_TERM === '1') return; server.close(() => process.exit(Number(process.env.FAKE_GUARD_TERM_STATUS || 0))); });",
		].join("\n"),
	);
	chmodSync(upstream, 0o755);
	chmodSync(guard, 0o755);
	return { upstream, guard };
}

function writeGuardExitFixture(
	dir: string,
	exitCode: number,
): { upstream: string; guard: string } {
	const programs = writeFixturePrograms(dir);
	writeFileSync(
		programs.guard,
		[
			'import { appendFileSync } from "node:fs";',
			'import http from "node:http";',
			'appendFileSync(`${process.env.CAPTURE_DIR}/guard-exits.log`, JSON.stringify({ pid: process.pid }) + "\\n");',
			"const server = http.createServer((_req, res) => {",
			"  res.writeHead(200, { 'content-type': 'application/json' });",
			`  res.end('{}'); setTimeout(() => server.close(() => process.exit(${exitCode})), 5);`,
			"});",
			"server.listen(Number(process.env.GUARD_PORT), '127.0.0.1');",
			"process.on('SIGTERM', () => server.close(() => process.exit(0)));",
		].join("\n"),
	);
	chmodSync(programs.guard, 0o755);
	return programs;
}

function writeStubbornGuardFixture(dir: string): {
	upstream: string;
	guard: string;
} {
	const programs = writeFixturePrograms(dir);
	writeFileSync(
		programs.upstream,
		[
			`#!${nodeExecutable}`,
			'import http from "node:http";',
			'const portIndex = process.argv.indexOf("--port");',
			"const port = Number(process.argv[portIndex + 1]);",
			"const server = http.createServer((_req, res) => { res.writeHead(200); res.end('{}'); });",
			"server.listen(port, '127.0.0.1', () => setTimeout(() => server.close(() => process.exit(42)), 300));",
		].join("\n"),
	);
	writeFileSync(
		programs.guard,
		[
			'import http from "node:http";',
			"const server = http.createServer((_req, res) => { res.writeHead(200); res.end('{}'); });",
			"server.listen(Number(process.env.GUARD_PORT), '127.0.0.1');",
			"// This fixture deliberately ignores TERM so failure cleanup must enforce its short budget.",
			"process.on('SIGTERM', () => {});",
		].join("\n"),
	);
	chmodSync(programs.upstream, 0o755);
	chmodSync(programs.guard, 0o755);
	return programs;
}

function writeStableFixturePrograms(dir: string): {
	upstream: string;
	guard: string;
} {
	const programs = writeFixturePrograms(dir);
	writeFileSync(
		programs.guard,
		[
			'import { appendFileSync } from "node:fs";',
			'import http from "node:http";',
			'appendFileSync(`${process.env.CAPTURE_DIR}/guard-stable.log`, "start\\n");',
			"const server = http.createServer((_req, res) => {",
			"  res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}');",
			"});",
			"server.listen(Number(process.env.GUARD_PORT), '127.0.0.1');",
			"process.on('SIGTERM', () => server.close(() => process.exit(0)));",
		].join("\n"),
	);
	chmodSync(programs.guard, 0o755);
	return programs;
}

function writeGatedGuardFixturePrograms(dir: string): {
	upstream: string;
	guard: string;
} {
	const programs = writeFixturePrograms(dir);
	writeFileSync(
		programs.guard,
		[
			'import { existsSync } from "node:fs";',
			'import http from "node:http";',
			"const server = http.createServer((_req, res) => {",
			"  res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}');",
			"});",
			// Hold readiness until the test has finished rearranging fixture state.
			"const gate = setInterval(() => { if (existsSync(`${process.env.CAPTURE_DIR}/guard-go`)) { clearInterval(gate); server.listen(Number(process.env.GUARD_PORT), '127.0.0.1'); } }, 5);",
			"process.on('SIGTERM', () => process.exit(0));",
		].join("\n"),
	);
	chmodSync(programs.guard, 0o755);
	return programs;
}

function writeOptionalTunnelFixture(dir: string): string {
	const tunnel = join(dir, "fake-ssh-tunnel.mjs");
	writeFileSync(
		tunnel,
		[
			`#!${nodeExecutable}`,
			'import { existsSync, unlinkSync } from "node:fs";',
			'import http from "node:http";',
			"const exitFile = process.env.TUNNEL_EXIT_FILE;",
			"const server = http.createServer((_req, res) => { res.writeHead(200); res.end('{}'); });",
			"server.listen(Number(process.env.AI_GATEWAY_LOCAL_PORT), '127.0.0.1');",
			"const stop = () => { server.close(() => process.exit(0)); };",
			// A single injected outage must not kill every replacement tunnel.
			"const timer = setInterval(() => { if (exitFile && existsSync(exitFile)) { unlinkSync(exitFile); clearInterval(timer); stop(); } }, 10);",
			"process.on('SIGTERM', stop);",
		].join("\n"),
	);
	chmodSync(tunnel, 0o755);
	return tunnel;
}

type SpawnedRunnerFixture = {
	child: ReturnType<typeof spawn>;
	captureDir: string;
	getOutput: () => { stdout: string; stderr: string };
};

async function spawnRunnerFixture(
	programs: { upstream: string; guard: string },
	extraEnv: Record<string, string> = {},
	options: { unsetLogLevel?: boolean; detached?: boolean } = {},
): Promise<SpawnedRunnerFixture> {
	const captureDir = tempDir("hov-router-capture-");
	mkdirSync(captureDir, { recursive: true });
	const upstreamPort = await allocatePort();
	const guardPort = await allocatePort();
	const tunnelPort = await allocatePort();
	const child = spawn("bash", [runnerScript], {
		cwd: repoRoot,
		env: {
			...process.env,
			...(options.unsetLogLevel ? { LOG_LEVEL: undefined } : {}),
			CAPTURE_DIR: captureDir,
			HOV_ROUTER_BIN: programs.upstream,
			GUARD_SCRIPT: programs.guard,
			NODE_BIN: process.execPath,
			HOV_ROUTER_UPSTREAM_PORT: String(upstreamPort),
			GUARD_PORT: String(guardPort),
			AI_GATEWAY_LOCAL_PORT: String(tunnelPort),
			AI_GATEWAY_TUNNEL_ENABLED: "0",
			AI_GATEWAY_TUNNEL_REQUIRED: "1",
			HOV_ROUTER_GUARD_CORRELATION_SECRET: "inherited-value-must-be-replaced",
			RUNNER_HEALTH_POLL_INTERVAL_MS: "10",
			RUNNER_HEALTH_MAX_ATTEMPTS: "100",
			RUNNER_HEALTH_STABILITY_DELAY_MS: "0",
			RUNNER_CIRCUIT_HOLD: "false",
			RUNNER_PERSISTENT_GUARD: "0",
			RUNNER_PROC_ROOT: join(captureDir, "proc"),
			...extraEnv,
		},
		detached: options.detached,
		stdio: ["ignore", "pipe", "pipe"],
	});
	let stdout = "";
	let stderr = "";
	child.stdout.on("data", (chunk) => {
		stdout += chunk.toString();
	});
	child.stderr.on("data", (chunk) => {
		stderr += chunk.toString();
	});
	return {
		child,
		captureDir,
		getOutput: () => ({ stdout, stderr }),
	};
}

async function runStackInvocation(
	programs: { upstream: string; guard: string },
	extraEnv: Record<string, string> = {},
): Promise<{
	upstream: { secret: string; logLevel: string; argv: string[] };
	guard: { secret: string; argv: string[] };
	stdout: string;
	stderr: string;
}> {
	const runner = await spawnRunnerFixture(
		programs,
		{
			...extraEnv,
			// These invocations exercise live fake guard/upstream, not a deploy
			// listener or an RSS watchdog after the stack's readiness line.
			HOV_ROUTER_SCHEMA_DIGEST: "",
			HOV_ROUTER_PIN_PATH: "",
			...rssPolicy({ RUNNER_RSS_THRESHOLD_BYTES: "0" }),
		},
		{ unsetLogLevel: true, detached: true },
	);
	const { child, captureDir } = runner;
	try {
		// guard.json is written before the fake guard binds. Stopping on
		// that capture can send TERM while Bash still parses startup code.
		await waitForOutput(runner, "hov-router stack ready", 10_000);
		const { stdout, stderr } = runner.getOutput();
		if (
			!existsSync(join(captureDir, "upstream.json")) ||
			!existsSync(join(captureDir, "guard.json"))
		) {
			throw new Error("runner fixture ready without both environment captures");
		}
		if (child.exitCode !== null || child.signalCode !== null) {
			throw new Error(
				`runner fixture exited ${child.exitCode ?? child.signalCode} before TERM`,
			);
		}
		const [status] = await Promise.all([
			waitForExit(child),
			Promise.resolve().then(() => child.kill("SIGTERM")),
		]);
		if (status.code !== 143) {
			const trapError = runner.getOutput().stderr.includes(
				"unexpected EOF while looking for matching",
			);
			throw new Error(
				`runner fixture exited ${status.code ?? status.signal}${trapError ? " (Bash trap parse error)" : ""}:\nstdout:\n${stdout}\nstderr:\n${stderr}`,
			);
		}
		const upstream = JSON.parse(
			readFileSync(join(captureDir, "upstream.json"), "utf8").trim(),
		);
		const guard = JSON.parse(
			readFileSync(join(captureDir, "guard.json"), "utf8").trim(),
		);
		return { upstream, guard, stdout, stderr };
	} catch (error) {
		const pid = child.pid;
		if (pid !== undefined) {
			try {
				// A failed fixture owns this process group, including its stubs.
				await Promise.all([
					child.exitCode === null && child.signalCode === null
						? waitForExit(child, 1_000)
						: Promise.resolve(),
					Promise.resolve().then(() => {
						try {
							process.kill(-pid, "SIGKILL");
						} catch (cause) {
							if ((cause as NodeJS.ErrnoException).code !== "ESRCH") throw cause;
						}
					}),
				]);
			} catch (cause) {
				throw new AggregateError([error, cause], "runner fixture cleanup failed");
			}
		}
		throw error;
	}
}

async function spawnRunner(
	programs: { upstream: string; guard: string },
	extraEnv: Record<string, string> = {},
): Promise<SpawnedRunnerFixture> {
	return spawnRunnerFixture(programs, extraEnv);
}

async function waitForOutput(
	runner: Awaited<ReturnType<typeof spawnRunner>>,
	needle: string,
	timeoutMs = 5_000,
): Promise<void> {
	const started = Date.now();
	while (Date.now() - started < timeoutMs) {
		if (runner.getOutput().stdout.includes(needle)) return;
		if (runner.child.exitCode !== null || runner.child.signalCode !== null) {
			throw new Error(
				`runner exited before '${needle}': ${JSON.stringify(runner.getOutput())}`,
			);
		}
		await Bun.sleep(10);
	}
	throw new Error(
		`runner did not emit '${needle}': ${JSON.stringify(runner.getOutput())}`,
	);
}

async function waitForExit(
	child: ReturnType<typeof spawn>,
	timeoutMs = 5_000,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
	return await Promise.race([
		new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
			(resolve) => {
				child.once("exit", (code, signal) => resolve({ code, signal }));
			},
		),
		Bun.sleep(timeoutMs).then(() => {
			throw new Error("runner fixture did not exit in time");
		}),
	]);
}

function rssPolicy(
	overrides: Record<string, string> = {},
): Record<string, string> {
	return {
		RUNNER_RSS_THRESHOLD_BYTES: "10240",
		RUNNER_RSS_POLL_INTERVAL_MS: "10",
		RUNNER_RSS_MIN_UPTIME_MS: "0",
		RUNNER_RSS_CONSECUTIVE_SAMPLES: "1",
		RUNNER_RSS_RECYCLE_COOLDOWN_MS: "0",
		RUNNER_RSS_MAX_RECYCLES: "1",
		RUNNER_RSS_RECYCLE_WINDOW_MS: "10000",
		...overrides,
	};
}

function generationCount(
	runner: Awaited<ReturnType<typeof spawnRunner>>,
): number {
	const path = join(runner.captureDir, "upstream.json");
	if (!existsSync(path)) return 0;
	return readFileSync(path, "utf8").trim().split("\n").filter(Boolean).length;
}

async function waitForGenerationCount(
	runner: Awaited<ReturnType<typeof spawnRunner>>,
	count: number,
	timeoutMs = 5_000,
): Promise<void> {
	const started = Date.now();
	while (Date.now() - started < timeoutMs) {
		if (generationCount(runner) >= count) return;
		await Bun.sleep(10);
	}
	throw new Error(
		`runner did not reach generation ${count}: ${JSON.stringify(runner.getOutput())}`,
	);
}

function setRssKiB(
	runner: Awaited<ReturnType<typeof spawnRunner>>,
	rssKiB: number,
): void {
	writeFileSync(join(runner.captureDir, "rss-kib"), `${rssKiB}\n`);
}

// Ends the mock upstream's held `/hold` response.
function releaseHold(runner: Awaited<ReturnType<typeof spawnRunner>>): void {
	writeFileSync(join(runner.captureDir, "release-hold"), "");
}

async function waitForGuardWaiting(
	base: string,
	count: number,
	timeoutMs = 5_000,
): Promise<void> {
	const started = Date.now();
	while (Date.now() - started < timeoutMs) {
		const health = await (await fetch(`${base}/_guard/health`)).json();
		if (health.lifecycle.waiting >= count) return;
		await Bun.sleep(10);
	}
	throw new Error(`guard did not hold ${count} request(s) during the drain`);
}

function setSwapRaw(
	runner: Awaited<ReturnType<typeof spawnRunner>>,
	raw: string,
): void {
	writeFileSync(join(runner.captureDir, "swap-kib"), `${raw}\n`);
}

function setSwapKiB(
	runner: Awaited<ReturnType<typeof spawnRunner>>,
	swapKiB: number,
): void {
	setSwapRaw(runner, String(swapKiB));
}

function readProcStatus(
	runner: Awaited<ReturnType<typeof spawnRunner>>,
): string {
	const records = readFileSync(join(runner.captureDir, "upstream.json"), "utf8")
		.trim()
		.split("\n")
		.filter(Boolean);
	const latest = JSON.parse(records[records.length - 1]);
	return readFileSync(
		join(runner.captureDir, "proc", String(latest.pid), "status"),
		"utf8",
	);
}

async function stopRunner(
	runner: Awaited<ReturnType<typeof spawnRunner>>,
): Promise<void> {
	const owned = new Map<number, string>();
	const capture = (pid: number) => {
		try {
			const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
			owned.set(pid, stat.split(") ")[1].split(" ")[19]);
			for (const task of readdirSync(`/proc/${pid}/task`)) {
				const children = readFileSync(
					`/proc/${pid}/task/${task}/children`,
					"utf8",
				).trim();
				for (const child of children.split(/\s+/).filter(Boolean))
					capture(Number(child));
			}
		} catch (error) {
			if (error.code !== "ENOENT" && error.code !== "ESRCH") throw error;
		}
	};
	if (runner.child.pid) capture(runner.child.pid);
	if (runner.child.exitCode === null && runner.child.signalCode === null) {
		runner.child.kill("SIGTERM");
		try {
			await waitForExit(runner.child, 5_000);
		} catch (error) {
			// Show where the runner stopped so a CI timeout is diagnosable.
			const { stdout, stderr } = runner.getOutput();
			throw new Error(
				`${(error as Error).message} after SIGTERM; runner output tail: ${JSON.stringify({ stdout: stdout.slice(-2_000), stderr: stderr.slice(-2_000) })}`,
			);
		}
	}
	const alive = () =>
		[...owned].filter(([pid, identity]) => {
			try {
				const fields = readFileSync(`/proc/${pid}/stat`, "utf8")
					.split(") ")[1]
					.split(" ");
				return fields[19] === identity && fields[0] !== "Z";
			} catch (error) {
				if (error.code === "ENOENT" || error.code === "ESRCH") return false;
				throw error;
			}
		});
	const end = Date.now() + 1500;
	while (alive().length && Date.now() < end) await Bun.sleep(10);
	expect(
		alive(),
		`owned descendants survived fixture shutdown: ${JSON.stringify(runner.getOutput())}`,
	).toEqual([]);
}

describe("run-hov-router millisecond clock", () => {
	// uutils date 0.10, the date of Ubuntu 26.04 and so of CI, keeps the first
	// three digits of the nanoseconds after dropping their leading zeros. In
	// the first ~100 ms of each second `date +%s%3N` therefore read as much as
	// 963 ms ahead, and the stop budgets and restart windows the runner timed
	// with it ended up to a second early (#880). Sampled across two seconds,
	// each reading must fall between the shell's own clock read just before
	// and just after it.
	test("reads the shell's own time in every part of a second", () => {
		const source = readFileSync(runnerScript, "utf8");
		const start = source.indexOf("epoch_ms() {");
		const end = source.indexOf("\n}\n", start) + 3;
		expect(start).toBeGreaterThanOrEqual(0);
		const probe = [
			source.slice(start, end),
			// Split at EPOCHREALTIME's separator, which the locale sets: a
			// reading of its own, not the runner's way of reading it.
			'shell_ms() { local t="$EPOCHREALTIME"; printf "%s" "$(( ${t%[.,]*} * 1000 + 10#${t#*[.,]} / 1000 ))"; }',
			"samples=0 early=0 off=0",
			"until_ms=$(( $(shell_ms) + 2100 ))",
			"while :; do",
			"\tbefore=$(shell_ms); read_ms=$(epoch_ms); after=$(shell_ms)",
			"\tsamples=$((samples + 1))",
			"\t((before % 1000 < 100)) && early=$((early + 1))",
			'\tif ((read_ms < before || read_ms > after)); then off=$((off + 1)); printf "off: %s then %s then %s\\n" "$before" "$read_ms" "$after"; fi',
			"\t((after < until_ms)) || break",
			"\tsleep 0.005",
			"done",
			'printf "samples=%s early=%s off=%s\\n" "$samples" "$early" "$off"',
		].join("\n");
		const result = spawnSync("bash", ["-c", probe], {
			encoding: "utf8",
			timeout: 20_000,
		});
		const report = JSON.stringify({
			stdout: result.stdout.slice(-2_000),
			stderr: result.stderr.slice(-2_000),
		});
		expect(result.status, report).toBe(0);
		// The readings that went wrong all fell in a second's first 100 ms.
		expect(
			Number(result.stdout.match(/early=(\d+)/)?.[1]),
			report,
		).toBeGreaterThanOrEqual(3);
		expect(result.stdout, report).toContain(" off=0\n");
	}, 30_000);
});

describe("run-hov-router upstream environment", () => {
	test("watchdog TERM at completed sleep boundary exits instead of losing shutdown", () => {
		const source = readFileSync(runnerScript, "utf8");
		const wait = source.match(/wait_watchdog_interval\(\) \{[\s\S]*?\n\}/)?.[0];
		expect(wait).toBeDefined();
		const result = spawnSync(
			"bash",
			[
				"-c",
				[
					wait,
					// Deliver a real TERM after the owned sleep completes, before trap reset.
					'wait() { builtin wait "$@"; kill -TERM "$BASHPID"; }',
					"wait_watchdog_interval 1; echo WATCHDOG_CONTINUED",
				].join("\n"),
			],
			{ encoding: "utf8", timeout: 2000 },
		);
		expect(result.error).toBeUndefined();
		expect(result.stdout).not.toContain("WATCHDOG_CONTINUED");
	});

	test("uses one owned sleep per RSS sample instead of the restart backoff slicer", () => {
		const source = readFileSync(runnerScript, "utf8");
		const watchdog = source.match(/rss_watchdog\(\) \{([\s\S]*?)\n\}/)?.[1];
		const wait = source.match(
			/wait_watchdog_interval\(\) \{([\s\S]*?)\n\}/,
		)?.[1];
		expect(watchdog).toBeDefined();
		expect(watchdog).toContain(
			'wait_watchdog_interval "$RUNNER_RSS_POLL_INTERVAL_MS" || return 0',
		);
		expect(watchdog).not.toContain("sleep_ms");
		expect(wait).toContain("sleep_pid=$!");
		expect(wait).toContain("trap 'kill");
	});

	test("declares the complete fail-closed RSS watchdog contract", () => {
		const source = readFileSync(runnerScript, "utf8");
		for (const key of [
			"RUNNER_RSS_THRESHOLD_BYTES",
			"RUNNER_RSS_POLL_INTERVAL_MS",
			"RUNNER_RSS_MIN_UPTIME_MS",
			"RUNNER_RSS_CONSECUTIVE_SAMPLES",
			"RUNNER_RSS_RECYCLE_COOLDOWN_MS",
			"RUNNER_RSS_MAX_RECYCLES",
			"RUNNER_RSS_RECYCLE_WINDOW_MS",
			"RUNNER_PROC_ROOT",
		])
			expect(source).toContain(key);
		expect(source).toContain('child_exit_class="memory-recycle"');
		expect(source).toContain(
			'stop_child "hov-router guard" "$guard_pid" "$GUARD_STOP_BUDGET_MS"',
		);
	});
	test("defaults LOG_LEVEL to warn when it is unset", async () => {
		const fixtureDir = tempDir("hov-router-log-level-default-fixture-");
		const programs = writeFixturePrograms(fixtureDir);

		const invocation = await runStackInvocation(programs);

		expect(invocation.stdout).toContain("hov-router stack ready");
		expect(invocation.upstream.logLevel).toBe("warn");
	});

	test("passes an explicit LOG_LEVEL override to upstream", async () => {
		const fixtureDir = tempDir("hov-router-log-level-override-fixture-");
		const programs = writeFixturePrograms(fixtureDir);

		const invocation = await runStackInvocation(programs, {
			LOG_LEVEL: "info",
		});

		expect(invocation.upstream.logLevel).toBe("info");
	});
});

describe("run-hov-router RSS containment behavior", () => {
	test("publishes proc status snapshots without changing an open reader's sample", async () => {
		const fixtureDir = tempDir("hov-router-proc-snapshot-");
		const runner = await spawnRunner(writeFixturePrograms(fixtureDir));
		let statusFd: number | undefined;
		try {
			await waitForOutput(runner, "hov-router stack ready");
			const record = JSON.parse(
				readFileSync(join(runner.captureDir, "upstream.json"), "utf8").trim(),
			);
			statusFd = openSync(
				join(runner.captureDir, "proc", String(record.pid), "status"),
				"r",
			);
			// Hold the same open file description across a publication, as the
			// shell's linewise reader does. No watchdog or timing race is needed.
			setSwapRaw(runner, "abc");
			setRssKiB(runner, 20);
			const nextSample = "Name:\tfake\nVmRSS:\t20 kB\nVmSwap:\tabc kB\n";
			const started = Date.now();
			while (
				readProcStatus(runner) !== nextSample &&
				Date.now() - started < 5_000
			) {
				await Bun.sleep(10);
			}
			expect(readProcStatus(runner)).toBe(nextSample);
			expect(readFileSync(statusFd, "utf8")).toBe(
				"Name:\tfake\nVmRSS:\t1 kB\nVmSwap:\t0 kB\n",
			);
		} finally {
			if (statusFd !== undefined) closeSync(statusFd);
			await stopRunner(runner);
		}
	}, 10_000);

	test("keeps the watchdog disabled when the tuple is omitted or threshold is zero", async () => {
		const fixtureDir = tempDir("hov-router-rss-disabled-");
		const programs = writeFixturePrograms(fixtureDir);
		for (const env of [
			{ FAKE_PROC_DISABLED: "1" },
			{
				...rssPolicy({
					RUNNER_RSS_THRESHOLD_BYTES: "0",
					RUNNER_RSS_MAX_RECYCLES: "0",
				}),
				FAKE_PROC_DISABLED: "1",
			},
		]) {
			const runner = await spawnRunner(programs, env);
			try {
				await waitForOutput(runner, "hov-router stack ready");
				setRssKiB(runner, 1000);
				await Bun.sleep(80);
				expect(generationCount(runner)).toBe(1);
				expect(runner.getOutput().stdout).not.toContain("RSS recycle");
			} finally {
				await stopRunner(runner);
			}
		}
	}, 15_000);

	test("rejects a partial or malformed tuple before starting a child", async () => {
		const fixtureDir = tempDir("hov-router-rss-invalid-");
		const programs = writeFixturePrograms(fixtureDir);
		for (const env of [
			{ RUNNER_RSS_THRESHOLD_BYTES: "10240" },
			rssPolicy({ RUNNER_RSS_CONSECUTIVE_SAMPLES: "bad" }),
			rssPolicy({ RUNNER_RSS_MAX_RECYCLES: "0" }),
		]) {
			const runner = await spawnRunner(programs, env);
			const result = await waitForExit(runner.child);
			expect(result.code).toBe(64);
			expect(generationCount(runner)).toBe(0);
		}
	});

	test("resets the high-water streak and recycles only after consecutive high samples", async () => {
		const fixtureDir = tempDir("hov-router-rss-streak-");
		const programs = writeFixturePrograms(fixtureDir);
		const runner = await spawnRunner(
			programs,
			rssPolicy({
				RUNNER_RSS_POLL_INTERVAL_MS: "100",
				RUNNER_RSS_CONSECUTIVE_SAMPLES: "3",
			}),
		);
		try {
			setRssKiB(runner, 1);
			await waitForOutput(runner, "hov-router stack ready");
			setRssKiB(runner, 20);
			await Bun.sleep(130);
			setRssKiB(runner, 1);
			await Bun.sleep(130);
			setRssKiB(runner, 20);
			await Bun.sleep(130);
			expect(generationCount(runner)).toBe(1);
			await waitForOutput(runner, "RSS recycle trigger");
			await waitForGenerationCount(runner, 2);
			const output = runner.getOutput().stdout;
			expect(output).toContain(
				"memory recycle guard drain outcome=natural status=0",
			);
			expect(output).toContain("no_failure_backoff=true");
			expect(output).not.toContain("restarting stack via supervisor");
			const lifecycle = readFileSync(
				join(runner.captureDir, "lifecycle.log"),
				"utf8",
			)
				.trim()
				.split("\n");
			expect(
				lifecycle.findIndex((line) => line.startsWith("guard-term")),
			).toBeLessThan(
				lifecycle.findIndex((line) => line.startsWith("upstream-term")),
			);
		} finally {
			await stopRunner(runner);
		}
	}, 10_000);

	test("counts swapped-out pages so a leak hidden in swap still recycles", async () => {
		const fixtureDir = tempDir("hov-router-rss-swap-");
		const programs = writeFixturePrograms(fixtureDir);
		const runner = await spawnRunner(
			programs,
			rssPolicy({ RUNNER_RSS_POLL_INTERVAL_MS: "100" }),
		);
		try {
			setRssKiB(runner, 1);
			setSwapKiB(runner, 0);
			await waitForOutput(runner, "hov-router stack ready");
			expect(generationCount(runner)).toBe(1);
			// Resident stays an order of magnitude below the 10240-byte threshold
			// while the growth sits entirely in swap. An RSS-only sample reads
			// 1024 bytes here and never fires -- the production failure of
			// 2026-09-09, where 0.69 GiB resident hid 10.66 GiB swapped.
			setSwapKiB(runner, 20);
			await waitForOutput(runner, "RSS recycle trigger");
			await waitForGenerationCount(runner, 2);
			const output = runner.getOutput().stdout;
			expect(output).toContain("mem_bytes=21504");
			expect(output).toContain("rss_bytes=1024");
			expect(output).toContain("swap_bytes=20480");
		} finally {
			await stopRunner(runner);
		}
	}, 10_000);

	test("treats a swapless host's absent VmSwap field as zero and still recycles", async () => {
		const fixtureDir = tempDir("hov-router-rss-swapless-");
		const programs = writeFixturePrograms(fixtureDir);
		const runner = await spawnRunner(programs, {
			...rssPolicy({ RUNNER_RSS_POLL_INTERVAL_MS: "100" }),
			FAKE_PROC_OMIT_SWAP: "1",
		});
		try {
			setRssKiB(runner, 1);
			await waitForOutput(runner, "hov-router stack ready");
			expect(generationCount(runner)).toBe(1);
			// The field must be genuinely absent, not written as "VmSwap: 0". A
			// fixture that always emits the key would let this test pass against a
			// proc_mem_bytes that discards every sample when the key is missing --
			// the silent loss of containment docs/systemd.md promises swapless
			// hosts will not suffer.
			expect(readProcStatus(runner)).not.toContain("VmSwap");
			setRssKiB(runner, 20);
			await waitForOutput(runner, "RSS recycle trigger");
			await waitForGenerationCount(runner, 2);
			const output = runner.getOutput().stdout;
			expect(output).toContain("mem_bytes=20480");
			expect(output).toContain("rss_bytes=20480");
			expect(output).toContain("swap_bytes=0");
		} finally {
			await stopRunner(runner);
		}
	}, 10_000);

	test("discards a malformed VmSwap line and recovers on the next clean sample", async () => {
		const fixtureDir = tempDir("hov-router-rss-swap-malformed-");
		const programs = writeFixturePrograms(fixtureDir);
		const runner = await spawnRunner(
			programs,
			rssPolicy({ RUNNER_RSS_POLL_INTERVAL_MS: "100" }),
		);
		try {
			setRssKiB(runner, 1);
			setSwapKiB(runner, 0);
			await waitForOutput(runner, "hov-router stack ready");
			expect(generationCount(runner)).toBe(1);
			// Corrupt swap BEFORE raising RSS, so no poll can observe a well-formed
			// over-threshold sample in the gap between the two writes.
			setSwapRaw(runner, "abc");
			setRssKiB(runner, 20);
			// VmRSS alone is over the 10240-byte threshold now. The sample must
			// still be discarded whole while any field is unparseable: fail closed,
			// no recycle, and no errexit trip under `set -Eeuo pipefail`.
			await Bun.sleep(500);
			expect(runner.getOutput().stdout).not.toContain("RSS recycle trigger");
			expect(generationCount(runner)).toBe(1);
			// One well-formed sample must resume containment immediately.
			setSwapKiB(runner, 0);
			await waitForOutput(runner, "RSS recycle trigger");
			await waitForGenerationCount(runner, 2);
			const output = runner.getOutput().stdout;
			expect(output).toContain("mem_bytes=20480");
			expect(output).toContain("swap_bytes=0");
		} finally {
			await stopRunner(runner);
		}
	}, 10_000);

	test("does not recycle below threshold and delays high RSS until minimum uptime", async () => {
		const fixtureDir = tempDir("hov-router-rss-min-uptime-");
		const programs = writeFixturePrograms(fixtureDir);
		const runner = await spawnRunner(
			programs,
			rssPolicy({ RUNNER_RSS_MIN_UPTIME_MS: "120" }),
		);
		try {
			setRssKiB(runner, 1);
			await waitForOutput(runner, "hov-router stack ready");
			await Bun.sleep(40);
			expect(generationCount(runner)).toBe(1);
			setRssKiB(runner, 20);
			await Bun.sleep(50);
			expect(generationCount(runner)).toBe(1);
			await waitForGenerationCount(runner, 2);
		} finally {
			await stopRunner(runner);
		}
	}, 10_000);

	test("pro-gate round 1 CI on #518 (#449): captures the watchdog's start-time identity before announcing the stack ready", async () => {
		const fixtureDir = tempDir("hov-router-rss-identity-order-");
		const runner = await spawnRunner(
			writeGatedGuardFixturePrograms(fixtureDir),
			{
				// A long poll keeps the watchdog's own samples off the FIFO below.
				...rssPolicy({ RUNNER_RSS_POLL_INTERVAL_MS: "600000" }),
				RUNNER_HEALTH_MAX_ATTEMPTS: "1000",
			},
		);
		let writer: number | undefined;
		try {
			await waitForGenerationCount(runner, 1);
			const record = JSON.parse(
				readFileSync(join(runner.captureDir, "upstream.json"), "utf8").trim(),
			);
			const stat = join(runner.captureDir, "proc", String(record.pid), "stat");
			const identity = readFileSync(stat, "utf8");
			// Turn stat into a FIFO so the runner's baseline read blocks until this
			// test serves it, then let the guard become ready.
			rmSync(stat);
			expect(spawnSync("mkfifo", [stat]).status).toBe(0);
			writeFileSync(join(runner.captureDir, "guard-go"), "");
			const started = Date.now();
			while (writer === undefined && Date.now() - started < 5_000) {
				try {
					writer = openSync(
						stat,
						fsConstants.O_WRONLY | fsConstants.O_NONBLOCK,
					);
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ENXIO") throw error;
					await Bun.sleep(10);
				}
			}
			if (writer === undefined) {
				throw new Error(
					`runner never read the upstream identity: ${JSON.stringify(runner.getOutput())}`,
				);
			}
			// The runner is blocked reading its baseline. Any test write to stat
			// after "ready" must not be able to become that baseline, so the
			// announcement cannot precede this read.
			await Bun.sleep(100);
			expect(runner.getOutput().stdout).not.toContain("hov-router stack ready");
			writeSync(writer, identity);
			closeSync(writer);
			writer = undefined;
			await waitForOutput(runner, "hov-router stack ready");
			rmSync(stat);
			writeFileSync(stat, identity);
		} finally {
			// Under the old ordering this EOF releases the runner's blocked read.
			if (writer !== undefined) closeSync(writer);
			await stopRunner(runner);
		}
	}, 10_000);

	test("never triggers from a stale PID whose exact proc start-time identity changed", async () => {
		const fixtureDir = tempDir("hov-router-rss-identity-");
		const programs = writeFixturePrograms(fixtureDir);
		const runner = await spawnRunner(programs, rssPolicy());
		try {
			setRssKiB(runner, 1);
			await waitForOutput(runner, "hov-router stack ready");
			const record = JSON.parse(
				readFileSync(join(runner.captureDir, "upstream.json"), "utf8").trim(),
			);
			const stat = join(runner.captureDir, "proc", String(record.pid), "stat");
			const identity = readFileSync(stat, "utf8");
			writeFileSync(
				stat,
				`${record.pid} (stale) S ${Array(18).fill("0").join(" ")} 999999 0\n`,
			);
			setRssKiB(runner, 20);
			await Bun.sleep(80);
			expect(generationCount(runner)).toBe(1);
			expect(runner.getOutput().stdout).not.toContain("RSS recycle trigger");
			// Positive control: the same over-threshold memory recycles once the
			// identity matches again, so the silence above is not a dead watchdog.
			writeFileSync(stat, identity);
			await waitForOutput(runner, "RSS recycle trigger");
			await waitForGenerationCount(runner, 2);
		} finally {
			await stopRunner(runner);
		}
	}, 10_000);

	test("records forced guard drain status and still performs a bounded restart", async () => {
		const fixtureDir = tempDir("hov-router-rss-forced-");
		const programs = writeFixturePrograms(fixtureDir);
		const runner = await spawnRunner(programs, {
			...rssPolicy(),
			FAKE_GUARD_TERM_STATUS: "70",
			GUARD_TOTAL_DEADLINE_MS: "20",
			GUARD_RETRY_ATTEMPT_HEADROOM_MS: "1",
			GUARD_MAX_RECOVERY_SLEEP_MS: "1",
			GUARD_SHUTDOWN_GRACE_MS: "20",
			GUARD_SHUTDOWN_CUSHION_MS: "20",
		});
		try {
			setRssKiB(runner, 20);
			await waitForGenerationCount(runner, 2);
			expect(runner.getOutput().stdout).toContain(
				"memory recycle guard drain outcome=forced status=70",
			);
		} finally {
			await stopRunner(runner);
		}
	}, 10_000);

	test("bounds a memory recycle when the guard ignores TERM and reports an unknown drain", async () => {
		const fixtureDir = tempDir("hov-router-rss-stubborn-guard-");
		const programs = writeFixturePrograms(fixtureDir);
		const runner = await spawnRunner(programs, {
			...rssPolicy(),
			FAKE_GUARD_IGNORE_TERM: "1",
			GUARD_TOTAL_DEADLINE_MS: "20",
			GUARD_RETRY_ATTEMPT_HEADROOM_MS: "1",
			GUARD_MAX_RECOVERY_SLEEP_MS: "1",
			GUARD_SHUTDOWN_GRACE_MS: "20",
			GUARD_SHUTDOWN_CUSHION_MS: "20",
			RUNNER_FAILURE_STOP_BUDGET_MS: "40",
			RUNNER_RESTART_MAX_FAILURES: "1",
		});
		setRssKiB(runner, 20);
		const result = await waitForExit(runner.child, 3_000);
		const output = runner.getOutput().stdout;
		expect(result.code).toBe(1);
		expect(output).toContain(
			"did not stop after 40ms during memory recycle; sending SIGKILL",
		);
		expect(output).toContain(
			"memory recycle failed: unknown guard drain status=",
		);
		expect(output).toContain("restart circuit open");
	}, 10_000);

	test("enforces recycle cooldown and cap without entering the failure restart loop", async () => {
		const fixtureDir = tempDir("hov-router-rss-cap-");
		const programs = writeFixturePrograms(fixtureDir);
		const runner = await spawnRunner(
			programs,
			rssPolicy({
				RUNNER_RSS_RECYCLE_COOLDOWN_MS: "400",
				RUNNER_RSS_MAX_RECYCLES: "2",
			}),
		);
		try {
			setRssKiB(runner, 20);
			await waitForGenerationCount(runner, 2);
			await Bun.sleep(100);
			expect(generationCount(runner)).toBe(2);
			await waitForGenerationCount(runner, 3);
			await waitForOutput(runner, "RSS recycle suppressed; cap exhausted");
			await Bun.sleep(80);
			expect(generationCount(runner)).toBe(3);
			expect(runner.getOutput().stdout).not.toContain(
				"restarting stack via supervisor",
			);
		} finally {
			await stopRunner(runner);
		}
	}, 10_000);

	test("exits 143 promptly when SIGTERM arrives during a watchdog wait", async () => {
		const fixtureDir = tempDir("hov-router-rss-term-");
		const programs = writeFixturePrograms(fixtureDir);
		const runner = await spawnRunner(
			programs,
			rssPolicy({ RUNNER_RSS_POLL_INTERVAL_MS: "1000" }),
		);
		await waitForOutput(runner, "hov-router stack ready");
		const sentAt = Date.now();
		runner.child.kill("SIGTERM");
		const result = await waitForExit(runner.child, 2_000);
		expect(result.code).toBe(143);
		expect(Date.now() - sentAt).toBeLessThan(800);
		expect(generationCount(runner)).toBe(1);
		expect(runner.getOutput().stdout).not.toContain("restarting stack");
	}, 10_000);
});

describe("run-hov-router guard correlation credential", () => {
	test("generates one high-entropy per-stack secret, passes it only by child env, and rotates on restart", async () => {
		const fixtureDir = tempDir("hov-router-fixture-");
		const programs = writeFixturePrograms(fixtureDir);
		const runnerSource = readFileSync(runnerScript, "utf8");

		// Prefix assignments are applied by the shell directly to the exec'd
		// child. An external `env NAME=secret command` helper would briefly
		// expose the secret as that helper's argv.
		expect(runnerSource).not.toMatch(/^env \\/m);
		expect(runnerSource).not.toContain("export guard_correlation_secret");
		expect(runnerSource).not.toMatch(
			/guard_correlation_secret.*(?:>|tee|printf|echo)/,
		);

		const first = await runStackInvocation(programs);
		const second = await runStackInvocation(programs);

		for (const invocation of [first, second]) {
			expect(invocation.upstream.secret).toBe(invocation.guard.secret);
			expect(invocation.upstream.secret).not.toBe(
				"inherited-value-must-be-replaced",
			);
			expect(invocation.upstream.secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
			expect(Buffer.from(invocation.upstream.secret, "base64url")).toHaveLength(
				32,
			);
			expect(invocation.upstream.argv.join(" ")).not.toContain(
				invocation.upstream.secret,
			);
			expect(invocation.guard.argv.join(" ")).not.toContain(
				invocation.guard.secret,
			);
			expect(invocation.stdout).not.toContain(invocation.upstream.secret);
			expect(invocation.stderr).not.toContain(invocation.upstream.secret);
		}
		expect(second.upstream.secret).not.toBe(first.upstream.secret);
	}, 20_000);
});

describe("run-hov-router retired names", () => {
	// 8.0.0 renamed the variables inherited from better-ccflare. An old name the
	// runner no longer reads would leave its setting at the default, so the
	// runner refuses before it starts anything, and systemd must not restart it.
	test("refuses an old environment name before starting a child", async () => {
		const programs = writeFixturePrograms(tempDir("hov-router-retired-env-"));
		const runner = await spawnRunner(programs, {
			BETTER_CCFLARE_DB_PATH: "retired-value-must-not-print",
		});
		const { code } = await waitForExit(runner.child);
		const { stderr } = runner.getOutput();
		expect(code).toBe(78);
		expect(stderr).toContain("BETTER_CCFLARE_DB_PATH -> HOV_ROUTER_DB_PATH");
		expect(stderr).not.toContain("retired-value-must-not-print");
		expect(existsSync(join(runner.captureDir, "lifecycle.log"))).toBe(false);
	});

	test("stops without a restart when the backend refuses an old name", async () => {
		const dir = tempDir("hov-router-retired-backend-");
		const programs = writeFixturePrograms(dir);
		writeFileSync(
			programs.upstream,
			[
				`#!${nodeExecutable}`,
				'import { appendFileSync } from "node:fs";',
				"appendFileSync(`${process.env.CAPTURE_DIR}/lifecycle.log`, `upstream-start ${process.pid}\\n`);",
				"process.exit(78);",
			].join("\n"),
		);
		chmodSync(programs.upstream, 0o755);
		const runner = await spawnRunner(programs, {
			RUNNER_RESTART_BACKOFF_BASE_MS: "0",
			RUNNER_RESTART_BACKOFF_MAX_MS: "0",
		});
		const { code } = await waitForExit(runner.child, 10_000);
		expect(code).toBe(78);
		const starts = readFileSync(
			join(runner.captureDir, "lifecycle.log"),
			"utf8",
		)
			.split("\n")
			.filter((line) => line.startsWith("upstream-start"));
		expect(starts).toHaveLength(1);
	});
});

describe("run-hov-router supervisor lifecycle", () => {
	test("classifies an unexpected child failure and opens a bounded restart circuit", async () => {
		const fixtureDir = tempDir("hov-router-failure-fixture-");
		const programs = writeGuardExitFixture(fixtureDir, 42);
		const runner = await spawnRunner(programs, {
			RUNNER_RESTART_BACKOFF_BASE_MS: "20",
			RUNNER_RESTART_BACKOFF_MAX_MS: "40",
			RUNNER_RESTART_MAX_FAILURES: "3",
			RUNNER_RESTART_WINDOW_MS: "10000",
			RUNNER_RESTART_STABLE_MS: "1000",
		});
		const result = await waitForExit(runner.child, 5_000);
		const output = runner.getOutput();

		expect(result.code).toBe(1);
		expect(output.stdout).toContain("class=failure");
		expect(output.stdout).toContain("child=hov-router guard");
		expect(output.stdout).toContain("restart circuit open");
		expect(output.stdout).toContain("backoff_ms=20");
		expect(output.stdout).toContain("backoff_ms=40");
		const starts = (output.stdout.match(/starting hov-router upstream/g) ?? [])
			.length;
		expect(starts).toBe(3);
		const secrets = readFileSync(
			join(runner.captureDir, "upstream.json"),
			"utf8",
		)
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line).secret);
		expect(secrets).toHaveLength(3);
		expect(new Set(secrets).size).toBe(3);
	}, 10_000);

	test("bounds failure cleanup when the guard ignores TERM without shortening intentional stop grace", async () => {
		const fixtureDir = tempDir("hov-router-stubborn-guard-fixture-");
		const programs = writeStubbornGuardFixture(fixtureDir);
		const runner = await spawnRunner(programs, {
			RUNNER_FAILURE_STOP_BUDGET_MS: "120",
			RUNNER_RESTART_BACKOFF_BASE_MS: "0",
			RUNNER_RESTART_BACKOFF_MAX_MS: "0",
			RUNNER_RESTART_MAX_FAILURES: "1",
			RUNNER_RESTART_WINDOW_MS: "1000",
		});
		const startedAt = Date.now();
		const result = await waitForExit(runner.child, 3_000);
		const elapsedMs = Date.now() - startedAt;
		const output = runner.getOutput();

		expect(result.code).toBe(1);
		expect(result.signal).toBeNull();
		expect(elapsedMs).toBeLessThan(1_500);
		expect(output.stdout).toContain("failure_cleanup_budget_ms=120");
		const forcedStop = output.stdout.match(
			/did not stop after (\d+)ms; sending SIGKILL/,
		);
		expect(forcedStop).not.toBeNull();
		expect(Number(forcedStop?.[1])).toBeLessThanOrEqual(120);
		expect(output.stdout).toContain("restart circuit open");
		expect(output.stdout).toContain("intentional_stop_budget_ms=605000");
	}, 8_000);

	test("treats a runner SIGTERM as intentional and never restarts the stack", async () => {
		const fixtureDir = tempDir("hov-router-term-fixture-");
		const programs = writeStableFixturePrograms(fixtureDir);
		const runner = await spawnRunner(programs, {
			RUNNER_RESTART_BACKOFF_BASE_MS: "20",
			RUNNER_RESTART_MAX_FAILURES: "3",
		});
		await waitForOutput(runner, "hov-router stack ready");
		expect(runner.child.kill("SIGTERM")).toBe(true);
		const result = await waitForExit(runner.child, 5_000);
		const output = runner.getOutput();

		expect(result.code).toBe(143);
		expect(output.stdout).toContain("shutdown requested");
		expect(output.stdout).not.toContain("restart circuit open");
		expect(output.stdout).not.toContain("restarting stack");
	}, 10_000);

	test("interrupts a restart backoff promptly on an intentional SIGTERM", async () => {
		const fixtureDir = tempDir("hov-router-backoff-term-fixture-");
		const programs = writeGuardExitFixture(fixtureDir, 42);
		const runner = await spawnRunner(programs, {
			RUNNER_RESTART_BACKOFF_BASE_MS: "1000",
			RUNNER_RESTART_BACKOFF_MAX_MS: "1000",
			RUNNER_RESTART_MAX_FAILURES: "5",
		});
		await waitForOutput(runner, "backoff_ms=1000");
		const sentAt = Date.now();
		expect(runner.child.kill("SIGTERM")).toBe(true);
		const result = await waitForExit(runner.child, 2_000);

		expect(result.code).toBe(143);
		expect(Date.now() - sentAt).toBeLessThan(1_000);
	}, 10_000);

	test("supervises a child that exits zero without a runner shutdown signal", async () => {
		const fixtureDir = tempDir("hov-router-clean-exit-fixture-");
		const programs = writeGuardExitFixture(fixtureDir, 0);
		const runner = await spawnRunner(programs, {
			RUNNER_RESTART_BACKOFF_BASE_MS: "10",
			RUNNER_RESTART_BACKOFF_MAX_MS: "20",
			RUNNER_RESTART_MAX_FAILURES: "2",
			RUNNER_RESTART_WINDOW_MS: "1000",
			RUNNER_RESTART_STABLE_MS: "1000",
		});
		const result = await waitForExit(runner.child, 5_000);
		const output = runner.getOutput();

		expect(result.code).toBe(1);
		expect(output.stdout).toContain("class=clean");
		expect(output.stdout).toContain("restarting stack via supervisor");
		expect(output.stdout).toContain("restart circuit open");
		const starts = (output.stdout.match(/starting hov-router upstream/g) ?? [])
			.length;
		expect(starts).toBe(2);
	}, 10_000);

	test("keeps a required tunnel fail-closed while applying the bounded restart cap", async () => {
		const fixtureDir = tempDir("hov-router-required-tunnel-fixture-");
		const programs = writeStableFixturePrograms(fixtureDir);
		const runner = await spawnRunner(programs, {
			AI_GATEWAY_TUNNEL_ENABLED: "1",
			AI_GATEWAY_TUNNEL_REQUIRED: "1",
			AI_GATEWAY_SSH_HOST: "127.0.0.1",
			AI_GATEWAY_LOCAL_PORT: "1",
			AI_GATEWAY_REMOTE_PORT: "1",
			AI_GATEWAY_TUNNEL_READY_ATTEMPTS: "1",
			AI_GATEWAY_TUNNEL_POLL_INTERVAL_MS: "1",
			AI_GATEWAY_SSH_CONNECT_TIMEOUT_SECONDS: "1",
			RUNNER_RESTART_BACKOFF_BASE_MS: "10",
			RUNNER_RESTART_BACKOFF_MAX_MS: "20",
			RUNNER_RESTART_MAX_FAILURES: "2",
			RUNNER_RESTART_WINDOW_MS: "1000",
			RUNNER_RESTART_STABLE_MS: "1000",
		});
		const result = await waitForExit(runner.child, 8_000);
		const output = runner.getOutput();

		expect(result.code).toBe(1);
		expect(output.stdout).toContain("ai-gateway tunnel is required");
		expect(output.stdout).toContain("restart circuit open");
		expect(output.stdout).not.toContain("starting hov-router upstream");
	}, 12_000);

	test("supervises an optional tunnel after startup and restarts on tunnel death", async () => {
		const fixtureDir = tempDir("hov-router-optional-tunnel-fixture-");
		const programs = writeStableFixturePrograms(fixtureDir);
		const tunnel = writeOptionalTunnelFixture(fixtureDir);
		const tunnelExitFile = join(fixtureDir, "stop-tunnel");
		const runner = await spawnRunner(programs, {
			AI_GATEWAY_TUNNEL_ENABLED: "1",
			AI_GATEWAY_TUNNEL_REQUIRED: "0",
			AI_GATEWAY_SSH_BIN: tunnel,
			AI_GATEWAY_SSH_HOST: "fixture",
			AI_GATEWAY_TUNNEL_READY_ATTEMPTS: "100",
			AI_GATEWAY_TUNNEL_POLL_INTERVAL_MS: "10",
			TUNNEL_EXIT_FILE: tunnelExitFile,
			RUNNER_RESTART_BACKOFF_BASE_MS: "10",
			RUNNER_RESTART_BACKOFF_MAX_MS: "20",
			RUNNER_RESTART_MAX_FAILURES: "3",
			RUNNER_RESTART_WINDOW_MS: "1000",
		});
		await waitForOutput(runner, "hov-router stack ready");
		writeFileSync(tunnelExitFile, "stop\n");
		await waitForOutput(runner, "child=ai-gateway ssh tunnel");
		await waitForOutput(runner, "restarting stack via supervisor");
		const restartStartedAt = Date.now();
		while (
			(runner.getOutput().stdout.match(/hov-router stack ready/g) ?? [])
				.length < 2 &&
			Date.now() - restartStartedAt < 5_000
		) {
			await Bun.sleep(10);
		}
		// The restart announcement precedes spawning/readiness. Verify a stable
		// recovered stack before testing intentional shutdown, rather than
		// racing TERM against another fixture-induced tunnel death.
		const recoveredOutput = runner.getOutput();
		expect(
			(recoveredOutput.stdout.match(/hov-router stack ready/g) ?? []).length,
			JSON.stringify(recoveredOutput),
		).toBe(2);
		expect(
			(recoveredOutput.stdout.match(/ai-gateway tunnel ready at/g) ?? [])
				.length,
			JSON.stringify(recoveredOutput),
		).toBe(2);
		expect(runner.child.kill("SIGTERM")).toBe(true);
		const result = await waitForExit(runner.child, 5_000);
		const output = runner.getOutput();

		expect(result.code, JSON.stringify(output)).toBe(143);
		expect(output.stdout).toContain("class=clean");
		expect(
			(output.stdout.match(/starting ai-gateway tunnel/g) ?? []).length,
		).toBeGreaterThanOrEqual(2);
	}, 12_000);

	test("exits with a bounded circuit status under a service auto invocation", async () => {
		const fixtureDir = tempDir("hov-router-circuit-auto-fixture-");
		const programs = writeGuardExitFixture(fixtureDir, 42);
		const runner = await spawnRunner(programs, {
			// systemd sets INVOCATION_ID. Auto mode must exit with a distinct
			// failure so Restart=on-failure and StartLimit own recovery; it must
			// never report an active service while its children are down.
			INVOCATION_ID: "fixture-invocation",
			RUNNER_CIRCUIT_HOLD: "auto",
			RUNNER_RESTART_BACKOFF_BASE_MS: "10",
			RUNNER_RESTART_BACKOFF_MAX_MS: "20",
			RUNNER_RESTART_MAX_FAILURES: "2",
			RUNNER_RESTART_WINDOW_MS: "1000",
		});
		const result = await waitForExit(runner.child, 5_000);
		const output = runner.getOutput();

		expect(result.code).toBe(75);
		expect(result.signal).toBeNull();
		expect(output.stdout).toContain(
			"restart circuit open; exiting for service supervisor",
		);
		expect(output.stdout).not.toContain("paused until operator restart");
		// CI once counted 3 starts here: a runner clock reading up to a second
		// ahead closed the restart window early and reset the count (#880). The
		// runner's own lines are printed so a repeat shows how it was counted.
		expect(
			(output.stdout.match(/starting hov-router upstream/g) ?? []).length,
			JSON.stringify(output),
		).toBe(2);

		const upstreamRecords = readFileSync(
			join(runner.captureDir, "upstream.json"),
			"utf8",
		)
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as { pid: number });
		const guardRecords = readFileSync(
			join(runner.captureDir, "guard-exits.log"),
			"utf8",
		)
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as { pid: number });
		const processStillExists = (pid: number): boolean => {
			try {
				process.kill(pid, 0);
				return true;
			} catch {
				return false;
			}
		};
		for (const record of [...upstreamRecords, ...guardRecords]) {
			expect(processStillExists(record.pid)).toBe(false);
		}
	}, 10_000);

	test("holds an explicitly requested circuit until an operator TERM", async () => {
		const fixtureDir = tempDir("hov-router-circuit-hold-fixture-");
		const programs = writeGuardExitFixture(fixtureDir, 42);
		const runner = await spawnRunner(programs, {
			// Explicit hold is retained for operator-controlled one-shot fixtures;
			// production auto mode exits for systemd's bounded restart policy.
			INVOCATION_ID: "",
			RUNNER_CIRCUIT_HOLD: "true",
			RUNNER_RESTART_BACKOFF_BASE_MS: "10",
			RUNNER_RESTART_BACKOFF_MAX_MS: "20",
			RUNNER_RESTART_MAX_FAILURES: "2",
			RUNNER_RESTART_WINDOW_MS: "1000",
		});
		await waitForOutput(
			runner,
			"restart circuit open; supervisor paused until operator restart",
			5_000,
		);
		const startsBefore = (
			runner.getOutput().stdout.match(/starting hov-router upstream/g) ?? []
		).length;
		expect(startsBefore).toBe(2);
		expect(runner.child.kill("SIGTERM")).toBe(true);
		const result = await waitForExit(runner.child, 5_000);
		await Bun.sleep(50);
		const output = runner.getOutput();

		expect(result.code).toBe(143);
		expect(
			(output.stdout.match(/starting hov-router upstream/g) ?? []).length,
		).toBe(startsBefore);
		expect(output.stdout).toContain("shutdown requested");
	}, 10_000);

	test("ignores explicit hold under a systemd invocation", async () => {
		const fixtureDir = tempDir("hov-router-circuit-service-override-fixture-");
		const programs = writeGuardExitFixture(fixtureDir, 42);
		const runner = await spawnRunner(programs, {
			INVOCATION_ID: "fixture-invocation",
			RUNNER_CIRCUIT_HOLD: "true",
			RUNNER_RESTART_BACKOFF_BASE_MS: "10",
			RUNNER_RESTART_BACKOFF_MAX_MS: "10",
			RUNNER_RESTART_MAX_FAILURES: "1",
			RUNNER_RESTART_WINDOW_MS: "1000",
		});
		const result = await waitForExit(runner.child, 5_000);
		const output = runner.getOutput();

		expect(result.code).toBe(75);
		expect(output.stdout).toContain(
			"restart circuit open; exiting for service supervisor",
		);
		expect(output.stdout).not.toContain("paused until operator restart");
	}, 10_000);
});

describe("persistent guard memory replacement (real Node guard, mock upstream only)", () => {
	const observeHealth = async (base: string, timeoutMs: number) =>
		(
			await fetch(`${base}/_guard/health`, {
				signal: AbortSignal.timeout(timeoutMs),
			})
		).json();
	test("worker recovery observation bounds a connected but stalled health body", async () => {
		const server = (await import("node:http")).createServer((_req, res) => {
			res.writeHead(200, { "content-type": "application/json" });
			res.write('{"status":');
		});
		await new Promise<void>((resolve) =>
			server.listen(0, "127.0.0.1", resolve),
		);
		try {
			const base = `http://127.0.0.1:${server.address().port}`;
			const outcome = await Promise.race([
				observeHealth(base, 80).then(
					() => "resolved",
					() => "aborted",
				),
				Bun.sleep(300).then(() => "stalled"),
			]);
			expect(outcome).toBe("aborted");
		} finally {
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	});
	async function start(
		extra: Record<string, string> = {},
		guardStartupDelayMs = 0,
	) {
		// Real Node startup hashes executable artifacts before it listens. Loaded
		// CI runners have needed more than the 3.5 s a fixed 5 s window left after
		// a 1.5 s injected delay, so headroom is added on top of the delay. The
		// callers' 30 s test timeouts cover this window, the handoff, and the reap.
		const readyTimeoutMs = guardStartupDelayMs + 10_000;
		const dir = tempDir("hov-router-persistent-fixture-");
		const programs = writeFixturePrograms(dir);
		const startupDelayModule = join(dir, "guard-start-delay.mjs");
		writeFileSync(
			startupDelayModule,
			`if (process.argv[1] === ${JSON.stringify(join(repoRoot, "scripts/hov-router-guard.mjs"))}) await new Promise(resolve => setTimeout(resolve, ${guardStartupDelayMs}));`,
		);
		let source = readFileSync(programs.upstream, "utf8");
		source = source.replace(
			"res.end('{}');",
			"res.end(JSON.stringify({git_sha:existsSync(`${process.env.CAPTURE_DIR}/bad-health`) ? 'wrong-sha' : '01234567'}));",
		);
		// `/hold` stays open until the test calls releaseHold(). It used to end
		// itself after 250 ms, and on a loaded machine the recycle can begin later
		// than that: the guard then drained nothing and reported "absent" (#882).
		source = source.replace(
			"const server = http.createServer((_req, res) => {",
			"const server = http.createServer((_req, res) => { appendFileSync(`${process.env.CAPTURE_DIR}/arrivals.jsonl`, JSON.stringify({pid:process.pid,url:_req.url,method:_req.method})+'\\n'); if (_req.url === '/v1/messages' && _req.headers['x-fixture-recovery']) { res.writeHead(503, {'content-type':'application/json','retry-after':'1','x-hov-router-pool-status':'exhausted'}); res.end('{\"type\":\"error\",\"error\":{\"type\":\"service_unavailable\",\"code\":\"model_pool_exhausted\"}}'); return; } if(_req.url === '/hold') { res.writeHead(200); res.write('first'); const release = setInterval(() => { if (existsSync(`${process.env.CAPTURE_DIR}/release-hold`)) { clearInterval(release); res.end('last'); } }, 5); res.on('close', () => clearInterval(release)); return; }",
		);
		writeFileSync(programs.upstream, source);
		const guardPort = await allocatePort();
		const runner = await spawnRunner(
			{
				upstream: programs.upstream,
				guard: join(repoRoot, "scripts/hov-router-guard.mjs"),
			},
			{
				...rssPolicy({ RUNNER_RSS_POLL_INTERVAL_MS: "20" }),
				RUNNER_PERSISTENT_GUARD: "1",
				NODE_BIN: nodeExecutable,
				// At the fixture's 10 ms health poll, the runner's attempt budget must
				// outlast readyTimeoutMs. Otherwise it gives up first and restarts the
				// stack under the test, which then fails on generation counts instead.
				RUNNER_HEALTH_MAX_ATTEMPTS: String(Math.ceil(readyTimeoutMs / 10)),
				...(guardStartupDelayMs > 0
					? { NODE_OPTIONS: `--import=${startupDelayModule}` }
					: {}),
				GUARD_PORT: String(guardPort),
				GUARD_SOURCE_ID: "0123456789abcdef0123456789abcdef01234567",
				GUARD_TOTAL_DEADLINE_MS: "2000",
				GUARD_SHUTDOWN_GRACE_MS: "2000",
				GUARD_RETRY_ATTEMPT_HEADROOM_MS: "10",
				GUARD_MAX_RECOVERY_SLEEP_MS: "20",
				...extra,
			},
		);
		try {
			await waitForOutput(
				runner,
				"hov-router stack ready",
				Number(extra.FIXTURE_READY_TIMEOUT_MS ?? readyTimeoutMs),
			);
		} catch (error) {
			// start() has not returned its owner yet; callers cannot reach their
			// finally blocks. Reap every owned fixture child on failed readiness.
			await stopRunner(runner);
			expect(runner.child.exitCode).not.toBeNull();
			for (const match of runner
				.getOutput()
				.stdout.matchAll(
					/stopping (?:hov-router guard|hov-router upstream) pid=(\d+)/g,
				))
				expect(existsSync(`/proc/${match[1]}`)).toBe(false);
			throw error;
		}
		return { runner, base: `http://127.0.0.1:${guardPort}` };
	}
	test("managed owner retains backend through selected worker death and terminally reaps workers", async () => {
		const { runner, base } = await start({
			HOV_ROUTER_GUARD_MANAGED_WORKERS: "1",
		});
		let workerPid: number | undefined;
		try {
			const before = await observeHealth(base, 1000);
			workerPid = before.managedWorkers.selected?.pid;
			const live = await observeHealth(base, 1000);
			expect(live.runtime.artifacts.guard.path).toBe(
				join(repoRoot, "scripts/hov-router-guard.mjs"),
			);
			const deploySource = readFileSync(
				join(repoRoot, "scripts/deploy-hov-router.sh"),
				"utf8",
			);
			const stopStart = deploySource.indexOf(
				"restart_with_deploy_stop_grace() {",
			);
			expect(stopStart).toBeGreaterThanOrEqual(0);
			const stopWrapper = deploySource.slice(
				stopStart,
				deploySource.indexOf("\n}\n", stopStart) + 3,
			);
			for (const stale of [false, true]) {
				const health = structuredClone(live);
				if (stale) health.managedWorkers.owner.process.startTime = "0";
				const identity = spawnSync(
					"bash",
					[
						"-c",
						[
							'source "$1"',
							'HEALTH_JSON="$2"; GUARD_HEALTH_URL=fixture; DEPLOY_STOP_GRACE_MS=0',
							'curl() { printf "%s" "$HEALTH_JSON"; }',
							stopWrapper,
							// A no-op restart leaves the listener open, so this verifies the
							// real process identity without stopping or signalling the owner.
							"restart_with_deploy_stop_grace true",
						].join("\n"),
						"identity",
						join(repoRoot, "scripts/deploy-hov-router-lib.sh"),
						JSON.stringify(health),
					],
					{ encoding: "utf8", timeout: 5000 },
				);
				expect(identity.stderr).toBe("");
				expect(identity.status).toBe(0);
				expect(identity.stdout).toContain(
					stale ? "No verified, listening guard" : "gets 0ms to drain",
				);
			}
			workerPid = live.managedWorkers.selected.pid;
			expect(workerPid).not.toBe(live.runtime.process.guardPid);
			process.kill(workerPid, "SIGKILL");
			let replacement;
			let lastObservation: unknown;
			const deadline = Date.now() + 5000;
			while (Date.now() < deadline) {
				try {
					const health = await observeHealth(
						base,
						Math.max(1, Math.min(1000, deadline - Date.now())),
					);
					lastObservation = health;
					if (
						health.managedWorkers.selected?.pid &&
						health.managedWorkers.selected.pid !== workerPid
					) {
						replacement = health;
						break;
					}
				} catch (error) {
					lastObservation = String(error);
				}
				await Bun.sleep(Math.max(0, Math.min(20, deadline - Date.now())));
			}
			expect(
				replacement,
				`worker ${workerPid} recovery: ${JSON.stringify(lastObservation)}`,
			).toBeDefined();
			expect(replacement.runtime.process.guardPid).toBe(
				live.runtime.process.guardPid,
			);
			expect(replacement.runtime.process.upstreamPid).toBe(
				live.runtime.process.upstreamPid,
			);
			expect(generationCount(runner)).toBe(1);
			workerPid = replacement.managedWorkers.selected.pid;
			const response = await fetch(`${base}/api/settings`, {
				signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
			});
			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({ git_sha: "01234567" });
		} finally {
			await stopRunner(runner);
		}
		if (workerPid) expect(existsSync(`/proc/${workerPid}`)).toBe(false);
	}, 30000);

	test("managed watchdog non-quiesce fallback drains held response and reopens replacement", async () => {
		const { runner, base } = await start({
			HOV_ROUTER_GUARD_MANAGED_WORKERS: "1",
			GUARD_MAX_RECOVERY_SLEEP_MS: "1500",
			GUARD_TOTAL_DEADLINE_MS: "6000",
			GUARD_SHUTDOWN_GRACE_MS: "6000",
		});
		try {
			const before = await (await fetch(`${base}/_guard/health`)).json();
			const held = await fetch(`${base}/hold`);
			const body = held.text();
			const sleeper = fetch(`${base}/v1/messages`, {
				method: "POST",
				body: "{}",
				headers: { "x-fixture-recovery": "1" },
			});
			const deadline = Date.now() + 3000;
			let sleeping;
			do {
				sleeping = await (await fetch(`${base}/_guard/health`)).json();
				if (sleeping.recoveryWaits.current === 1) break;
				await Bun.sleep(10);
			} while (Date.now() < deadline);
			expect(sleeping.recoveryWaits.current).toBe(1);
			setRssKiB(runner, 20);
			await waitForOutput(runner, "guard_recycle_begin");
			expect((await fetch(`${base}/api/settings`)).status).toBe(200);
			let inferenceDone = false,
				writeDone = false;
			const waiting = fetch(`${base}/v1/messages`, {
				method: "POST",
				body: "fixture",
			}).then((r) => {
				inferenceDone = true;
				return r;
			});
			const write = fetch(`${base}/api/settings`, {
				method: "PUT",
				body: "{}",
			}).then((r) => {
				writeDone = true;
				return r;
			});
			await Bun.sleep(50);
			expect(inferenceDone).toBe(false);
			expect(writeDone).toBe(false);
			releaseHold(runner);
			expect(await body).toBe("firstlast");
			expect((await sleeper).status).toBe(503);
			expect((await waiting).status).toBe(200);
			expect((await write).status).toBe(200);
			const after = await (await fetch(`${base}/_guard/health`)).json();
			expect(after.lifecycle.generation).toBe(2);
			expect(after.runtime.process.guardPid).toBe(
				before.runtime.process.guardPid,
			);
			expect(after.runtime.process.upstreamPid).not.toBe(
				before.runtime.process.upstreamPid,
			);
			expect(after.managedWorkers.selected.pid).toBe(
				before.managedWorkers.selected.pid,
			);
			const arrivals = readFileSync(
				join(runner.captureDir, "arrivals.jsonl"),
				"utf8",
			)
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line));
			expect(
				arrivals.some(
					(r) =>
						r.url === "/api/settings" &&
						r.method === "GET" &&
						r.pid === before.runtime.process.upstreamPid,
				),
			).toBe(true);
			expect(
				arrivals.filter(
					(r) =>
						r.url === "/v1/messages" &&
						r.pid === after.runtime.process.upstreamPid,
				),
			).toHaveLength(1);
			expect(
				arrivals.some(
					(r) =>
						r.method === "PUT" && r.pid === before.runtime.process.upstreamPid,
				),
			).toBe(false);
		} finally {
			await stopRunner(runner);
		}
	}, 30000);

	test("managed runner reaps stopped serving descendant after owner crash", async () => {
		const { runner, base } = await start({
			HOV_ROUTER_GUARD_MANAGED_WORKERS: "1",
			RUNNER_RESTART_MAX_ATTEMPTS: "1",
		});
		let workerPid: number | undefined;
		try {
			const health = await (await fetch(`${base}/_guard/health`)).json();
			workerPid = health.managedWorkers.selected.pid;
			process.kill(workerPid, "SIGSTOP");
			process.kill(health.runtime.process.guardPid, "SIGKILL");
			const deadline = Date.now() + 4000;
			while (Date.now() < deadline && existsSync(`/proc/${workerPid}`)) {
				const stat = readFileSync(`/proc/${workerPid}/stat`, "utf8");
				if (stat.split(") ")[1].startsWith("Z ")) break;
				await Bun.sleep(20);
			}
			const alive =
				existsSync(`/proc/${workerPid}`) &&
				!readFileSync(`/proc/${workerPid}/stat`, "utf8")
					.split(") ")[1]
					.startsWith("Z ");
			expect(alive).toBe(false);
		} finally {
			if (workerPid) {
				try {
					process.kill(workerPid, "SIGKILL");
				} catch {}
			}
			await stopRunner(runner);
		}
	}, 30000);

	test("failed startup readiness reaps its owned fixture runner", async () => {
		await expect(
			start({ FIXTURE_READY_TIMEOUT_MS: "200" }, 1500),
		).rejects.toThrow("did not emit");
	});
	test("pro-gate round 1 CI (#449): readiness budget outlasts a cold start longer than the old fixed 5 s window", async () => {
		// A 5.1 s injected delay exceeds the former fixed 5000 ms wait on its own,
		// before the guard hashes its executable; the budget must scale with it.
		const { runner } = await start({}, 5100);
		try {
			expect(generationCount(runner)).toBe(1);
			expect(runner.getOutput().stdout).not.toContain("did not become ready");
		} finally {
			await stopRunner(runner);
		}
	}, 30_000);
	test("retains guard pid, drains old work, rotates credentials and reaps old owner before replacement", async () => {
		// Real Node startup hashes executable artifacts before opening the listener.
		// Exercise a cold start longer than the old mock-only one-second budget.
		const { runner, base } = await start({}, 1500);
		try {
			const before = await (await fetch(`${base}/_guard/health`)).json();
			const initialStartCount = generationCount(runner);
			expect(initialStartCount).toBe(1);
			const initialLogLength = runner.getOutput().stdout.length;
			const stream = await fetch(`${base}/hold`);
			const body = stream.text();
			setRssKiB(runner, 20);
			await waitForOutput(runner, "guard_recycle_begin");
			const during = await (await fetch(`${base}/_guard/health`)).json();
			expect(during.lifecycle.state).toBe("draining");
			const next = fetch(`${base}/v1/messages`, {
				method: "POST",
				body: "fixture",
			});
			await waitForGuardWaiting(base, 1);
			releaseHold(runner);
			expect(await body).toBe("firstlast");
			expect((await next).status).toBe(200);
			const after = await (await fetch(`${base}/_guard/health`)).json();
			expect(after.runtime.process.guardPid).toBe(
				before.runtime.process.guardPid,
			);
			expect(after.runtime.process.upstreamPid).not.toBe(
				before.runtime.process.upstreamPid,
			);
			expect(after.lifecycle.generation).toBe(2);
			const starts = readFileSync(
				join(runner.captureDir, "upstream.json"),
				"utf8",
			)
				.trim()
				.split("\n")
				.map((x) => JSON.parse(x));
			try {
				expect(starts).toHaveLength(2);
			} catch (error) {
				// Keep startup retries distinct from replacement attempts. Never print
				// upstream.json: it deliberately captures synthetic credentials.
				const output = runner.getOutput();
				const redact = (value: string) =>
					starts.reduce(
						(text, record) =>
							typeof record.secret === "string"
								? text.replaceAll(record.secret, "[redacted]")
								: text,
						value,
					);
				console.error(
					JSON.stringify({
						event: "persistent_handoff_fixture_failure",
						initialStartCount,
						initialUpstreamPid: before.runtime.process.upstreamPid,
						initialGeneration: before.lifecycle.generation,
						finalUpstreamPid: after.runtime.process.upstreamPid,
						finalGeneration: after.lifecycle.generation,
						startedPids: starts.map((record) => record.pid),
						startupLog: redact(output.stdout.slice(0, initialLogLength)),
						handoffLog: redact(output.stdout.slice(initialLogLength)),
						stderr: redact(output.stderr),
						lifecycle: readFileSync(
							join(runner.captureDir, "lifecycle.log"),
							"utf8",
						),
					}),
				);
				throw error;
			}
			expect(starts[1].secret).not.toBe(starts[0].secret);
			const events = readFileSync(
				join(runner.captureDir, "lifecycle.log"),
				"utf8",
			)
				.trim()
				.split("\n");
			expect(events.indexOf(`upstream-term ${starts[0].pid}`)).toBeLessThan(
				events.indexOf(`upstream-start ${starts[1].pid}`),
			);
			expect(runner.getOutput().stdout).not.toContain(starts[1].secret);
		} finally {
			await stopRunner(runner);
		}
	}, 30_000);
	test("failed replacement remains fenced and retries the same generation within the circuit", async () => {
		const { runner, base } = await start({
			RUNNER_RESTART_BACKOFF_BASE_MS: "500",
			RUNNER_RESTART_BACKOFF_MAX_MS: "500",
		});
		try {
			writeFileSync(join(runner.captureDir, "bad-health"), "1");
			setRssKiB(runner, 20);
			await waitForOutput(
				runner,
				"replacement failed; guard remains available",
			);
			const health = await (await fetch(`${base}/_guard/health`)).json();
			expect(health.lifecycle.state).toBe("absent");
			expect(health.lifecycle.generation).toBe(1);
			expect((await fetch(`${base}/health`)).status).toBe(503);
			rmSync(join(runner.captureDir, "bad-health"));
			await waitForOutput(runner, "guard_recycle_attached");
			expect(
				(await (await fetch(`${base}/_guard/health`)).json()).lifecycle
					.generation,
			).toBe(2);
			expect(generationCount(runner)).toBe(3);
		} finally {
			await stopRunner(runner);
		}
	}, 30_000);
	test("external TERM during a pending drain preserves terminal shutdown and starts no replacement", async () => {
		const { runner, base } = await start();
		const response = await fetch(`${base}/hold`);
		const body = response.text().catch(() => "aborted");
		setRssKiB(runner, 20);
		await waitForOutput(runner, "guard_recycle_begin");
		const exit = waitForExit(runner.child);
		runner.child.kill("SIGTERM");
		await waitForOutput(runner, "shutdown requested");
		releaseHold(runner);
		expect((await exit).code).toBe(143);
		await body;
		expect(generationCount(runner)).toBe(1);
	}, 30_000);
});
