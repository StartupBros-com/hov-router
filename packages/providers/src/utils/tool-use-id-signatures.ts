import {
	attachRequestBodyMetadata,
	getRequestBodyMetadata,
} from "@hov-router/core";
import {
	isGeminiOpenAIEndpoint,
	stripToolUseIdSignatures,
	TOOL_USE_ID_SIGNATURE_MARKER,
} from "@hov-router/openai-formats";

const textDecoder = new TextDecoder();

/**
 * The client request as an upstream at `targetUrl` should see it. Router packs
 * Gemini's thought signatures into the tool_use ids it gives the client
 * (hov-router #1132); Google's endpoint needs them back, and every other
 * upstream gets the provider's own short ids. Bedrock, for one, drops a tool
 * pair whose id is over 64 characters, so a conversation moved off Gemini
 * would otherwise lose its tool history.
 *
 * Returns the same Request when nothing changes. The common path is one
 * non-consuming read and a substring scan; the body is parsed only when the
 * marker appears.
 */
export async function withoutForeignToolUseIdSignatures(
	request: Request,
	targetUrl: string,
): Promise<Request> {
	if (request.body === null || isGeminiOpenAIEndpoint(targetUrl)) {
		return request;
	}
	try {
		const meta = getRequestBodyMetadata(request);
		let text: string;
		if (meta?.text !== undefined) {
			if (!meta.text.includes(TOOL_USE_ID_SIGNATURE_MARKER)) return request;
			text = meta.text;
		} else if (meta?.buffer !== undefined) {
			if (!Buffer.from(meta.buffer).includes(TOOL_USE_ID_SIGNATURE_MARKER)) {
				return request;
			}
			text = textDecoder.decode(meta.buffer);
		} else {
			// clone().text(), not clone().json(): see request-json.ts (#382).
			text = await request.clone().text();
			if (!text.includes(TOOL_USE_ID_SIGNATURE_MARKER)) return request;
		}
		const body: unknown = JSON.parse(text);
		if (!stripToolUseIdSignatures(body)) return request;
		const serialized = JSON.stringify(body);
		const headers = new Headers(request.headers);
		headers.delete("content-length");
		const rebuilt = new Request(request.url, {
			method: request.method,
			headers,
			body: serialized,
			signal: request.signal,
		});
		if (body && typeof body === "object" && !Array.isArray(body)) {
			attachRequestBodyMetadata(rebuilt, {
				text: serialized,
				parsed: body as Record<string, unknown>,
				parsedMutable: false,
			});
		}
		return rebuilt;
	} catch {
		return request;
	}
}
