import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	latestModelForFamily,
	registerLatestModelResolver,
} from "@hov-router/core";
import type { Account } from "@hov-router/types";
import { registerAnthropicLatestModelResolver } from "../anthropic-latest-model";
import {
	ingestModelsListing,
	resetModelCatalogForTest,
} from "../model-catalog";
import {
	ModelRouteProfileController,
	type ModelRouteProfileStore,
	type StoredModelRouteProfiles,
} from "../model-route-profile-controller";
import {
	activeModelRouteProfiles,
	setActiveModelRouteProfiles,
} from "../model-route-profiles-source";

const ACCOUNT = "aaaaaaaa-0000-4000-8000-000000000001";
const RAW = JSON.stringify([
	{
		id: "cvp-sonnet",
		displayName: "CVP Sonnet",
		accountId: ACCOUNT,
		logicalModel: "sonnet",
	},
	{
		id: "pinned-sonnet",
		displayName: "Pinned Sonnet",
		accountId: ACCOUNT,
		logicalModel: "claude-sonnet-5-5",
	},
]);

class OneRowStore implements ModelRouteProfileStore {
	row: StoredModelRouteProfiles = {
		raw: RAW,
		revision: 1,
		updatedAt: 1,
		source: "api",
	};
	async getModelRouteProfileConfig() {
		return { ...this.row };
	}
	async getModelRouteProfileRevision() {
		return this.row.revision;
	}
	async saveModelRouteProfileConfig(): Promise<number | null> {
		return null;
	}
}

async function anthropicListing(...ids: Array<[string, string]>) {
	const account = {
		provider: "claude-console-api",
		custom_endpoint: null,
	} as unknown as Account;
	await ingestModelsListing(
		JSON.stringify({
			data: ids.map(([id, createdAt]) => ({
				id,
				display_name: id,
				created_at: createdAt,
				line: "sonnet",
				lifecycle: "active",
			})),
			has_more: false,
		}),
		account,
	);
}

const laneModel = (
	controller: ModelRouteProfileController,
	id = "cvp-sonnet",
) => controller.getProfiles().find((p) => p.id === id)?.logicalModel;

const OLD = ["claude-sonnet-5-5", "2026-09-28T00:00:00Z"] as [string, string];
const NEW = ["claude-sonnet-5-6", "2026-12-15T00:00:00Z"] as [string, string];

describe("a lane written as a bare family name", () => {
	const savedCacheDir = process.env.HOV_ROUTER_MODELS_CACHE_DIR;
	let dir: string;
	let unregister: () => void;
	let controller: ModelRouteProfileController | undefined;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "hov-router-lane-release-"));
		process.env.HOV_ROUTER_MODELS_CACHE_DIR = dir;
		delete process.env.HOV_ROUTER_MODELS_OFFLINE;
		resetModelCatalogForTest();
		unregister = registerAnthropicLatestModelResolver();
	});

	afterEach(() => {
		controller?.stopRevisionWatch();
		controller = undefined;
		setActiveModelRouteProfiles(null);
		unregister();
		registerLatestModelResolver(null);
		if (savedCacheDir === undefined)
			delete process.env.HOV_ROUTER_MODELS_CACHE_DIR;
		else process.env.HOV_ROUTER_MODELS_CACHE_DIR = savedCacheDir;
		resetModelCatalogForTest();
		rmSync(dir, { recursive: true, force: true });
	});

	it("moves to a newer release without a restart or a lane edit", async () => {
		await anthropicListing(OLD);
		const store = new OneRowStore();
		controller = await ModelRouteProfileController.start({ store, env: {} });
		expect(laneModel(controller)).toBe("claude-sonnet-5-5");

		await anthropicListing(OLD, NEW);
		expect(latestModelForFamily("sonnet")).toBe("claude-sonnet-5-6");

		// What the revision watch does on each tick.
		expect(await controller.reconcile()).toBe(true);
		expect(laneModel(controller)).toBe("claude-sonnet-5-6");
		expect(
			activeModelRouteProfiles().find((p) => p.id === "cvp-sonnet")
				?.logicalModel,
		).toBe("claude-sonnet-5-6");
		expect(controller.getRevision()).toBe(1);
		expect(controller.getDefinitions()).toEqual(JSON.parse(RAW));
	});

	it("keeps a lane written as a concrete id", async () => {
		await anthropicListing(OLD);
		controller = await ModelRouteProfileController.start({
			store: new OneRowStore(),
			env: {},
		});
		await anthropicListing(OLD, NEW);
		await controller.reconcile();
		expect(laneModel(controller, "pinned-sonnet")).toBe("claude-sonnet-5-5");
	});

	it("leaves the lanes in force alone when no family moved", async () => {
		await anthropicListing(OLD);
		controller = await ModelRouteProfileController.start({
			store: new OneRowStore(),
			env: {},
		});
		const before = controller.getProfiles();
		expect(await controller.reconcile()).toBe(false);
		expect(await controller.reconcile()).toBe(false);
		expect(controller.getProfiles()).toBe(before);
	});

	it("moves after a restart", async () => {
		await anthropicListing(OLD, NEW);
		controller = await ModelRouteProfileController.start({
			store: new OneRowStore(),
			env: {},
		});
		expect(laneModel(controller)).toBe("claude-sonnet-5-6");
	});
});
