import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Config } from "@hov-router/config";
import { DatabaseOperations } from "@hov-router/database";
import { APIRouter } from "../router";
import type { APIContext } from "../types";

describe("APIRouter — Meta account ingress aliases", () => {
	let dbOps: DatabaseOperations;
	let router: APIRouter;

	beforeEach(() => {
		dbOps = new DatabaseOperations(":memory:", { walMode: false });
		const config = {
			getUsageThrottlingFiveHourEnabled: () => false,
			getUsageThrottlingWeeklyEnabled: () => false,
		} as unknown as Config;
		const alertService = {
			list: async () => ({
				incidents: [],
				counts: { attention: 0, active: 0, advisories: 0, resolved: 0 },
				rules: [],
				webhook: { configured: false, kind: "none" as const, lastError: null },
			}),
			acknowledge: async () => true,
			acknowledgeAll: async () => 0,
			snooze: async () => true,
			resolve: async () => true,
			getConfig: () => ({
				webhookUrl: "",
				ruleOverrides: {},
				dailySpendUsd: 0,
				tokensPerHour: 0,
				requestTokens: 0,
			}),
			updateConfig: async () => ({
				webhookUrl: "",
				ruleOverrides: {},
				dailySpendUsd: 0,
				tokensPerHour: 0,
				requestTokens: 0,
			}),
			testWebhook: async () => ({ ok: true, kind: "none" as const }),
		};
		const context = {
			db: dbOps.getAdapter(),
			config,
			dbOps,
			alertService,
		} as unknown as APIContext;
		router = new APIRouter(context);
	});

	afterEach(async () => {
		await dbOps.close();
	});

	it("returns 410 for the retired muse-spark ingress without creating an account", async () => {
		const url = new URL("http://localhost/api/accounts/muse-spark");
		const response = await router.handleRequest(
			url,
			new Request(url, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ name: "retired", apiKey: "meta-key-abcdef" }),
			}),
		);
		expect(response?.status).toBe(410);
		expect(await response?.json()).toMatchObject({
			replacement: "POST /api/accounts/meta",
			removedIn: "7.0.0",
		});
		expect(
			await dbOps
				.getAdapter()
				.getMain("SELECT id FROM accounts WHERE name = ?", ["retired"]),
		).toBeNull();
	});

	for (const path of ["/api/accounts/meta"]) {
		it(`persists canonical provider=meta through POST ${path}`, async () => {
			const name = path.endsWith("muse-spark")
				? "legacy-meta"
				: "canonical-meta";
			const url = new URL(`http://localhost${path}`);
			const response = await router.handleRequest(
				url,
				new Request(url, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						name,
						apiKey: "meta-key-abcdef",
						priority: 7,
					}),
				}),
			);

			expect(response?.ok).toBe(true);
			const payload = (await response?.json()) as {
				account: { provider: string };
			};
			expect(payload.account.provider).toBe("meta");

			const row = await dbOps.getAdapter().getMain<{
				provider: string;
				api_key: string | null;
				refresh_token: string | null;
				access_token: string | null;
				custom_endpoint: string | null;
			}>(
				"SELECT provider, api_key, refresh_token, access_token, custom_endpoint FROM accounts WHERE name = ?",
				[name],
			);
			expect(row).toEqual({
				provider: "meta",
				api_key: "meta-key-abcdef",
				refresh_token: null,
				access_token: null,
				custom_endpoint: "https://api.meta.ai",
			});
		});
	}
});
