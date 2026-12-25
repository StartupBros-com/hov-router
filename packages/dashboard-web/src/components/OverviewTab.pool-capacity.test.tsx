import { describe, expect, it } from "bun:test";
import { queryKeys } from "../lib/query-keys";
import { OverviewTab } from "./OverviewTab";
import {
	renderPage,
	seedState,
	type TestState,
} from "./page-state-test-helpers";

const analyticsKey = queryKeys.analytics(
	"24h",
	{ accounts: [], models: [], status: "all" },
	"normal",
);

function render(
	state: TestState,
	accounts: unknown[] = [],
	bulletin?: unknown,
) {
	return renderPage(<OverviewTab />, (client) => {
		if (bulletin) client.setQueryData(queryKeys.resetAdvisories(), bulletin);
		client.setQueryData(analyticsKey, {
			timeSeries: [],
			totals: { requests: 0 },
			modelDistribution: [],
		});
		client.setQueryData(queryKeys.storage(), { integrity_status: "unchecked" });
		client.setQueryData(queryKeys.recentErrors(24), []);
		seedState(client, queryKeys.accounts(), state, accounts);
	});
}

describe("Codex announcements in Overview", () => {
	const now = Date.now();
	const time = (hours: number) =>
		new Date(now + hours * 3_600_000).toISOString();
	const notice = {
		id: "example",
		kind: "reset_announced",
		product: "codex",
		timing: "by",
		expectedAt: time(1),
		expiresAt: time(2),
		announcedAt: time(-2),
		sourceZone: "-08:00",
		sourceUrl: "https://example.org/news/1",
		plans: null,
		windows: null,
	};
	const bulletin = {
		status: "current",
		issuedAt: time(-1),
		validUntil: time(3),
		advisories: [notice],
	};
	it("shows a qualified source and unknown eligibility even without a chart", () => {
		const html = render("empty", [], bulletin);
		const summary = html.split("<aside")[1].split("</summary>")[0];
		expect(summary).toContain("<summary");
		expect(summary).toContain("Codex reset announced");
		expect(summary).toContain("Expected by");
		expect(summary).not.toContain("Plans and windows unspecified");
		expect(html).toContain("UTC-08:00");
		expect(html).toContain("Plans and windows unspecified");
		expect(html).toContain('href="https://example.org/news/1"');
		expect(html).toContain('rel="noopener noreferrer"');
		expect(html).toContain("No pool capacity yet.");
	});
	it("keeps the scheduled refill and reset controls identical, with a separate local comparison", () => {
		const rows = [
			{
				id: "a",
				name: "a",
				provider: "codex",
				usageData: {
					five_hour: { utilization: 40, resets_at: time(2) },
					seven_day: { utilization: 100, resets_at: time(6) },
				},
			},
		];
		const html = render("cached", rows, bulletin);
		expect(
			html.includes("1 full weekly window is scheduled to reset later"),
		).toBe(true);
		expect(html.replace(/<aside[^>]*>.*?<\/aside>/s, "")).toBe(
			render("cached", rows),
		);
	});
	it("shows a stale warning and explicit scope without asserting an account has recovered", () => {
		const html = render("empty", [], {
			...bulletin,
			status: "stale",
			advisories: [
				{ ...notice, plans: ["Pro"], windows: ["five_hour"], timing: "around" },
			],
		});
		expect(html.includes("Last known announcement")).toBe(true);
		expect(html).toContain("Expected around");
		expect(html).toContain("Pro · 5-hour");
		expect(html).not.toContain("weekly window is scheduled");
	});
	it("hides empty, disabled and expired results including cached entries in open tabs", () => {
		for (const input of [
			{ status: "disabled", advisories: [] },
			{ ...bulletin, advisories: [] },
			{ ...bulletin, validUntil: time(-1) },
			{
				...bulletin,
				advisories: [{ ...notice, expectedAt: time(-2), expiresAt: time(-1) }],
			},
		]) {
			expect(render("empty", [], input)).not.toContain("Codex reset announced");
		}
	});
});

describe("Overview Pool capacity when accounts fail", () => {
	it("says Pool capacity could not load when accounts never loaded", () => {
		const html = render("error");
		expect(html).toContain(
			"Pool capacity could not load. Network error. Please check your connection and try again.",
		);
		expect(html).toContain('role="alert"');
		expect(html).not.toContain("Failed to fetch");
		expect(html).not.toContain("5h Pool");
	});

	for (const state of ["loading", "cached", "empty"] as const) {
		it(`keeps the shared pool state while accounts are ${state}`, () => {
			const html = render(state);
			expect(html).toContain("Pool capacity");
			expect(html).toContain(
				state === "loading" ? "Loading pool capacity" : "No pool capacity yet.",
			);
			expect(html).not.toContain("Pool capacity could not load");
		});
	}
	it("keeps cached provider pools and their shipped averages after a refresh error", () => {
		const reset = new Date(Date.now() + 3600000).toISOString();
		const html = render("cached", [
			{
				id: "a",
				name: "a",
				provider: "anthropic",
				isPrimary: true,
				usageData: {
					five_hour: { utilization: 40, resets_at: reset },
					seven_day: { utilization: 40, resets_at: reset },
				},
			},
			{
				id: "b",
				name: "b",
				provider: "codex",
				usageData: {
					five_hour: { utilization: 80, resets_at: reset },
					seven_day: { utilization: 80, resets_at: reset },
				},
			},
		]);
		expect(html).toContain('aria-label="Claude Max weekly"');
		expect(html).toContain('aria-label="Codex Pro weekly"');
		expect(html).toContain("40% used across the pool");
		expect(html).toContain("80% used across the pool");
		expect(html).toContain(">next</span>");
		expect(html).not.toContain("Pool capacity could not load");
	});
});
