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

const SEALED_ONLY_ITEM_TYPES = new Set<unknown>([
	"reasoning",
	"compaction",
	"compaction_summary",
	"context_compaction",
]);

/**
 * Remove Codex reasoning from an Anthropic Messages request: the proxy-minted
 * blocks, and the seals in a Codex CLI history carried beside them. ChatGPT ties
 * every seal to one login, and refuses the whole request over a foreign one.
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
	let removed = 0;
	const input = carrier.input.flatMap((item) => {
		if (!isJsonRecord(item)) return [item];
		const { encrypted_content: sealed, ...open } = item;
		if (item.type !== "reasoning" && sealed === undefined) return [item];
		removed++;
		// Nothing is left of a reasoning or compaction item without its seal. A
		// tool call or message works without it, and its result needs the call.
		return SEALED_ONLY_ITEM_TYPES.has(item.type) ? [] : [open];
	});
	if (removed === 0) return stripped;
	return {
		body: {
			...stripped.body,
			__hov_router_codex_passthrough: { ...carrier, input },
		},
		strippedCount: stripped.strippedCount + removed,
	};
}
