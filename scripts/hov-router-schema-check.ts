#!/usr/bin/env bun
/**
 * Can the running backend keep working while a new build upgrades its database?
 *
 *   bun scripts/hov-router-schema-check.ts <source root> <live sha> <backend pid>
 *
 * A backend-only deploy overlaps two builds on one database: the new one
 * upgrades it at startup while the old one finishes its streams, and a rollback
 * starts the old one again. Both are safe when the upgrade only adds tables and
 * columns. Any other change needs a full restart.
 *
 * Rather than trust a label, this runs the new build's own migrations on an
 * in-memory copy of the live database's layout, and the live build's beside
 * them to see which statements are new. It reads no rows and writes nothing. The
 * copy is empty, so what a migration does with the rows it finds is not run here.
 * A new read of an existing table therefore counts as a change too, and so does a
 * new write to one that the source spells out but the copy never reached.
 *
 * Exit 0: adds only. Exit 1: needs a full restart. Exit 2: could not tell. Each
 * prints one line saying why.
 */
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

type Entry = {
	type: string;
	name: string;
	tbl_name: string;
	rootpage: number;
	sql: string | null;
};
type Layout = Map<
	string,
	Entry & { columns: string[]; holds: Map<string, string> }
>;

const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;

/** The tables whose rows cannot be deleted while a row of `table` points at them. */
function heldTables(db: Database, table: string): Map<string, string> {
	const held = new Map<string, string>();
	for (const key of db
		.query<{ table: string; from: string; on_delete: string }, []>(
			`PRAGMA foreign_key_list(${quoted(table)})`,
		)
		.all())
		if (key.on_delete !== "CASCADE" && key.on_delete !== "SET NULL")
			held.set(`${key.from} ${key.table}`, key.table);
	return held;
}

export function readLayout(db: Database): Layout {
	const layout: Layout = new Map();
	const entries = db
		.query<Entry, []>(
			"SELECT type, name, tbl_name, rootpage, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite\\_%' ESCAPE '\\'",
		)
		.all();
	for (const entry of entries)
		layout.set(`${entry.type} ${entry.name}`, {
			...entry,
			columns:
				entry.type === "table"
					? db
							.query(`PRAGMA table_xinfo(${quoted(entry.name)})`)
							.all()
							.map((column) => JSON.stringify(column))
					: [],
			holds: entry.type === "table" ? heldTables(db, entry.name) : new Map(),
		});
	return layout;
}

/** SQLite ignores case in a table's name. */
function tableNames(layout: Layout): Set<string> {
	const names = new Set<string>();
	for (const { type, name } of layout.values())
		if (type === "table") names.add(name.toLowerCase());
	return names;
}

/** An empty database with the same tables, indexes, triggers and views. */
export function copyLayout(from: Database): Database {
	const copy = new Database(":memory:");
	const order = ["table", "index", "view", "trigger"];
	const entries = [...readLayout(from).values()].filter((entry) => entry.sql);
	entries.sort((a, b) => order.indexOf(a.type) - order.indexOf(b.type));
	for (const entry of entries) copy.run(entry.sql as string);
	return copy;
}

/** What the old build could trip over, and what was only added. */
export function compareLayouts(
	before: Layout,
	after: Layout,
): { breaking: string[]; added: string[] } {
	const breaking: string[] = [];
	const added: string[] = [];
	const tables = tableNames(before);
	for (const [key, old] of before) {
		const now = after.get(key);
		if (!now) {
			breaking.push(`removes ${key}`);
			continue;
		}
		// ALTER TABLE ADD COLUMN edits the stored statement in place. A table
		// that was rebuilt instead also moves to another root page.
		if (now.sql === old.sql && now.rootpage === old.rootpage) continue;
		const extra = now.columns.slice(old.columns.length);
		if (
			old.type === "table" &&
			now.rootpage === old.rootpage &&
			extra.length > 0 &&
			old.columns.every((column, index) => column === now.columns[index])
		)
			for (const column of extra)
				added.push(`column ${old.name}.${JSON.parse(column).name}`);
		else
			breaking.push(
				now.rootpage === old.rootpage ? `changes ${key}` : `rebuilds ${key}`,
			);
	}
	for (const [key, now] of after) {
		// The old build deletes rows without knowing what now points at them.
		for (const [link, held] of now.holds)
			if (tables.has(held.toLowerCase()) && !before.get(key)?.holds.has(link))
				breaking.push(`lets ${key} block deletes from ${held}`);
		if (before.has(key)) continue;
		if (now.type === "table") added.push(key);
		// On a table the old build writes, an index can refuse its rows or take
		// minutes to build, and a trigger can change them.
		else if (before.has(`table ${now.tbl_name}`))
			breaking.push(`adds ${key} to existing table ${now.tbl_name}`);
	}
	return { breaking, added };
}

const TOUCHES_ROWS =
	/\b(?:SELECT|UPDATE|INSERT|DELETE\s+FROM|REPLACE\s+INTO|DROP|VACUUM|REINDEX)\b/i;
const TABLE = /(?:["`[]?\w+["`\]]?\s*\.\s*)?["`[]?(\w+)/.source;
const WRITES = new RegExp(
	`\\b(?:UPDATE(?:\\s+OR\\s+\\w+)?|INTO|DELETE\\s+FROM)\\s+${TABLE}`,
	"i",
);
const READS = new RegExp(`\\b(?:FROM|JOIN)\\s+${TABLE}`, "gi");

// A write to a table named only when it runs.
const WRITES_SOMEWHERE =
	/\bUPDATE\s+\S*\$\{[^}]*\}\S*\s+SET\b|\b(?:INTO|DELETE\s+FROM)\s+\S*\$\{/i;
// A whole string literal that opens with a write, up to its own closing quote.
const WRITE_LITERAL =
	/(["'`])((?:\s|\\[nt])*(?:UPDATE|INSERT|REPLACE|DELETE|WITH)\b(?:\\[\s\S]|\$\{(?:[^{}]|\{[^{}]*\})*\}|(?!\1|\$\{)[^\\])*)\1/gi;
const oneLine = (sql: string) => sql.replace(/\s+/g, " ").trim();
const addOne = (counts: Map<string, number>, key: string) =>
	counts.set(key, (counts.get(key) ?? 0) + 1);

/** Counts the writes a build's source spells out, whether or not they run. */
function spelledWrites({ source }: Migrations): Map<string, number> {
	const spelled = new Map<string, number>();
	for (const [, , literal = ""] of source.matchAll(WRITE_LITERAL)) {
		const statement = oneLine(
			literal
				.replace(/\\[nt]/g, " ")
				.replace(/\\(["'`])/g, "$1")
				// Renaming a variable changes no statement.
				.replace(/\$\{\s*[\w$.]+\s*\}/g, "${}"),
		);
		if (WRITES.test(statement) || WRITES_SOMEWHERE.test(statement))
			addOne(spelled, statement);
	}
	return spelled;
}

/** Whether a statement could change, or decide from, rows in the live `tables`. */
function touchesLiveRows(statement: string, tables: Set<string>): boolean {
	const known = (table: string) => tables.has(table.toLowerCase());
	const written = WRITES.exec(statement)?.[1];
	if (written) return known(written);
	const read = [...statement.matchAll(READS)].map((match) => match[1] ?? "");
	return /^SELECT\b/i.test(statement) ? read.some(known) : true;
}

/** Counts the statements run on `db` that read or write rows. */
function recordRowWork(db: Database): Map<string, number> {
	const runs = new Map<string, number>();
	for (const method of ["run", "exec", "query", "prepare"] as const) {
		const original = db[method].bind(db) as (
			sql: string,
			...rest: unknown[]
		) => unknown;
		Object.assign(db, {
			[method]: (sql: string, ...rest: unknown[]) => {
				const statements = sql
					.replace(/\bCREATE\s+TRIGGER\b[\s\S]*?\bEND\b/gi, "")
					.split(";");
				for (const statement of statements)
					if (!/^\s*CREATE\b/i.test(statement) && TOUCHES_ROWS.test(statement))
						addOne(runs, oneLine(statement));
				return original(sql, ...rest);
			},
		});
	}
	return runs;
}

/** A build's migrations: what runs, and the source it comes from. */
export type Migrations = {
	run: (db: Database, path?: string) => void;
	source: string;
};

/** Upgrade two empty copies of `live`, with its own build and with the new one. */
export function judgeUpgrade(
	live: Database,
	running: Migrations,
	target: Migrations,
): { compatible: boolean; reason: string } {
	const control = copyLayout(live);
	const usual = recordRowWork(control);
	running.run(control, "");
	const upgraded = copyLayout(live);
	const before = readLayout(upgraded);
	const rowWork = recordRowWork(upgraded);
	target.run(upgraded, "");
	const ran = [...rowWork];
	const { breaking, added } = compareLayouts(before, readLayout(upgraded));
	const tables = tableNames(before);
	for (const [statement, times] of ran)
		if (times > (usual.get(statement) ?? 0) && touchesLiveRows(statement, tables))
			breaking.push(`runs "${statement.slice(0, 80)}"`);
	const known = spelledWrites(running);
	for (const [statement, times] of spelledWrites(target))
		if (
			// One the running build builds from parts, and runs, is not new.
			times > (known.get(statement) ?? (usual.has(statement) ? 1 : 0)) &&
			(WRITES_SOMEWHERE.test(statement) || touchesLiveRows(statement, tables))
		)
			breaking.push(`may run "${statement.slice(0, 80)}"`);
	if (breaking.length > 0)
		return { compatible: false, reason: `the upgrade ${breaking.join("; ")}` };
	return {
		compatible: true,
		reason:
			added.length > 0
				? `the upgrade only adds ${added.join(", ")}`
				: "the upgrade changes no table",
	};
}

/** The Router database the running backend has open. */
export function liveDatabasePath(pid: string, proc = "/proc"): string {
	const paths = new Set<string>();
	for (const fd of readdirSync(join(proc, pid, "fd"))) {
		try {
			const path = readlinkSync(join(proc, pid, "fd", fd));
			if (path.endsWith(".db")) paths.add(path);
		} catch {
			// Closed since the listing.
		}
	}
	if (paths.size !== 1)
		throw new Error(`backend ${pid} has ${paths.size} database files open`);
	return [...paths][0] as string;
}

/**
 * The source's own migrations. A snapshot has no node_modules, so its workspace
 * packages are resolved by their manifests and bundled in memory.
 */
export async function loadMigrations(root: string): Promise<Migrations> {
	const packages = new Map<
		string,
		{ directory: string; exports?: Record<string, string> }
	>();
	for (const name of readdirSync(join(root, "packages"))) {
		const directory = join(root, "packages", name);
		const manifest = join(directory, "package.json");
		if (!existsSync(manifest)) continue;
		const { name: id, exports } = JSON.parse(readFileSync(manifest, "utf8"));
		packages.set(id, { directory, exports });
	}
	const built = await Bun.build({
		entrypoints: [join(root, "packages/database/src/migrations.ts")],
		target: "bun",
		plugins: [
			{
				name: "workspace packages",
				setup(build) {
					build.onResolve({ filter: /^@hov-router\// }, ({ path }) => {
						const [scope, name, ...rest] = path.split("/");
						const found = packages.get(`${scope}/${name}`);
						const target = found?.exports?.[[".", ...rest].join("/")];
						if (!found || typeof target !== "string")
							throw new Error(`cannot resolve ${path}`);
						return { path: join(found.directory, target) };
					});
				},
			},
		],
	});
	const [bundle] = built.outputs;
	if (!built.success || !bundle) throw new Error(String(built.logs[0]));
	const source = await bundle.text();
	const url = URL.createObjectURL(
		new Blob([source], { type: "text/javascript" }),
	);
	const { runMigrations } = await import(url);
	if (typeof runMigrations !== "function")
		throw new Error("the source exports no runMigrations");
	return { run: runMigrations, source };
}

async function main(root: string, sha: string, pid: string): Promise<number> {
	const scratch = mkdtempSync(join(tmpdir(), "hov-schema-check-"));
	// Loading the logger opens its log file. Keep it out of the live one.
	process.env.HOV_ROUTER_LOG_DIR = join(scratch, "logs");
	process.env.LOG_LEVEL = "ERROR";
	try {
		const liveRoot = join(scratch, "live");
		mkdirSync(liveRoot);
		const archive = spawnSync("git", ["archive", sha, "packages"], {
			cwd: root,
			maxBuffer: 256 * 1024 * 1024,
		});
		const unpacked = spawnSync("tar", ["-x", "-C", liveRoot], {
			input: archive.stdout,
		});
		if (archive.status !== 0 || unpacked.status !== 0)
			throw new Error(`the running build's source ${sha} is not available`);
		const live = new Database(liveDatabasePath(pid), { readonly: true });
		const { compatible, reason } = judgeUpgrade(
			live,
			await loadMigrations(liveRoot),
			await loadMigrations(root),
		);
		live.close();
		console.log(reason);
		return compatible ? 0 : 1;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		console.log(`could not test the upgrade: ${message.split("\n")[0]}`);
		return 2;
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}

if (import.meta.main) {
	const [root, sha, pid] = process.argv.slice(2);
	if (!root || !/^[0-9a-f]{40}$/.test(sha ?? "") || !/^\d+$/.test(pid ?? "")) {
		console.error(
			"usage: hov-router-schema-check.ts <source root> <live sha> <backend pid>",
		);
		process.exit(2);
	}
	process.exit(await main(resolve(root), sha as string, pid as string));
}
