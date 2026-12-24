/**
 * Codex trace, permanent, env-gated observability for request translation and
 * response streaming.
 *
 * The Codex path can spawn far more subagent turns, and cache far worse, than the
 * native Anthropic path. Production payload capture is usually off, so this
 * writes JSONL records that make a live session inspectable offline.
 *
 * Request records summarize historical tool-call load and reasoning items
 * replayed into Codex. Response records summarize newly emitted tool calls and
 * reasoning items from the current Codex response; tool calls remain the real
 * signal for fresh subagent fan-out.
 *
 * Enable:
 *   HOV_ROUTER_CODEX_TRACE_DIR=/path/to/dir     # summaries only, no prompt content
 *   HOV_ROUTER_CODEX_TRACE_FULL=1               # also embed full request bodies
 *   HOV_ROUTER_CODEX_TRACE_RETENTION_DAYS=7     # delete daily files older than this; 0 keeps all
 *
 * Tracing is best-effort and MUST never affect the request path: all I/O is
 * wrapped so a trace failure is swallowed.
 */
import { createHmac } from "node:crypto";
import { appendFileSync, mkdirSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { Logger } from "@hov-router/logger";
import type {
	AnthropicReasoningEffortSource,
	ReasoningEffort,
} from "@hov-router/openai-formats";
import { ROUTING_RAW_STREAM_CATEGORIES } from "@hov-router/types/request";
import type {
	OrchestrationAdmission,
	OrchestrationAdmissionBasis,
} from "./orchestration-election";

export const CODEX_TRACE_DIR_ENV = "HOV_ROUTER_CODEX_TRACE_DIR";
export const CODEX_TRACE_FULL_ENV = "HOV_ROUTER_CODEX_TRACE_FULL";
export const CODEX_TRACE_HMAC_KEY_ENV = "HOV_ROUTER_CODEX_TRACE_HMAC_KEY";
export const CODEX_TRACE_RETENTION_DAYS_ENV =
	"HOV_ROUTER_CODEX_TRACE_RETENTION_DAYS";
export const DEFAULT_CODEX_TRACE_RETENTION_DAYS = 7;
/** Warn when one response spawns at least this many subagents (0 disables). */
export const CODEX_FANOUT_WARN_ENV = "HOV_ROUTER_CODEX_FANOUT_WARN";

// v19: context_utilization_pct's denominator (modelContextWindow) changed
// epoch — GPT-5.6 moved from the invented 372k window to the catalog max
// 872k, and gpt-5.4 to 1M (issue #205). Percentages are not comparable
// across the v18/v19 boundary. Schema 20 adds pacing role/release/wait receipts
// without changing cache denominators. Schema 21 adds the subscription-backend
// affinity header receipts (session-id source, routing hint) so a cache-read
// regression can be split by whether the wire carried them.
// Schema 22 adds content-free per-attempt stream diagnostics.
// Schema 23 drops the retired canary fields (cache_key_assignment,
// cache_key_cohort_id, cache_key_assignment_source, explicit_breakpoint_*,
// pacing_canary, pacing_action); no remaining field changed meaning.
// Schema 24 removes the HTTP replay fields; older traces remain readable.
const TRACE_SCHEMA_VERSION = 24;
const DEFAULT_FANOUT_WARN = 8;
const MAX_INPUT_ITEM_FINGERPRINTS = 64;
const HAS_BUN_CRYPTO_HASHER =
	typeof Bun !== "undefined" && typeof Bun.CryptoHasher === "function";

/** Fast env check so callers can skip building trace inputs when disabled. */
export function isCodexTraceEnabled(): boolean {
	return Boolean(process.env[CODEX_TRACE_DIR_ENV]);
}
/**
 * Tool names that spawn subagents in Claude Code ("Task" historically,
 * "Agent" in current clients). Fan-out through these compounds recursively,
 * so they get dedicated telemetry.
 */
const SUBAGENT_TOOL_NAMES = new Set(["Task", "Agent"]);

const log = new Logger("CodexTrace");

const CONTINUATION_NUDGE_MARKER = "Continue the user's original request now";

export interface ToolCallSummary {
	name: string;
	arg_preview: string;
}

export interface CodexTransformSummary {
	input_item_count: number;
	/** Stateless GPT reasoning items replayed as top-level Codex input siblings. */
	reasoning_input_item_count: number;
	input_bytes: number;
	input_hmac: string | null;
	input_except_last_item_bytes: number | null;
	input_except_last_item_hmac: string | null;
	input_first_item_bytes: number | null;
	input_first_item_hmac: string | null;
	/**
	 * Cumulative keyed fingerprints at input-item boundaries. Matching an earlier
	 * final boundary to a later boundary proves the whole serialized item prefix is
	 * identical without retaining content. Only the newest boundaries are retained.
	 */
	input_item_fingerprints: Array<{
		index: number;
		bytes: number;
		hmac: string;
	}>;
	input_item_total_count: number;
	input_item_fingerprints_truncated: boolean;
	/** Historical tool calls replayed into this request, NOT newly emitted calls. */
	history_function_call_count: number;
	history_function_call_output_count: number;
	history_empty_output_count: number;
	nudge_count: number;
	history_tool_use_by_name: Record<string, number>;
	/** name + short argument preview per historical call, useful for debugging history bloat. */
	history_tool_calls: ToolCallSummary[];
}

export interface CodexResponseSummary {
	/** Reasoning output items observed in this physical response. */
	reasoning_output_item_count: number;
	/** Whether any observed reasoning item carried replayable encrypted content. */
	reasoning_encrypted_present: boolean;
	/** Encrypted reasoning items not retained because their id was unrepresentable. */
	reasoning_unrepresentable_id_skip_count: number;
	new_tool_call_count: number;
	/** Newly emitted Task/Agent calls: the recursive fan-out signal. */
	new_subagent_spawn_count: number;
	new_tool_use_by_name: Record<string, number>;
	new_tool_calls: ToolCallSummary[];
	stop_reason: "tool_use" | "end_turn" | "max_tokens" | "refusal" | "error";
	usage_measurement_available: boolean;
	cache_measurement_available: boolean;
	input_tokens: number | null;
	output_tokens: number | null;
	cache_read_input_tokens: number | null;
	cache_creation_input_tokens: number | null;
	cache_creation_measurement_available: boolean;
	cache_hit_pct: number | null;
	error_type?: string;
	error_message?: string;
	error_code?: string;
	error_status?: string;
}

export interface CodexReasoningResponseMetrics {
	outputItemCount: number;
	encryptedPresent: boolean;
	unrepresentableIdSkipCount: number;
}

/**
 * Pure summarizer over the Codex `input` array. No I/O, no env — unit-testable.
 */
export function summarizeCodexTransform(
	codexInput: readonly unknown[],
): CodexTransformSummary {
	return summarizeCodexTransformWithChars(codexInput).summary;
}

function summarizeCodexTransformWithChars(codexInput: readonly unknown[]): {
	summary: CodexTransformSummary;
	approxInputChars: number;
} {
	const len = codexInput.length;
	const lastIndex = len - 1;
	const hasExceptLast = len > 1;
	const key = process.env[CODEX_TRACE_HMAC_KEY_ENV];
	const fpStart = Math.max(0, len - MAX_INPUT_ITEM_FINGERPRINTS);

	let reasoning_input_item_count = 0;
	let function_call_count = 0;
	let function_call_output_count = 0;
	let empty_output_count = 0;
	let nudge_count = 0;
	const tool_use_by_name: Record<string, number> = {};
	const tool_calls: Array<{ name: string; arg_preview: string }> = [];

	// Single-pass serialization + incremental hashing over codexInput.
	// Replaces 5 full JSON.stringify() passes (safeLength, fullInput,
	// inputExceptLastItem, firstInputItem, prefixBoundaryFingerprints) with
	// one JSON.stringify(item) per item while producing bit-for-bit identical
	// byte counts, char counts, and HMAC-SHA256 digests.
	let serializationFailed = false;
	let fullBytes = 2; // "[" + "]"
	let fullChars = 2;
	let exceptLastBytes = 2;
	let exceptLastHmac: string | null = null;
	let firstBytes: number | null = null;
	let firstHmac: string | null = null;

	const bunBaseHasher =
		key && HAS_BUN_CRYPTO_HASHER ? getBunBaseHasher(key) : null;
	const bunFullHasher = bunBaseHasher ? bunBaseHasher.copy() : null;
	const fallbackFullHasher =
		key && !bunBaseHasher ? createSha256Hmac(key) : null;
	const fallbackExceptLastHasher =
		key && !bunBaseHasher && hasExceptLast ? createSha256Hmac(key) : null;

	bunFullHasher?.update("[");
	fallbackFullHasher?.update("[");
	fallbackExceptLastHasher?.update("[");

	const fingerprints: CodexTransformSummary["input_item_fingerprints"] = [];
	let chain = "";
	let cumulativeBytes = 0;

	for (let i = 0; i < len; i++) {
		const item = codexInput[i];
		if (item && typeof item === "object") {
			const it = item as Record<string, unknown>;

			if (it.type === "reasoning") {
				reasoning_input_item_count++;
			} else if (it.type === "function_call") {
				function_call_count++;
				const name = typeof it.name === "string" ? it.name : "?";
				tool_use_by_name[name] = (tool_use_by_name[name] ?? 0) + 1;
				const args = typeof it.arguments === "string" ? it.arguments : "";
				tool_calls.push({ name, arg_preview: args.slice(0, 120) });
			} else if (it.type === "function_call_output") {
				function_call_output_count++;
				const output = typeof it.output === "string" ? it.output : "";
				if (output.length === 0) empty_output_count++;
			} else if (it.role === "user" && Array.isArray(it.content)) {
				const hasNudge = (it.content as Array<Record<string, unknown>>).some(
					(c) =>
						typeof c?.text === "string" &&
						(c.text as string).includes(CONTINUATION_NUDGE_MARKER),
				);
				if (hasNudge) nudge_count++;
			}
		}

		if (serializationFailed) continue;

		let raw: string | undefined;
		try {
			raw = JSON.stringify(item);
		} catch {
			serializationFailed = true;
			continue;
		}

		const itemSerialized = raw ?? "";
		const itemBytes =
			itemSerialized.length === 0
				? 0
				: Buffer.byteLength(itemSerialized, "utf8");
		// Inside JSON.stringify(array), undefined/function/symbol serialize as "null".
		const arrayPart = raw === undefined ? "null" : raw;
		const arrayPartBytes = raw === undefined ? 4 : itemBytes;

		if (i > 0) {
			fullBytes += 1;
			fullChars += 1;
			bunFullHasher?.update(",");
			fallbackFullHasher?.update(",");
		}
		fullBytes += arrayPartBytes;
		fullChars += arrayPart.length;
		bunFullHasher?.update(arrayPart);
		fallbackFullHasher?.update(arrayPart);

		if (hasExceptLast && i < lastIndex) {
			if (i > 0) {
				exceptLastBytes += 1;
				fallbackExceptLastHasher?.update(",");
			}
			exceptLastBytes += arrayPartBytes;
			fallbackExceptLastHasher?.update(arrayPart);
			if (bunFullHasher && i === lastIndex - 1) {
				// Snapshot the already-hashed [item_0,...,item_{n-2} prefix without
				// hashing the first N-1 items a second time.
				const snapshot = bunFullHasher.copy();
				snapshot.update("]");
				exceptLastHmac = snapshot.digest("hex");
			}
		}

		if (i === 0) {
			firstBytes = itemBytes;
			firstHmac = bunBaseHasher
				? bunBaseHasher.copy().update(itemSerialized).digest("hex")
				: key
					? hmacSha256Hex(key, itemSerialized)
					: null;
		}

		if (key) {
			cumulativeBytes += itemBytes;
			if (bunBaseHasher) {
				const h = bunBaseHasher.copy();
				h.update(chain);
				h.update("\0");
				h.update(String(itemBytes));
				h.update("\0");
				h.update(itemSerialized);
				chain = h.digest("hex");
			} else {
				chain = hmacChainStep(key, chain, itemBytes, itemSerialized);
			}
			if (i >= fpStart) {
				fingerprints.push({ index: i, bytes: cumulativeBytes, hmac: chain });
			}
		}
	}

	let inputBytes: number;
	let inputHmac: string | null;
	let inputExceptLastBytes: number | null;
	let inputExceptLastHmac: string | null;
	let inputFirstBytes: number | null;
	let inputFirstHmac: string | null;
	let inputItemFingerprints: CodexTransformSummary["input_item_fingerprints"];
	let approxInputChars: number;

	if (!serializationFailed) {
		bunFullHasher?.update("]");
		fallbackFullHasher?.update("]");
		fallbackExceptLastHasher?.update("]");
		inputBytes = fullBytes;
		inputHmac = bunFullHasher
			? bunFullHasher.digest("hex")
			: fallbackFullHasher
				? fallbackFullHasher.digestHex()
				: null;
		inputExceptLastBytes = hasExceptLast ? exceptLastBytes : null;
		inputExceptLastHmac = bunBaseHasher
			? exceptLastHmac
			: fallbackExceptLastHasher
				? fallbackExceptLastHasher.digestHex()
				: null;
		inputFirstBytes = firstBytes;
		inputFirstHmac = firstHmac;
		inputItemFingerprints = fingerprints;
		approxInputChars = fullChars;
	} else {
		const fullInput = serializedMetrics(codexInput);
		const inputExceptLastItem = hasExceptLast
			? serializedMetrics(codexInput.slice(0, -1))
			: null;
		const firstInputItem = len > 0 ? serializedMetrics(codexInput[0]) : null;
		inputBytes = fullInput.bytes;
		inputHmac = fullInput.hmac;
		inputExceptLastBytes = inputExceptLastItem?.bytes ?? null;
		inputExceptLastHmac = inputExceptLastItem?.hmac ?? null;
		inputFirstBytes = firstInputItem?.bytes ?? null;
		inputFirstHmac = firstInputItem?.hmac ?? null;
		inputItemFingerprints = [];
		approxInputChars = safeLength(codexInput);
	}

	return {
		approxInputChars,
		summary: {
			input_item_count: len,
			reasoning_input_item_count,
			input_bytes: inputBytes,
			input_hmac: inputHmac,
			input_except_last_item_bytes: inputExceptLastBytes,
			input_except_last_item_hmac: inputExceptLastHmac,
			input_first_item_bytes: inputFirstBytes,
			input_first_item_hmac: inputFirstHmac,
			input_item_fingerprints: inputItemFingerprints,
			input_item_total_count: len,
			input_item_fingerprints_truncated: len > MAX_INPUT_ITEM_FINGERPRINTS,
			history_function_call_count: function_call_count,
			history_function_call_output_count: function_call_output_count,
			history_empty_output_count: empty_output_count,
			nudge_count,
			history_tool_use_by_name: tool_use_by_name,
			history_tool_calls: tool_calls,
		},
	};
}

interface TraceInputs {
	/** Logical client request identity, shared by all physical transports. */
	requestId?: string;
	/** Unique physical upstream transport identity. */
	attemptId?: string;
	/** One-based physical transport ordinal within the logical request. */
	attemptOrdinal?: number;
	attemptCause?:
		| "initial"
		| "model_fallback"
		| "overload_529"
		| "thinking_retry"
		| "reasoning_retry"
		| "cache_control_retry"
		| "cache_lane_rescue"
		| "precommit_sse_retry"
		| "account_failover"
		| "continuation_repair_retry"
		| "other_retry";
	account?: string;
	modelIn?: string;
	modelOut?: string;
	/** Validated logical effort explicitly requested by the Anthropic caller. */
	logicalReasoningEffortRequested?: ReasoningEffort | null;
	/** Which bounded Anthropic field supplied the effort, or default when omitted. */
	logicalReasoningEffortSource?: AnthropicReasoningEffortSource | null;
	/** Final effort applied to the physical Codex request after model clamping/defaults. */
	physicalReasoningEffortApplied?: ReasoningEffort | null;
	messageCount?: number;
	/** Privacy-preserving session join key (hash of metadata.user_id). */
	sessionKeyHash?: string | null;
	/** Whether a prompt_cache_key was attached to the outbound request. */
	promptCacheKeySet?: boolean;
	/**
	 * Last 16 hex chars of the outbound prompt_cache_key (itself a digest, so
	 * nothing reversible). Lets offline analysis group requests per cache key
	 * and measure hit rate by turn within one conversation.
	 */
	promptCacheKeyId?: string | null;
	/**
	 * Where the outbound `session-id`/`thread-id` affinity headers came from:
	 * "derived" from the prompt cache key, "client" for a native Responses
	 * client's own identity, null when none were sent.
	 */
	affinitySessionIdentity?: "derived" | "client" | null;
	/** Whether `x-codex-routing-hint` was attached to the outbound request. */
	affinityRoutingHint?: boolean;
	/** Key derivation mode: "conversation" | "session" (see provider). */
	cacheKeyMode?: "conversation" | "session" | null;
	/** Bounded digest of the logical conversation identity. */
	conversationId?: string | null;
	/** Low-cardinality continuity provenance for the outbound cache key. */
	cacheKeyContinuityBasis?:
		| "derived"
		| "identity_match"
		| "lineage_match"
		| "rejected"
		| "session"
		| "ineligible";
	/** Whether the canonical continuity identity was actually applied to the key. */
	cacheKeyContinuityApplied?: boolean | null;
	/** Bounded canonical identity used only to sequence validated continuity evidence. */
	continuityEvidenceId?: string | null;
	/** Bounded prefix of the canonical identity used for the cache key. */
	canonicalConversationId?: string | null;
	/** Privacy-preserving conversation cohort digest for stability checks. */
	pacingCohortId?: string | null;
	/** Actual pacing coordination role; validated before persistence. */
	pacingRole?: string | null;
	/** Observed wait carried as a trusted internal decimal header. */
	pacingWaitMs?: string | number | null;
	/** Event that released a follower; null for leaders. */
	pacingReleaseReason?: string | null;
	instructions?: string;
	isDescendant?: boolean;
	/**
	 * Reuses the OrchestrationAdmission union from orchestration-election.ts
	 * (type-only import) rather than duplicating it here, so
	 * "attributed_descendant" is a first-class member without a cast at any
	 * call site.
	 */
	orchestrationAdmission?: OrchestrationAdmission;
	/**
	 * Categorical reasoning basis behind orchestrationAdmission, when an
	 * election actually ran ("initial_claim" | "identity_match" |
	 * "lineage_match" | "rejected"; see OrchestrationAdmissionBasis in
	 * orchestration-election.ts). Null when no election ran at all (e.g.
	 * no_orchestration_tools, attributed_descendant, disabled, no_session,
	 * no_conversation). Introduced in schema 13; a missing value writes null.
	 */
	orchestrationBasis?: OrchestrationAdmissionBasis | null;
	toolsBeforeCount?: number;
	filteredToolNames?: readonly string[];
	/**
	 * Diagnostic: this turn's derived conversation identity no longer matched
	 * an already-elected root for its session (see orchestration-election.ts).
	 * Introduced in schema 10 and preserved in later schemas; a missing value
	 * writes null.
	 */
	orchestrationDemotionObserved?: boolean;
	/**
	 * Diagnostic: milliseconds since the rejected session's root was last
	 * active. Only meaningful when orchestrationDemotionObserved is true.
	 */
	elapsedMsSinceRoot?: number | null;
	tools?: readonly unknown[];
	codexInput: readonly unknown[];
	/** full bodies, only embedded when HOV_ROUTER_CODEX_TRACE_FULL=1 */
	anthropicRequest?: unknown;
	codexRequest?: unknown;
}

/** Fixed vocabulary only: no upstream-controlled event names or content. */
export const CODEX_STREAM_EVENT_CATEGORIES = ROUTING_RAW_STREAM_CATEGORIES;
export type CodexStreamEventCategory =
	(typeof CODEX_STREAM_EVENT_CATEGORIES)[number];
export interface CodexStreamDiagnostics {
	event_counts: Record<CodexStreamEventCategory, number>;
	raw_bytes: number;
	argument_delta_bytes: number;
	pending_tool_bytes: number;
	peak_pending_tool_bytes: number;
	pending_reasoning_bytes: number;
	peak_pending_reasoning_bytes: number;
	pending_reasoning_count: number;
	peak_pending_reasoning_count: number;
	last_raw_event_age_ms: number | null;
	last_visible_event_age_ms: number | null;
	last_argument_event_age_ms: number | null;
}

/** Runtime allowlist as well as a type: never serialize arbitrary extra properties. */
function safeStreamDiagnostics(
	d: CodexStreamDiagnostics,
): CodexStreamDiagnostics {
	const count = (n: number) =>
		Number.isFinite(n)
			? Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.floor(n)))
			: 0;
	const age = (n: number | null) => (n === null ? null : count(n));
	return {
		event_counts: Object.fromEntries(
			CODEX_STREAM_EVENT_CATEGORIES.map((k) => [k, count(d.event_counts[k])]),
		) as Record<CodexStreamEventCategory, number>,
		raw_bytes: count(d.raw_bytes),
		argument_delta_bytes: count(d.argument_delta_bytes),
		pending_tool_bytes: count(d.pending_tool_bytes),
		peak_pending_tool_bytes: count(d.peak_pending_tool_bytes),
		pending_reasoning_bytes: count(d.pending_reasoning_bytes),
		peak_pending_reasoning_bytes: count(d.peak_pending_reasoning_bytes),
		pending_reasoning_count: count(d.pending_reasoning_count),
		peak_pending_reasoning_count: count(d.peak_pending_reasoning_count),
		last_raw_event_age_ms: age(d.last_raw_event_age_ms),
		last_visible_event_age_ms: age(d.last_visible_event_age_ms),
		last_argument_event_age_ms: age(d.last_argument_event_age_ms),
	};
}

interface ResponseTraceInputs {
	streamDiagnostics?: CodexStreamDiagnostics;
	requestId?: string;
	attemptId?: string;
	modelOut?: string;
	/** Raw model context window, for utilization telemetry. */
	modelContextWindow?: number;
	/** Never written raw; converted to a keyed, domain-separated fingerprint. */
	responseId?: string | null;
	summary: CodexResponseSummary;
}

/** Input tokens as a percentage of the model window, 0.1% resolution. */
export function contextUtilizationPct(
	inputTokens: number,
	contextWindow: number | undefined,
): number | null {
	if (!contextWindow || contextWindow <= 0 || inputTokens <= 0) return null;
	return Math.round((1000 * inputTokens) / contextWindow) / 10;
}

export function summarizeCodexResponse(
	toolCalls: readonly ToolCallSummary[],
	usage: {
		input_tokens?: number;
		output_tokens?: number;
		cache_read_input_tokens?: number;
		cache_creation_input_tokens?: number;
		cache_creation_measurement_available?: boolean;
	},
	stopReason: CodexResponseSummary["stop_reason"],
	error?: { type?: string; message?: string; code?: string; status?: string },
	reasoning?: Partial<CodexReasoningResponseMetrics>,
): CodexResponseSummary {
	const newToolUseByName: Record<string, number> = {};
	let subagentSpawnCount = 0;
	for (const call of toolCalls) {
		newToolUseByName[call.name] = (newToolUseByName[call.name] ?? 0) + 1;
		if (SUBAGENT_TOOL_NAMES.has(call.name)) {
			subagentSpawnCount++;
		}
	}
	const inputTokens = usage.input_tokens ?? null;
	const cacheRead = usage.cache_read_input_tokens ?? null;
	const usageMeasurementAvailable = typeof inputTokens === "number";
	const cacheMeasurementAvailable =
		usageMeasurementAvailable && typeof cacheRead === "number";
	const cacheCreationMeasurementAvailable =
		typeof usage.cache_creation_measurement_available === "boolean"
			? usage.cache_creation_measurement_available &&
				typeof usage.cache_creation_input_tokens === "number"
			: typeof usage.cache_creation_input_tokens === "number";
	return {
		reasoning_output_item_count: reasoning?.outputItemCount ?? 0,
		reasoning_encrypted_present: reasoning?.encryptedPresent ?? false,
		reasoning_unrepresentable_id_skip_count:
			reasoning?.unrepresentableIdSkipCount ?? 0,
		new_tool_call_count: toolCalls.length,
		new_subagent_spawn_count: subagentSpawnCount,
		new_tool_use_by_name: newToolUseByName,
		new_tool_calls: [...toolCalls],
		stop_reason: stopReason,
		usage_measurement_available: usageMeasurementAvailable,
		cache_measurement_available: cacheMeasurementAvailable,
		input_tokens: inputTokens,
		output_tokens: usage.output_tokens ?? null,
		cache_read_input_tokens: cacheRead,
		cache_creation_input_tokens: cacheCreationMeasurementAvailable
			? (usage.cache_creation_input_tokens ?? null)
			: null,
		cache_creation_measurement_available: cacheCreationMeasurementAvailable,
		cache_hit_pct:
			cacheMeasurementAvailable && inputTokens > 0
				? Math.round(
						(1000 * Math.min(Math.max(cacheRead, 0), inputTokens)) /
							inputTokens,
					) / 10
				: null,
		...(stopReason === "error"
			? {
					error_type: error?.type || "unclassified_upstream_error",
					...(error?.message ? { error_message: error.message } : {}),
					...(error?.code ? { error_code: error.code } : {}),
					...(error?.status ? { error_status: error.status } : {}),
				}
			: {}),
	};
}

function normalizePacingRole(
	value: string | null | undefined,
): "leader" | "follower" | null {
	return value === "leader" || value === "follower" ? value : null;
}

function normalizePacingWaitMs(
	value: string | number | null | undefined,
): number | null {
	if (typeof value === "number") {
		return Number.isSafeInteger(value) && value >= 0 ? value : null;
	}
	if (typeof value !== "string" || !/^\d+$/.test(value)) return null;
	const parsed = Number.parseInt(value, 10);
	return Number.isSafeInteger(parsed) ? parsed : null;
}

function normalizePacingReleaseReason(
	value: string | null | undefined,
): "leader" | "cap" | null {
	return value === "leader" || value === "cap" ? value : null;
}

/**
 * Append one request JSONL trace record. No-op (and never throws) when disabled.
 */
export function writeCodexTrace(inputs: TraceInputs): void {
	if (!isCodexTraceEnabled()) return;
	const instructionsMetrics = inputs.instructions
		? serializedMetrics(inputs.instructions)
		: null;
	const toolsMetrics = inputs.tools ? serializedMetrics(inputs.tools) : null;
	const { summary, approxInputChars } = summarizeCodexTransformWithChars(
		inputs.codexInput,
	);
	const record: Record<string, unknown> = {
		trace_schema_version: TRACE_SCHEMA_VERSION,
		phase: "request",
		ts: new Date().toISOString(),
		request_id: inputs.requestId ?? null,
		attempt_id: inputs.attemptId ?? null,
		attempt_ordinal: inputs.attemptOrdinal ?? null,
		attempt_cause: inputs.attemptCause ?? null,
		account: inputs.account ?? null,
		model_in: inputs.modelIn ?? null,
		model_out: inputs.modelOut ?? null,
		logical_reasoning_effort_requested:
			inputs.logicalReasoningEffortRequested ?? null,
		logical_reasoning_effort_source:
			inputs.logicalReasoningEffortSource ?? null,
		physical_reasoning_effort_applied:
			inputs.physicalReasoningEffortApplied ?? null,
		message_count: inputs.messageCount ?? null,
		session_key_hash: inputs.sessionKeyHash ?? null,
		prompt_cache_key_set: inputs.promptCacheKeySet ?? false,
		prompt_cache_key_id: inputs.promptCacheKeyId ?? null,
		affinity_session_identity: inputs.affinitySessionIdentity ?? null,
		affinity_routing_hint: inputs.affinityRoutingHint ?? false,
		cache_key_mode: inputs.cacheKeyMode ?? null,
		conversation_id: inputs.conversationId ?? null,
		cache_key_continuity_basis: inputs.cacheKeyContinuityBasis ?? null,
		cache_key_continuity_applied: inputs.cacheKeyContinuityApplied ?? null,
		continuity_evidence_id: inputs.continuityEvidenceId ?? null,
		canonical_conversation_id: inputs.canonicalConversationId ?? null,
		pacing_cohort_id: inputs.pacingCohortId ?? null,
		pacing_role: normalizePacingRole(inputs.pacingRole),
		pacing_wait_ms: normalizePacingWaitMs(inputs.pacingWaitMs),
		pacing_release_reason: normalizePacingReleaseReason(
			inputs.pacingReleaseReason,
		),
		is_descendant: inputs.isDescendant ?? false,
		orchestration_admission:
			inputs.orchestrationAdmission ?? "no_orchestration_tools",
		orchestration_basis: inputs.orchestrationBasis ?? null,
		orchestration_demotion_observed:
			inputs.orchestrationDemotionObserved ?? null,
		elapsed_ms_since_root: inputs.elapsedMsSinceRoot ?? null,
		tools_before_count: inputs.toolsBeforeCount ?? inputs.tools?.length ?? 0,
		tools_after_count: inputs.tools?.length ?? 0,
		filtered_tool_names: inputs.filteredToolNames ?? [],
		instructions_len: inputs.instructions?.length ?? null,
		instructions_bytes: instructionsMetrics?.bytes ?? null,
		instructions_hmac: instructionsMetrics?.hmac ?? null,
		tool_count: inputs.tools?.length ?? 0,
		tools_bytes: toolsMetrics?.bytes ?? null,
		tools_hmac: toolsMetrics?.hmac ?? null,
		approx_input_chars: approxInputChars,
		...summary,
	};
	if (process.env[CODEX_TRACE_FULL_ENV] === "1") {
		record.anthropic_request = inputs.anthropicRequest ?? null;
		record.codex_request = inputs.codexRequest ?? null;
	}
	appendTraceRecord(record);
}

/**
 * Append one response JSONL trace record. No-op (and never throws) when disabled.
 */
export function writeCodexResponseTrace(inputs: ResponseTraceInputs): void {
	// Real-time fan-out visibility, independent of whether file tracing is on:
	// a single response spawning many subagents is the leading edge of a
	// recursive storm and should be loud in the service journal.
	const warnThreshold = readFanoutWarnThreshold();
	if (
		warnThreshold > 0 &&
		inputs.summary.new_subagent_spawn_count >= warnThreshold
	) {
		log.warn(
			`response ${inputs.requestId ?? "unknown"} (${inputs.modelOut ?? "unknown model"}) spawned ${inputs.summary.new_subagent_spawn_count} subagents in one turn (warn threshold ${warnThreshold}). Possible recursive fan-out.`,
		);
	}
	if (!isCodexTraceEnabled()) return;
	appendTraceRecord({
		trace_schema_version: TRACE_SCHEMA_VERSION,
		phase: "response",
		ts: new Date().toISOString(),
		request_id: inputs.requestId ?? null,
		attempt_id: inputs.attemptId ?? null,
		model_out: inputs.modelOut ?? null,
		response_id_present: Boolean(inputs.responseId),
		response_id_hmac: privacyHmac("response-id", inputs.responseId),
		context_utilization_pct:
			typeof inputs.summary.input_tokens === "number"
				? contextUtilizationPct(
						inputs.summary.input_tokens,
						inputs.modelContextWindow,
					)
				: null,
		...inputs.summary,
		...(inputs.streamDiagnostics
			? { stream_diagnostics: safeStreamDiagnostics(inputs.streamDiagnostics) }
			: {}),
	});
}

/**
 * Append one attempt-abort JSONL tombstone. No-op (and never throws) when
 * disabled or when the attempt has no ID.
 *
 * A request record is written while the body is transformed, which happens
 * before route claiming and physical dispatch. A candidate abandoned after that
 * point -- a duplicate route claim, a superseded fallback -- therefore leaves a
 * request record behind for a request that never reached the wire. Without this
 * tombstone the analyzer counts it as a physical attempt: it inflates
 * requests-per-key pressure and fallback counts, and when the abandoned
 * candidate holds the highest ordinal it also steals final-attempt attribution
 * from the attempt that really was dispatched, leaving that one's response
 * unjoined.
 *
 * The record carries no new identity: `request_id` and `attempt_id` already
 * appear on the request record it annuls. Its phase is neither `request` nor
 * `response`, so every existing reader ignores it.
 */
export function writeCodexAbortedAttemptTrace(inputs: {
	attemptId?: string | null;
	requestId?: string | null;
}): void {
	if (!inputs.attemptId || !isCodexTraceEnabled()) return;
	appendTraceRecord({
		trace_schema_version: TRACE_SCHEMA_VERSION,
		phase: "attempt_aborted",
		ts: new Date().toISOString(),
		request_id: inputs.requestId ?? null,
		attempt_id: inputs.attemptId,
	});
}

interface IncrementalSha256Hmac {
	update(chunk: string): void;
	digestHex(): string;
}

let cachedHmacKey: string | undefined;
let cachedBunBaseHasher: InstanceType<typeof Bun.CryptoHasher> | null = null;

function getBunBaseHasher(key: string): InstanceType<typeof Bun.CryptoHasher> {
	if (cachedHmacKey !== key || cachedBunBaseHasher === null) {
		cachedBunBaseHasher = new Bun.CryptoHasher("sha256", key);
		cachedHmacKey = key;
	}
	return cachedBunBaseHasher;
}

function createSha256Hmac(key: string): IncrementalSha256Hmac {
	const hmac = createHmac("sha256", key);
	return {
		update(chunk: string) {
			hmac.update(chunk, "utf8");
		},
		digestHex() {
			return hmac.digest("hex");
		},
	};
}

function hmacSha256Hex(key: string, value: string): string {
	if (HAS_BUN_CRYPTO_HASHER) {
		return getBunBaseHasher(key).copy().update(value).digest("hex");
	}
	return createHmac("sha256", key).update(value, "utf8").digest("hex");
}

function hmacChainStep(
	key: string,
	prevChain: string,
	itemBytes: number,
	serialized: string,
): string {
	return createHmac("sha256", key)
		.update(prevChain, "utf8")
		.update("\0")
		.update(String(itemBytes), "utf8")
		.update("\0")
		.update(serialized, "utf8")
		.digest("hex");
}

function privacyHmac(
	domain: "response-id",
	value: string | null | undefined,
): string | null {
	const key = process.env[CODEX_TRACE_HMAC_KEY_ENV];
	if (!key || !value) return null;
	if (HAS_BUN_CRYPTO_HASHER) {
		const hasher = getBunBaseHasher(key).copy();
		hasher.update(`hov-router/codex-trace/${domain}/v1\0`);
		hasher.update(value);
		return hasher.digest("hex");
	}
	return createHmac("sha256", key)
		.update(`hov-router/codex-trace/${domain}/v1\0`, "utf8")
		.update(value, "utf8")
		.digest("hex");
}

const TRACE_FILE_PATTERN = /^codex-trace-(\d{4}-\d{2}-\d{2})\.jsonl$/;
const DAY_MS = 86_400_000;
const MAX_CACHED_ENSURED_DIRS = 64;
/** Directory and UTC day of the last prune, so each day scans the directory once. */
let lastPruneKey: string | null = null;
/** Directories already ensured via mkdirSync, avoiding a stat/mkdir syscall per trace line. */
const ensuredTraceDirs = new Set<string>();

/**
 * Retention window in days. Unset, empty or not a whole number means the
 * default; `0` keeps every file.
 */
export function resolveCodexTraceRetentionDays(
	raw: string | undefined = process.env[CODEX_TRACE_RETENTION_DAYS_ENV],
): number {
	const value = raw?.trim();
	if (!value || !/^\d+$/.test(value)) {
		return DEFAULT_CODEX_TRACE_RETENTION_DAYS;
	}
	const days = Number(value);
	return Number.isSafeInteger(days) ? days : DEFAULT_CODEX_TRACE_RETENTION_DAYS;
}

/**
 * Delete `codex-trace-<day>.jsonl` files dated more than `retentionDays`
 * before `today` (both UTC `YYYY-MM-DD`). A window of at least one day puts
 * the cutoff before today, so today's file is never deleted; anything that
 * does not match the daily name is never touched. Best-effort: returns the
 * number of files removed and never throws.
 */
export function pruneCodexTraceFiles(
	dir: string,
	today: string,
	retentionDays: number,
): number {
	if (retentionDays <= 0) return 0;
	const todayMs = Date.parse(`${today}T00:00:00Z`);
	if (!Number.isFinite(todayMs)) return 0;
	const cutoff = new Date(todayMs - retentionDays * DAY_MS)
		.toISOString()
		.slice(0, 10);
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch {
		return 0;
	}
	let removed = 0;
	for (const name of names) {
		const day = TRACE_FILE_PATTERN.exec(name)?.[1];
		if (!day || day >= cutoff) continue;
		try {
			unlinkSync(join(dir, name));
			removed++;
		} catch {
			// best-effort: a file another process removed or locked is skipped
		}
	}
	return removed;
}

function appendTraceRecord(record: Record<string, unknown>): void {
	const dir = process.env[CODEX_TRACE_DIR_ENV];
	if (!dir) return;
	try {
		if (!ensuredTraceDirs.has(dir)) {
			mkdirSync(dir, { recursive: true });
			if (ensuredTraceDirs.size >= MAX_CACHED_ENSURED_DIRS) {
				ensuredTraceDirs.clear();
			}
			ensuredTraceDirs.add(dir);
		}
		const day = new Date().toISOString().slice(0, 10);
		const filePath = join(dir, `codex-trace-${day}.jsonl`);
		const line = `${JSON.stringify(record)}\n`;
		try {
			appendFileSync(filePath, line);
		} catch (err) {
			// If the directory was removed after being cached, recreate it once and retry.
			if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
				mkdirSync(dir, { recursive: true });
				ensuredTraceDirs.add(dir);
				appendFileSync(filePath, line);
			} else {
				throw err;
			}
		}
		const pruneKey = `${dir}\0${day}`;
		if (lastPruneKey !== pruneKey) {
			lastPruneKey = pruneKey;
			pruneCodexTraceFiles(dir, day, resolveCodexTraceRetentionDays());
		}
	} catch {
		// best-effort: tracing must never break the request path
	}
}

function serializedMetrics(value: unknown): {
	bytes: number;
	hmac: string | null;
} {
	try {
		const serialized = JSON.stringify(value) ?? "";
		const key = process.env[CODEX_TRACE_HMAC_KEY_ENV];
		return {
			bytes: Buffer.byteLength(serialized, "utf8"),
			hmac: key ? hmacSha256Hex(key, serialized) : null,
		};
	} catch {
		return { bytes: 0, hmac: null };
	}
}

function readFanoutWarnThreshold(): number {
	const raw = process.env[CODEX_FANOUT_WARN_ENV];
	if (raw === undefined || raw === "") return DEFAULT_FANOUT_WARN;
	const parsed = Number.parseInt(raw, 10);
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_FANOUT_WARN;
}

function safeLength(value: unknown): number {
	try {
		return JSON.stringify(value)?.length ?? 0;
	} catch {
		return 0;
	}
}
