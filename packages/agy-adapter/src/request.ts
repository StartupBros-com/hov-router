import { refusal } from "./agy-errors";

// biome-ignore lint/suspicious/noExplicitAny: Anthropic request bodies are untyped JSON.
type Body = any;

const INTERRUPT_RE = /^\[Request interrupted by user[^\]]*\]$/;
const WRAPPER_RE =
	/^<(system-reminder|local-command-caveat|command-name|command-message|command-args|local-command-stdout|local-command-stderr|bash-input|bash-stdout|bash-stderr|user-memory-input)>/;

export function stripReminders(t: string): string {
	let out = t;
	for (;;) {
		const a = out.indexOf("<system-reminder>");
		if (a < 0) return out;
		const b = out.indexOf("</system-reminder>", a);
		if (b < 0) return out.slice(0, a);
		out = out.slice(0, a) + out.slice(b + "</system-reminder>".length);
	}
}

// With ultracode on, Claude Code attaches its bundled workflow-authoring skill to every user turn as a separate
// text block (17,036 characters in 2.1.339). agy cannot run Claude Code workflows and keeps every copy in its own
// session, so the attachment is dropped unless the user typed /workflow-authoring in the same message.
// Claude Code puts a loaded-skill block before the attachment that names the skill without a slash
// (`<command-name>workflow-authoring</command-name>` and `<skill-format>true</skill-format>`, 2.1.336 to 2.1.340);
// only a typed command carries the slash, so the slash is what marks the skill as asked for.
const WORKFLOW_SKILL_HEAD = "# Workflow authoring reference";
const TYPED_WORKFLOW_SKILL =
	/<command-name>\/workflow-authoring<\/command-name>/;

/** The human-typed text parts of one user message, and how many machine attachments were dropped from it. */
export function humanParts(content: Body): {
	parts: string[];
	dropped: number;
} {
	const texts: string[] =
		typeof content === "string"
			? [content]
			: (content as Body[])
					.filter((b) => b.type === "text")
					.map((b) => String(b.text));
	const typedWorkflow = texts.some((t) => TYPED_WORKFLOW_SKILL.test(t));
	let dropped = 0;
	const parts = texts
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
	const { parts, dropped } = humanParts(blocks);
	// Pure tool_result turns (or tool_result at idx 0 with no prior model) must fail closed.
	// When a user switches /model into Antigravity after another model errored mid-tool-loop (e.g. 402/429),
	// Claude Code merges the new human text into the unanswered tool_result user message; admit it so the
	// handoff digest carries those tool results along with the prior assistant's tool_use.
	if (
		mergedToolResults.length > 0 &&
		(idx === 0 || (parts.length === 0 && images.length === 0))
	)
		throw refusal(
			"tool_result in the newest user message; this route never issues tool_use",
		);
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
// advisor line) as a user turn, so it passes isMainThread. On 2026-12-08 one reached agy while its ask_question card
// was pending and became the card's answers. The wording sits behind a Claude Code feature flag, so only the opening
// sentence is matched at the start of a text block (including when merged after an undelivered failed turn): a user
// who quotes it mid-message still reaches the agent.
const RECAP_HEAD = "The user stepped away and is coming back.";
export const isRecap = (parts: string[]) =>
	parts.some((p) => p.startsWith(RECAP_HEAD));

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
	let parts = humanParts(content).parts;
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

export function systemText(body: Body): string {
	const s = body.system;
	if (typeof s === "string") return s;
	if (Array.isArray(s)) return s.map((b: Body) => b.text ?? "").join("\n");
	return "";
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

// Claude Code's /compact and auto-compaction send a main-thread-shaped request whose "user" text is this
// instruction (seen twice in the 2026-12-06 fixture run). It is machine-written and must never reach the agent.
export const isCompaction = (human: string) =>
	human.startsWith(
		"CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.",
	) ||
	human.includes(
		"Your task is to create a detailed summary of the conversation",
	);

/**
 * Returns the cleaned continuation text from messages[0] when it carries Claude Code's post-compaction
 * continuation summary, or null otherwise. Used to detect compaction that happened while routed to another
 * model (remote compaction) even when subsequent turns bring idx back to or past lastUserIndex.
 */
export function compactionContinuationText(messages: Body[]): string | null {
	if (!Array.isArray(messages) || messages.length === 0) return null;
	const first = messages[0];
	if (!first || first.role !== "user") return null;
	const raw =
		typeof first.content === "string"
			? first.content
			: Array.isArray(first.content)
				? first.content
						.filter(
							(b: Body) => b?.type === "text" && typeof b.text === "string",
						)
						.map((b: Body) => b.text)
						.join("\n")
				: "";
	const clean = stripReminders(raw).trim();
	if (!clean) return null;
	const matches =
		clean.startsWith(
			"This session is being continued from a previous conversation",
		) ||
		(clean.includes("<analysis>") && clean.includes("<summary>")) ||
		(clean.includes("Antigravity session:") &&
			clean.includes("Its context is unchanged by this compaction"));
	return matches ? clean : null;
}

/**
 * True when messages[0] carries Claude Code's post-compaction continuation summary. Used to distinguish
 * compaction that happened while routed to another model (remote compaction) from a user rewind/edit.
 */
export function hasCompactionContinuation(messages: Body[]): boolean {
	return compactionContinuationText(messages) !== null;
}

export const isTitle = (b: Body) =>
	b.output_config?.format?.type === "json_schema" &&
	b.output_config.format.schema?.properties?.title &&
	!(b.tools?.length > 0);

const BILLING_PREFIX = "x-anthropic-billing-header:";

/** Fields of Claude Code's billing line, which it sends as the first system block (and may send as a header). */
function billingFields(headers: Headers, b: Body): Map<string, string> {
	const lines = systemText(b)
		.split("\n")
		.filter((l) => l.toLowerCase().startsWith(BILLING_PREFIX))
		.map((l) => l.slice(BILLING_PREFIX.length));
	const header = headers.get("x-anthropic-billing-header");
	if (header) lines.push(header);
	const fields = new Map<string, string>();
	for (const line of lines)
		for (const field of line.split(";")) {
			const eq = field.indexOf("=");
			if (eq > 0)
				fields.set(
					field.slice(0, eq).trim().toLowerCase(),
					field
						.slice(eq + 1)
						.trim()
						.toLowerCase(),
				);
		}
	return fields;
}

/** Claude Code's entrypoint (`cli` interactive, `sdk-cli` for `claude -p`), for the request log. */
export const entrypoint = (headers: Headers, b: Body) =>
	billingFields(headers, b).get("cc_entrypoint") ?? null;

// Claude Code marks every request a subagent sends: the x-claude-code-agent-id header (x-claude-code-parent-agent-id
// for a nested one) and cc_is_subagent=true on its billing line. A main thread carries neither, interactive or
// headless. The identity line cannot tell them apart: a headless main thread and every subagent both open with the
// Agent SDK line. The Router's own subagent test reads the same markers (packages/proxy/src/claude-code-request.ts).
export function isSubagent(headers: Headers, b: Body): boolean {
	if (
		headers.get("x-claude-code-agent-id")?.trim() ||
		headers.get("x-claude-code-parent-agent-id")?.trim()
	)
		return true;
	return billingFields(headers, b).get("cc_is_subagent") === "true";
}

export const isMainThread = (b: Body, headers: Headers) =>
	Array.isArray(b.tools) &&
	b.tools.length > 0 &&
	!b.output_config?.format &&
	!isSubagent(headers, b);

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
