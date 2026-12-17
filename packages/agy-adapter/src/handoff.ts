import { humanParts, stripReminders } from "./request";

// biome-ignore lint/suspicious/noExplicitAny: Anthropic message objects are untyped JSON.
type Msg = any;

export const DEFAULT_HANDOFF_MAX_CHARS = 64_000;
const TOOL_INPUT_MAX_CHARS = 180;
const TOOL_OUTPUT_MAX_CHARS = 400;
const TOOL_ERROR_MAX_CHARS = 1_200;
const READ_RECEIPT_OMIT_THRESHOLD = 200;
const GOAL_ANCHOR_MAX_CHARS = 2_000;
const GOAL_ANCHOR_MIN_BUDGET = 2_000;

const READ_TOOL_NAMES = new Set([
	"Read",
	"read_file",
	"Glob",
	"Grep",
	"LS",
	"ToolSearch",
	"view_file",
	"grep_search",
	"find_by_name",
	"list_dir",
]);

export type HandoffReason =
	| "mid-chat"
	| "return-gap"
	| "remote-compaction"
	| "manual-compaction"
	| "session-recovery";

export interface HandoffDigest {
	markdown: string;
	includedMessages: number;
	omittedMessages: number;
	chars: number;
}

function truncate(text: string, max: number): string {
	if (text.length <= max) return text;
	const suffix = `… (truncated, ${text.length} chars total)`;
	const keep = Math.max(0, max - suffix.length);
	return `${text.slice(0, keep)}${suffix}`;
}

function truncateTail(text: string, max: number): string {
	if (text.length <= max) return text;
	const prefix = `… (truncated, ${text.length} chars total; tail) `;
	const keep = Math.max(0, max - prefix.length);
	return `${prefix}${text.slice(-keep)}`;
}

function summarizeToolInput(input: unknown): string {
	if (!input || typeof input !== "object") return "";
	const rec = input as Record<string, unknown>;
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
		const v = rec[key];
		if (typeof v === "string" && v.trim()) {
			const oneLine = v.replace(/\s+/g, " ").trim();
			return truncate(oneLine, TOOL_INPUT_MAX_CHARS);
		}
	}
	try {
		const raw = JSON.stringify(rec);
		if (!raw || raw === "{}") return "";
		return truncate(raw, TOOL_INPUT_MAX_CHARS);
	} catch {
		return "";
	}
}

function extractToolResultText(content: unknown): string {
	if (typeof content === "string") return stripReminders(content).trim();
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const b of content) {
		if (!b || typeof b !== "object") continue;
		if (b.type === "text" && typeof b.text === "string") {
			const clean = stripReminders(b.text).trim();
			if (clean) parts.push(clean);
		} else if (b.type === "image") {
			const mt =
				typeof b.source?.media_type === "string" ? b.source.media_type : "";
			parts.push(mt ? `[image omitted: ${mt}]` : "[image omitted]");
		} else if (typeof b.type === "string") {
			parts.push(`[${b.type} omitted]`);
		}
	}
	return parts.join("\n");
}

interface RenderedEntry {
	heading: string;
	body: string;
}

function renderMessage(
	m: Msg,
	displayIndex: number,
	toolNames: Map<string, string>,
): RenderedEntry | null {
	if (!m || typeof m !== "object") return null;
	const role = String(m.role ?? "");
	const content = m.content;
	const blocks: Msg[] =
		typeof content === "string"
			? [{ type: "text", text: content }]
			: Array.isArray(content)
				? content
				: [];

	if (role === "user") {
		const lines: string[] = [];
		const { parts } = humanParts(content);
		if (parts.length > 0) lines.push(parts.join("\n\n"));
		let hasToolResults = false;
		for (const b of blocks) {
			if (!b || typeof b !== "object") continue;
			if (b.type === "image") {
				const mt =
					typeof b.source?.media_type === "string" ? b.source.media_type : "";
				lines.push(mt ? `[image omitted: ${mt}]` : "[image omitted]");
			} else if (b.type === "tool_result") {
				hasToolResults = true;
				const toolId = typeof b.tool_use_id === "string" ? b.tool_use_id : "";
				const name = toolNames.get(toolId) ?? "tool";
				const isError = Boolean(b.is_error);
				const errTag = isError ? " (error)" : "";
				const rawText = extractToolResultText(b.content);
				let summary: string;
				if (!rawText) {
					summary = "(empty output)";
				} else if (
					!isError &&
					READ_TOOL_NAMES.has(name) &&
					rawText.length > READ_RECEIPT_OMIT_THRESHOLD
				) {
					summary = `ok (truncated, ${rawText.length} chars total; file/search output omitted — verify on disk)`;
				} else {
					const compact = rawText.replace(/\n{3,}/g, "\n\n");
					summary = isError
						? truncateTail(compact, TOOL_ERROR_MAX_CHARS)
						: truncate(compact, TOOL_OUTPUT_MAX_CHARS);
				}
				lines.push(`- Result (${name}${errTag}): ${summary}`);
			} else if (b.type !== "text" && typeof b.type === "string") {
				lines.push(`[${b.type} omitted]`);
			}
		}
		if (lines.length === 0) return null;
		const label =
			parts.length === 0 && hasToolResults ? "Tool results" : "User";
		return {
			heading: `### Message ${displayIndex} (${label})`,
			body: lines.join("\n\n"),
		};
	}

	if (role === "assistant") {
		const lines: string[] = [];
		for (const b of blocks) {
			if (!b || typeof b !== "object") continue;
			if (b.type === "thinking" || b.type === "redacted_thinking") continue;
			if (b.type === "text" && typeof b.text === "string") {
				const clean = stripReminders(b.text).trim();
				if (clean) lines.push(clean);
			} else if (b.type === "tool_use") {
				const name = typeof b.name === "string" ? b.name : "tool";
				if (typeof b.id === "string") toolNames.set(b.id, name);
				const target = summarizeToolInput(b.input);
				lines.push(target ? `- Tool: ${name}(${target})` : `- Tool: ${name}()`);
			} else if (typeof b.type === "string") {
				lines.push(`[${b.type} omitted]`);
			}
		}
		if (lines.length === 0) return null;
		return {
			heading: `### Message ${displayIndex} (Assistant)`,
			body: lines.join("\n\n"),
		};
	}

	return null;
}

/**
 * True when an unseen slice contains at least one substantive user turn (human text after stripping wrappers/reminders,
 * an image, or a tool_result from another model's tool execution). Guards return-gap detection against false positives
 * caused by split Antigravity assistant chunks or wrapper-only slash commands / interrupt markers.
 */
export function hasSubstantiveUserTurn(messages: Msg[]): boolean {
	for (const m of messages) {
		if (!m || typeof m !== "object" || m.role !== "user") continue;
		if (humanParts(m.content).parts.length > 0) return true;
		if (Array.isArray(m.content)) {
			for (const b of m.content) {
				if (b && (b.type === "image" || b.type === "tool_result")) return true;
			}
		}
	}
	return false;
}

/**
 * Deterministically extract a clean, recency-biased Markdown handoff digest from an unseen slice of Anthropic
 * Messages history. Strips reminder blocks, wrappers, ultracode workflow attachments and thinking blocks (a user
 * text block that neither begins with the opening reminder tag nor ends with the closing one is kept as sent);
 * compacts tool_use/tool_result and marks omitted media explicitly.
 */
export function buildHandoffDigest(
	messages: Msg[],
	opts: {
		reason: HandoffReason;
		maxChars?: number;
	},
): HandoffDigest | null {
	const maxChars = Math.max(256, opts.maxChars ?? DEFAULT_HANDOFF_MAX_CHARS);
	const toolNames = new Map<string, string>();
	const entries: string[] = [];
	for (let i = 0; i < messages.length; i++) {
		const rendered = renderMessage(messages[i], entries.length + 1, toolNames);
		if (rendered) entries.push(`${rendered.heading}\n\n${rendered.body}`);
	}
	if (entries.length === 0) return null;

	const headerBase =
		opts.reason === "mid-chat"
			? "# Prior conversation context (before switching to Antigravity)"
			: opts.reason === "remote-compaction"
				? "# Conversation context after compaction on another model"
				: opts.reason === "manual-compaction"
					? "# Conversation context after manual /compact"
					: opts.reason === "session-recovery"
						? "# Conversation context after recovering expired Antigravity session"
						: "# Conversation context since Antigravity's last reply";

	const fullBody = entries.join("\n\n---\n\n");
	const fullDoc = `${headerBase}\n\n${fullBody}\n`;
	if (fullDoc.length <= maxChars) {
		return {
			markdown: fullDoc,
			includedMessages: entries.length,
			omittedMessages: 0,
			chars: fullDoc.length,
		};
	}

	const sep = "\n\n---\n\n";

	// For mid-chat and remote-compaction switches with room above the minimum budget, anchor the opening user
	// message (original goal or compaction summary) and drop middle messages first instead of losing the task anchor.
	if (
		opts.reason !== "return-gap" &&
		entries.length >= 3 &&
		maxChars >= GOAL_ANCHOR_MIN_BUDGET &&
		entries[0].startsWith("### Message 1 (User)")
	) {
		const anchorCap = Math.min(
			GOAL_ANCHOR_MAX_CHARS,
			Math.floor(maxChars * 0.25),
		);
		const anchor = truncate(entries[0], anchorCap);
		const tailKept: string[] = [];
		let tailUsed = 0;
		for (let i = entries.length - 1; i >= 1; i--) {
			const omitted = i - 1;
			const note =
				omitted > 0
					? `\n\n> Note: ${omitted} earlier middle message(s) omitted (opening goal retained above) to stay within the ${maxChars.toLocaleString("en-US")}-character handoff budget.`
					: "";
			const fixedLen =
				headerBase.length + 2 + anchor.length + note.length + 2 + 1;
			const nextTailUsed =
				tailUsed + (tailKept.length > 0 ? sep.length : 0) + entries[i].length;
			if (fixedLen + nextTailUsed <= maxChars) {
				tailKept.push(entries[i]);
				tailUsed = nextTailUsed;
			} else {
				break;
			}
		}
		if (tailKept.length > 0) {
			tailKept.reverse();
			const omitted = entries.length - 1 - tailKept.length;
			const note =
				omitted > 0
					? `\n\n> Note: ${omitted} earlier middle message(s) omitted (opening goal retained above) to stay within the ${maxChars.toLocaleString("en-US")}-character handoff budget.`
					: "";
			const markdown = `${headerBase}\n\n${anchor}${note}\n\n${tailKept.join(sep)}\n`;
			return {
				markdown,
				includedMessages: 1 + tailKept.length,
				omittedMessages: omitted,
				chars: markdown.length,
			};
		}
	}

	// Keep the most recent entries that fit under maxChars, reserving room for the omission notice.
	const kept: string[] = [];
	let used = 0;
	for (let i = entries.length - 1; i >= 0; i--) {
		const omitted = i;
		const note =
			omitted > 0
				? `\n\n> Note: ${omitted} earlier message(s) omitted to stay within the ${maxChars.toLocaleString("en-US")}-character handoff budget.`
				: "";
		const prefixLen = headerBase.length + note.length + 2 + 1; // "\n\n" + trailing "\n"
		const nextUsed =
			used + (kept.length > 0 ? sep.length : 0) + entries[i].length;
		if (prefixLen + nextUsed <= maxChars) {
			kept.push(entries[i]);
			used = nextUsed;
		} else {
			break;
		}
	}

	if (kept.length === 0) {
		// Even the newest single message exceeded maxChars; keep its trimmed tail with an explicit marker.
		const omitted = entries.length - 1;
		const note =
			omitted > 0
				? `\n\n> Note: ${omitted} earlier message(s) omitted and the newest message was trimmed to fit the ${maxChars.toLocaleString("en-US")}-character handoff budget.`
				: `\n\n> Note: message trimmed to fit the ${maxChars.toLocaleString("en-US")}-character handoff budget.`;
		const prefix = `${headerBase}${note}\n\n`;
		const budget = Math.max(0, maxChars - prefix.length - 1);
		const trimmed = truncate(entries[entries.length - 1], budget);
		const markdown = `${prefix}${trimmed}\n`;
		return {
			markdown,
			includedMessages: 1,
			omittedMessages: omitted,
			chars: markdown.length,
		};
	}

	kept.reverse();
	const omitted = entries.length - kept.length;
	const note =
		omitted > 0
			? `\n\n> Note: ${omitted} earlier message(s) omitted to stay within the ${maxChars.toLocaleString("en-US")}-character handoff budget.`
			: "";
	const markdown = `${headerBase}${note}\n\n${kept.join(sep)}\n`;
	return {
		markdown,
		includedMessages: kept.length,
		omittedMessages: omitted,
		chars: markdown.length,
	};
}

export function handoffPointerLine(filePath: string): string {
	return `Earlier conversation context is saved at ${filePath}; read it if needed to answer the request below.`;
}
