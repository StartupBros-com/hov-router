import { isInputTooLong } from "./context-overflow";

/**
 * Attempt to repair truncated tool-call JSON that was cut off mid-stream.
 * Mirrors the recovery logic in qwen-code's StreamingToolCallParser.
 * Returns the repair delta to emit (empty string if no repair needed/possible).
 */
export function repairTruncatedToolJson(accumulated: string): string {
	if (!accumulated.trim()) return "";
	try {
		JSON.parse(accumulated);
		return ""; // already valid
	} catch {
		// Try suffixes in order of likelihood
		for (const suffix of ['"}', "}", '"', '"}}']) {
			try {
				JSON.parse(`${accumulated}${suffix}`);
				return suffix;
			} catch {
				// try next
			}
		}
		return ""; // unrecoverable
	}
}

const LOOKAROUND_PATTERN = /\(\?(=|!|<=|<!)/;

/**
 * Sanitize JSON schemas to the subset OpenAI's tool-schema validator accepts:
 * strips $schema, format: "uri" on strings, and regex pattern values
 * containing lookaround (which OpenAI's restricted regex dialect rejects).
 */
export function sanitizeSchemaForOpenAI(schema: unknown): unknown {
	if (Array.isArray(schema)) {
		return schema.map((item) => sanitizeSchemaForOpenAI(item));
	}

	if (schema === null || typeof schema !== "object") {
		return schema;
	}

	const obj = schema as Record<string, unknown>;

	const result: Record<string, unknown> = {};
	for (const key of Object.keys(obj)) {
		// Strip $schema — not supported by OpenAI-compatible tool calling spec
		if (key === "$schema") continue;
		// Strip format: uri from string fields
		if (key === "format" && obj.type === "string" && obj[key] === "uri")
			continue;
		// Strip pattern values with lookaround — OpenAI's restricted regex dialect rejects them
		if (
			key === "pattern" &&
			typeof obj[key] === "string" &&
			LOOKAROUND_PATTERN.test(obj[key] as string)
		)
			continue;
		result[key] = sanitizeSchemaForOpenAI(obj[key]);
	}
	return result;
}

const UNICODE_PROPERTY_PATTERN = /(?<!\\)(?:\\\\)*\\[pP]\{/;

/** Keywords whose values are data, so nothing inside them is a keyword. */
const SCHEMA_DATA_KEYWORDS = new Set([
	"default",
	"const",
	"enum",
	"examples",
	"dependentRequired",
]);

/** Keywords whose keys are names chosen by the schema author, not keywords. */
const SCHEMA_NAME_MAPS = new Set([
	"properties",
	"patternProperties",
	"$defs",
	"definitions",
	"dependentSchemas",
]);

/**
 * Drop what the Codex backend rejects in a tool schema on top of the OpenAI
 * subset: `uniqueItems`, and patterns using `\p{...}` Unicode properties.
 */
export function stripCodexUnsupportedKeywords(schema: unknown): unknown {
	if (Array.isArray(schema)) return schema.map(stripCodexUnsupportedKeywords);
	if (!isPlainRecord(schema)) return schema;

	const entries: [string, unknown][] = [];
	for (const [key, value] of Object.entries(schema)) {
		if (key === "uniqueItems") continue;
		if (
			key === "pattern" &&
			typeof value === "string" &&
			UNICODE_PROPERTY_PATTERN.test(value)
		) {
			continue;
		}
		if (SCHEMA_DATA_KEYWORDS.has(key)) {
			entries.push([key, value]);
			continue;
		}
		entries.push([
			key,
			SCHEMA_NAME_MAPS.has(key) && isPlainRecord(value)
				? Object.fromEntries(
						Object.entries(value).map(([name, child]) => [
							name,
							stripCodexUnsupportedKeywords(child),
						]),
					)
				: stripCodexUnsupportedKeywords(value),
		]);
	}
	return Object.fromEntries(entries);
}

const VALID_JSON_SCHEMA_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_STRICT_SCHEMA_DEPTH = 32;

const STRICT_UNSUPPORTED_KEYWORDS = new Set([
	"allOf",
	"oneOf",
	"not",
	"patternProperties",
	"minProperties",
	"maxProperties",
	"propertyNames",
	"unevaluatedProperties",
	"dependentRequired",
	"dependentSchemas",
	"dependencies",
	"if",
	"then",
	"else",
	"contains",
	"minContains",
	"maxContains",
	"uniqueItems",
	"minItems",
	"maxItems",
	"minLength",
	"maxLength",
	"minimum",
	"maximum",
	"exclusiveMinimum",
	"exclusiveMaximum",
	"multipleOf",
]);

const STRICT_ALLOWED_STRING_FORMATS = new Set([
	"date-time",
	"time",
	"date",
	"duration",
	"email",
	"hostname",
	"ipv4",
	"ipv6",
	"uuid",
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isObjectSchemaNode(node: Record<string, unknown>): boolean {
	if (node.type === "object" || node.properties !== undefined) return true;
	return Array.isArray(node.type) && node.type.includes("object");
}

function isStrictSchemaNode(value: unknown, depth: number): boolean {
	if (depth > MAX_STRICT_SCHEMA_DEPTH || !isPlainRecord(value)) return false;

	for (const key of Object.keys(value)) {
		if (STRICT_UNSUPPORTED_KEYWORDS.has(key)) return false;
	}

	if (
		typeof value.$ref === "string" &&
		!value.$ref.startsWith("#/$defs/") &&
		!value.$ref.startsWith("#/definitions/")
	) {
		return false;
	}

	if (
		typeof value.format === "string" &&
		!STRICT_ALLOWED_STRING_FORMATS.has(value.format)
	) {
		return false;
	}

	if (isObjectSchemaNode(value)) {
		if (value.additionalProperties !== false) return false;
		if (!isPlainRecord(value.properties)) return false;
		const propKeys = Object.keys(value.properties);
		if (!Array.isArray(value.required)) return false;
		const requiredSet = new Set<string>();
		for (const item of value.required) {
			if (typeof item !== "string" || !Object.hasOwn(value.properties, item)) {
				return false;
			}
			requiredSet.add(item);
		}
		for (const key of propKeys) {
			if (!requiredSet.has(key)) return false;
			if (!isStrictSchemaNode(value.properties[key], depth + 1)) return false;
		}
	}

	if (value.items !== undefined) {
		if (Array.isArray(value.items)) {
			if (!value.items.every((item) => isStrictSchemaNode(item, depth + 1))) {
				return false;
			}
		} else if (!isStrictSchemaNode(value.items, depth + 1)) {
			return false;
		}
	}

	if (value.prefixItems !== undefined) {
		if (
			!Array.isArray(value.prefixItems) ||
			!value.prefixItems.every((item) => isStrictSchemaNode(item, depth + 1))
		) {
			return false;
		}
	}

	if (value.anyOf !== undefined) {
		if (
			!Array.isArray(value.anyOf) ||
			value.anyOf.length === 0 ||
			!value.anyOf.every((branch) => isStrictSchemaNode(branch, depth + 1))
		) {
			return false;
		}
	}

	for (const defsKey of ["$defs", "definitions"] as const) {
		const defs = value[defsKey];
		if (defs === undefined) continue;
		if (!isPlainRecord(defs)) return false;
		for (const def of Object.values(defs)) {
			if (!isStrictSchemaNode(def, depth + 1)) return false;
		}
	}

	return true;
}

/**
 * Whether a sanitized JSON schema satisfies OpenAI's strict structured-output
 * rules (`type: "object"` root, every object sets `additionalProperties: false`
 * with all `properties` in `required`, and no unsupported strict keywords).
 * Returning `false` lets callers emit `strict: false` instead of triggering
 * an upstream 400 validation error.
 */
export function isOpenAIStrictJsonSchema(
	schema: Record<string, unknown>,
): boolean {
	if (schema.type !== "object") return false;
	return isStrictSchemaNode(schema, 0);
}

export interface TranslatedJsonSchemaFormat {
	name: string;
	schema: Record<string, unknown>;
	strict: boolean;
}

/**
 * Translate Anthropic `output_config.format` (`type: "json_schema"`) into the
 * normalized fields shared by OpenAI Chat Completions `response_format` and
 * OpenAI Responses API `text.format`.
 */
export function translateAnthropicOutputFormat(
	outputConfig: unknown,
): TranslatedJsonSchemaFormat | undefined {
	if (!isPlainRecord(outputConfig)) return undefined;
	const format = outputConfig.format;
	if (!isPlainRecord(format) || format.type !== "json_schema") return undefined;
	if (!isPlainRecord(format.schema)) return undefined;

	const sanitized = sanitizeSchemaForOpenAI(format.schema);
	if (!isPlainRecord(sanitized)) return undefined;

	const rawName = typeof format.name === "string" ? format.name.trim() : "";
	const name = VALID_JSON_SCHEMA_NAME.test(rawName) ? rawName : "response";

	return {
		name,
		schema: sanitized,
		strict: isOpenAIStrictJsonSchema(sanitized),
	};
}

/**
 * Map OpenAI finish_reason to Anthropic stop_reason
 */
export function mapOpenAIFinishReason(openaiReason?: string): string {
	switch (openaiReason) {
		case "stop":
			return "end_turn";
		case "length":
			return "max_tokens";
		case "function_call":
		case "tool_calls":
			return "tool_use";
		case "content_filter":
			return "end_turn";
		default:
			return "end_turn";
	}
}

/**
 * Convert Anthropic API paths to OpenAI-compatible paths
 */
export function convertAnthropicPathToOpenAI(anthropicPath: string): string {
	// Anthropic /v1/messages → OpenAI /v1/chat/completions
	if (anthropicPath === "/v1/messages") {
		return "/v1/chat/completions";
	}

	// For other paths, keep them as-is for now
	// This could be expanded based on needs
	return anthropicPath;
}

/**
 * Claude Code compacts and retries only when the error says the prompt is too
 * long, so an upstream's own overflow wording would end the turn instead.
 */
export function markContextOverflow(
	type: string,
	message: string,
	code: string | undefined,
): { type: string; message: string } {
	if (!isInputTooLong(message, code)) return { type, message };
	return {
		type: "invalid_request_error",
		message: `Prompt is too long. Upstream reported: ${message}`,
	};
}

/**
 * The object form of an `error` that some upstreams send as a string, with
 * `code` beside it.
 */
export function stringErrorObject(message: string, code: unknown) {
	return {
		message,
		code,
		type: code === "invalid-argument" ? "invalid_request_error" : undefined,
	};
}
