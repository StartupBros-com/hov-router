/**
 * Codex OAuth token refresh must throw a typed OAuthRefreshTokenError when the
 * token endpoint reports `refresh_token_reused` (Codex uses rotating refresh
 * tokens; reuse of a stale one is terminal and requires re-authentication),
 * and a plain Error for other/transient refresh failures.
 */

import { describe, expect, it } from "bun:test";
import {
	MAX_OAUTH_ERROR_INPUT_LENGTH,
	OAuthRefreshTokenError,
} from "@hov-router/core";
import type { Account } from "@hov-router/types";
import { CodexProvider } from "./provider";

function mockFetchOnce(response: {
	ok: boolean;
	status: number;
	statusText: string;
	json: () => Promise<unknown>;
	bodyText?: string;
}) {
	const originalFetch = globalThis.fetch;
	const body = new ReadableStream<Uint8Array>({
		async start(controller) {
			controller.enqueue(
				new TextEncoder().encode(
					response.bodyText ?? JSON.stringify(await response.json()),
				),
			);
			controller.close();
		},
	});
	const fullResponse = { ...response, headers: new Headers(), body };
	globalThis.fetch = (async () => fullResponse) as never;
	return () => {
		globalThis.fetch = originalFetch;
	};
}

function makeAccount(overrides: Partial<Account> = {}): Account {
	return {
		id: "acc-1",
		name: "test-codex-account",
		provider: "codex",
		api_key: null,
		refresh_token: "rt-original",
		access_token: null,
		expires_at: null,
		request_count: 0,
		total_requests: 0,
		last_used: null,
		created_at: Date.now(),
		rate_limited_until: null,
		rate_limited_reason: null,
		rate_limited_at: null,
		session_start: null,
		session_request_count: 0,
		paused: false,
		rate_limit_reset: null,
		rate_limit_status: null,
		rate_limit_remaining: null,
		priority: 0,
		auto_fallback_enabled: false,
		auto_refresh_enabled: true,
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

describe("CodexProvider.refreshToken — invalid_grant detection", () => {
	it("throws OAuthRefreshTokenError for refresh_token_reused", async () => {
		const restore = mockFetchOnce({
			ok: false,
			status: 400,
			statusText: "Bad Request",
			json: async () => ({
				error: "refresh_token_reused",
				error_description: "Refresh token was already used",
			}),
		});
		try {
			const provider = new CodexProvider();
			const account = makeAccount();
			await expect(
				provider.refreshToken(account, "test-client"),
			).rejects.toBeInstanceOf(OAuthRefreshTokenError);
		} finally {
			restore();
		}
	});

	it("carries the account id on the typed error", async () => {
		const restore = mockFetchOnce({
			ok: false,
			status: 400,
			statusText: "Bad Request",
			json: async () => ({ error: "refresh_token_reused" }),
		});
		try {
			const provider = new CodexProvider();
			const account = makeAccount({ id: "acc-codex-xyz" });
			try {
				await provider.refreshToken(account, "test-client");
				throw new Error("expected refreshToken to throw");
			} catch (err) {
				expect(err).toBeInstanceOf(OAuthRefreshTokenError);
				expect((err as OAuthRefreshTokenError).accountId).toBe("acc-codex-xyz");
			}
		} finally {
			restore();
		}
	});

	it("throws a plain Error (not OAuthRefreshTokenError) for a transient/other failure", async () => {
		const restore = mockFetchOnce({
			ok: false,
			status: 500,
			statusText: "Internal Server Error",
			json: async () => ({ error: "server_error" }),
		});
		try {
			const provider = new CodexProvider();
			const account = makeAccount();
			let caught: unknown;
			try {
				await provider.refreshToken(account, "test-client");
			} catch (err) {
				caught = err;
			}
			expect(caught).toBeInstanceOf(Error);
			expect(caught).not.toBeInstanceOf(OAuthRefreshTokenError);
		} finally {
			restore();
		}
	});

	it("rejects an oversized successful token payload before accepting it", async () => {
		const bodyText = `${JSON.stringify({
			access_token: "new-access-token",
			refresh_token: "new-refresh-token",
			expires_in: 3600,
		})}${" ".repeat(MAX_OAUTH_ERROR_INPUT_LENGTH)}trailing-data`;
		const restore = mockFetchOnce({
			ok: true,
			status: 200,
			statusText: "OK",
			json: async () => ({}),
			bodyText,
		});
		try {
			const provider = new CodexProvider();
			await expect(
				provider.refreshToken(makeAccount(), "test-client"),
			).rejects.toThrow(/exceeded/);
		} finally {
			restore();
		}
	});

	it("rejects a successful response that omits the access token", async () => {
		const restore = mockFetchOnce({
			ok: true,
			status: 200,
			statusText: "OK",
			json: async () => ({ expires_in: 3600 }),
		});
		try {
			const provider = new CodexProvider();
			await expect(
				provider.refreshToken(makeAccount(), "test-client"),
			).rejects.toThrow(/did not include an access token/);
		} finally {
			restore();
		}
	});
});

describe("CodexProvider.refreshToken — subscription period end (#1274)", () => {
	const jwt = (claims: Record<string, unknown>) =>
		[
			Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url"),
			Buffer.from(JSON.stringify(claims)).toString("base64url"),
			"sig",
		].join(".");

	it("returns the id_token's chatgpt_subscription_active_until as epoch ms", async () => {
		const restore = mockFetchOnce({
			ok: true,
			status: 200,
			statusText: "OK",
			json: async () => ({
				access_token: "at-new",
				refresh_token: "rt-new",
				expires_in: 3600,
				id_token: jwt({
					"https://api.openai.com/auth": {
						chatgpt_subscription_active_until: "2026-10-13T00:04:09+00:00",
					},
				}),
			}),
		});
		try {
			const result = await new CodexProvider().refreshToken(
				makeAccount(),
				"test-client",
			);
			expect(result.accessToken).toBe("at-new");
			expect(result.refreshToken).toBe("rt-new");
			expect(result.subscriptionActiveUntil).toBe(
				Date.UTC(2026, 9, 13, 0, 4, 9),
			);
		} finally {
			restore();
		}
	});

	it("returns null when the response has no id_token", async () => {
		const restore = mockFetchOnce({
			ok: true,
			status: 200,
			statusText: "OK",
			json: async () => ({
				access_token: "at-new",
				refresh_token: "rt-new",
				expires_in: 3600,
			}),
		});
		try {
			const result = await new CodexProvider().refreshToken(
				makeAccount(),
				"test-client",
			);
			expect(result.accessToken).toBe("at-new");
			expect(result.subscriptionActiveUntil).toBeNull();
		} finally {
			restore();
		}
	});
});
