import { restoreFromHistory } from "@hov-router/core/history-restore";
import { Logger } from "@hov-router/logger";
import {
	apiKeyRouteCallerIdentity,
	type ModelRouteBindingRecord,
	type ModelRouteSessionRegistry,
} from "./model-route-profiles";

export const ROUTE_BINDING_RESTORE_BUDGET_MS = 3000;

interface RouteBindingHistoryRow {
	apiKeyId: string;
	sessionId: string;
	/** Null when that request was native, which leaves the session unbound. */
	routeProfileId: string | null;
	lastStartedAt: number;
}

export interface RouteBindingHistoryReader {
	listRouteBindingSessions(
		fromMs: number,
		untilMs: number,
	): Promise<readonly RouteBindingHistoryRow[]>;
}

export interface RouteBindingRestoreOutcome {
	state: "restored" | "abandoned";
	sessionsRead: number;
	bindingsRestored: number;
	durationMs: number;
	abandonReason: "read_failed" | null;
}

/**
 * Best-effort startup restore of route-profile session bindings, so a picker
 * session's subagents keep routing after the process is replaced. Requests
 * wait on the registry's gate no longer than the budget; a binding that
 * arrives later never replaces one that live traffic made or cleared.
 */
export async function restoreModelRouteBindings(options: {
	registry: ModelRouteSessionRegistry | undefined;
	reader: RouteBindingHistoryReader;
	now?: () => number;
	budgetMs?: number;
}): Promise<RouteBindingRestoreOutcome | null> {
	let session: ReturnType<ModelRouteSessionRegistry["beginBindingRestore"]>;
	try {
		session = options.registry?.beginBindingRestore() ?? null;
	} catch {
		return null;
	}
	if (!session) return null;
	const restoreSession = session;
	const sessionsRead = new Set<string>();
	const keyOf = (row: RouteBindingHistoryRow) =>
		JSON.stringify([row.apiKeyId, row.sessionId]);
	let bindingsRestored = 0;
	let bindingsBeforeRouting: number | null = null;

	const { durationMs, error } =
		await restoreFromHistory<RouteBindingHistoryRow>({
			ttlMs: restoreSession.ttlMs,
			budgetMs: options.budgetMs ?? ROUTE_BINDING_RESTORE_BUDGET_MS,
			now: options.now,
			read: async (fromMs, untilMs) => {
				const rows = await options.reader.listRouteBindingSessions(
					fromMs,
					untilMs,
				);
				for (const row of rows) sessionsRead.add(keyOf(row));
				return rows;
			},
			keyOf,
			outranks: (candidate, current) =>
				candidate.lastStartedAt > current.lastStartedAt,
			// A request is saved after it starts.
			settledSince: (row) => row.lastStartedAt,
			install: (rows) => {
				const records: ModelRouteBindingRecord[] = [];
				for (const row of rows) {
					const callerIdentity = apiKeyRouteCallerIdentity(row.apiKeyId);
					if (!callerIdentity || !row.routeProfileId) continue;
					records.push({
						callerIdentity,
						sessionId: row.sessionId,
						routeProfileId: row.routeProfileId,
						lastStartedAt: row.lastStartedAt,
					});
				}
				bindingsRestored += restoreSession.install(records);
			},
			openGate: () => {
				bindingsBeforeRouting ??= bindingsRestored;
				restoreSession.openGate();
			},
		});

	const outcome: RouteBindingRestoreOutcome = {
		state: error === null ? "restored" : "abandoned",
		sessionsRead: sessionsRead.size,
		bindingsRestored,
		durationMs,
		abandonReason: error === null ? null : "read_failed",
	};
	try {
		restoreSession.finish();
		const log = new Logger("RouteBindingRestore");
		const details = { ...outcome, bindingsBeforeRouting };
		if (error === null) log.info("Route binding restore completed", details);
		else
			log.warn("Route binding restore abandoned", {
				...details,
				error: String(error),
			});
	} catch {
		// Logging must not reject the startup task.
	}
	return outcome;
}
