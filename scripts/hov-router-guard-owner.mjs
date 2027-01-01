import { fork, spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
	accessSync,
	constants,
	chmodSync,
	fstatSync,
	lstatSync,
	readFileSync,
	readlinkSync,
	renameSync,
	rmSync,
	symlinkSync,
} from "node:fs";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import net from "node:net";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createAdmissionOwner } from "./hov-router-guard-admission.mjs";
import { createGuardLifecycle } from "./hov-router-guard-lifecycle.mjs";
import {
	fileIdentity,
	processExecutableIdentity,
} from "./hov-router-guard-identity.mjs";
import { CHANNEL, createPeer, failure } from "./hov-router-guard-runtime.mjs";
import {
	configuredNumber,
	followMaxActiveFile,
	resolveAdmissionLimits,
} from "./hov-router-guard-config.mjs";
import {
	durableWrite,
	fileHash,
	prepareWorkerTransaction,
	processExists,
	readIntent,
	verifyWorkerClosure,
	verifyWorkerDecision,
	workerArtifact,
	recordWorkerPhase,
	verifyRetainedWorkerPin,
	ownerClosure,
	workerBootstrapSupersedes,
} from "./hov-router-deployment-transaction.mjs";

// The names systemd keeps the two listeners under while the unit restarts.
const HELD_PUBLIC = "hov-router-public";
const HELD_PRIVATE = "hov-router-tailscale";
// Room for every session and health probe that comes by during a long drain, and
// fewer than the admission capacity, past which transfer() drops sockets. The
// kernel caps it at net.core.somaxconn.
const LISTEN_BACKLOG = 4096;

// Whether something still takes connections on a unix socket. A full queue
// (EAGAIN) counts; only a refusal shows that no listener is left.
const accepts = (path) =>
	new Promise((resolve) => {
		const probe = net.connect(path, () => {
			probe.destroy();
			resolve(true);
		});
		probe.once("error", ({ code }) =>
			resolve(code !== "ECONNREFUSED" && code !== "ENOENT"),
		);
	});

// Stable owner imports no versioned request handlers. Worker artifacts may live
// in another immutable directory; their own relative imports stay with them.
export function createManagedGuard(options = {}) {
	const env = options.env || process.env;
	const transactionDir =
		options.transactionDir || env.HOV_ROUTER_TRANSACTION_DIR;
	const processProof = (pid) => ({
		pid,
		startTime: readFileSync(`/proc/${pid}/stat`, "utf8")
			.split(") ")[1]
			.split(" ")[19],
	});
	const ownerProcessProof = processProof(process.pid);
	let cachedSecret = null;
	let cachedSecretHash = null;
	const secretHash = () => {
		if (cachedSecret !== secret) {
			cachedSecret = secret;
			cachedSecretHash = createHash("sha256").update(secret).digest("hex");
		}
		return cachedSecretHash;
	};
	const bindingIdentity = () => ({
		generation: backend.generation,
		nonce: backend.candidateNonce,
		sourceSha: backend.backendSourceSha,
		secretHash: secretHash(),
	});
	const sameFair = (a, b) => {
		if (a === b) return true;
		if (!a || !b || typeof a !== "object" || typeof b !== "object")
			return false;
		if (a.kind !== b.kind || a.value !== b.value) return false;
		let countA = 0;
		for (const key in a) if (Object.hasOwn(a, key)) countA += 1;
		let countB = 0;
		for (const key in b) if (Object.hasOwn(b, key)) countB += 1;
		return countA === 2 && countB === 2;
	};
	const workerProcessProof = (worker) => {
		if (worker.exited) return null;
		worker.processProof ??= processProof(worker.child.pid);
		return worker.processProof;
	};
	const configHash = createHash("sha256")
		.update(
			JSON.stringify({
				...env,
				GUARD_CONTROL_SECRET: undefined,
				HOV_ROUTER_GUARD_CORRELATION_SECRET: undefined,
			}),
		)
		.digest("hex");
	const number = (key, name, fallback) =>
		configuredNumber(options[key] ?? env[name], fallback);
	const limits = resolveAdmissionLimits(options, env);
	const grace = number("shutdownGraceMs", "GUARD_SHUTDOWN_GRACE_MS", 600000);
	const contexts = new Map(),
		workers = new Map();
	const counters = {
		recycles: 0,
		retires: 0,
		retireForcedRequests: 0,
		recycleForcedRequests: 0,
		recycleQueued: 0,
		recycleQueueFull: 0,
	};
	const logger =
		options.logger || ((line) => process.stdout.write(`${line}\n`));
	const log = (event, data) => logger(JSON.stringify({ event, ...data }));
	let selected,
		candidate,
		retiring,
		stopping = false,
		epoch = 1,
		serial = 0;
	let secret =
		options.guardCorrelationSecret ??
		env.HOV_ROUTER_GUARD_CORRELATION_SECRET ??
		randomBytes(32).toString("base64url");
	const sourceId =
		options.sourceId ?? env.GUARD_SOURCE_ID ?? "hov-router-source-guard-v1";
	const ownerIdentity = {
		pid: process.pid,
		sourceId,
		artifact: fileIdentity(fileURLToPath(import.meta.url)),
		runner: {
			...processProof(process.ppid),
			artifact: (() => {
				const args = readFileSync(
					`/proc/${process.ppid}/cmdline`,
					"utf8",
				).split("\0");
				const path = args.find((value) => value.endsWith("/run-hov-router.sh"));
				return path ? fileIdentity(path) : null;
			})(),
		},
		executable: processExecutableIdentity(process.pid, "/proc"),
		...(transactionDir
			? { closure: ownerClosure(fileURLToPath(import.meta.url)) }
			: {}),
	};
	const upstreamBase =
		options.upstreamBase ?? env.HOV_ROUTER_UPSTREAM ?? "http://127.0.0.1:8789";
	const admission = createAdmissionOwner({
		...limits,
		validateRequest: (workerId, message) => {
			const context = contexts.get(`${workerId}/${message.requestId}`);
			return Boolean(
				context &&
					context.deadlineAt === message.deadlineAt &&
					context.workDeadlineAt === message.workDeadlineAt &&
					context.cleanupDeadlineAt === message.cleanupDeadlineAt &&
					sameFair(context.fair, message.fair),
			);
		},
		eligibleActive: (record) =>
			backend.lifecycle === "serving" ||
			(backend.lifecycle === "shutdown" && backend.shutdownAllowsAdmission) ||
			contexts.get(`${record.worker.generation}/${record.requestId}`)
				?.generation === backend.generation,
		eligibleBody: (record) =>
			backend.admitsWithoutGeneration(
				contexts.get(`${record.worker.generation}/${record.requestId}`),
			),
		onFence: (child) => {
			child.kill("SIGKILL");
		},
	});
	const stopFollowingMaxActive = followMaxActiveFile(options, env, {
		setLimits: admission.scheduler.setLimits,
		log,
		intervalMs: options.maxActiveFileIntervalMs,
	});
	const backend = createGuardLifecycle({
		options: {
			...options,
			guardCorrelationSecret: secret,
			lifecycleEnabled: true,
			onStateChange: () => broadcastBinding(),
			onAttached: async (value) => {
				secret = value.correlationSecret;
				epoch++;
				await broadcastBinding();
			},
			beforeFence: async () => {
				epoch++;
				await broadcastBinding();
			},
			controlCommand: async (command) => {
				if (command.command === "worker-status")
					return { ok: true, identity: snapshot().identity };
				if (command.command === "worker-cancel") {
					const path = join(transactionDir, "intent.json");
					const intent = readIntent(transactionDir);
					if (
						intent.manifest.transactionId !== command.transactionId ||
						!["prepared", "worker_ready"].includes(intent.phase) ||
						fileHash(intent.previous.pinPath) !==
							intent.manifest.previousPinHash
					)
						return { ok: false, reason: "unsafe_worker_cancel" };
					await reap(candidate);
					candidate = null;
					durableWrite(path, { ...intent, phase: "rolled_back" });
					return { ok: true };
				}
				if (
					candidate &&
					["begin", "fence", "attach", "prepare"].includes(command.command)
				)
					return { ok: false, reason: "worker_prepare_in_progress" };
				if (command.command === "worker-prepare")
					return prepareWorker(command.artifact, command.manifest);
				if (command.command === "worker-select")
					return selectWorker(command.id);
				if (command.command === "worker-verify") {
					return verifyWorker(command.id);
				}
				if (command.command === "worker-rollback")
					return rollbackWorker(command.id);
				if (command.command === "worker-release")
					return releaseRetiring(command.id);
			},
		},
		env,
		sourceId,
		contexts,
		counters,
		shutdownGraceMs: grace,
		maxQueue: limits.maxQueue,
		upstreamUrl: new URL(upstreamBase),
		runtimeIdentity: options.runtimeIdentity || {
			artifacts: {
				binary: processExecutableIdentity(
					Number(env.GUARD_UPSTREAM_PID),
					"/proc",
				),
			},
		},
		fetchImpl: fetch,
		managedTimingEnabled: env.HOV_ROUTER_MANAGED_TIMING === "1",
		log,
		abortError: failure,
		rotateTransport: () => () => {},
		wakeAdmission: () => {
			admission.scheduler.drainQueue();
			admission.scheduler.drainBodyReaderQueue();
		},
	});
	let cachedIdentity = null;
	let cachedIdentitySelected = null;
	let cachedIdentitySelectedExited = false;
	let cachedIdentityRetiring = null;
	let cachedIdentityRetiringExited = false;
	let cachedIdentityCandidatePid = null;
	let cachedIdentityGeneration = null;
	let cachedIdentityNonce = null;
	let cachedIdentitySourceSha = null;
	let cachedIdentitySecret = null;

	const buildIdentity = (freshFileIdentity) => {
		const candidatePid = candidate?.child?.pid ?? null;
		const selectedExited = selected ? Boolean(selected.exited) : false;
		const retiringExited = retiring ? Boolean(retiring.exited) : false;
		if (
			!freshFileIdentity &&
			cachedIdentity !== null &&
			cachedIdentitySelected === (selected ?? null) &&
			cachedIdentitySelectedExited === selectedExited &&
			cachedIdentityRetiring === (retiring ?? null) &&
			cachedIdentityRetiringExited === retiringExited &&
			cachedIdentityCandidatePid === candidatePid &&
			cachedIdentityGeneration === backend.generation &&
			cachedIdentityNonce === backend.candidateNonce &&
			cachedIdentitySourceSha === backend.backendSourceSha &&
			cachedIdentitySecret === secret
		) {
			return cachedIdentity;
		}
		const selectedArtifact = selected
			? freshFileIdentity
				? (selected.fileIdentity = fileIdentity(selected.path))
				: (selected.fileIdentity ??= fileIdentity(selected.path))
			: null;
		const retiringArtifact = retiring
			? freshFileIdentity
				? (retiring.fileIdentity = fileIdentity(retiring.path))
				: (retiring.fileIdentity ??= fileIdentity(retiring.path))
			: null;
		const identity = {
			owner: {
				...ownerIdentity,
				process: ownerProcessProof,
				binding: bindingIdentity(),
				configHash,
				protocol: CHANNEL,
			},
			candidate: candidate?.child
				? { id: candidate.id, pid: candidate.child.pid }
				: null,
			selected: selected
				? {
						id: selected.id,
						pid: selected.child.pid,
						artifact: selectedArtifact,
						sourceId:
							selected.artifact.sourceSha ||
							selected.artifact.sourceId ||
							sourceId,
						process: workerProcessProof(selected),
						bundle: selected.artifact,
					}
				: null,
			retiring: retiring
				? {
						id: retiring.id,
						pid: retiring.child.pid,
						process: workerProcessProof(retiring),
						artifact: retiringArtifact,
						sourceId:
							retiring.artifact.sourceSha ||
							retiring.artifact.sourceId ||
							sourceId,
					}
				: null,
			backend: {
				sourceId: backend.backendSourceSha,
				generation: backend.generation,
			},
		};
		cachedIdentity = identity;
		cachedIdentitySelected = selected ?? null;
		cachedIdentitySelectedExited = selectedExited;
		cachedIdentityRetiring = retiring ?? null;
		cachedIdentityRetiringExited = retiringExited;
		cachedIdentityCandidatePid = candidatePid;
		cachedIdentityGeneration = backend.generation;
		cachedIdentityNonce = backend.candidateNonce;
		cachedIdentitySourceSha = backend.backendSourceSha;
		cachedIdentitySecret = secret;
		return identity;
	};
	const snapshot = ({ freshFileIdentity = true } = {}) => ({
		state: backend.lifecycle,
		generation: backend.generation,
		epoch,
		candidateNonce: backend.candidateNonce,
		backendSourceSha: backend.backendSourceSha,
		secret,
		replacementIdentity: backend.replacementIdentity,
		shutdownAllowsAdmission: backend.shutdownAllowsAdmission,
		admission: {
			active: admission.scheduler.state.active,
			activeRecoveryWaits: admission.scheduler.state.activeRecoveryWaits,
			bodyReadersActive: admission.scheduler.state.bodyReadersActive,
			reservedBodyReaderBytes:
				admission.scheduler.state.reservedBodyReaderBytes,
			peakReservedBodyReaderBytes:
				admission.scheduler.state.peakReservedBodyReaderBytes,
			peakBodyReaders: admission.scheduler.state.peakBodyReaders,
			peakRecoveryWaits: admission.scheduler.state.peakRecoveryWaits,
		},
		identity: buildIdentity(freshFileIdentity),
	});
	const keyFor = (worker, id) => `${worker.id}/${id}`;
	const completedCounters = {};
	function addCounters(target, source) {
		for (const [key, value] of Object.entries(source || {})) {
			if (typeof value === "number") target[key] = (target[key] || 0) + value;
			else if (value && typeof value === "object")
				addCounters((target[key] ??= {}), value);
		}
		return target;
	}
	let healthSnapshot;
	function readHealth() {
		if (!healthSnapshot)
			healthSnapshot = collectHealth().finally(() => {
				healthSnapshot = null;
			});
		return healthSnapshot;
	}
	async function collectHealth() {
		const aggregate = addCounters({}, completedCounters);
		await Promise.all(
			[...workers.values()].map(async (worker) => {
				try {
					worker.stats = (await worker.peer.request("stats")).counters;
				} catch {
					await reap(worker);
				}
				addCounters(aggregate, worker.stats);
			}),
		);
		const recoveryByScope = aggregate.recoveryByScope;
		Object.assign(aggregate, admission.scheduler.counters, counters);
		if (recoveryByScope) aggregate.recoveryByScope = recoveryByScope;
		const state = admission.scheduler.state;
		return {
			managedWorkers: snapshot().identity,
			backendSourceSha: backend.backendSourceSha,
			lifecycle: backend.lifecycleSnapshot(),
			...state.limits,
			active: state.active,
			queued: admission.scheduler.queue.length,
			bodyReaders: {
				configured: state.limits.maxBodyReaders,
				queueLimit: limits.maxQueue,
				reservationLimitBytes: limits.maxBufferedRequestBodyBytes,
				reservedBytes: state.reservedBodyReaderBytes,
				reservedBytesPeak: state.peakReservedBodyReaderBytes,
				current: state.bodyReadersActive,
				queued: admission.scheduler.bodyReaderQueue.length,
				peak: state.peakBodyReaders,
			},
			recoveryWaits: {
				configured: state.limits.maxRecoveryWaits,
				current: state.activeRecoveryWaits,
				peak: state.peakRecoveryWaits,
			},
			counters: aggregate,
		};
	}
	async function reap(worker) {
		if (!worker || worker.exited) return;
		worker.child.kill("SIGKILL");
		await worker.exit;
	}
	async function broadcastBinding() {
		await Promise.all(
			[...workers.values()].map(async (worker) => {
				try {
					const ack = await worker.peer.request("binding", {
						binding: snapshot(),
					});
					if (ack.epoch !== epoch) throw failure();
					if (backend.lifecycle === "fenced") {
						for (const context of contexts.values())
							if (
								context.worker === worker &&
								context.generation != null &&
								!context.everConsumed
							)
								context.generation = null;
					}
				} catch {
					await reap(worker);
				}
			}),
		);
	}
	async function handle(worker, message) {
		if (
			message?.channel !== CHANNEL ||
			message.type === "reply" ||
			worker.exited
		)
			return;
		try {
			if (JSON.stringify(message).length > 16384)
				throw failure("GUARD_IPC_SIZE");
			if (message.type === "health") {
				worker.peer.reply(message, await readHealth());
				return;
			}
			if (
				!["dispatch", "dispose", "consumed", "reconciled"].includes(
					message.type,
				)
			)
				throw failure("GUARD_IPC_TYPE");
			if (
				typeof message.id !== "string" ||
				!/^[A-Za-z0-9_-]{1,128}$/.test(message.id)
			)
				throw failure("GUARD_IPC_ID");
			const key = keyFor(worker, message.id);
			let context = contexts.get(key);
			if (message.type === "dispose") {
				worker.stats = message.counters;
				clearTimeout(context?.timer);
				context?.controller.abort();
				contexts.delete(key);
				backend.checkRecycle();
				return;
			}
			if (message.type === "consumed" || message.type === "reconciled") {
				if (context?.token === message.token) {
					context.everConsumed = true;
				}
				return;
			}
			if (!context) {
				if (
					contexts.size >= admission.capacity ||
					!Number.isFinite(message.deadlineAt) ||
					!Number.isFinite(message.workDeadlineAt) ||
					!Number.isFinite(message.cleanupDeadlineAt) ||
					message.workDeadlineAt < message.deadlineAt ||
					message.cleanupDeadlineAt < message.workDeadlineAt
				)
					throw failure("GUARD_QUEUE_FULL");
				const controller = new AbortController();
				if (
					!["session", "credential", "anonymous"].includes(
						message.fair?.kind,
					) ||
					typeof message.fair?.value !== "string" ||
					message.fair.value.length > 1024
				)
					throw failure("GUARD_IPC_FAIR");
				context = {
					id: message.id,
					fair: message.fair,
					generation: null,
					worker,
					controller,
					signal: controller.signal,
					deadlineAt: message.deadlineAt,
					workDeadlineAt: message.workDeadlineAt,
					cleanupDeadlineAt: message.cleanupDeadlineAt,
					drainAdmissible: message.drainAdmissible === true,
					ensureBudget() {
						if (controller.signal.aborted || Date.now() >= this.deadlineAt)
							throw failure("GUARD_DEADLINE_EXCEEDED");
					},
					abortRecycle() {
						controller.abort(failure());
						if (worker.child.connected)
							worker.peer.send({ type: "abort", id: message.id });
					},
				};
				contexts.set(key, context);
				context.timer = setTimeout(
					() => controller.abort(failure("GUARD_DEADLINE_EXCEEDED")),
					Math.max(1, Math.min(2147483647, context.deadlineAt - Date.now())),
				);
			}
			if (
				context.deadlineAt !== message.deadlineAt ||
				context.workDeadlineAt !== message.workDeadlineAt ||
				context.cleanupDeadlineAt !== message.cleanupDeadlineAt ||
				!sameFair(context.fair, message.fair)
			)
				throw failure("GUARD_IPC_IDENTITY");
			if (context.pending) throw failure("GUARD_IPC_BUSY");
			context.pending = true;
			try {
				await backend.waitForServing(context);
			} finally {
				context.pending = false;
			}
			context.ensureBudget();
			// No awaited gap between eligibility, generation binding and grant. A
			// delayed delivery/consumption report is still counted by checkRecycle.
			if (
				context.generation != null &&
				context.generation !== backend.generation
			)
				throw failure();
			if (
				context.generation == null &&
				!backend.admitsWithoutGeneration(context)
			)
				throw failure();
			if (message.physical) context.generation ??= backend.generation;
			context.token = randomUUID();
			worker.peer.reply(message, {
				token: context.token,
				generation: context.generation ?? backend.generation,
				epoch,
				binding: snapshot({ freshFileIdentity: false }),
			});
		} catch (error) {
			if (worker.child.connected) worker.peer.reply(message, null, error);
		}
	}
	async function startWorker(artifact = {}) {
		if (workers.size >= 2) throw failure("GUARD_WORKER_LIMIT");
		const id = String(++serial);
		const path =
			artifact.path ||
			env.HOV_ROUTER_WORKER_PATH ||
			options.workerPath ||
			fileURLToPath(new URL("./hov-router-guard-worker.mjs", import.meta.url));
		const identity = fileIdentity(path);
		if (transactionDir && !artifact.closure)
			artifact = workerArtifact(
				path,
				env.HOV_ROUTER_WORKER_SOURCE_SHA || sourceId,
			);
		if (artifact.closure) verifyWorkerClosure(artifact.closure);
		if (artifact.sha256 && artifact.sha256 !== identity?.sha256)
			throw failure("GUARD_WORKER_ARTIFACT");
		// Resolve against the owner's environment before applying the deliberately
		// isolated worker environment. In Node, reuse the actual running runtime.
		const nodeCandidate =
			options.nodeBin ||
			process.env.NODE_BIN ||
			(!process.versions.bun ? process.execPath : "node");
		const resolvedNode = isAbsolute(nodeCandidate)
			? nodeCandidate
			: nodeCandidate.includes("/")
				? resolve(nodeCandidate)
				: (process.env.PATH || "")
						.split(delimiter)
						.map((dir) => resolve(dir, nodeCandidate))
						.find((path) => {
							try {
								accessSync(path, constants.X_OK);
								return true;
							} catch {
								return false;
							}
						});
		if (!resolvedNode) throw failure("GUARD_WORKER_RUNTIME");
		const child = fork(path, [], {
			execPath: resolvedNode,
			stdio: ["ignore", "ignore", "pipe", "ipc"],
			env: { ...env, GUARD_CONTROL_SOCKET: "", GUARD_CONTROL_SECRET: "" },
		});
		const worker = {
			id,
			child,
			path,
			fileIdentity: identity,
			processProof: null,
			artifact: { ...artifact, sha256: identity?.sha256 },
			exited: false,
			transfers: 0,
		};
		workers.set(id, worker);
		worker.exit = new Promise((resolve) =>
			child.once("exit", (code, signal) => {
				addCounters(completedCounters, worker.stats);
				worker.exitCode = code;
				worker.exited = true;
				workers.delete(id);
				worker.peer.close();
				for (const [key, context] of contexts)
					if (context.worker === worker) {
						clearTimeout(context.timer);
						context.controller.abort();
						contexts.delete(key);
					}
				backend.checkRecycle();
				log("guard_worker_exit", { id, code, signal });
				resolve();
				if (selected === worker && !stopping) {
					selected = null;
					Promise.resolve()
						.then(() => {
							if (transactionDir && worker.transactionId) {
								const intent = readIntent(transactionDir);
								if (
									intent.manifest.kind === "worker" &&
									intent.phase === "rolled_back"
								) {
									const previous = intent.previous.worker;
									if (
										fileHash(intent.previous.pinPath) !==
											intent.manifest.previousPinHash ||
										previous.path !== worker.path ||
										previous.sourceSha !== worker.artifact.sourceSha ||
										JSON.stringify(previous.closure) !==
											JSON.stringify(worker.artifact.closure)
									)
										throw failure("GUARD_WORKER_ROLLBACK_PROOF");
									verifyWorkerClosure(previous.closure);
								} else if (intent.manifest.kind === "worker")
									verifyWorkerDecision(
										transactionDir,
										worker.transactionId,
										intent.manifest.binding,
									);
								else
									verifyRetainedWorkerPin(
										env.HOV_ROUTER_PIN_PATH,
										worker.artifact,
									);
							}
							if (transactionDir) verifyWorkerClosure(worker.artifact.closure);
							return startWorker(worker.artifact);
						})
						.then((next) => {
							next.transactionId = worker.transactionId;
							if (!stopping) {
								selected = next;
								return next.peer.request("identity", {
									identity: snapshot().identity,
								});
							} else reap(next);
						})
						.catch((error) => {
							log("guard_worker_restart_failed", { error: error.message });
							options.onFatal?.(error);
						});
				}
			}),
		);
		child.stderr.on("data", (chunk) => {
			if (!options.logger) process.stderr.write(chunk);
		});
		worker.peer = createPeer(child, {
			limit: admission.capacity,
			timeoutMs: options.ipcTimeoutMs || 2000,
			onFailure: () => reap(worker),
		});
		admission.attach(child, id);
		child.on("message", (message) => handle(worker, message));
		const workerOptions = {
			...options,
			upstreamBase,
			guardCorrelationSecret: secret,
			guardPid: process.pid,
			guardPath: env.GUARD_SCRIPT,
			policyPath: env.GUARD_SCRIPT
				? join(dirname(env.GUARD_SCRIPT), "hov-router-guard-policy.mjs")
				: undefined,
			runnerPid: process.ppid,
			sourceId,
		};
		delete workerOptions.controlSocketPath;
		delete workerOptions.controlSecret;
		for (const name of [
			"env",
			"logger",
			"verifyReplacement",
			"onFatal",
			"runtimeIdentity",
		])
			delete workerOptions[name];
		try {
			worker.ready = await worker.peer.request("boot", {
				config: {
					id,
					options: workerOptions,
					limits,
					capacity: admission.capacity,
					ipcTimeoutMs: options.ipcTimeoutMs || 2000,
				},
				binding: snapshot(),
			});
			if (
				worker.ready.id !== id ||
				worker.ready.pid !== child.pid ||
				worker.ready.binding.generation !== backend.generation ||
				worker.ready.binding.candidateNonce !== backend.candidateNonce ||
				worker.ready.binding.backendSourceSha !== backend.backendSourceSha ||
				worker.ready.binding.secret !== secret
			)
				throw failure("GUARD_WORKER_READINESS");
			if (fileIdentity(path)?.sha256 !== identity?.sha256)
				throw failure("GUARD_WORKER_ARTIFACT");
			if (artifact.closure) verifyWorkerClosure(artifact.closure);
			return worker;
		} catch (error) {
			await reap(worker);
			throw error;
		}
	}
	async function prepareWorker(artifact = {}, manifest) {
		if (
			stopping ||
			!selected ||
			candidate ||
			retiring ||
			backend.lifecycle !== "serving" ||
			backend.lifecycleSnapshot().retiring
		)
			return { ok: false, reason: "transition_in_progress" };
		candidate = { preparing: true };
		try {
			if (transactionDir) {
				if (!manifest) throw failure("GUARD_WORKER_MANIFEST_REQUIRED");
				const previous = {
					...JSON.parse(
						readFileSync(join(transactionDir, "runtime.json"), "utf8"),
					),
					owner: processProof(process.pid),
					worker: {
						...selected.artifact,
						path: selected.path,
						...processProof(selected.child.pid),
					},
					binding: bindingIdentity(),
					protocol: CHANNEL,
					configHash,
					pinPath: env.HOV_ROUTER_PIN_PATH,
					pinHash: fileHash(env.HOV_ROUTER_PIN_PATH),
				};
				prepareWorkerTransaction(transactionDir, manifest, previous);
				artifact = manifest.worker;
			}
			candidate = await startWorker(artifact);
			if (transactionDir) {
				const path = join(transactionDir, "intent.json");
				const intent = readIntent(transactionDir);
				if (intent.manifest.transactionId !== manifest.transactionId)
					throw failure("GUARD_WORKER_TRANSACTION_CHANGED");
				candidate.transactionId = manifest.transactionId;
				durableWrite(path, {
					...intent,
					phase: "worker_ready",
					worker: {
						...candidate.artifact,
						id: candidate.id,
						path: candidate.path,
						...processProof(candidate.child.pid),
					},
				});
			}
			return {
				ok: true,
				id: candidate.id,
				identity: transactionDir
					? {
							pid: candidate.child.pid,
							generation: backend.generation,
							transactionId: candidate.transactionId,
						}
					: candidate.ready,
			};
		} catch (error) {
			if (candidate?.child) await reap(candidate);
			candidate = null;
			return { ok: false, reason: error.code || error.message };
		}
	}
	function selectWorker(id) {
		if (
			stopping ||
			candidate?.id !== id ||
			candidate.exited ||
			retiring ||
			backend.lifecycle !== "serving" ||
			backend.lifecycleSnapshot().retiring
		)
			return { ok: false, reason: "invalid_selection" };
		if (transactionDir) {
			try {
				const intent = verifyWorkerDecision(
					transactionDir,
					candidate.transactionId,
					bindingIdentity(),
				);
				if (
					!processExists(intent.worker.pid, intent.worker.startTime) ||
					intent.worker.pid !== candidate.child.pid
				)
					throw failure("GUARD_WORKER_PROCESS_CHANGED");
				durableWrite(join(transactionDir, "intent.json"), {
					...intent,
					phase: "worker_selected",
				});
			} catch (error) {
				return { ok: false, reason: error.message };
			}
		}
		retiring = selected;
		selected = candidate;
		candidate = null;
		if (retiring) {
			const old = retiring;
			old.peer.request("retiring", { value: true }).catch(() => reap(old));
		}
		for (const worker of workers.values())
			worker.peer
				.request("identity", { identity: snapshot().identity })
				.catch(() => reap(worker));
		return { ok: true, id: selected.id };
	}
	async function rollbackWorker(id) {
		if (
			!retiring ||
			retiring.id !== id ||
			retiring.exited ||
			backend.lifecycle !== "serving"
		)
			return { ok: false, reason: "invalid_rollback" };
		if (transactionDir) {
			const intent = readIntent(transactionDir);
			if (intent.previous.worker.pid !== retiring.child.pid)
				return { ok: false, reason: "original_worker_changed" };
			recordWorkerPhase(
				transactionDir,
				selected.transactionId,
				intent.phase,
				"rolled_back",
			);
		}
		const old = retiring;
		await old.peer.request("retiring", { value: false });
		if (old.exited || backend.lifecycle !== "serving")
			return { ok: false, reason: "rollback_superseded" };
		retiring = selected;
		selected = old;
		await retiring.peer.request("retiring", { value: true });
		for (const worker of workers.values())
			await worker.peer.request("identity", { identity: snapshot().identity });
		if (transactionDir) await releaseRetiring(retiring.id);
		return { ok: true, id };
	}
	async function releaseRetiring(id) {
		if (retiring?.id !== id) return { ok: false, reason: "invalid_retiring" };
		if (transactionDir) {
			const intent = readIntent(transactionDir);
			if (intent.phase !== "rolled_back")
				recordWorkerPhase(
					transactionDir,
					selected.transactionId,
					"worker_verified",
					"attached",
				);
			else if (
				fileHash(intent.previous.pinPath) !== intent.manifest.previousPinHash ||
				!processExists(
					intent.previous.worker.pid,
					intent.previous.worker.startTime,
				)
			)
				throw new Error("rollback release proof unavailable");
		}
		const worker = retiring;
		// This ACK follows every context registration emitted for requests parsed
		// before retirement, including requests still waiting on owner admission.
		try {
			await worker.peer.request("retiring", { value: true });
		} catch {
			await reap(worker);
			if (retiring === worker) retiring = null;
			return { ok: true, id };
		}
		const maybeStop = () => {
			if ([...contexts.values()].some((context) => context.worker === worker))
				return;
			clearInterval(worker.releaseTimer);
			worker.child.kill("SIGTERM");
		};
		worker.releaseTimer = setInterval(maybeStop, 20);
		worker.releaseTimer.unref();
		worker.exit.then(() => {
			clearInterval(worker.releaseTimer);
			if (retiring === worker) retiring = null;
		});
		maybeStop();
		return { ok: true, id };
	}
	async function verifyWorker(id) {
		if (!selected || selected.id !== id || selected.exited)
			return { ok: false, reason: "selected_worker_unavailable" };
		await selected.peer.request("stats");
		if (transactionDir)
			recordWorkerPhase(
				transactionDir,
				selected.transactionId,
				"worker_selected",
				"worker_verified",
			);
		return { ok: true, id };
	}
	const transfer = (origin) => (socket) => {
		const worker = selected;
		if (
			stopping ||
			!worker ||
			worker.exited ||
			worker.transfers >= admission.capacity
		) {
			socket.destroy();
			return;
		}
		worker.transfers++;
		worker.peer
			.request("socket", { origin, acceptedAt: Date.now() }, socket)
			.catch(() => {
				socket.destroy();
				return reap(worker);
			})
			.finally(() => {
				worker.transfers--;
				socket.destroy();
			});
	};
	// Match http.createServer's default TCP_NODELAY so transferred keep-alive
	// sockets do not hit Linux's 40ms Nagle + delayed-ACK stall between headers
	// and streamed body chunks.
	const server = net.createServer(
		{ pauseOnConnect: true, noDelay: true },
		transfer("public"),
	);
	const privatePath =
		options.privateSocketPath || env.HOV_ROUTER_TAILSCALE_SOCKET;
	const privateServer = privatePath
		? net.createServer({ pauseOnConnect: true }, transfer("private"))
		: null;
	const listeners = [server, privateServer, backend.controlServer].filter(
		Boolean,
	);
	async function listen() {
		try {
			let coldRecovery;
			if (transactionDir) {
				try {
					const intent = readIntent(transactionDir);
					if (
						intent.manifest.kind === "worker" &&
						!workerBootstrapSupersedes(transactionDir, {
							binary: env.HOV_ROUTER_BIN,
							sourceSha: env.HOV_ROUTER_SOURCE_SHA,
							schemaDigest: env.HOV_ROUTER_SCHEMA_DIGEST,
							pinPath: env.HOV_ROUTER_PIN_PATH,
						})
					) {
						const hash = fileHash(intent.previous.pinPath);
						if (
							hash === intent.manifest.previousPinHash &&
							["prepared", "worker_ready", "rolled_back"].includes(intent.phase)
						)
							coldRecovery = { action: "start_previous" };
						else {
							verifyWorkerDecision(
								transactionDir,
								intent.manifest.transactionId,
								intent.manifest.binding,
							);
							coldRecovery = { action: "start_candidate" };
						}
					}
				} catch (error) {
					if (error.code !== "ENOENT") throw error;
				}
			}
			selected = await startWorker();
			if (transactionDir) {
				try {
					const intent = readIntent(transactionDir);
					if (intent.manifest.kind === "worker") {
						if (coldRecovery?.action === "start_candidate") {
							selected.transactionId = intent.manifest.transactionId;
							durableWrite(join(transactionDir, "intent.json"), {
								...intent,
								phase: "attached",
							});
						} else if (coldRecovery?.action === "start_previous")
							durableWrite(join(transactionDir, "intent.json"), {
								...intent,
								phase: "rolled_back",
							});
					}
				} catch (error) {
					if (error.code !== "ENOENT") throw error;
				}
			}
			await selected.peer.request("identity", {
				identity: snapshot().identity,
			});
			const bind = (listener, ...args) =>
				new Promise((resolve, reject) => {
					const onListening = () => {
						listener.off("error", onError);
						resolve();
					};
					const onError = (error) => {
						listener.off("listening", onListening);
						reject(error);
					};
					listener.once("error", onError);
					listener.listen(...args, onListening);
				});
			// systemd can keep a copy of a listener while the unit restarts
			// (FileDescriptorStoreMax= in the pin), so new connections wait in its
			// queue for the next guard instead of being refused (#1101). It gives the
			// copies to the runner, and the runner's children inherit them.
			const heldListener = (name) => {
				if (env.LISTEN_PID !== String(process.ppid)) return null;
				const index = (env.LISTEN_FDNAMES ?? "")
					.split(":")
					.slice(0, Number(env.LISTEN_FDS) || 0)
					.indexOf(name);
				return index < 0 ? null : 3 + index;
			};
			const notifySystemd = (args, ...fds) =>
				new Promise((resolve) => {
					const child = spawn("systemd-notify", args, {
						env,
						stdio: ["ignore", "ignore", "ignore", ...fds],
						timeout: 5000,
					});
					child.once("error", () => resolve(false));
					child.once("exit", (code) => resolve(code === 0));
				});
			// Takes `name` over from the last guard when it is still the listener
			// wanted, and otherwise opens it here and hands systemd a copy.
			const listenHeld = async (listener, name, wanted, open) => {
				if (stopping) throw failure("GUARD_STOPPING");
				const fd = heldListener(name);
				if (fd !== null) {
					try {
						await bind(listener, { fd, backlog: LISTEN_BACKLOG });
						if (wanted()) return "inherited";
						await new Promise((resolve) => listener.close(resolve));
					} catch {
						// Not a listener after all; open one as on a first start.
					}
				}
				// A copy the runner was not given is from a guard that died in this
				// runner's lifetime. It would keep the address taken, so it goes first.
				if (env.NOTIFY_SOCKET)
					await notifySystemd(["FDSTOREREMOVE=1", `FDNAME=${name}`]);
				for (const until = Date.now() + 2000; ; ) {
					if (stopping) throw failure("GUARD_STOPPING");
					try {
						await open();
						break;
					} catch (error) {
						// systemd closes the copy a moment after it drops it.
						if (
							!env.NOTIFY_SOCKET ||
							error.code !== "EADDRINUSE" ||
							Date.now() >= until
						)
							throw error;
						await new Promise((resolve) => setTimeout(resolve, 50));
					}
				}
				const held =
					env.NOTIFY_SOCKET &&
					(await notifySystemd(
						["--fd=3", `--fdname=${name}`],
						listener._handle.fd,
					));
				return held ? "held" : "not_held";
			};
			let privateAcrossRestarts;
			if (privateServer) {
				const parent = lstatSync(dirname(privatePath));
				const target = () => lstatSync(privatePath, { throwIfNoEntry: false });
				if (
					!isAbsolute(privatePath) ||
					Buffer.byteLength(privatePath) > 107 ||
					!parent.isDirectory() ||
					parent.uid !== process.geteuid() ||
					(parent.mode & 0o7777) !== 0o700 ||
					target()?.isSocket() === false
				)
					throw new Error(
						"Tailscale socket requires a private owned 0700 directory and a path that is unused or a socket",
					);
				// A listener cannot tell which path leads to it, so a symlink beside
				// the socket records the pair: an inherited listener is only taken
				// over when the path still leads to it.
				const marker = join(dirname(privatePath), ".held");
				const pair = () =>
					`${fstatSync(privateServer._handle.fd).ino}-${target()?.ino}`;
				const leadsHere = () => {
					try {
						return readlinkSync(marker) === pair();
					} catch {
						return false;
					}
				};
				privateAcrossRestarts = await listenHeld(
					privateServer,
					HELD_PRIVATE,
					leadsHere,
					async () => {
						if (target() && (await accepts(privatePath)))
							throw failure("EADDRINUSE");
						// A listener that closes unlinks the path it was bound to. Bound
						// beside it and renamed, the path stays for systemd's copy.
						const path = env.NOTIFY_SOCKET
							? join(dirname(privatePath), ".new")
							: privatePath;
						rmSync(path, { force: true });
						await bind(privateServer, { path, backlog: LISTEN_BACKLOG });
						chmodSync(path, 0o600);
						if (path === privatePath) return;
						renameSync(path, privatePath);
						rmSync(marker, { force: true });
						symlinkSync(pair(), marker);
					},
				);
			} else if (heldListener(HELD_PRIVATE) !== null) {
				// The Tailscale socket was turned off: nothing will serve it again.
				await notifySystemd(["FDSTOREREMOVE=1", `FDNAME=${HELD_PRIVATE}`]);
			}
			if (backend.controlServer) {
				await bind(backend.controlServer, backend.controlSocketPath);
				chmodSync(backend.controlSocketPath, 0o600);
			}
			const port = number("listenPort", "GUARD_PORT", 8788);
			const host = options.listenHost ?? env.GUARD_HOST ?? "127.0.0.1";
			const acrossRestarts = await listenHeld(
				server,
				HELD_PUBLIC,
				() => server.address()?.port === port,
				() => bind(server, { port, host, backlog: LISTEN_BACKLOG }),
			);
			log("guard_listening", {
				...server.address(),
				acrossRestarts,
				privateAcrossRestarts,
			});
			return server.address();
		} catch (error) {
			await shutdown("startup");
			throw error;
		}
	}
	let shutdownPromise;
	function shutdown(signal) {
		return (shutdownPromise ??= (async () => {
			stopping = true;
			backend.shutdown();
			for (const listener of listeners) listener.close();
			await broadcastBinding();
			const live = [...workers.values()];
			for (const worker of live) worker.peer.send({ type: "stop" });
			let forced = false;
			const timer = setTimeout(() => {
				forced = true;
				for (const worker of live) worker.child.kill("SIGKILL");
			}, grace);
			await Promise.all(live.map((worker) => worker.exit));
			clearTimeout(timer);
			stopFollowingMaxActive();
			forced ||= live.some((worker) => worker.exitCode !== 0);
			log("guard_shutdown_terminal", {
				signal,
				outcome: forced ? "forced" : "natural",
				exitStatus: forced ? 70 : 0,
			});
			return {
				outcome: forced ? "forced" : "natural",
				exitStatus: forced ? 70 : 0,
			};
		})());
	}
	return {
		listen,
		shutdown,
		server,
		prepareWorker,
		selectWorker,
		verifyWorker,
		rollbackWorker,
		releaseRetiring,
		recycle: {
			begin: (generation) => {
				if (candidate)
					return Promise.resolve({
						ok: false,
						reason: "worker_prepare_in_progress",
					});
				return backend.beginRecycle(generation);
			},
			fence: async (generation) => {
				if (candidate)
					return { ok: false, reason: "worker_prepare_in_progress" };
				return backend.fenceReplacement(generation);
			},
			attach: (value) => backend.attachReplacement(value),
			retire: backend.retireGeneration,
		},
		state: {
			get selected() {
				return selected?.id;
			},
			get workers() {
				return [...workers.values()].map((worker) => ({
					id: worker.id,
					pid: worker.child.pid,
				}));
			},
			get lifecycle() {
				return backend.lifecycleSnapshot();
			},
			get active() {
				return admission.scheduler.state.active;
			},
			get contextCount() {
				return contexts.size;
			},
			get bodyReaders() {
				return {
					active: admission.scheduler.state.bodyReadersActive,
					reservedBytes: admission.scheduler.state.reservedBodyReaderBytes,
				};
			},
		},
	};
}

export function runManagedGuard() {
	const guard = createManagedGuard({
		onFatal: () => guard.shutdown("fatal").then(() => process.exit(1)),
	});
	guard.listen().catch((error) => {
		console.error(error);
		process.exit(1);
	});
	for (const signal of ["SIGTERM", "SIGINT"])
		process.on(signal, () =>
			guard.shutdown(signal).then((result) => process.exit(result.exitStatus)),
		);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
	runManagedGuard();
