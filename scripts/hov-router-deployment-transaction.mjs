#!/usr/bin/env node
// One cold backend transaction. Ingress stays in its original process.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
	closeSync,
	chownSync,
	fchownSync,
	chmodSync,
	existsSync,
	fchmodSync,
	fstatSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	realpathSync,
	renameSync,
	readSync,
	statSync,
	unlinkSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import net from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
export function fileHash(path) {
	const h = createHash("sha256"),
		fd = openSync(path, "r"),
		buffer = Buffer.allocUnsafe(64 * 1024);
	try {
		for (;;) {
			const n = readSync(fd, buffer, 0, buffer.length, null);
			if (!n) break;
			h.update(buffer.subarray(0, n));
		}
		return h.digest("hex");
	} finally {
		closeSync(fd);
	}
}
export function verifyWorkerClosure(closure) {
	if (
		!closure ||
		typeof closure !== "object" ||
		Array.isArray(closure) ||
		!Object.keys(closure).length
	)
		throw new Error("worker artifact closure missing");
	for (const [path, hash] of Object.entries(closure)) {
		if (
			!/^[0-9a-f]{64}$/.test(hash) ||
			realpathSync(path) !== path ||
			!statSync(path).isFile() ||
			(statSync(path).mode & 0o222) !== 0 ||
			fileHash(path) !== hash
		)
			throw new Error("worker artifact closure changed");
	}
	return true;
}
export const WORKER_MODULES = [
	"hov-router-guard-worker.mjs",
	"hov-router-guard.mjs",
	"hov-router-guard-policy.mjs",
	"hov-router-managed-timing.mjs",
	"hov-router-guard-admission.mjs",
	"hov-router-guard-config.mjs",
	"hov-router-guard-identity.mjs",
	"hov-router-guard-lifecycle.mjs",
	"hov-router-guard-runtime.mjs",
];
export const OWNER_MODULES = [
	"hov-router-guard-owner.mjs",
	"hov-router-guard-admission.mjs",
	"hov-router-guard-config.mjs",
	"hov-router-guard-identity.mjs",
	"hov-router-guard-lifecycle.mjs",
	"hov-router-guard-runtime.mjs",
	"hov-router-managed-timing.mjs",
	"hov-router-deployment-transaction.mjs",
];
export function ownerClosure(path) {
	const closure = Object.fromEntries(
		OWNER_MODULES.map((name) => {
			const module = join(dirname(path), name);
			return [module, fileHash(module)];
		}),
	);
	verifyWorkerClosure(closure);
	return closure;
}
export function workerArtifact(path, sourceSha) {
	const closure = Object.fromEntries(
		WORKER_MODULES.map((name) => {
			const module = join(dirname(path), name);
			return [module, fileHash(module)];
		}),
	);
	const artifact = { path, sourceSha, closure };
	verifyWorkerArtifact(artifact);
	return artifact;
}
// Only ENOENT proves absence. Permission, malformed or I/O failures are
// ownership ambiguity and must never authorize a second database owner.
export function processExists(pid, start, read = readFileSync) {
	try {
		const text = read(`/proc/${pid}/stat`, "utf8");
		const marker = text.lastIndexOf(") ");
		const actual = text.slice(marker + 2).split(" ")[19];
		if (marker < 0 || !/^\d+$/.test(actual))
			throw new Error("ambiguous process identity");
		return actual === String(start);
	} catch (error) {
		if (error.code === "ENOENT") return false;
		throw error;
	}
}
/**
 * What the ownership commands exit with when a record could not be written
 * because the disk is full: the errno of ENOSPC. The runner reads it to tell
 * a start that only needs space from one that needs an operator (#827).
 */
export const OUT_OF_SPACE_EXIT_STATUS = 28;
const outOfSpace = (error) =>
	error?.code === "ENOSPC" || error?.code === "EDQUOT";
/**
 * Write `text` over the file at `path` without asking the filesystem for a
 * block: in one write, inside the blocks the file already has, and padded
 * with spaces to at least its old length so nothing of the old record is left
 * behind it. False when that cannot be done, and the file is then untouched.
 *
 * Not all-or-nothing the way a rename is. A machine that loses power during
 * the write can leave a record nothing can parse, which `recoverTransaction`
 * answers by holding the start. A copy-on-write filesystem needs space for an
 * overwrite as well; there the write fails and the old record stays.
 */
function overwriteInPlace(path, text) {
	let fd;
	try {
		fd = openSync(path, "r+");
	} catch {
		return false;
	}
	try {
		const { size, blocks } = fstatSync(fd);
		const record = Buffer.from(text);
		const length = Math.max(record.length, size);
		// `blocks` counts 512-byte units. Past them a write allocates, and one
		// that runs out halfway would leave a torn record.
		if (length > blocks * 512) return false;
		const padded = Buffer.alloc(length, " ");
		record.copy(padded);
		if (writeSync(fd, padded, 0, length, 0) !== length)
			throw new Error("short write over an existing record");
		fsyncSync(fd);
		return true;
	} finally {
		closeSync(fd);
	}
}
/**
 * Write a record through a new file and a rename, so a reader sees the old
 * record or the new one and never part of one. Returns "staged".
 *
 * With `overwriteWhenFull`, a write that fails for lack of space is made over
 * the existing record instead (see `overwriteInPlace`) and returns
 * "in-place". Only the records a start cannot do without ask for that. A
 * deploy's own records do not: a deploy on a full disk should fail.
 *
 * `write` stands in for the staged file's write in tests.
 */
export function durableWrite(
	path,
	value,
	{ overwriteWhenFull = false, write = writeFileSync } = {},
) {
	const text = JSON.stringify(value);
	const staged = `${path}.new-${process.pid}-${randomBytes(8).toString("hex")}`;
	let made = false;
	try {
		const fd = openSync(staged, "wx", 0o600);
		made = true;
		try {
			write(fd, text);
			if (process.geteuid?.() === 0) {
				const owner = statSync(dirname(path));
				fchownSync(fd, owner.uid, owner.gid);
			}
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
		renameSync(staged, path);
	} catch (error) {
		// A staged file left behind is an inode and a directory entry on a
		// disk that has none to spare. Only this call's own file is removed.
		if (made) {
			try {
				unlinkSync(staged);
			} catch {}
		}
		if (overwriteWhenFull && outOfSpace(error) && overwriteInPlace(path, text))
			return "in-place";
		throw error;
	}
	const dir = openSync(dirname(path), "r");
	try {
		fsyncSync(dir);
	} finally {
		closeSync(dir);
	}
	return "staged";
}
// A listener on any local address blocks a same-port bind, so the port is
// free only when neither table has a LISTEN entry for it.
export function portListening(port, read = readFileSync) {
	if (!Number.isSafeInteger(port) || port < 1 || port > 65535)
		throw new Error("invalid backend port");
	const portHex = port.toString(16).toUpperCase().padStart(4, "0");
	for (const table of ["/proc/net/tcp", "/proc/net/tcp6"]) {
		let text;
		try {
			text = read(table, "utf8");
		} catch (error) {
			if (error.code === "ENOENT") continue;
			throw error;
		}
		for (const line of text.split("\n").slice(1)) {
			const fields = line.trim().split(/\s+/);
			if (fields[3] === "0A" && fields[1]?.endsWith(`:${portHex}`)) return true;
		}
	}
	return false;
}
// The backend a previous overlap handoff left draining. Absent is null;
// anything malformed is ambiguity, never absence.
function retiringIdentity(r) {
	if (r.retiring === undefined) return null;
	const x = r.retiring;
	if (
		!x ||
		typeof x !== "object" ||
		!Number.isSafeInteger(x.pid) ||
		x.pid < 1 ||
		typeof x.startTime !== "string" ||
		!/^(0|[1-9]\d{0,19})$/.test(x.startTime)
	)
		throw new Error("ambiguous retiring backend identity");
	return x;
}
export function readIntent(dir) {
	return JSON.parse(readFileSync(join(dir, "intent.json"), "utf8"));
}

function readCommitReceipt(dir) {
	return JSON.parse(readFileSync(join(dir, "commit.json"), "utf8"));
}
function receiptMatchesPin(intent, receipt) {
	return (
		receipt.pinHash === intent.manifest.candidatePinHash &&
		fileHash(intent.previous.pinPath) === receipt.pinHash
	);
}

export async function waitForBackendCommit(
	dir,
	transactionId,
	sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
) {
	if (!transactionId) return false;
	const runner = process.ppid;
	for (let attempt = 0; attempt < 600 && process.ppid === runner; attempt++) {
		try {
			const intent = readIntent(dir);
			const receipt = readCommitReceipt(dir);
			if (
				intent.phase === "candidate_verified" &&
				intent.manifest.transactionId === transactionId &&
				receipt.transactionId === transactionId &&
				receiptMatchesPin(intent, receipt)
			)
				return true;
		} catch {}
		await sleep(100);
	}
	return false;
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
function verifyWorkerArtifact(worker) {
	verifyWorkerClosure(worker?.closure);
	if (!worker.closure[worker.path] || !/^[0-9a-f]{40}$/.test(worker.sourceSha))
		throw new Error("worker entrypoint or source missing");
	if (worker.path.endsWith("/hov-router-guard-worker.mjs")) {
		for (const name of WORKER_MODULES)
			if (!worker.closure[join(dirname(worker.path), name)])
				throw new Error("worker loaded dependency missing from closure");
	}
}
export function prepareWorkerTransaction(dir, manifest, previous) {
	verifyWorkerArtifact(manifest.worker);
	verifyWorkerArtifact(previous.worker);
	if (
		!Number.isSafeInteger(previous.binding?.generation) ||
		previous.binding.generation < 1 ||
		!/^[0-9a-f]{32}$/.test(previous.binding.nonce) ||
		!/^[0-9a-f]{40}$/.test(previous.binding.sourceSha) ||
		!/^[0-9a-f]{64}$/.test(previous.binding.secretHash) ||
		!/^[0-9a-f]{64}$/.test(previous.configHash) ||
		typeof previous.protocol !== "string"
	)
		throw new Error("worker backend or configuration identity unavailable");
	if (
		manifest.kind !== "worker" ||
		!/^[0-9a-f-]{36}$/.test(manifest.transactionId) ||
		!/^[0-9a-f]{32}$/.test(manifest.candidateNonce) ||
		!/^[0-9a-f]{64}$/.test(manifest.candidatePinHash) ||
		manifest.previousPinHash !== previous.pinHash ||
		fileHash(previous.pinPath) !== previous.pinHash ||
		!same(manifest.owner, previous.owner) ||
		!same(manifest.binding, previous.binding) ||
		manifest.protocol !== previous.protocol ||
		manifest.configHash !== previous.configHash ||
		!processExists(previous.owner.pid, previous.owner.startTime) ||
		!processExists(previous.worker.pid, previous.worker.startTime)
	)
		throw new Error("worker transaction identity mismatch");
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	try {
		const old = readIntent(dir);
		if (!["attached", "rolled_back"].includes(old.phase))
			throw new Error("existing transaction requires recovery");
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
	}
	const intent = { version: 1, phase: "prepared", manifest, previous };
	durableWrite(join(dir, "intent.json"), intent);
	return intent;
}
export function commitWorkerTransaction(dir, transactionId) {
	const intent = readIntent(dir);
	if (
		intent.manifest.kind !== "worker" ||
		intent.manifest.transactionId !== transactionId ||
		intent.phase !== "worker_ready" ||
		fileHash(intent.previous.pinPath) !== intent.manifest.candidatePinHash ||
		!processExists(
			intent.previous.owner.pid,
			intent.previous.owner.startTime,
		) ||
		!processExists(intent.worker.pid, intent.worker.startTime)
	)
		throw new Error("worker readiness or pin mismatch");
	verifyWorkerArtifact(intent.manifest.worker);
	for (const path of [
		intent.previous.pinPath,
		dirname(intent.previous.pinPath),
	]) {
		const fd = openSync(path, "r");
		try {
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
	}
	if (
		!same(intent.worker.closure, intent.manifest.worker.closure) ||
		intent.worker.path !== intent.manifest.worker.path
	)
		throw new Error("ready worker artifact mismatch");
	durableWrite(join(dir, "commit.json"), {
		kind: "worker",
		transactionId,
		pinHash: intent.manifest.candidatePinHash,
		manifest: intent.manifest,
		worker: intent.worker,
	});
	return intent;
}
export function verifyWorkerDecision(dir, transactionId, binding) {
	const intent = readIntent(dir);
	const receipt = readCommitReceipt(dir);
	if (
		intent.manifest.kind !== "worker" ||
		receipt.kind !== "worker" ||
		intent.manifest.transactionId !== transactionId ||
		receipt.transactionId !== transactionId ||
		!same(receipt.manifest, intent.manifest) ||
		!same(receipt.worker, intent.worker) ||
		!same(binding, intent.manifest.binding) ||
		!receiptMatchesPin(intent, receipt)
	)
		throw new Error("worker durable decision mismatch");
	verifyWorkerArtifact(intent.manifest.worker);
	return intent;
}
export function verifyRetainedWorkerPin(pinPath, artifact) {
	verifyWorkerArtifact(artifact);
	const pin = readFileSync(pinPath, "utf8");
	for (const [key, value] of [
		["HOV_ROUTER_WORKER_PATH", artifact.path],
		["HOV_ROUTER_WORKER_SOURCE_SHA", artifact.sourceSha],
	]) {
		const lines = pin
			.split("\n")
			.filter((line) => line.startsWith(`Environment=${key}=`));
		if (lines.length !== 1 || lines[0] !== `Environment=${key}=${value}`)
			throw new Error("retained worker pin mismatch");
	}
	return true;
}
export function recordWorkerPhase(
	dir,
	transactionId,
	expected,
	phase,
	evidence = {},
) {
	const intent = readIntent(dir);
	const transitions = {
		worker_selected: ["worker_verified", "rolled_back"],
		worker_verified: ["attached", "rolled_back"],
	};
	if (
		intent.manifest.kind !== "worker" ||
		intent.manifest.transactionId !== transactionId ||
		intent.phase !== expected ||
		!transitions[expected]?.includes(phase)
	)
		throw new Error("stale worker transaction phase");
	if (phase === "rolled_back") {
		verifyWorkerArtifact(intent.previous.worker);
		if (
			fileHash(intent.previous.pinPath) !== intent.manifest.previousPinHash ||
			!processExists(
				intent.previous.worker.pid,
				intent.previous.worker.startTime,
			)
		)
			throw new Error("original worker or rollback pin unavailable");
	} else verifyWorkerDecision(dir, transactionId, intent.manifest.binding);
	const out = { ...intent, ...evidence, phase };
	durableWrite(join(dir, "intent.json"), out);
	return out;
}
export function recoverWorkerTransaction(
	dir,
	configured,
	exists = processExists,
) {
	const intent = readIntent(dir);
	if (intent.manifest.kind !== "worker")
		throw new Error("not a worker transaction");
	if (
		configured &&
		!matchesStartup(
			configured,
			intent.previous.binary,
			intent.previous.binaryHash,
			intent.previous.backendSourceSha,
			intent.previous.schemaDigest,
		)
	)
		throw new Error("retained backend startup mismatch");
	for (const proof of [
		intent.previous.owner,
		intent.previous.worker,
		intent.worker,
	].filter(Boolean))
		if (exists(proof.pid, proof.startTime))
			throw new Error("unreaped ingress family");
	const hash = fileHash(intent.previous.pinPath);
	if (
		hash === intent.manifest.previousPinHash &&
		["prepared", "worker_ready", "rolled_back"].includes(intent.phase)
	) {
		verifyWorkerArtifact(intent.previous.worker);
		return { action: "start_previous", worker: intent.previous.worker };
	}
	verifyWorkerDecision(
		dir,
		intent.manifest.transactionId,
		intent.manifest.binding,
	);
	if (configured)
		verifyRetainedWorkerPin(intent.previous.pinPath, intent.manifest.worker);
	return { action: "start_candidate", worker: intent.manifest.worker };
}
export async function workerControl(runtime, command) {
	const secret = process.env.GUARD_CONTROL_SECRET;
	if (!secret) throw new Error("guard control credential unavailable");
	return await new Promise((resolve, reject) => {
		const socket = net.createConnection(
			join(runtime.controlDir, "control.sock"),
		);
		let data = "";
		socket.setTimeout(60_000, () =>
			socket.destroy(new Error("worker control timeout")),
		);
		socket.on("error", reject);
		socket.on("connect", () =>
			socket.write(JSON.stringify({ ...command, secret }) + "\n"),
		);
		socket.on("data", (chunk) => {
			data += chunk;
			if (data.length > 16384)
				socket.destroy(new Error("worker reply too large"));
		});
		socket.on("end", () => {
			try {
				const result = JSON.parse(data);
				if (!result.ok)
					throw new Error(result.reason || "worker control refused");
				resolve(result);
			} catch (error) {
				reject(error);
			}
		});
	});
}
const WORKER_ONLY_PATHS = new Set([
	"scripts/hov-router-guard.mjs",
	"scripts/hov-router-guard-worker.mjs",
	"scripts/hov-router-guard-policy.mjs",
]);
function isBackendInput(path) {
	return (
		/^(apps\/|packages\/)/.test(path) ||
		/^(bun\.lockb?|package\.json|tsconfig[^/]*\.json|\.bun-version)$/.test(path)
	);
}
// Conservative source-input proof. Binary bytes contain source provenance and
// therefore cannot distinguish a worker-only change from backend behavior.
export function classifyDeployment({
	ownership,
	changedPaths,
	compatibleWorker,
	backendEligible,
}) {
	if (ownership !== true)
		return { kind: "hold", reason: "live ownership or pin proof unavailable" };
	if (!Array.isArray(changedPaths))
		return { kind: "full", reason: "executable inputs unavailable" };
	let worker = false,
		backend = false;
	for (const path of changedPaths) {
		// The release manifest is read only by release tooling; a release
		// commit's version reaches the binary through apps/cli/package.json.
		// The container build and CI files are read by neither this deploy's
		// build nor the running service. scripts/ is not skipped: the binary
		// imports scripts/hov-router-managed-timing.mjs.
		if (
			/^(docs\/|\.claude\/deliverables\/|\.github\/)/.test(path) ||
			/(^|\/)__tests__\//.test(path) ||
			/(^|\/)(README\.md|CHANGELOG\.md)$/.test(path) ||
			/^(Dockerfile|\.dockerignore|docker-compose\.ya?ml)$/.test(path) ||
			path === ".release-please-manifest.json"
		)
			continue;
		if (WORKER_ONLY_PATHS.has(path)) {
			worker = true;
			continue;
		}
		if (isBackendInput(path)) {
			backend = true;
			continue;
		}
		return { kind: "full", reason: `runtime input changed: ${path}` };
	}
	if (worker && backend)
		return { kind: "full", reason: "mixed backend and worker inputs" };
	if (worker)
		return compatibleWorker === true
			? { kind: "worker", reason: "compatible worker inputs only" }
			: { kind: "full", reason: "worker protocol compatibility unavailable" };
	if (backend)
		return backendEligible === true
			? { kind: "backend", reason: "backend executable inputs only" }
			: { kind: "full", reason: "backend handoff ineligible" };
	return { kind: "none", reason: "all executable inputs unchanged" };
}
export function classifyInstalledDeployment(
	runtimePath,
	repo,
	targetSha,
	schemaDigest,
	liveRuntime,
) {
	try {
		const runtime =
			liveRuntime ?? JSON.parse(readFileSync(runtimePath, "utf8"));
		if (
			fileHash(runtime.pinPath) !== runtime.pinHash ||
			!processExists(runtime.oldPid, runtime.oldStartTime)
		)
			return {
				kind: "hold",
				reason: "live backend or actual pin differs from recorded ownership",
			};
		const owner = runtime.managedWorkers?.owner;
		if (owner && !processExists(owner.process.pid, owner.process.startTime))
			return { kind: "hold", reason: "recorded ingress owner unavailable" };
		if (runtime.schemaDigest !== schemaDigest)
			return { kind: "full", reason: "schema digest changed" };
		if (!owner)
			return { kind: "full", reason: "managed worker bootstrap required" };
		verifyWorkerClosure(owner.closure);
		if (
			!owner.runner?.artifact ||
			!processExists(owner.runner.pid, owner.runner.startTime) ||
			fileHash(owner.runner.artifact.path) !== owner.runner.artifact.sha256 ||
			owner.runner.artifact.sha256 !== runtime.ingress.runner ||
			!owner.executable ||
			fileHash(`/proc/${owner.process.pid}/exe`) !== owner.executable.sha256
		)
			return {
				kind: "hold",
				reason: "runner or owner executable proof unavailable",
			};
		if (fileHash(runtime.binary) !== runtime.binaryHash)
			return { kind: "hold", reason: "retained backend artifact changed" };
		const selected = runtime.managedWorkers.selected;
		if (
			!selected ||
			!processExists(selected.process.pid, selected.process.startTime)
		)
			return { kind: "hold", reason: "selected worker ownership unavailable" };
		verifyWorkerArtifact(selected.bundle);
		const verifySource = (source, closure) => {
			if (!/^[0-9a-f]{40}$/.test(source))
				throw new Error("artifact source unavailable");
			for (const [path, hash] of Object.entries(closure)) {
				const name = path.slice(path.lastIndexOf("/") + 1);
				const bytes = execFileSync(
					"git",
					["show", `${source}:scripts/${name}`],
					{ cwd: repo },
				);
				if (createHash("sha256").update(bytes).digest("hex") !== hash)
					throw new Error(`loaded artifact differs from source: ${name}`);
			}
		};
		verifySource(owner.sourceId, owner.closure);
		verifySource(selected.sourceId, selected.bundle.closure);
		if (runtime.managedWorkers.retiring) {
			const retiring = runtime.managedWorkers.retiring;
			// A reaped retirement record may lag the owner's event loop. It
			// cannot justify a promotion; the owner remains the final arbiter.
			if (!Number.isSafeInteger(retiring.pid))
				return {
					kind: "hold",
					reason: "retiring worker ownership unavailable",
				};
		}
		const paths = (source) => {
			if (!/^[0-9a-f]{40}$/.test(source))
				throw new Error("source proof unavailable");
			return execFileSync(
				"git",
				["diff", "--name-only", source, targetSha, "--"],
				{ cwd: repo, encoding: "utf8" },
			)
				.trim()
				.split("\n")
				.filter(Boolean);
		};
		const changed = [
			...new Set([
				...paths(runtime.backendSourceSha).filter(isBackendInput),
				...paths(selected.sourceId).filter((path) =>
					WORKER_ONLY_PATHS.has(path),
				),
				...paths(owner.sourceId).filter(
					(path) => !WORKER_ONLY_PATHS.has(path) && !isBackendInput(path),
				),
			]),
		];
		return classifyDeployment({
			ownership: true,
			changedPaths: changed,
			compatibleWorker: owner.protocol === "hov-router-serving-v1",
			backendEligible: true,
		});
	} catch (error) {
		return {
			kind: "hold",
			reason: `deployment identity unavailable: ${error.message}`,
		};
	}
}
function validManifest(m, r) {
	const digest = (x) => typeof x === "string" && /^[0-9a-f]{64}$/.test(x);
	return (
		m &&
		(m.kind === undefined || m.kind === "backend") &&
		/^[0-9a-f-]{36}$/.test(m.transactionId) &&
		/^[0-9a-f]{40}$/.test(m.candidateSourceSha) &&
		/^[0-9a-f]{32}$/.test(m.candidateNonce) &&
		digest(m.candidateHash) &&
		digest(m.candidatePinHash) &&
		m.expectedGeneration === r.generation &&
		m.oldPid === r.oldPid &&
		String(m.oldStartTime) === String(r.oldStartTime) &&
		m.previousPinHash === r.pinHash &&
		m.schemaDigest === r.schemaDigest &&
		digest(m.schemaDigest) &&
		JSON.stringify(m.ingress) === JSON.stringify(r.ingress) &&
		fileHash(r.pinPath) === r.pinHash &&
		typeof m.candidateBinary === "string" &&
		realpathSync(m.candidateBinary) === m.candidateBinary &&
		statSync(m.candidateBinary).isFile() &&
		(statSync(m.candidateBinary).mode & 0o222) === 0 &&
		fileHash(m.candidateBinary) === m.candidateHash &&
		(retiringIdentity(r), true)
	);
}
export function prepareTransaction(dir, m, r) {
	if (!validManifest(m, r))
		throw new Error("candidate manifest incompatible or identity mismatch");
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	chmodSync(dir, 0o700);
	if (existsSync(join(dir, "intent.json"))) {
		const old = readIntent(dir);
		if (!["attached", "rolled_back"].includes(old.phase))
			throw new Error("existing transaction requires recovery");
	}
	const intent = {
		version: 1,
		phase: "prepared",
		manifest: m,
		previous: r,
		updatedAt: new Date().toISOString(),
	};
	durableWrite(join(dir, "intent.json"), intent);
	return intent;
}
// A prepared transaction no deploy acknowledged goes back to the intent it
// replaced (none, attached or rolled_back), so the runner never hands off
// with no deploy to commit. Refuses unless intent.json still holds exactly
// that prepared transaction.
export function abandonPreparedTransaction(dir, transactionId, replaced) {
	const current = readIntent(dir);
	if (
		current.phase !== "prepared" ||
		current.manifest?.transactionId !== transactionId
	)
		throw new Error("prepared transaction changed; not rewinding");
	const path = join(dir, "intent.json");
	if (replaced) {
		durableWrite(path, replaced);
		return;
	}
	unlinkSync(path);
	const fd = openSync(dir, "r");
	try {
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
}
// Legacy handoff: draining -> old_reaped. Overlap handoff: quiescing ->
// old_quiesced, where the old backend keeps finishing its streams after it
// releases the port; quiescing -> old_reaped is its fallback.
const next = {
	prepared: ["draining", "quiescing", "held"],
	draining: ["old_reaped", "held"],
	quiescing: ["old_quiesced", "old_reaped", "held"],
	old_quiesced: ["candidate_started", "held"],
	old_reaped: ["candidate_started", "held"],
	candidate_started: ["candidate_verified", "rolled_back", "held"],
	candidate_verified: ["committed", "rolled_back", "held"],
	committed: ["attached", "held"],
};
export function advanceTransaction(
	dir,
	expected,
	phase,
	evidence = {},
	exists = processExists,
	listening = portListening,
) {
	const transaction = readIntent(dir);
	if (
		transaction.manifest.kind !== undefined &&
		transaction.manifest.kind !== "backend"
	)
		throw new Error("backend phase requested for a different transaction kind");
	if (transaction.phase !== expected || !next[expected]?.includes(phase))
		throw new Error("stale transaction phase");
	const retiring = retiringIdentity(transaction.previous);
	if (
		["draining", "quiescing"].includes(phase) &&
		retiring &&
		exists(retiring.pid, retiring.startTime)
	)
		throw new Error("previous handoff is still retiring");
	if (phase === "old_quiesced") {
		if (
			!Number.isSafeInteger(evidence.backendPort) ||
			evidence.backendPort < 1 ||
			evidence.backendPort > 65535
		)
			throw new Error("backend port evidence missing");
		if (listening(evidence.backendPort))
			throw new Error("previous backend still listens");
	}
	if (
		phase === "old_reaped" &&
		exists(transaction.previous.oldPid, transaction.previous.oldStartTime)
	)
		throw new Error("previous backend is not reaped");
	if (
		phase === "candidate_started" &&
		(!Number.isSafeInteger(evidence.candidatePid) ||
			evidence.candidatePid < 1 ||
			!/^\d+$/.test(String(evidence.candidateStartTime)))
	)
		throw new Error("candidate process evidence missing");
	if (
		phase === "candidate_verified" &&
		(!transaction.candidatePid ||
			!exists(transaction.candidatePid, transaction.candidateStartTime))
	)
		throw new Error("candidate identity unavailable");
	if (
		phase === "committed" &&
		fileHash(transaction.previous.pinPath) !==
			transaction.manifest.candidatePinHash
	)
		throw new Error("candidate pin not durably committed");
	if (
		phase === "rolled_back" &&
		(!transaction.candidatePid ||
			exists(transaction.candidatePid, transaction.candidateStartTime) ||
			fileHash(transaction.previous.pinPath) !==
				transaction.manifest.previousPinHash)
	)
		throw new Error("unsafe rollback");
	const out = {
		...transaction,
		...evidence,
		phase,
		updatedAt: new Date().toISOString(),
	};
	durableWrite(join(dir, "intent.json"), out);
	return out;
}
function matchesStartup(configured, binary, hash, source, schema) {
	if (!configured) return true;
	return (
		configured.binary === binary &&
		configured.sourceSha === source &&
		configured.schemaDigest === schema &&
		fileHash(binary) === hash
	);
}
// Keep byte and metadata proofs together; only ENOENT proves absence.
function bootstrapFile(path) {
	try {
		const s = lstatSync(path);
		if (!s.isFile())
			throw new Error("bootstrap rollback requires regular files");
		return {
			bytes: readFileSync(path).toString("base64"),
			mode: s.mode & 0o7777,
			uid: s.uid,
			gid: s.gid,
		};
	} catch (error) {
		if (error.code === "ENOENT") return null;
		throw error;
	}
}
const bootstrapEqual = (a, b) => JSON.stringify(a) === JSON.stringify(b);
function bootstrapCandidateReceipt(receipt) {
	const owner = statSync(receipt.binary);
	return {
		bytes: Buffer.from(JSON.stringify({ version: 1, ...receipt })).toString(
			"base64",
		),
		mode: 0o600,
		uid: owner.uid,
		gid: owner.gid,
	};
}
function readBootstrapRollback(snapshot, digest) {
	const bytes = readFileSync(snapshot);
	if (!digest || createHash("sha256").update(bytes).digest("hex") !== digest)
		throw new Error("bootstrap rollback snapshot changed");
	return JSON.parse(bytes.toString("utf8"));
}
function restoreBootstrapFile(path, value) {
	if (bootstrapEqual(bootstrapFile(path), value)) return;
	if (value === null) {
		unlinkSync(path);
	} else {
		const stage = `${path}.restore-${process.pid}-${randomBytes(8).toString("hex")}`;
		const fd = openSync(stage, "wx", value.mode);
		try {
			writeFileSync(fd, Buffer.from(value.bytes, "base64"));
			fchownSync(fd, value.uid, value.gid);
			fchmodSync(fd, value.mode);
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
		renameSync(stage, path);
	}
	const fd = openSync(dirname(path), "r");
	try {
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
}
export function prepareBootstrapRollback(dir, receipt, pin, backup, snapshot) {
	const priorPin = bootstrapFile(pin),
		savedPin = bootstrapFile(backup);
	if (!priorPin || !bootstrapEqual(priorPin, savedPin))
		throw new Error("bootstrap pin backup differs");
	const receiptPath = join(dir, "bootstrap.json");
	const priorReceipt = bootstrapFile(receiptPath);
	const candidateReceipt = bootstrapCandidateReceipt(receipt);
	const record = {
		pin,
		backup,
		receiptPath,
		priorPin,
		priorReceipt,
		candidateReceipt,
		candidatePinHash: receipt.pinHash,
	};
	if (existsSync(snapshot))
		throw new Error("bootstrap rollback snapshot already exists");
	durableWrite(snapshot, record);
	return fileHash(snapshot);
}
export function restoreBootstrapRollback(snapshot, digest) {
	const r = readBootstrapRollback(snapshot, digest);
	if (!bootstrapEqual(bootstrapFile(r.backup), r.priorPin))
		throw new Error("bootstrap rollback backup changed");
	const pin = bootstrapFile(r.pin),
		receipt = bootstrapFile(r.receiptPath);
	if (
		!bootstrapEqual(pin, r.priorPin) &&
		(!pin ||
			fileHash(r.pin) !== r.candidatePinHash ||
			pin.mode !== r.priorPin.mode ||
			pin.uid !== r.priorPin.uid ||
			pin.gid !== r.priorPin.gid)
	)
		throw new Error("bootstrap rollback pin changed");
	if (
		!bootstrapEqual(receipt, r.priorReceipt) &&
		!bootstrapEqual(receipt, r.candidateReceipt)
	)
		throw new Error("bootstrap rollback receipt changed");
	// Both states are validated before either is restored. Each restore is
	// idempotent if interrupted between the two durable renames.
	restoreBootstrapFile(r.receiptPath, r.priorReceipt);
	restoreBootstrapFile(r.pin, r.priorPin);
}
export function prepareBootstrap(dir, receipt, rollback) {
	if (rollback) {
		const saved = readBootstrapRollback(rollback.path, rollback.digest);
		if (
			saved.receiptPath !== join(dir, "bootstrap.json") ||
			saved.candidatePinHash !== receipt.pinHash ||
			!bootstrapEqual(
				saved.candidateReceipt,
				bootstrapCandidateReceipt(receipt),
			)
		)
			throw new Error("bootstrap candidate differs from rollback snapshot");
		if (
			!bootstrapEqual(bootstrapFile(saved.pin), saved.priorPin) ||
			!bootstrapEqual(bootstrapFile(saved.backup), saved.priorPin) ||
			!bootstrapEqual(bootstrapFile(saved.receiptPath), saved.priorReceipt)
		)
			throw new Error("bootstrap prior state changed before preparation");
	}
	if (
		!/^[0-9a-f]{64}$/.test(receipt.pinHash) ||
		!/^[0-9a-f]{64}$/.test(receipt.binaryHash) ||
		!/^[0-9a-f]{40}$/.test(receipt.sourceSha) ||
		!/^[0-9a-f]{64}$/.test(receipt.schemaDigest) ||
		fileHash(receipt.binary) !== receipt.binaryHash
	)
		throw new Error("invalid bootstrap artifact");
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	chmodSync(dir, 0o700);
	if (process.geteuid?.() === 0) {
		const owner = statSync(receipt.binary);
		chownSync(dir, owner.uid, owner.gid);
	}
	if (
		existsSync(join(dir, "intent.json")) &&
		!["attached", "rolled_back"].includes(readIntent(dir).phase)
	)
		throw new Error("unfinished transaction cannot bootstrap");
	durableWrite(join(dir, "bootstrap.json"), { version: 1, ...receipt });
}
export function workerBootstrapSupersedes(
	dir,
	configured,
	exists = processExists,
) {
	const intent = readIntent(dir);
	if (
		intent.manifest.kind !== "worker" ||
		!["attached", "rolled_back"].includes(intent.phase) ||
		!configured ||
		!existsSync(join(dir, "bootstrap.json"))
	)
		return false;
	const receipt = JSON.parse(readFileSync(join(dir, "bootstrap.json"), "utf8"));
	if (
		fileHash(configured.pinPath) !== receipt.pinHash ||
		!matchesStartup(
			configured,
			receipt.binary,
			receipt.binaryHash,
			receipt.sourceSha,
			receipt.schemaDigest,
		)
	)
		return false;
	for (const proof of [
		{ pid: intent.previous.oldPid, startTime: intent.previous.oldStartTime },
		intent.previous.owner,
		intent.previous.worker,
		intent.worker,
		retiringIdentity(intent.previous),
	].filter(Boolean)) {
		if (
			!Number.isSafeInteger(proof.pid) ||
			typeof proof.startTime !== "string" ||
			exists(proof.pid, proof.startTime)
		)
			throw new Error("unreaped or ambiguous previous family");
	}
	return true;
}
/**
 * Record who owns the database: "spawning" before a backend is started,
 * "running" with its identity once it is. Returns how the record was written.
 *
 * Both writes fall back to overwriting the record in place on a full disk.
 * They have to be as certain as each other: a "spawning" record with no
 * "running" record after it holds every later start (`recoverTransaction`).
 */
export function recordBackendOwner(dir, phase, pid, start, options = {}) {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	if (
		phase !== "spawning" &&
		(phase !== "running" ||
			!Number.isSafeInteger(pid) ||
			pid < 1 ||
			!/^\d+$/.test(String(start)))
	)
		throw new Error("invalid backend ownership receipt");
	return durableWrite(
		join(dir, "owner.json"),
		{ phase, pid, start },
		{ ...options, overwriteWhenFull: true },
	);
}
// The kernel counts a process's start time in ticks since boot, and a pid
// that is handed out again starts later than that, so no process the record
// could be compared with has this one.
const NO_PROCESS_START = "0";
/**
 * Close the ownership record for a backend its runner has stopped and reaped,
 * when the record still says "spawning": the backend's own record could not
 * be written, or the backend was gone before its identity could be read.
 * Left as it is, that record holds every later start, and nothing but a
 * person would ever clear it (#827).
 *
 * The record is the one a backend that ran and stopped leaves behind:
 * "running", with the identity of a process that is no longer there. The
 * module a rollback puts back reads that form too. `start` is the start time
 * the runner read, so that a process still there under that identity holds
 * the next start; without one, the record matches no process.
 *
 * Only for a child the caller has waited for, or, with no `start`, for a
 * record the caller wrote and then started nothing for (a stop that arrived
 * first). Nothing here can check either.
 */
export function recordReapedBackendOwner(
	dir,
	pid,
	start = NO_PROCESS_START,
	options = {},
) {
	if (!/^(0|[1-9]\d{0,19})$/.test(String(start)))
		throw new Error("invalid backend ownership receipt");
	return recordBackendOwner(dir, "running", pid, String(start), options);
}
export function recoverTransaction(dir, exists = processExists, configured) {
	try {
		if (existsSync(join(dir, "owner.json"))) {
			const owner = JSON.parse(readFileSync(join(dir, "owner.json"), "utf8"));
			if (
				owner?.phase !== "running" ||
				!Number.isSafeInteger(owner.pid) ||
				owner.pid < 1 ||
				typeof owner.start !== "string" ||
				!/^(0|[1-9]\d{0,19})$/.test(owner.start) ||
				BigInt(owner.start) > 18446744073709551615n ||
				exists(owner.pid, owner.start)
			)
				return { action: "hold", reason: "unreaped_or_ambiguous_owner" };
		}
		const bootstrapPath = join(dir, "bootstrap.json");
		const intentPath = join(dir, "intent.json");
		const transaction = existsSync(intentPath) ? readIntent(dir) : null;
		if (transaction?.manifest.kind === "worker") {
			if (workerBootstrapSupersedes(dir, configured, exists))
				return { action: "start_bootstrap" };
			if (
				exists(transaction.previous.oldPid, transaction.previous.oldStartTime)
			)
				return { action: "hold", reason: "unreaped_backend" };
			if (!transaction.previous.binding || !transaction.manifest.worker)
				return { action: "hold", reason: "transaction_kind_unavailable" };
			return recoverWorkerTransaction(dir, configured, exists);
		}
		if (
			transaction &&
			transaction.manifest.kind !== undefined &&
			transaction.manifest.kind !== "backend"
		)
			return { action: "hold", reason: "transaction_kind_unavailable" };
		const retiring = transaction && retiringIdentity(transaction.previous);
		const ingress = transaction?.previous.managedWorkers;
		if (ingress) {
			for (const proof of [
				ingress.owner?.process,
				ingress.selected?.process,
				ingress.retiring?.process,
			].filter(Boolean))
				if (exists(proof.pid, proof.startTime))
					return { action: "hold", reason: "unreaped_ingress_family" };
		}
		const retainedWorker =
			transaction?.previous.managedWorkers?.selected?.bundle;
		const startupResult = (action) => {
			if (!retainedWorker) return { action };
			verifyRetainedWorkerPin(transaction.previous.pinPath, retainedWorker);
			return { action, worker: retainedWorker };
		};
		if (
			transaction &&
			((retiring && exists(retiring.pid, retiring.startTime)) ||
				exists(
					transaction.previous.oldPid,
					transaction.previous.oldStartTime,
				) ||
				(transaction.candidatePid &&
					exists(transaction.candidatePid, transaction.candidateStartTime)))
		)
			return { action: "hold", reason: "unreaped_backend" };
		if (configured && existsSync(bootstrapPath)) {
			const receipt = JSON.parse(readFileSync(bootstrapPath, "utf8"));
			if (
				(!transaction ||
					["attached", "rolled_back"].includes(transaction.phase)) &&
				fileHash(configured.pinPath) === receipt.pinHash &&
				matchesStartup(
					configured,
					receipt.binary,
					receipt.binaryHash,
					receipt.sourceSha,
					receipt.schemaDigest,
				)
			)
				return { action: "start_bootstrap" };
		}
		if (!transaction) return { action: "start" };
		const hash = fileHash(transaction.previous.pinPath);
		if (
			["prepared", "rolled_back"].includes(transaction.phase) &&
			hash === transaction.manifest.previousPinHash &&
			matchesStartup(
				configured,
				transaction.previous.binary,
				transaction.previous.binaryHash,
				transaction.previous.backendSourceSha,
				transaction.previous.schemaDigest,
			)
		)
			return startupResult("start_previous");
		if (
			["committed", "attached"].includes(transaction.phase) &&
			hash === transaction.manifest.candidatePinHash &&
			matchesStartup(
				configured,
				transaction.manifest.candidateBinary,
				transaction.manifest.candidateHash,
				transaction.manifest.candidateSourceSha,
				transaction.manifest.schemaDigest,
			)
		)
			return startupResult("start_candidate");
		return { action: "hold", reason: "transaction_ambiguous" };
	} catch {
		return { action: "hold", reason: "identity_unavailable" };
	}
}
// Deploy control is three newline-delimited messages: the prepare command,
// the listener's prepared reply, and the client's acknowledgement, which the
// listener answers with a handoff confirmation before it exits 67. Preparing
// hashes the whole candidate and fsyncs the intent, which took longer than
// the client's old 3 s timeout on a loaded host on 2026-11-06.
const CLIENT_IDLE_TIMEOUT_MS = 60_000;
const COMMAND_TIMEOUT_MS = 2_000;
const ACK_TIMEOUT_MS = 30_000;
// Resolves with the listener's refusal or its handoff confirmation. Anything
// else rejects: the deploy then cannot tell whether a handoff started.
async function client(dir, command) {
	const runtime = JSON.parse(readFileSync(join(dir, "runtime.json"), "utf8"));
	const control = runtime.controlDir;
	const secret = readFileSync(join(control, "deploy-credential"), "utf8");
	return await new Promise((resolve, reject) => {
		const socket = net.createConnection(join(control, "deploy.sock"));
		let input = "",
			reply = null,
			settled = false;
		const finish = (error, value) => {
			if (settled) return;
			settled = true;
			socket.destroy();
			if (error) reject(error);
			else resolve(value);
		};
		socket.setTimeout(CLIENT_IDLE_TIMEOUT_MS, () =>
			finish(new Error("transaction command timeout")),
		);
		socket.on("error", (error) => finish(error));
		socket.on("close", () =>
			finish(
				new Error(
					reply ? "handoff not confirmed" : "transaction reply missing",
				),
			),
		);
		socket.on("connect", () =>
			socket.write(JSON.stringify({ ...command, secret }) + "\n"),
		);
		socket.on("data", (c) => {
			input += c;
			if (input.length > 4096) return finish(new Error("response too large"));
			for (let end = input.indexOf("\n"); end >= 0; end = input.indexOf("\n")) {
				let message;
				try {
					message = JSON.parse(input.slice(0, end));
				} catch (error) {
					return finish(error);
				}
				input = input.slice(end + 1);
				if (reply)
					return message.ok && message.phase === "handoff"
						? finish(null, message)
						: finish(new Error("handoff not confirmed"));
				reply = message;
				if (command.command?.startsWith("worker-"))
					return finish(null, message);
				if (!message.ok) return finish(null, message);
				socket.write(
					JSON.stringify({ ack: command.manifest?.transactionId }) + "\n",
				);
			}
		});
	});
}
/**
 * Store the listener's credential. A runner keeps its control directory from
 * one start to the next, so the last listener's credential file is usually
 * there, and writing over it needs no new block where making it again would.
 *
 * Returns "in-place" when the file was written over as it stood, and
 * "replaced" when it was made or cut to length first. The file looks the same
 * afterwards either way, so this is the only way to tell which happened.
 */
export function writeCredential(path, credential) {
	let fd;
	try {
		fd = openSync(path, "r+");
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
	}
	if (fd !== undefined) {
		try {
			if (fstatSync(fd).size === credential.length) {
				fchmodSync(fd, 0o600);
				writeSync(fd, credential, 0);
				return "in-place";
			}
		} finally {
			closeSync(fd);
		}
	}
	writeFileSync(path, credential, { mode: 0o600 });
	chmodSync(path, 0o600);
	return "replaced";
}
const RECORD_RETRY_BASE_MS = 250;
const RECORD_RETRY_MAX_MS = 30_000;
/**
 * Write the record a deploy finds the listener by (`runtime.json`), waiting
 * for space when there is none. Resolves to what `durableWrite` returned.
 *
 * The listener starts once the stack is ready, and the runner takes a
 * listener that exits for a stack that failed. A full disk leaves the last
 * listener's record to write over, but an install whose disk filled before
 * its first record was written has none. There the listener used to exit:
 * three times, and the runner gave up, with a backend that had started every
 * time (#827).
 *
 * While it waits there is no record, so a deploy finds no listener and does
 * a full restart. Any failure but a full disk is thrown at once.
 *
 * `write`, `sleep` and `log` stand in for the real ones in tests.
 */
export async function recordWhenThereIsSpace(
	path,
	value,
	{
		write,
		sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
		log = (line) => console.error(line),
	} = {},
) {
	let delay = RECORD_RETRY_BASE_MS;
	let tries = 0;
	for (;;) {
		tries += 1;
		try {
			const how = durableWrite(path, value, {
				overwriteWhenFull: true,
				...(write ? { write } : {}),
			});
			if (tries > 1)
				log(
					`backend transaction: the deploy listener is recorded; tries=${tries}`,
				);
			return how;
		} catch (error) {
			if (!outOfSpace(error)) throw error;
			if (tries === 1)
				log(
					`backend transaction: no space to record the deploy listener (${error.code}); waiting for space. The stack keeps serving, and a deploy does a full restart until the record is written`,
				);
		}
		await sleep(delay);
		delay = Math.min(delay * 2, RECORD_RETRY_MAX_MS);
	}
}
async function serve(dir, runtime) {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	chmodSync(dir, 0o700);
	if (process.env.HOV_ROUTER_GUARD_MANAGED_WORKERS === "1")
		runtime.managedWorkers = (
			await workerControl(runtime, { command: "worker-status" })
		).identity;
	const credential = randomBytes(32).toString("base64url");
	writeCredential(join(runtime.controlDir, "deploy-credential"), credential);
	const socketPath = join(runtime.controlDir, "deploy.sock");
	// Before the record is written, which can take as long as the disk stays
	// full: an older record and an older socket must not stand in for a
	// listener that is not listening yet.
	try {
		unlinkSync(socketPath);
	} catch {}
	// The prepared transaction awaiting its acknowledgement or handed off.
	let pending = null;
	const sockets = new Set();
	let server = null;
	// A signal leaves an unacknowledged prepare on disk on purpose: the RSS
	// recycle path retires this listener and adopts a prepared intent whose
	// reply was lost, and boot recovery restarts the previous build.
	// Installed before the record is written: with no handler a signal ends
	// the process wherever it is, which can be between making a staged file
	// and removing it.
	for (const sig of ["SIGTERM", "SIGINT"])
		process.on(sig, () => {
			server?.close();
			for (const s of sockets) s.destroy();
			process.exit(0);
		});
	// What a deploy reads to find this listener. A full disk must not stop a
	// start here either: the record is overwritten in place when it has to
	// be, and waited for when there is none to overwrite.
	await recordWhenThereIsSpace(join(dir, "runtime.json"), {
		...runtime,
		deploymentPid: process.pid,
	});
	server = net.createServer((socket) => {
		if (sockets.size >= 4) {
			socket.destroy();
			return;
		}
		sockets.add(socket);
		let input = "",
			stage = "command",
			ours = null,
			timer;
		const bound = (ms) => {
			clearTimeout(timer);
			timer = setTimeout(() => socket.destroy(), ms);
		};
		bound(COMMAND_TIMEOUT_MS);
		socket.on("error", () => {});
		socket.on("close", () => {
			clearTimeout(timer);
			sockets.delete(socket);
			if (stage === "committed") {
				server.close(() => process.exit(67));
				for (const other of sockets) other.destroy();
			} else if (stage === "awaiting_ack") {
				try {
					abandonPreparedTransaction(
						dir,
						ours.manifest.transactionId,
						ours.replaced,
					);
					pending = null;
				} catch (error) {
					// Something else wrote intent.json: keep refusing prepares.
					console.error(`backend transaction held: ${error.message}`);
				}
			}
		});
		socket.on("data", async (chunk) => {
			if (stage !== "command" && stage !== "awaiting_ack") return;
			input += chunk;
			if (input.length > 8192) {
				socket.destroy();
				return;
			}
			const end = input.indexOf("\n");
			if (end < 0) return;
			const line = input.slice(0, end);
			input = input.slice(end + 1);
			if (stage === "awaiting_ack") {
				let ack;
				try {
					ack = JSON.parse(line).ack;
				} catch {}
				if (ack !== ours.manifest.transactionId) {
					socket.destroy();
					return;
				}
				stage = "committed";
				socket.end(JSON.stringify({ ok: true, phase: "handoff" }) + "\n");
				bound(COMMAND_TIMEOUT_MS);
				return;
			}
			let result;
			try {
				const command = JSON.parse(line);
				const a = Buffer.from(String(command.secret || "")),
					b = Buffer.from(credential);
				if (a.length !== b.length || !timingSafeEqual(a, b))
					throw new Error("unauthorized");
				if (command.command.startsWith("worker-")) {
					stage = "worker";
					bound(CLIENT_IDLE_TIMEOUT_MS);
					const result = await workerControl(runtime, command);
					const identity = (
						await workerControl(runtime, { command: "worker-status" })
					).identity;
					if (
						[
							"worker-status",
							"worker-select",
							"worker-rollback",
							"worker-release",
						].includes(command.command)
					) {
						runtime = {
							...runtime,
							...(command.command === "worker-status"
								? {}
								: { pinHash: fileHash(runtime.pinPath) }),
							managedWorkers: identity,
						};
						await recordWhenThereIsSpace(join(dir, "runtime.json"), {
							...runtime,
							deploymentPid: process.pid,
						});
					}
					socket.end(
						JSON.stringify(
							command.command === "worker-status" ? { ok: true } : result,
						) + "\n",
					);
					bound(COMMAND_TIMEOUT_MS);
					return;
				}
				if (command.command !== "prepare" || pending)
					throw new Error("invalid control phase");
				const replaced = existsSync(join(dir, "intent.json"))
					? readIntent(dir)
					: null;
				prepareTransaction(dir, command.manifest, runtime);
				ours = pending = { manifest: command.manifest, replaced };
				stage = "awaiting_ack";
				result = { ok: true, phase: "prepared" };
			} catch {
				stage = "rejected";
				result = { ok: false, reason: "manifest_or_control_rejected" };
			}
			if (stage === "awaiting_ack") {
				socket.write(JSON.stringify(result) + "\n");
				bound(ACK_TIMEOUT_MS);
			} else {
				socket.end(JSON.stringify(result) + "\n");
				bound(COMMAND_TIMEOUT_MS);
			}
		});
	});
	server.listen(socketPath, () => chmodSync(socketPath, 0o600));
}
if (
	process.argv[1] &&
	process.argv[1] !== "-" &&
	existsSync(process.argv[1]) &&
	realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
	const [command, dir, ...args] = process.argv.slice(2);
	// The start cannot do without these, and the runner waits for space
	// instead of giving up when one of them finds none.
	const ownership = ["owner-spawning", "owner-started", "owner-reaped"];
	const noteInPlace = (how) => {
		if (how === "in-place")
			console.error(
				`backend transaction: no space for a new file; ${command} wrote over the existing record`,
			);
	};
	try {
		if (command === "classify") {
			const recorded = JSON.parse(readFileSync(dir, "utf8"));
			let liveRuntime;
			let healthIdentity;
			const readHealthIdentity = async () => {
				if (!args[3]) throw new Error("fresh ingress health proof unavailable");
				const response = await fetch(args[3], {
					signal: AbortSignal.timeout(5000),
				});
				if (!response.ok) throw new Error("ingress health unavailable");
				const health = await response.json();
				if (
					!health.managedWorkers?.selected ||
					!same(health.managedWorkers.owner, recorded.managedWorkers.owner) ||
					health.runtime?.process?.upstreamPid !== recorded.oldPid ||
					!processExists(recorded.oldPid, recorded.oldStartTime)
				)
					throw new Error(
						"fresh ingress ownership differs from runtime record",
					);
				return health.managedWorkers;
			};
			if (recorded.managedWorkers) {
				healthIdentity = await readHealthIdentity();
				liveRuntime = { ...recorded, managedWorkers: healthIdentity };
			}
			const result = classifyInstalledDeployment(
				dir,
				args[0],
				args[1],
				args[2],
				liveRuntime,
			);
			if (
				healthIdentity &&
				(!same(healthIdentity, await readHealthIdentity()) ||
					!same(recorded, JSON.parse(readFileSync(dir, "utf8"))) ||
					fileHash(recorded.pinPath) !== recorded.pinHash)
			)
				throw new Error("ingress ownership changed during classification");
			console.log(result.reason);
			process.exitCode = { backend: 0, full: 1, hold: 2, worker: 3, none: 4 }[
				result.kind
			];
		} else if (command === "wait-commit") {
			if (!(await waitForBackendCommit(dir, process.env.HOV_ROUTER_DEPLOYMENT_TRANSACTION_ID)))
				process.exitCode = 1;
		} else if (command === "serve") {
			// The runner passes what to serve in the environment. A file is
			// still read when one is named.
			const input = args[0]
				? readFileSync(args[0], "utf8")
				: process.env.HOV_ROUTER_DEPLOYMENT_RUNTIME;
			if (!input)
				throw new Error(
					"serve needs a runtime file or HOV_ROUTER_DEPLOYMENT_RUNTIME",
				);
			await serve(dir, JSON.parse(input));
		} else if (command === "client") {
			const result = await client(
				dir,
				JSON.parse(readFileSync(args[0], "utf8")),
			);
			console.log(JSON.stringify(result));
			if (!result.ok) process.exitCode = 1;
		} else if (command === "worker-commit") {
			commitWorkerTransaction(dir, args[0]);
		} else if (command === "worker-reconcile") {
			const intent = readIntent(dir);
			if (intent.manifest.kind !== "worker")
				throw new Error("not a worker transaction");
			const runtime = JSON.parse(
				readFileSync(join(dir, "runtime.json"), "utf8"),
			);
			const status = await workerControl(runtime, { command: "worker-status" });
			if (
				fileHash(intent.previous.pinPath) === intent.manifest.previousPinHash &&
				["prepared", "worker_ready", "rolled_back"].includes(intent.phase)
			) {
				if (intent.phase !== "rolled_back")
					await workerControl(runtime, {
						command: "worker-cancel",
						transactionId: intent.manifest.transactionId,
					});
			} else {
				verifyWorkerDecision(
					dir,
					intent.manifest.transactionId,
					intent.phase === "attached"
						? intent.manifest.binding
						: status.identity.owner.binding,
				);
				if (intent.phase === "worker_ready")
					await workerControl(runtime, {
						command: "worker-select",
						id: status.identity.candidate?.id,
					});
				const selected = (
					await workerControl(runtime, { command: "worker-status" })
				).identity;
				if (intent.phase !== "attached") {
					if (intent.phase !== "worker_verified")
						await workerControl(runtime, {
							command: "worker-verify",
							id: selected.selected.id,
						});
					await workerControl(runtime, {
						command: "worker-release",
						id: selected.retiring.id,
					});
				}
			}
		} else if (command === "owner-spawning")
			noteInPlace(recordBackendOwner(dir, "spawning"));
		else if (command === "owner-started")
			noteInPlace(recordBackendOwner(dir, "running", Number(args[0]), args[1]));
		else if (command === "owner-reaped")
			noteInPlace(recordReapedBackendOwner(dir, Number(args[0]), args[1]));
		else if (command === "advance")
			console.log(
				JSON.stringify(
					advanceTransaction(
						dir,
						args[0],
						args[1],
						args[2] ? JSON.parse(args[2]) : {},
					),
				),
			);
		else if (command === "recover") {
			const result = recoverTransaction(dir, processExists, {
				binary: process.env.HOV_ROUTER_BIN,
				sourceSha: process.env.HOV_ROUTER_SOURCE_SHA,
				schemaDigest: process.env.HOV_ROUTER_SCHEMA_DIGEST,
				pinPath: process.env.HOV_ROUTER_PIN_PATH,
			});
			console.log(JSON.stringify(result));
			if (result.action === "hold") process.exitCode = 70;
		} else throw new Error("unknown transaction command");
	} catch (error) {
		console.error(`backend transaction held: ${error.message}`);
		if (command === "classify")
			console.log(`deployment identity unavailable: ${error.message}`);
		process.exitCode =
			command === "classify"
				? 2
				: ownership.includes(command) && outOfSpace(error)
					? OUT_OF_SPACE_EXIT_STATUS
					: 70;
	}
}
