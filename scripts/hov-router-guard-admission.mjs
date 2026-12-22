import { createHmac } from "node:crypto";
import { randomBytes } from "node:crypto";

const CHANNEL = "hov-router-admission-v1";
const resources = new Set(["active", "body", "recovery", "passthrough"]);
const protocolError = (code) => Object.assign(new Error(code), { code });
const validId = (value) =>
	typeof value === "string" && /^[A-Za-z0-9:_-]{1,128}$/.test(value);

// Includes request records with no physical permit (passthrough and recovery
// sleepers). Two workers share this ceiling; there is no overflow wait list.
export function admissionCapacity(options) {
	for (const key of [
		"maxActive",
		"maxQueue",
		"maxBodyReaders",
		"maxRecoveryWaits",
		"maxBufferedRequestBodyBytes",
	]) {
		if (
			!Number.isSafeInteger(options[key]) ||
			options[key] < (key === "maxQueue" ? 0 : 1)
		)
			throw new RangeError(`invalid ${key}`);
	}
	// A request may retain settled active metadata, a body reservation and a
	// recovery phase together. Reserve four phase records per configured slot,
	// at the highest limits a running guard may be raised to.
	const most = { ...options, ...options.ceiling };
	const capacity =
		4 *
		(most.maxActive +
			2 * most.maxQueue +
			most.maxBodyReaders +
			most.maxRecoveryWaits);
	if (!Number.isSafeInteger(capacity) || capacity < 1)
		throw new RangeError("invalid admission capacity");
	return capacity;
}

export function createAdmissionOwner(options) {
	const capacity = admissionCapacity(options),
		salt = randomBytes(32);
	const workers = new Map(),
		records = new Map();
	const scheduler = createLocalAdmission({
		...options,
		queueKeyFor: (id) => records.get(id)?.key ?? ANONYMOUS_QUEUE_KEY,
		eligibleActive: (id) => options.eligibleActive?.(records.get(id)) ?? true,
		eligibleBody: (id) => options.eligibleBody?.(records.get(id)) ?? true,
	});
	const now = options.now ?? Date.now;
	const send = (worker, message) => {
		if (worker.fenced || !worker.child.connected) return;
		if (worker.sending >= capacity) {
			fence(worker);
			return;
		}
		worker.sending++;
		worker.child.send(
			{ channel: CHANNEL, generation: worker.generation, ...message },
			(error) => {
				worker.sending--;
				if (error) fence(worker);
			},
		);
	};
	function fence(worker) {
		if (worker.fenced) return;
		worker.fenced = true;
		options.onFence?.(worker.child, worker.generation);
		// Cancellation removes queued work, but never refunds a granted lease.
		for (const record of records.values())
			if (record.worker === worker)
				record.controller?.abort(protocolError("GUARD_ADMISSION_DISCONNECTED"));
	}
	function settle(record) {
		clearTimeout(record.timer);
		clearTimeout(record.settlementTimer);
		record.controller?.abort();
		record.lease?.release();
		record.lease = null;
	}
	function exit(worker) {
		if (worker.exited) return;
		worker.exited = true;
		fence(worker);
		for (const [id, record] of records)
			if (record.worker === worker) {
				settle(record);
				records.delete(id);
			}
		workers.delete(worker.generation);
	}
	function reply(record, type, extra = {}) {
		send(record.worker, {
			type,
			id: record.id,
			seq: record.seq,
			resource: record.resource,
			...extra,
		});
	}
	function onMessage(worker, msg) {
		if (msg?.channel !== CHANNEL || worker.fenced) return;
		if (msg.type === "fence" && msg.generation === worker.generation) {
			fence(worker);
			return;
		}
		// Reject oversized/unknown objects before retaining any peer-controlled data.
		if (
			!msg ||
			JSON.stringify(msg).length > 4096 ||
			msg.generation !== worker.generation ||
			!validId(msg.id) ||
			(msg.type === "acquire" && !validId(msg.requestId)) ||
			!Number.isSafeInteger(msg.seq) ||
			msg.seq < 1 ||
			!resources.has(msg.resource) ||
			!["acquire", "release", "cancel", "close"].includes(msg.type)
		) {
			fence(worker);
			return;
		}
		const key = `${worker.generation}/${msg.id}`;
		if (
			msg.type === "acquire" &&
			options.validateRequest &&
			!options.validateRequest(worker.generation, msg)
		) {
			fence(worker);
			return;
		}
		let record = records.get(key);
		if (!record) {
			if (msg.type !== "acquire") return;
			const requestNumber = Number(msg.id);
			if (
				!Number.isSafeInteger(requestNumber) ||
				requestNumber < 1 ||
				requestNumber <= worker.highWater
			)
				return;
			worker.highWater = requestNumber;
			if (records.size >= capacity) {
				send(worker, {
					type: "error",
					id: msg.id,
					seq: msg.seq,
					resource: msg.resource,
					code: "GUARD_QUEUE_FULL",
				});
				return;
			}
			record = {
				worker,
				id: msg.id,
				requestId: msg.requestId,
				ownerId: key,
				seq: 0,
				resource: null,
				lease: null,
				status: "idle",
			};
			records.set(key, record);
		}
		if (msg.seq < record.seq) return;
		if (msg.type === "close") {
			// A request cannot retire while a physical phase is unsettled.
			if (
				msg.seq === record.seq &&
				!record.lease &&
				record.status !== "pending"
			) {
				clearTimeout(record.timer);
				clearTimeout(record.settlementTimer);
				records.delete(key);
			}
			return;
		}
		if (msg.type === "release" || msg.type === "cancel") {
			if (msg.seq !== record.seq || msg.resource !== record.resource) return;
			if (msg.type === "cancel") {
				record.controller?.abort();
				// The grant receiver must explicitly release a grant crossing cancellation.
			} else {
				if (record.status === "pending") {
					record.controller.abort();
					return;
				}
				settle(record);
				record.status = "released";
			}
			return;
		}
		if (msg.seq === record.seq) {
			if (msg.resource !== record.resource) {
				fence(worker);
				return;
			}
			if (record.status === "granted") reply(record, "grant", record.result);
			else if (record.status === "error")
				reply(record, "error", { code: record.error });
			return;
		}
		if (msg.requestId !== record.requestId) {
			fence(worker);
			return;
		}
		if (
			record.lease ||
			record.status === "pending" ||
			msg.seq !== record.seq + 1 ||
			!Number.isFinite(msg.deadlineAt) ||
			!Number.isSafeInteger(msg.bytes) ||
			msg.bytes < 0 ||
			msg.bytes > options.maxBufferedRequestBodyBytes ||
			!["session", "credential", "anonymous"].includes(msg.fair?.kind) ||
			typeof msg.fair?.value !== "string" ||
			msg.fair.value.length > 1024 ||
			!["pool", "model", "route", "legacy"].includes(msg.scope)
		) {
			fence(worker);
			return;
		}
		if (record.deadlineAt != null && record.deadlineAt !== msg.deadlineAt) {
			fence(worker);
			return;
		}
		const workDeadlineAt = msg.workDeadlineAt ?? msg.deadlineAt;
		const cleanupDeadlineAt =
			msg.cleanupDeadlineAt ??
			workDeadlineAt + (options.settlementTimeoutMs ?? 1000);
		if (
			!Number.isFinite(workDeadlineAt) ||
			!Number.isFinite(cleanupDeadlineAt) ||
			workDeadlineAt < msg.deadlineAt ||
			cleanupDeadlineAt < workDeadlineAt ||
			(record.workDeadlineAt != null &&
				record.workDeadlineAt !== workDeadlineAt) ||
			(record.cleanupDeadlineAt != null &&
				record.cleanupDeadlineAt !== cleanupDeadlineAt)
		) {
			fence(worker);
			return;
		}
		record.workDeadlineAt = workDeadlineAt;
		record.cleanupDeadlineAt = cleanupDeadlineAt;
		record.deadlineAt = msg.deadlineAt;
		record.seq = msg.seq;
		record.resource = msg.resource;
		record.status = "pending";
		record.key ??= deriveQueueKey(
			msg.fair.kind === "session"
				? { [GUARD_QUEUE_SESSION_HEADER]: msg.fair.value }
				: msg.fair.kind === "credential"
					? { authorization: msg.fair.value }
					: {},
			salt,
		);
		record.controller = new AbortController();
		clearTimeout(record.timer);
		const expire = () => {
			record.controller.abort(protocolError("GUARD_DEADLINE_EXCEEDED"));
			record.settlementTimer = setTimeout(
				() => {
					if (record.lease || record.status === "pending") fence(worker);
				},
				Math.min(
					options.settlementTimeoutMs ?? 1000,
					Math.max(0, cleanupDeadlineAt - now()),
				),
			);
		};
		if (workDeadlineAt <= now()) expire();
		else
			record.timer = setTimeout(
				expire,
				Math.min(2147483647, workDeadlineAt - now()),
			);
		let operation;
		if (record.controller.signal.aborted)
			operation = Promise.reject(record.controller.signal.reason);
		else if (msg.resource === "active")
			operation = scheduler.acquire(key, record.controller.signal);
		else if (msg.resource === "body")
			operation = scheduler.acquireBodyReader(
				key,
				record.controller.signal,
				msg.bytes,
			);
		else if (msg.resource === "recovery")
			operation = scheduler.tryAcquireRecoveryWait(msg.scope);
		else operation = { release() {} };
		Promise.resolve(operation).then(
			(lease) => {
				if (record.status === "released" || worker.exited) {
					lease?.release();
					return;
				}
				if (!lease) {
					record.status = "error";
					record.error = "GUARD_RECOVERY_WAIT_FULL";
					reply(record, "error", { code: record.error });
					return;
				}
				record.lease = lease;
				record.status = "granted";
				record.result = {
					queuedMs: lease.queuedMs ?? 0,
					queueKey: record.key,
					queueKeyHeld: lease.queueKeyHeld ?? 0,
				};
				reply(record, "grant", record.result);
			},
			(error) => {
				record.status = "error";
				record.error = error.code ?? "ABORT_ERR";
				reply(record, "error", { code: record.error });
			},
		);
	}
	return {
		scheduler,
		capacity,
		get recordCount() {
			return records.size;
		},
		attach(child, generation) {
			if (!validId(generation) || workers.size >= 2 || workers.has(generation))
				throw new Error("invalid worker generation");
			const worker = {
				child,
				generation,
				fenced: false,
				exited: false,
				highWater: 0,
				sending: 0,
			};
			workers.set(generation, worker);
			child.on("message", (msg) => onMessage(worker, msg));
			child.once("disconnect", () => fence(worker));
			child.once("exit", () => exit(worker));
			return {
				fence: () => fence(worker),
				get fenced() {
					return worker.fenced;
				},
			};
		},
	};
}

export function createAdmissionClient({
	transport = process,
	generation,
	...options
}) {
	const capacity = admissionCapacity(options),
		requests = new Map();
	let fenced = false,
		nextId = 0,
		sending = 0;
	const send = (message) => {
		if (fenced || !transport.connected)
			throw protocolError("GUARD_ADMISSION_DISCONNECTED");
		if (sending >= capacity) {
			fence();
			throw protocolError("GUARD_QUEUE_FULL");
		}
		sending++;
		transport.send({ channel: CHANNEL, generation, ...message }, (error) => {
			sending--;
			if (error) fence();
		});
	};
	function retireClosed(request) {
		if (!request.closing || request.pending || request.held) return;
		if (!fenced)
			send({
				type: "close",
				id: request.wireId,
				seq: request.seq,
				resource: request.resource,
			});
		requests.delete(`${request.id}/${request.resource}`);
	}
	function fence() {
		if (fenced) return;
		if (transport.connected)
			transport.send({ channel: CHANNEL, generation, type: "fence" }, () => {});
		fenced = true;
		for (const request of requests.values())
			if (request.pending) {
				clearTimeout(request.pending.timer);
				request.pending.signal?.removeEventListener(
					"abort",
					request.pending.abort,
				);
				request.pending.reject(protocolError("GUARD_ADMISSION_DISCONNECTED"));
				request.pending = null;
			}
	}
	transport.once("disconnect", fence);
	transport.on("message", (msg) => {
		if (msg?.channel !== CHANNEL || msg.generation !== generation) return;
		const request = [...requests.values()].find(
				(entry) => entry.wireId === msg.id,
			),
			pending = request?.pending;
		if (
			!request ||
			msg.seq !== request.seq ||
			msg.resource !== request.resource
		)
			return;
		if (msg.type === "grant") {
			if (!pending && request.held) return; // Duplicate delivery is not cancellation.
			if (!pending || pending.cancelled) {
				if (!fenced)
					send({
						type: "release",
						id: msg.id,
						seq: msg.seq,
						resource: msg.resource,
					});
				if (pending) finish(request, pending);
				retireClosed(request);
				return;
			}
			finish(request, pending);
			let released = false;
			request.held = true;
			pending.resolve({
				queuedMs: msg.queuedMs,
				queueKey: msg.queueKey,
				queueKeyHeld: msg.queueKeyHeld,
				release() {
					if (released) return;
					released = true;
					request.held = false;
					if (!fenced)
						send({
							type: "release",
							id: msg.id,
							seq: msg.seq,
							resource: msg.resource,
						});
					retireClosed(request);
				},
			});
		} else if (msg.type === "error" && pending) {
			finish(request, pending);
			pending.reject(protocolError(msg.code));
			retireClosed(request);
		}
	});
	function finish(request, pending) {
		clearTimeout(pending.timer);
		pending.signal?.removeEventListener("abort", pending.abort);
		request.pending = null;
	}
	function acquire(
		resource,
		id,
		signal,
		bytes = 0,
		scope = "legacy",
		metadata = {},
	) {
		if (fenced)
			return Promise.reject(protocolError("GUARD_ADMISSION_DISCONNECTED"));
		if (!validId(id))
			return Promise.reject(protocolError("GUARD_ADMISSION_INVALID"));
		if (signal?.aborted) return Promise.reject(signal.reason ?? abortError());
		const phaseId = `${id}/${resource}`;
		const existing = [...requests.values()].find((entry) => entry.id === id);
		if (existing && existing.deadlineAt !== metadata.deadlineAt)
			return Promise.reject(protocolError("GUARD_ADMISSION_INVALID"));
		let request = requests.get(phaseId);
		if (!request) {
			if (requests.size >= capacity)
				return Promise.reject(protocolError("GUARD_QUEUE_FULL"));
			request = {
				seq: 0,
				held: false,
				wireId: String(++nextId),
				id,
				deadlineAt: metadata.deadlineAt,
			};
			requests.set(phaseId, request);
		}
		if (request.pending || request.held)
			return Promise.reject(protocolError("GUARD_ADMISSION_BUSY"));
		request.seq++;
		request.resource = resource;
		id = request.wireId;
		const deadlineAt = metadata.deadlineAt;
		if (!Number.isFinite(deadlineAt))
			return Promise.reject(protocolError("GUARD_ADMISSION_INVALID"));
		const fair = metadata.fair ?? { kind: "anonymous", value: "" };
		return new Promise((resolve, reject) => {
			const pending = {
				resolve,
				reject,
				signal,
				cancelled: false,
				timer: null,
				abort: null,
			};
			request.pending = pending;
			pending.abort = () => {
				if (pending.cancelled) return;
				clearTimeout(pending.timer);
				pending.cancelled = true;
				reject(signal?.reason ?? protocolError("GUARD_DEADLINE_EXCEEDED"));
				try {
					send({ type: "cancel", id, seq: request.seq, resource });
				} catch {
					fence();
				}
				// Unacknowledged cancellation fences this client; it does not refund the
				// owner's lease. The supervisor must confirm exit before reclaiming it.
				pending.timer = setTimeout(fence, options.settlementTimeoutMs ?? 1000);
			};
			signal?.addEventListener("abort", pending.abort, { once: true });
			pending.timer = setTimeout(
				pending.abort,
				Math.max(0, deadlineAt - (options.now ?? Date.now)()),
			);
			try {
				send({
					type: "acquire",
					id,
					requestId: request.id,
					seq: request.seq,
					resource,
					bytes,
					scope,
					deadlineAt,
					workDeadlineAt: metadata.workDeadlineAt,
					cleanupDeadlineAt: metadata.cleanupDeadlineAt,
					fair,
				});
			} catch (error) {
				finish(request, pending);
				reject(error);
			}
		});
	}
	return {
		acquire: (id, signal, metadata) =>
			acquire("active", id, signal, 0, "legacy", metadata),
		acquireBodyReader: (id, signal, bytes, metadata) =>
			acquire("body", id, signal, bytes, "legacy", metadata),
		tryAcquireRecoveryWait: async (scope, id, signal, metadata) => {
			try {
				return await acquire("recovery", id, signal, 0, scope, metadata);
			} catch (error) {
				if (error.code === "GUARD_RECOVERY_WAIT_FULL") return null;
				throw error;
			}
		},
		acquirePassthrough: (id, signal, metadata) =>
			acquire("passthrough", id, signal, 0, "legacy", metadata),
		close(id) {
			const phases = [...requests.entries()].filter(
				([, request]) => request.id === id,
			);
			for (const [, request] of phases) {
				request.closing = true;
				retireClosed(request);
			}
			return !phases.some(([, request]) => request.held || request.pending);
		},
		get recordCount() {
			return requests.size;
		},
		get fenced() {
			return fenced;
		},
	};
}

export const GUARD_QUEUE_SESSION_HEADER = "x-claude-code-session-id";
export const ANONYMOUS_QUEUE_KEY = "anonymous";
const QUEUE_KEY_VALUE_LIMIT = 1_024;

function singleHeaderValue(value) {
	return typeof value === "string"
		? value.trim().slice(0, QUEUE_KEY_VALUE_LIMIT)
		: "";
}

export function deriveQueueKey(headers, salt) {
	const session = singleHeaderValue(headers?.[GUARD_QUEUE_SESSION_HEADER]);
	const credential =
		singleHeaderValue(headers?.["x-api-key"]) ||
		singleHeaderValue(headers?.authorization);
	const [kind, value] = session
		? ["session", session]
		: credential
			? ["credential", credential]
			: [null, ""];
	if (!kind) return ANONYMOUS_QUEUE_KEY;
	const digest = createHmac("sha256", salt)
		.update(kind)
		.update("\0")
		.update(value)
		.digest("base64url")
		.slice(0, 16);
	return `${kind}:${digest}`;
}

// Index of the eligible waiter whose key holds the fewest units, or -1.
export function pickFairWaiter(waiters, heldByKey, eligible = () => true) {
	let best = -1;
	let bestHeld = Number.POSITIVE_INFINITY;
	for (let index = 0; index < waiters.length; index += 1) {
		const entry = waiters[index];
		if (!entry || entry.settled || !eligible(entry)) continue;
		const held = heldByKey.get(entry.key) ?? 0;
		if (held < bestHeld) {
			best = index;
			bestHeld = held;
			if (held === 0) break;
		}
	}
	return best;
}

function holdKey(heldByKey, key) {
	const before = heldByKey.get(key) ?? 0;
	heldByKey.set(key, before + 1);
	return before;
}

function releaseKey(heldByKey, key) {
	const held = heldByKey.get(key) ?? 0;
	if (held <= 1) heldByKey.delete(key);
	else heldByKey.set(key, held - 1);
}

function dropSettled(waiters) {
	for (let index = waiters.length - 1; index >= 0; index -= 1) {
		if (!waiters[index] || waiters[index].settled) waiters.splice(index, 1);
	}
}

function abortError() {
	const error = new Error("client aborted");
	error.name = "AbortError";
	return error;
}

// This policy is shared by the standalone guard and the IPC owner. Lifecycle
// eligibility and request cancellation remain injected by the guard.
export function createLocalAdmission({
	maxActive,
	maxQueue,
	maxBodyReaders,
	maxBufferedRequestBodyBytes,
	maxRecoveryWaits,
	now = Date.now,
	counters = {},
	queueKeyFor = () => ANONYMOUS_QUEUE_KEY,
	eligibleActive = () => true,
	eligibleBody = () => true,
}) {
	for (const key of [
		"queued",
		"queueFull",
		"bodyReaderQueued",
		"bodyReaderQueueFull",
		"bodyReaderQueueAborted",
		"bodyReaderBudgetBlocked",
		"recoveryWaitCapacityFull",
		"recoveryWaitAdmitted",
		"recoveryWaitReleased",
	])
		counters[key] ??= 0;
	for (const key of [
		"recoveryByScope",
		"recoveryWaitAdmittedByScope",
		"recoveryWaitRejectedByScope",
	])
		counters[key] ??= { pool: 0, model: 0, route: 0, legacy: 0 };
	let limits = { maxActive, maxBodyReaders, maxRecoveryWaits };
	let active = 0,
		bodyReadersActive = 0,
		peakBodyReaders = 0,
		reservedBodyReaderBytes = 0,
		peakReservedBodyReaderBytes = 0,
		activeRecoveryWaits = 0,
		peakRecoveryWaits = 0;
	const queue = [],
		bodyReaderQueue = [];
	const activeByKey = new Map(),
		bodyReadersByKey = new Map();
	function grantLease(queuedMs, queueKey) {
		active += 1;
		const queueKeyHeld = holdKey(activeByKey, queueKey);
		let released = false;
		return {
			queuedMs,
			queueKey,
			queueKeyHeld,
			release() {
				if (released) return;
				released = true;
				active = Math.max(0, active - 1);
				releaseKey(activeByKey, queueKey);
				drainQueue();
			},
		};
	}

	function drainQueue() {
		while (active < limits.maxActive && queue.length > 0) {
			dropSettled(queue);
			const index = pickFairWaiter(queue, activeByKey, (entry) =>
				eligibleActive(entry.id),
			);
			if (index < 0) return;
			const [next] = queue.splice(index, 1);
			next.settled = true;
			next.signal?.removeEventListener("abort", next.abort);
			next.resolve(grantLease(now() - next.enqueuedAt, next.key));
		}
	}

	// Lowering a limit takes nothing back: requests above it finish, and nothing
	// new is admitted until enough of them have.
	function setLimits(next) {
		limits = { ...limits, ...next };
		drainBodyReaderQueue();
		drainQueue();
	}

	function grantBodyReaderLease(queuedMs, reservationBytes, queueKey) {
		bodyReadersActive += 1;
		holdKey(bodyReadersByKey, queueKey);
		reservedBodyReaderBytes += reservationBytes;
		peakBodyReaders = Math.max(peakBodyReaders, bodyReadersActive);
		peakReservedBodyReaderBytes = Math.max(
			peakReservedBodyReaderBytes,
			reservedBodyReaderBytes,
		);
		let released = false;
		return {
			queuedMs,
			release() {
				if (released) return;
				released = true;
				bodyReadersActive = Math.max(0, bodyReadersActive - 1);
				releaseKey(bodyReadersByKey, queueKey);
				reservedBodyReaderBytes = Math.max(
					0,
					reservedBodyReaderBytes - reservationBytes,
				);
				drainBodyReaderQueue();
			},
		};
	}

	function canAcquireBodyReader(reservationBytes, id) {
		return (
			eligibleBody(id) &&
			bodyReadersActive < limits.maxBodyReaders &&
			reservationBytes <= maxBufferedRequestBodyBytes - reservedBodyReaderBytes
		);
	}

	function drainBodyReaderQueue() {
		while (bodyReaderQueue.length > 0) {
			dropSettled(bodyReaderQueue);
			// The fair-share pick is the head of the line: if it does not fit the
			// byte budget, later and smaller bodies still wait behind it.
			const index = pickFairWaiter(bodyReaderQueue, bodyReadersByKey);
			if (index < 0) return;
			const next = bodyReaderQueue[index];
			if (!canAcquireBodyReader(next.reservationBytes, next.id)) {
				if (bodyReadersActive < limits.maxBodyReaders) {
					counters.bodyReaderBudgetBlocked += 1;
				}
				return;
			}
			bodyReaderQueue.splice(index, 1);
			next.settled = true;
			next.signal?.removeEventListener("abort", next.abort);
			next.resolve(
				grantBodyReaderLease(
					now() - next.enqueuedAt,
					next.reservationBytes,
					next.key,
				),
			);
		}
	}

	function acquireBodyReader(id, signal, reservationBytes) {
		if (signal?.aborted) return Promise.reject(signal.reason || abortError());
		if (
			bodyReaderQueue.length === 0 &&
			canAcquireBodyReader(reservationBytes, id)
		) {
			return Promise.resolve(
				grantBodyReaderLease(0, reservationBytes, queueKeyFor(id)),
			);
		}
		if (bodyReaderQueue.length >= maxQueue) {
			counters.bodyReaderQueueFull += 1;
			const error = new Error("guard body-reader queue full");
			error.code = "GUARD_BODY_READER_QUEUE_FULL";
			return Promise.reject(error);
		}
		const enqueuedAt = now();
		counters.bodyReaderQueued += 1;
		return new Promise((resolve, reject) => {
			const entry = {
				id,
				key: queueKeyFor(id),
				enqueuedAt,
				reservationBytes,
				resolve,
				reject,
				signal,
				abort: null,
				settled: false,
			};
			const abort = () => {
				if (entry.settled) return;
				entry.settled = true;
				const index = bodyReaderQueue.indexOf(entry);
				if (index !== -1) bodyReaderQueue.splice(index, 1);
				counters.bodyReaderQueueAborted += 1;
				drainBodyReaderQueue();
				reject(signal?.reason || abortError());
			};
			entry.abort = abort;
			if (signal) {
				if (signal.aborted) {
					abort();
					return;
				}
				signal.addEventListener("abort", abort, { once: true });
			}
			bodyReaderQueue.push(entry);
			drainBodyReaderQueue();
		});
	}

	function acquire(id, signal) {
		if (signal?.aborted) {
			return Promise.reject(signal.reason || abortError());
		}
		// Do not let a newly arriving retry jump ahead of an existing waiter.
		if (
			active < limits.maxActive &&
			queue.length === 0 &&
			eligibleActive(id)
		) {
			return Promise.resolve(grantLease(0, queueKeyFor(id)));
		}
		if (queue.length >= maxQueue) {
			counters.queueFull += 1;
			const error = new Error("guard queue full");
			error.code = "GUARD_QUEUE_FULL";
			return Promise.reject(error);
		}

		counters.queued += 1;
		const enqueuedAt = now();
		return new Promise((resolve, reject) => {
			const entry = {
				id,
				key: queueKeyFor(id),
				enqueuedAt,
				resolve,
				reject,
				signal,
				abort: null,
				settled: false,
			};
			const abort = () => {
				if (entry.settled) return;
				entry.settled = true;
				const index = queue.indexOf(entry);
				if (index !== -1) queue.splice(index, 1);
				reject(signal?.reason || abortError());
			};
			entry.abort = abort;
			if (signal) {
				if (signal.aborted) {
					abort();
					return;
				}
				signal.addEventListener("abort", abort, { once: true });
			}
			queue.push(entry);
		});
	}

	// "legacy" must stay reserved for markers emitted before scoped metadata
	// existed: it is the signal for whether the pre-scope compatibility path is
	// still in use. Folding a known scope into it would both hide route-circuit
	// pressure and make legacy look live forever.
	function recoveryScopeKey(scope) {
		return scope === "pool" || scope === "model" || scope === "route"
			? scope
			: "legacy";
	}

	function recordTrustedRecovery(scope) {
		counters.recoveryByScope[recoveryScopeKey(scope)] += 1;
	}

	function tryAcquireRecoveryWait(scope) {
		const key = recoveryScopeKey(scope);
		if (activeRecoveryWaits >= limits.maxRecoveryWaits) {
			counters.recoveryWaitCapacityFull += 1;
			counters.recoveryWaitRejectedByScope[key] += 1;
			return null;
		}
		activeRecoveryWaits += 1;
		peakRecoveryWaits = Math.max(peakRecoveryWaits, activeRecoveryWaits);
		counters.recoveryWaitAdmitted += 1;
		counters.recoveryWaitAdmittedByScope[key] += 1;
		let released = false;
		return {
			release() {
				if (released) return;
				released = true;
				activeRecoveryWaits = Math.max(0, activeRecoveryWaits - 1);
				counters.recoveryWaitReleased += 1;
			},
		};
	}

	return {
		acquire,
		acquireBodyReader,
		tryAcquireRecoveryWait,
		recordTrustedRecovery,
		setLimits,
		drainQueue,
		drainBodyReaderQueue,
		queue,
		bodyReaderQueue,
		activeByKey,
		bodyReadersByKey,
		state: {
			// The limits in force, which can differ from the configured ones.
			get limits() {
				return limits;
			},
			get active() {
				return active;
			},
			get bodyReadersActive() {
				return bodyReadersActive;
			},
			get peakBodyReaders() {
				return peakBodyReaders;
			},
			get reservedBodyReaderBytes() {
				return reservedBodyReaderBytes;
			},
			get peakReservedBodyReaderBytes() {
				return peakReservedBodyReaderBytes;
			},
			get activeRecoveryWaits() {
				return activeRecoveryWaits;
			},
			get peakRecoveryWaits() {
				return peakRecoveryWaits;
			},
		},
		counters,
	};
}
