import { describe, expect, it } from "bun:test";
import type { AlertsListResponse, Incident } from "@hov-router/types";
import { queryKeys } from "../../lib/query-keys";
import {
	expectHeader,
	renderPage,
	seedState,
} from "../page-state-test-helpers";
import { AlertsTab } from "./AlertsTab";

const NOW = 1_800_000_000_000;
const HOUR = 60 * 60 * 1000;

function makeIncident(overrides: Partial<Incident> = {}): Incident {
	return {
		id: "inc-1",
		fingerprint: "account.auth_required:00000000-0000-4000-8000-000000000001",
		ruleId: "account.auth_required",
		category: "account",
		tier: "page",
		severity: "critical",
		status: "open",
		title: "Account needs re-authentication",
		summary: "Synthetic test incident.",
		blastRadius: "0 of 5 Anthropic accounts serving — pool down",
		action: { label: "Re-authenticate in Accounts", href: "/accounts" },
		accountId: "00000000-0000-4000-8000-000000000001",
		accountName: "max-primary",
		provider: "anthropic",
		model: null,
		evidence: {},
		occurrences: 1,
		flapCount: 0,
		firstSeenAt: NOW - HOUR,
		openedAt: NOW - HOUR,
		lastSeenAt: NOW - HOUR,
		resolvedAt: null,
		acknowledgedAt: null,
		snoozedUntil: null,
		notifiedAt: null,
		resolvedNotifiedAt: null,
		discordMessageId: null,
		deliveryError: null,
		...overrides,
	};
}

function makePayload(
	incidents: Incident[],
	overrides: Partial<AlertsListResponse> = {},
): AlertsListResponse {
	const active = incidents.filter(
		(i) => i.status === "open" && i.tier === "page",
	);
	const advisories = incidents.filter(
		(i) => i.status === "open" && i.tier === "advisory",
	);
	const resolved = incidents.filter((i) => i.status === "resolved");
	const attention = active.filter(
		(i) =>
			i.acknowledgedAt === null &&
			(i.snoozedUntil === null || i.snoozedUntil <= NOW),
	).length;
	return {
		incidents,
		counts: {
			attention,
			active: active.length,
			advisories: advisories.length,
			resolved: resolved.length,
		},
		rules: [],
		webhook: { configured: true, kind: "discord", lastError: null },
		...overrides,
	};
}

function render(payload: AlertsListResponse) {
	return renderPage(<AlertsTab />, (client) =>
		client.setQueryData(queryKeys.alerts(), payload, { updatedAt: NOW }),
	);
}

describe("Alerts states", () => {
	for (const state of ["loading", "error", "cached", "empty"] as const)
		it(state, () => {
			const html = renderPage(<AlertsTab />, (client) =>
				seedState(
					client,
					queryKeys.alerts(),
					state,
					state === "empty"
						? makePayload([])
						: makePayload([
								makeIncident({ title: "Synthetic critical incident" }),
							]),
				),
			);
			expectHeader(html, "alerts");
			if (state === "loading") {
				expect(html).toContain('role="status"');
				expect(html).toContain('aria-label="Loading alerts"');
				expect(html).not.toContain("All clear");
			}
			if (state === "error") {
				expect(html).toContain('role="alert"');
				expect(html).toContain("Alerts could not load");
				expect(html).toContain("Retry");
			}
			if (state === "cached") {
				expect(html).not.toContain('role="alert"');
				expect(html).toContain("Synthetic critical incident");
			}
			if (state === "empty") {
				expect(html).not.toContain('role="alert"');
				expect(html).toContain("All clear");
				expect(html).toContain("No active incidents.");
			}
		});
});

describe("Alerts incident presentation (#1202)", () => {
	it("marks critical and warning incidents in matching design-system tones without raw color literals", () => {
		const html = render(
			makePayload([
				makeIncident({ id: "c", severity: "critical", title: "Pool down" }),
				makeIncident({ id: "w", severity: "warning", title: "Account reauth" }),
			]),
		);
		expect(html).toContain('data-tone="danger"');
		expect(html).toContain(">Critical</span>");
		expect(html).toContain("text-(--danger)");
		expect(html).toContain('data-tone="warning"');
		expect(html).toContain(">Warning</span>");
		expect(html).toContain("text-(--warning)");
		expect(html).toContain("Pool impact:");
		expect(html).toContain('href="/accounts"');
		expect(html).not.toMatch(/\bamber-\d/);
	});

	it("shows All clear when only advisories or resolved incidents exist", () => {
		const html = render(
			makePayload([
				makeIncident({
					id: "adv",
					tier: "advisory",
					ruleId: "catalog.new_model",
					title: "New model advisory",
				}),
				makeIncident({
					id: "res",
					status: "resolved",
					resolvedAt: NOW - 10 * 60_000,
				}),
			]),
		);
		expect(html).toContain("All clear");
		expect(html).toContain("Advisories (1)");
		expect(html).toContain("History (1)");
		expect(html).not.toContain("Acknowledge all");
	});

	it("surfaces webhook delivery failure banner when webhook.lastError is set", () => {
		const html = render(
			makePayload([], {
				webhook: {
					configured: true,
					kind: "discord",
					lastError: "HTTP 401",
				},
			}),
		);
		expect(html).toContain("Alert webhook delivery error");
		expect(html).toContain("HTTP 401");
	});
});
