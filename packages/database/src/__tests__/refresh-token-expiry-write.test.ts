/**
 * The Claude sign-in expiry: written by sign-in, changed by a rotation only
 * when the provider states one, against a real in-memory database.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { DatabaseOperations } from "../database-operations";

const ID = "00000000-0000-4000-8000-000000000001";
const CREATED_AT = 101;
const SIGN_IN_EXPIRY = Date.UTC(2027, 0, 13);
let db: DatabaseOperations;

beforeEach(async () => {
	db = new DatabaseOperations(":memory:", { walMode: false });
	await db.getAdapter().run(
		`INSERT INTO accounts (id, name, provider, created_at, access_token, refresh_token, refresh_token_expires_at)
			 VALUES (?, 'max-primary', 'anthropic', ?, 'access', 'refresh', ?)`,
		[ID, CREATED_AT, SIGN_IN_EXPIRY],
	);
});

afterEach(async () => {
	await db.close();
});

async function stored() {
	return (await db.getAccount(ID))?.refresh_token_expires_at;
}

describe("refresh_token_expires_at", () => {
	it("is read back and survives a rotation", async () => {
		await db.updateAccountTokensIfRefreshTokenMatches(
			ID,
			"refresh",
			"rotated-access",
			Date.now() + 3_600_000,
			"rotated-refresh",
			CREATED_AT,
		);
		expect(await stored()).toBe(SIGN_IN_EXPIRY);
		expect((await db.getAllAccounts())[0].refresh_token_expires_at).toBe(
			SIGN_IN_EXPIRY,
		);
	});

	it("takes a stated expiry only behind the refresh's own token", async () => {
		await expect(
			db.setAccountRefreshTokenExpiresAtIfTokenHolds(
				ID,
				CREATED_AT,
				"older-access",
				SIGN_IN_EXPIRY + 1,
			),
		).resolves.toBe(false);
		await expect(
			db.setAccountRefreshTokenExpiresAtIfTokenHolds(
				ID,
				CREATED_AT,
				"access",
				SIGN_IN_EXPIRY + 2,
			),
		).resolves.toBe(true);
		expect(await stored()).toBe(SIGN_IN_EXPIRY + 2);
	});
});
