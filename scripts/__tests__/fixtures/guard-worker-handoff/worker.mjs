// Transport fixture: actual IPC socket receiver; no Router imports or credentials.
import http from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
const name = process.argv[2],
	sockets = new Set(),
	origins = new WeakMap(),
	timers = new Map();
const withheld = new Set();
const server = http.createServer(
	{ headersTimeout: 600, requestTimeout: 0, connectionsCheckingInterval: 20 },
	(req, res) => {
		clearTimeout(timers.get(req.socket));
		timers.delete(req.socket);
		process.send({ type: "request", name, url: req.url, at: Date.now() });
		if (req.url === "/withhold") {
			withheld.add(res);
			res.on("close", () => withheld.delete(res));
			return;
		}
		if (req.url === "/sse" || req.url === "/sse-short") {
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write("data: A:start\n\n");
			const interval = setInterval(
				() => res.write(`data: ${name}:${Date.now()}\n\n`),
				100,
			);
			const end = setTimeout(
				() => {
					clearInterval(interval);
					res.end("data: end\n\n");
				},
				req.url === "/sse-short" ? 1000 : 62_000,
			);
			res.on("close", () => {
				clearInterval(interval);
				clearTimeout(end);
			});
			return;
		}
		const chunks = [];
		req.on("data", (chunk) => chunks.push(chunk));
		req.on("end", () =>
			res.end(
				JSON.stringify({
					name,
					pid: process.pid,
					origin: origins.get(req.socket),
					body: Buffer.concat(chunks).toString(),
					host: req.headers.host,
				}),
			),
		);
	},
);
server.keepAliveTimeout = 5000;
// A real private listener activates Node's parser-expiry checker. It is not an
// alternate ingress: every non-injected connection is destroyed before parsing.
const dir = await mkdtemp(join(tmpdir(), "transport-worker-"));
server.prependListener("connection", (socket) => {
	if (!sockets.has(socket)) socket.destroy();
});
if (!process.env.TRANSPORT_NO_EXPIRY_LISTENER)
	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(join(dir, "expiry.sock"), resolve);
	});
let stopping;
function stop() {
	return (stopping ??= cleanup());
}
async function cleanup() {
	for (const socket of sockets) socket.destroy();
	for (const timer of timers.values()) clearTimeout(timer);
	await new Promise((resolve) => server.close(resolve));
	await rm(dir, { recursive: true });
	if (process.connected) {
		process.send({ type: "stopped", remaining: sockets.size });
		process.disconnect();
	}
}
process.on("disconnect", () => {
	stop().catch((error) => {
		console.error(error);
		process.exitCode = 1;
	});
});
process.on("SIGTERM", () => {
	stop().catch((error) => {
		console.error(error);
		process.exitCode = 1;
	});
});
process.on("message", async (msg, socket) => {
	if (msg.type === "release") {
		for (const res of withheld) res.end(name);
		return;
	}
	if (msg.type === "stop") {
		await stop();
		return;
	}
	if (msg.type !== "socket" || !socket) return;
	sockets.add(socket);
	origins.set(socket, msg.origin);
	socket.on("error", () => {});
	socket.once("close", () => {
		sockets.delete(socket);
		clearTimeout(timers.get(socket));
		timers.delete(socket);
	});
	const remaining = 600 - (Date.now() - msg.acceptedAt);
	if (remaining <= 0) {
		socket.destroy();
		return;
	}
	// Absolute first-header budget includes transfer wait; never reset by bytes.
	timers.set(
		socket,
		setTimeout(() => socket.destroy(), remaining),
	);
	server.emit("connection", socket);
	socket.resume();
	if (!msg.noAck) process.send({ type: "ack", id: msg.id, pid: process.pid });
});
process.send({
	type: "ready",
	name,
	pid: process.pid,
	privatePath: join(dir, "expiry.sock"),
});
