import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getRouterCacheDir } from "./cache-dir";
import { findCatalogNewModels } from "./catalog-diff";
import { catalogListPrice } from "./catalog-list-price";
import type { ApiResponse, ModelCost } from "./pricing";
import { resetNanoGPTPricingCacheForTest, warmPricingCatalog } from "./pricing";
import {
	priceTokensAtListPrice,
	registerListPriceResolver,
	selectListPriceEra,
} from "./value-pricing";

const DISK_CACHE_PATH = join(getRouterCacheDir(), "models.dev.json");
const AT = Date.parse("2026-12-25T00:00:00Z");
const RATES = { input: 4, output: 20, cache_read: 0.2, cache_write: 5 };

function models(entries: Record<string, ModelCost>) {
	return {
		models: Object.fromEntries(
			Object.entries(entries).map(([id, cost]) => [
				id,
				{ id, name: id, cost, release_date: "2026-12-21" },
			]),
		),
	};
}

const tier = (size: number) => ({
	input: 8,
	output: 40,
	cache_read: 0.4,
	cache_write: 10,
	tier: { type: "context" as const, size },
});

const CATALOGUE: ApiResponse = {
	// Listed first: a first-match scan across providers would pick it.
	reseller: models({
		"claude-opus-9-9": { ...RATES, input: 99 },
		"claude-reseller-9": RATES,
	}),
	anthropic: models({
		"claude-opus-9-9": RATES,
		"claude-opus-5-5": { ...RATES, input: 77 },
		"claude-haiku-9-9": { ...RATES, tiers: [tier(100_000)] },
		"claude-fable-9-9": { ...RATES, tiers: [tier(200_000)] },
		"claude-sonnet-9-9": { ...RATES, tiers: [tier(32_000)] },
		"claude-mythos-9-9": { input: 4, output: 20 },
		"claude-opus-9-0": { input: 0, output: 0, cache_read: 0 },
		"claude-opus-9-1": { ...RATES, output: 0 },
		"claude-opus-9-2": { ...RATES, tiers: {} as never },
	}),
};

const MILLION = {
	inputTokens: 1_000_000,
	outputTokens: 1_000_000,
	cacheReadInputTokens: 1_000_000,
	cacheCreationInputTokens: 1_000_000,
};

let ambientOffline: string | undefined;

beforeAll(async () => {
	ambientOffline = process.env.CF_PRICING_OFFLINE;
	process.env.CF_PRICING_OFFLINE = "1";
	resetNanoGPTPricingCacheForTest();
	mkdirSync(getRouterCacheDir(), { recursive: true });
	writeFileSync(DISK_CACHE_PATH, JSON.stringify(CATALOGUE));
	registerListPriceResolver(catalogListPrice);
	// The disk cache alone answers nothing: it may hold a superseded price.
	expect(catalogListPrice("claude-opus-9-9")).toBeNull();
	await warmPricingCatalog();
});

afterAll(() => {
	registerListPriceResolver(null);
	rmSync(DISK_CACHE_PATH, { force: true });
	resetNanoGPTPricingCacheForTest();
	if (ambientOffline === undefined) delete process.env.CF_PRICING_OFFLINE;
	else process.env.CF_PRICING_OFFLINE = ambientOffline;
});

describe("catalogListPrice", () => {
	it("prices a release with no hand entry from the first-party section", () => {
		expect(priceTokensAtListPrice("claude-opus-9-9", AT, MILLION)).toBeCloseTo(
			29.2,
			9,
		);
	});

	it("starts at the same floor as the hand table", () => {
		expect(
			selectListPriceEra("claude-opus-9-9", Date.parse("2026-06-01T00:00:00Z")),
		).not.toBeNull();
		expect(
			selectListPriceEra("claude-opus-9-9", Date.parse("2026-05-31T00:00:00Z")),
		).toBeNull();
	});

	it("never reads a reseller section", () => {
		expect(priceTokensAtListPrice("claude-reseller-9", AT, MILLION)).toBeNull();
	});

	it("leaves a hand entry in charge", () => {
		expect(selectListPriceEra("claude-opus-5-5", AT)?.inputPerM).toBe(4);
	});

	it("carries a tier at the ledger's long-context threshold", () => {
		expect(selectListPriceEra("claude-haiku-9-9", AT)?.longContext).toEqual({
			inputPerM: 8,
			outputPerM: 40,
			cacheReadPerM: 0.4,
			cacheCreationPerM: 10,
		});
	});

	it("prices at base rates under a higher tier and refuses a lower one", () => {
		expect(selectListPriceEra("claude-fable-9-9", AT)?.inputPerM).toBe(4);
		expect(
			selectListPriceEra("claude-fable-9-9", AT)?.longContext,
		).toBeUndefined();
		expect(selectListPriceEra("claude-sonnet-9-9", AT)).toBeNull();
	});

	it("needs input and output rates above zero", () => {
		expect(selectListPriceEra("claude-opus-9-0", AT)).toBeNull();
		expect(selectListPriceEra("claude-opus-9-1", AT)).toBeNull();
	});

	it("ignores tiers that are not a list", () => {
		expect(selectListPriceEra("claude-opus-9-2", AT)?.inputPerM).toBe(4);
	});

	it("needs a cache-read rate", () => {
		expect(selectListPriceEra("claude-mythos-9-9", AT)).toBeNull();
	});

	it("stops a priceable release being reported as missing an era", () => {
		const gaps = findCatalogNewModels(CATALOGUE, { nowMs: AT })
			.filter((gap) => gap.gap === "era")
			.map((gap) => gap.modelId);
		expect(gaps).not.toContain("claude-opus-9-9");
		expect(gaps).toContain("claude-mythos-9-9");
	});
});
