// Which restart a deploy needs. Same arguments, output and exit codes as
// `hov-router-deployment-transaction.mjs classify`, which answers first and
// proves the live processes, the pin and the installed files. A last argument
// `same-unit` says the deploy proved that its scripts still write the installed
// unit (renders_installed_pin).
//
// That classifier calls every file it does not know a full restart, so a
// Dockerfile (#1155), CONCEPTS.md (#1172) or a CI workflow closed the ingress
// although nothing running had changed. It is also one of the running guard's
// own modules: growing its list there costs the full restart it would save.
// Only the deploy runs this file. It takes up that one answer and asks what the
// running ingress was really made from.
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
	OWNER_MODULES,
	WORKER_MODULES,
	classifyDeployment,
} from "./hov-router-deployment-transaction.mjs";

const inScripts = (name) => `scripts/${name}`;
// What the guard and the runner load.
const INGRESS_FILES = new Set(
	[...OWNER_MODULES, ...WORKER_MODULES, "run-hov-router.sh"].map(inScripts),
);
// The scripts that write their unit. They matter only through that unit.
const UNIT_WRITERS = new Set(
	["deploy-hov-router.sh", "deploy-hov-router-lib.sh"].map(inScripts),
);
// Read by the deploy alone.
const DEPLOY_ONLY = new Set(
	["hov-router-deploy-classify.mjs", "hov-router-schema-check.ts"].map(
		inScripts,
	),
);
// The ones a worker transaction can replace while the ingress keeps running.
const WORKER_FILES = new Set(
	[
		"hov-router-guard.mjs",
		"hov-router-guard-worker.mjs",
		"hov-router-guard-policy.mjs",
	].map(inScripts),
);
const NOT_BUILT =
	/^(docs|\.claude|\.github)\/|(^|\/)__tests__\/|\.md$|^\.release-please-manifest\.json$/;

/** Judge each file against the commit the part that uses it was built from. */
export function classifyByUse(repo, runtime, target, sameUnit = false) {
	const { owner, selected } = runtime.managedWorkers;
	const changedSince = (source) =>
		execFileSync(
			"git",
			["diff", "--no-renames", "--name-only", source, target, "--"],
			{ cwd: repo, encoding: "utf8" },
		)
			.split("\n")
			.filter(Boolean);
	return classifyDeployment({
		ownership: true,
		changedPaths: [
			...changedSince(owner.sourceId).filter(
				(path) =>
					(INGRESS_FILES.has(path) && !WORKER_FILES.has(path)) ||
					(UNIT_WRITERS.has(path) && !sameUnit),
			),
			...changedSince(selected.sourceId).filter((path) =>
				WORKER_FILES.has(path),
			),
			...changedSince(runtime.backendSourceSha)
				.filter(
					(path) =>
						!INGRESS_FILES.has(path) &&
						!UNIT_WRITERS.has(path) &&
						!DEPLOY_ONLY.has(path),
				)
				// Nothing running reads any other file, so at worst it changes the
				// binary: a file outside apps/ and packages/ counts as one inside.
				.flatMap((path) => {
					if (/^(apps|packages)\//.test(path)) return [path];
					return NOT_BUILT.test(path) ? [] : ["apps/"];
				}),
		],
		compatibleWorker: owner.protocol === "hov-router-serving-v1",
		backendEligible: true,
	});
}

if (
	process.argv[1] &&
	realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
	const [runtimePath, repo, target, schema, guardHealth, unit] =
		process.argv.slice(2);
	const first = spawnSync(
		process.execPath,
		[
			fileURLToPath(
				new URL("./hov-router-deployment-transaction.mjs", import.meta.url),
			),
			"classify",
			runtimePath,
			repo,
			target,
			schema,
			guardHealth,
		],
		{ encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
	);
	let reason = (first.stdout ?? "").trim() || "deployment classifier failed";
	process.exitCode = first.status ?? 2;
	if (first.status === 1 && reason.startsWith("runtime input changed: ")) {
		try {
			const verdict = classifyByUse(
				repo,
				JSON.parse(readFileSync(runtimePath, "utf8")),
				target,
				unit === "same-unit",
			);
			reason = verdict.reason;
			process.exitCode = { backend: 0, full: 1, worker: 3, none: 4 }[
				verdict.kind
			];
		} catch (error) {
			// The first answer stands: a full restart.
			console.error(`restart not reconsidered: ${error.message}`);
		}
	}
	console.log(reason);
}
