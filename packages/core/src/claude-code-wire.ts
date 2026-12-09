/**
 * Pure wire-protocol helpers for classifying Claude Code Anthropic Messages
 * requests. Shared between `@hov-router/proxy` and `@hov-router/agy-adapter`
 * so routing and adapter admission stay mathematically identical with zero
 * prompt-text regexes.
 */

export const CLAUDE_CODE_AGENT_HEADER = "x-claude-code-agent-id" as const;
export const CLAUDE_CODE_PARENT_AGENT_HEADER =
	"x-claude-code-parent-agent-id" as const;
export const ANTHROPIC_BILLING_HEADER = "x-anthropic-billing-header" as const;

const BILLING_LINE_PREFIX = `${ANTHROPIC_BILLING_HEADER}:`;

/**
 * Pure wire-level partition of requests hitting an adapter-backed route:
 *
 * - `served`: the adapter handles it itself (session title or main-thread turn).
 * - `helper`: stateless tool-less request the adapter refuses (`tools` absent
 *   or empty, not a title, not a subagent).
 * - `agent`: non-main tool-bearing or subagent request the adapter refuses
 *   (any subagent, or a tool-bearing request with `output_config.format`).
 */
export type RouteSideRequestClass = "served" | "helper" | "agent";

type JsonObject = Record<string, unknown>;

function isPlainObject(value: unknown): value is JsonObject {
	return typeof value === "object" && value !== null && !Array.isArray(value);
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

/**
 * A Claude Code main-thread turn: non-empty tools, no structured output format,
 * and no subagent markers.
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
 * Exhaustively partition a request hitting an adapter-backed route into
 * `"served"`, `"helper"`, or `"agent"`.
 *
 * Invariant: `classifyAdapterSideRequest(body, headers) === "served"` iff
 * `body` is not a JSON object OR `isClaudeCodeTitleRequest(body)` OR
 * `isClaudeCodeMainThreadRequest(body, headers)`.
 */
export function classifyAdapterSideRequest(
	body: unknown,
	headers: Headers,
): RouteSideRequestClass {
	// An unreadable/non-object body stays on the route so it answers as before.
	if (!isPlainObject(body)) return "served";
	if (isClaudeCodeTitleRequest(body)) return "served";
	if (isClaudeCodeSubagentRequest(headers, body)) return "agent";
	if (!hasAnthropicToolList(body)) return "helper";
	if (!getAnthropicOutputFormat(body)) return "served";
	return "agent";
}
