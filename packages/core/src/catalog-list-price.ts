/**
 * List prices for models `LIST_PRICE_ERAS` has no entry for, read from the
 * models.dev catalogue the router already loads for request pricing, so a new
 * release is valued without a hand edit.
 *
 * Only the model's first-party section is read: resellers list the same ids at
 * their own rates. Nothing is priced before the catalogue's first load attempt
 * finishes: the cache on disk may hold a superseded price, and the ledger
 * stores what it is told for good.
 */

import { catalogSectionForModel } from "./catalog-diff";
import { getLoadedPricingCatalog } from "./pricing";
import {
	INITIAL_ERA_FLOOR_MS,
	type ListPriceEra,
	LONG_CONTEXT_PROMPT_TOKENS,
	type LongContextListPrice,
} from "./value-pricing";

// The remote catalogue is not validated.
function isRate(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function rates(cost: unknown): LongContextListPrice | null {
	const { input, output, cache_read, cache_write } = (cost ?? {}) as Record<
		string,
		unknown
	>;
	// A 0/0 entry is a placeholder, and would be stored as a $0 price for good.
	if (!isRate(input) || !isRate(output) || !isRate(cache_read)) return null;
	if (input === 0 || output === 0) return null;
	return {
		inputPerM: input,
		outputPerM: output,
		cacheReadPerM: cache_read,
		...(isRate(cache_write) ? { cacheCreationPerM: cache_write } : {}),
	};
}

export function catalogListPrice(model: string): ListPriceEra | null {
	const section = catalogSectionForModel(model);
	if (!section) return null;
	const cost = getLoadedPricingCatalog()?.data[section]?.models?.[model]?.cost;
	const base = rates(cost);
	if (!base) return null;

	const era: ListPriceEra = { sinceMs: INITIAL_ERA_FLOOR_MS, ...base };
	// Stored breakdowns split at one threshold only. A higher tier is left at
	// base rates (a lower bound); a lower one cannot be told apart, so the
	// model stays unpriced.
	for (const tier of Array.isArray(cost?.tiers) ? cost.tiers : []) {
		const size = tier?.tier?.size;
		if (size < LONG_CONTEXT_PROMPT_TOKENS) return null;
		if (size === LONG_CONTEXT_PROMPT_TOKENS) {
			const long = rates(tier);
			if (!long) return null;
			era.longContext = long;
		}
	}
	return era;
}
