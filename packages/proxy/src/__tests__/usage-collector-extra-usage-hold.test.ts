/**
 * A response Anthropic reports as billed to extra usage holds the login when
 * the account's stored extra-usage switch is on: the recorder sends the
 * guarded billed-hold write straight to the database, not through the write
 * queue, with the billed time and the model family. The recorder keeps no
 * copy of the switch; the write's own check is the only gate. The request is
 * still labelled `overage` whatever the switch says.
 *
 * The database's hold write is stubbed, so this covers the recorder's
 * decision and the call; the SQL guard itself is covered in
 * packages/database/src/repositories/__tests__/account-extra-usage-holds.test.ts.
 */
import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	it,
	mock,
	spyOn,
} from "bun:test";
import "@hov-router/core";
import { AsyncDbWriter, DatabaseOperations } from "@hov-router/database";
import type { StartMessage } from "../worker-messages";

// Isolate the pricing catalogue: these fixtures must never fetch models.dev.
const actualCore = await import("@hov-router/core");
mock.module("@hov-router/core", () => ({
	...actualCore,
	isModelPriced: async () => false,
	estimateCostUSD: async () => 0,
}));
afterAll(() => mock.module("@hov-router/core", () => actualCore));
const { UsageCollector } = await import("../usage-collector");

const ACCOUNT_ID = "acct-claude";
const REPLY = Buffer.from(
	JSON.stringify({
		id: "msg_1",
		type: "message",
		role: "assistant",
		model: "claude-opus-5-5",
		content: [{ type: "text", text: "ok" }],
		usage: { input_tokens: 3, output_tokens: 2 },
	}),
).toString("base64");
/** The header Anthropic sends on a response billed to extra usage. */
const BILLED = { "anthropic-ratelimit-unified-overage-in-use": "true" };

let db: DatabaseOperations;
let writer: AsyncDbWriter;
let collector: InstanceType<typeof UsageCollector>;
let holdCalls: Array<[string, number, string | null]>;
let holdSpy: ReturnType<typeof spyOn>;
let nextRequest = 0;

beforeAll(async () => {
	const ambientUrl = process.env.DATABASE_URL;
	try {
		delete process.env.DATABASE_URL;
		db = new DatabaseOperations(":memory:", { cacheSize: -2048 });
	} finally {
		if (ambientUrl === undefined) delete process.env.DATABASE_URL;
		else process.env.DATABASE_URL = ambientUrl;
	}
	await db
		.getAdapter()
		.run(
			"INSERT INTO accounts (id, name, provider, created_at, auto_pause_on_overage_enabled) VALUES (?, 'claude', 'anthropic', 1, 1)",
			[ACCOUNT_ID],
		);
	writer = new AsyncDbWriter();
	collector = new UsageCollector(
		db,
		writer,
		() => false,
		() => {},
	);
	holdCalls = [];
	holdSpy = spyOn(db, "holdForBilledResponse").mockImplementation(
		async (accountId: string, billedAt: number, family: string | null) => {
			holdCalls.push([accountId, billedAt, family]);
			return true;
		},
	);
});

afterEach(() => {
	holdCalls.length = 0;
});

afterAll(async () => {
	holdSpy.mockRestore();
	collector.dispose();
	await writer.dispose();
	await db.close();
});

/** Record one successful non-streaming reply; returns its stored billing label. */
async function record(
	overrides: Partial<StartMessage>,
	{ readLabel = true }: { readLabel?: boolean } = {},
): Promise<string | null> {
	nextRequest += 1;
	const requestId = `request-${nextRequest}`;
	collector.handleStart({
		type: "start",
		messageId: `message-${nextRequest}`,
		requestId,
		accountId: ACCOUNT_ID,
		method: "POST",
		path: "/v1/messages",
		timestamp: Date.now(),
		requestHeaders: {},
		requestBody: null,
		project: null,
		responseStatus: 200,
		responseHeaders: { "content-type": "application/json", ...BILLED },
		isStream: false,
		accountBillingType: null,
		accountName: "claude",
		agentUsed: null,
		comboName: null,
		apiKeyId: null,
		apiKeyName: null,
		retryAttempt: 0,
		failoverAttempts: 0,
		providerName: "anthropic",
		accounting: {
			accountGeneration: 1,
			provider: "anthropic",
			model: "claude-opus-5-5",
			nativeCache: true,
			internal: false,
		},
		...overrides,
	});
	await collector.handleEnd({
		type: "end",
		requestId,
		success: true,
		responseBody: REPLY,
	});
	await collector.drain();
	if (!readLabel) return null;
	const row = await db
		.getAdapter()
		.getMain<{ billing_type: string | null }>(
			"SELECT billing_type FROM requests WHERE id = ?",
			[requestId],
		);
	expect(row).not.toBeNull();
	return row?.billing_type ?? null;
}

describe("a billed response holds the login", () => {
	it("with the switch on, an Opus response billed to extra usage writes the billed hold with family opus", async () => {
		const before = Date.now();
		const label = await record({});
		const after = Date.now();
		expect(label).toBe("overage");
		expect(holdCalls).toHaveLength(1);
		const [accountId, billedAt, family] = holdCalls[0] ?? [];
		expect(accountId).toBe(ACCOUNT_ID);
		expect(family).toBe("opus");
		expect(billedAt).toBeGreaterThanOrEqual(before);
		expect(billedAt).toBeLessThanOrEqual(after);
	});

	it("with the stored switch off, the guarded write changes nothing and the request is still labelled overage", async () => {
		// The recorder no longer gates on a copy of the switch: it always
		// attempts the guarded write, and the write's stored-switch check
		// declines (stubbed here to report no row changed).
		holdSpy.mockImplementationOnce(async (accountId, billedAt, family) => {
			holdCalls.push([accountId, billedAt, family]);
			return false;
		});
		const label = await record({});
		expect(label).toBe("overage");
		expect(holdCalls).toHaveLength(1);
	});

	it("a response not billed to extra usage writes no hold", async () => {
		const label = await record({
			responseHeaders: { "content-type": "application/json" },
		});
		expect(label).toBe("plan");
		expect(holdCalls).toEqual([]);
	});

	it("with the write queue full, the billed hold is still written", async () => {
		const full = spyOn(writer, "enqueue").mockImplementation(() => false);
		try {
			await record({}, { readLabel: false });
		} finally {
			full.mockRestore();
		}
		expect(holdCalls.map(([id, , family]) => [id, family])).toEqual([
			[ACCOUNT_ID, "opus"],
		]);
	});

	it("a Sonnet response billed to extra usage writes the billed hold with family sonnet", async () => {
		await record({
			accounting: {
				accountGeneration: 1,
				provider: "anthropic",
				model: "claude-sonnet-5-5",
				nativeCache: true,
				internal: false,
			},
		});
		expect(holdCalls.map(([, , family]) => family)).toEqual(["sonnet"]);
	});

	it("with no model on the start message, the billed family is null", async () => {
		await record({
			accounting: {
				accountGeneration: 1,
				provider: "anthropic",
				model: null,
				nativeCache: true,
				internal: false,
			},
		});
		expect(holdCalls.map(([, , family]) => family)).toEqual([null]);
	});

	it("a billed response after the member resumed the login writes the billed hold again", async () => {
		await record({});
		// The member resumes the login between the two responses; the recorder
		// keeps no memory of the earlier hold, so the next billed response
		// reaches the guarded write again.
		await db.resumeAccount(ACCOUNT_ID);
		await record({});
		expect(holdCalls).toHaveLength(2);
	});
});

describe("the stored switch, not a copy taken at selection, gates the hold", () => {
	it("switch turned on after selection: a billed response pauses the account with reason overage", async () => {
		// A real database, no stub: the guarded write is the only gate.
		const realDb = new DatabaseOperations(":memory:", { cacheSize: -2048 });
		const realWriter = new AsyncDbWriter();
		const realCollector = new UsageCollector(
			realDb,
			realWriter,
			() => false,
			() => {},
		);
		try {
			await realDb
				.getAdapter()
				.run(
					"INSERT INTO accounts (id, name, provider, created_at, auto_pause_on_overage_enabled) VALUES (?, 'claude', 'anthropic', 1, 1)",
					[ACCOUNT_ID],
				);
			const requestId = "request-switch-after-selection";
			realCollector.handleStart({
				type: "start",
				messageId: "message-switch-after-selection",
				requestId,
				accountId: ACCOUNT_ID,
				method: "POST",
				path: "/v1/messages",
				timestamp: Date.now(),
				requestHeaders: {},
				requestBody: null,
				project: null,
				responseStatus: 200,
				responseHeaders: { "content-type": "application/json", ...BILLED },
				isStream: false,
				accountBillingType: null,
				accountName: "claude",
				agentUsed: null,
				comboName: null,
				apiKeyId: null,
				apiKeyName: null,
				retryAttempt: 0,
				failoverAttempts: 0,
				providerName: "anthropic",
				accounting: {
					accountGeneration: 1,
					provider: "anthropic",
					model: "claude-opus-5-5",
					nativeCache: true,
					internal: false,
				},
			} as StartMessage);
			await realCollector.handleEnd({
				type: "end",
				requestId,
				success: true,
				responseBody: REPLY,
			});
			await realCollector.drain();
			await new Promise((resolve) => setTimeout(resolve, 50));
			const row = await realDb
				.getAdapter()
				.getMain<{ paused: number; pause_reason: string | null }>(
					"SELECT paused, pause_reason FROM accounts WHERE id = ?",
					[ACCOUNT_ID],
				);
			expect(row).toEqual({ paused: 1, pause_reason: "overage" });
		} finally {
			realCollector.dispose();
			await realWriter.dispose();
			await realDb.close();
		}
	});

	it("stored switch off: the guarded write changes nothing", async () => {
		const realDb = new DatabaseOperations(":memory:", { cacheSize: -2048 });
		try {
			await realDb
				.getAdapter()
				.run(
					"INSERT INTO accounts (id, name, provider, created_at, auto_pause_on_overage_enabled) VALUES (?, 'claude', 'anthropic', 1, 0)",
					[ACCOUNT_ID],
				);
			expect(await realDb.holdForBilledResponse(ACCOUNT_ID, 1, "opus")).toBe(
				false,
			);
		} finally {
			await realDb.close();
		}
	});
});

describe("a response whose headers report a full window holds the login", () => {
	const RESET_S = Math.floor(Date.now() / 1000) + 3600;
	const full = (
		window: "5h" | "7d",
		utilization: string,
		reset: number = RESET_S,
	) => ({
		[`anthropic-ratelimit-unified-${window}-utilization`]: utilization,
		[`anthropic-ratelimit-unified-${window}-reset`]: String(reset),
	});

	/** Record one reply on a fresh database; returns the holds it stored. */
	async function holdsAfter(headers: Record<string, string>, switchOn = 1) {
		return (await inputsAfter(headers, switchOn))?.holds?.holds ?? [];
	}

	async function inputsAfter(
		headers: Record<string, string>,
		switchOn = 1,
		setup?: (db: DatabaseOperations) => Promise<unknown>,
	) {
		const realDb = new DatabaseOperations(":memory:", { cacheSize: -2048 });
		const realWriter = new AsyncDbWriter();
		const realCollector = new UsageCollector(
			realDb,
			realWriter,
			() => false,
			() => {},
		);
		try {
			await realDb
				.getAdapter()
				.run(
					"INSERT INTO accounts (id, name, provider, created_at, auto_pause_on_overage_enabled) VALUES (?, 'claude', 'anthropic', 1, ?)",
					[ACCOUNT_ID, switchOn],
				);
			await setup?.(realDb);
			realCollector.handleStart({
				type: "start",
				messageId: "message-full-window",
				requestId: "request-full-window",
				accountId: ACCOUNT_ID,
				method: "POST",
				path: "/v1/messages",
				timestamp: Date.now(),
				requestHeaders: {},
				requestBody: null,
				project: null,
				responseStatus: 200,
				responseHeaders: { "content-type": "application/json", ...headers },
				isStream: false,
				accountBillingType: null,
				accountName: "claude",
				agentUsed: null,
				comboName: null,
				apiKeyId: null,
				apiKeyName: null,
				retryAttempt: 0,
				failoverAttempts: 0,
				providerName: "anthropic",
				accounting: {
					accountGeneration: 1,
					provider: "anthropic",
					model: "claude-opus-5-5",
					nativeCache: true,
					internal: false,
				},
			} as StartMessage);
			await realCollector.handleEnd({
				type: "end",
				requestId: "request-full-window",
				success: true,
				responseBody: REPLY,
			});
			await realCollector.drain();
			await new Promise((resolve) => setTimeout(resolve, 50));
			return await realDb.getExtraUsageHoldInputs(ACCOUNT_ID);
		} finally {
			realCollector.dispose();
			await realWriter.dispose();
			await realDb.close();
		}
	}

	it.each([
		["5h", "1.0", "five_hour"],
		["7d", "1.01", "seven_day"],
	] as const)("holds on a full %s window", async (window, value, windowKey) => {
		expect(await holdsAfter(full(window, value))).toMatchObject([
			{ windowKey, scope: "account", resetsAtMs: RESET_S * 1000 },
		]);
	});

	it.each([
		["below full", full("5h", "0.99")],
		["no reset", { "anthropic-ratelimit-unified-5h-utilization": "1.0" }],
		["a past reset", full("5h", "1.0", 1_000_000)],
		["a 5h reset too far out", full("5h", "1.0", RESET_S + 5 * 3600)],
		["a 7d reset too far out", full("7d", "1.0", RESET_S + 8 * 86400)],
		["a reset in milliseconds", full("5h", "1.0", RESET_S * 1000)],
	])("writes no hold with %s", async (_case, headers) => {
		expect(await holdsAfter(headers)).toEqual([]);
	});

	it("leaves a billed-to-extra-usage pause for a usage poll to lift", async () => {
		const inputs = await inputsAfter(full("5h", "1.0"), 1, (db) =>
			db
				.getAdapter()
				.run(
					"UPDATE accounts SET paused = 1, pause_reason = 'overage', overage_billed_at = ?, overage_billed_family = 'fable' WHERE id = ?",
					[Date.now() - 1000, ACCOUNT_ID],
				),
		);

		expect(inputs).toMatchObject({ paused: true, pauseReason: "overage" });
		expect(inputs?.holds?.holds).toMatchObject([{ windowKey: "five_hour" }]);
	});

	it("keeps both holds when two readings are written at once", async () => {
		const db = new DatabaseOperations(":memory:", { cacheSize: -2048 });
		try {
			await db
				.getAdapter()
				.run(
					"INSERT INTO accounts (id, name, provider, created_at, auto_pause_on_overage_enabled) VALUES (?, 'claude', 'anthropic', 1, 1)",
					[ACCOUNT_ID],
				);
			const now = Date.now();
			const reading = (windowKey: "five_hour" | "seven_day") => [
				{
					windowKey,
					utilization: 100,
					resetsAtMs: now + 3_600_000,
					scope: "account" as const,
					modelFamily: null,
					active: true,
				},
			];

			await Promise.all([
				db.applyReadingToExtraUsageHolds(ACCOUNT_ID, reading("five_hour"), now),
				db.applyReadingToExtraUsageHolds(ACCOUNT_ID, reading("seven_day"), now),
			]);

			const inputs = await db.getExtraUsageHoldInputs(ACCOUNT_ID);
			expect(inputs?.holds?.holds.map((hold) => hold.windowKey)).toEqual([
				"five_hour",
				"seven_day",
			]);
		} finally {
			await db.close();
		}
	});

	it("writes no hold with the switch off", async () => {
		expect(await holdsAfter(full("5h", "1.0"), 0)).toEqual([]);
	});
});
