import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { BunSqlAdapter } from "../../adapters/bun-sql-adapter";
import { runMigrations } from "../../migrations";
import {
	type ExternalUsageEvent,
	ExternalUsageRepository,
} from "../external-usage.repository";

interface Window {
	account_id: string;
	resets_at: number;
	started_at: number;
}
interface Row {
	id: string;
	session_id: string;
	event_ts: number;
	rate_limit_resets_at: number | null;
	account_id: string | null;
	attribution_basis: string | null;
}

/** The rule as first written: every window is checked for every reset. */
function referenceResolve(
	reset: number | null,
	windows: Window[],
): { accountId: string; basis: "exact" | "near" } | null {
	if (reset === null) return null;
	const exact = new Set(
		windows
			.filter((w) => Number(w.resets_at) / 1000 === reset)
			.map((w) => w.account_id),
	);
	if (exact.size === 1) return { accountId: [...exact][0], basis: "exact" };
	if (exact.size > 1) return null;
	const near = new Set(
		windows
			.filter((w) => Math.abs(Number(w.resets_at) / 1000 - reset) <= 2)
			.map((w) => w.account_id),
	);
	return near.size === 1 ? { accountId: [...near][0], basis: "near" } : null;
}

const readRows = (db: Database) =>
	db
		.query<Row, []>(
			"SELECT id,session_id,event_ts,rate_limit_resets_at,account_id,attribution_basis FROM external_usage_events ORDER BY id",
		)
		.all();

/** What a full resolve must leave behind, counting one vote per row. */
function referenceOutcome(rows: Row[], windows: Window[]) {
	const bound = Math.min(...windows.map((w) => w.started_at));
	return rows.map((row) => {
		const pending =
			(row.account_id === null || row.attribution_basis === "vote") &&
			row.event_ts >= bound;
		if (!pending) return [row.id, row.account_id, row.attribution_basis];
		const direct = referenceResolve(row.rate_limit_resets_at, windows);
		if (direct) return [row.id, direct.accountId, direct.basis];
		const votes = new Map<string, number>();
		for (const peer of rows) {
			if (peer.session_id !== row.session_id) continue;
			const vote = referenceResolve(peer.rate_limit_resets_at, windows);
			if (vote) votes.set(vote.accountId, (votes.get(vote.accountId) ?? 0) + 1);
		}
		const [first, second] = [...votes].sort((a, b) => b[1] - a[1]);
		return first && first[1] !== second?.[1]
			? [row.id, first[0], "vote"]
			: [row.id, row.account_id, row.attribution_basis];
	});
}

function setUp() {
	const db = new Database(":memory:");
	runMigrations(db);
	for (const account of ["a", "b", "c"])
		db.run(
			"INSERT INTO accounts (id,name,provider,created_at) VALUES (?,?,'codex',0)",
			[account, account],
		);
	return { db, adapter: new BunSqlAdapter(db) };
}
const event = (
	n: number,
	sessionId: string,
	rateLimitResetsAt: number | null,
	eventTs = 1000,
): ExternalUsageEvent => ({
	sourceKind: "rollout",
	eventTs,
	timestamp: `event-${n}`,
	model: "gpt-6-astra",
	inputTokens: 100,
	cacheReadInputTokens: 20,
	outputTokens: 30,
	reasoningOutputTokens: 10,
	totalTokens: 150,
	isFallbackModel: false,
	rateLimitResetsAt,
	planType: "pro",
	limitId: "codex",
	creditsHasCredits: true,
	creditsBalance: "1.0",
	primaryUsedPercent: 1,
	sessionId,
});
const addWindow = (
	db: Database,
	account: string,
	startedAt: number,
	resetsAt: number,
) =>
	db.run(
		"INSERT INTO usage_windows (id,account_id,window_key,started_at,resets_at,grant_type) VALUES (?,?,'seven_day',?,?,'natural') ON CONFLICT DO NOTHING",
		[`${account}-${resetsAt}`, account, startedAt, resetsAt],
	);

test("attribution matches the per-window, per-row reference on random histories", async () => {
	const { db, adapter } = setUp();
	let state = 0;
	const random = () => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return state / 2 ** 32;
	};
	const int = (n: number) => Math.floor(random() * n);
	const reached = { exact: 0, near: 0, vote: 0, unattributed: 0 };

	for (let seed = 1; seed <= 150; seed++) {
		state = seed * 7919;
		for (const table of [
			"external_usage_events",
			"external_usage_pending_windows",
			"usage_windows",
		])
			db.run(`DELETE FROM ${table}`);
		// Resets sit close together, so exact, near and ambiguous matches are
		// all common; some windows reset part-way through a second.
		const span = [4, 12, 40][seed % 3];
		const reset = () => {
			const kind = random();
			if (kind < 0.15) return null;
			return 100 + int(span) + (kind < 0.2 ? 0.5 : 0);
		};
		const window = () =>
			addWindow(
				db,
				["a", "b", "c"][int(3)],
				int(1500),
				(100 + int(span)) * 1000 + (random() < 0.2 ? 500 : 0),
			);
		for (let i = int(3); i >= 0; i--) window();
		const repo = new ExternalUsageRepository(adapter);
		await repo.ingest(
			Array.from({ length: 5 + int(40) }, (_, n) =>
				event(n, `session-${int(4)}`, reset(), int(3000)),
			),
		);
		window();

		const windows = db
			.query<Window, []>(
				"SELECT account_id,resets_at,started_at FROM usage_windows",
			)
			.all();
		const expected = referenceOutcome(readRows(db), windows);
		// A new repository has no fingerprint, so this resolves everything.
		await new ExternalUsageRepository(adapter).ingest([]);
		const actual = readRows(db).map((row) => [
			row.id,
			row.account_id,
			row.attribution_basis,
		]);
		expect({ seed, rows: actual }).toEqual({ seed, rows: expected });
		for (const [, , basis] of actual)
			reached[(basis ?? "unattributed") as keyof typeof reached]++;
	}
	for (const count of Object.values(reached))
		expect(count).toBeGreaterThan(100);
});

test("the reader returns a session's votes as one counted row per distinct reset", async () => {
	const { db, adapter } = setUp();
	addWindow(db, "a", 0, 100_000);
	addWindow(db, "b", 0, 200_000);
	const reads = spyOn(adapter, "queryOffThread");
	await new ExternalUsageRepository(adapter).ingest([
		...Array.from({ length: 300 }, (_, n) => event(n, "s", 100)),
		...Array.from({ length: 200 }, (_, n) => event(300 + n, "s", 200)),
		event(500, "s", null),
	]);
	const evidence = reads.mock.calls.findIndex(([sql]) =>
		sql.includes("COUNT(*) AS votes"),
	);
	expect(await reads.mock.results[evidence].value).toEqual([
		{ session_id: "s", rate_limit_resets_at: 100, votes: 300 },
		{ session_id: "s", rate_limit_resets_at: 200, votes: 200 },
	]);
	expect(
		db
			.query(
				"SELECT account_id,attribution_basis FROM external_usage_events WHERE timestamp='event-500'",
			)
			.get(),
	).toEqual({ account_id: "a", attribution_basis: "vote" });
});
