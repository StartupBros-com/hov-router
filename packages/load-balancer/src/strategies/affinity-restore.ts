import { restoreFromHistory } from "@hov-router/core/history-restore";
import { Logger } from "@hov-router/logger";
import type {
	AffinityRestoreHealth,
	AffinityRestoreSession,
	LoadBalancingStrategy,
} from "@hov-router/types";
import { parseRoutingAffinityLaneSummary } from "@hov-router/types/request";

export const AFFINITY_RESTORE_BUDGET_MS = 3000;
/** Summaries parsed before the event loop gets a turn; live streams share it. */
const PARSE_CHUNK = 256;

type ParsedLane = NonNullable<
	ReturnType<typeof parseRoutingAffinityLaneSummary>
>;

function outranks(candidate: ParsedLane, current: ParsedLane): boolean {
	const processOrder =
		(candidate.processStartedAt ?? -1) - (current.processStartedAt ?? -1);
	if (processOrder !== 0) return processOrder > 0;
	const observationOrder =
		candidate.record.observedAt - current.record.observedAt;
	if (observationOrder !== 0) return observationOrder > 0;
	return (
		(candidate.record.owner?.assignedAt ?? -1) >
		(current.record.owner?.assignedAt ?? -1)
	);
}

/**
 * Best-effort startup restore of session pins, so a restart leaves open chats
 * on the accounts that hold their prompt cache. Requests wait for it no longer
 * than the budget; a pin that arrives later never replaces a live one.
 */
export async function restoreAffinityPins(options: {
	strategy: LoadBalancingStrategy;
	reader: {
		listAffinityLaneSummaries(
			fromMs: number,
			untilMs: number,
		): Promise<string[]>;
	};
	now?: () => number;
	budgetMs?: number;
}): Promise<AffinityRestoreHealth | null> {
	let session: AffinityRestoreSession | null;
	try {
		session = options.strategy.beginAffinityRestore?.() ?? null;
	} catch {
		return null;
	}
	if (!session) return null;
	const restoreSession = session;
	const processStarts = new Set<number>();
	let recordsRead = 0;
	let pinsRestored = 0;
	let pinsBeforeRouting: number | null = null;

	const { durationMs, error } = await restoreFromHistory<ParsedLane>({
		ttlMs: restoreSession.ttlMs,
		budgetMs: options.budgetMs ?? AFFINITY_RESTORE_BUDGET_MS,
		now: options.now,
		read: async (fromMs, untilMs) => {
			const summaries = await options.reader.listAffinityLaneSummaries(
				fromMs,
				untilMs,
			);
			const lanes: ParsedLane[] = [];
			for (const [index, summary] of summaries.entries()) {
				if (index > 0 && index % PARSE_CHUNK === 0)
					await new Promise<void>((resume) => setTimeout(resume, 0));
				const lane = parseRoutingAffinityLaneSummary(summary);
				if (!lane) continue;
				processStarts.add(lane.processStartedAt ?? -1);
				lanes.push(lane);
			}
			recordsRead += summaries.length;
			return lanes;
		},
		keyOf: (lane) => lane.record.digest,
		outranks,
		settledSince: ({ processStartedAt, record }) => {
			// Its own process saved nothing later before it was observed. A process
			// that took over while this one drained still outranks it, from its start.
			let since = record.observedAt;
			for (const start of processStarts)
				if (start > (processStartedAt ?? -1)) since = Math.min(since, start);
			return since;
		},
		install: (lanes) => {
			// A lane whose latest record has no owner stays unpinned.
			pinsRestored += restoreSession.install(
				lanes.flatMap(({ record }) => (record.owner ? [record] : [])),
			);
		},
		openGate: () => {
			pinsBeforeRouting ??= pinsRestored;
			restoreSession.openGate();
		},
	});

	const health = {
		state: error === null ? ("restored" as const) : ("abandoned" as const),
		recordsRead,
		pinsRestored,
		durationMs,
		abandonReason: error === null ? null : ("read_failed" as const),
	};
	try {
		restoreSession.finish(health);
		const log = new Logger("AffinityRestore");
		const details = { ...health, pinsBeforeRouting };
		if (error === null) log.info("Affinity restore completed", details);
		else
			log.warn("Affinity restore abandoned", {
				...details,
				error: String(error),
			});
	} catch {
		// Strategy/telemetry observers must not reject the startup task.
	}
	return health;
}
