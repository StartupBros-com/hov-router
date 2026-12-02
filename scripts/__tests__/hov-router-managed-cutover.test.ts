import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import http from "node:http";
import { spawn, fork } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	chmodSync,
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	WORKER_MODULES,
	workerArtifact,
	commitWorkerTransaction,
} from "../hov-router-deployment-transaction.mjs";
import {
	startRunner,
	stopRunnerChecked,
	repoRoot,
	transactionModule,
} from "./runner-transaction-fixture";
import { resolveNodeExecutable } from "./node-runtime";
import { evaluate } from "./fixtures/guard-worker-handoff/evaluate.mjs";

test("durable managed cutover preserves public and private responses beyond 60 seconds", async () => {
	const root = mkdtempSync(join(tmpdir(), "hov-u5-"));
	const layout = {
		scratch: join(root, "scratch"),
		state: join(root, "state"),
		tmp: join(root, "tmp"),
	};
	for (const path of Object.values(layout)) mkdirSync(path);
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
	const privatePath = join(root, "private.sock");
	const events: any[] = [];
	const streams: any[] = [];
	let prober;
	let probeExit;
	let runner;
	let failure;
	const request = (address: any, path: string, stream = false) =>
		new Promise<any>((resolve, reject) => {
			const record: any = { path, at: Date.now(), accepted: false };
			events.push(record);
			const req = http.get({ ...address, path, agent: false }, (res) => {
				record.status = res.statusCode;
				record.firstResponse = Date.now();
				let body = "";
				res.on("data", (chunk) => {
					body += chunk;
					record.lastData = Date.now();
					if (stream && !record.open) {
						record.open = true;
						resolve(record);
					}
				});
				res.on("end", () => {
					record.end = Date.now();
					record.body = body;
					record.completed = true;
					if (!stream) resolve(record);
				});
				res.on("error", (error) => {
					record.cut = Date.now();
					record.error = String(error);
					reject(error);
				});
			});
			req.on("socket", (socket) =>
				socket.once("connect", () => {
					record.accepted = true;
					record.accept = Date.now();
				}),
			);
			req.on("error", (error) => {
				record.error = String(error);
				record.refused = Date.now();
				reject(error);
			});
			req.setTimeout(70000, () =>
				req.destroy(new Error("test request watchdog")),
			);
		});
	try {
		runner = await startRunner(layout, {
			FIXTURE_COMPILED_BACKEND: "1",
			FIXTURE_QUIESCE_BACKEND: "1",
			FIXTURE_LONG_STREAM: "1",
			HOV_ROUTER_GUARD_MANAGED_WORKERS: "1",
			GUARD_SCRIPT: join(bundle, "hov-router-guard.mjs"),
			HOV_ROUTER_WORKER_SOURCE_SHA: "a".repeat(40),
			HOV_ROUTER_TAILSCALE_SOCKET: privatePath,
			HOV_ROUTER_TAILSCALE_ORIGIN: "https://example.test",
			HOV_ROUTER_TAILSCALE_USERS: "operator@example.test",
			GUARD_TOTAL_DEADLINE_MS: "600000",
			GUARD_SHUTDOWN_GRACE_MS: "600000",
		});
		await runner.waitForOutput("hov-router stack ready");
		const publicAddress = { host: "127.0.0.1", port: runner.guardPort };
		const privateAddress = { socketPath: privatePath };
		const health = async () =>
			(
				await fetch(`http://127.0.0.1:${runner.guardPort}/_guard/health`)
			).json();
		const before = await health();
		streams.push(
			await request(publicAddress, "/held/public", true),
			await request(privateAddress, "/held/private", true),
		);
		const runnerIdentity = {
			pid: runner.child.pid,
			startTime: readFileSync(`/proc/${runner.child.pid}/stat`, "utf8")
				.split(") ")[1]
				.split(" ")[19],
		};
		// Denominator: every independent fresh attempt from this point through B confirmation;
		// both streams above are the complete set active at promotion. Spare capacity uses defaults.
		process.stdout.write(
			"U5 denominator: all fresh attempts before promotion through confirmed B; 2 active streams; default spare capacity\n",
		);
		prober = fork(
			join(import.meta.dir, "fixtures/guard-worker-handoff/probes.mjs"),
			[JSON.stringify({ public: publicAddress, private: privateAddress })],
			{
				execPath: resolveNodeExecutable(),
				stdio: ["ignore", "inherit", "inherit", "ipc"],
			},
		);
		probeExit = new Promise((resolve) => prober.once("exit", resolve));
		await new Promise((resolve) => prober.once("message", resolve));
		await Bun.sleep(400);
		const runtime = JSON.parse(
			readFileSync(join(runner.handoff, "runtime.json"), "utf8"),
		);
		const owner = runtime.managedWorkers.owner;
		const artifact = workerArtifact(
			join(bundle, "hov-router-guard-worker.mjs"),
			"b".repeat(40),
		);
		const pin = join(layout.state, "pin"),
			candidatePin = `Environment=HOV_ROUTER_WORKER_PATH=${artifact.path}\nEnvironment=HOV_ROUTER_WORKER_SOURCE_SHA=${artifact.sourceSha}\n`;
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
		const command = async (value: any) => {
			const path = join(root, `${randomUUID()}.json`);
			writeFileSync(path, JSON.stringify(value));
			const child = spawn(
				resolveNodeExecutable(),
				[transactionModule, "client", runner.handoff, path],
				{ stdio: ["ignore", "pipe", "pipe"] },
			);
			let out = "",
				err = "";
			child.stdout.on("data", (c) => (out += c));
			child.stderr.on("data", (c) => (err += c));
			const code = await new Promise((resolve, reject) => {
				child.once("error", reject);
				child.once("exit", resolve);
			});
			expect({ code, err }).toEqual({ code: 0, err: "" });
			return JSON.parse(out);
		};
		const prepared = await command({ command: "worker-prepare", manifest });
		expect(prepared.ok).toBe(true);
		writeFileSync(pin, candidatePin);
		commitWorkerTransaction(runner.handoff, manifest.transactionId);
		const promotion = Date.now();
		expect(
			(await command({ command: "worker-select", id: prepared.id })).ok,
		).toBe(true);
		expect(
			(await command({ command: "worker-verify", id: prepared.id })).ok,
		).toBe(true);
		expect(
			(
				await command({
					command: "worker-release",
					id: before.managedWorkers.selected.id,
				})
			).ok,
		).toBe(true);
		const b = await health();
		expect(b.managedWorkers.selected.sourceId).toBe("b".repeat(40));
		const freshByListener = await Promise.all(
			Object.entries({ public: publicAddress, private: privateAddress }).map(
				async ([listener, address]) => {
					const fresh = await request(address, `/confirmed-B/${listener}`);
					fresh.listener = listener;
					expect(JSON.parse(fresh.body).pid).toBe(runtime.oldPid);
					return fresh;
				},
			),
		);
		const probeResults = new Promise<any>((resolve) =>
			prober.once("message", resolve),
		);
		prober.send("stop");
		events.push(...(await probeResults).events);
		expect(await probeExit).toBe(0);
		expect(streams.every((s) => !s.end && !s.cut)).toBe(true);
		const deadline = Date.now() + 65000;
		while (streams.some((s) => !s.end && !s.cut)) {
			if (Date.now() > deadline) throw new Error("long streams did not finish");
			await Bun.sleep(100);
		}
		const trace = events.filter(
			(e) => e.path.startsWith("/probe/") || e.path.startsWith("/confirmed-B/"),
		);
		for (const stream of streams) {
			expect(stream.completed).toBe(true);
			expect(stream.cut).toBeUndefined();
			expect(stream.end - stream.firstResponse).toBeGreaterThan(60000);
			for (const fresh of freshByListener)
				evaluate(
					trace
						.filter((e) => e.listener === fresh.listener)
						.sort((a, b) => a.at - b.at),
					{
						bResponse: fresh.firstResponse,
						end: stream.end,
						afterB: stream.lastData,
					},
				);
		}
		const after = await health();
		expect(
			readFileSync(`/proc/${runnerIdentity.pid}/stat`, "utf8")
				.split(") ")[1]
				.split(" ")[19],
		).toBe(runnerIdentity.startTime);
		expect(
			readFileSync(`/proc/${runtime.oldPid}/stat`, "utf8")
				.split(") ")[1]
				.split(" ")[19],
		).toBe(runtime.oldStartTime);
		expect(b.managedWorkers.selected.process).not.toEqual(
			before.managedWorkers.selected.process,
		);
		expect(after.managedWorkers.owner.process).toEqual(
			before.managedWorkers.owner.process,
		);
		expect(after.runtime.process.upstreamPid).toBe(runtime.oldPid);
		const db = new Database(join(runner.capture, "fixture.db"), {
			readonly: true,
		});
		let arrivals;
		try {
			arrivals = db
				.query(
					"SELECT path,count(*) AS n,min(arrived) AS backendArrival FROM calls GROUP BY path",
				)
				.all();
			expect(arrivals.every((r: any) => r.n === 1)).toBe(true);
			for (const event of events)
				expect(arrivals.some((r: any) => r.path === event.path)).toBe(true);
		} finally {
			db.close();
		}
		for (const event of events) delete event.body;
		for (const event of events)
			event.backendArrival = arrivals.find(
				(r: any) => r.path === event.path,
			)?.backendArrival;
		for (const listener of ["public", "private"]) {
			const samples = trace
				.filter((e) => e.listener === listener)
				.sort((a, b) => a.at - b.at);
			expect(
				samples.every((e) => e.completed && e.status === 200 && !e.cut),
			).toBe(true);
			const connects = samples.filter((e) => e.accepted);
			expect(connects[0].accept).toBeLessThan(promotion);
			expect(connects.at(-1).accept).toBeGreaterThanOrEqual(promotion);
			process.stdout.write(
				`${JSON.stringify({ listener, denominator: samples.length, accepted: samples.filter((e) => e.accepted).length, completed: samples.filter((e) => e.completed).length, cuts: samples.filter((e) => e.cut).length, maxConnectGapMs: Math.max(...samples.slice(1).map((e, i) => e.accept - samples[i].accept)), acceptToBackendMs: samples.map((e) => e.backendArrival - e.accept), queueEvidence: "accept-to-backend includes transport and scheduling; queue duration not separately observed", samples })}\n`,
			);
		}
		process.stdout.write(
			`${JSON.stringify({ promotion, denominator: { fresh: trace.length, activeStreams: streams.length }, accepted: trace.filter((e) => e.accepted).length, refused: trace.filter((e) => e.refused).length, rejected: trace.filter((e) => e.status !== 200).length, completed: streams.filter((e) => e.completed).length, cuts: streams.filter((e) => e.cut).length, identities: { runner: runner.child.pid, backend: { pid: runtime.oldPid, startTime: runtime.oldStartTime }, owner: owner.process, A: before.managedWorkers.selected, B: b.managedWorkers.selected }, events, arrivals })}\n`,
		);
	} catch (error) {
		failure = error;
		throw error;
	} finally {
		if (prober && prober.exitCode === null) {
			prober.kill("SIGTERM");
			await probeExit;
		}
		// A failed assertion must not leave a healthy long response delaying cleanup.
		if (runner && failure)
			writeFileSync(join(runner.capture, "release-stream"), "cleanup");
		if (runner)
			try {
				await stopRunnerChecked(runner, layout);
			} catch (cleanup) {
				throw failure
					? new AggregateError([failure, cleanup], "U5 and cleanup failed")
					: cleanup;
			}
		rmSync(root, { recursive: true, force: true });
	}
}, 100000);
