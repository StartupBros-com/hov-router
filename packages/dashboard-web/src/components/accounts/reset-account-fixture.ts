import type { AccountResponse, BankedResets } from "@hov-router/types";

export function resetAccount(
	now: number,
	id: string,
	name: string,
	used = 30,
	bankedResets?: BankedResets,
): AccountResponse {
	const time = (hours: number) =>
		new Date(now + hours * 3_600_000).toISOString();
	const usageData = {
		plan_type: "pro",
		five_hour: { utilization: 20, resets_at: time(1) },
		seven_day: { utilization: used, resets_at: time(7.5) },
	};
	return {
		id,
		name,
		provider: "codex",
		requestCount: 0,
		totalRequests: 0,
		lastUsed: null,
		created: time(-24),
		paused: false,
		requiresReauth: false,
		pauseReason: null,
		tokenStatus: "valid",
		tokenExpiresAt: null,
		rateLimitStatus: "allowed",
		rateLimitReset: null,
		rateLimitRemaining: null,
		rateLimitedUntil: null,
		rateLimitedReason: null,
		rateLimitedAt: null,
		sessionInfo: "",
		priority: 0,
		autoFallbackEnabled: false,
		customEndpoint: null,
		modelMappings: null,
		usageUtilization: null,
		usageWindow: null,
		usageData,
		usageRateLimitedUntil: null,
		usageThrottledUntil: null,
		usageThrottledWindows: [],
		hasRefreshToken: true,
		sessionStats: null,
		isPrimary: false,
		bankedResets,
	};
}
