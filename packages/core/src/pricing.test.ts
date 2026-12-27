import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import {
	mkdir,
	mkdtemp,
	readFile,
	rm,
	utimes,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getRouterCacheDir } from "./cache-dir";
import { CLAUDE_MODEL_IDS } from "./models";
import {
	estimateCostUSD,
	fetchNanoGPTPricingData,
	getCachedNanoGPTPricing,
	getCatalogModelSummaries,
	getLoadedPricingCatalog,
	getModelRates,
	getPricingCatalogSnapshotSync,
	initializeNanoGPTPricingRefresh,
	onPricingCatalogLoaded,
	resetNanoGPTPricingCacheForTest,
	setPricingLogger,
	stopNanoGPTPricingRefresh,
	type TokenBreakdown,
	warmPricingCatalog,
} from "./pricing";

/**
 * The pricing catalogue's on-disk cache is a fixed, shared path
 * (`{getRouterCacheDir()}/models.dev.json`) rather than a per-test
 * scratch file, because it is also the real runtime cache for this machine.
 * Tests that need to control what the synchronous disk-cache fallback sees
 * must save/restore whatever was already there instead of clobbering it.
 */
const DISK_CACHE_PATH = join(getRouterCacheDir(), "models.dev.json");

// Every test starts online whatever the shell exports; the tests that need the
// offline switch set it themselves. docs/configuration.md suggests exporting
// CF_PRICING_OFFLINE=1, which would otherwise fail the online pricing tests.
let ambientPricingOffline: string | undefined;
beforeEach(() => {
	ambientPricingOffline = process.env.CF_PRICING_OFFLINE;
	delete process.env.CF_PRICING_OFFLINE;
});
afterEach(() => {
	if (ambientPricingOffline === undefined) {
		delete process.env.CF_PRICING_OFFLINE;
	} else {
		process.env.CF_PRICING_OFFLINE = ambientPricingOffline;
	}
});

async function withDiskCache<T>(
	content: unknown | null,
	fn: () => Promise<T>,
): Promise<T> {
	let existed = true;
	let original = "";
	try {
		original = await readFile(DISK_CACHE_PATH, "utf-8");
	} catch {
		existed = false;
	}
	try {
		if (content === null) {
			await rm(DISK_CACHE_PATH, { force: true });
		} else {
			await mkdir(getRouterCacheDir(), { recursive: true });
			await writeFile(DISK_CACHE_PATH, JSON.stringify(content));
		}
		return await fn();
	} finally {
		if (existed) {
			await writeFile(DISK_CACHE_PATH, original);
		} else {
			await rm(DISK_CACHE_PATH, { force: true });
		}
	}
}

/**
 * Build a mock fetch that serves a synthetic models.dev catalogue for
 * "https://models.dev/api.json" and an empty NanoGPT model list for
 * everything else (mirroring the other tests in this file).
 */
function mockModelsDevFetch(catalogue: Record<string, unknown>) {
	return vi.fn((input: string | URL | Request) => {
		if (String(input) === "https://models.dev/api.json") {
			return Promise.resolve({
				ok: true,
				json: async () => catalogue,
			} as Response);
		}
		return Promise.resolve({
			ok: true,
			json: async () => ({ object: "list", data: [] }),
		} as Response);
	});
}

const mockLogger = {
	warn: vi.fn(),
	debug: vi.fn(),
};

const mockAccountRepository = {
	hasAccountsForProvider: vi.fn(),
};

describe("estimateCostUSD one-hour cache writes and missing cache rates", () => {
	const MODEL = "claude-opus-5-5"; // input 4, 5-minute write 5
	let offline: string | undefined;
	beforeEach(() => {
		offline = process.env.CF_PRICING_OFFLINE;
		process.env.CF_PRICING_OFFLINE = "1";
		resetNanoGPTPricingCacheForTest();
	});
	afterEach(() => {
		if (offline === undefined) delete process.env.CF_PRICING_OFFLINE;
		else process.env.CF_PRICING_OFFLINE = offline;
		resetNanoGPTPricingCacheForTest();
	});

	it("prices the one-hour subset at twice the input rate", async () => {
		await withDiskCache(null, async () => {
			const writes = { cacheCreationInputTokens: 1_000_000 };
			expect(await estimateCostUSD(MODEL, writes)).toBeCloseTo(5, 9);
			expect(
				await estimateCostUSD(MODEL, {
					...writes,
					cacheCreation1hInputTokens: 1_000_000,
				}),
			).toBeCloseTo(8, 9);
			expect(
				await estimateCostUSD(MODEL, {
					...writes,
					cacheCreation1hInputTokens: 250_000,
				}),
			).toBeCloseTo(0.75 * 5 + 0.25 * 8, 9);
			expect(
				await estimateCostUSD(MODEL, {
					...writes,
					cacheCreation1hInputTokens: 2_000_000,
				}),
			).toBeCloseTo(8, 9);
		});
	});

	it("doubles the long-context input rate for a long prompt", async () => {
		await withDiskCache(null, async () => {
			// Haiku 5.5 over 100k: input 0.5, so a one-hour write is 1.
			expect(
				await estimateCostUSD("claude-haiku-5-5", {
					cacheCreationInputTokens: 1_000_000,
					cacheCreation1hInputTokens: 1_000_000,
				}),
			).toBeCloseTo(1, 9);
		});
	});

	const catalogue = (id: string, cost: Record<string, number>) => ({
		anthropic: { models: { [id]: { id, name: id, cost } } },
	});

	it("applies the one-hour rate to vendor-prefixed Claude ids", async () => {
		for (const id of [
			"anthropic/claude-opus-9-9",
			"us.anthropic.claude-opus-9-9",
		]) {
			resetNanoGPTPricingCacheForTest();
			await withDiskCache(
				catalogue(id, { input: 4, output: 20, cache_write: 5 }),
				async () => {
					expect(
						await estimateCostUSD(id, {
							cacheCreationInputTokens: 1_000_000,
							cacheCreation1hInputTokens: 1_000_000,
						}),
					).toBeCloseTo(8, 9);
				},
			);
		}
	});

	it("keeps the catalogue write rate for a model that is not Claude", async () => {
		await withDiskCache(
			catalogue("glm-test", { input: 4, output: 20, cache_write: 5 }),
			async () => {
				expect(
					await estimateCostUSD("glm-test", {
						cacheCreationInputTokens: 1_000_000,
						cacheCreation1hInputTokens: 1_000_000,
					}),
				).toBeCloseTo(5, 9);
			},
		);
	});

	it("prices a missing cache rate at the input rate instead of $0", async () => {
		await withDiskCache(
			catalogue("glm-test", { input: 4, output: 20 }),
			async () => {
				expect(
					await estimateCostUSD("glm-test", {
						inputTokens: 1_000_000,
						outputTokens: 1_000_000,
						cacheReadInputTokens: 1_000_000,
						cacheCreationInputTokens: 1_000_000,
					}),
				).toBeCloseTo(4 + 20 + 4 + 4, 9);
			},
		);
	});

	it("still returns 0 without an output rate", async () => {
		await withDiskCache(catalogue("glm-test", { input: 4 }), async () => {
			expect(
				await estimateCostUSD("glm-test", {
					inputTokens: 10,
					outputTokens: 10,
				}),
			).toBe(0);
		});
	});
});

describe("models.dev pricing", () => {
	let originalFetch: typeof global.fetch;
	let originalOffline: string | undefined;

	beforeEach(() => {
		originalFetch = global.fetch;
		originalOffline = process.env.CF_PRICING_OFFLINE;
		delete process.env.CF_PRICING_OFFLINE;
		resetNanoGPTPricingCacheForTest();
		vi.clearAllMocks();
	});

	afterEach(() => {
		global.fetch = originalFetch;
		if (originalOffline === undefined) {
			delete process.env.CF_PRICING_OFFLINE;
		} else {
			process.env.CF_PRICING_OFFLINE = originalOffline;
		}
		resetNanoGPTPricingCacheForTest();
		vi.restoreAllMocks();
	});

	it("shares one cold models.dev fetch across concurrent estimates", async () => {
		let resolveModelsDev!: (response: Response) => void;
		const modelsDevResponse = new Promise<Response>((resolve) => {
			resolveModelsDev = resolve;
		});
		const fetchMock = vi.fn((input: string | URL | Request) => {
			if (String(input) === "https://models.dev/api.json") {
				return modelsDevResponse;
			}
			return Promise.resolve({
				ok: true,
				json: async () => ({ object: "list", data: [] }),
			} as Response);
		});
		global.fetch = fetchMock as typeof global.fetch;

		const estimates = [
			estimateCostUSD("claude-sonnet-4-20250514", { outputTokens: 1 }),
			estimateCostUSD("claude-sonnet-4-20250514", { outputTokens: 2 }),
		];
		await Promise.resolve();
		await Promise.resolve();

		const modelsDevCalls = fetchMock.mock.calls.filter(
			([input]) => String(input) === "https://models.dev/api.json",
		).length;
		resolveModelsDev({
			ok: true,
			json: async () => ({}),
		} as Response);
		await Promise.all(estimates);

		expect(modelsDevCalls).toBe(1);
	});

	it("makes no network request when CF_PRICING_OFFLINE=1, NanoGPT included (#1327)", async () => {
		// A cold catalogue load also merges the NanoGPT price list. When that
		// fetch ignored the offline switch, an offline Router still waited on
		// nano-gpt.com before pricing its first request (#1327).
		process.env.CF_PRICING_OFFLINE = "1";
		const fetchMock = vi.fn((input: string | URL | Request) =>
			Promise.reject(new Error(`unexpected pricing fetch: ${String(input)}`)),
		);
		global.fetch = fetchMock as typeof global.fetch;

		// No disk cache, so the price comes from the bundled table.
		const cost = await withDiskCache(null, () =>
			estimateCostUSD("claude-sonnet-4-20250514", {
				outputTokens: 1_000_000,
			}),
		);

		expect(fetchMock.mock.calls.map(([input]) => String(input))).toEqual([]);
		expect(cost).toBe(15);
	});

	it("passes an AbortSignal to the models.dev fetch and falls back to bundled pricing on abort", async () => {
		let modelsDevSignal: AbortSignal | undefined;
		const fetchMock = vi.fn(
			(input: string | URL | Request, init?: RequestInit) => {
				if (String(input) !== "https://models.dev/api.json") {
					return Promise.resolve({
						ok: true,
						json: async () => ({ object: "list", data: [] }),
					} as Response);
				}

				modelsDevSignal = init?.signal ?? undefined;
				// Simulate the fetch being aborted (as the real 10s timeout would
				// trigger via AbortController.abort()) without waiting on a real timer.
				return Promise.reject(new DOMException("aborted", "AbortError"));
			},
		);
		global.fetch = fetchMock as typeof global.fetch;

		const cost = await estimateCostUSD("claude-sonnet-4-20250514", {
			outputTokens: 1_000_000,
		});

		expect(modelsDevSignal).toBeInstanceOf(AbortSignal);
		expect(cost).toBe(15);
	});

	it("prefers the canonical openai section over an earlier-serialized reseller section for the same bare model id (#254)", async () => {
		// Same shape as the real regression: a reseller section ("ai-router")
		// is serialized before the canonical "openai" section in the remote
		// catalogue, and both publish the same bare model id at different rates.
		global.fetch = mockModelsDevFetch({
			"ai-router": {
				models: {
					"gpt-5.6-terra": {
						id: "gpt-5.6-terra",
						name: "GPT-5.6 Terra (reseller)",
						cost: {
							input: 2.5,
							output: 15,
							cache_read: 0.25,
							cache_write: 2.5,
						},
					},
				},
			},
			openai: {
				models: {
					"gpt-5.6-terra": {
						id: "gpt-5.6-terra",
						name: "GPT-5.6 Terra",
						cost: { input: 2.0, output: 12, cache_read: 0.2, cache_write: 2.0 },
					},
				},
			},
		}) as typeof global.fetch;

		const rates = await getModelRates("gpt-5.6-terra");

		expect(rates).toEqual({
			input: 2.0,
			output: 12,
			cacheRead: 0.2,
			cacheWrite: 2.0,
		});
	});

	it("prefers Google's own section for a Gemini model a reseller lists first (#1132)", async () => {
		// Live models.dev on 2026-12-06 listed gemini-4-neon under the reseller
		// "kenari" at $3.77/$18.86 before Google's own $3/$15 entry.
		global.fetch = mockModelsDevFetch({
			kenari: {
				models: {
					"gemini-4-neon": {
						id: "gemini-4-neon",
						name: "Gemini 4 Neon (reseller)",
						cost: { input: 3.77, output: 18.86, cache_read: 0.1886 },
					},
				},
			},
			google: {
				models: {
					"gemini-4-neon": {
						id: "gemini-4-neon",
						name: "Gemini 4 Neon",
						cost: { input: 3, output: 15, cache_read: 0.15 },
					},
				},
			},
		}) as typeof global.fetch;

		const rates = await getModelRates("gemini-4-neon");

		expect(rates?.input).toBe(3);
		expect(rates?.output).toBe(15);
		expect(rates?.cacheRead).toBe(0.15);
	});

	it("prices grok-4.7 from xAI's own section when a reseller lists it first (#1150)", async () => {
		// Live models.dev on 2026-12-08 listed grok-4.7 under the reseller
		// "jzstoken" at $0.3892/$1.95 before xAI's own $2/$6 entry, and every
		// xAI request was recorded at about a tenth of list price.
		global.fetch = mockModelsDevFetch({
			jzstoken: {
				models: {
					"grok-4.7": {
						id: "grok-4.7",
						name: "Grok 4.7 (reseller)",
						cost: { input: 0.3892, output: 1.95, cache_read: 0.0389 },
					},
				},
			},
			xai: {
				models: {
					"grok-4.7": {
						id: "grok-4.7",
						name: "Grok 4.7",
						cost: { input: 2, output: 6, cache_read: 0.5 },
					},
				},
			},
		}) as typeof global.fetch;

		const rates = await getModelRates("grok-4.7");
		const cost = await estimateCostUSD("grok-4.7", {
			inputTokens: 1_000,
			cacheReadInputTokens: 100_000,
			outputTokens: 1_000,
		});

		expect(rates).toMatchObject({ input: 2, output: 6, cacheRead: 0.5 });
		// 1k input at $2 + 100k cache reads at $0.5 + 1k output at $6, per 1M.
		expect(cost).toBeCloseTo(0.058, 10);
	});

	it("prefers every first-party vendor's own section over a reseller that sorts first", async () => {
		// Each collision used to be fixed one vendor at a time after it had
		// already mispriced live traffic (#254 openai, #1132 google, #1150
		// xai). One reseller lists a model from every first-party section the
		// router can route to; each must still price from its vendor.
		const vendors = [
			"xai",
			"deepseek",
			"moonshotai",
			"minimax",
			"mistral",
			"alibaba",
			"meta",
		];
		const reseller = Object.fromEntries(
			vendors.map((vendor) => [
				`${vendor}-model`,
				{
					id: `${vendor}-model`,
					name: `${vendor} model (reseller)`,
					cost: { input: 0.1, output: 0.2 },
				},
			]),
		);
		const catalogue: Record<string, unknown> = {
			"aaa-reseller": { models: reseller },
		};
		for (const vendor of vendors) {
			catalogue[vendor] = {
				models: {
					[`${vendor}-model`]: {
						id: `${vendor}-model`,
						name: `${vendor} model`,
						cost: { input: 1, output: 4 },
					},
				},
			};
		}
		global.fetch = mockModelsDevFetch(catalogue) as typeof global.fetch;

		for (const vendor of vendors) {
			const rates = await getModelRates(`${vendor}-model`);
			expect({ vendor, input: rates?.input, output: rates?.output }).toEqual({
				vendor,
				input: 1,
				output: 4,
			});
		}
	});

	it("still resolves a model that exists only in a non-canonical (reseller) section", async () => {
		global.fetch = mockModelsDevFetch({
			"ai-router": {
				models: {
					"reseller-only-model": {
						id: "reseller-only-model",
						name: "Reseller Only Model",
						cost: { input: 1, output: 5, cache_read: 0.1, cache_write: 1 },
					},
				},
			},
		}) as typeof global.fetch;

		const rates = await getModelRates("reseller-only-model");

		expect(rates).toEqual({
			input: 1,
			output: 5,
			cacheRead: 0.1,
			cacheWrite: 1,
		});
	});
});

describe("NanoGPT Pricing", () => {
	// Several tests below assign `global.fetch = vi.fn(...)` directly rather
	// than via `vi.spyOn`, so `vi.restoreAllMocks()` below does not undo that
	// assignment — capture/restore it explicitly per test, matching the
	// "models.dev pricing" describe block above, so a leaked mock never
	// survives into the next test or the next describe block in this file.
	let originalFetch: typeof global.fetch;

	beforeEach(() => {
		originalFetch = global.fetch;
		stopNanoGPTPricingRefresh();
		// Reset the global cache state to ensure test isolation
		resetNanoGPTPricingCacheForTest();

		vi.clearAllMocks();
	});

	afterEach(() => {
		global.fetch = originalFetch;
		stopNanoGPTPricingRefresh();
		// Reset the global cache state to ensure test isolation
		resetNanoGPTPricingCacheForTest();
		vi.restoreAllMocks();
	});

	it("should fetch NanoGPT pricing data successfully", async () => {
		const mockResponse = {
			object: "list",
			data: [
				{
					id: "test-model",
					name: "Test Model",
					pricing: {
						prompt: 2.5,
						completion: 10.0,
						currency: "USD",
						unit: "per_million_tokens",
					},
				},
			],
		};

		global.fetch = vi.fn().mockResolvedValue({
			ok: true,
			json: async () => mockResponse,
		} as Response);

		const result = await fetchNanoGPTPricingData(mockLogger);

		expect(fetch).toHaveBeenCalledWith(
			"https://nano-gpt.com/api/v1/models?detailed=true",
			expect.objectContaining({
				signal: expect.any(AbortSignal),
			}),
		);
		expect(result).toHaveProperty("nanogpt");
		expect(result?.nanogpt?.models).toHaveProperty("test-model");
		expect(result?.nanogpt?.models?.["test-model"]).toEqual({
			id: "test-model",
			name: "Test Model",
			cost: {
				input: 2.5,
				output: 10.0,
			},
		});
	});

	it("should handle fetch errors gracefully", async () => {
		global.fetch = vi.fn().mockRejectedValue(new Error("Network error"));

		const result = await fetchNanoGPTPricingData(mockLogger);

		expect(result).toBeNull();
		expect(mockLogger.warn).toHaveBeenCalledWith(
			expect.stringContaining("Failed to fetch NanoGPT pricing data"),
			expect.any(Error),
		);
	});

	it("should cache and reuse pricing data", async () => {
		const mockResponse = {
			object: "list",
			data: [
				{
					id: "cached-model",
					name: "Cached Model",
					pricing: {
						prompt: 1.0,
						completion: 5.0,
						currency: "USD",
						unit: "per_million_tokens",
					},
				},
			],
		};

		global.fetch = vi.fn().mockResolvedValue({
			ok: true,
			json: async () => mockResponse,
		} as Response);

		const result1 = await getCachedNanoGPTPricing(mockLogger);
		expect(fetch).toHaveBeenCalledTimes(1);

		const result2 = await getCachedNanoGPTPricing(mockLogger);
		expect(fetch).toHaveBeenCalledTimes(1);

		expect(result1).toEqual(result2);
	});

	it("should refresh cache after expiration", async () => {
		const mockResponse = {
			object: "list",
			data: [
				{
					id: "refresh-model",
					name: "Refresh Model",
					pricing: {
						prompt: 3.0,
						completion: 15.0,
						currency: "USD",
						unit: "per_million_tokens",
					},
				},
			],
		};

		const originalFetch = global.fetch;
		const fetchMock = vi.fn();
		global.fetch = fetchMock
			.mockResolvedValueOnce({
				ok: true,
				json: async () => mockResponse,
			} as Response)
			.mockResolvedValueOnce({
				// Second call after cache reset (simulating expiration)
				ok: true,
				json: async () => ({
					...mockResponse,
					data: [
						{
							...mockResponse.data[0],
							pricing: {
								...mockResponse.data[0].pricing,
								prompt: 4.0, // Different price to verify it was refreshed
							},
						},
					],
				}),
			} as Response);

		await getCachedNanoGPTPricing(mockLogger);
		expect(fetchMock).toHaveBeenCalledTimes(1);

		// Reset the internal cache to simulate time-based expiration
		// This tests the cache expiration behavior by clearing the cache and ensuring it fetches again
		resetNanoGPTPricingCacheForTest();

		await getCachedNanoGPTPricing(mockLogger);
		expect(fetchMock).toHaveBeenCalledTimes(2);

		global.fetch = originalFetch;
	});

	it("should initialize and run periodic refresh", async () => {
		const mockResponse = {
			object: "list",
			data: [
				{
					id: "periodic-model",
					name: "Periodic Model",
					pricing: {
						prompt: 2.0,
						completion: 8.0,
						currency: "USD",
						unit: "per_million_tokens",
					},
				},
			],
		};

		const originalFetch = global.fetch;
		global.fetch = vi.fn().mockResolvedValue({
			ok: true,
			json: async () => mockResponse,
		} as Response);

		await initializeNanoGPTPricingRefresh(mockLogger);

		expect(global.fetch).toHaveBeenCalledTimes(1);

		global.fetch = originalFetch;
	});

	it("schedules no NanoGPT refresh when CF_PRICING_OFFLINE=1 (#1327)", async () => {
		// Offline never fetches, so a scheduled refresh would only re-arm every
		// minute doing nothing. A timer left armed also makes the next call
		// return early, so going online afterwards must fetch at once.
		process.env.CF_PRICING_OFFLINE = "1";
		const offlineFetch = vi.fn(() =>
			Promise.reject(new Error("unexpected NanoGPT pricing fetch")),
		);
		global.fetch = offlineFetch as typeof global.fetch;

		await initializeNanoGPTPricingRefresh(mockLogger);
		expect(offlineFetch).not.toHaveBeenCalled();

		delete process.env.CF_PRICING_OFFLINE;
		const onlineFetch = vi.fn().mockResolvedValue({
			ok: true,
			json: async () => ({ object: "list", data: [] }),
		} as Response);
		global.fetch = onlineFetch as typeof global.fetch;

		await initializeNanoGPTPricingRefresh(mockLogger);
		expect(onlineFetch).toHaveBeenCalledTimes(1);
	});

	it("should calculate cost correctly for nanogpt models", async () => {
		const mockResponse = {
			object: "list",
			data: [
				{
					id: "nanogpt-test-model",
					name: "NanoGPT Test Model",
					pricing: {
						prompt: 2.0, // $2.00 per million input tokens
						completion: 8.0, // $8.00 per million output tokens
						currency: "USD",
						unit: "per_million_tokens",
					},
				},
			],
		};

		global.fetch = vi.fn().mockResolvedValue({
			ok: true,
			json: async () => mockResponse,
		} as Response);

		await getCachedNanoGPTPricing(mockLogger);

		const tokenBreakdown: TokenBreakdown = {
			inputTokens: 500000, // 0.5 million tokens
			outputTokens: 250000, // 0.25 million tokens
		};

		// Calculate expected cost:
		// Input cost: 500,000 tokens * ($2.00 / 1,000,000) = $1.00
		// Output cost: 250,000 tokens * ($8.00 / 1,000,000) = $2.00
		// Total expected: $3.00
		const expectedInputCost = (500000 * 2.0) / 1_000_000; // $1.00
		const expectedOutputCost = (250000 * 8.0) / 1_000_000; // $2.00
		const expectedTotalCost = expectedInputCost + expectedOutputCost; // $3.00

		// This will use the cached pricing data that includes our nanogpt model
		const cost = await estimateCostUSD("nanogpt-test-model", tokenBreakdown);

		expect(cost).toBeCloseTo(expectedTotalCost, 10); // Allow for floating point precision
	});

	it("should initialize NanoGPT pricing when NanoGPT accounts exist", async () => {
		mockAccountRepository.hasAccountsForProvider.mockReturnValue(true);
		// The refresh fetches at once; answer locally so the test does not wait
		// on nano-gpt.com (#1327).
		global.fetch = vi.fn().mockResolvedValue({
			ok: true,
			json: async () => ({ object: "list", data: [] }),
		} as Response);

		const initializeRefreshSpy = vi.spyOn(
			await import("./pricing"),
			"initializeNanoGPTPricingRefresh",
		);

		const { initializeNanoGPTPricingIfAccountsExist } = await import(
			"./pricing"
		);
		await initializeNanoGPTPricingIfAccountsExist(
			mockAccountRepository,
			mockLogger,
		);

		expect(mockAccountRepository.hasAccountsForProvider).toHaveBeenCalledWith(
			"nanogpt",
		);
		expect(initializeRefreshSpy).toHaveBeenCalledWith(mockLogger);
	});

	it("should not initialize NanoGPT pricing when no NanoGPT accounts exist", async () => {
		mockAccountRepository.hasAccountsForProvider.mockReturnValue(false);

		const initializeRefreshSpy = vi.spyOn(
			await import("./pricing"),
			"initializeNanoGPTPricingRefresh",
		);

		const { initializeNanoGPTPricingIfAccountsExist } = await import(
			"./pricing"
		);
		await initializeNanoGPTPricingIfAccountsExist(
			mockAccountRepository,
			mockLogger,
		);

		expect(mockAccountRepository.hasAccountsForProvider).toHaveBeenCalledWith(
			"nanogpt",
		);
		expect(initializeRefreshSpy).not.toHaveBeenCalled();
	});
});

describe("getModelRates", () => {
	let originalOffline: string | undefined;
	let originalFetch: typeof global.fetch;

	beforeEach(() => {
		resetNanoGPTPricingCacheForTest();
		originalOffline = process.env.CF_PRICING_OFFLINE;
		process.env.CF_PRICING_OFFLINE = "1";
		originalFetch = global.fetch;
		// Block the NanoGPT fetch so only bundled pricing is used
		global.fetch = vi.fn().mockRejectedValue(new Error("offline"));
	});

	afterEach(() => {
		if (originalOffline === undefined) {
			delete process.env.CF_PRICING_OFFLINE;
		} else {
			process.env.CF_PRICING_OFFLINE = originalOffline;
		}
		global.fetch = originalFetch;
		resetNanoGPTPricingCacheForTest();
		vi.restoreAllMocks();
	});

	it("should return full rates for a bundled model with cache pricing", async () => {
		const rates = await getModelRates("claude-sonnet-4-20250514");

		expect(rates).toEqual({
			input: 3,
			output: 15,
			cacheRead: 0.3,
			cacheWrite: 3.75,
		});
	});

	it("returns the Fable 5.1 compatibility rates, applying its published 5-minute write rate to aggregate cache creation", async () => {
		const rates = await getModelRates("claude-fable-5-1");

		expect(rates).toEqual({
			input: 10,
			output: 50,
			cacheRead: 0.25,
			cacheWrite: 12.5,
		});
	});

	// Offline mode still falls back to the shared on-disk models.dev cache, which
	// a server on this host may have refreshed; hide it so these assert the
	// bundled table rather than whatever the live catalogue lists.
	it("returns the Fable 5.2 bundled rates published at launch, below Fable 5.1's", async () => {
		const rates = await withDiskCache(null, () =>
			getModelRates("claude-fable-5-2"),
		);

		expect(rates).toEqual({
			input: 8,
			output: 40,
			cacheRead: 0.2,
			cacheWrite: 10,
		});
	});

	it("estimates Fable 5.2 aggregate cache creation at its published 5-minute write rate", async () => {
		const cost = await withDiskCache(null, () =>
			estimateCostUSD("claude-fable-5-2", {
				inputTokens: 1_000_000,
				outputTokens: 1_000_000,
				cacheReadInputTokens: 1_000_000,
				cacheCreationInputTokens: 1_000_000,
			}),
		);

		expect(cost).toBeCloseTo(8 + 40 + 0.2 + 10, 10);
	});

	// Anthropic's pricing page lists each Mythos version at the same rates as
	// the Fable of the same number. A request recorded at $0 before this was
	// priced (the warning "Price for model claude-mythos-5-2 not found").
	it("prices Mythos 5.2 at Fable 5.2's published rates", async () => {
		const [mythos, fable] = await withDiskCache(null, () =>
			Promise.all([
				getModelRates("claude-mythos-5-2"),
				getModelRates("claude-fable-5-2"),
			]),
		);

		expect(mythos).toEqual({
			input: 8,
			output: 40,
			cacheRead: 0.2,
			cacheWrite: 10,
		});
		expect(mythos).toEqual(fable);
	});

	it("returns the Sonnet 5.5 bundled rates published at launch", async () => {
		const rates = await withDiskCache(null, () =>
			getModelRates("claude-sonnet-5-5"),
		);

		// Cache hits are $0.10, not the standard 0.1x of input: "Cache hits and
		// refreshes on Claude Opus 5.5 and Claude Sonnet 5.5 are priced at 0.05x
		// the base input price" (platform.claude.com pricing page, 2026-11-10).
		expect(rates).toEqual({
			input: 2,
			output: 10,
			cacheRead: 0.1,
			cacheWrite: 2.5,
		});
	});

	it("returns the Sonnet 5 bundled rates at its standard $2/$10 price", async () => {
		const rates = await withDiskCache(null, () =>
			getModelRates("claude-sonnet-5"),
		);

		expect(rates).toEqual({
			input: 2,
			output: 10,
			cacheRead: 0.2,
			cacheWrite: 2.5,
		});
	});

	it("returns the Haiku 5.5 bundled base rates published at launch", async () => {
		const rates = await withDiskCache(null, () =>
			getModelRates("claude-haiku-5-5"),
		);

		expect(rates).toEqual({
			input: 0.1,
			output: 0.5,
			cacheRead: 0.01,
			cacheWrite: 0.125,
		});
	});

	it("prices Haiku 5.5 at the base rate at exactly 100,000 prompt tokens and the whole request at the tier above it", async () => {
		const [atThreshold, overThreshold] = await withDiskCache(null, async () => [
			// prompt = input + cache reads + cache writes = 100,000
			await estimateCostUSD("claude-haiku-5-5", {
				inputTokens: 40_000,
				cacheReadInputTokens: 50_000,
				cacheCreationInputTokens: 10_000,
				outputTokens: 1_000,
			}),
			// prompt = 100,001
			await estimateCostUSD("claude-haiku-5-5", {
				inputTokens: 40_001,
				cacheReadInputTokens: 50_000,
				cacheCreationInputTokens: 10_000,
				outputTokens: 1_000,
			}),
		]);

		expect(atThreshold).toBeCloseTo(
			40_000 * (0.1 / 1_000_000) +
				50_000 * (0.01 / 1_000_000) +
				10_000 * (0.125 / 1_000_000) +
				1_000 * (0.5 / 1_000_000),
			10,
		);
		expect(overThreshold).toBeCloseTo(
			40_001 * (0.5 / 1_000_000) +
				50_000 * (0.05 / 1_000_000) +
				10_000 * (0.625 / 1_000_000) +
				1_000 * (2.5 / 1_000_000),
			10,
		);
	});

	it("has complete bundled rates for every bundled Claude model id", async () => {
		// A missing cache_write rate makes estimateCostUSD throw internally and
		// record the whole request as 0, so every kind must be present.
		const incomplete = await withDiskCache(null, async () => {
			const missing: string[] = [];
			for (const modelId of Object.values(CLAUDE_MODEL_IDS)) {
				const rates = await getModelRates(modelId);
				if (!rates || rates.cacheRead === null || rates.cacheWrite === null) {
					missing.push(modelId);
				}
			}
			return missing;
		});

		expect(incomplete).toEqual([]);
	});

	it("estimates Fable 5.1 aggregate cache creation at its published 5-minute write rate", async () => {
		const cost = await estimateCostUSD("claude-fable-5-1", {
			inputTokens: 1_000_000,
			outputTokens: 1_000_000,
			cacheReadInputTokens: 1_000_000,
			cacheCreationInputTokens: 1_000_000,
		});

		expect(cost).toBeCloseTo(10 + 50 + 0.25 + 12.5, 10);
	});

	it("returns peak DeepSeek fallback rates including cache reads", async () => {
		expect(await getModelRates("deepseek-v4-flash")).toEqual({
			input: 0.44,
			output: 1.32,
			cacheRead: 0.014,
			cacheWrite: null,
		});
		expect(await getModelRates("deepseek-v4-pro")).toEqual({
			input: 1.32,
			output: 3.96,
			cacheRead: 0.044,
			cacheWrite: null,
		});
	});

	it("charges DeepSeek cache-read tokens at the peak fallback rate", async () => {
		const cost = await estimateCostUSD("deepseek-v4-flash", {
			cacheReadInputTokens: 1_000_000,
		});

		expect(cost).toBeCloseTo(0.014, 10);
	});

	it("should return null for an unknown model without throwing", async () => {
		const rates = await getModelRates("totally-unknown-model-xyz");

		expect(rates).toBeNull();
	});

	it("should return null cache rates for a bundled model without cache pricing", async () => {
		const rates = await getModelRates("MiniMax-M2");

		expect(rates).toEqual({
			input: 0.3,
			output: 1.2,
			cacheRead: null,
			cacheWrite: null,
		});
	});

	it("should return null and warn when the catalogue has malformed cost data", async () => {
		// Inject a malformed model via the NanoGPT merge path: pricing values
		// flow straight into cost.input/cost.output without validation.
		global.fetch = vi.fn().mockResolvedValue({
			ok: true,
			json: async () => ({
				object: "list",
				data: [
					{
						id: "malformed-cost-model",
						name: "Malformed Cost Model",
						pricing: {
							prompt: "not-a-number",
							completion: Number.NaN,
							currency: "USD",
							unit: "per_million_tokens",
						},
					},
				],
			}),
		} as unknown as Response);

		const warnLogger = { warn: vi.fn(), debug: vi.fn() };
		setPricingLogger(warnLogger);

		const rates = await getModelRates("malformed-cost-model");

		expect(rates).toBeNull();
		expect(warnLogger.warn).toHaveBeenCalledWith(
			"Price for model malformed-cost-model not found - cache savings reported as unknown",
		);
		expectCallsFitTheRealLogger(warnLogger);
	});

	it("should still warn when estimateCostUSD warned first for the same model", async () => {
		const warnLogger = { warn: vi.fn(), debug: vi.fn() };
		setPricingLogger(warnLogger);

		// estimateCostUSD warns first via warnOnce (cost set to 0)
		const cost = await estimateCostUSD("unknown-model-warn-dedup", {
			inputTokens: 100,
		});
		expect(cost).toBe(0);
		// The reason must reach the message: the real logger takes one data
		// value and never fills in printf placeholders.
		expect(warnLogger.warn).toHaveBeenCalledWith(
			"Price for model unknown-model-warn-dedup not found - cost set to 0 (reason: Model unknown-model-warn-dedup not found in pricing catalogue)",
		);

		// getModelRates must still emit its own distinct warning
		const rates = await getModelRates("unknown-model-warn-dedup");
		expect(rates).toBeNull();
		expect(warnLogger.warn).toHaveBeenCalledWith(
			"Price for model unknown-model-warn-dedup not found - cache savings reported as unknown",
		);
		expectCallsFitTheRealLogger(warnLogger);
	});
});

/**
 * The production pricing logger is `@hov-router/logger`'s `Logger`, whose
 * `warn`/`debug` take a message and at most one data value and print the
 * message verbatim. A third argument is dropped and a `%s` stays literal.
 */
function expectCallsFitTheRealLogger(logger: {
	warn: ReturnType<typeof vi.fn>;
	debug: ReturnType<typeof vi.fn>;
}): void {
	for (const call of [...logger.warn.mock.calls, ...logger.debug.mock.calls]) {
		expect(call.length).toBeLessThanOrEqual(2);
		expect(String(call[0])).not.toMatch(/%[sdifjoO]/);
	}
}

describe("catalog metadata retention and synchronous accessors", () => {
	let originalFetch: typeof global.fetch;

	beforeEach(() => {
		originalFetch = global.fetch;
		resetNanoGPTPricingCacheForTest();
		vi.clearAllMocks();
	});

	afterEach(() => {
		global.fetch = originalFetch;
		resetNanoGPTPricingCacheForTest();
		vi.restoreAllMocks();
	});

	it("prefers the in-memory catalogue once an async load has completed", async () => {
		global.fetch = mockModelsDevFetch({
			xai: {
				models: {
					"grok-4.7": {
						id: "grok-4.7",
						name: "Grok 4.7",
						cost: { input: 1, output: 1 },
						limit: { context: 2_000_000, output: 1 },
						release_date: "2026-09-01",
					},
				},
			},
		}) as typeof global.fetch;

		await estimateCostUSD("grok-4.7", { inputTokens: 1 });

		const snapshot = getPricingCatalogSnapshotSync();
		expect(snapshot.source).toBe("memory");
		expect(snapshot.data.xai?.models?.["grok-4.7"]?.limit?.context).toBe(
			2_000_000,
		);
	});

	it("reads the on-disk cache directly when nothing has loaded into memory yet", async () => {
		await withDiskCache(
			{ xai: { models: { "grok-9": { id: "grok-9", name: "Grok 9" } } } },
			async () => {
				resetNanoGPTPricingCacheForTest();
				const snapshot = getPricingCatalogSnapshotSync();
				expect(snapshot.source).toBe("disk");
				expect(snapshot.data.xai?.models?.["grok-9"]).toBeTruthy();
			},
		);
	});

	it("falls back to the bundled table when neither memory nor a disk cache is available", async () => {
		await withDiskCache(null, async () => {
			resetNanoGPTPricingCacheForTest();
			const snapshot = getPricingCatalogSnapshotSync();
			expect(snapshot.source).toBe("bundled");
			// The bundled fallback table has no xai section at all.
			expect(snapshot.data.xai).toBeUndefined();
		});
	});

	it("getCatalogModelSummaries retains limit.context, release_date, and tool_call", async () => {
		global.fetch = mockModelsDevFetch({
			xai: {
				models: {
					"grok-4.7": {
						id: "grok-4.7",
						name: "Grok 4.7",
						cost: { input: 1, output: 1 },
						limit: { context: 2_000_000, output: 1 },
						release_date: "2026-09-01",
						tool_call: true,
					},
					"grok-legacy": {
						id: "grok-legacy",
						name: "Grok Legacy",
						cost: { input: 0.5, output: 0.5 },
					},
				},
			},
		}) as typeof global.fetch;

		await estimateCostUSD("grok-4.7", { inputTokens: 1 });
		const summaries = getCatalogModelSummaries("xai");

		expect(summaries.find((entry) => entry.id === "grok-4.7")).toMatchObject({
			id: "grok-4.7",
			contextWindow: 2_000_000,
			releaseDate: "2026-09-01",
			toolCall: true,
		});
		const legacy = summaries.find((entry) => entry.id === "grok-legacy");
		expect(legacy?.contextWindow).toBeUndefined();
		expect(legacy?.releaseDate).toBeUndefined();
		expect(legacy?.toolCall).toBeUndefined();
	});

	it("getCatalogModelSummaries retains family and status", async () => {
		global.fetch = mockModelsDevFetch({
			anthropic: {
				models: {
					"claude-opus-5-5": {
						id: "claude-opus-5-5",
						name: "Claude Opus 5.5",
						cost: { input: 1, output: 1 },
						family: "claude-opus",
						release_date: "2026-09-21",
					},
					"claude-opus-5-6": {
						id: "claude-opus-5-6",
						name: "Claude Opus 5.6",
						cost: { input: 1, output: 1 },
						family: "claude-opus",
						status: "beta",
					},
				},
			},
		}) as typeof global.fetch;

		await estimateCostUSD("claude-opus-5-5", { inputTokens: 1 });
		const summaries = getCatalogModelSummaries("anthropic");

		expect(summaries.find((e) => e.id === "claude-opus-5-5")).toMatchObject({
			family: "claude-opus",
			releaseDate: "2026-09-21",
			status: undefined,
		});
		expect(summaries.find((e) => e.id === "claude-opus-5-6")).toMatchObject({
			family: "claude-opus",
			status: "beta",
		});
	});

	it("reads the models.dev disk cache from the router config directory when no override is set", async () => {
		const savedOverride = process.env.HOV_ROUTER_MODELS_CACHE_DIR;
		const savedXdg = process.env.XDG_CONFIG_HOME;
		const configHome = await mkdtemp(join(tmpdir(), "hov-router-pricing-"));
		delete process.env.HOV_ROUTER_MODELS_CACHE_DIR;
		process.env.XDG_CONFIG_HOME = configHome;
		try {
			await mkdir(join(configHome, "hov-router"), { recursive: true });
			await writeFile(
				join(configHome, "hov-router", "models.dev.json"),
				JSON.stringify({
					xai: { models: { "grok-cfg": { id: "grok-cfg", name: "Grok Cfg" } } },
				}),
			);
			resetNanoGPTPricingCacheForTest();
			const snapshot = getPricingCatalogSnapshotSync();
			expect(snapshot.source).toBe("disk");
			expect(snapshot.data.xai?.models?.["grok-cfg"]).toBeTruthy();
		} finally {
			if (savedOverride === undefined)
				delete process.env.HOV_ROUTER_MODELS_CACHE_DIR;
			else process.env.HOV_ROUTER_MODELS_CACHE_DIR = savedOverride;
			if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
			else process.env.XDG_CONFIG_HOME = savedXdg;
			await rm(configHome, { recursive: true, force: true });
			resetNanoGPTPricingCacheForTest();
		}
	});

	it("getCatalogModelSummaries returns [] for an unknown or absent provider section", async () => {
		await withDiskCache(null, async () => {
			resetNanoGPTPricingCacheForTest();
			expect(getCatalogModelSummaries("nonexistent-provider")).toEqual([]);
		});
	});

	it("onPricingCatalogLoaded fires once per actual load, never on a warm-cache return", async () => {
		global.fetch = mockModelsDevFetch({
			xai: {
				models: {
					"grok-4.7": {
						id: "grok-4.7",
						name: "Grok 4.7",
						cost: { input: 1, output: 1 },
					},
				},
			},
		}) as typeof global.fetch;

		const loads: unknown[] = [];
		const unsubscribe = onPricingCatalogLoaded((data) => loads.push(data));
		try {
			await estimateCostUSD("grok-4.7", { inputTokens: 1 });
			expect(loads.length).toBe(1);

			// Second call within the cache window must serve memory, not reload.
			await estimateCostUSD("grok-4.7", { inputTokens: 1 });
			expect(loads.length).toBe(1);
		} finally {
			unsubscribe();
		}
	});

	it("tells listeners which source answered and keeps that load readable", async () => {
		global.fetch = mockModelsDevFetch({
			xai: {
				models: {
					"grok-4.7": {
						id: "grok-4.7",
						name: "Grok 4.7",
						cost: { input: 1, output: 1 },
					},
				},
			},
		}) as typeof global.fetch;

		const sources: string[] = [];
		const unsubscribe = onPricingCatalogLoaded((_data, source) =>
			sources.push(source),
		);
		try {
			expect(getLoadedPricingCatalog()).toBeNull();
			await warmPricingCatalog();
			expect(sources).toEqual(["remote"]);
			const loaded = getLoadedPricingCatalog();
			expect(loaded?.source).toBe("remote");
			expect(loaded?.data.xai?.models?.["grok-4.7"]).toBeDefined();
		} finally {
			unsubscribe();
		}
	});

	it("labels disk-cache and bundled fallback loads", async () => {
		global.fetch = vi.fn(() =>
			Promise.reject(new Error("offline")),
		) as unknown as typeof global.fetch;
		const sources: string[] = [];
		const unsubscribe = onPricingCatalogLoaded((_data, source) =>
			sources.push(source),
		);
		try {
			await withDiskCache({ xai: { models: {} } }, () => warmPricingCatalog());
			resetNanoGPTPricingCacheForTest();
			await withDiskCache(null, () => warmPricingCatalog());
			expect(sources).toEqual(["disk", "bundled"]);
			expect(getLoadedPricingCatalog()?.source).toBe("bundled");
		} finally {
			unsubscribe();
		}
	});
});

describe("long-context tier pricing", () => {
	const TIERED_MODEL_ID = "grok-tier-test";
	const tieredCatalogue = (overrides: Record<string, unknown> = {}) => ({
		xai: {
			models: {
				[TIERED_MODEL_ID]: {
					id: TIERED_MODEL_ID,
					name: "Grok Tier Test",
					cost: {
						input: 3,
						output: 15,
						cache_read: 0.3,
						cache_write: 3.75,
						tiers: [
							{
								tier: { type: "context", size: 200_000 },
								input: 6,
								output: 30,
								cache_read: 0.6,
								cache_write: 7.5,
							},
						],
						...overrides,
					},
				},
			},
		},
	});

	let originalFetch: typeof global.fetch;

	beforeEach(() => {
		originalFetch = global.fetch;
		resetNanoGPTPricingCacheForTest();
		vi.clearAllMocks();
	});

	afterEach(() => {
		global.fetch = originalFetch;
		resetNanoGPTPricingCacheForTest();
		vi.restoreAllMocks();
	});

	it("prices the whole request at the tier rate once total prompt tokens exceed the threshold", async () => {
		global.fetch = mockModelsDevFetch(tieredCatalogue()) as typeof global.fetch;

		const cost = await estimateCostUSD(TIERED_MODEL_ID, {
			inputTokens: 250_000,
			outputTokens: 1_000,
		});

		const expected = 250_000 * (6 / 1_000_000) + 1_000 * (30 / 1_000_000);
		expect(cost).toBeCloseTo(expected, 10);
	});

	it("keeps flat-rate pricing, byte-for-byte, at or below the tier threshold", async () => {
		global.fetch = mockModelsDevFetch(tieredCatalogue()) as typeof global.fetch;

		const atThreshold = await estimateCostUSD(TIERED_MODEL_ID, {
			inputTokens: 200_000,
		});
		expect(atThreshold).toBeCloseTo(200_000 * (3 / 1_000_000), 10);

		const belowThreshold = await estimateCostUSD(TIERED_MODEL_ID, {
			inputTokens: 50_000,
		});
		expect(belowThreshold).toBeCloseTo(50_000 * (3 / 1_000_000), 10);
	});

	it("counts cache_read and cache_creation tokens toward the tier threshold, not just input", async () => {
		global.fetch = mockModelsDevFetch(tieredCatalogue()) as typeof global.fetch;

		const cost = await estimateCostUSD(TIERED_MODEL_ID, {
			inputTokens: 50_000,
			cacheReadInputTokens: 100_000,
			cacheCreationInputTokens: 60_000, // 50k+100k+60k = 210k > 200k threshold
			outputTokens: 100,
		});

		const expected =
			50_000 * (6 / 1_000_000) +
			100_000 * (0.6 / 1_000_000) +
			60_000 * (7.5 / 1_000_000) +
			100 * (30 / 1_000_000);
		expect(cost).toBeCloseTo(expected, 10);
	});

	it("treats a legacy context_over_200k cost block as an implicit 200k tier", async () => {
		global.fetch = mockModelsDevFetch({
			xai: {
				models: {
					"grok-legacy-tier": {
						id: "grok-legacy-tier",
						name: "Grok Legacy Tier",
						cost: {
							input: 3,
							output: 15,
							context_over_200k: { input: 6, output: 30 },
						},
					},
				},
			},
		}) as typeof global.fetch;

		const cost = await estimateCostUSD("grok-legacy-tier", {
			inputTokens: 250_000,
		});
		expect(cost).toBeCloseTo(250_000 * (6 / 1_000_000), 10);
	});

	it("prefers explicit tiers over a legacy context_over_200k block when both are present", async () => {
		global.fetch = mockModelsDevFetch({
			xai: {
				models: {
					"grok-both-shapes": {
						id: "grok-both-shapes",
						name: "Grok Both Shapes",
						cost: {
							input: 3,
							output: 15,
							// Deliberately implausible rates: proves this block is ignored
							// in favor of `tiers` when both are present.
							context_over_200k: { input: 999, output: 999 },
							tiers: [
								{
									tier: { type: "context", size: 200_000 },
									input: 6,
									output: 30,
								},
							],
						},
					},
				},
			},
		}) as typeof global.fetch;

		const cost = await estimateCostUSD("grok-both-shapes", {
			inputTokens: 250_000,
		});
		expect(cost).toBeCloseTo(250_000 * (6 / 1_000_000), 10);
	});

	it("falls back to the model's flat rate for a cost kind the tier does not define", async () => {
		global.fetch = mockModelsDevFetch({
			xai: {
				models: {
					"grok-partial-tier": {
						id: "grok-partial-tier",
						name: "Grok Partial Tier",
						cost: {
							input: 3,
							output: 15,
							cache_write: 3.75,
							tiers: [
								{
									tier: { type: "context", size: 200_000 },
									input: 6,
									output: 30,
									// No cache_write override at this tier.
								},
							],
						},
					},
				},
			},
		}) as typeof global.fetch;

		const cost = await estimateCostUSD("grok-partial-tier", {
			inputTokens: 250_000,
			cacheCreationInputTokens: 10_000,
		});
		const expected = 250_000 * (6 / 1_000_000) + 10_000 * (3.75 / 1_000_000);
		expect(cost).toBeCloseTo(expected, 10);
	});

	it("backs off after a failed NanoGPT fetch instead of retrying on every pricing estimate", async () => {
		let nanogptAttempts = 0;
		global.fetch = vi.fn((input: string | URL | Request) => {
			if (String(input) === "https://models.dev/api.json") {
				return Promise.resolve({
					ok: true,
					json: async () => tieredCatalogue(),
				} as Response);
			}
			nanogptAttempts++;
			return Promise.reject(new Error("nanogpt down"));
		}) as typeof global.fetch;

		const tokens = {
			inputTokens: 10_000,
			outputTokens: 1_000,
			cacheReadInputTokens: 5_000,
			cacheCreationInputTokens: 2_000,
		};
		const c1 = await estimateCostUSD(TIERED_MODEL_ID, tokens);
		const c2 = await estimateCostUSD(TIERED_MODEL_ID, tokens);
		const c3 = await estimateCostUSD(TIERED_MODEL_ID, tokens);

		expect(c1).toBeCloseTo(c2, 12);
		expect(c2).toBeCloseTo(c3, 12);
		expect(nanogptAttempts).toBe(1);
	});
});

describe("getPricing with a stale disk cache", () => {
	it("does not override a bundled rate with it", async () => {
		const offline = process.env.CF_PRICING_OFFLINE;
		process.env.CF_PRICING_OFFLINE = "1";
		resetNanoGPTPricingCacheForTest();
		try {
			await withDiskCache(
				{
					anthropic: {
						models: {
							"claude-sonnet-5-5": {
								id: "claude-sonnet-5-5",
								name: "claude-sonnet-5-5",
								cost: { input: 2, output: 10, cache_read: 0.3 },
							},
						},
					},
				},
				async () => {
					const old = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
					await utimes(DISK_CACHE_PATH, old, old);
					expect(
						await estimateCostUSD("claude-sonnet-5-5", {
							cacheReadInputTokens: 1_000_000,
						}),
					).toBeCloseTo(0.1, 9);
				},
			);
		} finally {
			if (offline === undefined) delete process.env.CF_PRICING_OFFLINE;
			else process.env.CF_PRICING_OFFLINE = offline;
			resetNanoGPTPricingCacheForTest();
		}
	});

	it("keeps it when models.dev cannot be fetched", async () => {
		const offline = process.env.CF_PRICING_OFFLINE;
		process.env.CF_PRICING_OFFLINE = "1";
		resetNanoGPTPricingCacheForTest();
		try {
			await withDiskCache(
				{
					anthropic: {
						models: {
							"claude-opus-9-9": {
								id: "claude-opus-9-9",
								name: "claude-opus-9-9",
								cost: { input: 4, output: 20 },
							},
						},
					},
				},
				async () => {
					const old = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
					await utimes(DISK_CACHE_PATH, old, old);
					expect(
						await estimateCostUSD("claude-opus-9-9", {
							inputTokens: 1_000_000,
						}),
					).toBeCloseTo(4, 9);
					expect(getLoadedPricingCatalog()?.source).toBe("disk");
				},
			);
		} finally {
			if (offline === undefined) delete process.env.CF_PRICING_OFFLINE;
			else process.env.CF_PRICING_OFFLINE = offline;
			resetNanoGPTPricingCacheForTest();
		}
	});
});
