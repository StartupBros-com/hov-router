import "@hov-router/core";
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { BunSqlAdapter } from "../../adapters/bun-sql-adapter";
import { ensureSchema, runMigrations } from "../../migrations";
import { AccountRepository } from "../account.repository";

describe("AccountRepository requires_reauth", () => {
	let db: Database;
	let repository: AccountRepository;
	const rawRequiresReauth = (): number | undefined =>
		db
			.query<{ requires_reauth: number }, []>(
				"SELECT requires_reauth FROM accounts WHERE id = 'account-1'",
			)
			.get()?.requires_reauth;

	beforeEach(() => {
		db = new Database(":memory:");
		ensureSchema(db);
		runMigrations(db);
		db.run(
			"INSERT INTO accounts (id, name, access_token, expires_at, created_at) VALUES ('account-1', 'Account 1', 'old-token', 1, 1)",
		);
		repository = new AccountRepository(new BunSqlAdapter(db));
	});

	afterEach(() => {
		db.close();
	});

	it("derives terminal authentication state from oauth_invalid_grant", async () => {
		db.run(
			"UPDATE accounts SET paused = 1, pause_reason = 'oauth_invalid_grant', requires_reauth = 0 WHERE id = 'account-1'",
		);

		expect(rawRequiresReauth()).toBe(0);
		expect((await repository.findById("account-1"))?.requires_reauth).toBe(
			true,
		);
	});

	it("clears requires_reauth when tokens are updated without rotation", async () => {
		db.run("UPDATE accounts SET requires_reauth = 1 WHERE id = 'account-1'");

		await repository.updateTokens("account-1", "new-token", 2);

		expect(rawRequiresReauth()).toBe(0);
	});

	it("clears requires_reauth when tokens are updated with refresh-token rotation", async () => {
		db.run("UPDATE accounts SET requires_reauth = 1 WHERE id = 'account-1'");

		await repository.updateTokens("account-1", "new-token", 2, "new-refresh");

		expect(rawRequiresReauth()).toBe(0);
	});
});
