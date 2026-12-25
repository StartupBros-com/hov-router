import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { api } from "./api";

// The server takes the automatic banked-reset switch as JSON only and answers
// any other content type with 415 (#1114), so the dashboard's request must be
// JSON with `enabled` as 1 or 0.

const descriptors = new Map(
	["fetch", "localStorage", "window"].map((key) => [
		key,
		Object.getOwnPropertyDescriptor(globalThis, key),
	]),
);
const fetchMock = mock(async (_url: unknown, _init?: RequestInit) =>
	Response.json({ success: true }),
);
beforeEach(() => {
	const storage = new Map<string, string>();
	for (const [key, value] of [
		["fetch", fetchMock],
		["window", new EventTarget()],
		[
			"localStorage",
			{
				getItem: (key: string) => storage.get(key) ?? null,
				setItem: (key: string, value: string) => storage.set(key, value),
				removeItem: (key: string) => storage.delete(key),
			},
		],
	] as const)
		Object.defineProperty(globalThis, key, {
			configurable: true,
			writable: true,
			value,
		});
	fetchMock.mockClear();
});
afterEach(() => {
	for (const [key, descriptor] of descriptors) {
		if (descriptor) Object.defineProperty(globalThis, key, descriptor);
		else Reflect.deleteProperty(globalThis, key);
	}
});

describe("api.updateAccountCodexAutoRedeem", () => {
	test("sends the explicit wait choice together with spending permission", async () => {
		await api.updateAccountCodexAutoRedeem("acct-1", true, true);
		expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
			enabled: 1,
			waitForRefill: 1,
		});
	});
	test("sends on-demand timing without asking to wait for a refill", async () => {
		await api.updateAccountCodexAutoRedeem("acct-1", true, false, true);
		expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
			enabled: 1,
			onDemand: 1,
		});
	});
	test("turning off sends neither optional timing flag", async () => {
		await api.updateAccountCodexAutoRedeem("acct-1", false, false, true);
		expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
			enabled: 0,
		});
	});
	for (const [enabled, value] of [
		[true, 1],
		[false, 0],
	] as const) {
		test(`posts {"enabled": ${value}} as JSON to the account's switch`, async () => {
			await api.updateAccountCodexAutoRedeem("acct-1", enabled);
			expect(fetchMock).toHaveBeenCalledTimes(1);
			const [url, init] = fetchMock.mock.calls[0] ?? [];
			expect(String(url)).toBe("/api/accounts/acct-1/codex-auto-redeem");
			expect(init?.method).toBe("POST");
			expect(JSON.parse(String(init?.body))).toEqual({ enabled: value });
			const type = new Headers(init?.headers).get("content-type");
			expect(type?.split(";")[0]?.trim().toLowerCase()).toBe(
				"application/json",
			);
		});
	}
});
