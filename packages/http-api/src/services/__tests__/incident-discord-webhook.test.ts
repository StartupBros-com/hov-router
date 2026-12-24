import { describe, expect, it } from "bun:test";
import type { Incident } from "@hov-router/types";
import {
	ALERT_WEBHOOK_USER_AGENT,
	buildDiscordIncidentPayload,
	DISCORD_WEBHOOK_USERNAME,
	deliverIncidentWebhook,
	sendTestIncidentWebhook,
} from "../incidents";

function sampleIncident(overrides: Partial<Incident> = {}): Incident {
	return {
		id: "inc-1",
		fingerprint: "account.auth_required:00000000-0000-4000-8000-000000000001",
		ruleId: "account.auth_required",
		category: "account",
		tier: "page",
		severity: "warning",
		status: "open",
		title: "Account needs re-authentication",
		summary:
			"Account max-primary (anthropic) failed refresh (invalid_grant) for 00000000-0000-4000-8000-000000000001 @everyone.",
		blastRadius: "4 of 5 Anthropic accounts still serving (no outage)",
		action: { label: "Re-authenticate in Accounts", href: "/accounts" },
		accountId: "00000000-0000-4000-8000-000000000001",
		accountName: "max-primary",
		provider: "anthropic",
		model: null,
		evidence: { reason: "invalid_grant" },
		occurrences: 1,
		flapCount: 0,
		firstSeenAt: 1_800_000_000_000,
		openedAt: 1_800_000_000_000,
		lastSeenAt: 1_800_000_000_000,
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

describe("Incident Discord & generic webhook delivery (#1202)", () => {
	it("builds a rich Discord embed with HoV Router username, sanitized mentions/UUIDs, and Tailscale link", () => {
		const payload = buildDiscordIncidentPayload(sampleIncident(), {
			dashboardOrigin: "https://router.example.ts.net/",
		});
		expect(payload.username).toBe(DISCORD_WEBHOOK_USERNAME);
		expect(payload.allowed_mentions).toEqual({ parse: [] });
		expect(payload.embeds).toHaveLength(1);
		const embed = payload.embeds[0];
		expect(embed?.title).toBe("🟡 WARNING · Account needs re-authentication");
		expect(embed?.description).not.toContain("@everyone");
		expect(embed?.description).toContain("[mention removed]");
		expect(embed?.description).not.toContain(
			"00000000-0000-4000-8000-000000000001",
		);
		expect(embed?.fields.find((f) => f.name === "Pool Impact")?.value).toBe(
			"4 of 5 Anthropic accounts still serving (no outage)",
		);
		expect(embed?.fields.find((f) => f.name === "Action")?.value).toBe(
			"[Re-authenticate in Accounts →](https://router.example.ts.net/accounts)",
		);
	});

	it("retries HTTP 429 honoring Retry-After and persists returned Discord message id", async () => {
		let attempts = 0;
		const sleeps: number[] = [];
		const result = await deliverIncidentWebhook(
			"https://discord.com/api/webhooks/123/secret",
			"opened",
			sampleIncident(),
			{
				dashboardOrigin: "https://router.example.ts.net",
				sleep: async (ms) => {
					sleeps.push(ms);
				},
				fetchImpl: async (url, init) => {
					attempts++;
					expect(url).toContain("wait=true");
					expect((init.headers as Record<string, string>)["User-Agent"]).toBe(
						ALERT_WEBHOOK_USER_AGENT,
					);
					if (attempts === 1) {
						return new Response("rate limited", {
							status: 429,
							headers: { "Retry-After": "2" },
						});
					}
					return new Response(JSON.stringify({ id: "987654321" }), {
						status: 200,
					});
				},
			},
		);

		expect(attempts).toBe(2);
		expect(sleeps).toEqual([2_000]);
		expect(result).toEqual({
			ok: true,
			status: 200,
			discordMessageId: "987654321",
		});
	});

	it("PATCHes the original Discord message in-place on resolution without username field", async () => {
		const calls: Array<{
			url: string;
			method: string;
			body: Record<string, unknown>;
		}> = [];
		const resolved = sampleIncident({
			status: "resolved",
			resolvedAt: 1_800_002_100_000, // +35m
			discordMessageId: "987654321",
			occurrences: 2,
		});

		const result = await deliverIncidentWebhook(
			"https://discord.com/api/webhooks/123/secret",
			"resolved",
			resolved,
			{
				dashboardOrigin: "https://router.example.ts.net",
				fetchImpl: async (url, init) => {
					calls.push({
						url,
						method: init.method ?? "GET",
						body: JSON.parse(String(init.body)),
					});
					return new Response(JSON.stringify({ id: "987654321" }), {
						status: 200,
					});
				},
			},
		);

		expect(result.ok).toBe(true);
		expect(calls).toHaveLength(1);
		expect(calls[0]?.method).toBe("PATCH");
		expect(calls[0]?.url).toBe(
			"https://discord.com/api/webhooks/123/secret/messages/987654321",
		);
		expect("username" in (calls[0]?.body ?? {})).toBe(false);
		const embeds = calls[0]?.body.embeds as Array<{
			title: string;
			fields: Array<{ name: string; value: string }>;
		}>;
		expect(embeds[0]?.title).toContain("🟢 RESOLVED");
		expect(embeds[0]?.fields.find((f) => f.name === "Duration")?.value).toBe(
			"Resolved after 35m · 2 observations",
		);
	});

	it("preserves generic non-Discord JSON webhook delivery and supports test webhooks", async () => {
		const received: unknown[] = [];
		const fetchImpl = async (_url: string, init: RequestInit) => {
			received.push(JSON.parse(String(init.body)));
			return new Response("ok", { status: 200 });
		};

		const delivery = await deliverIncidentWebhook(
			"https://hooks.example.com/incidents",
			"opened",
			sampleIncident(),
			{ dashboardOrigin: null, fetchImpl },
		);
		expect(delivery.ok).toBe(true);
		expect((received[0] as { type: string; event: string }).type).toBe(
			"incident",
		);
		expect((received[0] as { event: string }).event).toBe("opened");

		const testRes = await sendTestIncidentWebhook(
			"https://discord.com/api/webhooks/123/secret",
			{ dashboardOrigin: "https://router.example.ts.net", fetchImpl },
		);
		expect(testRes).toEqual({ ok: true, kind: "discord", status: 200 });
	});
});
