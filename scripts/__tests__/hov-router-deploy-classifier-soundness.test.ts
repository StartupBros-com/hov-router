import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import tailwind from "bun-plugin-tailwind";
import {
	isBackendInput,
	OWNER_RUNTIME_PATHS,
	WORKER_ONLY_PATHS,
	classifyDeployment,
} from "../hov-router-deploy-classifier.mjs";
import {
	OWNER_MODULES,
	WORKER_MODULES,
} from "../hov-router-deployment-transaction.mjs";

const REPO_ROOT = resolve(import.meta.dir, "../..");

/**
 * Recursively trace local ESM imports and sibling `new URL("./...", import.meta.url)`
 * references from a scripts/ entrypoint.
 * - `static`: files unconditionally loaded into the process via static ESM import/export.
 * - `dynamic`: files referenced via dynamic `import()` or `new URL("./...", import.meta.url)`.
 */
function traceScriptClosure(entryRelPath: string): {
	staticFiles: Set<string>;
	dynamicFiles: Set<string>;
} {
	const transpiler = new Bun.Transpiler({ loader: "js" });
	const staticFiles = new Set<string>();
	const dynamicFiles = new Set<string>();
	const queue = [entryRelPath];

	const resolveLocal = (fromAbs: string, spec: string): string | null => {
		if (!spec.startsWith("./") && !spec.startsWith("../")) return null;
		const targetAbs = resolve(dirname(fromAbs), spec);
		if (!existsSync(targetAbs)) return null;
		return relative(REPO_ROOT, targetAbs).replaceAll("\\", "/");
	};

	while (queue.length > 0) {
		const rel = queue.pop() as string;
		if (staticFiles.has(rel)) continue;
		staticFiles.add(rel);
		const abs = join(REPO_ROOT, rel);
		const code = readFileSync(abs, "utf8");
		const scanSource = code.replace(/^#![^\n]*\n/, "");
		for (const imp of transpiler.scanImports(scanSource)) {
			const targetRel = resolveLocal(abs, imp.path);
			if (!targetRel) continue;
			if (imp.kind === "dynamic-import") {
				dynamicFiles.add(targetRel);
			} else if (!staticFiles.has(targetRel)) {
				queue.push(targetRel);
			}
		}
		for (const match of code.matchAll(
			/new\s+URL\(\s*["'](\.[^"']+)["']\s*,\s*import\.meta\.url\s*\)/g,
		)) {
			const targetRel = resolveLocal(abs, match[1]);
			if (targetRel) dynamicFiles.add(targetRel);
		}
	}
	return { staticFiles, dynamicFiles };
}

describe("deploy classifier closure soundness", () => {
	test("guard owner static import closure is completely covered by OWNER_RUNTIME_PATHS and never imports classifier or worker-only modules", () => {
		const { staticFiles, dynamicFiles } = traceScriptClosure(
			"scripts/hov-router-guard-owner.mjs",
		);
		expect(staticFiles.size).toBeGreaterThan(1);
		for (const file of staticFiles) {
			expect({ file, inOwner: OWNER_RUNTIME_PATHS.has(file) }).toEqual({
				file,
				inOwner: true,
			});
		}
		// Any dynamic/URL target (e.g. forked worker entrypoint) must still be a classified runtime file, never the classifier.
		for (const file of dynamicFiles) {
			const classified =
				OWNER_RUNTIME_PATHS.has(file) || WORKER_ONLY_PATHS.has(file);
			expect({ file, classified }).toEqual({ file, classified: true });
		}
		expect(staticFiles.has("scripts/hov-router-deploy-classifier.mjs")).toBe(
			false,
		);
		expect(dynamicFiles.has("scripts/hov-router-deploy-classifier.mjs")).toBe(
			false,
		);
		for (const workerOnly of WORKER_ONLY_PATHS) {
			expect(staticFiles.has(workerOnly)).toBe(false);
		}
	});

	test("guard worker static import closure is completely covered by WORKER_MODULES and never imports classifier", () => {
		const { staticFiles, dynamicFiles } = traceScriptClosure(
			"scripts/hov-router-guard-worker.mjs",
		);
		expect(staticFiles.size).toBeGreaterThan(1);
		const workerSet = new Set(WORKER_MODULES.map((m) => `scripts/${m}`));
		for (const file of staticFiles) {
			expect({ file, inWorker: workerSet.has(file) }).toEqual({
				file,
				inWorker: true,
			});
		}
		// Dynamic/URL targets (e.g. hov-router-guard.mjs isMain launcher importing owner) must still be classified runtime files.
		for (const file of dynamicFiles) {
			const classified =
				OWNER_RUNTIME_PATHS.has(file) || WORKER_ONLY_PATHS.has(file);
			expect({ file, classified }).toEqual({ file, classified: true });
		}
		expect(staticFiles.has("scripts/hov-router-deploy-classifier.mjs")).toBe(
			false,
		);
		expect(dynamicFiles.has("scripts/hov-router-deploy-classifier.mjs")).toBe(
			false,
		);
	});

	test("every artifact installed by deploy-hov-router.sh into GUARD_DIR or RUNNER_DIR is classified in owner or worker closures, and classifier is not installed", () => {
		const script = readFileSync(
			join(REPO_ROOT, "scripts/deploy-hov-router.sh"),
			"utf8",
		);
		const guardModulesMatch = script.match(/GUARD_MODULES=\(([\s\S]*?)\n\)/);
		expect(guardModulesMatch).not.toBeNull();
		const guardModules = (guardModulesMatch?.[1] ?? "")
			.trim()
			.split(/\s+/)
			.filter(Boolean);
		expect(guardModules.length).toBeGreaterThan(0);

		const installed = new Set<string>([
			"scripts/run-hov-router.sh",
			...guardModules.map((m) => `scripts/${m}`),
		]);
		for (const file of installed) {
			const classified =
				OWNER_RUNTIME_PATHS.has(file) || WORKER_ONLY_PATHS.has(file);
			expect({ file, classified }).toEqual({ file, classified: true });
		}
		expect(installed.has("scripts/hov-router-deploy-classifier.mjs")).toBe(
			false,
		);
		// Every OWNER_MODULES and WORKER_MODULES entry must be installed in GUARD_MODULES.
		for (const m of [...OWNER_MODULES, ...WORKER_MODULES]) {
			expect(guardModules).toContain(m);
		}
	});

	test("every workspace file bundled into the CLI binary, DB workers or dashboard is covered by isBackendInput or OWNER_RUNTIME_PATHS (never unclassified or worker-only)", async () => {
		const bunEntrypoints = [
			"apps/cli/src/compiled.ts",
			"packages/database/src/vacuum-worker.ts",
			"packages/database/src/incremental-vacuum-worker.ts",
			"packages/database/src/integrity-check-worker.ts",
			"packages/database/src/reader-worker.ts",
		];

		const discovered = new Set<string>();
		for (const entry of bunEntrypoints) {
			const res = await Bun.build({
				entrypoints: [join(REPO_ROOT, entry)],
				target: "bun",
				metafile: true,
			});
			expect(res.success).toBe(true);
			for (const rawInput of Object.keys(res.metafile?.inputs ?? {})) {
				if (/^(node|bun|data):/.test(rawInput)) continue;
				const abs = resolve(REPO_ROOT, rawInput);
				const rel = relative(REPO_ROOT, abs).replaceAll("\\", "/");
				if (rel.startsWith("..") || rel.includes("node_modules/")) continue;
				discovered.add(rel);
			}
		}

		const dashRes = await Bun.build({
			entrypoints: [join(REPO_ROOT, "packages/dashboard-web/src/index.html")],
			plugins: [tailwind],
			target: "browser",
			metafile: true,
		});
		expect(dashRes.success).toBe(true);
		for (const rawInput of Object.keys(dashRes.metafile?.inputs ?? {})) {
			if (/^(node|bun|data):/.test(rawInput)) continue;
			const abs = resolve(REPO_ROOT, rawInput);
			const rel = relative(REPO_ROOT, abs).replaceAll("\\", "/");
			if (rel.startsWith("..") || rel.includes("node_modules/")) continue;
			discovered.add(rel);
		}

		// Non-vacuous check: prove the real cross-directory scripts/ import is discovered.
		expect(discovered.has("scripts/hov-router-managed-timing.mjs")).toBe(true);
		expect(discovered.size).toBeGreaterThan(100);

		const unclassified: string[] = [];
		const workerOnlyLeak: string[] = [];
		for (const rel of discovered) {
			if (OWNER_RUNTIME_PATHS.has(rel)) continue;
			if (WORKER_ONLY_PATHS.has(rel)) {
				workerOnlyLeak.push(rel);
				continue;
			}
			if (!isBackendInput(rel)) unclassified.push(rel);
		}
		expect(workerOnlyLeak).toEqual([]);
		expect(unclassified).toEqual([]);
	}, 15000);

	test("non-runtime repo files classify as none and never force a full restart alongside backend edits", () => {
		const nonRuntime = [
			"Dockerfile",
			".dockerignore",
			"docker-compose.yml",
			".github/workflows/managed-routing-postgres.yml",
			"CONCEPTS.md",
			"AGENTS.md",
			"CLAUDE.md",
			"UPSTREAM.md",
			"README.md",
			"CHANGELOG.md",
			".release-please-manifest.json",
			"release-please-config.json",
			"docs/deployment.md",
			"scripts/deploy-hov-router.sh",
			"scripts/deploy-hov-router-lib.sh",
			"scripts/hov-router-deploy-classifier.mjs",
			"scripts/run-agy-adapter.sh",
			"scripts/router-release.ts",
			"apps/cli/src/__tests__/agy-adapter.test.ts",
			"packages/core/src/dockerfile-provenance.test.ts",
		];
		for (const file of nonRuntime) {
			expect({
				file,
				kind: classifyDeployment({
					ownership: true,
					changedPaths: [file],
					compatibleWorker: true,
					backendEligible: true,
				}).kind,
			}).toEqual({ file, kind: "none" });
			expect({
				file,
				withBackend: classifyDeployment({
					ownership: true,
					changedPaths: [file, "packages/agy-adapter/src/adapter.ts"],
					compatibleWorker: true,
					backendEligible: true,
				}).kind,
			}).toEqual({ file, withBackend: "backend" });
		}
	});
});
