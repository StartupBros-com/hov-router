/**
 * Automatic use of a banked reset (#1114), driven through the real
 * redemption service and a real in-memory database. Only the call to OpenAI
 * and the usage reads around it are fakes; nothing here can reach OpenAI.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	type CodexResetCreditRow,
	DatabaseOperations,
} from "@hov-router/database";
import type { CodexResetRedeemDispatch } from "@hov-router/proxy";
import type { ResetAdvisoriesResponse } from "@hov-router/types";
import {
	AUTO_REDEEM_MAX_ATTEMPTS,
	AUTO_REDEEM_MIN_RESET_LEAD_MS,
	type AutoRedeemOutcome,
	CodexAutoRedeemService,
	CodexPollFollowUp,
} from "../codex-auto-redeem";
import { CodexResetCreditObserver } from "../codex-reset-credits";
import { CodexResetRedemptionService } from "../codex-reset-redemption";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const START = Date.parse("2026-12-04T12:00:00.000Z");
const A = "acct-a";
const B = "acct-b";

function answered(code: string | null): CodexResetRedeemDispatch {
	return {
		sent: true,
		result: { kind: "answered", status: 200, code, windowsReset: 1 },
	};
}

/** Usage data as the wham mapping writes it: only the weekly window matters. */
function usage(utilization: number, resetsAt: number | null) {
	return {
		five_hour: { utilization: 0, resets_at: null },
		seven_day: {
			utilization,
			resets_at: resetsAt == null ? null : new Date(resetsAt).toISOString(),
		},
	};
}

function creditRow(accountId: string, creditId: string): CodexResetCreditRow {
	return {
		accountId,
		creditId,
		resetType: "rate_limit",
		status: "available",
		grantedAt: START - DAY,
		expiresAt: START + 10 * DAY,
		title: null,
		description: null,
		firstSeenAt: START - DAY,
		lastSeenAt: START - DAY,
		isBaseline: true,
		waveId: null,
		vanishedAt: null,
		vanishReason: null,
	};
}

describe("CodexAutoRedeemService", () => {
	let dbOps: DatabaseOperations;
	let clock: number;
	let dispatches: Array<{
		accountId: string;
		requestId: string;
		creditId: string | null;
	}>;
	let nextDispatch: () => Promise<CodexResetRedeemDispatch>;
	let hashes: Record<string, string | null>;
	let minted: number;
	let redemption: CodexResetRedemptionService;
	let service: CodexAutoRedeemService;

	const redemptions = () => dbOps.getCodexResetRedemptionsRepository();

	async function seedAccount(
		id: string,
		options: {
			armed?: boolean;
			paused?: boolean;
			provider?: string;
			customEndpoint?: string | null;
		} = {},
	) {
		await dbOps.getAdapter().run(
			`INSERT INTO accounts (id, name, provider, created_at, codex_auto_redeem_enabled, paused, custom_endpoint)
				 VALUES (?, ?, ?, 0, ?, ?, ?)`,
			[
				id,
				`synthetic-${id}`,
				options.provider ?? "codex",
				options.armed === false ? 0 : 1,
				options.paused ? 1 : 0,
				options.customEndpoint ?? null,
			],
		);
		const credits = dbOps.getCodexResetCreditsRepository();
		await credits.recordCounts(id, {
			availableCount: 2,
			applicableCount: 1,
			countsPresent: true,
			observedAt: clock,
			chatgptAccountHash: hashes[id] ?? null,
		});
		await credits.insertCreditIfAbsent(creditRow(id, `${id}-credit`));
	}

	/** Keep the counts fresh, as the credit observer does on every poll. */
	async function refreshCounts(id: string, available = 2) {
		await dbOps.getCodexResetCreditsRepository().recordCounts(id, {
			availableCount: available,
			applicableCount: 1,
			countsPresent: true,
			observedAt: clock,
			chatgptAccountHash: hashes[id] ?? null,
		});
	}

	function poll(
		accountId: string,
		data: unknown,
		fetchStartedAt: number | undefined = clock,
	): Promise<AutoRedeemOutcome> {
		return service.observePoll({ accountId, data, fetchStartedAt });
	}

	const full = () => usage(100, clock + 3 * DAY);
	const room = () => usage(12, clock + 7 * DAY);

	beforeEach(async () => {
		dbOps = new DatabaseOperations(":memory:", { walMode: false });
		clock = START;
		dispatches = [];
		nextDispatch = async () => answered("reset");
		hashes = { [A]: "hash-a", [B]: "hash-b" };
		minted = 0;
		redemption = new CodexResetRedemptionService({
			dbOps,
			hasRedeemer: () => true,
			readChatGptAccountHash: async (id) => hashes[id] ?? null,
			dispatch: async (accountId, request) => {
				dispatches.push({
					accountId,
					requestId: request.redeemRequestId,
					creditId: request.creditId,
				});
				return nextDispatch();
			},
			refreshUsage: async () => true,
			refreshUsageManually: async () => true,
			readAvailableCount: () => null,
			hasCapacity: () => true,
			releaseCooldown: async () => {},
			now: () => clock,
		});
		service = new CodexAutoRedeemService({
			dbOps,
			redemption,
			readChatGptAccountHash: async (id) => hashes[id] ?? null,
			newRequestId: () => `auto-${++minted}`,
			now: () => clock,
		});
	});

	afterEach(async () => {
		await dbOps.dispose();
	});

	it("uses one banked reset when an armed account's weekly window is full", async () => {
		await seedAccount(A);

		const outcome = await poll(A, full());

		expect(outcome).toMatchObject({
			action: "asked",
			requestId: "auto-1",
			resend: false,
		});
		expect(outcome.action === "asked" && outcome.result.status).toBe(200);
		expect(dispatches).toEqual([
			{ accountId: A, requestId: "auto-1", creditId: `${A}-credit` },
		]);
		expect(await redemptions().findByRequestId("auto-1")).toMatchObject({
			accountId: A,
			origin: "auto",
			state: "done",
			code: "reset",
			capacitySeenAt: null,
		});
	});

	function bulletin(minutes: number) {
		const time = (m: number) => new Date(START + m * MINUTE).toISOString();
		return {
			status: "current",
			issuedAt: time(-1),
			validUntil: time(120),
			advisories: [
				{
					id: "first",
					kind: "reset_announced",
					product: "codex",
					plans: ["Pro"],
					windows: ["seven_day"],
					announcedAt: time(-30),
					expectedAt: time(minutes),
					expiresAt: time(120),
					timing: "by",
					sourceZone: "+00:00",
					sourceUrl: "https://example.org/news",
				},
			],
		} satisfies ResetAdvisoriesResponse;
	}

	function restart(getResetAdvisories?: () => ResetAdvisoriesResponse) {
		service = new CodexAutoRedeemService({
			dbOps,
			redemption,
			getResetAdvisories,
			readChatGptAccountHash: async (id) => hashes[id] ?? null,
			newRequestId: () => `auto-${++minted}`,
			now: () => clock,
		});
	}
	const exhausted = () => ({
		...usage(100, START + 3 * DAY),
		plan_type: "pro",
	});

	it("protects a seven-hour lead and a 5h45 rollout across stale, unavailable and missing feeds", async () => {
		await seedAccount(A);
		await dbOps.setCodexAutoRedeemEnabled(A, true, true);
		const notice = bulletin(420);
		notice.advisories[0].expiresAt = new Date(
			START + 420 * MINUTE + DAY,
		).toISOString();
		restart(() => notice);
		expect(await poll(A, exhausted())).toMatchObject({
			reason: "announced_refill",
		});
		for (const minutes of [425, 490, 700, 764]) {
			clock = START + minutes * MINUTE;
			await refreshCounts(A);
			if (minutes === 490)
				restart(() => ({ status: "unavailable", advisories: [] }));
			if (minutes === 700) restart();
			if (minutes === 764)
				restart(() => ({
					...notice,
					issuedAt: new Date(clock).toISOString(),
					validUntil: new Date(clock + MINUTE).toISOString(),
				}));
			expect(await poll(A, exhausted())).toMatchObject({
				reason: "announced_refill",
			});
		}
		clock += MINUTE;
		await poll(A, room());
		expect(
			(await dbOps.getCodexResetCreditsRepository().getState(A))
				?.refillWaitUntil,
		).toBeNull();
		expect(dispatches).toEqual([]);
	});

	it("bounds a wait across corrections and restarts; only a fresh full poll after the cutoff can spend", async () => {
		await seedAccount(A);
		await dbOps.setCodexAutoRedeemEnabled(A, true, true);
		const first = bulletin(20);
		first.advisories[0].expiresAt = new Date(START + 25 * MINUTE).toISOString();
		restart(() => first);
		expect(await poll(A, exhausted())).toMatchObject({
			action: "skipped",
			reason: "announced_refill",
		});
		expect(await redemptions().listLatestAutomatic()).toEqual([]);
		expect(minted).toBe(0);
		clock += 22 * MINUTE;
		await refreshCounts(A);
		restart(() => bulletin(55));
		expect(await poll(A, exhausted())).toMatchObject({
			reason: "announced_refill",
		});
		clock += 3 * MINUTE;
		await refreshCounts(A);
		await poll(A, exhausted(), clock - 1);
		expect(dispatches).toHaveLength(0);
		expect(await poll(A, exhausted())).toMatchObject({
			action: "asked",
			resend: false,
		});
		expect(dispatches).toHaveLength(1);
	});

	for (const minutes of [61, -5, -345]) {
		it(`waits on a fresh matching notice ${minutes} minutes from its target`, async () => {
			await seedAccount(A);
			await dbOps.setCodexAutoRedeemEnabled(A, true, true);
			restart(() => bulletin(minutes));
			expect(await poll(A, exhausted())).toMatchObject({
				reason: "announced_refill",
			});
			expect(dispatches).toHaveLength(0);
		});
	}

	it("never treats a full poll alone as demand, even without a bulletin", async () => {
		await seedAccount(A);
		await dbOps.setCodexAutoRedeemEnabled(A, true, false, true);
		restart();
		expect(await poll(A, exhausted())).toMatchObject({ reason: "no_demand" });
		expect(minted).toBe(0);
		expect(dispatches).toHaveLength(0);
	});

	const blocked = (accountId: string) => ({
		accountId,
		resetAtMs: START + 3 * DAY,
	});

	it("spends once for an unmet route on the next eligible poll, not in the request or from another login", async () => {
		for (const id of [A, B]) {
			await seedAccount(id);
			await dbOps.setCodexAutoRedeemEnabled(id, true, false, true);
		}
		restart(() => bulletin(20));
		await poll(A, exhausted());
		await poll(B, exhausted());
		clock += 100;
		service.noteUnmetDemand([blocked(A)]);
		clock += 100;
		await poll(B, exhausted());
		await poll(A, exhausted(), clock - 101);
		expect(dispatches).toEqual([]);
		await poll(A, exhausted());
		expect(dispatches.map((d) => d.accountId)).toEqual([A]);
	});

	it("never consumes a demand claim on a full alternative with no credit or no opt-in", async () => {
		await seedAccount(A);
		await seedAccount(B);
		for (const id of [A, B]) {
			await dbOps.setCodexAutoRedeemEnabled(id, true, false, true);
			await poll(id, exhausted());
		}
		clock += 100;
		service.noteUnmetDemand([blocked(A), blocked(B)]);
		clock += 100;
		await refreshCounts(B, 0);
		await poll(B, exhausted());
		await poll(A, exhausted());
		expect(dispatches.map((d) => d.accountId)).toEqual([A]);
	});

	it("coalesces concurrent quota failures and claims at most one reset for the whole eligible set", async () => {
		for (const id of [A, B]) {
			await seedAccount(id);
			await dbOps.setCodexAutoRedeemEnabled(id, true, false, true);
			await poll(id, exhausted());
		}
		clock += 100;
		service.noteUnmetDemand([blocked(A), blocked(B)]);
		service.noteUnmetDemand([blocked(B), blocked(A)]);
		clock += 100;
		await Promise.all([poll(A, exhausted()), poll(B, exhausted())]);
		expect(dispatches).toHaveLength(1);
	});

	for (const cause of [
		"expired",
		"restart",
		"different login",
		"room on alternative",
		"different weekly window",
		"no prior opt-in",
	]) {
		it(`drops a demand signal: ${cause}`, async () => {
			await seedAccount(A);
			await seedAccount(B, { armed: false });
			if (cause !== "no prior opt-in") {
				await dbOps.setCodexAutoRedeemEnabled(A, true, false, true);
				await poll(A, exhausted());
			}
			clock += 100;
			service.noteUnmetDemand([blocked(A), blocked(B)]);
			clock += 100;
			if (cause === "expired") clock += 4 * MINUTE;
			if (cause === "no prior opt-in")
				await dbOps.setCodexAutoRedeemEnabled(A, true, false, true);
			if (cause === "restart") restart();
			if (cause === "room on alternative") await poll(B, room());
			if (cause === "different login") hashes[A] = "changed";
			await refreshCounts(A);
			await poll(
				A,
				cause === "different weekly window"
					? usage(100, START + 4 * DAY)
					: exhausted(),
			);
			expect(dispatches).toEqual([]);
		});
	}

	it("does not turn an immediate poll into an on-demand spend after a policy change", async () => {
		await seedAccount(A);
		service = new CodexAutoRedeemService({
			dbOps,
			redemption,
			readChatGptAccountHash: async () => {
				await dbOps.setCodexAutoRedeemEnabled(A, true, false, true);
				return "hash-a";
			},
			newRequestId: () => `auto-${++minted}`,
			now: () => clock,
		});
		await poll(A, exhausted());
		expect(dispatches).toHaveLength(0);
	});

	it("keeps immediate use as the default even with a matching bulletin", async () => {
		await seedAccount(A);
		restart(() => bulletin(20));
		await poll(A, exhausted());
		expect(dispatches).toHaveLength(1);
	});

	it("cancels on room, ignores a late full reading and allows a fresh wait next time", async () => {
		await seedAccount(A);
		await dbOps.setCodexAutoRedeemEnabled(A, true, true);
		restart(() => bulletin(1));
		await poll(A, exhausted());
		clock += 2 * MINUTE;
		await poll(A, room());
		const credits = dbOps.getCodexResetCreditsRepository();
		expect((await credits.getState(A))?.refillWaitUntil).toBeNull();
		restart(() => ({ status: "disabled", advisories: [] }));
		expect(await poll(A, exhausted(), clock - MINUTE)).toMatchObject({
			reason: "stale_poll",
		});
		clock += 10 * MINUTE;
		await refreshCounts(A);
		restart(() => bulletin(35));
		await poll(A, exhausted());
		expect((await credits.getState(A))?.refillWaitUntil).toBe(
			START + 120 * MINUTE,
		);
		expect(dispatches).toHaveLength(0);
	});

	it("starts a new wait after a refill observed while automatic use was off", async () => {
		await seedAccount(A);
		await dbOps.setCodexAutoRedeemEnabled(A, true, true);
		restart(() => bulletin(1));
		expect(await poll(A, exhausted())).toMatchObject({
			reason: "announced_refill",
		});
		await dbOps.setCodexAutoRedeemEnabled(A, false);
		clock += 2 * MINUTE;
		await poll(A, room());
		clock += 10 * MINUTE;
		await refreshCounts(A);
		await dbOps.setCodexAutoRedeemEnabled(A, true, true);
		restart(() => bulletin(30));
		expect(await poll(A, exhausted())).toMatchObject({
			reason: "announced_refill",
		});
		expect(dispatches).toHaveLength(0);
	});

	it("honors a refill seen after restarting without an announcement source", async () => {
		await seedAccount(A);
		await dbOps.setCodexAutoRedeemEnabled(A, true, true);
		restart(() => bulletin(1));
		await poll(A, exhausted());
		clock += 2 * MINUTE;
		restart();
		await poll(A, room());
		await poll(A, exhausted(), clock - MINUTE);
		expect(dispatches).toHaveLength(0);
		clock += 5 * MINUTE;
		restart(() => bulletin(20));
		expect(await poll(A, exhausted())).toMatchObject({
			reason: "announced_refill",
		});
	});

	it("does not spend when automatic use is turned off during the fresh poll after a wait", async () => {
		await seedAccount(A);
		await dbOps.setCodexAutoRedeemEnabled(A, true, true);
		restart(() => bulletin(1));
		await poll(A, exhausted());
		clock += 7 * MINUTE;
		service = new CodexAutoRedeemService({
			dbOps,
			redemption,
			readChatGptAccountHash: async () => {
				await dbOps.setCodexAutoRedeemEnabled(A, false);
				return "hash-a";
			},
			newRequestId: () => `auto-${++minted}`,
			now: () => clock,
		});
		await poll(A, exhausted());
		expect(dispatches).toHaveLength(0);
		expect(await redemptions().listLatestAutomatic()).toEqual([]);
	});

	it("does not delay manual requests or an automatic retry", async () => {
		await seedAccount(A);
		await seedAccount(B);
		await dbOps.setCodexAutoRedeemEnabled(A, true, true);
		await dbOps.setCodexAutoRedeemEnabled(B, true, true);
		nextDispatch = async () => ({ sent: true, result: { kind: "network" } });
		await poll(B, exhausted());
		clock += 2 * MINUTE;
		restart(() => bulletin(20));
		expect(await poll(A, exhausted())).toMatchObject({
			reason: "announced_refill",
		});
		expect(await redemption.redeem(A, "manual")).toMatchObject({ status: 200 });
		expect(await poll(B, exhausted())).toMatchObject({
			action: "asked",
			resend: true,
		});
		expect(dispatches.map((d) => d.requestId)).toEqual([
			"auto-1",
			"manual",
			"auto-1",
		]);
	});

	for (const [name, patch] of [
		["stale source", { status: "stale" }],
		["expired source", { validUntil: new Date(START).toISOString() }],
		["future source", { issuedAt: new Date(START + 500).toISOString() }],
		["withdrawn", { advisories: [] }],
		["outside the observation window", bulletin(-1440)],
		[
			"expired item",
			{
				advisories: [
					{
						...bulletin(0).advisories[0],
						expiresAt: new Date(START).toISOString(),
					},
				],
			},
		],
		[
			"other plan",
			{ advisories: [{ ...bulletin(2).advisories[0], plans: ["plus"] }] },
		],
		[
			"five-hour only",
			{
				advisories: [{ ...bulletin(2).advisories[0], windows: ["five_hour"] }],
			},
		],
		[
			"already observed",
			{
				observations: [
					{
						accountId: A,
						advisoryId: "first",
						status: "early",
						observedAt: START,
					},
				],
			},
		],
	] as const) {
		it(`does not defer for ${name}`, async () => {
			await seedAccount(A);
			await dbOps.setCodexAutoRedeemEnabled(A, true, true);
			restart(() => ({ ...bulletin(20), ...patch }) as ResetAdvisoriesResponse);
			await poll(A, exhausted());
			expect(dispatches).toHaveLength(1);
		});
	}

	it("shortens a long rollout for expiry and requires a fresh poll at the shortened deadline", async () => {
		await seedAccount(A);
		await dbOps.setCodexAutoRedeemEnabled(A, true, true);
		const credits = dbOps.getCodexResetCreditsRepository();
		await credits.insertCreditIfAbsent({
			...creditRow(A, "first"),
			expiresAt: START + 360 * MINUTE,
		});
		const notice = bulletin(20);
		notice.advisories[0].expiresAt = new Date(START + DAY).toISOString();
		restart(() => notice);
		await poll(A, exhausted());
		expect((await credits.getState(A))?.refillWaitUntil).toBe(
			START + 353 * MINUTE,
		);
		clock += 353 * MINUTE;
		await refreshCounts(A);
		await poll(A, exhausted(), clock - 1);
		expect(dispatches).toEqual([]);
		await poll(A, exhausted());
		expect(dispatches.map((d) => d.creditId)).toEqual(["first"]);
	});

	it("does not wait if the first credit can expire before the next check", async () => {
		await seedAccount(A);
		await dbOps.setCodexAutoRedeemEnabled(A, true, true);
		await dbOps.getCodexResetCreditsRepository().insertCreditIfAbsent({
			...creditRow(A, "urgent"),
			expiresAt: START + 26 * MINUTE,
		});
		restart(() => bulletin(20));
		await poll(A, exhausted());
		expect(dispatches[0]?.creditId).toBe("urgent");
	});

	it("waits for an explicitly non-expiring credit, not for an unknown expiry", async () => {
		const credits = dbOps.getCodexResetCreditsRepository();
		for (const id of [A, B]) {
			await seedAccount(id);
			await dbOps.setCodexAutoRedeemEnabled(id, true, true);
			await credits.markVanished(id, [`${id}-credit`], START, "expired");
		}
		await credits.insertCreditIfAbsent({
			...creditRow(A, "never"),
			expiresAt: null,
		});
		restart(() => bulletin(20));
		expect(await poll(A, exhausted())).toMatchObject({
			reason: "announced_refill",
		});
		await poll(B, exhausted());
		expect(dispatches).toEqual([
			{ accountId: B, requestId: "auto-1", creditId: null },
		]);
	});

	it("ignores a full reading from the prior login even if the current login has credits", async () => {
		await seedAccount(A);
		await dbOps.setCodexAutoRedeemEnabled(A, true, true);
		restart(() => ({ status: "unavailable", advisories: [] }));
		await service.observePoll({
			accountId: A,
			fetchStartedAt: clock,
			data: exhausted(),
			codexAccountHash: "previous",
		});
		expect(dispatches).toHaveLength(0);
	});

	it("uses the injected clock for new IDs and never retargets a retry after expiry", async () => {
		await seedAccount(A);
		const credits = dbOps.getCodexResetCreditsRepository();
		for (const [id, expiry] of [
			["expired", clock - 1],
			["now", clock],
			["b", clock + 1],
			["a", clock + 1],
			["never", null],
		] as const) {
			await credits.insertCreditIfAbsent({
				...creditRow(A, id),
				expiresAt: expiry,
			});
		}
		nextDispatch = async () => ({ sent: true, result: { kind: "network" } });
		await Promise.all([poll(A, full()), poll(A, full())]);
		expect(dispatches).toEqual([
			{ accountId: A, requestId: "auto-1", creditId: "a" },
		]);
		expect((await redemptions().findByRequestId("auto-1"))?.creditId).toBe("a");
		clock += 2 * MINUTE;
		nextDispatch = async () => answered("already_redeemed");
		expect(await poll(A, full())).toMatchObject({ resend: true });
		expect(dispatches).toHaveLength(2);
		expect(dispatches[1]).toEqual(dispatches[0]);
	});

	it("does not open a manual or automatic request from an incomplete poll", async () => {
		await seedAccount(A);
		let reads = 0;
		const tracker = new CodexResetCreditObserver(
			dbOps,
			async () => {
				reads++;
				return {
					ok: true,
					credits: [],
					availableCount: 0,
					chatgptAccountId: null,
				};
			},
			() => clock,
		);
		await new CodexPollFollowUp(tracker, service).observeSnapshot({
			accountId: A,
			provider: "codex",
			fetchStartedAt: clock,
			data: {
				...full(),
				reset_credits_present: true,
				reset_credits_applicable_count: 1,
			},
		});
		expect(await redemption.redeem(A, "manual")).toMatchObject({
			status: 409,
			body: { reason: "counts_stale" },
		});
		expect(reads).toBe(0);
		expect(dispatches).toHaveLength(0);
		expect(await redemptions().listLatestAutomatic()).toEqual([]);
	});

	it("does nothing while the switch is off", async () => {
		await seedAccount(A, { armed: false });
		expect(await poll(A, full())).toEqual({
			action: "skipped",
			reason: "not_armed",
		});
		expect(dispatches).toHaveLength(0);
		expect(await redemptions().listLatestAutomatic()).toEqual([]);
	});

	it("skips a paused account, a non-Codex account and a custom endpoint", async () => {
		await seedAccount(A, { paused: true });
		await seedAccount(B, { provider: "anthropic" });
		await seedAccount("acct-c", {
			customEndpoint: "https://codex.example.test/v1",
		});
		expect(await poll(A, full())).toEqual({
			action: "skipped",
			reason: "paused",
		});
		expect(await poll(B, full())).toEqual({
			action: "skipped",
			reason: "not_armed",
		});
		expect(await poll("acct-c", full())).toEqual({
			action: "skipped",
			reason: "not_armed",
		});
		expect(await poll("acct-missing", full())).toEqual({
			action: "skipped",
			reason: "not_armed",
		});
		expect(dispatches).toHaveLength(0);
	});

	it("waits out a natural reset under an hour away and never spends on an unknown reset", async () => {
		await seedAccount(A);
		expect(
			await poll(A, usage(100, clock + AUTO_REDEEM_MIN_RESET_LEAD_MS - MINUTE)),
		).toEqual({ action: "skipped", reason: "reset_soon" });
		expect(await poll(A, usage(100, null))).toEqual({
			action: "skipped",
			reason: "reset_unknown",
		});
		expect(
			await poll(A, usage(100, clock + AUTO_REDEEM_MIN_RESET_LEAD_MS + MINUTE)),
		).toMatchObject({ action: "asked" });
		expect(dispatches).toHaveLength(1);
	});

	it("treats a weekly window below its limit as room, and a 5-hour block alone as nothing", async () => {
		await seedAccount(A);
		expect(await poll(A, usage(99.9, clock + DAY))).toEqual({
			action: "skipped",
			reason: "room",
		});
		expect(
			await poll(A, {
				five_hour: {
					utilization: 100,
					resets_at: new Date(clock + 2 * HOUR).toISOString(),
				},
				seven_day: { utilization: 40, resets_at: null },
			}),
		).toEqual({ action: "skipped", reason: "no_reading" });
		expect(await poll(A, {})).toEqual({
			action: "skipped",
			reason: "no_reading",
		});
		expect(dispatches).toHaveLength(0);
	});

	describe("planted negatives from #1114", () => {
		it("a full reading after the reset spends nothing more until a later poll shows room", async () => {
			await seedAccount(A);
			await poll(A, full());
			expect(dispatches).toHaveLength(1);

			// OpenAI still reported 100% 1 s after a real redemption (11-29).
			clock += 30 * SECOND;
			await refreshCounts(A, 1);
			expect(await poll(A, full())).toEqual({
				action: "skipped",
				reason: "awaiting_capacity",
			});
			expect(dispatches).toHaveLength(1);

			clock += 40 * SECOND;
			expect(await poll(A, room())).toEqual({
				action: "skipped",
				reason: "room",
			});
			expect(
				(await redemptions().findByRequestId("auto-1"))?.capacitySeenAt,
			).toBe(clock);

			// Days later the window fills for real: one more reset, not before.
			clock += 2 * DAY;
			await refreshCounts(A, 1);
			expect(await poll(A, full())).toMatchObject({
				action: "asked",
				resend: false,
			});
			expect(dispatches).toHaveLength(2);
			expect(dispatches[1]?.requestId).not.toBe("auto-1");
		});

		it("a poll fetched before the redemption does not count as room", async () => {
			await seedAccount(A);
			const redeemedAt = clock;
			await poll(A, full());

			clock += 20 * SECOND;
			await refreshCounts(A, 1);
			expect(await poll(A, room(), redeemedAt - SECOND)).toEqual({
				action: "skipped",
				reason: "room",
			});
			expect(
				(await redemptions().findByRequestId("auto-1"))?.capacitySeenAt,
			).toBeNull();
			// A poll that carries no fetch time is never taken as room.
			expect(await service.observePoll({ accountId: A, data: room() })).toEqual(
				{ action: "skipped", reason: "room" },
			);
			expect(
				(await redemptions().findByRequestId("auto-1"))?.capacitySeenAt,
			).toBeNull();

			clock += 20 * SECOND;
			expect(await poll(A, full())).toEqual({
				action: "skipped",
				reason: "awaiting_capacity",
			});
			expect(dispatches).toHaveLength(1);
		});

		it("two router accounts on one ChatGPT account spend one reset", async () => {
			hashes[B] = "hash-a";
			await seedAccount(A);
			await seedAccount(B);

			const [first, second] = await Promise.all([
				poll(A, full()),
				poll(B, full()),
			]);
			expect([first, second].filter((o) => o.action === "asked")).toHaveLength(
				1,
			);
			expect(dispatches).toHaveLength(1);

			clock += 90 * SECOND;
			await refreshCounts(A, 1);
			await refreshCounts(B, 1);
			expect(await poll(A, full())).toEqual({
				action: "skipped",
				reason: "awaiting_capacity",
			});
			expect(await poll(B, full())).toEqual({
				action: "skipped",
				reason: "awaiting_capacity",
			});
			expect(dispatches).toHaveLength(1);
		});

		it("a manual redemption followed by a stale full poll adds no automatic one", async () => {
			await seedAccount(A);
			const manual = await redemption.redeem(
				A,
				"00000000-0000-4000-8000-000000000001",
			);
			expect(manual.status).toBe(200);
			expect(dispatches).toHaveLength(1);

			clock += 30 * SECOND;
			await refreshCounts(A, 1);
			expect(await poll(A, full())).toEqual({
				action: "skipped",
				reason: "awaiting_capacity",
			});
			expect(dispatches).toHaveLength(1);
		});

		it("a full poll that resumes after a person's redemption and a newer room poll spends nothing", async () => {
			await seedAccount(A);
			// The full poll goes out, then waits on its credit read...
			const staleFetch = clock;
			clock += 5 * SECOND;
			// ...while a person uses a reset and its refresh shows room.
			const manualId = "00000000-0000-4000-8000-000000000001";
			expect((await redemption.redeem(A, manualId)).status).toBe(200);
			clock += 5 * SECOND;
			await poll(A, room());
			expect(
				(await redemptions().findByRequestId(manualId))?.capacitySeenAt,
			).toBe(clock);

			clock += 5 * SECOND;
			await refreshCounts(A, 1);
			expect(await poll(A, full(), staleFetch)).toEqual({
				action: "skipped",
				reason: "awaiting_capacity",
			});
			expect(dispatches).toHaveLength(1);

			// A full reading fetched after the room reading may use one.
			clock += 2 * DAY;
			await refreshCounts(A, 1);
			expect(await poll(A, full())).toMatchObject({
				action: "asked",
				resend: false,
			});
			expect(dispatches).toHaveLength(2);
		});

		it("a full poll fetched before its own request's last attempt does not resend it", async () => {
			await seedAccount(A);
			nextDispatch = async () => ({ sent: true, result: { kind: "network" } });
			const firstAttempt = clock;
			await poll(A, full());

			clock += 2 * MINUTE;
			await refreshCounts(A);
			expect(await poll(A, full(), firstAttempt - 10 * SECOND)).toEqual({
				action: "skipped",
				reason: "awaiting_capacity",
			});
			expect(dispatches).toHaveLength(1);
			expect(await redemptions().findByRequestId("auto-1")).toMatchObject({
				attempts: 1,
			});

			expect(await poll(A, full())).toMatchObject({
				action: "asked",
				requestId: "auto-1",
				resend: true,
			});
			expect(dispatches).toHaveLength(2);
		});

		it("a person's redemption on the same login holds a resend until a later poll shows room", async () => {
			hashes[B] = "hash-a";
			await seedAccount(A);
			await seedAccount(B, { armed: false });
			nextDispatch = async () => ({ sent: true, result: { kind: "network" } });
			await poll(A, full());

			clock += MINUTE;
			nextDispatch = async () => answered("reset");
			expect(
				(await redemption.redeem(B, "00000000-0000-4000-8000-000000000002"))
					.status,
			).toBe(200);

			clock += MINUTE;
			await refreshCounts(A);
			expect(await poll(A, full())).toEqual({
				action: "skipped",
				reason: "awaiting_capacity",
			});
			expect(dispatches.map((d) => d.requestId)).toEqual([
				"auto-1",
				"00000000-0000-4000-8000-000000000002",
			]);

			clock += MINUTE;
			await poll(B, room());
			clock += MINUTE;
			await refreshCounts(A);
			expect(await poll(A, full())).toMatchObject({
				action: "asked",
				requestId: "auto-1",
				resend: true,
			});
		});

		it("judges a router account by the ChatGPT login it is signed in to now", async () => {
			hashes[B] = "hash-a";
			await seedAccount(A);
			await seedAccount(B);
			expect(await poll(A, full())).toMatchObject({ action: "asked" });

			// A signs in to another ChatGPT login; nothing reads hash-a's room.
			hashes[A] = "hash-b";
			clock += MINUTE;
			await refreshCounts(A, 1);
			await poll(A, room());
			expect(
				(await redemptions().findByRequestId("auto-1"))?.capacitySeenAt,
			).toBeNull();

			clock += MINUTE;
			expect(await poll(B, full())).toEqual({
				action: "skipped",
				reason: "awaiting_capacity",
			});
			expect(await poll(A, full())).toMatchObject({
				action: "asked",
				resend: false,
			});
			expect(dispatches.map((d) => d.accountId)).toEqual([A, A]);
		});

		it("never acts on a full reading that carries no fetch time", async () => {
			await seedAccount(A);
			expect(await service.observePoll({ accountId: A, data: full() })).toEqual(
				{ action: "skipped", reason: "no_fetch_time" },
			);
			expect(dispatches).toHaveLength(0);
		});
	});

	it("needs room after the last attempt, not after an earlier one, before the next use", async () => {
		await seedAccount(A);
		nextDispatch = async () => ({ sent: true, result: { kind: "network" } });
		await poll(A, full());

		// Room shows while the request is still unanswered...
		clock += MINUTE;
		await poll(A, room());
		// ...then a full reading resends it, and this time OpenAI answers.
		clock += 2 * MINUTE;
		await refreshCounts(A, 1);
		nextDispatch = async () => answered("already_redeemed");
		expect(await poll(A, full())).toMatchObject({
			action: "asked",
			requestId: "auto-1",
			resend: true,
		});
		expect(await redemptions().findByRequestId("auto-1")).toMatchObject({
			state: "done",
			capacitySeenAt: null,
		});

		// A full reading now is no proof the window filled again.
		clock += MINUTE;
		expect(await poll(A, full())).toEqual({
			action: "skipped",
			reason: "awaiting_capacity",
		});
		expect(dispatches.map((d) => d.requestId)).toEqual(["auto-1", "auto-1"]);
	});

	it("needs room after a person's resend too", async () => {
		await seedAccount(A);
		nextDispatch = async () => ({ sent: true, result: { kind: "network" } });
		const id = "00000000-0000-4000-8000-000000000001";
		await redemption.redeem(A, id);
		clock += MINUTE;
		await poll(A, room());
		clock += MINUTE;
		nextDispatch = async () => answered("reset");
		expect((await redemption.redeem(A, id)).status).toBe(200);

		clock += 30 * SECOND;
		await refreshCounts(A, 1);
		expect(await poll(A, full())).toEqual({
			action: "skipped",
			reason: "awaiting_capacity",
		});
		expect(dispatches).toHaveLength(2);
	});

	it("keeps router accounts on different ChatGPT accounts apart", async () => {
		await seedAccount(A);
		await seedAccount(B);
		await poll(A, full());
		expect(await poll(B, full())).toMatchObject({ action: "asked" });
		expect(dispatches.map((d) => d.accountId)).toEqual([A, B]);
	});

	it("does not count a poll without a weekly reading as room", async () => {
		await seedAccount(A);
		await poll(A, full());
		clock += MINUTE;
		await refreshCounts(A, 1);
		await poll(A, usage(0, null));
		await poll(A, {});
		expect(
			(await redemptions().findByRequestId("auto-1"))?.capacitySeenAt,
		).toBeNull();
	});

	it("resends its own unanswered request with the same id, at most three attempts in all", async () => {
		await seedAccount(A);
		nextDispatch = async () => ({ sent: true, result: { kind: "network" } });

		await poll(A, full());
		for (let i = 0; i < AUTO_REDEEM_MAX_ATTEMPTS + 2; i++) {
			clock += 2 * MINUTE;
			await refreshCounts(A);
			const outcome = await poll(A, full());
			if (i < AUTO_REDEEM_MAX_ATTEMPTS - 1) {
				expect(outcome).toMatchObject({
					action: "asked",
					requestId: "auto-1",
					resend: true,
				});
			} else {
				expect(outcome).toEqual({ action: "skipped", reason: "open_request" });
			}
		}
		expect(dispatches.map((d) => d.requestId)).toEqual([
			"auto-1",
			"auto-1",
			"auto-1",
		]);
		expect(await redemptions().findByRequestId("auto-1")).toMatchObject({
			state: "unknown",
			attempts: AUTO_REDEEM_MAX_ATTEMPTS,
		});
	});

	it("leaves a person's unfinished request alone", async () => {
		await seedAccount(A);
		nextDispatch = async () => ({ sent: true, result: { kind: "network" } });
		await redemption.redeem(A, "00000000-0000-4000-8000-000000000001");
		expect(dispatches).toHaveLength(1);

		clock += 2 * MINUTE;
		await refreshCounts(A);
		expect(await poll(A, full())).toEqual({
			action: "skipped",
			reason: "open_request",
		});
		expect(dispatches).toHaveLength(1);
	});

	it("sends nothing when no banked reset is held or the counts are stale", async () => {
		await seedAccount(A);
		await refreshCounts(A, 0);
		const none = await poll(A, full());
		expect(none.action === "asked" && none.result.body).toMatchObject({
			reason: "none_held",
		});

		clock += 11 * MINUTE;
		const stale = await poll(A, full());
		expect(stale.action === "asked" && stale.result.body).toMatchObject({
			reason: "counts_stale",
		});
		expect(dispatches).toHaveLength(0);
		expect(await redemptions().listLatestAutomatic()).toEqual([]);
	});
});

describe("CodexPollFollowUp", () => {
	const payload = {
		accountId: A,
		provider: "codex",
		data: usage(100, START + DAY),
		windows: [],
		fetchStartedAt: START,
	};

	function build(
		overrides: {
			credits?: () => Promise<void>;
			auto?: () => Promise<AutoRedeemOutcome>;
		} = {},
	) {
		const calls: string[] = [];
		const warnings: string[] = [];
		const autoInputs: unknown[] = [];
		const followUp = new CodexPollFollowUp(
			{
				observeSnapshot: async () => {
					calls.push("credits");
					await overrides.credits?.();
				},
			},
			{
				observePoll: async (input) => {
					calls.push("auto");
					autoInputs.push(input);
					return (
						(await overrides.auto?.()) ?? {
							action: "skipped",
							reason: "room",
						}
					);
				},
			},
			(message) => warnings.push(message),
		);
		return { followUp, calls, warnings, autoInputs };
	}

	it("records the credit counts before it judges automatic use, with the poll's fetch time", async () => {
		const { followUp, calls, autoInputs } = build();
		await followUp.observeSnapshot(payload, async () => true);
		expect(calls).toEqual(["credits", "auto"]);
		expect(autoInputs).toEqual([
			{ accountId: A, data: payload.data, fetchStartedAt: START },
		]);
	});

	it("ignores other providers", async () => {
		const { followUp, calls } = build();
		await followUp.observeSnapshot({ ...payload, provider: "anthropic" });
		expect(calls).toEqual([]);
	});

	it("still judges automatic use when the credit read fails, and warns", async () => {
		const { followUp, calls, warnings } = build({
			credits: async () => {
				throw new Error("list read failed");
			},
		});
		await followUp.observeSnapshot(payload);
		expect(calls).toEqual(["credits", "auto"]);
		expect(warnings[0]).toContain("list read failed");
	});

	it("stops when the poll registration is no longer current", async () => {
		const { followUp, calls } = build();
		await followUp.observeSnapshot(payload, async () => false);
		expect(calls).toEqual(["credits"]);
	});

	it("never rejects when automatic use fails", async () => {
		const { followUp, warnings } = build({
			auto: async () => {
				throw new Error("db locked");
			},
		});
		await expect(followUp.observeSnapshot(payload)).resolves.toBeUndefined();
		expect(warnings[0]).toContain("db locked");
	});
});
