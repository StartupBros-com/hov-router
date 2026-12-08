import { HttpError } from "./errors";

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

export function newestHuman(messages: Body[]): {
	idx: number;
	human: string;
	parts: string[];
	prevAssistant: string;
} {
	let idx = -1;
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i].role === "user") {
			idx = i;
			break;
		}
	}
	if (idx < 0)
		throw new HttpError(400, "invalid_request_error", "no user message");
	const c = messages[idx].content;
	const blocks: Body[] =
		typeof c === "string" ? [{ type: "text", text: c }] : c;
	if (blocks.some((b) => b.type === "tool_result"))
		throw new HttpError(
			400,
			"invalid_request_error",
			"tool_result in the newest user message; this route never issues tool_use",
		);
	if (blocks.some((b) => b.type !== "text"))
		throw new HttpError(
			400,
			"invalid_request_error",
			`unsupported block types in the user message: ${[...new Set(blocks.map((b) => b.type))].join(", ")}`,
		);
	const parts = blocks
		.map((b) => String(b.text))
		.filter(
			(t) => !WRAPPER_RE.test(t.trimStart()) && !INTERRUPT_RE.test(t.trim()),
		)
		.map((t) => stripReminders(t).trim())
		.filter(Boolean);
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
	return { idx, human: parts.join("\n\n"), parts, prevAssistant };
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

export const isTitle = (b: Body) =>
	b.output_config?.format?.type === "json_schema" &&
	b.output_config.format.schema?.properties?.title &&
	!(b.tools?.length > 0);

export const isMainThread = (b: Body) =>
	Array.isArray(b.tools) &&
	b.tools.length > 0 &&
	systemText(b).includes("You are Claude Code") &&
	!b.output_config?.format;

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
