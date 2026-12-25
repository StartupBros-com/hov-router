import { afterEach, describe, expect, it } from "bun:test";
import { hashChatGptAccountId, usageCache } from "@hov-router/providers";
import type { Account } from "@hov-router/types";
import {
	formatUsageWindowDisplay,
	refreshCodexUsageFromMetadata,
} from "./server";

const originalFetch = globalThis.fetch;
const account = {
	id: "manual-codex-refresh-test",
	name: "synthetic-codex",
	provider: "codex",
	custom_endpoint: null,
	rate_limited_until: null,
} as Account;
const reset = Math.floor(Date.now() / 1000) + 3600;
const window = (used_percent: unknown) => ({ used_percent, reset_at: reset });

afterEach(() => {
	globalThis.fetch = originalFetch;
	usageCache.delete(account.id);
});

describe("manual Codex metadata refresh (fake transport)", () => {
	it.each([
		{
			name: "windowless exhaustion",
			primary: null,
			secondary: null,
			allowed: false,
			reached: true,
			limited: true,
			display: "5h: unavailable, 7d: unavailable",
		},
		{
			name: "explicit zero",
			primary: window(0),
			secondary: window(0),
			limited: false,
			display: "5h: 0%, 7d: 0%",
		},
		{
			name: "real percentages",
			primary: window(12),
			secondary: window(55),
			limited: false,
			display: "5h: 12%, 7d: 55%",
		},
		{
			name: "disallowed with windows",
			primary: window(12),
			secondary: window(55),
			allowed: false,
			limited: true,
			display: "5h: 12%, 7d: 55%",
		},
		{
			name: "limit reached with windows",
			primary: window(12),
			secondary: window(55),
			reached: true,
			limited: true,
			display: "5h: 12%, 7d: 55%",
		},
		{
			name: "exhausted percentage",
			primary: window(100),
			secondary: window(55),
			limited: true,
			display: "5h: 100%, 7d: 55%",
		},
		{
			name: "active cooldown",
			primary: window(0),
			secondary: window(0),
			cooldown: Date.now() + 600_000,
			limited: true,
			display: "5h: 0%, 7d: 0%",
		},
		{
			name: "expired cooldown",
			primary: window(0),
			secondary: window(0),
			cooldown: 1,
			limited: false,
			display: "5h: 0%, 7d: 0%",
		},
		{
			name: "omitted primary",
			secondary: window(55),
			limited: false,
			display: "5h: unavailable, 7d: 55%",
		},
		{
			name: "null primary",
			primary: null,
			secondary: window(55),
			limited: false,
			display: "5h: unavailable, 7d: 55%",
		},
		{
			name: "malformed primary",
			primary: "bad",
			secondary: window(55),
			limited: false,
			display: "5h: unavailable, 7d: 55%",
		},
		{
			name: "missing utilization",
			primary: {},
			secondary: window(55),
			limited: false,
			display: "5h: unavailable, 7d: 55%",
		},
		{
			name: "null utilization",
			primary: window(null),
			secondary: window(55),
			limited: false,
			display: "5h: unavailable, 7d: 55%",
		},
		{
			name: "malformed utilization",
			primary: window("0"),
			secondary: window(55),
			limited: false,
			display: "5h: unavailable, 7d: 55%",
		},
		{
			name: "weekly-only free plan",
			primary: window(30),
			secondary: null,
			plan: "free",
			limited: false,
			display: "5h: unavailable, 7d: 30%",
		},
		{
			name: "weekly-only primary duration",
			primary: { ...window(30), limit_window_seconds: 604800 },
			secondary: null,
			limited: false,
			display: "5h: unavailable, 7d: 30%",
		},
		{
			name: "missing windows",
			limited: false,
			display: "5h: unavailable, 7d: unavailable",
		},
	])("reports $name without inventing utilization or pinging", async (testCase) => {
		const calls: string[] = [];
		globalThis.fetch = (async (url: string | URL | Request) => {
			calls.push(String(url));
			if (!String(url).includes("/usage"))
				throw new Error("unexpected inference request");
			return Response.json({
				plan_type: testCase.plan,
				rate_limit: {
					allowed: testCase.allowed ?? true,
					limit_reached: testCase.reached ?? false,
					primary_window: testCase.primary,
					secondary_window: testCase.secondary,
				},
			});
		}) as typeof fetch;
		const current = {
			...account,
			rate_limited_until: testCase.cooldown ?? null,
		};
		const logs: unknown[] = [];
		const result = await refreshCodexUsageFromMetadata(
			current,
			"fake-token",
			{
				getAccount: async () => current,
			},
			{ run: async () => {} },
			{
				info: (message) => {
					logs.push(message);
				},
				warn: () => {},
			},
		);
		expect(logs).toEqual([
			`Codex usage refreshed (free endpoint) for '${account.name}': ${testCase.display.replaceAll(": ", "=")}${testCase.limited ? " (rate-limited)" : ""}`,
		]);
		expect(result).toEqual({
			success: true,
			message: testCase.limited
				? `Usage refreshed for '${account.name}' — account is rate limited (${testCase.display}).`
				: `Usage refreshed for '${account.name}' (${testCase.display}).`,
		});
		expect(calls).toHaveLength(1);
		expect(
			usageCache.getSnapshot(account.id)?.data.codex_subscription,
		).toMatchObject({
			allowed: testCase.allowed ?? true,
			limitReached: testCase.reached ?? false,
		});
	});

	it.each(
		[
			{},
			{ error: "unavailable" },
			[],
			{ rate_limit: "bad" },
			{ rate_limit: { allowed: "false", limit_reached: 1 } },
		].map((body) => ({ body })),
	)("returns the fallback signal without caching invalid JSON 200 payload %j", async ({
		body,
	}) => {
		const calls: string[] = [];
		globalThis.fetch = (async (url: string | URL | Request) => {
			calls.push(String(url));
			return Response.json(body);
		}) as typeof fetch;
		expect(
			await refreshCodexUsageFromMetadata(
				account,
				"fake-token",
				{ getAccount: async () => account },
				{ run: async () => {} },
			),
		).toBeNull();
		expect(usageCache.getSnapshot(account.id)).toBeNull();
		expect(calls).toHaveLength(1);
		expect(calls[0]).toContain("/usage");
	});

	it("hands the account and its fresh reset counts to the reset-credit observer", async () => {
		globalThis.fetch = (async () =>
			Response.json({
				rate_limit: {
					allowed: true,
					limit_reached: false,
					primary_window: window(12),
					secondary_window: window(55),
				},
				rate_limit_reset_credits: {
					available_count: 2,
					applicable_available_count: 1,
				},
			})) as typeof fetch;
		const seen: {
			accountId: string;
			data: unknown;
			fetchedFor?: string | null;
		}[] = [];
		const payload = Buffer.from(
			JSON.stringify({
				"https://api.openai.com/auth": { chatgpt_account_id: "synthetic" },
			}),
		).toString("base64url");
		const result = await refreshCodexUsageFromMetadata(
			account,
			`header.${payload}.signature`,
			{ getAccount: async () => account },
			{ run: async () => {} },
			{ info: () => {}, warn: () => {} },
			{
				observeUsageData: async (accountId, data, fetchedFor) => {
					seen.push({ accountId, data, fetchedFor });
				},
			},
		);
		expect(result?.success).toBe(true);
		expect(seen).toHaveLength(1);
		expect(seen[0].accountId).toBe(account.id);
		expect(seen[0].fetchedFor).toBe(hashChatGptAccountId("synthetic"));
		expect(seen[0].data).toMatchObject({
			reset_credits_available_count: 2,
			reset_credits_applicable_count: 1,
			reset_credits_present: true,
		});
	});

	it("does not reach the observer when the endpoint switched during the refresh", async () => {
		globalThis.fetch = (async () =>
			Response.json({
				rate_limit: {
					allowed: true,
					limit_reached: false,
					primary_window: window(12),
					secondary_window: window(55),
				},
				rate_limit_reset_credits: { available_count: 2 },
			})) as typeof fetch;
		const seen: string[] = [];
		const result = await refreshCodexUsageFromMetadata(
			account,
			"fake-token",
			{
				getAccount: async () => ({
					...account,
					custom_endpoint: "https://example.invalid/v1",
				}),
			},
			{ run: async () => {} },
			{ info: () => {}, warn: () => {} },
			{
				observeUsageData: async (accountId) => {
					seen.push(accountId);
				},
			},
		);
		expect(result?.success).toBe(false);
		expect(seen).toEqual([]);
	});

	it("returns the fallback signal only when metadata actually fails", async () => {
		globalThis.fetch = (async () =>
			new Response("unavailable", { status: 503 })) as typeof fetch;
		expect(
			await refreshCodexUsageFromMetadata(
				account,
				"fake-token",
				{
					getAccount: async () => account,
				},
				{ run: async () => {} },
			),
		).toBeNull();
		expect(usageCache.getSnapshot(account.id)).toBeNull();
	});
});

describe("formatUsageWindowDisplay", () => {
	// The ping refresh path reads UsageData windows, which are null when Codex
	// did not report the window. A missing window is unknown, not 0% used.
	it("shows an unreported window as unavailable rather than 0%", () => {
		expect(formatUsageWindowDisplay(null)).toBe("unavailable");
		expect(formatUsageWindowDisplay(undefined)).toBe("unavailable");
	});

	it("shows a reported utilization, including zero, as a percentage", () => {
		expect(formatUsageWindowDisplay(0)).toBe("0%");
		expect(formatUsageWindowDisplay(42)).toBe("42%");
		expect(formatUsageWindowDisplay(100)).toBe("100%");
	});
});
