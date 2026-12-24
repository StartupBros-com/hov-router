/**
 * The server's wiring for automatic use of a banked reset (#1114), end to end
 * inside one process: a real Codex usage poll (fetch stubbed) feeds the
 * follow-up the server builds with createCodexPollFollowUp, the real credit
 * observer records the counts and credit list, and the request reaches the
 * redeemer registered in the server's single slot. No request leaves the
 * process: the poll's fetch and the consume call both answer from stubs.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { DatabaseOperations } from "@hov-router/database";
import {
	type CodexResetCredit,
	consumeCodexResetCredit,
	type UsageSnapshotPayload,
	usageCache,
} from "@hov-router/providers";
import {
	registerCodexResetRedeemer,
	unregisterCodexResetRedeemer,
} from "@hov-router/proxy";
import {
	markCodexResetDemandTerminal,
	noteCodexResetExclusion,
	publishCodexResetDemand,
	startCodexResetDemand,
} from "@hov-router/proxy/codex-reset-demand";
import type { RequestMeta, ResetAdvisoriesResponse } from "@hov-router/types";
import { CodexResetCreditObserver } from "../../services/codex-reset-credits";
import { loadBankedResets } from "../banked-resets";
import { createCodexPollFollowUp } from "../redeem-reset";

const SERVER = "auto-redeem-wiring-test-server";
const ACCOUNT = "00000000-0000-4000-8000-000000000001";
const CHATGPT_ID = "chatgpt-user-wiring";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const originalFetch = globalThis.fetch;

let dbOps: DatabaseOperations;
let polledUrls: string[];
let consumeCalls: Array<Record<string, unknown>>;
let dispatched: Array<{ accountId: string; hash: string | null }>;

/** An access token whose claims name a ChatGPT account. */
function codexToken(chatgptAccountId: string): string {
	const claims = {
		"https://api.openai.com/auth": { chatgpt_account_id: chatgptAccountId },
	};
	const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
	return `header.${payload}.signature`;
}

function credit(id: string): CodexResetCredit {
	const grantedAt = Date.now() - 2 * DAY;
	return {
		id,
		resetType: "rate_limit",
		status: "available",
		grantedAt,
		expiresAt: grantedAt + 30 * DAY,
		title: "Rate limit reset",
		description: "Resets your usage limits",
	};
}

async function insertAccount(autoRedeem: boolean) {
	await dbOps.getAdapter().run(
		`INSERT INTO accounts (id, name, provider, refresh_token, access_token, expires_at, created_at, codex_auto_redeem_enabled)
		 VALUES (?, ?, 'codex', 'refresh', ?, ?, ?, ?)`,
		[
			ACCOUNT,
			"pro-primary",
			codexToken(CHATGPT_ID),
			Date.now() + HOUR,
			Date.now(),
			autoRedeem ? 1 : 0,
		],
	);
}

/** A wham usage answer: the weekly window at `weekly`%, one banked reset held. */
function whamBody(weekly: number, resetInMs: number) {
	return {
		rate_limit: {
			allowed: weekly < 100,
			limit_reached: weekly >= 100,
			primary_window: {
				used_percent: weekly,
				reset_at: Math.floor((Date.now() + resetInMs) / 1000),
				limit_window_seconds: 604_800,
			},
			secondary_window: null,
		},
		rate_limit_reset_credits: {
			available_count: 1,
			applicable_available_count: 1,
		},
	};
}

function makeFollowUp(snapshot?: () => ResetAdvisoriesResponse) {
	return createCodexPollFollowUp(
		dbOps,
		new CodexResetCreditObserver(
			dbOps,
			async () => ({
				ok: true,
				credits: [credit("credit-1")],
				availableCount: 1,
				chatgptAccountId: CHATGPT_ID,
			}),
			Date.now,
			async () => CHATGPT_ID,
		),
		snapshot,
	);
}

/** Start one real poll and wait until the follow-up has finished with it. */
async function pollOnce(
	body: unknown,
	snapshot?: () => ResetAdvisoriesResponse,
	followUp = makeFollowUp(snapshot),
): Promise<UsageSnapshotPayload> {
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		polledUrls.push(String(input));
		return Response.json(body);
	}) as typeof fetch;
	const handled = new Promise<UsageSnapshotPayload>((resolve) => {
		usageCache.startPolling(
			ACCOUNT,
			codexToken(CHATGPT_ID),
			"codex",
			60_000,
			undefined,
			undefined,
			undefined,
			(payload) => {
				void followUp.observeSnapshot(payload).then(() => resolve(payload));
			},
		);
	});
	const payload = await handled;
	usageCache.stopPolling(ACCOUNT);
	return payload;
}

beforeEach(() => {
	dbOps = new DatabaseOperations(":memory:", { walMode: false });
	polledUrls = [];
	consumeCalls = [];
	dispatched = [];
	registerCodexResetRedeemer(SERVER, async (accountId, request, hash) => {
		dispatched.push({ accountId, hash });
		return {
			sent: true,
			result: await consumeCodexResetCredit("test-token", request, {
				fetchImpl: (async (_input: RequestInfo | URL, init?: RequestInit) => {
					consumeCalls.push(
						JSON.parse(String(init?.body)) as Record<string, unknown>,
					);
					return Response.json({ code: "reset", windows_reset: 2 });
				}) as typeof fetch,
			}),
		};
	});
	// The read after a spend: no live poll here, so report the spent count.
	spyOn(usageCache, "refreshNow").mockImplementation(async (id: string) => {
		usageCache.set(id, {
			reset_credits_present: true,
			reset_credits_available_count: 0,
			reset_credits_applicable_count: 0,
		} as never);
		return true;
	});
});

afterEach(async () => {
	usageCache.stopPolling(ACCOUNT);
	usageCache.delete(ACCOUNT);
	globalThis.fetch = originalFetch;
	unregisterCodexResetRedeemer(SERVER);
	(usageCache.refreshNow as unknown as { mockRestore(): void }).mockRestore();
	await dbOps.dispose();
});

describe("automatic banked-reset use, wired as the server wires it", () => {
	it("passes a terminal weekly capacity miss to the next real poll, without spending on the request path", async () => {
		await insertAccount(true);
		await dbOps.setCodexAutoRedeemEnabled(ACCOUNT, true, false, true);
		const follow = makeFollowUp();
		const body = whamBody(100, 3 * DAY);
		const resetAtMs = body.rate_limit.primary_window.reset_at * 1000;
		await pollOnce(body, undefined, follow);
		expect(consumeCalls).toEqual([]);
		const meta = {} as RequestMeta;
		startCodexResetDemand(dbOps, meta, () => ({
			fiveHourEnabled: true,
			weeklyEnabled: true,
		}));
		noteCodexResetExclusion(
			meta,
			{
				accountId: ACCOUNT,
				accountName: "pro-primary",
				model: "codex",
				modelFamily: null,
				source: "normal",
				comboSlotId: null,
				comboSlotOrdinal: null,
				blockedUntil: resetAtMs,
				exclusions: [
					{
						scope: "account",
						source: "usage_snapshot",
						window: "seven_day",
						windowKind: "weekly_all",
						utilization: 100,
						resetAtMs,
						modelFamily: null,
						evidenceExpiresAt: Date.now() + MINUTE,
					},
				],
			},
			Date.now(),
		);
		const response = new Response(null, { status: 503 });
		markCodexResetDemandTerminal(meta, response);
		publishCodexResetDemand(dbOps, response, new AbortController().signal);
		// A later fetch must start strictly after the route miss, even on a fast clock.
		await Bun.sleep(2);
		expect(consumeCalls).toEqual([]);
		await pollOnce(body, undefined, follow);
		expect(consumeCalls).toHaveLength(1);
		expect(polledUrls).toHaveLength(2);
	});

	it("holds an opted-in poll, shows its deadline and resumes on withdrawal without an extra fetch", async () => {
		await insertAccount(true);
		await dbOps.setCodexAutoRedeemEnabled(ACCOUNT, true, true);
		const start = Date.now();
		const time = (m: number) => new Date(start + m * MINUTE).toISOString();
		const snapshot = (): ResetAdvisoriesResponse => ({
			status: "current",
			issuedAt: time(-1),
			validUntil: time(15),
			advisories: [
				{
					id: "refill",
					kind: "reset_announced",
					product: "codex",
					plans: ["pro"],
					windows: ["seven_day"],
					announcedAt: time(-5),
					expectedAt: time(5),
					expiresAt: time(12),
					timing: "by",
					sourceZone: "+00:00",
					sourceUrl: "https://example.org/refill",
				},
			],
		});
		const body = { ...whamBody(100, 3 * DAY), plan_type: "Pro" };
		await pollOnce(body, snapshot);
		expect(consumeCalls).toHaveLength(0);
		expect(polledUrls).toHaveLength(1);
		const account = await dbOps.getAccount(ACCOUNT);
		if (!account) throw new Error("account missing");
		const read = async () =>
			(await loadBankedResets(dbOps, [account], Date.now())).get(ACCOUNT);
		expect(await read()).toMatchObject({
			automaticWaitUntil: start + 12 * MINUTE,
			lastAutomaticUse: null,
		});
		await pollOnce(body, () => ({ ...snapshot(), advisories: [] }));
		expect(consumeCalls).toHaveLength(1);
		expect((await read())?.automaticWaitUntil).toBeUndefined();
	});

	it("does not prolong purchased-credit drain while waiting for a refill", async () => {
		await insertAccount(true);
		await dbOps.setCodexCreditDrainEnabled(ACCOUNT, true);
		await dbOps.setCodexAutoRedeemEnabled(ACCOUNT, true, true);
		const time = (minutes: number) =>
			new Date(Date.now() + minutes * MINUTE).toISOString();
		await pollOnce(
			{
				...whamBody(100, 3 * DAY),
				credits: { has_credits: true, balance: "8" },
			},
			() => ({
				status: "current",
				issuedAt: time(-1),
				validUntil: time(15),
				advisories: [
					{
						id: "refill",
						kind: "reset_announced",
						product: "codex",
						plans: null,
						windows: null,
						announcedAt: time(-5),
						expectedAt: time(5),
						expiresAt: time(12),
						timing: "by",
						sourceZone: "+00:00",
						sourceUrl: "https://example.org/refill",
					},
				],
			}),
		);
		expect(consumeCalls).toHaveLength(1);
	});

	it("spends one reset through the registered redeemer when a real poll reads the weekly window full", async () => {
		await insertAccount(true);

		const payload = await pollOnce(whamBody(100, 3 * DAY));

		expect(payload.provider).toBe("codex");
		expect(typeof payload.fetchStartedAt).toBe("number");
		for (const url of polledUrls) {
			expect(url.startsWith("https://chatgpt.com/backend-api/")).toBe(true);
		}
		expect(dispatched).toHaveLength(1);
		expect(dispatched[0]?.accountId).toBe(ACCOUNT);
		expect(consumeCalls).toHaveLength(1);
		expect(consumeCalls[0]).toMatchObject({ credit_id: "credit-1" });

		const rows = await dbOps
			.getCodexResetRedemptionsRepository()
			.listLatestAutomatic();
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			accountId: ACCOUNT,
			origin: "auto",
			state: "done",
			code: "reset",
			capacitySeenAt: null,
		});
	});

	it("sends nothing while the switch is off", async () => {
		await insertAccount(false);
		await pollOnce(whamBody(100, 3 * DAY));
		expect(dispatched).toHaveLength(0);
		expect(consumeCalls).toHaveLength(0);
		expect(
			await dbOps.getCodexResetRedemptionsRepository().listLatestAutomatic(),
		).toEqual([]);
	});

	it("sends nothing when the weekly window resets on its own within the hour", async () => {
		await insertAccount(true);
		await pollOnce(whamBody(100, 30 * MINUTE));
		expect(dispatched).toHaveLength(0);
	});

	it("sends nothing when only room shows", async () => {
		await insertAccount(true);
		await pollOnce(whamBody(40, 3 * DAY));
		expect(dispatched).toHaveLength(0);
	});
});
