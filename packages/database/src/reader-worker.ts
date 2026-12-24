import { Database, type Statement } from "bun:sqlite";
import {
	assertExpectedChanges,
	BatchExpectedChangesError,
	type BatchStatement,
} from "./adapters/batch-statement";
import { keepWalFilesOnClose } from "./persistent-wal";

type WorkerPragma = { sql: string; bestEffort?: boolean };
type GroupRunItem = {
	id: number;
	sql: string;
	params: unknown[];
	needChanges: boolean;
};
type GroupRunItemResult =
	| { id: number; ok: true; value: number }
	| { id: number; ok: false; error: ReturnType<typeof errorDetail> };
type ReaderRequest =
	| {
			kind: "open";
			dbPath: string;
			busyTimeoutMs: number;
			access?: "read" | "write";
			pragmas?: WorkerPragma[];
			busyRetryMs?: number;
	  }
	| {
			kind: "read";
			id: number;
			mode: "all" | "get";
			sql: string;
			params: unknown[];
	  }
	| {
			kind: "write";
			id: number;
			mode: "run" | "get" | "batch";
			sql: string;
			params: unknown[];
			statements?: BatchStatement[];
			needChanges?: boolean;
	  }
	| {
			kind: "write-group";
			items: GroupRunItem[];
	  }
	| { kind: "retire" };

const MAX_CACHED_STATEMENTS = 256;
const MAX_CACHED_SQL_LENGTH = 4096;

let db: Database | undefined;
let changesQuery: Statement<{ changes: number }, []> | undefined;
const statementCache = new Map<string, Statement>();
let busyRetryMs = 0;

function clearStatementCache(): void {
	for (const stmt of statementCache.values()) {
		try {
			stmt.finalize();
		} catch {}
	}
	statementCache.clear();
	try {
		changesQuery?.finalize();
	} catch {}
	changesQuery = undefined;
}

function runWithStatement<T>(
	handle: Database,
	sql: string,
	fn: (stmt: Statement) => T,
): T {
	if (sql.length > MAX_CACHED_SQL_LENGTH) {
		const stmt = handle.prepare(sql);
		try {
			return fn(stmt);
		} finally {
			stmt.finalize();
		}
	}
	let stmt = statementCache.get(sql);
	if (stmt) {
		// LRU touch: move to most-recently-used position.
		statementCache.delete(sql);
		statementCache.set(sql, stmt);
	} else {
		stmt = handle.prepare(sql);
		if (statementCache.size >= MAX_CACHED_STATEMENTS) {
			const oldestKey = statementCache.keys().next().value;
			if (oldestKey !== undefined) {
				const oldest = statementCache.get(oldestKey);
				statementCache.delete(oldestKey);
				try {
					oldest?.finalize();
				} catch {}
			}
		}
		statementCache.set(sql, stmt);
	}
	return fn(stmt);
}

function errorDetail(error: unknown) {
	const err = error as Error & { code?: string; errno?: number };
	return {
		message: err.message ?? String(error),
		name: err.name ?? "Error",
		...(err.code === undefined ? {} : { code: err.code }),
		...(err.errno === undefined ? {} : { errno: err.errno }),
		...(error instanceof BatchExpectedChangesError
			? {
					batch: {
						statementIndex: error.statementIndex,
						expectedChanges: error.expectedChanges,
						actualChanges: error.actualChanges,
					},
				}
			: {}),
	};
}

// The main thread's adapter retries SQLITE_BUSY with a 500 ms timer for up to
// ten minutes. Blocking is this thread's job, so the same loop sleeps in place;
// later writes wait behind it, which keeps them in submission order.
function withBusyRetry<T>(fn: () => T): T {
	const deadline = Date.now() + busyRetryMs;
	while (true) {
		try {
			return fn();
		} catch (error) {
			if (
				(error as { code?: string }).code === "SQLITE_BUSY" &&
				Date.now() < deadline
			) {
				Bun.sleepSync(500);
				continue;
			}
			throw error;
		}
	}
}

function changes(handle: Database): number {
	changesQuery ??= handle.prepare<{ changes: number }, []>(
		"SELECT changes() AS changes",
	);
	return changesQuery.get()?.changes ?? 0;
}

function write(
	handle: Database,
	message: Extract<ReaderRequest, { kind: "write" }>,
): unknown {
	const params = message.params as never[];
	if (message.mode === "get")
		return withBusyRetry(() =>
			runWithStatement(
				handle,
				message.sql,
				(stmt) => stmt.get(...params) ?? null,
			),
		);
	if (message.mode === "run") {
		const needChanges = message.needChanges !== false;
		return withBusyRetry(() =>
			runWithStatement(handle, message.sql, (stmt) => {
				// Count only the outer statement, as the main-thread path does:
				// `db.run().changes` would include rows written by AFTER triggers.
				stmt.run(...params);
				return needChanges ? changes(handle) : 0;
			}),
		);
	}
	const statements = message.statements ?? [];
	return withBusyRetry(() =>
		handle.transaction(() =>
			statements.map((statement, index) =>
				runWithStatement(handle, statement.sql, (stmt) => {
					stmt.run(...((statement.params ?? []) as never[]));
					const actualChanges = changes(handle);
					assertExpectedChanges(statement, actualChanges, index);
					return actualChanges;
				}),
			),
		)(),
	);
}

/**
 * Optimistically execute a burst of queued DML statements in one SQLite
 * transaction so they share a single fsync under `PRAGMA synchronous = FULL`.
 * If any statement fails (e.g. a constraint violation), the whole transaction
 * rolls back and each item replays individually in submission order so every
 * valid write commits and each failing write receives its exact error.
 */
function writeGroup(
	handle: Database,
	items: GroupRunItem[],
): GroupRunItemResult[] {
	if (items.length === 0) return [];
	const results: GroupRunItemResult[] = [];
	try {
		withBusyRetry(() => {
			results.length = 0;
			handle.exec("BEGIN IMMEDIATE");
			try {
				for (const item of items) {
					const value = runWithStatement(handle, item.sql, (stmt) => {
						stmt.run(...(item.params as never[]));
						return item.needChanges ? changes(handle) : 0;
					});
					results.push({ id: item.id, ok: true, value });
				}
				handle.exec("COMMIT");
			} catch (innerError) {
				if (handle.inTransaction) {
					try {
						handle.exec("ROLLBACK");
					} catch {}
				}
				throw innerError;
			}
		});
		return results;
	} catch (groupError) {
		if ((groupError as { code?: string }).code === "SQLITE_BUSY") {
			const detail = errorDetail(groupError);
			return items.map((item) => ({ id: item.id, ok: false, error: detail }));
		}
		const fallback: GroupRunItemResult[] = [];
		for (const item of items) {
			try {
				const value = withBusyRetry(() =>
					runWithStatement(handle, item.sql, (stmt) => {
						stmt.run(...(item.params as never[]));
						return item.needChanges ? changes(handle) : 0;
					}),
				);
				fallback.push({ id: item.id, ok: true, value });
			} catch (error) {
				fallback.push({
					id: item.id,
					ok: false,
					error: errorDetail(error),
				});
			}
		}
		return fallback;
	}
}

function open(message: Extract<ReaderRequest, { kind: "open" }>): string[] {
	const warnings: string[] = [];
	if (message.access === "write") {
		busyRetryMs = Math.max(0, Math.trunc(message.busyRetryMs ?? 0));
		db = new Database(message.dbPath, { readwrite: true, create: false });
		for (const pragma of message.pragmas ?? []) {
			try {
				db.exec(pragma.sql);
			} catch (error) {
				if (!pragma.bestEffort) throw error;
				warnings.push(
					`${pragma.sql}: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}
		// As on the main connection: the last close decides whether the WAL
		// files stay, and this one may be it.
		keepWalFilesOnClose(db);
		return warnings;
	}
	db = new Database(message.dbPath, { readonly: true });
	db.exec(
		`PRAGMA busy_timeout = ${Math.max(0, Math.trunc(message.busyTimeoutMs))}`,
	);
	db.exec("PRAGMA cache_size = -16384");
	// As in vacuum-worker, avoid mapping a multi-GiB file into this worker.
	db.exec("PRAGMA mmap_size = 0");
	db.exec("PRAGMA temp_store = FILE");
	return warnings;
}

// SQLite statements run synchronously: messages execute in arrival order.
self.onmessage = (event: MessageEvent<ReaderRequest>) => {
	const message = event.data;
	if (message.kind === "open") {
		try {
			const warnings = open(message);
			self.postMessage(
				warnings.length > 0
					? { kind: "ready", groupRun: true, warnings }
					: { kind: "ready", groupRun: true },
			);
		} catch (error) {
			clearStatementCache();
			db?.close();
			db = undefined;
			self.postMessage({
				kind: "open-failed",
				error: error instanceof Error ? error.message : String(error),
			});
		}
		return;
	}
	if (message.kind === "retire") {
		clearStatementCache();
		db?.close();
		db = undefined;
		self.postMessage({ kind: "retired" });
		self.close();
		return;
	}
	const start = performance.now();
	if (message.kind === "write-group") {
		try {
			if (!db) throw new Error("off-thread writer database is not open");
			const results = writeGroup(db, message.items);
			self.postMessage({
				kind: "group-result",
				results,
				ms: performance.now() - start,
			});
		} catch (error) {
			const detail = errorDetail(error);
			self.postMessage({
				kind: "group-result",
				results: message.items.map((item) => ({
					id: item.id,
					ok: false,
					error: detail,
				})),
				ms: performance.now() - start,
			});
		}
		return;
	}
	if (message.kind === "write") {
		try {
			if (!db) throw new Error("off-thread writer database is not open");
			const value = write(db, message);
			self.postMessage({
				kind: "result",
				id: message.id,
				ok: true,
				value,
				ms: performance.now() - start,
			});
		} catch (error) {
			self.postMessage({
				kind: "result",
				id: message.id,
				ok: false,
				error: errorDetail(error),
				ms: performance.now() - start,
			});
		}
		return;
	}
	try {
		if (!db) throw new Error("off-thread reader database is not open");
		const params = message.params as never[];
		const result = runWithStatement(db, message.sql, (statement) =>
			message.mode === "all"
				? { rows: statement.all(...params) }
				: { row: statement.get(...params) ?? null },
		);
		self.postMessage({
			kind: "result",
			id: message.id,
			ok: true,
			...result,
			ms: performance.now() - start,
		});
	} catch (error) {
		const err = error as Error & { code?: string };
		self.postMessage({
			kind: "result",
			id: message.id,
			ok: false,
			error: {
				message: err.message ?? String(error),
				name: err.name ?? "Error",
				...(err.code === undefined ? {} : { code: err.code }),
			},
			ms: performance.now() - start,
		});
	}
};
