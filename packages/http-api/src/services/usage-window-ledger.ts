import {
	type LongContextTokenSubset,
	measureLimitCycles,
	VALUE_PRICING_VERSION,
	type WindowTokenAggregate,
	warmPricingCatalog,
} from "@hov-router/core";
import type { DatabaseOperations, UsageWindow } from "@hov-router/database";
import { Logger } from "@hov-router/logger";
import type { CanonicalUsageWindow } from "@hov-router/types";
export interface ClosedWindowPricingAlertSink {
	evaluateClosedWindowPricing(
		window: UsageWindow,
		accountName: string,
		nowMs?: number,
	): Promise<void>;
}

import {
	revalueWindowAggregates,
	valueWindowAggregates,
} from "./usage-window-valuation";

const log = new Logger("UsageWindowLedger");

export interface LimitCycleSummary {
	/** Windows whose limit cycles were recorded. */
	measured: number;
	/** Windows with no readings, or whose early readings are gone, left NULL. */
	empty: number;
	/** Windows left NULL because reading, measuring or writing failed. */
	failed: number;
}

export interface RevalueSummary {
	/** Closed windows found at a projection_version other than the current one. */
	scanned: number;
	/** Windows rewritten and stamped with the current version. */
	stamped: number;
	/** Stamped windows whose value_usd actually moved. */
	valueChanged: number;
	/** Windows left as-is: unreadable row, malformed breakdown, totals
	 * mismatch, lost the guard, or a thrown write. */
	skipped: number;
	/** Sum of (new - old) value_usd over stamped windows. */
	valueDeltaUsd: number;
}

const BREAKDOWN_TOKEN_FIELDS = [
	"requestCount",
	"inputTokens",
	"cacheReadInputTokens",
	"cacheCreationInputTokens",
	"outputTokens",
] as const;

/** Rebuilds per-model aggregates, in stored key order, from a stored
 * model_breakdown; null when any entry is not a plain object of finite
 * numbers, or carries a `longContext` that is not one. Key order matters: it
 * reproduces the original summation order. A breakdown stored before the
 * long-context split exists carries no `longContext`; the aggregate then has
 * none either, and a model with long-context rates (today Haiku 5.5)
 * cannot be newly priced, rather than pricing at the base tier (see
 * `revalueStaleClosedWindows` for why that is permanent). */
function aggregatesFromBreakdown(
	breakdown: Record<string, unknown>,
): WindowTokenAggregate[] | null {
	const aggregates: WindowTokenAggregate[] = [];
	for (const [model, raw] of Object.entries(breakdown)) {
		if (raw === null || typeof raw !== "object") return null;
		const entry = raw as Record<string, unknown>;
		for (const field of BREAKDOWN_TOKEN_FIELDS) {
			if (typeof entry[field] !== "number" || !Number.isFinite(entry[field])) {
				return null;
			}
		}
		const rawLong = entry.longContext;
		let longContext: LongContextTokenSubset | undefined;
		if (rawLong !== undefined) {
			if (
				rawLong === null ||
				typeof rawLong !== "object" ||
				Array.isArray(rawLong)
			) {
				return null;
			}
			const sub = rawLong as Record<string, unknown>;
			for (const field of BREAKDOWN_TOKEN_FIELDS) {
				if (typeof sub[field] !== "number" || !Number.isFinite(sub[field])) {
					return null;
				}
			}
			longContext = {
				requestCount: sub.requestCount as number,
				inputTokens: sub.inputTokens as number,
				cacheReadInputTokens: sub.cacheReadInputTokens as number,
				cacheCreationInputTokens: sub.cacheCreationInputTokens as number,
				outputTokens: sub.outputTokens as number,
			};
		}
		aggregates.push({
			model,
			requestCount: entry.requestCount as number,
			inputTokens: entry.inputTokens as number,
			cacheReadInputTokens: entry.cacheReadInputTokens as number,
			cacheCreationInputTokens: entry.cacheCreationInputTokens as number,
			outputTokens: entry.outputTokens as number,
			...(longContext ? { longContext } : {}),
		});
	}
	return aggregates;
}

/**
 * Only this exact window key is ledgered (issue #252, task P1.3). `five_hour`
 * has no stable long-lived value story yet; `seven_day_<modelFamily>` and any
 * other slug variant, plus legacy junk keys from older provider payloads, are
 * deliberately out of scope — whitelisting a single literal key is safer than
 * trying to enumerate everything to exclude.
 */
const LEDGER_WINDOW_KEY = "seven_day";

/**
 * A provider's reported `resets_at` for the SAME underlying window jitters by
 * a few seconds between polls (clock skew, rounding in the upstream API).
 * Two snapshots whose resets_at differ by no more than this are treated as
 * the same window; anything larger is a genuine rollover or bonus reset.
 * Sized well above observed jitter (seconds) and well below the smallest
 * real gap between distinct windows (hours), per the 2026-08 audit.
 */
export const CLUSTER_TOLERANCE_MS = 120_000;

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

/** Idle accounts can report 0% with a sliding poll time + 7 days instead of a real anchor. */
export function isIdleWeeklyReading(reading: {
	timestamp: number;
	utilization: number;
	resetsAt: number;
}): boolean {
	return (
		reading.utilization === 0 &&
		Math.abs(reading.resetsAt - (reading.timestamp + SEVEN_DAYS_MS)) <=
			CLUSTER_TOLERANCE_MS
	);
}

export function isAnchoredWeeklyWindow(
	window: CanonicalUsageWindow,
	timestampMs: number,
): window is CanonicalUsageWindow & { resetsAtMs: number } {
	return (
		window.windowKey === LEDGER_WINDOW_KEY &&
		window.active &&
		window.resetsAtMs != null &&
		!isIdleWeeklyReading({
			timestamp: timestampMs,
			utilization: window.utilization,
			resetsAt: window.resetsAtMs,
		})
	);
}

/**
 * Tracks the value of each account's rolling 'seven_day' usage window: opens
 * a ledger row the first time a window is observed, keeps it updated as
 * utilization rises, and closes + prices it the moment the provider reports
 * a different window (a rollover or an early/bonus reset) — see
 * `observeSnapshot` for the exact clustering/grant-type rules.
 *
 * Instantiated once alongside `IncidentService` and driven from the same usage
 * poll callbacks in apps/server/src/server.ts. Every public entry point shares
 * the same resilience contract: a single window's failure is logged and
 * swallowed, never allowed to break the poll loop or take down sibling
 * accounts/windows.
 *
 * `alertService` is optional (mirrors this class's own tests, which construct
 * it without one) and drives the `catalog.unpriced_window` advisory rule
 * (#774, #1202): closeAndValue calls back into
 * `alertService.evaluateClosedWindowPricing` right after a successful close
 * (or, during a re-valuation pass, once that pass ends), with the same
 * swallow-and-log isolation as every other window-level failure in this
 * class — an incident evaluation failure must never surface as a
 * closeAndValue failure.
 */
export class UsageWindowLedger {
	/** Windows already reported as waiting for a price: scans repeat. */
	private readonly warnedOutgrownWindows = new Set<string>();
	/** Settles (never rejects) when the latest re-valuation pass ends; a
	 * close's value-drop evaluation waits on it so the sibling median never
	 * mixes re-priced and not-yet-re-priced windows. */
	private revaluationSettled: Promise<void> = Promise.resolve();

	constructor(
		private readonly dbOps: DatabaseOperations,
		private readonly alertService?: ClosedWindowPricingAlertSink,
	) {}

	/** Rebuild affected closed windows only while request history covers their start
	 * and every proxy request the close counted for that account is still retained. */
	async reaggregateClosedWindows(
		affected: ReadonlyArray<{ accountId: string; eventTs: number }>,
	): Promise<{ rewritten: number; skippedRetention: number; failed: number }> {
		const summary = { rewritten: 0, skippedRetention: 0, failed: 0 };
		const byAccount = new Map<string, number[]>();
		for (const row of affected) {
			const timestamps = byAccount.get(row.accountId) ?? [];
			timestamps.push(row.eventTs);
			byAccount.set(row.accountId, timestamps);
		}
		for (const [accountId, timestamps] of byAccount) {
			timestamps.sort((a, b) => a - b);
			try {
				const windows = (
					await this.dbOps.listUsageWindows({
						accountId,
						windowKey: LEDGER_WINDOW_KEY,
					})
				).sort((a, b) => a.startedAt - b.startedAt);
				const oldest = await this.dbOps.getOldestRequestTimestamp();
				for (let i = 0; i < windows.length; i++) {
					const window = windows[i];
					try {
						if (window.closedAt === null) continue;
						const successor = windows
							.slice(i + 1)
							.find((w) => w.startedAt > window.startedAt);
						const end = successor
							? Math.min(successor.startedAt, window.closedAt)
							: window.closedAt;
						let low = 0,
							high = timestamps.length;
						while (low < high) {
							const mid = (low + high) >>> 1;
							if (timestamps[mid] < window.startedAt) low = mid + 1;
							else high = mid;
						}
						if (low === timestamps.length || timestamps[low] >= end) continue;
						const repo = this.dbOps.getUsageWindowsRepository();
						const revision = await repo.pendingExternalRevision(window.id);
						const skipRetentionUnsafe = async () => {
							if (revision !== null)
								await repo.clearPendingExternal(window.id, revision);
							log.warn(
								`Skipping retention-unsafe external usage rebuild for window ${window.id}, account ${accountId}`,
							);
							summary.skippedRetention++;
						};
						if (oldest === null || oldest > window.startedAt) {
							// New installs may have an observed window older than their first request;
							// refuse those too, since completeness cannot be proved from retained data.
							await skipRetentionUnsafe();
							continue;
						}
						const aggregates = await this.dbOps.aggregateTokensByModel(
							accountId,
							window.startedAt,
							end,
						);
						const { valuation: value, outgrown } = revalueWindowAggregates(
							aggregates,
							window.startedAt,
							window.modelBreakdown,
							window.projectionVersion === VALUE_PRICING_VERSION,
						);
						// The global oldest request proves nothing about this account's own rows. The
						// close counted its proxy requests over this same range, so fewer retained now
						// (or an unknown stored count) means the proxy half can no longer be rebuilt.
						if (
							window.requestCount === null ||
							value.requestCount < window.requestCount
						) {
							await skipRetentionUnsafe();
							continue;
						}
						// Left pending, so a later scan retries once a price is back.
						if (outgrown.length > 0) {
							summary.failed++;
							if (!this.warnedOutgrownWindows.has(window.id)) {
								this.warnedOutgrownWindows.add(window.id);
								log.warn(
									`External usage rebuild waiting for window ${window.id}, account ${accountId}: no current price for ${outgrown.join(", ")}, whose tokens changed`,
								);
							}
							continue;
						}
						if (
							await repo.reaggregateClosedWindow(
								window.id,
								{ ...value, projectionVersion: VALUE_PRICING_VERSION },
								window,
							)
						) {
							summary.rewritten++;
							if (revision !== null)
								await repo.clearPendingExternal(window.id, revision);
						}
					} catch (error) {
						summary.failed++;
						log.warn(
							`External usage rebuild failed for window ${window.id}, account ${accountId}: ${String(error)}`,
						);
					}
				}
			} catch (error) {
				summary.failed++;
				log.warn(
					`External usage rebuild failed for account ${accountId}: ${String(error)}`,
				);
			}
		}
		return summary;
	}

	/**
	 * Processes one poll's worth of canonical usage windows for `accountId`.
	 * Inactive rows, non-'seven_day' keys, and windows with no resets_at are
	 * skipped outright (no ledger row, no error). Each remaining window is
	 * handled inside its own try/catch so one bad window (or one account,
	 * since this is called once per account per poll) can never cancel the
	 * rest of the poll loop.
	 */
	async observeSnapshot(
		accountId: string,
		windows: readonly CanonicalUsageWindow[],
		timestampMs: number,
		expectedCreatedAt?: number,
	): Promise<void> {
		for (const window of windows) {
			if (!isAnchoredWeeklyWindow(window, timestampMs)) continue;
			try {
				await this.observeWindow(
					accountId,
					window.resetsAtMs,
					window.utilization,
					timestampMs,
					expectedCreatedAt,
				);
			} catch (error) {
				log.warn(
					`Usage window ledger failed for account ${accountId}/${window.windowKey}: ${error}`,
				);
			}
		}
	}

	/**
	 * Decision table (see class doc for the resilience contract around this):
	 *
	 *  | open window?        | condition                                             | result                                    |
	 *  |----------------------|--------------------------------------------------------|--------------------------------------------|
	 *  | none                 | (any)                                                   | open: grant_type='first_observed'          |
	 *  | same cluster         | \|resetsAtMs - open.resetsAt\| <= 120_000ms             | recordUsageWindowUtilization on open       |
	 *  | different cluster    | open.resetsAt - 120_000 > timestampMs (old had runway)  | close old, open: grant_type='early_reset'  |
	 *  | different cluster    | open.resetsAt - 120_000 <= timestampMs (old was due)    | close old, open: grant_type='natural'      |
	 */
	private async observeWindow(
		accountId: string,
		resetsAtMs: number,
		utilization: number,
		timestampMs: number,
		expectedCreatedAt?: number,
	): Promise<void> {
		const open = await this.dbOps.getOpenUsageWindow(
			accountId,
			LEDGER_WINDOW_KEY,
		);

		if (open) {
			if (Math.abs(resetsAtMs - open.resetsAt) <= CLUSTER_TOLERANCE_MS) {
				await this.dbOps.recordUsageWindowUtilization(
					open.id,
					utilization,
					timestampMs,
					expectedCreatedAt,
				);
				return;
			}

			// Different cluster: the open window's life ends here. The provider
			// anchors resets_at = first_use + 7d, so resetsAtMs - 7d is the true
			// start of the new window — usually minutes before the poll that
			// first reports it. Use it as the close/open boundary when it falls
			// strictly inside (open.startedAt, timestampMs) so the two windows
			// still partition time exactly; otherwise fall back to the poll time.
			const anchorStart = resetsAtMs - SEVEN_DAYS_MS;
			const boundary =
				anchorStart > open.startedAt && anchorStart < timestampMs
					? anchorStart
					: timestampMs;
			await this.closeAndValue(open, timestampMs, boundary, expectedCreatedAt);

			// The old window still had days of runway left when a new cluster
			// showed up -> the provider granted an early/bonus reset. If the old
			// window's own reset time had already arrived (or was about to),
			// this is just the ordinary weekly rollover.
			const grantType =
				open.resetsAt - CLUSTER_TOLERANCE_MS > timestampMs
					? "early_reset"
					: "natural";

			const nextInput: Parameters<DatabaseOperations["openUsageWindow"]>[0] = {
				accountId,
				windowKey: LEDGER_WINDOW_KEY,
				startedAt: boundary,
				resetsAt: resetsAtMs,
				grantType,
			};
			const next =
				expectedCreatedAt === undefined
					? await this.dbOps.openUsageWindow(nextInput)
					: await this.dbOps.openUsageWindow(nextInput, expectedCreatedAt);
			if (!next) return;
			await this.dbOps.recordUsageWindowUtilization(
				next.id,
				utilization,
				timestampMs,
				expectedCreatedAt,
			);
			return;
		}

		// No open window for this account/key at all: this is the very first
		// observation. Back-date started_at to the natural 7-day cycle start
		// implied by resets_at, but never into the future relative to the
		// moment we're observing it at — a window cannot start after the
		// instant it was first seen.
		const naturalStart = resetsAtMs - SEVEN_DAYS_MS;
		const startedAt = Math.min(naturalStart, timestampMs);
		const nextInput = {
			accountId,
			windowKey: LEDGER_WINDOW_KEY,
			startedAt,
			resetsAt: resetsAtMs,
			grantType: "first_observed" as const,
		};
		const next =
			expectedCreatedAt === undefined
				? await this.dbOps.openUsageWindow(nextInput)
				: await this.dbOps.openUsageWindow(nextInput, expectedCreatedAt);
		if (!next) return;
		await this.dbOps.recordUsageWindowUtilization(
			next.id,
			utilization,
			timestampMs,
			expectedCreatedAt,
		);
	}

	/**
	 * The startup re-valuation: one pass at once, for hand-table corrections,
	 * and one after the pricing catalogue's first load, so a release newer than
	 * the cache on disk is priced without a second restart.
	 */
	async revalueAtStartup(
		catalogueLoad: () => Promise<void> = warmPricingCatalog,
	): Promise<void> {
		await this.revalueStaleClosedWindows();
		await catalogueLoad();
		await this.revalueStaleClosedWindows();
	}

	/**
	 * Re-prices closed windows stamped with a projection_version other than
	 * the current VALUE_PRICING_VERSION, and current ones whose unpriced tokens
	 * can now be priced (a catalogue price that arrived after the close), from
	 * their stored per-model token breakdowns (no request-table scan), at each
	 * window's own started_at era.
	 * This is what makes a VALUE_PRICING_VERSION bump take effect on history.
	 *
	 * Deliberately silent: never notifies IncidentService (a re-price is not a
	 * newly closed window), never touches open windows, and writes through a guard on the
	 * version it read, so a concurrent writer wins. A window whose row cannot
	 * be read, whose recomputed totals disagree with its stored columns, whose
	 * breakdown is malformed, or whose write throws is skipped untouched and
	 * the pass moves on to the next one. Idempotent: rewritten rows carry the
	 * current version and are not listed again.
	 *
	 * Windows that close while the pass runs are written immediately, but their
	 * usage_window_value_drop evaluation waits for the pass to end: mid-pass,
	 * only the oldest siblings carry the new version, and their median can
	 * differ from the full re-priced set's.
	 *
	 * A stored per-model figure survives when this pass could not reproduce it
	 * (`keepStoredPrices`): a model that can no longer be priced, or one the
	 * hand table does not list.
	 *
	 * A breakdown stored before the long-context split exists carries no
	 * `longContext`; an unpriced model with long-context rates (today Haiku
	 * 5.5) then stays unpriced rather than being priced at the base tier.
	 * Nothing re-derives a closed window from the requests table — this pass
	 * only re-prices the stored breakdown, and `--rebuild-windows` replays
	 * snapshots from the open window forward and never re-closes a closed row —
	 * so such a model stays unpriced (issue #520).
	 */
	revalueStaleClosedWindows(): Promise<RevalueSummary> {
		const pass = this.revalueStaleClosedWindowsNow();
		this.revaluationSettled = pass.then(
			() => undefined,
			() => undefined,
		);
		return pass;
	}

	private async revalueStaleClosedWindowsNow(): Promise<RevalueSummary> {
		const summary: RevalueSummary = {
			scanned: 0,
			stamped: 0,
			valueChanged: 0,
			skipped: 0,
			valueDeltaUsd: 0,
		};
		const { windows, unreadable } =
			await this.dbOps.listClosedWindowsNotAtProjectionVersion(
				VALUE_PRICING_VERSION,
			);
		for (const { id, reason } of unreadable) {
			summary.scanned++;
			summary.skipped++;
			log.warn(`Skipping re-valuation of window ${id}: ${reason}`);
		}
		for (const window of windows) {
			summary.scanned++;
			try {
				const aggregates = window.modelBreakdown
					? aggregatesFromBreakdown(window.modelBreakdown)
					: null;
				if (!aggregates) {
					log.warn(
						`Skipping re-valuation of window ${window.id}: malformed model_breakdown`,
					);
					summary.skipped++;
					continue;
				}
				const sameVersion = window.projectionVersion === VALUE_PRICING_VERSION;
				const { valuation } = revalueWindowAggregates(
					aggregates,
					window.startedAt,
					window.modelBreakdown,
					sameVersion,
				);
				if (
					sameVersion &&
					valuation.unpricedTokens >= (window.unpricedTokens ?? 0)
				) {
					// Still unpriced and already current: not part of this pass.
					summary.scanned--;
					continue;
				}
				if (
					valuation.requestCount !== window.requestCount ||
					valuation.inputTokens !== window.inputTokens ||
					valuation.cacheReadInputTokens !== window.cacheReadInputTokens ||
					valuation.cacheCreationInputTokens !==
						window.cacheCreationInputTokens ||
					valuation.outputTokens !== window.outputTokens
				) {
					log.warn(
						`Skipping re-valuation of window ${window.id}: breakdown totals disagree with stored columns`,
					);
					summary.skipped++;
					continue;
				}
				const applied = await this.dbOps.revalueClosedUsageWindow(
					window.id,
					{
						valueUsd: valuation.valueUsd,
						modelBreakdown: valuation.modelBreakdown,
						unpricedTokens: valuation.unpricedTokens,
						projectionVersion: VALUE_PRICING_VERSION,
					},
					window,
				);
				if (!applied) {
					log.warn(
						`Skipping re-valuation of window ${window.id}: changed concurrently`,
					);
					summary.skipped++;
					continue;
				}
				summary.stamped++;
				const delta = valuation.valueUsd - (window.valueUsd ?? 0);
				if (delta !== 0) {
					summary.valueChanged++;
					summary.valueDeltaUsd += delta;
				}
			} catch (error) {
				log.warn(
					`Skipping re-valuation of window ${window.id}: ${error instanceof Error ? error.message : String(error)}`,
				);
				summary.skipped++;
			}
		}
		log.info(
			`Window value re-valuation to ${VALUE_PRICING_VERSION}: scanned ${summary.scanned}, stamped ${summary.stamped}, value changed ${summary.valueChanged}, skipped ${summary.skipped}, delta $${summary.valueDeltaUsd.toFixed(2)}`,
		);
		return summary;
	}

	/**
	 * Closes `window` and records its final valuation, computed from every
	 * plan-billed `/v1/messages` request in `[window.startedAt, upperBoundMs)`
	 * where `upperBoundMs` is `newStartedAtMs` when a successor window is
	 * being opened in the same beat (so the two windows partition time with
	 * no gap or overlap), else `closedAtMs` (a trailing close with no
	 * successor yet, e.g. from a future backfill CLI).
	 *
	 * Pricing is looked up at `window.startedAt`, NOT at close time: a
	 * window's value reflects the list price in force when it was GRANTED, so
	 * a mid-window price change never retroactively re-prices usage that
	 * already happened under the old rate. This is a deliberate design
	 * choice, not an oversight — keep it if this method is ever touched.
	 *
	 * Public rather than private so a caller holding an already-identified
	 * window can settle it directly. Note the backfill CLI deliberately does
	 * NOT use this entry point — it replays snapshots through observeSnapshot
	 * so it inherits the clustering decisions too, not just the pricing.
	 */
	async closeAndValue(
		window: UsageWindow,
		closedAtMs: number,
		newStartedAtMs?: number,
		expectedCreatedAt?: number,
	): Promise<boolean> {
		const upperBoundMs = newStartedAtMs ?? closedAtMs;
		const aggregates = await this.dbOps.aggregateTokensByModel(
			window.accountId,
			window.startedAt,
			upperBoundMs,
		);
		const valuation = valueWindowAggregates(aggregates, window.startedAt);
		const cycles = await this.readLimitCycles(window, closedAtMs);
		const closeInput = {
			closedAt: closedAtMs,
			pointsUsed: cycles?.pointsUsed ?? null,
			counterResets: cycles?.counterResets ?? null,
			valueUsd: valuation.valueUsd,
			inputTokens: valuation.inputTokens,
			cacheReadInputTokens: valuation.cacheReadInputTokens,
			cacheCreationInputTokens: valuation.cacheCreationInputTokens,
			outputTokens: valuation.outputTokens,
			requestCount: valuation.requestCount,
			modelBreakdown: valuation.modelBreakdown,
			unpricedTokens: valuation.unpricedTokens,
			projectionVersion: VALUE_PRICING_VERSION,
		};
		const closed = await this.dbOps.closeUsageWindow(
			window.id,
			closeInput,
			expectedCreatedAt,
		);
		if (closed && this.alertService) {
			// Isolation, not detachment: awaited so the guarantee ("an alert
			// failure must never break the ledger") is deterministic and
			// testable, matching observeWindow's own try/catch above rather
			// than an un-awaited promise this class can't otherwise observe.
			try {
				const closedWindow: UsageWindow = { ...window, ...closeInput };
				await this.notifyClosedWindow(closedWindow, expectedCreatedAt);
			} catch (error) {
				log.warn(
					`closed-window pricing notification failed for account ${window.accountId} window ${window.id}: ${error}`,
				);
			}
		}
		return closed;
	}

	/**
	 * Fills limit points and counter resets for closed windows that have none
	 * and whose readings are still fully retained (the startup counterpart of
	 * the close-time measurement). Silent like `revalueStaleClosedWindows`: one
	 * bad window never stops the pass and nothing goes to IncidentService. A
	 * window with no readings stays NULL. Idempotent: `recordLimitCycles`
	 * never overwrites a recorded value.
	 */
	async measureClosedWindowLimitCycles(): Promise<LimitCycleSummary> {
		const summary: LimitCycleSummary = { measured: 0, empty: 0, failed: 0 };
		const { windows, unreadable } =
			await this.dbOps.listClosedWindowsMissingLimitCycles();
		for (const { id, reason } of unreadable) {
			summary.failed++;
			log.warn(`Skipping limit-cycle measurement of window ${id}: ${reason}`);
		}
		for (const window of windows) {
			try {
				if (window.closedAt === null) continue;
				const cycles = await this.readLimitCycles(
					window,
					window.closedAt,
					true,
				);
				if (!cycles) {
					summary.empty++;
					continue;
				}
				if (await this.dbOps.recordUsageWindowLimitCycles(window.id, cycles)) {
					summary.measured++;
				}
			} catch (error) {
				summary.failed++;
				log.warn(
					`Skipping limit-cycle measurement of window ${window.id}: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}
		log.info(
			`Window limit-cycle measurement: measured ${summary.measured}, empty ${summary.empty}, failed ${summary.failed}`,
		);
		return summary;
	}

	/** Measures a window's limit cycles from its readings. Unknown (null) when
	 * the account's oldest retained snapshot is later than the window's start:
	 * retention pruned the early readings, or observation began mid-window, so
	 * a reset before the first retained reading cannot be seen. The startup
	 * pass lists windows by the same rule. With `throwOnError` false (the close
	 * path) a failure is logged and reads as unknown, so it can never block a
	 * close. */
	private async readLimitCycles(
		window: UsageWindow,
		closedAtMs: number,
		throwOnError = false,
	): Promise<{ pointsUsed: number; counterResets: number } | null> {
		try {
			const oldest = await this.dbOps.getOldestUsageSnapshotTimestamp(
				window.accountId,
				window.windowKey,
			);
			if (oldest === null || oldest > window.startedAt) return null;
			return measureLimitCycles(
				await this.dbOps.getUsageWindowReadings(
					window.accountId,
					window.windowKey,
					window.resetsAt,
					window.startedAt,
					closedAtMs,
					CLUSTER_TOLERANCE_MS,
				),
			);
		} catch (error) {
			if (throwOnError) throw error;
			log.warn(
				`Limit-cycle measurement failed for account ${window.accountId} window ${window.id}: ${error instanceof Error ? error.message : String(error)}`,
			);
			return null;
		}
	}

	/**
	 * Resolves the account's current name and hands the closed window to the
	 * incident service for unpriced-window advisory detection (#774, #1202).
	 */
	private async notifyClosedWindow(
		closedWindow: UsageWindow,
		_expectedCreatedAt?: number,
	): Promise<void> {
		if (!this.alertService) return;
		await this.revaluationSettled;
		const account = await this.dbOps.getAccount(closedWindow.accountId);
		const accountName = account?.name ?? closedWindow.accountId;
		try {
			await this.alertService.evaluateClosedWindowPricing(
				closedWindow,
				accountName,
			);
		} catch (error) {
			log.warn(
				`unpriced_window evaluation failed for account ${closedWindow.accountId} window ${closedWindow.id}: ${error}`,
			);
		}
	}
}
