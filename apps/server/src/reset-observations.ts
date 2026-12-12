import type { DatabaseOperations } from "@hov-router/database";
import {
	isCodexSubscriptionEndpoint,
	resolveCodexEndpoint,
} from "@hov-router/providers";
import type { ResetAdvisory, ResetObservation } from "@hov-router/types";

// Match the ledger's cluster tolerance and the Codex poll evidence age limit.
const ANCHOR_TOLERANCE_MS = 120_000;
const POLL_FRESH_MS = 180_000;
const OBSERVATION_TAIL_MS = 24 * 60 * 60 * 1000;
const HISTORY_MS = 2 * OBSERVATION_TAIL_MS;
const MAX_TRANSITIONS_PER_ACCOUNT = 64;

type Poll = {
	at: number;
	identity: string | null;
	reset: number | null;
	plan: string | null;
	stableSince: number;
};
type Rollover = { before: Poll; after: Poll };
type AccountPolls = {
	latest: Poll;
	anchor?: Poll;
	rollovers: Rollover[];
	continuity: symbol;
};

export class ResetObservations {
	private readonly polls = new Map<string, AccountPolls>();

	constructor(private readonly dbOps: DatabaseOperations) {}

	/** `at` must be the timestamp given to the ledger, `identity` the existing
	 * ChatGPT account hash of the token that fetched the poll. Use a null anchor
	 * for missing, inactive or sliding weekly windows, never request headers. */
	recordPoll(
		accountId: string,
		at: number,
		identity: string | null,
		resetMs: number | null,
		planType?: string | null,
		idle = false,
	): void {
		if (!Number.isSafeInteger(at)) return;
		const previous = this.polls.get(accountId);
		if (previous && at <= previous.latest.at) return;
		identity = identity || null;
		const reset =
			resetMs != null && Number.isSafeInteger(resetMs) && resetMs > at
				? resetMs
				: null;
		const plan = planType?.trim().toLowerCase() || null;
		const latest: Poll = { at, identity, reset, plan, stableSince: at };
		const sameLogin = identity && previous?.latest.identity === identity;
		const continuous = sameLogin && at - previous.latest.at <= POLL_FRESH_MS;
		// An idle poll confirms continuity, not a rollover. Only bridge it if
		// every intervening poll was fresh and the same login and plan remained.
		const before = continuous ? previous.anchor : undefined;
		const anchor =
			reset != null
				? latest
				: idle && before?.plan === plan
					? before
					: undefined;
		let rollovers = sameLogin
			? previous.rollovers.filter((item) => at - item.after.at <= HISTORY_MS)
			: [];
		if (before?.reset != null && reset != null) {
			if (Math.abs(reset - before.reset) <= ANCHOR_TOLERANCE_MS) {
				if (before.plan === plan) latest.stableSince = before.stableSince;
			} else if (reset > before.reset) {
				rollovers.push({ before, after: latest });
				rollovers = rollovers.slice(-MAX_TRANSITIONS_PER_ACCOUNT);
			}
		}
		const continuity = sameLogin ? previous.continuity : Symbol();
		this.polls.set(accountId, { latest, anchor, rollovers, continuity });
	}

	async collect(
		items: readonly ResetAdvisory[],
		now: number,
	): Promise<ResetObservation[]> {
		const notices = items.flatMap((item) => {
			const from = Date.parse(item.announcedAt);
			const until = Math.min(
				Date.parse(item.expiresAt),
				Date.parse(item.expectedAt) + OBSERVATION_TAIL_MS,
				now,
			);
			if (
				item.product !== "codex" ||
				(item.windows && !item.windows.includes("seven_day")) ||
				!(from <= until)
			)
				return [];
			return [
				{
					item,
					from,
					until,
					plans: item.plans?.map((plan) => plan.trim().toLowerCase()) ?? null,
				},
			];
		});
		if (!notices.length) return [];
		const repo = this.dbOps.getUsageWindowsRepository();
		const accounts = await repo.listCodexResetObservationAccounts();
		const existing = new Set(accounts.map(({ id }) => id));
		for (const id of this.polls.keys())
			if (!existing.has(id)) this.polls.delete(id);
		const eligible = accounts.filter(({ name, custom_endpoint }) =>
			isCodexSubscriptionEndpoint(resolveCodexEndpoint(custom_endpoint, name)),
		);
		const aliases = new Map<string, string[]>();
		const states = new Map<string, AccountPolls>();
		for (const account of eligible) {
			const state = this.polls.get(account.id);
			if (
				!state ||
				state.latest.at < account.created_at ||
				state.latest.at > now
			)
				continue;
			states.set(account.id, state);
			const identity = state.latest.identity;
			if (!identity) continue;
			const list = aliases.get(identity) ?? [];
			list.push(account.id);
			aliases.set(identity, list);
		}
		const pairs = eligible.flatMap((account) => {
			const state = states.get(account.id);
			const identity = state?.latest.identity;
			if (!state || !identity) return [];
			return state.rollovers.flatMap(({ before, after }) => {
				if (
					before.at < account.created_at ||
					before.reset == null ||
					after.reset == null ||
					!notices.some(
						({ from, until }) => after.at >= from && after.at <= until,
					)
				)
					return [];
				return [
					{
						accountId: account.id,
						identity,
						aliases: aliases.get(identity) ?? [],
						at: after.at,
						previousAt: before.at,
						previousReset: before.reset,
						nextReset: after.reset,
						previousPlan: before.plan,
						plan: after.plan,
					},
				];
			});
		});
		const evidence = await repo.readWeeklyRolloverEvidence(
			pairs,
			now,
			ANCHOR_TOLERANCE_MS,
		);
		const byAccount = new Map<
			string,
			Array<{
				pair: (typeof pairs)[number];
				status: ResetObservation["status"];
			}>
		>();
		for (const { index, grantType, redemption } of evidence) {
			const pair = pairs[index];
			if (!pair) continue;
			const matches = byAccount.get(pair.accountId) ?? [];
			matches.push({
				pair,
				status:
					grantType === "natural"
						? "scheduled"
						: redemption
							? "possible_redemption"
							: "early",
			});
			byAccount.set(pair.accountId, matches);
		}
		return notices.flatMap(({ item, from, until, plans }) =>
			eligible.flatMap(({ id, created_at }) => {
				const state = states.get(id);
				// A poll that arrived during the DB read may have changed the identity.
				const current = this.polls.get(id);
				const poll = state?.latest;
				if (poll?.plan && plans && !plans.includes(poll.plan)) return [];
				const observation = (
					status: ResetObservation["status"],
					observedAt: number | null,
				): ResetObservation => ({
					advisoryId: item.id,
					accountId: id,
					status,
					observedAt,
				});
				if (
					!poll?.identity ||
					current?.continuity !== state?.continuity ||
					(plans && !poll.plan)
				)
					return [observation("unknown", null)];
				const matches = (byAccount.get(id) ?? []).filter(
					({ pair }) =>
						pair.at >= from &&
						pair.at <= until &&
						(!plans ||
							(pair.plan &&
								pair.previousPlan &&
								plans.includes(pair.plan) &&
								plans.includes(pair.previousPlan))),
				);
				const rollover =
					matches.find(({ status }) => status === "early") ??
					matches.find(({ status }) => status === "possible_redemption") ??
					matches[0];
				if (rollover) return [observation(rollover.status, rollover.pair.at)];
				if (
					current?.latest === poll &&
					poll.reset != null &&
					poll.reset > now &&
					poll.stableSince >= created_at &&
					poll.stableSince < from &&
					poll.at >= from &&
					poll.at <= until &&
					now - poll.at <= POLL_FRESH_MS
				) {
					return [observation("unchanged", poll.at)];
				}
				return [observation("unknown", null)];
			}),
		);
	}
}
