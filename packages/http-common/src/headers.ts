import {
	RECOVERY_SCOPE_HEADER,
	RECOVERY_STATUS_HEADER,
} from "@hov-router/types/routing-recovery";

/** Private hop-by-hop request correlation installed by hov-router-guard. */
export const GUARD_REQUEST_ID_HEADER = "x-hov-router-guard-request-id" as const;

/** Guard-signed, request-bound dashboard identity; never a client credential. */
export const TAILSCALE_DASHBOARD_HEADER =
	"x-hov-router-tailscale-dashboard" as const;

/**
 * The Host a browser sent to hov-router-guard, which forwards to its backend
 * under the backend's own address. Read only on a request whose guard
 * correlation envelope verifies (the guard replaces any client copy), and
 * never sent on to a provider, persisted or returned.
 */
export const GUARD_FORWARDED_HOST_HEADER =
	"x-hov-router-forwarded-host" as const;

/**
 * Reserved defense-in-depth name for the env-only guard credential.
 * Legitimate stack components never transmit the credential over HTTP.
 */
export const GUARD_CORRELATION_SECRET_HEADER =
	"x-hov-router-guard-correlation-secret" as const;

/** Private proxy-to-provider carrier for the normalized logical Claude family. */
export const CODEX_LOGICAL_MODEL_FAMILY_HEADER =
	"x-hov-router-logical-model-family" as const;

function stripTailscaleIdentityHeaders(headers: Headers): void {
	headers.delete(TAILSCALE_DASHBOARD_HEADER);
	for (const name of [...headers.keys()]) {
		if (name.startsWith("tailscale-")) headers.delete(name);
	}
}

const CLIENT_FORWARDING_HEADER_EXACT_NAMES = [
	"cookie",
	"cdn-loop",
	"forwarded",
	"x-real-ip",
	GUARD_FORWARDED_HOST_HEADER,
] as const;
const CLIENT_FORWARDING_HEADER_PREFIXES = ["cf-", "x-forwarded-"] as const;

/**
 * Strips a CLIENT's own Cookie, CDN-Loop, Forwarded, X-Real-IP, the guard's
 * x-hov-router-forwarded-host, and any header prefixed "cf-" or
 * "x-forwarded-" before a request is dispatched to
 * an upstream provider. These describe (or claim to describe) the network path the
 * request took to reach this proxy -- they are meaningless to, and none of
 * this proxy's business to relay to, the upstream API. Left unstripped they
 * leak the client's session cookies and apparent network topology straight
 * through the proxy.
 *
 * Callers that also inject their own outbound values under one of these
 * names (e.g. the Codex chatgpt.com Cloudflare-clearance cookie jar) MUST
 * call this before that injection, never after: this only removes what
 * arrived with the inbound request, so it can never clobber something the
 * proxy itself adds afterward, but calling it in the other order would
 * strip the proxy's own value too.
 *
 * This is a genuine physical-dispatch boundary function: call it at every
 * place a request headers set is about to leave the process for a real
 * network write (an HTTP fetch or a WebSocket handshake), not once per
 * provider -- a provider-specific header-preparation step upstream of that
 * boundary can be bypassed by a retry/failover path that rebuilds headers
 * from the original request.
 */
export function stripClientForwardingHeaders(headers: Headers): void {
	stripTailscaleIdentityHeaders(headers);
	for (const name of CLIENT_FORWARDING_HEADER_EXACT_NAMES) {
		headers.delete(name);
	}
	for (const key of [...headers.keys()]) {
		const lower = key.toLowerCase();
		if (
			CLIENT_FORWARDING_HEADER_PREFIXES.some((prefix) =>
				lower.startsWith(prefix),
			)
		) {
			headers.delete(key);
		}
	}
}

/**
 * Sanitizes proxy headers by removing hop-by-hop headers that should not be forwarded
 * after Bun has automatically decompressed the response body, and reserved,
 * guard-trusted headers that must never originate from an upstream provider.
 *
 * Removes: content-encoding, content-length, transfer-encoding,
 * x-hov-router-pool-status, x-hov-router-recovery-scope,
 * x-hov-router-guard-request-id, x-hov-router-forwarded-host,
 * x-hov-router-logical-model-family, x-codex-turn-state
 */
export function sanitizeProxyHeaders(original: Headers): Headers {
	const sanitized = new Headers(original);
	stripTailscaleIdentityHeaders(sanitized);

	// Remove headers that are invalidated by automatic decompression
	sanitized.delete("content-encoding");
	sanitized.delete("content-length");
	sanitized.delete("transfer-encoding");

	// x-hov-router-pool-status is a reserved header the hov-router-guard
	// trusts, at header time, to authorize retrying a 503 (R17). Only the
	// proxy's own synthesized pool-exhausted responses may set it. An
	// upstream provider response must never be allowed to carry it through
	// to the client: doing so would let a spoofed (or merely misconfigured)
	// upstream force the guard into replaying a possibly non-idempotent
	// request, or falsely deny an actual pool-exhaustion retry.
	sanitized.delete(RECOVERY_STATUS_HEADER);
	// Scope is part of the same atomic trust contract. Never preserve it without
	// the proxy's own synthesized marker and stable routing error code.
	sanitized.delete(RECOVERY_SCOPE_HEADER);

	// Defense in depth: the proxy does not intentionally put the guard's private
	// request header on responses, and an upstream must not be able to introduce
	// a same-named value that the client or guard could mistake for internal state.
	sanitized.delete(GUARD_REQUEST_ID_HEADER);
	sanitized.delete(GUARD_CORRELATION_SECRET_HEADER);
	sanitized.delete(GUARD_FORWARDED_HOST_HEADER);
	sanitized.delete(CODEX_LOGICAL_MODEL_FAMILY_HEADER);

	// The Codex CLI turn-state header must never reach clients, including raw
	// terminal errors and retained responses that bypass provider conversion.
	sanitized.delete("x-codex-turn-state");

	return sanitized;
}

// keep in sync with INTERNAL_PROBE_SECRET_HEADER, RESPONSES_ADAPTER_SECRET_HEADER,
// INTERNAL_AUTO_REFRESH_TOKEN_HEADER, and LOCAL_CONTROL_SECRET_HEADER
// (@hov-router/proxy and @hov-router/http-api already depend on http-common, so
// importing those constants here would create an import cycle).
const INTERNAL_SECRET_REQUEST_HEADERS = [
	"x-hov-router-internal-probe-secret",
	"x-hov-router-responses-adapter-secret",
	"x-hov-router-internal-auto-refresh-token",
	"x-hov-router-local-control-secret",
] as const;

const PERSISTED_REQUEST_SECRET_HEADERS = new Set<string>([
	"authorization",
	"x-api-key",
	"cookie",
	GUARD_REQUEST_ID_HEADER,
	GUARD_CORRELATION_SECRET_HEADER,
	GUARD_FORWARDED_HOST_HEADER,
	CODEX_LOGICAL_MODEL_FAMILY_HEADER,
	...INTERNAL_SECRET_REQUEST_HEADERS,
]);

/**
 * Removes hop-by-hop + compression negotiation headers and sensitive auth /
 * internal-secret headers from the ORIGINAL client request before it is
 * persisted for analytics.
 *
 * Removes: accept-encoding, content-encoding, transfer-encoding, content-length,
 * authorization, x-api-key, cookie, x-hov-router-guard-request-id,
 * x-hov-router-guard-correlation-secret, x-hov-router-forwarded-host,
 * x-hov-router-logical-model-family, x-hov-router-internal-probe-secret,
 * x-hov-router-responses-adapter-secret, x-hov-router-internal-auto-refresh-token,
 * x-hov-router-local-control-secret
 */
export function sanitizeRequestHeaders(original: Headers): Headers {
	const h = new Headers(original);
	stripTailscaleIdentityHeaders(h);
	h.delete("accept-encoding");
	h.delete("content-encoding");
	h.delete("content-length");
	h.delete("transfer-encoding");
	for (const name of PERSISTED_REQUEST_SECRET_HEADERS) {
		h.delete(name);
	}
	return h;
}

/**
 * Defensive read-time redaction for persisted request header records (e.g.
 * legacy DB rows written before a secret header was added to
 * `sanitizeRequestHeaders`). Matches header names case-insensitively and
 * returns a fresh object without mutating the input.
 */
export function redactPersistedRequestHeaders<
	T extends Record<string, unknown>,
>(original: T): Record<string, unknown> {
	const redacted: Record<string, unknown> = {};
	for (const [name, value] of Object.entries(original)) {
		const lower = name.toLowerCase();
		if (
			!PERSISTED_REQUEST_SECRET_HEADERS.has(lower) &&
			lower !== TAILSCALE_DASHBOARD_HEADER &&
			!lower.startsWith("tailscale-")
		) {
			redacted[name] = value;
		}
	}
	return redacted;
}

const RESPONSE_SECRET_HEADERS = new Set([
	"set-cookie",
	"authorization",
	"proxy-authenticate",
	"www-authenticate",
]);

/**
 * The response-side counterpart of sanitizeRequestHeaders: removes the
 * credential-bearing headers an upstream can send back before the response
 * headers are persisted for analytics. Matched case-insensitively, because the
 * input is a plain record that is not always built from a Headers object.
 *
 * Persistence only. The response forwarded to the client keeps every header,
 * and the anthropic-ratelimit-* headers that overage detection reads are not
 * on this list.
 *
 * Removes: set-cookie, authorization, proxy-authenticate, www-authenticate
 */
export function sanitizeResponseHeaders(
	original: Record<string, string>,
): Record<string, string> {
	const sanitized: Record<string, string> = {};
	for (const [name, value] of Object.entries(original)) {
		const lower = name.toLowerCase();
		if (
			!RESPONSE_SECRET_HEADERS.has(lower) &&
			lower !== TAILSCALE_DASHBOARD_HEADER &&
			!lower.startsWith("tailscale-")
		) {
			sanitized[name] = value;
		}
	}
	return sanitized;
}

/**
 * Return a new Response with hop-by-hop / compression headers stripped.
 * Body & status are preserved.
 */
export function withSanitizedProxyHeaders(res: Response): Response {
	return new Response(res.body, {
		status: res.status,
		statusText: res.statusText,
		headers: sanitizeProxyHeaders(res.headers),
	});
}
