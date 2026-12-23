import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "../..");
type Step = {
	name: string;
	run?: string;
	env?: Record<string, string | number>;
};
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

test("nothing in the gate can be skipped or forgiven", () => {
	for (const job of Object.values(workflow.jobs))
		for (const part of [job, ...job.steps])
			expect(part).not.toHaveProperty("continue-on-error");
	for (const step of Object.values(workflow.jobs).flatMap((job) => job.steps))
		expect(step).not.toHaveProperty("if");
	expect([tests.if, checks.if]).toEqual([undefined, undefined]);
	expect(Object.keys(tests.strategy?.matrix ?? {})).toEqual(["part"]);
});

const run = tests.steps.find((s) => s.name === suite)?.run ?? "";
const [prefix, loop] = run.split(/(?=echo "Running)/);

test("a part runs each file in its own Bun process and fails if any file fails", () => {
	const part = (failing: string) =>
		spawnSync(
			"bash",
			[
				"-e",
				"-c",
				`bun() { echo "bun $*"; [[ "$4" != "${failing}" ]]; }
				found=3; test_files=(a.test.ts b.test.ts c.test.ts)
				${loop}`,
			],
			{ encoding: "utf8" },
		);
	for (const failing of ["none", "a.test.ts", "b.test.ts", "c.test.ts"]) {
		const { status, stdout } = part(failing);
		expect(stdout.split("\n").filter((l) => l.startsWith("bun "))).toEqual(
			["a", "b", "c"].map((f) => `bun test --timeout 15000 ${f}.test.ts`),
		);
		expect({ failing, passed: status === 0 }).toEqual({
			failing,
			passed: failing === "none",
		});
	}
});

test("the parts together run every test file once", () => {
	const step = tests.steps.find((s) => s.name === suite);
	expect(step?.env?.PART).toBe("${{ matrix.part }}");
	// Execute the workflow's discovery prefix, stopping before any tests run.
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
	const parts = tests.strategy?.matrix.part ?? [];
	const selected = parts.flatMap((part) =>
		select(part, Number(step?.env?.PARTS)),
	);
	expect(parts.length).toBeGreaterThan(1);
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
