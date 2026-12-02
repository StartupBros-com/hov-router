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
