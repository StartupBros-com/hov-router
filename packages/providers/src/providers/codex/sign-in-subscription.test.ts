/**
 * Both Codex sign-in flows read the paid-period end from the sign-in
 * id_token (#1274): the CLI's browser (PKCE) exchange and the dashboard's
 * device-code poll. fetch is scripted per URL and refuses anything else, so
 * these tests never reach OpenAI.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { pollCodexForToken } from "./device-oauth";
import { CodexOAuthProvider } from "./oauth";

const PERIOD_END = "2026-10-13T00:04:09+00:00";
const PERIOD_END_MS = Date.UTC(2026, 9, 13, 0, 4, 9);

function idToken(claims: Record<string, unknown>): string {
	return [
		Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url"),
		Buffer.from(JSON.stringify(claims)).toString("base64url"),
		"sig",
	].join(".");
}

const tokenBody = (withIdToken: boolean) => ({
	access_token: "at-signed-in",
	refresh_token: "rt-signed-in",
	expires_in: 3600,
	...(withIdToken
		? {
				id_token: idToken({
					"https://api.openai.com/auth": {
						chatgpt_subscription_active_until: PERIOD_END,
					},
				}),
			}
		: {}),
});

const originalFetch = globalThis.fetch;
const seen: string[] = [];

function scriptFetch(routes: Array<[string, unknown]>) {
	const queue = [...routes];
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		const url = String(input instanceof Request ? input.url : input);
		seen.push(url);
		const next = queue.shift();
		if (!next || !url.startsWith(next[0])) {
			throw new Error(`unexpected fetch in test: ${url}`);
		}
		return new Response(JSON.stringify(next[1]), {
			status: 200,
			headers: { "Content-Type": "application/json" },
		});
	}) as typeof fetch;
}

afterEach(() => {
	globalThis.fetch = originalFetch;
	seen.length = 0;
});

describe("CodexOAuthProvider.exchangeCode — paid-period end (#1274)", () => {
	const provider = new CodexOAuthProvider();
	const config = provider.getOAuthConfig();

	it("returns the id_token's chatgpt_subscription_active_until as epoch ms", async () => {
		scriptFetch([[config.tokenUrl, tokenBody(true)]]);
		const tokens = await provider.exchangeCode("code", "verifier", config);
		expect(seen).toEqual([config.tokenUrl]);
		expect(tokens.accessToken).toBe("at-signed-in");
		expect(tokens.refreshToken).toBe("rt-signed-in");
		expect(tokens.subscriptionActiveUntil).toBe(PERIOD_END_MS);
	});

	it("returns null when the exchange has no id_token", async () => {
		scriptFetch([[config.tokenUrl, tokenBody(false)]]);
		const tokens = await provider.exchangeCode("code", "verifier", config);
		expect(tokens.accessToken).toBe("at-signed-in");
		expect(tokens.subscriptionActiveUntil).toBeNull();
	});
});

describe("pollCodexForToken — paid-period end (#1274)", () => {
	const authorized = {
		authorization_code: "auth-code",
		code_challenge: "challenge",
		code_verifier: "verifier",
	};

	it("returns the id_token's period end from the code exchange", async () => {
		scriptFetch([
			["https://auth.openai.com/api/accounts/deviceauth/token", authorized],
			["https://auth.openai.com/oauth/token", tokenBody(true)],
		]);
		const tokens = await pollCodexForToken("device-auth", "USER-CODE", 0, 1);
		expect(seen).toHaveLength(2);
		expect(tokens.access_token).toBe("at-signed-in");
		expect(tokens.subscription_active_until).toBe(PERIOD_END_MS);
	});

	it("returns null when the code exchange has no id_token", async () => {
		scriptFetch([
			["https://auth.openai.com/api/accounts/deviceauth/token", authorized],
			["https://auth.openai.com/oauth/token", tokenBody(false)],
		]);
		const tokens = await pollCodexForToken("device-auth", "USER-CODE", 0, 1);
		expect(tokens.access_token).toBe("at-signed-in");
		expect(tokens.subscription_active_until).toBeNull();
	});
});
