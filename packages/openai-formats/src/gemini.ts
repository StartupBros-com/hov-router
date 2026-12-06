/**
 * Gemini quirks of Google's OpenAI-compatible endpoint
 * (`https://generativelanguage.googleapis.com/v1beta/openai`), probed live on
 * gemini-4-neon on 2026-12-06 (hov-router #1132).
 *
 * Thought signatures: every Gemini tool call carries an opaque
 * `extra_content.google.thought_signature`, and the next request of the same
 * turn is refused with HTTP 400 unless that call is sent back with it. Claude
 * Code knows nothing of the field, so Router folds the signature into the
 * tool_use id Claude Code sees and replays it from there: the id round-trips
 * through every Claude Code turn untouched, and no server state is needed.
 */

/** Separates the provider's own call id from the encoded signature. */
const SIGNATURE_MARKER = "__hrts__";
const BASE64URL = /^[A-Za-z0-9_-]+$/;

/**
 * Google's documented placeholder for a function call that has no signature
 * of its own (one written by another model before a switch to Gemini). The
 * endpoint answered HTTP 200 with it on both current-turn and older-turn calls.
 */
export const GEMINI_SKIP_THOUGHT_SIGNATURE = "skip_thought_signature_validator";

const GEMINI_HOST = "generativelanguage.googleapis.com";

export function isGeminiOpenAIEndpoint(endpoint: string | undefined): boolean {
	if (!endpoint) return false;
	try {
		return new URL(endpoint).hostname.toLowerCase() === GEMINI_HOST;
	} catch {
		return false;
	}
}

/**
 * The tool_use id Claude Code sees for a provider call id and its signature.
 * The signature is base64url-encoded so the id keeps Anthropic's
 * `^[A-Za-z0-9_-]+$` shape whatever the signature's alphabet.
 */
export function encodeToolUseId(id: string, signature: string | undefined) {
	if (!signature) return id;
	return `${id}${SIGNATURE_MARKER}${Buffer.from(signature, "utf8").toString("base64url")}`;
}

/**
 * Split a tool_use id written by `encodeToolUseId` back into the provider id
 * and signature. Any other id, including one whose suffix does not decode
 * back to itself, is returned unchanged with no signature.
 */
export function decodeToolUseId(toolUseId: string): {
	id: string;
	thoughtSignature?: string;
} {
	// Malformed client input can carry a non-string id: pass it on as before.
	if (typeof toolUseId !== "string") return { id: toolUseId };
	const at = toolUseId.indexOf(SIGNATURE_MARKER);
	if (at <= 0) return { id: toolUseId };
	const payload = toolUseId.slice(at + SIGNATURE_MARKER.length);
	if (!BASE64URL.test(payload)) return { id: toolUseId };
	const bytes = Buffer.from(payload, "base64url");
	if (bytes.length === 0 || bytes.toString("base64url") !== payload) {
		return { id: toolUseId };
	}
	return {
		id: toolUseId.slice(0, at),
		thoughtSignature: bytes.toString("utf8"),
	};
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

/**
 * The thought signature on one OpenAI tool call, from Google's nested
 * `extra_content.google.thought_signature` or the direct `thoughtSignature`
 * some gateways use. Two different values are ambiguous and yield none. Same
 * rule as qwen-code's `readThoughtSignature` (QwenLM/qwen-code 4ef193f0).
 */
export function readThoughtSignature(toolCall: unknown): string | undefined {
	const call = asRecord(toolCall);
	const direct = call?.thoughtSignature;
	const nested = asRecord(
		asRecord(call?.extra_content)?.google,
	)?.thought_signature;
	const directSignature = typeof direct === "string" ? direct : undefined;
	const nestedSignature = typeof nested === "string" ? nested : undefined;
	if (
		directSignature !== undefined &&
		nestedSignature !== undefined &&
		directSignature !== nestedSignature
	) {
		return undefined;
	}
	return nestedSignature ?? directSignature;
}

/**
 * Gemini's `reasoning_effort` ladder is none/minimal/low/medium/high/xhigh;
 * it refuses `max` with HTTP 400. Router's efforts above `xhigh` therefore
 * take `xhigh`, the highest Gemini offers. Other values pass through.
 */
export function toGeminiReasoningEffort(effort: string): string {
	return effort === "max" || effort === "ultra" ? "xhigh" : effort;
}
