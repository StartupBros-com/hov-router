import { describe, expect, it } from "bun:test";
import { COMMAND_NAME } from "@hov-router/core/product-identity";
import type { Account } from "@hov-router/types";
import {
	checkAllAccountsHealth,
	checkRefreshTokenHealth,
	formatTokenHealthReport,
	getOAuthErrorMessage,
} from "../token-health-monitor";

const DAY_MS = 24 * 60 * 60 * 1000;
const DASHBOARD =
	"open the dashboard's Accounts page and choose Re-authenticate on the account (under More actions when no button shows)";

function makeAccount(
	name: string,
	provider: string,
	tokenAgeDays: number,
	overrides: Partial<Account> = {},
): Account {
	return {
		id: `${name}-id`,
		name,
		provider,
		api_key: null,
		refresh_token: "rt",
		access_token: "at",
		expires_at: 1,
		request_count: 0,
		total_requests: 0,
		last_used: null,
		created_at: Date.now() - tokenAgeDays * DAY_MS,
		rate_limited_until: null,
		rate_limited_reason: null,
		rate_limited_at: null,
		session_start: null,
		session_request_count: 0,
		paused: false,
		requires_reauth: false,
		rate_limit_reset: null,
		rate_limit_status: null,
		rate_limit_remaining: null,
		priority: 0,
		auto_fallback_enabled: false,
		auto_refresh_enabled: false,
		auto_pause_on_overage_enabled: false,
		peak_hours_pause_enabled: false,
		custom_endpoint: null,
		model_mappings: null,
		cross_region_mode: null,
		billing_type: null,
		pause_reason: null,
		refresh_token_issued_at: null,
		consecutive_rate_limits: 0,
		...overrides,
	};
}

describe("getOAuthErrorMessage", () => {
	it("keeps the provider's error and points an aged Codex account at the dashboard", () => {
		const message = getOAuthErrorMessage(
			makeAccount("codex-old", "codex", 120),
			"Failed to refresh Codex token for account codex-old: HTTP 401",
		);

		expect(message).toBe(
			`OAuth tokens have expired for account 'codex-old'. To re-authenticate, ${DASHBOARD}. Original error: Failed to refresh Codex token for account codex-old: HTTP 401`,
		);
		expect(message).not.toContain("--reauthenticate");
	});

	it("does not repeat an instruction the provider error already carries", () => {
		const original = `Failed to refresh Codex token for account codex-old: HTTP 401. To re-authenticate, ${DASHBOARD}.`;
		const message = getOAuthErrorMessage(
			makeAccount("codex-old", "codex", 120),
			original,
		);

		expect(message).toBe(
			`OAuth tokens have expired for account 'codex-old'. Original error: ${original}`,
		);
	});

	it("offers the dashboard and the CLI for an aged Anthropic account", () => {
		const message = getOAuthErrorMessage(
			makeAccount("max-1", "anthropic", 89, {
				refresh_token_expires_at: Date.now() - DAY_MS,
			}),
			"upstream said no",
		);

		expect(message).toBe(
			`OAuth tokens have expired for account 'max-1'. To re-authenticate, ${DASHBOARD}, or run \`${COMMAND_NAME} --reauthenticate max-1\`. Original error: upstream said no`,
		);
	});

	it("names only the CLI for an Anthropic account with no refresh token", () => {
		const message = getOAuthErrorMessage(
			makeAccount("max-2", "anthropic", 1, { refresh_token: null }),
			"no token",
		);

		expect(message).toBe(
			`OAuth account 'max-2' missing refresh token. To re-authenticate, run \`${COMMAND_NAME} --reauthenticate max-2\`. Original error: no token`,
		);
	});

	it("leaves a healthy account's failure as the provider reported it", () => {
		expect(
			getOAuthErrorMessage(makeAccount("codex-new", "codex", 1), "HTTP 503"),
		).toBe("OAuth token refresh failed for account 'codex-new': HTTP 503");
	});
});

describe("formatTokenHealthReport", () => {
	it("gives each account that needs re-login its own provider's instruction", () => {
		const report = formatTokenHealthReport(
			checkAllAccountsHealth([
				makeAccount("codex-old", "codex", 120),
				makeAccount("max-1", "anthropic", 120, {
					refresh_token_expires_at: Date.now() - 90 * DAY_MS,
				}),
			]),
		);

		expect(report).toContain(`   🔄 Action required: ${DASHBOARD}`);
		expect(report).toContain(`  codex-old: ${DASHBOARD}`);
		expect(report).toContain(
			`  max-1: ${DASHBOARD}, or run \`${COMMAND_NAME} --reauthenticate max-1\``,
		);
		expect(report).not.toContain("--reauthenticate codex-old");
	});
});

describe("Claude sign-in expiry", () => {
	const signedIn = (daysAgo: number, expiresInDays: number | null) =>
		makeAccount("max-primary", "anthropic", daysAgo, {
			refresh_token_issued_at: Date.now(),
			refresh_token_expires_at:
				expiresInDays === null ? null : Date.now() + expiresInDays * DAY_MS,
		});

	it("is critical near the sign-in expiry even though the token just rotated", () => {
		const health = checkRefreshTokenHealth(signedIn(29, 1));
		expect(health.status).toBe("critical");
		expect(health.daysUntilExpiration).toBe(1);
	});

	it("warns within 7 days and reports a passed expiry", () => {
		expect(checkRefreshTokenHealth(signedIn(25, 5)).status).toBe("warning");
		expect(checkRefreshTokenHealth(signedIn(32, -2)).status).toBe("expired");
		expect(checkRefreshTokenHealth(signedIn(1, 29)).status).toBe("healthy");
	});

	it("says the expiry is unknown when none is stored", () => {
		const report = checkAllAccountsHealth([signedIn(200, null)]);
		const [health] = report.accounts;
		expect(health.status).toBe("expiry-unknown");
		expect(health.message).toContain("unknown");
		expect(health.daysUntilExpiration).toBeUndefined();
		expect(health.requiresReauth).toBe(false);
		expect(report.summary.expiryUnknown).toBe(1);
	});
});
