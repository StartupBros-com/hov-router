import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { classifyByUse } from "../hov-router-deploy-classify.mjs";
import {
	OWNER_MODULES,
	WORKER_MODULES,
	classifyDeployment,
} from "../hov-router-deployment-transaction.mjs";

const repoRoot = resolve(import.meta.dir, "../..");
const root = mkdtempSync(join(tmpdir(), "hov-deploy-classify-"));
const git = (...args: string[]) => {
	const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
	if (result.status !== 0) throw new Error(result.stderr);
	return result.stdout.trim();
};
/** Commit one change to each path on top of `from`; null deletes the path. */
const commit = (from: string, changes: Record<string, string | null>) => {
	git("checkout", "-q", "--detach", from);
	for (const [path, text] of Object.entries(changes)) {
		if (text === null) git("rm", "-q", path);
		else {
			mkdirSync(dirname(join(root, path)), { recursive: true });
			writeFileSync(join(root, path), text);
			git("add", path);
		}
	}
	git("commit", "-q", "-m", "chore: change");
	return git("rev-parse", "HEAD");
};
const guardFiles = [
	...new Set([...OWNER_MODULES, ...WORKER_MODULES, "run-hov-router.sh"]),
].map((name) => `scripts/${name}`);
let installed: string;

beforeAll(() => {
	git("init", "-q", "-b", "fixture");
	git("config", "user.name", "Fixture");
	git("config", "user.email", "fixture@example.invalid");
	git("commit", "-q", "--allow-empty", "-m", "chore: start");
	installed = commit("HEAD", {
		...Object.fromEntries(guardFiles.map((path) => [path, `// ${path}\n`])),
		"scripts/deploy-hov-router.sh": "deploy\n",
		"scripts/deploy-hov-router-lib.sh": "lib\n",
		"packages/core/src/version.ts": "1\n",
	});
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

type Built = {
	owner?: string;
	worker?: string;
	backend?: string;
	protocol?: string;
};
const kind = (target: string, built: Built = {}, sameUnit = false) =>
	classifyByUse(
		root,
		{
			backendSourceSha: built.backend ?? installed,
			managedWorkers: {
				owner: {
					sourceId: built.owner ?? installed,
					protocol: built.protocol ?? "hov-router-serving-v1",
				},
				selected: { sourceId: built.worker ?? installed },
			},
		},
		target,
		sameUnit,
	).kind;

test("only a file the running ingress uses forces a full restart", () => {
	for (const [path, expected] of [
		["Dockerfile", "backend"],
		["docker-compose.yml", "backend"],
		["biome.json", "backend"],
		["scripts/run-agy-adapter.sh", "backend"],
		["a-file-nobody-has-thought-of", "backend"],
		["bun.lock", "backend"],
		["packages/core/src/version.ts", "backend"],
		["packages/core/src/prompt.md", "backend"],
		["CONCEPTS.md", "none"],
		["AGENTS.md", "none"],
		[".release-please-manifest.json", "none"],
		["docs/deployment.md", "none"],
		[".github/workflows/managed-routing-postgres.yml", "none"],
		["scripts/__tests__/deploy-hov-router.test.ts", "none"],
		["scripts/hov-router-deploy-classify.mjs", "none"],
		["scripts/hov-router-schema-check.ts", "none"],
		["scripts/hov-router-guard-worker.mjs", "worker"],
		["scripts/hov-router-guard-admission.mjs", "full"],
		["scripts/run-hov-router.sh", "full"],
		["scripts/deploy-hov-router.sh", "full"],
		["scripts/deploy-hov-router-lib.sh", "full"],
	]) {
		const target = commit(installed, { [path]: "new\n" });
		expect({ path, kind: kind(target) }).toEqual({ path, kind: expected });
	}
}, 30000);

test("the scripts that write the unit count only when the unit would differ", () => {
	const scripts = {
		"scripts/deploy-hov-router.sh": "new\n",
		"scripts/deploy-hov-router-lib.sh": "new\n",
	};
	const alone = commit(installed, scripts);
	expect(kind(alone)).toBe("full");
	expect(kind(alone, {}, true)).toBe("none");
	expect(
		kind(
			commit(installed, { ...scripts, "packages/core/src/version.ts": "2\n" }),
			{},
			true,
		),
	).toBe("backend");
	expect(
		kind(
			commit(installed, { ...scripts, "scripts/run-hov-router.sh": "new\n" }),
			{},
			true,
		),
	).toBe("full");
});

test("a harmless file never hides one that matters", () => {
	const alongside = (path: string, text: string | null) =>
		commit(installed, {
			"CONCEPTS.md": "new\n",
			Dockerfile: "new\n",
			[path]: text,
		});
	const owner = "scripts/hov-router-guard-owner.mjs";
	expect(kind(alongside(owner, "new\n"))).toBe("full");
	// Deleted, not edited: the running ingress still loads it.
	expect(kind(alongside(owner, null))).toBe("full");
	// The Dockerfile counts as a backend input, and a worker transaction cannot
	// carry one.
	const worker = "scripts/hov-router-guard-worker.mjs";
	expect(kind(alongside(worker, "new\n"))).toBe("full");
	const workerOnly = commit(installed, {
		"CONCEPTS.md": "new\n",
		[worker]: "new\n",
	});
	expect(kind(workerOnly)).toBe("worker");
	expect(kind(workerOnly, { protocol: "older" })).toBe("full");
});

test("a renamed ingress file is a full restart", () => {
	git("checkout", "-q", "--detach", installed);
	git("mv", "scripts/run-hov-router.sh", "scripts/start-hov-router.sh");
	git("commit", "-q", "-m", "chore: rename");
	expect(kind(git("rev-parse", "HEAD"))).toBe("full");
});

test("each part is judged against the commit it was built from", () => {
	// A backend deploy already carried the Dockerfile. The ingress is still from
	// the older commit, and the next deploy must not count that file again.
	const backend = commit(installed, { Dockerfile: "new\n" });
	const docs = commit(backend, { "CONCEPTS.md": "new\n" });
	expect(kind(docs, { backend })).toBe("none");

	const worker = commit(installed, {
		"scripts/hov-router-guard-policy.mjs": "new\n",
	});
	const app = commit(worker, { "apps/cli/src/main.ts": "new\n" });
	expect(kind(app, { worker })).toBe("backend");
	// The same target with the older worker still selected needs both.
	expect(kind(app)).toBe("full");

	// An ingress change stays pending until the ingress itself is replaced.
	const owner = commit(installed, {
		"scripts/hov-router-guard-config.mjs": "new\n",
	});
	const later = commit(owner, { "CONCEPTS.md": "new\n" });
	expect(kind(later, { backend: owner, worker: owner })).toBe("full");
	expect(kind(later, { backend: owner, worker: owner, owner })).toBe("none");
});

test("the restart list covers every file the guard and runner load", () => {
	for (const path of guardFiles) {
		const source = readFileSync(join(repoRoot, path), "utf8");
		// Relative imports, and the modules the runner starts by path.
		for (const [, name] of source.matchAll(
			/(?:"\.{1,2}|\))\/([\w./-]+\.\w+)"/g,
		))
			expect(guardFiles).toContain(`scripts/${name}`);
	}
});

test("both classifiers agree on every guard and runner file", () => {
	for (const path of guardFiles) {
		const first = classifyDeployment({
			ownership: true,
			changedPaths: [path],
			compatibleWorker: true,
			backendEligible: true,
		});
		const target = commit(installed, { [path]: "new\n" });
		expect({ path, kind: kind(target) }).toEqual({ path, kind: first.kind });
	}
});
