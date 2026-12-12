import type {
	AnthropicUsageData,
	ResetAdvisoriesResponse,
	ResetAdvisory,
} from "@hov-router/types";

export const MIN_WEEKLY_RESET_LEAD = 60 * 60_000;
/** Same horizon as local rollover evidence. This limits waiting, not propagation. */
export const ROLLOUT_WINDOW_MS = 24 * 60 * 60_000;
export const AUTOMATIC_POLL_BUFFER = 2 * 60_000;
export const CREDIT_EXPIRY_MARGIN = 5 * 60_000;

export function rolloutEnd(item: ResetAdvisory) {
	return Math.min(
		Date.parse(item.expiresAt),
		Date.parse(item.expectedAt) + ROLLOUT_WINDOW_MS,
	);
}

export function matchesResetPlan(item: ResetAdvisory, data: unknown) {
	if (!item.plans) return true;
	const plan = (data as { plan_type?: unknown } | null)?.plan_type;
	return (
		typeof plan === "string" &&
		item.plans.some(
			(name) => name.trim().toLowerCase() === plan.trim().toLowerCase(),
		)
	);
}

/** A possible earlier refill, not a grant. Scope must not exclude any window still full at the target. */
export function refillTarget(
	bulletin: ResetAdvisoriesResponse,
	item: ResetAdvisory,
	accountId: string,
	data: unknown,
	now: number,
	automatic: boolean,
): number | null {
	const expected = Date.parse(item.expectedAt);
	if (
		bulletin.status !== "current" ||
		!(Date.parse(bulletin.validUntil) > now) ||
		!(Date.parse(bulletin.issuedAt) <= now) ||
		!(rolloutEnd(item) > now) ||
		!matchesResetPlan(item, data) ||
		bulletin.observations?.some(
			(row) =>
				row.accountId === accountId &&
				row.advisoryId === item.id &&
				(row.status === "early" ||
					row.status === "scheduled" ||
					row.status === "possible_redemption"),
		)
	)
		return null;
	const usage = data as AnthropicUsageData | null;
	let later = false;
	for (const key of ["seven_day", "five_hour"] as const) {
		const window = usage?.[key];
		const full =
			typeof window?.utilization === "number" && window.utilization >= 100;
		const refill = Date.parse(window?.resets_at ?? "");
		if (
			automatic &&
			key === "seven_day" &&
			(!full || refill - now < MIN_WEEKLY_RESET_LEAD || refill <= expected)
		)
			return null;
		if (!full) continue;
		if (!(refill > now)) return null;
		if (refill <= expected) continue;
		if (item.windows && !item.windows.includes(key)) return null;
		later = true;
	}
	return later ? expected : null;
}
