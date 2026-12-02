import { createHash } from "node:crypto";
import {
	REASONING_EFFORT_VALUES,
	type ReasoningEffort,
} from "@hov-router/openai-formats";
import type { QualityProvider } from "@hov-router/types";

type EvidenceValue =
	| null
	| boolean
	| number
	| string
	| readonly EvidenceValue[]
	| { readonly [key: string]: EvidenceValue };

/** Facts only. Null is unknown, never a provider default or predecessor value. */
export interface AutoModelCapabilities {
	readonly contextWindow: number | null;
	readonly maxContextWindow: number | null;
	readonly effectiveContextPercent: number | null;
	readonly maxOutputTokens: number | null;
	/** Only Codex's absent/null catalog field delegates acceptance, not malformed data. */
	readonly providerManagedOutput: boolean;
	readonly inputModalities: readonly string[] | null;
	/** Exact owned Codex catalog support; unknown never grants effort preservation. */
	readonly supportedReasoningEfforts: readonly ReasoningEffort[] | null;
	/** The catalog's default effort, kept only when it is one of
	 * supportedReasoningEfforts, as the adapter's reasoning snapshot keeps it. */
	readonly defaultReasoningEffort: ReasoningEffort | null;
	/** Provider-specific evidence, not a generic tool support grant. */
	readonly toolEvidence: Readonly<Record<string, EvidenceValue>>;
	readonly nativeCapabilities: EvidenceValue;
	readonly revision: string;
}

/** Reviewed native text-input facts, not a routing policy. Codex capabilities
 * come from its catalog; model-family selection lives in core/codex-model-lines. */
const NATIVE_TEXT_BASELINE_MODELS: ReadonlySet<string> = new Set([
	"claude-fable-5-1",
	"claude-opus-5-5",
	"claude-sonnet-5-5",
	"claude-haiku-4-5-20251001",
	"claude-haiku-4-5",
]);

export function positiveSafeCapacity(value: unknown): number | null {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0
		? value
		: null;
}

// Canonical key order gives stable content revisions, and copies/freezes every
// retained value so mutating a transport response cannot alter frozen evidence.
function evidenceValue(value: unknown, depth = 0): EvidenceValue {
	if (depth > 12) return null;
	if (value === null || typeof value === "boolean" || typeof value === "string")
		return value;
	if (typeof value === "number") return Number.isFinite(value) ? value : null;
	if (Array.isArray(value))
		return Object.freeze(value.map((item) => evidenceValue(item, depth + 1)));
	if (value && typeof value === "object") {
		return Object.freeze(
			Object.fromEntries(
				Object.entries(value)
					.sort(([a], [b]) => a.localeCompare(b))
					.map(([key, item]) => [key, evidenceValue(item, depth + 1)]),
			),
		);
	}
	return null;
}

function revision(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function normalizeAutoModelCapabilities(
	provider: QualityProvider,
	raw: Readonly<Record<string, unknown>>,
): AutoModelCapabilities {
	const percent = raw.effective_context_window_percent;
	const modalities = raw.input_modalities;
	const inputModalities = new Set<string>(
		Array.isArray(modalities) &&
			modalities.every(
				(item) =>
					typeof item === "string" &&
					["text", "image", "audio", "video", "pdf"].includes(item),
			)
			? modalities
			: [],
	);
	const nativeCapabilities =
		provider === "anthropic" ? evidenceValue(raw.capabilities) : null;
	if (provider === "anthropic") {
		// Reviewed exact IDs share the documented text baseline; never infer by prefix.
		// https://platform.claude.com/docs/en/about-claude/models/overview.md
		if (typeof raw.id === "string" && NATIVE_TEXT_BASELINE_MODELS.has(raw.id))
			inputModalities.add("text");
		if (
			nativeCapabilities &&
			typeof nativeCapabilities === "object" &&
			!Array.isArray(nativeCapabilities)
		) {
			for (const [key, modality] of [
				["image_input", "image"],
				["pdf_input", "pdf"],
			] as const) {
				const capability = (
					nativeCapabilities as Record<string, EvidenceValue>
				)[key];
				if (
					!capability ||
					typeof capability !== "object" ||
					Array.isArray(capability)
				)
					continue;
				const supported = (capability as Record<string, EvidenceValue>)
					.supported;
				if (supported === true) inputModalities.add(modality);
				else if (supported === false) inputModalities.delete(modality);
			}
		}
	}
	const toolEvidence: Record<string, EvidenceValue> = {};
	for (const key of [
		"tool_mode",
		"supports_search_tool",
		"web_search_tool_type",
		"experimental_supported_tools",
		"supports_image_detail_original",
	]) {
		if (Object.hasOwn(raw, key)) toolEvidence[key] = evidenceValue(raw[key]);
	}
	const levels = raw.supported_reasoning_levels;
	const supportedReasoningEfforts =
		provider === "codex" &&
		Array.isArray(levels) &&
		levels.length > 0 &&
		levels.length <= REASONING_EFFORT_VALUES.length &&
		Array.from(levels).every(
			(level) =>
				level !== null &&
				typeof level === "object" &&
				!Array.isArray(level) &&
				REASONING_EFFORT_VALUES.includes(level.effort),
		)
			? Object.freeze([
					...new Set<ReasoningEffort>(levels.map((level) => level.effort)),
				])
			: null;
	const defaultLevel = raw.default_reasoning_level;
	const facts = {
		supportedReasoningEfforts,
		defaultReasoningEffort:
			supportedReasoningEfforts?.find((effort) => effort === defaultLevel) ??
			null,
		contextWindow: positiveSafeCapacity(
			provider === "codex" ? raw.context_window : raw.max_input_tokens,
		),
		maxContextWindow: positiveSafeCapacity(
			provider === "codex" ? raw.max_context_window : raw.max_input_tokens,
		),
		effectiveContextPercent:
			provider === "codex" &&
			typeof percent === "number" &&
			Number.isFinite(percent) &&
			percent > 0 &&
			percent <= 100
				? percent
				: null,
		maxOutputTokens: positiveSafeCapacity(
			provider === "codex" ? raw.max_output_tokens : raw.max_tokens,
		),
		providerManagedOutput:
			provider === "codex" &&
			(!Object.hasOwn(raw, "max_output_tokens") ||
				raw.max_output_tokens === null),
		inputModalities: inputModalities.size
			? Object.freeze([...inputModalities])
			: null,
		toolEvidence: Object.freeze(toolEvidence),
		nativeCapabilities,
	};
	if (
		facts.contextWindow !== null &&
		facts.maxContextWindow !== null &&
		facts.contextWindow > facts.maxContextWindow
	) {
		facts.contextWindow = null;
		facts.maxContextWindow = null;
	}
	return Object.freeze({
		...facts,
		revision: `quality-capability-v1:${revision([provider, facts])}`,
	});
}
