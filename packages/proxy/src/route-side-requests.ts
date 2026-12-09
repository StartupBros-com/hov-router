/**
 * Which Claude Code requests an adapter-backed route answers itself (#1178).
 *
 * The Antigravity adapter (packages/agy-adapter/src/request.ts) serves a
 * session title (`isTitle`) and a main-thread turn (`isMainThread`); a recap
 * and a compaction arrive main-shaped. It refuses everything else Claude Code
 * sends with the route's model: tool-less helpers (a headless reader, the
 * post-turn status check) and subagents. A profile with `sideRequests` sends
 * those to ordinary routing instead. This must agree with the adapter, which
 * route-side-requests.test.ts checks against the adapter's own functions.
 *
 * - `served`: the adapter answers it; the request stays on the route.
 * - `side`: the adapter would refuse it, and the Router may route it elsewhere.
 * - `unsupported`: the adapter refuses it, and it is not a helper shape the
 *   Router moves (a headless run with tools and structured output); it stays
 *   on the route and gets the adapter's refusal.
 */
export type RouteSideRequestClass = "served" | "side" | "unsupported";

const BILLING_PREFIX = "x-anthropic-billing-header:";
const SUBAGENT_HEADERS = [
	"x-claude-code-agent-id",
	"x-claude-code-parent-agent-id",
] as const;

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function systemText(body: JsonObject): string {
	const system = body.system;
	if (typeof system === "string") return system;
	if (!Array.isArray(system)) return "";
	return system
		.map((block) =>
			isObject(block) && typeof block.text === "string" ? block.text : "",
		)
		.join("\n");
}

/** Claude Code's billing line fields, from the system prompt and the header. */
function billingFields(
	headers: Headers,
	body: JsonObject,
): Map<string, string> {
	const lines = systemText(body)
		.split("\n")
		.filter((line) => line.toLowerCase().startsWith(BILLING_PREFIX))
		.map((line) => line.slice(BILLING_PREFIX.length));
	const header = headers.get("x-anthropic-billing-header");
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

function isSubagent(headers: Headers, body: JsonObject): boolean {
	if (SUBAGENT_HEADERS.some((name) => headers.get(name)?.trim())) return true;
	return billingFields(headers, body).get("cc_is_subagent") === "true";
}

function outputFormat(body: JsonObject): unknown {
	const config = body.output_config;
	return isObject(config) ? config.format : undefined;
}

/** A tool list with entries; the adapter's main-thread test needs an array. */
function hasToolList(body: JsonObject): boolean {
	return Array.isArray(body.tools) && body.tools.length > 0;
}

function isTitle(body: JsonObject): boolean {
	const format = outputFormat(body);
	if (!isObject(format) || format.type !== "json_schema") return false;
	// The adapter reads `tools?.length` here, so any non-empty value counts.
	const tools = body.tools as { length?: unknown } | null | undefined;
	if (typeof tools?.length === "number" && tools.length > 0) return false;
	const schema = format.schema;
	return (
		isObject(schema) &&
		isObject(schema.properties) &&
		Boolean(schema.properties.title)
	);
}

export function classifyRouteSideRequest(
	body: unknown,
	headers: Headers,
): RouteSideRequestClass {
	// An unreadable body is left to the route, which answers it as before.
	if (!isObject(body)) return "served";
	if (isTitle(body)) return "served";
	if (isSubagent(headers, body)) return "side";
	if (!hasToolList(body)) return "side";
	// The adapter's main thread: tools, no structured output, not a subagent.
	if (!outputFormat(body)) return "served";
	return "unsupported";
}
