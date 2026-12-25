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
 * Remove proxy-minted Codex reasoning from an Anthropic Messages request. The
 * input is never mutated; when nothing is removed, the original body object is
 * returned by identity.
 */
export function stripCodexReasoningRetention<T>(body: T): {
	body: T;
	strippedCount: number;
} {
	return stripAssistantBlocks(body, isProxyMintedCodexReasoningBlock);
}
