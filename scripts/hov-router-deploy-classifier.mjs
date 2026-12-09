#!/usr/bin/env node
// Deploy-time classifier. Standalone from OWNER_MODULES and WORKER_MODULES so
// edits to classification policy or scripts/deploy-hov-router.sh never alter
// the live guard owner or worker closures.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
	fileHash,
	OWNER_MODULES,
	processExists,
	verifyWorkerArtifact,
	verifyWorkerClosure,
	WORKER_MODULES,
} from "./hov-router-deployment-transaction.mjs";

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

export const OWNER_RUNTIME_PATHS = new Set([
	"scripts/run-hov-router.sh",
	...OWNER_MODULES.map((name) => `scripts/${name}`),
]);

export const WORKER_ONLY_MODULES = WORKER_MODULES.filter(
	(name) => !OWNER_MODULES.includes(name),
);

export const WORKER_ONLY_PATHS = new Set(
	WORKER_ONLY_MODULES.map((name) => `scripts/${name}`),
);

export function isBackendInput(path) {
	if (typeof path !== "string") return false;
	// Tests and package docs under apps/ or packages/ are never compiled into the binary.
	if (
		/(^|\/)__tests__\//.test(path) ||
		/\.test\.[cm]?[jt]sx?$/.test(path) ||
		/\.spec\.[cm]?[jt]sx?$/.test(path) ||
		/(^|\/)(README|CHANGELOG)\.md$/i.test(path)
	)
		return false;
	if (/^(apps|packages)\//.test(path)) return true;
	return /^(bun\.lockb?|package\.json|tsconfig[^/]*\.json|\.bun-version)$/.test(
		path,
	);
}

// Positive runtime-closure classification. CI proves closure completeness
// against Bun.build({ metafile: true }), the static ESM import graphs of the
// owner and worker entrypoints, and deploy-hov-router.sh's installed file list.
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
	let ownerPath = null;
	let worker = false;
	let backend = false;
	for (const path of changedPaths) {
		if (OWNER_RUNTIME_PATHS.has(path)) {
			ownerPath ??= path;
			continue;
		}
		if (WORKER_ONLY_PATHS.has(path)) {
			worker = true;
			continue;
		}
		if (isBackendInput(path)) {
			backend = true;
			continue;
		}
	}
	if (ownerPath)
		return {
			kind: "full",
			reason: `owner runtime closure changed: ${ownerPath}`,
		};
	if (worker && backend)
		return { kind: "full", reason: "mixed backend and worker inputs" };
	if (worker)
		return compatibleWorker === true
			? { kind: "worker", reason: "compatible worker inputs only" }
			: {
					kind: "full",
					reason: "worker protocol compatibility unavailable",
				};
	if (backend)
		return backendEligible === true
			? { kind: "backend", reason: "backend executable inputs only" }
			: { kind: "full", reason: "backend handoff ineligible" };
	return { kind: "none", reason: "all runtime closures unchanged" };
}

function sha256(bytes) {
	return createHash("sha256").update(bytes).digest("hex");
}

function targetFileHash(repo, targetSha, repoPath) {
	try {
		const bytes = execFileSync("git", ["show", `${targetSha}:${repoPath}`], {
			cwd: repo,
			stdio: ["ignore", "pipe", "pipe"],
		});
		return sha256(bytes);
	} catch {
		return null;
	}
}

function closureHashesByName(closure) {
	const map = new Map();
	for (const [path, hash] of Object.entries(closure)) {
		const name = path.slice(path.lastIndexOf("/") + 1);
		map.set(name, hash);
	}
	return map;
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
				if (sha256(bytes) !== hash)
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
		if (!/^[0-9a-f]{40}$/.test(targetSha))
			throw new Error("target source proof unavailable");
		if (!/^[0-9a-f]{40}$/.test(runtime.backendSourceSha))
			throw new Error("source proof unavailable");

		// Compare target commit bytes directly against live running owner and
		// worker closure hashes. Any addition, removal or byte change triggers
		// the corresponding closure transition without relying on repo blocklists.
		const liveOwnerHashes = closureHashesByName(owner.closure);
		for (const liveName of liveOwnerHashes.keys()) {
			if (!OWNER_MODULES.includes(liveName)) {
				return {
					kind: "full",
					reason: `owner runtime closure membership changed: scripts/${liveName}`,
				};
			}
		}
		liveOwnerHashes.set("run-hov-router.sh", runtime.ingress.runner);

		const changed = [];
		for (const relPath of OWNER_RUNTIME_PATHS) {
			const name = relPath.slice("scripts/".length);
			const targetHash = targetFileHash(repo, targetSha, relPath);
			if (!targetHash) {
				return {
					kind: "full",
					reason: `owner runtime closure file missing in target: ${relPath}`,
				};
			}
			if (targetHash !== liveOwnerHashes.get(name)) changed.push(relPath);
		}

		const liveWorkerHashes = closureHashesByName(selected.bundle.closure);
		let workerMembershipChanged = false;
		for (const liveName of liveWorkerHashes.keys()) {
			if (!WORKER_MODULES.includes(liveName)) {
				workerMembershipChanged = true;
				break;
			}
		}
		for (const name of WORKER_MODULES) {
			const relPath = `scripts/${name}`;
			const targetHash = targetFileHash(repo, targetSha, relPath);
			if (!targetHash) {
				return {
					kind: "full",
					reason: `worker runtime closure file missing in target: ${relPath}`,
				};
			}
			if (targetHash !== liveWorkerHashes.get(name)) {
				changed.push(
					WORKER_ONLY_PATHS.has(relPath)
						? relPath
						: "scripts/hov-router-guard-worker.mjs",
				);
			}
		}
		if (workerMembershipChanged && !changed.some((p) => WORKER_ONLY_PATHS.has(p)))
			changed.push("scripts/hov-router-guard-worker.mjs");

		const backendDiff = execFileSync(
			"git",
			["diff", "--name-only", runtime.backendSourceSha, targetSha, "--"],
			{ cwd: repo, encoding: "utf8" },
		)
			.trim()
			.split("\n")
			.filter(Boolean);
		for (const path of backendDiff) {
			if (isBackendInput(path)) changed.push(path);
		}

		return classifyDeployment({
			ownership: true,
			changedPaths: [...new Set(changed)],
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

if (
	process.argv[1] &&
	process.argv[1] !== "-" &&
	existsSync(process.argv[1]) &&
	realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
	const [command, dir, ...args] = process.argv.slice(2);
	try {
		if (command !== "classify")
			throw new Error("unknown deploy classifier command");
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
				throw new Error("fresh ingress ownership differs from runtime record");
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
	} catch (error) {
		console.error(`backend transaction held: ${error.message}`);
		console.log(`deployment identity unavailable: ${error.message}`);
		process.exitCode = 2;
	}
}
