/**
 * Only `application/json` bodies are accepted on the routes that spend, or
 * allow spending, a banked reset (KTD8, #1114): a cross-site page can send
 * one only after a CORS preflight, which this server never answers.
 */
export function isJsonRequest(req: Request): boolean {
	const mediaType = req.headers.get("content-type")?.split(";")[0];
	return mediaType?.trim().toLowerCase() === "application/json";
}
