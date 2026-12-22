/** Width of one history read: a cold, busy slice still returns within a second or so. */
export const HISTORY_SLICE_MS = 5 * 60 * 1000;

/**
 * Rebuild in-memory routing state from request history at startup, newest
 * history first, so what is in use right now comes back before older entries.
 *
 * Requests wait only until `openGate`, called when the read ends or after
 * `budgetMs`, whichever comes first. Reading then continues behind live
 * traffic, so `install` must skip any key live traffic has already decided.
 *
 * Never rejects. After a failed read, `error` is set and what was already
 * installed stays.
 */
export async function restoreFromHistory<T>(options: {
	ttlMs: number;
	budgetMs: number;
	now?: () => number;
	/** Records from requests saved in [fromMs, untilMs). */
	read(fromMs: number, untilMs: number): Promise<readonly T[]>;
	keyOf(record: T): string;
	/** Whether `candidate` replaces `current`, both of the same key. */
	outranks(candidate: T, current: T): boolean;
	/**
	 * No request saved before this time can outrank `record`, so it is installed
	 * as soon as history has been read back this far.
	 */
	settledSince(record: T): number;
	install(records: T[]): void;
	openGate(): void;
}): Promise<{ durationMs: number; error: unknown }> {
	const startedAt = performance.now();
	const gateTimer = setTimeout(options.openGate, options.budgetMs);
	let error: unknown = null;
	try {
		const nowMs = (options.now ?? Date.now)();
		const sinceMs = nowMs - options.ttlMs;
		const latest = new Map<string, T>();
		const settled = new Set<string>();
		let untilMs = Number.MAX_SAFE_INTEGER;
		let fromMs = nowMs;
		while (fromMs > sinceMs) {
			fromMs = Math.max(sinceMs, fromMs - HISTORY_SLICE_MS);
			for (const record of await options.read(fromMs, untilMs)) {
				const key = options.keyOf(record);
				if (settled.has(key)) continue;
				const current = latest.get(key);
				if (!current || options.outranks(record, current))
					latest.set(key, record);
			}
			const ready: T[] = [];
			for (const [key, record] of latest) {
				if (fromMs > sinceMs && options.settledSince(record) < fromMs) continue;
				latest.delete(key);
				settled.add(key);
				ready.push(record);
			}
			options.install(ready);
			untilMs = fromMs;
			// Reads can run on this thread; give the gate timer and live streams a turn.
			await new Promise<void>((resume) => setTimeout(resume, 0));
		}
	} catch (cause) {
		error = cause ?? new Error("History read failed");
	} finally {
		clearTimeout(gateTimer);
		options.openGate();
	}
	return { durationMs: Math.round(performance.now() - startedAt), error };
}
