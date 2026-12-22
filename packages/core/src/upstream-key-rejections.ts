/**
 * How an upstream has been answering an account's API key (#1335).
 *
 * One 401 proves little: a custom endpoint or a model-scoped gateway can
 * reject one route while the key works on others, so routing keeps treating
 * each 401 as that request's problem. Several of them, over at least a minute
 * in which the provider never took the key, are worth telling the operator
 * about. The proxy counts them here and the incident reconciler reads the
 * result, so this lives in core.
 *
 * Kept in memory. After a restart the state is "unknown" until the account is
 * used, and the reconciler leaves an open incident as it is meanwhile.
 */
export const KEY_REJECTION_THRESHOLD = 3;
export const KEY_REJECTION_MIN_SPAN_MS = 60_000;

export type UpstreamKeyState = "accepted" | "rejected" | "unknown";

type RejectionStreak = { count: number; since: number; reported: boolean };

const keys = new Map<string, "accepted" | RejectionStreak>();

/** Count a 401. True for the one that turns the key's state to "rejected". */
export function noteKeyRejected(accountId: string, now = Date.now()): boolean {
	const streak = keys.get(accountId);
	if (streak === undefined || streak === "accepted") {
		keys.set(accountId, { count: 1, since: now, reported: false });
		return false;
	}
	streak.count += 1;
	if (
		streak.reported ||
		streak.count < KEY_REJECTION_THRESHOLD ||
		now - streak.since < KEY_REJECTION_MIN_SPAN_MS
	) {
		return false;
	}
	streak.reported = true;
	return true;
}

/**
 * Take an upstream answer's status as proof that the key works, where it is
 * one: a served request, or a refusal about credit, permission or rate, which
 * have alerts of their own. A 400, 404 or 5xx can come before the key is read.
 */
export function noteKeyAccepted(accountId: string, status: number): void {
	if (
		(status >= 200 && status < 400) ||
		status === 402 ||
		status === 403 ||
		status === 429
	) {
		keys.set(accountId, "accepted");
	}
}

export function upstreamKeyState(accountId: string): UpstreamKeyState {
	const state = keys.get(accountId);
	if (state === "accepted") return "accepted";
	return state?.reported ? "rejected" : "unknown";
}
