import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { DatabaseOperations } from "@hov-router/database";
import { UsageWindowLedger } from "@hov-router/http-api";
import type { ResetAdvisory } from "@hov-router/types";
import { ResetObservations } from "./reset-observations";

const minute = 60_000;
const day = 24 * 60 * minute;
const start = Date.UTC(2026, 11, 11, 12);
const prior = start + 2 * day;
const at = start + minute;
const next = start + 7 * day - 10_000;
const iso = (ms: number) => new Date(ms).toISOString();
const notice: ResetAdvisory = {
	id: "advisory",
	kind: "reset_announced",
	product: "codex",
	sourceUrl: "https://example.com/notice",
	announcedAt: iso(start),
	plans: null,
	windows: null,
	timing: "by",
	sourceZone: "UTC",
	expectedAt: iso(start + 30 * minute),
	expiresAt: iso(start + day),
};

let db: DatabaseOperations;
let ledger: UsageWindowLedger;
let observations: ResetObservations;

beforeEach(async () => {
	db = new DatabaseOperations(":memory:", { walMode: false });
	await db
		.getAdapter()
		.run(
			"INSERT INTO accounts (id, name, provider, created_at) VALUES ('a', 'primary', 'codex', ?), ('b', 'alias', 'codex', ?)",
			[start - 10 * day, start - 10 * day],
		);
	ledger = new UsageWindowLedger(db);
	observations = new ResetObservations(db);
});
afterEach(async () => db.dispose());

async function observe(
	time: number,
	reset: number,
	identity: string | null = "hash",
	utilization = 20,
	plan = "Pro",
) {
	await ledger.observeSnapshot(
		"a",
		[
			{
				windowKey: "seven_day",
				resetsAtMs: reset,
				active: true,
				scope: "account",
				modelFamily: null,
				utilization,
			},
		],
		time,
	);
	observations.recordPoll("a", time, identity, reset, plan);
}

const result = async (item = notice, now = at) =>
	(await observations.collect([item], now)).find(
		(row) => row.accountId === "a",
	);

function expects(status: string, observedAt: number | null) {
	return { advisoryId: "advisory", accountId: "a", status, observedAt };
}

describe("local Codex reset observations", () => {
	test("reports a singleton early rollover at the predecessor's closing poll, not its backdated anchor", async () => {
		await observe(start - minute, prior);
		await observe(at, next);
		expect(await result()).toEqual(expects("early", at));
	});

	test("continuous idle polls preserve the predecessor but cannot confirm a rollover until a new anchor exists", async () => {
		await observe(start - 5 * minute, prior);
		for (let n = -4; n <= 0; n++) {
			observations.recordPoll(
				"a",
				start + n * minute,
				"hash",
				null,
				"Pro",
				true,
			);
		}
		expect(await result()).toEqual(expects("unknown", null));
		await observe(at, next);
		expect(await result()).toEqual(expects("early", at));
	});

	test("idle continuity breaks on missing data, a stale poll, or login change", async () => {
		await observe(start - 5 * minute, prior);
		await observe(at, next);
		for (const condition of ["missing", "stale", "changed"]) {
			const other = new ResetObservations(db);
			other.recordPoll("a", start - 5 * minute, "hash", prior, "Pro");
			for (let n = -4; n <= 0; n++) {
				if (condition === "stale" && n < -1) continue;
				other.recordPoll(
					"a",
					start + n * minute,
					condition === "changed" && n === -2 ? "different" : "hash",
					null,
					"Pro",
					condition !== "missing" || n !== -2,
				);
			}
			other.recordPoll("a", at, "hash", next, "Pro");
			expect((await other.collect([notice], at))[0]).toEqual(
				expects("unknown", null),
			);
		}
	});

	test("a plan switch on the first anchor after idle breaks continuity", async () => {
		await observe(start - 2 * minute, prior);
		observations.recordPoll("a", start, "hash", null, "Pro", true);
		await observe(at, next, "hash", 20, "Plus");
		expect(await result()).toEqual(expects("unknown", null));
	});

	test("keeps a regular rollover separate", async () => {
		await observe(start - minute, start + 30_000);
		await observe(at, next);
		expect(await result()).toEqual(expects("scheduled", at));
	});

	test("retains the same anchor despite a lower percentage, then ages the observation out", async () => {
		await observe(start - minute, prior);
		await observe(at, prior, "hash", 5);
		expect(await result()).toEqual(expects("unchanged", at));
		expect(await result(notice, at + 5 * minute)).toEqual(
			expects("unknown", null),
		);
	});

	test("does not fill missing poll continuity with the historical ledger, or missing ledger proof with polls", async () => {
		await observe(start - minute, prior);
		await observe(at, next);
		const restarted = new ResetObservations(db);
		restarted.recordPoll("a", at, "hash", next);
		expect((await restarted.collect([notice], at))[0]).toEqual(
			expects("unknown", null),
		);
		const pollOnly = new ResetObservations(db);
		pollOnly.recordPoll("a", start - minute, "hash", prior);
		pollOnly.recordPoll("a", at, "hash", next + minute);
		expect((await pollOnly.collect([notice], at))[0]).toEqual(
			expects("unknown", null),
		);
	});

	test("does not infer a rollover after an idle or stale predecessor, or an identity swap", async () => {
		await observe(start - minute, prior);
		await observe(at, next);
		for (const first of [
			{ time: start - 10 * minute, identity: "hash", reset: prior },
			{ time: start - minute, identity: "hash", reset: null },
			{ time: start - minute, identity: "different", reset: prior },
			{ time: start - minute, identity: null, reset: prior },
		]) {
			const observer = new ResetObservations(db);
			observer.recordPoll("a", first.time, first.identity, first.reset);
			observer.recordPoll("a", at, "hash", next);
			expect((await observer.collect([notice], at))[0]).toEqual(
				expects("unknown", null),
			);
		}
	});

	test("does not report accounts outside explicit plan, window, or subscription scope", async () => {
		await observe(start - minute, prior);
		await observe(at, next);
		expect(await result({ ...notice, plans: [" pRo "] })).toEqual(
			expects("early", at),
		);
		expect(await result({ ...notice, plans: ["Plus"] })).toBeUndefined();
		expect(await result({ ...notice, windows: ["five_hour"] })).toBeUndefined();
		await db
			.getAdapter()
			.run(
				"UPDATE accounts SET custom_endpoint = 'https://api.openai.com/v1/responses' WHERE id = 'a'",
				[],
			);
		expect(await result()).toBeUndefined();
	});

	test("reclassifies late credit evidence on a same-identity alias, but not an expired credit", async () => {
		await observe(start - minute, prior);
		await observe(at, next);
		observations.recordPoll("b", at, "hash", null);
		await db.getAdapter().run(
			`INSERT INTO codex_reset_credits
			(account_id, credit_id, status, first_seen_at, last_seen_at, vanished_at, vanish_reason)
			VALUES ('b', 'credit', 'vanished', ?, ?, ?, 'expired')`,
			[start - day, start - minute, at + minute],
		);
		expect(await result(notice, at + minute)).toEqual(expects("early", at));
		await db
			.getAdapter()
			.run(
				"UPDATE codex_reset_credits SET vanish_reason = 'redeemed_elsewhere' WHERE credit_id = 'credit'",
				[],
			);
		expect(await result(notice, at + minute)).toEqual(
			expects("possible_redemption", at),
		);
	});

	test("does not attribute a previous login's vanished credit or legacy attempt to its replacement", async () => {
		await observe(start - minute, prior);
		await observe(at, next);
		const conn = db.getAdapter();
		await conn.run(
			`INSERT INTO codex_reset_credit_state
			(account_id, baseline_at, chatgpt_account_hash, updated_at) VALUES ('a', ?, 'hash', ?)`,
			[start - 2 * minute, start],
		);
		await conn.run(
			`INSERT INTO codex_reset_credits
			(account_id, credit_id, status, first_seen_at, last_seen_at, vanished_at, vanish_reason)
			VALUES ('a', 'old', 'vanished', ?, ?, ?, 'redeemed_elsewhere')`,
			[start - day, start - 5 * minute, start - 4 * minute],
		);
		expect(await result()).toEqual(expects("early", at));
		await conn.run(
			`INSERT INTO codex_reset_redemptions
			(request_id, account_id, chatgpt_account_hash, state, requested_at, attempted_at)
			VALUES ('legacy', 'a', NULL, 'abandoned', ?, ?)`,
			[start - 4 * minute, start - 4 * minute],
		);
		expect(await result()).toEqual(expects("early", at));
		await conn.run(
			`UPDATE codex_reset_credits SET last_seen_at = ?, vanished_at = ? WHERE credit_id = 'old'`,
			[start - minute, start],
		);
		expect(await result()).toEqual(expects("possible_redemption", at));
		await conn.run(
			`UPDATE codex_reset_credit_state SET chatgpt_account_hash = 'different' WHERE account_id = 'a'`,
			[],
		);
		expect(await result()).toEqual(expects("early", at));
	});

	test("looks up the redemption identity even when the alias has no local poll", async () => {
		await observe(start - minute, prior);
		await observe(at, next);
		await db.getAdapter().run(
			`INSERT INTO codex_reset_redemptions
			(request_id, account_id, chatgpt_account_hash, state, requested_at, attempted_at)
			VALUES ('req', 'b', 'hash', 'refused', ?, ?)`,
			[start, start],
		);
		expect(await result()).toEqual(expects("early", at));
		await db
			.getAdapter()
			.run(
				"UPDATE codex_reset_redemptions SET state = 'abandoned' WHERE request_id = 'req'",
				[],
			);
		expect(await result()).toEqual(expects("possible_redemption", at));
	});

	test("uses the corrected observation interval for each bulletin", async () => {
		await observe(start - minute, prior);
		await observe(at, next);
		expect(
			await result({ ...notice, announcedAt: iso(at + 1) }, at + 1),
		).toEqual(expects("unknown", null));
		expect(await result({ ...notice, expiresAt: iso(at - 1) })).toEqual(
			expects("unknown", null),
		);
	});
});
