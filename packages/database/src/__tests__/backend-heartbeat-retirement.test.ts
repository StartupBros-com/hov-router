import { expect, spyOn, test } from "bun:test";
import { DatabaseOperations } from "../database-operations";

test("retirement clears only its heartbeat and is idempotent", async () => {
	const db = new DatabaseOperations(":memory:");
	try {
		await db.initializeAsync();
		const adapter = db.getAdapter();
		await adapter.run(
			"INSERT INTO instance_heartbeats SELECT 'peer', hostname, pid, started_at, last_heartbeat, node_version, db_dialect FROM instance_heartbeats LIMIT 1",
		);
		expect(
			(await adapter.queryMain("SELECT * FROM instance_heartbeats")).length,
		).toBe(2);
		await db.retireInstanceHeartbeat();
		await db.retireInstanceHeartbeat();
		expect(
			(
				await adapter.queryMain<{ instance_id: string }>(
					"SELECT instance_id FROM instance_heartbeats",
				)
			).map((r) => r.instance_id),
		).toEqual(["peer"]);
	} finally {
		await db.close();
	}
});

for (const kind of ["reject", "hang"] as const) {
	test(`retirement bounds and logs a ${kind}ing heartbeat stop`, async () => {
		const db = new DatabaseOperations(":memory:");
		const warn = spyOn(console, "warn");
		// Fault injection at the owned stop boundary; never a provider request.
		(db as unknown as { heartbeatStop: () => Promise<void> }).heartbeatStop =
			() =>
				kind === "reject"
					? Promise.reject(new Error("planted stop failure"))
					: new Promise(() => {});
		const start = Date.now();
		try {
			await db.retireInstanceHeartbeat();
			expect(Date.now() - start).toBeLessThan(1500);
			expect(warn).toHaveBeenCalledTimes(1);
		} finally {
			warn.mockRestore();
			await db.close();
		}
	});
}

test("heartbeat deletion never blocks listener handoff on a SQLite writer lock", async () => {
	const { Database } = await import("bun:sqlite");
	const { mkdtempSync, rmSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const dir = mkdtempSync(join(tmpdir(), "heartbeat-lock-"));
	const file = join(dir, "test.db");
	const db = new DatabaseOperations(file, { busyTimeoutMs: 1800 });
	await db.initializeAsync();
	const writer = new Database(file);
	writer.run("BEGIN IMMEDIATE");
	try {
		const start = Date.now();
		await db.retireInstanceHeartbeat();
		expect(Date.now() - start).toBeLessThan(1500);
		expect(
			db.getAdapter().getSQLiteDb().query("PRAGMA busy_timeout").get(),
		).toEqual({ timeout: 1800 });
	} finally {
		writer.run("ROLLBACK");
		writer.close();
		await db.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("initializeAsync is idempotent across concurrent and repeat calls and leaks zero heartbeat timers", async () => {
	const db = new DatabaseOperations(":memory:");
	const createdTimers = new Set<ReturnType<typeof setInterval>>();
	const clearedTimers = new Set<ReturnType<typeof setInterval>>();
	const realSetInterval = globalThis.setInterval;
	const realClearInterval = globalThis.clearInterval;
	const setSpy = spyOn(globalThis, "setInterval").mockImplementation(((
		fn: (...args: unknown[]) => void,
		ms?: number,
		...args: unknown[]
	) => {
		const handle = realSetInterval(fn, ms, ...args);
		createdTimers.add(handle);
		return handle;
	}) as typeof setInterval);
	const clearSpy = spyOn(globalThis, "clearInterval").mockImplementation(((
		handle?: ReturnType<typeof setInterval>,
	) => {
		if (handle !== undefined) clearedTimers.add(handle);
		return realClearInterval(handle);
	}) as typeof clearInterval);

	try {
		await Promise.all([db.initializeAsync(), db.initializeAsync()]);
		await db.initializeAsync();
		expect(createdTimers.size).toBe(1);

		await db.retireInstanceHeartbeat();
		expect(clearedTimers.size).toBe(1);
		for (const handle of createdTimers) {
			expect(clearedTimers.has(handle)).toBe(true);
		}

		// Calling initializeAsync again after retirement must not resurrect a timer
		await db.initializeAsync();
		expect(createdTimers.size).toBe(1);
		expect(
			(await db.getAdapter().queryMain("SELECT * FROM instance_heartbeats"))
				.length,
		).toBe(0);
	} finally {
		setSpy.mockRestore();
		clearSpy.mockRestore();
		await db.close();
	}
});

test("initializeAsync clears memoized promise on failure so a subsequent retry succeeds", async () => {
	const previousMode = process.env.HOV_ROUTER_MULTI_INSTANCE;
	process.env.HOV_ROUTER_MULTI_INSTANCE = "refuse";
	const db = new DatabaseOperations(":memory:");
	try {
		const adapter = db.getAdapter();
		const now = Date.now();
		await adapter.run(
			"INSERT INTO instance_heartbeats (instance_id, hostname, pid, started_at, last_heartbeat, node_version, db_dialect) VALUES (?, ?, ?, ?, ?, ?, ?)",
			["other-peer", "host", 99999, now, now, "22.0.0", "sqlite"],
		);

		await expect(db.initializeAsync()).rejects.toThrow("startup refused");

		await adapter.run("DELETE FROM instance_heartbeats WHERE instance_id = ?", [
			"other-peer",
		]);
		await expect(db.initializeAsync()).resolves.toBeUndefined();
		expect(
			(await adapter.queryMain("SELECT * FROM instance_heartbeats")).length,
		).toBe(1);
	} finally {
		if (previousMode === undefined)
			delete process.env.HOV_ROUTER_MULTI_INSTANCE;
		else process.env.HOV_ROUTER_MULTI_INSTANCE = previousMode;
		await db.close();
	}
});
