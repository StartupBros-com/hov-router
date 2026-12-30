import type { WeeklyReading } from "@hov-router/database";
import {
	CLUSTER_TOLERANCE_MS,
	isIdleWeeklyReading,
} from "./usage-window-ledger";

const WEEK_MS = 7 * 24 * 60 * 60_000;

/**
 * How long before the old window's last reading the new one may have begun.
 * Old readings can linger for some minutes after a reset (9 at most in the
 * readings of October to December 2026), and Claude rounds a window's start
 * down to the hour.
 */
const NEW_WINDOW_LEAD_MS = 2 * 60 * 60_000;

/** A weekly window that ended before its reset time, dated by the readings. */
export interface EarlyWeeklyReset {
	/** First reading of the new window. */
	openedAt: number;
	/** Last reading of the window that ended early. */
	previousSeenAt: number;
	/** Newest reading; it still shows the new window. */
	confirmedAt: number;
}

interface Drop {
	openedAt: number;
	previous: WeeklyReading;
	/** The drop that still holds if this one is cancelled. */
	earlier: Drop | null;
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
	let drop: Drop | null = null;
	for (const reading of readings) {
		const cancelled = dropFrom(drop, reading);
		if (cancelled) {
			drop = cancelled.earlier;
		} else if (current && endedEarly(current, reading)) {
			drop = {
				openedAt: reading.timestamp,
				previous: current,
				earlier: drop,
			};
		}
		current = isIdleWeeklyReading(reading) ? null : reading;
	}
	const newest = readings.at(-1);
	if (!drop || !newest) return null;
	return {
		openedAt: drop.openedAt,
		previousSeenAt: drop.previous.timestamp,
		confirmedAt: newest.timestamp,
	};
}

/** The drop out of the window `reading` shows, if there was one. */
function dropFrom(newest: Drop | null, reading: WeeklyReading): Drop | null {
	for (let drop = newest; drop; drop = drop.earlier) {
		if (
			Math.abs(reading.resetsAt - drop.previous.resetsAt) <=
			CLUSTER_TOLERANCE_MS
		) {
			return drop;
		}
	}
	return null;
}

/**
 * `next` shows a window that began about when `current`'s was last seen, and
 * `current`'s still had time to run. A window that began more than two hours
 * before that (the account signed in to another subscription in use) or that
 * runs for more than a week is not a reset of this one.
 */
function endedEarly(current: WeeklyReading, next: WeeklyReading): boolean {
	const startedAt = next.resetsAt - WEEK_MS;
	return (
		current.resetsAt - next.timestamp > CLUSTER_TOLERANCE_MS &&
		next.resetsAt - current.resetsAt > CLUSTER_TOLERANCE_MS &&
		startedAt >= current.timestamp - NEW_WINDOW_LEAD_MS &&
		startedAt <= next.timestamp + CLUSTER_TOLERANCE_MS
	);
}
