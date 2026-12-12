import type { DatabaseOperations } from "@hov-router/database";
import {
	isCodexSubscriptionEndpoint,
	resolveCodexEndpoint,
} from "@hov-router/providers";
import type { ResetAdvisory, ResetObservation } from "@hov-router/types";
import {
	ownerKey,
	ResetObservationCache,
	type Rollover,
} from "./reset-observation-cache";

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
type AccountPolls = {
	createdAt: number;
	latest: Poll;
	anchor?: Poll;
	rollovers: Rollover[];
	continuity: symbol;
	recovery: "pending" | "discard" | "done";
};

export class ResetObservations {
	private readonly polls = new Map<string, AccountPolls>();
	private readonly cache: ResetObservationCache;

	constructor(private readonly dbOps: DatabaseOperations) {
		this.cache = new ResetObservationCache(dbOps.getResolvedDbPath());
	}

	/** `at` must be the timestamp given to the ledger, `identity` the existing
	 * ChatGPT account hash of the token that fetched the poll. Use a null anchor
	 * for missing, inactive or sliding weekly windows, never request headers. */
	recordPoll(
		{ accountId, createdAt }: { accountId: string; createdAt: number },
		at: number,
		identity: string | null,
		resetMs: number | null,
		planType?: string | null,
		idle = false,
	): void {
		if (!Number.isSafeInteger(at) || at < createdAt) return;
		const previous = this.polls.get(accountId);
		if (previous && at <= previous.latest.at) return;
		identity = identity || null;
		const reset =
			resetMs != null && Number.isSafeInteger(resetMs) && resetMs > at
				? resetMs
				: null;
		const plan = planType?.trim().toLowerCase() || null;
		const latest: Poll = { at, identity, reset, plan, stableSince: at };
		const sameLogin =
			identity &&
			previous?.createdAt === createdAt &&
			previous.latest.identity === identity &&
			previous.latest.plan === plan;
		const continuous = sameLogin && at - previous.latest.at <= POLL_FRESH_MS;
		// An idle poll confirms continuity, not a rollover. Only bridge it if
		// every intervening poll was fresh and the same login and plan remained.
		const before = continuous ? previous.anchor : undefined;
		const anchor = reset != null ? latest : idle ? before : undefined;
		let rollovers = sameLogin
			? previous.rollovers.filter((item) => at - item.at <= HISTORY_MS)
			: [];
		if (before?.reset != null && reset != null) {
			if (Math.abs(reset - before.reset) <= ANCHOR_TOLERANCE_MS) {
				latest.stableSince = before.stableSince;
			} else if (reset > before.reset) {
				rollovers.push({
					at,
					previousAt: before.at,
					previousReset: before.reset,
					nextReset: reset,
				});
				rollovers = rollovers.slice(-MAX_TRANSITIONS_PER_ACCOUNT);
			}
		}
		const continuity = sameLogin ? previous.continuity : Symbol();
		const recovery = !previous
			? "pending"
			: sameLogin
				? previous.recovery
				: "discard";
		this.polls.set(accountId, {
			createdAt,
			latest,
			anchor,
			rollovers,
			continuity,
			recovery,
		});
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
		const eligible = accounts
			.filter(({ name, custom_endpoint }) =>
				isCodexSubscriptionEndpoint(
					resolveCodexEndpoint(custom_endpoint, name),
				),
			)
			.map((account) => ({
				...account,
				owner: ownerKey(account.id, account.created_at),
			}));
		await this.cache.load(
			now,
			now - HISTORY_MS,
			new Set(eligible.map((a) => a.owner)),
		);
		const aliases = new Map<string, string[]>();
		const states = new Map<string, AccountPolls>();
		for (const account of eligible) {
			const state = this.polls.get(account.id);
			if (
				!state ||
				state.createdAt !== account.created_at ||
				state.latest.at > now
			)
				continue;
			states.set(account.id, state);
			const { identity, plan, at, reset } = state.latest;
			if (state.recovery === "discard") {
				this.cache.forget(account.owner);
				state.recovery = "done";
			}
			if (!identity) continue;
			// Rebind completed pairs only. A restart never supplies a live anchor
			// or extends stableSince across an unobserved interval.
			if (
				state.recovery === "pending" &&
				plan &&
				reset != null &&
				reset > now &&
				now - at <= POLL_FRESH_MS
			) {
				const restored = this.cache.recover(account.owner, identity, plan, at);
				if (
					restored.every((row) => row.nextReset <= reset + ANCHOR_TOLERANCE_MS)
				) {
					state.rollovers = [...restored, ...state.rollovers].slice(
						-MAX_TRANSITIONS_PER_ACCOUNT,
					);
					state.recovery = "done";
				}
			}
			const list = aliases.get(identity) ?? [];
			list.push(account.id);
			aliases.set(identity, list);
		}
		const pairs = eligible.flatMap((account) => {
			const state = states.get(account.id);
			const identity = state?.latest.identity;
			if (!state || !identity) return [];
			return state.rollovers
				.filter(
					(row) =>
						row.previousAt >= account.created_at &&
						now - row.at <= HISTORY_MS &&
						notices.some(
							({ from, until }) => row.at >= from && row.at <= until,
						),
				)
				.map((row) => ({
					...row,
					accountId: account.id,
					createdAt: account.created_at,
					owner: account.owner,
					identity,
					aliases: aliases.get(identity) ?? [],
					plan: state.latest.plan,
				}));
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
			if (
				!pair ||
				this.polls.get(pair.accountId)?.continuity !==
					states.get(pair.accountId)?.continuity
			)
				continue;
			if (pair.hadCreditEvidence && !redemption) continue;
			if (pair.plan)
				this.cache.remember(pair.owner, pair.identity, pair.plan, {
					...pair,
					hadCreditEvidence: redemption,
				});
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
		await this.cache.flush();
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
						(!plans || (pair.plan && plans.includes(pair.plan))),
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
