import { Database } from "bun:sqlite";
import { describe, expect, spyOn, test } from "bun:test";
import "@hov-router/core";
import { BunSqlAdapter } from "../../adapters/bun-sql-adapter";
import { DatabaseOperations } from "../../database-operations";
import { ensureSchema, runMigrations } from "../../migrations";
import {
	CLIENT_SESSION_ID_MAX_LEN,
	RequestRepository,
} from "../request.repository";

const LATER = Number.MAX_SAFE_INTEGER;

interface Row {
	id: string;
	startedAt: number;
	completedAt: number;
	sessionId?: string;
	clientSessionId?: string | null;
	apiKeyId?: string | null;
	accountUsed?: string | null;
	routeProfileId?: string | null;
	path?: string;
	internalOrigin?: number | null;
}

function userId(sessionId: string): string {
	return JSON.stringify({
		device_id: "device",
		account_uuid: "account",
		session_id: sessionId,
	});
}

async function insertRow(adapter: BunSqlAdapter, row: Row): Promise<void> {
	await adapter.run(
		`INSERT INTO requests (id, timestamp, method, path, account_used, response_time_ms,
			api_key_id, client_session_id, route_profile_id, internal_origin)
		 VALUES (?, ?, 'POST', ?, ?, ?, ?, ?, ?, ?)`,
		[
			row.id,
			row.completedAt,
			row.path ?? "/v1/messages",
			row.accountUsed === undefined ? "account-1" : row.accountUsed,
			row.completedAt - row.startedAt,
			row.apiKeyId === undefined ? "key-1" : row.apiKeyId,
			row.clientSessionId === undefined
				? userId(row.sessionId ?? "session")
				: row.clientSessionId,
			row.routeProfileId ?? null,
			row.internalOrigin ?? null,
		],
	);
}

function sqliteAdapter(): BunSqlAdapter {
	const db = new Database(":memory:");
	ensureSchema(db);
	runMigrations(db);
	return new BunSqlAdapter(db);
}

async function withRepository(
	verify: (repo: RequestRepository, adapter: BunSqlAdapter) => Promise<void>,
): Promise<void> {
	const adapter = sqliteAdapter();
	try {
		await verify(new RequestRepository(adapter), adapter);
	} finally {
		await adapter.close();
	}
}

const byStart = (
	rows: Awaited<ReturnType<RequestRepository["listRouteBindingSessions"]>>,
) => rows.sort((a, b) => a.lastStartedAt - b.lastStartedAt);

describe("route binding history", () => {
	test("keeps each session's newest committed row by start time, native ones included", async () => {
		await withRepository(async (repo, adapter) => {
			await insertRow(adapter, {
				id: "early-x",
				sessionId: "switched",
				routeProfileId: "x",
				startedAt: 1_500,
				completedAt: 1_600,
			});
			await insertRow(adapter, {
				id: "later-y",
				sessionId: "switched",
				routeProfileId: "y",
				startedAt: 2_500,
				completedAt: 2_600,
			});
			// A long request that started first but completed last does not
			// outrank the native switch that started after it.
			await insertRow(adapter, {
				id: "long-x",
				sessionId: "went-native",
				routeProfileId: "x",
				startedAt: 2_000,
				completedAt: 9_000,
			});
			await insertRow(adapter, {
				id: "native",
				sessionId: "went-native",
				routeProfileId: null,
				startedAt: 3_000,
				completedAt: 3_100,
			});
			await insertRow(adapter, {
				id: "other-key",
				sessionId: "switched",
				apiKeyId: "key-2",
				routeProfileId: "x",
				startedAt: 2_700,
				completedAt: 2_800,
			});

			expect(
				byStart(await repo.listRouteBindingSessions(1_000, LATER)),
			).toEqual([
				{
					apiKeyId: "key-1",
					sessionId: "switched",
					routeProfileId: "y",
					lastStartedAt: 2_500,
				},
				{
					apiKeyId: "key-2",
					sessionId: "switched",
					routeProfileId: "x",
					lastStartedAt: 2_700,
				},
				{
					apiKeyId: "key-1",
					sessionId: "went-native",
					routeProfileId: null,
					lastStartedAt: 3_000,
				},
			]);
		});
	});

	test("reads a session id the stored-length limit cut off after it", async () => {
		await withRepository(async (repo, adapter) => {
			const sessionId = "0f4e1c52-7f0b-4f0e-9a51-6f2f1f4f6a10";
			const stored = JSON.stringify({
				device_id: "d".repeat(64),
				account_uuid: "11111111-2222-3333-4444-555555555555",
				session_id: sessionId,
				cc_entrypoint: "a-later-field-the-limit-cuts-through",
			}).slice(0, CLIENT_SESSION_ID_MAX_LEN);
			expect(() => JSON.parse(stored)).toThrow();
			expect(stored).toContain(`"session_id":"${sessionId}"`);
			await insertRow(adapter, {
				id: "cut",
				clientSessionId: stored,
				routeProfileId: "x",
				startedAt: 2_000,
				completedAt: 2_100,
			});
			expect(await repo.listRouteBindingSessions(1_000, LATER)).toEqual([
				{
					apiKeyId: "key-1",
					sessionId,
					routeProfileId: "x",
					lastStartedAt: 2_000,
				},
			]);
		});
	});

	test("ignores rows that could not have committed or cannot be keyed", async () => {
		await withRepository(async (repo, adapter) => {
			await insertRow(adapter, {
				id: "bound",
				routeProfileId: "x",
				startedAt: 2_000,
				completedAt: 2_100,
			});
			const ignored: Row[] = [
				{ id: "no-account", routeProfileId: null, accountUsed: null },
				{
					id: "count",
					routeProfileId: null,
					path: "/v1/messages/count_tokens",
				},
				{ id: "internal", routeProfileId: null, internalOrigin: 1 },
				{ id: "no-key", routeProfileId: null, apiKeyId: null },
				{ id: "no-user", routeProfileId: null, clientSessionId: null },
				{ id: "bad-json", routeProfileId: null, clientSessionId: "{broken" },
				{
					id: "legacy-format",
					routeProfileId: null,
					clientSessionId: "user_abc_account_def_session_session",
				},
				{
					id: "numeric-session",
					routeProfileId: null,
					clientSessionId: '{"session_id":42}',
				},
			].map((row) => ({ ...row, startedAt: 3_000, completedAt: 3_100 }));
			for (const row of ignored) await insertRow(adapter, row);
			// Bound rows that cannot be keyed to a caller are not returned either.
			for (const apiKeyId of [null, ""]) {
				await insertRow(adapter, {
					id: `keyless-${apiKeyId}`,
					sessionId: "keyless",
					apiKeyId,
					routeProfileId: "x",
					startedAt: 2_500,
					completedAt: 2_600,
				});
			}
			for (const [id, completedAt] of [
				["before-slice", 999],
				["after-slice", 5_000],
			] as const) {
				await insertRow(adapter, {
					id,
					sessionId: id,
					routeProfileId: "x",
					startedAt: 400,
					completedAt,
				});
			}
			await insertRow(adapter, {
				id: "empty-profile",
				sessionId: "blank",
				routeProfileId: "",
				startedAt: 2_100,
				completedAt: 2_200,
			});

			expect(
				byStart(await repo.listRouteBindingSessions(1_000, 5_000)),
			).toEqual([
				{
					apiKeyId: "key-1",
					sessionId: "session",
					routeProfileId: "x",
					lastStartedAt: 2_000,
				},
				{
					apiKeyId: "key-1",
					sessionId: "blank",
					routeProfileId: null,
					lastStartedAt: 2_100,
				},
			]);
		});
	});

	test("keeps a row that started before the slice but completed inside it", async () => {
		await withRepository(async (repo, adapter) => {
			await insertRow(adapter, {
				id: "long",
				routeProfileId: "x",
				startedAt: 500,
				completedAt: 1_500,
			});
			expect(await repo.listRouteBindingSessions(1_000, LATER)).toEqual([
				{
					apiKeyId: "key-1",
					sessionId: "session",
					routeProfileId: "x",
					lastStartedAt: 500,
				},
			]);
		});
	});
});

test("route binding history is one off-thread read over a timestamp range, never a table scan", async () => {
	const adapter = sqliteAdapter();
	const read = spyOn(adapter, "queryOffThread");
	try {
		await insertRow(adapter, {
			id: "bound",
			routeProfileId: "x",
			startedAt: 2_000,
			completedAt: 2_100,
		});
		await new RequestRepository(adapter).listRouteBindingSessions(1_000, 3_000);
		expect(read).toHaveBeenCalledTimes(1);
		const [sql, params] = read.mock.calls[0];
		expect(params).toEqual([1_000, 3_000]);
		const plan = await adapter.queryMain<{ detail: string }>(
			`EXPLAIN QUERY PLAN ${sql}`,
			params,
		);
		// Either timestamp-bearing index is a bounded range read; production's
		// planner may pick the (api_key_id, timestamp) skip-scan.
		const requestsAccess = plan
			.map(({ detail }) => detail)
			.filter((detail) => /\brequests\b/.test(detail));
		expect(requestsAccess.length).toBeGreaterThan(0);
		for (const detail of requestsAccess) {
			expect(detail).toMatch(
				/^SEARCH requests USING .*INDEX .*timestamp>\? AND timestamp<\?/,
			);
		}
	} finally {
		read.mockRestore();
		await adapter.close();
	}
});

test("DatabaseOperations delegates the route binding history read", async () => {
	const db = new DatabaseOperations(":memory:", { walMode: false });
	try {
		await insertRow(db.getAdapter(), {
			id: "bound",
			routeProfileId: "x",
			startedAt: 2_000,
			completedAt: 2_100,
		});
		expect(await db.listRouteBindingSessions(1_000, 3_000)).toEqual([
			{
				apiKeyId: "key-1",
				sessionId: "session",
				routeProfileId: "x",
				lastStartedAt: 2_000,
			},
		]);
	} finally {
		await db.dispose();
	}
});
