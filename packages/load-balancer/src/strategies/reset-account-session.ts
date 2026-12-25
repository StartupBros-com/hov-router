import type { Logger } from "@hov-router/logger";
import type { StrategyStore } from "@hov-router/types";

/**
 * Persist a session reset without awaiting it. A failed write must not reach the
 * process's unhandled-rejection handler, which exits on anything but a full
 * disk; the next selection resets the window again.
 */
export function resetAccountSessionSafely(
	store: StrategyStore,
	accountId: string,
	now: number,
	log: Logger,
): void {
	const warn = (error: unknown) =>
		log.warn(`Failed to reset session for account ${accountId}: ${error}`);
	try {
		Promise.resolve(store.resetAccountSession(accountId, now)).catch(warn);
	} catch (error) {
		warn(error);
	}
}
