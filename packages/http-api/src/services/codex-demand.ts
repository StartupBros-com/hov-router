import type { CodexResetCandidate } from "@hov-router/proxy/codex-reset-demand";
import { DEFAULT_CAPACITY_SNAPSHOT_FRESHNESS_MS } from "@hov-router/proxy/usage-throttling";

type FullPoll = { owner: string; resetAtMs: number; at: number };

/** A routing miss is short-lived evidence, not a queued request to spend.
 * Keep at most one unresolved miss per server. Retrying the client request
 * must not fan out into a reset on every eligible login. */
export class CodexDemand {
	private readonly armed = new Map<string, FullPoll>();
	private pending?: {
		at: number;
		eligible: Map<string, FullPoll>;
		alternatives: Set<string>;
		claimed: boolean;
	};

	disarm(id: string) {
		this.armed.delete(id);
		this.pending?.eligible.delete(id);
	}

	forget(id: string) {
		this.disarm(id);
		if (this.pending?.alternatives.has(id)) this.pending = undefined;
	}

	note(candidates: readonly CodexResetCandidate[], now: number) {
		if (
			this.pending &&
			now - this.pending.at < DEFAULT_CAPACITY_SNAPSHOT_FRESHNESS_MS
		)
			return;
		const eligible = new Map<string, FullPoll>();
		for (const [id, poll] of this.armed) {
			if (now - poll.at >= DEFAULT_CAPACITY_SNAPSHOT_FRESHNESS_MS)
				this.armed.delete(id);
		}
		for (const { accountId, resetAtMs } of candidates) {
			const poll = this.armed.get(accountId);
			if (
				poll &&
				poll.at < now &&
				poll.resetAtMs === resetAtMs &&
				resetAtMs > now
			)
				eligible.set(accountId, poll);
		}
		if (eligible.size)
			this.pending = {
				at: now,
				eligible,
				alternatives: new Set(candidates.map((c) => c.accountId)),
				claimed: false,
			};
	}

	/** Only a poll that started after the miss can claim it. No await between
	 * checking the claim and marking it taken by a single login. */
	poll(id: string, current: FullPoll, now: number): boolean {
		const last = this.armed.get(id);
		if (last && current.at <= last.at) return false;
		this.armed.set(id, current);
		const miss = this.pending;
		if (
			!miss ||
			miss.claimed ||
			current.at <= miss.at ||
			now - miss.at >= DEFAULT_CAPACITY_SNAPSHOT_FRESHNESS_MS
		)
			return false;
		const prior = miss.eligible.get(id);
		if (!prior) return false;
		if (
			prior.owner !== current.owner ||
			prior.resetAtMs !== current.resetAtMs
		) {
			this.pending = undefined;
			return false;
		}
		miss.claimed = true;
		return true;
	}
}

const trackers = new WeakMap<object, CodexDemand>();
export function startDemandTracking(db: object) {
	const tracker = new CodexDemand();
	trackers.set(db, tracker);
	return tracker;
}

export function forgetDemand(db: object, accountId: string) {
	trackers.get(db)?.forget(accountId);
}
