import type { RoutingAttemptSummaryWindow } from "@hov-router/types";

export const queryKeys = {
	all: ["hov-router"] as const,
	accounts: () => [...queryKeys.all, "accounts"] as const,
	// Nested under accounts so every accounts invalidation refreshes it too.
	bankedResets: () => [...queryKeys.accounts(), "banked-resets"] as const,
	// Also under accounts: a re-login or usage refresh renews the token and
	// invalidates accounts, which must re-check the row's token mark.
	tokenHealthAll: () => [...queryKeys.accounts(), "token-health-all"] as const,
	accountTokenHealth: (accountName: string) =>
		[...queryKeys.accounts(), "token-health", accountName] as const,
	agents: () => [...queryKeys.all, "agents"] as const,
	health: () => [...queryKeys.all, "health"] as const,
	// Served by GET /api/stats/recent-errors.
	recentErrors: (errorsSinceHours: number) =>
		[...queryKeys.all, "stats", "recent-errors", { errorsSinceHours }] as const,
	analytics: (
		timeRange?: string,
		filters?: unknown,
		viewMode?: string,
		modelBreakdown?: boolean,
	) =>
		[
			...queryKeys.all,
			"analytics",
			{ timeRange, filters, viewMode, modelBreakdown },
		] as const,
	resetAdvisories: () => [...queryKeys.all, "reset-advisories"] as const,
	alerts: () => [...queryKeys.all, "alerts"] as const,
	alertsConfig: () => [...queryKeys.all, "alerts", "config"] as const,
	requests: (limit?: number) =>
		[...queryKeys.all, "requests", { limit }] as const,
	requestsInRange: (limit: number, fromMs: number | null, toMs: number) =>
		[...queryKeys.all, "requests", { limit, fromMs, toMs }] as const,
	logs: () => [...queryKeys.all, "logs"] as const,
	logHistory: () => [...queryKeys.all, "logs", "history"] as const,
	combos: () => [...queryKeys.all, "combos"] as const,
	families: () => [...queryKeys.all, "families"] as const,
	routeLanes: () => [...queryKeys.all, "route-lanes"] as const,
	routingEffective: (family?: string) =>
		family
			? ([...queryKeys.all, "routing", "effective", family] as const)
			: ([...queryKeys.all, "routing", "effective"] as const),
	accountRoutingOverview: () =>
		[...queryKeys.all, "routing", "accounts"] as const,
	deviceSetupJobs: () => [...queryKeys.all, "device-setup", "jobs"] as const,
	deviceSetupJobsRecent: () =>
		[...queryKeys.deviceSetupJobs(), "recent"] as const,
	deviceSetupJob: (jobId: string) =>
		[...queryKeys.deviceSetupJobs(), jobId] as const,
	apiKeys: () => [...queryKeys.all, "api-keys"] as const,
	storage: () => [...queryKeys.all, "storage"] as const,
	routingObservations: () =>
		[...queryKeys.all, "routing", "observations"] as const,
	routingAttemptSummary: (window: RoutingAttemptSummaryWindow = "24h") =>
		[...queryKeys.all, "routing-attempts", "summary", { window }] as const,
	usageHistory: (account?: string, range?: string) =>
		[...queryKeys.all, "usage-history", { account, range }] as const,
	usageWindows: (account?: string, windowKey = "seven_day", limit = 20) =>
		[...queryKeys.all, "usage-windows", { account, windowKey, limit }] as const,
	fleetUsageHistory: (range?: string) =>
		[...queryKeys.all, "usage-history", "fleet", { range }] as const,
	models: () => [...queryKeys.all, "models"] as const,
	// Deliberately kept under the 'models' key: invalidating models() also
	// invalidates the per-provider lists.
	// The account is part of the key: two accounts of the same provider can be
	// on different plans and get different lists.
	providerModels: (provider?: string | null, accountId?: string | null) =>
		[
			...queryKeys.all,
			"models",
			"provider",
			provider ?? "",
			accountId ?? "",
		] as const,
	// Single record for the default-model map per provider+family (today the
	// last word in the chain, hardcoded). No parameter: the screen reads
	// and writes everything at once.
	providerModelDefaults: () =>
		[...queryKeys.all, "config", "provider-model-defaults"] as const,
	// One key per on/off config setting, named by its endpoint path so two
	// settings can never share a cache entry.
	configFlag: (path: string) =>
		[...queryKeys.all, "config", "flag", path] as const,
} as const;
