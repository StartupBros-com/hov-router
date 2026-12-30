import type { WeeklyReading } from "@hov-router/database";
import {
	CLUSTER_TOLERANCE_MS,
	isIdleWeeklyReading,
} from "./usage-window-ledger";

/** A weekly window that ended before its reset time, dated by the readings. */
export interface EarlyWeeklyReset {
	/** First reading of the new window. */
	openedAt: number;
	/** Last reading of the window that ended early. */
	previousSeenAt: number;
	/** Newest reading; it still shows the new window. */
	confirmedAt: number;
}

/**
 * The newest early reset one account's weekly readings show and still hold,
 * from readings in time order; null when there is none.
 *
 * The drop itself is the reset's date. The usage-window ledger cannot give it:
 * an account nobody has used since the reset reports 0% with a reset time that
 * slides with each poll, so the ledger sees the new window only at the next
 * use, minutes or days later (#1420). That first use is not a reset here,
 * because the reading before it belongs to no window.
 *
 * A reading that goes back to the old window cancels the drop: for a few
 * minutes around a reset, the provider can answer with either.
 */
export function latestEarlyWeeklyReset(
	readings: readonly WeeklyReading[],
): EarlyWeeklyReset | null {
	let current: WeeklyReading | null = null;
	let reset: { openedAt: number; previous: WeeklyReading } | null = null;
	for (const reading of readings) {
		if (reset && isSameWindow(reading, reset.previous)) {
			reset = null;
		} else if (current && endedEarly(current, reading)) {
			reset = { openedAt: reading.timestamp, previous: current };
		}
		current = isIdleWeeklyReading(reading) ? null : reading;
	}
	const newest = readings.at(-1);
	if (!reset || !newest) return null;
	return {
		openedAt: reset.openedAt,
		previousSeenAt: reset.previous.timestamp,
		confirmedAt: newest.timestamp,
	};
}

function isSameWindow(a: WeeklyReading, b: WeeklyReading): boolean {
	return Math.abs(a.resetsAt - b.resetsAt) <= CLUSTER_TOLERANCE_MS;
}

/** `next` shows a later window while `current`'s still had time to run. */
function endedEarly(current: WeeklyReading, next: WeeklyReading): boolean {
	return (
		next.resetsAt - current.resetsAt > CLUSTER_TOLERANCE_MS &&
		current.resetsAt - next.timestamp > CLUSTER_TOLERANCE_MS
	);
}
