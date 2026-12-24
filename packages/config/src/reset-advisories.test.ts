import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Config } from "./index";

test("a remote source needs explicit URL and pin settings that never appear in settings responses", () => {
	const dir = mkdtempSync(join(tmpdir(), "advisory-source-"));
	const file = join(dir, "config.json");
	const vars = [
		"HOV_ROUTER_RESET_ADVISORIES_URL",
		"HOV_ROUTER_RESET_ADVISORIES_PUBLIC_KEY",
		"HOV_ROUTER_RESET_ADVISORIES_FILE",
	];
	const saved = vars.map((key) => process.env[key]);
	try {
		for (const key of vars) delete process.env[key];
		expect(new Config(file).getResetAdvisoriesSource()).toBeNull();
		const url = "https://example.org/resets";
		writeFileSync(
			file,
			JSON.stringify({
				reset_advisories_url: url,
				reset_advisories_public_key: "file-pin",
			}),
		);
		const config = new Config(file);
		expect(config.getResetAdvisoriesSource()).toEqual({
			url,
			publicKey: "file-pin",
		});
		expect(config.getAllSettings()).not.toHaveProperty("reset_advisories_url");
		expect(config.getAllSettings()).not.toHaveProperty(
			"reset_advisories_public_key",
		);
		process.env.HOV_ROUTER_RESET_ADVISORIES_PUBLIC_KEY = "env-pin";
		expect(config.getResetAdvisoriesSource()).toEqual({
			url,
			publicKey: "env-pin",
		});
		process.env.HOV_ROUTER_RESET_ADVISORIES_FILE = "/tmp/bulletin.json";
		expect(config.getResetAdvisoriesSource()).toBe("invalid");
		process.env.HOV_ROUTER_RESET_ADVISORIES_FILE = "";
		process.env.HOV_ROUTER_RESET_ADVISORIES_URL = "";
		expect(config.getResetAdvisoriesSource()).toBe("invalid");
		process.env.HOV_ROUTER_RESET_ADVISORIES_PUBLIC_KEY = "";
		expect(config.getResetAdvisoriesSource()).toBeNull();
	} finally {
		vars.forEach((key, i) => {
			const value = saved[i];
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		});
		rmSync(dir, { recursive: true, force: true });
	}
});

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
