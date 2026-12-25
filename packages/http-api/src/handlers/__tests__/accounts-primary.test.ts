/**
 * The Primary badge on GET /api/accounts must not name an account that routing
 * excludes for spent capacity.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Config } from "@hov-router/config";
import { DatabaseOperations } from "@hov-router/database";
import { usageCache } from "@hov-router/providers";
import type { AccountResponse, LoadBalancingStrategy } from "@hov-router/types";
import { createAccountsListHandler } from "../accounts";

const HOUR = 60 * 60_000;
const CONFIG = {
	getUsageThrottlingFiveHourEnabled: () => false,
	getUsageThrottlingWeeklyEnabled: () => false,
} as unknown as Config;

/** Picks the first account it is offered, so the test sees what was offered. */
const FIRST = {
	peek: (accounts) => accounts[0]?.id ?? null,
} as LoadBalancingStrategy;

const originalFetch = globalThis.fetch;
let dbOps: DatabaseOperations;
const seeded = new Set<string>();

beforeEach(() => {
	dbOps = new DatabaseOperations(":memory:", { walMode: false });
});

afterEach(async () => {
	for (const id of seeded) {
		usageCache.stopPolling(id);
		usageCache.delete(id);
	}
	seeded.clear();
	globalThis.fetch = originalFetch;
	await dbOps.dispose();
});

/** Accounts are listed, and offered to the strategy, by priority descending. */
async function seed(
	id: string,
	priority: number,
	fields: {
		provider?: string;
		drain?: boolean;
		switchOn?: boolean;
		holds?: unknown;
	} = {},
) {
	seeded.add(id);
	await dbOps.getAdapter().run(
		`INSERT INTO accounts (id, name, provider, refresh_token, access_token, expires_at, created_at, priority, codex_credit_drain_enabled, auto_pause_on_overage_enabled, extra_usage_holds)
			 VALUES (?, ?, ?, 'refresh', 'access', ?, ?, ?, ?, ?, ?)`,
		[
			id,
			`name-${id}`,
			fields.provider ?? "anthropic",
			Date.now() + 3 * HOUR,
			Date.now(),
			priority,
			fields.drain ? 1 : 0,
			fields.switchOn ? 1 : 0,
			fields.holds ? JSON.stringify(fields.holds) : null,
		],
	);
}

function weekly(utilization: number) {
	const resets_at = new Date(Date.now() + 24 * HOUR).toISOString();
	return {
		five_hour: { utilization: 0, resets_at },
		seven_day: { utilization, resets_at },
	} as never;
}

async function primary(): Promise<string | undefined> {
	const res = await createAccountsListHandler(dbOps, CONFIG, () => FIRST)();
	const body = (await res.json()) as AccountResponse[];
	return body.find((account) => account.isPrimary)?.id;
}

describe("Primary badge and spent capacity", () => {
	it("skips an account with a spent weekly window", async () => {
		await seed("spent", 2);
		await seed("next", 1);
		usageCache.set("spent", weekly(100));
		usageCache.set("next", weekly(10));

		expect(await primary()).toBe("next");
	});

	it("keeps an account with no usage reading eligible", async () => {
		await seed("unread", 2);
		await seed("next", 1);

		expect(await primary()).toBe("unread");
	});

	it("skips an account held by the extra-usage switch", async () => {
		await seed("held", 2, {
			switchOn: true,
			holds: {
				readingAt: Date.now() - HOUR,
				holds: [
					{
						windowKey: "seven_day",
						scope: "account",
						modelFamily: null,
						resetsAtMs: Date.now() + HOUR,
						startedAt: Date.now() - HOUR,
					},
				],
			},
		});
		await seed("next", 1);

		expect(await primary()).toBe("next");
	});

	it("keeps a spent Codex account eligible while credit drain serves it", async () => {
		await seed("draining", 2, { provider: "codex", drain: true });
		await seed("next", 1);
		const reset_at = Math.floor(Date.now() / 1000) + 3600;
		globalThis.fetch = (async () =>
			Response.json({
				rate_limit: {
					allowed: false,
					limit_reached: true,
					primary_window: { used_percent: 100, reset_at },
					secondary_window: { used_percent: 100, reset_at },
				},
				credits: { has_credits: true, unlimited: false, balance: "10" },
			})) as typeof fetch;
		await new Promise<void>((resolve) => {
			usageCache.startPolling(
				"draining",
				"fake-token",
				"codex",
				60_000,
				undefined,
				undefined,
				undefined,
				() => resolve(),
			);
		});

		expect(await primary()).toBe("draining");
	});
});
