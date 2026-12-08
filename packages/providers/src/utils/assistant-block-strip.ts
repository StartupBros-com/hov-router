type JsonRecord = Record<string, unknown>;

export function isJsonRecord(value: unknown): value is JsonRecord {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Repair role alternation after a stripped-empty assistant message is dropped.
 *
 * Dropping an assistant turn can leave two adjacent user turns. Native
 * Anthropic documents combining consecutive same-role turns server-side, but
 * these strips also run for Anthropic-COMPATIBLE upstreams (minimax, zai,
 * ollama, nanogpt, muse-spark, alibaba-coding-plan, ...), and those are
 * third-party validators with no such guarantee — Muse Spark's own notes
 * describe a strict validator behind the shim. Merging here keeps a valid
 * history for all of them and preserves content that a server-side merge would
 * silently collapse. Mirrors mergeConsecutiveSameRole in
 * packages/openai-responses-adapter/src/request-translator.ts.
 *
 * Only array-content messages are merged: string content is left untouched
 * rather than guessing at a concatenation the upstream may format differently.
 */
function canMergeAcrossDrop(previous: unknown, next: unknown): boolean {
	return (
		isJsonRecord(previous) &&
		isJsonRecord(next) &&
		previous.role === next.role &&
		Array.isArray(previous.content) &&
		Array.isArray(next.content)
	);
}

function mergeAcrossDrop(previous: JsonRecord, next: JsonRecord): JsonRecord {
	return {
		...previous,
		content: [
			...(previous.content as unknown[]),
			...(next.content as unknown[]),
		],
	};
}

/**
 * Remove the assistant content blocks `shouldStrip` selects from an Anthropic
 * Messages request. An assistant message left empty (or holding one empty text
 * block) is dropped, and same-role neighbours it separated are merged. The
 * input is never mutated; when nothing is removed, the original body object is
 * returned by identity.
 */
export function stripAssistantBlocks<T>(
	body: T,
	shouldStrip: (block: unknown, messageIndex: number) => boolean,
): {
	body: T;
	strippedCount: number;
} {
	if (!isJsonRecord(body) || !Array.isArray(body.messages)) {
		return { body, strippedCount: 0 };
	}

	const originalMessages = body.messages;
	let strippedCount = 0;
	let messages: unknown[] | null = null;

	for (
		let messageIndex = 0;
		messageIndex < originalMessages.length;
		messageIndex++
	) {
		const message = originalMessages[messageIndex];
		if (
			!isJsonRecord(message) ||
			message.role !== "assistant" ||
			!Array.isArray(message.content)
		) {
			messages?.push(message);
			continue;
		}

		let retainedContent: unknown[] | null = null;
		for (
			let contentIndex = 0;
			contentIndex < message.content.length;
			contentIndex++
		) {
			const block = message.content[contentIndex];
			if (shouldStrip(block, messageIndex)) {
				strippedCount++;
				retainedContent ??= message.content.slice(0, contentIndex);
			} else {
				retainedContent?.push(block);
			}
		}

		if (!retainedContent) {
			messages?.push(message);
			continue;
		}

		messages ??= originalMessages.slice(0, messageIndex);
		const soleBlock = retainedContent[0];
		const isEffectivelyEmpty =
			retainedContent.length === 0 ||
			(retainedContent.length === 1 &&
				isJsonRecord(soleBlock) &&
				soleBlock.type === "text" &&
				soleBlock.text === "");
		if (!isEffectivelyEmpty) {
			messages.push({ ...message, content: retainedContent });
			continue;
		}

		// The message is being DROPPED. If that exposes two same-role neighbours,
		// merge them so no upstream sees a broken role sequence. Scoped to the
		// drop site: messages that were already adjacent before this strip are
		// left exactly as the caller sent them.
		const previous = messages[messages.length - 1];
		const next = originalMessages[messageIndex + 1];
		if (canMergeAcrossDrop(previous, next)) {
			messages[messages.length - 1] = mergeAcrossDrop(
				previous as JsonRecord,
				next as JsonRecord,
			);
			messageIndex++;
		}
	}

	if (!messages) return { body, strippedCount: 0 };

	return {
		body: { ...body, messages } as T,
		strippedCount,
	};
}
