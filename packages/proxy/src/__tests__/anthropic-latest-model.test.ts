import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type CatalogModelSummary,
	LATEST_MODEL_BY_FAMILY,
	latestModelForFamily,
	registerLatestModelResolver,
} from "@hov-router/core";
import type { Account } from "@hov-router/types";
import {
	newestFromLiveCatalog,
	newestFromModelsDev,
	registerAnthropicLatestModelResolver,
} from "../anthropic-latest-model";
import {
	ingestModelsListing,
	type ModelCatalogEntry,
	resetModelCatalogForTest,
} from "../model-catalog";

function live(
	id: string,
	line: string,
	lifecycle: string,
	createdAt: string | null,
): ModelCatalogEntry {
	return { id, displayName: id, createdAt, line, lifecycle };
}

function dev(
	id: string,
	releaseDate: string | undefined,
	extra: Partial<CatalogModelSummary> = {},
): CatalogModelSummary {
	return { id, releaseDate, family: "claude-opus", ...extra };
}

const NOW = Date.parse("2026-12-16T00:00:00Z");

describe("newestFromLiveCatalog", () => {
	it("picks the newest active model in the line and skips a newer deprecated one", () => {
		const models = [
			live("claude-opus-5", "opus", "active", "2026-08-01T00:00:00Z"),
			live("claude-opus-5-5", "opus", "active", "2026-09-21T00:00:00Z"),
			live("claude-opus-5-6", "opus", "deprecated", "2026-11-01T00:00:00Z"),
			live("claude-sonnet-5-5", "sonnet", "active", "2026-12-01T00:00:00Z"),
		];
		expect(newestFromLiveCatalog(models, "opus")).toBe("claude-opus-5-5");
		expect(newestFromLiveCatalog(models, "sonnet")).toBe("claude-sonnet-5-5");
	});

	it("ignores entries with no line, no lifecycle or no created_at", () => {
		const models: ModelCatalogEntry[] = [
			{
				id: "claude-opus-5-9",
				displayName: "x",
				createdAt: "2026-12-01T00:00:00Z",
			},
			live("claude-opus-5-8", "opus", "active", null),
			live("claude-opus-5-5", "opus", "active", "2026-09-21T00:00:00Z"),
		];
		expect(newestFromLiveCatalog(models, "opus")).toBe("claude-opus-5-5");
	});

	it("returns null when the family has no active entry", () => {
		expect(
			newestFromLiveCatalog(
				[live("claude-opus-5-5", "opus", "deprecated", "2026-09-21T00:00:00Z")],
				"opus",
			),
		).toBeNull();
	});

	it("prefers the undated twin over a dated id", () => {
		const models = [
			live(
				"claude-opus-4-5-20251101",
				"opus",
				"active",
				"2025-11-01T00:00:00Z",
			),
			live("claude-opus-4-5", "opus", "active", "2025-11-01T00:00:00Z"),
		];
		expect(newestFromLiveCatalog(models, "opus")).toBe("claude-opus-4-5");
	});
});

describe("newestFromModelsDev", () => {
	it("orders by release date and prefers the undated twin of a dated id", () => {
		const models = [
			dev("claude-opus-4-5-20251101", "2025-11-01"),
			dev("claude-opus-4-5", "2025-11-01"),
			dev("claude-opus-5", "2026-08-01"),
			dev("claude-opus-5-5-20260921", "2026-09-21"),
			dev("claude-opus-5-5", "2026-09-22"),
		];
		expect(newestFromModelsDev(models, "opus", NOW)).toBe("claude-opus-5-5");
	});

	it("keeps a dated id when it has no undated twin", () => {
		expect(
			newestFromModelsDev(
				[dev("claude-opus-4-5-20251101", "2025-11-01")],
				"opus",
				NOW,
			),
		).toBe("claude-opus-4-5-20251101");
	});

	it("skips alpha, beta, deprecated and future-dated entries", () => {
		const models = [
			dev("claude-opus-5-5", "2026-09-21"),
			dev("claude-opus-5-6", "2026-11-01", { status: "alpha" }),
			dev("claude-opus-5-7", "2026-11-02", { status: "beta" }),
			dev("claude-opus-5-8", "2026-11-03", { status: "deprecated" }),
			dev("claude-opus-6", "2027-01-15"),
		];
		expect(newestFromModelsDev(models, "opus", NOW)).toBe("claude-opus-5-5");
	});

	it("reads a month-only date as the first of the month and ignores undated entries", () => {
		const models = [
			dev("claude-opus-5", "2026-12"),
			dev("claude-opus-5-5", undefined),
		];
		expect(newestFromModelsDev(models, "opus", NOW)).toBe("claude-opus-5");
	});

	it("ignores other families, a mismatched declared family and non-Claude ids", () => {
		const models = [
			dev("claude-sonnet-5-5", "2026-10-01", { family: "claude-sonnet" }),
			dev("claude-opus-5-9", "2026-10-02", { family: "claude-sonnet" }),
			dev("claude-3-5-sonnet-20241022", "2024-10-22"),
			dev("gpt-6", "2026-10-03"),
		];
		expect(newestFromModelsDev(models, "opus", NOW)).toBeNull();
		expect(newestFromModelsDev(models, "sonnet", NOW)).toBe(
			"claude-sonnet-5-5",
		);
	});

	it("returns null with no models", () => {
		expect(newestFromModelsDev([], "opus", NOW)).toBeNull();
	});
});

describe("registered resolver", () => {
	const savedCacheDir = process.env.HOV_ROUTER_MODELS_CACHE_DIR;
	let dir: string;
	let unregister: () => void;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "hov-router-latest-model-"));
		process.env.HOV_ROUTER_MODELS_CACHE_DIR = dir;
		delete process.env.HOV_ROUTER_MODELS_OFFLINE;
		resetModelCatalogForTest();
		unregister = registerAnthropicLatestModelResolver();
	});

	afterEach(() => {
		unregister();
		registerLatestModelResolver(null);
		if (savedCacheDir === undefined)
			delete process.env.HOV_ROUTER_MODELS_CACHE_DIR;
		else process.env.HOV_ROUTER_MODELS_CACHE_DIR = savedCacheDir;
		resetModelCatalogForTest();
		rmSync(dir, { recursive: true, force: true });
	});

	it("uses the compiled constant when no list answers", () => {
		for (const family of ["fable", "opus", "sonnet", "haiku"] as const) {
			expect(latestModelForFamily(family)).toBe(LATEST_MODEL_BY_FAMILY[family]);
		}
	});

	it("follows a live catalog the proxy captured, skipping a deprecated newer entry", async () => {
		const account = {
			provider: "claude-console-api",
			custom_endpoint: null,
		} as unknown as Account;
		await ingestModelsListing(
			JSON.stringify({
				data: [
					{
						id: "claude-opus-5-5",
						display_name: "Opus 5.5",
						created_at: "2026-09-21T00:00:00Z",
						line: "opus",
						lifecycle: "active",
					},
					{
						id: "claude-opus-5-6",
						display_name: "Opus 5.6",
						created_at: "2026-10-30T00:00:00Z",
						line: "opus",
						lifecycle: "active",
					},
					{
						id: "claude-opus-5-7",
						display_name: "Opus 5.7",
						created_at: "2026-11-30T00:00:00Z",
						line: "opus",
						lifecycle: "deprecated",
					},
				],
				has_more: false,
			}),
			account,
		);
		expect(latestModelForFamily("opus")).toBe("claude-opus-5-6");
		// A family the live list does not cover still gets an answer.
		expect(latestModelForFamily("haiku")).toBe(LATEST_MODEL_BY_FAMILY.haiku);
	});
});
