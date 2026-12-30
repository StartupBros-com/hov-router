import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Config } from "@hov-router/config";
import { DatabaseOperations } from "@hov-router/database";
import {
	detectMemberNotices,
	type MemberNoticeFetch,
	runMemberNoticePass,
} from "../member-notices";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const GRANT = Date.parse("2026-11-01T20:04:05.000Z");
const WAVE = "codex:2026-11-01T20:04Z";
const EXPIRY = Date.parse("2026-11-30T20:04:05.000Z");
const T = Date.parse("2026-11-03T10:00:00.000Z");

const ACCOUNTS = [
	{ id: "acct-codex-1", name: "pro-primary-bros", provider: "codex" },
	{ id: "acct-codex-2", name: "member-email@example.com", provider: "codex" },
	{ id: "acct-codex-3", name: "pro-secondary-wmgm", provider: "codex" },
	{ id: "acct-claude-1", name: "claude-max-alpha", provider: "anthropic" },
	{ id: "acct-claude-2", name: "claude-max-bravo", provider: "anthropic" },
	{ id: "acct-claude-3", name: "claude-max-charlie", provider: "claude-oauth" },
	{ id: "acct-claude-4", name: "claude-max-delta", provider: "anthropic" },
	{ id: "acct-xai-1", name: "grok-heavy", provider: "xai" },
	{ id: "acct-xai-2", name: "grok-light", provider: "xai" },
];

const MEMBER_URL =
	"https://brobot.example.com/api/internal/ai-alerts/router-events";
const SECRET = "router-signing-secret-7f3a";

/** BroBot's version 1 event fields, in the order the router writes them. */
const EVENT_KEYS = [
	"version",
	"noticeKey",
	"kind",
	"provider",
	"detectedAt",
	"waveExpiresAt",
	"lead",
];

/** The exact body BroBot's intake should receive for one notice. */
function expectedEvent(fields: {
	noticeKey: string;
	kind: string;
	provider: string;
	detectedAt: number;
	waveExpiresAt: number | null;
	lead: string | null;
}): string {
	return JSON.stringify({
		version: 1,
		noticeKey: fields.noticeKey,
		kind: fields.kind,
		provider: fields.provider,
		detectedAt: new Date(fields.detectedAt).toISOString(),
		waveExpiresAt:
			fields.waveExpiresAt === null
				? null
				: new Date(fields.waveExpiresAt).toISOString(),
		lead: fields.lead,
	});
}

let dbOps: DatabaseOperations;

async function seedCredit(
	accountId: string,
	creditId: string,
	options: {
		firstSeenAt: number;
		expiresAt?: number | null;
		isBaseline?: boolean;
		vanishedAt?: number;
		vanishReason?: string;
	},
) {
	await dbOps.getCodexResetCreditsRepository().insertCreditIfAbsent({
		accountId,
		creditId,
		resetType: "rate_limit",
		status: options.vanishedAt === undefined ? "available" : "redeemed",
		grantedAt: GRANT,
		expiresAt: options.expiresAt === undefined ? EXPIRY : options.expiresAt,
		title: "Rate limit reset",
		description: null,
		firstSeenAt: options.firstSeenAt,
		lastSeenAt: options.firstSeenAt,
		isBaseline: options.isBaseline ?? false,
		waveId: WAVE,
		vanishedAt: options.vanishedAt ?? null,
		vanishReason: options.vanishReason ?? null,
	});
}

async function seedRedemption(
	accountId: string,
	state: string,
	attemptedAt: number,
) {
	await dbOps
		.getAdapter()
		.run(
			`INSERT INTO codex_reset_redemptions (request_id, account_id, credit_id, state, requested_at, attempted_at) VALUES (?, ?, ?, ?, ?, ?)`,
			[randomUUID(), accountId, "credit-x", state, attemptedAt, attemptedAt],
		);
}

const POLL = 90_000;

/** One stored weekly usage reading, as the usage poller writes it. */
async function seedReading(
	accountId: string,
	timestamp: number,
	utilization: number,
	resetsAt: number,
) {
	await dbOps
		.getAdapter()
		.run(
			`INSERT INTO usage_snapshots (account_id, timestamp, window_key, utilization, resets_at) VALUES (?, ?, 'seven_day', ?, ?)`,
			[accountId, timestamp, utilization, resetsAt],
		);
}

/** Readings every 90 seconds over [from, to): the window ending at `resetsAt`,
 * or an unused account's 0% with a reset that slides with each poll. */
async function seedReadings(
	accountId: string,
	from: number,
	to: number,
	window: { utilization: number; resetsAt: number } | "unused",
) {
	for (let at = from; at < to; at += POLL) {
		if (window === "unused") await seedReading(accountId, at, 0, at + 7 * DAY);
		else await seedReading(accountId, at, window.utilization, window.resetsAt);
	}
}

/**
 * An account whose weekly window ends early: 80% used until the poll before
 * `openedAt`, then the new window for `lasting`. Unused unless `usedAt` says
 * when the account's first request anchors the new window.
 */
async function seedEarlyReset(
	accountId: string,
	options: {
		openedAt: number;
		previousStartedAt?: number;
		usedAt?: number;
		lasting?: number;
	},
) {
	const { openedAt, usedAt } = options;
	const until = openedAt + (options.lasting ?? 2 * HOUR);
	const previousStartedAt = options.previousStartedAt ?? openedAt - 3 * DAY;
	await seedReadings(accountId, openedAt - 4 * POLL, openedAt, {
		utilization: 80,
		resetsAt: previousStartedAt + 7 * DAY,
	});
	const idleUntil = Math.min(usedAt ?? until, until);
	await seedReadings(accountId, openedAt, idleUntil, "unused");
	if (usedAt !== undefined) {
		await seedReadings(accountId, Math.max(openedAt, usedAt), until, {
			utilization: 1,
			resetsAt: usedAt + 7 * DAY,
		});
	}
}

const notice = (key: string) =>
	dbOps.getMemberNoticesRepository().findByKey(key);

async function allNotices() {
	return dbOps
		.getAdapter()
		.queryMain<{ notice_key: string; content: string }>(
			`SELECT notice_key, content FROM member_notices ORDER BY notice_key`,
		);
}

beforeEach(async () => {
	dbOps = new DatabaseOperations(":memory:", { walMode: false });
	for (const account of ACCOUNTS) {
		await dbOps
			.getAdapter()
			.run(
				`INSERT INTO accounts (id, name, provider, created_at) VALUES (?, ?, ?, ?)`,
				[account.id, account.name, account.provider, 0],
			);
	}
});

afterEach(async () => {
	await dbOps.dispose();
});

describe("grant notices", () => {
	it("claims one notice for credits arriving on three accounts over 17 minutes, after the quiet period, and never again (AE7)", async () => {
		await seedCredit("acct-codex-1", "c1", { firstSeenAt: GRANT + MINUTE });
		await seedCredit("acct-codex-2", "c2", {
			firstSeenAt: GRANT + 9 * MINUTE,
		});
		// Mid-wave: the third account has not reported yet.
		expect(await detectMemberNotices(dbOps, GRANT + 10 * MINUTE)).toEqual([]);
		await seedCredit("acct-codex-3", "c3", {
			firstSeenAt: GRANT + 18 * MINUTE,
		});
		const newest = GRANT + 18 * MINUTE;
		expect(await detectMemberNotices(dbOps, newest + 29 * MINUTE)).toEqual([]);

		const claimedAt = newest + 30 * MINUTE;
		expect(await detectMemberNotices(dbOps, claimedAt)).toEqual([
			`grant:${WAVE}`,
		]);
		// A restart re-runs detection over the same rows.
		expect(await detectMemberNotices(dbOps, claimedAt)).toEqual([]);
		expect(await detectMemberNotices(dbOps, claimedAt + 2 * HOUR)).toEqual([]);

		const row = await notice(`grant:${WAVE}`);
		expect(row).toMatchObject({
			kind: "grant",
			provider: "codex",
			claimedAt,
			expiresAt: claimedAt + DAY,
			nextAttemptAt: claimedAt,
			attempts: 0,
			deliveredAt: null,
		});
		expect(row?.content).toBe(
			expectedEvent({
				noticeKey: `grant:${WAVE}`,
				kind: "grant",
				provider: "codex",
				detectedAt: claimedAt,
				waveExpiresAt: EXPIRY,
				lead: null,
			}),
		);
		expect(await allNotices()).toHaveLength(1);
	});

	it("claims nothing for a wave seen only in the first baseline read (AE4)", async () => {
		for (const [index, account] of ["acct-codex-1", "acct-codex-2"].entries()) {
			await seedCredit(account, `c${index}`, {
				firstSeenAt: GRANT + HOUR,
				isBaseline: true,
			});
		}
		expect(await detectMemberNotices(dbOps, GRANT + 2 * HOUR)).toEqual([]);
		expect(await detectMemberNotices(dbOps, GRANT + 12 * HOUR)).toEqual([]);
	});

	it("claims no grant notice once the wave's newest sighting is 24 hours old", async () => {
		await seedCredit("acct-codex-1", "c1", { firstSeenAt: GRANT + MINUTE });
		expect(await detectMemberNotices(dbOps, GRANT + MINUTE + DAY)).toEqual([]);
		expect(await allNotices()).toEqual([]);
	});
});

describe("expiry reminders", () => {
	it("claims a 3-day and a 1-day reminder for a wave expiring 2026-11-30, though the router redeemed its own credit (AE8)", async () => {
		await seedCredit("acct-codex-1", "c1", {
			firstSeenAt: GRANT + MINUTE,
			vanishedAt: GRANT + 2 * DAY,
			vanishReason: "redeemed_by_router",
		});
		await seedCredit("acct-codex-2", "c2", { firstSeenAt: GRANT + MINUTE });

		const threeDays = EXPIRY - 3 * DAY;
		expect(await detectMemberNotices(dbOps, threeDays)).toEqual([
			`remind:${WAVE}:3d`,
		]);
		expect(await detectMemberNotices(dbOps, threeDays + 5 * HOUR)).toEqual([]);
		const oneDay = EXPIRY - DAY;
		expect(await detectMemberNotices(dbOps, oneDay + 30 * MINUTE)).toEqual([
			`remind:${WAVE}:1d`,
		]);

		const early = await notice(`remind:${WAVE}:3d`);
		expect(early).toMatchObject({
			kind: "reminder",
			provider: "codex",
			expiresAt: threeDays + 6 * HOUR,
		});
		expect(early?.content).toBe(
			expectedEvent({
				noticeKey: `remind:${WAVE}:3d`,
				kind: "reminder",
				provider: "codex",
				detectedAt: threeDays,
				waveExpiresAt: EXPIRY,
				lead: "3d",
			}),
		);
		const late = await notice(`remind:${WAVE}:1d`);
		expect(late?.expiresAt).toBe(oneDay + 6 * HOUR);
		expect(late?.content).toBe(
			expectedEvent({
				noticeKey: `remind:${WAVE}:1d`,
				kind: "reminder",
				provider: "codex",
				detectedAt: oneDay + 30 * MINUTE,
				waveExpiresAt: EXPIRY,
				lead: "1d",
			}),
		);
	});

	it("claims no reminder for credits with no expiry", async () => {
		await seedCredit("acct-codex-1", "c1", {
			firstSeenAt: GRANT + MINUTE,
			expiresAt: null,
			isBaseline: true,
		});
		const claimed: string[] = [];
		for (let at = GRANT; at <= GRANT + 40 * DAY; at += 3 * HOUR) {
			claimed.push(...(await detectMemberNotices(dbOps, at)));
		}
		expect(claimed).toEqual([]);
	});

	it("skips the 3-day reminder when the destination turns on 36 hours before expiry, then claims the 1-day one", async () => {
		await seedCredit("acct-codex-1", "c1", { firstSeenAt: GRANT + MINUTE });
		expect(await detectMemberNotices(dbOps, EXPIRY - 36 * HOUR)).toEqual([]);
		expect(await detectMemberNotices(dbOps, EXPIRY - DAY)).toEqual([
			`remind:${WAVE}:1d`,
		]);
		expect(await notice(`remind:${WAVE}:3d`)).toBeNull();
	});

	it("does not send a 3-day reminder late after the router was down through its claim window", async () => {
		await seedCredit("acct-codex-1", "c1", { firstSeenAt: GRANT + MINUTE });
		expect(
			await detectMemberNotices(dbOps, EXPIRY - 3 * DAY + 7 * HOUR),
		).toEqual([]);
	});
});

describe("early reset notices", () => {
	it("claims one Claude notice when two Anthropic accounts roll over early within the hour, and none for one account (AE10)", async () => {
		await seedEarlyReset("acct-claude-1", { openedAt: T });
		await seedEarlyReset("acct-xai-1", { openedAt: T + 5 * MINUTE });
		await seedEarlyReset("acct-xai-2", { openedAt: T + 6 * MINUTE });
		// One account alone is not an event.
		expect(await detectMemberNotices(dbOps, T + 15 * MINUTE)).toEqual([]);

		await seedEarlyReset("acct-claude-3", { openedAt: T + 20 * MINUTE });
		const claimedAt = T + 32 * MINUTE;
		expect(await detectMemberNotices(dbOps, claimedAt)).toEqual([
			"early:claude:after:none",
		]);
		expect(await detectMemberNotices(dbOps, claimedAt + MINUTE)).toEqual([]);

		const row = await notice("early:claude:after:none");
		expect(row).toMatchObject({
			kind: "early_reset",
			provider: "claude",
			expiresAt: claimedAt + HOUR,
		});
		expect(row?.content).toBe(
			expectedEvent({
				noticeKey: "early:claude:after:none",
				kind: "early_reset",
				provider: "claude",
				detectedAt: claimedAt,
				waveExpiresAt: null,
				lead: null,
			}),
		);
	});

	it("claims a reset no account has used yet, and not again when each is first used days later (#1420)", async () => {
		// The Codex reset of 2026-12-19: every account dropped within 14 seconds,
		// two sat unused for more than a day, and no notice was ever claimed.
		await seedEarlyReset("acct-codex-1", { openedAt: T, lasting: HOUR });
		await seedEarlyReset("acct-codex-2", {
			openedAt: T + 7_000,
			lasting: HOUR,
		});
		await seedEarlyReset("acct-codex-3", {
			openedAt: T + 14_000,
			lasting: HOUR,
		});
		expect(await detectMemberNotices(dbOps, T + 12 * MINUTE)).toEqual([
			"early:codex:after:none",
		]);

		const firstUse = T + 32 * HOUR;
		for (const account of ["acct-codex-1", "acct-codex-2"]) {
			await seedReadings(account, firstUse - HOUR, firstUse, "unused");
			await seedReadings(account, firstUse, firstUse + HOUR, {
				utilization: 1,
				resetsAt: firstUse + 7 * DAY,
			});
		}
		for (const minutes of [5, 12, 30, 55]) {
			expect(
				await detectMemberNotices(dbOps, firstUse + minutes * MINUTE),
			).toEqual([]);
		}
	});

	it("claims a reset once when its accounts are used soon after it", async () => {
		await seedEarlyReset("acct-codex-1", { openedAt: T, usedAt: T });
		await seedEarlyReset("acct-codex-2", {
			openedAt: T + MINUTE,
			usedAt: T + 7 * MINUTE,
		});
		expect(await detectMemberNotices(dbOps, T + 9 * MINUTE)).toEqual([]);
		expect(await detectMemberNotices(dbOps, T + 13 * MINUTE)).toHaveLength(1);
	});

	it("waits until readings have shown the newer rollover for 10 minutes and ignores rollovers over an hour old", async () => {
		await seedEarlyReset("acct-claude-1", { openedAt: T });
		await seedEarlyReset("acct-claude-2", { openedAt: T + 5 * MINUTE });
		expect(await detectMemberNotices(dbOps, T + 14 * MINUTE)).toEqual([]);
		expect(await detectMemberNotices(dbOps, T + 17 * MINUTE)).toHaveLength(1);

		await seedEarlyReset("acct-codex-1", { openedAt: T + HOUR });
		await seedEarlyReset("acct-codex-2", { openedAt: T + HOUR + 50 * MINUTE });
		// The first Codex rollover is just over an hour old by the time the
		// second one has settled.
		expect(await detectMemberNotices(dbOps, T + 2 * HOUR + 2 * MINUTE)).toEqual(
			[],
		);
	});

	it("ignores a low reading that goes back to the old window, and dates the reset from the drop that holds", async () => {
		// 2026-12-30: readings fell to 0% at 01:39, returned three minutes
		// later, and fell for good at 01:48.
		const old = { utilization: 80, resetsAt: T + 4 * DAY };
		for (const account of ["acct-codex-1", "acct-codex-2"]) {
			await seedReadings(account, T - 10 * MINUTE, T, old);
			await seedReadings(account, T, T + 3 * MINUTE, "unused");
			await seedReadings(account, T + 3 * MINUTE, T + 30 * MINUTE, old);
			await seedReadings(account, T + 30 * MINUTE, T + HOUR, "unused");
		}
		for (const minutes of [2, 11, 20, 39]) {
			expect(await detectMemberNotices(dbOps, T + minutes * MINUTE)).toEqual(
				[],
			);
		}
		expect(await detectMemberNotices(dbOps, T + 42 * MINUTE)).toHaveLength(1);
	});

	it("keeps a reset's date when a used account briefly reads as unused again", async () => {
		const used = { utilization: 1, resetsAt: T + 7 * DAY };
		for (const account of ["acct-codex-1", "acct-codex-2"]) {
			await seedEarlyReset(account, {
				openedAt: T,
				usedAt: T,
				lasting: 5 * MINUTE,
			});
			await seedReading(account, T + 6 * MINUTE, 0, T + 6 * MINUTE + 7 * DAY);
			await seedReadings(account, T + 7 * MINUTE, T + HOUR, used);
		}
		expect(await detectMemberNotices(dbOps, T + 12 * MINUTE)).toHaveLength(1);
	});

	it("counts a new window that began while readings still showed the old one", async () => {
		// Claude rounds a window's start down to the hour, here 59 minutes
		// before the old window's last reading.
		for (const account of ["acct-claude-1", "acct-claude-2"]) {
			await seedReadings(account, T - 10 * MINUTE, T, {
				utilization: 80,
				resetsAt: T + 3 * DAY,
			});
			await seedReadings(account, T, T + HOUR, {
				utilization: 1,
				resetsAt: T - HOUR + 7 * DAY,
			});
		}
		expect(await detectMemberNotices(dbOps, T + 12 * MINUTE)).toHaveLength(1);
	});

	it("cancels every drop when readings go back to the first window", async () => {
		const old = { utilization: 80, resetsAt: T + 3 * DAY };
		for (const account of ["acct-codex-1", "acct-codex-2"]) {
			await seedReadings(account, T - 10 * MINUTE, T, old);
			await seedReading(account, T, 1, T + 7 * DAY);
			await seedReading(account, T + 3 * MINUTE, 0, T + 3 * MINUTE + 7 * DAY);
			await seedReadings(account, T + 5 * MINUTE, T + HOUR, old);
		}
		expect(await detectMemberNotices(dbOps, T + 20 * MINUTE)).toEqual([]);
	});

	it("does not count an account that starts showing another subscription's window", async () => {
		for (const account of ["acct-codex-1", "acct-codex-2"]) {
			await seedReadings(account, T - 10 * MINUTE, T, {
				utilization: 80,
				resetsAt: T + 2 * DAY,
			});
			// The other subscription's window began three hours ago.
			await seedReadings(account, T, T + HOUR, {
				utilization: 30,
				resetsAt: T - 3 * HOUR + 7 * DAY,
			});
		}
		expect(await detectMemberNotices(dbOps, T + 15 * MINUTE)).toEqual([]);
	});

	it("does not count an unused window longer than a week, whose reset time slides", async () => {
		// The five minutes without a poll move the reset time past the tolerance.
		for (const account of ["acct-codex-1", "acct-codex-2"]) {
			for (const start of [T - 10 * MINUTE, T]) {
				for (let at = start; at < start + 5 * MINUTE; at += POLL) {
					await seedReading(account, at, 0, at + 30 * DAY);
				}
			}
			for (let at = T + 6 * MINUTE; at < T + HOUR; at += POLL) {
				await seedReading(account, at, 0, at + 30 * DAY);
			}
		}
		expect(await detectMemberNotices(dbOps, T + 15 * MINUTE)).toEqual([]);
	});

	it("does not take the first use of an idle account after a gap in polling for a reset", async () => {
		for (const account of ["acct-codex-1", "acct-codex-2"]) {
			await seedReadings(account, T - HOUR, T - 30 * MINUTE, "unused");
			await seedReadings(account, T, T + HOUR, {
				utilization: 1,
				resetsAt: T + 7 * DAY,
			});
		}
		expect(await detectMemberNotices(dbOps, T + 15 * MINUTE)).toEqual([]);
	});

	it("does not count a drop that no later reading confirms", async () => {
		await seedEarlyReset("acct-codex-1", { openedAt: T, lasting: MINUTE });
		await seedEarlyReset("acct-codex-2", { openedAt: T, lasting: MINUTE });
		expect(await detectMemberNotices(dbOps, T + 30 * MINUTE)).toEqual([]);
	});

	it("does not pair accounts that dropped 102 minutes apart", async () => {
		// 2026-12-14: two accounts, 22:03 and 23:45, with no announcement.
		await seedEarlyReset("acct-codex-1", { openedAt: T });
		await seedEarlyReset("acct-codex-2", { openedAt: T + 102 * MINUTE });
		for (let at = T; at < T + 3 * HOUR; at += 10 * MINUTE) {
			expect(await detectMemberNotices(dbOps, at)).toEqual([]);
		}
	});

	it("does not count a weekly window that ended on time", async () => {
		for (const account of ["acct-codex-1", "acct-codex-2"]) {
			await seedEarlyReset(account, {
				openedAt: T,
				previousStartedAt: T - 7 * DAY,
			});
		}
		expect(await detectMemberNotices(dbOps, T + 15 * MINUTE)).toEqual([]);
	});

	it("does not count Claude usage that drops inside the same weekly window", async () => {
		// 2026-12-25: three accounts used a holiday reset within 8 seconds,
		// minutes before it expired. The reset time did not move.
		for (const account of ["acct-claude-1", "acct-claude-2"]) {
			const resetsAt = T + 39 * HOUR;
			await seedReadings(account, T - 10 * MINUTE, T, {
				utilization: 68,
				resetsAt,
			});
			await seedReadings(account, T, T + HOUR, { utilization: 0, resetsAt });
		}
		expect(await detectMemberNotices(dbOps, T + 15 * MINUTE)).toEqual([]);
	});

	it("does not date a reset that happened while an account was not polled", async () => {
		for (const account of ["acct-codex-1", "acct-codex-2"]) {
			await seedReadings(account, T - 9 * HOUR, T - 8 * HOUR, {
				utilization: 80,
				resetsAt: T + 3 * DAY,
			});
			await seedReadings(account, T, T + HOUR, "unused");
		}
		expect(await detectMemberNotices(dbOps, T + 15 * MINUTE)).toEqual([]);
	});

	it("claims nothing when a router redemption or a credit redeemed from the Codex CLI explains each rollover (AE9)", async () => {
		await seedRedemption("acct-codex-1", "done", T - MINUTE);
		await seedCredit("acct-codex-2", "c2", {
			firstSeenAt: GRANT + MINUTE,
			isBaseline: true,
			vanishedAt: T + 6 * MINUTE,
			vanishReason: "redeemed_elsewhere",
		});
		await seedEarlyReset("acct-codex-1", { openedAt: T });
		await seedEarlyReset("acct-codex-2", { openedAt: T + 5 * MINUTE });
		expect(await detectMemberNotices(dbOps, T + 20 * MINUTE)).toEqual([]);
	});

	it.each([
		"redeemed_elsewhere",
		"redeemed_by_router",
	])("claims nothing when each account's only evidence is a credit marked %s", async (vanishReason) => {
		for (const account of ["acct-codex-1", "acct-codex-2"]) {
			await seedCredit(account, `credit-${account}`, {
				firstSeenAt: GRANT + MINUTE,
				isBaseline: true,
				vanishedAt: T + MINUTE,
				vanishReason,
			});
			await seedEarlyReset(account, { openedAt: T });
		}
		expect(await detectMemberNotices(dbOps, T + 15 * MINUTE)).toEqual([]);
	});

	it("explains a drop by a redemption up to an hour before the old window's last reading", async () => {
		// Polling paused for three hours before the drop was seen.
		const lastSeen = T - 3 * HOUR;
		for (const account of ["acct-codex-1", "acct-codex-2"]) {
			await seedReading(account, lastSeen, 80, T + 3 * DAY);
			await seedReadings(account, T, T + HOUR, "unused");
			await seedRedemption(account, "done", lastSeen - 30 * MINUTE);
		}
		expect(await detectMemberNotices(dbOps, T + 15 * MINUTE)).toEqual([]);

		await dbOps
			.getAdapter()
			.run(`UPDATE codex_reset_redemptions SET attempted_at = ?`, [
				lastSeen - 2 * HOUR,
			]);
		expect(await detectMemberNotices(dbOps, T + 15 * MINUTE)).toHaveLength(1);
	});

	it("counts a refused redemption as no explanation and an abandoned one as an explanation", async () => {
		await seedRedemption("acct-codex-1", "refused", T - MINUTE);
		await seedRedemption("acct-codex-2", "abandoned", T - MINUTE);
		await seedEarlyReset("acct-codex-1", { openedAt: T });
		await seedEarlyReset("acct-codex-2", { openedAt: T });
		expect(await detectMemberNotices(dbOps, T + 15 * MINUTE)).toEqual([]);

		await seedEarlyReset("acct-codex-3", { openedAt: T + 5 * MINUTE });
		expect(await detectMemberNotices(dbOps, T + 20 * MINUTE)).toEqual([
			"early:codex:after:none",
		]);
	});

	it("claims nothing for accounts redeemed, left idle 30 hours, then used (AE9)", async () => {
		const redeemedAt = T - 30 * HOUR;
		for (const account of ["acct-codex-1", "acct-codex-2"]) {
			await seedRedemption(account, "done", redeemedAt);
			await seedEarlyReset(account, {
				openedAt: redeemedAt + MINUTE,
				usedAt: T,
				lasting: 32 * HOUR,
			});
		}
		expect(await detectMemberNotices(dbOps, redeemedAt + 20 * MINUTE)).toEqual(
			[],
		);
		expect(await detectMemberNotices(dbOps, T + 20 * MINUTE)).toEqual([]);
	});

	it("counts a reset that follows a redemption the account already showed", async () => {
		// Both credits were redeemed a day earlier, and the window they opened
		// has been in use since.
		for (const [index, account] of ["acct-codex-1", "acct-codex-2"].entries()) {
			await seedCredit(account, `c${index}`, {
				firstSeenAt: GRANT + MINUTE,
				isBaseline: true,
				vanishedAt: T - DAY + MINUTE,
				vanishReason: "redeemed_elsewhere",
			});
			await seedEarlyReset(account, {
				openedAt: T,
				previousStartedAt: T - DAY,
			});
		}
		expect(await detectMemberNotices(dbOps, T + 15 * MINUTE)).toHaveLength(1);
	});

	it("claims no second early notice for a provider within 6 hours", async () => {
		await seedEarlyReset("acct-claude-1", { openedAt: T });
		await seedEarlyReset("acct-claude-2", { openedAt: T + 5 * MINUTE });
		expect(await detectMemberNotices(dbOps, T + 20 * MINUTE)).toHaveLength(1);

		await seedEarlyReset("acct-claude-3", { openedAt: T + 5.5 * HOUR });
		await seedEarlyReset("acct-claude-4", { openedAt: T + 5.5 * HOUR });
		expect(
			await detectMemberNotices(dbOps, T + 5.5 * HOUR + 15 * MINUTE),
		).toEqual([]);
	});

	it("claims the next early notice for a provider after 6 hours, keyed after the one before", async () => {
		await seedEarlyReset("acct-claude-1", { openedAt: T });
		await seedEarlyReset("acct-claude-2", { openedAt: T + 5 * MINUTE });
		expect(await detectMemberNotices(dbOps, T + 20 * MINUTE)).toEqual([
			"early:claude:after:none",
		]);

		await seedEarlyReset("acct-claude-3", { openedAt: T + 7 * HOUR });
		await seedEarlyReset("acct-claude-4", { openedAt: T + 7 * HOUR });
		expect(
			await detectMemberNotices(dbOps, T + 7 * HOUR + 15 * MINUTE),
		).toEqual(["early:claude:after:2026-11-03T10:20Z"]);
	});

	it("claims one notice when passes in two processes overlap as the oldest rollover leaves the hour", async () => {
		await seedEarlyReset("acct-claude-1", { openedAt: T });
		await seedEarlyReset("acct-claude-2", { openedAt: T + 5 * MINUTE });
		await seedEarlyReset("acct-claude-4", { openedAt: T + 10 * MINUTE });
		// Thirty seconds before the hour all three rollovers count; thirty
		// seconds after it the first has left the window, though two remain.
		const store = claimsHeldUntil(2);
		const [before, after] = await Promise.all([
			detectMemberNotices(store, T + HOUR - 30_000),
			detectMemberNotices(store, T + HOUR + 30_000),
		]);

		expect([...before, ...after]).toEqual(["early:claude:after:none"]);
		expect(
			await dbOps
				.getAdapter()
				.queryMain(
					`SELECT notice_key FROM member_notices WHERE kind = 'early_reset'`,
				),
		).toHaveLength(1);
	});
});

/**
 * A store whose claims all wait until `parties` claims have arrived, so each
 * pass decides what to claim before any pass writes, as passes in separate
 * processes reading the database at the same moment would.
 */
function claimsHeldUntil(
	parties: number,
): Parameters<typeof detectMemberNotices>[0] {
	const notices = dbOps.getMemberNoticesRepository();
	let arrived = 0;
	let releaseAll: () => void = () => {};
	const allArrived = new Promise<void>((resolve) => {
		releaseAll = resolve;
	});
	const held = Object.create(notices) as typeof notices;
	held.claim = async (input) => {
		arrived++;
		if (arrived === parties) releaseAll();
		await allArrived;
		return notices.claim(input);
	};
	return {
		getMemberNoticesRepository: () => held,
		getCodexResetCreditsRepository: () =>
			dbOps.getCodexResetCreditsRepository(),
		getCodexResetRedemptionsRepository: () =>
			dbOps.getCodexResetRedemptionsRepository(),
		getUsageHistoryRepository: () => dbOps.getUsageHistoryRepository(),
	};
}

describe("destination gate", () => {
	const ENV_KEYS = [
		"MEMBER_NOTICE_WEBHOOK_URL",
		"MEMBER_NOTICE_SIGNING_SECRET",
		"ALERT_WEBHOOK_URL",
	] as const;
	let directory: string;
	let saved: Record<string, string | undefined>;
	let config: Config;

	beforeEach(() => {
		saved = {};
		for (const key of ENV_KEYS) {
			saved[key] = process.env[key];
			delete process.env[key];
		}
		directory = mkdtempSync(join(tmpdir(), "member-notice-gate-"));
		config = new Config(join(directory, "config.json"));
	});
	afterEach(() => {
		rmSync(directory, { recursive: true, force: true });
		for (const key of ENV_KEYS) {
			if (saved[key] === undefined) delete process.env[key];
			else process.env[key] = saved[key];
		}
	});

	const refusingFetch: MemberNoticeFetch = async () => {
		throw new Error("no request may leave a gated pass");
	};

	const gatedPass = () =>
		runMemberNoticePass({
			dbOps,
			config,
			now: () => GRANT + HOUR,
			fetch: refusingFetch,
			onDeliveryFailed: async () => {},
		});

	it("claims and sends nothing until an https address and a signing secret are both set", async () => {
		await seedCredit("acct-codex-1", "c1", { firstSeenAt: GRANT + MINUTE });

		expect((await gatedPass()).state).toBe("off");
		config.set("member_notice_signing_secret", SECRET);
		expect((await gatedPass()).state).toBe("off");

		config.set("member_notice_signing_secret", "");
		config.set("member_notice_webhook_url", MEMBER_URL);
		expect((await gatedPass()).state).toBe("missing_secret");
		config.set("member_notice_signing_secret", "  \t ");
		expect((await gatedPass()).state).toBe("missing_secret");
		expect(await allNotices()).toEqual([]);

		config.set("member_notice_signing_secret", SECRET);
		const sent: string[] = [];
		const on = await runMemberNoticePass({
			dbOps,
			config,
			now: () => GRANT + HOUR,
			fetch: async (url) => {
				sent.push(url);
				return new Response(null, { status: 204 });
			},
			onDeliveryFailed: async () => {},
		});
		expect(on).toMatchObject({ state: "on", claimed: [`grant:${WAVE}`] });
		expect(sent).toEqual([MEMBER_URL]);
	});

	it("reports an address that is not an https URL before a missing secret, and claims nothing", async () => {
		await seedCredit("acct-codex-1", "c1", { firstSeenAt: GRANT + MINUTE });
		for (const address of [
			"brobot.example.com/api/internal/ai-alerts/router-events",
			"http://brobot.example.com/api/internal/ai-alerts/router-events",
			"ftp://brobot.example.com/events",
		]) {
			config.set("member_notice_webhook_url", address);
			config.set("member_notice_signing_secret", "");
			expect((await gatedPass()).state).toBe("invalid_address");
			config.set("member_notice_signing_secret", SECRET);
			expect((await gatedPass()).state).toBe("invalid_address");
		}
		expect(await allNotices()).toEqual([]);
	});
});

describe("event body", () => {
	it("holds only BroBot's version 1 fields and never names an account, an email, an account id or a count (AE11)", async () => {
		for (const [index, account] of [
			"acct-codex-1",
			"acct-codex-2",
			"acct-codex-3",
		].entries()) {
			await seedCredit(account, `c${index}`, {
				firstSeenAt: GRANT + index * 8 * MINUTE,
			});
		}
		await detectMemberNotices(dbOps, GRANT + HOUR);
		await detectMemberNotices(dbOps, EXPIRY - 3 * DAY);
		await detectMemberNotices(dbOps, EXPIRY - DAY);
		await seedEarlyReset("acct-claude-1", { openedAt: T });
		await seedEarlyReset("acct-claude-2", { openedAt: T });
		await seedEarlyReset("acct-codex-1", { openedAt: T });
		await seedEarlyReset("acct-codex-3", { openedAt: T });
		await detectMemberNotices(dbOps, T + 15 * MINUTE);

		const rows = await allNotices();
		expect(rows.map((row) => row.notice_key)).toEqual([
			"early:claude:after:none",
			"early:codex:after:none",
			`grant:${WAVE}`,
			`remind:${WAVE}:1d`,
			`remind:${WAVE}:3d`,
		]);
		for (const row of rows) {
			const event = JSON.parse(row.content);
			expect(Object.keys(event)).toEqual(EVENT_KEYS);
			expect(event).toMatchObject({ version: 1, noticeKey: row.notice_key });
			for (const account of ACCOUNTS) {
				expect(row.content).not.toContain(account.id);
				expect(row.content).not.toContain(account.name);
			}
			expect(row.content).not.toContain("@");
		}
		expect(rows.map((row) => JSON.parse(row.content).provider)).toEqual([
			"claude",
			"codex",
			"codex",
			"codex",
			"codex",
		]);
	});

	it("leaves the wave expiry null on a grant for credits with no expiry", async () => {
		await seedCredit("acct-codex-1", "c1", {
			firstSeenAt: GRANT + MINUTE,
			expiresAt: null,
		});
		await detectMemberNotices(dbOps, GRANT + HOUR);
		expect((await notice(`grant:${WAVE}`))?.content).toBe(
			expectedEvent({
				noticeKey: `grant:${WAVE}`,
				kind: "grant",
				provider: "codex",
				detectedAt: GRANT + HOUR,
				waveExpiresAt: null,
				lead: null,
			}),
		);
	});
});
