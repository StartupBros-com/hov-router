import {
	CODEX_MODEL_LINES,
	getModelFamily,
	isRouteOnlyClaudeModelId,
	resolveRouteProfileModelAlias,
} from "@hov-router/core";
import { Logger } from "@hov-router/logger";
import type {
	QualityApprovedLine,
	RoutePhysicalModelPolicy,
} from "@hov-router/types";

const log = new Logger("ModelRouteProfiles");

export const MODEL_ROUTE_PROFILES_ENV =
	"HOV_ROUTER_MODEL_ROUTE_PROFILES_JSON" as const;
export const MODEL_ROUTE_PROFILE_MODEL_PREFIX = "claude-bccf-route-" as const;

const MAX_PROFILES = 32;
const MAX_ID_LENGTH = 48;
const MAX_ALIASES = 8;
const PROFILE_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_DISPLAY_NAME_LENGTH = 120;
const MAX_DESCRIPTION_LENGTH = 500;
const MAX_ACCOUNT_ID_LENGTH = 128;
const MAX_MODEL_ID_LENGTH = 256;
const MAX_PROVIDER_LENGTH = 64;
const DEFAULT_TTL_MS = 5 * 60 * 60 * 1_000;
const DEFAULT_MAX_ENTRIES = 10_000;

const PROFILE_KEYS = new Set([
	"id",
	"aliases",
	"displayName",
	"description",
	"accountId",
	"selection",
	"logicalModel",
	"defaultEffort",
	"expectedProvider",
	"expectedPhysicalModel",
	"exclusiveAccount",
	"contextWindow",
	"maxOutputTokens",
	"clientContextWindowHint",
	"physicalModelPolicy",
	"line",
	"webSearchHelper",
	"sideRequests",
]);

// Not the full request vocabulary: a profile default is written into requests
// for whatever account the profile routes to, and only the Codex adapter clamps
// effort. `ultra` is a Codex level that an Anthropic login would get verbatim
// and reject, so a profile cannot default to it; a client may still send it.
const EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

export type ModelRouteEffort = (typeof EFFORTS)[number];

/**
 * How a profile constrains the physical model. `exact` (the default when the
 * field is absent) keeps the fixed `expectedPhysicalModel` contract.
 * `catalog-role` follows whatever model sits at `logicalModel`'s family role
 * in each Codex account's own catalog, so a new model generation needs no
 * config edit. The role is always derived from `logicalModel`; there is no
 * separate role key that could disagree with it. `line` follows the newest
 * supported model of one quality line (`gpt-sol`, `gpt-astra`) in each
 * account's own catalog, however OpenAI ranks it; a new generation of the line
 * is followed once it joins the curated supported identities.
 */
export type ModelRoutePhysicalModelPolicy = RoutePhysicalModelPolicy;

const CATALOG_ROLE_PROVIDER = "codex";

/**
 * How a route profile chooses its upstream account.  Profiles created before
 * capability routing existed omit this field and retain their exact-account
 * semantics.  Capability profiles deliberately carry no account id: the
 * selector resolves the current eligible account pool at request time.
 */
export type ModelRouteSelection = "capability";

export interface ModelRouteProfile {
	readonly id: string;
	/** Stable route ID accepted for backward-compatible picker requests. */
	readonly publicModelId: string;
	/** Client-facing route ID advertised by local model discovery. */
	readonly discoveryModelId: string;
	/** Former ids still accepted as picker ids after a rename; never advertised. */
	readonly aliases?: readonly string[];
	readonly displayName: string;
	readonly description?: string;
	readonly accountId?: string;
	readonly selection?: ModelRouteSelection;
	readonly logicalModel: string;
	readonly defaultEffort?: ModelRouteEffort;
	readonly expectedProvider?: string;
	readonly expectedPhysicalModel?: string;
	/** An account reserved for exact configured route profiles. */
	readonly exclusiveAccount?: boolean;
	/** Maximum total input and output tokens for an explicit bounded profile. */
	readonly contextWindow?: number;
	/** Maximum response tokens for an explicit bounded profile. */
	readonly maxOutputTokens?: number;
	/** Opt-in context-window capability advertised to supported clients. */
	readonly clientContextWindowHint?: "1m";
	/** Present only when configured; absent means `exact`. */
	readonly physicalModelPolicy?: ModelRoutePhysicalModelPolicy;
	/** The quality line a `line` policy follows; present only with that policy. */
	readonly line?: QualityApprovedLine;
	/** Explicit native search exception; ordinary inference keeps the exact route. */
	readonly webSearchHelper?: WebSearchHelperPolicy;
	/**
	 * Stock-model routing for Claude Code compaction, or for all side requests
	 * on an exact profile that reserves its account.
	 */
	readonly sideRequests?: SideRequestPolicy;
}

export type SideRequestPolicy =
	| {
			/** Stock model id applied to helpers, compactions, and agents; never a picker id. */
			readonly model: string;
	  }
	| {
			/** Stock model id for stateless tool-less helpers, titles, and recaps (e.g. `haiku`). */
			readonly helperModel: string;
			/** Stock model id for subagents and structured-output tool runs (e.g. `sonnet`). */
			readonly agentModel: string;
			/**
			 * Optional dedicated stock model id for main-thread compaction forks
			 * (`fork_compact`, e.g. `opus` or `sonnet`). Defaults to `agentModel`
			 * when omitted so compaction never degrades to micro-helper tiers.
			 */
			readonly compactModel?: string;
	  }
	| { readonly compactModel: string };

export function isCompactOnlySideRequestPolicy(
	policy: SideRequestPolicy,
): policy is { readonly compactModel: string } {
	return !("model" in policy) && !("helperModel" in policy);
}

export function resolveSideRequestModel(
	policy: SideRequestPolicy,
	kind: "helper" | "compact" | "agent",
): string | null {
	if (isCompactOnlySideRequestPolicy(policy))
		return kind === "compact" ? policy.compactModel : null;
	if ("model" in policy) return policy.model;
	if (kind === "helper") return policy.helperModel;
	if (kind === "compact") return policy.compactModel ?? policy.agentModel;
	return policy.agentModel;
}

/** Any first-party Anthropic OAuth account, in the load balancer's order. */
export const ANTHROPIC_SUBSCRIPTION_HELPER_POOL =
	"anthropic-subscription" as const;

/** Named accounts, or the whole subscription pool; never both. */
export type WebSearchHelperPolicy =
	| { readonly accountIds: readonly string[] }
	| { readonly accounts: typeof ANTHROPIC_SUBSCRIPTION_HELPER_POOL };

export type BoundedModelRouteProfile = ModelRouteProfile & {
	readonly contextWindow: number;
	readonly maxOutputTokens: number;
};

export function isBoundedModelRouteProfile(
	profile: ModelRouteProfile,
): profile is BoundedModelRouteProfile {
	return (
		profile.contextWindow !== undefined && profile.maxOutputTokens !== undefined
	);
}

/** Claude Code cuts a picker description at 100 characters. */
const MAX_PICKER_DESCRIPTION_LENGTH = 100;

/**
 * Cut picker text to `max` UTF-16 units, ending in "…", without leaving half
 * of a surrogate pair (an emoji in an account name) before the ellipsis.
 */
export function clipPickerText(value: string, max: number): string {
	if (value.length <= max) return value;
	let head = value.slice(0, max - 1);
	if (/[\uD800-\uDBFF]$/.test(head)) head = head.slice(0, -1);
	return `${head.trimEnd()}…`;
}

/**
 * One-line picker description: where the lane runs, then its routing flow,
 * joined by " · ". Claude Code keeps only the first " · " segment on the row
 * in a narrow terminal, so placement leads. The title, generated in
 * model-route-discovery.ts, names only the served model.
 *
 * Generated from the profile's kind plus, in live discovery, the exact
 * account's name, which the title carried before; never the operator
 * description, an account id, a model or the catalog-role policy. The static
 * fallback rows pass no name and get a generic placement.
 * Pool order is the global load-balancer strategy's, not account priority.
 */
export function describeModelRouteProfileFlow(
	profile: ModelRouteProfile,
	accountName: string | null = null,
): string {
	return clipPickerText(
		`${describePlacement(profile, accountName)} · ${describeFlow(profile)}`,
		MAX_PICKER_DESCRIPTION_LENGTH,
	);
}

function describePlacement(
	profile: ModelRouteProfile,
	accountName: string | null,
): string {
	if (profile.selection === "capability")
		return `${profile.expectedProvider ?? "account"} pool`;
	const account = accountName?.replace(/\s+/g, " ").trim() || "one account";
	// Search helpers and side requests may run elsewhere, so these never claim "only".
	return profile.webSearchHelper || profile.sideRequests
		? `inference on ${account}`
		: `${account} only`;
}

function describeFlow(profile: ModelRouteProfile): string {
	const routeFlow = describeInferenceFlow(profile);
	const policy = profile.sideRequests;
	return policy && isCompactOnlySideRequestPolicy(policy)
		? `compact uses ${policy.compactModel} · ${routeFlow}`
		: routeFlow;
}

function describeInferenceFlow(profile: ModelRouteProfile): string {
	if (profile.selection === "capability")
		return "subagents try the pool first · no fallback";
	if (
		profile.sideRequests &&
		!isCompactOnlySideRequestPolicy(profile.sideRequests)
	) {
		const helper = resolveSideRequestModel(profile.sideRequests, "helper");
		const compact = resolveSideRequestModel(profile.sideRequests, "compact");
		const agent = resolveSideRequestModel(profile.sideRequests, "agent");
		if (helper === agent && compact === agent) {
			return `subagents and helpers use ${helper}`;
		}
		if (compact === agent) {
			return `helpers use ${helper} · subagents use ${agent}`;
		}
		return `helpers use ${helper} · compact uses ${compact} · subagents use ${agent}`;
	}
	if (isBoundedModelRouteProfile(profile))
		return "size-capped · subagents too · no fallback";
	if (profile.webSearchHelper)
		return "accounts" in profile.webSearchHelper
			? "subagents too · search may use subscription accounts"
			: "subagents too · search may use approved accounts";
	return "subagents too · no fallback";
}

function configError(message: string): Error {
	return new Error(`${MODEL_ROUTE_PROFILES_ENV}: ${message}`);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return (
		typeof value === "object" &&
		value !== null &&
		!Array.isArray(value) &&
		Object.getPrototypeOf(value) === Object.prototype
	);
}

function parseWebSearchHelperPolicy(
	policy: unknown,
	index: number,
): WebSearchHelperPolicy {
	if (!isPlainObject(policy) || Object.keys(policy).length !== 1) {
		throw configError(
			`profile ${index} webSearchHelper requires exactly one of accountIds or accounts`,
		);
	}
	if ("accounts" in policy) {
		if (policy.accounts !== ANTHROPIC_SUBSCRIPTION_HELPER_POOL) {
			throw configError(
				`profile ${index} webSearchHelper accounts must be "${ANTHROPIC_SUBSCRIPTION_HELPER_POOL}"`,
			);
		}
		return Object.freeze({ accounts: ANTHROPIC_SUBSCRIPTION_HELPER_POOL });
	}
	if (!Array.isArray(policy.accountIds) || policy.accountIds.length === 0) {
		throw configError(
			`profile ${index} webSearchHelper requires a non-empty accountIds list`,
		);
	}
	const accountIds = policy.accountIds.map((value: unknown) => {
		if (
			typeof value !== "string" ||
			!value.trim() ||
			value.trim().length > MAX_ACCOUNT_ID_LENGTH
		) {
			throw configError(
				`profile ${index} webSearchHelper accountIds must contain non-empty account IDs`,
			);
		}
		return value.trim();
	});
	if (new Set(accountIds).size !== accountIds.length) {
		throw configError(
			`profile ${index} webSearchHelper accountIds must be unique`,
		);
	}
	return Object.freeze({ accountIds: Object.freeze(accountIds) });
}

function parseSideRequestModel(
	raw: unknown,
	field: string,
	index: number,
): string {
	const written = typeof raw === "string" ? raw.trim() : "";
	if (!written || written.length > MAX_MODEL_ID_LENGTH) {
		throw configError(
			`profile ${index} sideRequests ${field} must be 1-${MAX_MODEL_ID_LENGTH} characters`,
		);
	}
	if (written.startsWith(MODEL_ROUTE_PROFILE_MODEL_PREFIX)) {
		throw configError(
			`profile ${index} sideRequests ${field} must be a stock model, not a picker id`,
		);
	}
	const model = resolveRouteProfileModelAlias(written);
	// A route-only family is served only through a profile, never the pool.
	if (isRouteOnlyClaudeModelId(model)) {
		throw configError(
			`profile ${index} sideRequests ${field} ${written} is route-only; ordinary routing cannot serve it`,
		);
	}
	return model;
}

function parseSideRequestPolicy(
	policy: unknown,
	index: number,
): SideRequestPolicy {
	const invalidPolicy = () =>
		configError(
			`profile ${index} sideRequests requires { compactModel }, { model }, or { helperModel, agentModel, compactModel? }`,
		);
	if (!isPlainObject(policy)) throw invalidPolicy();
	const keys = Object.keys(policy);
	if (keys.length === 1 && "compactModel" in policy) {
		const compactModel = parseSideRequestModel(
			policy.compactModel,
			"compactModel",
			index,
		);
		return Object.freeze({ compactModel });
	}
	if (keys.length === 1 && "model" in policy) {
		const model = parseSideRequestModel(policy.model, "model", index);
		return Object.freeze({ model });
	}
	const allowedSplitKeys = new Set([
		"helperModel",
		"agentModel",
		"compactModel",
	]);
	if (
		"helperModel" in policy &&
		"agentModel" in policy &&
		keys.every((key) => allowedSplitKeys.has(key))
	) {
		const helperModel = parseSideRequestModel(
			policy.helperModel,
			"helperModel",
			index,
		);
		const agentModel = parseSideRequestModel(
			policy.agentModel,
			"agentModel",
			index,
		);
		if ("compactModel" in policy) {
			const compactModel = parseSideRequestModel(
				policy.compactModel,
				"compactModel",
				index,
			);
			return Object.freeze({ helperModel, agentModel, compactModel });
		}
		return Object.freeze({ helperModel, agentModel });
	}
	throw invalidPolicy();
}

function requiredString(
	entry: Record<string, unknown>,
	key: string,
	index: number,
	maxLength: number,
): string {
	const value = entry[key];
	if (typeof value !== "string") {
		throw configError(`profile ${index} field ${key} must be a string`);
	}
	const trimmed = value.trim();
	if (!trimmed || trimmed.length > maxLength) {
		throw configError(
			`profile ${index} field ${key} must be 1-${maxLength} characters`,
		);
	}
	return trimmed;
}

function optionalString(
	entry: Record<string, unknown>,
	key: string,
	index: number,
	maxLength: number,
): string | undefined {
	if (!(key in entry)) return undefined;
	return requiredString(entry, key, index, maxLength);
}

function optionalBoolean(
	entry: Record<string, unknown>,
	key: string,
	index: number,
): boolean | undefined {
	if (!(key in entry)) return undefined;
	const value = entry[key];
	if (typeof value !== "boolean") {
		throw configError(`profile ${index} field ${key} must be a boolean`);
	}
	return value;
}

function optionalPositiveInteger(
	entry: Record<string, unknown>,
	key: string,
	index: number,
): number | undefined {
	if (!(key in entry)) return undefined;
	const value = entry[key];
	if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
		throw configError(
			`profile ${index} field ${key} must be a positive integer`,
		);
	}
	return value;
}

function optionalAliases(
	entry: Record<string, unknown>,
	index: number,
): readonly string[] | undefined {
	if (!("aliases" in entry)) return undefined;
	const value = entry.aliases;
	if (
		!Array.isArray(value) ||
		value.length === 0 ||
		value.length > MAX_ALIASES
	) {
		throw configError(
			`profile ${index} field aliases must list 1-${MAX_ALIASES} former ids`,
		);
	}
	return Object.freeze(
		value.map((alias: unknown) => {
			if (
				typeof alias !== "string" ||
				alias.length > MAX_ID_LENGTH ||
				!PROFILE_ID_PATTERN.test(alias)
			) {
				throw configError(
					`profile ${index} field aliases must contain lowercase kebab-case slugs of at most ${MAX_ID_LENGTH} characters`,
				);
			}
			return alias;
		}),
	);
}

/**
 * Every picker id that resolves to the profile: its own id first, then each
 * alias, each followed by its `[1m]` form when the profile advertises the hint.
 */
export function modelRouteProfileModelIds(
	profile: ModelRouteProfile,
): readonly string[] {
	return [profile.id, ...(profile.aliases ?? [])].flatMap((id) => {
		const modelId = `${MODEL_ROUTE_PROFILE_MODEL_PREFIX}${id}`;
		return profile.clientContextWindowHint === "1m"
			? [modelId, `${modelId}[1m]`]
			: [modelId];
	});
}

function optionalClientContextWindowHint(
	entry: Record<string, unknown>,
	index: number,
): "1m" | undefined {
	if (!("clientContextWindowHint" in entry)) return undefined;
	if (entry.clientContextWindowHint !== "1m") {
		throw configError(
			`profile ${index} field clientContextWindowHint must be exactly 1m`,
		);
	}
	return "1m";
}

/**
 * Parse restart-scoped route profiles from their environment representation.
 * A malformed non-empty value is a startup error: silently dropping an
 * operator-requested force route could send traffic to an unintended account.
 */
export function parseModelRouteProfiles(
	raw: string | undefined = typeof process === "undefined"
		? undefined
		: process.env[MODEL_ROUTE_PROFILES_ENV],
): readonly ModelRouteProfile[] {
	if (raw === undefined || raw.trim() === "") return [];

	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch (error) {
		throw configError(
			`must be valid JSON (${error instanceof Error ? error.message : String(error)})`,
		);
	}
	if (!Array.isArray(value)) {
		throw configError("must be a JSON array");
	}
	if (value.length > MAX_PROFILES) {
		throw configError(`must contain at most ${MAX_PROFILES} profiles`);
	}

	const ids = new Set<string>();
	const publicIds = new Set<string>();
	return value.map((candidate, index) => {
		if (!isPlainObject(candidate)) {
			throw configError(`profile ${index} must be an object`);
		}
		for (const key of Object.keys(candidate)) {
			if (!PROFILE_KEYS.has(key)) {
				throw configError(`profile ${index} contains unknown field ${key}`);
			}
		}

		if (
			typeof candidate.id === "string" &&
			candidate.id.trim().startsWith("implicit-codex:")
		) {
			throw configError(
				`profile ${index} id namespace implicit-codex: is reserved for request-time Codex routing`,
			);
		}
		const id = requiredString(candidate, "id", index, MAX_ID_LENGTH);
		if (!PROFILE_ID_PATTERN.test(id)) {
			throw configError(
				`profile ${index} field id must be a lowercase kebab-case slug`,
			);
		}
		const publicModelId = `${MODEL_ROUTE_PROFILE_MODEL_PREFIX}${id}`;
		if (ids.has(id) || publicIds.has(publicModelId)) {
			throw configError(`duplicate profile or public model id: ${id}`);
		}
		ids.add(id);
		publicIds.add(publicModelId);
		const aliases = optionalAliases(candidate, index);
		for (const alias of aliases ?? []) {
			const aliasModelId = `${MODEL_ROUTE_PROFILE_MODEL_PREFIX}${alias}`;
			if (publicIds.has(aliasModelId)) {
				throw configError(`duplicate profile or public model id: ${alias}`);
			}
			publicIds.add(aliasModelId);
		}

		const defaultEffortValue = candidate.defaultEffort;
		let defaultEffort: ModelRouteEffort | undefined;
		if (defaultEffortValue !== undefined) {
			if (
				typeof defaultEffortValue !== "string" ||
				!(EFFORTS as readonly string[]).includes(defaultEffortValue)
			) {
				throw configError(
					`profile ${index} field defaultEffort must be one of ${EFFORTS.join(", ")}`,
				);
			}
			defaultEffort = defaultEffortValue as ModelRouteEffort;
		}

		const selectionValue = candidate.selection;
		let selection: ModelRouteSelection | undefined;
		if (selectionValue !== undefined) {
			if (selectionValue !== "capability") {
				throw configError(
					`profile ${index} field selection must be capability`,
				);
			}
			selection = selectionValue;
		}
		const accountId = optionalString(
			candidate,
			"accountId",
			index,
			MAX_ACCOUNT_ID_LENGTH,
		);
		if (selection === "capability" && accountId !== undefined) {
			throw configError(
				`profile ${index} capability selection must omit accountId`,
			);
		}
		if (selection !== "capability" && accountId === undefined) {
			throw configError(
				`profile ${index} accountId is required unless selection is capability`,
			);
		}

		const exclusiveAccount = optionalBoolean(
			candidate,
			"exclusiveAccount",
			index,
		);
		if (selection === "capability" && exclusiveAccount !== undefined) {
			throw configError(
				`profile ${index} capability selection must omit exclusiveAccount`,
			);
		}

		const contextWindow = optionalPositiveInteger(
			candidate,
			"contextWindow",
			index,
		);
		const maxOutputTokens = optionalPositiveInteger(
			candidate,
			"maxOutputTokens",
			index,
		);
		const clientContextWindowHint = optionalClientContextWindowHint(
			candidate,
			index,
		);
		if (
			clientContextWindowHint !== undefined &&
			(contextWindow !== undefined || maxOutputTokens !== undefined)
		) {
			throw configError(
				`profile ${index} clientContextWindowHint must omit contextWindow and maxOutputTokens`,
			);
		}
		if ((contextWindow === undefined) !== (maxOutputTokens === undefined)) {
			throw configError(
				`profile ${index} fields contextWindow and maxOutputTokens must be provided together`,
			);
		}
		if (selection === "capability" && contextWindow !== undefined) {
			throw configError(
				`profile ${index} capability selection must omit contextWindow and maxOutputTokens`,
			);
		}
		if (
			contextWindow !== undefined &&
			maxOutputTokens !== undefined &&
			maxOutputTokens >= contextWindow
		) {
			throw configError(
				`profile ${index} field maxOutputTokens must be less than contextWindow`,
			);
		}

		let webSearchHelper: ModelRouteProfile["webSearchHelper"];
		if ("webSearchHelper" in candidate) {
			if (selection !== undefined || contextWindow !== undefined) {
				throw configError(
					`profile ${index} webSearchHelper requires an exact, unbounded profile`,
				);
			}
			webSearchHelper = parseWebSearchHelperPolicy(
				candidate.webSearchHelper,
				index,
			);
		}

		let sideRequests: ModelRouteProfile["sideRequests"];
		if ("sideRequests" in candidate) {
			sideRequests = parseSideRequestPolicy(candidate.sideRequests, index);
			// The all-tier policies are for adapters whose reserved account must not
			// be selected again by ordinary routing. Compact-only policies need no reservation.
			if (
				!isCompactOnlySideRequestPolicy(sideRequests) &&
				exclusiveAccount !== true
			) {
				throw configError(
					`profile ${index} sideRequests requires an exact profile with exclusiveAccount true`,
				);
			}
		}

		const expectedProvider = optionalString(
			candidate,
			"expectedProvider",
			index,
			MAX_PROVIDER_LENGTH,
		)?.toLowerCase();
		const expectedPhysicalModel = optionalString(
			candidate,
			"expectedPhysicalModel",
			index,
			MAX_MODEL_ID_LENGTH,
		);
		const physicalModelPolicyValue = candidate.physicalModelPolicy;
		let physicalModelPolicy: ModelRoutePhysicalModelPolicy | undefined;
		if (physicalModelPolicyValue !== undefined) {
			if (
				physicalModelPolicyValue !== "exact" &&
				physicalModelPolicyValue !== "catalog-role" &&
				physicalModelPolicyValue !== "line"
			) {
				throw configError(
					`profile ${index} field physicalModelPolicy must be exact, catalog-role or line`,
				);
			}
			physicalModelPolicy = physicalModelPolicyValue;
		}
		let line: QualityApprovedLine | undefined;
		if (physicalModelPolicy === "line") {
			const lines = CODEX_MODEL_LINES;
			line = lines.find((supported) => supported === candidate.line);
			if (!line) {
				throw configError(
					`profile ${index} physicalModelPolicy line requires line ${[...lines].sort().join(" or ")}`,
				);
			}
			// The pool is what binds same-family subagents to the line's model;
			// an exact-account route would send them the account's family slot.
			if (selection !== "capability") {
				throw configError(
					`profile ${index} physicalModelPolicy line requires selection capability`,
				);
			}
		} else if (candidate.line !== undefined) {
			throw configError(
				`profile ${index} field line requires physicalModelPolicy line`,
			);
		}
		const followsCatalog =
			physicalModelPolicy === "catalog-role" || physicalModelPolicy === "line";
		if (selection === "capability") {
			if (!expectedProvider) {
				throw configError(
					`profile ${index} capability selection requires expectedProvider`,
				);
			}
			// A catalog-role or line pool admits accounts by their own catalog
			// evidence, so it deliberately has no fixed model to require here.
			if (!expectedPhysicalModel && !followsCatalog) {
				throw configError(
					`profile ${index} capability selection requires expectedPhysicalModel`,
				);
			}
		}
		if (physicalModelPolicy !== undefined && followsCatalog) {
			if (expectedProvider !== CATALOG_ROLE_PROVIDER) {
				throw configError(
					`profile ${index} physicalModelPolicy ${physicalModelPolicy} requires expectedProvider ${CATALOG_ROLE_PROVIDER}`,
				);
			}
			if (expectedPhysicalModel !== undefined) {
				throw configError(
					`profile ${index} physicalModelPolicy ${physicalModelPolicy} must omit expectedPhysicalModel`,
				);
			}
			// The model moves with the catalog, so a fixed capacity claim would
			// silently go stale; capacity comes from the catalog snapshot instead.
			if (contextWindow !== undefined || maxOutputTokens !== undefined) {
				throw configError(
					`profile ${index} physicalModelPolicy ${physicalModelPolicy} must omit contextWindow and maxOutputTokens`,
				);
			}
			const roleLogicalModel = requiredString(
				candidate,
				"logicalModel",
				index,
				MAX_MODEL_ID_LENGTH,
			);
			if (getModelFamily(roleLogicalModel) === null) {
				throw configError(
					`profile ${index} physicalModelPolicy ${physicalModelPolicy} requires a logicalModel in the fable, opus, sonnet or haiku family`,
				);
			}
		}

		const writtenLogicalModel = requiredString(
			candidate,
			"logicalModel",
			index,
			MAX_MODEL_ID_LENGTH,
		);
		// A bare family name ("opus", "mythos") on a profile that does not follow a
		// catalog means "this family's current model". Resolve it here, so every
		// reader of logicalModel sees a concrete id and no bare alias is ever sent
		// upstream; ModelRouteProfileController parses the same text again when
		// a family's newest model changes, so the lane follows the release. A
		// catalog-following profile keeps its value: there it only names the role
		// or line the catalog fills in.
		const logicalModel = followsCatalog
			? writtenLogicalModel
			: resolveRouteProfileModelAlias(writtenLogicalModel);
		// A route-only family (Mythos) is served only to accounts holding a
		// grant, so its bare name needs a route pinned to one account; a pool
		// would spread it across every account of the provider.
		if (
			selection === "capability" &&
			logicalModel !== writtenLogicalModel &&
			isRouteOnlyClaudeModelId(logicalModel)
		) {
			throw configError(
				`profile ${index} logicalModel ${writtenLogicalModel} requires an accountId; a capability pool cannot serve a route-only model`,
			);
		}

		const discoveryModelId =
			clientContextWindowHint === "1m" ? `${publicModelId}[1m]` : publicModelId;
		const profile: ModelRouteProfile = {
			id,
			publicModelId,
			discoveryModelId,
			...(aliases === undefined ? {} : { aliases }),
			displayName: requiredString(
				candidate,
				"displayName",
				index,
				MAX_DISPLAY_NAME_LENGTH,
			),
			description: optionalString(
				candidate,
				"description",
				index,
				MAX_DESCRIPTION_LENGTH,
			),
			...(accountId === undefined ? {} : { accountId }),
			...(selection === undefined ? {} : { selection }),
			...(exclusiveAccount === undefined ? {} : { exclusiveAccount }),
			...(contextWindow === undefined ? {} : { contextWindow }),
			...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
			...(clientContextWindowHint === undefined
				? {}
				: { clientContextWindowHint }),
			logicalModel,
			defaultEffort,
			expectedProvider,
			expectedPhysicalModel,
			// Added only when configured so existing profiles stay byte-identical.
			...(physicalModelPolicy === undefined ? {} : { physicalModelPolicy }),
			...(line === undefined ? {} : { line }),
			...(webSearchHelper === undefined ? {} : { webSearchHelper }),
			...(sideRequests === undefined ? {} : { sideRequests }),
		};
		return Object.freeze(profile);
	});
}

interface ModelRouteSessionState {
	readonly profile: ModelRouteProfile;
	readonly touchedAt: number;
}

interface ModelRouteProfileIndex {
	readonly profilesById: ReadonlyMap<string, ModelRouteProfile>;
	/** Each lane under its id and every alias (a former id it still answers to). */
	readonly profilesByIdOrAlias: ReadonlyMap<string, ModelRouteProfile>;
	readonly profilesByPublicModelId: ReadonlyMap<string, ModelRouteProfile>;
	readonly profileOnlyAccountIds: ReadonlySet<string>;
}

function indexModelRouteProfiles(
	profiles: readonly ModelRouteProfile[],
): ModelRouteProfileIndex {
	const profileOnlyAccountIds = new Set<string>();
	const profilesByPublicModelId = new Map<string, ModelRouteProfile>();
	const profilesByIdOrAlias = new Map<string, ModelRouteProfile>();
	for (const profile of profiles) {
		// The parser keeps ids and aliases unique across the whole set.
		for (const id of [profile.id, ...(profile.aliases ?? [])]) {
			profilesByIdOrAlias.set(id, profile);
		}
		if (
			profile.exclusiveAccount &&
			profile.selection === undefined &&
			profile.accountId !== undefined
		) {
			profileOnlyAccountIds.add(profile.accountId);
		}
		for (const modelId of modelRouteProfileModelIds(profile)) {
			profilesByPublicModelId.set(modelId, profile);
		}
	}
	return {
		profilesById: new Map(profiles.map((profile) => [profile.id, profile])),
		profilesByIdOrAlias,
		profilesByPublicModelId,
		profileOnlyAccountIds,
	};
}

interface ModelRouteRootIntent {
	readonly generation: number;
	readonly reservedAt: number;
}

interface ModelRouteRootIntentState {
	/**
	 * Pending roots in reservation order. Keep only the two newest requests in a
	 * lineage so a rejected newer request can restore its immediate predecessor
	 * without retaining an unbounded recursive chain.
	 */
	readonly entries: readonly ModelRouteRootIntent[];
}

export interface ModelRouteRootIntentInput {
	/** Stable non-secret identity derived by the authenticated caller layer. */
	readonly callerIdentity: string | null | undefined;
	readonly sessionId: string | null | undefined;
	/** Server-derived Claude Code child-agent classification. */
	readonly isSubagent: boolean;
}

export interface ModelRouteResolutionInput {
	/** Stable non-secret identity derived by the authenticated caller layer. */
	readonly callerIdentity: string | null | undefined;
	readonly requestModel: string | null | undefined;
	readonly sessionId: string | null | undefined;
	/** Server-derived Claude Code child-agent classification. */
	readonly isSubagent: boolean;
}

export type ModelRouteResolution =
	| {
			readonly kind: "route";
			readonly source: "explicit";
			readonly profile: ModelRouteProfile;
			/** Null only when no stable caller/session key exists. */
			readonly generation: number | null;
	  }
	| {
			readonly kind: "route";
			readonly source: "inherited";
			readonly profile: ModelRouteProfile;
	  }
	| {
			readonly kind: "unavailable";
			readonly reason: "unbound_child_profile";
	  }
	| { readonly kind: "native" };

/** The route a session last chose; null is a recorded switch to a native model. */
export interface ModelRouteStoredBinding {
	readonly routeProfileId: string | null;
	readonly touchedAt: number;
}

/** Where bindings outlive the process. A newer `touchedAt` always wins. */
export interface ModelRouteBindingStore {
	loadModelRouteBinding(
		apiKeyId: string,
		sessionId: string,
	): Promise<ModelRouteStoredBinding | null>;
	saveModelRouteBinding(
		apiKeyId: string,
		sessionId: string,
		binding: ModelRouteStoredBinding,
	): Promise<void>;
}

export interface ModelRouteSessionRegistryOptions {
	readonly ttlMs?: number;
	readonly maxEntries?: number;
	readonly now?: () => number;
	/** Keeps bindings across processes. Without it they last as long as this one. */
	readonly store?: ModelRouteBindingStore;
	/** The longest a session's first request waits for its stored route. */
	readonly loadBudgetMs?: number;
}

const API_KEY_CALLER_PREFIX = "api-key-id:";
const DEFAULT_LOAD_BUDGET_MS = 3000;
/** A route in use is re-stored this often per TTL: every five minutes at the default. */
const SAVES_PER_TTL = 60;

/** Where a binding key is stored, or null when its caller identity ends with the process. */
function storeTarget(
	key: string,
): { apiKeyId: string; sessionId: string } | null {
	const [caller, sessionId] = JSON.parse(key) as [string, string];
	return caller.startsWith(API_KEY_CALLER_PREFIX)
		? { apiKeyId: caller.slice(API_KEY_CALLER_PREFIX.length), sessionId }
		: null;
}

/**
 * The caller identity the proxy derives for a request authenticated by an API
 * key. Only these bindings are stored: any other identity is a digest that
 * changes with every process.
 */
export function apiKeyRouteCallerIdentity(
	apiKeyId: string | null | undefined,
): string | null {
	const id = apiKeyId?.trim();
	return id ? `${API_KEY_CALLER_PREFIX}${id}` : null;
}

/**
 * Bounded process-local bindings for one Claude Code session tree. Route
 * choices are scoped by a stable authenticated caller identity so spoofing a
 * session header cannot change another caller's account route. With a store, a
 * choice is written as it is made and read back by the next process.
 */
export class ModelRouteSessionRegistry {
	// Replaced together by setProfiles when lanes are edited live (#971).
	private profilesByPublicModelId: ReadonlyMap<string, ModelRouteProfile>;
	private profilesById: ReadonlyMap<string, ModelRouteProfile>;
	private profilesByIdOrAlias: ReadonlyMap<string, ModelRouteProfile>;
	private profileOnlyAccountIds: ReadonlySet<string>;
	private readonly sessions = new Map<string, ModelRouteSessionState>();
	private readonly rootIntents = new Map<string, ModelRouteRootIntentState>();
	private readonly ttlMs: number;
	private readonly maxEntries: number;
	private readonly now: () => number;
	private lastGeneration = 0;
	private readonly store: ModelRouteBindingStore | undefined;
	private readonly loadBudgetMs: number;
	/**
	 * What the store holds for each session this process has read or decided. A
	 * session listed here is never read again, so a late read cannot undo a live
	 * choice. An undefined profile means a write failed; the next one retries.
	 */
	private readonly stored = new Map<
		string,
		{ routeProfileId: string | null | undefined; touchedAt: number }
	>();
	private readonly loads = new Map<string, Promise<void>>();

	constructor(
		profiles: readonly ModelRouteProfile[],
		options: ModelRouteSessionRegistryOptions = {},
	) {
		this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
		this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
		this.now = options.now ?? Date.now;
		this.store = options.store;
		this.loadBudgetMs = options.loadBudgetMs ?? DEFAULT_LOAD_BUDGET_MS;
		if (!Number.isFinite(this.ttlMs) || this.ttlMs <= 0) {
			throw new Error("Model route session TTL must be a positive number");
		}
		if (!Number.isInteger(this.maxEntries) || this.maxEntries <= 0) {
			throw new Error(
				"Model route session entry cap must be a positive integer",
			);
		}
		const index = indexModelRouteProfiles(profiles);
		this.profilesById = index.profilesById;
		this.profilesByIdOrAlias = index.profilesByIdOrAlias;
		this.profilesByPublicModelId = index.profilesByPublicModelId;
		this.profileOnlyAccountIds = index.profileOnlyAccountIds;
	}

	/**
	 * Replace the configured lanes in place (#971). The registry instance, and so
	 * its bindings, root intents and restore gate, survives the edit. A bound
	 * session follows its lane's new definition, including a rename that keeps
	 * the old id as an alias; a binding whose lane was deleted is dropped, as
	 * when a deploy removes a lane. In-flight requests keep the profile object
	 * they resolved, and every lookup by its id finds the lane as it is now.
	 */
	setProfiles(profiles: readonly ModelRouteProfile[]): void {
		const index = indexModelRouteProfiles(profiles);
		this.profilesById = index.profilesById;
		this.profilesByIdOrAlias = index.profilesByIdOrAlias;
		this.profilesByPublicModelId = index.profilesByPublicModelId;
		this.profileOnlyAccountIds = index.profileOnlyAccountIds;
		// Setting an existing key keeps its position, so recency order survives.
		for (const [key, state] of this.sessions) {
			const next = this.currentProfile(state.profile.id);
			if (!next) {
				this.sessions.delete(key);
			} else if (next !== state.profile) {
				this.sessions.set(key, { ...state, profile: next });
			}
		}
	}

	get size(): number {
		return this.sessions.size;
	}

	get hasProfiles(): boolean {
		return this.profilesByPublicModelId.size > 0;
	}

	hasPublicModelId(modelId: string): boolean {
		return this.profilesByPublicModelId.has(modelId);
	}

	/**
	 * The lane a profile id names now: the lane with that id, or the lane that
	 * kept it as an alias when it was renamed. A profile a request captured
	 * before a live edit (#971) is looked up through this, never by object.
	 */
	private currentProfile(profileId: string): ModelRouteProfile | undefined {
		return this.profilesByIdOrAlias.get(profileId);
	}

	/** Whether `modelId` is a picker id of the lane `profile` is now. */
	isPublicModelIdForProfile(
		modelId: string,
		profile: ModelRouteProfile,
	): boolean {
		const current = this.currentProfile(profile.id);
		return (
			current !== undefined &&
			this.profilesByPublicModelId.get(modelId) === current
		);
	}

	isProfileOnlyAccount(accountId: string): boolean {
		return this.profileOnlyAccountIds.has(accountId);
	}

	isExactProfileAccount(
		profile: ModelRouteProfile,
		accountId: string,
	): boolean {
		return profile.selection === undefined && profile.accountId === accountId;
	}

	isExactProfileRouteForAccount(profileId: string, accountId: string): boolean {
		const profile = this.currentProfile(profileId);
		return (
			profile !== undefined && this.isExactProfileAccount(profile, accountId)
		);
	}

	/** Configured profiles in configuration order. */
	getProfiles(): readonly ModelRouteProfile[] {
		return Array.from(this.profilesById.values());
	}

	/**
	 * Static rows labelled with the operator's `displayName`. Discovery serves
	 * live labels from model-route-discovery.ts and falls back to these only
	 * when it cannot read accounts.
	 */
	getDiscoveryModels(): ReadonlyArray<{
		readonly id: string;
		readonly display_name: string;
		readonly description: string;
	}> {
		return Array.from(this.profilesById.values(), (profile) => ({
			id: profile.discoveryModelId,
			display_name: profile.displayName,
			description: describeModelRouteProfileFlow(profile),
		}));
	}

	/**
	 * Read the route an earlier process stored for this session, once. Await the
	 * result before resolving a route: it settles when the row is in, or after
	 * the budget, and is null when there is nothing to wait for. A failed read is
	 * retried by the session's next request.
	 */
	loadBinding(input: {
		readonly callerIdentity: string | null | undefined;
		readonly sessionId: string | null | undefined;
	}): Promise<void> | null {
		const store = this.store;
		const key = this.bindingKey(input.callerIdentity, input.sessionId);
		if (!store || !this.hasProfiles || !key || this.stored.has(key))
			return null;
		const pending = this.loads.get(key);
		if (pending) return pending;
		const target = storeTarget(key);
		if (!target) return null;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const read = store
			.loadModelRouteBinding(target.apiKeyId, target.sessionId)
			.then(
				(row) => this.installStoredBinding(key, row),
				(error) => log.warn("Could not read a stored model route", { error }),
			)
			.finally(() => {
				clearTimeout(timer);
				this.loads.delete(key);
			});
		const load = Promise.race([
			read,
			new Promise<void>((resolve) => {
				timer = setTimeout(resolve, this.loadBudgetMs);
			}),
		]);
		this.loads.set(key, load);
		return load;
	}

	private installStoredBinding(
		key: string,
		row: ModelRouteStoredBinding | null,
	): void {
		// Live traffic decided while the read ran; never overwrite it.
		if (this.stored.has(key)) return;
		this.noteStored(key, row ?? { routeProfileId: null, touchedAt: 0 });
		if (!row?.routeProfileId || this.sessions.has(key)) return;
		const profile = this.currentProfile(row.routeProfileId);
		const now = this.now();
		const touchedAt = Math.min(row.touchedAt, now);
		if (!profile || now - touchedAt >= this.ttlMs) return;
		this.evictOldestIfFull(this.sessions);
		this.sessions.set(key, { profile, touchedAt });
	}

	/** Write a session's choice when it changed, or when the stored time is getting old. */
	private saveBinding(key: string, routeProfileId: string | null): void {
		if (!this.store) return;
		const now = this.now();
		const held = this.stored.get(key);
		if (
			held?.routeProfileId === routeProfileId &&
			(routeProfileId === null ||
				now - held.touchedAt < this.ttlMs / SAVES_PER_TTL)
		) {
			return;
		}
		const target = storeTarget(key);
		if (!target) return;
		const binding = { routeProfileId, touchedAt: now };
		this.noteStored(key, binding);
		this.store
			.saveModelRouteBinding(target.apiKeyId, target.sessionId, binding)
			.catch((error) => {
				log.warn("Could not store a model route", { error });
				if (this.stored.get(key) === binding)
					this.noteStored(key, { routeProfileId: undefined, touchedAt: now });
			});
	}

	private noteStored(
		key: string,
		entry: { routeProfileId: string | null | undefined; touchedAt: number },
	): void {
		if (!this.stored.delete(key)) this.evictOldestIfFull(this.stored);
		this.stored.set(key, entry);
	}

	/**
	 * Capture root-request order before body buffering or interception can await and
	 * reorder requests. Children and request-scoped callers never reserve intent.
	 */
	beginRootIntent(input: ModelRouteRootIntentInput): number | null {
		if (!this.hasProfiles || input.isSubagent) return null;
		const key = this.bindingKey(input.callerIdentity, input.sessionId);
		if (!key) return null;
		const now = this.now();
		const existing = this.getRootIntentState(key, now);
		if (!existing) this.evictOldestIfFull(this.rootIntents);
		const generation = this.nextGeneration();
		// Map insertion order is the O(1) recency index used by bounded eviction.
		// Only reservation refreshes a lineage's recency; prune/cancel must not let
		// a stalled request retain capacity indefinitely.
		this.rootIntents.delete(key);
		this.rootIntents.set(key, {
			entries: [
				...(existing?.entries ?? []),
				{ generation, reservedAt: now },
			].slice(-2),
		});
		return generation;
	}

	/**
	 * Withdraw a request's own reservation, wherever it sits: a root that
	 * terminates before it is routed, or a helper at classification. Removing an
	 * older entry leaves a later root newest, so it is never disturbed, and a
	 * withdrawn generation can never become current again when a newer root aborts.
	 */
	cancelRootIntent(
		input: ModelRouteRootIntentInput,
		generation: number | null,
	): boolean {
		if (input.isSubagent || generation === null) return false;
		const key = this.bindingKey(input.callerIdentity, input.sessionId);
		if (!key) return false;
		const current = this.getRootIntentState(key, this.now());
		if (!current) return false;
		const entries = current.entries.filter(
			(entry) => entry.generation !== generation,
		);
		if (entries.length === current.entries.length) return false;
		if (entries.length === 0) {
			this.rootIntents.delete(key);
		} else {
			// Updating an existing Map key preserves its insertion position, so a
			// cancellation never refreshes this lineage's global-capacity recency.
			this.rootIntents.set(key, { entries });
		}
		return true;
	}

	/**
	 * The profile `resolve` would route this request to, read without
	 * refreshing a binding or using a root intent. The proxy classifies side
	 * requests (#1178) against it first, so a request that leaves the profile
	 * never keeps the session's binding alive.
	 */
	peekProfile(input: ModelRouteResolutionInput): ModelRouteProfile | undefined {
		if (input.isSubagent) {
			const key = this.bindingKey(input.callerIdentity, input.sessionId);
			return key ? this.getBinding(key, false) : undefined;
		}
		return this.profilesByPublicModelId.get(input.requestModel?.trim() ?? "");
	}

	resolve(
		input: ModelRouteResolutionInput,
		rootIntentGeneration: number | null = null,
		options: { readonly touchInheritedBinding?: boolean } = {},
	): ModelRouteResolution {
		const requestModel = input.requestModel?.trim() ?? "";
		const explicitProfile = this.profilesByPublicModelId.get(requestModel);
		const bindingKey = this.bindingKey(input.callerIdentity, input.sessionId);
		if (input.isSubagent) {
			if (bindingKey) {
				const inherited = this.getBinding(
					bindingKey,
					options.touchInheritedBinding !== false,
				);
				if (inherited) {
					return {
						kind: "route",
						source: "inherited",
						profile: inherited,
					};
				}
			}
			return explicitProfile
				? { kind: "unavailable", reason: "unbound_child_profile" }
				: { kind: "native" };
		}

		if (explicitProfile) {
			const generation = bindingKey
				? this.prepareExplicitRootIntent(bindingKey, rootIntentGeneration)
				: null;
			return {
				kind: "route",
				source: "explicit",
				profile: explicitProfile,
				generation,
			};
		}

		// Native roots are provisional too. A later malformed/injected picker must
		// not clear an admitted binding before the native route is actually accepted.
		return { kind: "native" };
	}

	/** Commit an explicit root selection only after its exact route is admitted. */
	commitExplicit(
		input: ModelRouteResolutionInput,
		resolution: ModelRouteResolution,
	): void {
		if (
			input.isSubagent ||
			resolution.kind !== "route" ||
			resolution.source !== "explicit"
		) {
			return;
		}
		const bindingKey = this.bindingKey(input.callerIdentity, input.sessionId);
		if (!bindingKey || resolution.generation === null) return;
		const now = this.now();
		if (!this.isCurrentRootIntent(bindingKey, resolution.generation, now)) {
			return;
		}
		const state = this.getSessionState(bindingKey, now, false);
		if (!state) this.evictOldestIfFull(this.sessions);
		this.setSessionState(bindingKey, {
			profile: resolution.profile,
			touchedAt: now,
		});
		// A successful choice makes all earlier pending roots stale. This prevents
		// any late commit or cancellation from reviving obsolete lineage state.
		this.rootIntents.delete(bindingKey);
	}

	/** Commit a native root selection only after its route is accepted. */
	commitNative(
		input: ModelRouteResolutionInput,
		resolution: ModelRouteResolution,
		generation: number | null,
	): void {
		if (input.isSubagent || resolution.kind !== "native") return;
		const bindingKey = this.bindingKey(input.callerIdentity, input.sessionId);
		if (!bindingKey) return;
		if (!this.isCurrentRootIntent(bindingKey, generation, this.now())) return;
		this.sessions.delete(bindingKey);
		this.saveBinding(bindingKey, null);
		// A successful choice makes all earlier pending roots stale. This prevents
		// an older explicit root from restoring a route after a native switch.
		this.rootIntents.delete(bindingKey);
	}

	private bindingKey(
		callerIdentity: string | null | undefined,
		sessionId: string | null | undefined,
	): string | null {
		const caller = callerIdentity?.trim();
		const session = sessionId?.trim();
		if (!caller || !session) return null;
		return JSON.stringify([caller, session]);
	}

	private prepareExplicitRootIntent(
		key: string,
		generation: number | null,
	): number | null {
		const now = this.now();
		if (!this.isCurrentRootIntent(key, generation, now)) return null;
		return generation;
	}

	private isCurrentRootIntent(
		key: string,
		generation: number | null,
		now: number,
	): generation is number {
		if (generation === null) return false;
		return (
			this.getRootIntentState(key, now)?.entries.at(-1)?.generation ===
			generation
		);
	}

	private getRootIntentState(
		key: string,
		now: number,
	): ModelRouteRootIntentState | undefined {
		const state = this.rootIntents.get(key);
		if (!state) return undefined;
		const entries = state.entries.filter(
			(entry) => now - entry.reservedAt < this.ttlMs,
		);
		if (entries.length === 0) {
			this.rootIntents.delete(key);
			return undefined;
		}
		if (entries.length !== state.entries.length) {
			// Map#set on the current key intentionally preserves global LRU order.
			this.rootIntents.set(key, { entries });
		}
		return { entries };
	}

	private getBinding(
		key: string,
		touchBinding = true,
	): ModelRouteProfile | undefined {
		const now = this.now();
		const state = this.getSessionState(key, now, touchBinding);
		return state?.profile;
	}

	private getSessionState(
		key: string,
		now: number,
		touchBinding: boolean,
	): ModelRouteSessionState | undefined {
		const state = this.sessions.get(key);
		if (!state) return undefined;
		if (now - state.touchedAt >= this.ttlMs) {
			this.sessions.delete(key);
			return undefined;
		}
		if (touchBinding) {
			const touched = { ...state, touchedAt: now };
			this.setSessionState(key, touched);
			return touched;
		}
		return state;
	}

	private nextGeneration(): number {
		if (this.lastGeneration >= Number.MAX_SAFE_INTEGER) {
			throw new Error("Model route intent generation exhausted");
		}
		this.lastGeneration += 1;
		return this.lastGeneration;
	}

	private setSessionState(key: string, state: ModelRouteSessionState): void {
		this.sessions.delete(key);
		// A request resolved before a live edit (#971) binds the lane as it is
		// now; one whose lane was deleted meanwhile binds nothing.
		const profile = this.currentProfile(state.profile.id);
		if (!profile) return;
		this.sessions.set(
			key,
			profile === state.profile ? state : { ...state, profile },
		);
		this.saveBinding(key, profile.id);
	}

	private evictOldestIfFull<T>(map: Map<string, T>): void {
		if (map.size < this.maxEntries) return;
		const oldestKey = map.keys().next().value;
		if (oldestKey !== undefined) map.delete(oldestKey);
	}
}
