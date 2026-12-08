/**
 * The runner (scripts/run-hov-router.sh) started the way the unit starts
 * it: with the deployment transaction on, the repo's own guard and
 * transaction module, and cwd "/". Only the backend is a stub. It answers
 * /health and exits when a test tells it to.
 *
 * Used by the runner's full-disk tests, and by the driver those tests run on a
 * filesystem with no free block, so nothing here may assume there is space
 * under `state` or `tmp`. What the stub and the wrapper record goes to
 * `scratch`, which is never on the filesystem under test.
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { resolveNodeExecutable } from "./node-runtime";

export const repoRoot = join(import.meta.dir, "..", "..");
export const transactionModule = join(
	repoRoot,
	"scripts",
	"hov-router-deployment-transaction.mjs",
);
const runnerScript = join(repoRoot, "scripts", "run-hov-router.sh");
const READY = "hov-router stack ready";

export interface RunnerLayout {
	/** The stub programs and what they record. Never on the filesystem under test. */
	scratch: string;
	/** HOME, the handoff directory and the pin file. */
	state: string;
	/** The runner's TMPDIR. Not made here: a test may want it missing. */
	tmp: string;
	/** What systemd would pass as RUNTIME_DIRECTORY. Left unset when absent. */
	runtimeDirectory?: string;
}

/** Stop failure is evidence, even when emergency group cleanup succeeds. */
export async function stopRunnerChecked(
	runner: RunnerFixture,
	layout: RunnerLayout,
) {
	const errors: unknown[] = [];
	try {
		await runner.stop();
	} catch (error) {
		errors.push(error);
		try {
			runner.destroy();
		} catch (cleanup) {
			errors.push(cleanup);
		}
		try {
			await runner.waitForExit();
		} catch (cleanup) {
			errors.push(cleanup);
		}
	}
	let survivors = runner.ownedProcesses();
	if (survivors.length) {
		errors.push(
			new Error(
				`owned processes survived ordinary stop: ${survivors.join(", ")}`,
			),
		);
		try {
			runner.destroy();
		} catch (cleanup) {
			errors.push(cleanup);
		}
		const deadline = Date.now() + 5000;
		while (
			(survivors = runner.ownedProcesses()).length &&
			Date.now() < deadline
		)
			await Bun.sleep(20);
		if (survivors.length)
			errors.push(
				new Error(
					`owned scratch processes survived stop: ${survivors.join(", ")}; scratch=${layout.scratch}`,
				),
			);
	}
	if (errors.length === 1) throw errors[0];
	if (errors.length)
		throw new AggregateError(errors, "runner stop and cleanup failed");
}

export interface RunnerFixture {
	child: ChildProcess;
	/** Where the stub backend and the node wrapper write what they did. */
	capture: string;
	handoff: string;
	guardPort: number;
	/** Everything the runner and its children printed, stdout and stderr. */
	output(): string;
	/** How many times `needle` appears in the output. */
	count(needle: string): number;
	/** Resolves once `needle` has appeared `times` times; throws if the runner exits first. */
	waitForOutput(
		needle: string,
		options?: { times?: number; timeoutMs?: number },
	): Promise<void>;
	/** Make the running backend exit with `status`. */
	crashBackend(status?: number): void;
	/**
	 * While set, every backend the runner starts exits with `status` a moment
	 * after it starts, before it listens. `null` lets backends start again.
	 */
	refuseBackendStart(status: number | null): void;
	/**
	 * While set, the transaction command `command` exits with `status` without
	 * running. `null` lets it run again.
	 */
	refuseCommand(command: string, status: number | null): void;
	/**
	 * While set, the transaction command `command` runs and then waits before
	 * it returns, so the runner is still inside that call. `false` lets it
	 * return. Set it before the runner gets to the command.
	 */
	holdCommand(command: string, hold: boolean): void;
	/**
	 * While set, the transaction command `command` runs and then exits with
	 * `status`, the way a write that reached the disk and then failed would.
	 * `null` lets it run as it is.
	 */
	failAfterCommand(command: string, status: number | null): void;
	/** Resolves once the held command (or the `serve-start` phase) is waiting. */
	waitForHeld(command: string, timeoutMs?: number): Promise<void>;
	exited(): { code: number | null; signal: NodeJS.Signals | null } | null;
	waitForExit(
		timeoutMs?: number,
	): Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
	/**
	 * SIGTERM, then the exit. A runner that has said it is ready is sent the
	 * signal only once it has started its deploy listener: see
	 * `waitForListener` in `startRunner`. The observer runs once, and only
	 * if this stop actually waits for a listener receipt.
	 */
	stop(
		timeoutMs?: number,
		onListenerWait?: () => void,
	): Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
	/** What the transaction module's `recover` says about the handoff directory. */
	recover(): { status: number | null; stdout: string; stderr: string };
	/** Kill the runner and everything it started. For a test that failed. */
	destroy(): void;
	ownedProcesses(): number[];
}

async function allocatePorts(count: number): Promise<number[]> {
	const servers = Array.from({ length: count }, () => createServer());
	await Promise.all(
		servers.map(
			(server) =>
				new Promise<void>((resolve, reject) => {
					server.once("error", reject);
					server.listen(0, "127.0.0.1", resolve);
				}),
		),
	);
	const ports = servers.map((server) => {
		const address = server.address();
		if (!address || typeof address === "string")
			throw new Error("failed to allocate a fixture port");
		return address.port;
	});
	await Promise.all(
		servers.map(
			(server) => new Promise<void>((resolve) => server.close(() => resolve())),
		),
	);
	return ports;
}

/**
 * Scoped argv lookup retained for full-disk fixture callers. Never reads
 * process environments; runner cleanup uses captured descendant identities.
 */
export function processesNaming(needle: string): number[] {
	const found: number[] = [];
	for (const entry of readdirSync("/proc")) {
		const pid = Number(entry);
		if (!Number.isInteger(pid) || pid === process.pid) continue;
		for (const file of ["cmdline"]) {
			try {
				if (readFileSync(`/proc/${entry}/${file}`, "utf8").includes(needle)) {
					found.push(pid);
					break;
				}
			} catch {
				// Gone already, or not ours to read.
			}
		}
	}
	return found;
}

export async function startRunner(
	layout: RunnerLayout,
	extraEnv: Record<string, string> = {},
): Promise<RunnerFixture> {
	const node = resolveNodeExecutable();
	const capture = join(layout.scratch, "capture");
	// A layout can be reused; wait only on listeners started by this child.
	const listenerStarts = join(capture, `listener-starts-${randomUUID()}.log`);
	const home = join(layout.state, "home");
	const handoff = join(layout.state, "handoff");
	const pin = join(layout.state, "pin");
	mkdirSync(capture, { recursive: true });
	mkdirSync(home, { recursive: true });
	if (!existsSync(pin)) writeFileSync(pin, "fixture-pin\n");

	// The runner sets its own PATH, so the stub names the Node it runs on.
	const backend = join(layout.scratch, "fake-backend.mjs");
	writeFileSync(
		backend,
		[
			`#!${node}`,
			'import { appendFileSync, existsSync, readFileSync, unlinkSync } from "node:fs";',
			'import http from "node:http";',
			'const port = Number(process.argv[process.argv.indexOf("--port") + 1]);',
			"const capture = process.env.CAPTURE_DIR;",
			"const note = (what) => appendFileSync(`${capture}/lifecycle.log`, `${what} ${process.pid}\\n`);",
			'const status = (file) => Number(readFileSync(file, "utf8").trim() || "1");',
			"const refusal = `${capture}/refuse-backend-start`;",
			"if (existsSync(refusal)) {",
			// Late enough for the runner to have read this process's identity.
			'  note("backend-refused");',
			"  setTimeout(() => process.exit(status(refusal)), 150);",
			"} else {",
			'  note("backend-start");',
			"  const server = http.createServer((_req, res) => { if (_req.url === '/held') { res.writeHead(200, {'content-type':'text/event-stream'}); res.write('first\\n'); const timer=setInterval(()=>{if(existsSync(capture+'/release-stream')) { clearInterval(timer);res.end('last\\n'); }},10);res.on('close',()=>clearInterval(timer)); return; } res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({status:'ok',git_sha:process.env.FIXTURE_DEPLOY_HEALTH === '1' ? process.env.HOV_ROUTER_SOURCE_SHA.slice(0,12) : process.env.HOV_ROUTER_SOURCE_SHA, runtime:{bodyAdmission:{budgetBytes:1073741824,queueLimit:500}},managedIngress:{generation:Number(process.env.HOV_ROUTER_MANAGED_GENERATION),candidateNonce:process.env.HOV_ROUTER_MANAGED_CANDIDATE_NONCE,schemaDigest:process.env.HOV_ROUTER_SCHEMA_DIGEST,timingContract:'v1'}})); });",
			"  server.listen(port, '127.0.0.1');",
			"  const crash = `${capture}/crash-backend`;",
			"  setInterval(() => { if (!existsSync(crash)) return; const code = status(crash); try { unlinkSync(crash); } catch {} note('backend-crash'); process.exit(code); }, 20);",
			"  process.on('SIGTERM', () => { note('backend-term'); server.close(() => process.exit(0)); });",
			"}",
		].join("\n"),
	);
	chmodSync(backend, 0o755);
	if (extraEnv.FIXTURE_QUIESCE_BACKEND === "1") {
		// Same compiled Bun/SQLite owner-lock/quiesce boundary as the backend
		// overlap rehearsal; production managed ingress validates signed binding.
		writeFileSync(
			backend,
			`import { Database } from "bun:sqlite";
import { openSync, closeSync, unlinkSync, existsSync, appendFileSync } from "node:fs";
import { createManagedIngress } from ${JSON.stringify(join(repoRoot, "apps/server/src/managed-ingress.ts"))};
const capture=process.env.CAPTURE_DIR, lock=capture+"/db.owner", owner=openSync(lock,"wx"), db=new Database(capture+"/fixture.db");
db.exec("CREATE TABLE IF NOT EXISTS calls(generation INTEGER,path TEXT,arrived INTEGER)");
const generation=Number(process.env.HOV_ROUTER_MANAGED_GENERATION);
const ingress=createManagedIngress({enabled:true,secret:Buffer.from(process.env.HOV_ROUTER_GUARD_CORRELATION_SECRET,"base64url"),generation,ingressNonce:process.env.HOV_ROUTER_MANAGED_INGRESS_NONCE,candidateNonce:process.env.HOV_ROUTER_MANAGED_CANDIDATE_NONCE,sourceSha:process.env.HOV_ROUTER_SOURCE_SHA});
let quiesced=false;
const server=Bun.serve({hostname:"127.0.0.1",port:Number(process.argv[process.argv.indexOf("--port")+1]),fetch:r=>ingress(r,async req=>{
const path=new URL(req.url).pathname;
if(path==="/health")return Response.json({status:"ok",git_sha:process.env.HOV_ROUTER_SOURCE_SHA,handoff:{protocol:"quiesce-v1",pid:process.pid}});
db.query("INSERT INTO calls VALUES(?,?,?)").run(generation,path,Date.now());
if(path==="/held" || path.startsWith("/held/"))return new Response(new ReadableStream({start(c){const started=Date.now();c.enqueue(new TextEncoder().encode("first\\n"));const timer=setInterval(()=>{if(process.env.FIXTURE_LONG_STREAM === "1")c.enqueue(new TextEncoder().encode("data: heartbeat\\n\\n"));if(existsSync(capture+"/release-stream") || (process.env.FIXTURE_LONG_STREAM === "1" && Date.now()-started>=61000)){clearInterval(timer);c.enqueue(new TextEncoder().encode("last\\n"));c.close();}},process.env.FIXTURE_LONG_STREAM === "1" ? 100 : 10);}}));
return Response.json({status:"ok",generation,pid:process.pid});})});
process.on("SIGUSR2",()=>{if(quiesced)return;quiesced=true;setInterval(()=>{},1000);closeSync(owner);unlinkSync(lock);server.stop(false);appendFileSync(capture+"/lifecycle.log","quiesce "+process.pid+"\\n");});
process.on("SIGTERM",()=>{server.stop(true);db.close();if(!quiesced){closeSync(owner);unlinkSync(lock);}process.exit(0);});`,
		);
	}
	let backendExecutable = backend;
	if (extraEnv.FIXTURE_COMPILED_BACKEND === "1") {
		backendExecutable = join(layout.scratch, "fake-backend");
		const result = spawnSync(
			"bun",
			["build", "--compile", backend, "--outfile", backendExecutable],
			{ encoding: "utf8" },
		);
		if (result.status !== 0)
			throw new Error(`${result.stdout}\n${result.stderr}`);
		chmodSync(backendExecutable, 0o555);
	}

	// Stands in for NODE_BIN so that a test can make one transaction command
	// fail the way a full disk or a refused write would, or keep the runner
	// inside one for as long as the test needs.
	const nodeWrapper = join(layout.scratch, "node-wrapper.sh");
	writeFileSync(
		nodeWrapper,
		[
			"#!/usr/bin/env bash",
			// Every transaction command is noted as it starts. A delay holds one
			// back for that many seconds before it starts.
			'if [[ -n "${2:-}" ]]; then',
			// A test can hold serve before either start receipt is written.
			'\tif [[ "$2" == serve && -f "$CAPTURE_DIR/hold-serve-start" ]]; then',
			'\t\t: >"$CAPTURE_DIR/held-command-serve-start"',
			'\t\tdeadline=$((SECONDS + 15))',
			'\t\twhile [[ ! -f "$CAPTURE_DIR/release-serve-start" ]]; do',
			'\t\t\tif (( SECONDS >= deadline )); then',
			'\t\t\t\tprintf \'%s\\n\' \'fixture: timed out awaiting serve-start release\' >&2',
			'\t\t\t\texit 124',
			'\t\t\tfi',
			'\t\t\tsleep 0.01',
			'\t\tdone',
			'\tfi',
			'	delay="$CAPTURE_DIR/delay-command-$2"',
			'	if [[ -f "$delay" ]]; then sleep "$(<"$delay")"; fi',
			'	printf \'%s\\n\' "$2" >>"$CAPTURE_DIR/started-commands.log"',
			'	if [[ "$2" == serve ]]; then printf \'%s\\n\' "$2" >>"$FIXTURE_LISTENER_STARTS"; fi',
			"fi",
			'refusal="$CAPTURE_DIR/refuse-command-${2:-}"',
			'if [[ -n "${2:-}" && -f "$refusal" ]]; then',
			'	status="$(<"$refusal")"',
			'	printf \'%s\\n\' "$2" >>"$CAPTURE_DIR/refused-commands.log"',
			'	printf \'fixture: %s refused with status %s\\n\' "$2" "$status" >&2',
			'	exit "$status"',
			"fi",
			'after="$CAPTURE_DIR/fail-after-command-${2:-}"',
			'if [[ -n "${2:-}" && -f "$after" ]]; then',
			`	${JSON.stringify(node)} "$@" || true`,
			'	status="$(<"$after")"',
			'	printf \'%s\\n\' "$2" >>"$CAPTURE_DIR/failed-after-commands.log"',
			'	printf \'fixture: %s ran, then failed with status %s\\n\' "$2" "$status" >&2',
			'	exit "$status"',
			"fi",
			// A deploy listener that takes no notice of the first N TERMs it
			// is sent, N being the number in this file. A large N leaves
			// SIGKILL as the only way to end it. It notes its pid once its
			// handler is in place, so a test can wait until a TERM would meet it.
			'if [[ "${2:-}" == serve && -f "$CAPTURE_DIR/serve-ignores-terms" ]]; then',
			`	FIXTURE_IGNORED_TERMS="$(<"$CAPTURE_DIR/serve-ignores-terms")" exec ${JSON.stringify(node)} -e 'let left = Number(process.env.FIXTURE_IGNORED_TERMS); process.on("SIGTERM", () => { if (left-- <= 0) process.exit(0); }); require("node:fs").appendFileSync(process.env.CAPTURE_DIR + "/ignoring-listeners.log", process.pid + "\\n"); setInterval(() => {}, 1 << 30);'`,
			"fi",
			'hold="$CAPTURE_DIR/hold-command-${2:-}"',
			'if [[ -n "${2:-}" && -f "$hold" ]]; then',
			`	${JSON.stringify(node)} "$@"`,
			"	status=$?",
			'	: >"$CAPTURE_DIR/held-command-$2"',
			'	while [[ -f "$hold" ]]; do sleep 0.01; done',
			'	exit "$status"',
			"fi",
			`exec ${JSON.stringify(node)} "$@"`,
		].join("\n"),
	);
	chmodSync(nodeWrapper, 0o755);

	const [guardPort, upstreamPort] = await allocatePorts(2);
	const env: Record<string, string | undefined> = {
		...process.env,
		HOME: home,
		USER: "fixture",
		NODE_BIN: nodeWrapper,
		HOV_ROUTER_BIN: backendExecutable,
		GUARD_SCRIPT: join(repoRoot, "scripts", "hov-router-guard.mjs"),
		GUARD_SOURCE_ID: "a".repeat(40),
		HOV_ROUTER_SOURCE_SHA: "a".repeat(40),
		HOV_ROUTER_GIT_SHA: "a".repeat(40),
		HOV_ROUTER_SCHEMA_DIGEST: "c".repeat(64),
		HOV_ROUTER_PIN_PATH: pin,
		HOV_ROUTER_TRANSACTION_DIR: handoff,
		HOV_ROUTER_UPSTREAM_PORT: String(upstreamPort),
		GUARD_PORT: String(guardPort),
		GUARD_TOTAL_DEADLINE_MS: "10000",
		GUARD_RETRY_ATTEMPT_HEADROOM_MS: "1",
		GUARD_MAX_RECOVERY_SLEEP_MS: "100",
		GUARD_SHUTDOWN_GRACE_MS: "10000",
		GUARD_SHUTDOWN_CUSHION_MS: "100",
		RUNNER_HEALTH_POLL_INTERVAL_MS: "10",
		RUNNER_HEALTH_MAX_ATTEMPTS: "1500",
		RUNNER_HEALTH_STABILITY_DELAY_MS: "0",
		RUNNER_FAILURE_STOP_BUDGET_MS: "5000",
		RUNNER_RESTART_BACKOFF_BASE_MS: "10",
		RUNNER_RESTART_BACKOFF_MAX_MS: "40",
		AI_GATEWAY_TUNNEL_ENABLED: "0",
		AI_GATEWAY_TUNNEL_REQUIRED: "0",
		TMPDIR: layout.tmp,
		CAPTURE_DIR: capture,
		FIXTURE_LISTENER_STARTS: listenerStarts,
		// The unit's values, not whatever this test process happens to carry.
		INVOCATION_ID: undefined,
		RUNNER_PERSISTENT_GUARD: undefined,
		RUNNER_CIRCUIT_HOLD: undefined,
		LOG_LEVEL: undefined,
		HOV_ROUTER_DEPLOYMENT_RUNTIME: undefined,
		RUNTIME_DIRECTORY: layout.runtimeDirectory,
		...extraEnv,
	};

	const child = spawn(
		"bash",
		[extraEnv.FIXTURE_RUNNER_SCRIPT || runnerScript],
		{
			cwd: "/",
			env,
			stdio: ["ignore", "pipe", "pipe"],
			// Its own process group, so a failed test can take all of it down.
			detached: true,
		},
	);
	// Capture descendants while parentage is available. The managed owner uses
	// a separate session; retaining its group catches its workers after reparenting.
	const owned = new Map<number, string>();
	const groups = new Set<number>();
	if (child.pid) groups.add(child.pid);
	const stat = (pid: number) => {
		try {
			const text = readFileSync(`/proc/${pid}/stat`, "utf8");
			const fields = text.slice(text.lastIndexOf(")") + 2).split(" ");
			return {
				state: fields[0],
				parent: Number(fields[1]),
				group: Number(fields[2]),
				start: fields[19],
			};
		} catch {
			return null;
		}
	};
	const captureOwned = () => {
		const queue = child.pid ? [child.pid] : [];
		for (const [pid, start] of owned)
			if (stat(pid)?.start === start) queue.push(pid);
		const visited = new Set<number>();
		while (queue.length) {
			const pid = queue.pop()!;
			if (visited.has(pid)) continue;
			visited.add(pid);
			const identity = stat(pid);
			if (!identity) continue;
			if (owned.has(pid) && owned.get(pid) !== identity.start) continue;
			owned.set(pid, identity.start);
			if (identity.group === pid) groups.add(pid);
			try {
				for (const task of readdirSync(`/proc/${pid}/task`)) {
					const children = readFileSync(
						`/proc/${pid}/task/${task}/children`,
						"utf8",
					).trim();
					if (children) queue.push(...children.split(/\s+/).map(Number));
				}
			} catch {
				/* A descendant exited during capture. */
			}
		}
		for (const entry of readdirSync("/proc")) {
			if (!/^\d+$/.test(entry)) continue;
			const pid = Number(entry),
				identity = stat(pid);
			if (identity && owned.has(identity.group)) {
				const leader = stat(identity.group);
				if (leader && leader.start !== owned.get(identity.group)) continue;
			}
			if (
				identity &&
				groups.has(identity.group) &&
				(!owned.has(pid) || owned.get(pid) === identity.start)
			)
				owned.set(pid, identity.start);
		}
		return [...owned]
			.filter(([pid, start]) => {
				const identity = stat(pid);
				return identity?.start === start && identity.state !== "Z";
			})
			.map(([pid]) => pid);
	};
	const tracking = setInterval(captureOwned, 10);
	captureOwned();
	let output = "";
	child.stdout?.on("data", (chunk) => {
		output += chunk.toString();
	});
	child.stderr?.on("data", (chunk) => {
		output += chunk.toString();
	});
	let exit: { code: number | null; signal: NodeJS.Signals | null } | null =
		null;
	const exitPromise = new Promise<{
		code: number | null;
		signal: NodeJS.Signals | null;
	}>((resolve) => {
		child.once("exit", (code, signal) => {
			captureOwned();
			clearInterval(tracking);
			exit = { code, signal };
			resolve(exit);
		});
	});

	const count = (needle: string) => output.split(needle).length - 1;
	const control = (name: string, value: number | null) => {
		const path = join(capture, name);
		if (value === null) rmSync(path, { force: true });
		else writeFileSync(path, String(value));
	};
	const waitForExit = async (timeoutMs = 20_000) => {
		const result = await Promise.race([
			exitPromise,
			Bun.sleep(timeoutMs).then(() => null),
		]);
		if (!result)
			throw new Error(
				`the runner did not exit in ${timeoutMs} ms:\n${output.slice(-4000)}`,
			);
		return result;
	};
	const listenersStarted = () => {
		if (!existsSync(listenerStarts)) return 0;
		return readFileSync(listenerStarts, "utf8")
			.split("\n")
			.filter((command) => command === "serve").length;
	};
	// Right after "ready" the runner builds what its deploy listener serves in
	// a command substitution, then starts the listener and waits on its
	// children. Bash 5.2 can drop a stop's handler when the signal lands while
	// it parses a command substitution: the runner then exits 2 with its
	// cleanup done (#859). That instant is where a stop sent on "ready" lands,
	// and not where a stop from systemd does, which finds the runner waiting.
	// From the listener's start to that wait the runner expands no command
	// substitution, so the stop is sent once each "ready" has its listener.
	const waitForListener = async (
		timeoutMs: number,
		onListenerWait?: () => void,
	) => {
		const deadline = Date.now() + timeoutMs;
		let notified = false;
		while (!exit && listenersStarted() < count(READY)) {
			if (Date.now() >= deadline)
				throw new Error(
					`the runner said '${READY}' ${count(READY)} time(s) but started its deploy listener ${listenersStarted()} time(s) in ${timeoutMs} ms:\n${output.slice(-4000)}`,
				);
			if (!notified) {
				notified = true;
				onListenerWait?.();
			}
			await Bun.sleep(10);
		}
	};

	return {
		child,
		capture,
		handoff,
		guardPort,
		output: () => output,
		count,
		async waitForOutput(needle, { times = 1, timeoutMs = 20_000 } = {}) {
			const deadline = Date.now() + timeoutMs;
			while (Date.now() < deadline) {
				if (count(needle) >= times) return;
				if (exit)
					throw new Error(
						`the runner exited (${JSON.stringify(exit)}) before '${needle}' appeared ${times} time(s):\n${output.slice(-4000)}`,
					);
				await Bun.sleep(10);
			}
			throw new Error(
				`'${needle}' did not appear ${times} time(s) in ${timeoutMs} ms:\n${output.slice(-4000)}`,
			);
		},
		crashBackend: (status = 1) => control("crash-backend", status),
		refuseBackendStart: (status) => control("refuse-backend-start", status),
		refuseCommand: (command, status) =>
			control(`refuse-command-${command}`, status),
		holdCommand: (command, hold) =>
			control(`hold-command-${command}`, hold ? 1 : null),
		failAfterCommand: (command, status) =>
			control(`fail-after-command-${command}`, status),
		async waitForHeld(command, timeoutMs = 20_000) {
			const held = join(capture, `held-command-${command}`);
			const deadline = Date.now() + timeoutMs;
			while (Date.now() < deadline) {
				if (existsSync(held)) return;
				if (exit)
					throw new Error(
						`the runner exited (${JSON.stringify(exit)}) before it was held in ${command}:\n${output.slice(-4000)}`,
					);
				await Bun.sleep(10);
			}
			throw new Error(
				`the runner was not held in ${command} in ${timeoutMs} ms:\n${output.slice(-4000)}`,
			);
		},
		exited: () => exit,
		waitForExit,
		async stop(timeoutMs = 20_000, onListenerWait) {
			if (!exit) await waitForListener(timeoutMs, onListenerWait);
			if (!exit) child.kill("SIGTERM");
			return waitForExit(timeoutMs);
		},
		recover() {
			const result = spawnSync(node, [transactionModule, "recover", handoff], {
				cwd: "/",
				env: { ...env, NODE_BIN: node } as NodeJS.ProcessEnv,
				encoding: "utf8",
				timeout: 15_000,
			});
			return {
				status: result.status,
				stdout: result.stdout.trim(),
				stderr: result.stderr.trim(),
			};
		},
		destroy() {
			for (const pid of captureOwned()) {
				if (stat(pid)?.start !== owned.get(pid)) continue;
				try {
					process.kill(pid, "SIGKILL");
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
				}
			}
		},
		ownedProcesses: captureOwned,
	};
}
