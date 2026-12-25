/**
 * POST /api/accounts/:id/renewal (#1274) and the renewal fields on
 * GET /api/accounts, run against a real in-memory database.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Config } from "@hov-router/config";
import { DatabaseOperations } from "@hov-router/database";
import { verificationHoldUrls } from "@hov-router/providers";
import { APIRouter } from "../../router";
import type { APIContext } from "../../types";
import { createAccountRenewalHandler } from "../account-renewal";
import { createAccountsListHandler } from "../accounts";

const ACCOUNT_ID = "00000000-0000-4000-8000-000000000001";
const config = {
	getUsageThrottlingFiveHourEnabled: () => false,
	getUsageThrottlingWeeklyEnabled: () => false,
} as unknown as Config;

let db: DatabaseOperations;

beforeEach(async () => {
	db = new DatabaseOperations(":memory:", { walMode: false });
	await db
		.getAdapter()
		.run(
			"INSERT INTO accounts (id, name, provider, created_at) VALUES (?, 'pro-secondary', 'codex', 100)",
			[ACCOUNT_ID],
		);
});

afterEach(async () => {
	await db.close();
});

function post(body: unknown, accountId = ACCOUNT_ID) {
	return createAccountRenewalHandler(db)(
		new Request(`http://localhost/api/accounts/${accountId}/renewal`, {
			method: "POST",
			body: typeof body === "string" ? body : JSON.stringify(body),
		}),
		accountId,
	);
}

async function stored() {
	return db
		.getAdapter()
		.getMain<{ renewal_date: string | null; renewal_interval: string | null }>(
			"SELECT renewal_date, renewal_interval FROM accounts WHERE id = ?",
			[ACCOUNT_ID],
		);
}

describe("POST /api/accounts/:id/renewal", () => {
	it("stores a date, monthly by default", async () => {
		const response = await post({ date: "2026-08-12" });
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			success: true,
			renewalDate: "2026-08-12",
			renewalInterval: "monthly",
		});
		expect(await stored()).toEqual({
			renewal_date: "2026-08-12",
			renewal_interval: "monthly",
		});
	});

	it("stores a yearly interval, and keeps it when a later date omits one", async () => {
		expect(
			(await post({ date: "2026-03-01", interval: "yearly" })).status,
		).toBe(200);
		expect((await post({ date: "2026-04-01" })).status).toBe(200);
		expect(await stored()).toEqual({
			renewal_date: "2026-04-01",
			renewal_interval: "yearly",
		});
	});

	it("clears both fields on null", async () => {
		await post({ date: "2026-08-18", interval: "yearly" });
		const response = await post({ date: null });
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			success: true,
			renewalDate: null,
			renewalInterval: null,
		});
		expect(await stored()).toEqual({
			renewal_date: null,
			renewal_interval: null,
		});
	});

	for (const [label, body] of [
		["a missing date", {}],
		["a bare day of the month", { date: "12" }],
		["a numeric date", { date: 12 }],
		["a day the month does not have", { date: "2026-02-30" }],
		["a thirteenth month", { date: "2026-13-01" }],
		["a date with a time", { date: "2026-08-12T00:00:00Z" }],
		["an unknown interval", { date: "2026-08-12", interval: "weekly" }],
		["an array body", []],
		["a body that is not JSON", "not json"],
	] as const) {
		it(`refuses ${label} with 400 and writes nothing`, async () => {
			await post({ date: "2026-08-18" });
			const response = await post(body);
			expect(response.status).toBe(400);
			expect(await stored()).toEqual({
				renewal_date: "2026-08-18",
				renewal_interval: "monthly",
			});
		});
	}

	it("answers 404 for an unknown account", async () => {
		const response = await post(
			{ date: "2026-08-12" },
			"00000000-0000-4000-8000-000000000002",
		);
		expect(response.status).toBe(404);
	});
});

describe("GET /api/accounts renewal fields", () => {
	it("returns the stored date, interval and synced period end", async () => {
		await post({ date: "2026-08-18", interval: "monthly" });
		await db
			.getAdapter()
			.run("UPDATE accounts SET subscription_active_until = ? WHERE id = ?", [
				1_791_850_000_000,
				ACCOUNT_ID,
			]);
		const list = await createAccountsListHandler(db, config)();
		expect(list.status).toBe(200);
		const accounts = (await list.json()) as Array<Record<string, unknown>>;
		const account = accounts.find((entry) => entry.id === ACCOUNT_ID);
		expect(account?.renewalDate).toBe("2026-08-18");
		expect(account?.renewalInterval).toBe("monthly");
		expect(account?.subscriptionActiveUntil).toBe(1_791_850_000_000);
	});

	it("returns nulls when nothing is stored", async () => {
		const list = await createAccountsListHandler(db, config)();
		const accounts = (await list.json()) as Array<Record<string, unknown>>;
		const account = accounts.find((entry) => entry.id === ACCOUNT_ID);
		expect(account?.renewalDate).toBeNull();
		expect(account?.renewalInterval).toBeNull();
		expect(account?.subscriptionActiveUntil).toBeNull();
	});
});

describe("renewal route", () => {
	const router = (activeKeys: number) =>
		new APIRouter({
			dbOps: {
				getAdapter: () => ({}),
				countActiveApiKeys: async () => activeKeys,
				getActiveApiKeys: async () => [],
				getAccount: async () => null,
			},
			config: {},
		} as unknown as APIContext);
	const url = new URL(`http://localhost/api/accounts/${ACCOUNT_ID}/renewal`);

	it("routes an authorized POST to the handler", async () => {
		const response = await router(0).handleRequest(
			url,
			new Request(url, { method: "POST", body: "{}" }),
		);
		expect(response?.status).toBe(400);
	});

	it("answers 401 to an unauthenticated write while an API key is active", async () => {
		const response = await router(1).handleRequest(
			url,
			new Request(url, {
				method: "POST",
				body: JSON.stringify({ date: "2026-08-12" }),
			}),
		);
		expect(response?.status).toBe(401);
	});
});

describe("GET /api/accounts verification link", () => {
	it("carries the held account's link, and only while it is held", async () => {
		const url = "https://portal.anthropic.com/verify?token=t";
		verificationHoldUrls.set(ACCOUNT_ID, url);
		const listed = async () => {
			const list = await createAccountsListHandler(db, config)();
			const [account] = (await list.json()) as Array<{
				verificationUrl: string | null;
			}>;
			return account.verificationUrl;
		};
		try {
			expect(await listed()).toBeNull();
			const set = (until: number | null, at: number | null) =>
				db
					.getAdapter()
					.run(
						"UPDATE accounts SET rate_limited_reason = 'account_verification_required', rate_limited_until = ?, rate_limited_at = ?",
						[until, at],
					);
			// Benched, then lapsed: both still read as held.
			await set(Date.now() + 60_000, Date.now());
			expect(await listed()).toBe(url);
			await set(null, Date.now());
			expect(await listed()).toBe(url);
			// A later served request cleared rate_limited_at; the reason stays.
			await set(null, null);
			expect(await listed()).toBeNull();
		} finally {
			verificationHoldUrls.clear();
		}
	});
});
