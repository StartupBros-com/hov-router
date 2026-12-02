import { createHmac, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import {
	GUARD_FORWARDED_HOST_HEADER,
	TAILSCALE_DASHBOARD_HEADER,
} from "@hov-router/http-common";

const SIGNING_DOMAIN = "hov-router/tailscale-dashboard/v1";
const MAX_PROOF_AGE_MS = 30_000;
const MAX_CLOCK_SKEW_MS = 5_000;

export interface DashboardIdentity {
	provider: "tailscale";
	login: string;
}

export type DashboardIdentityVerifier = (
	req: Request,
) => DashboardIdentity | null;

/** Only the dedicated guard ingress can create this proof. Tailscale's raw
 * identity headers and the ordinary loopback peer address carry no authority. */
export function createTailscaleDashboardVerifier(
	secret: Uint8Array | undefined,
	now: () => number = Date.now,
): DashboardIdentityVerifier {
	const key = secret?.byteLength === 32 ? Buffer.from(secret) : undefined;
	return (req) => {
		if (!key) return null;
		const proof = req.headers.get(TAILSCALE_DASHBOARD_HEADER);
		if (!proof || proof.length > 4_096) return null;
		const [version, payload, signature, extra] = proof.split(".");
		if (version !== "v1" || !payload || !signature || extra !== undefined) {
			return null;
		}
		try {
			const actual = Buffer.from(signature, "base64url");
			if (actual.length !== 32 || actual.toString("base64url") !== signature) {
				return null;
			}
			const expected = createHmac("sha256", key)
				.update(`${SIGNING_DOMAIN}\n${payload}`)
				.digest();
			if (!timingSafeEqual(actual, expected)) return null;
			const bytes = Buffer.from(payload, "base64url");
			if (bytes.toString("base64url") !== payload) return null;
			const claim: unknown = JSON.parse(bytes.toString("utf8"));
			if (!claim || typeof claim !== "object" || Array.isArray(claim))
				return null;
			const { login, origin, method, path, issuedAt } = claim as Record<
				string,
				unknown
			>;
			if (
				typeof login !== "string" ||
				!login ||
				login.length > 320 ||
				/[^\x21-\x7e]/.test(login) ||
				login.includes(",") ||
				typeof origin !== "string" ||
				typeof path !== "string" ||
				typeof issuedAt !== "number" ||
				!Number.isSafeInteger(issuedAt) ||
				method !== req.method
			)
				return null;
			const expectedOrigin = new URL(origin);
			if (
				expectedOrigin.protocol !== "https:" ||
				expectedOrigin.origin !== origin
			)
				return null;
			const url = new URL(req.url);
			if (
				!url.pathname.startsWith("/api/") ||
				`${url.pathname}${url.search}` !== path
			)
				return null;
			const age = now() - issuedAt;
			if (age < -MAX_CLOCK_SKEW_MS || age > MAX_PROOF_AGE_MS) return null;
			const requestOrigin = req.headers.get("origin");
			if (requestOrigin !== null && requestOrigin !== origin) return null;
			if (!["GET", "HEAD"].includes(req.method) && requestOrigin !== origin)
				return null;
			const site = req.headers.get("sec-fetch-site");
			if (site !== null && !["same-origin", "none"].includes(site)) return null;
			return { provider: "tailscale", login };
		} catch {
			return null;
		}
	};
}

/**
 * The HTTPS origin the guard serves the dashboard on over Tailscale, or null.
 * The guard owns these settings and refuses to start on a partial set; this
 * repeats its origin check, so a value the guard would refuse reads as unset.
 * /health reports it keyless so the localhost dashboard can link there.
 */
export function tailscaleDashboardOrigin(
	env: Record<string, string | undefined> = process.env,
): string | null {
	const origin = env.HOV_ROUTER_TAILSCALE_ORIGIN;
	if (!origin || !env.HOV_ROUTER_TAILSCALE_SOCKET) return null;
	if (!URL.canParse(origin)) return null;
	const url = new URL(origin);
	return url.protocol === "https:" && url.origin === origin ? origin : null;
}

/** Reads the Host a browser sent to the guard, or null off the guard path. */
export type ForwardedHostReader = (req: Request) => string | null;

/**
 * The guard forwards to its backend under the backend's own address, so the
 * request's Host and URL name 127.0.0.1, never the address the browser used.
 * The guard sends that address in GUARD_FORWARDED_HOST_HEADER. It is read
 * only when the request's guard correlation envelope verifies: that request
 * passed the guard, which replaces any copy a client sent.
 */
export function createForwardedHostReader(
	verifyGuardHop: (headers: Headers) => unknown,
): ForwardedHostReader {
	return (req) =>
		verifyGuardHop(req.headers)
			? req.headers.get(GUARD_FORWARDED_HOST_HEADER)
			: null;
}

/** The host and port in canonical form, or null when it is not one. */
function canonicalHost(value: string): string | null {
	const url = URL.canParse(`http://${value}`)
		? new URL(`http://${value}`)
		: null;
	if (!url || url.username || url.password || url.pathname !== "/") return null;
	return url.search || url.hash ? null : url.host;
}

/**
 * A host no web page can make its own with DNS: an IP address, localhost or
 * a name under .localhost. A page on any other name can point that name at
 * the router (DNS rebinding), and its Origin then matches the Host it sends.
 */
function isRebindingSafeHost(host: string): boolean {
	if (!host || !URL.canParse(`http://${host}`)) return false;
	const { hostname } = new URL(`http://${host}`);
	const bare =
		hostname.startsWith("[") && hostname.endsWith("]")
			? hostname.slice(1, -1)
			: hostname;
	return (
		isIP(bare) !== 0 || bare === "localhost" || bare.endsWith(".localhost")
	);
}

/**
 * True when a browser marks the request as coming from another site: a
 * Sec-Fetch-Site other than same-origin/none (the rule the guard's
 * allowedLogin and the verifier above apply), or, without fetch metadata, an
 * Origin that is not the address the browser sent the request to. A CLI or
 * script sends neither header and is never cross-site.
 *
 * Browsers send fetch metadata only to HTTPS and localhost, so a dashboard
 * opened over plain HTTP is judged by its Origin alone. That address is the
 * host the guard forwarded, or, off the guard path, the request's own Host
 * and URL. An Origin matching it counts only when it cannot be rebound (an IP
 * address or localhost); a page reached by a DNS name over plain HTTP counts
 * as cross-site. A same-site page on another port or subdomain is cross-site
 * too, which is stricter than the term, and intended.
 */
export function isCrossSiteBrowserRequest(
	req: Request,
	forwardedHost: string | null = null,
): boolean {
	const site = req.headers.get("sec-fetch-site");
	if (site !== null) return !["same-origin", "none"].includes(site);
	const origin = req.headers.get("origin");
	if (origin === null) return false;
	if (!URL.canParse(origin)) return true;
	const host = new URL(origin).host;
	if (!isRebindingSafeHost(host)) return true;
	const addresses =
		forwardedHost !== null
			? [forwardedHost]
			: [
					req.headers.get("host"),
					URL.canParse(req.url) ? new URL(req.url).host : null,
				];
	return !addresses.some(
		(address) => address !== null && canonicalHost(address) === host,
	);
}
