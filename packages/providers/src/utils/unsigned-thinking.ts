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

/**
 * Index of the first message of the current turn: the one after the last user
 * message that carries no tool_result. Inside a tool loop every user message
 * carries a tool_result (Claude Code may append text blocks to it), so the turn
 * reaches back to the prompt that started the loop. Other roles never end it.
 */
function currentTurnStart(messages: unknown[]): number {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (!isJsonRecord(message) || message.role !== "user") continue;
		const continuesToolLoop =
			Array.isArray(message.content) &&
			message.content.some(
				(block) => isJsonRecord(block) && block.type === "tool_result",
			);
		if (!continuesToolLoop) return i + 1;
	}
	return 0;
}

/**
 * Remove unsigned thinking from the assistant history of a request bound for
 * a Claude account. Claude allows omitting thinking from earlier turns outside
 * a tool loop, so the request keeps its `thinking` setting and the rest of the
 * history.
 *
 * Assistant messages of the current turn keep their blocks (a failover in the
 * middle of a tool loop): Claude requires a tool loop's thinking to be passed
 * back, and stripping it could leave a trailing tool_use with no thinking
 * anywhere in the request, which Claude answers with "must start with a
 * thinking block" and which the reactive retry in the proxy cannot repair,
 * because it replays only when it finds thinking to remove.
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
	const turnStart = currentTurnStart(body.messages);
	return stripAssistantBlocks(
		body,
		(block, messageIndex) =>
			messageIndex < turnStart && isUnsignedThinkingBlock(block),
	);
}
