// One status line per finished agy tool, in place of a line for each status change. Every line starts with "›",
// which the recap reader in request.ts skips; edits and commands add a fenced diff or output tail below it.

// biome-ignore lint/suspicious/noExplicitAny: ACP update frames are loosely typed.
type Frame = Record<string, any>;

const MAX_DIFF_LINES = 15;
const MAX_OUTPUT_LINES = 5;
const MAX_FENCED_LINE = 200;
const MAX_REASON = 120;
const MAX_COMMAND = 100;

/**
 * Text Claude Code shows as written rather than as markdown: a bare __init__.py rendered as a bold "init.py", and [x](y)
 * as a link (render lab round 4, 2026-12-09). File names, titles and agy's reasons go through this; commands are code.
 */
export const asWritten = (text: string) =>
	text.replace(/[\\`*_[\]<>~]/g, "\\$&");

/** The file a read or edit worked on, as its status line names it. */
export const toolFileName = (call: Frame | undefined, update: Frame) =>
	asWritten(
		fileName(
			String(update.title ?? call?.title ?? update.toolCallId),
			update,
			call,
		),
	);

/** agy titles file tools "File <path relative to the workspace>"; other titles fall back to the reported path's name. */
function fileName(title: string, update: Frame, call: Frame | undefined) {
	if (title.startsWith("File ")) return title.slice("File ".length);
	const diff = (Array.isArray(update.content) ? update.content : []).find(
		(c: Frame) => c?.type === "diff" && typeof c.path === "string",
	);
	const path =
		update.locations?.[0]?.path ?? diff?.path ?? call?.locations?.[0]?.path;
	return typeof path === "string" ? (path.split("/").pop() ?? path) : title;
}
// biome-ignore lint/suspicious/noControlCharactersInRegex: terminal colour codes are what this removes.
const stripAnsi = (s: string) => s.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "");

function oneLine(text: string, max: number): string {
	const lines = text.replace(/\r/g, "").trim().split("\n");
	const first = lines[0]?.trim() ?? "";
	if (first.length > max) return `${first.slice(0, max - 1)}…`;
	return lines.length > 1 ? `${first} …` : first;
}

const longestTicks = (text: string) =>
	Math.max(0, ...(text.match(/`+/g) ?? []).map((r) => r.length));

/** Inline code that survives backticks in the text: a longer delimiter, padded when the text starts or ends with one. */
export function inlineCode(text: string): string {
	const tick = "`".repeat(longestTicks(text) + 1);
	const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
	return `${tick}${pad}${text}${pad}${tick}`;
}

/** A fenced block for text over several lines, which inline code would join into one; the fence outlasts any inside. */
export function fencedCode(text: string): string {
	const fence = "`".repeat(Math.max(3, longestTicks(text) + 1));
	return `${fence}\n${text}\n${fence}`;
}

/** Changed lines with one line of context before them: the common head and tail of the two texts are left out. */
function diffLines(oldText: string | undefined, newText: string): string[] {
	const o = oldText ? oldText.replace(/\n$/, "").split("\n") : [];
	const n = newText.replace(/\n$/, "").split("\n");
	let head = 0;
	while (head < o.length && head < n.length && o[head] === n[head]) head++;
	let tail = 0;
	while (
		tail < o.length - head &&
		tail < n.length - head &&
		o[o.length - 1 - tail] === n[n.length - 1 - tail]
	)
		tail++;
	const lines: string[] = [];
	if (head > 0) lines.push(`  ${o[head - 1]}`);
	for (const l of o.slice(head, o.length - tail)) lines.push(`- ${l}`);
	for (const l of n.slice(head, n.length - tail)) lines.push(`+ ${l}`);
	if (lines.length <= MAX_DIFF_LINES) return lines;
	return [
		...lines.slice(0, MAX_DIFF_LINES),
		`… ${lines.length - MAX_DIFF_LINES} more lines`,
	];
}

/**
 * The start of a line too long to show whole. A five-line output tail or a fifteen-line diff caps the line count only:
 * one JSON line from supabase-api put ~10k characters on screen (live 2026-12-09).
 */
function shortLine(line: string): string {
	if (line.length <= MAX_FENCED_LINE) return line;
	let head = line.slice(0, MAX_FENCED_LINE);
	if (/[\uD800-\uDBFF]$/.test(head)) head = head.slice(0, -1);
	return `${head}… (${line.length - head.length} more characters)`;
}

/** A fenced block whose fence is longer than any backtick run inside it, so its content cannot close it early. */
function fence(lines: string[], lang = ""): string {
	if (!lines.length) return "";
	const body = lines.map(shortLine).join("\n");
	const longest = Math.max(
		2,
		...(body.match(/`+/g) ?? []).map((r) => r.length),
	);
	const f = "`".repeat(longest + 1);
	return `${f}${lang}\n${body}\n${f}\n`;
}

/** The last lines of a command's output: agy puts it after "Command output:" in rawOutput.output. */
function outputTail(output: string): string[] {
	const at = output.indexOf("Command output:");
	if (at < 0) return [];
	return stripAnsi(output.slice(at + "Command output:".length))
		.replace(/\r/g, "")
		.split("\n")
		.filter((l) => l.trim() !== "")
		.slice(-MAX_OUTPUT_LINES);
}

/** The line for a command still running after a while: it shows the turn is alive before the command ends. */
export function runningToolText(call: Frame): string {
	const title = String(call.title ?? call.toolCallId ?? "command");
	return `› Running ${inlineCode(oneLine(title, MAX_COMMAND))} …\n`;
}

function formatElapsed(elapsedMs: number): string {
	const secs = Math.max(0, Math.round(elapsedMs / 1000));
	if (secs < 60) return `${secs}s`;
	const mins = Math.floor(secs / 60);
	const remSecs = secs % 60;
	if (mins < 60) return remSecs === 0 ? `${mins}m` : `${mins}m ${remSecs}s`;
	const hrs = Math.floor(mins / 60);
	const remMins = mins % 60;
	return remMins === 0 ? `${hrs}h` : `${hrs}h ${remMins}m`;
}

/** Periodic heartbeat for an in_progress tool, resetting Claude Code's consecutive-ping counter during long steps. */
export function stillRunningToolText(call: Frame, elapsedMs: number): string {
	const title = String(call.title ?? call.toolCallId ?? "tool");
	const label =
		call.kind === "execute"
			? inlineCode(oneLine(title, MAX_COMMAND))
			: asWritten(oneLine(title, MAX_COMMAND));
	return `› Still running ${label} (${formatElapsed(elapsedMs)}) …\n`;
}

/**
 * The text shown for a tool when agy reports it completed or failed. `call` is the tool_call frame for the same id,
 * when one was seen: agy can send a sparse failed update with only the id, name, status and title.
 */
export function finishedToolText(
	call: Frame | undefined,
	update: Frame,
): string {
	const kind: string | undefined = update.kind ?? call?.kind;
	const title = String(
		update.title ?? call?.title ?? update.toolCallId ?? "tool",
	);
	const rawOutput = update.rawOutput ?? null;
	const reason =
		typeof rawOutput === "string" && rawOutput.trim() !== ""
			? asWritten(oneLine(rawOutput, MAX_REASON))
			: "";
	const failed = update.status === "failed";

	if (kind === "execute") {
		const cmd = inlineCode(oneLine(title, MAX_COMMAND));
		if (rawOutput && typeof rawOutput === "object") {
			const exit = rawOutput.exit_code;
			const output = String(rawOutput.output ?? "");
			if (exit === -1) return `› Stopped ${cmd}\n`;
			const suffix =
				typeof exit === "number" && exit !== 0 ? ` (exit ${exit})` : "";
			return `› Ran ${cmd}${suffix}\n${fence(outputTail(output))}`;
		}
		if (failed) return `› Failed ${cmd}${reason ? `: ${reason}` : ""}\n`;
		return `› Ran ${cmd}\n`;
	}

	const name = asWritten(
		kind === "read" || kind === "edit" ? fileName(title, update, call) : title,
	);
	const tool = asWritten(String(kind ?? update.name ?? "tool"));
	if (failed)
		return `› Failed: ${tool} ${name}${reason ? `: ${reason}` : ""}\n`;
	if (kind === "read") return `› Read ${name}\n`;
	if (kind === "edit") {
		const diffs = (Array.isArray(update.content) ? update.content : []).filter(
			(c: Frame) => c?.type === "diff" && typeof c.newText === "string",
		);
		const lines = diffs.flatMap((d: Frame) => diffLines(d.oldText, d.newText));
		return `› Edited ${name}\n${fence(lines, "diff")}`;
	}
	return `› ${tool}: ${name}\n`;
}
