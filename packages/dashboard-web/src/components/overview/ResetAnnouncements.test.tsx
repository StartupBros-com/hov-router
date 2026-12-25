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
import { resetAccount } from "../accounts/reset-account-fixture";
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

const account = resetAccount.bind(null, now);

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
	it("keeps only the next time and a short status visible, with earlier notices inside", () => {
		const past = {
			...notice,
			id: "yesterday",
			expectedAt: time(-1),
			sourceUrl: "https://example.org/old",
		};
		const html = render({ ...bulletin, advisories: [past, notice] });
		expect(html.match(/<details\b/g)).toHaveLength(1);
		expect(html).not.toMatch(/<details[^>]* open/);
		const summary = html.split("</summary>")[0];
		expect(summary).toContain("Expected by");
		expect(summary).toContain(notice.expectedAt);
		expect(summary).toContain("in 2h");
		expect(summary).toContain("+1 more");
		expect(summary).not.toContain(past.expectedAt);
		expect(summary).not.toContain("Signed bulletin");
		expect(summary).not.toContain("href=");
		expect(html).toContain(past.sourceUrl);
		expect(html).toContain(past.expectedAt);
	});

	it("reports elapsed time without claiming a reset or repeating missing data for each account", () => {
		const html = render(
			{
				...bulletin,
				advisories: [{ ...notice, expectedAt: time(-1) }],
				observations: ["a", "b"].map((id) =>
					observation(id, "unknown", { observedAt: null }),
				),
			},
			account("a", "North"),
			account("b", "South"),
		);
		const summary = html.split("</summary>")[0];
		expect(summary).toContain("1h ago");
		expect(summary).toContain("Unconfirmed");
		expect(summary).not.toContain("Expected by");
		expect(summary).toContain("Was expected by");
		expect(html.match(/<time\b/g)).toHaveLength(1);
		expect(html.match(/Not enough local data/g)).toHaveLength(1);
		expect(html).toContain("2 accounts");
		expect(html).not.toContain("early reset");
	});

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
		expect(html).toContain("Source: example.org");
		expect(html).toContain("Eligibility unconfirmed");
		expect(html).toContain("Weekly readings");
		const summary = html.split("</summary>")[0];
		expect(summary).toContain("Local progress · 1 of 3 refilled");
		expect(summary).not.toContain("account");
		const rows = html.split("</li>").map((row) => row.replace(/<[^>]+>/g, " "));
		expect(rows[0]).toContain("North account  Early reset");
		expect(rows[1]).toContain(
			"South account  Possible banked-reset redemption",
		);
		expect(rows[2]).toContain("West account  Not enough local data");
		expect(html.toLowerCase()).toContain('datetime="2030-01-15t11:00:00.000z"');
		expect(html.split("North account")).toHaveLength(2);
		expect(html).not.toContain("private-");
		expect(html).not.toContain("hidden-id");
	});

	it("tracks visible plan-matching accounts six hours after the announced time on both pages", () => {
		const elapsed = {
			...notice,
			announcedAt: time(-8),
			expectedAt: time(-6),
			plans: ["Pro"],
		};
		const plusUsage = {
			plan_type: "plus",
			seven_day: { utilization: 30, resets_at: time(7.5) },
		};
		const held = account("missing", "Still waiting", 100, {
			tracked: true,
			availableCount: 1,
			applicableCount: 1,
			soonestExpiresAt: now + hour,
			doesNotExpire: false,
			appliesNow: true,
			stale: false,
			observedAt: now,
		});
		const visible = [
			account("early-a", "North"),
			account("early-b", "South"),
			account("scheduled", "On schedule"),
			account("redemption", "Redeemed"),
			account("unchanged", "Unchanged"),
			held,
			{ ...account("plus", "Plus account"), usageData: plusUsage },
		];
		const input = {
			...bulletin,
			advisories: [elapsed],
			observations: [
				observation("early-a", "early", { observedAt: now - 5 * hour }),
				observation("early-b", "early"),
				observation("scheduled", "scheduled"),
				observation("redemption", "possible_redemption"),
				observation("unchanged", "unchanged"),
				observation("plus", "early"),
				observation("filtered-out", "early"),
			],
		};
		for (const html of [
			render(input, ...visible),
			renderToStaticMarkup(
				<ResetAnnouncements bulletin={input} accounts={visible} now={now} />,
			),
		]) {
			const summary = html.split("</summary>")[0];
			expect(summary).toContain("6h ago");
			expect(summary).toContain("Local progress · 2 of 6 refilled");
			expect(html).toContain("not proof of the announced reset");
			expect(html).toContain("Weekly refill in 7h 30m");
			expect(html).toContain(
				"Waiting could save a banked reset if quota returns",
			);
			expect(html).not.toContain("Plus account");
		}
		const filtered = renderToStaticMarkup(
			<ResetAnnouncements
				bulletin={input}
				accounts={visible.slice(0, 2)}
				now={now}
			/>,
		);
		expect(filtered.split("</summary>")[0]).toContain(
			"Local progress · 2 of 2 refilled",
		);
		expect(filtered).not.toContain("Still waiting");
		const scheduledOnly = render(input, visible[2]);
		expect(scheduledOnly.split("</summary>")[0]).toContain(
			"Scheduled refill seen",
		);
		expect(scheduledOnly).not.toContain("Local progress");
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
		expect(expiring.split("</summary>")[0]).toContain(
			"Banked reset expires in 1h",
		);
		const simultaneous = render(scoped, {
			...held,
			bankedResets: {
				...bankedResets,
				soonestExpiresAt: Date.parse(notice.expectedAt),
			},
		});
		expect(simultaneous.split("</summary>")[0]).toContain(
			"Banked reset expires in 2h",
		);
		expect(simultaneous).not.toContain("Waiting could save");
		expect(expiring).toContain(
			"Banked reset expires in 1h, by the announced time.",
		);
		expect(expiring).not.toContain("Waiting could save");
		const html = render(scoped, held);
		expect(html).toContain("North account");
		expect(html.split("</summary>")[0]).toContain("Expected by");
		expect(html.split("</summary>")[0]).toContain("in 2h");
		expect(html).toContain("Weekly refill in 7h 30m");
		expect(html).toContain("5h 30m later");
		expect(html).toContain(
			"Waiting could save a banked reset if quota returns",
		);
		expect(html).not.toContain("<button");
		const zeroApplicable = {
			...held,
			bankedResets: { ...bankedResets, appliesNow: false, applicableCount: 0 },
		};
		expect(render(scoped, zeroApplicable)).toContain("Waiting could save");
		expect(render(scoped, { ...held, codexAutoRedeemEnabled: true })).toContain(
			"Automatic use is on",
		);
		expect(
			render(scoped, { ...held, codexAutoRedeemEnabled: true }),
		).not.toContain("Waiting could save");
		expect(
			render(scoped, {
				...held,
				bankedResets: { ...bankedResets, soonestExpiresAt: null },
			}),
		).not.toContain("Waiting could save");

		const stale = render(
			{
				...scoped,
				status: "stale",
				observations: [observation("private-a", "unchanged")],
			},
			held,
		);
		expect(stale).toContain("Last known announcement");
		expect(stale.split("</summary>")[0]).toContain("Last known announcement");
		expect(stale).toContain("North account");
		expect(stale).toContain("No change seen");
		expect(stale).not.toContain("Waiting could save");
		expect(
			render({ ...scoped, advisories: [{ ...notice, plans: ["Plus"] }] }, held),
		).not.toContain("North account");
	});
});
