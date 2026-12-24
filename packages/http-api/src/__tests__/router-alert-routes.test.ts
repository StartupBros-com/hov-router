/**
 * The alert and cache-parity routes moved off /api/insights in 7.0.0 (#1012).
 *
 * A path the API router does not match makes handleRequest return null, and
 * server.ts then hands the request to the inference proxy. So each new path is
 * driven through the router's own dispatch here, and must reach its handler.
 * The old paths' 410 answers are in router-removed-endpoints.test.ts, and the
 * stream and its token in router-stream-token.test.ts.
 *
 * Authentication is disabled here (no API keys) so each request reaches route
 * dispatch, the same as a local install that never created a key.
 */
import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { APIContext } from "../types";

const scratch = mkdtempSync(join(tmpdir(), "hov-router-alert-routes-"));
process.env.HOV_ROUTER_DB_PATH = join(scratch, "test.db");
process.env.HOV_ROUTER_CONFIG_PATH = join(scratch, "config.json");
process.env.DATABASE_URL = "";
process.env.HOV_ROUTER_PUBLIC_SUBSCRIPTIONS = "";
// Environment values win over saved alert settings.
for (const key of Object.keys(process.env)) {
	if (key.startsWith("ALERT_")) delete process.env[key];
}

const { APIRouter } = await import("../router");
const { Config } = await import("@hov-router/config");

afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function setup() {
	const calls: string[] = [];
	const config = new Config(
		join(mkdtempSync(join(scratch, "config-")), "config.json"),
	);
	let notFoundNext = false;
	const context = {
		dbOps: {
			getAdapter: () => ({ queryOffThread: async () => [] }),
			countActiveApiKeys: async () => 0,
			getActiveApiKeys: async () => [],
		},
		config,
		alertService: {
			list: async (limit?: number) => {
				calls.push(`list:${limit ?? 100}`);
				return {
					incidents: [],
					counts: { attention: 2, active: 3, advisories: 1, resolved: 0 },
					rules: [],
					webhook: {
						configured: false,
						kind: "none" as const,
						lastError: null,
					},
				};
			},
			acknowledge: async (id: string) => {
				calls.push(`ack:${id}`);
				if (notFoundNext) {
					notFoundNext = false;
					return false;
				}
				return true;
			},
			acknowledgeAll: async () => {
				calls.push("ack-all");
				return 2;
			},
			snooze: async (id: string, until: number | null) => {
				calls.push(`snooze:${id}:${until === null ? "clear" : "set"}`);
				if (notFoundNext) {
					notFoundNext = false;
					return false;
				}
				return true;
			},
			resolve: async (id: string) => {
				calls.push(`resolve:${id}`);
				if (notFoundNext) {
					notFoundNext = false;
					return false;
				}
				return true;
			},
			getConfig: () => ({
				webhookUrl: config.getAlertWebhookUrl(),
				ruleOverrides: config.getAlertRuleOverrides(),
				dailySpendUsd: config.getAlertDailySpendUsd(),
				tokensPerHour: config.getAlertTokensPerHour(),
				requestTokens: config.getAlertRequestTokens(),
			}),
			updateConfig: async (patch: {
				webhookUrl?: string;
				ruleOverrides?: Record<string, "page" | "advisory" | "off">;
				dailySpendUsd?: number;
				tokensPerHour?: number;
				requestTokens?: number;
			}) => {
				calls.push("update-config");
				if (patch.webhookUrl !== undefined) {
					config.setAlertWebhookUrl(patch.webhookUrl);
				}
				if (patch.ruleOverrides !== undefined) {
					config.setAlertRuleOverrides(patch.ruleOverrides);
				}
				if (patch.dailySpendUsd !== undefined) {
					config.setAlertDailySpendUsd(patch.dailySpendUsd);
				}
				if (patch.tokensPerHour !== undefined) {
					config.setAlertTokensPerHour(patch.tokensPerHour);
				}
				if (patch.requestTokens !== undefined) {
					config.setAlertRequestTokens(patch.requestTokens);
				}
				return {
					webhookUrl: config.getAlertWebhookUrl(),
					ruleOverrides: config.getAlertRuleOverrides(),
					dailySpendUsd: config.getAlertDailySpendUsd(),
					tokensPerHour: config.getAlertTokensPerHour(),
					requestTokens: config.getAlertRequestTokens(),
				};
			},
			testWebhook: async () => {
				calls.push("test-webhook");
				return { ok: true, kind: "discord" as const, status: 200 };
			},
		},
	} as unknown as APIContext;
	const router = new APIRouter(context);
	const send = async (method: string, path: string, body?: unknown) => {
		const url = new URL(`http://localhost${path}`);
		const response = await router.handleRequest(
			url,
			new Request(url, {
				method,
				...(body === undefined
					? {}
					: {
							headers: { "Content-Type": "application/json" },
							body: JSON.stringify(body),
						}),
			}),
		);
		if (!response) throw new Error(`${method} ${path} fell through the router`);
		return response;
	};
	return {
		calls,
		config,
		send,
		markNotFoundNext: () => {
			notFoundNext = true;
		},
	};
}

describe("alert routes under /api/alerts", () => {
	it("GET /api/alerts lists incidents with counts and webhook status", async () => {
		const { calls, send } = setup();
		const response = await send("GET", "/api/alerts?limit=7");
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			incidents: [],
			counts: { attention: 2, active: 3, advisories: 1, resolved: 0 },
			rules: [],
			webhook: { configured: false, kind: "none", lastError: null },
		});
		expect(calls).toEqual(["list:7"]);
	});

	it("GET /api/alerts/config reads the alert settings", async () => {
		const { config, send } = setup();
		config.setAlertDailySpendUsd(41);
		config.setAlertRuleOverrides({ "catalog.unknown_model": "off" });
		const response = await send("GET", "/api/alerts/config");
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			dailySpendUsd: 41,
			ruleOverrides: { "catalog.unknown_model": "off" },
		});
	});

	it("POST /api/alerts saves the alert settings and rejects negative thresholds", async () => {
		const { config, send } = setup();
		const response = await send("POST", "/api/alerts", {
			dailySpendUsd: 42,
			ruleOverrides: { "route.silent_downgrade": "advisory" },
		});
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			dailySpendUsd: 42,
			ruleOverrides: { "route.silent_downgrade": "advisory" },
		});
		expect(config.getAlertDailySpendUsd()).toBe(42);
		expect(config.getAlertRuleOverrides()).toEqual({
			"route.silent_downgrade": "advisory",
		});

		const invalid = await send("POST", "/api/alerts", { dailySpendUsd: -5 });
		expect(invalid.status).toBe(400);
	});

	it("POST /api/alerts/test sends a test webhook", async () => {
		const { calls, send } = setup();
		const response = await send("POST", "/api/alerts/test");
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			ok: true,
			kind: "discord",
			status: 200,
		});
		expect(calls).toEqual(["test-webhook"]);
	});

	it("POST /api/alerts/acknowledge-all acknowledges every active incident", async () => {
		const { calls, send } = setup();
		const response = await send("POST", "/api/alerts/acknowledge-all");
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ ok: true, acknowledged: 2 });
		expect(calls).toEqual(["ack-all"]);
	});

	it("POST /api/alerts/:id and /acknowledge acknowledge that incident, with its id decoded", async () => {
		const { calls, send } = setup();
		const legacy = await send(
			"POST",
			`/api/alerts/${encodeURIComponent("incident:acct/1")}`,
		);
		expect(legacy.status).toBe(200);
		const explicit = await send(
			"POST",
			`/api/alerts/${encodeURIComponent("incident:acct/2")}/acknowledge`,
		);
		expect(explicit.status).toBe(200);
		expect(calls).toEqual(["ack:incident:acct/1", "ack:incident:acct/2"]);
	});

	it("POST /api/alerts/:id/snooze snoozes, clears, and rejects invalid bodies", async () => {
		const { calls, send } = setup();
		const snooze = await send(
			"POST",
			`/api/alerts/${encodeURIComponent("inc/1")}/snooze`,
			{ durationMinutes: 60 },
		);
		expect(snooze.status).toBe(200);
		const clear = await send(
			"POST",
			`/api/alerts/${encodeURIComponent("inc/1")}/snooze`,
			{ until: null },
		);
		expect(clear.status).toBe(200);
		expect(await clear.json()).toEqual({ ok: true, snoozedUntil: null });
		const bad = await send(
			"POST",
			`/api/alerts/${encodeURIComponent("inc/1")}/snooze`,
			{},
		);
		expect(bad.status).toBe(400);
		expect(calls).toEqual(["snooze:inc/1:set", "snooze:inc/1:clear"]);
	});

	it("POST /api/alerts/:id/resolve resolves an incident or returns 404 when missing", async () => {
		const { calls, send, markNotFoundNext } = setup();
		const ok = await send(
			"POST",
			`/api/alerts/${encodeURIComponent("inc/1")}/resolve`,
		);
		expect(ok.status).toBe(200);
		markNotFoundNext();
		const missing = await send(
			"POST",
			`/api/alerts/${encodeURIComponent("inc/2")}/resolve`,
		);
		expect(missing.status).toBe(404);
		expect(calls).toEqual(["resolve:inc/1", "resolve:inc/2"]);
	});
});

describe("cache parity under /api/cache-parity", () => {
	it("GET /api/cache-parity reports the parity verdict", async () => {
		const { send } = setup();
		const response = await send("GET", "/api/cache-parity");
		expect(response.status).toBe(200);
		const body = (await response.json()) as Record<string, unknown>;
		expect(body).toHaveProperty("verdict");
		expect(body).toHaveProperty("generatedAt");
	});
});
