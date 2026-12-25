import { describe, expect, test } from "bun:test";
import {
	codexAccountWindowsHaveRoom,
	normalizeCodexCacheWriteUsage,
	normalizeCodexResponseInputUsage,
} from "./usage";

describe("normalizeCodexCacheWriteUsage", () => {
	test("distinguishes an explicit zero write count from an unavailable measurement", () => {
		expect(normalizeCodexCacheWriteUsage({ cache_write_tokens: 0 })).toEqual({
			tokens: 0,
			measurementAvailable: true,
		});
		expect(normalizeCodexCacheWriteUsage({})).toEqual({
			tokens: 0,
			measurementAvailable: false,
		});
		expect(normalizeCodexCacheWriteUsage(null)).toEqual({
			tokens: 0,
			measurementAvailable: false,
		});
	});

	test("marks valid legacy cache-write values as measured", () => {
		expect(
			normalizeCodexCacheWriteUsage({
				cache_write_tokens: Number.NaN,
				cache_creation_input_tokens: 17,
			}),
		).toEqual({ tokens: 17, measurementAvailable: true });
	});
});

describe("normalizeCodexResponseInputUsage", () => {
	test("partitions an inclusive total across uncached, read, and written tokens", () => {
		const usage = normalizeCodexResponseInputUsage(42, {
			cached_tokens: 5,
			cache_write_tokens: 11,
			cache_creation_input_tokens: 99,
		});

		expect(usage).toEqual({
			totalInputTokens: 42,
			inputTokens: 26,
			cacheReadInputTokens: 5,
			cacheCreationInputTokens: 11,
			cacheCreationMeasurementAvailable: true,
		});
		expect(
			usage.inputTokens +
				usage.cacheReadInputTokens +
				usage.cacheCreationInputTokens,
		).toBe(usage.totalInputTokens);
	});

	test.each([
		[
			"oversized reads consume the total before writes",
			42,
			{ cached_tokens: 50, cache_write_tokens: 11 },
			{ input: 0, read: 42, write: 0 },
		],
		[
			"oversized writes clamp to the post-read remainder",
			42,
			{ cached_tokens: 5, cache_write_tokens: 99 },
			{ input: 0, read: 5, write: 37 },
		],
		[
			"invalid current values fall back to a valid legacy write count",
			42,
			{
				cached_tokens: Number.NaN,
				cache_write_tokens: Number.NaN,
				cache_creation_input_tokens: 17,
			},
			{ input: 25, read: 0, write: 17 },
		],
		[
			"invalid totals safely collapse every additive component",
			Number.POSITIVE_INFINITY,
			{ cached_tokens: 5, cache_write_tokens: 11 },
			{ input: 0, read: 0, write: 0 },
		],
	] as const)("%s", (_name, total, details, expected) => {
		const usage = normalizeCodexResponseInputUsage(total, details);
		expect(usage.inputTokens).toBe(expected.input);
		expect(usage.cacheReadInputTokens).toBe(expected.read);
		expect(usage.cacheCreationInputTokens).toBe(expected.write);
		expect(
			usage.inputTokens +
				usage.cacheReadInputTokens +
				usage.cacheCreationInputTokens,
		).toBe(usage.totalInputTokens);
	});

	test("preserves unavailable cache-write telemetry separately from the numeric compatibility field", () => {
		const usage = normalizeCodexResponseInputUsage(42, {
			cached_tokens: 5,
		});

		expect(usage.cacheCreationInputTokens).toBe(0);
		expect(usage.cacheCreationMeasurementAvailable).toBe(false);
	});
});

describe("codexAccountWindowsHaveRoom", () => {
	const room = (primary?: string, secondary?: string) =>
		codexAccountWindowsHaveRoom(
			new Headers({
				...(primary !== undefined && {
					"x-codex-primary-used-percent": primary,
					"x-codex-primary-window-minutes": "10080",
				}),
				...(secondary !== undefined && {
					"x-codex-secondary-used-percent": secondary,
					"x-codex-secondary-window-minutes": "300",
				}),
			}),
		);

	test("judges the windows a plan has, which can be one", () => {
		expect(room("12")).toBe(true);
		expect(room("100")).toBe(false);
		expect(room("12", "20")).toBe(true);
		expect(room("12", "100")).toBe(false);
	});

	test("sees no room when no window or no percentage is reported", () => {
		expect(room()).toBe(false);
		expect(
			codexAccountWindowsHaveRoom(
				new Headers({ "x-codex-primary-window-minutes": "10080" }),
			),
		).toBe(false);
	});
});
