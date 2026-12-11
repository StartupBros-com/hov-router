/**
 * Safe request distiller for Claude Code main-thread stateless forks
 * (`fork_recap` and `fork_compact`) when Router's `sideRequests.helperModel`
 * reroutes them away from an adapter-backed route (#1216).
 *
 * Keeps `system` billing header + Claude Code identity intact, strips `tools`
 * and `tool_choice`, flattens historical tool blocks into concise plain-text
 * receipts so Anthropic/Codex/OpenAI upstreams never 400 on tool blocks
 * without `tools`, strips `clear_thinking_*` edits, `thinking`, and
 * `output_config.effort` on both `fork_recap` and `fork_compact` (keeping
 * helper summaries fast and safe across Haiku/Codex upstreams), applies a
 * recency + goal-anchored character budget, and preserves `PreCompact` hook
 * instructions verbatim.
 */

export type DistillableForkKind = "fork_recap" | "fork_compact";

export const FORK_RECAP_MAX_CHARS = 60_000;
export const FORK_COMPACT_MAX_CHARS = 240_000;

const TOOL_INPUT_MAX_CHARS = 180;
const TOOL_OUTPUT_MAX_CHARS = 400;
const TOOL_ERROR_MAX_CHARS = 800;
const GOAL_ANCHOR_MAX_CHARS = 4_000;

type JsonObject = Record<string, unknown>;

interface DistilledMessage {
	role: string;
	content: unknown;
}

export interface ForkDistillOptions {
	/** Override character budget (defaults to 60K for fork_recap, 240K for fork_compact). */
	maxChars?: number;
}

export interface ForkDistillResult {
	kind: DistillableForkKind;
	flattenedToolBlocks: number;
	strippedThinkingBlocks: number;
	omittedMessages: number;
	finalChars: number;
}

function isPlainObject(value: unknown): value is JsonObject {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function truncateText(text: string, max: number): string {
	if (text.length <= max) return text;
	const suffix = `… (truncated, ${text.length} chars)`;
	const keep = Math.max(0, max - suffix.length);
	return `${text.slice(0, keep)}${suffix}`;
}

function summarizeToolInput(input: unknown): string {
	if (!isPlainObject(input)) return "";
	for (const key of [
		"file_path",
		"path",
		"Path",
		"command",
		"CommandLine",
		"pattern",
		"query",
		"url",
		"description",
	]) {
		const v = input[key];
		if (typeof v === "string" && v.trim()) {
			return truncateText(v.replace(/\s+/g, " ").trim(), TOOL_INPUT_MAX_CHARS);
		}
	}
	try {
		const raw = JSON.stringify(input);
		if (!raw || raw === "{}") return "";
		return truncateText(raw, TOOL_INPUT_MAX_CHARS);
	} catch {
		return "";
	}
}

function extractToolResultSummary(content: unknown, isError: boolean): string {
	const limit = isError ? TOOL_ERROR_MAX_CHARS : TOOL_OUTPUT_MAX_CHARS;
	if (typeof content === "string") {
		const trimmed = content.trim();
		return trimmed ? truncateText(trimmed, limit) : "(empty output)";
	}
	if (!Array.isArray(content)) return "(empty output)";
	const parts: string[] = [];
	for (const block of content) {
		if (!isPlainObject(block)) continue;
		if (block.type === "text" && typeof block.text === "string") {
			const trimmed = block.text.trim();
			if (trimmed) parts.push(trimmed);
		} else if (block.type === "image") {
			const src = isPlainObject(block.source) ? block.source : null;
			const mt = typeof src?.media_type === "string" ? src.media_type : "";
			parts.push(mt ? `[image omitted: ${mt}]` : "[image omitted]");
		} else if (typeof block.type === "string") {
			parts.push(`[${block.type} omitted]`);
		}
	}
	const joined = parts.join("\n").trim();
	return joined ? truncateText(joined, limit) : "(empty output)";
}

function stripClearThinkingEdits(body: JsonObject): void {
	const cm = body.context_management;
	if (!isPlainObject(cm) || !Array.isArray(cm.edits)) return;
	const kept = cm.edits.filter((edit) => {
		if (!isPlainObject(edit)) return true;
		return !(
			typeof edit.type === "string" && edit.type.startsWith("clear_thinking")
		);
	});
	if (kept.length > 0) {
		body.context_management = { ...cm, edits: kept };
	} else {
		delete body.context_management;
	}
}

const TOOL_USE_TYPES = new Set(["tool_use", "server_tool_use", "mcp_tool_use"]);
const TOOL_RESULT_TYPES = new Set([
	"tool_result",
	"web_search_tool_result",
	"mcp_tool_result",
]);

function flattenMessageBlocks(
	msg: JsonObject,
	toolNames: Map<string, string>,
	opts: {
		isFinalPrompt: boolean;
		stripAllThinking: boolean;
		omitImages: boolean;
	},
	counters: { flattenedToolBlocks: number; strippedThinkingBlocks: number },
): DistilledMessage {
	const role = typeof msg.role === "string" ? msg.role : "user";
	const content = msg.content;
	if (typeof content === "string") {
		return { role, content };
	}
	if (!Array.isArray(content)) {
		return { role, content: "" };
	}

	let touched = false;
	const nextBlocks: unknown[] = [];

	for (const block of content) {
		if (!isPlainObject(block)) {
			nextBlocks.push(block);
			continue;
		}
		const btype = typeof block.type === "string" ? block.type : "";

		if (TOOL_USE_TYPES.has(btype)) {
			touched = true;
			counters.flattenedToolBlocks += 1;
			const name = typeof block.name === "string" ? block.name : btype;
			if (typeof block.id === "string") toolNames.set(block.id, name);
			const target = summarizeToolInput(block.input);
			nextBlocks.push({
				type: "text",
				text: target ? `[Tool: ${name}(${target})]` : `[Tool: ${name}()]`,
			});
			continue;
		}

		if (TOOL_RESULT_TYPES.has(btype)) {
			touched = true;
			counters.flattenedToolBlocks += 1;
			const toolId =
				typeof block.tool_use_id === "string" ? block.tool_use_id : "";
			const name = toolNames.get(toolId) ?? btype;
			const isError = Boolean(block.is_error);
			const errTag = isError ? " error" : "";
			const summary = extractToolResultSummary(block.content, isError);
			nextBlocks.push({
				type: "text",
				text: `[Tool result (${name}${errTag}): ${summary}]`,
			});
			continue;
		}

		if (btype === "thinking" || btype === "redacted_thinking") {
			const unsigned =
				btype === "thinking" &&
				(typeof block.signature !== "string" || block.signature.length === 0);
			if (opts.stripAllThinking || unsigned) {
				touched = true;
				counters.strippedThinkingBlocks += 1;
				continue;
			}
		}

		if (!opts.isFinalPrompt && opts.omitImages && btype === "image") {
			touched = true;
			const src = isPlainObject(block.source) ? block.source : null;
			const mt = typeof src?.media_type === "string" ? src.media_type : "";
			nextBlocks.push({
				type: "text",
				text: mt ? `[image omitted: ${mt}]` : "[image omitted]",
			});
			continue;
		}

		nextBlocks.push(block);
	}

	if (!touched) {
		return { role, content };
	}
	if (nextBlocks.length === 0) {
		return {
			role,
			content: [{ type: "text", text: "(omitted)" }],
		};
	}
	return { role, content: nextBlocks };
}

function messageTextView(msg: DistilledMessage): string {
	if (typeof msg.content === "string") return msg.content;
	if (!Array.isArray(msg.content)) return "";
	return msg.content
		.map((b) =>
			isPlainObject(b) && b.type === "text" && typeof b.text === "string"
				? b.text
				: "",
		)
		.filter(Boolean)
		.join("\n\n");
}

function truncateMessage(
	msg: DistilledMessage,
	maxChars: number,
): DistilledMessage {
	if (JSON.stringify(msg).length <= maxChars) return msg;
	const text = messageTextView(msg);
	const budget = Math.max(64, maxChars - 64);
	return {
		role: msg.role,
		content: truncateText(text || "(omitted)", budget),
	};
}

function appendTextToMessage(
	msg: DistilledMessage,
	addition: string,
): DistilledMessage {
	if (typeof msg.content === "string") {
		return { role: msg.role, content: `${msg.content}\n\n${addition}` };
	}
	if (Array.isArray(msg.content)) {
		return {
			role: msg.role,
			content: [...msg.content, { type: "text", text: addition }],
		};
	}
	return { role: msg.role, content: addition };
}

function mergeMessageContents(a: unknown, b: unknown): unknown {
	if (typeof a === "string" && typeof b === "string") {
		return `${a}\n\n${b}`;
	}
	const toBlocks = (c: unknown): unknown[] =>
		typeof c === "string"
			? c
				? [{ type: "text", text: c }]
				: []
			: Array.isArray(c)
				? c
				: [];
	return [...toBlocks(a), ...toBlocks(b)];
}

/** Ensure valid alternating `user`/`assistant` sequence while keeping final prompt verbatim. */
function normalizeAlternation(
	prior: DistilledMessage[],
	finalPrompt: DistilledMessage,
): DistilledMessage[] {
	const merged: DistilledMessage[] = [];
	for (const m of prior) {
		const prev = merged[merged.length - 1];
		if (prev && prev.role === m.role) {
			merged[merged.length - 1] = {
				role: prev.role,
				content: mergeMessageContents(prev.content, m.content),
			};
		} else {
			merged.push(m);
		}
	}
	if (merged.length > 0 && merged[0].role !== "user") {
		merged.unshift({
			role: "user",
			content: "[Earlier conversation context]",
		});
	}
	if (
		merged.length > 0 &&
		merged[merged.length - 1].role === finalPrompt.role
	) {
		merged.push({ role: "assistant", content: "(continued)" });
	}
	return [...merged, finalPrompt];
}

function budgetMessages(
	messages: DistilledMessage[],
	maxChars: number,
): { messages: DistilledMessage[]; omittedMessages: number } {
	if (messages.length === 0) return { messages, omittedMessages: 0 };
	if (JSON.stringify(messages).length <= maxChars) {
		return { messages, omittedMessages: 0 };
	}
	if (messages.length === 1) {
		// Single message is the fork prompt itself: preserve verbatim.
		return { messages, omittedMessages: 0 };
	}

	const finalPrompt = messages[messages.length - 1];
	const prior = messages.slice(0, -1);
	const finalLen = JSON.stringify(finalPrompt).length;
	const available = maxChars - finalLen - 256;

	if (available <= 128) {
		return { messages: [finalPrompt], omittedMessages: prior.length };
	}

	const hasAnchor = prior[0]?.role === "user";
	const anchorCap = Math.min(
		GOAL_ANCHOR_MAX_CHARS,
		Math.max(256, Math.floor(available * 0.25)),
	);
	const anchor = hasAnchor ? truncateMessage(prior[0], anchorCap) : null;
	const anchorLen = anchor ? JSON.stringify(anchor).length + 2 : 0;
	const startIdx = hasAnchor ? 1 : 0;

	const keptTail: DistilledMessage[] = [];
	let tailLen = 0;
	for (let i = prior.length - 1; i >= startIdx; i--) {
		const len = JSON.stringify(prior[i]).length + 2;
		if (anchorLen + tailLen + len <= available) {
			keptTail.push(prior[i]);
			tailLen += len;
		} else {
			break;
		}
	}
	keptTail.reverse();

	const assemble = (tail: DistilledMessage[]) => {
		const omitted = prior.length - (anchor ? 1 : 0) - tail.length;
		const assembledPrior: DistilledMessage[] = [];
		const marker = `[... ${omitted} earlier message(s) omitted to fit helper context budget ...]`;

		if (anchor) {
			if (omitted > 0 && tail.length > 0 && tail[0].role === "assistant") {
				assembledPrior.push(appendTextToMessage(anchor, marker));
			} else {
				assembledPrior.push(anchor);
				if (omitted > 0) {
					assembledPrior.push({ role: "assistant", content: marker });
				}
			}
		} else if (omitted > 0 && tail.length > 0 && tail[0].role === "assistant") {
			assembledPrior.push({ role: "user", content: marker });
		}

		assembledPrior.push(...tail);
		return {
			result: normalizeAlternation(assembledPrior, finalPrompt),
			omitted,
		};
	};

	let { result, omitted } = assemble(keptTail);
	while (keptTail.length > 0 && JSON.stringify(result).length > maxChars) {
		keptTail.shift();
		({ result, omitted } = assemble(keptTail));
	}
	return { messages: result, omittedMessages: omitted };
}

/**
 * Mutate a parsed Anthropic Messages request body in-place to make a
 * main-thread stateless fork (`fork_recap` or `fork_compact`) safe and fast on
 * any `sideRequests.helperModel` upstream (Anthropic, Codex, OpenAI-compatible).
 */
export function distillClaudeCodeForkRequest(
	body: JsonObject,
	kind: DistillableForkKind,
	options: ForkDistillOptions = {},
): ForkDistillResult {
	// Keep `system` billing header + Claude Code identity completely untouched.
	delete body.tools;
	delete body.tool_choice;

	stripClearThinkingEdits(body);

	// Both fork_recap and fork_compact run on `sideRequests.helperModel` (e.g. Haiku / fast lane):
	// strip main-thread thinking/effort so summaries stay fast and never 400 on upstreams without adaptive/xhigh.
	delete body.thinking;
	if (isPlainObject(body.output_config)) {
		const nextOutputConfig: JsonObject = { ...body.output_config };
		delete nextOutputConfig.effort;
		if (Object.keys(nextOutputConfig).length > 0) {
			body.output_config = nextOutputConfig;
		} else {
			delete body.output_config;
		}
	}

	const maxChars =
		options.maxChars ??
		(kind === "fork_recap" ? FORK_RECAP_MAX_CHARS : FORK_COMPACT_MAX_CHARS);

	const counters = {
		flattenedToolBlocks: 0,
		strippedThinkingBlocks: 0,
	};

	let omittedMessages = 0;
	if (Array.isArray(body.messages)) {
		const rawMessages = body.messages;
		const toolNames = new Map<string, string>();
		const flattened: DistilledMessage[] = [];
		for (let i = 0; i < rawMessages.length; i++) {
			const m = rawMessages[i];
			if (!isPlainObject(m)) continue;
			flattened.push(
				flattenMessageBlocks(
					m,
					toolNames,
					{
						isFinalPrompt: i === rawMessages.length - 1,
						stripAllThinking: true,
						omitImages: kind === "fork_recap",
					},
					counters,
				),
			);
		}
		const budgeted = budgetMessages(flattened, maxChars);
		body.messages = budgeted.messages;
		omittedMessages = budgeted.omittedMessages;
	}

	const finalChars = Array.isArray(body.messages)
		? JSON.stringify(body.messages).length
		: 0;

	return {
		kind,
		flattenedToolBlocks: counters.flattenedToolBlocks,
		strippedThinkingBlocks: counters.strippedThinkingBlocks,
		omittedMessages,
		finalChars,
	};
}
