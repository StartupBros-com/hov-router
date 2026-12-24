/*
 * Copyright (c) 2026 Gili Tzabari. All rights reserved.
 *
 * Licensed under the CAT Commercial License.
 * See LICENSE.md in the project root for license terms.
 */
import { describe, expect, it } from "bun:test";
import {
	getSupportedReasoningEfforts,
	isGpt56SolModel,
	resolveReasoningEffort,
} from "./reasoning";

describe("reasoning effort support", () => {
	it("exposes supported Claude and Codex effort matrices", () => {
		expect(getSupportedReasoningEfforts("claude-sonnet-4-6")).toEqual([
			"low",
			"medium",
			"high",
			"xhigh",
			"max",
		]);
		expect(getSupportedReasoningEfforts("claude-haiku-4-5")).toEqual([
			"low",
			"medium",
		]);
		expect(getSupportedReasoningEfforts("gpt-5.3-codex")).toEqual([
			"minimal",
			"low",
			"medium",
			"high",
			"xhigh",
		]);
		expect(getSupportedReasoningEfforts("gpt-5.4-mini")).toEqual([
			"low",
			"medium",
		]);
	});

	it("supports max only at the GPT-5.6 model boundary", () => {
		for (const model of ["gpt-5.6", "gpt-5.6-sol", "openai/gpt-5.6-preview"]) {
			expect(getSupportedReasoningEfforts(model)).toContain("max");
		}

		for (const model of ["gpt-5.60", "gpt-5.6preview", "gpt-5.5"]) {
			expect(getSupportedReasoningEfforts(model)).not.toContain("max");
		}
	});

	it("detects provider-prefixed GPT-5.6 Sol names without matching lookalikes", () => {
		for (const model of [
			"gpt-5.6-sol",
			"  openai/gpt-5.6-sol  ",
			"azure/openai/gpt-5.6-sol-preview",
		]) {
			expect(isGpt56SolModel(model)).toBe(true);
		}

		for (const model of [
			"gpt-5.6-terra",
			"gpt-5.6-solar",
			"openai/gpt-5.6-solstice",
			"gpt-5.60-sol",
		]) {
			expect(isGpt56SolModel(model)).toBe(false);
		}
	});

	it("downgrades unsupported effort to nearest lower supported level", () => {
		const resolved = resolveReasoningEffort("xhigh", {
			sourceModel: "claude-sonnet-4-6",
			targetModel: "gpt-5.4-mini",
		});
		expect(resolved.effort).toBe("medium");
		expect(resolved.downgrades).toEqual([
			{
				model: "gpt-5.4-mini",
				from: "xhigh",
				to: "medium",
			},
		]);
	});

	it("honors only advertised reasoning effort for an exact target without inventing ultra", () => {
		const models = {
			targetModel: "gpt-6-codex",
			supportedTargetEfforts: ["low", "medium", "high"] as const,
		};
		expect(resolveReasoningEffort("xhigh", models).effort).toBe("high");
		expect(resolveReasoningEffort("ultra", models)).toEqual({
			effort: "high",
			downgrades: [{ model: "gpt-6-codex", from: "ultra", to: "high" }],
		});
		expect(resolveReasoningEffort("medium", models).effort).toBe("medium");
	});

	it("sends ultra to a model whose catalog advertises it, even one no static table names", () => {
		for (const targetModel of ["gpt-6-astra", "gpt-7-nova"]) {
			expect(
				resolveReasoningEffort("ultra", {
					targetModel,
					supportedTargetEfforts: ["low", "medium", "high", "xhigh", "ultra"],
				}),
			).toEqual({ effort: "ultra", downgrades: [] });
		}
	});

	it("ranks ultra above max, so a model without ultra gets its top level", () => {
		expect(
			resolveReasoningEffort("ultra", { targetModel: "claude-opus-4-6" }),
		).toEqual({
			effort: "max",
			downgrades: [{ model: "claude-opus-4-6", from: "ultra", to: "max" }],
		});
		expect(
			resolveReasoningEffort("max", {
				targetModel: "gpt-6-astra",
				supportedTargetEfforts: ["low", "high", "ultra"],
			}).effort,
		).toBe("high");
	});

	it("still rejects an effort outside the vocabulary, naming every accepted value", () => {
		expect(() =>
			resolveReasoningEffort("hyper", { targetModel: "gpt-6-astra" }),
		).toThrow(
			"reasoning.effort must be one of: minimal, low, medium, high, xhigh, max, ultra",
		);
	});

	it("passes through effort unchanged when target model is unknown", () => {
		const resolved = resolveReasoningEffort("xhigh", {
			sourceModel: "claude-sonnet-4-6",
			targetModel: "unknown-model-xyz",
		});
		expect(resolved.effort).toBe("xhigh");
		expect(resolved.downgrades).toEqual([]);
	});

	it("passes through effort unchanged when source model is unknown", () => {
		const resolved = resolveReasoningEffort("xhigh", {
			sourceModel: "claude-future-model-99",
			targetModel: "gpt-5.3-codex",
		});
		expect(resolved.effort).toBe("xhigh");
		expect(resolved.downgrades).toEqual([]);
	});
});
