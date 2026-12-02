import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "../..");
type Step = { name: string; run?: string };
const workflow = Bun.YAML.parse(
	await Bun.file(
		`${root}/.github/workflows/managed-routing-postgres.yml`,
	).text(),
) as {
	jobs: Record<
		string,
		{
			"runs-on": string;
			"timeout-minutes": number;
			steps: Step[];
		}
	>;
};
const job = workflow.jobs["managed-routing-foundation"];
const steps = job.steps;

test("hosted foundation builds dashboard then CLI before isolated discovery", () => {
	expect(job["runs-on"]).toBe("ubuntu-24.04");
	expect(job["timeout-minutes"]).toBe(45);
	const dashboard = steps.findIndex((s) => s.run === "bun run build:dashboard");
	const cli = steps.findIndex((s) => s.run === "bun run build:cli");
	const suite = steps.findIndex((s) => s.name === "Run full test suite");
	expect(dashboard).toBeGreaterThan(-1);
	expect(cli).toBeGreaterThan(dashboard);
	expect(suite).toBeGreaterThan(cli);
});

test("actual discovery selects managed proof suites for separate Bun processes", () => {
	const run = steps.find((s) => s.name === "Run full test suite")?.run ?? "";
	expect(run).toContain('bun test --timeout 15000 "$test_file"');
	expect(run).toContain('failures+=("$test_file")');
	// Execute the workflow's discovery prefix, stopping before any tests run.
	const prefix = run.split('echo "Running')[0];
	const result = spawnSync(
		"bash",
		["-e", "-c", `${prefix}\nprintf '%s\\n' "\${test_files[@]}"`],
		{
			cwd: root,
			encoding: "utf8",
		},
	);
	expect(result.stderr).toBe("");
	expect(result.status).toBe(0);
	const selected = result.stdout.trim().split("\n");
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
