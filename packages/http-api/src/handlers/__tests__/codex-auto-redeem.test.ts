import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Config } from "@hov-router/config";
import { DatabaseOperations } from "@hov-router/database";
import type { AccountResponse } from "@hov-router/types";
import {
	createAccountCodexAutoRedeemHandler,
	createAccountsListHandler,
} from "../accounts";

const CONFIG = {
	getUsageThrottlingFiveHourEnabled: () => true,
	getUsageThrottlingWeeklyEnabled: () => true,
} as unknown as Config;

let dbOps: DatabaseOperations;

async function insertAccount(
	id: string,
	provider: string,
	customEndpoint: string | null = null,
) {
	await dbOps.getAdapter().run(
		`INSERT INTO accounts (id, name, provider, refresh_token, access_token, expires_at, created_at, custom_endpoint)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		[
			id,
			`name-${id}`,
			provider,
			"refresh",
			"access",
			Date.now() + 3_600_000,
			Date.now(),
			customEndpoint,
		],
	);
}

async function readFlag(id: string): Promise<number> {
	const row = await dbOps
		.getAdapter()
		.getMain<{ v: number }>(
			"SELECT codex_auto_redeem_enabled as v FROM accounts WHERE id = ?",
			[id],
		);
	return Number(row?.v);
}

function post(body: unknown, contentType = "application/json"): Request {
	return new Request("http://localhost/api/accounts/x/codex-auto-redeem", {
		method: "POST",
		headers: { "content-type": contentType },
		body: typeof body === "string" ? body : JSON.stringify(body),
	});
}

beforeEach(() => {
	dbOps = new DatabaseOperations(":memory:", { walMode: false });
});

afterEach(async () => {
	await dbOps.dispose();
});

describe("POST /api/accounts/:id/codex-auto-redeem", () => {
	it("turns the switch on for a Codex subscription account and back off", async () => {
		await insertAccount("c1", "codex");
		const handler = createAccountCodexAutoRedeemHandler(dbOps);

		const on = await handler(post({ enabled: 1 }), "c1");
		expect(on.status).toBe(200);
		expect(await on.json()).toMatchObject({
			success: true,
			codexAutoRedeemEnabled: true,
		});
		expect(await readFlag("c1")).toBe(1);

		const off = await handler(post({ enabled: 0 }), "c1");
		expect(off.status).toBe(200);
		expect(await off.json()).toMatchObject({ codexAutoRedeemEnabled: false });
		expect(await readFlag("c1")).toBe(0);
	});

	it("refuses an account that holds no banked resets and leaves the switch off", async () => {
		await insertAccount("a1", "anthropic");
		await insertAccount("c2", "codex", "https://codex.example.test/v1");
		const handler = createAccountCodexAutoRedeemHandler(dbOps);
		expect((await handler(post({ enabled: 1 }), "a1")).status).toBe(400);
		expect((await handler(post({ enabled: 1 }), "c2")).status).toBe(400);
		expect(await readFlag("a1")).toBe(0);
		expect(await readFlag("c2")).toBe(0);
	});

	it("rejects a bad body with 400", async () => {
		await insertAccount("c3", "codex");
		const handler = createAccountCodexAutoRedeemHandler(dbOps);
		expect((await handler(post({ enabled: 2 }), "c3")).status).toBe(400);
		expect((await handler(post({}), "c3")).status).toBe(400);
		expect((await handler(post({ enabled: "yes" }), "c3")).status).toBe(400);
		expect((await handler(post("not json"), "c3")).status).toBe(400);
		expect(await readFlag("c3")).toBe(0);
	});

	it("turns on only from an application/json request, which a cross-site page cannot send unasked", async () => {
		await insertAccount("c5", "codex");
		const handler = createAccountCodexAutoRedeemHandler(dbOps);
		for (const contentType of [
			"text/plain",
			"application/x-www-form-urlencoded",
			"multipart/form-data; boundary=x",
		]) {
			const res = await handler(post({ enabled: 1 }, contentType), "c5");
			expect(res.status).toBe(415);
		}
		const bare = new Request(
			"http://localhost/api/accounts/x/codex-auto-redeem",
			{
				method: "POST",
				body: JSON.stringify({ enabled: 1 }),
			},
		);
		bare.headers.delete("content-type");
		expect((await handler(bare, "c5")).status).toBe(415);
		expect(await readFlag("c5")).toBe(0);

		const ok = await handler(
			post({ enabled: 1 }, "Application/JSON; charset=utf-8"),
			"c5",
		);
		expect(ok.status).toBe(200);
		expect(await readFlag("c5")).toBe(1);
	});

	it("returns 404 for an unknown account", async () => {
		const res = await createAccountCodexAutoRedeemHandler(dbOps)(
			post({ enabled: 1 }),
			"missing",
		);
		expect(res.status).toBe(404);
	});
});

describe("GET /api/accounts: automatic use of banked resets", () => {
	async function listAccount(id: string): Promise<AccountResponse> {
		const res = await createAccountsListHandler(dbOps, CONFIG)();
		const accounts = (await res.json()) as AccountResponse[];
		const found = accounts.find((a) => a.id === id);
		if (!found) throw new Error("account missing from list");
		return found;
	}

	it("reports the switch and no automatic use by default", async () => {
		await insertAccount("c4", "codex");
		const account = await listAccount("c4");
		expect(account.codexAutoRedeemEnabled).toBe(false);
		expect(account.bankedResets?.lastAutomaticUse).toBeNull();
	});

	it("opts in per account, rejects an invalid wait choice and clears it on disable", async () => {
		await insertAccount("c1", "codex");
		await insertAccount("c2", "codex");
		const handler = createAccountCodexAutoRedeemHandler(dbOps);
		const set = (body: unknown) => handler(post(body), "c1");
		expect((await set({ enabled: 1, waitForRefill: "yes" })).status).toBe(400);
		expect((await set({ enabled: 0, waitForRefill: 1 })).status).toBe(400);
		expect(await readFlag("c1")).toBe(0);
		const response = await set({ enabled: 1, waitForRefill: 1 });
		expect(await response.json()).toMatchObject({
			codexAutoRedeemEnabled: true,
			codexAutoRedeemWaitForRefill: true,
		});
		expect(
			(await dbOps.getAccount("c1"))?.codex_auto_redeem_wait_for_refill,
		).toBe(true);
		expect((await listAccount("c1")).codexAutoRedeemWaitForRefill).toBe(true);
		expect((await listAccount("c2")).codexAutoRedeemWaitForRefill).toBe(false);
		await set({ enabled: 0 });
		expect((await listAccount("c1")).codexAutoRedeemWaitForRefill).toBe(false);
		await set({ enabled: 1 });
		expect(await listAccount("c1")).toMatchObject({
			codexAutoRedeemEnabled: true,
			codexAutoRedeemWaitForRefill: false,
		});
	});

	it("stores on-demand timing without opting in other accounts and preserves legacy POST behavior", async () => {
		await insertAccount("c1", "codex");
		await insertAccount("c2", "codex");
		const handler = createAccountCodexAutoRedeemHandler(dbOps);
		const set = (body: unknown) => handler(post(body), "c1");

		for (const body of [
			{ enabled: 1, onDemand: 2 },
			{ enabled: 1, onDemand: "1" },
			{ enabled: 0, onDemand: 1 },
			{ enabled: 1, waitForRefill: 1, onDemand: 1 },
		]) {
			expect((await set(body)).status).toBe(400);
		}
		expect(await readFlag("c1")).toBe(0);

		const response = await set({ enabled: 1, waitForRefill: 0, onDemand: 1 });
		expect(response.status).toBe(200);
		const demandTiming = {
			codexAutoRedeemEnabled: true,
			codexAutoRedeemWaitForRefill: false,
			codexAutoRedeemOnDemand: true,
		};
		expect(await response.json()).toMatchObject(demandTiming);
		expect(await listAccount("c1")).toMatchObject(demandTiming);
		expect((await listAccount("c2")).codexAutoRedeemOnDemand).toBe(false);

		await set({ enabled: 1, waitForRefill: 1, onDemand: 0 });
		expect(await listAccount("c1")).toMatchObject({
			codexAutoRedeemWaitForRefill: true,
			codexAutoRedeemOnDemand: false,
		});
		await set({ enabled: 1, onDemand: 1 });
		await set({ enabled: 0 });
		expect(await listAccount("c1")).toMatchObject({
			codexAutoRedeemEnabled: false,
			codexAutoRedeemWaitForRefill: false,
			codexAutoRedeemOnDemand: false,
		});
		await set({ enabled: 1, onDemand: 1 });
		await set({ enabled: 1 });
		expect(await listAccount("c1")).toMatchObject({
			codexAutoRedeemEnabled: true,
			codexAutoRedeemWaitForRefill: false,
			codexAutoRedeemOnDemand: false,
		});
	});

	it("reports the latest automatic request, including one still open", async () => {
		await insertAccount("c5", "codex");
		await dbOps.setCodexAutoRedeemEnabled("c5", true);
		const redemptions = dbOps.getCodexResetRedemptionsRepository();
		await redemptions.insertPending({
			requestId: "00000000-0000-4000-8000-000000000001",
			accountId: "c5",
			creditId: "credit-1",
			chatgptAccountHash: null,
			availableBefore: 2,
			at: 1_000,
			automatic: true,
			observedAt: 1_000,
		});
		await redemptions.recordOutcome("00000000-0000-4000-8000-000000000001", {
			attemptedAt: 1_000,
			state: "unknown",
			code: null,
			windowsReset: null,
			httpStatus: null,
			at: 1_500,
		});
		// A person's later request is not an automatic use.
		await dbOps.getAdapter().run(
			`INSERT INTO codex_reset_redemptions (request_id, account_id, state, requested_at, attempted_at, completed_at, code)
				 VALUES ('manual', 'c5', 'done', 5000, 5000, 5100, 'reset')`,
		);

		const account = await listAccount("c5");
		expect(account.codexAutoRedeemEnabled).toBe(true);
		expect(account.bankedResets?.lastAutomaticUse).toEqual({
			requestId: "00000000-0000-4000-8000-000000000001",
			state: "unknown",
			outcome: "unclear",
			requestedAt: 1_000,
			completedAt: null,
			attempts: 1,
		});
	});

	it("leaves a non-Codex account without the switch or banked resets", async () => {
		await insertAccount("a2", "anthropic");
		const account = await listAccount("a2");
		expect(account.codexAutoRedeemEnabled).toBe(false);
		expect(account.bankedResets).toBeUndefined();
	});
});
