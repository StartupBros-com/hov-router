import { usageCache } from "@hov-router/providers";
import type { RequestMeta } from "@hov-router/types";
import type { RoutingCapacityCandidateExclusion } from "./handlers/account-selector";
import {
	getUsageThrottleStatus,
	type UsageThrottleSettings,
} from "./handlers/usage-throttling";

export type CodexResetCandidate = { accountId: string; resetAtMs: number };
type Observer = (candidates: readonly CodexResetCandidate[]) => void;
type Evidence = CodexResetCandidate & { expiresAt: number };

const observers = new WeakMap<object, Observer>();
const byRequest = new WeakMap<
	RequestMeta,
	{
		candidates: Map<string, Evidence | null>;
		getThrottleSettings: () => UsageThrottleSettings;
	}
>();
const byTerminal = new WeakMap<
	Response,
	ReadonlyMap<string, Evidence | null>
>();

export function observeCodexResetDemand(db: object, observer: Observer): void {
	observers.set(db, observer);
}

export function startCodexResetDemand(
	db: object,
	meta: RequestMeta,
	getThrottleSettings: () => UsageThrottleSettings,
): void {
	if (observers.has(db))
		byRequest.set(meta, { candidates: new Map(), getThrottleSettings });
}

export function discardCodexResetDemand(meta: RequestMeta): void {
	byRequest.delete(meta);
}

export function isTrackingCodexResetDemand(meta: RequestMeta): boolean {
	return byRequest.has(meta);
}

export function noteCodexResetExclusion(
	meta: RequestMeta,
	exclusion: RoutingCapacityCandidateExclusion,
	now: number,
): void {
	const observation = byRequest.get(meta);
	if (!observation) return;
	const { candidates, getThrottleSettings } = observation;
	const { accountId, exclusions } = exclusion;
	const prior = candidates.get(accountId);
	if (prior === null) return;
	let resetAtMs = prior?.resetAtMs;
	let expiresAt = prior?.expiresAt ?? Infinity;
	for (const blocker of exclusions) {
		if (
			blocker.source !== "usage_snapshot" ||
			blocker.scope !== "account" ||
			blocker.window !== "seven_day" ||
			blocker.windowKind !== "weekly_all" ||
			blocker.utilization === null ||
			!Number.isFinite(blocker.utilization) ||
			blocker.utilization < 100 ||
			blocker.resetAtMs === null ||
			!Number.isFinite(blocker.resetAtMs) ||
			blocker.resetAtMs <= now ||
			!Number.isFinite(blocker.evidenceExpiresAt) ||
			blocker.evidenceExpiresAt <= now ||
			(resetAtMs !== undefined && resetAtMs !== blocker.resetAtMs)
		) {
			// Conflicting or mixed evidence on another pass cannot be ignored.
			candidates.set(accountId, null);
			return;
		}
		resetAtMs = blocker.resetAtMs;
		expiresAt = Math.min(expiresAt, blocker.evidenceExpiresAt);
	}
	if (!exclusions.length || resetAtMs === undefined) return;
	const { throttledWindows } = getUsageThrottleStatus(
		usageCache.get(accountId),
		getThrottleSettings(),
		now,
		{ requestModel: exclusion.model, scopedMode: "match" },
	);
	// The spent weekly window can also trip pacing; its removal would clear
	// both gates. Any other active pacing window is an independent blocker.
	candidates.set(
		accountId,
		throttledWindows.some((window) => window !== "seven_day")
			? null
			: { accountId, resetAtMs, expiresAt },
	);
}

export function markCodexResetDemandTerminal(
	meta: RequestMeta,
	response: Response,
): void {
	const candidates = byRequest.get(meta)?.candidates;
	if (candidates?.size) byTerminal.set(response, candidates);
}

export function publishCodexResetDemand(
	db: object,
	response: Response,
	signal: AbortSignal,
): void {
	const evidence = byTerminal.get(response);
	if (!evidence) return;
	byTerminal.delete(response);
	const observer = observers.get(db);
	if (!observer || signal.aborted) return;
	const now = Date.now();
	const candidates: CodexResetCandidate[] = [];
	for (const candidate of evidence.values()) {
		if (candidate && candidate.resetAtMs > now && candidate.expiresAt > now) {
			candidates.push({
				accountId: candidate.accountId,
				resetAtMs: candidate.resetAtMs,
			});
		}
	}
	if (!candidates.length) return;
	// Even a callback implemented as async must not affect the request.
	void Promise.resolve()
		.then(() => {
			if (!signal.aborted) return observer(candidates);
		})
		.catch(() => {});
}
