import {
	CLAUDE_CODE_RECAP_PREFIX,
	claudeCodeSystemText,
	extractClaudeCodeEntrypoint,
	isClaudeCodeCompactionText,
	isClaudeCodeMainThreadRequest,
	isClaudeCodeRecapText,
	isClaudeCodeSubagentRequest,
	isClaudeCodeTitleRequest,
	stripSystemReminders,
} from "@hov-router/core";
import { refusal } from "./agy-errors";

// biome-ignore lint/suspicious/noExplicitAny: Anthropic request bodies are untyped JSON.
type Body = any;

const INTERRUPT_RE = /^\[Request interrupted by user[^\]]*\]$/;
const WRAPPER_RE =
	/^<(system-reminder|local-command-caveat|command-name|command-message|command-args|local-command-stdout|local-command-stderr|bash-input|bash-stdout|bash-stderr|user-memory-input)>/;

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
 * Returns the cleaned text of the newest compaction continuation block inside one user message,
 * or null if the message carries no continuation block.
 */
export function compactionContinuationInMessage(msg: Body): string | null {
	if (!msg || msg.role !== "user") return null;
	const texts = rawTextBlocks(msg.content);
	for (let i = texts.length - 1; i >= 0; i--) {
		if (isCompactionContinuationBlock(texts[i])) {
			return stripReminders(texts[i]).trim();
		}
	}
	return null;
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
			.filter(
				(t) => !WRAPPER_RE.test(t.trimStart()) && !INTERRUPT_RE.test(t.trim()),
			)
			.map((t) => stripReminders(t).trim())
			.filter(Boolean);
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
	// Mid-turn auto-compact resumes with only a continuation block and no new user prompt; send a short
	// continuation nudge rather than refusing with 409 or dumping the entire summary as a prompt.
	const parts =
		strippedCompaction &&
		extractedParts.length === 0 &&
		images.length === 0 &&
		mergedToolResults.length === 0
			? ["Continue from where we left off."]
			: extractedParts;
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
	};
}

// Claude Code's away summary forks the main thread and appends this instruction (then, with the advisor on, an
// advisor line) as a user turn, so it passes isMainThread. Shared with @hov-router/core/claude-code-wire so Router
// side-request routing and adapter local fallbacks stay identical.
const RECAP_HEAD = CLAUDE_CODE_RECAP_PREFIX;
export const isRecap = (parts: string[]) => parts.some(isClaudeCodeRecapText);

const RECAP_ASK_WORDS = 18;
const RECAP_REPLY_WORDS = 16;
const TRIVIAL_CONTINUATION_RE =
	/^(?:continue|go|go ahead|proceed|yes|y|ok|okay|sure|retry|try again|resume|keep going|do it|\d+)[.!?]*$/i;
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
