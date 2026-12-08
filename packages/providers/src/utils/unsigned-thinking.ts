import { isJsonRecord, stripAssistantBlocks } from "./assistant-block-strip";

/**
 * A thinking block Anthropic did not sign: no signature, a non-string one, or a
 * blank one. Router's OpenAI-format converters write reasoning this way, and so
 * would any non-Anthropic route that shows its model's thoughts (the agy
 * adapter). Claude rejects these with a 400 when Claude Code replays them to a
 * Claude account, for example after /model.
 */
export function isUnsignedThinkingBlock(block: unknown): boolean {
	return (
		isJsonRecord(block) &&
		block.type === "thinking" &&
		!(typeof block.signature === "string" && block.signature.trim() !== "")
	);
}

function lastAssistantIndexWithToolUse(messages: unknown[]): number {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (!isJsonRecord(message) || message.role !== "assistant") continue;
		return Array.isArray(message.content) &&
			message.content.some(
				(block) => isJsonRecord(block) && block.type === "tool_use",
			)
			? i
			: -1;
	}
	return -1;
}

/**
 * Remove unsigned thinking from the assistant history of a request bound for
 * a Claude account. Claude allows omitting thinking from earlier turns outside
 * a tool loop, so the request keeps its `thinking` setting and the rest of the
 * history.
 *
 * The last assistant message keeps its blocks while it holds a tool_use (a
 * failover in the middle of a tool loop): without them Claude would answer
 * "must start with a thinking block", and the reactive retry in the proxy only
 * repairs a request in which it still finds thinking to remove.
 *
 * The input is never mutated; when nothing is removed, the original body
 * object is returned by identity.
 */
export function stripUnsignedThinking<T>(body: T): {
	body: T;
	strippedCount: number;
} {
	if (!isJsonRecord(body) || !Array.isArray(body.messages)) {
		return { body, strippedCount: 0 };
	}
	const keepIndex = lastAssistantIndexWithToolUse(body.messages);
	return stripAssistantBlocks(
		body,
		(block, messageIndex) =>
			messageIndex !== keepIndex && isUnsignedThinkingBlock(block),
	);
}
