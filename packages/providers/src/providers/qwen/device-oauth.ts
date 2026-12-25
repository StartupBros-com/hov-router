import {
	getExactOAuthErrorCode,
	getOAuthErrorCode,
	MAX_OAUTH_ERROR_INPUT_LENGTH,
	OAuthRefreshTokenError,
	readBoundedOAuthResponseText,
} from "@hov-router/core";
import { Logger } from "@hov-router/logger";
import { generatePKCE } from "../../oauth/pkce";
import type { PKCEChallenge } from "../../types";

const log = new Logger("QwenDeviceOAuth");

// Qwen OAuth constants (verified against qwen-code repo)
const DEVICE_CODE_ENDPOINT = "https://chat.qwen.ai/api/v1/oauth2/device/code";
const TOKEN_ENDPOINT = "https://chat.qwen.ai/api/v1/oauth2/token";
const CLIENT_ID = "f0304373b74a44d2b584a3fb70ca9e56";
const SCOPE = "openid profile email model.completion";
const DEVICE_CODE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code";

export interface DeviceFlowResult {
	deviceCode: string;
	userCode: string;
	verificationUri: string;
	verificationUriComplete: string;
	expiresIn: number;
	interval: number;
	pkce: PKCEChallenge;
}

export interface QwenTokenResponse {
	access_token: string;
	refresh_token: string;
	token_type: string;
	resource_url: string;
	expires_in: number;
}

/**
 * Initiate OAuth 2.0 Device Authorization Grant flow with PKCE.
 *
 * RFC 8628: The client requests a device code, then polls the token endpoint
 * while the user authorizes on a separate device/browser.
 */
export async function initiateDeviceFlow(): Promise<DeviceFlowResult> {
	const pkce = await generatePKCE();

	const body = new URLSearchParams({
		client_id: CLIENT_ID,
		scope: SCOPE,
		code_challenge: pkce.challenge,
		code_challenge_method: "S256",
	});

	const response = await fetch(DEVICE_CODE_ENDPOINT, {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		body: body.toString(),
	});

	if (!response.ok) {
		const error = await response.text();
		throw new Error(
			`Failed to initiate device flow: ${response.status} ${error}`,
		);
	}

	const data = (await response.json()) as {
		device_code: string;
		user_code: string;
		verification_uri: string;
		verification_uri_complete: string;
		expires_in: number;
		interval: number;
	};

	return {
		deviceCode: data.device_code,
		userCode: data.user_code,
		verificationUri: data.verification_uri,
		verificationUriComplete: data.verification_uri_complete,
		expiresIn: data.expires_in,
		interval: data.interval || 5,
		pkce,
	};
}

/**
 * Poll the token endpoint until the user completes authorization.
 *
 * Handles RFC 8628 error responses:
 * - authorization_pending: user hasn't authorized yet, keep polling
 * - slow_down: increase polling interval
 * - expired_token: device code expired
 * - access_denied: user denied authorization
 */
export async function pollForToken(
	deviceCode: string,
	pkce: PKCEChallenge,
	interval: number = 5,
	maxAttempts: number = 60,
	onTick?: (attempt: number) => void,
): Promise<QwenTokenResponse> {
	let currentInterval = interval;

	for (let attempt = 1; attempt <= maxAttempts; attempt++) {
		onTick?.(attempt);

		await sleep(currentInterval * 1000);

		const body = new URLSearchParams({
			grant_type: DEVICE_CODE_GRANT_TYPE,
			client_id: CLIENT_ID,
			device_code: deviceCode,
			code_verifier: pkce.verifier,
		});

		const response = await fetch(TOKEN_ENDPOINT, {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: body.toString(),
		});

		if (response.ok) {
			const tokenData = (await response.json()) as QwenTokenResponse;
			console.log("[QwenDeviceOAuth] device code token response:", {
				expiresIn: tokenData.expires_in,
				hasRefreshToken: !!tokenData.refresh_token,
				hasResourceUrl: !!tokenData.resource_url,
				responseKeys: Object.keys(tokenData),
			});
			return tokenData;
		}

		const data = (await response.json().catch(() => ({}))) as {
			error?: string;
			error_description?: string;
		};

		switch (data.error) {
			case "authorization_pending":
				// User hasn't completed authorization yet — keep polling
				break;
			case "slow_down":
				// Server is rate-limiting our polls — increase interval
				currentInterval = Math.min(currentInterval * 1.5, 10);
				break;
			case "expired_token":
				throw new Error(
					"Device code expired. Please restart the authentication flow.",
				);
			case "access_denied":
				throw new Error(
					"Authorization was denied. Please try again with a different account.",
				);
			default:
				throw new Error(
					`Token polling failed: ${data.error || "unknown error"} — ${data.error_description || response.statusText}`,
				);
		}
	}

	throw new Error(
		"Timed out waiting for authorization. The device code may have expired. Please try again.",
	);
}

export interface RefreshQwenTokensOptions {
	accountId?: string;
	accountName?: string;
}

const DEFAULT_QWEN_EXPIRES_IN_SECONDS = 6 * 60 * 60;

/**
 * Refresh Qwen OAuth tokens using a refresh token.
 * Mirrors QwenLM/qwen-code's QwenOAuth2Client.refreshAccessToken() wire format.
 */
export async function refreshQwenTokens(
	refreshToken: string,
	options: RefreshQwenTokensOptions = {},
): Promise<{ accessToken: string; refreshToken: string; expiresIn: number }> {
	const body = new URLSearchParams({
		grant_type: "refresh_token",
		client_id: CLIENT_ID,
		refresh_token: refreshToken,
	});

	const response = await fetch(TOKEN_ENDPOINT, {
		method: "POST",
		headers: {
			"Content-Type": "application/x-www-form-urlencoded",
			Accept: "application/json",
		},
		body: body.toString(),
	});

	const accountLabel = options.accountName
		? ` for account ${options.accountName}`
		: "";

	if (!response.ok) {
		let responseText = "";
		let responseTextTruncated = false;
		let errorData: unknown;
		try {
			const bounded = await readBoundedOAuthResponseText(response);
			responseText = bounded.text;
			responseTextTruncated = bounded.truncated;
			errorData = JSON.parse(responseText) as unknown;
		} catch {
			// Keep refresh errors structured without echoing raw auth bodies.
		}
		// A response that hit the bound is not authoritative and must not
		// quarantine an account.
		const errorCode = responseTextTruncated
			? ""
			: getOAuthErrorCode(errorData) || getExactOAuthErrorCode(responseText);
		const failureMessage = `Failed to refresh Qwen token${accountLabel}: ${response.status} ${errorCode || "OAuth token endpoint rejected request"}`;
		if (errorCode && options.accountId) {
			throw new OAuthRefreshTokenError(
				options.accountId,
				failureMessage,
				errorCode,
			);
		}
		throw new Error(failureMessage);
	}

	const bounded = await readBoundedOAuthResponseText(response);
	if (bounded.truncated) {
		throw new Error(
			`Qwen token refresh response${accountLabel} exceeded ${MAX_OAUTH_ERROR_INPUT_LENGTH} bytes`,
		);
	}

	let data: {
		access_token?: string;
		refresh_token?: string;
		expires_in?: number;
		resource_url?: string;
		error?: string;
		error_description?: string;
	};
	try {
		data = JSON.parse(bounded.text) as typeof data;
	} catch {
		throw new Error(
			`Qwen token refresh response${accountLabel} was not valid JSON`,
		);
	}

	if (data && typeof data === "object" && data.error) {
		const errorCode = getOAuthErrorCode(data);
		const failureMessage = `Failed to refresh Qwen token${accountLabel}: ${errorCode || data.error}`;
		if (errorCode && options.accountId) {
			throw new OAuthRefreshTokenError(
				options.accountId,
				failureMessage,
				errorCode,
			);
		}
		throw new Error(failureMessage);
	}

	if (!data || typeof data.access_token !== "string" || !data.access_token) {
		throw new Error(
			`Qwen token refresh response${accountLabel} did not include an access token`,
		);
	}

	const expiresIn =
		typeof data.expires_in === "number" &&
		Number.isFinite(data.expires_in) &&
		data.expires_in > 0
			? data.expires_in
			: DEFAULT_QWEN_EXPIRES_IN_SECONDS;

	log.debug(`token response${accountLabel}:`, {
		expiresIn,
		hasRefreshToken: !!data.refresh_token,
		hasResourceUrl: !!data.resource_url,
		responseKeys: Object.keys(data),
	});

	return {
		accessToken: data.access_token,
		refreshToken: data.refresh_token || refreshToken,
		expiresIn,
	};
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}
