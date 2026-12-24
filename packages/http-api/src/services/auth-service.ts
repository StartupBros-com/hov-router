import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { DatabaseOperations } from "@hov-router/database";
import { Logger } from "@hov-router/logger";
import {
	type ApiKey,
	type ApiKeyRole,
	NodeCryptoUtils,
} from "@hov-router/types/api-key";
import { classifyAuthPath } from "./auth-paths";
import { extractApiKey } from "./extract-api-key";
import type {
	DashboardIdentity,
	DashboardIdentityVerifier,
	ForwardedHostReader,
} from "./tailscale-dashboard-auth";
import { isCrossSiteBrowserRequest } from "./tailscale-dashboard-auth";

const log = new Logger("AuthService");

/**
 * Constant-time string comparison for secrets (internal-probe secret,
 * local-control secret) that mirrors the approach NodeCryptoUtils#verifyApiKey
 * uses for API key hashes: a plain `!==`/`===` on a secret leaks its length
 * and per-character match progress via timing, which `crypto.timingSafeEqual`
 * avoids. `timingSafeEqual` requires equal-length buffers, so a length
 * mismatch is treated as not-equal directly — the secrets here are
 * fixed-format (UUIDs / hex tokens), so length itself isn't the sensitive
 * bit; only the character-by-character comparison over the expected format
 * needs to be constant-time.
 */
function timingSafeStringEqual(a: string, b: string): boolean {
	const bufA = Buffer.from(a, "utf8");
	const bufB = Buffer.from(b, "utf8");
	if (bufA.length !== bufB.length) {
		return false;
	}
	return timingSafeEqual(bufA, bufB);
}

/**
 * Why a request passed authentication with no validated key.
 *
 * - `api-route`: one API route is deliberately open (health, the version
 *   check, the status-line session read, OAuth status polling, the public
 *   subscription feed, first-key bootstrap, a local-control CLI notify). The
 *   exemption covers that route and nothing else.
 * - `internal-probe`: the cache-keepalive self-loop presented the
 *   process-local secret on a proxy endpoint. This is the only exemption that
 *   may reach the upstream proxy.
 */
export type AuthExemption = "api-route" | "internal-probe";

export interface AuthenticationResult {
	isAuthenticated: boolean;
	/** Set when the request passed on an exemption instead of a key. */
	exemption?: AuthExemption;
	apiKey?: ApiKey;
	apiKeyId?: string;
	apiKeyName?: string;
	role?: ApiKeyRole;
	dashboardIdentity?: DashboardIdentity;
	error?: string;
}

/**
 * Exact shape of the status-line read route `GET /api/sessions/:id/account`:
 * five segments, `/api/sessions/<id>/account`. Kept identical to the router's
 * own match so the auth exemption never covers a path the router won't serve
 * (which would otherwise fall through to the upstream proxy).
 */
function isSessionAccountPath(path: string): boolean {
	const parts = path.split("/");
	return (
		parts.length === 5 &&
		parts[1] === "api" &&
		parts[2] === "sessions" &&
		parts[4] === "account"
	);
}

/** Header carrying the process-local secret that gates internal-probe markers.
 * Mirrors packages/proxy/src/handlers/proxy-types.ts INTERNAL_PROBE_SECRET_HEADER —
 * duplicated here (rather than imported) to avoid a http-api -> proxy package
 * dependency; the string value MUST stay in sync with that file. */
const INTERNAL_PROBE_SECRET_HEADER = "x-hov-router-internal-probe-secret";

/** Header carrying the persisted local-control secret used by the hov-router
 * CLI to notify its own locally-running server of DB-side changes (token
 * reload, force-reset-rate-limit) when API-key auth is enabled. Unlike the
 * internal-probe secret (minted fresh per server process), this secret is
 * persisted in the config file so the separate, short-lived CLI process can
 * read it too. See packages/config Config#getLocalControlSecret. */
const LOCAL_CONTROL_SECRET_HEADER = "x-hov-router-local-control-secret";

/** Paths where a valid local-control-secret is honored. Intentionally a small,
 * explicit allowlist — these are exact authenticated local routing mutations
 * and idempotent internal signals triggered by the user's own CLI against their
 * own locally-running server, not a general auth bypass. */
function isLocalControlNotifyPath(path: string, method: string): boolean {
	return (
		(method === "POST" &&
			path.startsWith("/api/accounts/") &&
			(path.endsWith("/reload") || path.endsWith("/force-reset-rate-limit"))) ||
		(method === "POST" &&
			(path === "/api/routing/family-aliases/preview" ||
				path === "/api/routing/family-aliases/apply"))
	);
}

/** How long a minted stream token remains valid if never consumed. Short
 * because the token is only ever used immediately after being minted (the
 * dashboard fetches it and opens the EventSource in the same tick). */
const STREAM_TOKEN_TTL_MS = 60_000;

/** Upper bound on remembered verified keys; the oldest is dropped first. */
const MAX_VERIFIED_KEYS = 64;

type StreamAudience = "logs" | "requests" | "alerts";

interface StreamTokenRecord {
	audience: StreamAudience;
	expiresAt: number;
	apiKeyId?: string;
}

export class AuthService {
	private crypto: NodeCryptoUtils;
	private dbOps: DatabaseOperations;
	private internalProbeSecret?: string;
	private localControlSecret?: string;
	/** In-memory, single-use tokens minted by mintStreamToken() and
	 * consumed by validateAndConsumeStreamToken(). No DB persistence —
	 * these are ephemeral (60s TTL) and only ever needed within the same
	 * server process that minted them. */
	private streamTokens = new Map<string, StreamTokenRecord>();
	/** SHA-256 of a presented key -> the stored record it already matched.
	 * Each scrypt verify costs ~20 ms of CPU and a 16 MiB work buffer, and every
	 * dashboard poll and proxied request presents the same key. A hit is still
	 * checked against the active-key list read on this request, so disabling,
	 * deleting, rotating or re-roling a key applies immediately. Only keys
	 * that verified are stored. */
	private verifiedKeys = new Map<string, { id: string; hashedKey: string }>();
	/** Per-request results; weakly held, so nothing outlives its Request. */
	private requestAuth = new WeakMap<
		Request,
		{ path: string; method: string; result: Promise<AuthenticationResult> }
	>();

	constructor(
		dbOps: DatabaseOperations,
		internalProbeSecret?: string,
		localControlSecret?: string,
		private dashboardIdentityVerifier?: DashboardIdentityVerifier,
		private forwardedHost?: ForwardedHostReader,
	) {
		this.dbOps = dbOps;
		this.crypto = new NodeCryptoUtils();
		this.internalProbeSecret = internalProbeSecret;
		this.localControlSecret = localControlSecret;
	}

	/**
	 * Mirrors isInternalProbe() in packages/proxy/src/handlers/proxy-types.ts:
	 * a request is a legitimate cache-keepalive self-loop only if
	 * the process-local secret matches AND the keepalive marker is present.
	 * The auto-refresh marker earns nothing here. Fails closed (false) if the
	 * secret is missing/unset or doesn't match.
	 */
	private isInternalProbeRequest(headers: Headers): boolean {
		if (!this.internalProbeSecret) return false;
		const provided = headers.get(INTERNAL_PROBE_SECRET_HEADER);
		if (!provided || !timingSafeStringEqual(provided, this.internalProbeSecret))
			return false;
		return headers.get("x-hov-router-keepalive") === "true";
	}

	/**
	 * True when the request carries a valid local-control-secret AND targets
	 * one of the small allowlisted CLI-notify paths. Fails closed if the
	 * secret is missing/unset or doesn't match.
	 */
	private isLocalControlRequest(
		headers: Headers,
		path: string,
		method: string,
	): boolean {
		if (!this.localControlSecret) return false;
		if (!isLocalControlNotifyPath(path, method)) return false;
		const provided = headers.get(LOCAL_CONTROL_SECRET_HEADER);
		if (!provided) return false;
		return timingSafeStringEqual(provided, this.localControlSecret);
	}

	/**
	 * Check if API authentication is enabled (has at least one active API key)
	 */
	async isAuthenticationEnabled(): Promise<boolean> {
		return (await this.dbOps.countActiveApiKeys()) > 0;
	}

	/**
	 * Validate API key from request header
	 */
	async validateApiKey(apiKey: string): Promise<AuthenticationResult> {
		if (!apiKey) {
			return {
				isAuthenticated: false,
				error: "API key required",
			};
		}

		// With zero active keys no presented API key can be valid.
		if (!(await this.isAuthenticationEnabled())) {
			return {
				isAuthenticated: false,
				error: "Invalid API key",
			};
		}

		// Get all active API keys
		const activeApiKeys = await this.dbOps.getActiveApiKeys();

		const digest = createHash("sha256").update(apiKey).digest("hex");
		const remembered = this.verifiedKeys.get(digest);
		if (remembered) {
			const keyRecord = activeApiKeys.find(
				(k) => k.id === remembered.id && k.hashedKey === remembered.hashedKey,
			);
			if (keyRecord) return this.acceptApiKey(keyRecord);
			this.verifiedKeys.delete(digest);
		}

		// Derive the last-8 suffix of the incoming key for a cheap pre-filter.
		// This matches how `prefixLast8` is stored: apiKey.slice(-8).
		const incomingLast8 = apiKey.slice(-8);

		// Check each API key
		for (const keyRecord of activeApiKeys) {
			// Short-circuit: skip expensive scrypt if the last-8 suffix doesn't match
			if (keyRecord.prefixLast8 && keyRecord.prefixLast8 !== incomingLast8) {
				continue;
			}
			const isValid = await this.crypto.verifyApiKey(
				apiKey,
				keyRecord.hashedKey,
			);
			if (isValid) {
				if (this.verifiedKeys.size >= MAX_VERIFIED_KEYS) {
					const oldest = this.verifiedKeys.keys().next().value;
					if (oldest !== undefined) this.verifiedKeys.delete(oldest);
				}
				this.verifiedKeys.set(digest, {
					id: keyRecord.id,
					hashedKey: keyRecord.hashedKey,
				});
				return this.acceptApiKey(keyRecord);
			}
		}

		return {
			isAuthenticated: false,
			error: "Invalid API key",
		};
	}

	private acceptApiKey(keyRecord: ApiKey): AuthenticationResult {
		// Best-effort usage stamp, not awaited. It must never reject
		// unhandled: an uncaught SQLITE_FULL here exited the whole router.
		void Promise.resolve()
			.then(() => this.dbOps.updateApiKeyUsage(keyRecord.id, Date.now()))
			.catch((error: unknown) => {
				log.warn(
					`Failed to record API key usage for ${keyRecord.id}: ${error instanceof Error ? error.message : String(error)}`,
				);
			});

		return {
			isAuthenticated: true,
			apiKey: keyRecord,
			apiKeyId: keyRecord.id,
			apiKeyName: keyRecord.name,
			role: keyRecord.role,
		};
	}

	/**
	 * Authorize endpoint access based on API key role
	 */
	async authorizeEndpoint(
		apiKey: Pick<ApiKey, "role"> & { dashboardIdentity?: DashboardIdentity },
		path: string,
		_method: string,
	): Promise<{ authorized: boolean; reason?: string; status?: 403 }> {
		// A heap snapshot holds every secret in the router's memory and stalls
		// it while it is taken, so a Tailscale login, which is admin for the
		// dashboard, cannot take one (#1084). Matched on the path, whatever the
		// method.
		if (apiKey.dashboardIdentity && path.startsWith("/api/debug/snapshot")) {
			return {
				authorized: false,
				status: 403,
				reason:
					"A Tailscale login cannot take a heap snapshot. Use an admin key.",
			};
		}

		// Admin keys have full access
		if (apiKey.role === "admin") {
			return { authorized: true };
		}

		// Debug endpoints are admin-only (heap snapshots contain secrets)
		if (path.startsWith("/api/debug/")) {
			return {
				authorized: false,
				reason: "Unauthorized: Debug endpoints require an admin API key",
			};
		}

		// API-only keys: Only allow /v1/* and /messages/* (proxy endpoints)
		const isProxyEndpoint =
			path.startsWith("/v1/") || path.startsWith("/messages/");

		if (!isProxyEndpoint) {
			return {
				authorized: false,
				reason: "Unauthorized: This API key does not have dashboard access",
			};
		}

		return { authorized: true };
	}

	extractApiKey(req: Request): string | null {
		return extractApiKey(req);
	}

	/** Mint only after the router's normal header/Bearer authentication and
	 * authorization. The audience restricts this ephemeral credential to one
	 * exact GET stream route; durable API keys must never enter stream URLs. */
	mintStreamToken(audience: StreamAudience, apiKeyId?: string): string {
		this.pruneExpiredStreamTokens();
		const token = randomBytes(32).toString("hex");
		this.streamTokens.set(token, {
			audience,
			expiresAt: Date.now() + STREAM_TOKEN_TTL_MS,
			apiKeyId,
		});
		return token;
	}

	// Preserve the public Logs mint interface; issuer role is re-read on use.
	mintLogsStreamToken(apiKeyId?: string, _role?: ApiKeyRole): string {
		return this.mintStreamToken("logs", apiKeyId);
	}

	private validateAndConsumeStreamToken(
		token: string,
		audience: StreamAudience,
	): StreamTokenRecord | null {
		const record = this.streamTokens.get(token);
		// Burn synchronously, before any database await (including auth-enabled
		// checks), so overlapping connections cannot share a credential.
		this.streamTokens.delete(token);
		if (!record || record.audience !== audience) return null;
		if (Date.now() >= record.expiresAt) return null;
		return record;
	}

	private pruneExpiredStreamTokens(): void {
		const now = Date.now();
		for (const [token, record] of this.streamTokens) {
			if (now >= record.expiresAt) {
				this.streamTokens.delete(token);
			}
		}
	}

	/**
	 * Extract an ephemeral stream credential, consulted only for the exact
	 * GET stream routes. Never accept a durable API key from the URL.
	 */
	private extractStreamTokenFromQuery(req: Request): string | null {
		try {
			const url = new URL(req.url);
			return url.searchParams.get("stream_token");
		} catch {
			return null;
		}
	}

	/**
	 * Check if a path is statically exempt from authentication
	 * (does not require async DB check)
	 */
	isStaticPathExempt(path: string, method?: string): boolean {
		// Publication is opt-in inside the handler. Only this exact read is
		// public; siblings and every other method retain normal authentication.
		if (path === "/api/public/subscription-value" && method === "GET") {
			return true;
		}

		// Health endpoint is always exempt, for the GET the router serves. The
		// shared classifier keeps this exact so dashboard routing cannot silently
		// claim a broader health prefix. Any other method matches no API route,
		// and exempting it sent a keyless request on to the upstream proxy (see
		// the session-account note below).
		if (
			(method === undefined || method === "GET") &&
			classifyAuthPath(path) === "health"
		) {
			return true;
		}

		// NOTE: OAuth endpoints are intentionally NOT blanket-exempt here.
		// Every /api/oauth/**/init|reauth|callback route mutates stored account
		// OAuth tokens (or overwrites them via reauth), and the dashboard's own
		// API client already attaches x-api-key to every call it makes,
		// including these. A blanket exemption let any unauthenticated caller
		// overwrite a configured account's tokens (session takeover) once auth
		// was enabled. Durable setup reads also expose account lifecycle state,
		// so init, status, list, and individual-job routes all use normal admin
		// authentication once an API key exists.

		// Version check returns only the latest npm-published version. The
		// dashboard's sidebar tile fires this on load with no API key in
		// headers, so it must be reachable whether or not auth is enabled. GET
		// only, for the same reason as /health above.
		if (
			(method === undefined || method === "GET") &&
			path === "/api/version/check"
		) {
			return true;
		}

		// Session→account lookup for the local status-line badge. The caller is a
		// local status-line script with no credential store, and the payload is
		// coarse operational state (account name + usage/health) with no secrets
		// (KTD-3). Scoped to EXACTLY `GET /api/sessions/:id/account` — the same
		// method and 5-segment shape the router matches. This is load-bearing: an
		// exemption broader than its route (e.g. a POST, or extra path segments)
		// would pass auth here, fail to match any API route, and then fall through
		// to the upstream proxy — letting an unauthenticated caller drive a
		// configured account. A future write endpoint under /api/sessions/ must
		// make its own explicit auth decision.
		if (
			(method === undefined || method === "GET") &&
			isSessionAccountPath(path)
		) {
			return true;
		}

		// Read-only OAuth status polling is safe to expose: it reports only
		// job progress and never mutates credentials. Keep token-mutating OAuth
		// paths behind normal authentication.
		if (
			(method === undefined || method === "GET") &&
			/^\/api\/oauth\/(?:qwen|codex)\/status\/[^/]+$/.test(path)
		) {
			return true;
		}

		// IMPORTANT: do NOT blanket-exempt "any non-/api, non-/v1, non-/messages
		// path". The dashboard SPA and its static assets are served directly by
		// apps/server/src/server.ts BEFORE authentication is consulted, and
		// only when the dashboard is actually available, so genuine dashboard
		// requests never reach this code path. A broad "not an API path =>
		// exempt" rule here instead let arbitrary paths (e.g. POST /foo) reach
		// the upstream proxy without an API key whenever the dashboard was
		// disabled or its assets were unavailable, since providers accept
		// arbitrary paths. Only /health is statically exempt here.

		return false;
	}

	/**
	 * Check if a path should be exempt from authentication.
	 *
	 * `headers`, when provided, allows two narrow internal exemptions
	 * (issue #216 stage 1) on top of the static/API-key rules below:
	 *  - a correctly-marked internal probe (the cache-keepalive self-loop)
	 *    hitting a proxy endpoint (/v1/*, /messages/*)
	 *  - a correctly-marked local-control request (the user's own CLI
	 *    notifying their own locally-running server) hitting one of the
	 *    small allowlisted account-notify endpoints
	 * Both fail closed: omitting `headers`, or presenting a wrong/missing
	 * secret, falls through to the normal auth-required behavior.
	 */
	async isPathExempt(
		path: string,
		method: string,
		headers?: Headers,
	): Promise<boolean> {
		return (await this.exemptionFor(path, method, headers)) !== null;
	}

	/**
	 * The exemption a request qualifies for, or null when it needs a key.
	 * Every exemption names its kind so the proxy fallback can tell the one
	 * that may reach a provider (`internal-probe`) from those that open a
	 * single API route (see authenticateProxyRequest).
	 */
	private async exemptionFor(
		path: string,
		method: string,
		headers?: Headers,
	): Promise<AuthExemption | null> {
		// Static exemptions first (no DB hit). Method matters: each is scoped to
		// the method its route serves so a request can't be exempt-but-unmatched.
		if (this.isStaticPathExempt(path, method)) {
			return "api-route";
		}
		const pathFamily = classifyAuthPath(path);

		// OAuth setup endpoints are intentionally not exempt. When no API keys
		// exist authenticateRequest() still permits bootstrap below. Once auth is
		// enabled, init, reauth, callback, status, list, and individual-job reads
		// all require a validated admin key like every other dashboard API.
		if (path.startsWith("/api/oauth")) {
			return null;
		}

		// API key management: Only allow initial key creation without auth if no keys exist
		// and no explicit API key header was supplied. An explicit credential must
		// always validate rather than falling back to keyless bootstrap.
		// All other operations require authentication.
		if (path.startsWith("/api/api-keys")) {
			if (
				path === "/api/api-keys" &&
				method === "POST" &&
				!headers?.has("x-api-key") &&
				!headers?.has("authorization")
			) {
				// Only exempt if no keys exist
				return (await this.isAuthenticationEnabled()) ? null : "api-route";
			}
			// All other API key operations require authentication
			return null;
		}

		// Proxy endpoints (/v1 and /messages) require authentication if enabled,
		// except for correctly-marked internal probes (#216).
		if (pathFamily === "v1" || pathFamily === "messages") {
			if (headers && this.isInternalProbeRequest(headers)) {
				return "internal-probe";
			}
			return null;
		}

		// API endpoints require authentication if enabled, except for
		// correctly-marked local-control CLI-notify requests (#216).
		if (pathFamily === "api") {
			if (headers && this.isLocalControlRequest(headers, path, method)) {
				return "api-route";
			}
			return null;
		}

		// Everything else requires authentication when it is enabled.
		// NOTE: dashboard SPA + static assets are intentionally NOT exempt
		// here. They are served directly by apps/server/src/server.ts BEFORE
		// this authentication-gated path is ever reached, but only when the
		// dashboard is actually available. Exempting them in this SHARED path
		// (used by both the API router and the proxy fallback) previously let
		// unauthenticated requests to arbitrary non-API paths reach the proxy
		// when the dashboard was disabled or unavailable, since upstream
		// providers accept arbitrary paths. Any request that reaches here is
		// an API or proxy request and must be authenticated.
		return null;
	}

	/**
	 * Authenticate a request the API router did not answer, before it enters
	 * the upstream proxy. Same result as authenticateRequest(), with one
	 * difference: once keys exist, a request is admitted only on a validated
	 * key or the internal probe.
	 *
	 * An `api-route` exemption opens the route it names. A request carrying
	 * one gets here only when that route did not match, which means the
	 * exemption is broader than its route; admitting it would send a keyless
	 * request upstream on a configured account, since providers accept
	 * arbitrary paths. That mistake was made three times (blanket OAuth and
	 * non-API paths, then /health and /api/version/check on every method), so
	 * the proxy refuses the whole class here instead of trusting each
	 * exemption to be exact. An install with no keys stays open, as it is
	 * everywhere else.
	 */
	async authenticateProxyRequest(
		req: Request,
		path: string,
		method: string,
	): Promise<AuthenticationResult> {
		const result = await this.authenticateRequest(req, path, method);
		if (
			!result.isAuthenticated ||
			result.apiKey ||
			result.exemption === "internal-probe"
		) {
			return result;
		}
		if (!(await this.isAuthenticationEnabled())) {
			return result;
		}
		return {
			isAuthenticated: false,
			error:
				"API key required. Include it in the 'x-api-key' header or Authorization: Bearer <key>",
		};
	}

	/**
	 * Authenticate a request. The result is computed once per Request object,
	 * path and method: a proxied request is authenticated by the API router,
	 * which then finds no /api route, and again by server.ts before proxying,
	 * which counted every proxied request twice in the key's usage_count.
	 */
	async authenticateRequest(
		req: Request,
		path: string,
		method: string,
	): Promise<AuthenticationResult> {
		const prior = this.requestAuth.get(req);
		if (prior && prior.path === path && prior.method === method) {
			return prior.result;
		}
		// Store the in-flight promise so overlapping callers share it; drop it
		// on failure so a later call can retry.
		const result = this.authenticateRequestOnce(req, path, method);
		this.requestAuth.set(req, { path, method, result });
		result.catch(() => {
			if (this.requestAuth.get(req)?.result === result) {
				this.requestAuth.delete(req);
			}
		});
		return result;
	}

	private async authenticateRequestOnce(
		req: Request,
		path: string,
		method: string,
	): Promise<AuthenticationResult> {
		const result = await this.authenticateRequestUnrestricted(
			req,
			path,
			method,
		);
		// A heap snapshot holds every secret in memory and stalls the router, so
		// it takes an explicit admin API key even when the router has none yet
		// or the caller is otherwise let through. A Tailscale login is refused
		// by authorizeEndpoint with its own message.
		if (
			result.isAuthenticated &&
			!result.apiKey &&
			!result.dashboardIdentity &&
			path.startsWith("/api/debug/snapshot")
		) {
			return {
				isAuthenticated: false,
				error: "A heap snapshot requires an admin API key",
			};
		}
		return result;
	}

	private async authenticateRequestUnrestricted(
		req: Request,
		path: string,
		method: string,
	): Promise<AuthenticationResult> {
		const audience =
			method === "GET"
				? path === "/api/logs/stream"
					? "logs"
					: path === "/api/requests/stream"
						? "requests"
						: path === "/api/alerts/stream"
							? "alerts"
							: null
				: null;
		const token = audience ? this.extractStreamTokenFromQuery(req) : null;
		const record =
			token && audience
				? this.validateAndConsumeStreamToken(token, audience)
				: null;

		const hasExplicitCredential =
			req.headers.has("x-api-key") || req.headers.has("authorization");

		// Verify the short-lived proof before any database wait. Explicit keys
		// retain their existing role and validity checks instead of being upgraded.
		if (path.startsWith("/api/") && !hasExplicitCredential) {
			const dashboardIdentity = this.dashboardIdentityVerifier?.(req);
			if (dashboardIdentity) {
				return { isAuthenticated: true, role: "admin", dashboardIdentity };
			}
		}

		// A browser can send a request to a router on localhost or the LAN from
		// any web page. Such a request is never let through by an exemption that
		// stands in for a key (the first-key exemption, the local-control and
		// probe markers) or by the router having no keys; only a key, the
		// Tailscale identity above, or a static public route admits it.
		const crossSite = isCrossSiteBrowserRequest(
			req,
			this.forwardedHost?.(req) ?? null,
		);
		const exemption = crossSite
			? this.isStaticPathExempt(path, method)
				? "api-route"
				: null
			: await this.exemptionFor(path, method, req.headers);
		if (exemption) {
			return {
				isAuthenticated: true,
				exemption,
			};
		}

		// If authentication is not enabled (no API keys), allow — except when an
		// explicit credential header (`x-api-key` or `authorization`) was supplied
		// to an `/api/*` endpoint. With zero active keys no presented API key can
		// be valid; falling through to keyless mode would let a dummy key bypass
		// Tailscale login limits (#1084) or private-ingress allowlist checks.
		// Proxy endpoints (/v1/*, /messages/*) keep keyless pass-through because
		// AI SDKs routinely send a placeholder key header.
		if (!(await this.isAuthenticationEnabled())) {
			if (hasExplicitCredential && path.startsWith("/api/")) {
				return {
					isAuthenticated: false,
					error: "Invalid API key",
				};
			}
			if (crossSite) {
				return {
					isAuthenticated: false,
					error:
						"Cross-site browser requests are not accepted. Over plain HTTP, open the dashboard at the router's IP address or localhost, or create the first key on the host with hov-router --generate-api-key",
				};
			}
			return {
				isAuthenticated: true,
			};
		}

		if (record?.apiKeyId) {
			// A minted role is not authority: revocation/deletion/downgrade must
			// take effect before a connection opens. Return the current key so
			// the router also applies its normal endpoint authorization.
			const issuer = await this.dbOps.getApiKey(record.apiKeyId);
			if (issuer?.isActive && issuer.role === "admin")
				return {
					isAuthenticated: true,
					apiKey: issuer,
					apiKeyId: issuer.id,
					apiKeyName: issuer.name,
					role: issuer.role,
				};
		}
		// Invalid tokens still allow normal header/Bearer authentication.

		const apiKey = this.extractApiKey(req);
		if (apiKey) return await this.validateApiKey(apiKey);

		return {
			isAuthenticated: false,
			error:
				"API key required. Include it in the 'x-api-key' header or Authorization: Bearer <key>",
		};
	}
}
