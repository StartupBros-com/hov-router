/**
 * Centralized model definitions and constants
 * All Claude model IDs and metadata should be defined here
 */
import type { ComboFamily } from "@hov-router/types";

// Full model IDs as used by the Anthropic API
export const CLAUDE_MODEL_IDS = {
	// Claude 4 models
	SONNET_4: "claude-sonnet-4-20250514",
	SONNET_4_5: "claude-sonnet-4-5-20250929",
	SONNET_4_6: "claude-sonnet-4-6",
	SONNET_5: "claude-sonnet-5",
	SONNET_5_5: "claude-sonnet-5-5",
	HAIKU_4_5: "claude-haiku-4-5-20251001",
	HAIKU_5_5: "claude-haiku-5-5",
	OPUS_4: "claude-opus-4-20250514",
	OPUS_4_1: "claude-opus-4-1-20250805",
	OPUS_4_5: "claude-opus-4-5-20251101",
	OPUS_4_6: "claude-opus-4-6",
	OPUS_4_7: "claude-opus-4-7",
	OPUS_4_8: "claude-opus-4-8",
	OPUS_5: "claude-opus-5",
	OPUS_5_5: "claude-opus-5-5",
	FABLE_5: "claude-fable-5",
	FABLE_5_1: "claude-fable-5-1",
	FABLE_5_2: "claude-fable-5-2",
} as const;

/**
 * A well-formed concrete Claude model id: `claude-<family>-<digits>[-<digits>...][-<YYYYMMDD>]`.
 * Matches ids Claude Code actually sends (e.g. claude-opus-5-5, claude-fable-5-1,
 * claude-sonnet-4-5-20250929) while rejecting bare family aliases and
 * malformed/preview-style ids like "claude-opus-preview-xyz" or bare "claude-opus".
 * Deliberately does NOT check membership in CLAUDE_MODEL_IDS/any catalog — a
 * model released today must still shape-match so same-family pass-through
 * routing (see combo-membership-resolver.ts) doesn't silently downgrade it to
 * LATEST_MODEL_BY_FAMILY just because the bundled catalog hasn't caught up yet.
 */
export const CONCRETE_CLAUDE_MODEL_ID_PATTERN =
	/^claude-(?:fable|opus|sonnet|haiku)-\d+(?:-\d+)*(?:-\d{8})?$/i;

// Snapshot date for the bundled model list above — bump this alongside
// CLAUDE_MODEL_IDS whenever a model is added/removed. Used as the
// `fetchedAt` for the fallback catalog (packages/proxy/src/model-catalog.ts)
// so a fresh install without a live-refreshable account shows an honest
// "as of <date>" provenance instead of a misleading "just now".
export const BUNDLED_MODELS_AS_OF = "2026-11-09";

/**
 * Claude models only an account-pinned route profile may name. Anthropic serves
 * Mythos only to accounts holding a Cyber Verification grant, so it stays out
 * of CLAUDE_MODEL_IDS and, with it, out of the fallback catalog, model
 * validation and the combo families: a bare Mythos request is never
 * load-balanced onto an account without the grant.
 */
export const ROUTE_ONLY_CLAUDE_MODEL_IDS = {
	MYTHOS_5_2: "claude-mythos-5-2",
} as const;

export type RouteOnlyClaudeModelId =
	(typeof ROUTE_ONLY_CLAUDE_MODEL_IDS)[keyof typeof ROUTE_ONLY_CLAUDE_MODEL_IDS];

// Mythos has shipped in step with Fable (5, 5.1, 5.2); a test ties the two.
export const LATEST_MYTHOS_MODEL = ROUTE_ONLY_CLAUDE_MODEL_IDS.MYTHOS_5_2;

/** The model a route profile's bare route-only family name resolves to. */
export const LATEST_ROUTE_ONLY_MODEL_BY_FAMILY: ReadonlyMap<
	string,
	RouteOnlyClaudeModelId
> = new Map([["mythos", LATEST_MYTHOS_MODEL]]);

export function isRouteOnlyClaudeModelId(
	modelId: string,
): modelId is RouteOnlyClaudeModelId {
	return Object.values(ROUTE_ONLY_CLAUDE_MODEL_IDS).includes(
		modelId as RouteOnlyClaudeModelId,
	);
}

export const MODEL_DISPLAY_NAMES: Record<string, string> = {
	[CLAUDE_MODEL_IDS.SONNET_4]: "Claude Sonnet 4",
	[CLAUDE_MODEL_IDS.SONNET_4_5]: "Claude Sonnet 4.5",
	[CLAUDE_MODEL_IDS.SONNET_4_6]: "Claude Sonnet 4.6",
	[CLAUDE_MODEL_IDS.SONNET_5]: "Claude Sonnet 5",
	[CLAUDE_MODEL_IDS.SONNET_5_5]: "Claude Sonnet 5.5",
	[CLAUDE_MODEL_IDS.HAIKU_4_5]: "Claude Haiku 4.5",
	[CLAUDE_MODEL_IDS.HAIKU_5_5]: "Claude Haiku 5.5",
	[CLAUDE_MODEL_IDS.OPUS_4]: "Claude Opus 4",
	[CLAUDE_MODEL_IDS.OPUS_4_1]: "Claude Opus 4.1",
	[CLAUDE_MODEL_IDS.OPUS_4_5]: "Claude Opus 4.5",
	[CLAUDE_MODEL_IDS.OPUS_4_6]: "Claude Opus 4.6",
	[CLAUDE_MODEL_IDS.OPUS_4_7]: "Claude Opus 4.7",
	[CLAUDE_MODEL_IDS.OPUS_4_8]: "Claude Opus 4.8",
	[CLAUDE_MODEL_IDS.OPUS_5]: "Claude Opus 5",
	[CLAUDE_MODEL_IDS.OPUS_5_5]: "Claude Opus 5.5",
	[CLAUDE_MODEL_IDS.FABLE_5]: "Claude Fable 5",
	[CLAUDE_MODEL_IDS.FABLE_5_1]: "Claude Fable 5.1",
	[CLAUDE_MODEL_IDS.FABLE_5_2]: "Claude Fable 5.2",
	[ROUTE_ONLY_CLAUDE_MODEL_IDS.MYTHOS_5_2]: "Claude Mythos 5.2",
};

// Short model names used in UI (for color mapping, etc.)
export const MODEL_SHORT_NAMES: Record<string, string> = {
	[CLAUDE_MODEL_IDS.SONNET_4]: "claude-sonnet-4",
	[CLAUDE_MODEL_IDS.SONNET_4_5]: "claude-sonnet-4.5",
	[CLAUDE_MODEL_IDS.SONNET_4_6]: "claude-sonnet-4.6",
	[CLAUDE_MODEL_IDS.SONNET_5]: "claude-sonnet-5",
	[CLAUDE_MODEL_IDS.SONNET_5_5]: "claude-sonnet-5.5",
	[CLAUDE_MODEL_IDS.HAIKU_4_5]: "claude-haiku-4.5",
	[CLAUDE_MODEL_IDS.HAIKU_5_5]: "claude-haiku-5.5",
	[CLAUDE_MODEL_IDS.OPUS_4]: "claude-opus-4",
	[CLAUDE_MODEL_IDS.OPUS_4_1]: "claude-opus-4.1",
	[CLAUDE_MODEL_IDS.OPUS_4_5]: "claude-opus-4.5",
	[CLAUDE_MODEL_IDS.OPUS_4_6]: "claude-opus-4.6",
	[CLAUDE_MODEL_IDS.OPUS_4_7]: "claude-opus-4.7",
	[CLAUDE_MODEL_IDS.OPUS_4_8]: "claude-opus-4.8",
	[CLAUDE_MODEL_IDS.OPUS_5]: "claude-opus-5",
	[CLAUDE_MODEL_IDS.OPUS_5_5]: "claude-opus-5.5",
	[CLAUDE_MODEL_IDS.FABLE_5]: "claude-fable-5",
	[CLAUDE_MODEL_IDS.FABLE_5_1]: "claude-fable-5.1",
	[CLAUDE_MODEL_IDS.FABLE_5_2]: "claude-fable-5.2",
	[ROUTE_ONLY_CLAUDE_MODEL_IDS.MYTHOS_5_2]: "claude-mythos-5.2",
};

// Latest model aliases — update these when Anthropic releases new models.
// Check https://docs.anthropic.com/en/docs/about-claude/models for the current list.
export const LATEST_FABLE_MODEL = CLAUDE_MODEL_IDS.FABLE_5_2;
export const LATEST_OPUS_MODEL = CLAUDE_MODEL_IDS.OPUS_5_5;
export const LATEST_SONNET_MODEL = CLAUDE_MODEL_IDS.SONNET_5_5;
export const LATEST_HAIKU_MODEL = CLAUDE_MODEL_IDS.HAIKU_5_5;

/** Canonical logical policy model for each managed family. */
export const LATEST_MODEL_BY_FAMILY: Readonly<
	Record<ComboFamily, ClaudeModelId>
> = {
	fable: LATEST_FABLE_MODEL,
	opus: LATEST_OPUS_MODEL,
	sonnet: LATEST_SONNET_MODEL,
	haiku: LATEST_HAIKU_MODEL,
};

export const DEFAULT_MODEL = CLAUDE_MODEL_IDS.SONNET_5;
export const DEFAULT_AGENT_MODEL = CLAUDE_MODEL_IDS.SONNET_5;

export type ClaudeModelId =
	(typeof CLAUDE_MODEL_IDS)[keyof typeof CLAUDE_MODEL_IDS];

export function getModelShortName(modelId: string): string {
	return MODEL_SHORT_NAMES[modelId] || modelId;
}

export function getModelDisplayName(modelId: string): string {
	return MODEL_DISPLAY_NAMES[modelId] || modelId;
}

export function isValidModelId(modelId: string): modelId is ClaudeModelId {
	return Object.values(CLAUDE_MODEL_IDS).includes(modelId as ClaudeModelId);
}

// Models that answer a forced tool_choice ({type: "any"} or {type: "tool"})
// with a 400; `auto` and `none` still work. A version rule, so a new release
// needs no edit: each family rejects it from the version below onwards. Source:
// https://platform.claude.com/docs/en/agents-and-tools/tool-use/define-tools#forcing-tool-use
const FIRST_WITHOUT_FORCED_TOOL_CHOICE: ReadonlyMap<
	string,
	readonly [major: number, minor: number]
> = new Map([
	["opus", [5, 5]],
	["sonnet", [5, 5]],
	["fable", [5, 1]],
	["mythos", [5, 1]],
]);

export function supportsForcedToolChoice(modelId: string): boolean {
	// The minor is at most two digits, so a `-YYYYMMDD` suffix is not read as one.
	const [, family = "", major, minor = "0"] =
		/^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(modelId) ?? [];
	const first = FIRST_WITHOUT_FORCED_TOOL_CHOICE.get(family);
	if (!first) return true;
	return (Number(major) - first[0] || Number(minor) - first[1]) < 0;
}

// True iff the request body carries a forced tool_choice ({type: "any"} or
// {type: "tool"}). `auto`, `none`, a missing value, or anything malformed is
// not forced.
export function hasForcedToolChoice(body: unknown): boolean {
	if (typeof body !== "object" || body === null) return false;
	const toolChoice = (body as { tool_choice?: unknown }).tool_choice;
	if (typeof toolChoice !== "object" || toolChoice === null) return false;
	const type = (toolChoice as { type?: unknown }).type;
	return type === "any" || type === "tool";
}
