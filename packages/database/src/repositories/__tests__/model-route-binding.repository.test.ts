import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import "@hov-router/core";
import { BunSqlAdapter } from "../../adapters/bun-sql-adapter";
import { DatabaseOperations } from "../../database-operations";
import { runMigrations } from "../../migrations";
import { ModelRouteBindingRepository } from "../model-route-binding.repository";

describe("ModelRouteBindingRepository (#1135)", () => {
	let db: Database;
	let repo: ModelRouteBindingRepository;

	beforeEach(() => {
		db = new Database(":memory:");
		runMigrations(db);
		repo = new ModelRouteBindingRepository(new BunSqlAdapter(db));
	});

	afterEach(() => db.close());

	it("keeps one route per caller and session", async () => {
		await repo.save("key-1", "s", { routeProfileId: "sol", touchedAt: 1 });
		await repo.save("key-2", "s", { routeProfileId: "astra", touchedAt: 1 });
		await repo.save("key-1", "s", { routeProfileId: "terra", touchedAt: 2 });

		expect(await repo.read("key-1", "s")).toEqual({
			routeProfileId: "terra",
			touchedAt: 2,
		});
		expect((await repo.read("key-2", "s"))?.routeProfileId).toBe("astra");
		expect(await repo.read("key-1", "other")).toBeNull();
	});

	it("ignores a write older than the choice it would replace", async () => {
		await repo.save("key-1", "s", { routeProfileId: null, touchedAt: 5 });
		await repo.save("key-1", "s", { routeProfileId: "sol", touchedAt: 4 });
		expect(await repo.read("key-1", "s")).toEqual({
			routeProfileId: null,
			touchedAt: 5,
		});
	});

	it("deletes only sessions untouched since the cutoff", async () => {
		await repo.save("key-1", "old", { routeProfileId: "sol", touchedAt: 9 });
		await repo.save("key-1", "new", { routeProfileId: "sol", touchedAt: 10 });
		await repo.deleteUntouchedSince(10);
		expect(await repo.read("key-1", "old")).toBeNull();
		expect(await repo.read("key-1", "new")).not.toBeNull();
	});

	it("reads on the interactive off-thread reader", async () => {
		const lanes: string[] = [];
		const offThread = new ModelRouteBindingRepository({
			getOffThread: async (_sql: string, _params: unknown[], lane: string) => {
				lanes.push(lane);
				return null;
			},
		} as unknown as BunSqlAdapter);
		expect(await offThread.read("key-1", "s")).toBeNull();
		expect(lanes).toEqual(["interactive"]);
	});
});

describe("seeding model_route_bindings from request history", () => {
	it("fills the table when a server first opens an existing database, and never again", async () => {
		const dir = mkdtempSync(join(tmpdir(), "route-bindings-"));
		const path = join(dir, "router.db");
		const now = Date.now();
		const minutes = (n: number) => now - n * 60_000;
		// The way the server opens it: ensureSchema, then runMigrations.
		const open = async (use?: (db: Database) => void) => {
			await new DatabaseOperations(path).dispose();
			const db = new Database(path);
			try {
				use?.(db);
				return db
					.query(
						"SELECT session_id, route_profile_id, touched_at FROM model_route_bindings ORDER BY session_id",
					)
					.all();
			} finally {
				db.close();
			}
		};
		let id = 0;
		const request = (
			db: Database,
			sessionId: string | null,
			route: string | null,
			timestamp: number,
			extra: Record<string, unknown> = {},
		) => {
			const row = {
				id: `r${id++}`,
				timestamp,
				method: "POST",
				path: "/v1/messages",
				account_used: "acct",
				response_time_ms: 0,
				api_key_id: "key-1",
				client_session_id:
					sessionId &&
					JSON.stringify({ device_id: "d", session_id: sessionId }),
				route_profile_id: route,
				...extra,
			};
			const columns = Object.keys(row);
			db.prepare(
				`INSERT INTO requests (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
			).run(...(Object.values(row) as string[]));
		};
		try {
			await open((db) => {
				request(db, "routed", "old-route", minutes(20));
				request(db, "routed", "sol", minutes(10));
				// Claude Code's own call on a stock model came last.
				request(db, "compacted", "sol", minutes(5));
				request(db, "compacted", null, minutes(1));
				request(db, "native", null, minutes(1));
				request(db, "too-old", "sol", minutes(31));
				request(db, "no-account", "sol", minutes(1), { account_used: null });
				request(db, "no-key", "sol", minutes(1), { api_key_id: null });
				request(db, "internal", "sol", minutes(1), { internal_origin: 1 });
				request(db, null, "sol", minutes(1));
				// Cut off at the old 200-character limit, after the session id.
				request(db, null, "sol", minutes(2), {
					client_session_id: '{"device_id":"d","session_id":"cut","x":"',
				});
			});
			// The table already exists, so nothing is filled in.
			expect(await open()).toEqual([]);

			// An older build's database, which has no such table.
			const older = new Database(path);
			older.run("DROP TABLE model_route_bindings");
			older.close();
			expect(await open()).toEqual([
				{
					session_id: "compacted",
					route_profile_id: "sol",
					touched_at: minutes(5),
				},
				{ session_id: "cut", route_profile_id: "sol", touched_at: minutes(2) },
				{
					session_id: "routed",
					route_profile_id: "sol",
					touched_at: minutes(10),
				},
			]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
