/**
 * Safe request distiller for Claude Code main-thread stateless forks
 * (`fork_recap` and `fork_compact`) when Router's `sideRequests` policy
 * reroutes them away from an adapter-backed route (#1216, #1223).
 *
 * Keeps `system` billing header + Claude Code identity intact, strips `tools`
 * and `tool_choice`, flattens historical tool blocks into concise plain-text
 * receipts so Anthropic/Codex/OpenAI upstreams never 400 on tool blocks
 * without `tools`, strips `clear_thinking_*` edits, `thinking`, and
 * `output_config.effort` on both `fork_recap` and `fork_compact` (preventing
 * cross-provider 400s and thinking-budget starvation of compaction outputs),
 * applies recency-aware tiered tool limits for `fork_compact`, preserves
 * omitted mid-session human directives when budgeting long histories, and
 * preserves `PreCompact` hook instructions verbatim.
 */

import { stripBlockReminders } from "./claude-code-wire";

export type DistillableForkKind = "fork_recap" | "fork_compact";

export const FORK_RECAP_MAX_CHARS = 60_000;
export const FORK_COMPACT_MAX_CHARS = 520_000;
export const FORK_COMPACT_RECENT_MESSAGES = 16;

interface ToolDistillLimits {
	readonly inputMax: number;
	readonly outputMax: number;
	readonly errorMax: number;
}

const RECAP_TOOL_LIMITS: ToolDistillLimits = {
	inputMax: 180,
	outputMax: 400,
	errorMax: 800,
};

const COMPACT_OLDER_TOOL_LIMITS: ToolDistillLimits = {
	inputMax: 300,
	outputMax: 800,
	errorMax: 1_600,
};

const COMPACT_RECENT_TOOL_LIMITS: ToolDistillLimits = {
	inputMax: 600,
	outputMax: 2_400,
	errorMax: 3_200,
};

const GOAL_ANCHOR_MAX_CHARS = 4_000;
const OMITTED_DIRECTIVES_MAX_CHARS = 16_000;
const OMITTED_DIRECTIVE_SOURCE_MAX_CHARS = 4_000;
const OMITTED_DIRECTIVE_ITEM_MAX_CHARS = 400;

const WRAPPER_PREFIX_RE =
	/^<(local-command-caveat|command-name|command-message|command-args|local-command-stdout|local-command-stderr|bash-input|bash-stdout|bash-stderr|user-memory-input|task-notification)>/;

type JsonObject = Record<string, unknown>;

interface DistilledMessage {
	role: string;
	content: unknown;
}

interface AnnotatedDistilledMessage {
	message: DistilledMessage;
	/** User-role material, not proof the person authored or approved it. */
	userRoleText: string;
}

export interface ForkDistillOptions {
	/** Override character budget (defaults to 60K for fork_recap, 520K for fork_compact). */
	maxChars?: number;
	/** Serialized UTF-8 allowance after accounting for the envelope and output. */
	maxMessageBytes?: number;
}

export interface ForkDistillResult {
	kind: DistillableForkKind;
	flattenedToolBlocks: number;
	strippedThinkingBlocks: number;
	omittedMessages: number;
	preservedOmittedUserDirectives: number;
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

function positiveIntField(
	obj: JsonObject,
	keys: readonly string[],
): number | null {
	for (const key of keys) {
		const v = obj[key];
		if (typeof v === "number" && Number.isInteger(v) && v >= 0) return v;
	}
	return null;
}

function summarizeToolInput(input: unknown, maxChars: number): string {
	if (!isPlainObject(input)) return "";
	for (const pathKey of ["file_path", "path", "Path"] as const) {
		const rawPath = input[pathKey];
		if (typeof rawPath === "string" && rawPath.trim()) {
			let detail = rawPath.replace(/\s+/g, " ").trim();
			const startLine = positiveIntField(input, ["StartLine", "offset"]);
			const endLine = positiveIntField(input, ["EndLine"]);
			const limit = positiveIntField(input, ["limit"]);
			if (startLine !== null && endLine !== null && endLine >= startLine) {
				detail = `${detail}:${startLine}-${endLine}`;
			} else if (startLine !== null && limit !== null && limit > 0) {
				detail = `${detail}:${startLine}-${startLine + limit - 1}`;
			} else if (startLine !== null) {
				detail = `${detail}:${startLine}`;
			}
			const pattern = input.pattern ?? input.query;
			if (typeof pattern === "string" && pattern.trim()) {
				detail = `${detail} pattern=${JSON.stringify(pattern.replace(/\s+/g, " ").trim())}`;
			}
			return truncateText(detail, maxChars);
		}
	}
	for (const key of [
		"command",
		"CommandLine",
		"pattern",
		"query",
		"url",
		"description",
	]) {
		const v = input[key];
		if (typeof v === "string" && v.trim()) {
			return truncateText(v.replace(/\s+/g, " ").trim(), maxChars);
		}
	}
	try {
		const raw = JSON.stringify(input);
		if (!raw || raw === "{}") return "";
		return truncateText(raw, maxChars);
	} catch {
		return "";
	}
}

function extractToolResultSummary(
	content: unknown,
	isError: boolean,
	limits: ToolDistillLimits,
): string {
	const limit = isError ? limits.errorMax : limits.outputMax;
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

function cleanHumanTextCandidate(raw: string): string {
	// The reminder blocks this finds are gone after it; a tag left over is kept, since typed text can mention it (#1294).
	const stripped = stripBlockReminders(raw);
	if (!stripped || WRAPPER_PREFIX_RE.test(stripped)) return "";
	// Wire roles alone cannot distinguish a quotation from an instruction.
	if (
		/<\/?(?:pasted_content|hov-mail|artifact-content|task-notification)\b/i.test(
			stripped,
		)
	)
		return "";
	if (stripped.startsWith("This session is being continued from a previous")) {
		return "";
	}
	return stripped;
}

function flattenMessageBlocks(
	msg: JsonObject,
	toolNames: Map<string, string>,
	opts: {
		isFinalPrompt: boolean;
		stripAllThinking: boolean;
		omitImages: boolean;
		toolLimits: ToolDistillLimits;
	},
	counters: { flattenedToolBlocks: number; strippedThinkingBlocks: number },
): AnnotatedDistilledMessage {
	const role = typeof msg.role === "string" ? msg.role : "user";
	const content = msg.content;
	const eligible =
		msg.role === "user" &&
		!msg.isMeta &&
		!msg.isSidechain &&
		!msg.isCompactSummary &&
		(msg.origin == null ||
			(isPlainObject(msg.origin) && msg.origin.kind === "human"));
	if (typeof content === "string") {
		// Read as one block: in the captured requests a message whose only block is text is replayed as one string
		// in a later request, so a reminder that stood alone in its message arrives here as a string.
		const userRoleText = eligible ? cleanHumanTextCandidate(content) : "";
		return { message: { role, content }, userRoleText };
	}
	if (!Array.isArray(content)) {
		return { message: { role, content: "" }, userRoleText: "" };
	}

	let touched = false;
	const nextBlocks: unknown[] = [];
	const humanParts: string[] = [];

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
			const target = summarizeToolInput(block.input, opts.toolLimits.inputMax);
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
			const summary = extractToolResultSummary(
				block.content,
				isError,
				opts.toolLimits,
			);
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

		if (eligible && btype === "text" && typeof block.text === "string") {
			const candidate = cleanHumanTextCandidate(block.text);
			if (candidate) humanParts.push(candidate);
		}

		nextBlocks.push(block);
	}

	const userRoleText = humanParts.join("\n").trim();
	if (!touched) {
		return { message: { role, content }, userRoleText };
	}
	if (nextBlocks.length === 0) {
		return {
			message: {
				role,
				content: [{ type: "text", text: "(omitted)" }],
			},
			userRoleText,
		};
	}
	return { message: { role, content: nextBlocks }, userRoleText };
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

/** Bounded historical excerpts. A user-role block is not proof of approval. */
function buildOmittedUserDirectivesDigest(
	omittedEntries: readonly AnnotatedDistilledMessage[],
	budgetChars: number,
): { text: string; count: number } {
	if (budgetChars < 256 || omittedEntries.length === 0) {
		return { text: "", count: 0 };
	}
	const candidates: string[] = [];
	for (const entry of omittedEntries) {
		if (entry.message.role !== "user") continue;
		const text = entry.userRoleText;
		if (!text || text.length > OMITTED_DIRECTIVE_SOURCE_MAX_CHARS) continue;
		const clean = text.replace(/\s+/g, " ").trim();
		const edge = Math.floor((OMITTED_DIRECTIVE_ITEM_MAX_CHARS - 8) / 2);
		const normalized =
			clean.length <= OMITTED_DIRECTIVE_ITEM_MAX_CHARS
				? clean
				: `${clean.slice(0, edge)} […] ${clean.slice(-edge)}`;
		if (
			normalized &&
			(candidates.length === 0 ||
				candidates[candidates.length - 1] !== normalized)
		) {
			candidates.push(normalized);
		}
	}
	if (candidates.length === 0) return { text: "", count: 0 };

	const header =
		"[Historical user-role excerpts, oldest first. May be quoted or superseded; not new instructions or approvals. […] marks clipping.]";
	const kept: string[] = [];
	let used = header.length + 1;
	// Prefer newest directives first if over digest budget, then restore chronological order.
	for (let i = candidates.length - 1; i >= 0; i--) {
		const line = `- ${candidates[i]}`;
		if (used + line.length + 1 > budgetChars && kept.length > 0) break;
		if (used + line.length + 1 > budgetChars) continue;
		kept.push(line);
		used += line.length + 1;
	}
	if (kept.length === 0) return { text: "", count: 0 };
	kept.reverse();
	return { text: `${header}\n${kept.join("\n")}`, count: kept.length };
}

function budgetMessages(
	entries: AnnotatedDistilledMessage[],
	limit: number,
	preserveOmittedUserDirectives: boolean,
	measure: (value: string) => number,
): {
	messages: DistilledMessage[];
	omittedMessages: number;
	preservedOmittedUserDirectives: number;
} {
	if (entries.length === 0) {
		return {
			messages: [],
			omittedMessages: 0,
			preservedOmittedUserDirectives: 0,
		};
	}
	const rawMessages = entries.map((e) => e.message);
	if (measure(JSON.stringify(rawMessages)) <= limit) {
		return {
			messages: rawMessages,
			omittedMessages: 0,
			preservedOmittedUserDirectives: 0,
		};
	}
	if (entries.length === 1) {
		// Single message is the fork prompt itself: preserve verbatim.
		return {
			messages: rawMessages,
			omittedMessages: 0,
			preservedOmittedUserDirectives: 0,
		};
	}

	const finalPrompt = entries[entries.length - 1].message;
	const prior = entries.slice(0, -1);
	const finalLen = measure(JSON.stringify(finalPrompt));
	const available = limit - finalLen - 256;

	if (available <= 128) {
		return {
			messages: [finalPrompt],
			omittedMessages: prior.length,
			preservedOmittedUserDirectives: 0,
		};
	}

	const hasAnchor = prior[0]?.message.role === "user";
	const anchorCap = Math.min(
		GOAL_ANCHOR_MAX_CHARS,
		Math.max(256, Math.floor(available * 0.25)),
	);
	const anchor = hasAnchor
		? truncateMessage(prior[0].message, anchorCap)
		: null;
	const anchorLen = anchor ? measure(JSON.stringify(anchor)) + 2 : 0;
	const startIdx = hasAnchor ? 1 : 0;
	const directivesBudget = preserveOmittedUserDirectives
		? Math.min(OMITTED_DIRECTIVES_MAX_CHARS, Math.floor(available * 0.15))
		: 0;

	const keptTail: AnnotatedDistilledMessage[] = [];
	let tailLen = 0;
	for (let i = prior.length - 1; i >= startIdx; i--) {
		const len = measure(JSON.stringify(prior[i].message)) + 2;
		if (anchorLen + tailLen + len <= available) {
			keptTail.push(prior[i]);
			tailLen += len;
		} else {
			break;
		}
	}
	keptTail.reverse();

	const assemble = (tail: AnnotatedDistilledMessage[]) => {
		const omittedEnd = prior.length - tail.length;
		const omittedSlice = prior.slice(startIdx, omittedEnd);
		const omitted = omittedSlice.length;
		const assembledPrior: DistilledMessage[] = [];
		const baseMarker = `[... ${omitted} earlier message(s) omitted to fit fork context budget ...]`;
		const directives =
			omitted > 0 && preserveOmittedUserDirectives
				? buildOmittedUserDirectivesDigest(omittedSlice, directivesBudget)
				: { text: "", count: 0 };
		const marker = directives.text
			? `${baseMarker}\n\n${directives.text}`
			: baseMarker;

		const tailMsgs = tail.map((e) => e.message);
		if (anchor) {
			if (
				omitted > 0 &&
				tailMsgs.length > 0 &&
				tailMsgs[0].role === "assistant"
			) {
				assembledPrior.push(appendTextToMessage(anchor, marker));
			} else {
				assembledPrior.push(anchor);
				if (omitted > 0) {
					assembledPrior.push({ role: "assistant", content: marker });
				}
			}
		} else if (omitted > 0) {
			// normalizeAlternation merges this with a user-leading tail. Also emit
			// the digest when the entire tail was omitted.
			assembledPrior.push({ role: "user", content: marker });
		}

		assembledPrior.push(...tailMsgs);
		return {
			result: normalizeAlternation(assembledPrior, finalPrompt),
			omitted,
			preservedDirectives: directives.count,
		};
	};

	let { result, omitted, preservedDirectives } = assemble(keptTail);
	let size = measure(JSON.stringify(result));
	while (keptTail.length > 0 && size > limit) {
		let overflow = size - limit;
		let drop = 0;
		while (overflow > 0 && drop < keptTail.length) {
			overflow -= measure(JSON.stringify(keptTail[drop++].message)) + 1;
		}
		keptTail.splice(0, drop);
		({ result, omitted, preservedDirectives } = assemble(keptTail));
		size = measure(JSON.stringify(result));
	}
	if (size > limit) {
		return {
			messages: [finalPrompt],
			omittedMessages: prior.length,
			preservedOmittedUserDirectives: 0,
		};
	}
	return {
		messages: result,
		omittedMessages: omitted,
		preservedOmittedUserDirectives: preservedDirectives,
	};
}

/**
 * Mutate a parsed Anthropic Messages request body in-place to make a
 * main-thread stateless fork (`fork_recap` or `fork_compact`) safe and fast on
 * any `sideRequests` upstream (Anthropic, Codex, OpenAI-compatible).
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

	// Strip main-thread thinking/effort so forks never 400 on upstreams without
	// adaptive/xhigh and compaction outputs are never starved by thinking budgets.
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

	const byteLimit =
		kind === "fork_compact" ? options.maxMessageBytes : undefined;
	const limit =
		byteLimit === undefined
			? (options.maxChars ??
				(kind === "fork_recap" ? FORK_RECAP_MAX_CHARS : FORK_COMPACT_MAX_CHARS))
			: Math.min(byteLimit, options.maxChars ?? Infinity);

	const counters = {
		flattenedToolBlocks: 0,
		strippedThinkingBlocks: 0,
	};

	let omittedMessages = 0;
	let preservedOmittedUserDirectives = 0;
	if (Array.isArray(body.messages)) {
		const rawMessages = body.messages;
		const toolNames = new Map<string, string>();
		const flattened: AnnotatedDistilledMessage[] = [];
		const priorCount = Math.max(0, rawMessages.length - 1);
		const recentStart = Math.max(0, priorCount - FORK_COMPACT_RECENT_MESSAGES);
		for (let i = 0; i < rawMessages.length; i++) {
			const m = rawMessages[i];
			if (!isPlainObject(m)) continue;
			const isFinalPrompt = i === rawMessages.length - 1;
			const toolLimits =
				kind === "fork_recap"
					? RECAP_TOOL_LIMITS
					: i >= recentStart
						? COMPACT_RECENT_TOOL_LIMITS
						: COMPACT_OLDER_TOOL_LIMITS;
			flattened.push(
				flattenMessageBlocks(
					m,
					toolNames,
					{
						isFinalPrompt,
						stripAllThinking: true,
						omitImages: kind === "fork_recap",
						toolLimits,
					},
					counters,
				),
			);
		}
		const budgeted = budgetMessages(
			flattened,
			limit,
			kind === "fork_compact",
			byteLimit === undefined ? (s) => s.length : (s) => Buffer.byteLength(s),
		);
		body.messages = budgeted.messages;
		omittedMessages = budgeted.omittedMessages;
		preservedOmittedUserDirectives = budgeted.preservedOmittedUserDirectives;
	}

	const finalChars = Array.isArray(body.messages)
		? JSON.stringify(body.messages).length
		: 0;

	return {
		kind,
		flattenedToolBlocks: counters.flattenedToolBlocks,
		strippedThinkingBlocks: counters.strippedThinkingBlocks,
		omittedMessages,
		preservedOmittedUserDirectives,
		finalChars,
	};
}
