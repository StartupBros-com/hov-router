/**
 * The /api namespace belongs to this router and never to the inference proxy.
 *
 * APIRouter.handleRequest used to return null for an unmatched /api path, and
 * server.ts then handed it to the proxy, whose Anthropic provider accepts every
 * path: an unknown path, or a wrong method on a live route, was forwarded to a
 * provider account with that account's credential (#1054). The router and
 * server.ts both use isApiNamespace so the two checks cannot drift.
 */

export function isApiNamespace(path: string): boolean {
	return path === "/api" || path.startsWith("/api/");
}

export function apiNotFoundResponse(): Response {
	return Response.json(
		{ error: "Not found" },
		{ status: 404, headers: { "Cache-Control": "no-store" } },
	);
}

export function apiMethodNotAllowedResponse(allow: string[]): Response {
	return Response.json(
		{ error: "Method not allowed" },
		{
			status: 405,
			headers: { "Cache-Control": "no-store", Allow: allow.join(", ") },
		},
	);
}

const ACCOUNT_POST_ACTIONS = new Set([
	"pause",
	"resume",
	"reload",
	"refresh-usage",
	"force-reset-rate-limit",
	"rename",
	"priority",
	"auto-fallback",
	"auto-pause-on-overage",
	"codex-credit-drain",
	"redeem-reset",
	"public-value",
	"peak-hours-pause",
	"billing-type",
	"custom-endpoint",
	"model-mappings",
]);

/**
 * Methods answered by the parameterised routes in APIRouter.handleRequest,
 * which dispatch on path shape and so are absent from its exact-match map.
 * Used only to build an Allow header; keep it in step with those blocks.
 */
export function dynamicRouteMethods(path: string): string[] {
	const parts = path.split("/"); // ["", "api", resource, id, ...]
	const methods = new Set<string>();
	const last = parts[parts.length - 1];
	const [, , resource, , sub, subId] = parts;
	switch (resource) {
		case "accounts":
			if (ACCOUNT_POST_ACTIONS.has(last)) methods.add("POST");
			if (parts.length === 4) methods.add("DELETE");
			break;
		case "agents":
			if (last === "preference") {
				methods.add("POST");
				methods.add("DELETE");
			}
			if (parts.length === 4) methods.add("PATCH");
			break;
		case "api-keys":
			if (last === "role") methods.add("PATCH");
			if (last === "disable" || last === "enable") methods.add("POST");
			if (parts.length === 4) methods.add("DELETE");
			break;
		case "combos":
			if (sub === "slots" && subId === "reorder") methods.add("PUT");
			if (sub === "slots" && parts.length === 5) methods.add("POST");
			if (sub === "slots" && parts.length === 6) {
				methods.add("PUT");
				methods.add("DELETE");
			}
			if (parts.length === 4) {
				methods.add("GET");
				methods.add("PUT");
				methods.add("DELETE");
			}
			break;
		case "routing":
			if (parts[3] === "effective" && parts.length === 5) methods.add("GET");
			if (parts[3] === "apply" && parts.length === 5) methods.add("POST");
			if (parts[3] === "exclusions" && parts.length === 5) methods.add("POST");
			if (parts[3] === "exclusions" && parts.length === 6)
				methods.add("DELETE");
			break;
		case "alerts":
			if (parts.length >= 4 && parts[3] && last !== "acknowledge-all")
				methods.add("POST");
			break;
		case "families":
			if (parts.length === 4) methods.add("PUT");
			break;
		case "oauth":
			if (parts[3] === "device-setup" && sub === "jobs") methods.add("GET");
			if (
				(parts[3] === "qwen" || parts[3] === "codex") &&
				sub === "status" &&
				parts.length >= 6
			)
				methods.add("GET");
			break;
		case "sessions":
			if (last === "account" && parts.length === 5) methods.add("GET");
			break;
		case "requests":
			if (parts[3] === "payload" && parts.length >= 5) methods.add("GET");
			break;
		case "token-health":
			if (parts[3] === "account" && parts.length >= 5) methods.add("GET");
			break;
	}
	return [...methods];
}
