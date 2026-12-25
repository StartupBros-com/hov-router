import { afterAll, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { clampEffort } from "../agent-host";
import {
	adapterLog,
	type Env,
	fakeLog,
	mainBody,
	makeEnv,
	makeProject,
	post,
	user,
} from "./fixtures/harness";

const envs: Env[] = [];
const mk = (...a: Parameters<typeof makeEnv>) => {
	const e = makeEnv(...a);
	envs.push(e);
	return e;
};
afterAll(async () => {
	for (const e of envs) await e.cleanup();
});

let n = 0;
const sid = (label: string) => `eff-${label}-${++n}-0123456789`;
const setup = (
	label: string,
	overrides: Parameters<typeof makeEnv>[0] = {},
) => {
	const env = mk(overrides);
	const id = sid(label);
	const ws = makeProject(env, label, id);
	return { env, id, ws };
};

describe("clampEffort", () => {
	test("returns exact match unclamped", () => {
		expect(clampEffort("xhigh", ["low", "medium", "high", "xhigh"])).toEqual({
			value: "xhigh",
			clamped: false,
		});
	});

	test("clamps higher requested efforts down to the nearest offered level", () => {
		expect(clampEffort("max", ["low", "medium", "high", "xhigh"])).toEqual({
			value: "xhigh",
			clamped: true,
		});
		expect(clampEffort("ultra", ["low", "medium", "high", "xhigh"])).toEqual({
			value: "xhigh",
			clamped: true,
		});
		expect(clampEffort("xhigh", ["low", "medium", "high"])).toEqual({
			value: "high",
			clamped: true,
		});
	});

	test("clamps lower requested efforts up to nearest offered, preferring lower on ties", () => {
		expect(clampEffort("minimal", ["low", "medium", "high"])).toEqual({
			value: "low",
			clamped: true,
		});
		expect(clampEffort("medium", ["low", "high"])).toEqual({
			value: "low",
			clamped: true,
		});
	});

	test("returns null value when the model offers no effort levels, and null for unknown effort names", () => {
		expect(clampEffort("high", [])).toEqual({ value: null, clamped: true });
		expect(clampEffort("turbo", ["low", "medium", "high"])).toBeNull();
	});
});

describe("effort clamping over ACP", () => {
	test("clamps xhigh on gemini-4-carbon to high and notes it in the reply", async () => {
		const { env, id, ws } = setup("carbon-xhigh");
		const r = await post(
			env,
			id,
			mainBody(ws, [user("hello carbon")], {
				model: "gemini-4-carbon",
				output_config: { effort: "xhigh" },
			}),
		);
		expect(r.status).toBe(200);
		expect(r.error).toBeNull();
		expect(r.text).toContain("Effort clamped: xhigh -> high");
		expect(r.text).toContain("FAKE prompt #1");
		expect(
			adapterLog(env).some(
				(e) =>
					e.ev === "effort-clamped" &&
					e.requested === "xhigh" &&
					e.applied === "high",
			),
		).toBe(true);
		expect(
			fakeLog(env).some(
				(e) =>
					e.ev === "config" &&
					e.configId === "thought_level" &&
					e.value === "xhigh",
			),
		).toBe(false);
	});

	test("clamps max on gemini-4-neon to xhigh and sets thought_level=xhigh", async () => {
		const { env, id, ws } = setup("neon-max");
		const r = await post(
			env,
			id,
			mainBody(ws, [user("hello neon")], {
				model: "gemini-4-neon",
				output_config: { effort: "max" },
			}),
		);
		expect(r.status).toBe(200);
		expect(r.text).toContain("Effort clamped: max -> xhigh");
		expect(
			fakeLog(env).some(
				(e) =>
					e.ev === "config" &&
					e.configId === "thought_level" &&
					e.value === "xhigh",
			),
		).toBe(true);
	});

	test("derives per-model offered efforts from availableModels even when set_config_option returns an empty body", async () => {
		const { env, id, ws } = setup("carbon-nobody");
		writeFileSync(join(env.fakeState, "flag-config-no-body"), "");
		const r = await post(
			env,
			id,
			mainBody(ws, [user("carbon with empty config reply")], {
				model: "gemini-4-carbon",
				output_config: { effort: "xhigh" },
			}),
		);
		expect(r.status).toBe(200);
		expect(r.text).toContain("Effort clamped: xhigh -> high");
		expect(
			fakeLog(env).some(
				(e) =>
					e.ev === "config" &&
					e.configId === "thought_level" &&
					e.value === "xhigh",
			),
		).toBe(false);
	});

	test("skips thought_level and notes it when a model offers no effort levels", async () => {
		const { env, id, ws } = setup("orchestrator");
		const r = await post(
			env,
			id,
			mainBody(ws, [user("hello orchestrator")], {
				model: "gemini-pro-orchestrator-neon",
				output_config: { effort: "xhigh" },
			}),
		);
		expect(r.status).toBe(200);
		expect(r.text).toContain("offers no thought levels");
		expect(
			fakeLog(env).some(
				(e) => e.ev === "config" && e.configId === "thought_level",
			),
		).toBe(false);
	});

	test("still refuses an unrecognized effort value with 409 and no retry", async () => {
		const { env, id, ws } = setup("unknown-effort");
		const r = await post(
			env,
			id,
			mainBody(ws, [user("bad effort")], {
				model: "gemini-4-neon",
				output_config: { effort: "turbo" },
			}),
		);
		expect(r.status).toBe(409);
		expect(r.headers["x-should-retry"]).toBe("false");
		expect(r.error?.message).toContain("effort turbo is not offered");
	});
});
