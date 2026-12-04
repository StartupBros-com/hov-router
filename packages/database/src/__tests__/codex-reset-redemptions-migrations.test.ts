import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { BunSqlAdapter } from "../adapters/bun-sql-adapter";
import { ensureSchema, runMigrations } from "../migrations";
import { CodexResetRedemptionsRepository } from "../repositories/codex-reset-redemptions.repository";

function addAccount(db: Database, id: string, name: string): void {
	db.prepare(
		`INSERT INTO accounts (id, name, provider, refresh_token, access_token, created_at, last_used, refresh_token_issued_at, custom_endpoint)
		 VALUES (?, ?, 'codex', 'r', 'a', ?, ?, ?, NULL)`,
	).run(id, name, 1000, 1000, 1000);
}

const pending = (
	requestId: string,
	accountId = "acc-1",
	creditId: string | null = "credit-a",
) => ({
	requestId,
	accountId,
	creditId,
	chatgptAccountHash: "hash-a",
	availableBefore: 2,
	at: 10_000,
});

describe("codex_reset_redemptions table", () => {
	let db: Database;
	let repo: CodexResetRedemptionsRepository;

	beforeEach(() => {
		db = new Database(":memory:");
		db.exec("PRAGMA foreign_keys = ON");
		ensureSchema(db);
		runMigrations(db);
		repo = new CodexResetRedemptionsRepository(new BunSqlAdapter(db));
	});

	afterEach(() => db.close());

	it("creates the table keyed by request id, with no foreign key and the open-row index", () => {
		const cols = db
			.query(`PRAGMA table_info(codex_reset_redemptions)`)
			.all() as { name: string; pk: number }[];
		expect(cols.filter((c) => c.pk > 0).map((c) => c.name)).toEqual([
			"request_id",
		]);
		expect(cols.map((c) => c.name)).toEqual(
			expect.arrayContaining([
				"account_id",
				"credit_id",
				"chatgpt_account_hash",
				"state",
				"code",
				"windows_reset",
				"http_status",
				"available_before",
				"available_after",
				"requested_at",
				"attempted_at",
				"completed_at",
				"attempts",
			]),
		);
		expect(
			db.query(`PRAGMA foreign_key_list(codex_reset_redemptions)`).all(),
		).toEqual([]);
		const index = db
			.query(
				`SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_codex_reset_redemptions_open_account'`,
			)
			.get() as { sql: string } | null;
		expect(index?.sql).toContain("UNIQUE");
		expect(index?.sql).toContain("'pending', 'unknown', 'retryable'");
	});

	it("upgrades a database that lacks the table and keeps its rows", () => {
		const old = new Database(":memory:");
		ensureSchema(old);
		runMigrations(old);
		old.exec("DROP TABLE codex_reset_redemptions");
		addAccount(old, "acc-1", "one");
		runMigrations(old);
		expect(
			old
				.query(
					`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'codex_reset_redemptions'`,
				)
				.get(),
		).toEqual({ name: "codex_reset_redemptions" });
		expect(
			(old.query(`SELECT COUNT(*) AS n FROM accounts`).get() as { n: number })
				.n,
		).toBe(1);
		old.close();
	});

	it("rejects a state outside the known set", () => {
		expect(() =>
			db
				.prepare(
					`INSERT INTO codex_reset_redemptions (request_id, account_id, state, requested_at, attempted_at)
					 VALUES ('r', 'acc-1', 'bogus', 1, 1)`,
				)
				.run(),
		).toThrow();
	});

	it("inserts a pending row once and returns the existing row for the same request", async () => {
		const first = await repo.insertPending(pending("req-1"));
		expect(first.result).toBe("created");
		expect(first.row).toMatchObject({
			requestId: "req-1",
			accountId: "acc-1",
			creditId: "credit-a",
			chatgptAccountHash: "hash-a",
			state: "pending",
			availableBefore: 2,
			requestedAt: 10_000,
			attemptedAt: 10_000,
			completedAt: null,
			attempts: 1,
		});

		const again = await repo.insertPending({
			...pending("req-1"),
			chatgptAccountHash: "hash-b",
			availableBefore: 1,
			at: 20_000,
		});
		expect(again.result).toBe("exists");
		expect(again.row?.availableBefore).toBe(2);
		expect(again.row?.requestedAt).toBe(10_000);
		expect(again.row?.chatgptAccountHash).toBe("hash-a");
	});

	it("stores a request whose token named no ChatGPT account with a null hash", async () => {
		const created = await repo.insertPending({
			...pending("req-1"),
			chatgptAccountHash: null,
		});
		expect(created.row?.chatgptAccountHash).toBeNull();
	});

	it("closes a row as abandoned and frees the account for a new request", async () => {
		await repo.insertPending(pending("req-1"));
		const row = await repo.findByRequestId("req-1");
		expect(
			await repo.recordOutcome("req-1", {
				attemptedAt: row?.attemptedAt ?? 0,
				state: "abandoned",
				code: "account_changed",
				windowsReset: null,
				httpStatus: null,
				at: 12_000,
			}),
		).toBe(1);
		expect(await repo.findByRequestId("req-1")).toMatchObject({
			state: "abandoned",
			code: "account_changed",
			completedAt: 12_000,
		});
		expect(await repo.findOpenForAccount("acc-1")).toBeNull();
		expect(
			await repo.claimResend("req-1", {
				expectedState: "abandoned",
				expectedAttemptedAt: row?.attemptedAt ?? 0,
				at: 13_000,
			}),
		).toBe(0);
		expect((await repo.insertPending(pending("req-2"))).result).toBe("created");
	});

	it("reports the same request id with a different account or credit as a conflict", async () => {
		await repo.insertPending(pending("req-1"));
		expect((await repo.insertPending(pending("req-1", "acc-2"))).result).toBe(
			"conflict",
		);
		expect(
			(await repo.insertPending(pending("req-1", "acc-1", "credit-b"))).result,
		).toBe("conflict");
		expect(
			(await repo.insertPending(pending("req-1", "acc-1", null))).result,
		).toBe("conflict");
	});

	it("lets one of two request ids for one account open a row; the other loses", async () => {
		const [a, b] = await Promise.all([
			repo.insertPending(pending("req-a")),
			repo.insertPending(pending("req-b")),
		]);
		const results = [a.result, b.result].sort();
		expect(results).toEqual(["created", "lost"]);
		const loser = a.result === "lost" ? a : b;
		const winner = a.result === "created" ? a : b;
		expect(loser.row?.requestId).toBe(winner.row?.requestId);
		const open = db
			.query(
				`SELECT COUNT(*) AS n FROM codex_reset_redemptions WHERE account_id = 'acc-1'`,
			)
			.get() as { n: number };
		expect(open.n).toBe(1);
	});

	it("finds the account's open row in pending, unknown or retryable, and none once it closes", async () => {
		await repo.insertPending(pending("req-1"));
		expect((await repo.findOpenForAccount("acc-1"))?.requestId).toBe("req-1");

		for (const state of ["unknown", "retryable"] as const) {
			const row = await repo.findByRequestId("req-1");
			expect(
				await repo.recordOutcome("req-1", {
					attemptedAt: row?.attemptedAt ?? 0,
					state,
					code: null,
					windowsReset: null,
					httpStatus: state === "retryable" ? 429 : 502,
					at: 11_000,
				}),
			).toBe(1);
			expect((await repo.findOpenForAccount("acc-1"))?.state).toBe(state);
			expect(
				await repo.claimResend("req-1", {
					expectedState: state,
					expectedAttemptedAt: row?.attemptedAt ?? 0,
					at: (row?.attemptedAt ?? 0) + 1,
				}),
			).toBe(1);
		}

		const row = await repo.findByRequestId("req-1");
		expect(row).toMatchObject({ state: "pending", attempts: 3 });
		expect(
			await repo.recordOutcome("req-1", {
				attemptedAt: row?.attemptedAt ?? 0,
				state: "done",
				code: "reset",
				windowsReset: 2,
				httpStatus: 200,
				at: 12_000,
			}),
		).toBe(1);
		expect(await repo.findOpenForAccount("acc-1")).toBeNull();
		expect(await repo.findByRequestId("req-1")).toMatchObject({
			state: "done",
			code: "reset",
			windowsReset: 2,
			httpStatus: 200,
			completedAt: 12_000,
		});
		expect((await repo.insertPending(pending("req-2"))).result).toBe("created");
	});

	it("refuses to move a row out of done and refuses a stale attempt's outcome", async () => {
		await repo.insertPending(pending("req-1"));
		const row = await repo.findByRequestId("req-1");
		const attemptedAt = row?.attemptedAt ?? 0;
		expect(
			await repo.recordOutcome("req-1", {
				attemptedAt: attemptedAt + 5,
				state: "done",
				code: "reset",
				windowsReset: 1,
				httpStatus: 200,
				at: 12_000,
			}),
		).toBe(0);
		await repo.recordOutcome("req-1", {
			attemptedAt,
			state: "done",
			code: "reset",
			windowsReset: 1,
			httpStatus: 200,
			at: 12_000,
		});
		expect(
			await repo.recordOutcome("req-1", {
				attemptedAt,
				state: "refused",
				code: null,
				windowsReset: null,
				httpStatus: 403,
				at: 13_000,
			}),
		).toBe(0);
		expect(
			await repo.claimResend("req-1", {
				expectedState: "done",
				expectedAttemptedAt: attemptedAt,
				at: 14_000,
			}),
		).toBe(0);
		expect((await repo.findByRequestId("req-1"))?.state).toBe("done");
	});

	it("lets only one of two resend claims on the same row win", async () => {
		await repo.insertPending(pending("req-1"));
		const row = await repo.findByRequestId("req-1");
		await repo.recordOutcome("req-1", {
			attemptedAt: row?.attemptedAt ?? 0,
			state: "unknown",
			code: null,
			windowsReset: null,
			httpStatus: null,
			at: 11_000,
		});
		const claim = () =>
			repo.claimResend("req-1", {
				expectedState: "unknown",
				expectedAttemptedAt: row?.attemptedAt ?? 0,
				at: 20_000,
			});
		const changes = await Promise.all([claim(), claim()]);
		expect(changes.sort()).toEqual([0, 1]);
	});

	it("records the count after only on a done row and never touches the count before", async () => {
		await repo.insertPending(pending("req-1"));
		expect(await repo.recordAvailableAfter("req-1", 1)).toBe(0);
		const row = await repo.findByRequestId("req-1");
		await repo.recordOutcome("req-1", {
			attemptedAt: row?.attemptedAt ?? 0,
			state: "done",
			code: "reset",
			windowsReset: 1,
			httpStatus: 200,
			at: 12_000,
		});
		expect(await repo.recordAvailableAfter("req-1", 1)).toBe(1);
		expect(await repo.findByRequestId("req-1")).toMatchObject({
			availableBefore: 2,
			availableAfter: 1,
		});
	});

	it("names the credits the router redeemed", async () => {
		const done = async (
			requestId: string,
			creditId: string | null,
			code: string,
			state: "done" | "refused" = "done",
		) => {
			await repo.insertPending(pending(requestId, "acc-1", creditId));
			const row = await repo.findByRequestId(requestId);
			await repo.recordOutcome(requestId, {
				attemptedAt: row?.attemptedAt ?? 0,
				state,
				code: state === "done" ? code : null,
				windowsReset: null,
				httpStatus: state === "done" ? 200 : 403,
				at: 12_000,
			});
		};
		await done("r1", "c-reset", "reset");
		await done("r2", "c-already", "already_redeemed");
		await done("r3", "c-nothing", "nothing_to_reset");
		await done("r4", "c-refused", "", "refused");
		await done("r5", null, "reset");
		await repo.insertPending(pending("r6", "acc-1", "c-open"));
		expect(
			(
				await repo.findRouterRedeemedCreditIds("acc-1", [
					"c-reset",
					"c-already",
					"c-nothing",
					"c-refused",
					"c-open",
					"c-unknown",
				])
			).sort(),
		).toEqual(["c-already", "c-reset"]);
		expect(await repo.findRouterRedeemedCreditIds("acc-1", [])).toEqual([]);
		expect(
			await repo.findRouterRedeemedCreditIds("acc-2", ["c-reset"]),
		).toEqual([]);
	});

	it("repoints a merged-away account's redemptions and abandons the open row that would collide", () => {
		db.exec(`DROP INDEX IF EXISTS idx_accounts_unique_name_provider_endpoint`);
		addAccount(db, "dup-1", "same");
		addAccount(db, "dup-2", "same");
		addAccount(db, "dup-3", "same");
		db.prepare(`UPDATE accounts SET last_used = 9999 WHERE id = 'dup-2'`).run();
		const ins = db.prepare(
			`INSERT INTO codex_reset_redemptions (request_id, account_id, credit_id, state, requested_at, attempted_at)
			 VALUES (?, ?, 'c', ?, 1, 1)`,
		);
		ins.run("closed-on-1", "dup-1", "done");
		ins.run("open-on-1", "dup-1", "unknown");
		ins.run("open-on-3", "dup-3", "retryable");
		runMigrations(db);
		const rows = db
			.query(
				`SELECT request_id, account_id, state FROM codex_reset_redemptions ORDER BY request_id`,
			)
			.all();
		expect(rows).toEqual([
			{ request_id: "closed-on-1", account_id: "dup-2", state: "done" },
			{ request_id: "open-on-1", account_id: "dup-2", state: "unknown" },
			{ request_id: "open-on-3", account_id: "dup-2", state: "abandoned" },
		]);
		const abandoned = db
			.query(
				`SELECT completed_at FROM codex_reset_redemptions WHERE request_id = 'open-on-3'`,
			)
			.get() as { completed_at: number | null };
		expect(abandoned.completed_at).not.toBeNull();
	});

	it("keeps the survivor's own open row and abandons every merged-away open row", () => {
		db.exec(`DROP INDEX IF EXISTS idx_accounts_unique_name_provider_endpoint`);
		addAccount(db, "dup-1", "same");
		addAccount(db, "dup-2", "same");
		db.prepare(`UPDATE accounts SET last_used = 9999 WHERE id = 'dup-2'`).run();
		const ins = db.prepare(
			`INSERT INTO codex_reset_redemptions (request_id, account_id, credit_id, state, requested_at, attempted_at)
			 VALUES (?, ?, 'c', ?, 1, 1)`,
		);
		ins.run("open-on-survivor", "dup-2", "pending");
		ins.run("open-on-1", "dup-1", "pending");
		runMigrations(db);
		expect(
			db
				.query(
					`SELECT request_id, account_id, state FROM codex_reset_redemptions ORDER BY request_id`,
				)
				.all(),
		).toEqual([
			{ request_id: "open-on-1", account_id: "dup-2", state: "abandoned" },
			{
				request_id: "open-on-survivor",
				account_id: "dup-2",
				state: "pending",
			},
		]);
	});
});

describe("codex_reset_redemptions automatic use", () => {
	let db: Database;
	let repo: CodexResetRedemptionsRepository;

	beforeEach(() => {
		db = new Database(":memory:");
		db.exec("PRAGMA foreign_keys = ON");
		ensureSchema(db);
		runMigrations(db);
		repo = new CodexResetRedemptionsRepository(new BunSqlAdapter(db));
	});

	afterEach(() => db.close());

	const automatic = (
		requestId: string,
		accountId = "acc-1",
		chatgptAccountHash: string | null = "hash-a",
		at = 10_000,
	) => ({
		...pending(requestId, accountId),
		chatgptAccountHash,
		at,
		automatic: true,
		// The full reading that triggered it was fetched as it opened.
		observedAt: at,
	});

	async function close(
		requestId: string,
		state: "done" | "refused" = "done",
		code: string | null = "reset",
	) {
		const row = await repo.findByRequestId(requestId);
		await repo.recordOutcome(requestId, {
			attemptedAt: row?.attemptedAt ?? 0,
			state,
			code,
			windowsReset: 1,
			httpStatus: state === "done" ? 200 : 403,
			at: (row?.attemptedAt ?? 0) + 500,
		});
	}

	it("adds an origin that defaults to manual and only accepts manual or auto, and a capacity mark", async () => {
		const cols = db
			.query(`PRAGMA table_info(codex_reset_redemptions)`)
			.all() as { name: string; notnull: number; dflt_value: string | null }[];
		const origin = cols.find((c) => c.name === "origin");
		expect(origin?.notnull).toBe(1);
		expect(origin?.dflt_value).toBe("'manual'");
		expect(cols.find((c) => c.name === "capacity_seen_at")?.notnull).toBe(0);

		const created = await repo.insertPending(pending("req-1"));
		expect(created.row).toMatchObject({
			origin: "manual",
			capacitySeenAt: null,
		});
		expect(() =>
			db
				.prepare(
					`INSERT INTO codex_reset_redemptions (request_id, account_id, state, requested_at, attempted_at, origin)
					 VALUES ('r', 'acc-2', 'done', 1, 1, 'robot')`,
				)
				.run(),
		).toThrow();
	});

	it("adds both columns to an older table and treats its rows as history", () => {
		const old = new Database(":memory:");
		ensureSchema(old);
		runMigrations(old);
		old.exec("DROP TABLE codex_reset_redemptions");
		old.exec(`
			CREATE TABLE codex_reset_redemptions (
				request_id TEXT PRIMARY KEY,
				account_id TEXT NOT NULL,
				credit_id TEXT,
				chatgpt_account_hash TEXT,
				state TEXT NOT NULL CHECK (state IN (
					'pending', 'unknown', 'retryable', 'done', 'refused', 'abandoned'
				)),
				code TEXT,
				windows_reset INTEGER,
				http_status INTEGER,
				available_before INTEGER,
				available_after INTEGER,
				requested_at INTEGER NOT NULL,
				attempted_at INTEGER NOT NULL,
				completed_at INTEGER,
				attempts INTEGER NOT NULL DEFAULT 1
			)
		`);
		const ins = old.prepare(
			`INSERT INTO codex_reset_redemptions (request_id, account_id, state, requested_at, attempted_at, completed_at)
			 VALUES (?, 'acc-1', ?, 100, ?, ?)`,
		);
		ins.run("closed", "done", 150, 200);
		ins.run("open", "unknown", 300, null);

		runMigrations(old);
		runMigrations(old);

		expect(
			old
				.query(
					`SELECT request_id, origin, capacity_seen_at FROM codex_reset_redemptions ORDER BY request_id`,
				)
				.all(),
		).toEqual([
			{ request_id: "closed", origin: "manual", capacity_seen_at: 200 },
			// Still open: once it closes, a later poll must show room.
			{ request_id: "open", origin: "manual", capacity_seen_at: null },
		]);
		old.close();
	});

	it("opens an automatic row when nothing on the ChatGPT account is waiting", async () => {
		const created = await repo.insertPending(automatic("auto-1"));
		expect(created.result).toBe("created");
		expect(created.row).toMatchObject({
			origin: "auto",
			capacitySeenAt: null,
			state: "pending",
		});
	});

	it("holds an automatic request after any redemption until a later poll shows room", async () => {
		await repo.insertPending(pending("manual-1"));
		await close("manual-1");

		expect(
			(await repo.insertPending(automatic("auto-1", "acc-1", "hash-a", 20_000)))
				.result,
		).toBe("guarded");
		expect(await repo.findByRequestId("auto-1")).toBeNull();

		expect(
			await repo.markCapacitySeen({
				accountId: "acc-1",
				chatgptAccountHash: "hash-a",
				observedAt: 30_000,
			}),
		).toBe(1);
		expect(
			(await repo.insertPending(automatic("auto-1", "acc-1", "hash-a", 40_000)))
				.result,
		).toBe("created");
	});

	it("holds a refused request as well, so a refusal is not retried until room shows", async () => {
		await repo.insertPending(automatic("auto-1"));
		await close("auto-1", "refused", null);
		expect(
			(await repo.insertPending(automatic("auto-2", "acc-1", "hash-a", 20_000)))
				.result,
		).toBe("guarded");
	});

	it("holds every router account that signs in to the same ChatGPT account", async () => {
		await repo.insertPending(automatic("auto-1", "acc-1", "hash-a"));
		await close("auto-1");
		expect(
			(await repo.insertPending(automatic("auto-2", "acc-2", "hash-a", 20_000)))
				.result,
		).toBe("guarded");
		expect(
			(await repo.insertPending(automatic("auto-3", "acc-3", "hash-b", 20_000)))
				.result,
		).toBe("created");
	});

	it("holds an automatic request while another router account on the login has one open", async () => {
		await repo.insertPending(automatic("auto-1", "acc-1", "hash-a"));
		await repo.markCapacitySeen({
			accountId: "acc-1",
			chatgptAccountHash: "hash-a",
			observedAt: 50_000,
		});
		expect((await repo.findByRequestId("auto-1"))?.state).toBe("pending");
		expect(
			(await repo.insertPending(automatic("auto-2", "acc-2", "hash-a", 60_000)))
				.result,
		).toBe("guarded");
	});

	it("keys a token that names no ChatGPT account by the router account alone", async () => {
		await repo.insertPending(automatic("auto-1", "acc-1", null));
		await close("auto-1");
		expect(
			(await repo.insertPending(automatic("auto-2", "acc-2", null, 20_000)))
				.result,
		).toBe("created");
		expect(
			(await repo.insertPending(automatic("auto-3", "acc-1", null, 20_000)))
				.result,
		).toBe("guarded");
	});

	it("never holds a manual request", async () => {
		await repo.insertPending(automatic("auto-1"));
		await close("auto-1");
		expect(
			(await repo.insertPending({ ...pending("manual-1"), at: 20_000 })).result,
		).toBe("created");
	});

	it("marks only requests made before the poll was fetched, on the account or its login, once", async () => {
		const ins = db.prepare(
			`INSERT INTO codex_reset_redemptions (request_id, account_id, chatgpt_account_hash, state, requested_at, attempted_at, completed_at)
			 VALUES (?, ?, ?, 'done', ?, ?, ?)`,
		);
		ins.run("before-same-account", "acc-1", "hash-a", 1_000, 1_000, 1_100);
		ins.run("before-same-login", "acc-2", "hash-a", 2_000, 2_000, 2_100);
		ins.run("before-other-login", "acc-3", "hash-b", 3_000, 3_000, 3_100);
		ins.run("after-poll", "acc-1", "hash-a", 9_000, 9_000, 9_100);

		expect(
			await repo.markCapacitySeen({
				accountId: "acc-1",
				chatgptAccountHash: "hash-a",
				observedAt: 5_000,
			}),
		).toBe(2);
		expect(
			await repo.markCapacitySeen({
				accountId: "acc-1",
				chatgptAccountHash: "hash-a",
				observedAt: 6_000,
			}),
		).toBe(0);
		expect(
			db
				.query(
					`SELECT request_id, capacity_seen_at FROM codex_reset_redemptions ORDER BY request_id`,
				)
				.all(),
		).toEqual([
			{ request_id: "after-poll", capacity_seen_at: null },
			{ request_id: "before-other-login", capacity_seen_at: null },
			{ request_id: "before-same-account", capacity_seen_at: 5_000 },
			{ request_id: "before-same-login", capacity_seen_at: 5_000 },
		]);
	});

	it("never marks an open request, so room seen before its answer does not count", async () => {
		await repo.insertPending(automatic("auto-1", "acc-1", "hash-a", 1_000));
		expect(
			await repo.markCapacitySeen({
				accountId: "acc-1",
				chatgptAccountHash: "hash-a",
				observedAt: 5_000,
			}),
		).toBe(0);
		await close("auto-1");
		expect((await repo.findByRequestId("auto-1"))?.capacitySeenAt).toBeNull();
		expect(
			(await repo.insertPending(automatic("auto-2", "acc-1", "hash-a", 20_000)))
				.result,
		).toBe("guarded");
	});

	it("clears a room mark when a request is sent again", async () => {
		db.run(
			`INSERT INTO codex_reset_redemptions (request_id, account_id, chatgpt_account_hash, state, requested_at, attempted_at, capacity_seen_at)
			 VALUES ('marked-open', 'acc-1', 'hash-a', 'unknown', 1_000, 1_000, 2_000)`,
		);
		expect(
			await repo.claimResend("marked-open", {
				expectedState: "unknown",
				expectedAttemptedAt: 1_000,
				at: 3_000,
			}),
		).toBe(1);
		expect(await repo.findByRequestId("marked-open")).toMatchObject({
			state: "pending",
			attemptedAt: 3_000,
			attempts: 2,
			capacitySeenAt: null,
		});
	});

	it("holds an automatic request whose full reading predates the login's last room mark or attempt", async () => {
		// A person's redemption at 10_000, then a poll fetched at 30_000 shows room.
		await repo.insertPending(pending("manual-1"));
		await close("manual-1");
		await repo.markCapacitySeen({
			accountId: "acc-1",
			chatgptAccountHash: "hash-a",
			observedAt: 30_000,
		});

		// A full reading fetched before that room reading resumes late.
		expect(
			(
				await repo.insertPending({
					...automatic("auto-1", "acc-1", "hash-a", 40_000),
					observedAt: 25_000,
				})
			).result,
		).toBe("guarded");
		// Nor may one fetched before the redemption itself, on another account.
		expect(
			(
				await repo.insertPending({
					...automatic("auto-2", "acc-2", "hash-a", 40_000),
					observedAt: 9_000,
				})
			).result,
		).toBe("guarded");
		// A full reading fetched after the room reading is current.
		expect(
			(
				await repo.insertPending({
					...automatic("auto-3", "acc-1", "hash-a", 40_000),
					observedAt: 35_000,
				})
			).result,
		).toBe("created");
	});

	it("refuses an automatic insert that names no full reading", async () => {
		await expect(
			repo.insertPending({
				...automatic("auto-1"),
				observedAt: undefined,
			}),
		).rejects.toThrow();
		expect(await repo.findByRequestId("auto-1")).toBeNull();
	});

	it("lets only a room reading from the request's own ChatGPT login mark it", async () => {
		// acc-1 redeemed on login hash-a, then signed in to hash-b.
		await repo.insertPending(automatic("auto-1", "acc-1", "hash-a", 1_000));
		await close("auto-1");
		expect(
			await repo.markCapacitySeen({
				accountId: "acc-1",
				chatgptAccountHash: "hash-b",
				observedAt: 5_000,
			}),
		).toBe(0);
		expect(
			await repo.markCapacitySeen({
				accountId: "acc-1",
				chatgptAccountHash: null,
				observedAt: 5_000,
			}),
		).toBe(0);
		expect((await repo.findByRequestId("auto-1"))?.capacitySeenAt).toBeNull();
		// acc-2, still on hash-a, stays held.
		expect(
			(await repo.insertPending(automatic("auto-2", "acc-2", "hash-a", 6_000)))
				.result,
		).toBe("guarded");

		// A request made with no known login is marked through its router account.
		await repo.insertPending(automatic("auto-n", "acc-3", null, 1_000));
		await close("auto-n");
		expect(
			await repo.markCapacitySeen({
				accountId: "acc-3",
				chatgptAccountHash: "hash-z",
				observedAt: 5_000,
			}),
		).toBe(1);
	});

	it("holds a router account by the login it is signed in to now, and by all its requests while that is unknown", async () => {
		// acc-1 redeemed on login hash-a, then signed in to hash-b; nothing
		// polls hash-a any more, so its request is never marked.
		await repo.insertPending(automatic("auto-1", "acc-1", "hash-a", 1_000));
		await close("auto-1");

		// A token that names no login could still be hash-a's: held.
		expect(
			(await repo.insertPending(automatic("auto-2", "acc-1", null, 20_000)))
				.result,
		).toBe("guarded");
		// Another account on hash-a: held.
		expect(
			(await repo.insertPending(automatic("auto-3", "acc-2", "hash-a", 20_000)))
				.result,
		).toBe("guarded");
		// acc-1 on hash-b: hash-a's request says nothing about hash-b's window.
		expect(
			(await repo.insertPending(automatic("auto-4", "acc-1", "hash-b", 20_000)))
				.result,
		).toBe("created");
	});

	it("resends on the account's new login despite an unmarked request on its old one", async () => {
		await repo.insertPending(automatic("old-login", "acc-1", "hash-a", 1_000));
		await close("old-login");
		await repo.insertPending(automatic("auto-1", "acc-1", "hash-b", 2_000));
		await repo.recordOutcome("auto-1", {
			attemptedAt: 2_000,
			state: "unknown",
			code: null,
			windowsReset: null,
			httpStatus: null,
			at: 2_100,
		});
		expect(
			await repo.claimResend("auto-1", {
				expectedState: "unknown",
				expectedAttemptedAt: 2_000,
				at: 9_000,
				observedAt: 5_000,
			}),
		).toBe(1);
	});

	it("resends an automatic request only on a full reading newer than every attempt and room mark on its login", async () => {
		await repo.insertPending(automatic("auto-1", "acc-1", "hash-a", 1_000));
		await repo.recordOutcome("auto-1", {
			attemptedAt: 1_000,
			state: "unknown",
			code: null,
			windowsReset: null,
			httpStatus: null,
			at: 1_100,
		});
		const claim = (observedAt: number) =>
			repo.claimResend("auto-1", {
				expectedState: "unknown",
				expectedAttemptedAt: 1_000,
				at: 9_000,
				observedAt,
			});

		// Fetched before its own attempt.
		expect(await claim(900)).toBe(0);
		// A person's redemption on the same login after it, with no room since.
		await repo.insertPending({
			...pending("manual-1", "acc-2"),
			at: 2_000,
		});
		await close("manual-1");
		expect(await claim(3_000)).toBe(0);
		// Room shows at 4_000 (the open request itself is never marked).
		await repo.markCapacitySeen({
			accountId: "acc-2",
			chatgptAccountHash: "hash-a",
			observedAt: 4_000,
		});
		expect(await claim(3_500)).toBe(0);
		expect((await repo.findByRequestId("auto-1"))?.state).toBe("unknown");
		expect(await claim(5_000)).toBe(1);
		expect(await repo.findByRequestId("auto-1")).toMatchObject({
			state: "pending",
			attemptedAt: 9_000,
			attempts: 2,
		});
	});

	it("lists each account's latest automatic request and ignores manual ones", async () => {
		await repo.insertPending(automatic("auto-old", "acc-1", "hash-a", 1_000));
		await close("auto-old");
		await repo.markCapacitySeen({
			accountId: "acc-1",
			chatgptAccountHash: "hash-a",
			observedAt: 2_000,
		});
		await repo.insertPending(automatic("auto-new", "acc-1", "hash-a", 3_000));
		await repo.insertPending({ ...pending("manual-2", "acc-2"), at: 4_000 });
		await close("manual-2");

		const latest = await repo.listLatestAutomatic();
		expect(latest.map((row) => row.requestId)).toEqual(["auto-new"]);
		expect(latest[0]).toMatchObject({ accountId: "acc-1", origin: "auto" });
	});
});
