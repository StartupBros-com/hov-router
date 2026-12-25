import { expect, test } from "bun:test";
import http from "node:http";
import net from "node:net";
import { createManagedGuard } from "../hov-router-guard-owner.mjs";
import { evaluate } from "./fixtures/guard-worker-handoff/evaluate.mjs";

test("managed overlap enforces queue cap and session fairness across generations", async () => {
	const arrivals: string[] = [];
	const held = new Map<string, any>();
	const server = http.createServer((req, res) => {
		const id = String(req.headers["x-test-request"]);
		arrivals.push(id);
		held.set(id, res);
		res.writeHead(200);
		res.write("held");
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const guard = createManagedGuard({
		listenPort: 0,
		maxActive: 2,
		maxQueue: 2,
		maxBodyReaders: 8,
		shutdownGraceMs: 200,
		upstreamBase: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`,
		logger() {},
	});
	const responses: Promise<any>[] = [];
	const controller = new AbortController();
	try {
		const address = await guard.listen(),
			base = `http://127.0.0.1:${address.port}`;
		const send = (id: string, session: string, body: BodyInit = "{}") => {
			const p = fetch(`${base}/v1/messages`, {
				signal: controller.signal,
				method: "POST",
				headers: { "x-test-request": id, "x-claude-code-session-id": session },
				body,
			});
			responses.push(
				p
					.then((r) => r.text())
					.catch((error) => {
						if (!controller.signal.aborted) throw error;
					}),
			);
			return p;
		};
		const paused = (id: string, session: string) => {
			let finish!: () => void;
			send(
				id,
				session,
				new ReadableStream({
					start(stream) {
						stream.enqueue(new TextEncoder().encode("{"));
						finish = () => {
							stream.enqueue(new TextEncoder().encode("}"));
							stream.close();
						};
					},
				}),
			);
			return finish;
		};
		// Observe initial admission reaching body reading with no physical work.
		const finishA = paused("A-wait", "same");
		await until(
			() => guard.state.bodyReaders.active === 1 && guard.state.active === 0,
		);
		expect(arrivals).toEqual([]);
		const b = await guard.prepareWorker();
		expect(guard.selectWorker(b.id).ok).toBe(true);
		const finishB = paused("B-wait", "other");
		await until(
			() => guard.state.bodyReaders.active === 2 && guard.state.active === 0,
		);
		expect(arrivals).toEqual([]);
		await send("held1", "same");
		await send("held2", "same");
		// Only physical reacquires can now queue: both initial passes finished.
		const queued = async (count: number) => {
			const deadline = Date.now() + 3000;
			for (;;) {
				const health = await (
					await fetch(`${base}/_guard/health`, { signal: controller.signal })
				).json();
				if (health.queued === count && health.active === 2) return;
				if (Date.now() > deadline)
					throw new Error("managed fault condition timeout");
				await Bun.sleep(10);
			}
		};
		finishA();
		await queued(1);
		finishB();
		await queued(2);
		const rejected = await send("overflow", "third");
		expect(rejected.status).toBe(503);
		expect(arrivals).toEqual(["held1", "held2"]);
		held.get("held1").end();
		await until(() => arrivals.length === 3);
		expect(arrivals[2]).toBe("B-wait");
		held.get("held2").end();
		await until(() => arrivals.length === 4);
		expect(arrivals[3]).toBe("A-wait");
		expect(guard.state.active).toBe(2);
	} finally {
		controller.abort();
		for (const res of held.values()) res.end();
		await guard.shutdown("test");
		await Promise.all(responses);
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
}, 10000);

test("managed recovery sleeper reacquires the shared cap after promotion without a third physical attempt", async () => {
	const arrivals: string[] = [];
	const held: any[] = [];
	let simultaneous = 0,
		peak = 0;
	const server = http.createServer((req, res) => {
		const id = String(req.headers["x-test-request"]);
		arrivals.push(id);
		simultaneous++;
		peak = Math.max(peak, simultaneous);
		res.on("close", () => simultaneous--);
		if (id === "retry" && arrivals.filter((x) => x === "retry").length === 1) {
			res.writeHead(503, {
				"content-type": "application/json",
				"retry-after": "1",
				"x-hov-router-pool-status": "exhausted",
			});
			res.end(
				'{"type":"error","error":{"type":"service_unavailable","code":"model_pool_exhausted"}}',
			);
		} else {
			held.push({ id, res });
			res.writeHead(200);
			res.write("held");
		}
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const guard = createManagedGuard({
		listenPort: 0,
		maxActive: 2,
		maxRecoveryWaits: 1,
		totalDeadlineMs: 4000,
		retryAttemptHeadroomMs: 100,
		maxRecoverySleepMs: 1500,
		jitterMs: 0,
		shutdownGraceMs: 200,
		upstreamBase: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`,
		logger() {},
	});
	const bodies: Promise<any>[] = [];
	try {
		const address = await guard.listen(),
			base = `http://127.0.0.1:${address.port}`;
		const send = (id: string) =>
			fetch(`${base}/v1/messages`, {
				method: "POST",
				headers: { "x-test-request": id },
				body: "{}",
			});
		const old = await send("A-stream");
		bodies.push(old.text());
		const retry = send("retry");
		await until(() => arrivals.includes("retry") && guard.state.active === 1);
		const b = await guard.prepareWorker();
		expect(guard.selectWorker(b.id).ok).toBe(true);
		const fresh = await send("B-stream");
		bodies.push(fresh.text());
		await Bun.sleep(1100);
		expect(arrivals.filter((x) => x === "retry")).toHaveLength(1);
		expect(guard.state.active).toBe(2);
		expect(peak).toBe(2);
		held.find((x) => x.id === "B-stream").res.end();
		const resumed = await retry;
		bodies.push(resumed.text());
		expect(arrivals.filter((x) => x === "retry")).toHaveLength(2);
		expect(peak).toBe(2);
	} finally {
		for (const { res } of held) res.end();
		await Promise.all(bodies);
		await guard.shutdown("test");
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
}, 10000);

test("managed drain-before-replace order fails the shared refusal bound", async () => {
	const server = http.createServer((_req, res) => res.end("backend"));
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const guard = createManagedGuard({
		listenPort: 0,
		shutdownGraceMs: 200,
		upstreamBase: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`,
		logger() {},
	});
	const trace: any[] = [];
	const probe = (address: any) =>
		new Promise<void>((resolve) => {
			const at = Date.now(),
				socket = net.connect(address);
			socket.once("connect", () => {
				trace.push({ at, accept: Date.now(), accepted: true });
				socket.destroy();
				resolve();
			});
			socket.once("error", () => {
				trace.push({ at, accepted: false });
				resolve();
			});
		});
	try {
		const address = await guard.listen(),
			target = { host: "127.0.0.1", port: address.port };
		await probe(target);
		await new Promise<void>((resolve) => guard.server.close(() => resolve()));
		const start = Date.now();
		while (Date.now() - start < 10400) {
			await probe(target);
			await Bun.sleep(200);
		}
		await new Promise<void>((resolve) =>
			guard.server.listen(address.port, "127.0.0.1", resolve),
		);
		await probe(target);
		expect(trace.filter((p) => !p.accepted).length).toBeGreaterThan(0);
		expect(() => evaluate(trace, { bResponse: 1, end: 3, afterB: 2 })).toThrow(
			"refusal bound",
		);
		process.stdout.write(
			`${JSON.stringify({ negative: "managed-drain-before-replace", trace, refused: trace.filter((p) => !p.accepted).length, closedMs: Date.now() - start })}\n`,
		);
	} finally {
		await guard.shutdown("test");
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
}, 15000);

test("rollback never replays a physical response and upgrades repeat after old-worker reap", async () => {
	const arrivals: string[] = [];
	let held: any;
	const server = http.createServer((req, res) => {
		arrivals.push(req.url!);
		if (req.url === "/held") {
			held = res;
			res.writeHead(200);
			res.write("first");
		} else res.end("fresh");
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const guard = createManagedGuard({
		listenPort: 0,
		shutdownGraceMs: 200,
		upstreamBase: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`,
		logger() {},
	});
	try {
		const address = await guard.listen(),
			base = `http://127.0.0.1:${address.port}`;
		const a = guard.state.selected;
		const response = await fetch(`${base}/held`);
		const body = response.text();
		const b = await guard.prepareWorker();
		expect(guard.selectWorker(b.id).ok).toBe(true);
		expect(await (await fetch(`${base}/before-rollback`)).text()).toBe("fresh");
		expect((await guard.rollbackWorker(a)).ok).toBe(true);
		expect((await guard.releaseRetiring(b.id)).ok).toBe(true);
		await until(() => guard.state.workers.length === 1);
		held.end("last");
		expect(await body).toBe("firstlast");
		expect(arrivals.filter((p) => p === "/held")).toHaveLength(1);
		for (let i = 0; i < 3; i++) {
			const old = guard.state.selected;
			const next = await guard.prepareWorker();
			expect(next.ok).toBe(true);
			expect(guard.selectWorker(next.id).ok).toBe(true);
			expect(await (await fetch(`${base}/upgrade-${i}`)).text()).toBe("fresh");
			expect((await guard.releaseRetiring(old)).ok).toBe(true);
			await until(() => guard.state.workers.length === 1);
		}
		expect(arrivals).toEqual([
			"/held",
			"/before-rollback",
			"/upgrade-0",
			"/upgrade-1",
			"/upgrade-2",
		]);
	} finally {
		held?.end();
		await guard.shutdown("test");
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
}, 10000);

async function until(check: () => boolean, ms = 3000) {
	const end = Date.now() + ms;
	while (!check()) {
		if (Date.now() > end) throw new Error("managed fault condition timeout");
		await Bun.sleep(10);
	}
}

test("independent owners violate the physical global cap (negative control)", async () => {
	const held: any[] = [];
	const server = http.createServer((_req, res) => {
		held.push(res);
		res.writeHead(200);
		res.write("held");
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const guards = [0, 1].map(() =>
		createManagedGuard({
			listenPort: 0,
			maxActive: 1,
			shutdownGraceMs: 200,
			upstreamBase: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`,
			logger() {},
		}),
	);
	const responses: Response[] = [];
	try {
		for (const guard of guards) {
			const address = await guard.listen();
			responses.push(
				await fetch(`http://127.0.0.1:${address.port}/v1/messages`, {
					method: "POST",
					body: "{}",
				}),
			);
		}
		// Measure physical simultaneous responses, not the sum of self-reported counters.
		expect(held.length).toBe(2);
		expect(() => expect(held.length).toBeLessThanOrEqual(1)).toThrow();
		process.stdout.write(
			"negative independent-accounting: physical active=2, configured global cap=1; cap assertion rejected\n",
		);
	} finally {
		for (const res of held) res.end();
		await Promise.all(responses.map((r) => r.text()));
		for (const guard of guards) await guard.shutdown("test");
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
}, 10000);

test("managed overlap preserves response idle expiry, interrupted uploads, and original queued deadline", async () => {
	const arrivals: string[] = [];
	const held: any[] = [];
	const server = http.createServer((req, res) => {
		arrivals.push(req.url!);
		req.resume();
		req.on("end", () => {
			res.writeHead(200);
			res.write("prefix");
			held.push(res);
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const guard = createManagedGuard({
		listenPort: 0,
		maxActive: 1,
		maxBodyReaders: 2,
		maxQueue: 1,
		responseIdleTimeoutMs: 300,
		totalDeadlineMs: 1000,
		shutdownGraceMs: 200,
		upstreamBase: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`,
		logger() {},
	});
	let upload: net.Socket | undefined;
	try {
		const address = await guard.listen(),
			base = `http://127.0.0.1:${address.port}`;
		upload = net.connect({ host: "127.0.0.1", port: address.port });
		upload.on("error", () => {});
		upload.write(
			"POST /v1/messages HTTP/1.1\r\nHost: x\r\nContent-Length: 100\r\n\r\npartial",
		);
		await until(() => guard.state.bodyReaders.active === 1);
		const b = await guard.prepareWorker();
		expect(guard.selectWorker(b.id).ok).toBe(true);
		upload.destroy();
		await until(() => guard.state.bodyReaders.active === 0);
		expect(arrivals).toEqual([]);
		const response = await fetch(`${base}/v1/messages`, {
			method: "POST",
			body: "{}",
		});
		let cut = false;
		try {
			await response.text();
		} catch {
			cut = true;
		}
		expect(cut).toBe(true);
		await until(() => guard.state.active === 0);
		expect(arrivals).toEqual(["/v1/messages"]);
		// This waiter starts after promotion and fencing; it proves fenced queue expiry.
		// Related coverage: guard-managed "expired fenced waiter leaves an unrelated
		// accepted stream alive"; guard-admission's absolute deadlineAt expiry.
		// This case does not claim pre-transition acceptance.
		const c = await guard.prepareWorker();
		expect(c.ok).toBe(false); // retained A still blocks another promotion
		expect((await guard.recycle.fence(1)).ok).toBe(true);
		const start = Date.now();
		const queued = await fetch(`${base}/v1/messages`, {
			method: "POST",
			body: "{}",
		});
		expect(queued.status).toBe(504);
		expect((await queued.json()).error.type).toBe("guard_deadline_exceeded");
		expect(Date.now() - start).toBeLessThan(2000);
		expect(arrivals).toEqual(["/v1/messages"]);
	} finally {
		upload?.destroy();
		for (const res of held) res.end();
		await guard.shutdown("test");
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
}, 10000);
