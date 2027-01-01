import { afterEach, describe, expect, test } from "bun:test";
import { resolveBuildProvenance } from "@hov-router/core";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { allocatePorts } from "./runner-transaction-fixture";

const repoRoot = join(import.meta.dir, "..", "..");
const deployScript = join(repoRoot, "scripts", "deploy-hov-router.sh");
const helperScriptForShell = "scripts/deploy-hov-router-lib.sh";
const runnerScript = join(repoRoot, "scripts", "run-hov-router.sh");
const systemdDocs = join(repoRoot, "docs", "systemd.md");
const deploymentDocs = join(repoRoot, "docs", "deployment.md");
const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "hov-router-deploy-test-"));
	tempDirs.push(dir);
	return dir;
}

function bash(script: string) {
	return Bun.spawnSync(["bash", "-c", script], {
		cwd: repoRoot,
		stdout: "pipe",
		stderr: "pipe",
	});
}
test("immutable guard packaging names the full executable dependency closure", () => {
	const source = readFileSync(deployScript, "utf8");
	for (const name of [
		"admission",
		"config",
		"identity",
		"lifecycle",
		"runtime",
		"owner",
		"worker",
	]) {
		expect(source).toContain(`hov-router-guard-${name}.mjs`);
	}
	expect(source).toContain("hov-router-deployment-transaction.mjs");
});

function bashAt(cwd: string, script: string) {
	return Bun.spawnSync(["bash", "-c", script], {
		cwd,
		stdout: "pipe",
		stderr: "pipe",
	});
}

function gitAt(cwd: string, ...args: string[]) {
	return Bun.spawnSync(["git", ...args], {
		cwd,
		stdout: "pipe",
		stderr: "pipe",
	});
}

function capturedOutput(
	output: Uint8Array | undefined,
	stream: "stdout" | "stderr",
): string {
	if (output === undefined) {
		throw new Error(`command did not capture ${stream}`);
	}
	return output.toString();
}

function expectCommandOk(result: ReturnType<typeof Bun.spawnSync>): void {
	if (result.exitCode !== 0) {
		throw new Error(
			`command failed (${result.exitCode}):\n${capturedOutput(result.stdout, "stdout")}\n${capturedOutput(result.stderr, "stderr")}`,
		);
	}
}

// A bare origin plus a checkout of it whose main carries this branch's deploy
// script and library. `cliVersion` differing from the root's 1.0.0 makes every
// full run refuse at the version gate, before the deploy lock or any sudo.
function createDisposableDeployRepo(options: { cliVersion?: string } = {}): {
	checkout: string;
	remote: string;
} {
	const root = tempDir();
	const remote = join(root, "origin.git");
	const checkout = join(root, "checkout");
	mkdirSync(remote);
	mkdirSync(checkout);
	expectCommandOk(gitAt(remote, "init", "--bare"));
	expectCommandOk(gitAt(checkout, "init", "-b", "main"));
	expectCommandOk(gitAt(checkout, "config", "user.name", "Deploy Test"));
	expectCommandOk(
		gitAt(checkout, "config", "user.email", "deploy-test@example.invalid"),
	);
	mkdirSync(join(checkout, "scripts"));
	copyFileSync(deployScript, join(checkout, "scripts", "deploy-hov-router.sh"));
	copyFileSync(
		join(repoRoot, helperScriptForShell),
		join(checkout, helperScriptForShell),
	);
	writeFileSync(
		join(checkout, "package.json"),
		'{"name":"deploy-fixture","version":"1.0.0"}\n',
	);
	mkdirSync(join(checkout, "apps", "cli"), { recursive: true });
	writeFileSync(
		join(checkout, "apps", "cli", "package.json"),
		`{"name":"deploy-fixture-cli","version":"${options.cliVersion ?? "1.0.0"}"}\n`,
	);
	expectCommandOk(gitAt(checkout, "add", "scripts", "package.json", "apps"));
	expectCommandOk(gitAt(checkout, "commit", "-m", "fixture"));
	expectCommandOk(gitAt(checkout, "remote", "add", "origin", remote));
	expectCommandOk(
		gitAt(
			checkout,
			"push",
			"--set-upstream",
			"origin",
			"refs/heads/main:refs/heads/main",
		),
	);
	return { checkout, remote };
}

function headOf(checkout: string, rev = "HEAD"): string {
	return capturedOutput(
		gitAt(checkout, "rev-parse", rev).stdout,
		"stdout",
	).trim();
}

// Commit a new file on the fixture checkout's main and push it, so origin/main
// moves ahead of whatever was captured before.
function advanceOriginMain(checkout: string, name: string): string {
	writeFileSync(join(checkout, name), `${name}\n`);
	expectCommandOk(gitAt(checkout, "add", name));
	expectCommandOk(gitAt(checkout, "commit", "-m", `advance ${name}`));
	expectCommandOk(gitAt(checkout, "push", "origin", "HEAD:refs/heads/main"));
	return headOf(checkout);
}

// Step 0 snapshots origin/main under $TMPDIR; every run must leave neither
// the worktree registration nor its directory behind.
function expectNoBootstrapLeft(checkout: string, scratch: string): void {
	const worktrees = capturedOutput(
		gitAt(checkout, "worktree", "list", "--porcelain").stdout,
		"stdout",
	);
	expect(worktrees.match(/^worktree /gm)).toHaveLength(1);
	expect(readdirSync(scratch)).toEqual([]);
}

function shellQuote(value: string): string {
	return `'${value.replaceAll("'", `'"'"'`)}'`;
}

function wslUncPath(value: string): string | null {
	const normalized = value.replaceAll("\\", "/");
	const match = normalized.match(
		/^\/{1,2}wsl(?:\.localhost|\$)\/[^/]+(?<linuxPath>\/.*)?$/i,
	);
	if (!match) return null;
	return match.groups?.linuxPath ?? "/";
}

function shellPath(value: string): string {
	if (process.platform !== "win32") return value;
	// Windows Bun exposes a WSL workspace as a UNC path. Passing that path
	// through `bash -c` can collapse its leading `\\` to `\`, which makes
	// wslpath reject it. The UNC components after the distro are already the
	// absolute Linux path, so normalize that form directly. Keep wslpath/cygpath
	// for ordinary Windows drive and network paths.
	const directWslPath = wslUncPath(value);
	if (directWslPath !== null) return directWslPath;
	const quoted = shellQuote(value);
	const result = bash(
		[
			"if command -v wslpath >/dev/null 2>&1; then",
			`  wslpath -a ${quoted}`,
			"elif command -v cygpath >/dev/null 2>&1; then",
			`  cygpath -u ${quoted}`,
			"else",
			'  echo "bash has neither wslpath nor cygpath" >&2',
			"  exit 127",
			"fi",
		].join("\n"),
	);
	if (result.exitCode !== 0) {
		throw new Error(
			`failed to convert Windows path for bash: ${capturedOutput(result.stderr, "stderr").trim()}`,
		);
	}
	const converted = capturedOutput(result.stdout, "stdout").trim();
	if (!converted.startsWith("/")) {
		throw new Error(`bash returned a non-POSIX path: ${converted}`);
	}
	return converted;
}

function bashChildEnv(overrides: Record<string, string>): NodeJS.ProcessEnv {
	const env = { ...process.env, ...overrides };
	if (process.platform === "win32") {
		// Windows' WSL launcher only imports custom variables named in WSLENV.
		// Preserve any caller-provided bridge entries and add this fixture's exact
		// overrides so the runner sees the same environment as a native Linux spawn.
		const bridged = new Set(
			(env.WSLENV ?? "").split(":").filter((entry) => entry.length > 0),
		);
		for (const name of Object.keys(overrides)) bridged.add(name);
		env.WSLENV = [...bridged].join(":");
	}
	return env;
}

async function startGatewayFixture(rawResponse: string): Promise<{
	port: number;
	close: () => Promise<void>;
}> {
	const server = createServer((socket) => {
		// Respond once and hang up, matching the fixture's `Connection: close`.
		// This fixture never reads the request bytes, so the accepted socket
		// stays paused with buffered input and the peer's FIN is never observed:
		// no `end`, no `close`, and `server.close()` in the teardown waits for
		// this connection until the test times out. That is Node's behaviour and,
		// since Bun 1.4.0 stopped auto-resuming accepted sockets, Bun's too.
		// Destroy in the flush callback instead of relying on the read side.
		socket.end(rawResponse, () => socket.destroy());
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => resolve());
	});
	const address = server.address();
	if (!address || typeof address === "string") {
		server.close();
		throw new Error("failed to start gateway fixture");
	}
	return {
		port: address.port,
		close: () =>
			new Promise<void>((resolve, reject) => {
				server.close((error) => (error ? reject(error) : resolve()));
			}),
	};
}

function gatewayHttpResponse(status: number): string {
	const body =
		status === 401
			? '{"type":"auth_error","error":{"message":"No API key provided"}}'
			: "{}";
	return [
		`HTTP/1.1 ${status} Fixture`,
		"Content-Type: application/json",
		`Content-Length: ${Buffer.byteLength(body)}`,
		"Connection: close",
		"",
		body,
	].join("\r\n");
}

async function runRunnerGatewayProbe(
	port: number,
	required = true,
): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
	const [upstreamPort, guardPort] = await allocatePorts(2);
	const child = spawn(
		"bash",
		["-c", `exec bash ${shellQuote(shellPath(runnerScript))}`],
		{
			cwd: repoRoot,
			env: bashChildEnv({
				HOV_ROUTER_BIN: "/bin/false",
				GUARD_SCRIPT: "/bin/true",
				NODE_BIN: "/bin/true",
				HOV_ROUTER_UPSTREAM_PORT: String(upstreamPort),
				GUARD_PORT: String(guardPort),
				AI_GATEWAY_TUNNEL_ENABLED: "1",
				AI_GATEWAY_TUNNEL_REQUIRED: required ? "1" : "0",
				AI_GATEWAY_LOCAL_PORT: String(port),
				// This helper probes the tunnel admission boundary with deliberately
				// inert child binaries. Keep each probe one-shot so the suite does not
				// spend its timeout budget exercising the production restart policy.
				RUNNER_RESTART_MAX_FAILURES: "1",
				RUNNER_RESTART_BACKOFF_BASE_MS: "0",
				RUNNER_RESTART_BACKOFF_MAX_MS: "0",
				RUNNER_CIRCUIT_HOLD: "false",
				// If the local probe is rejected, make the attempted SSH child fail
				// locally and immediately instead of touching the network.
				AI_GATEWAY_SSH_HOST: "-Z",
			}),
			stdio: ["ignore", "pipe", "pipe"],
		},
	);
	let stdout = "";
	let stderr = "";
	child.stdout.on("data", (chunk) => {
		stdout += chunk.toString();
	});
	child.stderr.on("data", (chunk) => {
		stderr += chunk.toString();
	});
	try {
		const exitCode = await Promise.race([
			new Promise<number | null>((resolve) => child.once("exit", resolve)),
			Bun.sleep(5_000).then(() => {
				throw new Error(
					`runner gateway probe timed out:\n${stdout}\n${stderr}`,
				);
			}),
		]);
		return { exitCode, stdout, stderr };
	} finally {
		if (child.exitCode === null && child.signalCode === null) {
			child.kill("SIGKILL");
		}
	}
}

async function waitFor(
	predicate: () => boolean,
	timeoutMs: number,
	message: string | (() => string),
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() >= deadline) {
			throw new Error(typeof message === "function" ? message() : message);
		}
		await Bun.sleep(10);
	}
}

function repoRootDeployTestArtifacts(): string[] {
	return readdirSync(repoRoot)
		.filter(
			(name) =>
				name.includes("hov-router-deploy-test-") &&
				name.endsWith("pin.rendered.conf"),
		)
		.sort();
}

function sha256Of(path: string): string {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

// render_systemd_pin computes digests from the staged guard/policy/runner
// files at render time, so any test invoking it needs real, existing files
// at those paths, even when the test itself does not care about the
// resulting digest values.
function writeDigestFixtures(dir: string): {
	guard: string;
	policy: string;
	runner: string;
} {
	const guard = join(dir, "hov-router-guard.mjs");
	const policy = join(dir, "hov-router-guard-policy.mjs");
	const runner = join(dir, "run-hov-router.sh");
	writeFileSync(guard, "// guard fixture\n");
	writeFileSync(policy, "// policy fixture\n");
	writeFileSync(runner, "#!/usr/bin/env bash\n# runner fixture\n");
	return { guard, policy, runner };
}

function schemaDigestPaths(scriptSource: string): string[] {
	const list = /for\s*\(\s*const\s+p\s+of\s+\[([^\]]*)\]/.exec(scriptSource);
	if (!list) {
		throw new Error("schema digest path list not found in deploy script");
	}
	return [...list[1].matchAll(/["']([^"']+)["']/g)].map((m) => m[1]);
}

describe("schema digest input list", () => {
	test("names only files that exist in the repository", () => {
		const paths = schemaDigestPaths(
			readFileSync(join(repoRoot, helperScriptForShell), "utf8"),
		);

		expect(paths).toContain("packages/database/src/migrations.ts");
		for (const path of paths) {
			expect(existsSync(join(repoRoot, path))).toBe(true);
		}
	});

	test("extraction sees a path that names a missing file", () => {
		const paths = schemaDigestPaths(
			'for(const p of ["packages/database/src/migrations.ts","packages/database/src/no-such-file.ts"]){}',
		);

		expect(paths.filter((p) => !existsSync(join(repoRoot, p)))).toEqual([
			"packages/database/src/no-such-file.ts",
		]);
	});
});

describe("systemd documentation contracts", () => {
	test("keeps StartLimit directives in the Unit section", () => {
		for (const path of [systemdDocs, deploymentDocs]) {
			const source = readFileSync(path, "utf8");
			const unitStart = source.indexOf("[Unit]");
			const serviceStart = source.indexOf("[Service]", unitStart + 1);
			const interval = source.indexOf(
				"StartLimitIntervalSec=300",
				unitStart + 1,
			);
			const burst = source.indexOf("StartLimitBurst=5", unitStart + 1);

			expect(unitStart).toBeGreaterThanOrEqual(0);
			expect(serviceStart).toBeGreaterThan(unitStart);
			expect(interval).toBeGreaterThan(unitStart);
			expect(interval).toBeLessThan(serviceStart);
			expect(burst).toBeGreaterThan(unitStart);
			expect(burst).toBeLessThan(serviceStart);
			expect(source).not.toContain("Restart=always");
			expect(source).not.toContain("StartLimitIntervalSec=120");
			expect(source).toContain("RUNNER_FAILURE_STOP_BUDGET_MS");
		}
	});
});

describe("render_systemd_pin", () => {
	test("renders the complete production RSS recycle tuple", () => {
		const source = readFileSync(join(repoRoot, helperScriptForShell), "utf8");
		for (const line of [
			"Environment=RUNNER_RSS_THRESHOLD_BYTES=4294967296",
			"Environment=RUNNER_RSS_POLL_INTERVAL_MS=60000",
			"Environment=RUNNER_RSS_MIN_UPTIME_MS=1800000",
			"Environment=RUNNER_RSS_CONSECUTIVE_SAMPLES=5",
			"Environment=RUNNER_RSS_RECYCLE_COOLDOWN_MS=3600000",
			"Environment=RUNNER_RSS_MAX_RECYCLES=8",
			"Environment=RUNNER_RSS_RECYCLE_WINDOW_MS=86400000",
		])
			expect(source).toContain(line);
	});

	test("verifies every rendered RSS tuple line before restarting production", () => {
		const deploySource = readFileSync(deployScript, "utf8");
		for (const line of [
			"Environment=RUNNER_RSS_THRESHOLD_BYTES=4294967296",
			"Environment=RUNNER_RSS_POLL_INTERVAL_MS=60000",
			"Environment=RUNNER_RSS_MIN_UPTIME_MS=1800000",
			"Environment=RUNNER_RSS_CONSECUTIVE_SAMPLES=5",
			"Environment=RUNNER_RSS_RECYCLE_COOLDOWN_MS=3600000",
			"Environment=RUNNER_RSS_MAX_RECYCLES=8",
			"Environment=RUNNER_RSS_RECYCLE_WINDOW_MS=86400000",
		]) {
			expect(deploySource).toContain(`"${line}"`);
		}
	});
	// A deploy that renders one budget and then verifies a different literal
	// aborts after the build, mid-pin-swap. That is exactly how the 1 GiB
	// app-admission pin shipped broken: the renderer moved, the post-render
	// verification list did not, and the failure only surfaced against the real
	// systemd unit. Keep the two literal lists tied together here.
	test("verifies every body-policy line it renders", () => {
		const renderer = readFileSync(join(repoRoot, helperScriptForShell), "utf8");
		const deployer = readFileSync(deployScript, "utf8");
		const renderedBodyPolicyLines = [
			...renderer.matchAll(
				/"(Environment=(?:GUARD_MAX_REQUEST_BODY_BYTES|GUARD_MAX_BUFFERED_REQUEST_BODY_BYTES|HOV_ROUTER_MAX_BUFFERED_REQUEST_BODY_BYTES|HOV_ROUTER_MAX_BODY_ADMISSION_QUEUE)=\d+)"/g,
			),
		].map((match) => match[1]);

		expect(renderedBodyPolicyLines).toHaveLength(4);
		for (const line of renderedBodyPolicyLines) {
			expect(deployer).toContain(`"${line}"`);
		}
	});

	test("renders only deploy-owned content, removes stale managed values, and is byte-idempotent", () => {
		const dir = tempDir();
		const input = join(dir, "pin.conf");
		const output = join(dir, "pin.rendered.conf");
		// The digest lines are computed from the staged files at render time, so
		// the guard, policy, and runner arguments must be real, existing files
		// (as they are in the real deploy flow, by the time render_systemd_pin
		// runs). The binary argument is not hashed by this function; it stays a
		// symbolic path.
		const {
			guard: guardScript,
			policy: guardPolicyScript,
			runner: runnerScriptFixture,
		} = writeDigestFixtures(dir);
		writeFileSync(
			input,
			[
				"# Comments outside the managed block are tolerated but not retained.",
				"",
				"# BEGIN hov-router managed deployment",
				"[Service]",
				"Environment=KEEP_ME=unchanged",
				"Environment=HOV_ROUTER_BIN=/old/bin",
				"Environment=GUARD_SCRIPT=/old/guard.mjs",
				"Environment=GUARD_SCRIPT=/duplicate/guard.mjs",
				"Environment=GUARD_SHA256=oldguardsha",
				"Environment=GUARD_POLICY_SHA256=oldpolicysha",
				"Environment=RUNNER_SHA256=oldrunnersha",
				"Environment=GUARD_TOTAL_DEADLINE_MS=900000",
				"Environment=OPERATOR_OVERRIDE=must-not-survive",
				"KillMode=control-group",
				"TimeoutStopSec=999s",
				"ExecStart=/home/will/legacy-runner.sh",
				"# END hov-router managed deployment",
				"",
				"; A systemd semicolon comment is also tolerated.",
			].join("\n"),
		);

		const result = bash(
			[
				`source ${shellQuote(helperScriptForShell)}`,
				`render_systemd_pin ${shellQuote(shellPath(input))} ${shellQuote(shellPath(output))} /new/bin ${shellQuote(shellPath(runnerScriptFixture))} ${shellQuote(shellPath(guardScript))} abc123 pool-exhaustion-finite-recovery-v1 ${shellQuote(shellPath(guardPolicyScript))}`,
			].join("\n"),
		);

		expect(repoRootDeployTestArtifacts()).toEqual([]);
		expect(capturedOutput(result.stderr, "stderr")).toBe("");
		expect(result.exitCode).toBe(0);
		expect(readFileSync(output, "utf8")).toBe(
			[
				"# BEGIN hov-router managed deployment",
				"[Unit]",
				"StartLimitIntervalSec=300s",
				"StartLimitBurst=5",
				"[Service]",
				"Environment=KEEP_ME=unchanged",
				"Environment=OPERATOR_OVERRIDE=must-not-survive",
				"Environment=HOV_ROUTER_BIN=/new/bin",
				"Environment=GUARD_ACCEPTED_CAP_MS=1470000",
				"Environment=HOV_ROUTER_MANAGED_TIMING=1",
				"Environment=HOV_ROUTER_GUARD_MANAGED_WORKERS=1",
				`Environment=HOV_ROUTER_WORKER_PATH=${dir}/hov-router-guard-worker.mjs`,
				"Environment=HOV_ROUTER_WORKER_SOURCE_SHA=abc123",
				"Environment=HOV_ROUTER_DISTRIBUTION=v1:startupbros-managed-source",
				"Environment=HOV_ROUTER_PRODUCER=startupbros",
				"Environment=HOV_ROUTER_ARTIFACT_MODE=managed-source",
				"Environment=HOV_ROUTER_GIT_SHA=abc123",
				"Environment=HOV_ROUTER_GIT_REF=refs/heads/main",
				"Environment=HOV_ROUTER_SOURCE_SHA=abc123",
				"Environment=HOV_ROUTER_SOURCE_REF=refs/heads/main",
				`Environment=GUARD_SCRIPT=${guardScript}`,
				"Environment=GUARD_SOURCE_ID=abc123",
				"Environment=GUARD_POLICY_ID=pool-exhaustion-finite-recovery-v1",
				`Environment=GUARD_SHA256=${sha256Of(guardScript)}`,
				`Environment=GUARD_POLICY_SHA256=${sha256Of(guardPolicyScript)}`,
				`Environment=RUNNER_SHA256=${sha256Of(runnerScriptFixture)}`,
				"Environment=GUARD_MAX_REQUEST_BODY_BYTES=33554432",
				"Environment=GUARD_MAX_BUFFERED_REQUEST_BODY_BYTES=268435456",
				"Environment=HOV_ROUTER_MAX_BUFFERED_REQUEST_BODY_BYTES=1073741824",
				"Environment=HOV_ROUTER_MAX_BODY_ADMISSION_QUEUE=500",
				"Environment=GUARD_TOTAL_DEADLINE_MS=600000",
				"Environment=GUARD_RETRY_ATTEMPT_HEADROOM_MS=30000",
				"Environment=GUARD_MAX_RECOVERY_SLEEP_MS=120000",
				"Environment=GUARD_MAX_RECOVERY_WAITS=12",
				"Environment=GUARD_SHUTDOWN_GRACE_MS=600000",
				"Environment=RUNNER_FAILURE_STOP_BUDGET_MS=30000",
				"Environment=RUNNER_RSS_THRESHOLD_BYTES=4294967296",
				"Environment=RUNNER_RSS_POLL_INTERVAL_MS=60000",
				"Environment=RUNNER_RSS_MIN_UPTIME_MS=1800000",
				"Environment=RUNNER_RSS_CONSECUTIVE_SAMPLES=5",
				"Environment=RUNNER_RSS_RECYCLE_COOLDOWN_MS=3600000",
				"Environment=RUNNER_RSS_MAX_RECYCLES=8",
				"Environment=RUNNER_RSS_RECYCLE_WINDOW_MS=86400000",
				"KillMode=mixed",
				"TimeoutStopSec=720s",
				"Restart=on-failure",
				"RestartSec=5s",
				"RestartPreventExitStatus=143 78",
				"RuntimeDirectory=hov-router",
				"RuntimeDirectoryMode=0700",
				"RuntimeDirectoryPreserve=restart",
				"NotifyAccess=all",
				"FileDescriptorStoreMax=2",
				"ExecStart=",
				`ExecStart=${runnerScriptFixture}`,
				"# END hov-router managed deployment",
				"",
			].join("\n"),
		);

		const secondOutput = join(dir, "pin.second-render.conf");
		const second = bash(
			[
				`source ${shellQuote(helperScriptForShell)}`,
				`render_systemd_pin ${shellQuote(shellPath(output))} ${shellQuote(shellPath(secondOutput))} /new/bin ${shellQuote(shellPath(runnerScriptFixture))} ${shellQuote(shellPath(guardScript))} abc123 pool-exhaustion-finite-recovery-v1 ${shellQuote(shellPath(guardPolicyScript))}`,
			].join("\n"),
		);
		expect(second.exitCode).toBe(0);
		expect(readFileSync(secondOutput, "utf8")).toBe(
			readFileSync(output, "utf8"),
		);
		expect(readFileSync(output, "utf8")).toContain(
			"Environment=KEEP_ME=unchanged",
		);
		expect(readFileSync(output, "utf8")).toContain(
			"Environment=OPERATOR_OVERRIDE=must-not-survive",
		);
		expect(readFileSync(output, "utf8")).not.toContain(
			"HOV_ROUTER_GUARD_CORRELATION_SECRET",
		);
	});

	test("preserves unrelated assignments from mixed Environment directives", () => {
		const dir = tempDir();
		const input = join(dir, "pin.conf");
		const output = join(dir, "pin.rendered.conf");
		const { guard, policy, runner } = writeDigestFixtures(dir);
		writeFileSync(
			input,
			[
				"# BEGIN hov-router managed deployment",
				"[Service]",
				'Environment="NODE_OPTIONS=--max-old-space-size=4096" "HOV_ROUTER_MAX_BODY_ADMISSION_QUEUE=400" "HTTP_PROXY=http://proxy.example"',
				"# END hov-router managed deployment",
				"",
			].join("\n"),
		);

		const result = bash(
			[
				`source ${shellQuote(helperScriptForShell)}`,
				`render_systemd_pin ${shellQuote(shellPath(input))} ${shellQuote(shellPath(output))} /new/bin ${shellQuote(shellPath(runner))} ${shellQuote(shellPath(guard))} abc123 policy-v1 ${shellQuote(shellPath(policy))}`,
			].join("\n"),
		);

		expect(result.exitCode).toBe(0);
		const rendered = readFileSync(output, "utf8");
		expect(rendered).toContain(
			'Environment="NODE_OPTIONS=--max-old-space-size=4096" "HTTP_PROXY=http://proxy.example"',
		);
		expect(rendered).not.toContain("HOV_ROUTER_MAX_BODY_ADMISSION_QUEUE=400");
		expect(rendered).toContain(
			"Environment=HOV_ROUTER_MAX_BODY_ADMISSION_QUEUE=500",
		);
	});

	test("preserves only final effective unowned assignments after resets and excludes stale Docker provenance", () => {
		const dir = tempDir();
		const input = join(dir, "pin.conf");
		const output = join(dir, "pin.rendered.conf");
		const secondOutput = join(dir, "pin.second-rendered.conf");
		const { guard, policy, runner } = writeDigestFixtures(dir);
		writeFileSync(
			input,
			[
				"# BEGIN hov-router managed deployment",
				"[Service]",
				'Environment=HTTP_PROXY=http://before.example "KEEP=before reset" HOV_ROUTER_VERSION=v3.5.65 HOV_ROUTER_BUILD_DATE=2026-08-01',
				"Environment=HOV_ROUTER_CHECKOUT_SHA=checkout HOV_ROUTER_EVENT_SHA=event HOV_ROUTER_TAG_SHA=tag",
				"Environment=",
				'Environment="HTTP_PROXY=http://after.example" \\',
				"  'KEEP=after reset' \"CONTINUED=raw spelling\"",
				'Environment=HTTP_PROXY=http://final.example "KEEP=final value"',
				"# END hov-router managed deployment",
				"",
			].join("\n"),
		);

		const render = (source: string, target: string) =>
			bash(
				[
					`source ${shellQuote(helperScriptForShell)}`,
					`render_systemd_pin ${shellQuote(shellPath(source))} ${shellQuote(shellPath(target))} /new/bin ${shellQuote(shellPath(runner))} ${shellQuote(shellPath(guard))} abc123 policy-v1 ${shellQuote(shellPath(policy))}`,
				].join("\n"),
			);

		const first = render(input, output);
		expect(first.exitCode).toBe(0);
		const rendered = readFileSync(output, "utf8");
		expect(rendered).toContain('Environment="CONTINUED=raw spelling"');
		expect(rendered).toContain(
			'Environment=HTTP_PROXY=http://final.example "KEEP=final value"',
		);
		for (const stale of [
			"HTTP_PROXY=http://before.example",
			"KEEP=before reset",
			"HTTP_PROXY=http://after.example",
			"KEEP=after reset",
			"HOV_ROUTER_VERSION=v3.5.65",
			"HOV_ROUTER_BUILD_DATE=2026-08-01",
			"HOV_ROUTER_CHECKOUT_SHA=checkout",
			"HOV_ROUTER_EVENT_SHA=event",
			"HOV_ROUTER_TAG_SHA=tag",
		]) {
			expect(rendered).not.toContain(stale);
		}

		const second = render(output, secondOutput);
		expect(second.exitCode).toBe(0);
		expect(readFileSync(secondOutput, "utf8")).toBe(rendered);
	});

	test("treats quoted empty Environment directives as resets", () => {
		const dir = tempDir();
		const input = join(dir, "pin.conf");
		const output = join(dir, "pin.rendered.conf");
		const { guard, policy, runner } = writeDigestFixtures(dir);
		writeFileSync(
			input,
			[
				"# BEGIN hov-router managed deployment",
				"[Service]",
				"Environment=BEFORE_RESET=old",
				'Environment=""',
				"Environment=AFTER_DOUBLE_RESET=must-not-survive",
				"Environment=''",
				"Environment=AFTER_SINGLE_RESET=survives",
				"# END hov-router managed deployment",
				"",
			].join("\n"),
		);

		const result = bash(
			[
				`source ${shellQuote(helperScriptForShell)}`,
				`render_systemd_pin ${shellQuote(shellPath(input))} ${shellQuote(shellPath(output))} /new/bin ${shellQuote(shellPath(runner))} ${shellQuote(shellPath(guard))} abc123 policy-v1 ${shellQuote(shellPath(policy))}`,
			].join("\n"),
		);

		expect(result.exitCode).toBe(0);
		const rendered = readFileSync(output, "utf8");
		expect(rendered).toContain("Environment=AFTER_SINGLE_RESET=survives");
		expect(rendered).not.toContain("BEFORE_RESET=old");
		expect(rendered).not.toContain("AFTER_DOUBLE_RESET=must-not-survive");
	});

	test("ignores comments within Environment continuations", () => {
		const dir = tempDir();
		const input = join(dir, "pin.conf");
		const output = join(dir, "pin.rendered.conf");
		const { guard, policy, runner } = writeDigestFixtures(dir);
		writeFileSync(
			input,
			[
				"# BEGIN hov-router managed deployment",
				"[Service]",
				"Environment=HTTP_PROXY=http://proxy.example \\",
				"  # This comment must not terminate the continuation.",
				'  "KEEP=continued value"',
				"# END hov-router managed deployment",
				"",
			].join("\n"),
		);

		const result = bash(
			[
				`source ${shellQuote(helperScriptForShell)}`,
				`render_systemd_pin ${shellQuote(shellPath(input))} ${shellQuote(shellPath(output))} /new/bin ${shellQuote(shellPath(runner))} ${shellQuote(shellPath(guard))} abc123 policy-v1 ${shellQuote(shellPath(policy))}`,
			].join("\n"),
		);

		expect(result.exitCode).toBe(0);
		const rendered = readFileSync(output, "utf8");
		expect(rendered).toContain(
			'Environment=HTTP_PROXY=http://proxy.example "KEEP=continued value"',
		);
		expect(rendered).not.toContain("This comment must not terminate");
	});

	test("classifies escaped Environment names while retaining their raw spelling", () => {
		const dir = tempDir();
		const input = join(dir, "pin.conf");
		const output = join(dir, "pin.rendered.conf");
		const { guard, policy, runner } = writeDigestFixtures(dir);
		writeFileSync(
			input,
			[
				"# BEGIN hov-router managed deployment",
				"[Service]",
				"Environment=HTTP_PROXY\\x3dhttp://proxy.example HTTPS_PROXY\\075http://secure-proxy.example HOV_ROUTER_BIN\\x3d/stale/bin",
				"# END hov-router managed deployment",
				"",
			].join("\n"),
		);

		const result = bash(
			[
				`source ${shellQuote(helperScriptForShell)}`,
				`render_systemd_pin ${shellQuote(shellPath(input))} ${shellQuote(shellPath(output))} /new/bin ${shellQuote(shellPath(runner))} ${shellQuote(shellPath(guard))} abc123 policy-v1 ${shellQuote(shellPath(policy))}`,
			].join("\n"),
		);

		expect(result.exitCode).toBe(0);
		const rendered = readFileSync(output, "utf8");
		expect(rendered).toContain(
			"Environment=HTTP_PROXY\\x3dhttp://proxy.example HTTPS_PROXY\\075http://secure-proxy.example",
		);
		expect(rendered).not.toContain("HOV_ROUTER_BIN\\x3d/stale/bin");
	});

	test("accepts documented C escapes without changing raw tokens", () => {
		const dir = tempDir();
		const input = join(dir, "pin.conf");
		const output = join(dir, "pin.rendered.conf");
		const { guard, policy, runner } = writeDigestFixtures(dir);
		const escapes = [
			"a",
			"b",
			"f",
			"n",
			"r",
			"t",
			"v",
			"\\",
			'"',
			"'",
			"s",
			"040",
			"101",
		];
		const assignments = escapes.map(
			(escape, index) => `ESCAPE_${index}=\\${escape}`,
		);
		writeFileSync(
			input,
			[
				"# BEGIN hov-router managed deployment",
				"[Service]",
				`Environment=${assignments.join(" ")}`,
				"# END hov-router managed deployment",
				"",
			].join("\n"),
		);

		const result = bash(
			[
				`source ${shellQuote(helperScriptForShell)}`,
				`render_systemd_pin ${shellQuote(shellPath(input))} ${shellQuote(shellPath(output))} /new/bin ${shellQuote(shellPath(runner))} ${shellQuote(shellPath(guard))} abc123 policy-v1 ${shellQuote(shellPath(policy))}`,
			].join("\n"),
		);

		expect(result.exitCode).toBe(0);
		expect(readFileSync(output, "utf8")).toContain(
			`Environment=${assignments.join(" ")}`,
		);
	});

	test("rejects malformed C escapes in Environment directives", () => {
		for (const invalid of ["\\x", "\\x3g", "\\08", "\\q"]) {
			const dir = tempDir();
			const input = join(dir, "pin.conf");
			const output = join(dir, "pin.rendered.conf");
			const { guard, policy, runner } = writeDigestFixtures(dir);
			writeFileSync(
				input,
				[
					"# BEGIN hov-router managed deployment",
					"[Service]",
					`Environment=HTTP_PROXY${invalid}http://proxy.example`,
					"# END hov-router managed deployment",
					"",
				].join("\n"),
			);

			const result = bash(
				[
					`source ${shellQuote(helperScriptForShell)}`,
					`render_systemd_pin ${shellQuote(shellPath(input))} ${shellQuote(shellPath(output))} /new/bin ${shellQuote(shellPath(runner))} ${shellQuote(shellPath(guard))} abc123 policy-v1 ${shellQuote(shellPath(policy))}`,
				].join("\n"),
			);

			expect(result.exitCode).toBe(2);
			expect(capturedOutput(result.stderr, "stderr")).toContain(
				"invalid systemd Environment directive: invalid escape",
			);
		}
	});

	test("does not preserve the deployment-owned update channel from mixed Environment directives", () => {
		const dir = tempDir();
		const input = join(dir, "pin.conf");
		const output = join(dir, "pin.rendered.conf");
		const { guard, policy, runner } = writeDigestFixtures(dir);
		writeFileSync(
			input,
			[
				"# BEGIN hov-router managed deployment",
				"[Service]",
				'Environment="NODE_OPTIONS=--max-old-space-size=4096" \'HOV_ROUTER_UPDATE_CHANNEL=nightly\' "HTTP_PROXY=http://proxy.example"',
				"# END hov-router managed deployment",
				"",
			].join("\n"),
		);

		const result = bash(
			[
				`source ${shellQuote(helperScriptForShell)}`,
				`render_systemd_pin ${shellQuote(shellPath(input))} ${shellQuote(shellPath(output))} /new/bin ${shellQuote(shellPath(runner))} ${shellQuote(shellPath(guard))} abc123 policy-v1 ${shellQuote(shellPath(policy))}`,
			].join("\n"),
		);

		expect(result.exitCode).toBe(0);
		const rendered = readFileSync(output, "utf8");
		expect(rendered).toContain(
			'Environment="NODE_OPTIONS=--max-old-space-size=4096" "HTTP_PROXY=http://proxy.example"',
		);
		expect(rendered).not.toContain("HOV_ROUTER_UPDATE_CHANNEL=nightly");
	});

	test("leaves correlation credential generation to the restart-scoped runner", () => {
		const deploySource = readFileSync(deployScript, "utf8");

		expect(deploySource).toContain("run-hov-router.sh");
		expect(deploySource).not.toMatch(
			/Environment=.*HOV_ROUTER_GUARD_CORRELATION_SECRET/,
		);
		expect(deploySource).not.toMatch(
			/HOV_ROUTER_GUARD_CORRELATION_SECRET=[A-Za-z0-9_-]+/,
		);
	});

	test("rejects meaningful unmanaged content with an actionable operator-policy migration error", () => {
		const dir = tempDir();
		const input = join(dir, "50-pinned-build.conf");
		const output = join(dir, "pin.rendered.conf");
		const { guard, policy, runner } = writeDigestFixtures(dir);
		writeFileSync(
			input,
			[
				"# legacy unowned pin",
				"[Service]",
				"Environment=HOV_ROUTER_BIN=/stale/bin",
				"ExecStart=/stale/runner",
				"",
			].join("\n"),
		);

		const mutationLog = join(dir, "systemd-mutation.log");
		const result = bash(
			[
				`source ${shellQuote(helperScriptForShell)}`,
				`if render_systemd_pin ${shellQuote(shellPath(input))} ${shellQuote(shellPath(output))} /new/bin ${shellQuote(shellPath(runner))} ${shellQuote(shellPath(guard))} abc123 policy-v1 ${shellQuote(shellPath(policy))}; then`,
				`  printf mutation >${shellQuote(shellPath(mutationLog))}`,
				"else",
				"  exit $?",
				"fi",
			].join("\n"),
		);

		expect(result.exitCode).toBe(1);
		expect(capturedOutput(result.stderr, "stderr")).toContain(
			"contains unmanaged systemd configuration outside",
		);
		expect(capturedOutput(result.stderr, "stderr")).toContain(
			"line 2: [Service]",
		);
		expect(capturedOutput(result.stderr, "stderr")).toContain(
			"Migrate operator policy to a later drop-in",
		);
		expect(capturedOutput(result.stderr, "stderr")).toContain(
			"90-operator-policy.conf",
		);
		expect(existsSync(output)).toBe(false);
		expect(existsSync(mutationLog)).toBe(false);
	});

	test("fails clearly when a digest input file does not exist", () => {
		const dir = tempDir();
		const input = join(dir, "pin.conf");
		const output = join(dir, "pin.rendered.conf");
		writeFileSync(input, "# deploy-owned placeholder\n");

		const result = bash(
			[
				`source ${shellQuote(helperScriptForShell)}`,
				`render_systemd_pin ${shellQuote(shellPath(input))} ${shellQuote(shellPath(output))} /new/bin /missing/runner.sh /missing/guard.mjs abc123 pool-exhaustion-finite-recovery-v1 /missing/policy.mjs`,
			].join("\n"),
		);

		expect(result.exitCode).not.toBe(0);
		expect(capturedOutput(result.stderr, "stderr")).toContain(
			"sha256_file requires one existing file",
		);
	});

	test("accepts an empty or comment-only legacy file and replaces it from scratch", () => {
		const dir = tempDir();
		const input = join(dir, "pin.conf");
		const output = join(dir, "pin.rendered.conf");
		const { guard, policy, runner } = writeDigestFixtures(dir);
		writeFileSync(input, "\n  # deployment note\n\t; another comment\n\n");

		const result = bash(
			[
				`source ${shellQuote(helperScriptForShell)}`,
				`render_systemd_pin ${shellQuote(shellPath(input))} ${shellQuote(shellPath(output))} /new/bin ${shellQuote(shellPath(runner))} ${shellQuote(shellPath(guard))} abc123 policy-v1 ${shellQuote(shellPath(policy))}`,
			].join("\n"),
		);

		expect(result.exitCode).toBe(0);
		const rendered = readFileSync(output, "utf8");
		expect(rendered.startsWith("# BEGIN hov-router managed deployment\n")).toBe(
			true,
		);
		expect(rendered).not.toContain("deployment note");
		expect(rendered).not.toContain("another comment");
		expect(rendered).toContain("Environment=GUARD_TOTAL_DEADLINE_MS=600000");
		expect(rendered).toContain(
			"Environment=GUARD_RETRY_ATTEMPT_HEADROOM_MS=30000",
		);
		expect(rendered).toContain(
			"Environment=GUARD_MAX_RECOVERY_SLEEP_MS=120000",
		);
		expect(rendered).toContain("Environment=GUARD_SHUTDOWN_GRACE_MS=600000");
		expect(rendered).toContain(
			"Environment=RUNNER_FAILURE_STOP_BUDGET_MS=30000",
		);
		expect(rendered).toContain("KillMode=mixed");
		expect(rendered).toContain("TimeoutStopSec=720s");
	});

	test("rejects duplicate or unbalanced ownership markers", () => {
		const dir = tempDir();
		const input = join(dir, "pin.conf");
		const output = join(dir, "pin.rendered.conf");
		const { guard, policy, runner } = writeDigestFixtures(dir);
		writeFileSync(
			input,
			[
				"# BEGIN hov-router managed deployment",
				"[Service]",
				"# BEGIN hov-router managed deployment",
				"# END hov-router managed deployment",
			].join("\n"),
		);

		const result = bash(
			[
				`source ${shellQuote(helperScriptForShell)}`,
				`render_systemd_pin ${shellQuote(shellPath(input))} ${shellQuote(shellPath(output))} /new/bin ${shellQuote(shellPath(runner))} ${shellQuote(shellPath(guard))} abc123 policy-v1 ${shellQuote(shellPath(policy))}`,
			].join("\n"),
		);

		expect(result.exitCode).not.toBe(0);
		expect(capturedOutput(result.stderr, "stderr")).toContain(
			"invalid managed marker structure",
		);
	});
});

describe("deployment provenance pin", () => {
	test("renders an exact managed-source identity and leaves a restored legacy pin unproven", () => {
		const dir = tempDir();
		const input = join(dir, "legacy.conf");
		const output = join(dir, "rendered.conf");
		const { guard, policy, runner } = writeDigestFixtures(dir);
		writeFileSync(input, "# legacy pin without provenance\n");
		const result = bash(
			[
				`source ${shellQuote(helperScriptForShell)}`,
				`render_systemd_pin ${shellQuote(shellPath(input))} ${shellQuote(shellPath(output))} /new/bin ${shellQuote(shellPath(runner))} ${shellQuote(shellPath(guard))} abcdef1234567890abcdef1234567890abcdef12 policy-v1 ${shellQuote(shellPath(policy))}`,
			].join("\n"),
		);
		expect(result.exitCode).toBe(0);
		const rendered = readFileSync(output, "utf8");
		for (const line of [
			"Environment=HOV_ROUTER_DISTRIBUTION=v1:startupbros-managed-source",
			"Environment=HOV_ROUTER_PRODUCER=startupbros",
			"Environment=HOV_ROUTER_ARTIFACT_MODE=managed-source",
			"Environment=HOV_ROUTER_GIT_SHA=abcdef1234567890abcdef1234567890abcdef12",
			"Environment=HOV_ROUTER_GIT_REF=refs/heads/main",
			"Environment=HOV_ROUTER_SOURCE_SHA=abcdef1234567890abcdef1234567890abcdef12",
			"Environment=HOV_ROUTER_SOURCE_REF=refs/heads/main",
		])
			expect(rendered).toContain(line);

		const legacy = resolveBuildProvenance({
			HOV_ROUTER_GIT_SHA: "abcdef1234567890abcdef1234567890abcdef12",
			HOV_ROUTER_GIT_REF: "refs/heads/main",
		});
		expect(legacy).toMatchObject({
			proven: false,
			reason: "unknown_distribution",
		});
	});
});

describe("configured_systemd_environment_value", () => {
	test("reads the last plain, quoted, or escaped numeric operator value", () => {
		const dir = tempDir();
		const pin = join(dir, "pin.conf");
		writeFileSync(
			pin,
			[
				"[Service]",
				"Environment=GUARD_TOTAL_DEADLINE_MS=600000",
				'Environment="GUARD_TOTAL_DEADLINE_MS=900000"',
				"Environment=GUARD_TOTAL_DEADLINE_MS\\075950000",
				"",
			].join("\n"),
		);
		const result = bash(
			[
				`source ${shellQuote(helperScriptForShell)}`,
				`configured_systemd_environment_value ${shellQuote(shellPath(pin))} GUARD_TOTAL_DEADLINE_MS`,
			].join("\n"),
		);
		expect(result.exitCode).toBe(0);
		expect(capturedOutput(result.stdout, "stdout").trim()).toBe("950000");
	});

	test("matches systemd Service-section, reset, continuation, and last-wins semantics", () => {
		const dir = tempDir();
		const pin = join(dir, "pin.conf");
		writeFileSync(
			pin,
			[
				"[Unit]",
				"  Environment='GUARD_TOTAL_DEADLINE_MS=111111'",
				"[Service]",
				"  Environment=KEEP=before 'GUARD_TOTAL_DEADLINE_MS=700000' OTHER=value",
				'  Environment="GUARD_TOTAL_DEADLINE_MS=800000" \\',
				"    'GUARD_SHUTDOWN_GRACE_MS=800000'",
				"  Environment=",
				"  Environment='KEEP=after reset' \\",
				"    \"GUARD_TOTAL_DEADLINE_MS=900000\" 'GUARD_SHUTDOWN_GRACE_MS=900000'",
				"  Environment=GUARD_TOTAL_DEADLINE_MS=950000",
				"  Environment='GUARD_TOTAL_DEADLINE_MS=900000'",
				"[Install]",
				"Environment=GUARD_TOTAL_DEADLINE_MS=222222",
				"",
			].join("\n"),
		);
		const result = bash(
			[
				`source ${shellQuote(helperScriptForShell)}`,
				`configured_systemd_environment_value ${shellQuote(shellPath(pin))} GUARD_TOTAL_DEADLINE_MS`,
				`configured_systemd_environment_value ${shellQuote(shellPath(pin))} GUARD_SHUTDOWN_GRACE_MS`,
			].join("\n"),
		);
		expect(result.exitCode).toBe(0);
		expect(capturedOutput(result.stdout, "stdout").trim().split("\n")).toEqual([
			"900000",
			"900000",
		]);
	});
});

describe("validate_deployment_timing", () => {
	test("accepts the safe defaults, lower silence ceilings, and named serialization", () => {
		for (const [deadline, headroom, maxSleep, grace, timeout, expected] of [
			[
				"600000",
				"30000",
				"120000",
				"600000",
				"720s",
				[
					"guard_total_deadline_ms=600000",
					"guard_retry_attempt_headroom_ms=30000",
					"guard_max_recovery_sleep_ms=120000",
					"guard_shutdown_grace_ms=600000",
					"guard_max_recovery_waits=12",
					"stop_timeout_ms=720000",
					"guard_max_request_body_bytes=33554432",
					"guard_max_buffered_request_body_bytes=268435456",
					"body_admission_budget_bytes=268435456",
					"body_admission_queue_limit=500",
				].join("\n"),
			],
			[
				"900000",
				"45000",
				"90000",
				"900000",
				"17min",
				[
					"guard_total_deadline_ms=900000",
					"guard_retry_attempt_headroom_ms=45000",
					"guard_max_recovery_sleep_ms=90000",
					"guard_shutdown_grace_ms=900000",
					"guard_max_recovery_waits=12",
					"stop_timeout_ms=1020000",
					"guard_max_request_body_bytes=33554432",
					"guard_max_buffered_request_body_bytes=268435456",
					"body_admission_budget_bytes=268435456",
					"body_admission_queue_limit=500",
				].join("\n"),
			],
		] as const) {
			const dir = tempDir();
			const pin = join(dir, "pin.conf");
			writeFileSync(
				pin,
				[
					"[Service]",
					"Environment=GUARD_MAX_REQUEST_BODY_BYTES=33554432",
					"Environment=GUARD_MAX_BUFFERED_REQUEST_BODY_BYTES=268435456",
					"Environment=HOV_ROUTER_MAX_BUFFERED_REQUEST_BODY_BYTES=268435456",
					"Environment=HOV_ROUTER_MAX_BODY_ADMISSION_QUEUE=500",
					`Environment=GUARD_TOTAL_DEADLINE_MS=${deadline}`,
					`Environment=GUARD_RETRY_ATTEMPT_HEADROOM_MS=${headroom}`,
					`Environment=GUARD_MAX_RECOVERY_SLEEP_MS=${maxSleep}`,
					"Environment=GUARD_MAX_RECOVERY_WAITS=12",
					`Environment=GUARD_SHUTDOWN_GRACE_MS=${grace}`,
					"Environment=RUNNER_RSS_THRESHOLD_BYTES=4294967296",
					"Environment=RUNNER_RSS_POLL_INTERVAL_MS=60000",
					"Environment=RUNNER_RSS_MIN_UPTIME_MS=1800000",
					"Environment=RUNNER_RSS_CONSECUTIVE_SAMPLES=5",
					"Environment=RUNNER_RSS_RECYCLE_COOLDOWN_MS=3600000",
					"Environment=RUNNER_RSS_MAX_RECYCLES=8",
					"Environment=RUNNER_RSS_RECYCLE_WINDOW_MS=86400000",
					"KillMode=mixed",
					`TimeoutStopSec=${timeout}`,
					"",
				].join("\n"),
			);
			const result = bash(
				[
					`source ${shellQuote(helperScriptForShell)}`,
					`validate_deployment_timing ${shellQuote(shellPath(pin))}`,
				].join("\n"),
			);
			expect(result.exitCode).toBe(0);
			expect(capturedOutput(result.stdout, "stdout").trim()).toBe(expected);
		}
	});

	test.each([
		"120001",
		"180000",
		"0",
		"malformed",
	])("rejects max recovery silence %s even when the deadline is larger", (maxSleep) => {
		const dir = tempDir();
		const pin = join(dir, "pin.conf");
		writeFileSync(
			pin,
			[
				"[Service]",
				"Environment=GUARD_TOTAL_DEADLINE_MS=900000",
				"Environment=GUARD_RETRY_ATTEMPT_HEADROOM_MS=30000",
				`Environment=GUARD_MAX_RECOVERY_SLEEP_MS=${maxSleep}`,
				"Environment=GUARD_MAX_RECOVERY_WAITS=12",
				"Environment=GUARD_SHUTDOWN_GRACE_MS=900000",
				"KillMode=mixed",
				"TimeoutStopSec=17min",
			].join("\n"),
		);
		const result = bash(
			`source ${shellQuote(helperScriptForShell)}\nvalidate_deployment_timing ${shellQuote(shellPath(pin))}`,
		);
		expect(result.exitCode).not.toBe(0);
	});

	test("rejects a rendered policy with a missing recovery silence ceiling", () => {
		const dir = tempDir();
		const pin = join(dir, "pin.conf");
		writeFileSync(
			pin,
			[
				"[Service]",
				"Environment=GUARD_MAX_REQUEST_BODY_BYTES=33554432",
				"Environment=GUARD_MAX_BUFFERED_REQUEST_BODY_BYTES=268435456",
				"Environment=HOV_ROUTER_MAX_BUFFERED_REQUEST_BODY_BYTES=268435456",
				"Environment=HOV_ROUTER_MAX_BODY_ADMISSION_QUEUE=500",
				"Environment=GUARD_TOTAL_DEADLINE_MS=600000",
				"Environment=GUARD_RETRY_ATTEMPT_HEADROOM_MS=30000",
				"Environment=GUARD_MAX_RECOVERY_WAITS=12",
				"Environment=GUARD_SHUTDOWN_GRACE_MS=600000",
				"KillMode=mixed",
				"TimeoutStopSec=720s",
			].join("\n"),
		);
		const result = bash(
			`source ${shellQuote(helperScriptForShell)}\nvalidate_deployment_timing ${shellQuote(shellPath(pin))}`,
		);
		expect(result.exitCode).not.toBe(0);
		expect(capturedOutput(result.stderr, "stderr")).toContain(
			"missing RUNNER_RSS_THRESHOLD_BYTES",
		);
	});

	test("rejects unsafe deadline, drain, kill mode, or stop timeout", () => {
		for (const lines of [
			[
				"Environment=GUARD_TOTAL_DEADLINE_MS=120000",
				"Environment=GUARD_SHUTDOWN_GRACE_MS=600000",
				"KillMode=mixed",
				"TimeoutStopSec=720s",
			],
			[
				"Environment=GUARD_TOTAL_DEADLINE_MS=600000",
				"Environment=GUARD_SHUTDOWN_GRACE_MS=75000",
				"KillMode=mixed",
				"TimeoutStopSec=720s",
			],
			[
				"Environment=GUARD_TOTAL_DEADLINE_MS=600000",
				"Environment=GUARD_SHUTDOWN_GRACE_MS=600000",
				"KillMode=control-group",
				"TimeoutStopSec=720s",
			],
			[
				"Environment=GUARD_TOTAL_DEADLINE_MS=600000",
				"Environment=GUARD_SHUTDOWN_GRACE_MS=600000",
				"KillMode=mixed",
				"TimeoutStopSec=619s",
			],
			[
				"Environment=GUARD_TOTAL_DEADLINE_MS=900000",
				"Environment=GUARD_SHUTDOWN_GRACE_MS=600000",
				"KillMode=mixed",
				"TimeoutStopSec=1020s",
			],
			[
				"Environment=GUARD_TOTAL_DEADLINE_MS=600000",
				"Environment=GUARD_RETRY_ATTEMPT_HEADROOM_MS=600000",
				"Environment=GUARD_SHUTDOWN_GRACE_MS=600000",
				"KillMode=mixed",
				"TimeoutStopSec=720s",
			],
			[
				"Environment=GUARD_TOTAL_DEADLINE_MS=600000",
				"Environment=GUARD_RETRY_ATTEMPT_HEADROOM_MS=550000",
				"Environment=GUARD_SHUTDOWN_GRACE_MS=600000",
				"KillMode=mixed",
				"TimeoutStopSec=720s",
			],
		] as const) {
			const dir = tempDir();
			const pin = join(dir, "pin.conf");
			writeFileSync(
				pin,
				[
					"[Service]",
					"Environment=GUARD_RETRY_ATTEMPT_HEADROOM_MS=30000",
					"Environment=GUARD_MAX_RECOVERY_SLEEP_MS=120000",
					"Environment=GUARD_MAX_RECOVERY_WAITS=12",
					...lines,
					"",
				].join("\n"),
			);
			const result = bash(
				[
					`source ${shellQuote(helperScriptForShell)}`,
					`validate_deployment_timing ${shellQuote(shellPath(pin))}`,
				].join("\n"),
			);
			expect(result.exitCode).not.toBe(0);
		}
	});
});

describe("effective systemd policy validation", () => {
	function writeSystemctlMock(dir: string): { binDir: string; log: string } {
		const binDir = join(dir, "bin");
		const log = join(dir, "systemctl.log");
		mkdirSync(binDir);
		const mock = join(binDir, "systemctl");
		writeFileSync(
			mock,
			[
				"#!/usr/bin/env bash",
				'printf \'systemctl:%s\\n\' "$*" >>"$HOV_ROUTER_TEST_SYSTEMCTL_LOG"',
				'if [[ "$*" == *"daemon-reload"* ]]; then exit 0; fi',
				'if [[ "$*" == *"--property=KillMode"* ]]; then printf \'%s\\n\' "$HOV_ROUTER_TEST_KILL_MODE"; exit 0; fi',
				'if [[ "$*" == *"--property=TimeoutStopUSec"* ]]; then printf \'%s\\n\' "$HOV_ROUTER_TEST_TIMEOUT"; exit 0; fi',
				'if [[ "$*" == *"--property=StartLimitIntervalUSec"* ]]; then printf \'%s\\n\' "${HOV_ROUTER_TEST_START_LIMIT_INTERVAL_SEC:-300s}"; exit 0; fi',
				'if [[ "$*" == *"--property=StartLimitBurst"* ]]; then printf \'%s\\n\' "${HOV_ROUTER_TEST_START_LIMIT_BURST:-5}"; exit 0; fi',
				'if [[ "$*" == *"--property=RestartUSec"* ]]; then printf \'%s\\n\' "${HOV_ROUTER_TEST_RESTART_SEC:-5s}"; exit 0; fi',
				'if [[ "$*" == *"--property=RestartPreventExitStatus"* ]]; then printf \'%s\\n\' "${HOV_ROUTER_TEST_RESTART_PREVENT_EXIT_STATUS:-143 78}"; exit 0; fi',
				'if [[ "$*" == *"--property=Restart"* ]]; then printf \'%s\\n\' "${HOV_ROUTER_TEST_RESTART:-on-failure}"; exit 0; fi',
				'if [[ "$*" == *"--property=Environment"* ]]; then',
				'  environment="$HOV_ROUTER_TEST_ENVIRONMENT"',
				'  if [[ "${HOV_ROUTER_TEST_OMIT_FAILURE_STOP_BUDGET:-0}" != "1" && "$environment" != *"RUNNER_FAILURE_STOP_BUDGET_MS="* ]]; then environment="$environment RUNNER_FAILURE_STOP_BUDGET_MS=${HOV_ROUTER_TEST_FAILURE_STOP_BUDGET:-30000}"; fi',
				"  printf '%s\\n' \"$environment\"",
				"  exit 0",
				"fi",
				"exit 2",
				"",
			].join("\n"),
		);
		chmodSync(mock, 0o755);
		writeFileSync(log, "");
		return { binDir, log };
	}

	test("requires the daemon-reloaded effective policy, including environment", () => {
		const dir = tempDir();
		const { binDir, log } = writeSystemctlMock(dir);
		const base = [
			`export PATH=${shellQuote(shellPath(binDir))}:$PATH`,
			`export HOV_ROUTER_TEST_SYSTEMCTL_LOG=${shellQuote(shellPath(log))}`,
			"export HOV_ROUTER_TEST_KILL_MODE=mixed",
			"export HOV_ROUTER_TEST_TIMEOUT=12min",
			"export HOV_ROUTER_TEST_ENVIRONMENT='KEEP=1 GUARD_MAX_REQUEST_BODY_BYTES=33554432 GUARD_MAX_BUFFERED_REQUEST_BODY_BYTES=268435456 HOV_ROUTER_MAX_BUFFERED_REQUEST_BODY_BYTES=268435456 HOV_ROUTER_MAX_BODY_ADMISSION_QUEUE=500 GUARD_TOTAL_DEADLINE_MS=600000 GUARD_RETRY_ATTEMPT_HEADROOM_MS=30000 GUARD_MAX_RECOVERY_SLEEP_MS=120000 GUARD_MAX_RECOVERY_WAITS=12 GUARD_SHUTDOWN_GRACE_MS=600000 RUNNER_RSS_THRESHOLD_BYTES=4294967296 RUNNER_RSS_POLL_INTERVAL_MS=60000 RUNNER_RSS_MIN_UPTIME_MS=1800000 RUNNER_RSS_CONSECUTIVE_SAMPLES=5 RUNNER_RSS_RECYCLE_COOLDOWN_MS=3600000 RUNNER_RSS_MAX_RECYCLES=8 RUNNER_RSS_RECYCLE_WINDOW_MS=86400000'",
			`source ${shellQuote(helperScriptForShell)}`,
		];
		const calls = join(dir, "environment-parses");
		const good = bash(
			[
				...base,
				`node() { if [[ $1 == - && $2 == *KEEP=1* ]]; then printf x >> ${shellQuote(shellPath(calls))}; fi; command node "$@"; }`,
				`export HOV_ROUTER_TEST_ENVIRONMENT='GUARD_MAX_RECOVERY_WAITS=0 '"$HOV_ROUTER_TEST_ENVIRONMENT"' "NOTE=not GUARD_MAX_RECOVERY_WAITS=1"'`,
				"validate_effective_systemd_policy hov-router.service",
			].join("\n"),
		);
		expect(good.exitCode).toBe(0);
		expect(readFileSync(calls, "utf8")).toBe("x");
		for (const failure of [
			`export HOV_ROUTER_TEST_ENVIRONMENT="$HOV_ROUTER_TEST_ENVIRONMENT GUARD_ACCEPTED_CAP_MS="`,
			`export HOV_ROUTER_TEST_ENVIRONMENT="$HOV_ROUTER_TEST_ENVIRONMENT"' "unterminated'`,
			`node() { command node "$@"; return 9; }`,
		]) {
			const rejected = bash(
				[...base, failure, "validate_effective_systemd_policy hov-router.service"].join("\n"),
			);
			expect(rejected.exitCode).not.toBe(0);
		}
		expect(capturedOutput(good.stdout, "stdout")).toContain(
			"guard_max_recovery_sleep_ms=120000",
		);
		expect(capturedOutput(good.stdout, "stdout")).toContain(
			"guard_max_recovery_waits=12",
		);
		expect(capturedOutput(good.stdout, "stdout")).toContain(
			"runner_failure_stop_budget_ms=30000",
		);

		for (const restart of ["always", "no"] as const) {
			const invalidRestart = bash(
				[
					...base,
					`export HOV_ROUTER_TEST_RESTART=${shellQuote(restart)}`,
					"validate_effective_systemd_policy hov-router.service",
				].join("\n"),
			);
			expect(invalidRestart.exitCode).not.toBe(0);
		}
		for (const [interval, burst] of [
			["299999999", "5"],
			["300000000", "6"],
		] as const) {
			const invalidStartLimit = bash(
				[
					...base,
					`export HOV_ROUTER_TEST_START_LIMIT_INTERVAL_SEC=${interval === "299999999" ? "299s" : "300s"}`,
					`export HOV_ROUTER_TEST_START_LIMIT_BURST=${burst}`,
					"validate_effective_systemd_policy hov-router.service",
				].join("\n"),
			);
			expect(invalidStartLimit.exitCode).not.toBe(0);
		}

		const safeOperatorOverride = bash(
			[
				...base,
				"export HOV_ROUTER_TEST_TIMEOUT='17min'",
				"export HOV_ROUTER_TEST_ENVIRONMENT='GUARD_MAX_REQUEST_BODY_BYTES=16777216 GUARD_MAX_BUFFERED_REQUEST_BODY_BYTES=33554432 HOV_ROUTER_MAX_BUFFERED_REQUEST_BODY_BYTES=268435456 HOV_ROUTER_MAX_BODY_ADMISSION_QUEUE=500 GUARD_TOTAL_DEADLINE_MS=900000 GUARD_RETRY_ATTEMPT_HEADROOM_MS=45000 GUARD_MAX_RECOVERY_SLEEP_MS=90000 GUARD_MAX_RECOVERY_WAITS=20 GUARD_SHUTDOWN_GRACE_MS=900000 RUNNER_RSS_THRESHOLD_BYTES=4294967296 RUNNER_RSS_POLL_INTERVAL_MS=60000 RUNNER_RSS_MIN_UPTIME_MS=1800000 RUNNER_RSS_CONSECUTIVE_SAMPLES=5 RUNNER_RSS_RECYCLE_COOLDOWN_MS=3600000 RUNNER_RSS_MAX_RECYCLES=8 RUNNER_RSS_RECYCLE_WINDOW_MS=86400000'",
				"validate_effective_systemd_policy hov-router.service",
			].join("\n"),
		);
		expect(safeOperatorOverride.exitCode).toBe(0);
		expect(capturedOutput(safeOperatorOverride.stdout, "stdout")).toContain(
			"guard_max_recovery_sleep_ms=90000",
		);
		expect(capturedOutput(safeOperatorOverride.stdout, "stdout")).toContain(
			"guard_max_recovery_waits=20",
		);

		for (const maxSleep of ["120001", "180000", "0", "malformed"]) {
			const invalidRecoverySilence = bash(
				[
					...base,
					`export HOV_ROUTER_TEST_ENVIRONMENT='GUARD_TOTAL_DEADLINE_MS=900000 GUARD_RETRY_ATTEMPT_HEADROOM_MS=45000 GUARD_MAX_RECOVERY_SLEEP_MS=${maxSleep} GUARD_MAX_RECOVERY_WAITS=12 GUARD_SHUTDOWN_GRACE_MS=900000'`,
					"export HOV_ROUTER_TEST_TIMEOUT='17min'",
					"validate_effective_systemd_policy hov-router.service",
				].join("\n"),
			);
			expect(invalidRecoverySilence.exitCode).not.toBe(0);
		}

		const missingRecoveryWaits = bash(
			[
				...base,
				"export HOV_ROUTER_TEST_ENVIRONMENT='GUARD_TOTAL_DEADLINE_MS=600000 GUARD_RETRY_ATTEMPT_HEADROOM_MS=30000 GUARD_MAX_RECOVERY_SLEEP_MS=120000 GUARD_SHUTDOWN_GRACE_MS=600000'",
				"validate_effective_systemd_policy hov-router.service",
			].join("\n"),
		);
		expect(missingRecoveryWaits.exitCode).not.toBe(0);

		const missingFailureStopBudget = bash(
			[
				...base,
				"export HOV_ROUTER_TEST_OMIT_FAILURE_STOP_BUDGET=1",
				"validate_effective_systemd_policy hov-router.service",
			].join("\n"),
		);
		expect(missingFailureStopBudget.exitCode).not.toBe(0);

		for (const budget of ["0", "120001", "malformed"]) {
			const invalidFailureStopBudget = bash(
				[
					...base,
					`export HOV_ROUTER_TEST_FAILURE_STOP_BUDGET=${shellQuote(budget)}`,
					"validate_effective_systemd_policy hov-router.service",
				].join("\n"),
			);
			expect(invalidFailureStopBudget.exitCode).not.toBe(0);
		}

		const missingRecoverySilence = bash(
			[
				...base,
				"export HOV_ROUTER_TEST_ENVIRONMENT='GUARD_TOTAL_DEADLINE_MS=600000 GUARD_RETRY_ATTEMPT_HEADROOM_MS=30000 GUARD_MAX_RECOVERY_WAITS=12 GUARD_SHUTDOWN_GRACE_MS=600000'",
				"validate_effective_systemd_policy hov-router.service",
			].join("\n"),
		);
		expect(missingRecoverySilence.exitCode).not.toBe(0);

		const infeasibleRecoverySilence = bash(
			[
				...base,
				"export HOV_ROUTER_TEST_ENVIRONMENT='GUARD_TOTAL_DEADLINE_MS=600000 GUARD_RETRY_ATTEMPT_HEADROOM_MS=550000 GUARD_MAX_RECOVERY_SLEEP_MS=60000 GUARD_MAX_RECOVERY_WAITS=12 GUARD_SHUTDOWN_GRACE_MS=600000'",
				"validate_effective_systemd_policy hov-router.service",
			].join("\n"),
		);
		expect(infeasibleRecoverySilence.exitCode).not.toBe(0);

		const overridden = bash(
			[
				...base,
				"export HOV_ROUTER_TEST_TIMEOUT='10min'",
				"validate_effective_systemd_policy hov-router.service",
			].join("\n"),
		);
		expect(overridden.exitCode).not.toBe(0);

		const missingHeadroom = bash(
			[
				...base,
				"export HOV_ROUTER_TEST_ENVIRONMENT='GUARD_TOTAL_DEADLINE_MS=600000 GUARD_SHUTDOWN_GRACE_MS=600000'",
				"validate_effective_systemd_policy hov-router.service",
			].join("\n"),
		);
		expect(missingHeadroom.exitCode).not.toBe(0);
	});

	test("rejects missing, noninteger, out-of-range, and inconsistent effective body policies", () => {
		const dir = tempDir();
		const { binDir, log } = writeSystemctlMock(dir);
		const base = [
			`export PATH=${shellQuote(shellPath(binDir))}:$PATH`,
			`export HOV_ROUTER_TEST_SYSTEMCTL_LOG=${shellQuote(shellPath(log))}`,
			"export HOV_ROUTER_TEST_KILL_MODE=mixed",
			"export HOV_ROUTER_TEST_TIMEOUT=12min",
			`source ${shellQuote(helperScriptForShell)}`,
		];
		const safe =
			"GUARD_MAX_REQUEST_BODY_BYTES=33554432 GUARD_MAX_BUFFERED_REQUEST_BODY_BYTES=268435456 HOV_ROUTER_MAX_BUFFERED_REQUEST_BODY_BYTES=268435456 HOV_ROUTER_MAX_BODY_ADMISSION_QUEUE=500 GUARD_TOTAL_DEADLINE_MS=600000 GUARD_RETRY_ATTEMPT_HEADROOM_MS=30000 GUARD_MAX_RECOVERY_SLEEP_MS=120000 GUARD_MAX_RECOVERY_WAITS=12 GUARD_SHUTDOWN_GRACE_MS=600000 RUNNER_RSS_THRESHOLD_BYTES=4294967296 RUNNER_RSS_POLL_INTERVAL_MS=60000 RUNNER_RSS_MIN_UPTIME_MS=1800000 RUNNER_RSS_CONSECUTIVE_SAMPLES=5 RUNNER_RSS_RECYCLE_COOLDOWN_MS=3600000 RUNNER_RSS_MAX_RECYCLES=8 RUNNER_RSS_RECYCLE_WINDOW_MS=86400000";
		const good = bash(
			[
				...base,
				`export HOV_ROUTER_TEST_ENVIRONMENT='${safe}'`,
				"validate_effective_systemd_policy hov-router.service",
			].join("\n"),
		);
		expect(good.exitCode).toBe(0);
		expect(capturedOutput(good.stdout, "stdout")).toContain(
			"guard_max_request_body_bytes=33554432",
		);
		expect(capturedOutput(good.stdout, "stdout")).toContain(
			"guard_max_buffered_request_body_bytes=268435456",
		);

		for (const environment of [
			safe.replace("GUARD_MAX_REQUEST_BODY_BYTES=33554432 ", ""),
			safe.replace("GUARD_MAX_BUFFERED_REQUEST_BODY_BYTES=268435456 ", ""),
			safe.replace("HOV_ROUTER_MAX_BUFFERED_REQUEST_BODY_BYTES=268435456 ", ""),
			safe.replace("HOV_ROUTER_MAX_BODY_ADMISSION_QUEUE=500 ", ""),
			safe.replace(
				"HOV_ROUTER_MAX_BUFFERED_REQUEST_BODY_BYTES=268435456",
				"HOV_ROUTER_MAX_BUFFERED_REQUEST_BODY_BYTES=1",
			),
			safe.replace(
				"HOV_ROUTER_MAX_BUFFERED_REQUEST_BODY_BYTES=268435456",
				"HOV_ROUTER_MAX_BUFFERED_REQUEST_BODY_BYTES=1073741825",
			),
			safe.replace(
				"HOV_ROUTER_MAX_BODY_ADMISSION_QUEUE=500",
				"HOV_ROUTER_MAX_BODY_ADMISSION_QUEUE=5001",
			),
			safe.replace(
				"HOV_ROUTER_MAX_BODY_ADMISSION_QUEUE=500",
				"HOV_ROUTER_MAX_BODY_ADMISSION_QUEUE=invalid",
			),
			safe.replace(
				"GUARD_MAX_REQUEST_BODY_BYTES=33554432",
				"GUARD_MAX_REQUEST_BODY_BYTES=1.5",
			),
			safe.replace(
				"GUARD_MAX_BUFFERED_REQUEST_BODY_BYTES=268435456",
				"GUARD_MAX_BUFFERED_REQUEST_BODY_BYTES=not-a-number",
			),
			safe.replace(
				"GUARD_MAX_REQUEST_BODY_BYTES=33554432",
				"GUARD_MAX_REQUEST_BODY_BYTES=1023",
			),
			safe.replace(
				"GUARD_MAX_REQUEST_BODY_BYTES=33554432",
				"GUARD_MAX_REQUEST_BODY_BYTES=33554433",
			),
			safe.replace(
				"GUARD_MAX_BUFFERED_REQUEST_BODY_BYTES=268435456",
				"GUARD_MAX_BUFFERED_REQUEST_BODY_BYTES=268435457",
			),
			safe.replace(
				"GUARD_MAX_BUFFERED_REQUEST_BODY_BYTES=268435456",
				"GUARD_MAX_BUFFERED_REQUEST_BODY_BYTES=67108863",
			),
		]) {
			const invalid = bash(
				[
					...base,
					`export HOV_ROUTER_TEST_ENVIRONMENT='${environment}'`,
					"validate_effective_systemd_policy hov-router.service",
				].join("\n"),
			);
			expect(invalid.exitCode).not.toBe(0);
		}
	});

	test("requires systemd to leave both terminal exit statuses alone", () => {
		// 143 is an intentional stop and 78 a retired name the backend refused.
		// A restart after either repeats it, so the unit must not restart on one.
		const dir = tempDir();
		const { binDir, log } = writeSystemctlMock(dir);
		const environment =
			"GUARD_MAX_REQUEST_BODY_BYTES=33554432 GUARD_MAX_BUFFERED_REQUEST_BODY_BYTES=268435456 HOV_ROUTER_MAX_BUFFERED_REQUEST_BODY_BYTES=268435456 HOV_ROUTER_MAX_BODY_ADMISSION_QUEUE=500 GUARD_TOTAL_DEADLINE_MS=600000 GUARD_RETRY_ATTEMPT_HEADROOM_MS=30000 GUARD_MAX_RECOVERY_SLEEP_MS=120000 GUARD_MAX_RECOVERY_WAITS=12 GUARD_SHUTDOWN_GRACE_MS=600000 RUNNER_RSS_THRESHOLD_BYTES=4294967296 RUNNER_RSS_POLL_INTERVAL_MS=60000 RUNNER_RSS_MIN_UPTIME_MS=1800000 RUNNER_RSS_CONSECUTIVE_SAMPLES=5 RUNNER_RSS_RECYCLE_COOLDOWN_MS=3600000 RUNNER_RSS_MAX_RECYCLES=8 RUNNER_RSS_RECYCLE_WINDOW_MS=86400000";
		const validate = (statuses: string) =>
			bash(
				[
					`export PATH=${shellQuote(shellPath(binDir))}:$PATH`,
					`export HOV_ROUTER_TEST_SYSTEMCTL_LOG=${shellQuote(shellPath(log))}`,
					"export HOV_ROUTER_TEST_KILL_MODE=mixed",
					"export HOV_ROUTER_TEST_TIMEOUT=12min",
					`export HOV_ROUTER_TEST_ENVIRONMENT='${environment}'`,
					`export HOV_ROUTER_TEST_RESTART_PREVENT_EXIT_STATUS='${statuses}'`,
					`source ${shellQuote(helperScriptForShell)}`,
					"validate_effective_systemd_policy hov-router.service",
				].join("\n"),
			);
		expect(validate("143 78").exitCode).toBe(0);
		expect(validate("78 143").exitCode).toBe(0);
		const without78 = validate("143");
		expect(without78.exitCode).not.toBe(0);
		expect(capturedOutput(without78.stderr, "stderr")).toContain(
			"expected statuses 143 and 78",
		);
		expect(validate("78").exitCode).not.toBe(0);
	});

	test("hard-fails when a later operator drop-in remains unsafe after pin restoration", () => {
		const dir = tempDir();
		const { binDir, log } = writeSystemctlMock(dir);
		const sudo = join(binDir, "sudo");
		writeFileSync(
			sudo,
			[
				"#!/usr/bin/env bash",
				'printf \'sudo:%s\\n\' "$*" >>"$HOV_ROUTER_TEST_SYSTEMCTL_LOG"',
				'exec "$@"',
				"",
			].join("\n"),
		);
		chmodSync(sudo, 0o755);
		const pin = join(dir, "pin.conf");
		const backup = join(dir, "pin.conf.bak");
		writeFileSync(pin, "new pin\n");
		writeFileSync(backup, "old pin\n");
		const result = bash(
			[
				`export PATH=${shellQuote(shellPath(binDir))}:$PATH`,
				`export HOV_ROUTER_TEST_SYSTEMCTL_LOG=${shellQuote(shellPath(log))}`,
				"export HOV_ROUTER_TEST_KILL_MODE=control-group",
				"export HOV_ROUTER_TEST_TIMEOUT=12min",
				"export HOV_ROUTER_TEST_ENVIRONMENT='GUARD_TOTAL_DEADLINE_MS=600000 GUARD_RETRY_ATTEMPT_HEADROOM_MS=30000 GUARD_MAX_RECOVERY_SLEEP_MS=120000 GUARD_SHUTDOWN_GRACE_MS=600000'",
				`source ${shellQuote(helperScriptForShell)}`,
				`reload_validate_or_restore_systemd_policy ${shellQuote(shellPath(pin))} ${shellQuote(shellPath(backup))} hov-router.service`,
			].join("\n"),
		);
		expect(result.exitCode).toBe(70);
		expect(readFileSync(pin, "utf8")).toBe("old pin\n");
		expect(capturedOutput(result.stderr, "stderr")).toContain(
			"operator drop-ins still produce an unsafe effective systemd policy",
		);
		expect(capturedOutput(result.stderr, "stderr")).toContain(
			"90-operator-policy.conf",
		);
		const events = readFileSync(log, "utf8").trim().split("\n");
		expect(
			events.filter((event) => event === "systemctl:daemon-reload"),
		).toHaveLength(2);
		expect(
			events.filter((event) => event.includes("--property=KillMode")),
		).toHaveLength(2);
		expect(events.some((event) => event.includes("systemctl restart"))).toBe(
			false,
		);
	});

	test("replaces an unchanged pin from its exact backup snapshot", () => {
		const dir = tempDir();
		const binDir = join(dir, "bin");
		mkdirSync(binDir);
		const sudo = join(binDir, "sudo");
		writeFileSync(sudo, ["#!/usr/bin/env bash", 'exec "$@"', ""].join("\n"));
		chmodSync(sudo, 0o755);
		const pin = join(dir, "pin.conf");
		const backup = join(dir, "pin.conf.bak");
		const rendered = join(dir, "pin.rendered.conf");
		const staged = join(dir, "pin.staged.conf");
		writeFileSync(pin, "original pin\n");
		writeFileSync(backup, "original pin\n");
		writeFileSync(rendered, "new deploy pin\n");
		const result = bash(
			[
				`export PATH=${shellQuote(shellPath(binDir))}:$PATH`,
				`source ${shellQuote(helperScriptForShell)}`,
				`replace_systemd_pin_if_snapshot_current ${shellQuote(shellPath(pin))} ${shellQuote(shellPath(backup))} ${shellQuote(shellPath(rendered))} ${shellQuote(shellPath(staged))}`,
				'printf "%s" "$PIN_ROLLBACK_ARMED"',
			].join("\n"),
		);
		expect(result.exitCode).toBe(0);
		expect(capturedOutput(result.stdout, "stdout")).toBe("1");
		expect(readFileSync(pin, "utf8")).toBe("new deploy pin\n");
		expect(readFileSync(backup, "utf8")).toBe("original pin\n");
		expect(existsSync(staged)).toBe(false);
	});

	test("preserves a concurrent operator pin edit instead of replacing it", () => {
		const dir = tempDir();
		const binDir = join(dir, "bin");
		mkdirSync(binDir);
		const sudo = join(binDir, "sudo");
		writeFileSync(
			sudo,
			[
				"#!/usr/bin/env bash",
				'if [[ "$1" == "cmp" ]]; then',
				"  printf 'operator edit\\n' >\"$3\"",
				"fi",
				'exec "$@"',
				"",
			].join("\n"),
		);
		chmodSync(sudo, 0o755);
		const pin = join(dir, "pin.conf");
		const backup = join(dir, "pin.conf.bak");
		const rendered = join(dir, "pin.rendered.conf");
		const staged = join(dir, "pin.staged.conf");
		writeFileSync(pin, "original pin\n");
		writeFileSync(backup, "original pin\n");
		writeFileSync(rendered, "new deploy pin\n");
		const result = bash(
			[
				`export PATH=${shellQuote(shellPath(binDir))}:$PATH`,
				`source ${shellQuote(helperScriptForShell)}`,
				`replace_systemd_pin_if_snapshot_current ${shellQuote(shellPath(pin))} ${shellQuote(shellPath(backup))} ${shellQuote(shellPath(rendered))} ${shellQuote(shellPath(staged))}`,
			].join("\n"),
		);
		expect(result.exitCode).toBe(1);
		expect(readFileSync(pin, "utf8")).toBe("operator edit\n");
		expect(existsSync(staged)).toBe(false);
		expect(capturedOutput(result.stderr, "stderr")).toContain(
			"changed after the deployment snapshot was captured",
		);
	});

	test("fails clearly when a digest input file does not exist", () => {
		const dir = tempDir();
		const input = join(dir, "pin.conf");
		const output = join(dir, "pin.rendered.conf");
		writeFileSync(input, "# deploy-owned placeholder\n");

		const result = bash(
			[
				`source ${shellQuote(helperScriptForShell)}`,
				`render_systemd_pin ${shellQuote(shellPath(input))} ${shellQuote(shellPath(output))} /new/bin /missing/runner.sh /missing/guard.mjs abc123 pool-exhaustion-finite-recovery-v1 /missing/policy.mjs`,
			].join("\n"),
		);

		expect(result.exitCode).not.toBe(0);
		expect(capturedOutput(result.stderr, "stderr")).toContain(
			"sha256_file requires one existing file",
		);
	});
});

describe("validate_deploy_health", () => {
	test("requires exact digests, runtime paths, process identity, and effective limits", () => {
		const expected = JSON.stringify({
			proxyGitSha: "abc123",
			sourceId: "full-sha",
			policyId: "pool-exhaustion-finite-recovery-v1",
			runnerPid: 42,
			artifacts: {
				binary: { path: "/artifacts/bin", sha256: "bin-digest" },
				runner: { path: "/artifacts/runner", sha256: "runner-digest" },
				guard: { path: "/artifacts/guard", sha256: "guard-digest" },
				policy: { path: "/artifacts/policy", sha256: "policy-digest" },
			},
			bodyAdmission: {
				budgetBytes: 268_435_456,
				queueLimit: 500,
			},
			limits: {
				totalDeadlineMs: 900_000,
				retryAttemptHeadroomMs: 45_000,
				maxRecoverySleepMs: 120_000,
				maxRecoveryWaits: 12,
				shutdownGraceMs: 900_000,
				maxAttempts: 3,
				jitterMs: 2_000,
				maxInspectionBytes: 65_536,
				maxRequestBodyBytes: 33_554_432,
				maxBufferedRequestBodyBytes: 268_435_456,
			},
		});
		const proxy = JSON.stringify({
			git_sha: "abc123",
			runtime: {
				bodyAdmission: {
					budgetBytes: 268_435_456,
					queueLimit: 500,
				},
			},
		});
		const guard = JSON.stringify({
			sourceId: "full-sha",
			policyId: "pool-exhaustion-finite-recovery-v1",
			maxRequestBodyBytes: 33_554_432,
			maxBufferedRequestBodyBytes: 268_435_456,
			runtime: {
				process: { runnerPid: 42 },
				artifacts: {
					binary: { path: "/artifacts/bin", sha256: "bin-digest" },
					runner: {
						path: "/artifacts/runner",
						sha256: "runner-digest",
					},
					guard: { path: "/artifacts/guard", sha256: "guard-digest" },
					policy: {
						path: "/artifacts/policy",
						sha256: "policy-digest",
					},
				},
				limits: {
					totalDeadlineMs: 900_000,
					retryAttemptHeadroomMs: 45_000,
					maxRecoverySleepMs: 120_000,
					maxRecoveryWaits: 12,
					shutdownGraceMs: 900_000,
					maxAttempts: 3,
					jitterMs: 2_000,
					maxInspectionBytes: 65_536,
					maxRequestBodyBytes: 33_554_432,
					maxBufferedRequestBodyBytes: 268_435_456,
				},
			},
		});
		const good = bash(
			[
				`source ${shellQuote(helperScriptForShell)}`,
				`validate_deploy_health ${shellQuote(proxy)} ${shellQuote(guard)} ${shellQuote(expected)}`,
			].join("\n"),
		);
		expect(good.exitCode).toBe(0);

		for (const [needle, replacement] of [
			['"git_sha":"abc123"', '"git_sha":"wrong"'],
			['"budgetBytes":268435456', '"budgetBytes":1'],
			['"queueLimit":500', '"queueLimit":1'],
			['"runnerPid":42', '"runnerPid":99'],
			['"sha256":"guard-digest"', '"sha256":"wrong"'],
			['"maxAttempts":3', '"maxAttempts":9'],
			['"retryAttemptHeadroomMs":45000', '"retryAttemptHeadroomMs":1'],
			['"maxRecoverySleepMs":120000', '"maxRecoverySleepMs":300000'],
			['"maxRequestBodyBytes":33554432', '"maxRequestBodyBytes":1'],
			[
				'"maxBufferedRequestBodyBytes":268435456,"runtime"',
				'"maxBufferedRequestBodyBytes":1,"runtime"',
			],
		] as const) {
			const bad = bash(
				[
					`source ${shellQuote(helperScriptForShell)}`,
					`validate_deploy_health ${shellQuote(proxy.replace(needle, replacement))} ${shellQuote(guard.replace(needle, replacement))} ${shellQuote(expected)}`,
				].join("\n"),
			);
			expect(bad.exitCode).not.toBe(0);
		}

		const unsafeExpectedAndActual = bash(
			[
				`source ${shellQuote(helperScriptForShell)}`,
				`validate_deploy_health ${shellQuote(proxy)} ${shellQuote(guard.replaceAll('"maxRecoverySleepMs":120000', '"maxRecoverySleepMs":180000'))} ${shellQuote(expected.replace('"maxRecoverySleepMs":120000', '"maxRecoverySleepMs":180000'))}`,
			].join("\n"),
		);
		expect(unsafeExpectedAndActual.exitCode).not.toBe(0);
	});
});

describe("validate_bun_runtime_version", () => {
	// Stands in for a `bun build --compile` binary: only BUN_BE_BUN=1 makes it
	// answer as the bun CLI it embeds.
	function fakeBunExecutable(
		dir: string,
		name: string,
		output: string,
	): string {
		const path = join(dir, name);
		writeFileSync(
			path,
			[
				"#!/usr/bin/env bash",
				'[[ "${BUN_BE_BUN:-}" == 1 && "$*" == --version ]] || exit 64',
				`printf '%s' ${shellQuote(output)}`,
				"",
			].join("\n"),
		);
		chmodSync(path, 0o755);
		return path;
	}

	function check(executable: string, versionFile: string) {
		return bash(
			[
				`source ${shellQuote(helperScriptForShell)}`,
				`validate_bun_runtime_version "built binary" ${shellQuote(shellPath(executable))} ${shellQuote(shellPath(versionFile))}`,
			].join("\n"),
		);
	}

	test("accepts only the runtime .bun-version pins", () => {
		const dir = tempDir();
		const versionFile = join(dir, ".bun-version");
		writeFileSync(versionFile, "1.4.2\n");

		expect(
			check(fakeBunExecutable(dir, "pinned", "1.4.2\n"), versionFile).exitCode,
		).toBe(0);

		// The runtime every binary embedded while bun.lock held bun@1.3.11 (#491).
		const stale = check(
			fakeBunExecutable(dir, "stale", "1.3.11\n"),
			versionFile,
		);
		expect(stale.exitCode).toBe(1);
		const staleError = capturedOutput(stale.stderr, "stderr");
		expect(staleError).toContain("built binary");
		expect(staleError).toContain("1.3.11");
		expect(staleError).toContain("1.4.2");

		for (const output of ["", "1.4.2-canary.1\n", "1.4.2\n1.4.2\n"]) {
			expect(
				check(fakeBunExecutable(dir, "odd", output), versionFile).exitCode,
			).toBe(1);
		}
		expect(check(join(dir, "missing"), versionFile).exitCode).toBe(1);
	});

	test("a toolchain refusal names the pinned Bun to put first on PATH", () => {
		const dir = tempDir();
		const binDir = join(dir, "bin");
		mkdirSync(binDir);
		const versionFile = join(dir, ".bun-version");
		// Not the repo's real pin, so only a hint built from the file passes.
		writeFileSync(versionFile, "9.9.9\n");
		const hint =
			"Put Bun 9.9.9 first on PATH and run the deploy again, for example: mise exec bun@9.9.9 -- scripts/deploy-hov-router.sh";
		const toolchainCheck = () =>
			bash(
				[
					`source ${shellQuote(helperScriptForShell)}`,
					`PATH=${shellQuote(shellPath(binDir))}:"$PATH"`,
					`validate_bun_runtime_version "build toolchain" bun ${shellQuote(shellPath(versionFile))}`,
				].join("\n"),
			);

		fakeBunExecutable(binDir, "bun", "9.9.9\n");
		const pinned = toolchainCheck();
		expect(pinned.exitCode).toBe(0);
		expect(capturedOutput(pinned.stdout, "stdout")).toContain(
			"OK: build toolchain runs Bun 9.9.9",
		);

		fakeBunExecutable(binDir, "bun", "1.4.4\n");
		const newer = toolchainCheck();
		expect(newer.exitCode).toBe(1);
		const newerError = capturedOutput(newer.stderr, "stderr");
		expect(newerError).toContain("build toolchain runs Bun '1.4.4'");
		expect(newerError).toContain(hint);

		// A detached shell with no Bun the version check can run.
		writeFileSync(join(binDir, "bun"), "#!/usr/bin/env bash\nexit 1\n");
		const unknown = toolchainCheck();
		expect(unknown.exitCode).toBe(1);
		const unknownError = capturedOutput(unknown.stderr, "stderr");
		expect(unknownError).toContain("build toolchain runs Bun 'unknown'");
		expect(unknownError).toContain(hint);

		// PATH cannot change the runtime a built binary embeds.
		const built = check(
			fakeBunExecutable(dir, "built", "1.4.4\n"),
			versionFile,
		);
		expect(built.exitCode).toBe(1);
		expect(capturedOutput(built.stderr, "stderr")).not.toContain(
			"first on PATH",
		);
	});

	test("refuses a .bun-version that is not one exact version", () => {
		const dir = tempDir();
		const executable = fakeBunExecutable(dir, "bun", "1.4.2\n");
		for (const contents of ["latest\n", "1.4\n", ""]) {
			const versionFile = join(dir, ".bun-version");
			writeFileSync(versionFile, contents);
			expect(check(executable, versionFile).exitCode).toBe(1);
		}
		expect(check(executable, join(dir, "absent")).exitCode).toBe(1);
	});

	test("rejects the wrong argument count", () => {
		const result = bash(
			[
				`source ${shellQuote(helperScriptForShell)}`,
				"validate_bun_runtime_version bun .bun-version",
			].join("\n"),
		);
		expect(result.exitCode).toBe(2);
	});

	test("deploy checks the toolchain before installing and the built binary before shipping it", () => {
		const deploySource = readFileSync(deployScript, "utf8");
		const steps = [
			'validate_bun_runtime_version "build toolchain" bun "$BUILD_SOURCE_ROOT/.bun-version"',
			"bun install --frozen-lockfile",
			'validate_bun_runtime_version "built binary" "$BUILT_BIN" "$BUILD_SOURCE_ROOT/.bun-version"',
			'BUILT_BIN_SHA256="$(sha256_file "$BUILT_BIN")"',
		];
		const positions = steps.map((step) => deploySource.indexOf(step));
		for (const position of positions) expect(position).toBeGreaterThan(-1);
		expect(positions).toEqual([...positions].sort((a, b) => a - b));
	});
});

describe("restart under a restored pin", () => {
	test.each([
		[
			"clears what a failed guard left when the old pin does not keep it",
			"[Service]\n",
			["stop", "clean --what=runtime", "restart"],
		],
		[
			"leaves held listeners alone when the old pin keeps them",
			"[Service]\nRuntimeDirectoryPreserve=restart\n",
			["restart"],
		],
	])("%s", (_name, text, expected) => {
		const pin = join(tempDir(), "pin.conf");
		writeFileSync(pin, text);
		const result = bash(
			[
				`source ${shellQuote(helperScriptForShell)}`,
				'sudo() { "$@"; }',
				// A unit without a runtime directory fails the clean; the restart
				// still has to happen.
				'systemctl() { echo "systemctl $*"; [[ "$1" != clean ]]; }',
				`restart_restored_service ${shellQuote(shellPath(pin))}`,
			].join("\n"),
		);
		expect(result.exitCode).toBe(0);
		expect(result.stdout.toString().trim().split("\n")).toEqual(
			expected.map((verb) => `systemctl ${verb} hov-router.service`),
		);
	});
});

describe("rollback identity proof", () => {
	test("accepts complete rollback identity and rejects missing identity", () => {
		const proxy = '{"git_sha":"old"}';
		const completeGuard = JSON.stringify({
			sourceId: "old-source",
			policyId: "old-policy",
			maxRequestBodyBytes: 4_194_304,
			maxBufferedRequestBodyBytes: 268_435_456,
			runtime: {
				artifacts: {
					binary: { path: "/b", sha256: "b" },
					runner: { path: "/r", sha256: "r" },
					guard: { path: "/g", sha256: "g" },
					policy: { path: "/p", sha256: "p" },
				},
				limits: {
					totalDeadlineMs: 120_000,
					maxAttempts: 3,
					jitterMs: 2_000,
					maxInspectionBytes: 65_536,
					maxRequestBodyBytes: 4_194_304,
					maxBufferedRequestBodyBytes: 268_435_456,
				},
			},
		});
		const good = bash(
			[
				`source ${shellQuote(helperScriptForShell)}`,
				`validate_rollback_health ${shellQuote(proxy)} ${shellQuote(completeGuard)} ${shellQuote(proxy)} ${shellQuote(completeGuard)}`,
			].join("\n"),
		);
		expect(good.exitCode).toBe(0);

		for (const [priorGuard, currentGuard] of [
			['{"sourceId":"legacy"}', completeGuard],
			[
				completeGuard,
				completeGuard.replace('"sha256":"r"', '"sha256":"wrong"'),
			],
		] as const) {
			const bad = bash(
				[
					`source ${shellQuote(helperScriptForShell)}`,
					`validate_rollback_health ${shellQuote(proxy)} ${shellQuote(priorGuard)} ${shellQuote(proxy)} ${shellQuote(currentGuard)}`,
				].join("\n"),
			);
			expect(bad.exitCode).toBe(70);
		}
	});

	test("requires complete body-policy proof for current-format rollback snapshots", () => {
		const proxy = '{"git_sha":"current"}';
		const incompleteCurrentGuard = JSON.stringify({
			sourceId: "current-source",
			policyId: "current-policy",
			maxRequestBodyBytes: 33_554_432,
			maxBufferedRequestBodyBytes: 268_435_456,
			runtime: {
				artifacts: {
					binary: { path: "/b", sha256: "b" },
					runner: { path: "/r", sha256: "r" },
					guard: { path: "/g", sha256: "g" },
					policy: { path: "/p", sha256: "p" },
				},
				limits: {
					totalDeadlineMs: 120_000,
					maxAttempts: 3,
					jitterMs: 2_000,
					maxInspectionBytes: 65_536,
					maxRequestBodyBytes: 33_554_432,
				},
			},
		});
		const result = bash(
			[
				`source ${shellQuote(helperScriptForShell)}`,
				`validate_rollback_health ${shellQuote(proxy)} ${shellQuote(incompleteCurrentGuard)} ${shellQuote(proxy)} ${shellQuote(incompleteCurrentGuard)}`,
			].join("\n"),
		);
		expect(result.exitCode).toBe(70);
	});
});

describe("process start identity", () => {
	test("resolves the actual runner path from proc cmdline", () => {
		const root = tempDir();
		const procRoot = join(root, "proc");
		const pidDir = join(procRoot, "42");
		const runner = join(root, "run-hov-router.sh");
		mkdirSync(pidDir, { recursive: true });
		writeFileSync(runner, "#!/usr/bin/env bash\n");
		writeFileSync(
			join(pidDir, "cmdline"),
			Buffer.from(`/usr/bin/bash\0${shellPath(runner)}\0`),
		);

		const good = bash(
			[
				`source ${shellQuote(helperScriptForShell)}`,
				`verify_process_start_identity 42 ${shellQuote(shellPath(runner))} ${shellQuote(shellPath(procRoot))}`,
			].join("\n"),
		);
		expect(good.exitCode).toBe(0);

		const bad = bash(
			[
				`source ${shellQuote(helperScriptForShell)}`,
				`verify_process_start_identity 42 /wrong/runner ${shellQuote(shellPath(procRoot))}`,
			].join("\n"),
		);
		expect(bad.exitCode).not.toBe(0);
	});

	test("reads a live process's start ticks and none for a zombie", () => {
		const procRoot = join(tempDir(), "proc");
		const stat = (pid: string, state: string) => {
			mkdirSync(join(procRoot, pid), { recursive: true });
			// Field 22 is the start time; the comm may hold spaces and parentheses.
			const fields = [state, ...Array.from({ length: 18 }, () => "0"), "98765"];
			writeFileSync(
				join(procRoot, pid, "stat"),
				`${pid} (node (guard) x) ${fields.join(" ")} 0 0\n`,
			);
		};
		stat("41", "S");
		stat("42", "Z");
		const read = (pid: string) =>
			bash(
				[
					`source ${shellQuote(helperScriptForShell)}`,
					`process_start_ticks ${pid} ${shellQuote(shellPath(procRoot))}`,
				].join("\n"),
			);
		const live = read("41");
		expect(live.exitCode).toBe(0);
		expect(live.stdout.toString()).toBe("98765\n");
		expect(read("42").exitCode).not.toBe(0);
		expect(read("43").exitCode).not.toBe(0);
	});
});

// restart_with_stop_grace against a real guard-shaped process. The restart
// command stands in for `systemctl restart`: it sends the guard TERM and waits
// for it to exit, for at most 4 s, like a unit stop. A guard that ignores TERM
// therefore holds the "restart" until the grace cuts it (#1101).
test("the health poll gives up on a port that takes connections and never answers", async () => {
	// What a deploy meets while systemd holds the port and no guard runs (#1101).
	const held = spawn(
		"node",
		[
			"-e",
			`const s = require("node:net").createServer();
s.listen(0, "127.0.0.1", () => {
	require("node:fs").writeSync(1, s.address().port + "\\n");
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000);
	process.exit();
});`,
		],
		{ stdio: ["ignore", "pipe", "inherit"] },
	);
	try {
		const port = await new Promise<string>((resolve) =>
			held.stdout.once("data", (chunk) => resolve(String(chunk).trim())),
		);
		const source = readFileSync(deployScript, "utf8");
		const start = source.indexOf("poll_stack_health() {");
		const began = Date.now();
		const result = bash(
			[
				source.slice(start, source.indexOf("\n}\n", start) + 3),
				`HEALTH_URL=http://127.0.0.1:${port}/health GUARD_HEALTH_URL=http://127.0.0.1:${port}/_guard/health HEALTH_WAIT_SECS=1`,
				"poll_stack_health || echo gave-up",
			].join("\n"),
		);
		expect(result.stdout.toString()).toBe("gave-up\n");
		expect(Date.now() - began).toBeLessThan(25_000);
	} finally {
		held.kill("SIGKILL");
	}
}, 60_000);

describe("restart_with_stop_grace", () => {
	function writeFixtures(dir: string) {
		const guard = join(dir, "guard.mjs");
		const otherScript = join(dir, "other.mjs");
		const restart = join(dir, "fake-restart.sh");
		// A guard-shaped process: it listens on a real port and holds one open
		// stream. On TERM, "stubborn" stops listening and drains forever,
		// "cooperative" stops listening and exits after exitDelayMs, and "deaf"
		// never starts its shutdown at all.
		writeFileSync(
			guard,
			`import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
const [mode, exitDelayMs, readyFile] = process.argv.slice(2);
const held = [];
const listener = process.env.HOLD_LISTENER;
const keepOpen = () => listener && spawn("sleep", ["20"], {
  detached: true,
  stdio: ["ignore", "ignore", "ignore", server._handle.fd],
}).unref();
const server = createServer((socket) => {
  socket.on("error", () => {});
  held.push(socket);
  writeFileSync(readyFile, String(server.address().port));
});
server.listen(0, "127.0.0.1", () => {
  keepOpen();
  const client = connect(server.address().port, "127.0.0.1");
  client.on("error", () => {});
  held.push(client);
});
process.on("SIGTERM", () => {
  if (mode === "deaf") return;
  const { port } = server.address();
  server.close();
  // Connections nobody accepts yet; they wait for the next guard.
  if (listener) for (let i = 0; i < 3; i++) connect(port, "127.0.0.1").on("error", () => {});
  if (mode === "stubborn") return;
  setTimeout(() => process.exit(0), Number(exitDelayMs));
});
setInterval(() => {}, 1_000);
`,
		);
		writeFileSync(otherScript, "");
		// Stands in for \`systemctl restart\`: it asks the guard to stop, then
		// waits for it to exit, as a unit stop does.
		writeFileSync(
			restart,
			`#!/usr/bin/env bash
[[ -z "\${BREAK_SS_FILE:-}" ]] || : >"$BREAK_SS_FILE"
kill -TERM "$GUARD_PID"
for _ in $(seq 1 "\${RESTART_WAIT_POLLS:-80}"); do
  state="$(awk '{ sub(/.*\\) /, ""); print $1 }' "/proc/$GUARD_PID/stat" 2>/dev/null || true)"
  if [[ -z "$state" || "$state" == "Z" ]]; then
    echo "restart: stopped"
    exit "\${RESTART_EXIT:-0}"
  fi
  sleep 0.05
done
echo "restart: the guard outlived the stop timeout"
exit 1
`,
		);
		chmodSync(restart, 0o755);
		return { guard, otherScript, restart };
	}

	function run(options: {
		mode: "stubborn" | "cooperative" | "deaf";
		exitDelayMs?: number;
		graceMs: number;
		identityScript?: "guard" | "other";
		port?: "guard" | "closed";
		restartExit?: number;
		restartWaitPolls?: number;
		breakSsOnRestart?: boolean;
		bystander?: boolean;
		heldListener?: boolean;
	}) {
		if (!Bun.which("ss")) throw new Error("ss (iproute2) not found on PATH");
		const dir = tempDir();
		const { guard, otherScript, restart } = writeFixtures(dir);
		const ready = shellQuote(shellPath(join(dir, "ready")));
		const bystanderReady = shellQuote(shellPath(join(dir, "bystander-ready")));
		const nodeBin = Bun.which("node");
		if (!nodeBin) throw new Error("Node executable not found on PATH");
		const node = shellQuote(nodeBin);
		const guardScript = shellQuote(shellPath(guard));
		const identity = shellQuote(
			shellPath(options.identityScript === "other" ? otherScript : guard),
		);
		const waitFor = (file: string) =>
			`for _ in $(seq 1 100); do [[ -s ${file} ]] && break; sleep 0.05; done`;
		const started = Date.now();
		const result = bash(
			[
				`source ${shellQuote(helperScriptForShell)}`,
				...(options.bystander
					? [
							`${node} ${guardScript} deaf 0 ${bystanderReady} &`,
							"BYSTANDER_PID=$!",
							waitFor(bystanderReady),
						]
					: []),
				`${options.heldListener ? "HOLD_LISTENER=1 " : ""}${node} ${guardScript} ${options.mode} ${options.exitDelayMs ?? 0} ${ready} &`,
				"export GUARD_PID=$!",
				waitFor(ready),
				`GUARD_PORT="$(cat ${ready})"`,
				`PORT_ARG=${options.port === "closed" ? "1" : '"$GUARD_PORT"'}`,
				`export RESTART_EXIT=${options.restartExit ?? 0}`,
				`export RESTART_WAIT_POLLS=${options.restartWaitPolls ?? 80}`,
				...(options.breakSsOnRestart
					? [
							`export BREAK_SS_FILE=${shellQuote(shellPath(join(dir, "ss-broken")))}`,
							// Checked after the real ss runs: an answer it gave once the
							// restart began must never get through.
							'ss() { local out; out="$(command ss "$@")" || return 1; [[ ! -e "$BREAK_SS_FILE" ]] || return 1; printf "%s\\n" "$out"; }',
						]
					: []),
				// The deploy calls this as a bare statement under these options,
				// so a nonzero status inside must not kill it here either.
				"(",
				"  set -Eeuo pipefail",
				`  restart_with_stop_grace "$GUARD_PID" ${identity} "$PORT_ARG" ${options.graceMs} /proc ${shellQuote(shellPath(restart))}`,
				")",
				'echo "restart_status=$?"',
				// Not `kill -0`: a killed process still answers it while its last
				// thread frees the memory.
				'if process_start_ticks "$GUARD_PID" >/dev/null; then echo "guard_alive_after_restart=1"; kill -KILL "$GUARD_PID"; fi',
				'wait "$GUARD_PID"',
				'echo "guard_status=$?"',
				...(options.bystander
					? [
							'if kill -0 "$BYSTANDER_PID" 2>/dev/null; then echo "bystander_alive=1"; fi',
							'kill -KILL "$BYSTANDER_PID"; wait "$BYSTANDER_PID" 2>/dev/null',
						]
					: []),
			].join("\n"),
		);
		return {
			stdout: result.stdout.toString(),
			stderr: result.stderr.toString(),
			elapsedMs: Date.now() - started,
		};
	}

	test("cuts a guard still draining when the grace ends, and only that one", () => {
		const { stdout, stderr, elapsedMs } = run({
			mode: "stubborn",
			graceMs: 300,
			bystander: true,
		});
		// Here the guard is this shell's own job, so bash reports it "Killed" on
		// stderr; in production it is the runner's child. Nothing else may be.
		expect(stderr).not.toContain("WARNING");
		expect(stderr).not.toContain("requires");
		expect(stdout).toContain("gets 300ms to drain once it stops listening");
		expect(stdout).toContain("stopped listening and is draining");
		expect(
			stdout.match(
				/still draining 300ms after it stopped listening; cutting it/g,
			),
		).toHaveLength(1);
		expect(stdout).toContain("cutting it with 1 connection(s) open");
		expect(stdout).toContain("restart: stopped");
		expect(stdout).toContain("restart_status=0");
		expect(stdout).not.toContain("guard_alive_after_restart");
		expect(stdout).toContain("guard_status=137");
		expect(stdout).toContain("bystander_alive=1");
		expect(elapsedMs).toBeLessThan(4_000);
	});

	test("times the guard's own listener when systemd keeps the port open", () => {
		const { stdout } = run({
			mode: "stubborn",
			graceMs: 300,
			heldListener: true,
		});
		expect(stdout).toContain("stopped listening and is draining");
		// The three connections waiting for the next guard are not cut, so they
		// are not counted.
		expect(stdout).toContain("cutting it with 1 connection(s) open");
		expect(stdout).toContain("restart_status=0");
		expect(stdout).toContain("guard_status=137");
	});

	test("leaves a guard that drains within the grace alone", () => {
		// The helper polls every 0.2 s and stops once the guard exits, so the guard
		// must stay alive with its port closed for several polls before the drain
		// can be seen. With 100 ms the restart sometimes finished first (CI,
		// 2026-12-01). It still has to exit well inside the grace and the fake
		// restart's 4 s stop timeout.
		const { stdout } = run({
			mode: "cooperative",
			exitDelayMs: 1_500,
			graceMs: 3_000,
		});
		expect(stdout).toContain("stopped listening and is draining");
		expect(stdout).not.toContain("cutting it");
		expect(stdout).toContain("restart: stopped");
		expect(stdout).toContain("restart_status=0");
		expect(stdout).toContain("guard_status=0");
	});

	test("never signals a process whose identity does not match", () => {
		const { stdout } = run({
			mode: "cooperative",
			exitDelayMs: 800,
			graceMs: 100,
			identityScript: "other",
		});
		expect(stdout).toContain("No verified, listening guard to time");
		expect(stdout).not.toContain("cutting it");
		expect(stdout).toContain("restart_status=0");
		expect(stdout).toContain("guard_status=0");
	});

	test("starts the clock only once the guard stops listening, so even no grace waits for that", () => {
		const { stdout } = run({
			mode: "deaf",
			graceMs: 0,
			restartWaitPolls: 20,
		});
		expect(stdout).toContain("gets 0ms to drain once it stops listening");
		expect(stdout).not.toContain("stopped listening and is draining");
		expect(stdout).not.toContain("cutting it");
		expect(stdout).toContain("restart: the guard outlived the stop timeout");
		expect(stdout).toContain("restart_status=1");
		expect(stdout).toContain("guard_alive_after_restart=1");
	});

	test("keeps the full grace for a guard whose port is not listening", () => {
		const { stdout } = run({
			mode: "cooperative",
			exitDelayMs: 50,
			graceMs: 0,
			port: "closed",
		});
		expect(stdout).toContain("No verified, listening guard to time");
		expect(stdout).not.toContain("cutting it");
		expect(stdout).toContain("restart_status=0");
		expect(stdout).toContain("guard_status=0");
	});

	test("keeps the full grace when the port can no longer be checked", () => {
		const { stdout, stderr } = run({
			mode: "stubborn",
			graceMs: 0,
			restartWaitPolls: 20,
			breakSsOnRestart: true,
		});
		expect(stdout).toContain("gets 0ms to drain once it stops listening");
		expect(stderr).toContain(
			"can no longer be checked; the old guard keeps its full drain",
		);
		expect(stdout).not.toContain("cutting it");
		expect(stdout).toContain("restart_status=1");
		expect(stdout).toContain("guard_alive_after_restart=1");
	});

	test("returns the restart command's own status on both paths", () => {
		const timed = run({
			mode: "cooperative",
			exitDelayMs: 50,
			graceMs: 2_000,
			restartExit: 5,
		});
		expect(timed.stdout).toContain("gets 2000ms to drain");
		expect(timed.stdout).toContain("restart_status=5");
		const untimed = run({
			mode: "cooperative",
			exitDelayMs: 50,
			graceMs: 2_000,
			identityScript: "other",
			restartExit: 5,
		});
		expect(untimed.stdout).toContain("No verified, listening guard to time");
		expect(untimed.stdout).toContain("restart_status=5");
	});

	test("refuses a grace that is not whole milliseconds", () => {
		const result = bash(
			[
				`source ${shellQuote(helperScriptForShell)}`,
				"restart_with_stop_grace 1 /nonexistent 8788 30s /proc true",
			].join("\n"),
		);
		expect(result.exitCode).toBe(2);
		expect(result.stderr.toString()).toContain("whole milliseconds");
	});
});

describe("deploy stop grace wiring", () => {
	test("both full restarts go through the stop grace, and the grace is validated first", () => {
		const source = readFileSync(deployScript, "utf8");
		const restarts = source.match(
			/restart_with_deploy_stop_grace (?:sudo systemctl restart hov-router\.service|restart_restored_service "\$PIN")/g,
		);
		expect(restarts).toHaveLength(2);
		expect(source).not.toMatch(
			/\n\s*sudo systemctl restart hov-router\.service/,
		);
		const validation = source.indexOf(
			'DEPLOY_STOP_GRACE_SECS="${HOV_ROUTER_DEPLOY_STOP_GRACE_SECS:-300}"',
		);
		const bootstrap = source.indexOf("# 0) Bootstrap");
		expect(validation).toBeGreaterThan(0);
		expect(validation).toBeLessThan(bootstrap);
	});

	test("refuses a stop grace outside 0 to 3600 seconds before doing anything", () => {
		for (const value of ["-1", "3601", "30s", "99999", "1e3"]) {
			const result = Bun.spawnSync(["bash", deployScript, "--check"], {
				cwd: repoRoot,
				env: { ...process.env, HOV_ROUTER_DEPLOY_STOP_GRACE_SECS: value },
				stdout: "pipe",
				stderr: "pipe",
			});
			expect(result.exitCode).toBe(2);
			expect(result.stderr.toString()).toContain(
				"HOV_ROUTER_DEPLOY_STOP_GRACE_SECS must be whole seconds from 0 to 3600",
			);
		}
	});
});

describe("guard_prune_candidates", () => {
	test("keeps the newest window plus both the deployed and pinned guard directories", () => {
		const root = tempDir();
		const names = ["aaaaaaa", "bbbbbbb", "ccccccc", "ddddddd", "eeeeeee"];
		for (const [index, name] of names.entries()) {
			const dir = join(root, name);
			mkdirSync(dir);
			writeFileSync(join(dir, "hov-router-guard.mjs"), "guard");
			writeFileSync(join(dir, "hov-router-guard-policy.mjs"), "policy");
			utimesSync(dir, index + 1, index + 1);
		}
		mkdirSync(join(root, "not-a-sha"));
		const shellRoot = shellPath(root);

		const result = bash(
			[
				`source ${shellQuote(helperScriptForShell)}`,
				`guard_prune_candidates ${shellQuote(shellRoot)} ${shellQuote(`${shellRoot}/aaaaaaa`)} ${shellQuote(`${shellRoot}/bbbbbbb`)} 2`,
			].join("\n"),
		);

		expect(result.exitCode).toBe(0);
		expect(capturedOutput(result.stdout, "stdout").trim().split("\n")).toEqual([
			`${shellRoot}/ccccccc`,
		]);
	});
});

describe("source-controlled stack runner", () => {
	test("validates the shared guard shutdown grace before starting children", () => {
		for (const value of ["-1", "12ms"]) {
			const invalid = bash(
				`GUARD_SHUTDOWN_GRACE_MS=${shellQuote(value)} HOV_ROUTER_BIN=/bin/true GUARD_SCRIPT=/bin/true NODE_BIN=/bin/true AI_GATEWAY_TUNNEL_ENABLED=0 bash ${shellQuote(shellPath(runnerScript))}`,
			);
			expect(invalid.exitCode).toBe(64);
			expect(capturedOutput(invalid.stdout, "stdout")).toContain(
				`invalid GUARD_SHUTDOWN_GRACE_MS=${value}`,
			);
		}

		const zero = bash(
			`GUARD_SHUTDOWN_GRACE_MS=0 HOV_ROUTER_BIN=/bin/true GUARD_SCRIPT=/bin/true NODE_BIN=/bin/true AI_GATEWAY_TUNNEL_ENABLED=0 bash ${shellQuote(shellPath(runnerScript))}`,
		);
		expect(zero.exitCode).toBe(64);
	});

	test("bounds failure cleanup separately from the intentional stop grace", () => {
		for (const value of ["0", "120001", "-1", "12ms"]) {
			const invalid = bash(
				`RUNNER_FAILURE_STOP_BUDGET_MS=${shellQuote(value)} HOV_ROUTER_BIN=/bin/true GUARD_SCRIPT=/bin/true NODE_BIN=/bin/true AI_GATEWAY_TUNNEL_ENABLED=0 bash ${shellQuote(shellPath(runnerScript))}`,
			);
			expect(invalid.exitCode).toBe(64);
			expect(capturedOutput(invalid.stdout, "stdout")).toContain(
				`invalid RUNNER_FAILURE_STOP_BUDGET_MS=${value}`,
			);
		}

		const source = readFileSync(runnerScript, "utf8");
		expect(source).toContain(
			"RUNNER_FAILURE_STOP_BUDGET_MS=${RUNNER_FAILURE_STOP_BUDGET_MS:-30000}",
		);
		expect(source).toContain(
			'validate_bounded_ms RUNNER_FAILURE_STOP_BUDGET_MS "$RUNNER_FAILURE_STOP_BUDGET_MS" 1 120000',
		);
		expect(source).toContain(
			'stop_stack_children "$RUNNER_FAILURE_STOP_BUDGET_MS"',
		);
		const cleanupStart = source.indexOf("cleanup() {");
		const cleanupEnd = source.indexOf("\n}\n", cleanupStart) + 3;
		const cleanupSource = source.slice(cleanupStart, cleanupEnd);
		expect(cleanupSource).toContain("stop_stack_children");
		expect(cleanupSource).not.toContain("RUNNER_FAILURE_STOP_BUDGET_MS");
		expect(source).toContain(
			"failure_cleanup_budget_ms=${RUNNER_FAILURE_STOP_BUDGET_MS}; intentional_stop_budget_ms=${GUARD_STOP_BUDGET_MS}",
		);
	});

	test("rejects a zero deadline instead of letting the guard clamp it to 1ms", () => {
		const result = bash(
			`GUARD_TOTAL_DEADLINE_MS=0 HOV_ROUTER_BIN=/bin/true GUARD_SCRIPT=/bin/true NODE_BIN=/bin/true AI_GATEWAY_TUNNEL_ENABLED=0 bash ${shellQuote(shellPath(runnerScript))}`,
		);
		expect(result.exitCode).toBe(64);
		expect(capturedOutput(result.stdout, "stdout")).toContain(
			"invalid GUARD_TOTAL_DEADLINE_MS=0",
		);
	});

	test("rejects an invalid retry-attempt headroom before starting children", () => {
		const result = bash(
			`GUARD_RETRY_ATTEMPT_HEADROOM_MS=0 HOV_ROUTER_BIN=/bin/true GUARD_SCRIPT=/bin/true NODE_BIN=/bin/true AI_GATEWAY_TUNNEL_ENABLED=0 bash ${shellQuote(shellPath(runnerScript))}`,
		);
		expect(result.exitCode).toBe(64);
		expect(capturedOutput(result.stdout, "stdout")).toContain(
			"invalid GUARD_RETRY_ATTEMPT_HEADROOM_MS=0",
		);
	});

	test("rejects an invalid or infeasible recovery sleep cap before starting children", () => {
		const invalid = bash(
			`GUARD_MAX_RECOVERY_SLEEP_MS=0 HOV_ROUTER_BIN=/bin/true GUARD_SCRIPT=/bin/true NODE_BIN=/bin/true AI_GATEWAY_TUNNEL_ENABLED=0 bash ${shellQuote(shellPath(runnerScript))}`,
		);
		expect(invalid.exitCode).toBe(64);
		expect(capturedOutput(invalid.stdout, "stdout")).toContain(
			"invalid GUARD_MAX_RECOVERY_SLEEP_MS=0",
		);

		const infeasible = bash(
			`GUARD_TOTAL_DEADLINE_MS=100 GUARD_RETRY_ATTEMPT_HEADROOM_MS=40 GUARD_MAX_RECOVERY_SLEEP_MS=61 GUARD_SHUTDOWN_GRACE_MS=100 HOV_ROUTER_BIN=/bin/true GUARD_SCRIPT=/bin/true NODE_BIN=/bin/true AI_GATEWAY_TUNNEL_ENABLED=0 bash ${shellQuote(shellPath(runnerScript))}`,
		);
		expect(infeasible.exitCode).toBe(64);
		expect(capturedOutput(infeasible.stdout, "stdout")).toContain(
			"GUARD_MAX_RECOVERY_SLEEP_MS=61 must fit within",
		);

		for (const value of ["120001", "180000"]) {
			const aboveHardMaximum = bash(
				`GUARD_MAX_RECOVERY_SLEEP_MS=${value} HOV_ROUTER_BIN=/bin/true GUARD_SCRIPT=/bin/true NODE_BIN=/bin/true AI_GATEWAY_TUNNEL_ENABLED=0 bash ${shellQuote(shellPath(runnerScript))}`,
			);
			expect(aboveHardMaximum.exitCode).toBe(64);
			expect(capturedOutput(aboveHardMaximum.stdout, "stdout")).toContain(
				`invalid GUARD_MAX_RECOVERY_SLEEP_MS=${value}`,
			);
		}
	});

	test("rejects shutdown grace shorter than the total request deadline", () => {
		const result = bash(
			`GUARD_TOTAL_DEADLINE_MS=900000 GUARD_SHUTDOWN_GRACE_MS=600000 HOV_ROUTER_BIN=/bin/true GUARD_SCRIPT=/bin/true NODE_BIN=/bin/true AI_GATEWAY_TUNNEL_ENABLED=0 bash ${shellQuote(shellPath(runnerScript))}`,
		);
		expect(result.exitCode).toBe(64);
		expect(capturedOutput(result.stdout, "stdout")).toContain(
			"GUARD_SHUTDOWN_GRACE_MS=600000 must be at least GUARD_TOTAL_DEADLINE_MS=900000",
		);
	});

	test("defaults the guard deadline to 600s while preserving an inherited value", () => {
		const source = readFileSync(runnerScript, "utf8");
		expect(source).toContain(
			"GUARD_TOTAL_DEADLINE_MS=${GUARD_TOTAL_DEADLINE_MS:-600000}",
		);
		expect(source).toContain(
			'validate_bounded_ms GUARD_TOTAL_DEADLINE_MS "$GUARD_TOTAL_DEADLINE_MS" 1 2147483647',
		);
		expect(source).toContain(
			'GUARD_TOTAL_DEADLINE_MS="$GUARD_TOTAL_DEADLINE_MS"',
		);
		expect(source).toContain(
			"GUARD_RETRY_ATTEMPT_HEADROOM_MS=${GUARD_RETRY_ATTEMPT_HEADROOM_MS:-30000}",
		);
		expect(source).toContain(
			'validate_bounded_ms GUARD_RETRY_ATTEMPT_HEADROOM_MS "$GUARD_RETRY_ATTEMPT_HEADROOM_MS" 1 2147483647',
		);
		expect(source).toContain(
			'GUARD_RETRY_ATTEMPT_HEADROOM_MS="$GUARD_RETRY_ATTEMPT_HEADROOM_MS"',
		);
		expect(source).toContain(
			"GUARD_MAX_RECOVERY_SLEEP_MS=${GUARD_MAX_RECOVERY_SLEEP_MS:-120000}",
		);
		expect(source).toContain(
			'validate_bounded_ms GUARD_MAX_RECOVERY_SLEEP_MS "$GUARD_MAX_RECOVERY_SLEEP_MS" 1 120000',
		);
		expect(source).toContain(
			'GUARD_MAX_RECOVERY_SLEEP_MS="$GUARD_MAX_RECOVERY_SLEEP_MS"',
		);
		expect(source).toContain(
			"GUARD_MAX_RECOVERY_WAITS=${GUARD_MAX_RECOVERY_WAITS:-$GUARD_EFFECTIVE_MAX_ACTIVE}",
		);
		expect(source).toContain(
			'GUARD_MAX_RECOVERY_WAITS="$GUARD_MAX_RECOVERY_WAITS"',
		);
		expect(source).not.toContain("GUARD_TOTAL_DEADLINE_MS=120000");
	});

	test("defaults the guard shutdown grace to 600s", () => {
		const source = readFileSync(runnerScript, "utf8");
		expect(source).toContain(
			"GUARD_SHUTDOWN_GRACE_MS=${GUARD_SHUTDOWN_GRACE_MS:-600000}",
		);
	});

	test("pins the remaining guard limits and retains tunnel and lifecycle supervision", () => {
		const source = readFileSync(runnerScript, "utf8");
		expect(source).toContain("GUARD_MAX_ATTEMPTS=3");
		expect(source).toContain("GUARD_RETRY_JITTER_MS=2000");
		expect(source).toContain("GUARD_MAX_INSPECTION_BYTES=65536");
		expect(source).toContain("start_ai_gateway_tunnel");
		expect(source).toContain('GUARD_UPSTREAM_PID="${upstream_pid}"');
		expect(source).toContain('waited_pids=("${child_pids[@]}")');
		expect(source).toContain('wait -n -p exited_pid "${waited_pids[@]}"');
		expect(source).toContain(
			'stop_child "hov-router upstream" "$upstream_pid" "$UPSTREAM_STOP_BUDGET_MS"',
		);
		expect(source).toContain(
			'stop_child "ai-gateway ssh tunnel" "$ai_gateway_tunnel_pid" 5000',
		);
	});

	test("makes the service-mode circuit exit while explicit operator hold remains opt-in", () => {
		const source = readFileSync(runnerScript, "utf8");
		const holdStart = source.indexOf("circuit_hold_enabled() {");
		const holdEnd = source.indexOf("\n}\n", holdStart) + 3;
		const holdSource = source.slice(holdStart, holdEnd);
		expect(holdStart).toBeGreaterThanOrEqual(0);
		expect(source).toContain("RUNNER_CIRCUIT_EXIT_STATUS=75");
		expect(source).toContain(
			"auto | AUTO) printf '%s\\n' \"$RUNNER_CIRCUIT_EXIT_STATUS\"",
		);
		expect(source).toContain('return "$circuit_status"');
		expect(holdSource).toContain(
			'1 | true | TRUE | yes | YES) [[ -z "${INVOCATION_ID:-}" ]] ;;',
		);
	});

	test("accepts only 2xx and the unauthenticated 401 gateway boundary", async () => {
		for (const status of [200, 299, 401]) {
			const fixture = await startGatewayFixture(gatewayHttpResponse(status));
			try {
				const result = await runRunnerGatewayProbe(fixture.port);
				expect(result.stdout).toContain(
					`ai-gateway tunnel already ready at 127.0.0.1:${fixture.port}`,
				);
				expect(result.stdout).toContain("starting hov-router upstream");
			} finally {
				await fixture.close();
			}
		}
	}, 15_000);

	test("rejects redirects, other errors, malformed HTTP, and connection failure", async () => {
		for (const response of [
			gatewayHttpResponse(302),
			gatewayHttpResponse(403),
			gatewayHttpResponse(503),
			"not an HTTP response\r\n",
		]) {
			const fixture = await startGatewayFixture(response);
			try {
				const result = await runRunnerGatewayProbe(fixture.port);
				expect(result.stdout).toContain(
					"ai-gateway tunnel is required; exiting",
				);
				expect(result.stdout).not.toContain("starting hov-router upstream");
			} finally {
				await fixture.close();
			}
		}

		const [closedPort] = await allocatePorts(1);
		const connectionFailure = await runRunnerGatewayProbe(closedPort);
		expect(connectionFailure.stdout).toContain(
			"ai-gateway tunnel is required; exiting",
		);
		expect(connectionFailure.stdout).not.toContain(
			"starting hov-router upstream",
		);
	}, 15_000);

	test("retains optional-tunnel startup when gateway liveness is rejected", async () => {
		const fixture = await startGatewayFixture(gatewayHttpResponse(503));
		try {
			const result = await runRunnerGatewayProbe(fixture.port, false);
			expect(result.stdout).toContain(
				"ai-gateway tunnel unavailable; continuing without last-resort fallback",
			);
			expect(result.stdout).toContain("starting hov-router upstream");
		} finally {
			await fixture.close();
		}
	}, 5_000);

	test("gives the guard its configured drain plus cushion before short child shutdowns", async () => {
		const dir = tempDir();
		const fixture = join(dir, "stubborn-stack-child.mjs");
		const eventsFile = join(dir, "events.log");
		const runnerPidFile = join(dir, "runner.pid");
		const nodeBin = Bun.which("node");
		if (!nodeBin) throw new Error("Node executable not found on PATH");
		writeFileSync(
			fixture,
			`#!${nodeBin}
import { appendFileSync } from "node:fs";
import http from "node:http";

const role = process.argv.includes("--serve") ? "upstream" : "guard";
const port = Number(role === "guard" ? process.env.GUARD_PORT : process.env.PORT);
const eventsFile = process.env.FIXTURE_EVENTS;
const record = (event) => appendFileSync(
  eventsFile,
  [
    role,
    event,
    Date.now(),
    process.env.GUARD_SHUTDOWN_GRACE_MS || "",
    process.env.GUARD_TOTAL_DEADLINE_MS || "",
    process.env.GUARD_RETRY_ATTEMPT_HEADROOM_MS || "",
  ].join(":") + "\\n",
);

const server = http.createServer((_req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end('{"status":"ok"}');
});
server.listen(port, "127.0.0.1", () => record("start"));
process.on("SIGTERM", () => {
  record("term");
  if (role === "upstream") server.close(() => process.exit(0));
});
`,
		);
		chmodSync(fixture, 0o755);

		const [upstreamPort, guardPort] = await allocatePorts(2);
		const runner = spawn(
			"bash",
			[
				"-c",
				[
					`printf '%s\\n' "$$" > ${shellQuote(shellPath(runnerPidFile))}`,
					`exec bash ${shellQuote(shellPath(runnerScript))}`,
				].join("\n"),
			],
			{
				cwd: repoRoot,
				detached: process.platform !== "win32",
				env: bashChildEnv({
					HOME: dir,
					USER: "hov-router-test",
					HOV_ROUTER_BIN: shellPath(fixture),
					GUARD_SCRIPT: shellPath(fixture),
					NODE_BIN: nodeBin,
					HOV_ROUTER_UPSTREAM_PORT: String(upstreamPort),
					GUARD_PORT: String(guardPort),
					AI_GATEWAY_TUNNEL_ENABLED: "0",
					AI_GATEWAY_TUNNEL_REQUIRED: "0",
					GUARD_TOTAL_DEADLINE_MS: "240",
					GUARD_RETRY_ATTEMPT_HEADROOM_MS: "40",
					GUARD_MAX_RECOVERY_SLEEP_MS: "120",
					GUARD_SHUTDOWN_GRACE_MS: "240",
					GUARD_SHUTDOWN_CUSHION_MS: "120",
					FIXTURE_EVENTS: shellPath(eventsFile),
				}),
				stdio: ["ignore", "pipe", "pipe"],
			},
		);
		let stdout = "";
		let stderr = "";
		runner.stdout.on("data", (chunk) => {
			stdout += chunk.toString();
		});
		runner.stderr.on("data", (chunk) => {
			stderr += chunk.toString();
		});

		try {
			await waitFor(
				() => stdout.includes("hov-router stack ready"),
				5_000,
				() => `runner did not become ready:\n${stdout}\n${stderr}`,
			);
			const exit = new Promise<{
				code: number | null;
				signal: NodeJS.Signals | null;
				at: number;
			}>((resolve) => {
				runner.once("exit", (code, signal) =>
					resolve({ code, signal, at: Date.now() }),
				);
			});
			if (process.platform === "win32") {
				// child_process.kill terminates the Windows interop wrapper without
				// delivering SIGTERM to the Linux process. Signal the recorded WSL PID
				// so the runner's real shutdown trap and child ordering are exercised.
				const stop = bash(
					`kill -TERM "$(cat ${shellQuote(shellPath(runnerPidFile))})"`,
				);
				expect(stop.exitCode).toBe(0);
			} else {
				runner.kill("SIGTERM");
			}
			const result = await Promise.race([
				exit,
				Bun.sleep(15_000).then(() => {
					throw new Error(`runner did not terminate:\n${stdout}\n${stderr}`);
				}),
			]);

			expect({ code: result.code, signal: result.signal }).toEqual({
				code: 143,
				signal: null,
			});
			const events = readFileSync(eventsFile, "utf8")
				.trim()
				.split("\n")
				.map((line) => {
					const [role, event, timestamp, grace, deadline, retryHeadroom] =
						line.split(":");
					return {
						role,
						event,
						timestamp: Number(timestamp),
						grace,
						deadline,
						retryHeadroom,
					};
				});
			const guardStart = events.find(
				(entry) => entry.role === "guard" && entry.event === "start",
			);
			const guardTerm = events.find(
				(entry) => entry.role === "guard" && entry.event === "term",
			);
			const upstreamTerm = events.find(
				(entry) => entry.role === "upstream" && entry.event === "term",
			);
			expect(guardStart?.grace).toBe("240");
			expect(guardStart?.deadline).toBe("240");
			expect(guardStart?.retryHeadroom).toBe("40");
			expect(guardTerm).toBeDefined();
			expect(upstreamTerm).toBeDefined();
			const guardStopMs =
				(upstreamTerm?.timestamp ?? 0) - (guardTerm?.timestamp ?? 0);
			expect(guardStopMs).toBeGreaterThanOrEqual(360);
			expect(guardStopMs).toBeLessThan(1_500);
			const upstreamStopMs = result.at - (upstreamTerm?.timestamp ?? 0);
			expect(upstreamStopMs).toBeLessThan(1_000);
			expect(stdout).toContain("hov-router guard");
			expect(stdout).toContain("did not stop after 360ms; sending SIGKILL");
			expect(stdout).toContain("hov-router upstream");
			expect(
				stdout
					.split("\n")
					.some(
						(line) =>
							line.includes("hov-router upstream") && line.includes("SIGKILL"),
					),
			).toBe(false);
		} finally {
			if (runner.exitCode === null && runner.signalCode === null) {
				runner.kill("SIGKILL");
			}
			if (process.platform !== "win32" && runner.pid) {
				try {
					process.kill(-runner.pid, "SIGKILL");
				} catch {
					// The process group is already gone after a successful cleanup.
				}
			}
		}
	}, 20_000);

	// A full-restart deploy cuts a guard that is still draining when its stop
	// grace ends (restart_with_stop_grace, #1101). The runner that sees that
	// must go on as after a natural drain: stop the backend at once, without
	// waiting out the rest of the guard's grace.
	test("finishes the stop promptly when the draining guard is killed from outside", async () => {
		if (process.platform === "win32") return;
		const dir = tempDir();
		const fixture = join(dir, "stubborn-guard.mjs");
		const eventsFile = join(dir, "events.log");
		const nodeBin = Bun.which("node");
		if (!nodeBin) throw new Error("Node executable not found on PATH");
		writeFileSync(
			fixture,
			`#!${nodeBin}
import { appendFileSync } from "node:fs";
import http from "node:http";

const role = process.argv.includes("--serve") ? "upstream" : "guard";
const port = Number(role === "guard" ? process.env.GUARD_PORT : process.env.PORT);
const record = (event) =>
  appendFileSync(process.env.FIXTURE_EVENTS, [role, event, Date.now(), process.pid].join(":") + "\\n");
const server = http.createServer((_req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end('{"status":"ok"}');
});
server.listen(port, "127.0.0.1", () => record("start"));
process.on("SIGTERM", () => {
  record("term");
  if (role === "upstream") server.close(() => process.exit(0));
});
`,
		);
		chmodSync(fixture, 0o755);

		const [upstreamPort, guardPort] = await allocatePorts(2);
		const runner = spawn("bash", [runnerScript], {
			cwd: repoRoot,
			detached: true,
			env: bashChildEnv({
				HOME: dir,
				USER: "hov-router-test",
				HOV_ROUTER_BIN: fixture,
				GUARD_SCRIPT: fixture,
				NODE_BIN: nodeBin,
				HOV_ROUTER_UPSTREAM_PORT: String(upstreamPort),
				GUARD_PORT: String(guardPort),
				AI_GATEWAY_TUNNEL_ENABLED: "0",
				AI_GATEWAY_TUNNEL_REQUIRED: "0",
				GUARD_TOTAL_DEADLINE_MS: "240",
				GUARD_RETRY_ATTEMPT_HEADROOM_MS: "40",
				GUARD_MAX_RECOVERY_SLEEP_MS: "120",
				GUARD_SHUTDOWN_GRACE_MS: "8000",
				GUARD_SHUTDOWN_CUSHION_MS: "120",
				FIXTURE_EVENTS: eventsFile,
			}),
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		runner.stdout.on("data", (chunk) => {
			stdout += chunk.toString();
		});
		runner.stderr.on("data", (chunk) => {
			stderr += chunk.toString();
		});
		const events = () =>
			(existsSync(eventsFile) ? readFileSync(eventsFile, "utf8") : "")
				.trim()
				.split("\n")
				.filter(Boolean)
				.map((line) => {
					const [role, event, at, pid] = line.split(":");
					return { role, event, at: Number(at), pid: Number(pid) };
				});

		try {
			await waitFor(
				() => stdout.includes("hov-router stack ready"),
				5_000,
				() => `runner did not become ready:\n${stdout}\n${stderr}`,
			);
			const exit = new Promise<{ code: number | null; at: number }>(
				(resolve) => {
					runner.once("exit", (code) => resolve({ code, at: Date.now() }));
				},
			);
			runner.kill("SIGTERM");
			await waitFor(
				() => events().some((e) => e.role === "guard" && e.event === "term"),
				5_000,
				() => `guard never saw TERM:\n${stdout}\n${stderr}`,
			);
			const guard = events().find(
				(e) => e.role === "guard" && e.event === "start",
			);
			if (!guard) throw new Error("guard start was not recorded");
			const killedAt = Date.now();
			process.kill(guard.pid, "SIGKILL");

			const result = await Promise.race([
				exit,
				Bun.sleep(6_000).then(() => {
					throw new Error(`runner did not terminate:\n${stdout}\n${stderr}`);
				}),
			]);
			expect(result.code).toBe(143);
			const upstreamTerm = events().find(
				(e) => e.role === "upstream" && e.event === "term",
			);
			expect(upstreamTerm).toBeDefined();
			// The upstream stop follows the kill within the runner's poll, not
			// after the guard's 8 s grace.
			expect((upstreamTerm?.at ?? Infinity) - killedAt).toBeLessThan(1_500);
			expect(result.at - killedAt).toBeLessThan(3_000);
			expect(stdout).not.toContain("did not stop after 8120ms");
		} finally {
			if (runner.exitCode === null && runner.signalCode === null) {
				runner.kill("SIGKILL");
			}
			if (runner.pid) {
				try {
					process.kill(-runner.pid, "SIGKILL");
				} catch {
					// The process group is already gone after a successful cleanup.
				}
			}
		}
	}, 20_000);
});

describe("validate_main_deploy_source", () => {
	const tip = "a".repeat(40);
	function runSourceGate(...args: string[]) {
		return bash(
			[
				`source ${shellQuote(helperScriptForShell)}`,
				`validate_main_deploy_source ${args.map(shellQuote).join(" ")}`,
			].join("\n"),
		);
	}

	test("accepts a detached snapshot at the bootstrap SHA, still the origin/main tip", () => {
		const result = runSourceGate("", tip, tip, tip);

		expect(result.exitCode).toBe(0);
		expect(capturedOutput(result.stderr, "stderr")).toBe("");
		expect(capturedOutput(result.stdout, "stdout")).toContain(
			"is a detached snapshot of refs/remotes/origin/main",
		);
	});

	test("rejects a branch checkout even at the right commit", () => {
		for (const ref of ["refs/heads/main", "refs/heads/feature"]) {
			const result = runSourceGate(ref, tip, tip, tip);

			expect(result.exitCode).toBe(1);
			expect(capturedOutput(result.stderr, "stderr")).toContain(
				`the deploy snapshot is on ${ref}`,
			);
		}
	});

	test("rejects a snapshot at a commit other than the one the bootstrap named", () => {
		const result = runSourceGate("", "b".repeat(40), tip, tip);

		expect(result.exitCode).toBe(1);
		expect(capturedOutput(result.stderr, "stderr")).toContain(
			"not at the bootstrap-named aaaaaaaaaaaa",
		);
	});

	test("rejects a bootstrap whose origin/main has moved since", () => {
		const moved = "c".repeat(40);
		const result = runSourceGate("", tip, moved, tip);

		expect(result.exitCode).toBe(1);
		expect(capturedOutput(result.stderr, "stderr")).toContain(
			"moved from aaaaaaaaaaaa to cccccccccccc",
		);
	});

	test("refuses the old three-argument call and abbreviated SHAs", () => {
		const threeArgs = runSourceGate("", tip, tip);
		expect(threeArgs.exitCode).toBe(2);
		expect(capturedOutput(threeArgs.stderr, "stderr")).toContain(
			"requires: checkout-ref HEAD-SHA origin-main-SHA bootstrap-SHA",
		);

		const short = runSourceGate("", tip, tip, "aaaaaaa");
		expect(short.exitCode).toBe(2);
		expect(capturedOutput(short.stderr, "stderr")).toContain(
			"requires full lowercase Git SHAs",
		);
	});
});

describe("deploy_schema_digest", () => {
	test("hashes each input as path, NUL, byte length, NUL, then the bytes", () => {
		const root = tempDir();
		mkdirSync(join(root, "packages", "database", "src"), { recursive: true });
		// A multi-byte character makes the byte length differ from the string length.
		const bytes = Buffer.from("export const migration = 'é';\n");
		writeFileSync(join(root, "packages/database/src/migrations.ts"), bytes);
		const expected = createHash("sha256")
			.update(`packages/database/src/migrations.ts\0${bytes.length}\0`)
			.update(bytes)
			.digest("hex");

		const result = bash(
			[
				`source ${shellQuote(helperScriptForShell)}`,
				`deploy_schema_digest ${shellQuote(root)}`,
			].join("\n"),
		);

		expectCommandOk(result);
		expect(capturedOutput(result.stdout, "stdout")).toBe(expected);
	});

	test("fails, rather than hashing nothing, when an input is missing", () => {
		const result = bash(
			[
				`source ${shellQuote(helperScriptForShell)}`,
				`deploy_schema_digest ${shellQuote(tempDir())}`,
			].join("\n"),
		);

		expect(result.exitCode).not.toBe(0);
		expect(capturedOutput(result.stdout, "stdout")).toBe("");
		expect(capturedOutput(result.stderr, "stderr")).toContain(
			"schema digest input packages/database/src/migrations.ts is unreadable",
		);
	});
});

// The five files a backend-only handoff must find byte-identical to the
// running ingress, keyed as runtime.json's `ingress` object keys them.
const handoffInputs = {
	runner: "scripts/run-hov-router.sh",
	guard: "scripts/hov-router-guard.mjs",
	policy: "scripts/hov-router-guard-policy.mjs",
	timing: "scripts/hov-router-managed-timing.mjs",
	transaction: "scripts/hov-router-deployment-transaction.mjs",
} as const;
type HandoffKey = keyof typeof handoffInputs;

function sha256File(path: string): string {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

// A source tree carrying the handoff inputs and a schema file, plus a handoff
// directory whose runtime.json records exactly that tree: the state in which a
// deploy of this tree may hand off without restarting the guard.
function createHandoffFixture() {
	const root = realpathSync(tempDir());
	const source = join(root, "source");
	mkdirSync(join(source, "scripts"), { recursive: true });
	mkdirSync(join(source, "packages", "database", "src"), { recursive: true });
	const files = {} as Record<HandoffKey, string>;
	for (const [key, path] of Object.entries(handoffInputs) as [
		HandoffKey,
		string,
	][]) {
		files[key] = join(source, path);
		writeFileSync(files[key], `// ${key} fixture\n`);
	}
	const migrations = Buffer.from("export const schema = 1;\n");
	writeFileSync(
		join(source, "packages/database/src/migrations.ts"),
		migrations,
	);
	const schema = createHash("sha256")
		.update(`packages/database/src/migrations.ts\0${migrations.length}\0`)
		.update(migrations)
		.digest("hex");

	const handoffDir = join(root, "handoff");
	const controlDir = join(root, "control");
	const pin = join(root, "50-pinned-build.conf");
	mkdirSync(handoffDir);
	mkdirSync(controlDir);
	writeFileSync(join(controlDir, "deploy.sock"), "");
	writeFileSync(pin, "[Service]\n");
	const runtime = join(handoffDir, "runtime.json");
	const base = {
		schemaDigest: schema,
		ingress: Object.fromEntries(
			(Object.keys(handoffInputs) as HandoffKey[]).map((key) => [
				key,
				sha256File(files[key]),
			]),
		) as Record<HandoffKey, string>,
		pinPath: pin,
		pinHash: sha256File(pin),
		controlDir,
		oldPid: 4242,
		generation: 3,
	};
	const writeRuntime = (value: unknown) =>
		writeFileSync(
			runtime,
			typeof value === "string" ? value : JSON.stringify(value),
		);
	writeRuntime(base);
	return {
		root,
		source,
		files,
		schema,
		handoffDir,
		controlDir,
		pin,
		runtime,
		base,
		writeRuntime,
	};
}
type HandoffFixture = ReturnType<typeof createHandoffFixture>;

// `sudo` mode runs through a pass-through sudo on PATH, so both modes run the
// same node program as this (non-root) user and must reach the same verdict.
// A pass-through `sudo` on PATH that records each command it runs, so tests
// can show which paths elevate and which never do.
function recordingSudo(): { dir: string; calls: () => string[] } {
	const dir = tempDir();
	const log = join(dir, "sudo.log");
	writeFileSync(
		join(dir, "sudo"),
		`#!/bin/sh\nprintf '%s\\n' "$*" >> ${shellQuote(log)}\nexec "$@"\n`,
	);
	chmodSync(join(dir, "sudo"), 0o755);
	return {
		dir,
		calls: () =>
			existsSync(log)
				? readFileSync(log, "utf8").split("\n").filter(Boolean)
				: [],
	};
}

function runEligibility(fixture: HandoffFixture, mode: "user" | "sudo") {
	const sudo = recordingSudo();
	const args = [
		mode,
		fixture.runtime,
		fixture.files.runner,
		fixture.files.guard,
		fixture.files.policy,
		fixture.files.timing,
		fixture.files.transaction,
		fixture.schema,
	];
	const result = bash(
		[
			`PATH=${shellQuote(sudo.dir)}:"$PATH"`,
			`source ${shellQuote(helperScriptForShell)}`,
			"status=0",
			`reason="$(backend_handoff_eligible ${args.map(shellQuote).join(" ")})" || status=$?`,
			'printf "%s\\n%s" "$status" "$reason"',
		].join("\n"),
	);
	expectCommandOk(result);
	const [status, ...reason] = capturedOutput(result.stdout, "stdout").split(
		"\n",
	);
	return {
		status: Number(status),
		reason: reason.join("\n"),
		sudo: sudo.calls(),
	};
}

const runningAsRoot =
	typeof process.getuid === "function" && process.getuid() === 0;

describe("judge_schema", () => {
	const live = { schemaDigest: "a".repeat(64), backendSourceSha: "b".repeat(40), oldPid: 4242 };
	/** The digest a deploy carries, with the layout check answering `code`. */
	function digest(runtime: unknown, code: number, note = "why") {
		const root = tempDir();
		mkdirSync(join(root, "packages/database/src"), { recursive: true });
		writeFileSync(join(root, "packages/database/src/migrations.ts"), "new\n");
		const file = join(root, "runtime.json");
		writeFileSync(file, JSON.stringify(runtime));
		const bin = tempDir();
		writeFileSync(
			join(bin, "bun"),
			`#!/bin/sh\nprintf '%s\\n' "$*" >> ${shellQuote(join(bin, "log"))}\necho ${shellQuote(note)}\nexit ${code}\n`,
			{ mode: 0o755 },
		);
		const run = (command: string) =>
			capturedOutput(
				bash(
					`PATH=${shellQuote(bin)}:"$PATH"; source ${shellQuote(helperScriptForShell)}; ${command}`,
				).stdout,
				"stdout",
			);
		return {
			root,
			own: run(`deploy_schema_digest ${shellQuote(root)}`),
			lines: run(
				`judge_schema ${shellQuote(root)} ${shellQuote(file)}`,
			)
				.trimEnd()
				.split("\n"),
			asked: existsSync(join(bin, "log"))
				? readFileSync(join(bin, "log"), "utf8").trim()
				: null,
		};
	}

	test("keeps the running digest only when the check says the upgrade only adds", () => {
		const adds = digest(live, 0, "only adds");
		expect(adds.lines).toEqual([live.schemaDigest, "shared", "only adds"]);
		expect(adds.asked).toBe(
			`${adds.root}/scripts/hov-router-schema-check.ts ${adds.root} ${live.backendSourceSha} 4242`,
		);
		for (const code of [1, 2, 127]) {
			const other = digest(live, code, "removes table x");
			expect(other.lines).toEqual([other.own, "replaced", "removes table x"]);
		}
		const crashed = digest(live, 1, "");
		expect(crashed.lines).toEqual([
			crashed.own,
			"replaced",
			"could not test the upgrade",
		]);
		// migrations.ts is unchanged, but something it is built from may not be.
		const same = digest({ ...live, schemaDigest: adds.own }, 1, "adds index y");
		expect(same.lines).toEqual([adds.own, "replaced", "adds index y"]);
	});

	test("asks nothing when no running build is recorded", () => {
		for (const runtime of [
			{},
			{ ...live, oldPid: "4242" },
			{ ...live, backendSourceSha: "$(reboot)" },
		]) {
			const result = digest(runtime, 0);
			expect(result).toMatchObject({ lines: [result.own], asked: null });
		}
	});
});

describe("backend_handoff_eligible", () => {
	const cases: {
		name: string;
		mutate: (fixture: HandoffFixture) => void;
		status: 0 | 1 | 2;
		reason: (fixture: HandoffFixture) => string;
		skip?: boolean;
		// Decided by the shell pre-checks, before any (elevated) node runs.
		precheck?: boolean;
	}[] = [
		{
			name: "the running generation matches the target",
			mutate: () => {},
			status: 0,
			reason: () => "",
		},
		{
			name: "no runtime.json",
			mutate: (f) => rmSync(f.runtime),
			status: 1,
			reason: (f) =>
				`no ${f.runtime}, so no running backend-handoff runtime is recorded`,
			precheck: true,
		},
		{
			name: "runtime.json is not JSON",
			mutate: (f) => f.writeRuntime("{not json"),
			status: 1,
			reason: () => "runtime.json is not valid JSON",
		},
		{
			name: "a different schema digest",
			mutate: (f) =>
				f.writeRuntime({ ...f.base, schemaDigest: "e".repeat(64) }),
			status: 1,
			reason: (f) =>
				`schema digest changed (running eeeeeeeeeeee, target ${f.schema.slice(0, 12)})`,
		},
		...(Object.keys(handoffInputs) as HandoffKey[]).map((key) => ({
			name: `different ${key} bytes`,
			mutate: (f: HandoffFixture) =>
				writeFileSync(f.files[key], `// changed ${key}\n`),
			status: 1 as const,
			reason: () => `${key} bytes differ from the running ingress`,
		})),
		{
			name: "no ingress record",
			mutate: (f) => f.writeRuntime({ ...f.base, ingress: undefined }),
			status: 1,
			reason: () => "runtime.json is malformed",
		},
		{
			name: "no pinPath",
			mutate: (f) => f.writeRuntime({ ...f.base, pinPath: undefined }),
			status: 1,
			reason: () => "runtime.json has no pinPath",
		},
		{
			name: "a changed systemd pin",
			mutate: (f) => writeFileSync(f.pin, "[Service]\nEnvironment=CHANGED=1\n"),
			status: 1,
			reason: () => "systemd pin changed since the running generation started",
		},
		{
			name: "a missing systemd pin",
			mutate: (f) => rmSync(f.pin),
			status: 1,
			reason: (f) => `systemd pin ${f.pin} is missing`,
		},
		{
			name: "a missing control socket",
			mutate: (f) => rmSync(join(f.controlDir, "deploy.sock")),
			status: 1,
			reason: (f) => `control socket ${f.controlDir}/deploy.sock is missing`,
		},
		{
			name: "a non-integer oldPid",
			mutate: (f) => f.writeRuntime({ ...f.base, oldPid: "4242" }),
			status: 1,
			reason: () => "runtime.json oldPid is not an integer",
		},
		{
			name: "a non-integer generation",
			mutate: (f) => f.writeRuntime({ ...f.base, generation: 1.5 }),
			status: 1,
			reason: () => "runtime.json generation is not an integer",
		},
		{
			name: "a missing target file",
			mutate: (f) => rmSync(f.files.timing),
			status: 2,
			reason: () => "target timing is missing",
		},
		{
			// An unreadable input that does not depend on file modes, so it
			// still runs when the suite runs as root.
			name: "a directory at a target file path",
			mutate: (f) => {
				rmSync(f.files.timing);
				mkdirSync(f.files.timing);
			},
			status: 2,
			reason: () => "cannot read target timing (EISDIR)",
		},
		{
			name: "a directory at the runtime.json path",
			mutate: (f) => {
				rmSync(f.runtime);
				mkdirSync(f.runtime);
			},
			status: 2,
			reason: (f) => `${f.runtime} is not a regular file`,
			precheck: true,
		},
		{
			name: "an unreadable runtime.json",
			mutate: (f) => chmodSync(f.runtime, 0o000),
			status: 2,
			reason: () => "cannot read runtime.json (EACCES)",
			skip: runningAsRoot,
		},
		{
			name: "an unsearchable handoff directory",
			mutate: (f) => chmodSync(f.handoffDir, 0o000),
			status: 2,
			reason: (f) => `cannot search ${f.handoffDir}`,
			skip: runningAsRoot,
			precheck: true,
		},
	];

	for (const { name, mutate, status, reason, skip, precheck } of cases) {
		test.skipIf(skip === true)(
			`${name}: returns ${status} in both modes`,
			() => {
				const fixture = createHandoffFixture();
				mutate(fixture);
				// sudo mode runs the comparison as root and user mode never elevates.
				const elevated = [
					"node",
					"-",
					fixture.runtime,
					fixture.files.runner,
					fixture.files.guard,
					fixture.files.policy,
					fixture.files.timing,
					fixture.files.transaction,
					fixture.schema,
				].join(" ");
				try {
					for (const mode of ["user", "sudo"] as const) {
						expect({ mode, ...runEligibility(fixture, mode) }).toEqual({
							mode,
							status,
							reason: reason(fixture),
							sudo: mode === "sudo" && precheck !== true ? [elevated] : [],
						});
					}
				} finally {
					// Restore permissions so afterEach can remove the fixture.
					chmodSync(fixture.handoffDir, 0o755);
					if (
						existsSync(fixture.runtime) &&
						statSync(fixture.runtime).isFile()
					) {
						chmodSync(fixture.runtime, 0o644);
					}
				}
			},
		);
	}

	test("rejects a call without the privilege mode", () => {
		const fixture = createHandoffFixture();
		const result = bash(
			[
				`source ${shellQuote(helperScriptForShell)}`,
				`backend_handoff_eligible ${shellQuote(fixture.runtime)} a b c d e f`,
			].join("\n"),
		);
		expect(result.exitCode).toBe(2);
		expect(capturedOutput(result.stdout, "stdout")).toContain(
			"requires: sudo|user runtime runner guard policy timing transaction schema",
		);
	});
});

describe("deploy --check report", () => {
	// Run the script's own report function against a fixture tree, handoff
	// directory and health document (curl reads file:// URLs).
	function runReport(
		fixture: HandoffFixture,
		health: unknown,
		headSha = "a".repeat(40),
		host: { legacyUnitFile?: string; pin?: string } = {},
	) {
		const healthFile = join(fixture.root, "health.json");
		writeFileSync(
			healthFile,
			typeof health === "string" ? health : JSON.stringify(health),
		);
		const source = readFileSync(deployScript, "utf8");
		const start = source.indexOf("decide_restart() {");
		copyFileSync(
			join(repoRoot, "scripts/hov-router-deployment-transaction.mjs"),
			fixture.files.transaction,
		);
		copyFileSync(
			join(repoRoot, "scripts/hov-router-deploy-classify.mjs"),
			join(fixture.source, "scripts/hov-router-deploy-classify.mjs"),
		);
		if (statSync(fixture.runtime).isFile())
			fixture.writeRuntime({
				...fixture.base,
				oldPid: process.pid,
				oldStartTime: readFileSync(`/proc/${process.pid}/stat`, "utf8")
					.split(") ")[1]
					.split(" ")[19],
			});
		const end = source.indexOf("rollback_on_failure() {");
		expect(start).toBeGreaterThan(0);
		expect(end).toBeGreaterThan(start);
		const sudo = recordingSudo();
		const result = bash(
			[
				"set -Eeuo pipefail",
				`PATH=${shellQuote(sudo.dir)}:"$PATH"`,
				`source ${shellQuote(helperScriptForShell)}`,
				source.slice(start, end),
				`HEAD_SHA=${shellQuote(headSha)}`,
				"VERSION=1.2.3",
				"GUARD_POLICY_ID=pool-exhaustion-finite-recovery-v1",
				`REPO_ROOT=${shellQuote(fixture.source)}`,
				`HANDOFF_DIR=${shellQuote(fixture.handoffDir)}`,
				`HEALTH_URL=${shellQuote(`file://${healthFile}`)}`,
				`GUARD_HEALTH_URL=${shellQuote(`file://${healthFile}`)}`,
				`LEGACY_UNIT_FILE=${shellQuote(host.legacyUnitFile ?? join(fixture.root, "absent", "ccflare-stack.service"))}`,
				`PIN=${shellQuote(host.pin ?? join(fixture.root, "absent", "50-pinned-build.conf"))}`,
				"report_deploy_plan",
			].join("\n"),
		);
		expectCommandOk(result);
		// --check never elevates, whatever the verdict.
		expect(sudo.calls()).toEqual([]);
		return capturedOutput(result.stdout, "stdout");
	}

	test("reports the target, live build and managed bootstrap requirement", () => {
		const output = runReport(createHandoffFixture(), { git_sha: "e784510d" });

		expect(output).toContain(
			"target:  aaaaaaaaaaaa (refs/remotes/origin/main, v1.2.3)",
		);
		expect(output).toContain("live:    e784510d\n");
		expect(output).toContain(
			"restart: full restart: managed worker bootstrap required",
		);
	});

	test("says when the live build is already the target", () => {
		const output = runReport(createHandoffFixture(), { git_sha: "aaaaaaaa" });

		expect(output).toContain(
			"live:    aaaaaaaa (already the target; a deploy would rebuild and re-verify it)",
		);
	});

	test("reports the live build as unavailable without a valid git_sha", () => {
		for (const health of [
			{ status: "ok" },
			{ git_sha: "not-a-sha" },
			"not json",
		]) {
			expect(runReport(createHandoffFixture(), health)).toContain(
				"live:    unavailable (file://",
			);
		}
	});

	test("names the first field that forces a full restart", () => {
		const fixture = createHandoffFixture();
		writeFileSync(fixture.files.guard, "// newer guard\n");

		expect(runReport(fixture, { git_sha: "e784510d" })).toContain(
			"restart: full restart: managed worker bootstrap required",
		);
	});

	test("reports an undecidable verdict as unknown, never as backend-only", () => {
		const noSchema = createHandoffFixture();
		rmSync(join(noSchema.source, "packages/database/src/migrations.ts"));
		expect(runReport(noSchema, {})).toContain(
			"restart: unknown: could not compute the target's schema digest",
		);

		const runtimeIsDirectory = createHandoffFixture();
		rmSync(runtimeIsDirectory.runtime);
		mkdirSync(runtimeIsDirectory.runtime);
		expect(runReport(runtimeIsDirectory, {})).toContain(
			"restart: unknown: deployment identity unavailable:",
		);
	});

	test("names a host still on the 7.x unit, and stays quiet once it has moved", () => {
		const fixture = createHandoffFixture();
		const legacyUnitFile = join(fixture.root, "ccflare-stack.service");
		// The handoff fixture writes its own pin at the root; this host's is not there yet.
		mkdirSync(join(fixture.root, "hov-router.service.d"));
		const pin = join(
			fixture.root,
			"hov-router.service.d",
			"50-pinned-build.conf",
		);
		writeFileSync(legacyUnitFile, "[Service]\n");
		const host = { legacyUnitFile, pin };

		expect(
			runReport(fixture, { git_sha: "e784510d" }, undefined, host),
		).toContain(
			`host:    a deploy refuses: ccflare-stack.service is installed and ${pin} does not exist yet; move this host once with scripts/hov-router-cutover.sh`,
		);
		// After the cutover the old unit stays for its revert, beside the new pin.
		writeFileSync(pin, "# BEGIN hov-router managed deployment\n");
		expect(
			runReport(fixture, { git_sha: "e784510d" }, undefined, host),
		).not.toContain("host:");
	});
});

describe("what a deploy may do without being asked", () => {
	/** Run the script's own decision with its judges answering as told. */
	function decide(
		classifier: { status: number; reason: string },
		schema: "shared" | "replaced" | "",
		asked = 0,
	) {
		const source = readFileSync(deployScript, "utf8");
		const root = tempDir();
		mkdirSync(join(root, "scripts"));
		writeFileSync(
			join(root, "scripts/hov-router-deploy-classify.mjs"),
			`console.log(${JSON.stringify(classifier.reason)});\n${classifier.status > 128 ? 'process.kill(process.pid, "SIGKILL");setInterval(()=>{},1000);' : `process.exitCode=${classifier.status};`}\n`,
		);
		return bash(
			[
				"set -Eeuo pipefail",
				source.slice(
					source.indexOf("decide_restart() {"),
					source.indexOf("# --check: report what a deploy of HEAD_SHA would do"),
				),
				`judge_schema() { printf '%s\\n' carried ${schema ? `${schema} 'the upgrade note'` : ""}; }`,
				"deploy_schema_digest() { echo own; }",
				"renders_installed_pin() { return 1; }",
				`HANDOFF_DIR=${shellQuote(root)} REPO_ROOT=${shellQuote(root)} HEAD_SHA=x PIN=x GUARD_POLICY_ID=x GUARD_HEALTH_URL=x FULL_RESTART=${asked}`,
				`decide_restart ${shellQuote(root)}`,
				'echo "$RESTART_STATUS $SCHEMA_DIGEST"',
				"require_decided_restart",
				"echo went on",
			].join("\n"),
		);
	}
	const output = (result: ReturnType<typeof bash>) =>
		capturedOutput(result.stdout, "stdout").trim().split("\n");

	test("a full restart runs only when it was asked for by name", () => {
		const full = { status: 1, reason: "owner changed" };
		const refused = decide(full, "replaced");
		expect(refused.exitCode).toBe(1);
		expect(output(refused)).toEqual(["1 own"]);
		const message = capturedOutput(refused.stderr, "stderr");
		expect(message).toContain(
			"refusing to deploy: this needs a full restart: owner changed (the upgrade note)",
		);
		expect(message).toContain("--full-restart");
		expect(output(decide(full, "shared", 1))).toEqual(["1 own", "went on"]);
	});

	test("a backend swap runs only while both builds can use the database", () => {
		const backend = { status: 0, reason: "" };
		expect(output(decide(backend, "shared"))).toEqual(["0 carried", "went on"]);
		// No verdict at all is not a yes.
		for (const schema of ["replaced", ""] as const) {
			const refused = decide(backend, schema);
			expect(refused.exitCode).toBe(1);
			expect(output(refused)).toEqual(["1 own"]);
		}
		for (const status of [3, 4])
			expect(output(decide({ status, reason: "x" }, "shared"))).toEqual([
				`${status} carried`,
				"went on",
			]);
	});

	test("an unknown verdict or a classifier that died stops nothing, even when asked", () => {
		for (const [status, reason, says] of [
			[2, "pin is ambiguous", "HOLD: pin is ambiguous;"],
			[70, "", "HOLD: the classifier exited 70;"],
			[137, "", "HOLD: "],
			[1, "", "HOLD: the classifier gave no reason;"],
		] as const) {
			const held = decide({ status, reason }, "shared", 1);
			expect(held.exitCode).toBe(70);
			expect(output(held)).toEqual([`${status === 1 ? 2 : status} carried`]);
			expect(capturedOutput(held.stderr, "stderr")).toContain(says);
		}
	});
});

describe("legacy unit refusal", () => {
	function reason(legacyExists: boolean, pinExists: boolean, state: string) {
		const dir = tempDir();
		const legacy = join(dir, "ccflare-stack.service");
		const pin = join(dir, "50-pinned-build.conf");
		if (legacyExists) writeFileSync(legacy, "[Service]\n");
		if (pinExists) writeFileSync(pin, "\n");
		return bash(
			[
				`source ${shellQuote(helperScriptForShell)}`,
				`legacy_unit_host_reason ${shellQuote(legacy)} ${shellQuote(pin)} ${shellQuote(state)}`,
			].join("\n"),
		);
	}

	test("refuses while the old unit runs, even beside a new pin", () => {
		for (const state of ["active", "activating", "reloading", "deactivating"]) {
			const result = reason(true, true, state);
			expect(result.exitCode).toBe(0);
			expect(capturedOutput(result.stdout, "stdout")).toBe(
				`ccflare-stack.service is ${state}`,
			);
		}
	});

	test("refuses an installed old unit with no new pin", () => {
		const result = reason(true, false, "inactive");
		expect(result.exitCode).toBe(0);
		expect(capturedOutput(result.stdout, "stdout")).toContain(
			"ccflare-stack.service is installed and",
		);
	});

	test("lets a moved or never-legacy host deploy", () => {
		for (const [legacy, pin, state] of [
			[true, true, "inactive"],
			[true, true, "failed"],
			[false, true, ""],
			[false, false, "inactive"],
		] as const) {
			const result = reason(legacy, pin, state);
			expect(result.exitCode).toBe(1);
			expect(capturedOutput(result.stdout, "stdout")).toBe("");
		}
	});

	test("the deploy asks before the pin validation, the build and any mutation", () => {
		const source = readFileSync(deployScript, "utf8");
		const lockWarning = source.indexOf(
			"could not record this deploy as the lock holder",
		);
		const refusal = source.indexOf(
			'legacy_unit_host_reason "$LEGACY_UNIT_FILE" "$PIN" "$LEGACY_UNIT_STATE"',
		);
		const preflight = source.indexOf(
			'validate_deploy_owned_systemd_pin "$PIN"',
			lockWarning,
		);
		expect(lockWarning).toBeGreaterThan(0);
		expect(refusal).toBeGreaterThan(lockWarning);
		expect(preflight).toBeGreaterThan(refusal);
		expect(source.slice(refusal, preflight)).toContain("exit 1");
	});
});

describe("deploy --no-prune", () => {
	test("documents preservation and still rejects unknown arguments", () => {
		const help = bash("bash scripts/deploy-hov-router.sh --no-prune --help");
		expectCommandOk(help);
		const helpText = capturedOutput(help.stdout, "stdout");
		expect(helpText).toContain("--no-prune");
		expect(helpText).toContain("--check");
		// The help range ends at the header's last line, not inside the code.
		expect(helpText).toContain("REQUIRES");
		expect(helpText).toContain("keeps the old guard's whole drain.");
		expect(helpText).not.toContain("set -Eeuo pipefail");
		const unknown = bash(
			"bash scripts/deploy-hov-router.sh --no-prune --unknown",
		);
		expect(unknown.exitCode).toBe(2);
		expect(capturedOutput(unknown.stderr, "stderr")).toContain(
			"Unknown arg: --unknown",
		);
	});

	test("combines with --check and still passes through every source gate", () => {
		const { checkout } = createDisposableDeployRepo();
		const tip = headOf(checkout);
		expectCommandOk(gitAt(checkout, "switch", "-c", "feature"));
		const scratch = tempDir();
		const check = bashAt(
			checkout,
			`TMPDIR=${shellQuote(scratch)} bash scripts/deploy-hov-router.sh --no-prune --check`,
		);
		expectCommandOk(check);
		expect(capturedOutput(check.stdout, "stdout")).toContain(
			`target:  ${tip.slice(0, 12)} (refs/remotes/origin/main, v1.0.0)`,
		);
		expectNoBootstrapLeft(checkout, scratch);

		// A full run gets as far as the version gate (which this fixture's
		// origin/main fails), so it refuses before the deploy lock or any sudo.
		const mismatched = createDisposableDeployRepo({ cliVersion: "1.0.1" });
		expectCommandOk(gitAt(mismatched.checkout, "switch", "-c", "feature"));
		const runtimeDir = tempDir();
		const full = bashAt(
			mismatched.checkout,
			`TMPDIR=${shellQuote(scratch)} XDG_RUNTIME_DIR=${shellQuote(runtimeDir)} bash scripts/deploy-hov-router.sh --no-prune`,
		);
		expect(full.exitCode).toBe(1);
		const stderr = capturedOutput(full.stderr, "stderr");
		expect(stderr).toContain("does not match apps/cli version");
		expect(stderr).not.toContain("checkout must be");
		expect(readdirSync(runtimeDir)).toEqual([]);
		expectNoBootstrapLeft(mismatched.checkout, scratch);
	});

	// Execute the actual parser and cleanup section, not a replica of its pruning
	// algorithm. All filesystem effects (including sudo rm) stay in this fixture.
	function runCleanup(flags: string, healthy = true, oldLayout = false) {
		const root = tempDir();
		const dest = join(root, "artifacts");
		const pins = join(root, "pins");
		mkdirSync(dest);
		mkdirSync(pins);
		const categories: string[][] = [[], [], [], [], []];
		for (let i = 0; i < 8; i++) {
			const paths = [
				join(dest, `hov-router-v1.0.0-${i}`),
				join(dest, "guards", `${i}`.repeat(40)),
				join(dest, "runners", `${i}`.repeat(40)),
				join(pins, `50-pinned-build.conf.bak-ordinary-${i}`),
				join(pins, `50-pinned-build.conf.bak-recovery-${i}`),
			];
			paths.forEach((path, category) => {
				if (category === 1 || category === 2) {
					mkdirSync(path, { recursive: true });
					const modules =
						category === 1
							? [
									"hov-router-guard.mjs",
									"hov-router-guard-policy.mjs",
									"hov-router-managed-timing.mjs",
									"hov-router-guard-admission.mjs",
									"hov-router-guard-config.mjs",
									"hov-router-guard-identity.mjs",
									"hov-router-guard-lifecycle.mjs",
									"hov-router-guard-runtime.mjs",
									"hov-router-guard-owner.mjs",
									"hov-router-guard-worker.mjs",
									"hov-router-deployment-transaction.mjs",
								]
							: ["run-hov-router.sh", "hov-router-deployment-transaction.mjs"];
					for (const module of oldLayout ? modules.slice(0, -1) : modules)
						writeFileSync(join(path, module), "fixture\n");
				} else writeFileSync(path, "fixture\n");
				utimesSync(path, 1000 + i, 1000 + i);
				categories[category]?.push(path);
			});
		}
		const pin = join(pins, "50-pinned-build.conf");
		writeFileSync(pin, "[Service]\n");
		const source = readFileSync(deployScript, "utf8");
		const parser = source.slice(
			source.indexOf("CHECK_ONLY=0"),
			source.indexOf("# 0) Bootstrap"),
		);
		const cleanup = source.slice(
			source.indexOf("# 8) Prune old artifacts"),
			source.indexOf("# Summary"),
		);
		const health = source.slice(
			source.indexOf('echo "==> Waiting for health'),
			source.indexOf("# 7) Verify exact binary"),
		);
		const result = bash(
			[
				"set -Eeuo pipefail",
				`source ${shellQuote(helperScriptForShell)}`,
				`set -- ${flags}`,
				parser,
				`DEST=${shellQuote(dest)}`,
				`PIN=${shellQuote(pin)}`,
				'GUARDS_ROOT="$DEST/guards"; RUNNERS_ROOT="$DEST/runners"',
				// Protect an old artifact outside the retention window as the real
				// deploy does; the other old artifacts must still prune by default.
				`DEST_BIN="$DEST/hov-router-v1.0.0-0"; GUARD_DIR="$GUARDS_ROOT/${"0".repeat(40)}"; RUNNER_DIR="$RUNNERS_ROOT/${"0".repeat(40)}"`,
				// Wider windows than the script's own, so the fixture can tell the
				// window from protection; this fixture takes no backup.
				'KEEP_BINARIES=5; KEEP_GUARDS=5; KEEP_RUNNERS=5; KEEP_BACKUPS=3; PIN_BACKUP=""',
				'sudo() { "$@"; }',
				source.slice(
					source.indexOf("GUARD_MODULES=("),
					source.indexOf("\n)", source.indexOf("GUARD_MODULES=(")) + 2,
				),
				"HEALTH_URL=fixture; GUARD_HEALTH_URL=fixture; HEALTH_WAIT_SECS=0",
				`poll_stack_health() { ${healthy ? "return 0" : "return 1"}; }`,
				health,
				cleanup,
				// The real script continues with a successful summary after cleanup.
				":",
			].join("\n"),
		);
		return { result, categories };
	}

	test("preserves every binary, guard, runner, ordinary backup and recovery backup", () => {
		const { result, categories } = runCleanup("--no-prune");
		expectCommandOk(result);
		for (const paths of categories)
			expect(paths.filter(existsSync)).toEqual(paths);
		expect(capturedOutput(result.stdout, "stdout")).toContain("preserving all");
		expect(capturedOutput(result.stdout, "stdout")).not.toContain("removed ");
	});

	test("default cleanup still removes old unprotected artifacts in every category", () => {
		const { result, categories } = runCleanup("");
		expectCommandOk(result);
		for (const paths of categories) {
			expect(existsSync(paths[1] as string)).toBe(false);
			expect(existsSync(paths[7] as string)).toBe(true);
		}
		for (const paths of categories.slice(0, 3))
			expect(existsSync(paths[0] as string)).toBe(true);
	});

	test("skips old-layout guard and runner directories as non-standard", () => {
		const { result, categories } = runCleanup("", true, true);
		expectCommandOk(result);
		for (const paths of categories.slice(1, 3))
			expect(paths.filter(existsSync)).toEqual(paths);
		expect(capturedOutput(result.stderr, "stderr")).toContain(
			"skipped non-standard guard directory",
		);
		expect(capturedOutput(result.stderr, "stderr")).toContain(
			"skipped non-standard runner directory",
		);
	});

	test("does not bypass failed health or reach cleanup after failure", () => {
		const { result, categories } = runCleanup("--no-prune", false);
		expect(result.exitCode).toBe(1);
		expect(capturedOutput(result.stderr, "stderr")).toContain(
			"did not both respond",
		);
		expect(capturedOutput(result.stdout, "stdout")).not.toContain(
			"preserving all",
		);
		for (const paths of categories)
			expect(paths.filter(existsSync)).toEqual(paths);
	});
});

describe("pin backup retention across deploys (#1111)", () => {
	const SNAPSHOT = ".bootstrap.json";

	// Run successive deploys through the script's own sections: the pin backup,
	// the bootstrap snapshot (#1110) written by the real transaction module, the
	// compare-and-swap pin install, then step 8's pruning with the given
	// KEEP_BACKUPS ("script" takes the script's own value). A "backend" deploy
	// skips the snapshot, as a backend-only handoff does. Only sudo, the build,
	// systemd and health checks are left out.
	//
	// With `builds: "script"` the binary, guard and runner limits are the
	// script's own. Each deploy then also installs its guard and runner
	// directories, as step 2 does, and its pin names them. A "backend" deploy's
	// pin names the guard, worker and runner the live pin already names, as the
	// backend-only handoff keeps the running ingress.
	function runDeploys(
		root: string,
		kinds: ("full" | "backend")[],
		{
			sudo = 'sudo() { "$@"; }',
			keep = 3,
			builds = 5,
		}: {
			sudo?: string;
			keep?: number | "script";
			builds?: 5 | "script";
		} = {},
	) {
		const dest = join(root, "artifacts");
		const handoff = join(root, "handoff");
		for (const dir of [join(dest, "guards"), join(dest, "runners"), handoff])
			mkdirSync(dir, { recursive: true });
		const source = readFileSync(deployScript, "utf8");
		const between = (start: string, end: string) => {
			const from = source.indexOf(start);
			const to = source.indexOf(end, from);
			if (from < 0 || to < 0)
				throw new Error(`deploy script marker not found: ${start} … ${end}`);
			return source.slice(from, to);
		};
		const snapshotBranch = "elif ((!BACKEND_DEPLOYMENT)); then";
		const keepBackups =
			keep === "script"
				? source.match(/^KEEP_BACKUPS=\d+$/m)?.[0]
				: `KEEP_BACKUPS=${keep}`;
		if (!keepBackups) throw new Error("KEEP_BACKUPS not found in the script");
		const buildLimits =
			builds === "script"
				? ["BINARIES", "GUARDS", "RUNNERS"].map(
						(kind) => source.match(new RegExp(`^KEEP_${kind}=\\d+$`, "m"))?.[0],
					)
				: ["KEEP_BINARIES=5", "KEEP_GUARDS=5", "KEEP_RUNNERS=5"];
		if (buildLimits.some((line) => !line))
			throw new Error("a KEEP_* build limit is missing from the script");
		const renderPin =
			builds === "script"
				? [
						'mkdir "$GUARD_DIR" "$RUNNER_DIR"',
						'for module in "${GUARD_MODULES[@]}"; do printf "fixture\\n" >"$GUARD_DIR/$module"; done',
						'printf "fixture\\n" >"$RUNNER_DIR/run-hov-router.sh"; printf "fixture\\n" >"$RUNNER_DIR/hov-router-deployment-transaction.mjs"',
						// Each deploy's artifacts are newer than the last one's.
						'touch -d "@$((1700000000 + deploy))" "$DEST_BIN" "$GUARD_DIR" "$RUNNER_DIR"',
						'if [[ "${KINDS[$deploy]}" == backend ]]; then',
						'GUARD_SCRIPT="$(sed -n "s/^Environment=GUARD_SCRIPT=//p" "$PIN")"; WORKER_PATH="$(sed -n "s/^Environment=HOV_ROUTER_WORKER_PATH=//p" "$PIN")"; RUNNER_SCRIPT="$(sed -n "s/^ExecStart=//p" "$PIN")"',
						'else GUARD_SCRIPT="$GUARD_DIR/hov-router-guard.mjs"; WORKER_PATH="$GUARD_DIR/hov-router-guard-worker.mjs"; RUNNER_SCRIPT="$RUNNER_DIR/run-hov-router.sh"; fi',
						'PIN_RENDERED="$DEST/rendered-$SHORT"; printf "[Service]\\nEnvironment=HOV_ROUTER_BIN=%s\\nEnvironment=GUARD_SCRIPT=%s\\nEnvironment=HOV_ROUTER_WORKER_PATH=%s\\nExecStart=%s\\n" "$DEST_BIN" "$GUARD_SCRIPT" "$WORKER_PATH" "$RUNNER_SCRIPT" >"$PIN_RENDERED"',
					]
				: [
						'PIN_RENDERED="$DEST/rendered-$SHORT"; printf "[Service]\\nEnvironment=HOV_ROUTER_BIN=%s\\n" "$DEST_BIN" >"$PIN_RENDERED"',
					];
		return bash(
			[
				"set -Eeuo pipefail",
				`source ${shellQuote(helperScriptForShell)}`,
				"set --",
				between("CHECK_ONLY=0", "# 0) Bootstrap"),
				`DEST=${shellQuote(dest)}; PIN=${shellQuote(join(root, "pins", "50-pinned-build.conf"))}; HANDOFF_DIR=${shellQuote(handoff)}`,
				`SOURCE_TRANSACTION=${shellQuote(join(repoRoot, "scripts", "hov-router-deployment-transaction.mjs"))}; SCHEMA_DIGEST=${"c".repeat(64)}`,
				'GUARDS_ROOT="$DEST/guards"; RUNNERS_ROOT="$DEST/runners"',
				buildLimits.join("; "),
				keepBackups,
				sudo,
				`${between("GUARD_MODULES=(", "\n)")}\n)`,
				`KINDS=(${kinds.join(" ")})`,
				'for deploy in "${!KINDS[@]}"; do',
				'SHORT="d$(printf %011d "$((deploy + 1))")"; HEAD_SHA="$(printf %040d "$((deploy + 1))")"',
				'DEST_BIN="$DEST/hov-router-v1.0.0-$SHORT"; printf "binary %s\\n" "$SHORT" >"$DEST_BIN"',
				'GUARD_DIR="$GUARDS_ROOT/$HEAD_SHA"; RUNNER_DIR="$RUNNERS_ROOT/$HEAD_SHA"',
				...renderPin,
				between('PIN_BACKUP="${PIN}.bak-', "\n\n# Render from the exact backup"),
				'if [[ "${KINDS[$deploy]}" == full ]]; then',
				between(snapshotBranch, 'PIN_STAGED="${PIN}.new-').slice(
					snapshotBranch.length,
				),
				between('PIN_STAGED="${PIN}.new-', "\n\nfor expected_line in"),
				// Production snapshots are root 0600, and step 8 runs as the
				// deploying user, so it cannot read them.
				`find "$(dirname "$PIN")" -maxdepth 1 -name '*${SNAPSHOT}' -exec chmod 000 {} +`,
				between("# 8) Prune old artifacts", "# Summary"),
				"done",
				// The real script continues with a successful summary after cleanup.
				":",
			].join("\n"),
		);
	}

	function pinDir(root: string) {
		const pins = join(root, "pins");
		mkdirSync(pins);
		writeFileSync(join(pins, "50-pinned-build.conf"), "[Service]\n");
		return pins;
	}

	function backupsAndSnapshots(pins: string) {
		const names = readdirSync(pins).sort();
		return {
			backups: names.filter(
				(name) =>
					name.startsWith("50-pinned-build.conf.bak-") &&
					!name.includes(SNAPSHOT),
			),
			snapshots: names.filter((name) => name.endsWith(SNAPSHOT)),
		};
	}

	// The deploy that took a backup is the short SHA at the end of its name.
	const deployOf = (name: string) =>
		name.replace(SNAPSHOT, "").slice(-"d00000000001".length);

	function expectSnapshotsReferenceTheirBackups(
		pins: string,
		snapshots: string[],
	) {
		for (const snapshot of snapshots) {
			const path = join(pins, snapshot);
			chmodSync(path, 0o600);
			const { backup, priorPin } = JSON.parse(readFileSync(path, "utf8")) as {
				backup: string;
				priorPin: { bytes: string };
			};
			expect(backup).toBe(join(pins, snapshot.slice(0, -SNAPSHOT.length)));
			expect(existsSync(backup)).toBe(true);
			// The snapshot carries the very pin its backup holds.
			expect(Buffer.from(priorPin.bytes, "base64").toString()).toBe(
				readFileSync(backup, "utf8"),
			);
		}
	}

	test("full-restart deploys keep three pin backups, each with its own snapshot", () => {
		const root = tempDir();
		const pins = pinDir(root);
		const result = runDeploys(root, Array(6).fill("full"));
		expectCommandOk(result);
		const { backups, snapshots } = backupsAndSnapshots(pins);
		expect(backups.map(deployOf)).toEqual([
			"d00000000004",
			"d00000000005",
			"d00000000006",
		]);
		expect(snapshots).toEqual(backups.map((name) => `${name}${SNAPSHOT}`));
		expectSnapshotsReferenceTheirBackups(pins, snapshots);
		expect(readFileSync(join(pins, "50-pinned-build.conf"), "utf8")).toContain(
			"hov-router-v1.0.0-d00000000006",
		);
		// Snapshots hold no pin references; reading them as pins fails.
		expect(capturedOutput(result.stderr, "stderr")).not.toContain(
			"Permission denied",
		);
	}, 60000);

	test("backend-only deploys keep their backups in the same window without a snapshot", () => {
		const root = tempDir();
		const pins = pinDir(root);
		const result = runDeploys(root, [
			"full",
			"backend",
			"full",
			"full",
			"backend",
			"full",
		]);
		expectCommandOk(result);
		const { backups, snapshots } = backupsAndSnapshots(pins);
		expect(backups.map(deployOf)).toEqual([
			"d00000000004",
			"d00000000005",
			"d00000000006",
		]);
		expect(snapshots.map(deployOf)).toEqual(["d00000000004", "d00000000006"]);
		expectSnapshotsReferenceTheirBackups(pins, snapshots);
	}, 60000);

	test("an orphaned snapshot is removed, and neither it nor an unfinished snapshot write takes a backup's place", () => {
		const root = tempDir();
		const pins = pinDir(root);
		// An older deploy's pruning removed this snapshot's backup (#1111), and
		// a snapshot write stopped before its rename. Both are newer than every
		// backup, so counting them would crowd real backups out.
		const orphan = join(
			pins,
			`50-pinned-build.conf.bak-20261202T231051Z-aaaaaaaaaaaa${SNAPSHOT}`,
		);
		const unfinished = join(
			pins,
			`50-pinned-build.conf.bak-20261203T000000Z-bbbbbbbbbbbb${SNAPSHOT}.new-1-0123456789abcdef`,
		);
		const later = Date.now() / 1000 + 86400;
		for (const path of [orphan, unfinished]) {
			writeFileSync(path, "{}\n");
			chmodSync(path, 0o000);
			utimesSync(path, later, later);
		}
		const result = runDeploys(root, Array(4).fill("full"));
		expectCommandOk(result);
		const { backups, snapshots } = backupsAndSnapshots(pins);
		expect(backups.map(deployOf)).toEqual([
			"d00000000002",
			"d00000000003",
			"d00000000004",
		]);
		// Nothing can restore from a snapshot whose backup is gone, so pruning
		// removes it. An unfinished write is not a snapshot and is left alone.
		expect(existsSync(orphan)).toBe(false);
		expect(capturedOutput(result.stdout, "stdout")).toContain(
			`removed ${orphan}`,
		);
		expect(existsSync(unfinished)).toBe(true);
		expect(snapshots).toEqual(backups.map((name) => `${name}${SNAPSHOT}`));
		expectSnapshotsReferenceTheirBackups(pins, snapshots);
		expect(capturedOutput(result.stderr, "stderr")).not.toContain(
			"Permission denied",
		);
	}, 60000);

	test("a backup that cannot be removed keeps its snapshot and does not fail the verified deploy", () => {
		const root = tempDir();
		const pins = pinDir(root);
		// Other drop-ins share the pin directory and are never pruned.
		const dropIns = ["10-other.conf", "55-other.conf"].map((name) =>
			join(pins, name),
		);
		for (const path of dropIns) writeFileSync(path, "[Service]\n");
		// Removing the first deploy's backup fails on every later deploy. Step 8
		// runs with the rollback trap armed, so a failure that escaped would
		// abort the deploy instead of finishing it.
		const result = runDeploys(root, Array(5).fill("full"), {
			sudo: 'sudo() { if [[ "$1" == rm && "$3" == *-d00000000001 ]]; then return 1; fi; "$@"; }',
		});
		expectCommandOk(result);
		const { backups, snapshots } = backupsAndSnapshots(pins);
		expect(backups.map(deployOf)).toEqual([
			"d00000000001",
			"d00000000003",
			"d00000000004",
			"d00000000005",
		]);
		expect(snapshots).toEqual(backups.map((name) => `${name}${SNAPSHOT}`));
		expectSnapshotsReferenceTheirBackups(pins, snapshots);
		for (const path of dropIns) expect(existsSync(path)).toBe(true);
		// The kept backup's snapshot was not taken for an orphan.
		expect(capturedOutput(result.stdout, "stdout")).not.toContain(
			"d00000000001.bootstrap.json",
		);
	}, 60000);

	test("the script keeps one pin backup: the previous build's pin, with its snapshot", () => {
		const root = tempDir();
		const pins = pinDir(root);
		const result = runDeploys(root, Array(3).fill("full"), { keep: "script" });
		expectCommandOk(result);
		const { backups, snapshots } = backupsAndSnapshots(pins);
		expect(backups.map(deployOf)).toEqual(["d00000000003"]);
		expect(snapshots).toEqual([`${backups[0]}${SNAPSHOT}`]);
		expectSnapshotsReferenceTheirBackups(pins, snapshots);
		// The kept backup holds the pin the last deploy replaced.
		expect(readFileSync(join(pins, backups[0]), "utf8")).toContain(
			"hov-router-v1.0.0-d00000000002",
		);
	}, 60000);

	test("the script keeps only the running build and the build its rollback restores", () => {
		const root = tempDir();
		pinDir(root);
		// Two backend-only handoffs after each full restart keep that restart's
		// guard and runner running while the backend moves on.
		const result = runDeploys(
			root,
			["full", "backend", "backend", "full", "backend", "backend"],
			{ keep: "script", builds: "script" },
		);
		expectCommandOk(result);
		const artifacts = join(root, "artifacts");
		const sha = (deploy: number) => String(deploy).padStart(40, "0");
		// The live pin names build 6; the backup, which rollback restores, build 5.
		expect(
			readdirSync(artifacts)
				.filter((name) => name.startsWith("hov-router-v"))
				.sort(),
		).toEqual(["hov-router-v1.0.0-d00000000005", "hov-router-v1.0.0-d00000000006"]);
		// Both pins name build 4's guard and runner, still running after two
		// handoffs. Build 6 installed its own pair, as every deploy does.
		for (const kind of ["guards", "runners"])
			expect(readdirSync(join(artifacts, kind)).sort()).toEqual([
				sha(4),
				sha(6),
			]);
	}, 60000);

	test("pruning never removes the backup this deploy's armed rollback restores", () => {
		const root = tempDir();
		const pins = pinDir(root);
		// A recovery backup copied by hand without --preserve carries a newer
		// mtime than any deploy's backup, so an mtime window of one holds it.
		const recoveryName = "50-pinned-build.conf.bak-recovery-20261204T000000Z";
		const recovery = join(pins, recoveryName);
		writeFileSync(recovery, "[Service]\n");
		const later = Date.now() / 1000 + 86400;
		utimesSync(recovery, later, later);
		const result = runDeploys(root, Array(2).fill("full"), { keep: 1 });
		expectCommandOk(result);
		const { backups, snapshots } = backupsAndSnapshots(pins);
		expect(existsSync(recovery)).toBe(true);
		const own = backups.filter((name) => name !== recoveryName);
		// Each deploy kept its own backup through its own pruning; the second
		// deploy then removed the first one's.
		expect(own.map(deployOf)).toEqual(["d00000000002"]);
		expect(snapshots).toEqual([`${own[0]}${SNAPSHOT}`]);
		expectSnapshotsReferenceTheirBackups(pins, snapshots);
		expect(capturedOutput(result.stdout, "stdout")).toMatch(
			/removed \S+-d00000000001\n/,
		);
	}, 60000);

	test("an orphaned snapshot that cannot be removed does not fail the verified deploy", () => {
		const root = tempDir();
		const pins = pinDir(root);
		const orphan = join(
			pins,
			`50-pinned-build.conf.bak-20261202T231051Z-aaaaaaaaaaaa${SNAPSHOT}`,
		);
		writeFileSync(orphan, "{}\n");
		const result = runDeploys(root, ["full"], {
			sudo: 'sudo() { if [[ "$1" == rm && "$3" == *-aaaaaaaaaaaa.bootstrap.json ]]; then return 1; fi; "$@"; }',
		});
		expectCommandOk(result);
		expect(existsSync(orphan)).toBe(true);
	}, 60000);
});

describe("deploy source gate in disposable repositories", () => {
	function runCheck(checkout: string, scratch: string, prefix = "") {
		const sudo = recordingSudo();
		const result = bashAt(
			checkout,
			`${prefix}PATH=${shellQuote(sudo.dir)}:"$PATH" TMPDIR=${shellQuote(scratch)} bash scripts/deploy-hov-router.sh --check`,
		);
		// The bootstrap and every source gate run without elevation.
		expect(sudo.calls()).toEqual([]);
		return result;
	}

	function expectCheckTargets(
		result: ReturnType<typeof Bun.spawnSync>,
		tip: string,
	): void {
		expectCommandOk(result);
		const output = capturedOutput(result.stdout, "stdout");
		const short = tip.slice(0, 12);
		expect(output).toContain(
			`==> Target: refs/remotes/origin/main at ${short}.`,
		);
		expect(output).toContain(
			`OK: ${short} is a detached snapshot of refs/remotes/origin/main.`,
		);
		expect(output).toContain(
			"OK: package version 1.0.0 (no merged v* tags to compare).",
		);
		expect(output).toContain(
			`target:  ${short} (refs/remotes/origin/main, v1.0.0)`,
		);
		expect(output).toMatch(/^live: {4}\S/m);
		// The fixture has no migrations file, so the verdict is deterministic.
		expect(output).toContain(
			"restart: unknown: could not compute the target's schema digest",
		);
	}

	test("--check from main at the origin tip reports that tip", () => {
		const { checkout } = createDisposableDeployRepo();
		const scratch = tempDir();

		expectCheckTargets(runCheck(checkout, scratch), headOf(checkout));
		expectNoBootstrapLeft(checkout, scratch);
	});

	test("--check from a dirty feature branch reports origin/main, not the checkout", () => {
		const { checkout } = createDisposableDeployRepo();
		const tip = headOf(checkout);
		expectCommandOk(gitAt(checkout, "switch", "-c", "feature"));
		writeFileSync(join(checkout, "feature.txt"), "feature work\n");
		expectCommandOk(gitAt(checkout, "add", "feature.txt"));
		expectCommandOk(gitAt(checkout, "commit", "-m", "feature work"));
		// Uncommitted versions that would fail the version gate if they shipped.
		writeFileSync(join(checkout, "package.json"), '{"version":"9.9.9"}\n');
		writeFileSync(
			join(checkout, "apps", "cli", "package.json"),
			'{"version":"8.8.8"}\n',
		);
		const scratch = tempDir();

		const result = runCheck(checkout, scratch);
		expectCheckTargets(result, tip);
		expect(capturedOutput(result.stdout, "stdout")).toContain(
			`This checkout (feature at ${headOf(checkout).slice(0, 7)})`,
		);
		expectNoBootstrapLeft(checkout, scratch);
	});

	test("--check from a stale main reports the newer origin tip", () => {
		const { checkout } = createDisposableDeployRepo();
		const oldSha = headOf(checkout);
		const newTip = advanceOriginMain(checkout, "remote-change.txt");
		expectCommandOk(gitAt(checkout, "reset", "--hard", oldSha));
		const scratch = tempDir();

		expectCheckTargets(runCheck(checkout, scratch), newTip);
		expectNoBootstrapLeft(checkout, scratch);
	});

	// Step 0 hands the deploy to a snapshot through two environment variables.
	// Setting them by hand must not let any other tree pass the source gate.
	describe("refuses a forged bootstrap", () => {
		function runInner(cwd: string, sha: string, root: string) {
			return bashAt(
				cwd,
				`HOV_ROUTER_DEPLOY_BOOTSTRAP_SHA=${shellQuote(sha)} HOV_ROUTER_DEPLOY_BOOTSTRAP_ROOT=${shellQuote(root)} bash scripts/deploy-hov-router.sh --check`,
			);
		}

		function addWorktree(checkout: string, ...args: string[]): string {
			const path = join(realpathSync(tempDir()), "source");
			expectCommandOk(
				gitAt(
					checkout,
					"worktree",
					"add",
					"--quiet",
					...args.slice(0, -1),
					path,
					...args.slice(-1),
				),
			);
			return path;
		}

		test("when the script is not running from the named snapshot", () => {
			const { checkout } = createDisposableDeployRepo();
			const tip = headOf(checkout);
			for (const root of ["", join(tempDir(), "elsewhere")]) {
				const result = runInner(checkout, tip, root);
				expect(result.exitCode).toBe(1);
				expect(capturedOutput(result.stderr, "stderr")).toContain(
					"this script is not running from the bootstrap snapshot",
				);
			}
			// Naming the invoking checkout itself gets past the location check
			// and is then refused by the source gate, because it is on a branch.
			const self = runInner(checkout, tip, realpathSync(checkout));
			expect(self.exitCode).toBe(1);
			expect(capturedOutput(self.stderr, "stderr")).toContain(
				"the deploy snapshot is on refs/heads/main",
			);
		});

		test("when the snapshot is a branch checkout", () => {
			const { checkout } = createDisposableDeployRepo();
			const tip = headOf(checkout);
			const snapshot = addWorktree(checkout, "-b", "deploy-branch", tip);

			const result = runInner(snapshot, tip, snapshot);
			expect(result.exitCode).toBe(1);
			expect(capturedOutput(result.stderr, "stderr")).toContain(
				"the deploy snapshot is on refs/heads/deploy-branch",
			);
		});

		test("when the snapshot is at another commit than the named one", () => {
			const { checkout } = createDisposableDeployRepo();
			const oldSha = headOf(checkout);
			const tip = advanceOriginMain(checkout, "newer.txt");
			const snapshot = addWorktree(checkout, "--detach", oldSha);

			const result = runInner(snapshot, tip, snapshot);
			expect(result.exitCode).toBe(1);
			expect(capturedOutput(result.stderr, "stderr")).toContain(
				`not at the bootstrap-named ${tip.slice(0, 12)}`,
			);
		});

		test("when origin/main moved after the bootstrap", () => {
			const { checkout } = createDisposableDeployRepo();
			const tip = headOf(checkout);
			const snapshot = addWorktree(checkout, "--detach", tip);
			const moved = advanceOriginMain(checkout, "pushed-later.txt");

			const result = runInner(snapshot, tip, snapshot);
			expect(result.exitCode).toBe(1);
			expect(capturedOutput(result.stderr, "stderr")).toContain(
				`moved from ${tip.slice(0, 12)} to ${moved.slice(0, 12)}`,
			);
		});
	});

	// Start a deploy whose snapshot copy blocks in its first `node` call (the
	// version gate), signal it there, and return how the invoked process exited.
	async function interruptMidDeploy(signalDeploy: (pid: number) => void) {
		const { checkout } = createDisposableDeployRepo();
		const scratch = tempDir();
		const shim = tempDir();
		const marker = join(shim, "node-started");
		writeFileSync(
			join(shim, "node"),
			`#!/bin/sh\n: > ${shellQuote(marker)}\nexec sleep 30\n`,
		);
		chmodSync(join(shim, "node"), 0o755);
		const child = spawn("bash", ["scripts/deploy-hov-router.sh", "--check"], {
			cwd: checkout,
			detached: true,
			stdio: ["ignore", "pipe", "pipe"],
			env: {
				...process.env,
				PATH: `${shim}:${process.env.PATH}`,
				TMPDIR: scratch,
			},
		});
		let output = "";
		child.stdout?.on("data", (chunk) => {
			output += chunk;
		});
		child.stderr?.on("data", (chunk) => {
			output += chunk;
		});
		const exited = new Promise<{ code: number | null; signal: string | null }>(
			(resolve) =>
				child.on("exit", (code, signal) => resolve({ code, signal })),
		);
		try {
			for (let waited = 0; !existsSync(marker); waited += 50) {
				if (waited > 10_000)
					throw new Error(`deploy never reached node:\n${output}`);
				await Bun.sleep(50);
			}
			expect(readdirSync(scratch)).toHaveLength(1);
			signalDeploy(child.pid as number);
			const result = await exited;
			expectNoBootstrapLeft(checkout, scratch);
			return result;
		} finally {
			try {
				// Ends the blocked shim, which a TERM to the deploy alone leaves running.
				process.kill(-(child.pid as number), "SIGKILL");
			} catch {
				// The group already exited.
			}
		}
	}

	test.skipIf(process.platform === "win32")(
		"a Ctrl-C mid-deploy exits 130 and removes the bootstrap snapshot",
		async () => {
			// A terminal Ctrl-C signals the whole foreground process group.
			expect(
				await interruptMidDeploy((pid) => process.kill(-pid, "SIGINT")),
			).toEqual({
				code: 130,
				signal: null,
			});
		},
		20_000,
	);

	test.skipIf(process.platform === "win32")(
		"a TERM sent only to the invoked process reaches the deploy and removes the bootstrap snapshot",
		async () => {
			expect(
				await interruptMidDeploy((pid) => process.kill(pid, "SIGTERM")),
			).toEqual({
				code: 143,
				signal: null,
			});
		},
		20_000,
	);

	test.skipIf(process.platform === "win32")(
		"a TERM to the whole process group (delivered and forwarded) exits 143 and removes the bootstrap snapshot",
		async () => {
			expect(
				await interruptMidDeploy((pid) => process.kill(-pid, "SIGTERM")),
			).toEqual({
				code: 143,
				signal: null,
			});
		},
		20_000,
	);

	test("a build snapshot made from the bootstrap snapshot removes cleanly", () => {
		const { checkout } = createDisposableDeployRepo();
		const tip = headOf(checkout);
		const parent = realpathSync(tempDir());
		const bootstrap = join(parent, "bootstrap", "source");
		const build = join(parent, "build", "source");
		mkdirSync(join(parent, "bootstrap"));
		mkdirSync(join(parent, "build"));
		const result = bashAt(
			checkout,
			[
				"set -e",
				`source ${shellQuote(join(checkout, helperScriptForShell))}`,
				`create_verified_source_snapshot ${shellQuote(checkout)} ${shellQuote(bootstrap)} ${shellQuote(tip)}`,
				// The deploy runs from the bootstrap snapshot, so its REPO_ROOT is
				// that worktree when it creates and removes the build snapshot.
				`create_verified_source_snapshot ${shellQuote(bootstrap)} ${shellQuote(build)} ${shellQuote(tip)}`,
				`test "$(git -C ${shellQuote(build)} rev-parse HEAD)" = ${shellQuote(tip)}`,
				`remove_verified_source_snapshot ${shellQuote(bootstrap)} ${shellQuote(build)}`,
				`remove_verified_source_snapshot ${shellQuote(checkout)} ${shellQuote(bootstrap)}`,
			].join("\n"),
		);

		expectCommandOk(result);
		expect(existsSync(build)).toBe(false);
		expect(existsSync(bootstrap)).toBe(false);
		expectNoBootstrapLeft(checkout, join(parent, "build"));
	});

	test("verified source snapshot remains at the captured commit after the shared checkout changes", () => {
		const { checkout } = createDisposableDeployRepo();
		const snapshotParent = tempDir();
		const snapshot = join(snapshotParent, "source");
		const headSha = capturedOutput(
			gitAt(checkout, "rev-parse", "HEAD").stdout,
			"stdout",
		).trim();
		const create = bashAt(
			checkout,
			[
				`source ${shellQuote(join(checkout, helperScriptForShell))}`,
				`create_verified_source_snapshot ${shellQuote(checkout)} ${shellQuote(snapshot)} ${shellQuote(headSha)}`,
			].join("\n"),
		);
		expect(create.exitCode).toBe(0);

		writeFileSync(join(checkout, "package.json"), '{"version":"9.9.9"}\n');
		expect(readFileSync(join(snapshot, "package.json"), "utf8")).toBe(
			'{"name":"deploy-fixture","version":"1.0.0"}\n',
		);
		expect(
			capturedOutput(
				gitAt(snapshot, "rev-parse", "HEAD").stdout,
				"stdout",
			).trim(),
		).toBe(headSha);
		expect(gitAt(snapshot, "symbolic-ref", "-q", "HEAD").exitCode).toBe(1);
		mkdirSync(join(snapshot, "node_modules"));
		writeFileSync(join(snapshot, "node_modules", "build-output"), "ignored\n");

		const cleanup = bashAt(
			checkout,
			[
				`source ${shellQuote(join(checkout, helperScriptForShell))}`,
				`remove_verified_source_snapshot ${shellQuote(checkout)} ${shellQuote(snapshot)}`,
			].join("\n"),
		);
		expect(cleanup.exitCode).toBe(0);
		expect(
			capturedOutput(
				gitAt(checkout, "worktree", "list", "--porcelain").stdout,
				"stdout",
			),
		).not.toContain(snapshot);
	});
});

describe("deployment flow safety contracts", () => {
	test("fetches and validates exact unambiguous main refs", () => {
		const source = readFileSync(deployScript, "utf8");
		expect(source).toContain(
			"git fetch origin refs/heads/main:refs/remotes/origin/main --quiet",
		);
		expect(source).toContain("git symbolic-ref -q HEAD");
		expect(source).toContain("git rev-parse refs/remotes/origin/main");
		expect(source).toContain("validate_main_deploy_source");
		expect(source).toContain(
			'git merge-base --is-ancestor "$HEAD_SHA" refs/remotes/origin/main',
		);
		expect(source).toContain(
			'"$HOV_ROUTER_DEPLOY_BOOTSTRAP_SHA"; then\n\tMAIN_SOURCE_OK=1',
		);
	});

	test("the restart decision has one implementation, shared by the deploy and --check", () => {
		const source = readFileSync(deployScript, "utf8");
		expect(source.match(/ "\$HANDOFF_DIR\/runtime\.json" "\$REPO_ROOT"/g)).toHaveLength(1);
		expect(source).not.toContain('deployment-transaction.mjs" classify');
		// --check evaluates as the invoking user; the deploy reads the root-owned
		// handoff state through sudo, before the build and again in step 4.
		expect(source.match(/decide_restart "\$/g)).toHaveLength(3);
		const report = source.slice(
			source.indexOf("report_deploy_plan() {"),
			source.indexOf("rollback_on_failure() {"),
		);
		expect(report).toContain('decide_restart "$REPO_ROOT"; then');
		expect(report).not.toContain("sudo");
		const early = source.indexOf('decide_restart "$REPO_ROOT" sudo');
		const late = source.indexOf('decide_restart "$BUILD_SOURCE_ROOT" sudo');
		expect(early).toBeLessThan(source.indexOf("bun run build\n"));
		expect(late).toBeGreaterThan(source.indexOf("bun run build\n"));
		// Both refuse an unasked full restart before the pin or a process changes.
		const refusals = [
			...source.matchAll(/^require_decided_restart$/gm),
		].map((match) => match.index);
		expect(refusals).toHaveLength(2);
		expect(refusals[0]).toBeGreaterThan(early);
		expect(refusals[0]).toBeLessThan(source.indexOf("bun run build\n"));
		expect(refusals[1]).toBeGreaterThan(late);
		expect(refusals[1]).toBeLessThan(
			source.indexOf("\nreplace_systemd_pin_if_snapshot_current \\\n"),
		);
		// The runtime.json comparison and the schema formula live only in the
		// library (the script still writes and health-checks schemaDigest).
		expect(source).not.toContain("r.schemaDigest");
		expect(source).not.toContain("packages/database/src/migrations.ts");
	});

	test("step 0 only snapshots and re-executes origin/main's copy of the script", () => {
		const source = readFileSync(deployScript, "utf8");
		const bootstrap = source.slice(
			source.indexOf("# 0) Bootstrap"),
			source.indexOf("# 1) Main source gate"),
		);
		expect(bootstrap.length).toBeGreaterThan(0);
		for (const marker of ["sudo", "systemctl", "flock", "bun ", "DEST"]) {
			expect(bootstrap).not.toContain(marker);
		}
		expect(bootstrap).toContain(
			'create_verified_source_snapshot "$REPO_ROOT" "$BOOTSTRAP_ROOT" "$BOOTSTRAP_SHA"',
		);
		expect(bootstrap).toContain(
			'env --default-signal=INT,QUIT bash "$BOOTSTRAP_ROOT/scripts/deploy-hov-router.sh" "$@" <&0 &',
		);
		expect(bootstrap).toContain("trap 'forward_to_deploy TERM' TERM");
		expect(bootstrap).toContain("trap 'forward_to_deploy HUP' HUP");
		expect(bootstrap).toContain('exit "$BOOTSTRAP_STATUS"');
		expect(source).toContain(
			'remove_verified_source_snapshot "$REPO_ROOT" "$BOOTSTRAP_ROOT"',
		);
		// A second TERM or HUP (direct plus forwarded) cannot cut cleanup short,
		// nor can a Ctrl-C, which would leave the service stopped halfway through.
		const rollback = source.slice(source.indexOf("rollback_on_failure() {"));
		expect(rollback.indexOf("trap '' TERM HUP INT\n")).toBeGreaterThan(0);
		expect(rollback.indexOf("trap '' TERM HUP INT\n")).toBeLessThan(
			rollback.indexOf("remove_verified_source_snapshot"),
		);
	});

	test("check-only exits before build, sudo, artifact installation, or restart", () => {
		const source = readFileSync(deployScript, "utf8");
		const checkExit = source.indexOf('if [[ "$CHECK_ONLY" == "1" ]]');
		expect(checkExit).toBeGreaterThan(0);
		for (const marker of [
			"flock -n",
			"bun run build",
			"GUARD_DIR=",
			"sudo cp",
			"systemctl restart hov-router.service",
		]) {
			expect(source.indexOf(marker, checkExit + 1)).toBeGreaterThan(checkExit);
		}
	});

	// A genuine dynamic test would need two real, overlapping full-deploy
	// invocations (git ancestry gate passing, `bun run build`, `sudo cp` into
	// /home/will/.config/hov-router, and `systemctl restart
	// hov-router.service`) racing for the same lock. That means mutating
	// production host paths from a fixture, which is out of bounds here — so
	// this stays a static structural check: the lock is a single non-blocking
	// flock on a UID-scoped file, acquired only after the CHECK_ONLY exit (and
	// therefore only on the full-deploy path) and before any build or host
	// mutation, with a distinct exit code so a losing invocation is
	// unambiguous rather than aliasing another failure mode.
	test("full deploy takes a single non-blocking, UID-scoped lock before any mutation", () => {
		const source = readFileSync(deployScript, "utf8");
		const checkExit = source.indexOf('if [[ "$CHECK_ONLY" == "1" ]]');
		const lockPath = source.indexOf(
			'DEPLOY_LOCK="${XDG_RUNTIME_DIR:-/tmp}/hov-router-deploy-${UID}.lock"',
		);
		const lockOpen = source.indexOf('exec 9>"$DEPLOY_LOCK"', lockPath);
		const lockAcquire = source.indexOf("if ! flock -n 9; then", lockOpen);
		const lockExitCode = source.indexOf("exit 75", lockAcquire);
		const buildMarker = source.indexOf("bun run build", lockExitCode);

		expect(checkExit).toBeGreaterThan(0);
		expect(lockPath).toBeGreaterThan(checkExit);
		expect(lockOpen).toBeGreaterThan(lockPath);
		expect(lockAcquire).toBeGreaterThan(lockOpen);
		expect(lockExitCode).toBeGreaterThan(lockAcquire);
		expect(buildMarker).toBeGreaterThan(lockExitCode);

		// The exit code on a lost race must be used exactly once in the whole
		// script, and only for this lock failure, so a losing invocation can
		// never be confused with rollback hard-failure (70), usage/validation
		// errors (64), or the generic refusal path (1).
		expect(source.match(/\bexit 75\b/g)).toHaveLength(1);
	});

	// The lock lines below are cut from the script itself and run on a
	// temporary XDG_RUNTIME_DIR, so the race is real (two processes, one flock)
	// without building or touching the host.
	function deployLockLines(): string {
		const source = readFileSync(deployScript, "utf8");
		const start = source.indexOf(
			'DEPLOY_LOCK="${XDG_RUNTIME_DIR:-/tmp}/hov-router-deploy-${UID}.lock"',
		);
		const warning = source.indexOf(
			"could not record this deploy as the lock holder",
			start,
		);
		expect(start).toBeGreaterThan(0);
		expect(warning).toBeGreaterThan(start);
		return source.slice(start, source.indexOf("\n", warning) + 1);
	}

	function deployLockScript(after: string): string {
		return `set -Eeuo pipefail\nsource ${helperScriptForShell}\n${deployLockLines()}${after}\n`;
	}

	function lockEnv(runtimeDir: string, extra: Record<string, string>) {
		return {
			PATH: process.env.PATH ?? "/usr/bin:/bin",
			HOME: process.env.HOME ?? runtimeDir,
			XDG_RUNTIME_DIR: runtimeDir,
			...extra,
		};
	}

	test("a refused deploy prints the holder's record, and the next winner replaces it", async () => {
		const dir = tempDir();
		const ready = join(dir, "holder-ready");
		const record = join(
			dir,
			`hov-router-deploy-${process.getuid?.() ?? 0}.lock.holder`,
		);
		const holder = Bun.spawn(
			["bash", "-c", deployLockScript(`touch '${ready}'\nexec sleep 30`)],
			{
				cwd: repoRoot,
				env: lockEnv(dir, {
					HEAD_SHA: "a".repeat(40),
					HOV_ROUTER_DEPLOY_CALLER_REF: "feature-a at 1111111",
					HOV_ROUTER_DEPLOY_CALLER_DIR: "/work/feature-a",
					CLAUDE_CODE_SESSION_ID: "session-a",
				}),
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		try {
			const deadline = Date.now() + 5_000;
			while (!existsSync(ready)) {
				if (Date.now() > deadline || holder.exitCode !== null) {
					throw new Error("the holder never took the lock");
				}
				await Bun.sleep(20);
			}

			const loser = Bun.spawnSync(
				["bash", "-c", deployLockScript("echo took-the-lock")],
				{
					cwd: repoRoot,
					env: lockEnv(dir, {
						HEAD_SHA: "b".repeat(40),
						HOV_ROUTER_DEPLOY_CALLER_REF: "feature-b at 2222222",
						HOV_ROUTER_DEPLOY_CALLER_DIR: "/work/feature-b",
						CLAUDE_CODE_SESSION_ID: "session-b",
					}),
					stdout: "pipe",
					stderr: "pipe",
				},
			);
			const loserErr = capturedOutput(loser.stderr, "stderr");
			expect(loser.exitCode).toBe(75);
			expect(capturedOutput(loser.stdout, "stdout")).not.toContain(
				"took-the-lock",
			);
			expect(loserErr).toContain(
				"refusing to deploy: another hov-router deployment holds",
			);
			expect(loserErr).toContain(`pid=${holder.pid}`);
			expect(loserErr).toContain(`sha=${"a".repeat(40)}`);
			expect(loserErr).toContain("caller=feature-a at 1111111");
			expect(loserErr).toContain("caller_dir=/work/feature-a");
			expect(loserErr).toContain("session=session-a");
			expect(loserErr).not.toContain("is not running");
			// The loser leaves the holder's record alone.
			expect(readFileSync(record, "utf8")).toContain("session=session-a");
		} finally {
			holder.kill("SIGKILL");
			await holder.exited;
		}

		// The killed holder's record is left behind. The next deploy takes the
		// lock and replaces it; one started from an older checkout's script
		// passes no caller and has no session, and says so.
		const next = Bun.spawnSync(
			["bash", "-c", deployLockScript("echo took-the-lock")],
			{
				cwd: repoRoot,
				env: lockEnv(dir, { HEAD_SHA: "c".repeat(40) }),
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		expect(next.exitCode).toBe(0);
		expect(capturedOutput(next.stdout, "stdout")).toContain("took-the-lock");
		const replaced = readFileSync(record, "utf8");
		expect(replaced).toContain(`sha=${"c".repeat(40)}`);
		expect(replaced).toContain("caller=unknown\n");
		expect(replaced).toContain("caller_dir=unknown\n");
		expect(replaced).toContain("session=-\n");
		expect(replaced).not.toContain("session-a");
	});

	test("a holder record says when its pid is gone, and is one line per field", () => {
		const dir = tempDir();
		const record = join(dir, "lock.holder");
		const writer = bash(
			`source ${helperScriptForShell}; write_deploy_lock_holder '${record}' '${"d".repeat(40)}' $'two\\nlines at 3333333' '/work/x'; echo $$`,
		);
		expect(writer.exitCode).toBe(0);
		const writerPid = capturedOutput(writer.stdout, "stdout").trim();
		const lines = readFileSync(record, "utf8").trimEnd().split("\n");
		expect(lines).toHaveLength(6);
		expect(lines).toContain("caller=two lines at 3333333");
		expect(lines).toContain(`pid=${writerPid}`);
		expect(readdirSync(dir)).toEqual(["lock.holder"]);

		const stale = bash(
			`source ${helperScriptForShell}; describe_deploy_lock_holder '${record}'`,
		);
		expect(stale.exitCode).toBe(0);
		expect(capturedOutput(stale.stdout, "stdout")).toContain(
			`pid ${writerPid} is not running`,
		);

		const missing = bash(
			`source ${helperScriptForShell}; describe_deploy_lock_holder '${join(dir, "absent")}'`,
		);
		expect(missing.exitCode).toBe(0);
		expect(capturedOutput(missing.stdout, "stdout")).toContain(
			"no holder record at",
		);
	});

	test("the bootstrap passes the caller's checkout and branch to the snapshot it runs", () => {
		const source = readFileSync(deployScript, "utf8");
		const bootstrap = source.indexOf(
			'if [[ -z "${HOV_ROUTER_DEPLOY_BOOTSTRAP_SHA:-}" ]]; then',
		);
		const exported = source.indexOf(
			'export HOV_ROUTER_DEPLOY_CALLER_REF="$CALLER_REF" HOV_ROUTER_DEPLOY_CALLER_DIR="$REPO_ROOT"',
			bootstrap,
		);
		const launch = source.indexOf(
			'env --default-signal=INT,QUIT bash "$BOOTSTRAP_ROOT/scripts/deploy-hov-router.sh"',
			bootstrap,
		);
		const lockWrite = source.indexOf("write_deploy_lock_holder");
		const lockRefusal = source.indexOf("exit 75");
		const preflight = source.indexOf(
			'validate_deploy_owned_systemd_pin "$PIN"',
			lockRefusal,
		);
		expect(bootstrap).toBeGreaterThan(0);
		expect(exported).toBeGreaterThan(bootstrap);
		expect(launch).toBeGreaterThan(exported);
		// The record is written only after the lock is won, before any build
		// or host mutation.
		expect(lockWrite).toBeGreaterThan(lockRefusal);
		expect(preflight).toBeGreaterThan(lockWrite);
	});

	test("rejects unmanaged pin content before build or host/systemd mutation", () => {
		const source = readFileSync(deployScript, "utf8");
		const lockAcquire = source.indexOf("if ! flock -n 9; then");
		const preflight = source.indexOf(
			'validate_deploy_owned_systemd_pin "$PIN"',
			lockAcquire,
		);
		const snapshot = source.indexOf(
			'create_verified_source_snapshot "$REPO_ROOT"',
			lockAcquire,
		);
		const build = source.indexOf("bun run build", lockAcquire);
		const binaryInstall = source.indexOf(
			'cp "$BUILT_BIN" "$DEST_BIN"',
			lockAcquire,
		);
		const pinBackup = source.indexOf(
			'sudo cp --preserve=all "$PIN" "$PIN_BACKUP"',
			lockAcquire,
		);
		const effectivePolicyMutation = source.indexOf(
			"reload_validate_or_restore_systemd_policy",
			lockAcquire,
		);
		const restart = source.indexOf(
			"sudo systemctl restart hov-router.service",
			lockAcquire,
		);

		expect(preflight).toBeGreaterThan(lockAcquire);
		expect(snapshot).toBeGreaterThan(preflight);
		expect(build).toBeGreaterThan(preflight);
		expect(binaryInstall).toBeGreaterThan(preflight);
		expect(pinBackup).toBeGreaterThan(preflight);
		expect(effectivePolicyMutation).toBeGreaterThan(preflight);
		expect(restart).toBeGreaterThan(preflight);
	});

	test("build and copied runtime artifacts come only from the verified snapshot", () => {
		const source = readFileSync(deployScript, "utf8");
		expect(source).toContain(
			'create_verified_source_snapshot "$REPO_ROOT" "$BUILD_SOURCE_ROOT" "$HEAD_SHA"',
		);
		expect(source).toContain('cd "$BUILD_SOURCE_ROOT"');
		expect(source).toContain(
			'BUILT_BIN="$BUILD_SOURCE_ROOT/apps/cli/dist/hov-router"',
		);
		expect(source).toContain(
			'SOURCE_GUARD="$BUILD_SOURCE_ROOT/scripts/hov-router-guard.mjs"',
		);
		expect(source).toContain(
			'SOURCE_GUARD_POLICY="$BUILD_SOURCE_ROOT/scripts/hov-router-guard-policy.mjs"',
		);
		expect(source).toContain(
			'SOURCE_RUNNER="$BUILD_SOURCE_ROOT/scripts/run-hov-router.sh"',
		);
		expect(source).not.toContain('SOURCE_GUARD="$REPO_ROOT/');
		expect(source).not.toContain('SOURCE_RUNNER="$REPO_ROOT/');
		expect(source).toContain(
			'remove_verified_source_snapshot "$REPO_ROOT" "$BUILD_SOURCE_ROOT"',
		);
	});

	test("uses a safe later 16 MiB/32 MiB body-policy override for health identity without pre-restart rollback", () => {
		const source = readFileSync(deployScript, "utf8");
		const effectivePolicy = source.indexOf(
			"reload_validate_or_restore_systemd_policy",
		);
		const expectedIdentity = source.indexOf(
			"EXPECTED_IDENTITY_JSON=",
			effectivePolicy,
		);
		const restart = source.indexOf(
			"sudo systemctl restart hov-router.service",
			effectivePolicy,
		);
		const postReloadAssignments = source.slice(
			effectivePolicy,
			expectedIdentity,
		);

		// A later 90-operator-policy.conf can safely lower the request limit from
		// the rendered 32 MiB / 256 MiB defaults. The post-reload identity must
		// carry those effective values into health verification, rather than
		// treating the safe difference as a reason to roll back.
		expect(postReloadAssignments).toContain(
			'CONFIGURED_GUARD_MAX_REQUEST_BODY_BYTES="$(deployment_timing_value "$EFFECTIVE_DEPLOYMENT_TIMING" guard_max_request_body_bytes)"',
		);
		expect(postReloadAssignments).toContain(
			'CONFIGURED_GUARD_MAX_BUFFERED_REQUEST_BODY_BYTES="$(deployment_timing_value "$EFFECTIVE_DEPLOYMENT_TIMING" guard_max_buffered_request_body_bytes)"',
		);
		expect(restart).toBeGreaterThan(effectivePolicy);

		const expected = JSON.stringify({
			proxyGitSha: "abc123",
			sourceId: "full-sha",
			policyId: "pool-exhaustion-finite-recovery-v1",
			runnerPid: 42,
			artifacts: {
				binary: { path: "/artifacts/bin", sha256: "bin-digest" },
				runner: { path: "/artifacts/runner", sha256: "runner-digest" },
				guard: { path: "/artifacts/guard", sha256: "guard-digest" },
				policy: { path: "/artifacts/policy", sha256: "policy-digest" },
			},
			bodyAdmission: {
				budgetBytes: 268_435_456,
				queueLimit: 500,
			},
			limits: {
				totalDeadlineMs: 900_000,
				retryAttemptHeadroomMs: 45_000,
				maxRecoverySleepMs: 90_000,
				maxRecoveryWaits: 20,
				shutdownGraceMs: 900_000,
				maxAttempts: 3,
				jitterMs: 2_000,
				maxInspectionBytes: 65_536,
				maxRequestBodyBytes: 16_777_216,
				maxBufferedRequestBodyBytes: 33_554_432,
			},
		});
		const proxy = JSON.stringify({
			git_sha: "abc123",
			runtime: {
				bodyAdmission: {
					budgetBytes: 268_435_456,
					queueLimit: 500,
				},
			},
		});
		const guard = JSON.stringify({
			sourceId: "full-sha",
			policyId: "pool-exhaustion-finite-recovery-v1",
			maxRequestBodyBytes: 16_777_216,
			maxBufferedRequestBodyBytes: 33_554_432,
			runtime: {
				process: { runnerPid: 42 },
				artifacts: {
					binary: { path: "/artifacts/bin", sha256: "bin-digest" },
					runner: { path: "/artifacts/runner", sha256: "runner-digest" },
					guard: { path: "/artifacts/guard", sha256: "guard-digest" },
					policy: { path: "/artifacts/policy", sha256: "policy-digest" },
				},
				bodyAdmission: {
					budgetBytes: 268_435_456,
					queueLimit: 500,
				},
				limits: {
					totalDeadlineMs: 900_000,
					retryAttemptHeadroomMs: 45_000,
					maxRecoverySleepMs: 90_000,
					maxRecoveryWaits: 20,
					shutdownGraceMs: 900_000,
					maxAttempts: 3,
					jitterMs: 2_000,
					maxInspectionBytes: 65_536,
					maxRequestBodyBytes: 16_777_216,
					maxBufferedRequestBodyBytes: 33_554_432,
				},
			},
		});
		const health = bash(
			[
				`source ${shellQuote(helperScriptForShell)}`,
				`validate_deploy_health ${shellQuote(proxy)} ${shellQuote(guard)} ${shellQuote(expected)}`,
			].join("\n"),
		);
		expect(health.exitCode).toBe(0);
	});

	test("full deployment has rollback and exact dual-health verification", () => {
		const source = readFileSync(deployScript, "utf8");
		const helperSource = readFileSync(
			join(repoRoot, helperScriptForShell),
			"utf8",
		);
		expect(source).toContain('validate_deployment_timing "$PIN_RENDERED"');
		expect(source).toContain("totalDeadlineMs: Number(guardTotalDeadlineMs)");
		expect(source).toContain(
			"retryAttemptHeadroomMs: Number(guardRetryAttemptHeadroomMs)",
		);
		expect(source).toContain("shutdownGraceMs: Number(guardShutdownGraceMs)");
		expect(source).not.toContain("totalDeadlineMs: 120000");
		expect(source).toContain('GUARD_DIR="${GUARDS_ROOT}/${HEAD_SHA}"');
		expect(source).toContain('RUNNER_DIR="${RUNNERS_ROOT}/${HEAD_SHA}"');
		expect(source).toContain(
			'SOURCE_RUNNER="$BUILD_SOURCE_ROOT/scripts/run-hov-router.sh"',
		);
		expect(source).toContain('GUARD_SOURCE_ID="$HEAD_SHA"');
		expect(source).toContain(
			'GUARD_POLICY_ID="pool-exhaustion-finite-recovery-v1"',
		);
		expect(source).toContain('PIN_STAGED="${PIN}.new-${SHORT}-$$"');
		expect(source).toContain("replace_systemd_pin_if_snapshot_current");
		expect(source).toContain('render_systemd_pin \\\n\t"$PIN_BACKUP"');
		expect(source).toContain(
			'cp "$SOURCE_GUARD_POLICY" "$GUARD_STAGE_DIR/hov-router-guard-policy.mjs"',
		);
		expect(source).toContain('mv "$GUARD_STAGE_DIR" "$GUARD_DIR"');
		expect(source).toContain("trap 'rollback_on_failure $?' EXIT");
		expect(source).toContain(
			'sudo cp --preserve=all "$PIN_BACKUP" "$rollback_stage"',
		);
		expect(source).toContain("sudo systemctl restart hov-router.service");
		expect(source).toContain("validate_deploy_health");
		expect(source).toContain("verify_process_start_identity");
		expect(source).toContain("ROLLBACK_HARD_FAILURE=70");
		expect(source).toContain('exit "$ROLLBACK_HARD_FAILURE"');
		expect(source).toContain("reload_validate_or_restore_systemd_policy");
		expect(source).toContain("SERVICE_RESTART_ATTEMPTED=1");
		expect(source).toContain('if [[ "$SERVICE_RESTART_ATTEMPTED" == "0" ]]');

		const backup = source.indexOf(
			'sudo cp --preserve=all "$PIN" "$PIN_BACKUP"',
		);
		const preflight = source.indexOf(
			'validate_deploy_owned_systemd_pin "$PIN"',
		);
		const pinRender = source.indexOf("render_systemd_pin", preflight);
		const timingValidation = source.indexOf(
			'validate_deployment_timing "$PIN_RENDERED"',
			pinRender,
		);
		const pinWrite = source.indexOf(
			"replace_systemd_pin_if_snapshot_current",
			timingValidation,
		);
		const restart = source.indexOf(
			"sudo systemctl restart hov-router.service",
			pinRender,
		);
		const effectivePolicy = source.indexOf(
			"reload_validate_or_restore_systemd_policy",
			pinWrite,
		);
		const restartAttempted = source.indexOf(
			"SERVICE_RESTART_ATTEMPTED=1",
			effectivePolicy,
		);
		const verify = source.indexOf("if ! validate_deploy_health", restart);
		const hardFailure = source.indexOf("exit 1", verify);
		const snapshotCompare = helperSource.indexOf(
			'if ! sudo cmp -s "$pin" "$backup"',
		);
		const rollbackArmed = helperSource.indexOf(
			"PIN_ROLLBACK_ARMED=1",
			snapshotCompare,
		);
		const atomicRename = helperSource.indexOf(
			'if ! sudo mv -f "$staged" "$pin"',
			rollbackArmed,
		);
		expect(backup).toBeGreaterThan(0);
		expect(preflight).toBeGreaterThan(0);
		expect(pinRender).toBeGreaterThan(preflight);
		expect(timingValidation).toBeGreaterThan(pinRender);
		expect(backup).toBeLessThan(pinRender);
		expect(pinWrite).toBeGreaterThan(timingValidation);
		expect(pinWrite).toBeGreaterThan(backup);
		expect(snapshotCompare).toBeGreaterThan(0);
		expect(rollbackArmed).toBeGreaterThan(snapshotCompare);
		expect(atomicRename).toBeGreaterThan(rollbackArmed);
		expect(effectivePolicy).toBeGreaterThan(pinWrite);
		expect(restartAttempted).toBeGreaterThan(effectivePolicy);
		expect(restart).toBeGreaterThan(restartAttempted);
		expect(restart).toBeGreaterThan(pinRender);
		expect(verify).toBeGreaterThan(restart);
		expect(hardFailure).toBeGreaterThan(verify);
	});
});

test("renderer retains a validated narrower accepted cap", () => {
	const dir = tempDir(),
		input = join(dir, "prior.conf"),
		output = join(dir, "next.conf"),
		files = writeDigestFixtures(dir);
	writeFileSync(
		input,
		"# BEGIN hov-router managed deployment\n[Service]\nEnvironment=GUARD_ACCEPTED_CAP_MS=900000\nEnvironment=HOV_ROUTER_SERVER_DRAIN_MS=90000\n# END hov-router managed deployment\n",
	);
	const result = bash(
		`source ${helperScriptForShell}; render_systemd_pin '${input}' '${output}' '${join(dir, "binary")}' '${files.runner}' '${files.guard}' '${"a".repeat(40)}' 'fixture' '${files.policy}'`,
	);
	expectCommandOk(result);
	expect(readFileSync(output, "utf8")).toContain(
		"Environment=GUARD_ACCEPTED_CAP_MS=900000",
	);
	expect(readFileSync(output, "utf8")).toContain(
		"HOV_ROUTER_SERVER_DRAIN_MS=90000",
	);
});

test("the scripts are known to write the installed unit only while they do", () => {
	const root = tempDir();
	const file = (name: string) => {
		writeFileSync(join(root, name), `${name}\n`);
		return join(root, name);
	};
	const guard = file("hov-router-guard.mjs");
	const policy = file("hov-router-guard-policy.mjs");
	const runner = file("run-hov-router.sh");
	const base = file("base.conf");
	const pin = join(root, "pin.conf");
	const retained = join(root, "retained.conf");
	const run = (script: string) =>
		bash(`source ${shellQuote(helperScriptForShell)}; ${script}`).exitCode;
	writeFileSync(base, "");
	const render = [
		base,
		pin,
		"/opt/hov-router",
		runner,
		guard,
		"a".repeat(40),
		"policy-v1",
		policy,
		"b".repeat(40),
		"c".repeat(64),
	].map(shellQuote);
	expect(run(`render_systemd_pin ${render.join(" ")}`)).toBe(0);
	const same = (path = pin, id = "policy-v1") =>
		run(`renders_installed_pin ${shellQuote(path)} ${id}`);
	expect(same()).toBe(0);
	// After a worker deploy the pin names a worker from another commit.
	writeFileSync(retained, readFileSync(pin));
	expect(
		run(
			`set_pin_worker ${shellQuote(retained)} /opt/worker.mjs ${"d".repeat(40)}`,
		),
	).toBe(0);
	expect(readFileSync(retained, "utf8")).toContain(
		"Environment=HOV_ROUTER_WORKER_PATH=/opt/worker.mjs\n",
	);
	expect(same(retained)).toBe(0);
	// New scripts that would write something else.
	expect(same(pin, "policy-v2")).toBe(1);
	writeFileSync(
		retained,
		readFileSync(pin, "utf8").replace(
			"GUARD_MAX_RECOVERY_WAITS=12",
			"GUARD_MAX_RECOVERY_WAITS=11",
		),
	);
	expect(same(retained)).toBe(1);
	writeFileSync(retained, "[Service]\n");
	expect(same(retained)).toBe(1);
	expect(same(join(root, "absent.conf"))).not.toBe(0);
});

test("a rendered pin with the runtime directory passes the checks a deploy runs on it", () => {
	const dir = tempDir(),
		input = join(dir, "prior.conf"),
		output = join(dir, "next.conf"),
		files = writeDigestFixtures(dir);
	// A pin from before the runtime directory was added (#827).
	writeFileSync(
		input,
		"# BEGIN hov-router managed deployment\n[Service]\nKillMode=mixed\nTimeoutStopSec=720s\n# END hov-router managed deployment\n",
	);
	expectCommandOk(
		bash(
			`source ${helperScriptForShell}; render_systemd_pin '${input}' '${output}' '${join(dir, "binary")}' '${files.runner}' '${files.guard}' '${"a".repeat(40)}' 'fixture' '${files.policy}'`,
		),
	);
	const rendered = readFileSync(output, "utf8").split("\n");
	expect(rendered).toContain("RuntimeDirectory=hov-router");
	expect(rendered).toContain("RuntimeDirectoryMode=0700");
	expect(rendered).toContain("NotifyAccess=all");
	expect(rendered).toContain("FileDescriptorStoreMax=2");
	expect(rendered).toContain("RuntimeDirectoryPreserve=restart");

	// The structure check every later deploy starts with, and the timing
	// check this deploy makes before the pin is installed.
	expectCommandOk(
		bash(
			`source ${helperScriptForShell}; validate_deploy_owned_systemd_pin '${output}'`,
		),
	);
	expectCommandOk(
		bash(
			`source ${helperScriptForShell}; validate_deployment_timing '${output}' >/dev/null`,
		),
	);
});

test("rendered policy rejects retirement exceeding effective systemd stop timeout", () => {
	const dir = tempDir(),
		input = join(dir, "prior.conf"),
		output = join(dir, "next.conf"),
		files = writeDigestFixtures(dir);
	writeFileSync(
		input,
		"# BEGIN hov-router managed deployment\n[Service]\nEnvironment=HOV_ROUTER_SERVER_DRAIN_MS=900000\n# END hov-router managed deployment\n",
	);
	expectCommandOk(
		bash(
			`source ${helperScriptForShell}; render_systemd_pin '${input}' '${output}' '${join(dir, "binary")}' '${files.runner}' '${files.guard}' '${"a".repeat(40)}' 'fixture' '${files.policy}'`,
		),
	);
	const result = bash(
		`source ${helperScriptForShell}; validate_deployment_timing '${output}'`,
	);
	expect(result.exitCode).toBe(1);
	expect(capturedOutput(result.stderr, "stderr")).toContain(
		"unsafe TimeoutStopSec",
	);
});

describe("immutable_binary_name", () => {
	test("same source retries reuse equal bytes and retain distinct compiled content", () => {
		const first = bash(
			`source ${helperScriptForShell}; immutable_binary_name 3.5.78 abcdef012345 ${"a".repeat(64)}`,
		);
		const equal = bash(
			`source ${helperScriptForShell}; immutable_binary_name 3.5.78 abcdef012345 ${"a".repeat(64)}`,
		);
		const different = bash(
			`source ${helperScriptForShell}; immutable_binary_name 3.5.78 abcdef012345 ${"b".repeat(64)}`,
		);
		expect(first.exitCode).toBe(0);
		expect(first.stdout.toString().trim()).toBe(
			`hov-router-v3.5.78-abcdef012345-${"a".repeat(64)}`,
		);
		expect(equal.stdout.toString()).toBe(first.stdout.toString());
		expect(different.stdout.toString()).not.toBe(first.stdout.toString());
		const invalid = bash(
			`source ${helperScriptForShell}; immutable_binary_name 3.5.78 abcdef012345 bad`,
		);
		expect(invalid.exitCode).not.toBe(0);
	});
});

test("artifact module pruning recognizes only exact legacy or managed module sets", () => {
	const dir = tempDir();
	writeFileSync(join(dir, "hov-router-guard.mjs"), "guard");
	writeFileSync(join(dir, "hov-router-guard-policy.mjs"), "policy");
	const command = `source ${helperScriptForShell}; artifact_module_set_matches ${shellQuote(dir)} hov-router-guard.mjs hov-router-guard-policy.mjs`;
	expect(bash(command).exitCode).toBe(0);
	writeFileSync(join(dir, "hov-router-managed-timing.mjs"), "timing");
	expect(bash(command).exitCode).not.toBe(0);
	expect(bash(command + " hov-router-managed-timing.mjs").exitCode).toBe(0);
	writeFileSync(join(dir, "unexpected"), "preserve");
	expect(bash(command + " hov-router-managed-timing.mjs").exitCode).not.toBe(0);
});

describe("request_backend_handoff temporary command ownership", () => {
	for (const privileged of [false, true]) {
		const run =
			privileged &&
			(process.platform !== "linux" ||
				process.env.HOV_ROUTER_TEST_PRIVILEGED_HANDOFF !== "1")
				? test.skip
				: test;
		run(
			`${privileged ? "real sudo" : "sudo shim"} keeps the command private and removes it after success or failure`,
			() => {
				if (privileged) {
					expect(process.getuid?.()).not.toBe(0);
					expect(
						Number(readFileSync("/proc/sys/fs/protected_regular", "utf8")),
					).toBeGreaterThan(0);
					expect(statSync("/tmp").mode & 0o1000).toBe(0o1000);
				}
				for (const failure of ["none", "client", "manifest"] as const) {
					const dir = tempDir();
					const binDir = join(dir, "bin");
					mkdirSync(binDir);
					const commandLog = join(dir, "command-path");
					const sudoLog = join(dir, "sudo-calls");
					const sudo = join(binDir, "sudo");
					const execute = privileged ? "/usr/bin/sudo -n" : "";
					writeFileSync(
						sudo,
						[
							"#!/usr/bin/env bash",
							"set -euo pipefail",
							`printf '%s\\n' "$*" >>${shellQuote(shellPath(sudoLog))}`,
							'case "$1" in',
							"mktemp)",
							`  command="$(${execute} "$@")"`,
							`  printf '%s\\n' "$command" >${shellQuote(shellPath(commandLog))}`,
							"  printf '%s\\n' \"$command\" ;;",
							`node|rm) exec ${execute} "$@" ;;`,
							"*) exit 99 ;;",
							"esac",
							"",
						].join("\n"),
					);
					chmodSync(sudo, 0o755);
					const mktemp = join(binDir, "mktemp");
					writeFileSync(
						mktemp,
						[
							"#!/usr/bin/env bash",
							"set -euo pipefail",
							'command="$(/usr/bin/mktemp "$@")"',
							`printf '%s\\n' "$command" >${shellQuote(shellPath(commandLog))}`,
							"printf '%s\\n' \"$command\"",
							"",
						].join("\n"),
					);
					chmodSync(mktemp, 0o755);
					const binary = join(dir, "candidate");
					const pin = join(dir, "candidate.conf");
					writeFileSync(binary, "private candidate fixture\n");
					writeFileSync(pin, "private pin fixture\n");
					writeFileSync(
						join(dir, "runtime.json"),
						failure === "manifest"
							? "invalid JSON"
							: JSON.stringify({
									generation: 7,
									oldPid: 12345,
									oldStartTime: "45678",
									pinHash: "a".repeat(64),
									ingress: { runner: "private fixture" },
								}),
					);
					const client = join(dir, "client.cjs");
					writeFileSync(
						client,
						[
							'const fs = require("node:fs");',
							'if (process.argv[2] !== "client") throw new Error("unexpected command");',
							"const path = process.argv[4], stat = fs.statSync(path);",
							"console.log(JSON.stringify({path, uid: stat.uid, mode: stat.mode & 0o777, clientUid: process.getuid(), command: JSON.parse(fs.readFileSync(path))}));",
							`process.exit(${failure === "client" ? 23 : 0});`,
						].join("\n"),
					);
					const source = "b".repeat(40);
					const schema = "c".repeat(64);
					const result = bash(
						[
							"set -euo pipefail",
							"export TMPDIR=/tmp",
							`export PATH=${shellQuote(shellPath(binDir))}:$PATH`,
							`source ${shellQuote(helperScriptForShell)}`,
							`request_backend_handoff ${[dir, client, binary, source, pin, schema].map((value) => shellQuote(shellPath(value))).join(" ")}`,
						].join("\n"),
					);
					const command = readFileSync(commandLog, "utf8").trim();
					try {
						const calls = readFileSync(sudoLog, "utf8").trim().split("\n");
						expect(calls[0]).toBe("mktemp");
						expect(calls.at(-1)).toBe(`rm -f -- ${command}`);
						expect(
							existsSync(command),
							capturedOutput(result.stderr, "stderr"),
						).toBe(false);
						expect(result.exitCode).toBe(
							failure === "none" ? 0 : failure === "client" ? 23 : 1,
						);
						if (failure === "manifest") {
							expect(capturedOutput(result.stdout, "stdout")).toBe("");
							continue;
						}
						const evidence = JSON.parse(
							capturedOutput(result.stdout, "stdout"),
						);
						expect(evidence.path).toBe(command);
						expect(evidence.uid).toBe(privileged ? 0 : evidence.clientUid);
						expect(evidence.mode).toBe(0o600);
						expect(evidence.command.command).toBe("prepare");
						expect(evidence.command.manifest).toMatchObject({
							expectedGeneration: 7,
							oldPid: 12345,
							oldStartTime: "45678",
							previousPinHash: "a".repeat(64),
							candidatePinHash: createHash("sha256")
								.update(readFileSync(pin))
								.digest("hex"),
							candidateHash: createHash("sha256")
								.update(readFileSync(binary))
								.digest("hex"),
							candidateSourceSha: source,
							schemaDigest: schema,
						});
					} finally {
						// Clean up a failed regression run without relaxing /tmp protections.
						if (privileged) {
							expectCommandOk(
								bash(`/usr/bin/sudo -n rm -f -- ${shellQuote(command)}`),
							);
						} else {
							rmSync(command, { force: true });
						}
					}
				}
			},
		);
	}
});

describe("request_backend_handoff when the transaction client gets no reply", () => {
	// Exit 70 means the client never got the server's handoff confirmation. The
	// server starts a handoff only after it reads the client's acknowledgement,
	// and rewinds a prepared transaction nobody acknowledged, so only a phase
	// past prepared proves the runner is handing off to this deploy.
	function handoff(clientBody: string[], waitSeconds: number) {
		const dir = tempDir();
		const binDir = join(dir, "bin");
		mkdirSync(binDir);
		const sudo = join(binDir, "sudo");
		writeFileSync(
			sudo,
			[
				"#!/usr/bin/env bash",
				'case "$1" in',
				'mktemp|node|rm) exec "$@" ;;',
				"*) exit 99 ;;",
				"esac",
				"",
			].join("\n"),
		);
		chmodSync(sudo, 0o755);
		const binary = join(dir, "candidate");
		const pin = join(dir, "candidate.conf");
		writeFileSync(binary, "candidate fixture\n");
		writeFileSync(pin, "pin fixture\n");
		writeFileSync(
			join(dir, "runtime.json"),
			JSON.stringify({
				generation: 7,
				oldPid: 12345,
				oldStartTime: "45678",
				pinHash: "a".repeat(64),
				ingress: { runner: "fixture" },
			}),
		);
		const commandLog = join(dir, "command-path");
		const client = join(dir, "client.cjs");
		writeFileSync(
			client,
			[
				'const fs = require("node:fs"), path = require("node:path");',
				"const [, , , dir, commandPath] = process.argv;",
				`fs.writeFileSync(${JSON.stringify(commandLog)}, commandPath);`,
				'const ours = JSON.parse(fs.readFileSync(commandPath, "utf8")).manifest.transactionId;',
				'const intentFile = path.join(dir, "intent.json");',
				"const intent = (transactionId, phase) => JSON.stringify({ version: 1, phase, manifest: { transactionId } });",
				...clientBody,
			].join("\n"),
		);
		const started = performance.now();
		const result = bash(
			[
				"set -euo pipefail",
				"export TMPDIR=/tmp",
				`export PATH=${shellQuote(shellPath(binDir))}:$PATH`,
				`source ${shellQuote(helperScriptForShell)}`,
				`request_backend_handoff ${[dir, client, binary, "b".repeat(40), pin, "c".repeat(64)].map((value) => shellQuote(shellPath(value))).join(" ")} ${waitSeconds}`,
			].join("\n"),
		);
		const elapsedMs = performance.now() - started;
		expect(existsSync(readFileSync(commandLog, "utf8"))).toBe(false);
		return {
			result,
			elapsedMs,
			stderr: capturedOutput(result.stderr, "stderr"),
		};
	}

	test("continues when the runner already started this transaction's handoff", () => {
		const { result, stderr } = handoff(
			[
				'fs.writeFileSync(intentFile, intent(ours, "quiescing"));',
				"process.exit(70);",
			],
			5,
		);
		expect(result.exitCode, stderr).toBe(0);
		expect(stderr).toContain(
			"handoff started although the client got no confirmation",
		);
	}, 60_000);

	test("does not continue while this transaction is only prepared", () => {
		const { result, stderr } = handoff(
			[
				'fs.writeFileSync(intentFile, intent(ours, "prepared"));',
				"process.exit(70);",
			],
			2,
		);
		expect(result.exitCode, stderr).toBe(70);
		expect(stderr).not.toContain("got no confirmation");
	}, 60_000);

	test("waits for a runner that starts this transaction's handoff after the client gave up", () => {
		const { result, stderr } = handoff(
			[
				'const late = "setTimeout(() => require(\\"node:fs\\").writeFileSync(" + JSON.stringify(intentFile) + ", " + JSON.stringify(intent(ours, "quiescing")) + "), 1500)";',
				'require("node:child_process").spawn(process.execPath, ["-e", late], { detached: true, stdio: "ignore" }).unref();',
				"process.exit(70);",
			],
			30,
		);
		expect(result.exitCode, stderr).toBe(0);
		expect(stderr).toContain(
			"handoff started although the client got no confirmation",
		);
	}, 60_000);

	test("fails after the wait when the server never records this transaction", () => {
		const { result, stderr } = handoff(["process.exit(70);"], 2);
		expect(result.exitCode, stderr).toBe(70);
	}, 60_000);

	test("fails when intent.json names a different transaction", () => {
		const { result, stderr } = handoff(
			[
				'fs.writeFileSync(intentFile, intent("11111111-1111-4111-8111-111111111111", "quiescing"));',
				"process.exit(70);",
			],
			2,
		);
		expect(result.exitCode, stderr).toBe(70);
	}, 60_000);

	test("fails without waiting out the budget when this transaction rolled back", () => {
		const { result, elapsedMs, stderr } = handoff(
			[
				'fs.writeFileSync(intentFile, intent(ours, "rolled_back"));',
				"process.exit(70);",
			],
			60,
		);
		expect(result.exitCode, stderr).toBe(70);
		expect(elapsedMs).toBeLessThan(30_000);
	}, 60_000);

	test("does not consult intent.json after a definitive refusal", () => {
		const { result, elapsedMs, stderr } = handoff(
			[
				'fs.writeFileSync(intentFile, intent(ours, "quiescing"));',
				"process.exit(1);",
			],
			60,
		);
		expect(result.exitCode, stderr).toBe(1);
		expect(elapsedMs).toBeLessThan(30_000);
	}, 60_000);
});

describe("report_route_profiles (#960)", () => {
	function report(health: unknown) {
		const json = JSON.stringify(health).replaceAll("'", "'\\''");
		const result = bash(
			`source ${helperScriptForShell}; report_route_profiles '${json}'`,
		);
		return {
			exitCode: result.exitCode,
			stdout: capturedOutput(result.stdout, "stdout"),
			stderr: capturedOutput(result.stderr, "stderr"),
		};
	}

	test("prints a loaded file's checksum with no warning", () => {
		const sha = "c".repeat(64);
		const out = report({
			status: "ok",
			routeProfiles: {
				source: "file",
				status: "ok",
				count: 6,
				sha256: sha,
				fallbackReady: true,
			},
		});
		expect(out.exitCode).toBe(0);
		expect(out.stdout).toBe(
			`route profiles: source=file status=ok count=6 sha256=${sha} fallback=ready\n`,
		);
		expect(out.stderr).toBe("");
	});

	test("warns, without failing, when the backend serves the last good copy", () => {
		const out = report({
			routeProfiles: {
				source: "file",
				status: "last_good",
				count: 6,
				sha256: "d".repeat(64),
				fallbackReady: true,
			},
		});
		expect(out.exitCode).toBe(0);
		expect(out.stdout).toContain("status=last_good");
		expect(out.stderr).toContain(
			"WARNING: the route profiles file was NOT loaded",
		);
	});

	test("warns when no fallback copy could be saved", () => {
		const out = report({
			routeProfiles: {
				source: "file",
				status: "ok",
				count: 1,
				sha256: "e".repeat(64),
				fallbackReady: false,
			},
		});
		expect(out.exitCode).toBe(0);
		expect(out.stdout).toContain("fallback=MISSING");
		expect(out.stderr).toContain("could not save a last-good copy");
	});

	test("says so when the build predates the field, and when health is unreadable", () => {
		const older = report({ status: "ok" });
		expect(older.exitCode).toBe(0);
		expect(older.stdout).toBe("route profiles: not reported by this build\n");
		const env = report({
			routeProfiles: { source: "env", status: "ok", count: 6 },
		});
		expect(env.stdout).toBe("route profiles: source=env status=ok count=6\n");
		expect(env.stderr).toBe("");
		const broken = bash(
			`source ${helperScriptForShell}; report_route_profiles 'not json'`,
		);
		expect(broken.exitCode).toBe(0);
		expect(capturedOutput(broken.stdout, "stdout")).toBe(
			"route profiles: unreadable\n",
		);
	});

	test("the deploy prints it right after the health verdict", () => {
		const source = readFileSync(deployScript, "utf8");
		expect(source).toContain(
			'echo "health:        VERIFIED"\nreport_route_profiles "$PROXY_HEALTH_JSON"',
		);
	});

	test("prints the stored revision and a variable the database overrides, with no warning (#971)", () => {
		const sha = "f".repeat(64);
		const out = report({
			routeProfiles: {
				source: "database",
				status: "ok",
				count: 6,
				sha256: sha,
				revision: 4,
				ignored: "file",
			},
		});
		expect(out.exitCode).toBe(0);
		expect(out.stdout).toBe(
			`route profiles: source=database status=ok count=6 sha256=${sha} revision=4 ignored=file\n`,
		);
		expect(out.stderr).toBe("");
	});
});
