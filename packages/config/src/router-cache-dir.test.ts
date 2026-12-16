import { afterEach, expect, it } from "bun:test";
import { getRouterCacheDir } from "@hov-router/core";
import { getPlatformConfigDir } from "./paths-common";

const savedOverride = process.env.HOV_ROUTER_MODELS_CACHE_DIR;
afterEach(() => {
	if (savedOverride === undefined)
		delete process.env.HOV_ROUTER_MODELS_CACHE_DIR;
	else process.env.HOV_ROUTER_MODELS_CACHE_DIR = savedOverride;
});

it("the catalog cache directory defaults to the router's config directory", () => {
	delete process.env.HOV_ROUTER_MODELS_CACHE_DIR;
	expect(getRouterCacheDir()).toBe(getPlatformConfigDir());
});
