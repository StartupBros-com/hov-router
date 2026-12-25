import { promises as fs, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { getRouterCacheDir } from "./cache-dir";
import { catalogSectionForModel } from "./catalog-diff";
import { TIME_CONSTANTS } from "./constants";
import {
	CLAUDE_MODEL_IDS,
	MODEL_DISPLAY_NAMES,
	ROUTE_ONLY_CLAUDE_MODEL_IDS,
} from "./models";

export interface TokenBreakdown {
	inputTokens?: number;
	outputTokens?: number;
	cacheReadInputTokens?: number;
	cacheCreationInputTokens?: number;
	/**
	 * The part of `cacheCreationInputTokens` written with a one-hour TTL, never
	 * an addition to it. Absent when the provider reported no split.
	 */
	cacheCreation1hInputTokens?: number;
}

/**
 * Base per-1M-token rates, mirroring models.dev's `Cost` shape.
 */
export interface BaseModelCost {
	input: number;
	output: number;
	cache_read?: number;
	cache_write?: number;
}

/**
 * A single long-context pricing tier, mirroring models.dev's `CostTier`
 * (a `Cost` plus the context-length threshold it applies above).
 */
export interface ModelCostTier extends BaseModelCost {
	tier: {
		type?: "context";
		size: number;
	};
}

export interface ModelCost extends BaseModelCost {
	/**
	 * Legacy compatibility field: models.dev mechanically derives this from
	 * `tiers` (the single tier entry with size >= 200_000) when generating its
	 * catalogue - see `normalizeCost()` in models.dev's own generator. `tiers`
	 * is therefore the authoritative shape; this is a fallback for catalogue
	 * snapshots that only carry the legacy field.
	 */
	context_over_200k?: BaseModelCost;
	/** Explicit long-context tiers, sorted by nothing in particular on read. */
	tiers?: ModelCostTier[];
}

export interface ModelDef {
	id: string;
	name: string;
	cost?: ModelCost;
	/**
	 * models.dev also publishes each model's modalities. Only read by
	 * listCatalogueModels (to drop models that provably cannot emit text);
	 * pricing itself ignores it. Optional because the bundled fallback
	 * entries do not carry it.
	 */
	modalities?: { input?: string[]; output?: string[] };
	/** Context/input/output token limits, when the catalogue publishes them. */
	limit?: { context?: number; input?: number; output?: number };
	/** ISO date (YYYY-MM or YYYY-MM-DD) the model was released, when known. */
	release_date?: string;
	/** models.dev model line (e.g. "claude-opus"), when published. */
	family?: string;
	/** models.dev lifecycle marker ("alpha", "beta" or "deprecated"), when set. */
	status?: string;
	/** Whether the model supports tool calling, when the catalogue declares it. */
	tool_call?: boolean;
}

export interface ApiResponse {
	[provider: string]: {
		models?: {
			[modelId: string]: ModelDef;
		};
	};
}

// Bundled fallback pricing for Anthropic models (dollars per 1M tokens)
const BUNDLED_PRICING: ApiResponse = {
	anthropic: {
		models: {
			[CLAUDE_MODEL_IDS.HAIKU_4_5]: {
				id: CLAUDE_MODEL_IDS.HAIKU_4_5,
				name: MODEL_DISPLAY_NAMES[CLAUDE_MODEL_IDS.HAIKU_4_5],
				cost: {
					input: 1,
					output: 5,
					cache_read: 0.1,
					cache_write: 1.25,
				},
			},
			// Haiku 5.5: base rate applies to prompts up to 100,000 tokens; above
			// that the whole request prices at the tier. Source:
			// https://platform.claude.com/docs/en/about-claude/pricing
			[CLAUDE_MODEL_IDS.HAIKU_5_5]: {
				id: CLAUDE_MODEL_IDS.HAIKU_5_5,
				name: MODEL_DISPLAY_NAMES[CLAUDE_MODEL_IDS.HAIKU_5_5],
				cost: {
					input: 0.1,
					output: 0.5,
					cache_read: 0.01,
					cache_write: 0.125,
					tiers: [
						{
							input: 0.5,
							output: 2.5,
							cache_read: 0.05,
							cache_write: 0.625,
							tier: { type: "context", size: 100_000 },
						},
					],
				},
			},
			[CLAUDE_MODEL_IDS.SONNET_4]: {
				id: CLAUDE_MODEL_IDS.SONNET_4,
				name: MODEL_DISPLAY_NAMES[CLAUDE_MODEL_IDS.SONNET_4],
				cost: {
					input: 3,
					output: 15,
					cache_read: 0.3,
					cache_write: 3.75,
				},
			},
			[CLAUDE_MODEL_IDS.SONNET_4_5]: {
				id: CLAUDE_MODEL_IDS.SONNET_4_5,
				name: MODEL_DISPLAY_NAMES[CLAUDE_MODEL_IDS.SONNET_4_5],
				cost: {
					input: 3,
					output: 15,
					cache_read: 0.3,
					cache_write: 3.75,
				},
			},
			[CLAUDE_MODEL_IDS.SONNET_4_6]: {
				id: CLAUDE_MODEL_IDS.SONNET_4_6,
				name: MODEL_DISPLAY_NAMES[CLAUDE_MODEL_IDS.SONNET_4_6],
				cost: {
					input: 3,
					output: 15,
					cache_read: 0.3,
					cache_write: 3.75,
				},
			},
			[CLAUDE_MODEL_IDS.SONNET_5]: {
				id: CLAUDE_MODEL_IDS.SONNET_5,
				name: MODEL_DISPLAY_NAMES[CLAUDE_MODEL_IDS.SONNET_5],
				cost: {
					// $2/$10 is now the standard price; the planned $3/$15 increase will
					// not occur (https://platform.claude.com/docs/en/about-claude/pricing).
					input: 2,
					output: 10,
					cache_read: 0.2,
					cache_write: 2.5,
				},
			},
			[CLAUDE_MODEL_IDS.SONNET_5_5]: {
				id: CLAUDE_MODEL_IDS.SONNET_5_5,
				name: MODEL_DISPLAY_NAMES[CLAUDE_MODEL_IDS.SONNET_5_5],
				cost: {
					input: 2,
					output: 10,
					// Cache hits on Opus 5.5 and Sonnet 5.5 are 0.05x base input (pricing page footnote 2).
					cache_read: 0.1,
					cache_write: 2.5,
				},
			},
			[CLAUDE_MODEL_IDS.OPUS_4]: {
				id: CLAUDE_MODEL_IDS.OPUS_4,
				name: MODEL_DISPLAY_NAMES[CLAUDE_MODEL_IDS.OPUS_4],
				cost: {
					input: 15,
					output: 75,
					cache_read: 1.5,
					cache_write: 18.75,
				},
			},
			[CLAUDE_MODEL_IDS.OPUS_4_1]: {
				id: CLAUDE_MODEL_IDS.OPUS_4_1,
				name: MODEL_DISPLAY_NAMES[CLAUDE_MODEL_IDS.OPUS_4_1],
				cost: {
					input: 15,
					output: 75,
					cache_read: 1.5,
					cache_write: 18.75,
				},
			},
			[CLAUDE_MODEL_IDS.OPUS_4_5]: {
				id: CLAUDE_MODEL_IDS.OPUS_4_5,
				name: MODEL_DISPLAY_NAMES[CLAUDE_MODEL_IDS.OPUS_4_5],
				cost: {
					input: 5,
					output: 25,
					cache_read: 0.5,
					cache_write: 6.25,
				},
			},
			[CLAUDE_MODEL_IDS.OPUS_4_6]: {
				id: CLAUDE_MODEL_IDS.OPUS_4_6,
				name: MODEL_DISPLAY_NAMES[CLAUDE_MODEL_IDS.OPUS_4_6],
				cost: {
					input: 5,
					output: 25,
					cache_read: 0.5,
					cache_write: 6.25,
				},
			},
			[CLAUDE_MODEL_IDS.OPUS_4_7]: {
				id: CLAUDE_MODEL_IDS.OPUS_4_7,
				name: MODEL_DISPLAY_NAMES[CLAUDE_MODEL_IDS.OPUS_4_7],
				cost: {
					input: 5,
					output: 25,
					cache_read: 0.5,
					cache_write: 6.25,
				},
			},
			[CLAUDE_MODEL_IDS.OPUS_4_8]: {
				id: CLAUDE_MODEL_IDS.OPUS_4_8,
				name: MODEL_DISPLAY_NAMES[CLAUDE_MODEL_IDS.OPUS_4_8],
				cost: {
					input: 5,
					output: 25,
					cache_read: 0.5,
					cache_write: 6.25,
				},
			},
			[CLAUDE_MODEL_IDS.OPUS_5]: {
				id: CLAUDE_MODEL_IDS.OPUS_5,
				name: MODEL_DISPLAY_NAMES[CLAUDE_MODEL_IDS.OPUS_5],
				cost: {
					input: 5,
					output: 25,
					cache_read: 0.5,
					cache_write: 6.25,
				},
			},
			[CLAUDE_MODEL_IDS.OPUS_5_5]: {
				id: CLAUDE_MODEL_IDS.OPUS_5_5,
				name: MODEL_DISPLAY_NAMES[CLAUDE_MODEL_IDS.OPUS_5_5],
				cost: {
					input: 4,
					output: 20,
					cache_read: 0.2,
					cache_write: 5,
				},
			},
			[CLAUDE_MODEL_IDS.FABLE_5]: {
				id: CLAUDE_MODEL_IDS.FABLE_5,
				name: MODEL_DISPLAY_NAMES[CLAUDE_MODEL_IDS.FABLE_5],
				cost: {
					input: 10,
					output: 50,
					cache_read: 1,
					cache_write: 12.5,
				},
			},
			[CLAUDE_MODEL_IDS.FABLE_5_1]: {
				id: CLAUDE_MODEL_IDS.FABLE_5_1,
				name: MODEL_DISPLAY_NAMES[CLAUDE_MODEL_IDS.FABLE_5_1],
				cost: {
					input: 10,
					output: 50,
					cache_read: 0.25,
					// The published 5-minute write rate. estimateCostUSD prices one-hour writes separately.
					cache_write: 12.5,
					// Source: https://platform.claude.com/docs/en/about-claude/pricing
				},
			},
			[CLAUDE_MODEL_IDS.FABLE_5_2]: {
				id: CLAUDE_MODEL_IDS.FABLE_5_2,
				name: MODEL_DISPLAY_NAMES[CLAUDE_MODEL_IDS.FABLE_5_2],
				cost: {
					input: 8,
					output: 40,
					cache_read: 0.2,
					// The published 5-minute write rate. estimateCostUSD prices one-hour writes separately.
					cache_write: 10,
					// Source: https://platform.claude.com/docs/en/about-claude/pricing
				},
			},
			// Mythos 5.2 lists at the same rates as Fable 5.2 (Mythos 5.1 and 5
			// likewise match Fable 5.1 and 5). models.dev's anthropic section
			// does not list Mythos, so this entry is its only price.
			[ROUTE_ONLY_CLAUDE_MODEL_IDS.MYTHOS_5_2]: {
				id: ROUTE_ONLY_CLAUDE_MODEL_IDS.MYTHOS_5_2,
				name: MODEL_DISPLAY_NAMES[ROUTE_ONLY_CLAUDE_MODEL_IDS.MYTHOS_5_2],
				cost: {
					input: 8,
					output: 40,
					cache_read: 0.2,
					// The published 5-minute write rate. estimateCostUSD prices one-hour writes separately.
					cache_write: 10,
					// Source: https://platform.claude.com/docs/en/about-claude/pricing
				},
			},
		},
	},
};

// Pricing for Zhipu AI models (GLM models)
BUNDLED_PRICING.zai = {
	models: {
		"glm-4.5": {
			id: "glm-4.5",
			name: "GLM-4.5",
			cost: {
				input: 0.6,
				output: 2.2,
				cache_read: 0.11,
				cache_write: 0,
			},
		},
		"glm-4.5-air": {
			id: "glm-4.5-air",
			name: "GLM-4.5-Air",
			cost: {
				input: 0.2,
				output: 1.1,
				cache_read: 0.03,
				cache_write: 0,
			},
		},
		"glm-4.6": {
			id: "glm-4.6",
			name: "GLM-4.6",
			cost: {
				input: 0.6,
				output: 2.2,
				cache_read: 0.11,
				cache_write: 0,
			},
		},
		"glm-4.6-air": {
			id: "glm-4.6-air",
			name: "GLM-4.6-Air",
			cost: {
				input: 0.2,
				output: 1.1,
				cache_read: 0.03,
				cache_write: 0,
			},
		},
	},
};

// Pricing for Minimax models (dollars per 1M tokens)
BUNDLED_PRICING.minimax = {
	models: {
		"MiniMax-M2": {
			id: "MiniMax-M2",
			name: "MiniMax-M2",
			cost: {
				input: 0.3,
				output: 1.2,
				// Cache pricing not available for Minimax models
			},
		},
	},
};

// Pricing for Meta Model API / Muse Spark models (dollars per 1M tokens)
// Source: https://dev.meta.ai/docs/pricing-rate-limits
// Meta caches prompt prefixes automatically and does not bill a separate
// cache-write rate, so cache_write is 0 rather than absent.
BUNDLED_PRICING.meta = {
	models: {
		"muse-spark-1.1": {
			id: "muse-spark-1.1",
			name: "Muse Spark 1.1",
			cost: {
				input: 1.25,
				output: 4.25,
				cache_read: 0.15,
				cache_write: 0,
			},
		},
		"muse-spark-1.2": {
			id: "muse-spark-1.2",
			name: "Muse Spark 1.2",
			cost: {
				input: 1.25,
				output: 4.25,
				cache_read: 0.15,
				cache_write: 0,
			},
		},
		// Contributor tier: discounted in exchange for training rights.
		"muse-spark-1.2-contributor": {
			id: "muse-spark-1.2-contributor",
			name: "Muse Spark 1.2 (Contributor)",
			cost: {
				input: 0.1,
				output: 0.2,
				cache_read: 0.002,
				cache_write: 0,
			},
		},
	},
};

// Pricing for DeepSeek models (dollars per 1M tokens).
// DeepSeek uses a dynamic peak/off-peak schedule; these static fallback values
// intentionally use peak rates to avoid undercounting.
BUNDLED_PRICING.deepseek = {
	models: {
		"deepseek-v4-pro": {
			id: "deepseek-v4-pro",
			name: "DeepSeek V4 Pro",
			cost: {
				input: 1.32,
				output: 3.96,
				cache_read: 0.044,
			},
		},
		"deepseek-v4-flash": {
			id: "deepseek-v4-flash",
			name: "DeepSeek V4 Flash",
			cost: {
				input: 0.44,
				output: 1.32,
				cache_read: 0.014,
			},
		},
	},
};

/**
 * Matches `@hov-router/logger`'s `Logger`, which server.ts passes in: a
 * message printed verbatim plus at most one data value. It fills in no printf
 * placeholders and drops any further argument, so put values in the message.
 */
interface Logger {
	warn(message: string, data?: unknown): void;
	debug(message: string, data?: unknown): void;
}

interface NanoGPTModelPricing {
	prompt: number; // input cost per million tokens
	completion: number; // output cost per million tokens
	currency: string; // USD
	unit: string; // per_million_tokens
}

interface NanoGPTModel {
	id: string;
	name: string;
	pricing: NanoGPTModelPricing;
}

interface NanoGPTApiResponse {
	object: string;
	data: NanoGPTModel[];
}

const MODELS_DEV_FETCH_TIMEOUT_MS = 10_000;

/** Quiet time after a catalogue load or first-sight attempt before another. */
const FIRST_SIGHT_REFRESH_FLOOR_MS = 5 * 60 * 1000;

export const NANOGPT_CACHE_DURATION_MS = 24 * 60 * 60 * 1000;
/** Backoff window after a failed NanoGPT fetch so an outage never stalls every request. */
export const NANOGPT_FAILURE_COOLDOWN_MS = 5 * 60 * 1000;

let nanogptPricingCache: ApiResponse | null = null;
let nanogptPricingLastFetch = 0;
let nanogptPricingLastFailure = 0;
// Promise to prevent multiple concurrent fetches
let nanogptPricingFetchPromise: Promise<ApiResponse | null> | null = null;

interface IndexedModelEntry {
	model: ModelDef;
	tiers: ModelCostTier[];
}

const EMPTY_TIERS: ModelCostTier[] = [];

/**
 * Listeners notified whenever `PriceCatalogue.getPricing()` performs an actual
 * load (remote fetch, disk-cache read, or bundled fallback) - never on the
 * early return that serves an already-warm in-memory cache. Provider-specific
 * derivation (e.g. xAI picking its newest model) subscribes here instead of
 * polling, so it recomputes exactly once per catalogue refresh cycle rather
 * than once per proxied request.
 *
 * Deliberately process-lifetime state, not part of the PriceCatalogue
 * instance: `resetNanoGPTPricingCacheForTest()` swaps out the singleton for
 * test isolation, and a subscriber's registration must survive that swap or
 * every test after the first would silently stop deriving anything.
 */
/**
 * Which tier of `getPricing()`'s chain produced a load: a fresh models.dev
 * fetch, the on-disk cache of an earlier fetch, or the bundled table.
 */
export type PricingCatalogLoadSource = "remote" | "disk" | "bundled";

export type PricingCatalogLoadedListener = (
	data: ApiResponse,
	source: PricingCatalogLoadSource,
) => void;

const catalogLoadedListeners = new Set<PricingCatalogLoadedListener>();

/**
 * Subscribe to catalogue loads. Returns an unsubscribe function.
 * A throwing listener is caught and ignored - a subscriber bug must never
 * break pricing for every other caller. An async listener must catch its
 * own rejections: only a synchronous throw is caught here.
 */
export function onPricingCatalogLoaded(
	listener: PricingCatalogLoadedListener,
): () => void {
	catalogLoadedListeners.add(listener);
	return () => catalogLoadedListeners.delete(listener);
}

function notifyCatalogLoaded(
	data: ApiResponse,
	source: PricingCatalogLoadSource,
): void {
	for (const listener of catalogLoadedListeners) {
		try {
			listener(data, source);
		} catch {
			// A subscriber's derivation bug must never break pricing itself.
		}
	}
}

function withBundledRates(data: ApiResponse): ApiResponse {
	const result = { ...data };
	for (const [provider, bundled] of Object.entries(BUNDLED_PRICING)) {
		const models = { ...data[provider]?.models };
		for (const [id, model] of Object.entries(bundled.models ?? {})) {
			models[id] = { ...models[id], ...model };
		}
		result[provider] = { ...data[provider], models };
	}
	return result;
}

class PriceCatalogue {
	private static instance: PriceCatalogue;
	private priceData: ApiResponse | null = null;
	private priceDataSource: PricingCatalogLoadSource | null = null;
	/** Cached merged view (priceData + latest nanogptPricing) and O(1) model index. */
	private mergedData: ApiResponse | null = null;
	private indexedNanoGPT: ApiResponse | null = null;
	private modelIndex: Map<string, IndexedModelEntry> | null = null;
	/** Cached synchronous disk snapshot validated by mtimeMs + size. */
	private diskSnapshotCache: {
		mtimeMs: number;
		size: number;
		data: ApiResponse;
	} | null = null;
	private lastFetch = 0;
	private lastFirstSightAttempt = 0;
	/** When each id last started a first-sight refresh (noteUnknownModel). */
	private firstSightAttempts = new Map<string, number>();
	private remoteFetchPromise: Promise<ApiResponse | null> | null = null;
	private warnedModels = new Set<string>();
	private warnedRatesUnknownModels = new Set<string>();
	private warnedCacheRateModels = new Set<string>();
	private logger: Logger | null = null;

	private constructor() {}

	setLogger(logger: Logger): void {
		this.logger = logger;
	}

	static get(): PriceCatalogue {
		if (!PriceCatalogue.instance) {
			PriceCatalogue.instance = new PriceCatalogue();
		}
		return PriceCatalogue.instance;
	}

	private getCacheDir(): string {
		return getRouterCacheDir();
	}

	private getCachePath(): string {
		return join(this.getCacheDir(), "models.dev.json");
	}

	private getCacheDurationMs(): number {
		const hours = Number(process.env.CF_PRICING_REFRESH_HOURS) || 24;
		return hours * TIME_CONSTANTS.HOUR;
	}

	/**
	 * Synchronous best-effort snapshot of the catalogue for request-path code
	 * that cannot await a fetch (e.g. resolving a context window mid-request).
	 * Prefers the freshest source available without ever doing I/O that could
	 * block or fail unpredictably beyond a single synchronous file read:
	 *
	 *   1. the in-memory copy from the most recent completed async load
	 *      (remote fetch or disk-cache read, whichever `getPricing()` used)
	 *   2. a synchronous read of the on-disk cache (ignores staleness - a
	 *      stale disk cache is still far more accurate than the bundled
	 *      fallback, and this path exists specifically for code that will not
	 *      wait for a fresh fetch)
	 *   3. the bundled fallback table
	 *
	 * Never throws and never performs network I/O.
	 */
	getCatalogSnapshotSync(): PricingCatalogSnapshot {
		if (this.priceData) {
			return { data: this.mergedData ?? this.priceData, source: "memory" };
		}
		try {
			const cachePath = this.getCachePath();
			const stats = statSync(cachePath);
			if (
				this.diskSnapshotCache &&
				this.diskSnapshotCache.mtimeMs === stats.mtimeMs &&
				this.diskSnapshotCache.size === stats.size
			) {
				return { data: this.diskSnapshotCache.data, source: "disk" };
			}
			const raw = readFileSync(cachePath, "utf-8");
			const parsed = JSON.parse(raw) as ApiResponse;
			if (parsed && typeof parsed === "object") {
				this.diskSnapshotCache = {
					mtimeMs: stats.mtimeMs,
					size: stats.size,
					data: parsed,
				};
				return { data: parsed, source: "disk" };
			}
		} catch {
			this.diskSnapshotCache = null;
			// No disk cache, or it is unreadable/corrupt - fall through.
		}
		return { data: BUNDLED_PRICING, source: "bundled" };
	}

	private async ensureCacheDir(): Promise<void> {
		try {
			await fs.mkdir(this.getCacheDir(), { recursive: true });
		} catch (error) {
			this.logger?.warn("Failed to create cache directory", error);
		}
	}

	/**
	 * Merge remote pricing data with bundled pricing data to ensure all models are included
	 */
	private mergePricingData(
		remote: ApiResponse,
		bundled: ApiResponse,
	): ApiResponse {
		const merged: ApiResponse = {};

		// List of preferred providers in priority order. These are the
		// canonical, first-party sections for models that also get
		// re-published (often at different rates) under reseller sections
		// elsewhere in the catalogue - putting them first here means
		// findModel()'s first-match-wins scan sees the canonical entry
		// before any reseller duplicate. List every first-party vendor the
		// router can route to, not just the ones a collision has already hit
		// (#254 openai, #1132 google, #1150 xai). Vendors come before the
		// clouds that also host other vendors' models (mistral, alibaba,
		// meta), so a hosted copy never outranks the vendor's own entry.
		const preferredProviders = [
			"zai",
			"anthropic",
			"openai",
			"google",
			"xai",
			"deepseek",
			"moonshotai",
			"minimax",
			"mistral",
			"alibaba",
			"meta",
		];

		for (const providerName of preferredProviders) {
			if (remote[providerName]) {
				merged[providerName] = remote[providerName];
			}
		}

		for (const [providerName, providerData] of Object.entries(remote)) {
			if (
				!merged[providerName] &&
				!this.shouldFilterProvider(providerName, providerData)
			) {
				merged[providerName] = providerData;
			}
		}

		for (const [providerName, providerData] of Object.entries(bundled)) {
			if (!merged[providerName]) {
				this.logger?.warn(
					`Provider ${providerName} not found in remote pricing, using bundled data`,
				);
				merged[providerName] = providerData;
			} else if (providerData.models) {
				if (!merged[providerName].models) {
					merged[providerName].models = {};
				}

				let addedModels = 0;
				for (const [modelId, modelData] of Object.entries(
					providerData.models,
				)) {
					if (!merged[providerName].models?.[modelId]) {
						merged[providerName].models[modelId] = modelData;
						addedModels++;
					}
				}

				if (addedModels > 0) {
					this.logger?.debug(
						`Added ${addedModels} missing models for provider ${providerName} from bundled pricing`,
					);
				}
			}
		}

		return merged;
	}

	private mergeNanoGPTPricing(
		data: ApiResponse | null,
		nanogptPricing: ApiResponse | null,
	): ApiResponse {
		if (!nanogptPricing?.nanogpt?.models) {
			// Callers treat the catalogue as read-only; never structuredClone a 12 MiB
			// models.dev document on every pricing lookup.
			return data ?? BUNDLED_PRICING;
		}

		return {
			...data,
			nanogpt: {
				...data?.nanogpt,
				models: {
					...data?.nanogpt?.models,
					...nanogptPricing.nanogpt.models,
				},
			},
		};
	}

	private updateMergedIndex(
		baseData: ApiResponse,
		nanogptPricing: ApiResponse | null,
	): ApiResponse {
		const merged = this.mergeNanoGPTPricing(baseData, nanogptPricing);
		this.mergedData = merged;
		this.indexedNanoGPT = nanogptPricing;
		this.modelIndex = buildModelIndex(merged);
		return merged;
	}

	/**
	 * Determine if a provider should be filtered out (e.g., zero-cost duplicates)
	 */
	private shouldFilterProvider(
		providerName: string,
		providerData: { models?: Record<string, unknown> },
	): boolean {
		// Filter out providers with names that suggest they're coding plans or special variants
		const problematicPatterns = [
			/-coding-plan$/,
			/-special$/,
			/-demo$/,
			/-free$/,
			/-trial$/,
		];

		if (problematicPatterns.some((pattern) => pattern.test(providerName))) {
			this.logger?.debug(
				`Filtering out provider ${providerName} due to problematic name pattern`,
			);
			return true;
		}

		// Filter out providers that have models with all zero costs
		if (providerData.models) {
			const modelEntries = Object.entries(providerData.models);
			if (modelEntries.length > 0) {
				const allZeroCost = modelEntries.every(([, model]) => {
					if (!model || typeof model !== "object" || !("cost" in model))
						return true;
					const cost = (model as { cost?: unknown }).cost;
					if (!cost || typeof cost !== "object") return true;
					const {
						input = 0,
						output = 0,
						cache_read = 0,
						cache_write = 0,
					} = cost as Record<string, unknown>;
					return (
						input === 0 && output === 0 && cache_read === 0 && cache_write === 0
					);
				});

				if (allZeroCost) {
					this.logger?.debug(
						`Filtering out provider ${providerName} because all models have zero cost`,
					);
					return true;
				}
			}
		}

		return false;
	}

	/**
	 * Read only after a failed fetch. A cache past its lifetime may hold
	 * superseded rates, so there the bundled table wins for every model it
	 * lists, and the cache supplies the rest.
	 */
	private async loadFromCache(): Promise<ApiResponse | null> {
		try {
			const cachePath = this.getCachePath();
			const stats = await fs.stat(cachePath);
			const data: ApiResponse = JSON.parse(
				await fs.readFile(cachePath, "utf-8"),
			);
			const fresh =
				Date.now() - stats.mtime.getTime() < this.getCacheDurationMs();
			return fresh ? data : withBundledRates(data);
		} catch {
			// Cache miss or error - that's ok
		}
		return null;
	}

	private async saveToCache(data: ApiResponse): Promise<void> {
		try {
			await this.ensureCacheDir();
			const cachePath = this.getCachePath();
			await fs.writeFile(cachePath, JSON.stringify(data, null, 2));
		} catch (error) {
			this.logger?.warn("Failed to save pricing cache", error);
		}
	}

	private async fetchRemote(): Promise<ApiResponse | null> {
		if (process.env.CF_PRICING_OFFLINE === "1") {
			return null;
		}

		if (this.remoteFetchPromise) return this.remoteFetchPromise;

		const fetchPromise = this.fetchRemoteOnce();
		this.remoteFetchPromise = fetchPromise;
		try {
			return await fetchPromise;
		} finally {
			if (this.remoteFetchPromise === fetchPromise) {
				this.remoteFetchPromise = null;
			}
		}
	}

	private async fetchRemoteOnce(): Promise<ApiResponse | null> {
		const controller = new AbortController();
		const timeoutId = setTimeout(
			() => controller.abort(),
			MODELS_DEV_FETCH_TIMEOUT_MS,
		);

		try {
			const response = await fetch("https://models.dev/api.json", {
				signal: controller.signal,
			});
			if (!response.ok) {
				throw new Error(`HTTP ${response.status}: ${response.statusText}`);
			}
			const data = await response.json();
			await this.saveToCache(data);
			return data;
		} catch (error) {
			this.logger?.warn("Failed to fetch pricing data", error);
			return null;
		} finally {
			clearTimeout(timeoutId);
		}
	}

	async getPricing(): Promise<ApiResponse> {
		if (
			this.priceData &&
			Date.now() - this.lastFetch < this.getCacheDurationMs()
		) {
			const cachedNano = tryGetFreshNanoGPTPricingSync();
			const nanogptPricing = cachedNano.hit
				? cachedNano.data
				: await getCachedNanoGPTPricing(this.logger || null);
			if (
				this.mergedData &&
				this.modelIndex &&
				this.indexedNanoGPT === nanogptPricing
			) {
				return this.mergedData;
			}
			return this.updateMergedIndex(this.priceData, nanogptPricing);
		}

		// Always attempt to fetch fresh pricing first (once per process start)
		let data = await this.fetchRemote();
		let source: PricingCatalogLoadSource = "remote";

		if (!data) {
			data = await this.loadFromCache();
			source = "disk";
		}
		if (!data) source = "bundled";

		return this.commitLoad(data, source, { scheduled: true });
	}

	async getModelIndex(): Promise<Map<string, IndexedModelEntry>> {
		if (
			this.priceData &&
			this.modelIndex &&
			Date.now() - this.lastFetch < this.getCacheDurationMs()
		) {
			const cachedNano = tryGetFreshNanoGPTPricingSync();
			if (cachedNano.hit && cachedNano.data === this.indexedNanoGPT) {
				return this.modelIndex;
			}
		}
		await this.getPricing();
		return this.modelIndex ?? new Map();
	}

	/**
	 * Publish one load: merge the bundled and NanoGPT tables, then notify.
	 * Only a scheduled load restarts the refresh clock, so a first-sight
	 * refetch never pushes the next scheduled refresh later.
	 */
	private async commitLoad(
		loaded: ApiResponse | null,
		source: PricingCatalogLoadSource,
		{ scheduled }: { scheduled: boolean },
	): Promise<ApiResponse> {
		const data: ApiResponse = loaded
			? this.mergePricingData(loaded, BUNDLED_PRICING)
			: BUNDLED_PRICING;

		const nanogptPricing = await getCachedNanoGPTPricing(this.logger || null);
		const finalData = this.updateMergedIndex(data, nanogptPricing);

		this.priceData = finalData;
		this.priceDataSource = source;
		this.diskSnapshotCache = null;
		if (scheduled) this.lastFetch = Date.now();
		notifyCatalogLoaded(finalData, source);
		return finalData;
	}

	/**
	 * A lookup named a first-party model (catalogue id shape) that the loaded
	 * catalogue lacks. models.dev can list a release before the next scheduled
	 * refresh, so fetch it again now (#774): at most once per id between
	 * scheduled loads, and never within FIRST_SIGHT_REFRESH_FLOOR_MS of the
	 * last load or attempt. Fire-and-forget: the lookup that missed answers from the
	 * current catalogue and is never held up.
	 */
	noteUnknownModel(modelId: string): void {
		if (process.env.CF_PRICING_OFFLINE === "1") return;
		if (!this.priceData || catalogSectionForModel(modelId) === null) return;
		const now = Date.now();
		const lastActivity = Math.max(this.lastFetch, this.lastFirstSightAttempt);
		if (now - lastActivity < FIRST_SIGHT_REFRESH_FLOOR_MS) return;
		const attemptedAt = this.firstSightAttempts.get(modelId);
		if (attemptedAt !== undefined && attemptedAt >= this.lastFetch) return;
		// Attempts from before the last scheduled load are spent; the floor
		// keeps the rest to at most 12 an hour.
		for (const [id, at] of this.firstSightAttempts) {
			if (at < this.lastFetch) this.firstSightAttempts.delete(id);
		}
		this.firstSightAttempts.set(modelId, now);
		this.lastFirstSightAttempt = now;
		void this.refreshForFirstSight(modelId).catch((error) => {
			this.logger?.warn("First-sight pricing refresh failed", error);
		});
	}

	private async refreshForFirstSight(modelId: string): Promise<void> {
		const data = await this.fetchRemote();
		if (!data) return;
		const finalData = await this.commitLoad(data, "remote", {
			scheduled: false,
		});
		const listed = Object.values(finalData).some(
			(provider) => provider?.models?.[modelId],
		);
		this.logger?.debug(
			listed
				? `Pricing catalogue refreshed: models.dev now lists ${modelId}`
				: `Pricing catalogue refreshed: models.dev does not list ${modelId} yet`,
		);
	}

	/** The most recent completed load and its source, or null before the first. */
	getLoadedCatalog(): {
		data: ApiResponse;
		source: PricingCatalogLoadSource;
	} | null {
		if (!this.priceData || !this.priceDataSource) return null;
		return { data: this.priceData, source: this.priceDataSource };
	}

	warnOnce(modelId: string, error?: Error | string): void {
		if (!this.warnedModels.has(modelId)) {
			this.warnedModels.add(modelId);
			if (error) {
				const reason = error instanceof Error ? error.message : error;
				this.logger?.warn(
					`Price for model ${modelId} not found - cost set to 0 (reason: ${reason})`,
				);
			} else {
				this.logger?.warn(
					`Price for model ${modelId} not found - cost set to 0`,
				);
			}
		}
	}

	warnCacheRateFallbackOnce(modelId: string, kind: string): void {
		const key = `${modelId} ${kind}`;
		if (this.warnedCacheRateModels.has(key)) return;
		this.warnedCacheRateModels.add(key);
		this.logger?.warn(
			`Model ${modelId} has no ${kind} price - charged at its input price`,
		);
	}

	/**
	 * Warn once that a model has no usable rates. Unlike warnOnce, the message
	 * reflects that cache savings are reported as unknown rather than 0.
	 */
	private warnRatesUnknownOnce(modelId: string): void {
		if (this.warnedRatesUnknownModels.has(modelId)) return;
		this.warnedRatesUnknownModels.add(modelId);
		this.logger?.warn(
			`Price for model ${modelId} not found - cache savings reported as unknown`,
		);
	}

	/**
	 * Get the per-model pricing rates in dollars per 1M tokens.
	 * @returns Rates for the model, or null if the model is unknown
	 */
	async getModelRates(modelId: string): Promise<ModelRates | null> {
		const model = await findModel(modelId);
		const cost = model?.cost;
		if (
			!cost ||
			typeof cost.input !== "number" ||
			!Number.isFinite(cost.input) ||
			typeof cost.output !== "number" ||
			!Number.isFinite(cost.output)
		) {
			// Missing or malformed catalogue data (remote catalogues are not
			// validated) - treat as unknown pricing rather than emitting NaN.
			this.warnRatesUnknownOnce(modelId);
			return null;
		}

		return {
			input: cost.input,
			output: cost.output,
			cacheRead:
				typeof cost.cache_read === "number" && Number.isFinite(cost.cache_read)
					? cost.cache_read
					: null,
			cacheWrite:
				typeof cost.cache_write === "number" &&
				Number.isFinite(cost.cache_write)
					? cost.cache_write
					: null,
		};
	}
}

/**
 * Fetch pricing data from NanoGPT API
 */
export async function fetchNanoGPTPricingData(
	logger: Logger | null = null,
): Promise<ApiResponse | null> {
	const controller = new AbortController();
	const timeoutId = setTimeout(() => controller.abort(), 10000); // 10s timeout

	try {
		const response = await fetch(
			"https://nano-gpt.com/api/v1/models?detailed=true",
			{ signal: controller.signal },
		);

		if (!response.ok) {
			throw new Error(`HTTP ${response.status}: ${response.statusText}`);
		}
		const data: NanoGPTApiResponse = await response.json();

		const nanogptModels: Record<string, ModelDef> = {};

		for (const model of data.data) {
			nanogptModels[model.id] = {
				id: model.id,
				name: model.name,
				cost: {
					input: model.pricing.prompt, // prompt cost per million tokens
					output: model.pricing.completion, // completion cost per million tokens
					// Note: cache_read and cache_write are not provided by NanoGPT API
				},
			};
		}

		const nanogptPricing: ApiResponse = {
			nanogpt: {
				models: nanogptModels,
			},
		};

		logger?.debug(
			`Successfully fetched and converted NanoGPT pricing data for ${Object.keys(nanogptPricing.nanogpt?.models || {}).length} models`,
		);
		return nanogptPricing;
	} catch (error) {
		if ((error as Error).name === "AbortError") {
			logger?.warn("NanoGPT pricing fetch timed out after 10 seconds");
		} else {
			logger?.warn("Failed to fetch NanoGPT pricing data", error);
		}
		return null;
	} finally {
		clearTimeout(timeoutId);
	}
}

function tryGetFreshNanoGPTPricingSync():
	| { hit: true; data: ApiResponse | null }
	| { hit: false } {
	const now = Date.now();
	if (
		nanogptPricingCache &&
		now - nanogptPricingLastFetch < NANOGPT_CACHE_DURATION_MS
	) {
		return { hit: true, data: nanogptPricingCache };
	}
	if (
		nanogptPricingLastFailure > 0 &&
		now - nanogptPricingLastFailure < NANOGPT_FAILURE_COOLDOWN_MS
	) {
		return { hit: true, data: nanogptPricingCache };
	}
	return { hit: false };
}

/**
 * Get cached nanogpt pricing data with automatic refresh if needed
 */
export async function getCachedNanoGPTPricing(
	logger: Logger | null = null,
): Promise<ApiResponse | null> {
	const cached = tryGetFreshNanoGPTPricingSync();
	if (cached.hit) {
		if (cached.data) {
			logger?.debug("Using cached NanoGPT pricing data");
		}
		return cached.data;
	}

	// Offline means no pricing request at all, the same switch that keeps the
	// catalogue off models.dev. Every catalogue load awaits this function, so a
	// fetch here held up the first priced request of an offline Router (#1327).
	if (process.env.CF_PRICING_OFFLINE === "1") {
		return nanogptPricingCache;
	}

	if (nanogptPricingFetchPromise) {
		logger?.debug("Waiting for ongoing NanoGPT pricing fetch to complete");
		return nanogptPricingFetchPromise;
	}

	// Create a wrapped promise that clears itself atomically
	const fetchPromise = (async () => {
		try {
			const freshData = await fetchNanoGPTPricingData(logger);
			if (freshData) {
				nanogptPricingCache = freshData;
				nanogptPricingLastFetch = Date.now();
				nanogptPricingLastFailure = 0;
				logger?.debug("Successfully updated NanoGPT pricing cache");
			} else {
				nanogptPricingLastFailure = Date.now();
				if (nanogptPricingCache) {
					logger?.warn(
						"Failed to fetch fresh NanoGPT pricing data, using stale cache",
					);
				} else {
					logger?.warn(
						"Failed to fetch fresh NanoGPT pricing data and no cache available",
					);
				}
			}
			return nanogptPricingCache;
		} finally {
			// Clear the fetch promise atomically to prevent race conditions
			nanogptPricingFetchPromise = null;
		}
	})();

	nanogptPricingFetchPromise = fetchPromise;
	return fetchPromise;
}

let nanogptRefreshInterval: NodeJS.Timeout | null = null;

/**
 * Initialize nanogpt pricing refresh mechanism
 * This should be called when the application starts, but only if there are nanogpt accounts
 */
export async function initializeNanoGPTPricingRefresh(
	logger: Logger | null = null,
): Promise<void> {
	if (nanogptRefreshInterval) {
		return;
	}

	// Offline never fetches, so a refresh timer would only re-arm every minute
	// doing nothing (#1327).
	if (process.env.CF_PRICING_OFFLINE === "1") {
		logger?.debug(
			"CF_PRICING_OFFLINE=1: NanoGPT pricing refresh not scheduled",
		);
		return;
	}

	logger?.debug("Initializing NanoGPT pricing refresh mechanism");

	await getCachedNanoGPTPricing(logger);

	// Schedule the refresh to happen just before cache expires to avoid stale data windows
	// We'll use a timeout that recalculates the delay each time based on the actual cache last fetch time
	const scheduleNextRefresh = () => {
		const timeUntilExpiration =
			nanogptPricingLastFetch + NANOGPT_CACHE_DURATION_MS - Date.now();

		const delay = timeUntilExpiration > 0 ? timeUntilExpiration : 60 * 1000; // Retry in 1 minute if expired to avoid busy-looping

		nanogptRefreshInterval = setTimeout(async () => {
			logger?.debug("Running scheduled NanoGPT pricing refresh");
			await getCachedNanoGPTPricing(logger);
			scheduleNextRefresh();
		}, delay);
	};

	scheduleNextRefresh();

	logger?.debug(
		"NanoGPT pricing refresh scheduled to align with cache expiration",
	);
}

export function stopNanoGPTPricingRefresh(): void {
	if (nanogptRefreshInterval) {
		clearTimeout(nanogptRefreshInterval);
		nanogptRefreshInterval = null;
	}
}

/**
 * Reset the internal cache state for testing purposes
 * This function is intended for test cleanup only
 */
export function resetNanoGPTPricingCacheForTest(): void {
	nanogptPricingCache = null;
	nanogptPricingLastFetch = 0;
	nanogptPricingLastFailure = 0;
	nanogptPricingFetchPromise = null;
	stopNanoGPTPricingRefresh();

	// Reset the PriceCatalogue instance by clearing the singleton instance
	// This is done by accessing the private static property through the class
	// biome-ignore lint/suspicious/noExplicitAny: test-only reset of a private static singleton field
	(PriceCatalogue as any).instance = undefined;
}

/**
 * Check if there are nanogpt accounts and initialize pricing refresh if needed
 * This function should be called with access to the AccountRepository
 */
export async function initializeNanoGPTPricingIfAccountsExist(
	accountRepository: {
		hasAccountsForProvider: (provider: string) => boolean | Promise<boolean>;
	},
	logger: Logger | null = null,
): Promise<void> {
	const hasNanoGPTAccounts =
		await accountRepository.hasAccountsForProvider("nanogpt");

	if (hasNanoGPTAccounts) {
		logger?.debug("NanoGPT accounts detected, initializing pricing refresh");
		await initializeNanoGPTPricingRefresh(logger);
	} else {
		logger?.debug(
			"No NanoGPT accounts detected, skipping pricing refresh initialization",
		);
	}
}

export function setPricingLogger(logger: Logger): void {
	PriceCatalogue.get().setLogger(logger);
}

export interface PricingCatalogSnapshot {
	data: ApiResponse;
	/** Which tier of the fallback chain answered this snapshot. */
	source: "memory" | "disk" | "bundled";
}

/**
 * Synchronous snapshot of the most recently loaded pricing catalogue, for
 * request-path code that must not await a fetch (e.g. resolving a model's
 * context window while building a proxied request). See
 * `PriceCatalogue.getCatalogSnapshotSync` for the fallback order.
 */
export function getPricingCatalogSnapshotSync(): PricingCatalogSnapshot {
	return PriceCatalogue.get().getCatalogSnapshotSync();
}

/**
 * The catalogue from the most recent completed `getPricing()` load and which
 * source answered it, or `null` before any load in this process. Never loads.
 */
export function getLoadedPricingCatalog(): {
	data: ApiResponse;
	source: PricingCatalogLoadSource;
} | null {
	return PriceCatalogue.get().getLoadedCatalog();
}

/**
 * Load the catalogue now (if it is not already warm), so its listeners run
 * without waiting for the first priced request. Never throws.
 */
export async function warmPricingCatalog(): Promise<void> {
	try {
		await PriceCatalogue.get().getPricing();
	} catch {
		// Pricing has its own fallbacks; a failed warm-up changes nothing.
	}
}

/**
 * A copy of the price sheet compiled into this build (the fallback used when
 * neither models.dev nor the disk cache answers). For checks that compare the
 * build's own tables with each other, never for pricing a request.
 */
export function getBundledPricingCatalog(): ApiResponse {
	return structuredClone(BUNDLED_PRICING);
}

export interface CatalogModelSummary {
	id: string;
	/** models.dev `limit.context`, when published. */
	contextWindow?: number;
	/** models.dev `release_date` (YYYY-MM or YYYY-MM-DD), when published. */
	releaseDate?: string;
	/** models.dev `tool_call`, when the catalogue declares it. */
	toolCall?: boolean;
	/** models.dev `family` (e.g. "claude-opus"), when published. */
	family?: string;
	/** models.dev `status` ("alpha", "beta", "deprecated", ...), when set. */
	status?: string;
	cost?: ModelCost;
}

/**
 * Synchronous, metadata-only view of one provider section of the most
 * recently loaded catalogue (see `getPricingCatalogSnapshotSync`). Built for
 * request-path derivation (context windows, newest-model selection) that
 * needs `limit.context` / `release_date` / `tool_call` without awaiting a
 * fetch. Never throws; an unavailable or empty section returns [].
 */
export function getCatalogModelSummaries(
	providerSection: string,
): CatalogModelSummary[] {
	try {
		const snapshot = getPricingCatalogSnapshotSync();
		const models = snapshot.data[providerSection]?.models;
		if (!models) return [];
		return Object.entries(models).map(([key, def]) => ({
			id: def?.id || key,
			contextWindow:
				typeof def?.limit?.context === "number" ? def.limit.context : undefined,
			releaseDate: def?.release_date,
			toolCall: def?.tool_call,
			family: typeof def?.family === "string" ? def.family : undefined,
			status: typeof def?.status === "string" ? def.status : undefined,
			cost: def?.cost,
		}));
	} catch {
		return [];
	}
}

export interface CatalogueModelEntry {
	id: string;
	name: string;
}

/**
 * List the models the shared models.dev catalogue knows for one provider
 * section (e.g. "openai", "anthropic").
 *
 * Deliberately built on PriceCatalogue.getPricing() rather than a second
 * fetcher: pricing already downloads, merges and caches this exact document
 * (in memory + on disk, honouring CF_PRICING_OFFLINE and
 * CF_PRICING_REFRESH_HOURS), so listing models costs no extra network call.
 *
 * Models that provably cannot emit text (embeddings, image generation) are
 * dropped — this list exists to be offered as a chat model. Entries with no
 * declared modalities are kept: the catalogue is not validated, and absence
 * of data is not evidence of absence.
 *
 * Never throws, and never distinguishes "section is empty" from "catalogue
 * unavailable" — both return []. Callers must treat an empty list as
 * inconclusive, not as proof that the provider has no models.
 */
export async function listCatalogueModels(
	providerSection: string,
): Promise<CatalogueModelEntry[]> {
	try {
		const pricing = await PriceCatalogue.get().getPricing();
		const models = pricing[providerSection]?.models;
		if (!models) return [];
		const entries: CatalogueModelEntry[] = [];
		for (const [key, def] of Object.entries(models)) {
			const output = def?.modalities?.output;
			if (Array.isArray(output) && !output.includes("text")) continue;
			const id = def?.id || key;
			if (!id) continue;
			entries.push({ id, name: def?.name || id });
		}
		return entries;
	} catch {
		return [];
	}
}

/**
 * Build a first-match-wins model index with pre-normalized pricing tiers.
 * Preserves the exact provider priority order of Object.values(merged).
 */
function buildModelIndex(merged: ApiResponse): Map<string, IndexedModelEntry> {
	const index = new Map<string, IndexedModelEntry>();
	for (const provider of Object.values(merged)) {
		const models = provider?.models;
		if (!models) continue;
		for (const [modelId, modelDef] of Object.entries(models)) {
			if (!modelDef || index.has(modelId)) continue;
			index.set(modelId, {
				model: modelDef,
				tiers: modelDef.cost ? normalizeTiers(modelDef.cost) : EMPTY_TIERS,
			});
		}
	}
	return index;
}

/**
 * Find an indexed model definition + pre-normalized tiers in O(1).
 */
async function findIndexedModel(
	modelId: string,
): Promise<IndexedModelEntry | null> {
	const catalogue = PriceCatalogue.get();
	const index = await catalogue.getModelIndex();
	const entry = index.get(modelId);
	if (entry) return entry;

	catalogue.noteUnknownModel(modelId);
	return null;
}

/**
 * Find a model definition in the pricing catalogue across all providers
 */
async function findModel(modelId: string): Promise<ModelDef | null> {
	const entry = await findIndexedModel(modelId);
	return entry ? entry.model : null;
}

/**
 * Normalize a model's long-context pricing tiers to a single sorted list.
 *
 * `tiers` is the authoritative shape (models.dev's `AuthoredCost`/`OutputCost`
 * both accept it); `context_over_200k` is a legacy field models.dev mirrors
 * mechanically from a single `tiers` entry with `size >= 200_000` at catalogue
 * generation time (see models.dev's `normalizeCost()`). When both are absent
 * this is a flat-rate model and the returned list is empty.
 */
function normalizeTiers(cost: ModelCost): ModelCostTier[] {
	if (Array.isArray(cost.tiers) && cost.tiers.length > 0) {
		return cost.tiers
			.filter(
				(candidateTier): candidateTier is ModelCostTier =>
					!!candidateTier &&
					typeof candidateTier === "object" &&
					!!candidateTier.tier &&
					typeof candidateTier.tier.size === "number" &&
					Number.isFinite(candidateTier.tier.size),
			)
			.sort((a, b) => a.tier.size - b.tier.size);
	}
	if (cost.context_over_200k) {
		return [
			{ ...cost.context_over_200k, tier: { type: "context", size: 200_000 } },
		];
	}
	return [];
}

/**
 * Pick the applicable tier for a request's total prompt tokens: the highest
 * threshold that `totalPromptTokens` exceeds. A request at or below every
 * threshold gets no tier (flat rate). Ties can't occur - `normalizeTiers`
 * sorts by size, and models.dev rejects duplicate tier sizes at generation
 * time.
 */
function selectApplicableTier(
	tiers: ModelCostTier[],
	totalPromptTokens: number,
): ModelCostTier | undefined {
	let selected: ModelCostTier | undefined;
	for (const candidateTier of tiers) {
		if (totalPromptTokens > candidateTier.tier.size) {
			selected = candidateTier;
		}
	}
	return selected;
}

/**
 * Resolve the per-token cost rate for a specific token kind from an indexed
 * model cost and its pre-selected long-context tier.
 *
 * When `totalPromptTokens` (input + cache_read + cache_creation) exceeds a
 * published long-context tier threshold, the WHOLE request prices at that
 * tier's rates for every token kind - not just the tokens above the
 * threshold. A tier that omits a given kind (e.g. no distinct cache_write)
 * falls back to the model's flat rate for that kind only.
 *
 * @returns Cost in dollars per token (NOT per million)
 * @throws If the cost kind is undefined
 */
function resolveRatePerToken(
	modelId: string,
	cost: ModelCost,
	applicableTier: ModelCostTier | undefined,
	kind: "input" | "output" | "cache_read" | "cache_write",
): number {
	const costPerMillion =
		applicableTier?.[kind] !== undefined ? applicableTier[kind] : cost[kind];

	if (costPerMillion === undefined) {
		throw new Error(`Model ${modelId} has no ${kind} cost`);
	}

	return costPerMillion / 1_000_000;
}

export interface ModelRates {
	input: number; // $ per 1M tokens
	output: number; // $ per 1M tokens
	cacheRead: number | null;
	cacheWrite: number | null;
}

/**
 * Get the per-model pricing rates in dollars per 1M tokens
 * @returns Rates for the model, or null if the model is unknown
 */
export async function getModelRates(
	modelId: string,
): Promise<ModelRates | null> {
	return PriceCatalogue.get().getModelRates(modelId);
}

/**
 * Whether the pricing catalogue can price this model at all.
 *
 * `estimateCostUSD` returns 0 both for a model that genuinely costs nothing and
 * for one the catalogue has never heard of, so a caller that must keep "unknown"
 * distinguishable from "free" has to ask this first.
 *
 * A catalogue failure is not evidence that a model is unpriced, so it answers
 * `true` and leaves the existing estimate path (and its own error handling) in
 * charge rather than turning a transient fault into a missing cost.
 */
export async function isModelPriced(modelId: string): Promise<boolean> {
	try {
		const model = await findModel(modelId);
		return Boolean(model?.cost);
	} catch {
		return true;
	}
}

/**
 * Estimate the total cost in USD for a request based on token counts
 * @returns Cost in dollars (NOT per million)
 */
export async function estimateCostUSD(
	modelId: string,
	tokens: TokenBreakdown,
): Promise<number> {
	if (
		!tokens.inputTokens &&
		!tokens.outputTokens &&
		!tokens.cacheReadInputTokens &&
		!tokens.cacheCreationInputTokens
	) {
		return 0;
	}

	const catalogue = PriceCatalogue.get();

	try {
		const entry = await findIndexedModel(modelId);
		if (!entry) {
			throw new Error(`Model ${modelId} not found in pricing catalogue`);
		}
		const cost = entry.model.cost;
		if (!cost) {
			throw new Error(`Model ${modelId} has no cost information`);
		}

		// "Prompt" tokens for long-context tier selection: input + everything
		// cached, regardless of whether this call is billing that cache
		// activity. Output tokens are never part of this sum - a tier applies
		// because the request's context is long, not because it generated a
		// lot of output.
		const totalPromptTokens =
			(tokens.inputTokens ?? 0) +
			(tokens.cacheReadInputTokens ?? 0) +
			(tokens.cacheCreationInputTokens ?? 0);

		const applicableTier =
			entry.tiers.length > 0
				? selectApplicableTier(entry.tiers, totalPromptTokens)
				: undefined;

		let totalCost = 0;

		if (tokens.inputTokens) {
			totalCost +=
				tokens.inputTokens *
				resolveRatePerToken(modelId, cost, applicableTier, "input");
		}

		if (tokens.outputTokens) {
			totalCost +=
				tokens.outputTokens *
				resolveRatePerToken(modelId, cost, applicableTier, "output");
		}

		// A model that lists no cache rate still costs something: charge the
		// input rate rather than dropping the whole request to $0.
		const cacheRate = (kind: "cache_read" | "cache_write") => {
			if (applicableTier?.[kind] === undefined && cost[kind] === undefined) {
				catalogue.warnCacheRateFallbackOnce(modelId, kind);
				return resolveRatePerToken(modelId, cost, applicableTier, "input");
			}
			return resolveRatePerToken(modelId, cost, applicableTier, kind);
		};

		if (tokens.cacheReadInputTokens) {
			totalCost += tokens.cacheReadInputTokens * cacheRate("cache_read");
		}

		if (tokens.cacheCreationInputTokens) {
			// The catalogue lists the 5-minute write rate only. Anthropic prices
			// a one-hour write at twice the input rate:
			// https://platform.claude.com/docs/en/about-claude/pricing#prompt-caching
			// Anywhere in the id, for vendor-prefixed ids (`anthropic/claude-…`).
			const oneHour = modelId.includes("claude-")
				? Math.min(
						tokens.cacheCreation1hInputTokens ?? 0,
						tokens.cacheCreationInputTokens,
					)
				: 0;
			const rest = tokens.cacheCreationInputTokens - oneHour;
			if (oneHour) {
				totalCost +=
					oneHour *
					2 *
					resolveRatePerToken(modelId, cost, applicableTier, "input");
			}
			if (rest) totalCost += rest * cacheRate("cache_write");
		}

		return totalCost;
	} catch (error) {
		catalogue.warnOnce(modelId, error instanceof Error ? error : String(error));
		return 0;
	}
}
