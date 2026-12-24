import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { api } from "./api";

const descriptors = new Map(
	["fetch", "localStorage", "window"].map((key) => [
		key,
		Object.getOwnPropertyDescriptor(globalThis, key),
	]),
);
const fetchMock = mock(async (_url: unknown, _init?: RequestInit) =>
	Response.json({
		incidents: [],
		counts: { attention: 0, active: 0, advisories: 0, resolved: 0 },
		rules: [],
		webhook: { configured: false, kind: "none", lastError: null },
		ok: true,
	}),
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

function called(): Array<[string, string]> {
	return fetchMock.mock.calls.map(([url, init]) => [
		String(url),
		init?.method ?? "GET",
	]);
}

describe("alert requests (#1202)", () => {
	it("lists incidents from /api/alerts", async () => {
		await api.getAlerts(25);
		expect(called()).toEqual([["/api/alerts?limit=25", "GET"]]);
	});

	it("acknowledges, snoozes, and resolves an incident by encoded id", async () => {
		await api.acknowledgeAlert("inc/1");
		await api.snoozeAlert("inc/1", { durationMinutes: 60 });
		await api.resolveAlert("inc/1");
		expect(called()).toEqual([
			["/api/alerts/inc%2F1", "POST"],
			["/api/alerts/inc%2F1/snooze", "POST"],
			["/api/alerts/inc%2F1/resolve", "POST"],
		]);
	});

	it("acknowledges all, fetches/updates config, and triggers webhook test", async () => {
		await api.acknowledgeAllAlerts();
		await api.getAlertsConfig();
		await api.updateAlertsConfig({
			ruleOverrides: { "pool.exhausted": "off" },
		});
		await api.testAlertWebhook();
		expect(called()).toEqual([
			["/api/alerts/acknowledge-all", "POST"],
			["/api/alerts/config", "GET"],
			["/api/alerts", "POST"],
			["/api/alerts/test", "POST"],
		]);
	});
});
