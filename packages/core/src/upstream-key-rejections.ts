/**
 * How an upstream has been answering an account's API key (#1335).
 *
 * One 401 proves little: a custom endpoint or a model-scoped gateway can
 * reject one route while the key works on others, so routing keeps treating
 * each 401 as that request's problem. Several in a row with no success between
 * them are worth telling the operator about. The proxy counts them here and
 * the incident reconciler reads the result, so this lives in core.
 *
 * Kept in memory. After a restart the state is "unknown" until the account is
 * used, and the reconciler leaves an open incident as it is meanwhile.
 */
export const KEY_REJECTION_THRESHOLD = 3;

export type UpstreamKeyState = "accepted" | "rejected" | "unknown";

const rejectionsInARow = new Map<string, number>();

/** Count a 401. True for the one that reaches the threshold. */
export function noteKeyRejected(accountId: string): boolean {
	const count = (rejectionsInARow.get(accountId) ?? 0) + 1;
	rejectionsInARow.set(accountId, count);
	return count === KEY_REJECTION_THRESHOLD;
}

/** The account served a request. */
export function noteKeyAccepted(accountId: string): void {
	rejectionsInARow.set(accountId, 0);
}

export function upstreamKeyState(accountId: string): UpstreamKeyState {
	const count = rejectionsInARow.get(accountId);
	if (count === 0) return "accepted";
	return count !== undefined && count >= KEY_REJECTION_THRESHOLD
		? "rejected"
		: "unknown";
}
