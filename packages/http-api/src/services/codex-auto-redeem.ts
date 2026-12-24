import {
	AUTOMATIC_POLL_BUFFER,
	CREDIT_EXPIRY_MARGIN,
	MIN_WEEKLY_RESET_LEAD,
	refillTarget,
	rolloutEnd,
} from "@hov-router/core/reset-timing";
import type { DatabaseOperations } from "@hov-router/database";
import { Logger } from "@hov-router/logger";
import {
	isCodexSubscriptionEndpoint,
	resolveCodexEndpoint,
} from "@hov-router/providers";
import type { CodexResetCandidate } from "@hov-router/proxy/codex-reset-demand";
import {
	DEFAULT_CAPACITY_SNAPSHOT_FRESHNESS_MS,
	isCodexCreditDrainActive,
} from "@hov-router/proxy/usage-throttling";
import type { Account, ResetAdvisoriesResponse } from "@hov-router/types";
import { type CodexDemand, startDemandTracking } from "./codex-demand";
import { assessBankedResets } from "./codex-reset-credits";
import type {
	CodexResetRedemptionService,
	RedeemResetServiceResult,
} from "./codex-reset-redemption";

const log = new Logger("CodexAutoRedeem");

/**
 * A weekly window that resets on its own within this long is left to do so:
 * a banked reset would buy less than an hour.
 */
export const AUTO_REDEEM_MIN_RESET_LEAD_MS = MIN_WEEKLY_RESET_LEAD;

/** Attempts in all, first send included, for one automatic request id. */
export const AUTO_REDEEM_MAX_ATTEMPTS = 3;

export type AutoRedeemSkip =
	/** The poll carried no weekly window to judge. */
	| "no_reading"
	/** The weekly window is below its limit. */
	| "room"
	/** Switch off, account gone, or not a Codex subscription account. */
	| "not_armed"
	| "paused"
	/** The weekly window is full but its reset time is unknown. */
	| "reset_unknown"
	/** The weekly window resets on its own within the hour. */
	| "reset_soon"
	| "announced_refill"
	| "no_demand"
	| "stale_poll"
	/** Another poll is already handling this ChatGPT account. */
	| "busy"
	/** A person's request, or one out of attempts, is open on the account. */
	| "open_request"
	/**
	 * Another request on this ChatGPT account has no poll showing room since,
	 * or came after this full reading was fetched.
	 */
	| "awaiting_capacity"
	/** A full reading with no fetch time cannot be ordered against a reset. */
	| "no_fetch_time";

export type AutoRedeemOutcome =
	| { action: "skipped"; reason: AutoRedeemSkip }
	| {
			action: "asked";
			requestId: string;
			/** True when this resent the switch's own unanswered request. */
			resend: boolean;
			result: RedeemResetServiceResult;
	  };

export interface CodexAutoRedeemDeps {
	dbOps: Pick<
		DatabaseOperations,
		| "getAccount"
		| "getCodexResetRedemptionsRepository"
		| "getCodexResetCreditsRepository"
	>;
	redemption: Pick<CodexResetRedemptionService, "redeemAutomatically">;
	/** The hashed ChatGPT account the stored token names, or null when none. */
	readChatGptAccountHash(accountId: string): Promise<string | null>;
	getResetAdvisories?: () => ResetAdvisoriesResponse;
	newRequestId(): string;
	now(): number;
}

type WeeklyReading =
	| { kind: "none" }
	| { kind: "room" }
	| { kind: "full"; resetMs: number | null };

/**
 * Only the weekly window counts. A full 5-hour window alone never spends a
 * reset, and a slot the wham mapping filled with an empty window (no reset
 * time) is no reading at all, so it can never count as room.
 */
function readWeekly(data: unknown): WeeklyReading {
	if (!data || typeof data !== "object") return { kind: "none" };
	const weekly = (data as { seven_day?: unknown }).seven_day;
	if (!weekly || typeof weekly !== "object") return { kind: "none" };
	const { utilization, resets_at } = weekly as {
		utilization?: unknown;
		resets_at?: unknown;
	};
	if (typeof utilization !== "number" || !Number.isFinite(utilization)) {
		return { kind: "none" };
	}
	const parsed = typeof resets_at === "string" ? Date.parse(resets_at) : NaN;
	const resetMs = Number.isFinite(parsed) ? parsed : null;
	if (utilization >= 100) return { kind: "full", resetMs };
	return resetMs === null ? { kind: "none" } : { kind: "room" };
}

const skipped = (reason: AutoRedeemSkip): AutoRedeemOutcome => ({
	action: "skipped",
	reason,
});

/**
 * Uses one banked reset by itself when an account whose automatic-use switch
 * is on reports its weekly window full (#1114). Fed every Codex usage poll.
 *
 * Fails closed: after any redemption on a ChatGPT account, manual or
 * automatic, no automatic request opens for it until a poll fetched after
 * that request shows the weekly window below its limit. OpenAI went on
 * reporting 100% for a while after a real reset, so a full reading alone
 * never proves the last reset failed.
 */
export class CodexAutoRedeemService {
	/** ChatGPT accounts (or router accounts, when the token names none) in hand. */
	private readonly busy = new Set<string>();

	private readonly demand: CodexDemand;
	constructor(private readonly deps: CodexAutoRedeemDeps) {
		this.demand = startDemandTracking(deps.dbOps);
	}

	noteUnmetDemand(candidates: readonly CodexResetCandidate[]) {
		this.demand.note(candidates, this.deps.now());
	}

	private get redemptions() {
		return this.deps.dbOps.getCodexResetRedemptionsRepository();
	}

	async observePoll(input: {
		accountId: string;
		data: unknown;
		codexAccountHash?: string | null;
		/** When the poll's request went out; absent means room is never recorded. */
		fetchStartedAt?: number;
	}): Promise<AutoRedeemOutcome> {
		const { accountId } = input;
		const reading = readWeekly(input.data);
		if (reading.kind === "none") return skipped("no_reading");
		if (reading.kind === "room") {
			if (input.fetchStartedAt !== undefined) {
				const owner = await this.deps.readChatGptAccountHash(accountId);
				if (
					input.codexAccountHash !== undefined &&
					input.codexAccountHash !== owner
				)
					return skipped("stale_poll");
				this.demand.forget(accountId);
				await this.redemptions.markCapacitySeen({
					accountId,
					chatgptAccountHash: owner,
					observedAt: input.fetchStartedAt,
				});
				// A room reading ends a persisted wait even if this boot has no feed.
				if (
					Number.isFinite(input.fetchStartedAt) &&
					input.fetchStartedAt <= this.deps.now()
				) {
					await this.deps.dbOps
						.getCodexResetCreditsRepository()
						.recordRefillWait(accountId, owner, input.fetchStartedAt, null);
				}
			}
			return skipped("room");
		}

		const account = await this.deps.dbOps.getAccount(accountId);
		if (
			!account?.codex_auto_redeem_enabled ||
			account.provider !== "codex" ||
			!isCodexSubscriptionEndpoint(
				resolveCodexEndpoint(account.custom_endpoint, account.name),
			)
		) {
			this.demand.disarm(accountId);
			return skipped("not_armed");
		}
		if (!account.codex_auto_redeem_on_demand || account.paused)
			this.demand.disarm(accountId);
		if (account.paused) return skipped("paused");
		const now = this.deps.now();
		if (reading.resetMs === null) return skipped("reset_unknown");
		if (reading.resetMs - now < AUTO_REDEEM_MIN_RESET_LEAD_MS) {
			return skipped("reset_soon");
		}
		// The guard orders this reading against every attempt and room reading
		// on the login by fetch time; without one it could predate a reset.
		const observedAt = input.fetchStartedAt;
		if (observedAt === undefined) return skipped("no_fetch_time");

		const hash = await this.deps.readChatGptAccountHash(accountId);
		if (input.codexAccountHash !== undefined && input.codexAccountHash !== hash)
			return skipped("stale_poll");
		const key = hash ?? `account:${accountId}`;
		// No await between the check and the claim.
		if (this.busy.has(key)) return skipped("busy");
		this.busy.add(key);
		try {
			return await this.redeem(
				account,
				observedAt,
				hash,
				input.data,
				reading.resetMs,
			);
		} finally {
			this.busy.delete(key);
		}
	}

	/** Only a poll can open a request. A bulletin can veto one, never schedule it. */
	private async waitForRefill(
		account: Account,
		owner: string | null,
		observedAt: number,
		data: unknown,
	): Promise<AutoRedeemSkip | null> {
		const { id: accountId } = account;
		const repo = this.deps.dbOps.getCodexResetCreditsRepository();
		const state = await repo.getState(accountId);
		const now = this.deps.now();
		if (
			!Number.isFinite(observedAt) ||
			observedAt > now ||
			now - observedAt > DEFAULT_CAPACITY_SNAPSHOT_FRESHNESS_MS ||
			(state?.refillWaitPollAt != null && observedAt <= state.refillWaitPollAt)
		)
			return "stale_poll";
		if (!state || state.chatgptAccountHash !== owner) return "stale_poll";
		const prior = state.refillWaitUntil;
		// Even if the bulletin has since disappeared, don't spend on a reading
		// that was already in flight when the wait expired.
		if (prior != null && now >= prior)
			return observedAt < prior ? "stale_poll" : null;
		const draining = isCodexCreditDrainActive(account, now);
		const bulletin = draining ? undefined : this.deps.getResetAdvisories?.();
		let deadline: number | null = null;
		let earliestTarget = Infinity;
		if (
			bulletin?.status === "current" &&
			Date.parse(bulletin.issuedAt) <= now &&
			Date.parse(bulletin.validUntil) > now
		) {
			for (const item of bulletin.advisories) {
				const target = refillTarget(bulletin, item, accountId, data, now, true);
				if (target == null) continue;
				earliestTarget = Math.min(earliestTarget, target);
				deadline = Math.min(deadline ?? Infinity, rolloutEnd(item));
			}
		} else if (!draining) {
			// Only a fresh replacement can withdraw a notice. A failed refresh
			// or restart without the source cannot create or extend a wait.
			deadline = prior;
			earliestTarget = now;
		}
		if (deadline != null) {
			// Corrections may shorten the first deadline, never extend it.
			deadline = Math.min(prior ?? Infinity, deadline);
			const live = await repo.listCredits(accountId, {
				includeVanished: false,
			});
			const held = assessBankedResets(state, live, now);
			if (
				held.stale ||
				!held.availableCount ||
				held.observedAt == null ||
				held.observedAt > now
			)
				return "stale_poll";
			// A credit expiring hours into the rollout need not be spent now.
			// Reserve time for another poll; unknown expiry isn't safe to defer.
			if (!held.doesNotExpire) {
				const latest =
					(held.soonestExpiresAt ?? 0) -
					CREDIT_EXPIRY_MARGIN -
					AUTOMATIC_POLL_BUFFER;
				if (latest <= now || latest < earliestTarget) deadline = null;
				else deadline = Math.min(deadline, latest);
			}
		}
		if (deadline == null && prior == null) return null;
		const updated = await repo.recordRefillWait(
			accountId,
			owner,
			observedAt,
			deadline ?? observedAt,
		);
		if (!updated) return "stale_poll";
		return deadline != null ? "announced_refill" : null;
	}

	private async redeem(
		account: Account,
		observedAt: number,
		owner: string | null,
		data: unknown,
		resetAtMs: number,
	): Promise<AutoRedeemOutcome> {
		const { id: accountId, name: accountName } = account;
		const open = await this.redemptions.findOpenForAccount(accountId);
		if (open) {
			if (open.origin !== "auto" || open.attempts >= AUTO_REDEEM_MAX_ATTEMPTS) {
				return skipped("open_request");
			}
		}
		const onDemand = !!account.codex_auto_redeem_on_demand;
		if (!open && onDemand) {
			const state = await this.deps.dbOps
				.getCodexResetCreditsRepository()
				.getState(accountId);
			const now = this.deps.now();
			if (
				!owner ||
				!Number.isFinite(observedAt) ||
				observedAt > now ||
				now - observedAt > DEFAULT_CAPACITY_SNAPSHOT_FRESHNESS_MS ||
				account.requires_reauth ||
				isCodexCreditDrainActive(account, now) ||
				state?.chatgptAccountHash !== owner ||
				!state.countsPresent ||
				(state.availableCount ?? 0) <= 0 ||
				state.countsObservedAt == null ||
				state.countsObservedAt > now ||
				now - state.countsObservedAt > DEFAULT_CAPACITY_SNAPSHOT_FRESHNESS_MS ||
				!this.demand.poll(accountId, { owner, resetAtMs, at: observedAt }, now)
			)
				return skipped("no_demand");
		}
		if (!open && account.codex_auto_redeem_wait_for_refill) {
			const reason = await this.waitForRefill(account, owner, observedAt, data);
			if (reason) return skipped(reason);
		}
		const resend = open !== null;
		const requestId = open?.requestId ?? this.deps.newRequestId();
		const result = await this.deps.redemption.redeemAutomatically(
			accountId,
			requestId,
			observedAt,
			{
				owner,
				waitForRefill: !!account.codex_auto_redeem_wait_for_refill,
				onDemand,
			},
		);
		if (result.status === "awaiting_capacity") {
			return skipped("awaiting_capacity");
		}
		return this.report(accountName, requestId, resend, result);
	}

	private report(
		accountName: string,
		requestId: string,
		resend: boolean,
		result: RedeemResetServiceResult,
	): AutoRedeemOutcome {
		const what = resend ? "resent" : "sent";
		if (result.status === 200) {
			log.info(
				`Weekly limit full on ${accountName}: ${what} automatic reset request ${requestId} (${result.body.state}, ${result.body.outcome})`,
			);
		} else if (result.status === 503) {
			log.warn(
				`Weekly limit full on ${accountName}: automatic reset request ${requestId} was not sent (${result.body.reason})`,
			);
		} else {
			log.debug(
				`Weekly limit full on ${accountName}: no automatic reset used (${result.body.reason})`,
			);
		}
		return { action: "asked", requestId, resend, result };
	}
}

/** The slice of a usage poll's snapshot these follow-ups read. */
export interface CodexPollSnapshot {
	accountId: string;
	provider: string;
	data: unknown;
	codexAccountHash?: string | null;
	/** When the poll's request went out. */
	fetchStartedAt?: number;
}

/**
 * What runs after each usage poll for Codex: record the banked-reset counts
 * and credit list, then judge automatic use against those fresh counts.
 * Never rejects; the caller does not wait on it.
 */
export class CodexPollFollowUp {
	constructor(
		private readonly credits: {
			observeSnapshot(payload: CodexPollSnapshot): Promise<void>;
		},
		private readonly autoRedeem: Pick<CodexAutoRedeemService, "observePoll">,
		private readonly warn: (message: string) => void = (message) =>
			log.warn(message),
	) {}

	async observeSnapshot(
		payload: CodexPollSnapshot,
		isCurrent: () => Promise<boolean> = async () => true,
	): Promise<void> {
		if (payload.provider !== "codex") return;
		const { accountId } = payload;
		try {
			await this.credits.observeSnapshot(payload);
		} catch (err) {
			this.warn(
				`Reset credit tracking failed for account ${accountId}: ${err}`,
			);
		}
		try {
			if (!(await isCurrent())) return;
			await this.autoRedeem.observePoll({
				accountId,
				data: payload.data,
				fetchStartedAt: payload.fetchStartedAt,
				codexAccountHash: payload.codexAccountHash,
			});
		} catch (err) {
			this.warn(`Automatic reset use failed for account ${accountId}: ${err}`);
		}
	}
}
