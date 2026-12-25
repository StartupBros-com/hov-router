/**
 * Data-layer tests for accounts.codex_auto_redeem_enabled (issue #1114).
 *
 * Uses the real SQLite schema (ensureSchema + runMigrations) so the column
 * default, both legacy table rebuilds, the duplicate merge, the repository
 * SELECT lists, the setter and the type mappers are exercised together.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
// Initialise @hov-router/core before types (circular import ordering).
import "@hov-router/core";
import { toAccount, toAccountResponse } from "@hov-router/types";
import { BunSqlAdapter } from "../../adapters/bun-sql-adapter";
import { ensureSchema, runMigrations } from "../../migrations";
import { AccountRepository } from "../account.repository";

function insertAccount(db: Database, id: string, provider = "codex"): void {
	db.run(
		`INSERT INTO accounts (id, name, provider, created_at) VALUES (?, ?, ?, ?)`,
		[id, id, provider, Date.now()],
	);
}

const readSwitch = (db: Database, id: string) =>
	(
		db
			.prepare(
				"SELECT codex_auto_redeem_enabled AS v FROM accounts WHERE id = ?",
			)
			.get(id) as { v: number }
	).v;

describe("codex_auto_redeem_enabled data layer", () => {
	let db: Database;
	let repo: AccountRepository;

	beforeEach(() => {
		db = new Database(":memory:");
		ensureSchema(db);
		runMigrations(db);
		repo = new AccountRepository(new BunSqlAdapter(db));
	});

	afterEach(() => {
		db.close();
	});

	it("defaults to off for new accounts", async () => {
		insertAccount(db, "a1");
		expect((await repo.findById("a1"))?.codex_auto_redeem_enabled).toBe(false);
	});

	it("round-trips through setCodexAutoRedeemEnabled via findById and findAll", async () => {
		insertAccount(db, "a1");
		insertAccount(db, "a2");

		await repo.setCodexAutoRedeemEnabled("a1", true);
		expect((await repo.findById("a1"))?.codex_auto_redeem_enabled).toBe(true);
		expect((await repo.findById("a2"))?.codex_auto_redeem_enabled).toBe(false);

		const all = await repo.findAll();
		expect(all.find((a) => a.id === "a1")?.codex_auto_redeem_enabled).toBe(
			true,
		);
		expect(all.find((a) => a.id === "a2")?.codex_auto_redeem_enabled).toBe(
			false,
		);

		await repo.setCodexAutoRedeemEnabled("a1", false);
		expect((await repo.findById("a1"))?.codex_auto_redeem_enabled).toBe(false);
	});

	it("round-trips demand timing, clears it on disable, and keeps other accounts immediate", async () => {
		insertAccount(db, "a1");
		insertAccount(db, "a2");
		await repo.setCodexAutoRedeemEnabled("a2", true);
		await repo.setCodexAutoRedeemEnabled("a1", true, true);
		await repo.setCodexAutoRedeemEnabled("a1", true, false, true);

		await expect(
			repo.setCodexAutoRedeemEnabled("a1", true, true, true),
		).rejects.toThrow("mutually exclusive");
		const account = await repo.findById("a1");
		if (!account) throw new Error("account missing");
		expect(account).toMatchObject({
			codex_auto_redeem_enabled: true,
			codex_auto_redeem_wait_for_refill: false,
			codex_auto_redeem_on_demand: true,
		});
		expect(toAccountResponse(account).codexAutoRedeemOnDemand).toBe(true);
		const all = await repo.findAll();
		expect(all.find((a) => a.id === "a1")?.codex_auto_redeem_on_demand).toBe(
			true,
		);
		expect(all.find((a) => a.id === "a2")?.codex_auto_redeem_on_demand).toBe(
			false,
		);

		await repo.setCodexAutoRedeemEnabled("a1", false, true, true);
		expect(await repo.findById("a1")).toMatchObject({
			codex_auto_redeem_enabled: false,
			codex_auto_redeem_wait_for_refill: false,
			codex_auto_redeem_on_demand: false,
		});
	});

	it("is independent of the purchased-credits switch", async () => {
		insertAccount(db, "a1");
		await repo.setCodexCreditDrainEnabled("a1", true);
		const acct = await repo.findById("a1");
		expect(acct?.codex_credit_drain_enabled).toBe(true);
		expect(acct?.codex_auto_redeem_enabled).toBe(false);
	});

	it("toAccount coerces the row value and treats absent as off", () => {
		const base = {
			id: "x",
			name: "x",
			provider: "codex",
			created_at: 1,
			request_count: 0,
			total_requests: 0,
			session_request_count: 0,
		} as never;
		expect(toAccount(base).codex_auto_redeem_enabled).toBe(false);
		expect(
			toAccount({ ...(base as object), codex_auto_redeem_enabled: 1 } as never)
				.codex_auto_redeem_enabled,
		).toBe(true);
		expect(
			toAccount({ ...(base as object), codex_auto_redeem_enabled: 0 } as never)
				.codex_auto_redeem_enabled,
		).toBe(false);
	});

	it("toAccountResponse exposes codexAutoRedeemEnabled", () => {
		const base = {
			id: "x",
			name: "x",
			provider: "codex",
			created_at: 1,
			request_count: 0,
			total_requests: 0,
			session_request_count: 0,
		} as never;
		const on = toAccount({
			...(base as object),
			codex_auto_redeem_enabled: 1,
		} as never);
		expect(toAccountResponse(on).codexAutoRedeemEnabled).toBe(true);
		expect(toAccountResponse(toAccount(base)).codexAutoRedeemEnabled).toBe(
			false,
		);
	});
});

describe("codex_auto_redeem_enabled migrations", () => {
	it("adds the column with default 0 on an existing DB and is idempotent", () => {
		const db = new Database(":memory:");
		try {
			db.exec(`
				CREATE TABLE accounts (
					id TEXT PRIMARY KEY,
					name TEXT NOT NULL,
					provider TEXT DEFAULT 'anthropic',
					api_key TEXT,
					refresh_token TEXT,
					access_token TEXT,
					expires_at INTEGER,
					created_at INTEGER NOT NULL,
					last_used INTEGER,
					request_count INTEGER DEFAULT 0,
					total_requests INTEGER DEFAULT 0
				)
			`);
			db.prepare(
				"INSERT INTO accounts (id, name, provider, created_at) VALUES ('c1','c1','codex',1)",
			).run();

			runMigrations(db);
			const col = (
				db.prepare("PRAGMA table_info(accounts)").all() as Array<{
					name: string;
					notnull: number;
					dflt_value: string | null;
				}>
			).find((c) => c.name === "codex_auto_redeem_enabled");
			expect(col?.notnull).toBe(1);
			expect(col?.dflt_value).toBe("0");
			expect(readSwitch(db, "c1")).toBe(0);
			expect(
				db
					.prepare(
						"SELECT codex_auto_redeem_on_demand AS demand FROM accounts WHERE id = 'c1'",
					)
					.get(),
			).toEqual({ demand: 0 });

			expect(() => runMigrations(db)).not.toThrow();
		} finally {
			db.close();
		}
	});

	it("survives the legacy nullable-refresh_token rebuild in the same migration pass", () => {
		const db = new Database(":memory:");
		try {
			db.exec(`
				CREATE TABLE accounts (
					id TEXT PRIMARY KEY,
					name TEXT NOT NULL,
					provider TEXT DEFAULT 'anthropic',
					api_key TEXT,
					refresh_token TEXT NOT NULL,
					access_token TEXT,
					expires_at INTEGER,
					created_at INTEGER NOT NULL,
					last_used INTEGER,
					request_count INTEGER DEFAULT 0,
					total_requests INTEGER DEFAULT 0
				)
			`);
			db.prepare(
				"INSERT INTO accounts (id, name, provider, refresh_token, created_at) VALUES ('c1','c1','codex','rt',1)",
			).run();

			runMigrations(db);

			expect(readSwitch(db, "c1")).toBe(0);
		} finally {
			db.close();
		}
	});

	// The rebuilds copy by position, so an armed switch must come through
	// each one with its value, not just as a column.
	for (const [name, extraColumns, refreshToken] of [
		["nullable-refresh_token", "refresh_token TEXT NOT NULL", "rt"],
		[
			"account_tier",
			"refresh_token TEXT, billing_type TEXT DEFAULT NULL, account_tier TEXT DEFAULT 'free'",
			"",
		],
	] as const) {
		it(`keeps an armed switch through the legacy ${name} rebuild`, () => {
			const db = new Database(":memory:");
			try {
				db.exec(`
					CREATE TABLE accounts (
						id TEXT PRIMARY KEY,
						name TEXT NOT NULL,
						provider TEXT DEFAULT 'anthropic',
						api_key TEXT,
						${extraColumns},
						access_token TEXT,
						expires_at INTEGER,
						created_at INTEGER NOT NULL,
						last_used INTEGER,
						request_count INTEGER DEFAULT 0,
						total_requests INTEGER DEFAULT 0,
						priority INTEGER DEFAULT 0,
						codex_auto_redeem_enabled INTEGER NOT NULL DEFAULT 0,
						codex_auto_redeem_on_demand INTEGER NOT NULL DEFAULT 0
					)
				`);
				db.prepare(
					"INSERT INTO accounts (id, name, provider, refresh_token, created_at, codex_auto_redeem_enabled, codex_auto_redeem_on_demand) VALUES ('c1','c1','codex',?,1,1,1)",
				).run(refreshToken);

				runMigrations(db);

				const cols = (
					db.prepare("PRAGMA table_info(accounts)").all() as Array<{
						name: string;
						notnull: number;
					}>
				).map((c) => c.name);
				expect(cols).not.toContain("account_tier");
				expect(readSwitch(db, "c1")).toBe(1);
				// The selected timing survives without silently opting into waiting.
				expect(
					db
						.prepare(
							"SELECT codex_auto_redeem_wait_for_refill AS wait, codex_auto_redeem_on_demand AS demand FROM accounts WHERE id = 'c1'",
						)
						.get(),
				).toEqual({ wait: 0, demand: 1 });
				insertAccount(db, "c2");
				expect(
					db
						.prepare(
							"SELECT codex_auto_redeem_on_demand AS demand FROM accounts WHERE id = 'c2'",
						)
						.get(),
				).toEqual({ demand: 0 });
			} finally {
				db.close();
			}
		});
	}

	it("survives the legacy account_tier rebuild in the same migration pass", () => {
		const db = new Database(":memory:");
		try {
			db.exec(`
				CREATE TABLE accounts (
					id TEXT PRIMARY KEY,
					name TEXT NOT NULL,
					provider TEXT DEFAULT 'anthropic',
					api_key TEXT,
					refresh_token TEXT,
					access_token TEXT,
					expires_at INTEGER,
					created_at INTEGER NOT NULL,
					last_used INTEGER,
					request_count INTEGER DEFAULT 0,
					total_requests INTEGER DEFAULT 0,
					priority INTEGER DEFAULT 0,
					billing_type TEXT DEFAULT NULL,
					account_tier TEXT DEFAULT 'free'
				)
			`);
			db.prepare(
				"INSERT INTO accounts (id, name, provider, refresh_token, created_at, account_tier) VALUES ('c1','c1','codex','',1,'pro')",
			).run();

			runMigrations(db);

			expect(readSwitch(db, "c1")).toBe(0);
		} finally {
			db.close();
		}
	});

	it("keeps the switch on when any merged duplicate had it on", () => {
		const db = new Database(":memory:");
		try {
			ensureSchema(db);
			runMigrations(db);
			db.exec(
				`DROP INDEX IF EXISTS idx_accounts_unique_name_provider_endpoint`,
			);
			const now = Date.now();
			const ins = db.prepare(
				`INSERT INTO accounts (id, name, provider, refresh_token, access_token, created_at, last_used, refresh_token_issued_at, custom_endpoint, codex_auto_redeem_enabled)
				 VALUES (?, 'dup', 'codex', ?, ?, ?, ?, ?, NULL, ?)`,
			);
			ins.run("dup-1", "r1", "a1", now - 5000, now, now, 0);
			ins.run("dup-2", "r2", "a2", now - 9000, now - 90000, now - 9000, 1);

			runMigrations(db);

			const survivors = db
				.prepare(
					`SELECT codex_auto_redeem_enabled AS v FROM accounts WHERE name = 'dup'`,
				)
				.all() as Array<{ v: number }>;
			expect(survivors).toEqual([{ v: 1 }]);
		} finally {
			db.close();
		}
	});
});
