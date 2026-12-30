import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import "@hov-router/core";
import { BunSqlAdapter } from "../../adapters/bun-sql-adapter";
import { ensureSchema, runMigrations } from "../../migrations";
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
	const sessionJson = (id: string) =>
		JSON.stringify({ device_id: "d", session_id: id });

	it("fills a new table once from the last half hour, newest-started request first", async () => {
		const db = new Database(":memory:");
		try {
			runMigrations(db);
			const now = Date.now();
			const minutes = (n: number) => now - n * 60_000;
			let id = 0;
			const request = (
				clientSessionId: string | null,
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
					client_session_id: clientSessionId,
					route_profile_id: route,
					...extra,
				};
				const columns = Object.keys(row);
				db.prepare(
					`INSERT INTO requests (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
				).run(...(Object.values(row) as string[]));
			};
			request(sessionJson("routed"), "sol", minutes(10));
			// Finished last but started first, so it does not decide.
			request(sessionJson("switched"), "sol", minutes(1), {
				response_time_ms: 20 * 60_000,
			});
			request(sessionJson("switched"), null, minutes(5));
			request(sessionJson("too-old"), "sol", minutes(31));
			request(sessionJson("no-account"), "sol", minutes(1), {
				account_used: null,
			});
			request(sessionJson("no-key"), "sol", minutes(1), { api_key_id: null });
			request(sessionJson("internal"), "sol", minutes(1), {
				internal_origin: 1,
			});
			request(null, "sol", minutes(1));
			// Cut off at the old 200-character limit, after the session id.
			request('{"device_id":"d","session_id":"cut","x":"', "sol", minutes(2));

			const rows = () =>
				db
					.query(
						"SELECT session_id, route_profile_id, touched_at FROM model_route_bindings ORDER BY session_id",
					)
					.all();
			// The table already exists, so nothing is seeded.
			runMigrations(db);
			expect(rows()).toEqual([]);

			db.run("DROP TABLE model_route_bindings");
			// The order DatabaseOperations opens a database in.
			ensureSchema(db);
			runMigrations(db);
			expect(rows()).toEqual([
				{ session_id: "cut", route_profile_id: "sol", touched_at: minutes(2) },
				{
					session_id: "routed",
					route_profile_id: "sol",
					touched_at: minutes(10),
				},
			]);
		} finally {
			db.close();
		}
	});
});
