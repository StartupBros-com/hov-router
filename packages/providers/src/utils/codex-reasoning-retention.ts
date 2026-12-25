import { isJsonRecord, stripAssistantBlocks } from "./assistant-block-strip";

/** Prefix used for retained reasoning blocks minted by the Codex provider. */
export const CODEX_REASONING_RETENTION_PREFIX = "bccfr1.";

export function isProxyMintedCodexReasoningBlock(block: unknown): boolean {
	return (
		isJsonRecord(block) &&
		block.type === "redacted_thinking" &&
		typeof block.data === "string" &&
		block.data.startsWith(CODEX_REASONING_RETENTION_PREFIX)
	);
}

/**
 * Remove Codex reasoning from an Anthropic Messages request: the proxy-minted
 * blocks, and the encrypted items of a Codex CLI history carried beside them.
 * The input is never mutated; when nothing is removed, the original body object
 * is returned by identity.
 */
export function stripCodexReasoningRetention<T>(body: T): {
	body: T;
	strippedCount: number;
} {
	const stripped = stripAssistantBlocks(body, isProxyMintedCodexReasoningBlock);
	const carrier = isJsonRecord(stripped.body)
		? stripped.body.__hov_router_codex_passthrough
		: undefined;
	if (!isJsonRecord(carrier) || !Array.isArray(carrier.input)) return stripped;
	const input = carrier.input.filter(
		(item) =>
			!isJsonRecord(item) ||
			(item.type !== "reasoning" && !("encrypted_content" in item)),
	);
	const removed = carrier.input.length - input.length;
	if (removed === 0) return stripped;
	return {
		body: {
			...stripped.body,
			__hov_router_codex_passthrough: { ...carrier, input },
		},
		strippedCount: stripped.strippedCount + removed,
	};
}
