/**
 * count_tokens spends no inference capacity when the provider answers it with
 * a local estimate (capability "local-advisory", Codex). A spent window must
 * therefore not refuse it on any selection path, while the same account still
 * refuses generation. A native count_tokens goes upstream, where a 429 benches
 * the account like any other request, so it keeps the capacity gate.
 */
import { afterEach, describe, expect, it, mock } from "bun:test";
import type { Account, RequestMeta } from "@hov-router/types";
import type { ProxyContext } from "../proxy-types";

const { usageCache } = await import("@hov-router/providers");
const { ForceRouteUnavailableError, selectAccountsForRequest } = await import(
	"../account-selector"
);

const originalFetch = globalThis.fetch;
const MODEL = "gpt-6";

function makeAccount(overrides: Partial<Account> = {}): Account {
	return {
		id: "codex-count-1",
		name: "codex",
		provider: "codex",
		api_key: null,
		refresh_token: "refresh-token",
		access_token: "access-token",
		expires_at: Date.now() + 3_600_000,
		request_count: 0,
		total_requests: 0,
		last_used: null,
		created_at: Date.now(),
		rate_limited_until: null,
		session_start: null,
		session_request_count: 0,
		paused: false,
		rate_limit_reset: null,
		rate_limit_status: null,
		rate_limit_remaining: null,
		priority: 0,
		auto_fallback_enabled: false,
		auto_refresh_enabled: false,
		auto_pause_on_overage_enabled: false,
		custom_endpoint: null,
		model_mappings: null,
		cross_region_mode: null,
		...overrides,
	};
}

function makeMeta(path: string, accountId?: string): RequestMeta {
	return {
		id: "request-1",
		method: "POST",
		path,
		timestamp: Date.now(),
		headers: new Headers(
			accountId ? { "x-hov-router-account-id": accountId } : {},
		),
	};
}

function makeCtx(accounts: Account[]): ProxyContext {
	return {
		strategy: { select: mock((a: Account[]) => a) },
		dbOps: {
			getAllAccounts: mock(async () => accounts),
			getActiveComboForFamily: mock(async () => null),
		},
		refreshInFlight: new Map(),
		asyncWriter: { enqueue: mock(() => {}) },
		config: { getCombosEnabled: () => false },
	} as unknown as ProxyContext;
}

const touched = new Set<string>();

/** A real owned poll that leaves every window spent. */
async function spendWindows(accountId: string) {
	touched.add(accountId);
	const reset_at = Math.floor(Date.now() / 1000) + 3600;
	globalThis.fetch = (async () =>
		Response.json({
			rate_limit: {
				allowed: false,
				limit_reached: true,
				primary_window: { used_percent: 100, reset_at },
				secondary_window: { used_percent: 100, reset_at },
			},
			credits: { has_credits: false, unlimited: false, balance: "0" },
		})) as typeof fetch;
	await new Promise<void>((resolve) => {
		usageCache.startPolling(
			accountId,
			"fake-token",
			"codex",
			60_000,
			undefined,
			undefined,
			undefined,
			() => resolve(),
		);
	});
}

const ANTHROPIC_MODEL = "claude-sonnet-4-5";

/** A spent session window in the Anthropic usage shape, seeded without a poll. */
function spendAnthropicSession(accountId: string) {
	touched.add(accountId);
	usageCache.set(accountId, {
		spend: { enabled: false },
		limits: [
			{
				kind: "session",
				percent: 100,
				resets_at: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString(),
				is_active: true,
			},
		],
	} as never);
}

afterEach(() => {
	for (const id of touched) {
		usageCache.stopPolling(id);
		usageCache.delete(id);
	}
	touched.clear();
	globalThis.fetch = originalFetch;
});

const ids = (accounts: readonly Account[]) => accounts.map((a) => a.id);

describe("count_tokens and spent capacity", () => {
	it("a forced route selects a spent local-advisory account for count_tokens", async () => {
		const account = makeAccount();
		await spendWindows(account.id);
		const selected = await selectAccountsForRequest(
			makeMeta("/v1/messages/count_tokens", account.id),
			makeCtx([account]),
			MODEL,
		);
		expect(ids(selected)).toEqual([account.id]);
	});

	it("control: the same forced route to the same account still refuses generation", async () => {
		const account = makeAccount();
		await spendWindows(account.id);
		const refusal = selectAccountsForRequest(
			makeMeta("/v1/messages", account.id),
			makeCtx([account]),
			MODEL,
		);
		await expect(refusal).rejects.toBeInstanceOf(ForceRouteUnavailableError);
		await expect(refusal).rejects.toMatchObject({
			accountId: account.id,
			reason: "account_capacity_exhausted",
		});
	});

	it("an unforced count_tokens ranking keeps a spent local-advisory account, generation drops it", async () => {
		const account = makeAccount();
		await spendWindows(account.id);
		const counted = await selectAccountsForRequest(
			makeMeta("/v1/messages/count_tokens"),
			makeCtx([account]),
			MODEL,
		);
		expect(ids(counted)).toEqual([account.id]);
		const generated = await selectAccountsForRequest(
			makeMeta("/v1/messages"),
			makeCtx([account]),
			MODEL,
		);
		expect(generated).toEqual([]);
	});

	it("a paused local-advisory account is still refused for count_tokens", async () => {
		const account = makeAccount({ paused: true });
		await spendWindows(account.id);
		await expect(
			selectAccountsForRequest(
				makeMeta("/v1/messages/count_tokens", account.id),
				makeCtx([account]),
				MODEL,
			),
		).rejects.toMatchObject({ reason: "paused" });
	});

	it("a spent Anthropic login keeps the capacity gate for count_tokens, since its count goes upstream", async () => {
		const account = makeAccount({
			id: "anthropic-count-1",
			name: "anthropic",
			provider: "anthropic",
		});
		spendAnthropicSession(account.id);
		const forced = selectAccountsForRequest(
			makeMeta("/v1/messages/count_tokens", account.id),
			makeCtx([account]),
			ANTHROPIC_MODEL,
		);
		await expect(forced).rejects.toBeInstanceOf(ForceRouteUnavailableError);
		await expect(forced).rejects.toMatchObject({
			accountId: account.id,
			reason: "account_capacity_exhausted",
		});
		const ranked = await selectAccountsForRequest(
			makeMeta("/v1/messages/count_tokens"),
			makeCtx([account]),
			ANTHROPIC_MODEL,
		);
		expect(ranked).toEqual([]);
	});

	it("an account whose provider does not resolve keeps the capacity gate for count_tokens", async () => {
		const account = makeAccount({
			id: "unresolved-count-1",
			name: "unresolved",
			provider: "unregistered-test-provider" as Account["provider"],
		});
		spendAnthropicSession(account.id);
		const forced = selectAccountsForRequest(
			makeMeta("/v1/messages/count_tokens", account.id),
			makeCtx([account]),
			MODEL,
		);
		await expect(forced).rejects.toBeInstanceOf(ForceRouteUnavailableError);
		await expect(forced).rejects.toMatchObject({
			accountId: account.id,
			reason: "account_capacity_exhausted",
		});
	});
});
