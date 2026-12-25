// Shared backend lifecycle authority. Context disposal, not active leases, ends retirement.
import { timingSafeEqual } from "node:crypto";
import { readFileSync, readdirSync, readlinkSync } from "node:fs";
import net from "node:net";
import { MANAGED_TIMING_VERSION } from "./hov-router-managed-timing.mjs";
import {
	fileIdentity,
	processExecutableIdentity,
	matchesPinnedSourceId,
	decodeGuardCorrelationSecret,
	createGuardCorrelationSigner,
} from "./hov-router-guard-identity.mjs";

export function createGuardLifecycle({
	options,
	env,
	sourceId,
	contexts,
	counters,
	shutdownGraceMs,
	maxQueue,
	upstreamUrl,
	runtimeIdentity,
	fetchImpl,
	managedTimingEnabled,
	log,
	rotateTransport,
	wakeAdmission,
	abortError,
}) {
	const controlSocketPath =
		options.controlSocketPath ?? env.GUARD_CONTROL_SOCKET;
	const controlSecret = options.controlSecret ?? env.GUARD_CONTROL_SECRET;
	const lifecycleEnabled = Boolean(
		options.lifecycleEnabled || controlSocketPath,
	);
	if (controlSocketPath && !decodeGuardCorrelationSecret(controlSecret)) {
		throw new Error("private guard control requires a 32-byte credential");
	}
	let signGuardCorrelation = createGuardCorrelationSigner(
		options.guardCorrelationSecret ?? env.HOV_ROUTER_GUARD_CORRELATION_SECRET,
	);
	let candidateNonce = env.HOV_ROUTER_MANAGED_CANDIDATE_NONCE || "";
	let backendSourceSha = env.HOV_ROUTER_SOURCE_SHA || sourceId;
	let timingSecret = decodeGuardCorrelationSecret(
		options.guardCorrelationSecret ?? env.HOV_ROUTER_GUARD_CORRELATION_SECRET,
	);
	let lifecycle = "serving";
	let shutdownAllowsAdmission = false;
	let generation = Number(
		options.initialGeneration ?? env.HOV_ROUTER_MANAGED_GENERATION ?? 1,
	);
	if (!Number.isSafeInteger(generation) || generation < 1)
		throw new Error("invalid backend generation");
	const lifecycleWaiters = new Set();
	let recyclePending = null;
	let recycleTimer = null;
	let attaching = false;
	let replacementIdentity = null;
	let preparedTransaction = null;
	let lastRecycleOutcome = null;
	// Overlap handoff: "fenced" holds new admission while the quiesced backend
	// releases its listener and the replacement boots. The retiring record
	// outlives the fence: that generation's dispatched requests keep running
	// against the old process until they finish or the grace budget aborts them.
	let fence = null;
	let retiring = null;
	let lastRetireOutcome = null;
	const controlSockets = new Set();
	const dispatchedIn = (target) =>
		[...contexts.values()].filter((c) => c.generation === target).length;
	const lifecycleSnapshot = () => ({
		state: lifecycle,
		generation,
		waiting: lifecycleWaiters.size,
		dispatched: [...contexts.values()].filter((c) => c.generation != null)
			.length,
		lastRecycleOutcome,
		retiring: retiring
			? {
					generation: retiring.generation,
					dispatched: dispatchedIn(retiring.generation),
				}
			: null,
		lastRetireOutcome,
	});
	function lifecycleError(code = "GUARD_RECYCLE_UNAVAILABLE") {
		const error = new Error("upstream replacement in progress");
		error.code = code;
		return error;
	}
	function finishRecycle(outcome) {
		if (!recyclePending) return;
		clearTimeout(recycleTimer);
		lastRecycleOutcome = outcome;
		if (lifecycle !== "shutdown") lifecycle = "absent";
		const pending = recyclePending;
		recyclePending = null;
		log("guard_recycle_drained", { generation, outcome });
		pending.resolve({ ok: true, generation, outcome });
	}
	function checkRecycle() {
		// Only the current generation: a retiring one has its own budget.
		if (lifecycle === "draining" && dispatchedIn(generation) === 0)
			finishRecycle("natural");
		if (retiring && dispatchedIn(retiring.generation) === 0)
			finishRetire("natural");
	}
	function finishRetire(outcome) {
		if (!retiring) return;
		clearTimeout(retiring.timer);
		const done = retiring;
		retiring = null;
		lastRetireOutcome = { generation: done.generation, outcome };
		done.releaseTransport?.();
		log("guard_retire_drained", lastRetireOutcome);
		done.resolve({ ok: true, ...lastRetireOutcome });
	}
	function fenceReplacement(requestedGeneration) {
		if (
			!lifecycleEnabled ||
			requestedGeneration !== generation ||
			lifecycle !== "serving"
		)
			return { ok: false, reason: "invalid_generation_or_state" };
		if (retiring) return { ok: false, reason: "retire_in_progress" };
		lifecycle = "fenced";
		if (options.beforeFence)
			return Promise.resolve(options.beforeFence()).then(() =>
				lifecycle === "fenced"
					? finishFence()
					: { ok: false, reason: "fence_superseded" },
			);
		return finishFence();
	}
	function finishFence() {
		fence = { generation, identity: oldIdentity };
		counters.retires += 1;
		let resolve;
		const promise = new Promise((done) => {
			resolve = done;
		});
		const record = {
			generation,
			promise,
			resolve,
			releaseTransport: rotateTransport(),
		};
		record.timer = setTimeout(() => {
			for (const context of contexts.values()) {
				if (context.generation === record.generation) {
					counters.retireForcedRequests += 1;
					context.abortRecycle();
				}
			}
			finishRetire("forced");
		}, shutdownGraceMs);
		record.timer.unref?.();
		retiring = record;
		log("guard_fence", lifecycleSnapshot());
		checkRecycle();
		return { ok: true, generation };
	}
	function retireGeneration(requestedGeneration) {
		if (lifecycleEnabled && retiring?.generation === requestedGeneration)
			return retiring.promise;
		if (
			lifecycleEnabled &&
			lastRetireOutcome?.generation === requestedGeneration
		)
			return Promise.resolve({ ok: true, ...lastRetireOutcome });
		return Promise.resolve({
			ok: false,
			reason: "invalid_generation_or_state",
		});
	}
	function beginRecycle(requestedGeneration) {
		if (
			!lifecycleEnabled ||
			requestedGeneration !== generation ||
			!["serving", "draining"].includes(lifecycle)
		) {
			return Promise.resolve({
				ok: false,
				reason: "invalid_generation_or_state",
			});
		}
		if (recyclePending) return recyclePending.promise;
		lifecycle = "draining";
		options.onStateChange?.();
		counters.recycles += 1;
		let resolve;
		const promise = new Promise((done) => {
			resolve = done;
		});
		recyclePending = { promise, resolve };
		log("guard_recycle_begin", lifecycleSnapshot());
		// Existing dispatched requests own the old generation until final cleanup,
		// including trusted recovery sleeps. Never replay them on a replacement.
		recycleTimer = setTimeout(() => {
			for (const context of contexts.values()) {
				if (context.generation === generation) {
					counters.recycleForcedRequests += 1;
					context.abortRecycle();
				}
			}
			finishRecycle("forced");
		}, shutdownGraceMs);
		recycleTimer.unref?.();
		checkRecycle();
		return promise;
	}
	function admitsWithoutGeneration(context) {
		return (
			lifecycle === "serving" ||
			(lifecycle === "shutdown" && shutdownAllowsAdmission) ||
			(lifecycle === "draining" && context?.drainAdmissible === true)
		);
	}
	function waitForServing(context) {
		context.ensureBudget();
		if (context.generation != null) {
			// A retiring generation's backend has released its listener: a retry
			// would reach whichever process owns the port next.
			if (
				context.generation === generation &&
				context.generation !== retiring?.generation &&
				["serving", "draining", "shutdown"].includes(lifecycle)
			)
				return Promise.resolve();
			return Promise.reject(lifecycleError());
		}
		if (admitsWithoutGeneration(context)) return Promise.resolve();
		if (lifecycle === "shutdown") return Promise.reject(lifecycleError());
		if (lifecycleWaiters.size >= maxQueue) {
			counters.recycleQueueFull += 1;
			return Promise.reject(lifecycleError("GUARD_RECYCLE_QUEUE_FULL"));
		}
		counters.recycleQueued += 1;
		return new Promise((resolve, reject) => {
			const entry = {
				finish(error) {
					lifecycleWaiters.delete(entry);
					context.signal.removeEventListener("abort", abort);
					if (error) reject(error);
					else resolve();
				},
			};
			const abort = () => entry.finish(context.signal.reason || abortError());
			lifecycleWaiters.add(entry);
			context.signal.addEventListener("abort", abort, { once: true });
			if (context.signal.aborted) abort();
		});
	}
	function procStartTime(pid) {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		const marker = stat.lastIndexOf(") ");
		const identity = stat.slice(marker + 2).split(" ")[19];
		if (marker < 0 || !/^\d+$/.test(identity))
			throw new Error("ambiguous process identity");
		return identity;
	}
	const initialUpstreamPid = Number(env.GUARD_UPSTREAM_PID);
	let oldIdentity =
		Number.isSafeInteger(initialUpstreamPid) && initialUpstreamPid > 1
			? {
					pid: initialUpstreamPid,
					startTime: procStartTime(initialUpstreamPid),
				}
			: null;
	async function verifyReplacement(candidate) {
		if (
			!Number.isSafeInteger(candidate.pid) ||
			candidate.pid <= 1 ||
			!/^\d+$/.test(candidate.startTime || "")
		)
			throw new Error("invalid identity");
		let quiescedPid = null;
		if (oldIdentity) {
			let oldStart;
			try {
				oldStart = procStartTime(oldIdentity.pid);
			} catch (error) {
				if (error.code !== "ENOENT") throw error;
			}
			if (oldStart === oldIdentity.startTime) {
				// Only the fenced backend may outlive its replacement's start, and
				// only once it has released the listener (checked below).
				if (
					lifecycle !== "fenced" ||
					fence?.identity?.pid !== oldIdentity.pid ||
					fence.identity.startTime !== oldIdentity.startTime
				)
					throw new Error("previous upstream still exists");
				quiescedPid = oldIdentity.pid;
			}
		}
		// A matching health document alone is insufficient: the verified process
		// must actually own the pinned listener, not merely coexist with it.
		const portHex = Number(upstreamUrl.port || 80)
			.toString(16)
			.toUpperCase()
			.padStart(4, "0");
		const listenerInodes = readFileSync("/proc/net/tcp", "utf8")
			.split("\n")
			.slice(1)
			.map((line) => line.trim().split(/\s+/))
			.filter(
				(fields) => fields[1] === `0100007F:${portHex}` && fields[3] === "0A",
			)
			.map((fields) => fields[9]);
		const ownsListener = (pid) =>
			readdirSync(`/proc/${pid}/fd`).some((fd) => {
				try {
					const link = readlinkSync(`/proc/${pid}/fd/${fd}`);
					return listenerInodes.some((inode) => link === `socket:[${inode}]`);
				} catch {
					return false;
				}
			});
		if (!ownsListener(candidate.pid))
			throw new Error("replacement does not own listener");
		if (quiescedPid != null && ownsListener(quiescedPid))
			throw new Error("previous upstream still owns listener");
		const artifact = processExecutableIdentity(candidate.pid, "/proc");
		if (
			procStartTime(candidate.pid) !== candidate.startTime ||
			!artifact?.sha256 ||
			artifact.sha256 !==
				(preparedTransaction
					? candidate.rollback
						? preparedTransaction.previousHash
						: preparedTransaction.candidateHash
					: replacementIdentity?.sha256 ||
						runtimeIdentity.artifacts.binary?.sha256)
		)
			throw new Error("replacement executable identity mismatch");
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), 2000);
		try {
			const probe = await fetchImpl(new URL("/health", upstreamUrl), {
				signal: controller.signal,
				redirect: "manual",
			});
			if (probe.status !== 200) throw new Error("replacement not ready");
			const reader = probe.body.getReader();
			const chunks = [];
			let bytes = 0;
			try {
				while (true) {
					const { value, done } = await reader.read();
					if (done) break;
					bytes += value.length;
					if (bytes > 65536) throw new Error("health response too large");
					chunks.push(value);
				}
			} finally {
				await reader.cancel().catch(() => {});
			}
			const health = JSON.parse(Buffer.concat(chunks).toString());
			if (
				!health.git_sha ||
				!matchesPinnedSourceId(
					health.git_sha,
					preparedTransaction
						? candidate.rollback
							? preparedTransaction.previousSourceSha
							: preparedTransaction.candidateSourceSha
						: backendSourceSha,
				) ||
				(managedTimingEnabled &&
					(health.managedIngress?.generation !== candidate.generation ||
						health.managedIngress?.candidateNonce !==
							candidate.candidateNonce ||
						health.managedIngress?.timingContract !== MANAGED_TIMING_VERSION ||
						health.managedIngress?.schemaDigest !==
							env.HOV_ROUTER_SCHEMA_DIGEST)) ||
				procStartTime(candidate.pid) !== candidate.startTime
			)
				throw new Error("replacement health identity mismatch");
			return {
				pid: candidate.pid,
				startTime: candidate.startTime,
				...artifact,
			};
		} finally {
			clearTimeout(timer);
		}
	}
	function prepareReplacement(manifest) {
		if (
			!lifecycleEnabled ||
			lifecycle !== "serving" ||
			preparedTransaction ||
			manifest?.expectedGeneration !== generation ||
			!/^[0-9a-f]{64}$/.test(manifest.candidateHash || "") ||
			!/^[0-9a-f]{40}$/.test(manifest.candidateSourceSha || "") ||
			!/^[0-9a-f]{32}$/.test(manifest.candidateNonce || "") ||
			manifest.schemaDigest !== env.HOV_ROUTER_SCHEMA_DIGEST ||
			!manifest.intentPath ||
			!manifest.pinPath
		)
			return { ok: false, reason: "invalid_transaction" };
		try {
			const journal = JSON.parse(readFileSync(manifest.intentPath, "utf8"));
			if (
				journal.phase !== "prepared" ||
				journal.manifest.transactionId !== manifest.transactionId ||
				journal.manifest.candidateHash !== manifest.candidateHash ||
				fileIdentity(manifest.pinPath)?.sha256 !== manifest.previousPinHash ||
				fileIdentity(manifest.candidateBinary)?.sha256 !==
					manifest.candidateHash
			)
				throw new Error("identity mismatch");
			preparedTransaction = {
				...manifest,
				previousSourceSha: backendSourceSha,
				previousHash:
					replacementIdentity?.sha256 ||
					runtimeIdentity.artifacts.binary?.sha256,
			};
			return { ok: true, generation };
		} catch {
			return { ok: false, reason: "verification_failed" };
		}
	}
	async function attachReplacement(candidate) {
		const attachFrom = lifecycle;
		if (
			!lifecycleEnabled ||
			!(
				attachFrom === "absent" ||
				(attachFrom === "fenced" && fence?.generation === generation)
			) ||
			attaching ||
			candidate?.generation !== generation + 1 ||
			!decodeGuardCorrelationSecret(candidate.correlationSecret)
		)
			return { ok: false, reason: "invalid_generation_or_state" };
		if (preparedTransaction) {
			try {
				const journal = JSON.parse(
					readFileSync(preparedTransaction.intentPath, "utf8"),
				);
				if (
					candidate.transactionId !== preparedTransaction.transactionId ||
					candidate.candidateNonce !== preparedTransaction.candidateNonce ||
					journal.manifest.transactionId !== candidate.transactionId ||
					journal.phase !==
						(candidate.rollback ? "rolled_back" : "committed") ||
					fileIdentity(preparedTransaction.pinPath)?.sha256 !==
						(candidate.rollback
							? preparedTransaction.previousPinHash
							: preparedTransaction.candidatePinHash)
				)
					return { ok: false, reason: "pin_or_transaction_not_committed" };
			} catch {
				return { ok: false, reason: "transaction_unavailable" };
			}
		}
		attaching = true;
		try {
			const identity = await (options.verifyReplacement || verifyReplacement)(
				candidate,
			);
			if (!identity || lifecycle !== attachFrom)
				return { ok: false, reason: "verification_superseded" };
			replacementIdentity = identity;
			oldIdentity = identity;
			fence = null;
			generation = candidate.generation;
			backendSourceSha = preparedTransaction
				? candidate.rollback
					? preparedTransaction.previousSourceSha
					: preparedTransaction.candidateSourceSha
				: backendSourceSha;
			preparedTransaction = null;
			candidateNonce = candidate.candidateNonce || candidateNonce;
			timingSecret = decodeGuardCorrelationSecret(candidate.correlationSecret);
			signGuardCorrelation = createGuardCorrelationSigner(
				candidate.correlationSecret,
			);
			lifecycle = "serving";
			log("guard_recycle_attached", { generation, upstreamPid: identity.pid });
			for (const entry of [...lifecycleWaiters]) entry.finish();
			wakeAdmission();
			await options.onAttached?.(candidate);
			return { ok: true, generation };
		} catch {
			log("guard_recycle_verification_failed", {
				generation: candidate.generation,
			});
			return { ok: false, reason: "verification_failed" };
		} finally {
			attaching = false;
		}
	}
	const controlServer = controlSocketPath
		? net.createServer((socket) => {
				if (controlSockets.size >= 4) {
					socket.destroy();
					return;
				}
				controlSockets.add(socket);
				socket.on("error", () => {});
				// Absolute, not an idle timer: trickled bytes must not reserve all
				// private control slots and prevent a watchdog transition.
				let controlTimer = setTimeout(() => socket.destroy(), 2000);
				socket.on("close", () => {
					clearTimeout(controlTimer);
					controlSockets.delete(socket);
				});
				let input = "";
				let handled = false;
				socket.on("data", async (chunk) => {
					if (handled) return;
					input += chunk.toString();
					if (input.length > 4096) {
						socket.destroy();
						return;
					}
					if (!input.includes("\n")) return;
					handled = true;
					let command;
					try {
						command = JSON.parse(input);
					} catch {
						socket.end(JSON.stringify({ ok: false }));
						return;
					}
					if (
						!command ||
						typeof command !== "object" ||
						Array.isArray(command)
					) {
						socket.end(
							JSON.stringify({ ok: false, reason: "invalid_command" }),
						);
						return;
					}
					const token = Buffer.from(String(command.secret || ""));
					const expected = Buffer.from(controlSecret);
					if (
						token.length !== expected.length ||
						!timingSafeEqual(token, expected)
					) {
						socket.end(JSON.stringify({ ok: false, reason: "unauthorized" }));
						return;
					}
					clearTimeout(controlTimer);
					controlTimer = setTimeout(
						() => socket.destroy(),
						shutdownGraceMs + 5000,
					);
					const extension = await options.controlCommand?.(command);
					const result =
						extension ??
						(command.command === "prepare"
							? prepareReplacement(command.manifest)
							: command.command === "begin"
								? await beginRecycle(command.generation)
								: command.command === "fence"
									? await fenceReplacement(command.generation)
									: command.command === "retire"
										? await retireGeneration(command.generation)
										: command.command === "verify"
											? await verifyReplacement(command)
													.then((identity) => ({ ok: true, identity }))
													.catch(() => ({
														ok: false,
														reason: "verification_failed",
													}))
											: command.command === "attach"
												? await attachReplacement(command)
												: { ok: false, reason: "unknown_command" });
					socket.end(JSON.stringify(result));
				});
			})
		: null;

	function shutdown() {
		shutdownAllowsAdmission = lifecycle === "serving";
		lifecycle = "shutdown";
		// Terminal shutdown may finish already-admitted work on a serving
		// generation, but must never reopen a maintenance barrier onto an
		// absent or not-yet-verified replacement.
		if (!shutdownAllowsAdmission) {
			for (const context of contexts.values()) {
				if (context.generation == null) context.abortRecycle();
			}
		}
		finishRecycle("shutdown");
		for (const entry of [...lifecycleWaiters]) entry.finish(lifecycleError());
		wakeAdmission();
		controlServer?.close();
		for (const socket of controlSockets) socket.destroy();
	}
	return {
		get lifecycle() {
			return lifecycle;
		},
		get generation() {
			return generation;
		},
		get shutdownAllowsAdmission() {
			return shutdownAllowsAdmission;
		},
		get candidateNonce() {
			return candidateNonce;
		},
		get backendSourceSha() {
			return backendSourceSha;
		},
		get timingSecret() {
			return timingSecret;
		},
		get replacementIdentity() {
			return replacementIdentity;
		},
		signCorrelation: (...args) => signGuardCorrelation(...args),
		lifecycleSnapshot,
		lifecycleError,
		checkRecycle,
		admitsWithoutGeneration,
		waitForServing,
		beginRecycle,
		attachReplacement,
		fenceReplacement,
		retireGeneration,
		prepareReplacement,
		controlSocketPath,
		controlServer,
		controlSockets,
		shutdown,
	};
}
