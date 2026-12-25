import { describe, expect, it } from "bun:test";
import {
	isAnthropicCreditBalanceTooLow,
	isAnthropicOrgPermissionDenied,
	ORG_PERMISSION_DENIED_REASON,
	readAnthropicVerificationHold,
} from "../provider";

/**
 * Body observed in production (25 occurrences) when an organization has
 * disabled OAuth for Claude Code. Captured from `GET /api/oauth/usage`, but
 * `/v1/messages` rejects the same account with the same status + error.type
 * and a differently worded, Claude-Code-specific message — which is exactly
 * why the predicate must key on `error.type`, not on the message. The same
 * body came back on 2026-11-16 after the organization's subscription payment
 * failed, so it does not by itself mean an admin disabled anything.
 */
const OAUTH_NOT_ALLOWED_BODY = {
	type: "error",
	error: {
		type: "permission_error",
		message:
			"OAuth authentication is currently not allowed for this organization.",
		details: {
			error_visibility: "user_facing",
			error_code: "oauth_not_allowed_for_organization",
		},
	},
	request_id: "req_011CeJWapJc7LETV42WEGiAD",
};

/** The wording Claude Code surfaces to the user on `/v1/messages`. */
const SUBSCRIPTION_DISABLED_BODY = {
	type: "error",
	error: {
		type: "permission_error",
		message:
			"Your organization has disabled Claude subscription access for Claude Code. Use an Anthropic API key instead, or ask your admin to enable access.",
	},
};

function jsonResponse(
	status: number,
	body: unknown,
	extraHeaders: Record<string, string> = {},
): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json", ...extraHeaders },
	});
}

describe("isAnthropicOrgPermissionDenied", () => {
	it("the exported reason constant is 'org_permission_denied'", () => {
		expect(ORG_PERMISSION_DENIED_REASON).toBe("org_permission_denied");
	});

	it("returns true for the observed 403 oauth_not_allowed_for_organization body", async () => {
		const response = jsonResponse(403, OAUTH_NOT_ALLOWED_BODY, {
			"x-should-retry": "false",
		});

		expect(await isAnthropicOrgPermissionDenied(response)).toBe(true);
	});

	it("returns true for the Claude-Code subscription-disabled wording (message text is not part of the match)", async () => {
		const response = jsonResponse(403, SUBSCRIPTION_DISABLED_BODY);

		expect(await isAnthropicOrgPermissionDenied(response)).toBe(true);
	});

	it("returns true for a disabled organization, which answers 400", async () => {
		const disabled = (status: number, message: string, type: string) =>
			isAnthropicOrgPermissionDenied(
				jsonResponse(status, { type: "error", error: { type, message } }),
			);
		const sentence = "This organization has been disabled.";

		expect(await disabled(400, sentence, "invalid_request_error")).toBe(true);
		expect(
			await disabled(400, `messages.0: ${sentence}`, "invalid_request_error"),
		).toBe(false);
		expect(await disabled(429, sentence, "invalid_request_error")).toBe(false);
	});

	it("does not require the x-should-retry header to be present", async () => {
		// The header was observed on the usage endpoint, but requiring it would
		// fail closed — back to today's broken pass-through — if Anthropic omits
		// it on /v1/messages. It must corroborate, never gate.
		const response = jsonResponse(403, OAUTH_NOT_ALLOWED_BODY);

		expect(await isAnthropicOrgPermissionDenied(response)).toBe(true);
	});

	it("leaves the response body readable for the caller", async () => {
		const response = jsonResponse(403, OAUTH_NOT_ALLOWED_BODY);

		expect(await isAnthropicOrgPermissionDenied(response)).toBe(true);
		expect(response.bodyUsed).toBe(false);
		const parsed = (await response.json()) as typeof OAUTH_NOT_ALLOWED_BODY;
		expect(parsed.error.type).toBe("permission_error");
	});

	describe("status is an exact gate", () => {
		for (const status of [200, 400, 401, 429, 500]) {
			it(`returns false for ${status} even with a permission_error body`, async () => {
				const response = jsonResponse(status, OAUTH_NOT_ALLOWED_BODY);

				expect(await isAnthropicOrgPermissionDenied(response)).toBe(false);
			});
		}
	});

	it("returns false for a 403 whose error.type is not permission_error", async () => {
		const response = jsonResponse(403, {
			type: "error",
			error: { type: "authentication_error", message: "invalid x-api-key" },
		});

		expect(await isAnthropicOrgPermissionDenied(response)).toBe(false);
	});

	it("returns false for a permission_error 403 carrying an unrecognized error_code", async () => {
		// A permission_error with a *different*, unproven error_code should not
		// bench the account on an unrecognized cause — falls through to the
		// pre-existing pass-through instead.
		const response = jsonResponse(403, {
			type: "error",
			error: {
				type: "permission_error",
				message: "This request requires a beta feature not enabled.",
				details: { error_code: "some_other_scoped_restriction" },
			},
		});

		expect(await isAnthropicOrgPermissionDenied(response)).toBe(false);
	});

	it("returns false for a 403 with a non-JSON content-type (e.g. a Cloudflare block page)", async () => {
		// Deliberately narrow: a non-JSON 403 can be an edge/network block that
		// would reject every account identically, and benching the pool one
		// account per attempt is the failure mode issue #301 was about. Those
		// keep the pre-existing pass-through behaviour.
		const response = new Response("<html>403 Forbidden</html>", {
			status: 403,
			headers: { "content-type": "text/html" },
		});

		expect(await isAnthropicOrgPermissionDenied(response)).toBe(false);
	});

	it("returns false for a 403 with malformed JSON (exercises the catch block)", async () => {
		const response = new Response("{not valid json", {
			status: 403,
			headers: { "content-type": "application/json" },
		});

		expect(await isAnthropicOrgPermissionDenied(response)).toBe(false);
	});

	it("returns false for a 403 with no error object at all", async () => {
		const response = jsonResponse(403, { message: "Forbidden" });

		expect(await isAnthropicOrgPermissionDenied(response)).toBe(false);
	});

	it("is case-sensitive on error.type", async () => {
		const response = jsonResponse(403, {
			type: "error",
			error: { type: "Permission_Error", message: "nope" },
		});

		expect(await isAnthropicOrgPermissionDenied(response)).toBe(false);
	});
});

describe("readAnthropicVerificationHold", () => {
	const hold = (details: unknown, status = 403) =>
		readAnthropicVerificationHold(
			Response.json(
				{ type: "error", error: { type: "permission_error", details } },
				{ status },
			),
		);
	const code = "verification_required";

	it("reads the hold and keeps only an https link to Anthropic's own sites", async () => {
		const url = "https://portal.anthropic.com/verify?org=x";
		expect(await hold({ error_code: code, remediation_url: url })).toEqual({
			url,
		});
		for (const good of [
			"https://claude.ai/verify",
			"https://claude.com/verify",
			"https://console.anthropic.com/verify",
		]) {
			expect(await hold({ error_code: code, remediation_url: good })).toEqual({
				url: good,
			});
		}
		for (const bad of [
			"javascript:alert(1)",
			"http://claude.ai/",
			"x\ny",
			42,
			"https://claude.ai.evil.example/",
			"https://evilclaude.ai/",
			"https://claude.ai@evil.example/x",
			"https://user@claude.ai/x",
			"https://:secret@claude.ai/x",
		]) {
			expect(await hold({ error_code: code, remediation_url: bad })).toEqual({
				url: null,
			});
		}
	});

	it("matches nothing else", async () => {
		expect(await hold({ error_code: "something_else" })).toBeNull();
		expect(await hold(undefined)).toBeNull();
		expect(await hold({ error_code: code }, 401)).toBeNull();
		expect(
			await readAnthropicVerificationHold(
				new Response("blocked", { status: 403 }),
			),
		).toBeNull();
	});
});

describe("isAnthropicCreditBalanceTooLow", () => {
	const matches = (
		message: string,
		type = "invalid_request_error",
		status = 400,
	) =>
		isAnthropicCreditBalanceTooLow(
			Response.json({ type: "error", error: { type, message } }, { status }),
		);
	const message =
		"Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.";

	it("matches only the 400 invalid_request_error that starts with the sentence", async () => {
		expect(await matches(message)).toBe(true);
		expect(await matches(`messages.0: "${message}"`)).toBe(false);
		expect(await matches(message, "permission_error")).toBe(false);
		expect(await matches(message, "invalid_request_error", 403)).toBe(false);
		expect(await matches("max_tokens is too low")).toBe(false);
	});
});
