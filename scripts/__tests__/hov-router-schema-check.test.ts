import { Database } from "bun:sqlite";
import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
	judgeUpgrade,
	liveDatabasePath,
	loadMigrations,
} from "../hov-router-schema-check";

const repo = resolve(import.meta.dir, "../..");
const root = mkdtempSync(join(tmpdir(), "hov-schema-check-test-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const live = () => {
	const db = new Database(":memory:");
	db.run("CREATE TABLE accounts (id TEXT PRIMARY KEY, name TEXT NOT NULL)");
	db.run("CREATE TABLE requests (id TEXT, account TEXT, at INTEGER)");
	db.run("CREATE INDEX idx_requests_at ON requests(at)");
	db.run("CREATE TABLE keys (id TEXT, account TEXT REFERENCES accounts(id))");
	return db;
};
/** What every start already runs, beside what this upgrade adds. */
const judge = (...upgrade: string[]) => {
	const usual = [
		"UPDATE accounts SET name = 'x' WHERE name = ''",
		"SELECT id, name FROM accounts",
	];
	return judgeUpgrade(live(), build(usual), build([...usual, ...upgrade]));
};
/** A build that runs these statements; `unreached` ones wait for a row. */
const build = (statements: string[], unreached: string[] = []) => ({
	run: (db: Database) => {
		for (const sql of statements) db.run(sql);
	},
	source: [...statements, ...unreached]
		.map((sql) => `db.run(\`${sql}\`);`)
		.join("\n"),
});

test("an upgrade that only adds keeps the running build", () => {
	expect(judge()).toEqual({
		compatible: true,
		reason: "the upgrade changes no table",
	});
	expect(
		judge(
			"ALTER TABLE accounts ADD COLUMN renewal INTEGER",
			"ALTER TABLE accounts ADD COLUMN plan TEXT NOT NULL DEFAULT ''",
			"CREATE TABLE bindings (session TEXT PRIMARY KEY, at INTEGER)",
			"CREATE INDEX idx_bindings_at ON bindings(at)",
			"INSERT INTO bindings SELECT id, at FROM requests",
			"SELECT count(*) FROM bindings",
			"CREATE TABLE notes (id TEXT, account TEXT REFERENCES accounts(id) ON DELETE CASCADE, binding TEXT REFERENCES bindings(session))",
			"ALTER TABLE keys ADD COLUMN owner TEXT REFERENCES accounts(id) ON DELETE SET NULL",
		),
	).toEqual({
		compatible: true,
		reason:
			"the upgrade only adds column accounts.renewal, column accounts.plan, column keys.owner, table bindings, table notes",
	});
});

test("any other upgrade needs a full restart", () => {
	for (const [reason, ...upgrade] of [
		["removes table requests", "DROP TABLE requests"],
		["removes index idx_requests_at", "DROP INDEX idx_requests_at"],
		["changes table requests", "ALTER TABLE requests DROP COLUMN account"],
		[
			"changes table requests",
			"ALTER TABLE requests RENAME COLUMN account TO owner",
		],
		[
			"adds index idx_requests_account to existing table requests",
			"CREATE UNIQUE INDEX idx_requests_account ON requests(account)",
		],
		[
			"adds trigger t to existing table requests",
			"CREATE TRIGGER t AFTER INSERT ON requests BEGIN DELETE FROM accounts; END",
		],
		// The same columns, but every row is copied into a new table.
		[
			"rebuilds table accounts",
			"CREATE TABLE accounts_new (id TEXT PRIMARY KEY, name TEXT NOT NULL)",
			"INSERT INTO accounts_new SELECT id, name FROM accounts",
			"DROP TABLE accounts",
			"ALTER TABLE accounts_new RENAME TO accounts",
		],
		[
			'runs "UPDATE requests SET at = 0"',
			"ALTER TABLE requests ADD COLUMN cost REAL",
			"UPDATE requests SET at = 0",
		],
		['runs "DELETE FROM requests"', "DELETE FROM requests"],
		// "main" names the database, not the table.
		[
			'runs "UPDATE main.requests SET at = 0"',
			"UPDATE main.requests SET at = 0",
		],
		[
			'runs "UPDATE "main"."requests" SET at = 0"',
			'UPDATE "main"."requests" SET at = 0',
		],
		['runs "UPDATE Requests SET at = 0"', "UPDATE Requests SET at = 0"],
		// The empty copy cannot show what a loop over these rows would do.
		[
			'runs "SELECT id FROM accounts WHERE name IS NULL"',
			"SELECT id FROM accounts WHERE name IS NULL",
		],
		[
			'runs "WITH old AS (SELECT id FROM accounts) SELECT * FROM old"',
			"WITH old AS (SELECT id FROM accounts) SELECT * FROM old",
		],
		// Every start already reads this once; the second read is the new one.
		[
			'runs "SELECT id, name FROM accounts"',
			"SELECT id, name FROM accounts",
		],
		// The old build could no longer delete an account with a note.
		[
			"lets table notes block deletes from Accounts",
			"CREATE TABLE notes (id TEXT, account TEXT REFERENCES Accounts(id))",
		],
		[
			"lets table requests block deletes from accounts",
			"ALTER TABLE requests ADD COLUMN owner TEXT REFERENCES accounts(id) ON DELETE RESTRICT",
		],
		['runs "VACUUM"', "VACUUM"],
	] as [string, ...string[]][]) {
		const verdict = judge(...upgrade);
		expect({ reason, compatible: verdict.compatible }).toEqual({
			reason,
			compatible: false,
		});
		expect(verdict.reason).toContain(reason);
	}
});

test("a new write counts even where an empty copy never reaches it", () => {
	const loop = ["SELECT id, name FROM accounts"];
	const old = build(loop, ["UPDATE accounts SET name = ? WHERE id = ?"]);
	const judged = (...unreached: string[]) =>
		judgeUpgrade(live(), old, build(loop, unreached));
	expect(judged("UPDATE accounts SET name = ? WHERE id = ?").compatible).toBe(
		true,
	);
	expect(judged("INSERT INTO bindings VALUES (?)").compatible).toBe(true);
	expect(judged("UPDATE accounts SET name = NULL\n\t\tWHERE id = ?")).toEqual({
		compatible: false,
		reason: 'the upgrade may run "UPDATE accounts SET name = NULL WHERE id = ?"',
	});
	const rename = "UPDATE accounts SET name = ? WHERE id = ?";
	for (const unreached of [
		["DELETE FROM requests WHERE id = ?"],
		["update accounts set name = NULL where id = ?"],
		["WITH old AS (SELECT 1) DELETE FROM accounts"],
		// Named only when it runs, so it could be any table.
		["UPDATE ${table} SET at = 0"],
		// A second loop around a statement the first already has.
		[rename, rename],
	])
		expect(judged(...unreached).compatible).toBe(false);
});

test("a write is compared whole, whatever its quotes and variable names", () => {
	const judged = (before: string, after: string) =>
		judgeUpgrade(live(), build([], [before]), build([], [after])).compatible;
	const paused = "UPDATE accounts SET name = 'manual'";
	expect(judged(paused, paused)).toBe(true);
	expect(judged(paused, `${paused}, plan = NULL`)).toBe(false);
	const listed = "DELETE FROM accounts WHERE id IN (${marks})";
	expect(judged(listed, "DELETE FROM accounts WHERE id IN (${others})")).toBe(
		true,
	);
	expect(judged(listed, `${listed} OR name = ''`)).toBe(false);
	expect(
		judged(
			"UPDATE accounts SET ${columns.map((c) => `${c} = 1`).join()}",
			"UPDATE accounts SET ${columns.map((c) => `${c} = 2`).join()}",
		),
	).toBe(false);
	// Prose about a write is not one.
	expect(judged(paused, "could not run UPDATE accounts: ${error}")).toBe(true);
	expect(judged(paused, "Delete failed: ${error}")).toBe(true);
	expect(judged(paused, "Update ${account.id} failed")).toBe(true);
});

test("this build's own migrations add nothing to a database they made", async () => {
	const own = await loadMigrations(repo);
	const db = new Database(":memory:");
	own.run(db, "");
	expect(judgeUpgrade(db, own, own)).toEqual({
		compatible: true,
		reason: "the upgrade changes no table",
	});
});

test("the live database is the one the backend has open, or none", () => {
	const proc = join(root, "proc");
	mkdirSync(join(proc, "7/fd"), { recursive: true });
	expect(() => liveDatabasePath("7", proc)).toThrow("0 database files");
	symlinkSync("/data/hov-router.db", join(proc, "7/fd/3"));
	symlinkSync("/data/hov-router.db", join(proc, "7/fd/4"));
	symlinkSync("/data/hov-router.db-wal", join(proc, "7/fd/5"));
	expect(liveDatabasePath("7", proc)).toBe("/data/hov-router.db");
	symlinkSync("/data/other.db", join(proc, "7/fd/6"));
	expect(() => liveDatabasePath("7", proc)).toThrow("2 database files");
});

test("the command judges a source with no node_modules, and says when it cannot", async () => {
	const git = (...args: string[]) => {
		const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
		if (result.status !== 0) throw new Error(result.stderr);
		return result.stdout.trim();
	};
	const write = (path: string, text: string) => {
		mkdirSync(join(root, path, ".."), { recursive: true });
		writeFileSync(join(root, path), text);
	};
	const migrations = (extra: string) =>
		`import { word } from "@hov-router/words/sub";\nexport function runMigrations(db) {\n\tdb.run(\`CREATE TABLE IF NOT EXISTS \${word} (id TEXT)\`);\n${extra}}\n`;
	write(
		"packages/words/package.json",
		'{"name":"@hov-router/words","exports":{"./sub":"./sub.ts"}}',
	);
	write("packages/words/sub.ts", 'export const word = "accounts";\n');
	write("packages/database/src/migrations.ts", migrations(""));
	git("init", "-q");
	git("config", "user.name", "Fixture");
	git("config", "user.email", "fixture@example.invalid");
	git("add", "packages");
	git("commit", "-q", "-m", "chore: live");
	const sha = git("rev-parse", "HEAD");
	const path = join(root, "live.db");
	const db = new Database(path, { create: true });
	db.run("CREATE TABLE accounts (id TEXT)");
	db.run("INSERT INTO accounts VALUES ('kept')");
	const check = (live = sha) => {
		const result = spawnSync(
			process.execPath,
			[
				join(repo, "scripts/hov-router-schema-check.ts"),
				root,
				live,
				String(process.pid),
			],
			{ encoding: "utf8" },
		);
		return [result.status, result.stdout.trim()];
	};
	try {
		expect(check()).toEqual([0, "the upgrade changes no table"]);
		write(
			"packages/database/src/migrations.ts",
			migrations('\tdb.run("ALTER TABLE accounts ADD COLUMN plan TEXT");\n'),
		);
		expect(check()).toEqual([
			0,
			"the upgrade only adds column accounts.plan",
		]);
		write(
			"packages/database/src/migrations.ts",
			migrations('\tdb.run("DROP TABLE accounts");\n'),
		);
		expect(check()[0]).toBe(1);
		// The live database was only read.
		expect(db.query("SELECT * FROM accounts").all()).toEqual([{ id: "kept" }]);
		expect(check("0".repeat(40))).toEqual([
			2,
			`could not test the upgrade: the running build's source ${"0".repeat(40)} is not available`,
		]);
		write("packages/database/src/migrations.ts", "export const nothing = 1;\n");
		expect(check()[0]).toBe(2);
	} finally {
		db.close();
	}
}, 30000);
