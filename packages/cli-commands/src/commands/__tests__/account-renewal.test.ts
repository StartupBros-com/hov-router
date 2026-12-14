/**
 * `--set-renewal` and the renewal suffix on `--list` (#1274), against a real
 * in-memory database.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { DatabaseOperations } from "@hov-router/database";
import {
	describeAccountRenewal,
	getAccountsList,
	insertCodexOAuthAccount,
	setAccountRenewal,
} from "../account";

const ID = "00000000-0000-4000-8000-000000000001";
let db: DatabaseOperations;

beforeEach(async () => {
	db = new DatabaseOperations(":memory:", { walMode: false });
	await db
		.getAdapter()
		.run(
			"INSERT INTO accounts (id, name, provider, created_at) VALUES (?, 'pro-tertiary', 'codex', 100)",
			[ID],
		);
});

afterEach(async () => {
	await db.close();
});

async function stored() {
	return db
		.getAdapter()
		.getMain<{ renewal_date: string | null; renewal_interval: string | null }>(
			"SELECT renewal_date, renewal_interval FROM accounts WHERE id = ?",
			[ID],
		);
}

describe("setAccountRenewal", () => {
	it("stores a date, monthly by default", async () => {
		const result = await setAccountRenewal(db, "pro-tertiary", "2026-08-18");
		expect(result.success).toBe(true);
		expect(await stored()).toEqual({
			renewal_date: "2026-08-18",
			renewal_interval: "monthly",
		});
	});

	it("keeps a stored yearly interval when none is given", async () => {
		await setAccountRenewal(db, "pro-tertiary", "2026-03-01", "yearly");
		await setAccountRenewal(db, "pro-tertiary", "2026-04-01");
		expect(await stored()).toEqual({
			renewal_date: "2026-04-01",
			renewal_interval: "yearly",
		});
	});

	it("clears both fields on none", async () => {
		await setAccountRenewal(db, "pro-tertiary", "2026-08-18", "yearly");
		const result = await setAccountRenewal(db, "pro-tertiary", "none");
		expect(result.success).toBe(true);
		expect(await stored()).toEqual({
			renewal_date: null,
			renewal_interval: null,
		});
	});

	for (const [date, interval] of [
		["18", null],
		["2026-02-30", null],
		["2026/08/18", null],
		["2026-08-18", "weekly"],
	] as const) {
		it(`refuses ${date} ${interval ?? ""} and writes nothing`, async () => {
			await setAccountRenewal(db, "pro-tertiary", "2026-08-18");
			const result = await setAccountRenewal(
				db,
				"pro-tertiary",
				date,
				interval,
			);
			expect(result.success).toBe(false);
			expect(await stored()).toEqual({
				renewal_date: "2026-08-18",
				renewal_interval: "monthly",
			});
		});
	}

	it("reports an unknown account", async () => {
		const result = await setAccountRenewal(db, "missing", "2026-08-18");
		expect(result).toEqual({
			success: false,
			message: "Account 'missing' not found",
		});
	});
});

describe("--list renewal suffix", () => {
	const NOW = Date.UTC(2026, 11, 14, 19);

	it("lists the next renewal of a hand-set date", async () => {
		await setAccountRenewal(db, "pro-tertiary", "2026-08-18");
		const [item] = await getAccountsList(db);
		expect(item?.renewalDate).toBe("2026-08-18");
		expect(describeAccountRenewal(item ?? {}, NOW, "America/New_York")).toBe(
			"renews 2026-12-18 (in 4 days)",
		);
	});

	it("marks a rolled-forward ChatGPT period end as estimated", async () => {
		await db
			.getAdapter()
			.run("UPDATE accounts SET subscription_active_until = ? WHERE id = ?", [
				Date.UTC(2026, 9, 13, 0, 4, 9),
				ID,
			]);
		const [item] = await getAccountsList(db);
		expect(describeAccountRenewal(item ?? {}, NOW, "America/New_York")).toBe(
			"renews 2027-01-12 (in 29 days, estimated from ChatGPT sign-in)",
		);
	});

	it("says today, tomorrow and yearly", () => {
		expect(
			describeAccountRenewal({ renewalDate: "2026-12-14" }, NOW, "UTC"),
		).toBe("renews 2026-12-14 (today)");
		expect(
			describeAccountRenewal(
				{ renewalDate: "2025-12-15", renewalInterval: "yearly" },
				NOW,
				"UTC",
			),
		).toBe("renews 2026-12-15 (tomorrow, yearly)");
	});

	it("is null when nothing is known", () => {
		expect(describeAccountRenewal({}, NOW)).toBeNull();
	});
});

describe("insertCodexOAuthAccount", () => {
	it("stores the sign-in's paid-period end with the tokens", async () => {
		const id = await insertCodexOAuthAccount(db, {
			name: "pro-secondary",
			priority: 3,
			tokens: {
				accessToken: "at-1",
				refreshToken: "rt-1",
				expiresAt: 1_800_000_000_000,
				subscriptionActiveUntil: 1_791_850_000_000,
			},
		});
		expect(
			await db.getAdapter().getMain(
				`SELECT name, provider, access_token, refresh_token, expires_at,
					priority, subscription_active_until
				 FROM accounts WHERE id = ?`,
				[id],
			),
		).toEqual({
			name: "pro-secondary",
			provider: "codex",
			access_token: "at-1",
			refresh_token: "rt-1",
			expires_at: 1_800_000_000_000,
			priority: 3,
			subscription_active_until: 1_791_850_000_000,
		});
	});

	it("stores null when the sign-in reported no period end", async () => {
		const id = await insertCodexOAuthAccount(db, {
			name: "pro-secondary",
			priority: 0,
			tokens: { accessToken: "at-1", refreshToken: "rt-1", expiresAt: 1 },
		});
		expect(
			await db
				.getAdapter()
				.getMain(
					"SELECT subscription_active_until FROM accounts WHERE id = ?",
					[id],
				),
		).toEqual({ subscription_active_until: null });
	});
});
