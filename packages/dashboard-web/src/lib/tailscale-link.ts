/**
 * The Tailscale dashboard origin from a /health body, or null. Accepts only a
 * bare https origin, the same rule the guard applies to
 * HOV_ROUTER_TAILSCALE_ORIGIN; an older router omits the field.
 */
export function parseTailscaleDashboardOrigin(body: unknown): string | null {
	if (!body || typeof body !== "object") return null;
	const { tailscaleDashboardOrigin: origin } = body as Record<string, unknown>;
	if (typeof origin !== "string") return null;
	try {
		const url = new URL(origin);
		return url.protocol === "https:" && url.origin === origin ? origin : null;
	} catch {
		return null;
	}
}

/**
 * Where the API key dialog links: the current page on the Tailscale origin,
 * or null without one or when already there. Concatenating after a bare
 * origin keeps its host whatever the path holds.
 */
export function tailscaleDashboardLink(
	origin: string | null,
	currentOrigin: string,
	pathname: string,
): string | null {
	if (!origin || origin === currentOrigin) return null;
	return `${origin}${pathname.startsWith("/") ? pathname : "/"}`;
}
