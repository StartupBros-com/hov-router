import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "../..");
type Step = { name: string; run?: string; env?: Record<string, string> };
const workflow = Bun.YAML.parse(
	await Bun.file(
		`${root}/.github/workflows/managed-routing-postgres.yml`,
	).text(),
) as {
	jobs: Record<
		string,
		{
			"runs-on": string;
			needs?: string[];
			if?: string;
			strategy?: { "fail-fast": boolean; matrix: { part: number[] } };
			steps: Step[];
		}
	>;
};
const { tests, checks, "managed-routing-foundation": gate } = workflow.jobs;
const suite = "Run this part of the test suite";

test("every part and check builds dashboard then CLI before it tests", () => {
	for (const [job, first] of [
		[tests, suite],
		[checks, "Run focused managed-routing database tests"],
	] as const) {
		const dashboard = job.steps.findIndex(
			(s) => s.run === "bun run build:dashboard",
		);
		const cli = job.steps.findIndex((s) => s.run === "bun run build:cli");
		expect(dashboard).toBeGreaterThan(-1);
		expect(cli).toBeGreaterThan(dashboard);
		expect(job.steps.findIndex((s) => s.name === first)).toBeGreaterThan(cli);
	}
});

test("the required check fails unless every other job succeeded", () => {
	expect(gate.needs).toEqual(
		Object.keys(workflow.jobs).filter(
			(name) => name !== "managed-routing-foundation",
		),
	);
	expect(gate.if).toBe("always()");
	const step = gate.steps[0];
	expect(step.env?.RESULTS).toBe(
		gate.needs?.map((name) => `\${{ needs.${name}.result }}`).join(" "),
	);
	const status = (results: string) =>
		spawnSync("bash", ["-e", "-c", step.run ?? ""], {
			env: { ...process.env, RESULTS: results },
		}).status;
	expect(status("success success")).toBe(0);
	for (const other of ["failure", "cancelled", "skipped", ""]) {
		expect(status(`${other} success`)).not.toBe(0);
		expect(status(`success ${other}`)).not.toBe(0);
	}
});

test("the parts together run every test file once, each in its own Bun process", () => {
	const step = tests.steps.find((s) => s.name === suite);
	const run = step?.run ?? "";
	expect(run).toContain('bun test --timeout 15000 "$test_file"');
	expect(run).toContain('failures+=("$test_file")');
	// The number of parts comes from the matrix, so the two cannot disagree.
	expect(step?.env).toEqual({
		PART: "${{ strategy.job-index }}",
		PARTS: "${{ strategy.job-total }}",
	});
	// Execute the workflow's discovery prefix, stopping before any tests run.
	const prefix = run.split('echo "Running')[0];
	const select = (part: number, parts: number) => {
		const result = spawnSync(
			"bash",
			["-e", "-c", `${prefix}\nprintf '%s\\n' "\${test_files[@]}"`],
			{
				cwd: root,
				encoding: "utf8",
				env: { ...process.env, PART: `${part}`, PARTS: `${parts}` },
			},
		);
		expect(result.stderr).toBe("");
		expect(result.status).toBe(0);
		return result.stdout.trim().split("\n");
	};
	// Every file is in exactly one part.
	const parts = tests.strategy?.matrix.part.length ?? 0;
	const selected = Array.from({ length: parts }, (_, part) =>
		select(part, parts),
	).flat();
	expect(parts).toBeGreaterThan(1);
	expect(selected.toSorted()).toEqual(select(0, 1).toSorted());
	for (const name of [
		"hov-router-guard-managed",
		"hov-router-guard-worker-handoff",
		"hov-router-managed-faults",
		"hov-router-managed-timing",
		"hov-router-worker-deployment",
		"hov-router-deploy-worker-shell",
		"hov-router-managed-cutover",
		"hov-router-zero-account",
	]) {
		const path = `scripts/__tests__/${name}.test.ts`;
		expect(existsSync(`${root}/${path}`)).toBe(true);
		expect(selected.filter((file) => file === path)).toHaveLength(1);
	}
});
