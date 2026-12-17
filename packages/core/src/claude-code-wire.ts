/**
 * Pure wire-protocol helpers for classifying Claude Code Anthropic Messages
 * requests. Shared between `@hov-router/proxy` and `@hov-router/agy-adapter`
 * so routing and adapter admission stay mathematically identical.
 */

export const CLAUDE_CODE_AGENT_HEADER = "x-claude-code-agent-id" as const;
export const CLAUDE_CODE_PARENT_AGENT_HEADER =
	"x-claude-code-parent-agent-id" as const;
export const ANTHROPIC_BILLING_HEADER = "x-anthropic-billing-header" as const;

export const CLAUDE_CODE_RECAP_PREFIX =
	"The user stepped away and is coming back." as const;
export const CLAUDE_CODE_COMPACT_CRITICAL_PREFIX =
	"CRITICAL: Respond with TEXT ONLY. Do NOT call any tools." as const;
export const CLAUDE_CODE_COMPACT_SUMMARY_PREFIX =
	"Your task is to create a detailed summary of the conversation" as const;

const BILLING_LINE_PREFIX = `${ANTHROPIC_BILLING_HEADER}:`;
const INTERRUPT_RE = /^\[Request interrupted by user[^\]]*\]$/;
// `system-reminder` is not listed: reminder blocks are stripped from the text before this test, and a text that still
// opens with the tag after that is typed text mentioning it.
const WRAPPER_RE =
	/^<(local-command-caveat|command-name|command-message|command-args|local-command-stdout|local-command-stderr|bash-input|bash-stdout|bash-stderr|user-memory-input)>/;

/**
 * Coarse 4-way partition used by Router's `sideRequests` policy (preserving
 * backwards compatibility with `{ model }` and `{ helperModel, agentModel }`
 * while allowing an optional dedicated `compactModel`):
 *
 * - `served`: an actual main-thread turn (`main_turn`) that must reach the
 *   adapter's agent backend.
 * - `helper`: stateless tool-less helper, session `title`, or anchored
 *   main-thread away-recap fork (`fork_recap`); routed to
 *   `sideRequests.helperModel` (or `.model`) when configured.
 * - `compact`: anchored main-thread compaction fork (`fork_compact`); routed to
 *   `sideRequests.compactModel`, defaulting to `sideRequests.agentModel` (or
 *   `.model`) so high-stakes context compaction never degrades to micro-helper
 *   tiers.
 * - `agent`: non-main tool-bearing or subagent request (any subagent, or a
 *   tool-bearing request with `output_config.format`); routed to
 *   `sideRequests.agentModel` (or `.model`).
 */
export type RouteSideRequestClass = "served" | "helper" | "compact" | "agent";

/**
 * Rich 2-layer taxonomy of Claude Code Anthropic Messages requests:
 * - Wire-level classes: `main_turn`, `title`, `helper`, `agent`
 * - Anchored main-thread stateless forks: `fork_recap`, `fork_compact`
 */
export type ClaudeCodeRequestKind =
	| "main_turn"
	| "title"
	| "helper"
	| "agent"
	| "fork_recap"
	| "fork_compact";

type JsonObject = Record<string, unknown>;

function isPlainObject(value: unknown): value is JsonObject {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

const REMINDER_OPEN = "<system-reminder>";
const REMINDER_CLOSE = "</system-reminder>";

/** True when the tag at `at` is the only thing on its line. */
function aloneOnLine(text: string, at: number, tag: string): boolean {
	const end = at + tag.length;
	return (
		(at === 0 || text[at - 1] === "\n") &&
		(end === text.length || text[end] === "\n" || text.startsWith("\r\n", end))
	);
}

/** Where the line holding `at` ends: the offset of its line break, or the end of the text. */
function lineEnd(text: string, at: number): number {
	const feed = text.indexOf("\n", at);
	if (feed < 0) return text.length;
	return feed > at && text[feed - 1] === "\r" ? feed - 1 : feed;
}

/**
 * Remove each paired opening and closing tag and what is between them, in one forward scan. A closing tag pairs
 * with the nearest unpaired opening tag before it, so an inner block pairs before the outer one.
 *
 * With `written` set only the shape Claude Code writes counts: each tag alone on its own line, or the whole block on
 * one line that starts with the opening tag and ends with the only closing tag on it. A tag the block's own text
 * names mid-line then neither ends the block early nor splits it.
 *
 * Each search starts where the last one ended, so the cost grows with the length of the text, not with the number
 * of tags times that length.
 */
function removePaired(text: string, written: boolean): string {
	const spans: Array<[number, number]> = [];
	const open: number[] = [];
	let at = 0;
	let next = text.indexOf(REMINDER_OPEN);
	let close = text.indexOf(REMINDER_CLOSE);
	while (close >= 0) {
		if (next >= 0 && next < close) {
			at = next + REMINDER_OPEN.length;
			if (!written || aloneOnLine(text, next, REMINDER_OPEN)) open.push(next);
			else if (next === 0 || text[next - 1] === "\n") {
				const end = lineEnd(text, next);
				// One closing tag, at the line's end: with another before it the line holds blocks and typed
				// words between them, which the second pass takes apart.
				if (close === end - REMINDER_CLOSE.length) {
					spans.push([next, end]);
					at = end;
				}
			}
		} else {
			at = close + REMINDER_CLOSE.length;
			if (!written || aloneOnLine(text, close, REMINDER_CLOSE)) {
				const start = open.pop();
				if (start !== undefined) {
					while (spans.length > 0 && spans[spans.length - 1][0] > start)
						spans.pop();
					spans.push([start, at]);
				}
			}
		}
		if (next >= 0 && next < at) next = text.indexOf(REMINDER_OPEN, at);
		if (close < at) close = text.indexOf(REMINDER_CLOSE, at);
	}
	if (spans.length === 0) return text;
	const kept: string[] = [];
	let from = 0;
	for (const [start, end] of spans) {
		kept.push(text.slice(from, start));
		from = end;
	}
	kept.push(text.slice(from));
	return kept.join("");
}

/**
 * Strip `<system-reminder>...</system-reminder>` blocks from text.
 *
 * Blocks in the shape Claude Code writes go first. A closing tag still left then pairs with the nearest opening tag
 * before it, wherever the two stand, so a block written inside a line is removed too; that pass repeats while it
 * removes something, because taking a block out can bring the two halves of a tag together. A tag that nothing
 * pairs with is kept as text: typed words may mention either tag by name (#1294). That holds at the start of the
 * text as well, so a block cut off before its closing tag passes as typed text; the other choice drops typed words
 * that begin with the tag.
 */
export function stripSystemReminders(text: string): string {
	if (!text.includes(REMINDER_CLOSE)) return text;
	let out = removePaired(text, true);
	for (;;) {
		const less = removePaired(out, false);
		if (less === out) return out;
		out = less;
	}
}

/** Extract cleaned, non-wrapper text blocks from the newest `user` message in `body.messages`. */
function newestUserTextBlocks(body: unknown): string[] {
	if (!isPlainObject(body) || !Array.isArray(body.messages)) return [];
	let newestUser: JsonObject | null = null;
	for (let i = body.messages.length - 1; i >= 0; i--) {
		const msg = body.messages[i];
		if (isPlainObject(msg) && msg.role === "user") {
			newestUser = msg;
			break;
		}
	}
	if (!newestUser) return [];
	const content = newestUser.content;
	const rawTexts: string[] =
		typeof content === "string"
			? [content]
			: Array.isArray(content)
				? content
						.filter(
							(b): b is JsonObject =>
								isPlainObject(b) &&
								b.type === "text" &&
								typeof b.text === "string",
						)
						.map((b) => String(b.text))
				: [];
	return rawTexts
		.map((t) => stripSystemReminders(t).trim())
		.filter((t) => Boolean(t) && !WRAPPER_RE.test(t) && !INTERRUPT_RE.test(t));
}

/** Extract concatenated text blocks from an Anthropic `system` field. */
export function claudeCodeSystemText(body: unknown): string {
	if (!isPlainObject(body)) return "";
	const system = body.system;
	if (typeof system === "string") return system;
	if (!Array.isArray(system)) return "";
	return system
		.map((block) =>
			isPlainObject(block) && typeof block.text === "string" ? block.text : "",
		)
		.join("\n");
}

/**
 * Parse semicolon-delimited `key=value` fields from Claude Code's
 * `x-anthropic-billing-header` header and (when `body` is provided) matching
 * leading lines in `body.system`.
 */
export function extractClaudeCodeBillingFields(
	headers: Headers,
	body?: unknown,
): Map<string, string> {
	const lines: string[] = [];
	if (body !== undefined) {
		for (const line of claudeCodeSystemText(body).split("\n")) {
			if (line.toLowerCase().startsWith(BILLING_LINE_PREFIX)) {
				lines.push(line.slice(BILLING_LINE_PREFIX.length));
			}
		}
	}
	const header = headers.get(ANTHROPIC_BILLING_HEADER);
	if (header) lines.push(header);
	const fields = new Map<string, string>();
	for (const line of lines) {
		for (const field of line.split(";")) {
			const eq = field.indexOf("=");
			if (eq > 0) {
				fields.set(
					field.slice(0, eq).trim().toLowerCase(),
					field
						.slice(eq + 1)
						.trim()
						.toLowerCase(),
				);
			}
		}
	}
	return fields;
}

/** Claude Code's entrypoint (`cli` interactive, `sdk-cli` headless), if present. */
export function extractClaudeCodeEntrypoint(
	headers: Headers,
	body?: unknown,
): string | null {
	return (
		extractClaudeCodeBillingFields(headers, body).get("cc_entrypoint") ?? null
	);
}

/**
 * Whether Claude Code's wire markers identify a child/subagent request:
 * `x-claude-code-agent-id`, `x-claude-code-parent-agent-id`, or
 * `cc_is_subagent=true` on the billing header (or, when `body` is supplied,
 * the billing line in `body.system`).
 */
export function isClaudeCodeSubagentRequest(
	headers: Headers,
	body?: unknown,
): boolean {
	if (
		headers.get(CLAUDE_CODE_PARENT_AGENT_HEADER)?.trim() ||
		headers.get(CLAUDE_CODE_AGENT_HEADER)?.trim()
	) {
		return true;
	}
	return (
		extractClaudeCodeBillingFields(headers, body).get("cc_is_subagent") ===
		"true"
	);
}

/** Whether the body declares a non-empty `tools` array. */
export function hasAnthropicToolList(body: unknown): boolean {
	return (
		isPlainObject(body) && Array.isArray(body.tools) && body.tools.length > 0
	);
}

/** Return `body.output_config.format` when present on an object body. */
export function getAnthropicOutputFormat(body: unknown): unknown {
	if (!isPlainObject(body)) return undefined;
	const config = body.output_config;
	return isPlainObject(config) ? config.format : undefined;
}

/**
 * Claude Code's session title generation call: tool-less `json_schema` output
 * format declaring a `title` property.
 */
export function isClaudeCodeTitleRequest(body: unknown): boolean {
	if (!isPlainObject(body)) return false;
	const format = getAnthropicOutputFormat(body);
	if (!isPlainObject(format) || format.type !== "json_schema") return false;
	const tools = body.tools as { length?: unknown } | null | undefined;
	if (typeof tools?.length === "number" && tools.length > 0) return false;
	const schema = format.schema;
	return (
		isPlainObject(schema) &&
		isPlainObject(schema.properties) &&
		Boolean(schema.properties.title)
	);
}

/** Anchored check for a single cleaned text block starting with Claude Code's away-recap prompt. */
export function isClaudeCodeRecapText(text: string): boolean {
	return text.trimStart().startsWith(CLAUDE_CODE_RECAP_PREFIX);
}

/**
 * Anchored check for a single cleaned text block starting with Claude Code's
 * `/compact` or precompact prompt. Must match at block start so mid-sentence
 * human quotes remain ordinary main-thread turns.
 */
export function isClaudeCodeCompactionText(text: string): boolean {
	const trimmed = text.trimStart();
	return (
		trimmed.startsWith(CLAUDE_CODE_COMPACT_CRITICAL_PREFIX) ||
		trimmed.startsWith(CLAUDE_CODE_COMPACT_SUMMARY_PREFIX)
	);
}

/**
 * Claude Code's away-summary fork: any cleaned text block in the newest user
 * message starts with `"The user stepped away and is coming back."`.
 */
export function isClaudeCodeRecapRequest(body: unknown): boolean {
	return newestUserTextBlocks(body).some(isClaudeCodeRecapText);
}

/**
 * Claude Code's `/compact` / auto-compact / speculative precompact fork: any
 * cleaned text block in the newest user message starts with Claude Code's
 * anchored compaction instruction prefix.
 */
export function isClaudeCodeCompactionRequest(body: unknown): boolean {
	return newestUserTextBlocks(body).some(isClaudeCodeCompactionText);
}

/**
 * The adapter's main-thread admission shape: non-empty tools, no structured
 * output format, and no subagent markers. Tool-bearing recap and compaction
 * forks pass it; classifying tool-less compaction for Router does not relax it.
 */
export function isClaudeCodeMainThreadRequest(
	body: unknown,
	headers: Headers,
): boolean {
	return (
		hasAnthropicToolList(body) &&
		!getAnthropicOutputFormat(body) &&
		!isClaudeCodeSubagentRequest(headers, body)
	);
}

/**
 * Classify a Claude Code request across both wire-level shapes (`main_turn`,
 * `title`, `helper`, `agent`) and anchored main-thread stateless forks
 * (`fork_recap`, `fork_compact`).
 */
export function classifyClaudeCodeRequest(
	body: unknown,
	headers: Headers,
): ClaudeCodeRequestKind {
	// An unreadable/non-object body stays on the route so it answers as before.
	if (!isPlainObject(body)) return "main_turn";
	if (isClaudeCodeTitleRequest(body)) return "title";
	if (isClaudeCodeSubagentRequest(headers, body)) return "agent";
	const hasTools = hasAnthropicToolList(body);
	if (getAnthropicOutputFormat(body)) return hasTools ? "agent" : "helper";
	if (hasTools && isClaudeCodeRecapRequest(body)) return "fork_recap";
	if (isClaudeCodeCompactionRequest(body)) return "fork_compact";
	return hasTools ? "main_turn" : "helper";
}

/** Map a detailed request kind to the 4-way `sideRequests` routing tier. */
export function sideRequestClassForKind(
	kind: ClaudeCodeRequestKind,
): RouteSideRequestClass {
	switch (kind) {
		case "main_turn":
			return "served";
		case "title":
		case "helper":
		case "fork_recap":
			return "helper";
		case "fork_compact":
			return "compact";
		case "agent":
			return "agent";
	}
}

/**
 * Exhaustively partition a request hitting an adapter-backed route into
 * `"served"`, `"helper"`, `"compact"`, or `"agent"`.
 *
 * When `sideRequests` is configured on an exclusive profile:
 * - `"served"` (`main_turn`) stays on the adapter route.
 * - `"helper"` (`title`, `helper`, `fork_recap`) routes to
 *   `sideRequests.helperModel` (or `.model`).
 * - `"compact"` (`fork_compact`) routes to `sideRequests.compactModel`,
 *   defaulting to `sideRequests.agentModel` (or `.model`).
 * - `"agent"` (subagents, structured-output tool runs) routes to
 *   `sideRequests.agentModel` (or `.model`).
 */
export function classifyAdapterSideRequest(
	body: unknown,
	headers: Headers,
): RouteSideRequestClass {
	return sideRequestClassForKind(classifyClaudeCodeRequest(body, headers));
}
