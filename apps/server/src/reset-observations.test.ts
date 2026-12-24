import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseOperations } from "@hov-router/database";
import { UsageWindowLedger } from "@hov-router/http-api";
import type { ResetAdvisory } from "@hov-router/types";
import { ResetObservations } from "./reset-observations";

const minute = 60_000;
const day = 24 * 60 * minute;
const start = Date.UTC(2026, 11, 11, 12);
const primary = { accountId: "a", createdAt: start - 10 * day };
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

let directory: string;
function open(path = join(directory, "router.db")) {
	db = new DatabaseOperations(path, { walMode: path !== ":memory:" });
	ledger = new UsageWindowLedger(db);
	observations = new ResetObservations(db);
}

async function seedAccounts() {
	await db
		.getAdapter()
		.run(
			"INSERT INTO accounts (id, name, provider, created_at) VALUES ('a', 'primary', 'codex', ?), ('b', 'alias', 'codex', ?)",
			[start - 10 * day, start - 10 * day],
		);
}

async function restart() {
	await db.dispose();
	open();
}

async function observe(
	time: number,
	reset: number,
	identity: string | null = "hash",
	utilization = 20,
	plan = "Pro",
	account = primary,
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
	observations.recordPoll(account, time, identity, reset, plan);
}

const result = async (item = notice, now = at) =>
	(await observations.collect([item], now)).find(
		(row) => row.accountId === "a",
	);

function expects(status: string, observedAt: number | null) {
	return { advisoryId: "advisory", accountId: "a", status, observedAt };
}

describe("reset observation recovery", () => {
	beforeEach(async () => {
		directory = mkdtempSync(join(tmpdir(), "reset-observations-"));
		open();
		await seedAccounts();
	});
	afterEach(async () => {
		await db.dispose();
		rmSync(directory, { recursive: true, force: true });
	});

	test("a completed reset survives database reopen after a matching poll and is reclassified from late credit evidence", async () => {
		await observe(start - minute, prior);
		await observe(at, next);
		expect(await result()).toEqual(expects("early", at));
		await restart();
		const later = at + 10 * minute;
		expect(await result(notice, later)).toEqual(expects("unknown", null));
		await observe(later, next, "hash", 23, " pro ");
		expect(await result(notice, later)).toEqual(expects("early", at));
		await db.getAdapter().run(
			`INSERT INTO codex_reset_redemptions
			(request_id, account_id, chatgpt_account_hash, state, requested_at, attempted_at)
			VALUES ('late', 'b', 'hash', 'abandoned', ?, ?)`,
			[start, start],
		);
		expect(await result(notice, later)).toEqual(
			expects("possible_redemption", at),
		);
		expect(
			await result({ ...notice, announcedAt: iso(at + 1) }, later),
		).toEqual(expects("unknown", null));
	});

	test.each([
		"login",
		"plan",
		"generation",
	])("a changed %s cannot inherit or resurrect a reset", async (change) => {
		await observe(start - minute, prior);
		await observe(at, next);
		expect(await result()).toEqual(expects("early", at));
		await restart();
		const account = { ...primary };
		if (change === "generation") {
			account.createdAt = start - 9 * day;
			await db
				.getAdapter()
				.run("UPDATE accounts SET created_at = ? WHERE id = 'a'", [
					account.createdAt,
				]);
		}
		await observe(
			at + minute,
			next,
			change === "login" ? "other" : "hash",
			20,
			change === "plan" ? "Plus" : "Pro",
			account,
		);
		expect(await result(notice, at + minute)).toEqual(expects("unknown", null));
		await restart();
		await observe(at + 2 * minute, next, "hash", 20, "Pro", account);
		expect(await result(notice, at + 2 * minute)).toEqual(
			expects("unknown", null),
		);
	});

	test("a slower alias poll cannot turn a possible redemption into an unexplained early reset on restart", async () => {
		await observe(start - minute, prior);
		await observe(at, next);
		const alias = { ...primary, accountId: "b" };
		observations.recordPoll(alias, at, "hash", null);
		await db.getAdapter().run(
			`INSERT INTO codex_reset_credits
			(account_id, credit_id, status, first_seen_at, last_seen_at, vanished_at, vanish_reason)
			VALUES ('b', 'used', 'vanished', ?, ?, ?, 'redeemed_elsewhere')`,
			[start - day, start - minute, at],
		);
		expect(await result()).toEqual(expects("possible_redemption", at));
		await restart();
		await observe(at + minute, next);
		expect(await result(notice, at + minute)).toEqual(expects("unknown", null));
		observations.recordPoll(alias, at + minute, "hash", null);
		expect(await result(notice, at + minute)).toEqual(
			expects("possible_redemption", at),
		);
	});

	test("does not overwrite unrelated data at the cache path, or lose live evidence", async () => {
		const path = join(directory, "router.db.reset-observations.json");
		writeFileSync(path, "not a reset cache", { mode: 0o600 });
		await observe(start - minute, prior);
		await observe(at, next);
		expect(await result()).toEqual(expects("early", at));
		expect(readFileSync(path, "utf8")).toBe("not a reset cache");
		await restart();
		await observe(at + minute, next);
		expect(await result(notice, at + minute)).toEqual(expects("unknown", null));
	});

	test("persists a scheduled transition privately, not a single poll, and rejects corrupted evidence", async () => {
		const path = join(directory, "router.db.reset-observations.json");
		await observe(start - minute, start + 30_000, "private-login");
		expect(await result()).toEqual(expects("unknown", null));
		expect(() => statSync(path)).toThrow();
		await observe(at, next, "private-login");
		expect(await result()).toEqual(expects("scheduled", at));
		if (process.getuid) expect(statSync(path).mode & 0o777).toBe(0o600);
		const raw = readFileSync(path, "utf8");
		expect(raw).not.toContain("private-login");
		expect(raw).not.toContain("primary");
		expect(raw).not.toContain("scheduled");
		await restart();
		await observe(at + minute, next, "private-login");
		expect(await result(notice, at + minute)).toEqual(expects("scheduled", at));
		// Even a one-millisecond edit within the ledger's tolerance breaks the binding.
		const edited = raw.replace(String(start + 30_000), String(start + 30_001));
		expect(edited).not.toBe(raw);
		writeFileSync(path, edited);
		await restart();
		await observe(at + 2 * minute, next, "private-login");
		expect(await result(notice, at + 2 * minute)).toEqual(
			expects("unknown", null),
		);
	});

	test("a restart between polls cannot complete a transition even with a matching ledger", async () => {
		await observe(start - minute, prior);
		await restart();
		await observe(at, next);
		expect(await result()).toEqual(expects("unknown", null));
	});

	test("expired evidence is not reused for a long-running announcement", async () => {
		await observe(start - minute, prior);
		await observe(at, next);
		expect(await result()).toEqual(expects("early", at));
		await restart();
		const later = at + 2 * day + 1;
		await observe(later, next);
		expect(
			await result(
				{
					...notice,
					expectedAt: iso(start + 3 * day),
					expiresAt: iso(start + 4 * day),
				},
				later,
			),
		).toEqual(expects("unknown", null));
	});

	test("a live account generation change cannot rebind an already recovered observation", async () => {
		await observe(start - minute, prior);
		await observe(at, next);
		expect(await result()).toEqual(expects("early", at));
		await restart();
		await observe(at + minute, next);
		expect(await result(notice, at + minute)).toEqual(expects("early", at));
		await db
			.getAdapter()
			.run("UPDATE accounts SET created_at = ? WHERE id = 'a'", [
				start - 9 * day,
			]);
		expect(await result(notice, at + minute)).toEqual(expects("unknown", null));
	});

	test("a restored rollover needs a fresh, compatible anchor and the original ledger rows", async () => {
		await observe(start - minute, prior);
		await observe(at, next);
		expect(await result()).toEqual(expects("early", at));
		await restart();
		const later = at + 10 * minute;
		observations.recordPoll(primary, at + minute, "hash", next, "Pro");
		expect(await result(notice, later)).toEqual(expects("unknown", null));
		observations.recordPoll(primary, later, "hash", null, "Pro", true);
		expect(await result(notice, later)).toEqual(expects("unknown", null));
		observations.recordPoll(primary, later + 1, "hash", prior, "Pro");
		expect(await result(notice, later + 1)).toEqual(expects("unknown", null));
		observations.recordPoll(primary, later + 2, "hash", next, "Pro");
		expect(await result(notice, later + 2)).toEqual(expects("early", at));
		await db
			.getAdapter()
			.run("UPDATE usage_windows SET closed_at = NULL WHERE closed_at = ?", [
				at,
			]);
		expect(await result(notice, later + 3)).toEqual(expects("unknown", null));
	});
});

describe("local Codex reset observations", () => {
	beforeEach(async () => {
		open(":memory:");
		await seedAccounts();
	});
	afterEach(async () => db.dispose());

	test("reports a singleton early rollover at the predecessor's closing poll, not its backdated anchor", async () => {
		await observe(start - minute, prior);
		await observe(at, next);
		expect(await result()).toEqual(expects("early", at));
	});

	test("continuous idle polls preserve the predecessor but cannot confirm a rollover until a new anchor exists", async () => {
		await observe(start - 5 * minute, prior);
		for (let n = -4; n <= 0; n++) {
			observations.recordPoll(
				primary,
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
			other.recordPoll(primary, start - 5 * minute, "hash", prior, "Pro");
			for (let n = -4; n <= 0; n++) {
				if (condition === "stale" && n < -1) continue;
				other.recordPoll(
					primary,
					start + n * minute,
					condition === "changed" && n === -2 ? "different" : "hash",
					null,
					"Pro",
					condition !== "missing" || n !== -2,
				);
			}
			other.recordPoll(primary, at, "hash", next, "Pro");
			expect((await other.collect([notice], at))[0]).toEqual(
				expects("unknown", null),
			);
		}
	});

	test("a plan switch on the first anchor after idle breaks continuity", async () => {
		await observe(start - 2 * minute, prior);
		observations.recordPoll(primary, start, "hash", null, "Pro", true);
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
		restarted.recordPoll(primary, at, "hash", next);
		expect((await restarted.collect([notice], at))[0]).toEqual(
			expects("unknown", null),
		);
		const pollOnly = new ResetObservations(db);
		pollOnly.recordPoll(primary, start - minute, "hash", prior);
		pollOnly.recordPoll(primary, at, "hash", next + minute);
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
			observer.recordPoll(primary, first.time, first.identity, first.reset);
			observer.recordPoll(primary, at, "hash", next);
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
		observations.recordPoll(
			{ accountId: "b", createdAt: primary.createdAt },
			at,
			"hash",
			null,
		);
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
