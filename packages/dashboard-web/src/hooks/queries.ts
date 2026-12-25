import { getModelDisplayName } from "@hov-router/core";
import type {
	AgentUpdatePayload,
	ComboExhaustionPolicy,
	ComboFamily,
	ComboMembershipMode,
	ComboSlotCreateInput,
	ComboSlotUpdateInput,
	DeviceSetupJobStatus,
	DeviceSetupJobView,
	RoutingAttemptSummaryWindow,
} from "@hov-router/types";
import { COMMON_MODELS } from "@hov-router/types";
import {
	type QueryClient,
	replaceEqualDeep,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useCallback } from "react";
import {
	api,
	type RequestPayload,
	type RequestSummary,
	type TokenHealthResponse,
} from "../api";
import { ALERTS_LIST_LIMIT } from "../lib/alert-attention";
import { queryKeys } from "../lib/query-keys";
import type { RequestDateBounds } from "../lib/request-date-range";
import {
	fetchRouteLanes,
	isStaleRouteLanesError,
	type RouteLaneDefinition,
	type RouteLanes,
	saveRouteLanes,
} from "../lib/route-lanes-api";
import { captureRequestUpdates, getRequestsSseSeq } from "./useRequestStream";

interface RequestSnapshot {
	requests: RequestPayload[];
	detailsMap: Map<string, RequestSummary>;
}

const PENDING_SNAPSHOTS = new WeakMap<
	RequestSnapshot,
	{
		captured: ReturnType<typeof captureRequestUpdates>;
		limit: number;
		sequence: number;
		dispose: () => void;
	}
>();

// Retry overtaken snapshots at most three times. Capture remains active through
// QueryClient's cache commit, not just until the query function resolves.
async function fetchRequestSnapshot(
	queryClient: QueryClient,
	limit: number,
	signal: AbortSignal,
): Promise<RequestSnapshot> {
	const captured = captureRequestUpdates(queryClient, limit);
	let snapshot: RequestSnapshot | undefined;
	const dispose = () => {
		signal.removeEventListener("abort", dispose);
		captured.dispose();
		if (snapshot) PENDING_SNAPSHOTS.delete(snapshot);
	};
	signal.addEventListener("abort", dispose, { once: true });
	try {
		let summaries: RequestSummary[] = [];
		let sequence = getRequestsSseSeq();
		for (let attempt = 0; attempt < 3; attempt++) {
			signal.throwIfAborted();
			sequence = getRequestsSseSeq();
			summaries = await api.getRequestsSummary(limit);
			signal.throwIfAborted();
			if (sequence === getRequestsSseSeq()) break;
		}
		snapshot = {
			requests: summaries.map(summaryToPlaceholder),
			detailsMap: new Map(summaries.map((summary) => [summary.id, summary])),
		};
		PENDING_SNAPSHOTS.set(snapshot, { captured, limit, sequence, dispose });
		return snapshot;
	} catch (error) {
		dispose();
		throw error;
	}
}

// structuralSharing is the synchronous cache-write boundary. Applying the
// overlay here also covers events arriving after queryFn resolves.
function reconcileRequestSnapshot(previous: unknown, next: unknown): unknown {
	const snapshot = next as RequestSnapshot | undefined;
	const pending = snapshot && PENDING_SNAPSHOTS.get(snapshot);
	if (!snapshot || !pending) return replaceEqualDeep(previous, next);
	try {
		const detailsMap = new Map(snapshot.detailsMap);
		const byId = new Map(
			snapshot.requests.map((request) => [request.id, request]),
		);
		const inserted = new Map<string, number>();
		for (const update of pending.captured.updates.values()) {
			const existing = byId.get(update.id);
			// Persistence happens at completion, so a request can be missing from
			// every retry. Retain such events across attempts, but trust a later
			// snapshot for rows it does contain. A start cannot undo a terminal row.
			if (existing && (update.sequence <= pending.sequence || !update.summary))
				continue;
			if (!existing) inserted.set(update.id, update.sequence);
			const request = update.request ?? existing;
			if (update.summary) {
				const completed = summaryToPlaceholder(update.summary);
				byId.set(update.id, {
					...completed,
					...request,
					response: completed.response,
					error: completed.error,
					meta: {
						...completed.meta,
						...request?.meta,
						pending: false,
						success: update.summary.success,
						rateLimited: update.summary.rateLimited,
						bodiesOmitted: true,
					},
				});
				detailsMap.set(update.id, update.summary);
			} else if (request) {
				byId.set(update.id, request);
				detailsMap.delete(update.id);
			}
		}
		const requests = [...byId.values()]
			.sort(
				(left, right) =>
					right.meta.timestamp - left.meta.timestamp ||
					(inserted.get(right.id) ?? 0) - (inserted.get(left.id) ?? 0),
			)
			.slice(0, pending.limit);
		const ids = new Set(requests.map((request) => request.id));
		for (const id of detailsMap.keys()) if (!ids.has(id)) detailsMap.delete(id);
		return replaceEqualDeep(previous, { requests, detailsMap });
	} finally {
		pending.dispose();
	}
}

export interface ManagedRoutingInvalidationOptions {
	accounts?: boolean;
	families?: boolean;
	combos?: boolean;
	effective?: boolean;
	accountOverview?: boolean;
	/**
	 * `queryKeys.providerModelDefaults()` — the Automatic/Pinned source
	 * `useCodexAccountEffectiveDefaults` reports. Not part of the routing
	 * matrix's other keys, so a mutation that can change which layer pins an
	 * account's family (e.g. saving its model mappings) must opt in
	 * explicitly or that status goes stale until something else refetches it.
	 */
	providerModelDefaults?: boolean;
	/**
	 * `queryKeys.models()`, which also covers every per-provider, per-account
	 * list. A new custom endpoint or a re-login can change which models the
	 * server lists for the account, and those lists are otherwise fresh for
	 * five minutes.
	 */
	models?: boolean;
}

export const FULL_MANAGED_ROUTING_INVALIDATION = {
	accounts: true,
	families: true,
	combos: true,
	effective: true,
	accountOverview: true,
} as const satisfies ManagedRoutingInvalidationOptions;

export const ACCOUNT_ROUTING_INVALIDATION = {
	accounts: true,
	effective: true,
	accountOverview: true,
} as const satisfies ManagedRoutingInvalidationOptions;

export const ACCOUNT_REAUTH_INVALIDATION = {
	...ACCOUNT_ROUTING_INVALIDATION,
	models: true,
} as const satisfies ManagedRoutingInvalidationOptions;

export const ROUTING_CONFIGURATION_INVALIDATION = {
	families: true,
	combos: true,
	effective: true,
	accountOverview: true,
} as const satisfies ManagedRoutingInvalidationOptions;

/**
 * Invalidate cached views affected by a managed-routing mutation.
 *
 * Calling without options is intentionally the safe, full invalidation used by
 * mutations that can change family membership or ordering. Narrower account
 * mutations opt into one of the exported scopes above.
 */
export async function invalidateManagedRouting(
	queryClient: QueryClient,
	options: ManagedRoutingInvalidationOptions = FULL_MANAGED_ROUTING_INVALIDATION,
): Promise<void> {
	const invalidations: Promise<void>[] = [];

	if (options.accounts) {
		invalidations.push(
			queryClient.invalidateQueries({ queryKey: queryKeys.accounts() }),
		);
	}
	if (options.families) {
		invalidations.push(
			queryClient.invalidateQueries({ queryKey: queryKeys.families() }),
		);
	}
	if (options.combos) {
		invalidations.push(
			queryClient.invalidateQueries({ queryKey: queryKeys.combos() }),
		);
	}
	if (options.effective) {
		invalidations.push(
			queryClient.invalidateQueries({ queryKey: queryKeys.routingEffective() }),
		);
	}
	if (options.accountOverview) {
		invalidations.push(
			queryClient.invalidateQueries({
				queryKey: queryKeys.accountRoutingOverview(),
			}),
		);
	}
	if (options.providerModelDefaults) {
		invalidations.push(
			queryClient.invalidateQueries({
				queryKey: queryKeys.providerModelDefaults(),
			}),
		);
	}
	if (options.models) {
		invalidations.push(
			queryClient.invalidateQueries({ queryKey: queryKeys.models() }),
		);
	}

	await Promise.all(invalidations);
}

/** Stable invalidator for direct account-creation and reauthentication flows. */
export const useManagedRoutingInvalidation = () => {
	const queryClient = useQueryClient();
	return useCallback(
		(
			options: ManagedRoutingInvalidationOptions = FULL_MANAGED_ROUTING_INVALIDATION,
		) => invalidateManagedRouting(queryClient, options),
		[queryClient],
	);
};

/**
 * Build a lightweight RequestPayload from a RequestSummary.
 *
 * The list view only needs metadata; full bodies (which can be ~256KB each)
 * are lazy-loaded by RequestDetailsModal and CopyButton via /api/requests/payload/:id.
 * `meta.bodiesOmitted` signals to consumers that the bodies must be hydrated.
 */
export function summaryToPlaceholder(summary: RequestSummary): RequestPayload {
	// `accountUsed` is the resolved account name when the JOIN succeeds, else
	// the raw account ID. We put it in accountName so the row renders the
	// friendly name; the ID-only fallback is rare (only after account deletion).
	const accountName = summary.accountUsed ?? undefined;
	return {
		id: summary.id,
		request: { headers: {}, body: null },
		response:
			summary.statusCode != null
				? { status: summary.statusCode, headers: {}, body: null }
				: null,
		error: summary.errorMessage ?? undefined,
		meta: {
			accountName,
			timestamp: new Date(summary.timestamp).getTime(),
			success: summary.success,
			path: summary.path,
			method: summary.method,
			agentUsed: summary.agentUsed,
			// Server derives this from statusCode === 429 so the list view can
			// render the Rate Limited badge without lazy-loading the body.
			rateLimited: summary.rateLimited,
			bodiesOmitted: true,
		},
	};
}

export const useStorageInfo = (refetchInterval?: number) => {
	return useQuery({
		queryKey: queryKeys.storage(),
		queryFn: () => api.getStorageInfo(),
		staleTime: 30_000,
		// Cadence boost while a probe is in flight: a full check on a
		// multi-GB DB takes 25–90s, and a fixed 60s poll could miss the
		// transition entirely. While `integrity_status === "running"` poll
		// every 5s so the dashboard surfaces completion within seconds of
		// the worker finishing. Idle steady-state stays at 60s.
		refetchInterval: (query) => {
			if (refetchInterval !== undefined) return refetchInterval;
			const data = query.state.data;
			if (data?.integrity_status === "running") return 5_000;
			return 60_000;
		},
		refetchIntervalInBackground: false,
	});
};

export const useTriggerIntegrityCheck = () => {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: (kind: "quick" | "full") => api.triggerIntegrityCheck(kind),
		onError: (error) => {
			// 409 (scheduler already running), network errors, etc. — surface
			// via console so a misbehaving on-demand trigger is visible in
			// devtools. The mutation's `error` field is also exposed by
			// useMutation, so the calling component (StorageIntegrityCard)
			// renders the message inline next to the buttons.
			console.error("Integrity check trigger failed:", error);
		},
		onSettled: () => {
			queryClient.invalidateQueries({ queryKey: queryKeys.storage() });
		},
	});
};

export const useAccounts = () => {
	return useQuery({
		queryKey: queryKeys.accounts(),
		queryFn: () => api.getAccounts(),
		staleTime: 20000, // Consider data fresh for 20 seconds
		refetchInterval: 60000, // Refresh every minute for usage data
		refetchIntervalInBackground: false, // Don't refresh when tab is not focused
		gcTime: 5 * 60 * 1000, // Keep in cache for 5 minutes
	});
};

export const useBankedResets = () => {
	return useQuery({
		queryKey: queryKeys.bankedResets(),
		queryFn: () => api.getBankedResets(),
		staleTime: 20000,
		refetchInterval: 60000,
		refetchIntervalInBackground: false,
		gcTime: 5 * 60 * 1000,
	});
};

export interface AccountTokenHealth {
	status: TokenHealthResponse["status"] | "unknown";
	message: string;
}

/**
 * One account's OAuth token health: the per-account endpoint first, then the
 * fleet list, else `unknown`. The server recomputes it on every read.
 */
export async function resolveAccountTokenHealth(
	accountName: string,
): Promise<AccountTokenHealth> {
	try {
		const response = await api.getAccountTokenHealth(accountName);
		if (response?.success) {
			return { status: response.data.status, message: response.data.message };
		}
	} catch (error) {
		console.error("Failed to fetch token status:", error);
	}
	try {
		const response = await api.getTokenHealth();
		const account = response?.success
			? response.data?.accounts?.find((row) => row.accountName === accountName)
			: undefined;
		if (account) return { status: account.status, message: account.message };
	} catch (error) {
		console.error("Failed to fetch global health:", error);
	}
	return { status: "unknown", message: "OAuth token status unavailable" };
}

/**
 * Keyed under `queryKeys.accounts()`, so every account mutation's
 * invalidation (re-login, Refresh usage, pause and the rest) re-checks the
 * token mark, and it polls on the accounts cadence like the row it sits on.
 */
export const getAccountTokenHealthQueryOptions = (accountName: string) => ({
	queryKey: queryKeys.accountTokenHealth(accountName),
	queryFn: () => resolveAccountTokenHealth(accountName),
	staleTime: 20000,
	refetchInterval: 60000,
	refetchIntervalInBackground: false,
});

/**
 * Fleet-wide OAuth token health keyed by account name. Fetching GET
 * /api/token-health once at the AccountsTab level avoids N+1 per-row HTTP
 * requests on every mount and 60s poll.
 */
export async function resolveAllTokenHealth(): Promise<
	Record<string, AccountTokenHealth>
> {
	try {
		const response = await api.getTokenHealth();
		if (response?.success && Array.isArray(response.data?.accounts)) {
			const byName: Record<string, AccountTokenHealth> = {};
			for (const row of response.data.accounts) {
				byName[row.accountName] = {
					status: row.status,
					message: row.message,
				};
			}
			return byName;
		}
	} catch (error) {
		console.error("Failed to fetch global health:", error);
	}
	return {};
}

export const getAllTokenHealthQueryOptions = () => ({
	queryKey: queryKeys.tokenHealthAll(),
	queryFn: resolveAllTokenHealth,
	staleTime: 20000,
	refetchInterval: 60000,
	refetchIntervalInBackground: false,
});

export const useAllTokenHealth = (enabled: boolean) =>
	useQuery({
		...getAllTokenHealthQueryOptions(),
		enabled,
	});

const ACTIVE_DEVICE_SETUP_STATUSES = new Set<DeviceSetupJobStatus>([
	"awaiting_authorization",
	"account_committed",
	"reconciling",
]);

export function deviceSetupJobsNeedPolling(
	jobs: readonly Pick<DeviceSetupJobView, "status">[],
): boolean {
	return jobs.some((job) => ACTIVE_DEVICE_SETUP_STATUSES.has(job.status));
}

export const getRecentDeviceSetupJobsQueryOptions = (
	authenticated: boolean,
) => ({
	queryKey: queryKeys.deviceSetupJobsRecent(),
	queryFn: () => api.getRecentDeviceSetupJobs(),
	enabled: authenticated,
	staleTime: 0,
	refetchInterval: (query: { state: { data?: DeviceSetupJobView[] } }) =>
		deviceSetupJobsNeedPolling(query.state.data ?? []) ? 3_000 : false,
	refetchIntervalInBackground: false,
});

export const useRecentDeviceSetupJobs = (authenticated: boolean) =>
	useQuery(getRecentDeviceSetupJobsQueryOptions(authenticated));

export const getDeviceSetupJobQueryOptions = (jobId: string | null) => ({
	queryKey: queryKeys.deviceSetupJob(jobId ?? "inactive"),
	queryFn: () => {
		if (!jobId) throw new Error("Device setup job ID is unavailable");
		return api.getDeviceSetupJob(jobId);
	},
	enabled: jobId !== null,
	staleTime: 0,
	refetchInterval: (query: { state: { data?: DeviceSetupJobView } }) =>
		query.state.data && deviceSetupJobsNeedPolling([query.state.data])
			? 3_000
			: false,
	refetchIntervalInBackground: false,
});

export const useDeviceSetupJob = (jobId: string | null) =>
	useQuery(getDeviceSetupJobQueryOptions(jobId));

export const useEffectiveRouting = (family?: ComboFamily) => {
	return useQuery({
		queryKey: queryKeys.routingEffective(family),
		queryFn: () => api.getEffectiveRouting(family),
	});
};

export const getAccountRoutingOverviewQueryOptions = () => ({
	queryKey: queryKeys.accountRoutingOverview(),
	queryFn: () => api.getAccountRoutingOverview(),
});

/** One coherent account-card snapshot; cardinality is independent of account count. */
export const useAccountRoutingOverview = () => {
	return useQuery(getAccountRoutingOverviewQueryOptions());
};

export interface UpdateFamilyPolicyVariables {
	family: ComboFamily;
	comboId?: string | null;
	enabled?: boolean;
	membershipMode?: ComboMembershipMode;
	managedModel?: string | null;
	exhaustionPolicy?: ComboExhaustionPolicy;
}

export const getUpdateFamilyPolicyMutationOptions = (
	queryClient: QueryClient,
) => ({
	mutationFn: (params: UpdateFamilyPolicyVariables) =>
		api.updateFamilyPolicy(params),
	onSuccess: () =>
		invalidateManagedRouting(queryClient, ROUTING_CONFIGURATION_INVALIDATION),
});

export const useUpdateFamilyPolicy = () => {
	const queryClient = useQueryClient();
	return useMutation(getUpdateFamilyPolicyMutationOptions(queryClient));
};

export interface PreviewFamilyRoutingVariables {
	family: ComboFamily;
	managedModel?: string;
}

/** Family conversion preview is read-only and never invalidates cached state. */
export const getPreviewFamilyRoutingMutationOptions = () => ({
	mutationFn: ({ family, managedModel }: PreviewFamilyRoutingVariables) =>
		api.previewFamilyRouting(family, managedModel),
});

export const usePreviewFamilyRouting = () =>
	useMutation(getPreviewFamilyRoutingMutationOptions());

export interface ApplyFamilyRoutingProposalVariables {
	family: ComboFamily;
	previewId: string;
	proposalId: string;
	managedModel: string;
	policyManagedModel: string;
}

export const getApplyFamilyRoutingProposalMutationOptions = (
	queryClient: QueryClient,
) => ({
	mutationFn: (params: ApplyFamilyRoutingProposalVariables) =>
		api.applyFamilyRoutingProposal(params),
	onSuccess: () =>
		invalidateManagedRouting(queryClient, ROUTING_CONFIGURATION_INVALIDATION),
});

export const useApplyFamilyRoutingProposal = () => {
	const queryClient = useQueryClient();
	return useMutation(getApplyFamilyRoutingProposalMutationOptions(queryClient));
};

export interface FamilyRoutingAccountVariables {
	family: ComboFamily;
	accountId: string;
}

export const getExcludeAccountFromFamilyMutationOptions = (
	queryClient: QueryClient,
) => ({
	mutationFn: ({ family, accountId }: FamilyRoutingAccountVariables) =>
		api.excludeAccountFromFamily(family, accountId),
	onSuccess: () =>
		invalidateManagedRouting(queryClient, ROUTING_CONFIGURATION_INVALIDATION),
});

export const useExcludeAccountFromFamily = () => {
	const queryClient = useQueryClient();
	return useMutation(getExcludeAccountFromFamilyMutationOptions(queryClient));
};

export const getRestoreAccountToFamilyMutationOptions = (
	queryClient: QueryClient,
) => ({
	mutationFn: ({ family, accountId }: FamilyRoutingAccountVariables) =>
		api.restoreAccountToFamily(family, accountId),
	onSuccess: () =>
		invalidateManagedRouting(queryClient, ROUTING_CONFIGURATION_INVALIDATION),
});

export const useRestoreAccountToFamily = () => {
	const queryClient = useQueryClient();
	return useMutation(getRestoreAccountToFamilyMutationOptions(queryClient));
};

export const useResetAdvisories = () =>
	useQuery({
		queryKey: queryKeys.resetAdvisories(),
		queryFn: () => api.getResetAdvisories(),
		retry: false,
		refetchInterval: (query) =>
			query.state.data?.status === "disabled" ? false : 30_000,
		refetchIntervalInBackground: false,
	});

export const useRoutingObservations = () => {
	return useQuery({
		queryKey: queryKeys.routingObservations(),
		queryFn: () => api.getRoutingObservations(),
		staleTime: 20_000,
		refetchInterval: 60_000,
		refetchIntervalInBackground: false,
		gcTime: 5 * 60 * 1_000,
	});
};

export const useRoutingAttemptSummary = (
	window: RoutingAttemptSummaryWindow = "24h",
) => {
	return useQuery({
		queryKey: queryKeys.routingAttemptSummary(window),
		queryFn: () => api.getRoutingAttemptSummary(window),
		staleTime: 20_000,
		refetchInterval: 60_000,
		refetchIntervalInBackground: false,
		gcTime: 5 * 60 * 1_000,
	});
};

export const useAgents = () => {
	return useQuery({
		queryKey: queryKeys.agents(),
		queryFn: () => api.getAgents(),
		staleTime: 60000, // Consider data fresh for 1 minute
		refetchInterval: 60000, // Increase from 30 to 60 seconds
		refetchIntervalInBackground: false, // Don't refresh when tab is not focused
		gcTime: 10 * 60 * 1000, // Keep in cache for 10 minutes
	});
};

interface ApiKeyListItem {
	id: string;
	name: string;
	prefixLast8: string;
	createdAt: string;
	lastUsed: string | null;
	usageCount: number;
	isActive: boolean;
}

interface ApiKeysListResponse {
	success: boolean;
	data: ApiKeyListItem[];
	count: number;
}

export const useApiKeys = () => {
	return useQuery({
		queryKey: queryKeys.apiKeys(),
		queryFn: async () => {
			const res = await api.get<ApiKeysListResponse>("/api/api-keys");
			return res.data ?? [];
		},
		staleTime: 60000,
		gcTime: 5 * 60 * 1000,
	});
};

/** The router's /health verdict; `null` when the check gave none. */
export const useHealth = () => {
	return useQuery({
		queryKey: queryKeys.health(),
		queryFn: () => api.getHealth(),
		staleTime: 15000,
		refetchInterval: 30000,
		refetchIntervalInBackground: false,
		gcTime: 5 * 60 * 1000,
	});
};

export const useRecentErrors = (errorsSinceHours: number) => {
	return useQuery({
		queryKey: queryKeys.recentErrors(errorsSinceHours),
		queryFn: () => api.getRecentErrors(errorsSinceHours),
		staleTime: 15000,
		refetchInterval: 30000,
		refetchIntervalInBackground: false,
		gcTime: 5 * 60 * 1000,
	});
};

export const useAnalytics = (
	timeRange: string,
	filters: {
		accounts?: string[];
		models?: string[];
		apiKeys?: string[];
		status?: "all" | "success" | "error";
	},
	viewMode: "normal" | "cumulative",
	modelBreakdown?: boolean,
) => {
	const logger = {
		debug: (message: string, ...args: unknown[]) => {
			console.debug(`[Analytics Query] ${message}`, ...args);
		},
		error: (message: string, ...args: unknown[]) => {
			console.error(`[Analytics Query] ${message}`, ...args);
		},
	};

	return useQuery({
		queryKey: queryKeys.analytics(timeRange, filters, viewMode, modelBreakdown),
		queryFn: async () => {
			logger.debug(`Starting analytics query`, {
				timeRange,
				filters,
				viewMode,
				modelBreakdown,
				timestamp: new Date().toISOString(),
			});

			try {
				const result = await api.getAnalytics(
					timeRange,
					filters,
					viewMode,
					modelBreakdown,
				);
				logger.debug(`Analytics query completed successfully`, {
					timeRange,
					filters,
					viewMode,
					modelBreakdown,
					resultType: Array.isArray(result) ? "array" : "object",
					timestamp: new Date().toISOString(),
				});
				return result;
			} catch (error) {
				logger.error(`Analytics query failed`, {
					timeRange,
					filters,
					viewMode,
					modelBreakdown,
					error: error instanceof Error ? error.message : String(error),
					errorStack: error instanceof Error ? error.stack : undefined,
					timestamp: new Date().toISOString(),
				});
				throw error;
			}
		},
		staleTime: 45000,
		refetchInterval: 60000,
		refetchIntervalInBackground: false,
		gcTime: 15 * 60 * 1000,
		enabled: !!timeRange,
		retry: (failureCount, error) => {
			logger.debug(`Analytics query retry attempt ${failureCount + 1}`, {
				error: error instanceof Error ? error.message : String(error),
				willRetry: failureCount < 3,
				timestamp: new Date().toISOString(),
			});
			return failureCount < 3;
		},
	});
};

export const useUsageHistory = (account: string, range: string) => {
	return useQuery({
		queryKey: queryKeys.usageHistory(account, range),
		queryFn: () => api.getUsageHistory(account, range),
		staleTime: 45000,
		refetchInterval: 60000,
		refetchIntervalInBackground: false,
		gcTime: 15 * 60 * 1000,
		enabled: !!account,
	});
};

/** Closed and active value records for one account or the entire fleet. */
export const useUsageWindows = (
	account?: string,
	windowKey = "seven_day",
	limit = 20,
) => {
	return useQuery({
		queryKey: queryKeys.usageWindows(account, windowKey, limit),
		queryFn: () => api.getUsageWindows(account, windowKey, limit),
		staleTime: 45000,
		refetchInterval: 60000,
		refetchIntervalInBackground: false,
		gcTime: 15 * 60 * 1000,
	});
};

/** Fleet-wide (all accounts) usage history, backing the "All accounts" chart. */
export const useFleetUsageHistory = (range: string, enabled = true) => {
	return useQuery({
		queryKey: queryKeys.fleetUsageHistory(range),
		queryFn: () => api.getFleetUsageHistory(range),
		staleTime: 45000,
		refetchInterval: 60000,
		refetchIntervalInBackground: false,
		gcTime: 15 * 60 * 1000,
		enabled,
	});
};

export const useRequests = (limit: number, _refetchInterval?: number) => {
	return useQuery({
		queryKey: queryKeys.requests(limit),
		// Full bodies remain lazy-loaded per row via /api/requests/payload/:id.
		queryFn: ({ client, signal }) =>
			fetchRequestSnapshot(client, limit, signal),
		structuralSharing: reconcileRequestSnapshot,
		staleTime: Infinity, // Consider data fresh until manually refetched
		gcTime: 10 * 60 * 1000, // Keep in cache for 10 minutes
		refetchInterval: false, // Override global polling; SSE/reconnect owns updates.
	});
};

/**
 * The newest requests inside a date range that ends before now, which the live
 * newest-`limit` list may not reach. Idle without an upper bound: a range open
 * to the present is a slice of the live list.
 */
export const useRequestsInRange = (
	limit: number,
	{ fromMs, toMs }: RequestDateBounds,
) => {
	return useQuery({
		queryKey: queryKeys.requestsInRange(limit, fromMs, toMs ?? 0),
		queryFn: async (): Promise<RequestSnapshot> => {
			const summaries = await api.getRequestsSummary(limit, { fromMs, toMs });
			return {
				requests: summaries.map(summaryToPlaceholder),
				detailsMap: new Map(summaries.map((s) => [s.id, s])),
			};
		},
		enabled: toMs !== null,
		refetchInterval: false,
	});
};

export const useLogHistory = () => {
	return useQuery({
		queryKey: queryKeys.logHistory(),
		queryFn: () => api.getLogHistory(),
		refetchInterval: false,
		refetchOnWindowFocus: false,
	});
};

// Mutations
export const useRemoveAccount = () => {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: ({
			id,
			name,
			confirmInput,
		}: {
			id: string;
			name: string;
			confirmInput: string;
		}) => api.removeAccount(id, name, confirmInput),
		onSuccess: () => invalidateManagedRouting(queryClient),
	});
};

export const useRenameAccount = () => {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: ({
			accountId,
			newName,
		}: {
			accountId: string;
			newName: string;
		}) => api.renameAccount(accountId, newName),
		onSuccess: () =>
			invalidateManagedRouting(queryClient, ACCOUNT_ROUTING_INVALIDATION),
	});
};

export const getPauseAccountMutationOptions = (queryClient: QueryClient) => ({
	mutationFn: (accountId: string) => api.pauseAccount(accountId),
	onSuccess: () =>
		invalidateManagedRouting(queryClient, ACCOUNT_ROUTING_INVALIDATION),
});

export const usePauseAccount = () => {
	const queryClient = useQueryClient();
	return useMutation(getPauseAccountMutationOptions(queryClient));
};

export const getResumeAccountMutationOptions = (queryClient: QueryClient) => ({
	mutationFn: (accountId: string) => api.resumeAccount(accountId),
	onSuccess: () =>
		invalidateManagedRouting(queryClient, ACCOUNT_ROUTING_INVALIDATION),
});

export const useResumeAccount = () => {
	const queryClient = useQueryClient();
	return useMutation(getResumeAccountMutationOptions(queryClient));
};

export const getForceResetRateLimitMutationOptions = (
	queryClient: QueryClient,
) => ({
	mutationFn: (accountId: string) => api.forceResetRateLimit(accountId),
	onSuccess: () =>
		invalidateManagedRouting(queryClient, ACCOUNT_ROUTING_INVALIDATION),
});

export const useForceResetRateLimit = () => {
	const queryClient = useQueryClient();
	return useMutation(getForceResetRateLimitMutationOptions(queryClient));
};

export const getRefreshUsageMutationOptions = (queryClient: QueryClient) => ({
	mutationFn: (accountId: string) => api.refreshUsage(accountId),
	onSuccess: () =>
		invalidateManagedRouting(queryClient, ACCOUNT_ROUTING_INVALIDATION),
});

export const useRefreshUsage = () => {
	const queryClient = useQueryClient();
	return useMutation(getRefreshUsageMutationOptions(queryClient));
};

/**
 * One banked-reset redemption. The answer never throws (lib/redeem-reset),
 * so every attempt refreshes the account card and the fleet summary, whose
 * counts the router rereads after OpenAI answers. Never retried: only the
 * operator's click sends.
 */
export const getRedeemResetMutationOptions = (queryClient: QueryClient) => ({
	mutationFn: ({
		accountId,
		requestId,
	}: {
		accountId: string;
		requestId: string;
	}) => api.redeemReset(accountId, requestId),
	retry: false as const,
	// Not awaited: mutateAsync would otherwise hold OpenAI's answer back until
	// the account list had refetched, while the dialog cannot be closed.
	// invalidateQueries does not reject on a failed refetch.
	onSuccess: () => {
		void invalidateManagedRouting(queryClient, ACCOUNT_ROUTING_INVALIDATION);
		void queryClient.invalidateQueries({ queryKey: queryKeys.bankedResets() });
	},
});

export const useRedeemReset = () => {
	const queryClient = useQueryClient();
	return useMutation(getRedeemResetMutationOptions(queryClient));
};

export const getUpdateAccountPriorityMutationOptions = (
	queryClient: QueryClient,
) => ({
	mutationFn: ({
		accountId,
		priority,
	}: {
		accountId: string;
		priority: number;
	}) => api.updateAccountPriority(accountId, priority),
	onSuccess: () => invalidateManagedRouting(queryClient),
});

export const useUpdateAccountPriority = () => {
	const queryClient = useQueryClient();
	return useMutation(getUpdateAccountPriorityMutationOptions(queryClient));
};

export const getUpdateAccountBillingTypeMutationOptions = (
	queryClient: QueryClient,
) => ({
	mutationFn: ({
		accountId,
		billingType,
	}: {
		accountId: string;
		billingType: "plan" | "api" | "auto";
	}) => api.updateAccountBillingType(accountId, billingType),
	onSuccess: () => invalidateManagedRouting(queryClient),
});

export const useUpdateAccountBillingType = () => {
	const queryClient = useQueryClient();
	return useMutation(getUpdateAccountBillingTypeMutationOptions(queryClient));
};

export const getUpdateAccountCustomEndpointMutationOptions = (
	queryClient: QueryClient,
) => ({
	mutationFn: ({
		accountId,
		customEndpoint,
	}: {
		accountId: string;
		customEndpoint: string | null;
	}) => api.updateAccountCustomEndpoint(accountId, customEndpoint),
	// The endpoint decides which models the server lists for the account.
	onSuccess: () =>
		invalidateManagedRouting(queryClient, {
			...FULL_MANAGED_ROUTING_INVALIDATION,
			providerModelDefaults: true,
			models: true,
		}),
});

export const useUpdateAccountCustomEndpoint = () => {
	const queryClient = useQueryClient();
	return useMutation(
		getUpdateAccountCustomEndpointMutationOptions(queryClient),
	);
};

export const getUpdateAccountModelMappingsMutationOptions = (
	queryClient: QueryClient,
) => ({
	mutationFn: ({
		accountId,
		modelMappings,
	}: {
		accountId: string;
		modelMappings: Record<string, string | string[]>;
	}) => api.updateAccountModelMappings(accountId, modelMappings),
	// Saving an account's model mappings can change which layer pins its
	// family (account mapping vs. catalog vs. provider default), so the
	// Automatic/Pinned status AccountModelMappingsDialog reads via
	// `useCodexAccountEffectiveDefaults` (queryKeys.providerModelDefaults())
	// must refresh too, not just the account record itself.
	onSuccess: () =>
		invalidateManagedRouting(queryClient, {
			...FULL_MANAGED_ROUTING_INVALIDATION,
			providerModelDefaults: true,
		}),
});

export const useUpdateAccountModelMappings = () => {
	const queryClient = useQueryClient();
	return useMutation(getUpdateAccountModelMappingsMutationOptions(queryClient));
};

/**
 * Sentinel select value for "remove the explicit preference" — routed to
 * DELETE /api/agents/:id/preference instead of the POST update (which
 * requires a concrete model). Deliberately not a valid model id.
 */
export const AGENT_DEFAULT_MODEL_SENTINEL = "__agent_default__";

export const useUpdateAgentPreference = () => {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: ({ agentId, model }: { agentId: string; model: string }) =>
			model === AGENT_DEFAULT_MODEL_SENTINEL
				? api.clearAgentPreference(agentId)
				: api.updateAgentPreference(agentId, model),
		onSuccess: () => {
			queryClient.invalidateQueries({ queryKey: queryKeys.agents() });
		},
	});
};

export const useBulkUpdateAgentPreferences = () => {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: (model: string) => api.setBulkAgentPreferences(model),
		onSuccess: () => {
			queryClient.invalidateQueries({ queryKey: queryKeys.agents() });
		},
	});
};

export const useModels = () => {
	return useQuery({
		queryKey: queryKeys.models(),
		queryFn: () => api.getModels(),
		staleTime: 2 * 60 * 1000, // Consider data fresh for 2 minutes
		refetchInterval: 5 * 60 * 1000, // Poll every 5 minutes
		refetchIntervalInBackground: false,
		gcTime: 30 * 60 * 1000, // Keep in cache for 30 minutes
	});
};

/**
 * Model select options, sourced from the live Anthropic model catalog when
 * available. Falls back to the bundled static list while the catalog is
 * loading or if it comes back empty for any reason.
 */
export const useModelOptions = (): { id: string; displayName: string }[] => {
	const { data: modelCatalog } = useModels();

	return modelCatalog && modelCatalog.models.length > 0
		? modelCatalog.models.map((m) => ({
				id: m.id,
				displayName: m.displayName,
			}))
		: COMMON_MODELS.map((id) => ({
				id,
				displayName: getModelDisplayName(id),
			}));
};

export const useRefreshModels = () => {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: () => api.refreshModels(),
		onSuccess: () => {
			queryClient.invalidateQueries({ queryKey: queryKeys.models() });
		},
	});
};

export const useUpdateAgent = () => {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: ({
			id,
			payload,
		}: {
			id: string;
			payload: AgentUpdatePayload;
		}) => api.updateAgent(id, payload),
		onSuccess: () => {
			queryClient.invalidateQueries({ queryKey: queryKeys.agents() });
		},
	});
};

// Note: Clear logs functionality appears to be removed from the API

// Retention settings
export const useRetention = () => {
	return useQuery({
		queryKey: ["retention"],
		queryFn: () => api.getRetention(),
	});
};

export const useSetRetention = () => {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: (partial: {
			payloadDays?: number;
			requestDays?: number;
			storePayloads?: boolean;
		}) => api.setRetention(partial),
		onSuccess: () => {
			queryClient.invalidateQueries({ queryKey: ["retention"] });
		},
	});
};

export const useKeepaliveTtl = () => {
	return useQuery({
		queryKey: ["keepalive"],
		queryFn: () => api.getCacheKeepaliveTtl(),
	});
};

export const useSetKeepaliveTtl = () => {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: (body: { ttlMinutes: number }) =>
			api.setCacheKeepaliveTtl(body),
		onSuccess: () => {
			queryClient.invalidateQueries({ queryKey: ["keepalive"] });
		},
	});
};

export const useSystemCacheTtl = () => {
	return useQuery({
		queryKey: ["system-cache-ttl"],
		queryFn: () => api.getSystemCacheTtl(),
	});
};

export const useSetSystemCacheTtl = () => {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: (enabled: boolean) => api.setSystemCacheTtl(enabled),
		onSuccess: () => {
			queryClient.invalidateQueries({ queryKey: ["system-cache-ttl"] });
		},
	});
};

export const useUsageThrottling = () => {
	return useQuery({
		queryKey: ["usage-throttling"],
		queryFn: () => api.getUsageThrottling(),
	});
};

export const useSetUsageThrottling = () => {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: (settings: {
			fiveHourEnabled: boolean;
			weeklyEnabled: boolean;
		}) => api.setUsageThrottling(settings),
		onSuccess: () => {
			queryClient.invalidateQueries({ queryKey: ["usage-throttling"] });
			queryClient.invalidateQueries({ queryKey: queryKeys.accounts() });
		},
	});
};

export const useStrategy = () => {
	return useQuery({
		queryKey: ["strategy"],
		queryFn: () => api.getStrategy(),
	});
};

export const useSetStrategy = () => {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: (strategy: string) => api.setStrategy(strategy),
		onSuccess: () => {
			queryClient.invalidateQueries({ queryKey: ["strategy"] });
			queryClient.invalidateQueries({ queryKey: queryKeys.accounts() });
		},
	});
};

export const useModelCapacityRouting = () => {
	return useQuery({
		queryKey: ["model-capacity-routing"],
		queryFn: () => api.getModelCapacityRouting(),
	});
};

export const useSetModelCapacityRouting = () => {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: (mode: "off" | "exhausted") =>
			api.setModelCapacityRouting(mode),
		onSuccess: () => {
			queryClient.invalidateQueries({ queryKey: ["model-capacity-routing"] });
			queryClient.invalidateQueries({ queryKey: queryKeys.accounts() });
		},
	});
};

export const useCleanupNow = () => {
	return useMutation({
		mutationFn: () => api.cleanupNow(),
	});
};

export const useCombos = () => {
	return useQuery({
		queryKey: queryKeys.combos(),
		queryFn: () => api.getCombos(),
	});
};

export const useRouteLanes = () => {
	return useQuery({
		queryKey: queryKeys.routeLanes(),
		queryFn: () => fetchRouteLanes(),
	});
};

/**
 * Cache the set a save returned. A lane read started before the save (the
 * page polls) can answer after it with the older revision, which would bring
 * deleted lanes back and make the next dialog open at a stale revision, so
 * those reads are cancelled first.
 */
export async function applySavedRouteLanes(
	queryClient: QueryClient,
	data: RouteLanes,
): Promise<void> {
	await queryClient.cancelQueries({ queryKey: queryKeys.routeLanes() });
	queryClient.setQueryData(queryKeys.routeLanes(), data);
}

/**
 * Replace the whole lane set at the revision it was read at. On success the
 * returned set becomes the cache; on a stale revision the cache is refetched
 * so the next edit starts from the lanes as they are now.
 */
export const useSaveRouteLanes = () => {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: (input: {
			revision: number;
			profiles: readonly RouteLaneDefinition[];
		}) => saveRouteLanes(input),
		onSuccess: (data) => applySavedRouteLanes(queryClient, data),
		onError: (error) => {
			if (isStaleRouteLanesError(error)) {
				void queryClient.invalidateQueries({
					queryKey: queryKeys.routeLanes(),
				});
			}
		},
	});
};

export const useFamilies = () => {
	return useQuery({
		queryKey: queryKeys.families(),
		queryFn: () => api.getFamilies(),
	});
};

export const useCreateCombo = () => {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: (params: {
			name: string;
			description?: string;
			enabled?: boolean;
		}) => api.createCombo(params),
		onSuccess: () => invalidateManagedRouting(queryClient, { combos: true }),
	});
};

export const useDeleteCombo = () => {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: (id: string) => api.deleteCombo(id),
		onSuccess: () =>
			invalidateManagedRouting(queryClient, ROUTING_CONFIGURATION_INVALIDATION),
	});
};

export const getUpdateComboMutationOptions = (queryClient: QueryClient) => ({
	mutationFn: (params: {
		id: string;
		name?: string;
		description?: string;
		enabled?: boolean;
	}) => api.updateCombo(params.id, params),
	onSuccess: async (_data: unknown, { id }: { id: string }) => {
		await Promise.all([
			invalidateManagedRouting(queryClient, ROUTING_CONFIGURATION_INVALIDATION),
			queryClient.invalidateQueries({ queryKey: ["combo", id] }),
		]);
	},
});

export const useUpdateCombo = () => {
	const queryClient = useQueryClient();
	return useMutation(getUpdateComboMutationOptions(queryClient));
};

export const useGetCombo = (id: string | null) => {
	return useQuery({
		queryKey: ["combo", id],
		// biome-ignore lint/style/noNonNullAssertion: queryFn only runs when `enabled: !!id` is true, so id is guaranteed non-null here — TS can't see the enabled/queryFn connection.
		queryFn: () => api.getCombo(id!),
		enabled: !!id,
	});
};

export const useAddComboSlot = () => {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: ({
			comboId,
			params,
		}: {
			comboId: string;
			params: ComboSlotCreateInput;
		}) => api.addComboSlot(comboId, params),
		onSuccess: async (_data, { comboId }) => {
			await Promise.all([
				invalidateManagedRouting(
					queryClient,
					ROUTING_CONFIGURATION_INVALIDATION,
				),
				queryClient.invalidateQueries({ queryKey: ["combo", comboId] }),
			]);
		},
	});
};

export const useUpdateComboSlot = () => {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: ({
			comboId,
			slotId,
			params,
		}: {
			comboId: string;
			slotId: string;
			params: ComboSlotUpdateInput;
		}) => api.updateComboSlot(comboId, slotId, params),
		onSuccess: async (_data, { comboId }) => {
			await Promise.all([
				invalidateManagedRouting(
					queryClient,
					ROUTING_CONFIGURATION_INVALIDATION,
				),
				queryClient.invalidateQueries({ queryKey: ["combo", comboId] }),
			]);
		},
	});
};

export const useRemoveComboSlot = () => {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: ({ comboId, slotId }: { comboId: string; slotId: string }) =>
			api.removeComboSlot(comboId, slotId),
		onSuccess: async (_data, { comboId }) => {
			await Promise.all([
				invalidateManagedRouting(
					queryClient,
					ROUTING_CONFIGURATION_INVALIDATION,
				),
				queryClient.invalidateQueries({ queryKey: ["combo", comboId] }),
			]);
		},
	});
};

export const useReorderComboSlots = () => {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: ({
			comboId,
			slotIds,
		}: {
			comboId: string;
			slotIds: string[];
		}) => api.reorderComboSlots(comboId, slotIds),
		onSuccess: async (_data, { comboId }) => {
			await Promise.all([
				invalidateManagedRouting(
					queryClient,
					ROUTING_CONFIGURATION_INVALIDATION,
				),
				queryClient.invalidateQueries({ queryKey: ["combo", comboId] }),
			]);
		},
	});
};

export const useAlerts = () => {
	return useQuery({
		queryKey: queryKeys.alerts(),
		queryFn: () => api.getAlerts(ALERTS_LIST_LIMIT),
		staleTime: 15_000,
		refetchInterval: 30_000,
		refetchIntervalInBackground: false,
	});
};

export const useAlertsConfig = () => {
	return useQuery({
		queryKey: queryKeys.alertsConfig(),
		queryFn: () => api.getAlertsConfig(),
		staleTime: 30_000,
	});
};

export const useUpdateAlertsConfig = () => {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: (
			patch: Partial<import("@hov-router/types").AlertsConfigPayload>,
		) => api.updateAlertsConfig(patch),
		onSuccess: () => {
			void Promise.all([
				queryClient.invalidateQueries({ queryKey: queryKeys.alerts() }),
				queryClient.invalidateQueries({ queryKey: queryKeys.alertsConfig() }),
			]);
		},
	});
};

export const useTestAlertWebhook = () => {
	return useMutation({
		mutationFn: () => api.testAlertWebhook(),
	});
};

export const useAcknowledgeAlert = () => {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: (id: string) => api.acknowledgeAlert(id),
		onSuccess: () => {
			queryClient.invalidateQueries({ queryKey: queryKeys.alerts() });
		},
	});
};

export const useAcknowledgeAllAlerts = () => {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: () => api.acknowledgeAllAlerts(),
		onSuccess: () => {
			queryClient.invalidateQueries({ queryKey: queryKeys.alerts() });
		},
	});
};

export const useSnoozeAlert = () => {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: ({
			id,
			durationMinutes,
			until,
		}: {
			id: string;
			durationMinutes?: number;
			until?: number | null;
		}) => api.snoozeAlert(id, { durationMinutes, until }),
		onSuccess: () => {
			queryClient.invalidateQueries({ queryKey: queryKeys.alerts() });
		},
	});
};

export const useResolveAlert = () => {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: (id: string) => api.resolveAlert(id),
		onSuccess: () => {
			queryClient.invalidateQueries({ queryKey: queryKeys.alerts() });
		},
	});
};
