import { describe, expect, it } from "bun:test";
import {
	addRenewalIntervals,
	calendarDateOf,
	formatCalendarDate,
	nextRenewalOnOrAfter,
	parseCalendarDate,
	parseRenewalInterval,
	resolveAccountRenewal,
} from "../subscription-renewal";

const d = (value: string) => {
	const parsed = parseCalendarDate(value);
	if (!parsed) throw new Error(`bad test date ${value}`);
	return parsed;
};

describe("parseCalendarDate", () => {
	it("accepts a real YYYY-MM-DD date", () => {
		expect(parseCalendarDate("2026-12-12")).toEqual({
			year: 2026,
			month: 12,
			day: 12,
		});
		expect(parseCalendarDate("2028-02-29")).toEqual({
			year: 2028,
			month: 2,
			day: 29,
		});
	});

	it("rejects dates that do not exist and every other shape", () => {
		for (const bad of [
			"2026-02-30",
			"2026-02-29",
			"2026-13-01",
			"2026-00-10",
			"2026-04-31",
			"2026-12-00",
			"12",
			"2026-1-5",
			" 2026-12-12",
			"2026-12-12T00:00:00Z",
			"1899-12-12",
			"",
			12,
			null,
			undefined,
		]) {
			expect(parseCalendarDate(bad)).toBeNull();
		}
	});
});

describe("parseRenewalInterval", () => {
	it("accepts only monthly and yearly", () => {
		expect(parseRenewalInterval("monthly")).toBe("monthly");
		expect(parseRenewalInterval("yearly")).toBe("yearly");
		expect(parseRenewalInterval("weekly")).toBeNull();
		expect(parseRenewalInterval("Monthly")).toBeNull();
		expect(parseRenewalInterval(null)).toBeNull();
	});
});

describe("addRenewalIntervals", () => {
	it("clamps a day-31 anchor in short months without drifting", () => {
		const anchor = d("2026-01-31");
		const at = (k: number) =>
			formatCalendarDate(addRenewalIntervals(anchor, "monthly", k));
		expect(at(1)).toBe("2026-02-28");
		expect(at(2)).toBe("2026-03-31");
		expect(at(3)).toBe("2026-04-30");
		expect(at(13)).toBe("2027-02-28");
		expect(at(25)).toBe("2028-02-29");
	});

	it("keeps a leap-day yearly anchor on Feb 29 in leap years", () => {
		const anchor = d("2028-02-29");
		expect(formatCalendarDate(addRenewalIntervals(anchor, "yearly", 1))).toBe(
			"2029-02-28",
		);
		expect(formatCalendarDate(addRenewalIntervals(anchor, "yearly", 4))).toBe(
			"2032-02-29",
		);
	});
});

describe("nextRenewalOnOrAfter", () => {
	it("rolls a past monthly date forward to the next occurrence", () => {
		expect(
			formatCalendarDate(
				nextRenewalOnOrAfter(d("2026-12-12"), "monthly", d("2026-12-14")),
			),
		).toBe("2027-01-12");
		expect(
			formatCalendarDate(
				nextRenewalOnOrAfter(d("2025-08-18"), "monthly", d("2026-12-14")),
			),
		).toBe("2026-12-18");
	});

	it("counts a renewal due today as today", () => {
		expect(
			formatCalendarDate(
				nextRenewalOnOrAfter(d("2026-11-14"), "monthly", d("2026-12-14")),
			),
		).toBe("2026-12-14");
	});

	it("keeps a future date as entered instead of rolling it back", () => {
		expect(
			formatCalendarDate(
				nextRenewalOnOrAfter(d("2027-03-12"), "monthly", d("2026-12-14")),
			),
		).toBe("2027-03-12");
	});

	it("rolls yearly dates by year", () => {
		expect(
			formatCalendarDate(
				nextRenewalOnOrAfter(d("2025-03-01"), "yearly", d("2026-12-14")),
			),
		).toBe("2027-03-01");
	});

	it("rolls a day-31 anchor into a short month's last day", () => {
		expect(
			formatCalendarDate(
				nextRenewalOnOrAfter(d("2026-01-31"), "monthly", d("2026-02-15")),
			),
		).toBe("2026-02-28");
	});
});

describe("calendarDateOf", () => {
	// The ChatGPT sign-in sample: active until 00:04 UTC on Oct 13, which is the
	// evening of Oct 12 in US Eastern time.
	const until = Date.UTC(2026, 9, 13, 0, 4, 9);

	it("reads the date in the requested time zone", () => {
		expect(formatCalendarDate(calendarDateOf(until, "America/New_York"))).toBe(
			"2026-10-12",
		);
		expect(formatCalendarDate(calendarDateOf(until, "UTC"))).toBe("2026-10-13");
	});
});

describe("resolveAccountRenewal", () => {
	const tz = "America/New_York";
	const now = Date.UTC(2026, 11, 14, 19, 0, 0); // Dec 14, 2pm Eastern

	it("returns null when nothing is known", () => {
		expect(
			resolveAccountRenewal(
				{
					renewal_date: null,
					renewal_interval: null,
					subscription_active_until: null,
				},
				now,
				tz,
			),
		).toBeNull();
	});

	it("rolls a manual date forward and defaults to monthly", () => {
		expect(
			resolveAccountRenewal(
				{
					renewal_date: "2026-08-18",
					renewal_interval: null,
					subscription_active_until: null,
				},
				now,
				tz,
			),
		).toEqual({
			date: "2026-12-18",
			daysUntil: 4,
			interval: "monthly",
			source: "manual",
			estimated: false,
		});
	});

	it("lets a manual date win over a synced one", () => {
		const renewal = resolveAccountRenewal(
			{
				renewal_date: "2026-01-05",
				renewal_interval: "yearly",
				subscription_active_until: Date.UTC(2026, 11, 20),
			},
			now,
			tz,
		);
		expect(renewal?.source).toBe("manual");
		expect(renewal?.date).toBe("2027-01-05");
		expect(renewal?.interval).toBe("yearly");
	});

	it("shows a future synced period end as is, in local time", () => {
		expect(
			resolveAccountRenewal(
				{
					renewal_date: null,
					renewal_interval: null,
					subscription_active_until: Date.UTC(2026, 11, 13, 0, 4, 9),
				},
				Date.UTC(2026, 11, 10, 12),
				tz,
			),
		).toEqual({
			date: "2026-12-12",
			daysUntil: 2,
			interval: "monthly",
			source: "synced",
			estimated: false,
		});
	});

	it("rolls a past synced period end forward and marks it estimated", () => {
		// The real sample: frozen at an October sign-in, renews on the 12th.
		expect(
			resolveAccountRenewal(
				{
					renewal_date: null,
					renewal_interval: null,
					subscription_active_until: Date.UTC(2026, 9, 13, 0, 4, 9),
				},
				now,
				tz,
			),
		).toEqual({
			date: "2027-01-12",
			daysUntil: 29,
			interval: "monthly",
			source: "synced",
			estimated: true,
		});
	});

	it("ignores a corrupt stored date instead of throwing", () => {
		expect(
			resolveAccountRenewal(
				{
					renewal_date: "not-a-date",
					renewal_interval: "fortnightly",
					subscription_active_until: null,
				},
				now,
				tz,
			),
		).toBeNull();
		expect(
			resolveAccountRenewal(
				{
					renewal_date: "garbage",
					renewal_interval: null,
					subscription_active_until: Date.UTC(2026, 11, 20, 12),
				},
				now,
				tz,
			)?.source,
		).toBe("synced");
	});
});
