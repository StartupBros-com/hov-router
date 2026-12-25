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

/**
 * Whether a system prompt block is Claude Code's billing line. Its version
 * suffix comes from the first user message, so in a prompt sent to another
 * vendor it gives every conversation and subagent a different first line, and
 * none of them can share a cached prefix.
 */
export function isClaudeCodeBillingLine(text: string): boolean {
	return text.toLowerCase().startsWith(BILLING_LINE_PREFIX);
}

const INTERRUPT_RE = /^\[Request interrupted by user[^\]]*\]$/;
// `system-reminder` is not listed: reminder blocks are stripped from the text before this test, and a text that still
// opens with the tag after that is kept, since typed text can begin with a mention of it.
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
 * True when a line that starts with the opening tag and holds more than one closing tag is one block: it ends with
 * a closing tag, and its tags nest, the first one staying open until the last one closes it. Such a block holds a
 * whole block in its own text. A line of two blocks with typed words between them does not nest that way.
 */
function nestsAsOneBlock(line: string): boolean {
	if (!line.endsWith(REMINDER_CLOSE)) return false;
	const last = line.length - REMINDER_CLOSE.length;
	let depth = 1;
	let next = line.indexOf(REMINDER_OPEN, REMINDER_OPEN.length);
	let close = line.indexOf(REMINDER_CLOSE, REMINDER_OPEN.length);
	while (close >= 0) {
		if (next >= 0 && next < close) {
			depth++;
			next = line.indexOf(REMINDER_OPEN, next + REMINDER_OPEN.length);
		} else {
			depth--;
			if (close === last) return depth === 0;
			if (depth === 0) return false;
			close = line.indexOf(REMINDER_CLOSE, close + REMINDER_CLOSE.length);
		}
	}
	return false;
}

/** How many of a line's opening tags no closing tag on the line closes. */
function unclosedOnLine(line: string): number {
	let unclosed = 0;
	for (
		let at = line.indexOf(REMINDER_OPEN);
		at >= 0;
		at = line.indexOf(REMINDER_OPEN, at + REMINDER_OPEN.length)
	)
		unclosed++;
	for (
		let at = line.indexOf(REMINDER_CLOSE);
		at >= 0;
		at = line.indexOf(REMINDER_CLOSE, at + REMINDER_CLOSE.length)
	)
		unclosed--;
	return Math.max(unclosed, 0);
}

/**
 * True when a line of the text starts with the opening tag and that line, or a later one, ends with the closing
 * tag, blanks after it aside. A reminder is written from the start of a line to the end of a line, whatever its
 * layout in between, so a text with no such stretch holds no reminder written that way.
 */
function holdsReminderStretch(text: string): boolean {
	const start = text.startsWith(REMINDER_OPEN)
		? 0
		: text.indexOf(`\n${REMINDER_OPEN}`);
	if (start < 0) return false;
	let close = text.indexOf(REMINDER_CLOSE, start);
	while (close >= 0) {
		let at = close + REMINDER_CLOSE.length;
		while (
			at < text.length &&
			(text[at] === " " || text[at] === "\t" || text[at] === "\r")
		)
			at++;
		if (at === text.length || text[at] === "\n") return true;
		close = text.indexOf(REMINDER_CLOSE, at);
	}
	return false;
}

/**
 * Where the blocks in the shape Claude Code writes begin and end, in order: each tag alone on its own line, or a
 * whole line that starts with the opening tag, when the next closing tag ends the line or the line's tags nest as
 * one block. A closing tag alone on its line pairs with the nearest unpaired opening tag alone on its line before
 * it, so a block inside a block goes with the outer one. A tag that a block with its tags on their own lines names
 * mid-line neither ends the block early nor splits it.
 *
 * Each search starts where the last one ended, and a line is read once more at most, so the cost grows with the
 * length of the text, not with the number of tags times that length.
 */
function writtenBlocks(text: string): Array<[number, number]> {
	const spans: Array<[number, number]> = [];
	const open: number[] = [];
	let at = 0;
	let next = text.indexOf(REMINDER_OPEN);
	let close = text.indexOf(REMINDER_CLOSE);
	while (close >= 0) {
		if (next >= 0 && next < close) {
			at = next + REMINDER_OPEN.length;
			if (aloneOnLine(text, next, REMINDER_OPEN)) open.push(next);
			else if (next === 0 || text[next - 1] === "\n") {
				const end = lineEnd(text, next);
				// One closing tag, at the line's end, or tags that nest as one block. Any other line is taken apart
				// tag by tag: it can hold blocks with typed words between them.
				if (
					close === end - REMINDER_CLOSE.length ||
					nestsAsOneBlock(text.slice(next, end))
				) {
					spans.push([next, end]);
					at = end;
				}
			}
		} else {
			at = close + REMINDER_CLOSE.length;
			if (aloneOnLine(text, close, REMINDER_CLOSE)) {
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
	return spans;
}

/**
 * Cut the reminder blocks out of a text, all found on the text as given and cut out together.
 *
 * A block in the shape Claude Code writes goes whole (see `writtenBlocks`). So does an opening tag whose next tag
 * is a closing tag, with the words between. With `nested`, every closing tag pairs with the nearest unpaired
 * opening tag before it instead, and a pair around other pairs goes with all it holds. A one-line block with more
 * opening tags than closing ones is then still open: a closing tag further on, with no opening tag left to pair
 * with, closes it.
 */
function cutReminders(text: string, nested: boolean): string {
	if (!text.includes(REMINDER_CLOSE)) return text;
	const blocks = writtenBlocks(text);
	const spans: Array<[number, number]> = [];
	let block = 0;
	// The opening tags a closing tag can still pair with, nearest last. Unless `nested`, that is at most one: an
	// opening tag with no tag after it yet.
	const open: number[] = [];
	// With `nested`, where each one-line block still open starts, once for every opening tag it leaves unclosed.
	const unclosed: number[] = [];
	let next = text.indexOf(REMINDER_OPEN);
	let close = text.indexOf(REMINDER_CLOSE);
	while (close >= 0) {
		const opening = next >= 0 && next < close;
		let at = opening ? next : close;
		if (block < blocks.length && blocks[block][0] <= at) {
			// A written block goes whole. Its tags pair with nothing outside it, and they still count as tags
			// between an opening tag before the block and a closing tag after it.
			const [start, end] = blocks[block];
			spans.push(blocks[block]);
			at = end;
			block++;
			if (!nested) open.length = 0;
			else if (lineEnd(text, start) === end)
				for (let n = unclosedOnLine(text.slice(start, end)); n > 0; n--)
					unclosed.push(start);
		} else if (opening) {
			if (!nested) open.length = 0;
			open.push(at);
			at += REMINDER_OPEN.length;
		} else {
			at += REMINDER_CLOSE.length;
			const start = open.pop() ?? unclosed.pop();
			if (start !== undefined) {
				// A pair around blocks already found takes their place.
				while (spans.length > 0 && spans[spans.length - 1][0] >= start)
					spans.pop();
				while (unclosed.length > 0 && unclosed[unclosed.length - 1] > start)
					unclosed.pop();
				spans.push([start, at]);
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
 * Two kinds of block go:
 * - a block in the shape Claude Code writes (see `writtenBlocks`), whatever tags its own text names;
 * - an opening tag whose next tag is a closing tag, wherever the two stand, so a block written inside a line goes.
 *
 * Every other tag is kept as text, with the words around it: typed words may mention either tag by name (#1294),
 * in any number and order. Pairing more than that loses typed words. With two opening tags before two closing
 * tags, pairing the outer two takes the words between the closing tags, which is not part of any block when the
 * tags are mentions (#1317). The cost is a block outside the written shape that holds a whole block in its own
 * text: its outer tags stay, with the words beside the inner block. A whole text block of a user message goes
 * through `stripBlockReminders`, which does not pay that cost.
 *
 * Run it once over a text: tags kept as text can stand as a pair in the result, and a second run takes them. That
 * holds at the start of the text as well, so a block cut off before its closing tag passes as typed text; the other
 * choice drops typed words that begin with the tag.
 */
export function stripSystemReminders(text: string): string {
	return cutReminders(text, false);
}

/**
 * True when a text block begins with the opening reminder tag or ends with the closing one, blank edges aside.
 * In every Claude Code request captured so far a reminder was a block of its own, so any other block is taken to
 * hold no reminder, and what its tags enclose stays. The request does not say who wrote a block.
 */
export function hasReminderTagAtEdge(text: string): boolean {
	const body = text.trim();
	return body.startsWith(REMINDER_OPEN) || body.endsWith(REMINDER_CLOSE);
}

/**
 * True when a trimmed text block is laid out as Claude Code lays out a reminder block: its first line is the
 * opening tag alone and its last line is the closing tag alone. Every reminder in the requests captured so far was
 * a block of its own in that layout.
 */
function framedAsReminder(body: string): boolean {
	return (
		body.startsWith(REMINDER_OPEN) &&
		body.endsWith(REMINDER_CLOSE) &&
		aloneOnLine(body, 0, REMINDER_OPEN) &&
		aloneOnLine(body, body.length - REMINDER_CLOSE.length, REMINDER_CLOSE)
	);
}

/**
 * A trimmed text taken apart by its tags, blank edges trimmed again.
 *
 * A text with a line that starts with the opening tag, and a closing tag ending that line or a later one, can hold
 * a reminder in a layout `writtenBlocks` does not know. That reminder's own text can hold whole blocks, and cutting
 * only those would leave it standing between its outer tags. So in such a text every tag pairs by nesting, and a
 * pair goes with all it holds; words outside every pair stay. A text with no such stretch gets the plain strip,
 * which keeps the typed words between tags that are mentions.
 */
function takenApart(body: string): string {
	return cutReminders(body, holdsReminderStretch(body)).trim();
}

/**
 * Strip the reminders from one text block of a user message, and trim its blank edges. For the two callers that
 * hand the result on as the human's words, the adapter and the fork distiller. Both read a message sent as one
 * string as one block: in the captured requests a message whose only block is text is replayed as one string in a
 * later request.
 *
 * A block laid out as a reminder (see `framedAsReminder`) is one reminder and goes whole. A reminder's own text is
 * not escaped, so it can hold either tag alone on a line; taking such a block apart by its tags lets the text
 * beside those tags through as typed words. The block's own first and last lines are the one mark its text cannot
 * move.
 *
 * The cost is a typed block in that layout, which no reading of the text tells apart: a typed message whose first
 * line is the opening tag alone and whose last line is the closing tag alone goes whole, and so do typed lines that
 * stand between two reminders in one block. Before #1315 the adapter dropped such a block for beginning with the
 * tag, and the fork distiller kept the lines between.
 *
 * Any other block is taken apart (see `takenApart`). That covers a block that begins with the opening tag and ends
 * with the closing one in another layout: no captured reminder had it and a typed message did, so a tag left over
 * there stays with the typed words around it. A reminder in such a layout whose own text holds a tag that pairs
 * with nothing lets the text beside that tag through.
 */
export function stripBlockReminders(block: string): string {
	const body = block.trim();
	return framedAsReminder(body) ? "" : takenApart(body);
}

/**
 * Strip the reminders from one text of the newest user message, a block of a list or a whole string, for the
 * request classifier, and trim its blank edges.
 *
 * The text is taken apart by its tags (see `takenApart`) whatever its layout. The classifier looks for a recap or
 * compaction prompt at the start of what is left. A prompt that stands between two reminders in one text is the
 * same text as one reminder whose own text holds a closing tag alone on a line, the prompt's words, and an opening
 * tag alone on a line. Reading that text as one reminder (see `stripBlockReminders`) would send a real recap or
 * compaction request down the wrong route, so the classifier reads it as it did before that rule. In the one
 * compaction request captured, the prompt was the newest message: one string with no tag in it.
 *
 * Left as it was, here and before #1315: a reminder whose own text holds a closing tag alone on a line and then a
 * line that begins with one of those prompts is read as that request.
 */
export function stripRemindersByTag(text: string): string {
	return takenApart(text.trim());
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
		.map((t) => stripRemindersByTag(t))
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
