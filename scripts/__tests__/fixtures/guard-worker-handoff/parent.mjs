import assert from "node:assert/strict";
import { fork } from "node:child_process";
import net from "node:net";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluate } from "./evaluate.mjs";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const scenario = process.argv[2],
	workers = [],
	listeners = [],
	clients = new Set(),
	pending = new Map(),
	requests = [],
	transfers = [],
	metrics = {};
const dir = await mkdtemp(join(tmpdir(), "transport-parent-"));
let selected = 0,
	seq = 0,
	delay = 0,
	noAck = false;
async function until(check, timeout = 3000) {
	const end = Date.now() + timeout;
	while (!check()) {
		assert(Date.now() < end, "condition timeout");
		await sleep(10);
	}
}
async function worker(name) {
	const w = fork(new URL("./worker.mjs", import.meta.url), [name], {
		silent: true,
	});
	workers.push(w);
	w.stderr.on("data", (c) => process.stderr.write(c));
	w.on("message", (m) => {
		if (m.type === "ready") w.ready = m;
		if (m.type === "stopped") w.stopped = m;
		if (m.type === "request") requests.push(m);
		if (m.type === "ack") {
			const p = pending.get(m.id);
			if (p) {
				clearTimeout(p.timer);
				pending.delete(m.id);
				p.socket.destroy();
			}
		}
	});
	await until(() => w.ready);
	if (process.connected) process.send({ type: "worker-ready", ...w.ready });
	return w;
}
async function listener(origin, path) {
	const s = net.createServer({ pauseOnConnect: true }, (socket) => {
		socket.on("error", () => {});
		const id = ++seq,
			acceptedAt = Date.now(),
			target = workers[selected];
		const t = { id, acceptedAt, origin, pid: target.pid, sends: 0 };
		transfers.push(t);
		const timer = setTimeout(() => {
			t.timeout = Date.now();
			pending.delete(id);
			socket.destroy();
			target.kill("SIGTERM");
		}, 450);
		pending.set(id, { socket, timer });
		setTimeout(() => {
			if (!pending.has(id) || socket.destroyed) return;
			t.sends++;
			target.send(
				{ type: "socket", id, acceptedAt, origin, noAck },
				socket,
				{ keepOpen: true },
				(error) => {
					if (error) {
						clearTimeout(timer);
						pending.delete(id);
						socket.destroy();
					}
				},
			);
		}, delay);
	});
	listeners.push(s);
	await new Promise((resolve, reject) => {
		s.once("error", reject);
		path ? s.listen(path, resolve) : s.listen(0, "127.0.0.1", resolve);
	});
	return path ? { path } : { host: "127.0.0.1", port: s.address().port };
}
async function connect(address) {
	const at = Date.now();
	const socket = net.connect(address);
	clients.add(socket);
	socket.on("error", () => {});
	socket.on("close", () => clients.delete(socket));
	await once(socket, "connect");
	const accept = Date.now();
	let data = "";
	socket.on("data", (c) => {
		data += c;
	});
	return { socket, at, accept, data: () => data };
}
async function request(address, path = "/", body = "", measurement = {}) {
	const c = await connect(address);
	Object.assign(measurement, { at: c.at, accept: c.accept });
	c.socket.write(
		`POST ${path} HTTP/1.1\r\nHost: original.example\r\nx-hov-router-private: forged\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
	);
	await until(() => c.socket.destroyed);
	assert.match(c.data(), /200 OK/);
	return JSON.parse(c.data().split("\r\n\r\n")[1]);
}
try {
	await worker("A");
	await worker("B");
	assert.notEqual(workers[0].pid, workers[1].pid);
	const tcp = await listener("public-tcp"),
		uds = await listener("private-uds", join(dir, "ingress.sock"));
	if (scenario === "parent-loss") {
		// The harness kills this parent after receiving both private paths.
		await new Promise(() => {});
	} else if (scenario === "bytes-origin-keepalive-pipeline") {
		for (const [address, origin] of [
			[tcp, "public-tcp"],
			[uds, "private-uds"],
		]) {
			const r = await request(address, "/", "immediate\u0000upload-é");
			assert.equal(r.body, "immediate\u0000upload-é");
			assert.equal(r.origin, origin);
			assert.equal(r.host, "original.example");
			const c = await connect(address);
			c.socket.write("GET /one HTTP/1.1\r\nHost: x\r\n\r\n");
			await until(() => c.data().includes("200 OK"));
			await sleep(850);
			assert(!c.socket.destroyed);
			c.socket.write(
				"GET /two HTTP/1.1\r\nHost: x\r\n\r\nGET /three HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n",
			);
			await until(() => c.socket.destroyed);
			assert.equal((c.data().match(/200 OK/g) || []).length, 3);
		}
		const bypass = await connect({ path: workers[0].ready.privatePath });
		bypass.socket.write("GET /bypass HTTP/1.1\r\nHost: x\r\n\r\n");
		await until(() => bypass.socket.destroyed);
		assert.equal(bypass.data(), "");
		assert(transfers.every((t) => t.sends === 1));
	} else if (scenario === "absolute-first-and-second-headers") {
		delay = 250;
		const c = await connect(tcp),
			start = Date.now();
		c.socket.write("GET / HTTP/1.1\r\nHost: ");
		let trickle = setInterval(() => c.socket.write("x"), 40);
		try {
			await until(() => c.socket.destroyed);
		} finally {
			clearInterval(trickle);
		}
		metrics.firstHeaderMs = Date.now() - start;
		assert(
			metrics.firstHeaderMs >= 500 && metrics.firstHeaderMs < 800,
			"first header includes transfer waiting",
		);
		delay = 0;
		const d = await connect(uds);
		d.socket.write("GET / HTTP/1.1\r\nHost: x\r\n\r\n");
		await until(() => d.data().includes("200 OK"));
		await sleep(850);
		assert(!d.socket.destroyed);
		const later = Date.now();
		d.socket.write("GET /second HTTP/1.1\r\nHost: ");
		trickle = setInterval(() => d.socket.write("x"), 40);
		try {
			await until(() => d.socket.destroyed, 1800);
		} finally {
			clearInterval(trickle);
		}
		metrics.secondHeaderMs = Date.now() - later;
		assert(
			metrics.secondHeaderMs >= 500 && metrics.secondHeaderMs < 850,
			"second has its own absolute budget",
		);
	} else if (scenario === "transfer-failure-no-replay") {
		delay = 200;
		const c = await connect(tcp);
		c.socket.write("GET /closed HTTP/1.1\r\nHost: x\r\n\r\n");
		c.socket.destroy();
		await sleep(300);
		assert(requests.filter((r) => r.url === "/closed").length <= 1);
		delay = 0;
		noAck = true;
		assert.equal((await request(tcp, "/ambiguous")).name, "A");
		await until(
			() => workers[0].signalCode !== null || workers[0].exitCode !== null,
		);
		selected = 1;
		noAck = false;
		assert.equal((await request(tcp, "/after")).name, "B");
		assert.equal(requests.filter((r) => r.url === "/ambiguous").length, 1);
		assert(transfers.every((t) => t.sends <= 1));
		assert(transfers.some((t) => t.timeout));
		metrics.transfers = transfers;
		metrics.requests = requests;
	} else if (scenario === "availability-negative-controls") {
		const overlap = { bResponse: 1, end: 3, afterB: 2 };
		const dense = Array.from({ length: 52 }, (_, i) => ({
			at: i * 200,
			accepted: i === 0 || i === 51,
			...(i === 0 ? { accept: 0 } : i === 51 ? { accept: 10401 } : {}),
		}));
		assert.throws(() => evaluate(dense, overlap), /refusal bound/);
		// Dense successful attempt starts cannot conceal delayed connect callbacks.
		const delayedConnects = Array.from({ length: 6 }, (_, i) => ({
			at: i * 200,
			accepted: true,
			accept: i === 0 ? 0 : 11000 + i,
		}));
		assert.throws(() => evaluate(delayedConnects, overlap), /refusal bound/);
		evaluate(
			delayedConnects.map((p) => ({ ...p, accept: p.at + 1 })),
			overlap,
		);
		assert.throws(
			() =>
				evaluate(
					[
						{ at: 0, accepted: true },
						{ at: 10001, accepted: true },
					],
					overlap,
				),
			/sampling gap/,
		);
		// Recorded journal endpoints from #1101; no invented intervening probes.
		const historical = [
			{ at: Date.parse("2026-12-01T09:39:02Z"), accepted: false },
			{ at: Date.parse("2026-12-01T09:49:04Z"), accepted: true },
		];
		assert.equal(historical[1].at - historical[0].at, 602_000);
		assert.throws(() => evaluate(historical, overlap), /sampling gap/);

		const first = {};
		await request(tcp, "/before-close", "", first);
		await new Promise((r) => listeners[0].close(r));
		const start = Date.now(),
			trace = [{ ...first, accepted: true }];
		while (Date.now() - start < 10400) {
			await new Promise((resolve, reject) => {
				const at = Date.now();
				const s = net.connect(tcp);
				s.once("error", () => {
					trace.push({ at, accepted: false });
					resolve();
				});
				s.once("connect", () => {
					s.destroy();
					reject(new Error("closed ingress accepted"));
				});
			});
			await sleep(200);
		}
		await new Promise((r) => listeners[0].listen(tcp.port, "127.0.0.1", r));
		const last = {};
		await request(tcp, "/", "", last);
		trace.push({ ...last, accepted: true });
		assert.throws(() => evaluate(trace, overlap), /refusal bound/);
		metrics.refused = trace.length - 2;
		metrics.closedMs = Date.now() - start;
		metrics.trace = trace;
		const old = await connect(uds);
		old.socket.write(
			"GET /sse-short HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n",
		);
		await until(() => old.data().includes("data: A:"));
		selected = 1;
		const c = await connect(tcp),
			accepted = Date.now();
		c.socket.write(
			"GET /withhold HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n",
		);
		await until(() => old.socket.destroyed);
		const end = Date.now();
		assert(old.data().includes("data: end"));
		assert.equal(c.data(), "");
		workers[1].send({ type: "release" });
		await until(() => c.socket.destroyed);
		assert.match(c.data(), /B/);
		assert.throws(
			() =>
				evaluate(
					[
						{ at: c.at, accept: c.accept, accepted: true },
						{ at: c.at, accept: c.accept, accepted: true },
					],
					{ bResponse: Date.now(), end, afterB: end },
				),
			/response overlap/,
		);
	} else if (scenario === "long-stream-overlap") {
		const trace = [],
			stream = {
				start: Date.now(),
				end: 0,
				bResponse: 0,
				afterB: 0,
				completed: 0,
				cut: 0,
			};
		const c = await connect(tcp);
		c.socket.write("GET /sse HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n");
		await until(() => c.data().includes("data: A:"));
		c.socket.on("data", () => {
			if (stream.bResponse) stream.afterB = Date.now();
		});
		c.socket.on("end", () => {
			stream.end = Date.now();
			c.data().includes("data: end") ? stream.completed++ : stream.cut++;
		});
		let probing = true;
		const probes = (async () => {
			while (probing) {
				const at = Date.now();
				const measurement = {};
				try {
					const r = await request(tcp, "/probe", "", measurement);
					trace.push({
						at,
						...measurement,
						accepted: true,
						response: Date.now(),
						worker: r.name,
					});
					if (r.name === "B" && !stream.bResponse)
						stream.bResponse = Date.now();
				} catch (e) {
					trace.push({ at, accepted: false, error: String(e) });
				}
				await sleep(150);
			}
		})();
		await sleep(1000);
		selected = 1;
		stream.selection = Date.now();
		await until(() => stream.bResponse > 0);
		await sleep(400);
		probing = false;
		await probes;
		assert.equal(stream.end, 0);
		assert(stream.afterB > stream.bResponse);
		await until(() => stream.end > 0, 65000);
		assert(stream.end - stream.start > 60000);
		assert.equal(stream.completed, 1);
		assert.equal(stream.cut, 0);
		assert(
			trace.every((p, i) => !i || p.at - trace[i - 1].at <= 250),
			"probe target exceeded",
		);
		evaluate(trace, stream);
		Object.assign(metrics, {
			stream,
			trace,
			denominator: trace.length,
			refused: trace.filter((p) => !p.accepted).length,
		});
	} else throw new Error(`unknown scenario ${scenario}`);
} finally {
	for (const c of clients) c.destroy();
	for (const p of pending.values()) {
		clearTimeout(p.timer);
		p.socket.destroy();
	}
	pending.clear();
	for (const s of listeners)
		if (s.listening) await new Promise((r) => s.close(r));
	for (const w of workers)
		if (w.exitCode === null && w.signalCode === null) {
			w.send({ type: "stop" });
			await until(
				() => w.stopped || w.exitCode !== null || w.signalCode !== null,
			);
			if (w.stopped) assert.equal(w.stopped.remaining, 0);
			await until(() => w.exitCode !== null || w.signalCode !== null);
		}
	await rm(dir, { recursive: true });
}
process.stdout.write(
	JSON.stringify({
		scenario,
		cleanedWorkers: workers.length,
		pids: workers.map((w) => w.pid),
		metrics,
	}) + "\n",
);
