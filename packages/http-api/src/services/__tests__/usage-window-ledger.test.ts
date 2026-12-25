import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import {
	CLAUDE_MODEL_IDS,
	LIST_PRICE_ERAS,
	priceTokensAtListPrice,
	registerListPriceResolver,
	VALUE_PRICING_VERSION,
} from "@hov-router/core";
import { DatabaseOperations, type UsageWindow } from "@hov-router/database";
import type { CanonicalUsageWindow } from "@hov-router/types";
import {
	type ClosedWindowPricingAlertSink,
	UsageWindowLedger,
} from "../usage-window-ledger";

const DAY_MS = 24 * 60 * 60 * 1000;
const ACCOUNT_ID = "acct-1";

/** Builds a single 'seven_day' CanonicalUsageWindow snapshot; the ledger
 * ignores every other field on the type except windowKey/resetsAtMs/utilization. */
function sevenDay(
	utilization: number,
	resetsAtMs: number | null,
): CanonicalUsageWindow {
	return {
		windowKey: "seven_day",
		utilization,
		resetsAtMs,
		scope: "account",
		modelFamily: null,
		active: true,
	};
}

function fiveHour(
	utilization: number,
	resetsAtMs: number | null,
): CanonicalUsageWindow {
	return {
		windowKey: "five_hour",
		utilization,
		resetsAtMs,
		scope: "account",
		modelFamily: null,
		active: true,
	};
}

function legacyJunk(
	utilization: number,
	resetsAtMs: number | null,
): CanonicalUsageWindow {
	return {
		windowKey: "nimbus_quill",
		utilization,
		resetsAtMs,
		scope: "account",
		modelFamily: null,
		active: true,
	};
}

async function seedRequest(
	dbOps: DatabaseOperations,
	opts: {
		id: string;
		timestamp: number;
		model: string;
		inputTokens?: number;
		cacheReadInputTokens?: number;
		cacheCreationInputTokens?: number;
		outputTokens?: number;
		accountId?: string;
		path?: string;
		billingType?: string;
	},
): Promise<void> {
	await dbOps.getAdapter().run(
		`INSERT INTO requests (
			id, timestamp, method, path, account_used, status_code, success,
			model, billing_type, input_tokens, cache_read_input_tokens,
			cache_creation_input_tokens, output_tokens
		) VALUES (?, ?, 'POST', ?, ?, 200, 1, ?, ?, ?, ?, ?, ?)`,
		[
			opts.id,
			opts.timestamp,
			opts.path ?? "/v1/messages",
			opts.accountId ?? ACCOUNT_ID,
			opts.model,
			opts.billingType ?? "plan",
			opts.inputTokens ?? 0,
			opts.cacheReadInputTokens ?? 0,
			opts.cacheCreationInputTokens ?? 0,
			opts.outputTokens ?? 0,
		],
	);
}

async function seedAccount(
	dbOps: DatabaseOperations,
	opts: { id: string; name: string; createdAt?: number },
): Promise<void> {
	await dbOps
		.getAdapter()
		.run(`INSERT INTO accounts (id, name, created_at) VALUES (?, ?, ?)`, [
			opts.id,
			opts.name,
			opts.createdAt ?? 0,
		]);
}

/** Minimal ClosedWindowPricingAlertSink double for wiring tests below. */
function fakePricingAlertSink(
	pricingImpl: (
		window: UsageWindow,
		accountName: string,
	) => Promise<void> = async () => {},
): {
	service: ClosedWindowPricingAlertSink;
	pricingCalls: Array<[UsageWindow, string]>;
} {
	const pricingCalls: Array<[UsageWindow, string]> = [];
	const service: ClosedWindowPricingAlertSink = {
		evaluateClosedWindowPricing: async (
			window: UsageWindow,
			accountName: string,
		) => {
			pricingCalls.push([window, accountName]);
			await pricingImpl(window, accountName);
		},
	};
	return { service, pricingCalls };
}

describe("UsageWindowLedger", () => {
	let dbOps: DatabaseOperations;
	let ledger: UsageWindowLedger;

	beforeEach(() => {
		dbOps = new DatabaseOperations(":memory:", { walMode: false });
		ledger = new UsageWindowLedger(dbOps);
	});

	afterEach(async () => {
		await dbOps.dispose();
	});

	// -------------------------------------------------------------------
	// (a) Jitter within +-5s stays one window
	// -------------------------------------------------------------------
	it("treats resets_at jitter within tolerance as the same window", async () => {
		const t0 = Date.parse("2026-08-01T00:00:00Z");
		const resetsAt = t0 + 5 * DAY_MS;

		await ledger.observeSnapshot(ACCOUNT_ID, [sevenDay(10, resetsAt)], t0);
		// 5s of jitter on the reported resets_at, a later poll.
		const t1 = t0 + 60_000;
		await ledger.observeSnapshot(
			ACCOUNT_ID,
			[sevenDay(20, resetsAt + 5_000)],
			t1,
		);

		const windows = await dbOps.listUsageWindows({ accountId: ACCOUNT_ID });
		expect(windows).toHaveLength(1);
		expect(windows[0].grantType).toBe("first_observed");
		expect(windows[0].peakUtilization).toBe(20);
		expect(windows[0].closedAt).toBeNull();
	});

	// -------------------------------------------------------------------
	// (b) Bonus early reset: resets_at jumps ~2 days while the old window
	// still had ~5 days of runway left -> grant_type = 'early_reset'
	// (mirrors the Aug-11/Aug-13 bonus resets from the 2026-08 audit).
	// -------------------------------------------------------------------
	it("closes the old window and opens 'early_reset' when the cluster jumps while the old window still had days left", async () => {
		const t0 = Date.parse("2026-08-11T00:00:00Z");
		const oldResetsAt = t0 + 5 * DAY_MS;
		await ledger.observeSnapshot(ACCOUNT_ID, [sevenDay(30, oldResetsAt)], t0);

		// Shortly after, a bonus reset lands: resets_at jumps forward by ~2 days.
		const t1 = t0 + 1_000;
		const newResetsAt = t1 + 7 * DAY_MS;
		expect(Math.abs(newResetsAt - oldResetsAt)).toBeGreaterThan(DAY_MS);
		// utilization 1, not 0: a 0% snapshot with resets_at == now+7d is the
		// provider's sliding pre-anchor placeholder, which the ledger skips.
		await ledger.observeSnapshot(ACCOUNT_ID, [sevenDay(1, newResetsAt)], t1);

		const windows = await dbOps.listUsageWindows({ accountId: ACCOUNT_ID });
		expect(windows).toHaveLength(2);

		const closed = windows.find((w) => w.resetsAt === oldResetsAt);
		const opened = windows.find((w) => w.resetsAt === newResetsAt);
		expect(closed?.closedAt).toBe(t1);
		expect(opened?.grantType).toBe("early_reset");
		expect(opened?.startedAt).toBe(t1);
	});

	// -------------------------------------------------------------------
	// (c) New cluster arriving right at/after the old resets_at -> 'natural'
	// (mirrors the Aug-20 windows from the 2026-08 audit).
	// -------------------------------------------------------------------
	it("opens a 'natural' window when the cluster changes right at/after the old window's resets_at", async () => {
		const t0 = Date.parse("2026-08-20T00:00:00Z");
		const oldResetsAt = t0 + 3 * DAY_MS;
		await ledger.observeSnapshot(ACCOUNT_ID, [sevenDay(80, oldResetsAt)], t0);

		// Poll lands just after the old window's natural reset time.
		// (utilization 1: an anchored window has usage — see placeholder note above.)
		const t1 = oldResetsAt + 1_000;
		const newResetsAt = t1 + 7 * DAY_MS;
		await ledger.observeSnapshot(ACCOUNT_ID, [sevenDay(1, newResetsAt)], t1);

		const windows = await dbOps.listUsageWindows({ accountId: ACCOUNT_ID });
		expect(windows).toHaveLength(2);
		const opened = windows.find((w) => w.resetsAt === newResetsAt);
		expect(opened?.grantType).toBe("natural");
		expect(opened?.startedAt).toBe(t1);

		const closed = windows.find((w) => w.resetsAt === oldResetsAt);
		expect(closed?.closedAt).toBe(t1);
	});

	// -------------------------------------------------------------------
	// (d) First snapshot ever -> 'first_observed', started_at clamp
	// -------------------------------------------------------------------
	it("opens a 'first_observed' window on the very first snapshot, clamping started_at to now when the natural start would be future", async () => {
		const t0 = Date.parse("2026-08-05T00:00:00Z");
		// resets_at only 1 day out -> natural start (resetsAt - 7d) is in the
		// past relative to t0, so no clamping needed here (sanity case).
		const resetsAt = t0 + DAY_MS;
		await ledger.observeSnapshot(ACCOUNT_ID, [sevenDay(5, resetsAt)], t0);

		const windows = await dbOps.listUsageWindows({ accountId: ACCOUNT_ID });
		expect(windows).toHaveLength(1);
		expect(windows[0].grantType).toBe("first_observed");
		expect(windows[0].startedAt).toBe(resetsAt - 7 * DAY_MS);
	});

	it("clamps started_at to the observation time when resetsAt - 7d would land in the future", async () => {
		const t0 = Date.parse("2026-08-05T00:00:00Z");
		// resets_at is 10 days out -> naturalStart = resetsAt - 7d = t0 + 3d,
		// which is AFTER t0 (the moment of first observation). Must clamp down
		// to t0 rather than recording a future start time.
		const resetsAt = t0 + 10 * DAY_MS;
		await ledger.observeSnapshot(ACCOUNT_ID, [sevenDay(5, resetsAt)], t0);

		const windows = await dbOps.listUsageWindows({ accountId: ACCOUNT_ID });
		expect(windows).toHaveLength(1);
		expect(windows[0].grantType).toBe("first_observed");
		expect(windows[0].startedAt).toBe(t0);
	});

	// -------------------------------------------------------------------
	// (e) Utilization 35 -> 100: first_100_at set once, peak sticks at 100
	// -------------------------------------------------------------------
	it("sets first_100_at exactly once and keeps peak_utilization at the max observed", async () => {
		const t0 = Date.parse("2026-08-12T00:00:00Z");
		const resetsAt = t0 + 4 * DAY_MS;

		await ledger.observeSnapshot(ACCOUNT_ID, [sevenDay(35, resetsAt)], t0);
		const t1 = t0 + 60_000;
		await ledger.observeSnapshot(ACCOUNT_ID, [sevenDay(100, resetsAt)], t1);
		const t2 = t1 + 60_000;
		await ledger.observeSnapshot(ACCOUNT_ID, [sevenDay(100, resetsAt)], t2);

		const windows = await dbOps.listUsageWindows({ accountId: ACCOUNT_ID });
		expect(windows).toHaveLength(1);
		expect(windows[0].peakUtilization).toBe(100);
		expect(windows[0].first100At).toBe(t1);
	});

	// -------------------------------------------------------------------
	// (f) Legacy/unrelated window keys are ignored entirely
	// -------------------------------------------------------------------
	it("ignores 'five_hour' and legacy junk window keys, recording nothing", async () => {
		const t0 = Date.parse("2026-08-13T00:00:00Z");
		await ledger.observeSnapshot(
			ACCOUNT_ID,
			[fiveHour(50, t0 + 3 * 60 * 60 * 1000), legacyJunk(999, t0 + DAY_MS)],
			t0,
		);

		const windows = await dbOps.listUsageWindows({ accountId: ACCOUNT_ID });
		expect(windows).toHaveLength(0);
	});

	it("skips a seven_day snapshot with a null resetsAtMs", async () => {
		const t0 = Date.parse("2026-08-13T00:00:00Z");
		await ledger.observeSnapshot(ACCOUNT_ID, [sevenDay(50, null)], t0);
		const windows = await dbOps.listUsageWindows({ accountId: ACCOUNT_ID });
		expect(windows).toHaveLength(0);
	});

	// -------------------------------------------------------------------
	// Inactive rows: normalizeProviderUsageWindows keeps limits[] entries
	// flagged is_active:false, leaving the filter to consumers. They describe
	// no consumable capacity, so they must neither open nor close a window.
	// -------------------------------------------------------------------
	it("ignores an inactive seven_day row rather than opening a window for it", async () => {
		const t0 = Date.parse("2026-08-13T00:00:00Z");
		await ledger.observeSnapshot(
			ACCOUNT_ID,
			[{ ...sevenDay(40, t0 + 7 * DAY_MS), active: false }],
			t0,
		);
		const windows = await dbOps.listUsageWindows({ accountId: ACCOUNT_ID });
		expect(windows).toHaveLength(0);
	});

	it("never closes the live window when an inactive row carries a different resets_at", async () => {
		const t0 = Date.parse("2026-08-13T00:00:00Z");
		const liveResetsAt = t0 + 7 * DAY_MS;
		await ledger.observeSnapshot(ACCOUNT_ID, [sevenDay(20, liveResetsAt)], t0);

		// A stale/promotional limits[] entry the provider still echoes, far
		// outside the 120s cluster tolerance: it must be inert.
		await ledger.observeSnapshot(
			ACCOUNT_ID,
			[
				{ ...sevenDay(0, t0 + 30 * DAY_MS), active: false },
				sevenDay(45, liveResetsAt),
			],
			t0 + 60 * 60 * 1000,
		);

		const windows = await dbOps.listUsageWindows({ accountId: ACCOUNT_ID });
		expect(windows).toHaveLength(1);
		expect(windows[0].closedAt).toBeNull();
		expect(windows[0].resetsAt).toBe(liveResetsAt);
		expect(windows[0].peakUtilization).toBe(45);
	});

	// -------------------------------------------------------------------
	// (g) closeAndValue prices from seeded requests; unknown model lands
	// in unpricedTokens. Real gpt-5.6-terra list rates: 2.0/0.2/12 per 1M.
	// -------------------------------------------------------------------
	it("closeAndValue prices plan-billed requests by model, folding an unpriced model's tokens into unpricedTokens", async () => {
		const startedAt = Date.parse("2026-08-10T00:00:00Z");
		const closedAt = startedAt + 7 * DAY_MS;

		const opened = await dbOps.openUsageWindow({
			accountId: ACCOUNT_ID,
			windowKey: "seven_day",
			startedAt,
			resetsAt: closedAt,
			grantType: "natural",
		});

		// gpt-5.6-terra: input 2.0/M, cacheRead 0.2/M, output 12.0/M.
		// Row A: 1,000,000 input -> 2.0
		await seedRequest(dbOps, {
			id: "req-a",
			timestamp: startedAt + 1_000,
			model: "gpt-5.6-terra",
			inputTokens: 1_000_000,
		});
		// Row B: 500,000 output -> 6.0
		await seedRequest(dbOps, {
			id: "req-b",
			timestamp: startedAt + 2_000,
			model: "gpt-5.6-terra",
			outputTokens: 500_000,
		});
		// gpt-5.6-terra total value = 2.0 + 6.0 = 8.0
		await seedRequest(dbOps, {
			id: "req-c",
			timestamp: startedAt + 3_000,
			model: "unknown-model-zzz",
			inputTokens: 300,
			cacheReadInputTokens: 20,
			outputTokens: 75,
		});
		// Excluded: count_tokens path.
		await seedRequest(dbOps, {
			id: "req-excluded-path",
			timestamp: startedAt + 4_000,
			model: "gpt-5.6-terra",
			path: "/v1/messages/count_tokens",
			inputTokens: 999_999,
		});
		// Excluded: non-plan billing.
		await seedRequest(dbOps, {
			id: "req-excluded-billing",
			timestamp: startedAt + 5_000,
			model: "gpt-5.6-terra",
			billingType: "api",
			inputTokens: 999_999,
		});
		// Excluded: outside [startedAt, closedAt).
		await seedRequest(dbOps, {
			id: "req-excluded-range",
			timestamp: closedAt,
			model: "gpt-5.6-terra",
			inputTokens: 999_999,
		});

		const closedOk = await ledger.closeAndValue(opened, closedAt);
		expect(closedOk).toBe(true);

		const windows = await dbOps.listUsageWindows({ accountId: ACCOUNT_ID });
		expect(windows).toHaveLength(1);
		const w = windows[0];
		expect(w.closedAt).toBe(closedAt);
		expect(w.valueUsd).toBeCloseTo(8.0, 10);
		expect(w.unpricedTokens).toBe(300 + 20 + 75);
		expect(w.requestCount).toBe(3);
		expect(w.inputTokens).toBe(1_000_000 + 300);
		expect(w.cacheReadInputTokens).toBe(20);
		expect(w.outputTokens).toBe(500_000 + 75);
		expect(w.projectionVersion).toBe(VALUE_PRICING_VERSION);
		expect(w.modelBreakdown).not.toBeNull();
		const breakdown = w.modelBreakdown as Record<
			string,
			{ valueUsd: number | null }
		>;
		expect(breakdown["gpt-5.6-terra"].valueUsd).toBeCloseTo(8.0, 10);
		expect(breakdown["unknown-model-zzz"].valueUsd).toBeNull();
	});

	it("pro-gate r1 P1: close prices a Haiku 5.5 request over 100k prompt tokens at the long-context tier and persists the subset", async () => {
		const startedAt = Date.parse("2026-09-01T00:00:00Z");
		const closedAt = startedAt + 7 * DAY_MS;
		const opened = await dbOps.openUsageWindow({
			accountId: ACCOUNT_ID,
			windowKey: "seven_day",
			startedAt,
			resetsAt: closedAt,
			grantType: "natural",
		});
		await seedRequest(dbOps, {
			id: "haiku-long",
			timestamp: startedAt + 1_000,
			model: CLAUDE_MODEL_IDS.HAIKU_5_5,
			inputTokens: 150_000,
			outputTokens: 10_000,
		});
		await seedRequest(dbOps, {
			id: "haiku-short",
			timestamp: startedAt + 2_000,
			model: CLAUDE_MODEL_IDS.HAIKU_5_5,
			inputTokens: 10_000,
			outputTokens: 1_000,
		});

		expect(await ledger.closeAndValue(opened, closedAt)).toBe(true);

		const [w] = await dbOps.listUsageWindows({ accountId: ACCOUNT_ID });
		expect(w.valueUsd).toBeCloseTo(
			0.1 + (10_000 * 0.1 + 1_000 * 0.5) / 1e6,
			10,
		);
		expect(w.unpricedTokens).toBe(0);
		const breakdown = w.modelBreakdown as Record<
			string,
			{ valueUsd: number | null; longContext?: unknown }
		>;
		expect(breakdown[CLAUDE_MODEL_IDS.HAIKU_5_5].longContext).toEqual({
			requestCount: 1,
			inputTokens: 150_000,
			cacheReadInputTokens: 0,
			cacheCreationInputTokens: 0,
			outputTokens: 10_000,
		});
	});

	it("closeAndValue uses newStartedAtMs (not closedAtMs) as the aggregation upper bound when provided", async () => {
		const startedAt = Date.parse("2026-08-15T00:00:00Z");
		const newStartedAt = startedAt + DAY_MS;
		const closedAt = startedAt + 2 * DAY_MS;

		const opened = await dbOps.openUsageWindow({
			accountId: ACCOUNT_ID,
			windowKey: "seven_day",
			startedAt,
			resetsAt: closedAt,
			grantType: "natural",
		});

		// Inside [startedAt, newStartedAt) -> counted.
		await seedRequest(dbOps, {
			id: "req-in-range",
			timestamp: startedAt + 1_000,
			model: "gpt-5.6-terra",
			inputTokens: 1_000_000,
		});
		// At/after newStartedAt (but before closedAt) -> must NOT be counted,
		// since it belongs to the successor window's life, not this one's.
		await seedRequest(dbOps, {
			id: "req-after-new-start",
			timestamp: newStartedAt,
			model: "gpt-5.6-terra",
			inputTokens: 1_000_000,
		});

		await ledger.closeAndValue(opened, closedAt, newStartedAt);

		const windows = await dbOps.listUsageWindows({ accountId: ACCOUNT_ID });
		const w = windows.find((win) => win.id === opened.id);
		expect(w?.inputTokens).toBe(1_000_000);
		expect(w?.valueUsd).toBeCloseTo(2.0, 10);
	});

	// -------------------------------------------------------------------
	// Resilience: one account's failure must not throw out of observeSnapshot.
	// -------------------------------------------------------------------
	it("swallows a per-window failure instead of throwing out of observeSnapshot", async () => {
		const t0 = Date.parse("2026-08-14T00:00:00Z");
		// A negative resetsAtMs is nonsensical but must not crash the poll
		// loop — the underlying repository validation throwing is exactly the
		// kind of failure evaluateUsageSnapshot-style resilience guards against.
		await expect(
			ledger.observeSnapshot(ACCOUNT_ID, [sevenDay(10, -1)], t0),
		).resolves.toBeUndefined();
	});
});

describe("UsageWindowLedger alertService wiring", () => {
	let dbOps: DatabaseOperations;

	beforeEach(() => {
		dbOps = new DatabaseOperations(":memory:", { walMode: false });
	});

	afterEach(async () => {
		await dbOps.dispose();
	});

	it("invokes evaluateClosedWindowPricing with the closed window and the account's current name after a successful close", async () => {
		await seedAccount(dbOps, { id: ACCOUNT_ID, name: "Primary account" });
		const { service, pricingCalls } = fakePricingAlertSink();
		const ledger = new UsageWindowLedger(dbOps, service);

		const startedAt = Date.parse("2026-08-10T00:00:00Z");
		const closedAt = startedAt + 7 * DAY_MS;
		const opened = await dbOps.openUsageWindow({
			accountId: ACCOUNT_ID,
			windowKey: "seven_day",
			startedAt,
			resetsAt: closedAt,
			grantType: "natural",
		});

		const closedOk = await ledger.closeAndValue(opened, closedAt);
		expect(closedOk).toBe(true);

		expect(pricingCalls).toHaveLength(1);
		const [closedWindow, accountName] = pricingCalls[0];
		expect(accountName).toBe("Primary account");
		expect(closedWindow.id).toBe(opened.id);
		expect(closedWindow.closedAt).toBe(closedAt);
		expect(closedWindow.valueUsd).toBe(0);
	});

	it("falls back to the accountId when no accounts row exists", async () => {
		// No seedAccount call — dbOps.getAccount returns null for an unknown id.
		const { service, pricingCalls } = fakePricingAlertSink();
		const ledger = new UsageWindowLedger(dbOps, service);

		const startedAt = Date.parse("2026-08-10T00:00:00Z");
		const closedAt = startedAt + 7 * DAY_MS;
		const opened = await dbOps.openUsageWindow({
			accountId: ACCOUNT_ID,
			windowKey: "seven_day",
			startedAt,
			resetsAt: closedAt,
			grantType: "natural",
		});

		await ledger.closeAndValue(opened, closedAt);

		expect(pricingCalls).toHaveLength(1);
		expect(pricingCalls[0][1]).toBe(ACCOUNT_ID);
	});

	it("does not invoke alertService on a no-op close (window already closed)", async () => {
		await seedAccount(dbOps, { id: ACCOUNT_ID, name: "Primary account" });
		const { service, pricingCalls } = fakePricingAlertSink();
		const ledger = new UsageWindowLedger(dbOps, service);

		const startedAt = Date.parse("2026-08-10T00:00:00Z");
		const closedAt = startedAt + 7 * DAY_MS;
		const opened = await dbOps.openUsageWindow({
			accountId: ACCOUNT_ID,
			windowKey: "seven_day",
			startedAt,
			resetsAt: closedAt,
			grantType: "natural",
		});

		const firstClose = await ledger.closeAndValue(opened, closedAt);
		expect(firstClose).toBe(true);
		// Second close of the same already-closed window is a no-op
		// (UsageWindowsRepository.closeWindow guards on closed_at IS NULL).
		const secondClose = await ledger.closeAndValue(opened, closedAt + 1_000);
		expect(secondClose).toBe(false);

		expect(pricingCalls).toHaveLength(1);
	});

	it("isolates an alertService failure from the close path — closeAndValue still succeeds and does not throw", async () => {
		await seedAccount(dbOps, { id: ACCOUNT_ID, name: "Primary account" });
		const { service, pricingCalls } = fakePricingAlertSink(async () => {
			throw new Error("boom: pricing evaluation exploded");
		});
		const ledger = new UsageWindowLedger(dbOps, service);

		const startedAt = Date.parse("2026-08-10T00:00:00Z");
		const closedAt = startedAt + 7 * DAY_MS;
		const opened = await dbOps.openUsageWindow({
			accountId: ACCOUNT_ID,
			windowKey: "seven_day",
			startedAt,
			resetsAt: closedAt,
			grantType: "natural",
		});

		let closedOk: boolean | undefined;
		await expect(
			(async () => {
				closedOk = await ledger.closeAndValue(opened, closedAt);
			})(),
		).resolves.toBeUndefined();

		expect(closedOk).toBe(true);
		expect(pricingCalls).toHaveLength(1);

		// The window itself is genuinely closed in the DB despite the alert
		// failure — the failure isolation must not roll back or skip the close.
		const windows = await dbOps.listUsageWindows({ accountId: ACCOUNT_ID });
		expect(windows[0]?.closedAt).toBe(closedAt);
	});

	it("does not require an alertService at all (backward compatible)", async () => {
		const ledger = new UsageWindowLedger(dbOps);
		const startedAt = Date.parse("2026-08-10T00:00:00Z");
		const closedAt = startedAt + 7 * DAY_MS;
		const opened = await dbOps.openUsageWindow({
			accountId: ACCOUNT_ID,
			windowKey: "seven_day",
			startedAt,
			resetsAt: closedAt,
			grantType: "natural",
		});
		await expect(ledger.closeAndValue(opened, closedAt)).resolves.toBe(true);
	});
});

describe("UsageWindowLedger real pricing table sanity", () => {
	it("gpt-5.6-terra is actually priced at 2.0/0.2/12 per 1M in LIST_PRICE_ERAS as of this test's fixtures", () => {
		// Guards the (g) fixture above against LIST_PRICE_ERAS drifting without
		// the hand-computed expectations being updated to match.
		const eras = LIST_PRICE_ERAS["gpt-5.6-terra"];
		expect(eras).toBeDefined();
		const era = eras?.[eras.length - 1];
		expect(era?.inputPerM).toBe(2.0);
		expect(era?.cacheReadPerM).toBe(0.2);
		expect(era?.outputPerM).toBe(12.0);
	});
});

// ---------------------------------------------------------------------------
// Sliding placeholder resets. Live pattern observed 2026-08-24 on all three
// codex Pro accounts: after the provider cuts an account to 0%, every poll
// reports utilization 0 with resets_at = poll_time + 7d EXACTLY, sliding
// forward until first usage anchors the real window (pro-secondary idled
// 00:44->20:39 UTC that way). Without the placeholder guard the accumulated
// slide drifts past the 120s cluster tolerance every ~2-3 polls and the
// ledger churns a close+open each time — junk windows that poison the
// value-drop alert's priors median.
// ---------------------------------------------------------------------------
describe("UsageWindowLedger sliding placeholder resets", () => {
	let dbOps: DatabaseOperations;
	let ledger: UsageWindowLedger;

	beforeEach(() => {
		dbOps = new DatabaseOperations(":memory:", { walMode: false });
		ledger = new UsageWindowLedger(dbOps);
	});

	afterEach(async () => {
		await dbOps.dispose();
	});

	it("does not churn windows while an idle account's resets_at slides", async () => {
		const t0 = Date.parse("2026-08-20T03:35:00Z");
		const liveResetsAt = t0 + 7 * DAY_MS;
		await ledger.observeSnapshot(ACCOUNT_ID, [sevenDay(100, liveResetsAt)], t0);

		// The cut: ~4 days later the account idles at 0% while resets_at
		// slides with each ~95s poll.
		const cut = Date.parse("2026-08-24T00:44:54Z");
		for (let i = 0; i < 6; i++) {
			const ts = cut + i * 95_000;
			await ledger.observeSnapshot(
				ACCOUNT_ID,
				[sevenDay(0, ts + 7 * DAY_MS)],
				ts,
			);
		}

		const windows = await dbOps.listUsageWindows({ accountId: ACCOUNT_ID });
		expect(windows).toHaveLength(1);
		expect(windows[0].closedAt).toBeNull();
		expect(windows[0].resetsAt).toBe(liveResetsAt);
	});

	it("anchors the new window at resets_at - 7d and classifies it early_reset once usage resumes", async () => {
		await seedAccount(dbOps, { id: ACCOUNT_ID, name: "acct" });
		const t0 = Date.parse("2026-08-20T03:35:00Z");
		const oldResetsAt = t0 + 7 * DAY_MS;
		await ledger.observeSnapshot(ACCOUNT_ID, [sevenDay(50, oldResetsAt)], t0);

		// Usage inside the old window: 1M input of gpt-5.6-terra = $2.00 list.
		await seedRequest(dbOps, {
			id: "req-old",
			timestamp: t0 + 60 * 60 * 1000,
			model: "gpt-5.6-terra",
			inputTokens: 1_000_000,
		});

		// Idle slide phase — every snapshot skipped as a placeholder.
		const cut = Date.parse("2026-08-24T00:44:54Z");
		for (let i = 0; i < 3; i++) {
			const ts = cut + i * 95_000;
			await ledger.observeSnapshot(
				ACCOUNT_ID,
				[sevenDay(0, ts + 7 * DAY_MS)],
				ts,
			);
		}

		// First usage at 18:30:44 anchors resets_at = first_use + 7d; the poll
		// only notices at 18:52. A request inside the 18:30->18:52 gap must be
		// attributed to the NEW window, not the old one.
		const anchor = Date.parse("2026-08-24T18:30:44Z");
		const poll = Date.parse("2026-08-24T18:52:20Z");
		await seedRequest(dbOps, {
			id: "req-new",
			timestamp: anchor + 5 * 60 * 1000,
			model: "gpt-5.6-terra",
			inputTokens: 1_000_000,
		});
		await ledger.observeSnapshot(
			ACCOUNT_ID,
			[sevenDay(1, anchor + 7 * DAY_MS)],
			poll,
		);

		const windows = await dbOps.listUsageWindows({ accountId: ACCOUNT_ID });
		expect(windows).toHaveLength(2);
		const closed = windows.find((w) => w.resetsAt === oldResetsAt);
		const opened = windows.find((w) => w.resetsAt === anchor + 7 * DAY_MS);
		expect(closed?.closedAt).toBe(poll);
		// Value cut at the anchor, not the poll: req-new is excluded.
		expect(closed?.valueUsd).toBeCloseTo(2.0, 10);
		expect(opened?.grantType).toBe("early_reset");
		expect(opened?.startedAt).toBe(anchor);
	});

	it("still processes a genuine zero-utilization window whose resets_at is not a now+7d placeholder", async () => {
		const t0 = Date.parse("2026-08-20T03:35:00Z");
		const liveResetsAt = t0 + 7 * DAY_MS;
		await ledger.observeSnapshot(ACCOUNT_ID, [sevenDay(60, liveResetsAt)], t0);

		// 0% but with a FIXED resets_at well short of now+7d (e.g. a provider
		// stamping calendar boundaries): must close/reopen normally rather
		// than be mistaken for a pending placeholder.
		const t1 = t0 + 2 * DAY_MS;
		const fixedResetsAt = t1 + 4 * DAY_MS;
		await ledger.observeSnapshot(ACCOUNT_ID, [sevenDay(0, fixedResetsAt)], t1);

		const windows = await dbOps.listUsageWindows({ accountId: ACCOUNT_ID });
		expect(windows).toHaveLength(2);
	});
});

describe("UsageWindowLedger generation fence", () => {
	let dbOps: DatabaseOperations;

	beforeEach(() => {
		dbOps = new DatabaseOperations(":memory:", { walMode: false });
	});

	afterEach(async () => {
		await dbOps.dispose();
	});

	it("does not open a ledger row when the account is replaced after getOpenUsageWindow resolves", async () => {
		const generationA = 100;
		const generationB = 200;
		await seedAccount(dbOps, {
			id: ACCOUNT_ID,
			name: "generation A",
			createdAt: generationA,
		});
		const ledger = new UsageWindowLedger(dbOps);
		const original = dbOps.getOpenUsageWindow.bind(dbOps);
		let replaced = false;
		const getOpen = spyOn(dbOps, "getOpenUsageWindow").mockImplementation(
			async (...args) => {
				const open = await original(...args);
				if (!replaced) {
					replaced = true;
					await dbOps
						.getAdapter()
						.run("DELETE FROM accounts WHERE id = ?", [ACCOUNT_ID]);
					await dbOps
						.getAdapter()
						.run(
							"INSERT INTO accounts (id, name, created_at) VALUES (?, ?, ?)",
							[ACCOUNT_ID, "generation B", generationB],
						);
				}
				return open;
			},
		);
		try {
			const now = Date.parse("2026-08-25T00:00:00Z");
			await ledger.observeSnapshot(
				ACCOUNT_ID,
				[sevenDay(20, now + 7 * DAY_MS)],
				now,
				generationA,
			);
		} finally {
			getOpen.mockRestore();
		}
		expect(replaced).toBe(true);
		expect(await dbOps.listUsageWindows({ accountId: ACCOUNT_ID })).toEqual([]);
	});
});

describe("UsageWindowLedger.revalueStaleClosedWindows", () => {
	let dbOps: DatabaseOperations;

	beforeEach(() => {
		dbOps = new DatabaseOperations(":memory:", { walMode: false });
	});

	afterEach(async () => {
		await dbOps.dispose();
	});

	const STARTED_AT = Date.parse("2026-09-01T00:00:00Z");
	const TERRA = "gpt-5.6-terra"; // 2.0 / 0.2 / 12.0 per 1M
	const LUNA = "gpt-5.6-luna"; // 0.2 / 0.02 / 1.2 per 1M

	function entry(
		tokens: { input?: number; cacheRead?: number; output?: number },
		valueUsd: number | null,
		longContext?: {
			requestCount: number;
			inputTokens: number;
			cacheReadInputTokens: number;
			cacheCreationInputTokens: number;
			outputTokens: number;
		},
	) {
		return {
			...(longContext ? { longContext } : {}),
			requestCount: 2,
			inputTokens: tokens.input ?? 0,
			cacheReadInputTokens: tokens.cacheRead ?? 0,
			cacheCreationInputTokens: 0,
			outputTokens: tokens.output ?? 0,
			valueUsd,
		};
	}

	const TOTALS_FIELDS = [
		"requestCount",
		"inputTokens",
		"cacheReadInputTokens",
		"cacheCreationInputTokens",
		"outputTokens",
	] as const;

	/** Seeds a closed window straight through the repository, bypassing the
	 * ledger, so its stored version/values can be arbitrarily stale. */
	async function seedClosed(opts: {
		startedAt?: number;
		resetsAt: number;
		breakdown: Record<string, ReturnType<typeof entry>> | null;
		valueUsd: number;
		unpricedTokens?: number;
		version: string | null;
		totals?: Partial<Record<(typeof TOTALS_FIELDS)[number], number>>;
		close?: boolean;
	}): Promise<UsageWindow> {
		const opened = await dbOps.openUsageWindow({
			accountId: ACCOUNT_ID,
			windowKey: "seven_day",
			startedAt: opts.startedAt ?? STARTED_AT,
			resetsAt: opts.resetsAt,
			grantType: "natural",
		});
		if (opts.close === false) return opened;
		const values = Object.values(opts.breakdown ?? {});
		const sum = (f: (e: ReturnType<typeof entry>) => number) =>
			values.reduce((a, e) => a + f(e), 0);
		await dbOps.closeUsageWindow(opened.id, {
			closedAt: opts.resetsAt,
			valueUsd: opts.valueUsd,
			inputTokens: opts.totals?.inputTokens ?? sum((e) => e.inputTokens),
			cacheReadInputTokens:
				opts.totals?.cacheReadInputTokens ?? sum((e) => e.cacheReadInputTokens),
			cacheCreationInputTokens:
				opts.totals?.cacheCreationInputTokens ??
				sum((e) => e.cacheCreationInputTokens),
			outputTokens: opts.totals?.outputTokens ?? sum((e) => e.outputTokens),
			requestCount: opts.totals?.requestCount ?? sum((e) => e.requestCount),
			modelBreakdown: opts.breakdown,
			unpricedTokens: opts.unpricedTokens ?? 0,
			projectionVersion: opts.version,
			pointsUsed: null,
			counterResets: null,
		});
		return opened;
	}

	async function reload(id: string): Promise<UsageWindow> {
		const all = await dbOps.listUsageWindows({ accountId: ACCOUNT_ID });
		const found = all.find((w) => w.id === id);
		if (!found) throw new Error("window vanished");
		return found;
	}

	const terraTokens = {
		input: 1_000_000,
		cacheRead: 1_000_000,
		output: 100_000,
	};
	// 2.0 + 0.2 + 1.2 = 3.4
	const TERRA_CURRENT = 3.4;
	const lunaTokens = { input: 500_000, output: 50_000 };
	// 0.1 + 0.06 = 0.16
	const LUNA_VALUE = (500_000 * 0.2 + 50_000 * 1.2) / 1_000_000;

	it("re-prices a stale-version window at current eras and only touches the changed model", async () => {
		const w = await seedClosed({
			resetsAt: STARTED_AT + 7 * DAY_MS,
			breakdown: {
				[TERRA]: entry(terraTokens, 9.99), // stale rate
				[LUNA]: entry(lunaTokens, LUNA_VALUE),
			},
			valueUsd: 9.99 + LUNA_VALUE,
			version: "old-version",
		});
		const ledger = new UsageWindowLedger(dbOps);
		const summary = await ledger.revalueStaleClosedWindows();

		expect(summary.scanned).toBe(1);
		expect(summary.stamped).toBe(1);
		expect(summary.valueChanged).toBe(1);
		expect(summary.skipped).toBe(0);
		expect(summary.valueDeltaUsd).toBeCloseTo(TERRA_CURRENT - 9.99, 9);

		const after = await reload(w.id);
		expect(after.valueUsd).toBeCloseTo(TERRA_CURRENT + LUNA_VALUE, 9);
		const breakdown = after.modelBreakdown as Record<
			string,
			ReturnType<typeof entry>
		>;
		expect(breakdown[TERRA].valueUsd).toBeCloseTo(TERRA_CURRENT, 9);
		expect(breakdown[LUNA]).toEqual(entry(lunaTokens, LUNA_VALUE));
		expect(after.unpricedTokens).toBe(0);
		expect(after.projectionVersion).toBe(VALUE_PRICING_VERSION);
		expect(after.closedAt).toBe(w.resetsAt);
	});

	const HAIKU = CLAUDE_MODEL_IDS.HAIKU_5_5;
	const HAIKU_LONG = {
		requestCount: 1,
		inputTokens: 150_000,
		cacheReadInputTokens: 0,
		cacheCreationInputTokens: 0,
		outputTokens: 10_000,
	};

	it("pro-gate r1 P1: revaluation reproduces the long-context tier from the stored subset", async () => {
		const w = await seedClosed({
			resetsAt: STARTED_AT + 7 * DAY_MS,
			breakdown: {
				[HAIKU]: {
					...entry({ input: 150_000, output: 10_000 }, 0.02, HAIKU_LONG),
					requestCount: 1,
				},
			},
			valueUsd: 0.02,
			version: "old-version",
		});
		const summary = await new UsageWindowLedger(
			dbOps,
		).revalueStaleClosedWindows();
		expect(summary).toMatchObject({ stamped: 1, valueChanged: 1, skipped: 0 });
		const after = await reload(w.id);
		expect(after.valueUsd).toBeCloseTo(0.1, 10);
		expect(after.unpricedTokens).toBe(0);
	});

	// A model with a tier is never newly priced at base rates without the
	// split; a figure already stored outlives that refusal.
	it.each([
		["leaves an unpriced tiered model unpriced", null, 0, 160_000],
		["keeps a tiered model's stored figure", 0.02, 0.02, 0],
	] as const)("revaluing a breakdown stored before the split %s", async (_name, stored, expected, unpriced) => {
		const w = await seedClosed({
			resetsAt: STARTED_AT + 7 * DAY_MS,
			breakdown: {
				[HAIKU]: {
					...entry({ input: 150_000, output: 10_000 }, stored),
					requestCount: 1,
				},
			},
			valueUsd: stored ?? 0,
			unpricedTokens: stored === null ? 160_000 : 0,
			version: "old-version",
		});
		const summary = await new UsageWindowLedger(
			dbOps,
		).revalueStaleClosedWindows();
		expect(summary).toMatchObject({ stamped: 1, skipped: 0 });
		const after = await reload(w.id);
		expect(after.valueUsd).toBe(expected);
		expect(after.unpricedTokens).toBe(unpriced);
		const breakdown = after.modelBreakdown as Record<
			string,
			{ valueUsd: number | null }
		>;
		expect(breakdown[HAIKU].valueUsd).toBe(stored);
	});

	it("pro-gate r1 P1: revaluation rejects a malformed longContext as a malformed breakdown", async () => {
		const w = await seedClosed({
			resetsAt: STARTED_AT + 7 * DAY_MS,
			breakdown: {
				[HAIKU]: {
					...entry({ input: 150_000, output: 10_000 }, 0.02),
					requestCount: 1,
					longContext: "x",
				} as unknown as ReturnType<typeof entry>,
			},
			valueUsd: 0.02,
			version: "old-version",
		});
		const summary = await new UsageWindowLedger(
			dbOps,
		).revalueStaleClosedWindows();
		expect(summary).toMatchObject({ scanned: 1, stamped: 0, skipped: 1 });
		const after = await reload(w.id);
		expect(after.valueUsd).toBe(0.02);
		expect(after.projectionVersion).toBe("old-version");
	});

	it("leaves a window already at the current version untouched", async () => {
		const w = await seedClosed({
			resetsAt: STARTED_AT + 7 * DAY_MS,
			breakdown: { [TERRA]: entry(terraTokens, 9.99) },
			valueUsd: 9.99,
			version: VALUE_PRICING_VERSION,
		});
		const summary = await new UsageWindowLedger(
			dbOps,
		).revalueStaleClosedWindows();
		expect(summary.scanned).toBe(0);
		expect((await reload(w.id)).valueUsd).toBe(9.99);
	});

	it("leaves open windows untouched", async () => {
		const w = await seedClosed({
			resetsAt: STARTED_AT + 7 * DAY_MS,
			breakdown: null,
			valueUsd: 0,
			version: null,
			close: false,
		});
		// A closed-only invariant, not a data one: give the open row a stale
		// version and a breakdown so only the closed_at filter can exclude it.
		await dbOps
			.getAdapter()
			.run(
				"UPDATE usage_windows SET model_breakdown = ?, projection_version = ? WHERE id = ?",
				[JSON.stringify({ [TERRA]: entry(terraTokens, 9.99) }), "old", w.id],
			);
		const summary = await new UsageWindowLedger(
			dbOps,
		).revalueStaleClosedWindows();
		expect(summary.scanned).toBe(0);
		const after = await reload(w.id);
		expect(after.closedAt).toBeNull();
		expect(after.projectionVersion).toBe("old");
	});

	it("treats a NULL projection_version as stale and is idempotent on a second run", async () => {
		const w = await seedClosed({
			resetsAt: STARTED_AT + 7 * DAY_MS,
			breakdown: { [TERRA]: entry(terraTokens, 9.99) },
			valueUsd: 9.99,
			version: null,
		});
		const ledger = new UsageWindowLedger(dbOps);
		const first = await ledger.revalueStaleClosedWindows();
		expect(first.stamped).toBe(1);
		const afterFirst = await reload(w.id);
		expect(afterFirst.projectionVersion).toBe(VALUE_PRICING_VERSION);

		const second = await ledger.revalueStaleClosedWindows();
		expect(second).toMatchObject({
			scanned: 0,
			stamped: 0,
			valueChanged: 0,
			skipped: 0,
			valueDeltaUsd: 0,
		});
		expect(await reload(w.id)).toEqual(afterFirst);
	});

	for (const field of TOTALS_FIELDS) {
		it(`skips a window whose stored ${field} disagrees with its breakdown`, async () => {
			const w = await seedClosed({
				resetsAt: STARTED_AT + 7 * DAY_MS,
				breakdown: { [TERRA]: entry(terraTokens, 9.99) },
				valueUsd: 9.99,
				version: "old-version",
				totals: { [field]: 123 },
			});
			const summary = await new UsageWindowLedger(
				dbOps,
			).revalueStaleClosedWindows();
			expect(summary).toMatchObject({ scanned: 1, stamped: 0, skipped: 1 });
			const after = await reload(w.id);
			expect(after.valueUsd).toBe(9.99);
			expect(after.projectionVersion).toBe("old-version");
		});
	}

	it("keeps going past unreadable, mismatched and malformed windows", async () => {
		// Listed in resets_at order: the three bad windows come before the
		// valid one, so a skip that ended the pass would leave it stale.
		const unreadable = await seedClosed({
			resetsAt: STARTED_AT + 7 * DAY_MS,
			breakdown: { [TERRA]: entry(terraTokens, 9.99) },
			valueUsd: 9.99,
			version: "old-version",
		});
		await dbOps
			.getAdapter()
			.run("UPDATE usage_windows SET model_breakdown = ? WHERE id = ?", [
				"{not json",
				unreadable.id,
			]);
		const mismatched = await seedClosed({
			resetsAt: STARTED_AT + 8 * DAY_MS,
			breakdown: { [TERRA]: entry(terraTokens, 9.99) },
			valueUsd: 9.99,
			version: "old-version",
			totals: { outputTokens: 123 },
		});
		const malformed = await seedClosed({
			resetsAt: STARTED_AT + 9 * DAY_MS,
			breakdown: {
				[TERRA]: { requestCount: "x" } as unknown as ReturnType<typeof entry>,
			},
			valueUsd: 9.99,
			version: "old-version",
			totals: { inputTokens: 0, requestCount: 0 },
		});
		const valid = await seedClosed({
			resetsAt: STARTED_AT + 10 * DAY_MS,
			breakdown: { [TERRA]: entry(terraTokens, 9.99) },
			valueUsd: 9.99,
			version: "old-version",
		});

		const summary = await new UsageWindowLedger(
			dbOps,
		).revalueStaleClosedWindows();
		expect(summary).toMatchObject({
			scanned: 4,
			stamped: 1,
			valueChanged: 1,
			skipped: 3,
		});
		expect(summary.valueDeltaUsd).toBeCloseTo(TERRA_CURRENT - 9.99, 9);
		const adapter = dbOps.getAdapter();
		const raw = await adapter.getMain<{
			model_breakdown: string;
			projection_version: string;
		}>(
			"SELECT model_breakdown, projection_version FROM usage_windows WHERE id = ?",
			[unreadable.id],
		);
		expect(raw).toEqual({
			model_breakdown: "{not json",
			projection_version: "old-version",
		});
		// reload() parses every row, so the corrupt one has to go first.
		await adapter.run("DELETE FROM usage_windows WHERE id = ?", [
			unreadable.id,
		]);
		const repriced = await reload(valid.id);
		expect(repriced.valueUsd).toBeCloseTo(TERRA_CURRENT, 9);
		expect(repriced.projectionVersion).toBe(VALUE_PRICING_VERSION);
		for (const id of [mismatched.id, malformed.id]) {
			const after = await reload(id);
			expect(after.valueUsd).toBe(9.99);
			expect(after.projectionVersion).toBe("old-version");
		}
	});

	it("skips a window whose write throws and re-prices the rest", async () => {
		const failing = await seedClosed({
			resetsAt: STARTED_AT + 7 * DAY_MS,
			breakdown: { [TERRA]: entry(terraTokens, 9.99) },
			valueUsd: 9.99,
			version: "old-version",
		});
		const next = await seedClosed({
			resetsAt: STARTED_AT + 8 * DAY_MS,
			breakdown: { [TERRA]: entry(terraTokens, 9.99) },
			valueUsd: 9.99,
			version: "old-version",
		});
		const realRevalue = dbOps.revalueClosedUsageWindow.bind(dbOps);
		const revalueSpy = spyOn(
			dbOps,
			"revalueClosedUsageWindow",
		).mockImplementation(async (id, input, expected) => {
			if (id === failing.id) throw new Error("disk I/O error");
			return realRevalue(id, input, expected);
		});
		try {
			const summary = await new UsageWindowLedger(
				dbOps,
			).revalueStaleClosedWindows();
			expect(summary).toMatchObject({ scanned: 2, stamped: 1, skipped: 1 });
		} finally {
			revalueSpy.mockRestore();
		}
		expect((await reload(failing.id)).projectionVersion).toBe("old-version");
		expect((await reload(next.id)).projectionVersion).toBe(
			VALUE_PRICING_VERSION,
		);
	});

	it("skips a window with a malformed breakdown entry", async () => {
		const w = await seedClosed({
			resetsAt: STARTED_AT + 7 * DAY_MS,
			breakdown: {
				[TERRA]: { requestCount: "x" } as unknown as ReturnType<typeof entry>,
			},
			valueUsd: 9.99,
			version: "old-version",
			totals: { inputTokens: 0, requestCount: 0 },
		});
		const summary = await new UsageWindowLedger(
			dbOps,
		).revalueStaleClosedWindows();
		expect(summary).toMatchObject({ scanned: 1, stamped: 0, skipped: 1 });
		expect((await reload(w.id)).projectionVersion).toBe("old-version");
	});

	/** Opens a fresh window after the seeded ones so closeAndValue can close it. */
	function openNext(resetsAt: number): Promise<UsageWindow> {
		return dbOps.openUsageWindow({
			accountId: ACCOUNT_ID,
			windowKey: "seven_day",
			startedAt: resetsAt - 7 * DAY_MS,
			resetsAt,
			grantType: "natural",
		});
	}

	async function countStaleClosed(): Promise<number> {
		const row = await dbOps.getAdapter().getMain<{ n: number }>(
			`SELECT COUNT(*) AS n FROM usage_windows
			 WHERE closed_at IS NOT NULL AND projection_version IS DISTINCT FROM ?`,
			[VALUE_PRICING_VERSION],
		);
		return Number(row?.n ?? -1);
	}

	it("holds a close's value-drop evaluation until the pass has finished", async () => {
		for (let day = 7; day <= 9; day++) {
			await seedClosed({
				resetsAt: STARTED_AT + day * DAY_MS,
				breakdown: { [TERRA]: entry(terraTokens, 9.99) },
				valueUsd: 9.99,
				version: "old-version",
			});
		}
		let markPaused = () => {};
		const paused = new Promise<void>((resolve) => {
			markPaused = resolve;
		});
		let release = () => {};
		const released = new Promise<void>((resolve) => {
			release = resolve;
		});
		const realRevalue = dbOps.revalueClosedUsageWindow.bind(dbOps);
		let writes = 0;
		const revalueSpy = spyOn(
			dbOps,
			"revalueClosedUsageWindow",
		).mockImplementation(async (id, input, expected) => {
			if (++writes === 2) {
				markPaused();
				await released;
			}
			return realRevalue(id, input, expected);
		});
		const staleAtEvaluation: number[] = [];
		const { service, pricingCalls } = fakePricingAlertSink(async () => {
			staleAtEvaluation.push(await countStaleClosed());
		});
		const ledger = new UsageWindowLedger(dbOps, service);
		try {
			const pass = ledger.revalueStaleClosedWindows();
			await paused;
			const next = await openNext(STARTED_AT + 10 * DAY_MS);
			const closing = ledger.closeAndValue(next, STARTED_AT + 10 * DAY_MS);
			await Bun.sleep(20);
			// The close itself is written; only its evaluation waits.
			expect((await reload(next.id)).closedAt).toBe(STARTED_AT + 10 * DAY_MS);
			expect(pricingCalls).toHaveLength(0);
			release();
			expect(await closing).toBe(true);
			expect((await pass).stamped).toBe(3);
		} finally {
			release();
			revalueSpy.mockRestore();
		}
		expect(pricingCalls).toHaveLength(1);
		expect(staleAtEvaluation).toEqual([0]);
	});

	it("still evaluates closes after a pass that failed outright", async () => {
		const listSpy = spyOn(
			dbOps,
			"listClosedWindowsNotAtProjectionVersion",
		).mockRejectedValue(new Error("database is locked"));
		const { service, pricingCalls } = fakePricingAlertSink();
		const ledger = new UsageWindowLedger(dbOps, service);
		try {
			await expect(ledger.revalueStaleClosedWindows()).rejects.toThrow(
				"database is locked",
			);
		} finally {
			listSpy.mockRestore();
		}
		const next = await openNext(STARTED_AT + 7 * DAY_MS);
		expect(await ledger.closeAndValue(next, STARTED_AT + 7 * DAY_MS)).toBe(
			true,
		);
		expect(pricingCalls).toHaveLength(1);
	});

	it("does not apply when projection_version changed between list and update", async () => {
		const w = await seedClosed({
			resetsAt: STARTED_AT + 7 * DAY_MS,
			breakdown: { [TERRA]: entry(terraTokens, 9.99) },
			valueUsd: 9.99,
			version: "old-version",
		});
		const realList = dbOps.listClosedWindowsNotAtProjectionVersion.bind(dbOps);
		const listSpy = spyOn(
			dbOps,
			"listClosedWindowsNotAtProjectionVersion",
		).mockImplementation(async (v: string) => {
			const rows = await realList(v);
			// A concurrent writer re-stamps the row after we listed it.
			await dbOps
				.getAdapter()
				.run("UPDATE usage_windows SET projection_version = ? WHERE id = ?", [
					"concurrent-version",
					w.id,
				]);
			return rows;
		});
		try {
			const summary = await new UsageWindowLedger(
				dbOps,
			).revalueStaleClosedWindows();
			expect(summary).toMatchObject({ scanned: 1, stamped: 0, skipped: 1 });
		} finally {
			listSpy.mockRestore();
		}
		const after = await reload(w.id);
		expect(after.valueUsd).toBe(9.99);
		expect(after.projectionVersion).toBe("concurrent-version");
	});

	it("fires no alert while re-pricing", async () => {
		await seedClosed({
			resetsAt: STARTED_AT + 7 * DAY_MS,
			breakdown: { [TERRA]: entry(terraTokens, 9.99) },
			valueUsd: 9.99,
			version: "old-version",
		});
		const { service, pricingCalls } = fakePricingAlertSink();
		const summary = await new UsageWindowLedger(
			dbOps,
			service,
		).revalueStaleClosedWindows();
		expect(summary.stamped).toBe(1);
		expect(pricingCalls).toHaveLength(0);
	});

	it("re-prices a production-shaped breakdown: empty-model entry, cache writes, key order", async () => {
		// Shaped like a real stored row: a zero-token "" entry with a null value
		// (requests that never resolved a model), Claude models with cache writes,
		// and a model at the stale Sonnet 5 $3/$15 era next to a current one.
		const unresolved = {
			requestCount: 25,
			inputTokens: 0,
			cacheReadInputTokens: 0,
			cacheCreationInputTokens: 0,
			outputTokens: 0,
			valueUsd: null,
		};
		const sonnet5Tokens = {
			requestCount: 10,
			inputTokens: 1_000_000,
			cacheReadInputTokens: 10_000_000,
			cacheCreationInputTokens: 200_000,
			outputTokens: 100_000,
		};
		// $3/$15 era: 3 + 3.0 + 0.75 + 1.5
		const SONNET5_STALE = 8.25;
		// $2/$10 era: 2 + 2.0 + 0.5 + 1.0
		const SONNET5_CURRENT = 5.5;
		const opusTokens = {
			requestCount: 4,
			inputTokens: 200_000,
			cacheReadInputTokens: 3_000_000,
			cacheCreationInputTokens: 50_000,
			outputTokens: 40_000,
		};
		const opusValue = priceTokensAtListPrice(
			CLAUDE_MODEL_IDS.OPUS_5,
			STARTED_AT,
			opusTokens,
		);
		if (opusValue === null) throw new Error("Opus 5 must be priced");
		const w = await seedClosed({
			resetsAt: STARTED_AT + 7 * DAY_MS,
			breakdown: {
				"": unresolved,
				[CLAUDE_MODEL_IDS.OPUS_5]: { ...opusTokens, valueUsd: opusValue },
				[CLAUDE_MODEL_IDS.SONNET_5]: {
					...sonnet5Tokens,
					valueUsd: SONNET5_STALE,
				},
			},
			valueUsd: opusValue + SONNET5_STALE,
			version: "2026-09-01.1",
		});

		const summary = await new UsageWindowLedger(
			dbOps,
		).revalueStaleClosedWindows();
		expect(summary).toMatchObject({ stamped: 1, valueChanged: 1, skipped: 0 });
		expect(summary.valueDeltaUsd).toBeCloseTo(
			SONNET5_CURRENT - SONNET5_STALE,
			9,
		);

		const after = await reload(w.id);
		expect(after.valueUsd).toBeCloseTo(opusValue + SONNET5_CURRENT, 9);
		expect(after.unpricedTokens).toBe(0);
		expect(after.projectionVersion).toBe(VALUE_PRICING_VERSION);
		const breakdown = after.modelBreakdown as Record<
			string,
			ReturnType<typeof entry>
		>;
		expect(Object.keys(breakdown)).toEqual([
			"",
			CLAUDE_MODEL_IDS.OPUS_5,
			CLAUDE_MODEL_IDS.SONNET_5,
		]);
		expect(breakdown[""]).toEqual(unresolved);
		expect(breakdown[CLAUDE_MODEL_IDS.OPUS_5]).toEqual({
			...opusTokens,
			valueUsd: opusValue,
		});
		expect(breakdown[CLAUDE_MODEL_IDS.SONNET_5]).toEqual({
			...sonnet5Tokens,
			valueUsd: expect.closeTo(SONNET5_CURRENT, 9),
		});
	});

	it.each([
		{ model: TERRA, tokens: entry(terraTokens, null), expected: TERRA_CURRENT },
		{
			model: "gpt-6.2-astra",
			tokens: {
				...entry(
					{ input: 1_000_000, cacheRead: 1_000_000, output: 1_000_000 },
					null,
				),
				cacheCreationInputTokens: 1_000_000,
			},
			expected: 58.4,
		},
		{
			model: "gpt-6.2-sol",
			tokens: {
				...entry(
					{ input: 1_000_000, cacheRead: 1_000_000, output: 1_000_000 },
					null,
				),
				cacheCreationInputTokens: 1_000_000,
			},
			expected: 14.6,
		},
	])("revalues previously unpriced $model from its stored breakdown", async ({
		model,
		tokens,
		expected,
	}) => {
		// This window opens before GPT-6.2 launches, but closes after it.
		const startedAt = Date.parse("2026-11-16T00:00:00Z");
		const unpriced =
			tokens.inputTokens +
			tokens.cacheReadInputTokens +
			tokens.cacheCreationInputTokens +
			tokens.outputTokens;
		const w = await seedClosed({
			startedAt,
			resetsAt: startedAt + 7 * DAY_MS,
			breakdown: {
				[model]: tokens,
				[LUNA]: entry(lunaTokens, LUNA_VALUE),
			},
			valueUsd: LUNA_VALUE,
			unpricedTokens: unpriced,
			version: "2026-11-10.2",
		});
		const ledger = new UsageWindowLedger(dbOps);
		const summary = await ledger.revalueStaleClosedWindows();
		expect(summary).toMatchObject({ stamped: 1, valueChanged: 1, skipped: 0 });
		expect(summary.valueDeltaUsd).toBeCloseTo(expected, 9);
		const after = await reload(w.id);
		expect(after.unpricedTokens).toBe(0);
		expect(after.valueUsd).toBeCloseTo(expected + LUNA_VALUE, 9);
		expect(after.projectionVersion).toBe(VALUE_PRICING_VERSION);
		const breakdown = after.modelBreakdown as Record<
			string,
			ReturnType<typeof entry>
		>;
		expect(breakdown[model]).toEqual({
			...tokens,
			valueUsd: expect.closeTo(expected, 9),
		});
		expect(breakdown[LUNA]).toEqual(entry(lunaTokens, LUNA_VALUE));
		expect(await ledger.revalueStaleClosedWindows()).toMatchObject({
			scanned: 0,
			stamped: 0,
			valueChanged: 0,
		});
		expect(await reload(w.id)).toEqual(after);
	});

	const OPUS_NEW = "claude-opus-9-9";
	const SONNET_NEW = "claude-sonnet-9-9";
	/** A catalogue that knows only `models`, at 2.0 in / 10 out per 1M. */
	function catalogueKnows(...models: string[]) {
		registerListPriceResolver((model) =>
			models.includes(model)
				? { sinceMs: 0, inputPerM: 2, cacheReadPerM: 0.1, outputPerM: 10 }
				: null,
		);
	}
	/** 500k in and 50k out at `catalogueKnows` rates. */
	const NEW_VALUE = 1.5;

	it.each([
		["a retry at the current version", VALUE_PRICING_VERSION],
		["a version bump", "old-version"],
	])("keeps a stored catalogue price through %s", async (_name, version) => {
		const w = await seedClosed({
			resetsAt: STARTED_AT + 7 * DAY_MS,
			breakdown: {
				[OPUS_NEW]: entry(lunaTokens, 5),
				[SONNET_NEW]: entry(lunaTokens, null),
			},
			valueUsd: 5,
			unpricedTokens: 550_000,
			version,
		});
		// Opus has left the catalogue; Sonnet has arrived.
		catalogueKnows(SONNET_NEW);
		try {
			await new UsageWindowLedger(dbOps).revalueStaleClosedWindows();
		} finally {
			registerListPriceResolver(null);
		}
		const after = await reload(w.id);
		expect(after.valueUsd).toBeCloseTo(5 + NEW_VALUE, 9);
		expect(after.unpricedTokens).toBe(0);
		expect(after.projectionVersion).toBe(VALUE_PRICING_VERSION);
	});

	it("does not move a catalogue price to the catalogue's new rates", async () => {
		const w = await seedClosed({
			resetsAt: STARTED_AT + 7 * DAY_MS,
			breakdown: { [OPUS_NEW]: entry(lunaTokens, 5) },
			valueUsd: 5,
			version: "old-version",
		});
		catalogueKnows(OPUS_NEW);
		try {
			await new UsageWindowLedger(dbOps).revalueStaleClosedWindows();
		} finally {
			registerListPriceResolver(null);
		}
		expect((await reload(w.id)).valueUsd).toBe(5);
	});

	it("never replaces a stored hand price with no price", async () => {
		const w = await seedClosed({
			startedAt: Date.parse("2026-05-01T00:00:00Z"), // before every era
			resetsAt: STARTED_AT + 7 * DAY_MS,
			breakdown: { [TERRA]: entry(terraTokens, 9.99) },
			valueUsd: 9.99,
			version: "old-version",
		});
		await new UsageWindowLedger(dbOps).revalueStaleClosedWindows();
		const after = await reload(w.id);
		expect(after.valueUsd).toBe(9.99);
		expect(after.unpricedTokens).toBe(0);
	});

	it("does not overwrite a breakdown replaced while it was pricing", async () => {
		const w = await seedClosed({
			resetsAt: STARTED_AT + 7 * DAY_MS,
			breakdown: { [TERRA]: entry(terraTokens, 9.99) },
			valueUsd: 9.99,
			version: "old-version",
		});
		const replaced = JSON.stringify({ [LUNA]: entry(lunaTokens, 1) });
		const realRevalue = dbOps.revalueClosedUsageWindow.bind(dbOps);
		const revalueSpy = spyOn(
			dbOps,
			"revalueClosedUsageWindow",
		).mockImplementation(async (id, input, expected) => {
			await dbOps
				.getAdapter()
				.run("UPDATE usage_windows SET model_breakdown = ? WHERE id = ?", [
					replaced,
					id,
				]);
			return realRevalue(id, input, expected);
		});
		try {
			expect(
				await new UsageWindowLedger(dbOps).revalueStaleClosedWindows(),
			).toMatchObject({ stamped: 0, skipped: 1 });
		} finally {
			revalueSpy.mockRestore();
		}
		expect(JSON.stringify((await reload(w.id)).modelBreakdown)).toBe(replaced);
	});

	it("retries at startup once the catalogue has loaded", async () => {
		const w = await seedClosed({
			resetsAt: STARTED_AT + 7 * DAY_MS,
			breakdown: { [OPUS_NEW]: entry(lunaTokens, null) },
			valueUsd: 0,
			unpricedTokens: 550_000,
			version: "old-version",
		});
		let loaded = false;
		registerListPriceResolver(() =>
			loaded
				? { sinceMs: 0, inputPerM: 2, cacheReadPerM: 0.1, outputPerM: 10 }
				: null,
		);
		try {
			await new UsageWindowLedger(dbOps).revalueAtStartup(async () => {
				loaded = true;
			});
		} finally {
			registerListPriceResolver(null);
		}
		expect((await reload(w.id)).valueUsd).toBeCloseTo(NEW_VALUE, 9);
	});

	it("retries unpriced tokens at the current version once a price exists", async () => {
		const model = "claude-opus-9-9";
		const w = await seedClosed({
			resetsAt: STARTED_AT + 7 * DAY_MS,
			breakdown: { [model]: entry(lunaTokens, null) },
			valueUsd: 0,
			unpricedTokens: 550_000,
			version: VALUE_PRICING_VERSION,
		});
		const ledger = new UsageWindowLedger(dbOps);
		// Still unpriceable: nothing is rewritten or counted.
		expect(await ledger.revalueStaleClosedWindows()).toMatchObject({
			scanned: 0,
			stamped: 0,
		});

		registerListPriceResolver(() => ({
			sinceMs: 0,
			inputPerM: 4,
			cacheReadPerM: 0.2,
			outputPerM: 20,
		}));
		try {
			expect(await ledger.revalueStaleClosedWindows()).toMatchObject({
				scanned: 1,
				stamped: 1,
				valueChanged: 1,
			});
		} finally {
			registerListPriceResolver(null);
		}
		const after = await reload(w.id);
		expect(after.unpricedTokens).toBe(0);
		expect(after.valueUsd).toBeCloseTo(3, 9);
	});
});

describe("UsageWindowLedger limit cycles", () => {
	let dbOps: DatabaseOperations;
	const T0 = Date.parse("2026-09-01T00:00:00Z");
	const RESETS_A = T0 + 7 * DAY_MS;
	const RESETS_B = RESETS_A + 7 * DAY_MS;

	beforeEach(() => {
		dbOps = new DatabaseOperations(":memory:", { walMode: false });
	});

	afterEach(async () => {
		await dbOps.dispose();
	});

	/** Writes a poll the way the poller does: snapshot row, then the ledger. */
	async function poll(
		ledger: UsageWindowLedger,
		at: number,
		utilization: number,
		resetsAtMs: number,
	): Promise<void> {
		const windows = [sevenDay(utilization, resetsAtMs)];
		await dbOps
			.getUsageHistoryRepository()
			.recordSnapshot(ACCOUNT_ID, windows, at);
		await ledger.observeSnapshot(ACCOUNT_ID, windows, at);
	}

	const closedWindows = async () =>
		(await dbOps.listUsageWindows({ accountId: ACCOUNT_ID })).filter(
			(w) => w.closedAt !== null,
		);

	/** A reading of the previous window, so the account's retained history
	 * reaches back past the start of the window under test. */
	async function coverWindowStart() {
		await dbOps
			.getUsageHistoryRepository()
			.recordSnapshot(ACCOUNT_ID, [sevenDay(95, T0)], T0 - 60_000);
	}

	it("records points and resets from the readings of the window when it closes", async () => {
		const ledger = new UsageWindowLedger(dbOps);
		await coverWindowStart();
		const readings = [10, 40, 80, 100, 3, 5, 9, 12, 30, 70];
		for (const [i, utilization] of readings.entries()) {
			await poll(ledger, T0 + (i + 1) * 60_000, utilization, RESETS_A);
		}
		// The poll that sees the next window: its reading belongs to RESETS_B.
		await poll(ledger, T0 + 11 * 60_000, 2, RESETS_B);

		const [closed] = await closedWindows();
		expect(closed.resetsAt).toBe(RESETS_A);
		expect(closed.counterResets).toBe(1);
		// 100 for the first cycle, then 70 - 3 from the new baseline.
		expect(closed.pointsUsed).toBe(167);
	});

	it("closes with NULL limit cycles when the readings cannot be read", async () => {
		const ledger = new UsageWindowLedger(dbOps);
		await poll(ledger, T0 + 60_000, 10, RESETS_A);
		await poll(ledger, T0 + 120_000, 50, RESETS_A);
		const read = spyOn(dbOps, "getUsageWindowReadings").mockRejectedValue(
			new Error("readings unavailable"),
		);
		try {
			await poll(ledger, T0 + 180_000, 2, RESETS_B);
		} finally {
			read.mockRestore();
		}
		const [closed] = await closedWindows();
		expect(closed.resetsAt).toBe(RESETS_A);
		expect(closed.pointsUsed).toBeNull();
		expect(closed.counterResets).toBeNull();
		expect(closed.valueUsd).not.toBeNull();
	});

	it("closes with NULL limit cycles when the window has no readings", async () => {
		const ledger = new UsageWindowLedger(dbOps);
		const opened = await dbOps.openUsageWindow({
			accountId: ACCOUNT_ID,
			windowKey: "seven_day",
			startedAt: T0,
			resetsAt: RESETS_A,
			grantType: "first_observed",
		});
		expect(await ledger.closeAndValue(opened, T0 + 1000)).toBe(true);
		const [closed] = await closedWindows();
		expect(closed.pointsUsed).toBeNull();
		expect(closed.counterResets).toBeNull();
	});

	it("closes with NULL limit cycles when retention pruned the window's early readings", async () => {
		const pollAll = async (ledger: UsageWindowLedger) => {
			for (const [i, utilization] of [10, 80, 0, 5, 10].entries()) {
				await poll(ledger, T0 + (i + 1) * 60_000, utilization, RESETS_A);
			}
		};

		await coverWindowStart();
		const complete = new UsageWindowLedger(dbOps);
		await pollAll(complete);
		await poll(complete, T0 + 6 * 60_000, 2, RESETS_B);
		const [measured] = await closedWindows();
		expect(measured.pointsUsed).toBe(90);
		expect(measured.counterResets).toBe(1);

		await dbOps.dispose();
		dbOps = new DatabaseOperations(":memory:", { walMode: false });
		await coverWindowStart();
		const pruned = new UsageWindowLedger(dbOps);
		await pollAll(pruned);
		// Retention removes everything before the third reading while the
		// window is still open; what remains ([0, 5, 10]) hides the reset.
		await dbOps.pruneUsageSnapshots(T0 + 3 * 60_000);
		await poll(pruned, T0 + 6 * 60_000, 2, RESETS_B);
		const [closed] = await closedWindows();
		expect(closed.resetsAt).toBe(RESETS_A);
		expect(closed.pointsUsed).toBeNull();
		expect(closed.counterResets).toBeNull();
		expect(closed.valueUsd).not.toBeNull();
		expect(await pruned.measureClosedWindowLimitCycles()).toEqual({
			measured: 0,
			empty: 0,
			failed: 0,
		});
	});

	it("closes a first-observed window whose readings begin after its start with NULL limit cycles", async () => {
		const ledger = new UsageWindowLedger(dbOps);
		for (const [i, utilization] of [35, 60, 90].entries()) {
			await poll(ledger, T0 + DAY_MS + i * 60_000, utilization, RESETS_A);
		}
		await poll(ledger, T0 + DAY_MS + 3 * 60_000, 2, RESETS_B);
		const [closed] = await closedWindows();
		expect(closed.grantType).toBe("first_observed");
		expect(closed.startedAt).toBe(T0);
		expect(closed.pointsUsed).toBeNull();
		expect(closed.counterResets).toBeNull();
	});

	async function seedClosedWithoutCycles(
		startedAt: number,
		resetsAt: number,
		closedAt: number,
	): Promise<UsageWindow> {
		const opened = await dbOps.openUsageWindow({
			accountId: ACCOUNT_ID,
			windowKey: "seven_day",
			startedAt,
			resetsAt,
			grantType: "natural",
		});
		await dbOps.closeUsageWindow(opened.id, {
			closedAt,
			valueUsd: 0,
			inputTokens: 0,
			cacheReadInputTokens: 0,
			cacheCreationInputTokens: 0,
			outputTokens: 0,
			requestCount: 0,
			modelBreakdown: {},
			unpricedTokens: 0,
			projectionVersion: VALUE_PRICING_VERSION,
			pointsUsed: null,
			counterResets: null,
		});
		return opened;
	}

	async function record(at: number, utilization: number, resetsAt: number) {
		await dbOps
			.getUsageHistoryRepository()
			.recordSnapshot(ACCOUNT_ID, [sevenDay(utilization, resetsAt)], at);
	}

	it("the startup pass fills a closed window and skips one already measured", async () => {
		await record(T0, 20, RESETS_A);
		await record(T0 + 2000, 60, RESETS_A);
		await record(T0 + 3000, 5, RESETS_A);
		await record(T0 + 4000, 8, RESETS_A);
		await record(T0 + 5000, 12, RESETS_A);
		await record(T0 + 5500, 30, RESETS_A);
		const pending = await seedClosedWithoutCycles(T0, RESETS_A, T0 + 6000);

		const measuredOpen = await dbOps.openUsageWindow({
			accountId: ACCOUNT_ID,
			windowKey: "seven_day",
			startedAt: T0 + 7000,
			resetsAt: RESETS_B,
			grantType: "natural",
		});
		await record(T0 + 8000, 50, RESETS_B);
		await dbOps.closeUsageWindow(measuredOpen.id, {
			closedAt: T0 + 9000,
			valueUsd: 0,
			inputTokens: 0,
			cacheReadInputTokens: 0,
			cacheCreationInputTokens: 0,
			outputTokens: 0,
			requestCount: 0,
			modelBreakdown: {},
			unpricedTokens: 0,
			projectionVersion: VALUE_PRICING_VERSION,
			pointsUsed: 777,
			counterResets: 4,
		});

		const ledger = new UsageWindowLedger(dbOps);
		expect(await ledger.measureClosedWindowLimitCycles()).toEqual({
			measured: 1,
			empty: 0,
			failed: 0,
		});
		const all = await dbOps.listUsageWindows({ accountId: ACCOUNT_ID });
		const filled = all.find((w) => w.id === pending.id);
		// 60 for the first cycle, then 30 - 5 from the new baseline.
		expect(filled?.pointsUsed).toBe(85);
		expect(filled?.counterResets).toBe(1);
		const untouched = all.find((w) => w.id === measuredOpen.id);
		expect(untouched?.pointsUsed).toBe(777);
		expect(untouched?.counterResets).toBe(4);

		expect(await ledger.measureClosedWindowLimitCycles()).toEqual({
			measured: 0,
			empty: 0,
			failed: 0,
		});
	});

	it("the startup pass leaves a window with no readings NULL and one failure never stops it", async () => {
		await record(T0, 10, RESETS_A);
		await record(T0 + 3000, 30, RESETS_A);
		await record(T0 + 4000, 45, RESETS_A);
		// Its only reading belongs to another cluster, so it has none of its own.
		const empty = await seedClosedWithoutCycles(
			T0,
			RESETS_A + 60 * 60_000,
			T0 + 1000,
		);
		const ok = await seedClosedWithoutCycles(T0 + 2000, RESETS_A, T0 + 6000);

		const ledger = new UsageWindowLedger(dbOps);
		expect(await ledger.measureClosedWindowLimitCycles()).toEqual({
			measured: 1,
			empty: 1,
			failed: 0,
		});
		let all = await dbOps.listUsageWindows({ accountId: ACCOUNT_ID });
		expect(all.find((w) => w.id === empty.id)?.pointsUsed).toBeNull();
		expect(all.find((w) => w.id === ok.id)?.pointsUsed).toBe(45);

		// A read failure on one window is counted and does not stop the pass.
		const real = dbOps.getUsageWindowReadings.bind(dbOps);
		const flaky = spyOn(dbOps, "getUsageWindowReadings").mockImplementation(
			async (accountId, windowKey, resetsAt, ...rest) => {
				if (resetsAt === RESETS_B) throw new Error("boom");
				return real(accountId, windowKey, resetsAt, ...rest);
			},
		);
		try {
			const bad = await seedClosedWithoutCycles(T0 + 7000, RESETS_B, T0 + 8000);
			await record(T0 + 7500, 15, RESETS_B);
			const good = await seedClosedWithoutCycles(
				T0 + 3000,
				RESETS_A + 2 * 60 * 60_000,
				T0 + 5000,
			);
			expect(await ledger.measureClosedWindowLimitCycles()).toEqual({
				measured: 0,
				empty: 2,
				failed: 1,
			});
			all = await dbOps.listUsageWindows({ accountId: ACCOUNT_ID });
			expect(all.find((w) => w.id === bad.id)?.pointsUsed).toBeNull();
			expect(all.find((w) => w.id === good.id)?.pointsUsed).toBeNull();
		} finally {
			flaky.mockRestore();
		}
	});

	it("skips both startup passes when the bulk reader fails, without reading on the main connection (#1042)", async () => {
		await record(T0, 10, RESETS_A);
		await record(T0 + 3000, 30, RESETS_A);
		const pending = await seedClosedWithoutCycles(T0, RESETS_A, T0 + 6000);
		const adapter = dbOps.getAdapter();
		const unavailable = new Error("off-thread bulk reader closed");
		adapter.setOffThreadReader(
			{
				all: async () => {
					throw unavailable;
				},
				get: async () => {
					throw unavailable;
				},
			},
			"bulk",
		);
		const queryMain = spyOn(adapter, "queryMain");
		const getMain = spyOn(adapter, "getMain");
		const ledger = new UsageWindowLedger(dbOps);
		try {
			// server.ts logs the rejection; the pass runs again at the next start.
			await expect(ledger.measureClosedWindowLimitCycles()).rejects.toBe(
				unavailable,
			);
			await expect(ledger.revalueStaleClosedWindows()).rejects.toBe(
				unavailable,
			);
			expect(queryMain).not.toHaveBeenCalled();
			expect(getMain).not.toHaveBeenCalled();
		} finally {
			adapter.setOffThreadReader(undefined, "bulk");
			queryMain.mockRestore();
			getMain.mockRestore();
		}
		let all = await dbOps.listUsageWindows({ accountId: ACCOUNT_ID });
		expect(all.find((w) => w.id === pending.id)?.pointsUsed).toBeNull();

		expect(await ledger.measureClosedWindowLimitCycles()).toEqual({
			measured: 1,
			empty: 0,
			failed: 0,
		});
		all = await dbOps.listUsageWindows({ accountId: ACCOUNT_ID });
		expect(all.find((w) => w.id === pending.id)?.pointsUsed).toBe(30);
	});

	it("skips windows that began before the oldest retained snapshot", async () => {
		await record(T0 + 5000, 50, RESETS_A);
		const older = await seedClosedWithoutCycles(T0, RESETS_A, T0 + 6000);
		const ledger = new UsageWindowLedger(dbOps);
		expect(await ledger.measureClosedWindowLimitCycles()).toEqual({
			measured: 0,
			empty: 0,
			failed: 0,
		});
		const all = await dbOps.listUsageWindows({ accountId: ACCOUNT_ID });
		expect(all.find((w) => w.id === older.id)?.pointsUsed).toBeNull();
	});
});
