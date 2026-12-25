import {
	keepStoredPrices,
	valueWindowAggregates as valueCoreAggregates,
	type WindowTokenAggregate,
} from "@hov-router/core";
import {
	activeModelRouteProfiles,
	type ModelRouteProfile,
	modelRouteProfileModelIds,
} from "@hov-router/proxy";

/** The model a ledger key is priced as: configured route aliases resolve,
 * anything else, unknown physical models included, is itself. */
function pricedModelId(
	model: string,
	profiles: readonly ModelRouteProfile[],
): string {
	if (!model.startsWith("claude-bccf-route-")) return model;
	const bare = model.replace(/\[1m\]$/, "");
	const profile = profiles.find((p) =>
		modelRouteProfileModelIds(p).includes(bare),
	);
	// Catalog roles can select a different physical model for each account.
	// Current config cannot reconstruct that historical selection safely.
	return profile && profile.physicalModelPolicy !== "catalog-role"
		? (profile.expectedPhysicalModel ?? model)
		: model;
}

/** Keep observed model keys in the ledger, resolving configured route aliases
 * only for pricing. Unknown physical models retain the unpriced-token signal. */
export function valueWindowAggregates(
	aggregates: readonly WindowTokenAggregate[],
	atMs: number,
	profiles: readonly ModelRouteProfile[] = activeModelRouteProfiles(),
) {
	return valueCoreAggregates(aggregates, atMs, (model) =>
		pricedModelId(model, profiles),
	);
}

/** `valueWindowAggregates` for a window that already holds a valuation: see
 * `keepStoredPrices` for which stored figures survive. */
export function revalueWindowAggregates(
	aggregates: readonly WindowTokenAggregate[],
	atMs: number,
	stored: Record<string, unknown> | null,
	sameVersion: boolean,
) {
	const profiles = activeModelRouteProfiles();
	return keepStoredPrices(
		valueWindowAggregates(aggregates, atMs, profiles),
		stored,
		{
			atMs,
			sameVersion,
			resolveModel: (model) => pricedModelId(model, profiles),
		},
	);
}
