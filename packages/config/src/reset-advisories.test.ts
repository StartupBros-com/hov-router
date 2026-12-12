import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Config } from "./index";

test("the advisory file is opt-in, operator-only and an empty environment override disables it", () => {
	const dir = mkdtempSync(join(tmpdir(), "advisory-config-"));
	const file = join(dir, "config.json");
	const saved = process.env.HOV_ROUTER_RESET_ADVISORIES_FILE;
	try {
		delete process.env.HOV_ROUTER_RESET_ADVISORIES_FILE;
		expect(new Config(file).getResetAdvisoriesFile()).toBe("");
		writeFileSync(
			file,
			JSON.stringify({ reset_advisories_file: "/local/bulletin.json" }),
		);
		const config = new Config(file);
		expect(config.getResetAdvisoriesFile()).toBe("/local/bulletin.json");
		expect(config.getAllSettings()).not.toHaveProperty("reset_advisories_file");
		process.env.HOV_ROUTER_RESET_ADVISORIES_FILE = "/other/input.json";
		expect(config.getResetAdvisoriesFile()).toBe("/other/input.json");
		process.env.HOV_ROUTER_RESET_ADVISORIES_FILE = "";
		expect(config.getResetAdvisoriesFile()).toBe("");
	} finally {
		if (saved === undefined)
			delete process.env.HOV_ROUTER_RESET_ADVISORIES_FILE;
		else process.env.HOV_ROUTER_RESET_ADVISORIES_FILE = saved;
		rmSync(dir, { recursive: true, force: true });
	}
});
