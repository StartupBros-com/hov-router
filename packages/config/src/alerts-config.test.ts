import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Config, parseAlertRuleOverrides } from "./index";

const ENV_KEYS = [
	"ALERT_WEBHOOK_URL",
	"ALERT_RULE_OVERRIDES",
	"ALERT_DAILY_SPEND_USD",
	"ALERT_TOKENS_PER_HOUR",
	"ALERT_REQUEST_TOKENS",
	"ALERT_WEBHOOK_TYPES",
	"ALERT_CACHE_HEALTH_ENABLED",
	"ALERT_USAGE_WINDOW_THRESHOLD_PERCENT",
	"ALERT_COOLDOWN_MINUTES",
] as const;

const savedEnv: Record<string, string | undefined> = {};
const tempDirs: string[] = [];

function createConfigFile(data: Record<string, unknown> = {}): string {
	const dir = mkdtempSync(join(tmpdir(), "hov-router-alerts-cfg-"));
	tempDirs.push(dir);
	const filePath = join(dir, "config.json");
	writeFileSync(filePath, JSON.stringify(data));
	return filePath;
}

beforeEach(() => {
	for (const key of ENV_KEYS) {
		savedEnv[key] = process.env[key];
		delete process.env[key];
	}
});

afterEach(() => {
	for (const key of ENV_KEYS) {
		if (savedEnv[key] === undefined) delete process.env[key];
		else process.env[key] = savedEnv[key];
	}
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("alert rule overrides and retired alert config keys (#1202)", () => {
	it("parses valid sparse overrides and flags unknown rules or tiers", () => {
		expect(parseAlertRuleOverrides(undefined)).toEqual({
			overrides: {},
			invalidEntries: [],
		});
		expect(
			parseAlertRuleOverrides({
				"pool.exhausted": "advisory",
				"catalog.new_model": "page",
				"unknown.rule": "page",
				"account.auth_required": "bogus",
			}),
		).toEqual({
			overrides: {
				"pool.exhausted": "advisory",
				"catalog.new_model": "page",
			},
			invalidEntries: ["unknown.rule=page", "account.auth_required=bogus"],
		});
	});

	it("persists rule overrides on disk and lets ALERT_RULE_OVERRIDES env win", () => {
		const path = createConfigFile();
		const config = new Config(path);
		config.setAlertRuleOverrides({
			"pool.exhausted": "off",
			"catalog.new_model": "page",
		});
		expect(config.getAlertRuleOverrides()).toEqual({
			"pool.exhausted": "off",
			"catalog.new_model": "page",
		});
		const onDisk = JSON.parse(readFileSync(path, "utf8"));
		expect(onDisk.alert_rule_overrides).toEqual({
			"pool.exhausted": "off",
			"catalog.new_model": "page",
		});

		process.env.ALERT_RULE_OVERRIDES = JSON.stringify({
			"account.auth_required": "advisory",
		});
		expect(config.getAlertRuleOverrides()).toEqual({
			"account.auth_required": "advisory",
		});
	});

	it("rejects invalid rules or tiers on write", () => {
		const config = new Config(createConfigFile());
		expect(() =>
			config.setAlertRuleOverrides({
				// @ts-expect-error testing runtime rejection
				"not.a.real.rule": "page",
			}),
		).toThrow();
		expect(() =>
			config.setAlertRuleOverrides({
				// @ts-expect-error testing runtime rejection
				"pool.exhausted": "loud",
			}),
		).toThrow();
	});

	it("keeps retired legacy alert keys inert on disk and absent from getAllSettings", () => {
		const path = createConfigFile({
			alert_webhook_types:
				"cache_efficiency_low,cache_efficiency_recovered,auth_failure",
			alert_cache_health_enabled: true,
			alert_cache_health_threshold_percent: 90,
			alert_usage_window_threshold_percent: 90,
			alert_usage_window_value_drop_threshold: 0.25,
			alert_cooldown_minutes: 60,
			alert_anomaly_enabled: false,
		});
		const config = new Config(path);
		const settings = config.getAllSettings();
		for (const retired of [
			"alert_webhook_types",
			"alert_cache_health_enabled",
			"alert_cache_health_threshold_percent",
			"alert_usage_window_threshold_percent",
			"alert_usage_window_value_drop_threshold",
			"alert_cooldown_minutes",
			"alert_anomaly_enabled",
		]) {
			expect(retired in settings).toBe(false);
		}
		config.setAlertDailySpendUsd(50);
		const onDisk = JSON.parse(readFileSync(path, "utf8"));
		expect(onDisk.alert_webhook_types).toBe(
			"cache_efficiency_low,cache_efficiency_recovered,auth_failure",
		);
		expect(onDisk.alert_daily_spend_usd).toBe(50);
	});
});
