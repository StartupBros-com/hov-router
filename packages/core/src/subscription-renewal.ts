/**
 * When an account's paid subscription renews. Display-only: nothing routes on
 * these values.
 *
 * Two sources feed it:
 * - `renewal_date` + `renewal_interval`: a calendar date the operator entered
 *   (any known renewal, usually the next one). It always wins.
 * - `subscription_active_until`: the end of the paid period as a ChatGPT
 *   sign-in token reported it. The token's subscription claims are frozen at
 *   sign-in, so once that instant passes the date is rolled forward monthly
 *   and marked `estimated`.
 *
 * Dates are calendar dates, read in the viewer's time zone: "renews on the
 * 12th" is a day, not an instant.
 */

export type RenewalInterval = "monthly" | "yearly";

export const RENEWAL_INTERVALS: readonly RenewalInterval[] = [
	"monthly",
	"yearly",
];

export const DEFAULT_RENEWAL_INTERVAL: RenewalInterval = "monthly";

export interface CalendarDate {
	year: number;
	/** 1-12 */
	month: number;
	day: number;
}

export interface AccountRenewalFields {
	renewal_date?: string | null;
	renewal_interval?: string | null;
	subscription_active_until?: number | null;
}

export interface AccountRenewal {
	/** Next renewal on or after today, `YYYY-MM-DD`. */
	date: string;
	/** 0 when the renewal is today. */
	daysUntil: number;
	interval: RenewalInterval;
	/** `manual`: the operator's date. `synced`: from the provider sign-in. */
	source: "manual" | "synced";
	/** True when a synced period end has passed and was rolled forward. */
	estimated: boolean;
}

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const MIN_YEAR = 1970;
const MAX_YEAR = 2999;
const DAY_MS = 24 * 60 * 60 * 1000;

function daysInMonth(year: number, month: number): number {
	return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** A real `YYYY-MM-DD` date, or null for anything else. */
export function parseCalendarDate(value: unknown): CalendarDate | null {
	if (typeof value !== "string") return null;
	const match = DATE_PATTERN.exec(value);
	if (!match) return null;
	const year = Number(match[1]);
	const month = Number(match[2]);
	const day = Number(match[3]);
	if (year < MIN_YEAR || year > MAX_YEAR) return null;
	if (month < 1 || month > 12) return null;
	if (day < 1 || day > daysInMonth(year, month)) return null;
	return { year, month, day };
}

export function parseRenewalInterval(value: unknown): RenewalInterval | null {
	return RENEWAL_INTERVALS.includes(value as RenewalInterval)
		? (value as RenewalInterval)
		: null;
}

export function formatCalendarDate(date: CalendarDate): string {
	return `${String(date.year).padStart(4, "0")}-${String(date.month).padStart(2, "0")}-${String(date.day).padStart(2, "0")}`;
}

function compareDates(a: CalendarDate, b: CalendarDate): number {
	return a.year - b.year || a.month - b.month || a.day - b.day;
}

function dayNumber(date: CalendarDate): number {
	return Date.UTC(date.year, date.month - 1, date.day) / DAY_MS;
}

/**
 * The anchor moved `count` intervals later. The day always comes from the
 * anchor and is clamped to the month's length, so Jan 31 gives Feb 28 and
 * then Mar 31, never Mar 28.
 */
export function addRenewalIntervals(
	anchor: CalendarDate,
	interval: RenewalInterval,
	count: number,
): CalendarDate {
	let year: number;
	let month: number;
	if (interval === "yearly") {
		year = anchor.year + count;
		month = anchor.month;
	} else {
		const monthIndex = anchor.month - 1 + count;
		year = anchor.year + Math.floor(monthIndex / 12);
		month = (((monthIndex % 12) + 12) % 12) + 1;
	}
	return { year, month, day: Math.min(anchor.day, daysInMonth(year, month)) };
}

function firstOccurrenceOnOrAfter(
	anchor: CalendarDate,
	interval: RenewalInterval,
	today: CalendarDate,
	minCount: number,
): CalendarDate {
	const elapsed =
		interval === "yearly"
			? today.year - anchor.year
			: (today.year - anchor.year) * 12 + (today.month - anchor.month);
	let count = Math.max(minCount, elapsed - 1);
	let candidate = addRenewalIntervals(anchor, interval, count);
	while (compareDates(candidate, today) < 0) {
		count++;
		candidate = addRenewalIntervals(anchor, interval, count);
	}
	return candidate;
}

/**
 * The first renewal on or after `today`. A date already on or after today is
 * returned as entered, never rolled back.
 */
export function nextRenewalOnOrAfter(
	anchor: CalendarDate,
	interval: RenewalInterval,
	today: CalendarDate,
): CalendarDate {
	return firstOccurrenceOnOrAfter(anchor, interval, today, 0);
}

/** The calendar date of an instant in `timeZone` (the host's zone if omitted). */
export function calendarDateOf(ms: number, timeZone?: string): CalendarDate {
	const parts = new Intl.DateTimeFormat("en-US", {
		timeZone,
		year: "numeric",
		month: "numeric",
		day: "numeric",
	}).formatToParts(new Date(ms));
	const part = (type: string) =>
		Number(parts.find((p) => p.type === type)?.value);
	return { year: part("year"), month: part("month"), day: part("day") };
}

/**
 * The account's next renewal, or null when nothing is known. Never throws on
 * a corrupt stored value: it is ignored as if unset.
 */
export function resolveAccountRenewal(
	fields: AccountRenewalFields,
	nowMs: number,
	timeZone?: string,
): AccountRenewal | null {
	const today = calendarDateOf(nowMs, timeZone);
	const build = (
		next: CalendarDate,
		interval: RenewalInterval,
		source: AccountRenewal["source"],
		estimated: boolean,
	): AccountRenewal => ({
		date: formatCalendarDate(next),
		daysUntil: dayNumber(next) - dayNumber(today),
		interval,
		source,
		estimated,
	});

	const manual = parseCalendarDate(fields.renewal_date);
	if (manual) {
		const interval =
			parseRenewalInterval(fields.renewal_interval) ?? DEFAULT_RENEWAL_INTERVAL;
		return build(
			nextRenewalOnOrAfter(manual, interval, today),
			interval,
			"manual",
			false,
		);
	}

	const until = fields.subscription_active_until;
	if (typeof until === "number" && Number.isFinite(until) && until > 0) {
		const anchor = calendarDateOf(until, timeZone);
		if (until > nowMs) {
			return build(anchor, DEFAULT_RENEWAL_INTERVAL, "synced", false);
		}
		// The period ended, so the next renewal is at least one interval on.
		return build(
			firstOccurrenceOnOrAfter(anchor, DEFAULT_RENEWAL_INTERVAL, today, 1),
			DEFAULT_RENEWAL_INTERVAL,
			"synced",
			true,
		);
	}

	return null;
}
