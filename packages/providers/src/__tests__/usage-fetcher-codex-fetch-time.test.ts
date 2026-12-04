/**
 * A Codex usage snapshot carries when its request went out (#1114). Automatic
 * use of a banked reset counts a reading as room only when the request went
 * out after the last reset request, since a reading fetched before it can
 * still show the old window.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { type UsageSnapshotPayload, usageCache } from "../usage-fetcher";

const originalFetch = globalThis.fetch;
const accountId = "codex-fetch-time-test";

afterEach(() => {
	usageCache.stopPolling(accountId);
	usageCache.delete(accountId);
	globalThis.fetch = originalFetch;
});

describe("Codex usage snapshot fetch time", () => {
	it("is taken before the request goes out, not when the answer lands", async () => {
		let requestedAt = 0;
		globalThis.fetch = (async () => {
			requestedAt = Date.now();
			// The answer lands well after the request went out.
			await new Promise((resolve) => setTimeout(resolve, 30));
			return Response.json({
				rate_limit: {
					allowed: false,
					limit_reached: true,
					primary_window: {
						used_percent: 100,
						reset_at: Math.floor(Date.now() / 1000) + 5 * 86_400,
						limit_window_seconds: 604_800,
					},
					secondary_window: null,
				},
			});
		}) as typeof fetch;

		const before = Date.now();
		const payload = await new Promise<UsageSnapshotPayload>((resolve) => {
			usageCache.startPolling(
				accountId,
				"fake-token",
				"codex",
				60_000,
				undefined,
				undefined,
				undefined,
				resolve,
			);
		});
		const landed = Date.now();

		expect(payload.provider).toBe("codex");
		expect(typeof payload.fetchStartedAt).toBe("number");
		expect(payload.fetchStartedAt).toBeGreaterThanOrEqual(before);
		expect(payload.fetchStartedAt).toBeLessThanOrEqual(requestedAt);
		expect(landed - (payload.fetchStartedAt ?? landed)).toBeGreaterThanOrEqual(
			25,
		);
	});
});
