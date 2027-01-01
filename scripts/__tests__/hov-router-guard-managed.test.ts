import { expect, test } from "bun:test";
import http from "node:http";
import net from "node:net";
import { chmod, copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fork, spawn } from "node:child_process";
import { resolveNodeExecutable } from "./node-runtime";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createHash, createHmac } from "node:crypto";
import { createManagedGuard } from "../hov-router-guard-owner.mjs";
import { createGuard } from "../hov-router-guard.mjs";
import { resolveAdmissionLimits } from "../hov-router-guard-config.mjs";
import {
	WORKER_MODULES,
	workerArtifact,
	fileHash,
	commitWorkerTransaction,
} from "../hov-router-deployment-transaction.mjs";
const createHashForTest = (value) =>
	createHash("sha256").update(value).digest("hex");

test("classifier fresh proof rejects identity mismatches and classification races", async () => {
	const dir = await mkdtemp(join(tmpdir(), "hov-classifier-races-"));
	const guard = createManagedGuard({
		env: { GUARD_UPSTREAM_PID: String(process.pid) },
		listenPort: 0,
		shutdownGraceMs: 100,
		logger() {},
	});
	let server;
	try {
		const address = await guard.listen();
		const health = await (
			await fetch(`http://127.0.0.1:${address.port}/_guard/health`)
		).json();
		const pin = join(dir, "pin"),
			runtimePath = join(dir, "runtime.json");
		const proof = health.managedWorkers.owner.process;
		let variant = "",
			calls = 0,
			runtime;
		server = http.createServer((_req, res) => {
			calls++;
			const snapshot = structuredClone(health);
			if (variant === "owner mismatch")
				snapshot.managedWorkers.owner.sourceId = "stale";
			if (variant === "backend mismatch")
				snapshot.runtime.process.upstreamPid = 1;
			if (variant === "missing selected")
				snapshot.managedWorkers.selected = null;
			if (calls === 2) {
				if (variant === "worker race") snapshot.managedWorkers.selected.pid++;
				if (variant === "runtime race")
					writeFileSync(
						runtimePath,
						JSON.stringify({ ...runtime, schemaDigest: "c".repeat(64) }),
					);
				if (variant === "pin race") writeFileSync(pin, "changed");
			}
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify(snapshot));
		});
		await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
		for (variant of [
			"control",
			"owner mismatch",
			"backend mismatch",
			"missing selected",
			"worker race",
			"runtime race",
			"pin race",
		]) {
			calls = 0;
			writeFileSync(pin, "pin");
			runtime = {
				oldPid: proof.pid,
				oldStartTime: proof.startTime,
				pinPath: pin,
				pinHash: fileHash(pin),
				schemaDigest: "a".repeat(64),
				managedWorkers: health.managedWorkers,
			};
			writeFileSync(runtimePath, JSON.stringify(runtime));
			const child = spawn(
				resolveNodeExecutable(),
				[
					join(import.meta.dir, "../hov-router-deployment-transaction.mjs"),
					"classify",
					runtimePath,
					join(import.meta.dir, "../.."),
					"a".repeat(40),
					"b".repeat(64),
					`http://127.0.0.1:${server.address().port}`,
				],
				{ stdio: ["ignore", "pipe", "pipe"] },
			);
			let stdout = "",
				stderr = "";
			child.stdout.on("data", (chunk) => {
				stdout += chunk;
			});
			child.stderr.on("data", (chunk) => {
				stderr += chunk;
			});
			const code = await new Promise((resolve) => child.once("exit", resolve));
			const reason = variant.endsWith("race")
				? "ingress ownership changed during classification"
				: "fresh ingress ownership differs from runtime record";
			expect({ variant, code, stderr, reason: stdout.trim() }).toEqual({
				variant,
				code: variant === "control" ? 1 : 2,
				stderr:
					variant === "control" ? "" : `backend transaction held: ${reason}\n`,
				reason:
					variant === "control"
						? "schema digest changed"
						: `deployment identity unavailable: ${reason}`,
			});
			expect(calls).toBe(
				variant === "control" || variant.endsWith("race") ? 2 : 1,
			);
		}
	} finally {
		if (server) {
			server.closeAllConnections();
			await new Promise((resolve) => server.close(resolve));
		}
		await guard.shutdown("test");
		await rm(dir, { recursive: true, force: true });
	}
}, 15000);

test("unprivileged classifier reads fresh health without private deployment credential", async () => {
	const dir = await mkdtemp(join(tmpdir(), "hov-classifier-health-"));
	const guard = createManagedGuard({
		env: { GUARD_UPSTREAM_PID: String(process.pid) },
		listenPort: 0,
		shutdownGraceMs: 100,
		logger() {},
	});
	try {
		const address = await guard.listen();
		const healthUrl = `http://127.0.0.1:${address.port}/_guard/health`;
		const health = await (await fetch(healthUrl)).json();
		const pin = join(dir, "pin");
		writeFileSync(pin, "pin");
		const credential = join(dir, "deploy-credential");
		writeFileSync(credential, "fixture-only", { mode: 0o000 });
		expect(() => readFileSync(credential)).toThrow();
		const runtimePath = join(dir, "runtime.json");
		const proof = health.managedWorkers.owner.process;
		writeFileSync(
			runtimePath,
			JSON.stringify({
				oldPid: proof.pid,
				oldStartTime: proof.startTime,
				pinPath: pin,
				pinHash: fileHash(pin),
				schemaDigest: "a".repeat(64),
				controlDir: dir,
				managedWorkers: health.managedWorkers,
			}),
		);
		const child = spawn(
			resolveNodeExecutable(),
			[
				join(import.meta.dir, "../hov-router-deployment-transaction.mjs"),
				"classify",
				runtimePath,
				join(import.meta.dir, "../.."),
				"a".repeat(40),
				"b".repeat(64),
				healthUrl,
			],
			{ stdio: ["ignore", "pipe", "pipe"] },
		);
		let stdout = "",
			stderr = "";
		child.stdout.on("data", (chunk) => {
			stdout += chunk;
		});
		child.stderr.on("data", (chunk) => {
			stderr += chunk;
		});
		const code = await new Promise((resolve) => child.once("exit", resolve));
		expect(stderr).toBe("");
		expect(stdout.trim()).toBe("schema digest changed");
		expect(code).toBe(1);
	} finally {
		await guard.shutdown("test");
		await rm(dir, { recursive: true, force: true });
	}
}, 15000);

test("healthy managed and standalone streams outlive response-start eligibility", async () => {
	const upstream = http.createServer((_req, res) => {
		res.writeHead(200);
		res.write("start\n");
		const timer = setInterval(() => res.write("live\n"), 40);
		res.once("close", () => clearInterval(timer));
		setTimeout(() => res.end("done\n"), 1700).unref();
	});
	await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
	try {
		for (const create of [createGuard, createManagedGuard]) {
			const guard = create({
				env: {},
				listenPort: 0,
				totalDeadlineMs: 200,
				shutdownGraceMs: 100,
				upstreamBase: `http://127.0.0.1:${upstream.address().port}`,
				logger() {},
			});
			try {
				const address = await guard.listen();
				const base = `http://127.0.0.1:${address.port}`;
				const responses = await Promise.all([
					fetch(`${base}/one`),
					fetch(`${base}/two`),
				]);
				const bodies = await Promise.all(
					responses.map((response) => response.text()),
				);
				for (const body of bodies) expect(body).toEndWith("done\n");
				if (create === createManagedGuard)
					expect(guard.state.workers).toHaveLength(1);
			} finally {
				await guard.shutdown("test");
			}
		}
	} finally {
		upstream.closeAllConnections();
		await new Promise((resolve) => upstream.close(resolve));
	}
}, 15000);

test("worker executable resolves before applying isolated worker PATH", async () => {
	const guard = createManagedGuard({
		nodeBin: "node",
		env: { PATH: "/nonexistent-hov-worker-path" },
		listenPort: 0,
		shutdownGraceMs: 100,
		logger() {},
	});
	try {
		const address = await guard.listen();
		const response = await fetch(
			`http://127.0.0.1:${address.port}/_guard/health`,
		);
		expect(response.status).toBe(200);
		expect(guard.state.workers).toHaveLength(1);
	} finally {
		await guard.shutdown("test");
	}
}, 15000);

test("accepted-work expiry settles real managed streams without replacing the worker", async () => {
	const upstream = http.createServer((_req, res) => {
		res.writeHead(200);
		res.write("start");
		const timer = setInterval(() => res.write("live"), 20);
		res.once("close", () => clearInterval(timer));
	});
	await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
	const guard = createManagedGuard({
		env: {},
		listenPort: 0,
		totalDeadlineMs: 100,
		acceptedCapMs: 500,
		shutdownGraceMs: 100,
		upstreamBase: `http://127.0.0.1:${upstream.address().port}`,
		logger() {},
	});
	try {
		const address = await guard.listen();
		const pid = guard.state.workers[0].pid;
		const response = await fetch(`http://127.0.0.1:${address.port}/stream`);
		await expect(response.text()).rejects.toThrow();
		await Bun.sleep(1200);
		expect(guard.state.workers[0].pid).toBe(pid);
		const health = await (
			await fetch(`http://127.0.0.1:${address.port}/_guard/health`)
		).json();
		expect(health.active).toBe(0);
	} finally {
		await guard.shutdown("test");
		upstream.closeAllConnections();
		await new Promise((resolve) => upstream.close(resolve));
	}
}, 15000);

test("managed and standalone admission configuration preserve defaults, coercion and ceilings", async () => {
	for (const input of [
		{},
		{ maxActive: "", maxQueue: "" },
		{ maxActive: 2.9, maxQueue: 3.9 },
		{ maxActive: -3, maxQueue: -2 },
		{ maxActive: 200 },
	]) {
		const expected = resolveAdmissionLimits(input, {});
		const standalone = createGuard({
			...input,
			env: {},
			listenPort: 0,
			logger() {},
		});
		const managed = createManagedGuard({
			...input,
			env: {},
			listenPort: 0,
			shutdownGraceMs: 100,
			logger() {},
		});
		try {
			const a = await standalone.listen(),
				b = await managed.listen();
			const health = async (port) =>
				(await fetch(`http://127.0.0.1:${port}/_guard/health`)).json();
			const local = await health(a.port),
				shared = await health(b.port);
			for (const key of Object.keys(expected)) {
				expect(shared.runtime.limits[key]).toBe(expected[key]);
				expect(shared.runtime.limits[key]).toBe(local.runtime.limits[key]);
			}
			expect(shared.maxBodyReaders).toBeLessThanOrEqual(256);
		} finally {
			await standalone.shutdown("test");
			await managed.shutdown("test");
		}
	}
	for (const input of [
		{ maxBodyReaders: 257 },
		{ maxBodyReaders: 1.5 },
		{ maxRecoveryWaits: "bad" },
		{ maxBufferedRequestBodyBytes: 268435457 },
	]) {
		expect(() => createGuard({ ...input, env: {} })).toThrow();
		expect(() => createManagedGuard({ ...input, env: {} })).toThrow();
	}
}, 15000);

test("worker startup does not put unrelated environment data in bounded control messages", async () => {
	const guard = createManagedGuard({
		env: { PATH: process.env.PATH, UNRELATED_TEST_VALUE: "x".repeat(20000) },
		listenPort: 0,
		shutdownGraceMs: 100,
		logger() {},
	});
	try {
		const address = await guard.listen();
		const response = await fetch(
			`http://127.0.0.1:${address.port}/_guard/health`,
		);
		expect(response.status).toBe(200);
		expect(guard.state.workers).toHaveLength(1);
	} finally {
		await guard.shutdown("test");
	}
}, 15000);

test("installed managed owner refuses a worker prepare without a durable manifest", async () => {
	const dir = await mkdtemp(join(tmpdir(), "hov-worker-durable-"));
	for (const name of [
		...WORKER_MODULES,
		"hov-router-guard-owner.mjs",
		"hov-router-deployment-transaction.mjs",
	]) {
		await copyFile(join(import.meta.dir, "..", name), join(dir, name));
		await chmod(join(dir, name), 0o444);
	}
	const { createManagedGuard: createInstalledGuard } = await import(
		`${dir}/hov-router-guard-owner.mjs`
	);
	const guard = createInstalledGuard({
		env: {
			HOV_ROUTER_WORKER_PATH: join(dir, "hov-router-guard-worker.mjs"),
			HOV_ROUTER_WORKER_SOURCE_SHA: "a".repeat(40),
		},
		transactionDir: dir,
		listenPort: 0,
		shutdownGraceMs: 100,
		logger() {},
	});
	try {
		await guard.listen();
		const selected = guard.state.selected;
		expect(await guard.prepareWorker()).toEqual({
			ok: false,
			reason: "GUARD_WORKER_MANIFEST_REQUIRED",
		});
		expect(guard.state.selected).toBe(selected);
		expect(guard.state.workers).toHaveLength(1);
	} finally {
		await guard.shutdown("test");
		await rm(dir, { recursive: true, force: true });
	}
}, 15000);

test("durable promotion gates real sockets on pin and receipt, then restarts committed B", async () => {
	const dir = await mkdtemp(join(tmpdir(), "hov-worker-commit-"));
	for (const name of [
		...WORKER_MODULES,
		"hov-router-guard-owner.mjs",
		"hov-router-deployment-transaction.mjs",
	]) {
		await copyFile(join(import.meta.dir, "..", name), join(dir, name));
		await chmod(join(dir, name), 0o444);
	}
	const pin = join(dir, "pin");
	const fatalErrors: (Error & { code?: string })[] = [];
	writeFileSync(pin, "previous");
	const upstream = http.createServer((_req, res) => res.end("fresh"));
	await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
	const path = join(dir, "hov-router-guard-worker.mjs");
	const { createManagedGuard: createInstalledGuard } = await import(
		`${dir}/hov-router-guard-owner.mjs`
	);
	const guard = createInstalledGuard({
		env: {
			HOV_ROUTER_WORKER_PATH: path,
			HOV_ROUTER_WORKER_SOURCE_SHA: "a".repeat(40),
			HOV_ROUTER_PIN_PATH: pin,
			HOV_ROUTER_MANAGED_CANDIDATE_NONCE: "c".repeat(32),
			HOV_ROUTER_SOURCE_SHA: "a".repeat(40),
		},
		transactionDir: dir,
		listenPort: 0,
		upstreamBase: `http://127.0.0.1:${upstream.address().port}`,
		shutdownGraceMs: 100,
		onFatal: (error) => fatalErrors.push(error),
		logger() {},
	});
	try {
		const address = await guard.listen();
		const base = `http://127.0.0.1:${address.port}`;
		const a = guard.state.selected;
		const health = await (await fetch(`${base}/_guard/health`)).json();
		const owner = health.managedWorkers.owner;
		writeFileSync(join(dir, "runtime.json"), "{}");
		const manifest = {
			kind: "worker",
			transactionId: "af4c1b62-5a6c-4c2f-8d3a-2f5e7c8d9a01",
			candidateNonce: "b".repeat(32),
			previousPinHash: fileHash(pin),
			candidatePinHash: createHashForTest("candidate"),
			worker: workerArtifact(path, "b".repeat(40)),
			owner: owner.process,
			binding: owner.binding,
			configHash: owner.configHash,
			protocol: owner.protocol,
		};
		const prepared = await guard.prepareWorker({}, manifest);
		expect(prepared.ok).toBe(true);
		expect(guard.selectWorker(prepared.id).ok).toBe(false);
		writeFileSync(pin, "candidate");
		expect(guard.selectWorker(prepared.id).ok).toBe(false);
		commitWorkerTransaction(dir, manifest.transactionId);
		expect(guard.selectWorker(prepared.id).ok).toBe(true);
		expect(await (await fetch(`${base}/fresh`)).text()).toBe("fresh");
		await guard.verifyWorker(prepared.id);
		expect((await guard.releaseRetiring(a)).ok).toBe(true);
		await until(() => guard.state.workers.length === 1);
		const pid = guard.state.workers[0].pid;
		process.kill(pid, "SIGKILL");
		await until(
			() =>
				guard.state.workers.length === 1 &&
				guard.state.workers[0].pid !== pid &&
				guard.state.selected,
		);
		expect(await (await fetch(`${base}/fresh-after-restart`)).text()).toBe(
			"fresh",
		);
		const restarted = await (await fetch(`${base}/_guard/health`)).json();
		expect(restarted.managedWorkers.selected.sourceId).toBe("b".repeat(40));

		// A later failed upgrade replaces the receipt but must not make the
		// successfully restored B depend on its now-superseded receipt.
		const restoredId = guard.state.selected;
		const nextManifest = {
			...manifest,
			transactionId: "af4c1b62-5a6c-4c2f-8d3a-2f5e7c8d9a02",
			previousPinHash: fileHash(pin),
			candidatePinHash: createHashForTest("next-candidate"),
			worker: workerArtifact(path, "d".repeat(40)),
		};
		const next = await guard.prepareWorker({}, nextManifest);
		expect(next.ok).toBe(true);
		writeFileSync(pin, "next-candidate");
		commitWorkerTransaction(dir, nextManifest.transactionId);
		expect(guard.selectWorker(next.id).ok).toBe(true);
		await guard.verifyWorker(next.id);
		writeFileSync(pin, "candidate");
		expect((await guard.rollbackWorker(restoredId)).ok).toBe(true);
		await until(() => guard.state.workers.length === 1);
		const restoredPid = guard.state.workers[0].pid;
		process.kill(restoredPid, "SIGKILL");
		await until(
			() =>
				guard.state.workers.length === 1 &&
				guard.state.workers[0].pid !== restoredPid &&
				guard.state.selected,
		);
		expect(
			await (await fetch(`${base}/fresh-after-rollback-restart`)).text(),
		).toBe("fresh");
		const afterRollback = await (await fetch(`${base}/_guard/health`)).json();
		expect(afterRollback.managedWorkers.owner.process).toEqual(owner.process);
		expect(afterRollback.managedWorkers.selected.sourceId).toBe("b".repeat(40));
		expect(fatalErrors).toHaveLength(0);
		writeFileSync(pin, "external-pin");
		process.kill(afterRollback.managedWorkers.selected.pid, "SIGKILL");
		await until(() => fatalErrors.length > 0);
		expect(fatalErrors[0].code).toBe("GUARD_WORKER_ROLLBACK_PROOF");
		expect(guard.state.selected).toBeUndefined();
		expect(guard.state.workers).toHaveLength(0);
	} finally {
		await guard.shutdown("test");
		await new Promise((resolve) => upstream.close(resolve));
		await rm(dir, { recursive: true, force: true });
	}
}, 15000);

test("real selected worker reaches backend while incumbent response remains open", async () => {
	let held;
	const arrivals = [];
	const upstream = http.createServer((req, res) => {
		arrivals.push(req.url);
		if (req.url === "/held") {
			held = res;
			res.writeHead(200);
			res.write("old:");
		} else res.end("fresh");
	});
	await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
	const guard = createManagedGuard({
		listenPort: 0,
		upstreamBase: `http://127.0.0.1:${upstream.address().port}`,
		maxActive: 2,
		logger: () => {},
	});
	try {
		const address = await guard.listen();
		const base = `http://127.0.0.1:${address.port}`;
		const old = await fetch(`${base}/held`);
		const reader = old.body.getReader();
		expect(new TextDecoder().decode((await reader.read()).value)).toBe("old:");
		const a = guard.state.selected;
		const prepared = await guard.prepareWorker();
		expect(prepared.ok).toBe(true);
		expect(guard.selectWorker(prepared.id).ok).toBe(true);
		expect(guard.state.selected).not.toBe(a);
		expect(await (await fetch(`${base}/fresh`)).text()).toBe("fresh");
		expect(held.writableEnded).toBe(false);
		expect(arrivals).toEqual(["/held", "/fresh"]);
		held.end("end");
		while (!(await reader.read()).done) {}
	} finally {
		held?.end();
		await guard.shutdown("test");
		await new Promise((resolve) => upstream.close(resolve));
	}
}, 15000);

test("owner TERM and crash leave no live serving descendants", async () => {
	for (const signal of ["SIGTERM", "SIGKILL"]) {
		const owner = fork(
			new URL("./fixtures/guard-managed-owner.mjs", import.meta.url),
			[],
			{ execPath: "node", stdio: ["ignore", "ignore", "inherit", "ipc"] },
		);
		try {
			const ready = await new Promise((resolve) =>
				owner.once("message", resolve),
			);
			expect(ready.workers.length).toBe(1);
			const exit = new Promise((resolve) => owner.once("exit", resolve));
			owner.kill(signal);
			await exit;
			await until(() =>
				ready.workers.every((worker) => {
					try {
						return readFileSync(`/proc/${worker.pid}/stat`, "utf8")
							.split(") ")[1]
							.startsWith("Z ");
					} catch (error) {
						if (error.code === "ENOENT") return true;
						throw error;
					}
				}),
			);
			expect(true).toBe(true);
		} finally {
			if (owner.exitCode === null && owner.signalCode === null)
				owner.kill("SIGKILL");
		}
	}
}, 15000);

test("ordinary request deadline during a backend fence does not kill its worker", async () => {
	const guard = createManagedGuard({
		env: {},
		listenPort: 0,
		totalDeadlineMs: 150,
		shutdownGraceMs: 100,
		logger() {},
	});
	try {
		const address = await guard.listen();
		const originalPid = guard.state.workers[0].pid;
		expect((await guard.recycle.fence(1)).ok).toBe(true);
		const response = await fetch(
			`http://127.0.0.1:${address.port}/v1/messages`,
			{ method: "POST", body: "waiting" },
		);
		expect(response.status).toBe(504);
		expect((await response.json()).error.type).toBe("guard_deadline_exceeded");
		await Bun.sleep(100);
		expect(guard.state.workers.map((worker) => worker.pid)).toEqual([
			originalPid,
		]);
	} finally {
		await guard.shutdown("test");
	}
}, 15000);

test("concurrent health snapshots reap stopped A without cutting healthy B stream", async () => {
	const held = [];
	const upstream = http.createServer((_req, res) => {
		held.push(res);
		res.writeHead(200);
		res.write("open:");
	});
	await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
	const guard = createManagedGuard({
		listenPort: 0,
		ipcTimeoutMs: 200,
		shutdownGraceMs: 500,
		upstreamBase: `http://127.0.0.1:${upstream.address().port}`,
		logger() {},
	});
	try {
		const address = await guard.listen();
		const base = `http://127.0.0.1:${address.port}`;
		const old = await fetch(`${base}/old`);
		const a = guard.state.workers[0].pid;
		const prepared = await guard.prepareWorker();
		expect(guard.selectWorker(prepared.id).ok).toBe(true);
		const b = guard.state.workers.find(
			(w) => w.id === guard.state.selected,
		).pid;
		const response = await fetch(`${base}/healthy`);
		const reader = response.body.getReader();
		expect(new TextDecoder().decode((await reader.read()).value)).toBe("open:");
		process.kill(a, "SIGSTOP");
		const results = await Promise.allSettled(
			Array.from({ length: 4 }, async () => {
				const reply = await fetch(`${base}/_guard/health`);
				expect(reply.status).toBe(200);
				return reply.json();
			}),
		);
		await until(() => !guard.state.workers.some((w) => w.pid === a));
		expect(
			guard.state.workers.find((w) => w.id === guard.state.selected)?.pid,
		).toBe(b);
		held[1].end("end");
		expect(new TextDecoder().decode((await reader.read()).value)).toBe("end");
		expect((await reader.read()).done).toBe(true);
		expect(results.every((r) => r.status === "fulfilled")).toBe(true);
		const health = await (await fetch(`${base}/_guard/health`)).json();
		expect(health.managedWorkers.selected.pid).toBe(b);
		await old.body.cancel().catch(() => {});
	} finally {
		for (const res of held) res.end();
		await guard.shutdown("test");
		upstream.closeAllConnections();
		await new Promise((resolve) => upstream.close(resolve));
	}
}, 15000);

test("managed health reads current global accounting after response disposal", async () => {
	const upstream = http.createServer((req, res) => res.end("complete"));
	await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
	const guard = createManagedGuard({
		env: {},
		listenPort: 0,
		shutdownGraceMs: 100,
		upstreamBase: `http://127.0.0.1:${upstream.address().port}`,
		logger() {},
	});
	try {
		const address = await guard.listen();
		const base = `http://127.0.0.1:${address.port}`;
		expect(
			await (
				await fetch(`${base}/v1/messages`, { method: "POST", body: "abc" })
			).text(),
		).toBe("complete");
		await until(
			() => guard.state.active === 0 && guard.state.bodyReaders.active === 0,
		);
		const health = await (await fetch(`${base}/_guard/health`)).json();
		expect(health.active).toBe(0);
		expect(health.bodyReaders.current).toBe(0);
		expect(health.bodyReaders.reservedBytes).toBe(0);
	} finally {
		await guard.shutdown("test");
		await new Promise((resolve) => upstream.close(resolve));
	}
}, 15000);

test("expired fenced waiter leaves an unrelated accepted stream alive", async () => {
	let held;
	const upstream = http.createServer((req, res) => {
		held = res;
		res.writeHead(200);
		res.write("first");
	});
	await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
	const guard = createManagedGuard({
		env: {},
		listenPort: 0,
		totalDeadlineMs: 250,
		shutdownGraceMs: 1500,
		upstreamBase: `http://127.0.0.1:${upstream.address().port}`,
		logger() {},
	});
	try {
		const address = await guard.listen(),
			base = `http://127.0.0.1:${address.port}`;
		const stream = await fetch(`${base}/held`),
			reader = stream.body.getReader();
		expect(new TextDecoder().decode((await reader.read()).value)).toBe("first");
		const pid = guard.state.workers[0].pid;
		await guard.recycle.fence(1);
		const expired = await fetch(`${base}/v1/messages`, {
			method: "POST",
			body: "waiting",
		});
		expect(expired.status).toBe(504);
		expect((await expired.json()).error.type).toBe("guard_deadline_exceeded");
		held.write("still-live");
		expect(new TextDecoder().decode((await reader.read()).value)).toBe(
			"still-live",
		);
		expect(guard.state.workers[0].pid).toBe(pid);
		held.end();
		while (!(await reader.read()).done) {}
	} finally {
		held?.end();
		await guard.shutdown("test");
		await new Promise((resolve) => upstream.close(resolve));
	}
}, 15000);

const until = async (predicate) => {
	const end = Date.now() + 4000;
	while (!predicate()) {
		if (Date.now() > end) throw new Error("condition timed out");
		await Bun.sleep(10);
	}
};

test("replacement listener serves B while retiring A keeps old physical response", async () => {
	let held;
	const first = http.createServer((req, res) => {
		held = res;
		res.writeHead(200);
		res.write("old:");
	});
	await new Promise((resolve) => first.listen(0, "127.0.0.1", resolve));
	const port = first.address().port;
	const second = http.createServer((req, res) => res.end("replacement"));
	// Backend process/hash validation has its own existing lifecycle suite. This
	// fixture tests two real listener lifetimes, not that verification policy.
	const guard = createManagedGuard({
		listenPort: 0,
		shutdownGraceMs: 2000,
		upstreamBase: `http://127.0.0.1:${port}`,
		verifyReplacement: async () =>
			second.listening ? { pid: process.pid, startTime: "fixture" } : null,
		logger() {},
	});
	try {
		const address = await guard.listen();
		const old = await fetch(`http://127.0.0.1:${address.port}/held`);
		const reader = old.body.getReader();
		expect(new TextDecoder().decode((await reader.read()).value)).toBe("old:");
		const b = await guard.prepareWorker();
		guard.selectWorker(b.id);
		expect((await guard.recycle.fence(1)).ok).toBe(true);
		first.close(); // Releases listener without terminating accepted response.
		await new Promise((resolve, reject) => {
			second.once("error", reject);
			second.listen(port, "127.0.0.1", resolve);
		});
		expect(
			(
				await guard.recycle.attach({
					generation: 2,
					correlationSecret: Buffer.alloc(32, 11).toString("base64url"),
				})
			).ok,
		).toBe(true);
		expect(
			await (await fetch(`http://127.0.0.1:${address.port}/fresh`)).text(),
		).toBe("replacement");
		expect(held.writableEnded).toBe(false);
		held.end("end");
		while (!(await reader.read()).done) {}
		expect((await guard.recycle.retire(1)).outcome).toBe("natural");
	} finally {
		held?.end();
		await guard.shutdown("test");
		await Promise.all(
			[first, second].map(
				(server) => new Promise((resolve) => server.close(resolve)),
			),
		);
	}
}, 15000);

test("worker preparation serializes simultaneous backend recycle without closing ingress", async () => {
	const guard = createManagedGuard({
		listenPort: 0,
		shutdownGraceMs: 200,
		logger() {},
	});
	try {
		await guard.listen();
		const preparation = guard.prepareWorker();
		expect((await guard.recycle.fence(1)).reason).toBe(
			"worker_prepare_in_progress",
		);
		expect((await guard.recycle.begin(1)).reason).toBe(
			"worker_prepare_in_progress",
		);
		const candidate = await preparation;
		expect(candidate.ok).toBe(true);
		expect(guard.selectWorker(candidate.id).ok).toBe(true);
		expect((await guard.recycle.fence(1)).ok).toBe(true);
	} finally {
		await guard.shutdown("test");
	}
}, 15000);

test("terminal forced cut reports status 70 and all serving children exit", async () => {
	let held;
	const upstream = http.createServer((req, res) => {
		held = res;
		res.writeHead(200);
		res.write("held");
	});
	await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
	const guard = createManagedGuard({
		listenPort: 0,
		shutdownGraceMs: 100,
		upstreamBase: `http://127.0.0.1:${upstream.address().port}`,
		logger() {},
	});
	try {
		const address = await guard.listen();
		const response = await fetch(`http://127.0.0.1:${address.port}/held`);
		const body = response.text().catch(() => "cut");
		expect(await guard.shutdown("test")).toEqual({
			outcome: "forced",
			exitStatus: 70,
		});
		await body;
		expect(guard.state.workers).toEqual([]);
	} finally {
		held?.end();
		await guard.shutdown("test");
		await new Promise((resolve) => upstream.close(resolve));
	}
}, 15000);

test("fence reconciles physical request whose consumption report is still delayed", async () => {
	let held;
	const upstream = http.createServer((req, res) => {
		held = res;
		res.writeHead(200);
		res.write("physical");
	});
	await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
	const guard = createManagedGuard({
		listenPort: 0,
		shutdownGraceMs: 2000,
		workerPath: fileURLToPath(
			new URL("./fixtures/guard-managed-delayed-worker.mjs", import.meta.url),
		),
		env: { TEST_CONSUMPTION_DELAY_MS: "800" },
		upstreamBase: `http://127.0.0.1:${upstream.address().port}`,
		logger() {},
	});
	try {
		const address = await guard.listen();
		const response = await fetch(`http://127.0.0.1:${address.port}/held`);
		expect((await guard.recycle.fence(1)).ok).toBe(true);
		expect(guard.state.lifecycle.retiring.dispatched).toBe(1);
		let retired = false;
		const retirement = guard.recycle.retire(1).then((value) => {
			retired = true;
			return value;
		});
		await Bun.sleep(80);
		expect(retired).toBe(false);
		held.end();
		await response.text();
		expect((await retirement).outcome).toBe("natural");
	} finally {
		held?.end();
		await guard.shutdown("test");
		await new Promise((resolve) => upstream.close(resolve));
	}
}, 15000);

test("terminal shutdown finishes pre-admitted active queue before workers exit", async () => {
	const held = [];
	const upstream = http.createServer((req, res) => {
		held.push(res);
		res.writeHead(200);
		res.write("held");
	});
	await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
	const guard = createManagedGuard({
		listenPort: 0,
		maxActive: 1,
		shutdownGraceMs: 2000,
		upstreamBase: `http://127.0.0.1:${upstream.address().port}`,
		logger() {},
	});
	try {
		const address = await guard.listen();
		const base = `http://127.0.0.1:${address.port}`;
		const a = await fetch(`${base}/v1/messages`, { method: "POST", body: "a" });
		const pending = fetch(`${base}/v1/messages`, { method: "POST", body: "b" });
		await until(() => guard.state.contextCount === 2);
		const shutdown = guard.shutdown("test");
		held[0].end();
		await a.text();
		const b = await pending;
		expect(held.length).toBe(2);
		held[1].end();
		await b.text();
		expect((await shutdown).outcome).toBe("natural");
		expect(guard.state.workers).toEqual([]);
	} finally {
		for (const response of held) response.end();
		await guard.shutdown("test");
		await new Promise((resolve) => upstream.close(resolve));
	}
}, 15000);

test("body reservation and body wait remain global through selection and final delivery", async () => {
	const held = [];
	const upstream = http.createServer((req, res) => {
		req.resume();
		req.on("end", () => {
			held.push(res);
			res.writeHead(200);
			res.write("held");
		});
	});
	await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
	const guard = createManagedGuard({
		listenPort: 0,
		maxActive: 2,
		maxBodyReaders: 1,
		shutdownGraceMs: 300,
		upstreamBase: `http://127.0.0.1:${upstream.address().port}`,
		logger() {},
	});
	try {
		const address = await guard.listen();
		const base = `http://127.0.0.1:${address.port}`;
		const a = await fetch(`${base}/v1/messages`, {
			method: "POST",
			body: "first",
		});
		expect(guard.state.bodyReaders).toEqual({ active: 1, reservedBytes: 10 });
		const b = await guard.prepareWorker();
		guard.selectWorker(b.id);
		const pending = fetch(`${base}/v1/messages`, {
			method: "POST",
			body: "second",
		});
		await Bun.sleep(80);
		expect(held.length).toBe(1);
		expect(guard.state.bodyReaders).toEqual({ active: 1, reservedBytes: 10 });
		const health = await (await fetch(`${base}/_guard/health`)).json();
		expect(health.bodyReaders.current).toBe(1);
		expect(health.bodyReaders.queued).toBe(1);
		expect(health.bodyReaders.reservedBytes).toBe(10);
		expect(health.bodyReaders.current).toBeLessThanOrEqual(
			health.maxBodyReaders,
		);
		expect(JSON.stringify(health)).not.toContain(b.identity.binding.secret);
		held[0].end();
		await a.text();
		const response = await pending;
		expect(held.length).toBe(2);
		expect(guard.state.bodyReaders).toEqual({ active: 1, reservedBytes: 12 });
		held[1].end();
		await response.text();
		await until(() => guard.state.bodyReaders.active === 0);
		expect(guard.state.bodyReaders.reservedBytes).toBe(0);
	} finally {
		for (const response of held) response.end();
		await guard.shutdown("test");
		await new Promise((resolve) => upstream.close(resolve));
	}
}, 15000);

test("unresponsive worker is positively reaped before fence ACK and selected artifact restarts", async () => {
	const guard = createManagedGuard({
		listenPort: 0,
		ipcTimeoutMs: 150,
		shutdownGraceMs: 200,
		logger() {},
	});
	let pid;
	try {
		await guard.listen();
		pid = guard.state.workers[0].pid;
		process.kill(pid, "SIGSTOP");
		expect((await guard.recycle.fence(1)).ok).toBe(true);
		expect(guard.state.workers.some((worker) => worker.pid === pid)).toBe(
			false,
		);
		await until(() =>
			guard.state.workers.some(
				(worker) => worker.id === guard.state.selected && worker.pid !== pid,
			),
		);
		expect(guard.state.lifecycle.state).toBe("fenced");
	} finally {
		if (pid) {
			try {
				process.kill(pid, "SIGCONT");
			} catch {}
		}
		await guard.shutdown("test");
	}
}, 15000);

test("managed first and second partial headers expire absolutely while healthy response stays open", async () => {
	const upstream = http.createServer((req, res) => res.end("ok"));
	await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
	const guard = createManagedGuard({
		listenPort: 0,
		headersTimeoutMs: 400,
		shutdownGraceMs: 200,
		upstreamBase: `http://127.0.0.1:${upstream.address().port}`,
		logger() {},
	});
	const clients = [];
	try {
		const address = await guard.listen();
		for (const second of [false, true]) {
			const socket = net.connect({ host: "127.0.0.1", port: address.port });
			clients.push(socket);
			socket.on("error", () => {});
			if (second) {
				const data = new Promise((resolve) => socket.once("data", resolve));
				socket.write("GET /ok HTTP/1.1\r\nHost: example\r\n\r\n");
				await data;
			}
			const start = Date.now();
			const closed = new Promise((resolve) => socket.once("close", resolve));
			socket.resume();
			socket.write("GET /ok HTTP/1.1\r\nX-Trickle: ");
			const trickle = setInterval(() => socket.write("a"), 30);
			try {
				await Promise.race([
					closed,
					Bun.sleep(1500).then(() => {
						throw new Error("absolute headers did not expire");
					}),
				]);
				expect(Date.now() - start).toBeLessThan(1400);
			} finally {
				clearInterval(trickle);
				socket.destroy();
			}
		}
	} finally {
		for (const socket of clients) socket.destroy();
		await guard.shutdown("test");
		await new Promise((resolve) => upstream.close(resolve));
	}
}, 15000);

test("accepted pipeline finishes in incumbent order after selection; idle keepalive retires", async () => {
	let held;
	const upstream = http.createServer((req, res) => {
		if (req.url === "/held") {
			held = res;
			res.writeHead(200, { "content-length": "4" });
			res.write("ol");
		} else res.end("second");
	});
	await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
	const guard = createManagedGuard({
		listenPort: 0,
		shutdownGraceMs: 500,
		upstreamBase: `http://127.0.0.1:${upstream.address().port}`,
		logger() {},
	});
	let socket;
	try {
		const address = await guard.listen();
		socket = net.connect({ host: "127.0.0.1", port: address.port });
		let output = "";
		socket.on("data", (chunk) => (output += chunk));
		socket.on("error", () => {});
		const closed = new Promise((resolve) => socket.once("close", resolve));
		socket.write(
			"GET /held HTTP/1.1\r\nHost: example\r\n\r\nGET /second HTTP/1.1\r\nHost: example\r\n\r\n",
		);
		await until(() => guard.state.contextCount === 2);
		const b = await guard.prepareWorker();
		expect(guard.selectWorker(b.id).ok).toBe(true);
		held.end("d!");
		await closed;
		expect(output).toContain("old!");
		expect(output).toContain("second");
		expect(output.indexOf("old!")).toBeLessThan(output.indexOf("second"));
	} finally {
		socket?.destroy();
		held?.end();
		await guard.shutdown("test");
		await new Promise((resolve) => upstream.close(resolve));
	}
}, 15000);

test("ordinary drain permits dashboard read while inference and write wait for replacement", async () => {
	let held;
	const arrivals = [];
	const upstream = http.createServer((req, res) => {
		arrivals.push(`${req.method} ${req.url}`);
		if (req.url === "/held") {
			held = res;
			res.writeHead(200);
			res.write("held");
		} else res.end("ok");
	});
	await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
	const guard = createManagedGuard({
		listenPort: 0,
		shutdownGraceMs: 2000,
		upstreamBase: `http://127.0.0.1:${upstream.address().port}`,
		verifyReplacement: async () => ({ pid: 123, startTime: "1" }),
		logger() {},
	});
	try {
		const address = await guard.listen();
		const base = `http://127.0.0.1:${address.port}`;
		const old = await fetch(`${base}/held`);
		const drain = guard.recycle.begin(1);
		const fresh = (path) =>
			new Promise((resolve, reject) => {
				const request = http.request(
					`${base}${path}`,
					{ method: "POST", agent: false },
					(response) => {
						response.resume();
						response.on("end", () => resolve(response.statusCode));
					},
				);
				request.on("error", reject);
				request.end();
			});
		const inference = fresh("/v1/messages"),
			write = fresh("/api/settings");
		expect(
			await (
				await fetch(`${base}/api/settings`, {
					headers: { connection: "close" },
				})
			).text(),
		).toBe("ok");
		await Bun.sleep(80);
		expect(arrivals).toEqual(["GET /held", "GET /api/settings"]);
		held.end();
		await old.text();
		await drain;
		expect(
			(
				await guard.recycle.attach({
					generation: 2,
					correlationSecret: Buffer.alloc(32, 4).toString("base64url"),
				})
			).ok,
		).toBe(true);
		expect(await inference).toBe(200);
		expect(await write).toBe(200);
	} finally {
		held?.end();
		await guard.shutdown("test");
		await new Promise((resolve) => upstream.close(resolve));
	}
}, 15000);

test("authenticated control belongs to owner and candidate selection is internal only", async () => {
	const dir = await mkdtemp(join(tmpdir(), "managed-control-"));
	const secret = Buffer.alloc(32, 6).toString("base64url");
	const control = join(dir, "control.sock");
	const guard = createManagedGuard({
		listenPort: 0,
		controlSocketPath: control,
		controlSecret: secret,
		shutdownGraceMs: 200,
		logger() {},
	});
	const command = (value) =>
		new Promise((resolve, reject) => {
			const socket = net.connect(control);
			let output = "";
			socket.on("connect", () => socket.write(`${JSON.stringify(value)}\n`));
			socket.on("data", (chunk) => (output += chunk));
			socket.on("end", () => {
				try {
					resolve(JSON.parse(output));
				} catch (error) {
					reject(error);
				}
			});
			socket.on("error", reject);
		});
	try {
		await guard.listen();
		expect(
			(await command({ command: "worker-prepare", secret: "wrong" })).reason,
		).toBe("unauthorized");
		const prepared = await command({ command: "worker-prepare", secret });
		expect(prepared.ok).toBe(true);
		expect(
			(await command({ command: "begin", generation: 1, secret })).reason,
		).toBe("worker_prepare_in_progress");
		expect(
			(await command({ command: "worker-select", id: prepared.id, secret })).ok,
		).toBe(true);
		expect(guard.state.selected).toBe(prepared.id);
	} finally {
		await guard.shutdown("test");
		await rm(dir, { recursive: true, force: true });
	}
}, 15000);

test("recovery sleeper retains original backend and cannot retry replacement", async () => {
	let arrivals = 0;
	const upstream = http.createServer((req, res) => {
		arrivals++;
		res.writeHead(503, {
			"content-type": "application/json",
			"retry-after": "1",
			"x-hov-router-pool-status": "exhausted",
		});
		res.end(
			'{"type":"error","error":{"type":"service_unavailable","code":"model_pool_exhausted"}}',
		);
	});
	await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
	const guard = createManagedGuard({
		listenPort: 0,
		shutdownGraceMs: 2000,
		totalDeadlineMs: 4000,
		retryAttemptHeadroomMs: 100,
		maxRecoverySleepMs: 1500,
		jitterMs: 0,
		upstreamBase: `http://127.0.0.1:${upstream.address().port}`,
		verifyReplacement: async () => ({ pid: 123, startTime: "1" }),
		logger() {},
	});
	try {
		const address = await guard.listen();
		const response = fetch(`http://127.0.0.1:${address.port}/v1/messages`, {
			method: "POST",
			body: "{}",
		});
		await until(
			() =>
				arrivals === 1 &&
				guard.state.active === 0 &&
				guard.state.lifecycle.dispatched === 1,
		);
		await Bun.sleep(50);
		const recoveryHealth = await (
			await fetch(`http://127.0.0.1:${address.port}/_guard/health`)
		).json();
		expect(recoveryHealth.recoveryWaits.current).toBe(1);
		expect(recoveryHealth.counters.recoveryByScope.legacy).toBe(1);
		expect((await guard.recycle.fence(1)).ok).toBe(true);
		expect(
			(
				await guard.recycle.attach({
					generation: 2,
					correlationSecret: Buffer.alloc(32, 3).toString("base64url"),
				})
			).ok,
		).toBe(true);
		expect((await response).status).toBe(503);
		expect(arrivals).toBe(1);
		expect((await guard.recycle.retire(1)).outcome).toBe("natural");
	} finally {
		await guard.shutdown("test");
		await new Promise((resolve) => upstream.close(resolve));
	}
}, 15000);

test("delayed physical consumption report cannot make ordinary drain report zero", async () => {
	let held;
	let arrivals = 0;
	const upstream = http.createServer((req, res) => {
		arrivals++;
		held = res;
		res.writeHead(200);
		res.write("physical");
	});
	await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
	const guard = createManagedGuard({
		listenPort: 0,
		shutdownGraceMs: 2000,
		workerPath: fileURLToPath(
			new URL("./fixtures/guard-managed-delayed-worker.mjs", import.meta.url),
		),
		env: { TEST_CONSUMPTION_DELAY_MS: "800" },
		upstreamBase: `http://127.0.0.1:${upstream.address().port}`,
		logger() {},
	});
	try {
		const address = await guard.listen();
		const response = await fetch(`http://127.0.0.1:${address.port}/held`);
		expect(arrivals).toBe(1);
		expect(guard.state.contextCount).toBe(1);
		let drained = false;
		const drain = guard.recycle.begin(1).then((result) => {
			drained = true;
			return result;
		});
		await Bun.sleep(100);
		expect(guard.state.lifecycle.dispatched).toBe(1);
		expect(drained).toBe(false);
		expect(arrivals).toBe(1);
		expect(guard.state.contextCount).toBe(1);
		held.end();
		await response.text();
		expect((await drain).outcome).toBe("natural");
	} finally {
		held?.end();
		await guard.shutdown("test");
		await new Promise((resolve) => upstream.close(resolve));
	}
}, 15000);

test("delayed issued grant crossing fence is invalidated before backend may proceed", async () => {
	let arrivals = 0;
	const upstream = http.createServer((req, res) => {
		arrivals++;
		res.end("unexpected");
	});
	await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
	const guard = createManagedGuard({
		listenPort: 0,
		shutdownGraceMs: 2000,
		workerPath: fileURLToPath(
			new URL("./fixtures/guard-managed-delayed-worker.mjs", import.meta.url),
		),
		env: { TEST_GRANT_DELAY_MS: "300" },
		upstreamBase: `http://127.0.0.1:${upstream.address().port}`,
		logger() {},
	});
	try {
		const address = await guard.listen();
		const response = fetch(`http://127.0.0.1:${address.port}/v1/messages`, {
			method: "POST",
			body: "{}",
		});
		await until(() => guard.state.lifecycle.dispatched === 1);
		expect((await guard.recycle.fence(1)).ok).toBe(true);
		expect(guard.state.lifecycle.dispatched).toBe(0);
		expect((await response).status).toBe(503);
		expect(arrivals).toBe(0);
	} finally {
		await guard.shutdown("test");
		await new Promise((resolve) => upstream.close(resolve));
	}
}, 15000);

test("generation greater than one candidate retains backend signing binding across worker selection", async () => {
	const secret = Buffer.alloc(32, 5).toString("base64url");
	const signatures = [];
	const upstream = http.createServer((req, res) => {
		const value = String(req.headers["x-hov-router-guard-request-id"]);
		const [version, id, ordinal, signature] = value.split(".");
		signatures.push(
			version === "v1" &&
				signature ===
					createHmac("sha256", Buffer.from(secret, "base64url"))
						.update(`hov-router/guard-correlation/v1\n${id}\n${ordinal}`)
						.digest("base64url"),
		);
		res.end("ok");
	});
	await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
	const guard = createManagedGuard({
		listenPort: 0,
		guardCorrelationSecret: secret,
		initialGeneration: 3,
		shutdownGraceMs: 200,
		upstreamBase: `http://127.0.0.1:${upstream.address().port}`,
		logger() {},
	});
	try {
		const address = await guard.listen();
		const b = await guard.prepareWorker();
		expect(b.identity.binding.generation).toBe(3);
		expect(guard.selectWorker(b.id).ok).toBe(true);
		expect(
			await (await fetch(`http://127.0.0.1:${address.port}/fresh`)).text(),
		).toBe("ok");
		expect(guard.state.lifecycle.generation).toBe(3);
		expect(signatures).toEqual([true]);
	} finally {
		await guard.shutdown("test");
		await new Promise((resolve) => upstream.close(resolve));
	}
}, 15000);

test("fence ACKs both real workers before attach and retires only old contexts", async () => {
	let held;
	const arrivals = [];
	const upstream = http.createServer((req, res) => {
		arrivals.push(req.url);
		if (req.url === "/held") {
			held = res;
			res.writeHead(200);
			res.write("old");
		} else res.end("new");
	});
	await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
	const guard = createManagedGuard({
		listenPort: 0,
		shutdownGraceMs: 2000,
		upstreamBase: `http://127.0.0.1:${upstream.address().port}`,
		verifyReplacement: async () => ({ pid: 123, startTime: "1" }),
		logger() {},
	});
	try {
		const address = await guard.listen();
		const base = `http://127.0.0.1:${address.port}`;
		const old = await fetch(`${base}/held`);
		const a = guard.state.selected;
		const b = await guard.prepareWorker();
		guard.selectWorker(b.id);
		expect((await guard.recycle.fence(1)).ok).toBe(true);
		expect(guard.state.lifecycle.retiring.dispatched).toBe(1);
		const fresh = new Promise((resolve, reject) => {
			const request = http.request(
				`${base}/v1/messages`,
				{ method: "POST", agent: false, headers: { "content-length": "2" } },
				(response) => {
					let body = "";
					response.on("data", (chunk) => (body += chunk));
					response.on("end", () => resolve(body));
				},
			);
			request.on("error", reject);
			request.end("{}");
		});
		await Bun.sleep(100);
		expect(arrivals).toEqual(["/held"]);
		expect(
			(
				await guard.recycle.attach({
					generation: 2,
					correlationSecret: Buffer.alloc(32, 9).toString("base64url"),
				})
			).ok,
		).toBe(true);
		expect(await fresh).toBe("new");
		expect(held.writableEnded).toBe(false);
		const retired = guard.recycle.retire(1);
		held.end();
		await old.text();
		expect((await retired).outcome).toBe("natural");
		expect((await guard.releaseRetiring(a)).ok).toBe(true);
		await until(() => guard.state.workers.length === 1);
		expect((await guard.prepareWorker()).identity.binding.generation).toBe(2);
	} finally {
		held?.end();
		await guard.shutdown("test");
		await new Promise((resolve) => upstream.close(resolve));
	}
}, 15000);

test("shared active cap survives selection and selected death restarts only worker", async () => {
	const held = [];
	const upstream = http.createServer((req, res) => {
		if (req.url === "/v1/messages") {
			held.push(res);
			res.writeHead(200);
			res.write("held");
		} else res.end("backend");
	});
	await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
	const guard = createManagedGuard({
		listenPort: 0,
		maxActive: 1,
		shutdownGraceMs: 200,
		upstreamBase: `http://127.0.0.1:${upstream.address().port}`,
		logger() {},
	});
	try {
		const address = await guard.listen();
		const base = `http://127.0.0.1:${address.port}`;
		const a = await fetch(`${base}/v1/messages`, { method: "POST", body: "a" });
		const candidate = await guard.prepareWorker();
		expect(candidate.ok).toBe(true);
		expect(guard.selectWorker(candidate.id).ok).toBe(true);
		const pending = fetch(`${base}/v1/messages`, { method: "POST", body: "b" });
		await Bun.sleep(100);
		expect(held.length).toBe(1);
		expect(guard.state.active).toBe(1);
		held[0].end();
		await a.text();
		const b = await pending;
		expect(held.length).toBe(2);
		expect(guard.state.active).toBe(1);
		held[1].end();
		await b.text();
		await until(() => guard.state.active === 0);
		const oldPid = guard.state.workers.find(
			(worker) => worker.id === guard.state.selected,
		).pid;
		process.kill(oldPid, "SIGKILL");
		await until(() =>
			guard.state.workers.some(
				(worker) => worker.id === guard.state.selected && worker.pid !== oldPid,
			),
		);
		expect(await (await fetch(`${base}/fresh`)).text()).toBe("backend");
		expect(guard.state.lifecycle.generation).toBe(1);
	} finally {
		for (const res of held) res.end();
		await guard.shutdown("test");
		await new Promise((resolve) => upstream.close(resolve));
	}
}, 15000);

test("failed candidate readiness leaves incumbent selected; retained rollback blocks third worker", async () => {
	const guard = createManagedGuard({
		listenPort: 0,
		ipcTimeoutMs: 200,
		shutdownGraceMs: 100,
		logger() {},
	});
	try {
		const address = await guard.listen();
		const original = guard.state.selected;
		expect(
			(await guard.prepareWorker({ path: "/does-not-exist/worker.mjs" })).ok,
		).toBe(false);
		expect(guard.state.selected).toBe(original);
		const b = await guard.prepareWorker();
		expect(guard.selectWorker(b.id).ok).toBe(true);
		expect((await guard.prepareWorker()).ok).toBe(false);
		expect((await guard.rollbackWorker(original)).ok).toBe(true);
		expect(guard.state.selected).toBe(original);
		expect((await guard.releaseRetiring(b.id)).ok).toBe(true);
		const health = await (
			await fetch(`http://127.0.0.1:${address.port}/_guard/health`)
		).json();
		expect(health.managedWorkers.selected.id).toBe(original);
		await until(() => guard.state.workers.length === 1);
		expect((await guard.prepareWorker()).ok).toBe(true);
	} finally {
		await guard.shutdown("test");
	}
}, 15000);

test("private UDS and immediate upload bytes use actual handlers and preserve public trust", async () => {
	const dir = await mkdtemp(join(tmpdir(), "managed-test-"));
	const upstream = http.createServer((req, res) => {
		const chunks = [];
		req.on("data", (chunk) => chunks.push(chunk));
		req.on("end", () =>
			res.end(
				JSON.stringify({
					body: Buffer.concat(chunks).toString(),
					proof: Boolean(req.headers["x-hov-router-tailscale-dashboard"]),
				}),
			),
		);
	});
	await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
	const socketPath = join(dir, "private.sock");
	const guard = createManagedGuard({
		listenPort: 0,
		shutdownGraceMs: 200,
		upstreamBase: `http://127.0.0.1:${upstream.address().port}`,
		env: {
			HOV_ROUTER_TAILSCALE_SOCKET: socketPath,
			HOV_ROUTER_TAILSCALE_ORIGIN: "https://example.test",
			HOV_ROUTER_TAILSCALE_USERS: "operator@example.test",
		},
		logger() {},
	});
	const request = async (address, dashboard = false) => {
		const socket = net.connect(address);
		let output = "";
		socket.on("data", (chunk) => (output += chunk));
		// Write immediately, before connect/IPC acknowledgement.
		socket.write(
			dashboard
				? "GET /api/settings HTTP/1.1\r\nHost: example.test\r\nConnection: close\r\nTailscale-User-Login: operator@example.test\r\nx-hov-router-tailscale-dashboard: forged\r\n\r\n"
				: "POST /echo HTTP/1.1\r\nHost: example.test\r\nConnection: close\r\nContent-Length: 5\r\n\r\nhello",
		);
		await new Promise((resolve, reject) => {
			socket.once("close", resolve);
			socket.once("error", reject);
		});
		return output;
	};
	try {
		const address = await guard.listen();
		expect(await request({ port: address.port, host: "127.0.0.1" })).toContain(
			'"body":"hello"',
		);
		expect(await request({ path: socketPath })).toContain('"body":"hello"');
		expect(await request({ path: socketPath }, true)).toContain('"proof":true');
		expect(
			await request({ port: address.port, host: "127.0.0.1" }, true),
		).toContain('"proof":false');
		const b = await guard.prepareWorker();
		expect(guard.selectWorker(b.id).ok).toBe(true);
		expect(await request({ path: socketPath })).toContain('"body":"hello"');
		expect(await request({ path: socketPath }, true)).toContain('"proof":true');
	} finally {
		await guard.shutdown("test");
		await new Promise((resolve) => upstream.close(resolve));
		await rm(dir, { recursive: true, force: true });
	}
}, 15000);

test("pending physical dispatch holds ordinary drain; backend replacement works with retiring worker", async () => {
	let held;
	const upstream = http.createServer((req, res) => {
		if (req.url === "/held") {
			held = res;
			res.writeHead(200);
			res.write("old");
		} else res.end("fresh");
	});
	await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
	const guard = createManagedGuard({
		listenPort: 0,
		shutdownGraceMs: 2000,
		upstreamBase: `http://127.0.0.1:${upstream.address().port}`,
		verifyReplacement: async () => ({ pid: 123, startTime: "1" }),
		logger() {},
	});
	try {
		const address = await guard.listen();
		const old = await fetch(`http://127.0.0.1:${address.port}/held`);
		const b = await guard.prepareWorker();
		guard.selectWorker(b.id);
		let drained = false;
		const drain = guard.recycle.begin(1).then((value) => {
			drained = true;
			return value;
		});
		await Bun.sleep(100);
		expect(drained).toBe(false);
		held.end();
		await old.text();
		expect((await drain).outcome).toBe("natural");
		expect(
			(
				await guard.recycle.attach({
					generation: 2,
					candidateNonce: "2".repeat(32),
					correlationSecret: Buffer.alloc(32, 8).toString("base64url"),
				})
			).ok,
		).toBe(true);
		const c = await guard.prepareWorker();
		expect(c.ok).toBe(false); // A retained for rollback still prevents third generation.
		expect(
			await (
				await fetch(`http://127.0.0.1:${address.port}/fresh`, {
					headers: { connection: "close" },
				})
			).text(),
		).toBe("fresh");
		expect(guard.state.lifecycle.generation).toBe(2);
	} finally {
		held?.end();
		await guard.shutdown("test");
		await new Promise((resolve) => upstream.close(resolve));
	}
}, 15000);

for (const managed of [true, false]) {
	test(`${managed ? "managed" : "standalone"} guard follows GUARD_MAX_ACTIVE_FILE while requests are open`, async () => {
		const dir = await mkdtemp(join(tmpdir(), "hov-max-active-"));
		const file = join(dir, "max-active");
		const held = [];
		const events = [];
		const named = (event) => events.filter((entry) => entry.event === event);
		const upstream = http.createServer((_req, res) => {
			held.push(res);
			res.writeHead(200);
			res.write("held");
		});
		await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
		// A file already there when the guard starts sets its first limit.
		writeFileSync(file, "2");
		const guard = (managed ? createManagedGuard : createGuard)({
			env: { GUARD_MAX_ACTIVE: "1", GUARD_MAX_ACTIVE_FILE: file },
			maxActiveFileIntervalMs: 20,
			listenPort: 0,
			shutdownGraceMs: 300,
			upstreamBase: `http://127.0.0.1:${upstream.address().port}`,
			logger: (line) => events.push(JSON.parse(line)),
		});
		const responses = [];
		try {
			const address = await guard.listen();
			const base = `http://127.0.0.1:${address.port}`;
			const post = (count) => {
				for (let i = 0; i < count; i++)
					responses.push(
						fetch(`${base}/v1/messages`, { method: "POST", body: "x" }),
					);
			};
			const health = async () =>
				(await fetch(`${base}/_guard/health`)).json();
			const limitIs = async (expected) => {
				const deadline = Date.now() + 5000;
				while ((await health()).maxActive !== expected) {
					if (Date.now() > deadline)
						throw new Error(`limit never became ${expected}`);
					await Bun.sleep(20);
				}
			};
			await limitIs(2);
			post(12);
			await until(() => held.length === 2);
			await Bun.sleep(100);
			expect(held.length).toBe(2);

			// Twelve is past the eight body readers a limit of 1 starts with.
			writeFileSync(file, "12\n");
			await until(() => held.length === 12);
			const raised = await health();
			expect(raised).toMatchObject({
				maxActive: 12,
				active: 12,
				maxBodyReaders: 24,
				bodyReaders: { configured: 24 },
				maxRecoveryWaits: 12,
				recoveryWaits: { configured: 12 },
				runtime: { limits: { maxActive: 1, maxBodyReaders: 8 } },
			});

			for (const bad of ["", "0", "257", "2.5", "many"]) {
				writeFileSync(file, bad);
				await Bun.sleep(60);
				expect((await health()).maxActive).toBe(12);
			}
			// The same refusal is logged once, not every time the file is read.
			expect(named("guard_max_active_rejected")).toHaveLength(1);
			await rm(file);
			await limitIs(1);
			await mkdir(file);
			await until(() => named("guard_max_active_rejected").length === 2);
			await rm(file, { recursive: true });

			// Eleven of the twelve finish: the limit of 1 still admits nothing new.
			post(1);
			for (const response of held.slice(0, 11)) response.end();
			await Bun.sleep(100);
			expect(held.length).toBe(12);
			held[11].end();
			await until(() => held.length === 13);
			expect(
				named("guard_max_active_changed").map(({ from, maxActive }) => [
					from,
					maxActive,
				]),
			).toEqual([
				[1, 2],
				[2, 12],
				[12, 1],
			]);
		} finally {
			for (const response of held) response.end();
			await Promise.all(responses.map(async (r) => (await r).text()));
			await guard.shutdown("test");
			const changes = named("guard_max_active_changed").length;
			writeFileSync(file, "3");
			await Bun.sleep(80);
			expect(named("guard_max_active_changed")).toHaveLength(changes);
			await new Promise((resolve) => upstream.close(resolve));
			await rm(dir, { recursive: true, force: true });
		}
	}, 20000);
}

// A dashboard's live feed never ends by itself. Left open, one held a stopping
// guard for its whole grace with the port closed (#1101).
for (const managed of [true, false]) {
	test(`${managed ? "managed" : "standalone"} shutdown ends dashboard streams and still finishes a model stream`, async () => {
		let model;
		const upstream = http.createServer((req, res) => {
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write("event: connected\n\n");
			if (req.url === "/v1/messages") model = res;
		});
		await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
		const guard = (managed ? createManagedGuard : createGuard)({
			listenPort: 0,
			shutdownGraceMs: 5000,
			upstreamBase: `http://127.0.0.1:${upstream.address().port}`,
			logger() {},
		});
		try {
			const base = `http://127.0.0.1:${(await guard.listen()).port}`;
			const open = async (path) => {
				const reader = (await fetch(base + path)).body.getReader();
				await reader.read();
				return reader;
			};
			const drain = async (reader) => {
				let text = "";
				try {
					for (let next; !(next = await reader.read()).done; )
						text += new TextDecoder().decode(next.value);
				} catch {
					return "cut";
				}
				return text;
			};
			const feeds = await Promise.all(
				[
					"/api/requests/stream",
					"/api/alerts/stream",
					"/api/logs/stream?level=info",
				].map(open),
			);
			const answer = await open("/v1/messages");
			let stopped = false;
			const stopping = guard.shutdown("test").then((result) => {
				stopped = true;
				return result;
			});
			// Every feed is gone while the model stream still holds the drain.
			await Promise.all(feeds.map(drain));
			expect(stopped).toBe(false);
			model.end("event: message_stop\ndata: {}\n\n");
			expect(await drain(answer)).toContain("message_stop");
			expect((await stopping).outcome).toBe("natural");
		} finally {
			model?.end();
			await guard.shutdown("test");
			upstream.closeAllConnections();
			await new Promise((resolve) => upstream.close(resolve));
		}
	}, 15000);
}

test("a backend swap and a worker swap end dashboard streams, so the old side retires at once", async () => {
	const upstream = http.createServer((_req, res) => {
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.write("event: connected\n\n");
	});
	await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
	const guard = createManagedGuard({
		listenPort: 0,
		shutdownGraceMs: 5000,
		upstreamBase: `http://127.0.0.1:${upstream.address().port}`,
		verifyReplacement: async () => ({ pid: process.pid, startTime: "fixture" }),
		logger() {},
	});
	try {
		const url = `http://127.0.0.1:${(await guard.listen()).port}/api/requests/stream`;
		const open = async () => {
			const reader = (await fetch(url)).body.getReader();
			await reader.read();
			return reader;
		};
		const ended = async (reader) => {
			try {
				while (!(await reader.read()).done) {}
			} catch {}
			return true;
		};
		const first = await open();
		expect((await guard.recycle.fence(1)).ok).toBe(true);
		expect(await ended(first)).toBe(true);
		// A browser reconnecting during the swap waits for the new backend.
		const reconnected = open();
		expect(
			(
				await guard.recycle.attach({
					generation: 2,
					correlationSecret: Buffer.alloc(32, 12).toString("base64url"),
				})
			).ok,
		).toBe(true);
		expect((await guard.recycle.retire(1)).outcome).toBe("natural");
		const second = await reconnected;

		const [before] = guard.state.workers;
		const next = await guard.prepareWorker();
		expect(guard.selectWorker(next.id).ok).toBe(true);
		expect((await guard.releaseRetiring(before.id)).ok).toBe(true);
		expect(await ended(second)).toBe(true);
		const deadline = Date.now() + 3000;
		while (guard.state.workers.length > 1 && Date.now() < deadline)
			await new Promise((resolve) => setTimeout(resolve, 20));
		expect(guard.state.workers.map((worker) => worker.id)).toEqual([next.id]);
	} finally {
		await guard.shutdown("test");
		upstream.closeAllConnections();
		await new Promise((resolve) => upstream.close(resolve));
	}
}, 15000);
