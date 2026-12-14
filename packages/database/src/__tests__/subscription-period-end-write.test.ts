/**
 * A token refresh stores the paid-period end (#1274) only while the row still
 * holds that refresh's credentials, against a real in-memory database.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { DatabaseOperations } from "../database-operations";

const ID = "00000000-0000-4000-8000-000000000001";
const CREATED_AT = 101;
const PERIOD_END = Date.UTC(2026, 9, 13, 0, 4, 9);
let db: DatabaseOperations;

beforeEach(async () => {
	db = new DatabaseOperations(":memory:", { walMode: false });
	await db.getAdapter().run(
		`INSERT INTO accounts (id, name, provider, created_at, access_token, refresh_token, subscription_active_until)
			 VALUES (?, 'pro-secondary', 'codex', ?, 'refreshed-access', 'refreshed-refresh', 1)`,
		[ID, CREATED_AT],
	);
});

afterEach(async () => {
	await db.close();
});

async function stored(): Promise<number | null | undefined> {
	const row = await db
		.getAdapter()
		.getMain<{ subscription_active_until: number | null }>(
			"SELECT subscription_active_until FROM accounts WHERE id = ?",
			[ID],
		);
	return row?.subscription_active_until;
}

describe("setAccountSubscriptionActiveUntilIfTokenHolds", () => {
	it("writes while the row holds this generation and access token", async () => {
		await expect(
			db.setAccountSubscriptionActiveUntilIfTokenHolds(
				ID,
				CREATED_AT,
				"refreshed-access",
				PERIOD_END,
			),
		).resolves.toBe(true);
		expect(await stored()).toBe(PERIOD_END);
	});

	it("matches the row a refresh's own token write just stored", async () => {
		await expect(
			db.updateAccountTokensIfRefreshTokenMatches(
				ID,
				"refreshed-refresh",
				"rotated-access",
				Date.now() + 3_600_000,
				"rotated-refresh",
				CREATED_AT,
			),
		).resolves.toBe(true);
		await expect(
			db.setAccountSubscriptionActiveUntilIfTokenHolds(
				ID,
				CREATED_AT,
				"rotated-access",
				PERIOD_END,
			),
		).resolves.toBe(true);
		expect(await stored()).toBe(PERIOD_END);

		// A later rotation leaves the earlier refresh's write nothing to match.
		await db.updateAccountTokensIfRefreshTokenMatches(
			ID,
			"rotated-refresh",
			"newer-access",
			Date.now() + 3_600_000,
			"newer-refresh",
			CREATED_AT,
		);
		await expect(
			db.setAccountSubscriptionActiveUntilIfTokenHolds(
				ID,
				CREATED_AT,
				"rotated-access",
				PERIOD_END + 1,
			),
		).resolves.toBe(false);
		expect(await stored()).toBe(PERIOD_END);
	});

	it("leaves the row alone after a re-auth wrote another access token", async () => {
		await expect(
			db.setAccountSubscriptionActiveUntilIfTokenHolds(
				ID,
				CREATED_AT,
				"older-access",
				PERIOD_END,
			),
		).resolves.toBe(false);
		expect(await stored()).toBe(1);
	});

	it("leaves a replacement account with the same id alone", async () => {
		await expect(
			db.setAccountSubscriptionActiveUntilIfTokenHolds(
				ID,
				CREATED_AT + 1,
				"refreshed-access",
				PERIOD_END,
			),
		).resolves.toBe(false);
		expect(await stored()).toBe(1);
	});

	it("writes nothing for a deleted account or an unusable value", async () => {
		await expect(
			db.setAccountSubscriptionActiveUntilIfTokenHolds(
				ID,
				CREATED_AT,
				"refreshed-access",
				Number.NaN,
			),
		).resolves.toBe(false);
		await db.getAdapter().run("DELETE FROM accounts WHERE id = ?", [ID]);
		await expect(
			db.setAccountSubscriptionActiveUntilIfTokenHolds(
				ID,
				CREATED_AT,
				"refreshed-access",
				PERIOD_END,
			),
		).resolves.toBe(false);
	});
});
