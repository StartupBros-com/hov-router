import { afterEach, describe, expect, it } from "bun:test";
import { join } from "node:path";
import { getRouterCacheDir } from "./cache-dir";
import {
	latestModelForFamily,
	registerLatestModelResolver,
} from "./latest-model";
import {
	resolveFamilyAliasModel,
	resolveRouteProfileModelAlias,
} from "./model-mappings";
import { LATEST_MODEL_BY_FAMILY } from "./models";

afterEach(() => registerLatestModelResolver(null));

describe("latestModelForFamily", () => {
	it("is the compiled constant when no resolver is registered", () => {
		for (const family of ["fable", "opus", "sonnet", "haiku"] as const) {
			expect(latestModelForFamily(family)).toBe(LATEST_MODEL_BY_FAMILY[family]);
		}
	});

	it("returns the resolver's answer", () => {
		registerLatestModelResolver((family) =>
			family === "opus" ? "claude-opus-9-9" : null,
		);
		expect(latestModelForFamily("opus")).toBe("claude-opus-9-9");
		expect(latestModelForFamily("sonnet")).toBe(LATEST_MODEL_BY_FAMILY.sonnet);
	});

	it("falls back to the constant when the resolver throws or answers with another family", () => {
		registerLatestModelResolver(() => {
			throw new Error("boom");
		});
		expect(latestModelForFamily("opus")).toBe(LATEST_MODEL_BY_FAMILY.opus);
		registerLatestModelResolver(() => "claude-sonnet-9-9");
		expect(latestModelForFamily("opus")).toBe(LATEST_MODEL_BY_FAMILY.opus);
	});
});

describe("latestModelForFamily guard", () => {
	it("falls back to the constant when the resolver answers with a malformed id", () => {
		for (const bad of [
			"claude-opus-latest",
			"claude-opus-",
			"claude-opus-5-5 ",
			"claude-opus-preview-xyz",
		]) {
			registerLatestModelResolver(() => bad);
			expect(latestModelForFamily("opus")).toBe(LATEST_MODEL_BY_FAMILY.opus);
		}
	});

	it("accepts dated and multi-part concrete ids", () => {
		registerLatestModelResolver(() => "claude-opus-5-5-20260921");
		expect(latestModelForFamily("opus")).toBe("claude-opus-5-5-20260921");
	});
});

describe("readers follow the resolver", () => {
	it("resolveFamilyAliasModel resolves a bare alias to the resolver's model", () => {
		registerLatestModelResolver(() => "claude-opus-9-9");
		expect(resolveFamilyAliasModel("opus", "opus")).toBe("claude-opus-9-9");
	});

	it("resolveFamilyAliasModel still passes a same-family concrete request through", () => {
		registerLatestModelResolver(() => "claude-opus-9-9");
		expect(resolveFamilyAliasModel("opus", "opus", "claude-opus-4-8")).toBe(
			"claude-opus-4-8",
		);
	});

	it("route-profile aliases resolve through the resolver, route-only families keep their constant", () => {
		registerLatestModelResolver(() => "claude-opus-9-9");
		expect(resolveRouteProfileModelAlias(" Opus ")).toBe("claude-opus-9-9");
		expect(resolveRouteProfileModelAlias("mythos")).toBe("claude-mythos-5-2");
		expect(resolveRouteProfileModelAlias("claude-opus-4-8")).toBe(
			"claude-opus-4-8",
		);
	});
});

describe("getRouterCacheDir", () => {
	const saved = process.env.HOV_ROUTER_MODELS_CACHE_DIR;
	const savedXdg = process.env.XDG_CONFIG_HOME;
	afterEach(() => {
		if (saved === undefined) delete process.env.HOV_ROUTER_MODELS_CACHE_DIR;
		else process.env.HOV_ROUTER_MODELS_CACHE_DIR = saved;
		if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
		else process.env.XDG_CONFIG_HOME = savedXdg;
	});

	it("honours the override variable", () => {
		process.env.HOV_ROUTER_MODELS_CACHE_DIR = "/custom/models";
		expect(getRouterCacheDir()).toBe("/custom/models");
	});

	it("is the router config directory, not the temp directory, by default", () => {
		delete process.env.HOV_ROUTER_MODELS_CACHE_DIR;
		process.env.XDG_CONFIG_HOME = "/xdg";
		if (process.platform !== "win32") {
			expect(getRouterCacheDir()).toBe(join("/xdg", "hov-router"));
		}
	});
});
