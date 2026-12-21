import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureSchema, runMigrations } from "./migrations";

describe("incidents schema migration (#1202)", () => {
	it("creates the incidents table and enforces one active row per fingerprint", () => {
		const db = new Database(":memory:");
		ensureSchema(db);

		const insert = db.prepare(`
			INSERT INTO incidents (
				id, fingerprint, rule_id, category, tier, severity, status,
				title, summary, first_seen_at, opened_at, last_seen_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`);

		insert.run(
			"inc-1",
			"account.auth_required:00000000-0000-4000-8000-000000000001",
			"account.auth_required",
			"account",
			"page",
			"warning",
			"open",
			"Account needs re-authentication",
			"OAuth refresh failed",
			1_000,
			1_000,
			1_000,
		);

		// A second active row with the same fingerprint is rejected by the partial unique index.
		expect(() =>
			insert.run(
				"inc-2",
				"account.auth_required:00000000-0000-4000-8000-000000000001",
				"account.auth_required",
				"account",
				"page",
				"critical",
				"open",
				"Duplicate",
				"Duplicate",
				2_000,
				2_000,
				2_000,
			),
		).toThrow();

		// Once resolved, a new episode with the same fingerprint is allowed.
		db.prepare(
			"UPDATE incidents SET status = 'resolved', resolved_at = ? WHERE id = ?",
		).run(3_000, "inc-1");

		insert.run(
			"inc-2",
			"account.auth_required:00000000-0000-4000-8000-000000000001",
			"account.auth_required",
			"account",
			"page",
			"warning",
			"open",
			"Account needs re-authentication",
			"Second outage",
			4_000,
			4_000,
			4_000,
		);

		const rows = db
			.prepare("SELECT id, status FROM incidents ORDER BY first_seen_at ASC")
			.all() as Array<{ id: string; status: string }>;
		expect(rows).toEqual([
			{ id: "inc-1", status: "resolved" },
			{ id: "inc-2", status: "open" },
		]);
		db.close();
	});

	it("drops legacy alerts and cache_health_state tables during runMigrations", () => {
		const db = new Database(":memory:");
		db.run("CREATE TABLE alerts (id TEXT PRIMARY KEY)");
		db.run("CREATE TABLE cache_health_state (scope_key TEXT PRIMARY KEY)");

		runMigrations(db);

		const tables = (
			db
				.prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
				.all() as Array<{ name: string }>
		).map((row) => row.name);
		expect(tables).toContain("incidents");
		expect(tables).not.toContain("alerts");
		expect(tables).not.toContain("cache_health_state");
		db.close();
	});

	describe("pre-migration backup", () => {
		let dir: string;
		beforeEach(() => {
			dir = mkdtempSync(join(tmpdir(), "alerts-migration-"));
		});
		afterEach(() => {
			rmSync(dir, { recursive: true, force: true });
		});

		function migrate(seed: (db: Database) => void) {
			const file = join(dir, "hov-router.db");
			const before = new Database(file, { create: true });
			// A full migration commits hundreds of times; syncing each one takes seconds.
			before.run("PRAGMA synchronous = OFF");
			runMigrations(before);
			before.run("CREATE TABLE alerts (id TEXT PRIMARY KEY)");
			before.run(
				"CREATE TABLE cache_health_state (scope_key TEXT PRIMARY KEY)",
			);
			seed(before);
			before.close();

			const db = new Database(file);
			db.run("PRAGMA synchronous = OFF");
			runMigrations(db, file);
			runMigrations(db, file);
			const alerts = db
				.prepare("SELECT 1 FROM sqlite_master WHERE name = 'alerts'")
				.get();
			db.close();
			expect(alerts).toBeNull();
			return readdirSync(dir).filter((name) =>
				name.startsWith("hov-router.db.backup."),
			);
		}

		it("keeps the alert history in one backup before dropping it", () => {
			const backups = migrate((db) =>
				db.run("INSERT INTO alerts (id) VALUES ('a'), ('b')"),
			);

			expect(backups).toHaveLength(1);
			const backup = new Database(join(dir, backups[0] as string), {
				readonly: true,
			});
			expect(backup.prepare("SELECT id FROM alerts ORDER BY id").all()).toEqual(
				[{ id: "a" }, { id: "b" }],
			);
			backup.close();
		});

		it("takes no backup when there is no alert history to lose", () => {
			const backups = migrate((db) =>
				db.run("INSERT INTO cache_health_state (scope_key) VALUES ('s')"),
			);

			expect(backups).toEqual([]);
		});
	});
});
