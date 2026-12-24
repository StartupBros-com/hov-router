import { describe, expect, it } from "bun:test";
import { restoreModelRouteBindings } from "../model-route-binding-restore";
import {
	apiKeyRouteCallerIdentity,
	ModelRouteSessionRegistry,
	parseModelRouteProfiles,
} from "../model-route-profiles";

function profile() {
	const [configured] = parseModelRouteProfiles(
		JSON.stringify([
			{
				id: "codex-pool-astra",
				displayName: "Codex pool",
				accountId: "codex-account",
				logicalModel: "claude-opus-5",
			},
		]),
	);
	if (!configured) throw new Error("Expected the route profile to parse");
	return configured;
}

function childResolution(registry: ModelRouteSessionRegistry, model: string) {
	return registry.resolve(
		{
			callerIdentity: apiKeyRouteCallerIdentity("key-1"),
			requestModel: model,
			sessionId: "session",
			isSubagent: true,
		},
		null,
		{ touchInheritedBinding: false },
	);
}

const NOW = 50_000_000;

function bound(sessionId = "session", lastStartedAt = NOW - 60_000) {
	return {
		apiKeyId: "key-1",
		sessionId,
		routeProfileId: "codex-pool-astra",
		lastStartedAt,
	};
}

describe("restoreModelRouteBindings", () => {
	it("derives caller identity exactly as the proxy keys live API-key requests", () => {
		expect(apiKeyRouteCallerIdentity(" key-1 ")).toBe("api-key-id:key-1");
		expect(apiKeyRouteCallerIdentity("  ")).toBeNull();
		expect(apiKeyRouteCallerIdentity(null)).toBeNull();
	});

	it("restores bindings read from history and opens the gate", async () => {
		const configured = profile();
		const registry = new ModelRouteSessionRegistry([configured], {
			now: () => NOW,
		});
		const reads: Array<[number, number]> = [];
		const outcome = await restoreModelRouteBindings({
			registry,
			reader: {
				listRouteBindingSessions: async (fromMs, untilMs) => {
					reads.push([fromMs, untilMs]);
					// A session is read again in every slice it was active in.
					return reads.length <= 2 ? [bound()] : [];
				},
			},
			now: () => NOW,
		});

		expect(reads).toHaveLength(60);
		expect(reads[0]).toEqual([NOW - 5 * 60 * 1000, Number.MAX_SAFE_INTEGER]);
		expect(reads.at(-1)?.[0]).toBe(NOW - 5 * 60 * 60 * 1000);
		expect(outcome).toMatchObject({
			state: "restored",
			sessionsRead: 1,
			bindingsRestored: 1,
			abandonReason: null,
		});
		expect(registry.bindingRestoreGate()).toBeNull();
		expect(childResolution(registry, configured.publicModelId)).toMatchObject({
			kind: "route",
			source: "inherited",
			profile: configured,
		});
	});

	it("lets the request that started last decide, across slices and native switches", async () => {
		const configured = profile();
		const registry = new ModelRouteSessionRegistry([configured], {
			now: () => NOW,
		});
		const minute = 60_000;
		const slices = [
			[
				// Saved last, but it started before the session's native switch.
				bound("went-native", NOW - 20 * minute),
				{ ...bound("left-profile", NOW - minute), routeProfileId: null },
			],
			[
				{ ...bound("went-native", NOW - 7 * minute), routeProfileId: null },
				bound("left-profile", NOW - 8 * minute),
				bound("session", NOW - 8 * minute),
			],
		];
		const outcome = await restoreModelRouteBindings({
			registry,
			reader: { listRouteBindingSessions: async () => slices.shift() ?? [] },
			now: () => NOW,
		});
		expect(outcome).toMatchObject({ sessionsRead: 3, bindingsRestored: 1 });
		expect(childResolution(registry, configured.publicModelId)).toMatchObject({
			kind: "route",
			profile: configured,
		});
	});

	it("abandons on a failed read, installs nothing, and opens the gate", async () => {
		const configured = profile();
		const registry = new ModelRouteSessionRegistry([configured], {
			now: () => NOW,
		});
		const outcome = await restoreModelRouteBindings({
			registry,
			reader: {
				listRouteBindingSessions: async () => {
					throw new Error("reader unavailable");
				},
			},
			now: () => NOW,
		});
		expect(outcome).toMatchObject({
			state: "abandoned",
			bindingsRestored: 0,
			abandonReason: "read_failed",
		});
		expect(registry.bindingRestoreGate()).toBeNull();
		expect(childResolution(registry, configured.publicModelId)).toEqual({
			kind: "unavailable",
			reason: "unbound_child_profile",
		});
	});

	it("opens the gate at the budget and still installs a read that lands later", async () => {
		const configured = profile();
		const registry = new ModelRouteSessionRegistry([configured], {
			now: () => NOW,
		});
		let deliver: (rows: ReturnType<typeof bound>[]) => void = () => {};
		const reads = [
			new Promise<ReturnType<typeof bound>[]>((resolve) => {
				deliver = resolve;
			}),
		];
		const restoring = restoreModelRouteBindings({
			registry,
			reader: {
				listRouteBindingSessions: async () => (await reads.shift()) ?? [],
			},
			now: () => NOW,
			budgetMs: 5,
		});
		await registry.bindingRestoreGate();
		expect(registry.bindingRestoreGate()).toBeNull();
		expect(registry.beginBindingRestore()).toBeNull();
		expect(registry.size).toBe(0);

		deliver([bound()]);
		expect(await restoring).toMatchObject({
			state: "restored",
			bindingsRestored: 1,
		});
		expect(childResolution(registry, configured.publicModelId)).toMatchObject({
			kind: "route",
			profile: configured,
		});
	});

	it("does not read history when no route profiles are configured", async () => {
		let read = false;
		const outcome = await restoreModelRouteBindings({
			registry: new ModelRouteSessionRegistry([]),
			reader: {
				listRouteBindingSessions: async () => {
					read = true;
					return [];
				},
			},
		});
		expect(outcome).toBeNull();
		expect(read).toBe(false);
	});
});
