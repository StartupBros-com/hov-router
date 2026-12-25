import { resolveAccountRenewal } from "@hov-router/core";

/** Account fields the renewal label reads (#1274). */
export interface RenewalLabelSource {
	renewalDate?: string | null;
	renewalInterval?: string | null;
	subscriptionActiveUntil?: number | null;
}

export interface RenewalLabel {
	/** Short text for the account row, e.g. "Renews Dec 18 (in 4 days)". */
	text: string;
	/** Where the date came from, for the tooltip. */
	title: string;
}

/** "Dec 18", with the year when it is not the current one. */
function shortDate(isoDate: string, currentYear: number): string {
	const [year, month, day] = isoDate.split("-").map(Number);
	return new Intl.DateTimeFormat("en-US", {
		month: "short",
		day: "numeric",
		...(year === currentYear ? {} : { year: "numeric" }),
		timeZone: "UTC",
	}).format(new Date(Date.UTC(year, month - 1, day)));
}

/**
 * The account's next renewal as row text and tooltip, or null when none is
 * known. Dates are read in the viewer's time zone.
 */
export function renewalLabel(
	account: RenewalLabelSource,
	nowMs: number,
	timeZone?: string,
): RenewalLabel | null {
	const renewal = resolveAccountRenewal(
		{
			renewal_date: account.renewalDate,
			renewal_interval: account.renewalInterval,
			subscription_active_until: account.subscriptionActiveUntil,
		},
		nowMs,
		timeZone,
	);
	if (!renewal) return null;
	const currentYear = Number(
		new Intl.DateTimeFormat("en-US", { year: "numeric", timeZone }).format(
			nowMs,
		),
	);
	const when =
		renewal.daysUntil === 0
			? "today"
			: renewal.daysUntil === 1
				? "tomorrow"
				: `in ${renewal.daysUntil} days`;
	const text = `Renews ${renewal.estimated ? "~" : ""}${shortDate(renewal.date, currentYear)} (${when})`;
	const repeat = renewal.interval === "yearly" ? "yearly" : "monthly";
	const title =
		renewal.source === "manual"
			? `Next renewal ${renewal.date}, repeating ${repeat}. Set by hand.`
			: renewal.estimated
				? `Estimated next renewal ${renewal.date}: the paid period the ChatGPT sign-in reported has ended, so this assumes it renewed monthly. Set the date by hand to correct it.`
				: `The paid period the ChatGPT sign-in reported ends ${renewal.date}.`;
	return { text, title };
}
