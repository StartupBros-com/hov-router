const ALLOWED_EXACT_HOSTS = new Set([
	"chatgpt.com",
	"chat.openai.com",
	"chatgpt-staging.com",
]);
const ALLOWED_SUFFIXES = [".chatgpt.com", ".chatgpt-staging.com"];

export function isAllowedChatGptHost(host: string): boolean {
	return (
		ALLOWED_EXACT_HOSTS.has(host) ||
		ALLOWED_SUFFIXES.some((suffix) => host.endsWith(suffix))
	);
}

// WARNING: never add ChatGPT account/session/auth cookie names to this allowlist.
const ALLOWED_COOKIE_NAMES = new Set([
	"__cf_bm",
	"__cflb",
	"__cfruid",
	"__cfseq",
	"__cfwaitingroom",
	"__oailb",
	"_cfuvid",
	"cf_clearance",
	"cf_ob_info",
	"cf_use_ob",
]);

// The two cookies that pin a client to one load balancer and backend. Codex CLI
// sends them back (codex-rs/http-client/src/chatgpt_cloudflare_cookies.rs), and
// one Codex process is one login and one conversation. Shared by the whole
// router, they would pin every login and conversation to the same backend.
const ROUTING_COOKIE_NAMES = new Set(["__cflb", "__oailb"]);

/** Conversations whose routing cookies are kept; the longest unused go first. */
const MAX_ROUTING_SCOPES = 2_000;

function isAllowedCookieName(name: string): boolean {
	return ALLOWED_COOKIE_NAMES.has(name) || name.startsWith("cf_chl_");
}

function routingScope(host: string, requestHeaders?: Headers): string {
	return JSON.stringify([
		host,
		requestHeaders?.get("chatgpt-account-id") ?? "",
		requestHeaders?.get("session-id") ?? "",
	]);
}

function parseCookieNameValue(
	cookiePair: string,
): { name: string; value: string } | null {
	const separatorIndex = cookiePair.indexOf("=");
	if (separatorIndex === -1) return null;
	const name = cookiePair.slice(0, separatorIndex).trim();
	if (name.length === 0) return null;
	const value = cookiePair.slice(separatorIndex + 1).trim();
	return { name, value };
}

/** When a cookie ends, in epoch ms. Max-Age wins over Expires (RFC 6265). */
function cookieExpiry(attributes: string, now: number): number {
	const maxAgeMatch = attributes.match(/;\s*max-age\s*=\s*(-?\d+)/i);
	if (maxAgeMatch) return now + Number(maxAgeMatch[1]) * 1000;

	const expiresMatch = attributes.match(/;\s*expires\s*=\s*([^;]+)/i);
	const expiresAt = expiresMatch ? Date.parse(expiresMatch[1].trim()) : NaN;
	return Number.isNaN(expiresAt) ? Number.POSITIVE_INFINITY : expiresAt;
}

function parseSetCookieNameValue(
	setCookie: string,
	now: number,
): { name: string; value: string; expiresAt: number } | null {
	const attributeIndex = setCookie.indexOf(";");
	const pair =
		attributeIndex === -1 ? setCookie : setCookie.slice(0, attributeIndex);
	const parsed = parseCookieNameValue(pair);
	if (!parsed) return null;
	const attributes =
		attributeIndex === -1 ? "" : setCookie.slice(attributeIndex);
	return { ...parsed, expiresAt: cookieExpiry(attributes, now) };
}

function allowedCookieHost(url: string): string | null {
	const parsed = URL.parse(url);
	return parsed?.protocol === "https:" && isAllowedChatGptHost(parsed.hostname)
		? parsed.hostname
		: null;
}

type StoredCookies = Map<string, { value: string; expiresAt: number }>;

export class ChatGptCloudflareCookieJar {
	private readonly cookiesByHost = new Map<string, StoredCookies>();
	private readonly routingCookies = new Map<string, StoredCookies>();

	constructor(private readonly now: () => number = Date.now) {}

	/** `requestHeaders`: what was sent, which names the login and conversation. */
	captureFromResponse(
		url: string,
		response: Response,
		requestHeaders?: Headers,
	): void {
		const host = allowedCookieHost(url);
		if (!host) return;

		const now = this.now();
		for (const setCookie of response.headers.getSetCookie()) {
			const cookie = parseSetCookieNameValue(setCookie, now);
			if (!cookie || !isAllowedCookieName(cookie.name)) continue;
			const isRouting = ROUTING_COOKIE_NAMES.has(cookie.name);
			const store = isRouting ? this.routingCookies : this.cookiesByHost;
			const key = isRouting ? routingScope(host, requestHeaders) : host;
			const cookies: StoredCookies = store.get(key) ?? new Map();
			if (cookie.expiresAt <= now) cookies.delete(cookie.name);
			else cookies.set(cookie.name, cookie);
			// Set again, so the map stays ordered by last use.
			store.delete(key);
			if (cookies.size > 0) store.set(key, cookies);
		}
		if (this.routingCookies.size > MAX_ROUTING_SCOPES) {
			const oldest = this.routingCookies.keys().next();
			if (!oldest.done) this.routingCookies.delete(oldest.value);
		}
	}

	applyCookieHeader(url: string, headers: Headers): void {
		const host = allowedCookieHost(url);
		if (!host) return;

		const now = this.now();
		const scope = routingScope(host, headers);
		const routing = this.routingCookies.get(scope);
		if (routing) {
			// Set again, so the map stays ordered by last use.
			this.routingCookies.delete(scope);
			this.routingCookies.set(scope, routing);
		}
		const own = [
			...(this.cookiesByHost.get(host) ?? []),
			...(routing ?? []),
		].filter(([, cookie]) => cookie.expiresAt > now);
		if (own.length === 0) return;

		const merged = new Map<string, string>();
		for (const part of headers.get("Cookie")?.split(";") ?? []) {
			const existing = parseCookieNameValue(part);
			if (existing) merged.set(existing.name, part.trim());
		}
		for (const [name, { value }] of own) merged.set(name, `${name}=${value}`);

		headers.set("Cookie", Array.from(merged.values()).join("; "));
	}
}

export const chatGptCloudflareCookieJar = new ChatGptCloudflareCookieJar();
