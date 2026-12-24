import {
	CLAUDE_CODE_RECAP_PREFIX,
	claudeCodeSystemText,
	extractClaudeCodeEntrypoint,
	hasReminderTagAtEdge,
	isClaudeCodeCompactionText,
	isClaudeCodeMainThreadRequest,
	isClaudeCodeRecapText,
	isClaudeCodeSubagentRequest,
	isClaudeCodeTitleRequest,
	stripBlockReminders,
	stripSystemReminders,
} from "@hov-router/core";
import { refusal } from "./agy-errors";

// biome-ignore lint/suspicious/noExplicitAny: Anthropic request bodies are untyped JSON.
type Body = any;

const INTERRUPT_RE = /^\[Request interrupted by user[^\]]*\]$/;
const WRAPPER_TAGS = [
	"local-command-caveat",
	"command-name",
	"command-message",
	"command-args",
	"local-command-stdout",
	"local-command-stderr",
	"bash-input",
	"bash-stdout",
	"bash-stderr",
	"user-memory-input",
];
const WRAPPER_RE = new RegExp(`^<(system-reminder|${WRAPPER_TAGS.join("|")})>`);

// The same wrappers without `system-reminder`, for a block that has been through `withoutReminders`: a block that
// carries a reminder and typed words keeps the typed words, a typed mention of the tag survives, and another wrapper
// behind a reminder block is still seen at the start of what is left.
const NON_REMINDER_WRAPPER_RE = new RegExp(`^<(${WRAPPER_TAGS.join("|")})>`);

export const stripReminders = (t: string): string => stripSystemReminders(t);

// With ultracode on, Claude Code attaches its bundled workflow-authoring skill to every user turn as a separate
// text block (17,036 characters in 2.1.339). agy cannot run Claude Code workflows and keeps every copy in its own
// session, so the attachment is dropped unless the user typed /workflow-authoring in the same message.
// Claude Code puts a loaded-skill block before the attachment that names the skill without a slash
// (`<command-name>workflow-authoring</command-name>` and `<skill-format>true</skill-format>`, 2.1.336 to 2.1.340);
// only a typed command carries the slash, so the slash is what marks the skill as asked for.
const WORKFLOW_SKILL_HEAD = "# Workflow authoring reference";
const TYPED_WORKFLOW_SKILL =
	/<command-name>\/workflow-authoring<\/command-name>/;

const ARTIFACT_AUTHORSHIP_PREAMBLE_RE =
	/^<artifact-content-authored-by-others\s*\/>\s*(?:The summarized conversation included Artifact content[^\n]*\n+)?/i;
const COMPACTION_REPLAY_HEADER_RE =
	/^<system-reminder>\s*This conversation was compacted\.\s*What follows are the user's earlier messages\b/i;

/**
 * Anchored detector for a single Claude Code post-compaction continuation text block.
 * Handles the optional `<artifact-content-authored-by-others/>` preamble ahead of
 * `"This session is being continued from a previous conversation"`, `<analysis>`+`<summary>`,
 * and legacy adapter compaction stubs. A human prompt quoting the phrase mid-sentence returns false.
 */
export function isCompactionContinuationBlock(text: string): boolean {
	if (WRAPPER_RE.test(text.trimStart())) return false;
	const clean = stripReminders(text).trim();
	if (!clean) return false;
	const body = clean.replace(ARTIFACT_AUTHORSHIP_PREAMBLE_RE, "").trimStart();
	return (
		body.startsWith(
			"This session is being continued from a previous conversation",
		) ||
		(body.includes("<analysis>") && body.includes("<summary>")) ||
		(body.includes("Antigravity session:") &&
			body.includes("Its context is unchanged by this compaction"))
	);
}

function rawTextBlocks(content: Body): string[] {
	if (typeof content === "string") return [content];
	if (!Array.isArray(content)) return [];
	return content
		.filter((b: Body) => b?.type === "text" && typeof b.text === "string")
		.map((b: Body) => String(b.text));
}

/**
 * Returns the newest compaction continuation block inside one user message as it was sent, reminders and all,
 * or null if the message carries no continuation block. For a caller that hands the block on to `humanParts`,
 * which strips it: a text is stripped once, and a second strip takes words the first one kept.
 */
export function compactionContinuationBlockInMessage(msg: Body): string | null {
	if (!msg || msg.role !== "user") return null;
	const texts = rawTextBlocks(msg.content);
	for (let i = texts.length - 1; i >= 0; i--) {
		if (isCompactionContinuationBlock(texts[i])) return texts[i];
	}
	return null;
}

/**
 * Returns the cleaned text of the newest compaction continuation block inside one user message,
 * or null if the message carries no continuation block.
 */
export function compactionContinuationInMessage(msg: Body): string | null {
	const block = compactionContinuationBlockInMessage(msg);
	return block === null ? null : stripReminders(block).trim();
}

/**
 * One text block of a user message without the reminders Claude Code wrote into it, blank edges trimmed.
 *
 * In every Claude Code request captured so far (all from `claude -p`) a reminder was a text block of its own. So a
 * block that neither begins with the opening tag nor ends with the closing one is taken to hold no reminder: what
 * stands between its tags is a note pasted from a log, or a sentence that names both tags. It stays as sent, tags
 * and all, because stripping it takes the words between the tags (#1317). If Claude Code ever puts a reminder
 * between other text in one block, that reminder reaches the agent.
 *
 * Two kinds of block are stripped. One has a tag at an edge: it is a reminder, or a reminder next to typed words.
 * The request does not say who wrote a block, so typed text laid out like a reminder at that edge goes like one
 * (see `stripBlockReminders`). A block that is one reminder, its first line the opening tag alone and its last line
 * the closing tag alone, goes whole whatever tags its own text holds: none of it reaches the agent. A message sent
 * as one string counts as one block here, as it did before #1315, when the adapter dropped any string that began
 * with the tag. The other kind is the compaction summary, which Claude Code writes itself and which can hold a
 * reminder between its own words.
 */
function withoutReminders(block: string): string {
	if (isCompactionContinuationBlock(block)) return stripReminders(block).trim();
	if (hasReminderTagAtEdge(block)) return stripBlockReminders(block);
	return block.trim();
}

/** The human-typed text parts of one user message, and how many machine attachments were dropped from it. */
export function humanParts(
	content: Body,
	opts?: { stripCompactionContext?: boolean },
): {
	parts: string[];
	dropped: number;
	strippedCompaction: boolean;
} {
	const texts = rawTextBlocks(content);
	const typedWorkflow = texts.some((t) => TYPED_WORKFLOW_SKILL.test(t));
	const hasReplayHeader = texts.some((t) =>
		COMPACTION_REPLAY_HEADER_RE.test(t.trimStart()),
	);
	let lastContIdx = -1;
	for (let i = texts.length - 1; i >= 0; i--) {
		if (isCompactionContinuationBlock(texts[i])) {
			lastContIdx = i;
			break;
		}
	}

	const cleanSlice = (
		slice: string[],
	): { parts: string[]; dropped: number } => {
		let dropped = 0;
		const parts = slice
			.filter((t) => {
				if (typedWorkflow || !t.trimStart().startsWith(WORKFLOW_SKILL_HEAD))
					return true;
				dropped++;
				return false;
			})
			.map((t) => withoutReminders(t))
			.filter(
				(t) =>
					Boolean(t) &&
					!NON_REMINDER_WRAPPER_RE.test(t) &&
					!INTERRUPT_RE.test(t),
			);
		return { parts, dropped };
	};

	if (lastContIdx >= 0) {
		if (opts?.stripCompactionContext) {
			// Shapes A & C: new user prompt appears after the continuation block (drop replayed prompts, prior failed
			// prompts, and the continuation summary itself).
			const after = cleanSlice(texts.slice(lastContIdx + 1));
			if (after.parts.length > 0) {
				return {
					parts: after.parts,
					dropped: after.dropped,
					strippedCompaction: true,
				};
			}
			// Shape B (preservedSegment auto-compact): `[newUserPrompt, continuationBlock]` with no replay header.
			if (!hasReplayHeader) {
				const before = cleanSlice(texts.slice(0, lastContIdx));
				if (before.parts.length > 0) {
					return {
						parts: before.parts,
						dropped: before.dropped,
						strippedCompaction: true,
					};
				}
			}
			return { parts: [], dropped: after.dropped, strippedCompaction: true };
		}
		// Handoff digest mode: drop raw replayed earlier user messages ahead of the summary when a replay header
		// is present, while keeping the compaction continuation block itself.
		if (hasReplayHeader) {
			const kept = cleanSlice(texts.slice(lastContIdx));
			return {
				parts: kept.parts,
				dropped: kept.dropped,
				strippedCompaction: false,
			};
		}
	}

	const cleaned = cleanSlice(texts);
	return {
		parts: cleaned.parts,
		dropped: cleaned.dropped,
		strippedCompaction: false,
	};
}

export interface PromptImage {
	data: string;
	mimeType: string;
}

/**
 * Claude Code continuing on its own, with no human text: after a max_tokens stop it appends a user message holding only
 * an "Output token limit hit" reminder (output-limit); when it compacts first, the newest user message holds the
 * continuation summary instead, with or without that reminder (compaction).
 */
export type ResumeKind = "output-limit" | "compaction";

const OUTPUT_LIMIT_REMINDER_RE =
	/^<system-reminder>\s*Output token limit hit\b/;
export const CONTINUE_PROMPT = "Continue from where we left off.";

const ALLOWED_IMAGE_MIME_TYPES = new Set([
	"image/png",
	"image/jpeg",
	"image/gif",
	"image/webp",
]);

function extractImages(blocks: Body[]): PromptImage[] {
	const images: PromptImage[] = [];
	for (const b of blocks) {
		if (b.type !== "image") continue;
		const src = b.source;
		if (!src || typeof src !== "object" || src.type !== "base64")
			throw refusal(
				`only base64 image sources are supported on the Antigravity route (got ${String(src?.type ?? "missing")})`,
			);
		const mimeType =
			typeof src.media_type === "string"
				? src.media_type.trim().toLowerCase()
				: "";
		if (!ALLOWED_IMAGE_MIME_TYPES.has(mimeType))
			throw refusal(
				`unsupported image media type '${mimeType || "(empty)"}' on the Antigravity route (supported: ${[...ALLOWED_IMAGE_MIME_TYPES].join(", ")})`,
			);
		const data = typeof src.data === "string" ? src.data.trim() : "";
		if (!data) throw refusal("image block has empty base64 data");
		images.push({ data, mimeType });
	}
	return images;
}

export function newestHuman(messages: Body[]): {
	idx: number;
	human: string;
	parts: string[];
	images: PromptImage[];
	mergedToolResults: Body[];
	prevAssistant: string;
	droppedAttachments: number;
	resume: ResumeKind | null;
} {
	let idx = -1;
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i].role === "user") {
			idx = i;
			break;
		}
	}
	if (idx < 0) throw refusal("no user message");
	const c = messages[idx].content;
	const blocks: Body[] =
		typeof c === "string" ? [{ type: "text", text: c }] : c;
	const mergedToolResults = blocks.filter((b) => b.type === "tool_result");
	const unsupported = blocks.filter(
		(b) => b.type !== "text" && b.type !== "image" && b.type !== "tool_result",
	);
	if (unsupported.length > 0)
		throw refusal(
			`unsupported block types in the user message: ${[...new Set(unsupported.map((b) => b.type))].join(", ")}`,
		);
	const images = extractImages(blocks);
	const {
		parts: extractedParts,
		dropped,
		strippedCompaction,
	} = humanParts(blocks, { stripCompactionContext: true });
	// Pure tool_result turns (or tool_result at idx 0 with no prior model) must fail closed.
	// When a user switches /model into Antigravity after another model errored mid-tool-loop (e.g. 402/429),
	// Claude Code merges the new human text into the unanswered tool_result user message; admit it so the
	// handoff digest carries those tool results along with the prior assistant's tool_use.
	if (
		mergedToolResults.length > 0 &&
		(idx === 0 || (extractedParts.length === 0 && images.length === 0))
	)
		throw refusal(
			"tool_result in the newest user message; this route never issues tool_use",
		);
	// Claude Code continuing on its own carries no human text: after a compaction only the continuation block, after a
	// max_tokens stop only the "Output token limit hit" reminder. The caller attaches it to the turn still running;
	// when none runs (after a restart, or when agy itself stopped on max_tokens) a short nudge is sent instead of a 409
	// or the whole summary. Any other reminder-only message stays without parts and is refused.
	const bare =
		extractedParts.length === 0 &&
		images.length === 0 &&
		mergedToolResults.length === 0;
	const resume: ResumeKind | null = !bare
		? null
		: strippedCompaction
			? "compaction"
			: blocks.some(
						(b) =>
							b.type === "text" &&
							typeof b.text === "string" &&
							OUTPUT_LIMIT_REMINDER_RE.test(b.text.trimStart()),
					)
				? "output-limit"
				: null;
	const parts = resume ? [CONTINUE_PROMPT] : extractedParts;
	let prevAssistant = "";
	for (let i = idx - 1; i >= 0; i--) {
		if (messages[i].role === "assistant") {
			const ac = messages[i].content;
			prevAssistant =
				typeof ac === "string"
					? ac
					: (ac as Body[])
							.filter((b) => b.type === "text")
							.map((b) => b.text)
							.join("\n");
			break;
		}
	}
	return {
		idx,
		human: parts.join("\n\n"),
		parts,
		images,
		mergedToolResults,
		prevAssistant,
		droppedAttachments: dropped,
		resume,
	};
}

// Claude Code's away summary forks the main thread and appends this instruction (then, with the advisor on, an
// advisor line) as a user turn, so it passes isMainThread. Shared with @hov-router/core/claude-code-wire so Router
// side-request routing and adapter local fallbacks stay identical.
const RECAP_HEAD = CLAUDE_CODE_RECAP_PREFIX;
export const isRecap = (parts: string[]) => parts.some(isClaudeCodeRecapText);

const RECAP_ASK_WORDS = 18;
const RECAP_REPLY_WORDS = 16;
const CONTINUE_WORDS =
	"continue|go|go ahead|proceed|yes|y|ok|okay|sure|retry|try again|resume|keep going|keep watching|do it";
const TRIVIAL_CONTINUATION_RE = new RegExp(
	`^(?:${CONTINUE_WORDS}|\\d+)[.!?]*$`,
	"i",
);
// No digits: a number answers a permission card.
const CONTINUE_RE = new RegExp(`^(?:${CONTINUE_WORDS})[.!?]*$`, "i");

/** A typed message that only says to go on ("continue", "keep going"): it attaches to a turn that is still running. */
export const isContinuation = (parts: readonly string[]): boolean =>
	parts.length > 0 && parts.every((p) => CONTINUE_RE.test(p.trim()));
const SYNTHETIC_API_ERROR_RE = /^API Error:\s*\d{3}\b/i;

/** The lines outside fenced code blocks: the adapter shows edits and command output in fences. */
function outsideFences(lines: string[]): string[] {
	const out: string[] = [];
	let fence = 0;
	for (const l of lines) {
		const run = /^\s*(`{3,})/.exec(l)?.[1].length ?? 0;
		if (fence === 0 && run > 0) fence = run;
		else if (fence > 0 && run >= fence && l.trim() === "`".repeat(run))
			fence = 0;
		else if (fence === 0) out.push(l);
	}
	return out;
}

/** Strip markdown links, emphasis/code markers, and stacked heading/list/ordinal prefixes (e.g. "### 1. **Title**"). */
function cleanLine(line: string): string {
	let s = line
		.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/\*\*|__|`/g, "")
		.trim();
	for (;;) {
		const next = s
			.replace(/^(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)/, "")
			.trimStart();
		if (next === s) break;
		s = next;
	}
	return s.trim();
}

/** One line of plain text: no status lines or fenced blocks, and no markdown markup (heading and list markers, bold,
 * code, links). */
function plain(text: string): string {
	return outsideFences(text.split("\n"))
		.filter((l) => !l.trimStart().startsWith("›"))
		.map(cleanLine)
		.filter(Boolean)
		.join(" ")
		.replace(/\s+/g, " ")
		.trim();
}

/** Extract the first substantive sentence without splitting on bare ordinals ("1.") or 1-2 word stubs. */
function firstSentence(text: string): string {
	if (!text) return "";
	const boundary = /([.!?])\s+/g;
	for (let m = boundary.exec(text); m !== null; m = boundary.exec(text)) {
		const end = m.index + m[1].length;
		const head = text.slice(0, end).trim();
		if (/(?:^|\s)(?:\d+|[A-Za-z])\.$/.test(head)) continue;
		if (head.split(/\s+/).filter(Boolean).length < 3) continue;
		return head;
	}
	return text;
}

function firstWords(text: string, n: number): string {
	const words = text.split(" ").filter(Boolean);
	const cut = words.slice(0, n).join(" ");
	if (words.length > n) return `${cut}…`;
	return /[.!?…:]$/.test(cut) ? cut : `${cut}.`;
}

/** Collapse consecutive duplicate text blocks (e.g. repeated merged "continue" retries). */
function dedupeAdjacent(parts: string[]): string[] {
	const out: string[] = [];
	let prev = "";
	for (const p of parts) {
		const norm = p.replace(/\s+/g, " ").trim().toLowerCase();
		if (!norm || norm === prev) continue;
		prev = norm;
		out.push(p);
	}
	return out;
}

function extractUserPlain(content: Body, beforeRecapOnly: boolean): string {
	let parts = humanParts(content, { stripCompactionContext: true }).parts;
	if (beforeRecapOnly) {
		const recapAt = parts.findIndex((p) => p.startsWith(RECAP_HEAD));
		parts = recapAt >= 0 ? parts.slice(0, recapAt) : [];
	}
	const deduped = dedupeAdjacent(parts);
	const substantive = deduped.filter(
		(p) => !TRIVIAL_CONTINUATION_RE.test(plain(p)),
	);
	return plain((substantive.length ? substantive : deduped).join(" "));
}

function extractAssistantText(content: Body): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((b: Body) => b?.type === "text" && typeof b.text === "string")
		.map((b: Body) => b.text)
		.join("\n");
}

/**
 * A recap under 40 words assembled from the request's own conversation: the newest substantive human request (walking
 * past repeated "continue" retries, and including any unanswered prompt merged ahead of the recap at idx) and the
 * opening of the last real assistant reply (skipping synthetic API Error turns). Nothing is sent to the agent, so a
 * pending permission card stays pending.
 */
export function recapText(
	messages: Body[],
	idx: number,
	prevAssistant: string,
): string {
	let asked = "";
	let fallbackAsked = "";
	const considerAsk = (text: string) => {
		if (!text) return;
		if (!fallbackAsked) fallbackAsked = text;
		if (!asked && !TRIVIAL_CONTINUATION_RE.test(text)) asked = text;
	};
	if (idx >= 0 && idx < messages.length && messages[idx]?.role === "user") {
		considerAsk(extractUserPlain(messages[idx].content, true));
	}
	for (let i = idx - 1; i >= 0 && !asked; i--) {
		if (messages[i]?.role === "user") {
			considerAsk(extractUserPlain(messages[i].content, false));
		}
	}
	const chosenAsk = asked || fallbackAsked;

	let replyPlain = "";
	for (let i = idx - 1; i >= 0 && !replyPlain; i--) {
		if (messages[i]?.role !== "assistant") continue;
		const candidate = plain(extractAssistantText(messages[i].content));
		if (!candidate || SYNTHETIC_API_ERROR_RE.test(candidate)) continue;
		replyPlain = candidate;
	}
	if (!replyPlain) {
		const fallbackReply = plain(prevAssistant);
		if (fallbackReply && !SYNTHETIC_API_ERROR_RE.test(fallbackReply))
			replyPlain = fallbackReply;
	}
	const replyStart = firstSentence(replyPlain);

	const pieces = [
		chosenAsk && `Last request: ${firstWords(chosenAsk, RECAP_ASK_WORDS)}`,
		replyStart &&
			`Antigravity's last reply: ${firstWords(replyStart, RECAP_REPLY_WORDS)}`,
	].filter(Boolean);
	return pieces.length
		? pieces.join(" ")
		: "Nothing has been sent to Antigravity in this conversation yet.";
}

export const systemText = (body: Body): string => claudeCodeSystemText(body);

// Anthropic's estimate for a ~1.15 megapixel image; base64 length would count an image about 30 times over.
const IMAGE_TOKENS = 1600;

function contentChars(c: Body): number {
	if (typeof c === "string") return c.length;
	if (!Array.isArray(c)) return 0;
	let n = 0;
	for (const b of c) {
		if (b?.type === "text") n += String(b.text ?? "").length;
		else if (b?.type === "thinking") n += String(b.thinking ?? "").length;
		else if (b?.type === "tool_use") n += JSON.stringify(b.input ?? {}).length;
		else if (b?.type === "tool_result") n += contentChars(b.content);
		else if (b?.type === "image" || b?.type === "document")
			n += IMAGE_TOKENS * 4;
	}
	return n;
}

/**
 * The size of the request Claude Code sent, in tokens at 4 characters each: its system prompt, tool definitions and
 * messages. Reported as input_tokens so Claude Code measures its own history (see messageEnd).
 */
export function estimateRequestTokens(body: Body): number {
	let chars = systemText(body).length;
	if (Array.isArray(body?.tools)) chars += JSON.stringify(body.tools).length;
	if (Array.isArray(body?.messages))
		for (const m of body.messages) chars += contentChars(m?.content);
	return Math.ceil(chars / 4);
}

/** The project folder Claude Code reports in its environment block. */
export function projectDir(body: Body): string | null {
	const texts = [
		systemText(body),
		...(body.messages ?? [])
			.filter((m: Body) => m.role === "system")
			.map((m: Body) =>
				typeof m.content === "string"
					? m.content
					: m.content.map((b: Body) => b.text ?? "").join("\n"),
			),
	];
	for (const t of texts) {
		const m = /Primary working directory: (.+)/.exec(t);
		if (m) return m[1].trim();
	}
	return null;
}

// Claude Code's /compact and auto-compaction send a main-thread-shaped fork whose newest user text block starts with
// an anchored compaction instruction. Shared with @hov-router/core/claude-code-wire so mid-sentence human quotes stay
// main_turn while merged failed-turn + compaction blocks still match locally when sideRequests is unset.
export const isCompaction = (input: string | readonly string[]) =>
	typeof input === "string"
		? isClaudeCodeCompactionText(input)
		: input.some(isClaudeCodeCompactionText);

/**
 * Returns the cleaned text of the newest post-compaction continuation block across user messages,
 * or null if none is present. Scanning newest-to-oldest handles both full `/compact` at `messages[0]`
 * (including multi-block replay shapes) and `preservedSegment` compactions at `messages[idx > 0]`
 * while keeping `contSig` stable across subsequent turns.
 */
export function compactionContinuationText(messages: Body[]): string | null {
	if (!Array.isArray(messages) || messages.length === 0) return null;
	for (let i = messages.length - 1; i >= 0; i--) {
		const found = compactionContinuationInMessage(messages[i]);
		if (found) return found;
	}
	return null;
}

/**
 * True when messages[0] carries Claude Code's post-compaction continuation summary. Used to distinguish
 * compaction that happened while routed to another model (remote compaction) from a user rewind/edit.
 */
export function hasCompactionContinuation(messages: Body[]): boolean {
	return compactionContinuationText(messages) !== null;
}

export const isTitle = (b: Body): boolean => isClaudeCodeTitleRequest(b);

/** Claude Code's entrypoint (`cli` interactive, `sdk-cli` for `claude -p`), for the request log. */
export const entrypoint = (headers: Headers, b: Body): string | null =>
	extractClaudeCodeEntrypoint(headers, b);

// Shared wire-level classifiers live in @hov-router/core/claude-code-wire so
// Router side-request routing and adapter admission never drift.
export const isSubagent = (headers: Headers, b: Body): boolean =>
	isClaudeCodeSubagentRequest(headers, b);

export const isMainThread = (b: Body, headers: Headers): boolean =>
	isClaudeCodeMainThreadRequest(b, headers);

export function titleFromRequest(body: Body): string {
	const first = body.messages?.[0]?.content;
	const raw =
		typeof first === "string"
			? first
			: (first ?? []).map((b: Body) => b.text ?? "").join("\n");
	const inner = /<session>\n?([\s\S]*?)\n?<\/session>/.exec(raw)?.[1] ?? raw;
	const words = inner
		.replace(/[^\p{L}\p{N}\s-]/gu, " ")
		.split(/\s+/)
		.filter(Boolean)
		.slice(0, 6)
		.join(" ");
	return words || "Antigravity session";
}
