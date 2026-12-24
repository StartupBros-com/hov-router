import type { AlertsCounts } from "@hov-router/types";

/** How many resolved incidents the dashboard fetches alongside all open incidents. */
export const ALERTS_LIST_LIMIT = 100;

/**
 * The nav badge shows the count of currently open, unacknowledged, unsnoozed
 * `page` incidents. Hidden when zero.
 */
export function alertBadgeLabel(
	counts: Pick<AlertsCounts, "attention"> | undefined,
): string | undefined {
	if (!counts || counts.attention <= 0) return undefined;
	return counts.attention > 99 ? "99+" : String(counts.attention);
}

/** Compact human duration for incident history and open age display. */
export function formatElapsed(ms: number): string {
	const totalSeconds = Math.max(0, Math.round(ms / 1_000));
	if (totalSeconds < 60) return `${totalSeconds}s`;
	const totalMinutes = Math.round(totalSeconds / 60);
	const days = Math.floor(totalMinutes / 1_440);
	const hours = Math.floor((totalMinutes % 1_440) / 60);
	const minutes = totalMinutes % 60;
	if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
	if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
	return `${minutes}m`;
}
