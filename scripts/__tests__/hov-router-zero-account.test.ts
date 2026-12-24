import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createManagedGuard } from "../hov-router-guard-owner.mjs";
import { processExists } from "../hov-router-deployment-transaction.mjs";
import {
	bootIdentity,
	createAcceptedTiming,
	monotonicNowNs,
	signManagedTiming,
	MANAGED_TIMING_HEADER,
} from "../hov-router-managed-timing.mjs";
import { repoRoot } from "./runner-transaction-fixture";

test("actual compiled zero-account Router validates managed timing and serves health behind managed workers", async () => {
	const root = mkdtempSync(join(tmpdir(), "hov-real-router-"));
	for (const name of ["home", "config", "tmp"]) mkdirSync(join(root, name));
	const allocator = net.createServer();
	await new Promise<void>((resolve) =>
		allocator.listen(0, "127.0.0.1", resolve),
	);
	const port = (allocator.address() as net.AddressInfo).port;
	await new Promise<void>((resolve) => allocator.close(() => resolve()));
	expect([8788, 8789]).not.toContain(port);
	const revision = spawnSync("git", ["rev-parse", "HEAD"], {
		cwd: repoRoot,
		encoding: "utf8",
	});
	expect(revision.status).toBe(0);
	const source = revision.stdout.trim();
	const shortRevision = spawnSync("git", ["rev-parse", "--short", "HEAD"], {
		cwd: repoRoot,
		encoding: "utf8",
	}).stdout.trim();
	// Rebuild on every exact-revision run; expected identity comes from git, never health.
	const build = spawnSync("bun", ["run", "build:cli"], {
		cwd: repoRoot,
		encoding: "utf8",
	});
	process.stdout.write(build.stdout);
	process.stderr.write(build.stderr);
	expect(build.status).toBe(0);
	const secret = randomBytes(32),
		nonce = "a".repeat(32),
		candidate = "b".repeat(32);
	const dbPath = join(root, "router.db");
	const env = {
		PATH: process.env.PATH,
		HOME: join(root, "home"),
		XDG_CONFIG_HOME: join(root, "config"),
		TMPDIR: join(root, "tmp"),
		HOV_ROUTER_DB_PATH: dbPath,
		HOV_ROUTER_LOG_DIR: join(root, "logs"),
		HOV_ROUTER_MODELS_CACHE_DIR: join(root, "models"),
		HOV_ROUTER_HOST: "127.0.0.1",
		HOV_ROUTER_MANAGED_TIMING: "1",
		HOV_ROUTER_MANAGED_GENERATION: "3",
		HOV_ROUTER_MANAGED_INGRESS_NONCE: nonce,
		HOV_ROUTER_MANAGED_CANDIDATE_NONCE: candidate,
		HOV_ROUTER_SOURCE_SHA: source,
		HOV_ROUTER_GUARD_CORRELATION_SECRET: secret.toString("base64url"),
	};
	const child = spawn(
		join(repoRoot, "apps/cli/dist/hov-router"),
		["--serve", "--port", String(port)],
		{ cwd: root, env, stdio: ["ignore", "pipe", "pipe"], detached: true },
	);
	let output = "";
	child.stdout.on("data", (c) => (output += c));
	child.stderr.on("data", (c) => (output += c));
	const exited = new Promise((resolve) =>
		child.once("exit", (code, signal) => resolve({ code, signal })),
	);
	const identity = {
		pid: child.pid!,
		startTime: readFileSync(`/proc/${child.pid}/stat`, "utf8")
			.split(") ")[1]
			.split(" ")[19],
	};
	let guard;
	let failure;
	try {
		const deadline = Date.now() + 30000;
		let ready = false;
		while (Date.now() < deadline) {
			if (child.exitCode !== null) throw new Error(output);
			try {
				const socket = net.connect({ host: "127.0.0.1", port });
				ready = await new Promise<boolean>((resolve) => {
					socket.once("connect", () => {
						socket.destroy();
						resolve(true);
					});
					socket.once("error", () => resolve(false));
				});
				if (ready) break;
			} catch {}
			await Bun.sleep(100);
		}
		if (!ready) throw new Error(`Router startup timeout: ${output}`);
		// Before any synthetic HTTP request, inspect only the explicitly isolated DB.
		const db = new Database(dbPath, { readonly: true });
		try {
			expect(db.query("SELECT count(*) AS n FROM accounts").get()).toEqual({
				n: 0,
			});
		} finally {
			db.close();
		}
		const base = `http://127.0.0.1:${port}`;
		const post = (headers: any = {}) =>
			fetch(`${base}/v1/messages`, {
				method: "POST",
				headers: { "content-type": "application/json", ...headers },
				body: "{}",
			});
		const missing = await post();
		expect(missing.status).toBe(503);
		expect((await missing.json()).error.code).toBe("managed_ingress_rejected");
		const binding = {
			bootId: bootIdentity(),
			ingressNonce: nonce,
			candidateNonce: candidate,
			generation: 3,
			backendSourceSha: source,
			requestId: randomUUID(),
			attemptOrdinal: 1,
			method: "POST",
			path: "/v1/messages",
		};
		const wrong = signManagedTiming(
			createAcceptedTiming(monotonicNowNs()),
			{ ...binding, generation: 2 },
			secret,
		);
		const timingAccepted = (result: any) => {
			expect(result.status).toBe(400);
			expect(result.body).toEqual({
				type: "error",
				error: {
					type: "invalid_request_error",
					message:
						"messages: Field required for /v1/messages endpoint. Internal events should not be proxied.",
				},
			});
		};
		const direct = await post({
			[MANAGED_TIMING_HEADER]: signManagedTiming(
				createAcceptedTiming(monotonicNowNs()),
				binding,
				secret,
			),
		});
		timingAccepted({ status: direct.status, body: await direct.json() });
		const stale = await post({ [MANAGED_TIMING_HEADER]: wrong });
		expect(stale.status).toBe(503);
		expect((await stale.json()).error.code).toBe("managed_ingress_rejected");
		for (const override of [
			{ candidateNonce: "c".repeat(32) },
			{ path: "/v1/responses" },
			{ ingressNonce: "d".repeat(32) },
		]) {
			const forged = await post({
				[MANAGED_TIMING_HEADER]: signManagedTiming(
					createAcceptedTiming(monotonicNowNs()),
					{ ...binding, ...override },
					secret,
				),
			});
			expect(forged.status).toBe(503);
			expect((await forged.json()).error.code).toBe("managed_ingress_rejected");
		}
		guard = createManagedGuard({
			env,
			listenPort: 0,
			upstreamBase: base,
			shutdownGraceMs: 200,
			logger() {},
		});
		const address = await guard.listen();
		expect([8788, 8789]).not.toContain(address.port);
		const health = await (
			await fetch(`http://127.0.0.1:${address.port}/health`)
		).json();
		// Empty pools deliberately return 503, and managedIngress annotates only 200 health.
		expect(health.status).toBe("unhealthy");
		expect(health.pool.configured).toBe(0);
		expect(health.git_sha).toBe(shortRevision);
		const valid = await fetch(`http://127.0.0.1:${address.port}/v1/messages`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: "{}",
		});
		const validResult = { status: valid.status, body: await valid.json() };
		timingAccepted(validResult);
		const managed = await (
			await fetch(`http://127.0.0.1:${address.port}/_guard/health`)
		).json();
		expect(managed.managedWorkers.selected.pid).not.toBe(child.pid);
		// Plant a real stale worker binding against the actual generation-3 Router.
		const staleGuard = createManagedGuard({
			env: { ...env, HOV_ROUTER_MANAGED_GENERATION: "2" },
			listenPort: 0,
			upstreamBase: base,
			shutdownGraceMs: 200,
			logger() {},
		});
		try {
			const staleAddress = await staleGuard.listen();
			const rejected = await fetch(
				`http://127.0.0.1:${staleAddress.port}/v1/messages`,
				{
					method: "POST",
					headers: { "content-type": "application/json" },
					body: "{}",
				},
			);
			expect(rejected.status).toBe(503);
			const rejectedBody = await rejected.json();
			expect(rejectedBody.error.code).toBe("managed_ingress_rejected");
			expect(() =>
				timingAccepted({ status: rejected.status, body: rejectedBody }),
			).toThrow();
			process.stdout.write(
				`timing control: valid=${JSON.stringify(validResult)} stale=${JSON.stringify(rejectedBody)}; same timing-acceptance assertion rejects stale; build=${source} health.git_sha=${health.git_sha}\n`,
			);
		} finally {
			await staleGuard.shutdown("test");
		}
		const finalDb = new Database(dbPath, { readonly: true });
		try {
			expect(finalDb.query("SELECT count(*) AS n FROM accounts").get()).toEqual(
				{ n: 0 },
			);
		} finally {
			finalDb.close();
		}
		process.stdout.write(
			`${JSON.stringify({ actualRouter: true, accounts: 0, backend: identity, owner: managed.managedWorkers.owner.process, worker: managed.managedWorkers.selected, port, guardPort: address.port, missingTiming: missing.status, wrongGeneration: stale.status, health: health.status })}\n`,
		);
	} catch (error) {
		failure = error;
		throw error;
	} finally {
		const errors: any[] = [];
		if (guard)
			try {
				await guard.shutdown("test");
			} catch (error) {
				errors.push(error);
			}
		if (processExists(identity.pid, identity.startTime)) {
			process.kill(identity.pid, "SIGTERM");
			const result = await Promise.race([
				exited,
				Bun.sleep(10000).then(() => null),
			]);
			if (!result) {
				errors.push(new Error("actual Router failed ordinary cleanup"));
				if (processExists(identity.pid, identity.startTime))
					process.kill(-identity.pid, "SIGKILL");
				await exited;
			}
		}
		if (processExists(identity.pid, identity.startTime))
			errors.push(new Error("actual Router survived cleanup"));
		rmSync(root, { recursive: true, force: true });
		if (errors.length)
			throw new AggregateError(
				failure ? [failure, ...errors] : errors,
				"real Router cleanup failed",
			);
	}
}, 50000);
