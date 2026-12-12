import { describe, expect, it } from "bun:test";
import type {
	AccountResponse,
	BankedResets,
	ResetAdvisoriesResponse,
	ResetAdvisory,
	ResetObservation,
} from "@hov-router/types";
import { renderToStaticMarkup } from "react-dom/server";
import { buildPoolGroups } from "../../lib/pool-forecast";
import { ResetAnnouncements } from "./ResetAnnouncements";

const now = Date.parse("2030-01-15T12:00:00Z");
const hour = 3_600_000;
const time = (offset: number) => new Date(now + offset * hour).toISOString();
const notice: ResetAdvisory = {
	id: "notice-a",
	kind: "reset_announced",
	product: "codex",
	sourceUrl: "https://example.org/announcement",
	announcedAt: time(-3),
	plans: null,
	windows: ["seven_day"],
	timing: "by",
	sourceZone: "+00:00",
	expectedAt: time(2),
	expiresAt: time(3),
};
const bulletin = {
	status: "current",
	source: "signed",
	issuedAt: time(-2),
	validUntil: time(4),
	advisories: [notice],
} as const satisfies Omit<
	Extract<ResetAdvisoriesResponse, { validUntil: string }>,
	"advisories"
> & {
	advisories: ResetAdvisory[];
};

function account(
	id: string,
	name: string,
	used = 30,
	bankedResets?: BankedResets,
): AccountResponse {
	const usageData = {
		plan_type: "pro",
		five_hour: { utilization: 20, resets_at: time(1) },
		seven_day: { utilization: used, resets_at: time(7.5) },
	};
	return {
		id,
		name,
		provider: "codex",
		requestCount: 0,
		totalRequests: 0,
		lastUsed: null,
		created: time(-24),
		paused: false,
		requiresReauth: false,
		pauseReason: null,
		tokenStatus: "valid",
		tokenExpiresAt: null,
		rateLimitStatus: "allowed",
		rateLimitReset: null,
		rateLimitRemaining: null,
		rateLimitedUntil: null,
		rateLimitedReason: null,
		rateLimitedAt: null,
		sessionInfo: "",
		priority: 0,
		autoFallbackEnabled: false,
		customEndpoint: null,
		modelMappings: null,
		usageUtilization: null,
		usageWindow: null,
		usageData,
		usageRateLimitedUntil: null,
		usageThrottledUntil: null,
		usageThrottledWindows: [],
		hasRefreshToken: true,
		sessionStats: null,
		isPrimary: false,
		bankedResets,
	};
}

function observation(
	accountId: string,
	status: ResetObservation["status"],
	overrides: Partial<ResetObservation> = {},
): ResetObservation {
	return {
		advisoryId: notice.id,
		accountId,
		status,
		observedAt: now - hour,
		...overrides,
	};
}

function render(
	input: ResetAdvisoriesResponse,
	...accounts: AccountResponse[]
) {
	return renderToStaticMarkup(
		<ResetAnnouncements
			bulletin={input}
			groups={buildPoolGroups(accounts, now).groups}
			now={now}
		/>,
	);
}

describe("Codex reset evidence", () => {
	it("shows local account evidence beside the announcement without treating redemption as an early reset", () => {
		const html = render(
			{
				...bulletin,
				advisories: [notice, { ...notice, id: "notice-b" }],
				observations: [
					observation("private-a", "early"),
					observation("private-b", "possible_redemption"),
					observation("private-c", "unknown", { observedAt: null }),
					observation("hidden-id", "early"),
					observation("private-a", "early", { advisoryId: "notice-b" }),
				],
			},
			account("private-a", "North account"),
			account("private-b", "South account"),
			account("private-c", "West account"),
		);
		expect(html).toContain("Signed bulletin");
		expect(html).toContain("Announcement link:");
		expect(html).toContain("Eligibility unconfirmed");
		expect(html).toContain("Local observations");
		expect(html).toContain(
			"North account: Weekly reset observed before the scheduled refill",
		);
		expect(html).toContain("South account: Possible banked-reset redemption");
		expect(html).toContain("West account: Not enough local data");
		expect(html.toLowerCase()).toContain('datetime="2030-01-15t11:00:00.000z"');
		expect(html.split("North account")).toHaveLength(2);
		expect(html).not.toContain("private-");
		expect(html).not.toContain("hidden-id");
	});

	it("does not borrow local evidence from a different window, missing account or withdrawn notice", () => {
		const html = render(
			{
				...bulletin,
				source: "file",
				advisories: [{ ...notice, windows: ["five_hour"] }],
				observations: [observation("private-a", "early")],
			},
			account("private-a", "North account"),
		);
		expect(html).toContain("Local bulletin file");
		expect(html).not.toContain("North account");
		expect(
			render({ ...bulletin, observations: [observation("missing", "early")] }),
		).toContain("No local observations for visible Codex accounts");
		for (const advisories of [
			[],
			[{ ...notice, expectedAt: time(-1), expiresAt: time(0) }],
		]) {
			expect(
				render(
					{
						...bulletin,
						advisories,
						observations: [observation("private-a", "early")],
					},
					account("private-a", "North account"),
				),
			).toBe("");
		}
		expect(render({ status: "unavailable", advisories: [] })).not.toContain(
			"bulletin file",
		);
	});

	it("compares a held reset with the current deadline but not a stale or out-of-scope announcement", () => {
		const bankedResets: BankedResets = {
			tracked: true,
			availableCount: 1,
			applicableCount: 1,
			soonestExpiresAt: now + 3 * hour,
			doesNotExpire: false,
			appliesNow: true,
			stale: false,
			observedAt: now,
		};
		const held = account("private-a", "North account", 100, bankedResets);
		const scoped = { ...bulletin, advisories: [{ ...notice, plans: ["Pro"] }] };
		const expiring = render(scoped, {
			...held,
			bankedResets: {
				...bankedResets,
				soonestExpiresAt: now + hour,
			},
		});
		expect(expiring).toContain(
			"A held reset expires in 1h, by the announced time.",
		);
		expect(expiring).not.toContain("Waiting could save");
		const html = render(scoped, held);
		expect(html).toContain("North account holds a banked reset");
		expect(html).toContain("announced deadline in 2h");
		expect(html).toContain("scheduled weekly refill in 7h 30m");
		expect(html).toContain("5h 30m later");
		expect(html).toContain(
			"Waiting could save a banked reset if quota returns",
		);
		expect(html).not.toContain("<button");

		const stale = render(
			{
				...scoped,
				status: "stale",
				observations: [observation("private-a", "unchanged")],
			},
			held,
		);
		expect(stale).toContain("Last known announcement");
		expect(stale).toContain("North account: No reset seen in local readings");
		expect(stale).not.toContain("Waiting could save");
		expect(
			render({ ...scoped, advisories: [{ ...notice, plans: ["Plus"] }] }, held),
		).not.toContain("North account");
	});
});
