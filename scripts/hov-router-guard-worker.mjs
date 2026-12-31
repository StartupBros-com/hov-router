import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGuard } from "./hov-router-guard.mjs";
import { createAdmissionClient } from "./hov-router-guard-admission.mjs";
import { createGuardCorrelationSigner } from "./hov-router-guard-identity.mjs";
import { CHANNEL, createPeer, failure } from "./hov-router-guard-runtime.mjs";

let guard,
	peer,
	binding,
	config,
	retiring = false;
const sockets = new Set(),
	headerTimers = new Map(),
	releases = [];
const inFlight = new Map();
const contexts = new Map();
let stopping;
let healthPending;
async function stop(force = false) {
	if (stopping) return stopping;
	stopping = (async () => {
		let forced = force;
		if (force) for (const socket of sockets) socket.destroy();
		if (guard && !force) {
			guard.setRetiring(true);
			const end =
				Date.now() +
				(config.options.shutdownGraceMs ??
					Number(process.env.GUARD_SHUTDOWN_GRACE_MS || 600000));
			while (contexts.size && Date.now() < end)
				await new Promise((resolve) => setTimeout(resolve, 10));
			forced ||= contexts.size > 0;
		}
		if (guard && !force) await guard.shutdown("owner");
		for (const socket of sockets) socket.destroy();
		for (const timer of headerTimers.values()) clearTimeout(timer);
		for (const release of releases) release?.();
		await Promise.all(
			[guard?.server, guard?.privateServer]
				.filter(Boolean)
				.map((server) => new Promise((resolve) => server.close(resolve))),
		);
		if (config?.expiryDir)
			await rm(config.expiryDir, { recursive: true, force: true });
		process.exit(forced ? 70 : 0);
	})();
	return stopping;
}
process.once("disconnect", () => stop(true));
process.once("SIGTERM", () => stop());
process.once("SIGINT", () => stop());

process.on("message", async (message, socket) => {
	if (message?.channel !== CHANNEL || message.type === "reply") return;
	try {
		if (message.type === "boot") {
			if (guard) throw failure();
			config = message.config;
			binding = message.binding;
			peer = createPeer(process, {
				limit: config.capacity,
				timeoutMs: config.ipcTimeoutMs,
				onFailure: () => stop(true),
			});
			const metadata = (id) => {
				const context = contexts.get(id);
				if (!context) throw failure();
				return {
					deadlineAt: context.deadlineAt,
					workDeadlineAt: context.workDeadlineAt,
					cleanupDeadlineAt: context.cleanupDeadlineAt,
					fair: context.fair,
				};
			};
			let cachedSecret = null;
			let cachedTimingSecret = null;
			let cachedCorrelationSigner = null;
			const refreshSecretCaches = () => {
				if (cachedSecret !== binding.secret) {
					cachedSecret = binding.secret;
					cachedTimingSecret = Buffer.from(binding.secret, "base64url");
					cachedCorrelationSigner = createGuardCorrelationSigner(
						binding.secret,
					);
				}
			};
			guard = createGuard({
				...config.options,
				env: process.env,
				logger: (line) => process.stderr.write(`${line}\n`),
				lifecycleFactory() {
					return {
						get lifecycle() {
							return binding.state;
						},
						get generation() {
							return binding.generation;
						},
						get candidateNonce() {
							return binding.candidateNonce;
						},
						get backendSourceSha() {
							return binding.backendSourceSha;
						},
						get timingSecret() {
							refreshSecretCaches();
							return cachedTimingSecret;
						},
						get replacementIdentity() {
							return binding.replacementIdentity;
						},
						get managedIdentity() {
							return binding.identity;
						},
						readHealth: () => {
							if (!healthPending)
								// Owner bounds the stats snapshot and positively reaps failures;
								// a second equal timer here races that completion.
								healthPending = peer
									.request("health", {}, undefined, null, { supervise: false })
									.finally(() => {
										healthPending = null;
									});
							return healthPending;
						},
						get shutdownAllowsAdmission() {
							return binding.shutdownAllowsAdmission;
						},
						controlSockets: new Set(),
						lifecycleError: failure,
						lifecycleSnapshot: () => ({
							state: binding.state,
							generation: binding.generation,
						}),
						checkRecycle() {},
						admitsWithoutGeneration: (context) =>
							context?.generation != null ||
							binding.state === "serving" ||
							(binding.state === "draining" && context?.drainAdmissible) ||
							(binding.state === "shutdown" && binding.shutdownAllowsAdmission),
						registerContext(context, req) {
							if (contexts.size >= config.capacity) context.abortRecycle();
							const value = (name) =>
								typeof req.headers[name] === "string"
									? req.headers[name].trim().slice(0, 1024)
									: "";
							const session = value("x-claude-code-session-id");
							const credential = value("x-api-key") || value("authorization");
							context.fair = session
								? { kind: "session", value: session }
								: credential
									? { kind: "credential", value: credential }
									: { kind: "anonymous", value: "" };
							contexts.set(context.id, context);
						},
						async waitForServing(context, physical = false) {
							const result = await peer.request(
								"dispatch",
								{
									id: context.id,
									deadlineAt: context.deadlineAt,
									workDeadlineAt: context.workDeadlineAt,
									cleanupDeadlineAt: context.cleanupDeadlineAt,
									fair: context.fair,
									drainAdmissible: context.drainAdmissible,
									generation: context.generation,
									physical,
								},
								undefined,
								undefined,
								{ signal: context.signal },
							);
							if (result.epoch < binding.epoch) throw failure();
							context.permission = result;
							binding = result.binding;
						},
						beforeFetch(context) {
							const permission = context.permission;
							if (
								!permission ||
								permission.epoch !== binding.epoch ||
								!["serving", "draining", "shutdown"].includes(binding.state) ||
								permission.generation !== binding.generation
							)
								throw failure();
							context.ensureBudget();
							context.generation = permission.generation;
							context.permission = null;
							context.lastToken = permission.token;
							peer.send({
								type: "consumed",
								id: context.id,
								token: permission.token,
							});
						},
						signCorrelation: (...args) => {
							refreshSecretCaches();
							return cachedCorrelationSigner(...args);
						},
						disposeContext(context) {
							contexts.delete(context.id);
							peer.send({
								type: "dispose",
								id: context.id,
								counters: guard.state.counters,
							});
						},
						shutdown() {},
					};
				},
				admissionFactory(local) {
					const client = createAdmissionClient({
						...config.limits,
						generation: config.id,
					});
					return {
						get state() {
							return binding.admission;
						},
						queue: [],
						bodyReaderQueue: [],
						activeByKey: new Map(),
						bodyReadersByKey: new Map(),
						acquire: (id, signal) => client.acquire(id, signal, metadata(id)),
						acquireBodyReader: (id, signal, bytes) =>
							client.acquireBodyReader(id, signal, bytes, metadata(id)),
						acquireRecovery: (scope, id, signal) =>
							client.tryAcquireRecoveryWait(scope, id, signal, metadata(id)),
						recordTrustedRecovery(scope) {
							local.counters.recoveryByScope[scope || "legacy"]++;
						},
						drainQueue() {},
						drainBodyReaderQueue() {},
						close: (id) => client.close(id),
					};
				},
			});
			config.expiryDir = await mkdtemp(join(tmpdir(), "hov-serving-"));
			for (const [index, server] of [guard.server, guard.privateServer]
				.filter(Boolean)
				.entries()) {
				server.prependListener("connection", (socket) => {
					if (!sockets.has(socket)) socket.destroy();
				});
				server.prependListener("request", (req, res) => {
					inFlight.set(req.socket, (inFlight.get(req.socket) || 0) + 1);
					res.once("finish", () => {
						inFlight.set(req.socket, inFlight.get(req.socket) - 1);
						setImmediate(() => {
							if (retiring && !inFlight.get(req.socket)) req.socket.end();
						});
					});
					clearTimeout(headerTimers.get(req.socket));
					headerTimers.delete(req.socket);
					if (retiring) res.setHeader("connection", "close");
				});
				await new Promise((resolve, reject) => {
					server.once("error", reject);
					server.listen(
						join(config.expiryDir, `expiry-${index}.sock`),
						resolve,
					);
				});
			}
			peer.reply(message, { id: config.id, pid: process.pid, binding });
		} else if (message.type === "socket") {
			if (!socket || retiring) {
				socket?.destroy();
				throw failure();
			}
			const server =
				message.origin === "private" ? guard.privateServer : guard.server;
			if (!server) {
				socket.destroy();
				throw failure();
			}
			sockets.add(socket);
			if (message.origin === "public") socket.setNoDelay?.(true);
			socket.on("error", () => {});
			socket.once("close", () => {
				sockets.delete(socket);
				inFlight.delete(socket);
				clearTimeout(headerTimers.get(socket));
				headerTimers.delete(socket);
			});
			const remaining =
				(config.options.headersTimeoutMs ?? 60_000) -
				(Date.now() - message.acceptedAt);
			if (remaining <= 0) socket.destroy();
			else {
				headerTimers.set(
					socket,
					setTimeout(() => socket.destroy(), remaining),
				);
				server.emit("connection", socket);
				socket.resume();
			}
			peer.reply(message, { received: true });
		} else if (message.type === "stats") {
			peer.reply(message, { counters: guard.state.counters });
		} else if (message.type === "identity") {
			binding.identity = message.identity;
			peer.reply(message, { ok: true });
		} else if (message.type === "binding") {
			const changedEpoch = message.binding.epoch !== binding.epoch;
			binding = message.binding;
			for (const context of contexts.values())
				if (context.generation != null && context.lastToken)
					peer.send({
						type: "reconciled",
						id: context.id,
						token: context.lastToken,
					});
			if (changedEpoch) {
				for (const context of contexts.values()) context.permission = null;
				if (releases.length >= 2) releases.shift()?.();
				releases.push(guard.rotateTransport());
			}
			// The backend these feeds read from is being replaced or stopped.
			if (binding.state !== "serving") guard.endDashboardStreams();
			peer.reply(message, { epoch: binding.epoch });
		} else if (message.type === "abort") {
			contexts.get(message.id)?.abortRecycle();
		} else if (message.type === "retiring") {
			retiring = message.value;
			guard.setRetiring(retiring);
			if (retiring)
				for (const socket of sockets) if (!inFlight.get(socket)) socket.end();
			peer.reply(message, { ok: true });
		} else if (message.type === "stop") await stop();
	} catch (error) {
		if (peer && process.connected) peer.reply(message, null, error);
		else {
			console.error(error);
			process.exit(1);
		}
	}
});
