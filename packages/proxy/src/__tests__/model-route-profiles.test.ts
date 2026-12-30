import { describe, expect, it } from "bun:test";
import {
	LATEST_FABLE_MODEL,
	LATEST_HAIKU_MODEL,
	LATEST_MYTHOS_MODEL,
	LATEST_OPUS_MODEL,
	LATEST_SONNET_MODEL,
} from "@hov-router/core";
import {
	apiKeyRouteCallerIdentity,
	clipPickerText,
	describeModelRouteProfileFlow,
	MODEL_ROUTE_PROFILE_MODEL_PREFIX,
	type ModelRouteBindingStore,
	ModelRouteSessionRegistry,
	type ModelRouteStoredBinding,
	modelRouteProfileModelIds,
	parseModelRouteProfiles,
	resolveSideRequestModel,
} from "../model-route-profiles";

const PROFILE_JSON = JSON.stringify([
	{
		id: "pro-primary-sol",
		displayName: "GPT-5.6 Sol · pro-primary",
		description: "Pinned high-reasoning route",
		accountId: "df44bdf6-d646-45aa-b3d1-1b2b2cdbf774",
		logicalModel: "claude-opus-5",
		defaultEffort: "xhigh",
		expectedProvider: "codex",
		expectedPhysicalModel: "gpt-5.6-sol",
	},
]);

const EXACT_FLOW = "one account only · subagents too · no fallback";
const BOUNDED_FLOW =
	"one account only · size-capped · subagents too · no fallback";
const POOL_FLOW = "codex pool · subagents try the pool first · no fallback";

function profile() {
	const [configured] = parseModelRouteProfiles(PROFILE_JSON);
	if (!configured) throw new Error("Expected the test route profile to parse");
	return configured;
}

function alternateProfile() {
	const [configured] = parseModelRouteProfiles(
		JSON.stringify([
			{
				id: "alternate-sol",
				displayName: "Alternate Sol route",
				accountId: "alternate-account",
				logicalModel: "claude-opus-5",
				defaultEffort: "max",
			},
		]),
	);
	if (!configured) throw new Error("Expected the alternate route to parse");
	return configured;
}

function makeClock(start = 1_000) {
	let now = start;
	return {
		now: () => now,
		advance: (ms: number) => {
			now += ms;
		},
	};
}

function resolveAndCommit(
	registry: ModelRouteSessionRegistry,
	input: Parameters<ModelRouteSessionRegistry["resolve"]>[0],
) {
	const resolution = resolveRequest(registry, input);
	registry.commitExplicit(input, resolution);
	return resolution;
}

function resolveRequest(
	registry: ModelRouteSessionRegistry,
	input: Parameters<ModelRouteSessionRegistry["resolve"]>[0],
	rootIntentGeneration: number | null = registry.beginRootIntent(input),
) {
	return registry.resolve(input, rootIntentGeneration);
}

describe("webSearchHelper profile policy", () => {
	const parse = (fields: Record<string, unknown>) => {
		const configured = parseModelRouteProfiles(
			JSON.stringify([{ ...JSON.parse(PROFILE_JSON)[0], ...fields }]),
		)[0];
		if (!configured) throw new Error("Expected configured profile");
		return configured;
	};

	it("adds an immutable opt-in without changing the exact route", () => {
		const configured = parse({
			webSearchHelper: { accountIds: ["native-a", "native-b"] },
		});
		expect(configured.accountId).toBe(profile().accountId);
		expect(configured.webSearchHelper?.accountIds).toEqual([
			"native-a",
			"native-b",
		]);
		expect(Object.isFrozen(configured)).toBe(true);
		expect(Object.isFrozen(configured.webSearchHelper)).toBe(true);
		expect(Object.isFrozen(configured.webSearchHelper?.accountIds)).toBe(true);
		expect(describeModelRouteProfileFlow(configured)).toBe(
			"inference on one account · subagents too · search may use approved accounts",
		);
		expect(describeModelRouteProfileFlow(configured)).not.toContain(" only");
		expect(profile().webSearchHelper).toBeUndefined();
	});

	it("accepts the subscription pool without naming accounts", () => {
		const configured = parse({
			webSearchHelper: { accounts: "anthropic-subscription" },
		});
		expect(configured.accountId).toBe(profile().accountId);
		expect(configured.webSearchHelper).toEqual({
			accounts: "anthropic-subscription",
		});
		expect(Object.isFrozen(configured.webSearchHelper)).toBe(true);
		expect(describeModelRouteProfileFlow(configured, "chat-gw")).toBe(
			"inference on chat-gw · subagents too · search may use subscription accounts",
		);
	});

	it.each([
		null,
		{},
		{ accountIds: [] },
		{ accountIds: [""] },
		{ accountIds: [7] },
		{ accountIds: ["a", "a"] },
		{ accountIds: ["a", " a "] },
		{ accountIds: ["a"], unknown: true },
		{ accounts: "anthropic" },
		{ accounts: "" },
		{ accounts: ["native-a"] },
		{ accounts: null },
		{ accounts: "anthropic-subscription", accountIds: ["native-a"] },
		{ accounts: "anthropic-subscription", unknown: true },
	])("rejects malformed helper policy %j", (webSearchHelper) => {
		expect(() => parse({ webSearchHelper })).toThrow("webSearchHelper");
	});

	it("rejects helper policy on capability and bounded profiles", () => {
		for (const fields of [
			{ selection: "capability", accountId: undefined },
			{ contextWindow: 1000, maxOutputTokens: 100 },
		]) {
			for (const webSearchHelper of [
				{ accountIds: ["native-a"] },
				{ accounts: "anthropic-subscription" },
			]) {
				expect(() => parse({ ...fields, webSearchHelper })).toThrow(
					"webSearchHelper",
				);
			}
		}
	});
});

describe("sideRequests profile policy", () => {
	const exclusive = { exclusiveAccount: true };
	const parse = (fields: Record<string, unknown>) => {
		const configured = parseModelRouteProfiles(
			JSON.stringify([{ ...JSON.parse(PROFILE_JSON)[0], ...fields }]),
		)[0];
		if (!configured) throw new Error("Expected configured profile");
		return configured;
	};

	it("adds a frozen side model to an exclusive exact profile", () => {
		const configured = parse({
			...exclusive,
			sideRequests: { model: " claude-opus-5-5 " },
		});
		expect(configured.sideRequests).toEqual({ model: "claude-opus-5-5" });
		expect(Object.isFrozen(configured.sideRequests)).toBe(true);
		expect(configured.accountId).toBe(profile().accountId);
		expect(profile().sideRequests).toBeUndefined();
		expect(describeModelRouteProfileFlow(configured, "agy-neon")).toBe(
			"inference on agy-neon · subagents and helpers use claude-opus-5-5",
		);
	});

	it("resolves a bare family name the way logicalModel does", () => {
		expect(
			parse({ ...exclusive, sideRequests: { model: "opus" } }).sideRequests,
		).toEqual({ model: LATEST_OPUS_MODEL });
	});

	it("accepts split helperModel, agentModel, and optional compactModel (defaulting compact to agentModel)", () => {
		const configured = parse({
			...exclusive,
			sideRequests: { helperModel: "haiku", agentModel: "sonnet" },
		});
		expect(configured.sideRequests).toEqual({
			helperModel: LATEST_HAIKU_MODEL,
			agentModel: LATEST_SONNET_MODEL,
		});
		expect(Object.isFrozen(configured.sideRequests)).toBe(true);
		if (!configured.sideRequests) throw new Error("Expected sideRequests");
		expect(resolveSideRequestModel(configured.sideRequests, "compact")).toBe(
			LATEST_SONNET_MODEL,
		);
		expect(describeModelRouteProfileFlow(configured, "agy-neon")).toBe(
			`inference on agy-neon · helpers use ${LATEST_HAIKU_MODEL} · subagents use ${LATEST_SONNET_MODEL}`,
		);

		const withCompact = parse({
			...exclusive,
			sideRequests: {
				helperModel: "haiku",
				agentModel: "sonnet",
				compactModel: "opus",
			},
		});
		expect(withCompact.sideRequests).toEqual({
			helperModel: LATEST_HAIKU_MODEL,
			agentModel: LATEST_SONNET_MODEL,
			compactModel: LATEST_OPUS_MODEL,
		});
		expect(Object.isFrozen(withCompact.sideRequests)).toBe(true);
		if (!withCompact.sideRequests) throw new Error("Expected sideRequests");
		expect(resolveSideRequestModel(withCompact.sideRequests, "compact")).toBe(
			LATEST_OPUS_MODEL,
		);
		expect(describeModelRouteProfileFlow(withCompact, "agy-neon")).toBe(
			clipPickerText(
				`inference on agy-neon · helpers use ${LATEST_HAIKU_MODEL} · compact uses ${LATEST_OPUS_MODEL} · subagents use ${LATEST_SONNET_MODEL}`,
				100,
			),
		);

		const sameModel = parse({
			...exclusive,
			sideRequests: {
				helperModel: "claude-sonnet-5-5",
				agentModel: "claude-sonnet-5-5",
			},
		});
		expect(describeModelRouteProfileFlow(sameModel, "agy-neon")).toBe(
			"inference on agy-neon · subagents and helpers use claude-sonnet-5-5",
		);
	});

	it.each([
		[{}, "inference on route-account"],
		[
			{
				selection: "capability",
				accountId: undefined,
				expectedProvider: "codex",
				expectedPhysicalModel: undefined,
				physicalModelPolicy: "line",
				line: "gpt-astra",
			},
			"codex pool",
		],
	] as const)("accepts compact-only policy on %j", (fields, placement) => {
		const configured = parse({
			...fields,
			sideRequests: { compactModel: " sonnet " },
		});
		const policy = configured.sideRequests;
		if (!policy) throw new Error("Expected sideRequests");
		expect(policy).toEqual({ compactModel: LATEST_SONNET_MODEL });
		expect(Object.isFrozen(policy)).toBe(true);
		expect(resolveSideRequestModel(policy, "compact")).toBe(
			LATEST_SONNET_MODEL,
		);
		expect(resolveSideRequestModel(policy, "helper")).toBeNull();
		expect(resolveSideRequestModel(policy, "agent")).toBeNull();
		expect(
			describeModelRouteProfileFlow(configured, "route-account"),
		).toStartWith(`${placement} · compact uses ${LATEST_SONNET_MODEL}`);
	});

	it.each([
		{ sideRequests: null },
		{ sideRequests: {} },
		{ sideRequests: { model: "" } },
		{ sideRequests: { model: "   " } },
		{ sideRequests: { model: 7 } },
		{ sideRequests: { model: "x".repeat(257) } },
		{ sideRequests: { model: "claude-opus-5-5", extra: true } },
		{ sideRequests: { helperModel: "haiku" } },
		{ sideRequests: { agentModel: "sonnet" } },
		{ sideRequests: { compactModel: "" } },
		{ sideRequests: { compactModel: 123 } },
		{ sideRequests: { compactModel: "sonnet", helperModel: "haiku" } },
		{ sideRequests: { model: "sonnet", compactModel: "opus" } },
		{
			sideRequests: {
				model: "opus",
				helperModel: "haiku",
				agentModel: "sonnet",
			},
		},
		{ sideRequests: { helperModel: "", agentModel: "sonnet" } },
		{ sideRequests: { helperModel: "haiku", agentModel: "   " } },
		{
			sideRequests: {
				helperModel: "haiku",
				agentModel: "sonnet",
				compactModel: "",
			},
		},
		{
			sideRequests: {
				helperModel: "haiku",
				agentModel: "sonnet",
				compactModel: 123,
			},
		},
		{
			sideRequests: {
				helperModel: "haiku",
				agentModel: "sonnet",
				extra: true,
			},
		},
		{ sideRequests: ["claude-opus-5-5"] },
	])("rejects malformed side policy $sideRequests", (fields) => {
		expect(() => parse({ ...exclusive, ...fields })).toThrow("sideRequests");
	});

	it("rejects a picker id or a route-only model as the side model", () => {
		for (const model of [
			`${MODEL_ROUTE_PROFILE_MODEL_PREFIX}pro-primary-sol`,
			`${MODEL_ROUTE_PROFILE_MODEL_PREFIX}other-lane`,
			"mythos",
			LATEST_MYTHOS_MODEL,
		]) {
			expect(() => parse({ ...exclusive, sideRequests: { model } })).toThrow(
				"sideRequests",
			);
			expect(() =>
				parse({
					...exclusive,
					sideRequests: { helperModel: model, agentModel: "sonnet" },
				}),
			).toThrow("sideRequests");
			expect(() =>
				parse({
					...exclusive,
					sideRequests: { helperModel: "haiku", agentModel: model },
				}),
			).toThrow("sideRequests");
			expect(() =>
				parse({
					...exclusive,
					sideRequests: {
						helperModel: "haiku",
						agentModel: "sonnet",
						compactModel: model,
					},
				}),
			).toThrow("sideRequests");
		}
	});

	it("requires an exact profile that reserves its account", () => {
		for (const fields of [
			{},
			{ exclusiveAccount: false },
			{
				selection: "capability",
				accountId: undefined,
				expectedPhysicalModel: "gpt-5.6-sol",
			},
		]) {
			expect(() =>
				parse({ ...fields, sideRequests: { model: "claude-opus-5-5" } }),
			).toThrow("sideRequests");
		}
	});
});

describe("ModelRouteSessionRegistry.peekProfile", () => {
	const root = (model: string) => ({
		callerIdentity: "api-key:key-1",
		requestModel: model,
		sessionId: "peek-session",
		isSubagent: false,
	});
	const child = {
		callerIdentity: "api-key:key-1",
		requestModel: "claude-sonnet-5",
		sessionId: "peek-session",
		isSubagent: true,
	};

	it("names the profile resolve would use, without refreshing the binding", () => {
		const clock = makeClock();
		const registry = new ModelRouteSessionRegistry([profile()], {
			ttlMs: 1_000,
			now: clock.now,
		});
		const picker = profile().publicModelId;
		expect(registry.peekProfile(root(picker))?.id).toBe(profile().id);
		expect(registry.peekProfile(root("claude-opus-5"))).toBeUndefined();
		expect(registry.peekProfile(child)).toBeUndefined();

		resolveAndCommit(registry, root(picker));
		clock.advance(999);
		expect(registry.peekProfile(child)?.id).toBe(profile().id);
		clock.advance(1);
		// The peek at 999 ms did not extend the binding, so it has expired.
		expect(registry.peekProfile(child)).toBeUndefined();
		expect(registry.resolve(child).kind).toBe("native");
	});

	it("leaves a pending root intent current", () => {
		const registry = new ModelRouteSessionRegistry([profile()]);
		const input = root(profile().publicModelId);
		const generation = registry.beginRootIntent(input);
		registry.peekProfile(input);
		const resolution = registry.resolve(input, generation);
		registry.commitExplicit(input, resolution);
		expect(registry.peekProfile(child)?.id).toBe(profile().id);
	});
});

describe("parseModelRouteProfiles", () => {
	it("rejects the reserved implicit-codex namespace with a specific error", () => {
		const base = JSON.parse(PROFILE_JSON)[0];
		for (const id of [
			"implicit-codex:gpt-6-codex",
			" implicit-codex:codex-auto-review ",
			`implicit-codex:${"long-model-".repeat(8)}`,
		]) {
			expect(() =>
				parseModelRouteProfiles(JSON.stringify([{ ...base, id }])),
			).toThrow(
				"id namespace implicit-codex: is reserved for request-time Codex routing",
			);
		}
	});

	it("allows codex-auto-review as an ordinary operator profile slug", () => {
		const base = JSON.parse(PROFILE_JSON)[0];
		const [configured] = parseModelRouteProfiles(
			JSON.stringify([{ ...base, id: "codex-auto-review" }]),
		);
		expect(configured?.id).toBe("codex-auto-review");
		expect(configured?.publicModelId).toBe(
			"claude-bccf-route-codex-auto-review",
		);
	});

	it("returns no profiles for absent or blank configuration", () => {
		expect(parseModelRouteProfiles()).toEqual([]);
		expect(parseModelRouteProfiles("   ")).toEqual([]);
	});

	it("preserves existing profile shapes when optional bounded fields and client context hints are absent", () => {
		expect(profile()).toEqual({
			id: "pro-primary-sol",
			publicModelId: `${MODEL_ROUTE_PROFILE_MODEL_PREFIX}pro-primary-sol`,
			discoveryModelId: `${MODEL_ROUTE_PROFILE_MODEL_PREFIX}pro-primary-sol`,
			displayName: "GPT-5.6 Sol · pro-primary",
			description: "Pinned high-reasoning route",
			accountId: "df44bdf6-d646-45aa-b3d1-1b2b2cdbf774",
			logicalModel: "claude-opus-5",
			defaultEffort: "xhigh",
			expectedProvider: "codex",
			expectedPhysicalModel: "gpt-5.6-sol",
		});
	});

	it("parses a one-million-token client context hint without changing its legacy picker id", () => {
		const [configured] = parseModelRouteProfiles(
			JSON.stringify([
				{
					id: "pro-primary-sol",
					displayName: "GPT-5.6 Sol · pro-primary",
					accountId: "df44bdf6-d646-45aa-b3d1-1b2b2cdbf774",
					logicalModel: "claude-opus-5",
					clientContextWindowHint: "1m",
				},
			]),
		);

		expect(configured).toMatchObject({
			publicModelId: `${MODEL_ROUTE_PROFILE_MODEL_PREFIX}pro-primary-sol`,
			discoveryModelId: `${MODEL_ROUTE_PROFILE_MODEL_PREFIX}pro-primary-sol[1m]`,
			clientContextWindowHint: "1m",
		});
	});

	it("accepts only the supported client context hint value and types", () => {
		const exactProfile = {
			id: "hinted-route",
			displayName: "Hinted route",
			accountId: "account",
			logicalModel: "claude-fable-5",
		};

		for (const clientContextWindowHint of [
			"",
			"1M",
			"2m",
			"1m ",
			1_000_000,
			true,
			null,
			{},
		] as const) {
			expect(() =>
				parseModelRouteProfiles(
					JSON.stringify([{ ...exactProfile, clientContextWindowHint }]),
				),
			).toThrow("HOV_ROUTER_MODEL_ROUTE_PROFILES_JSON");
		}
	});

	it("rejects client context hints combined with bounded route limits", () => {
		expect(() =>
			parseModelRouteProfiles(
				JSON.stringify([
					{
						id: "hinted-bounded-route",
						displayName: "Hinted bounded route",
						accountId: "account",
						logicalModel: "claude-fable-5",
						clientContextWindowHint: "1m",
						contextWindow: 24_000,
						maxOutputTokens: 4_000,
					},
				]),
			),
		).toThrow("HOV_ROUTER_MODEL_ROUTE_PROFILES_JSON");
	});

	it("parses bounded exclusive settings on an exact-account profile", () => {
		const [configured] = parseModelRouteProfiles(
			JSON.stringify([
				{
					id: "glm-5-2-bounded-v1",
					displayName: "GLM-5.2 Local (bounded v1)",
					accountId: "mac-studio",
					logicalModel: "claude-fable-5",
					exclusiveAccount: true,
					contextWindow: 24_000,
					maxOutputTokens: 4_000,
				},
			]),
		);

		expect(configured).toMatchObject({
			exclusiveAccount: true,
			contextWindow: 24_000,
			maxOutputTokens: 4_000,
		});
	});

	it("rejects malformed bounded exclusive settings", () => {
		const exactProfile = {
			id: "bounded-route",
			displayName: "Bounded route",
			accountId: "account",
			logicalModel: "claude-fable-5",
		};
		const malformed = [
			{ ...exactProfile, exclusiveAccount: "true" },
			{ ...exactProfile, exclusiveAccount: 1 },
			{ ...exactProfile, exclusiveAccount: null },
			{ ...exactProfile, contextWindow: 24_000 },
			{ ...exactProfile, maxOutputTokens: 4_000 },
			{ ...exactProfile, contextWindow: "24000", maxOutputTokens: 4_000 },
			{ ...exactProfile, contextWindow: 24_000, maxOutputTokens: "4000" },
			{ ...exactProfile, contextWindow: 24_000.5, maxOutputTokens: 4_000 },
			{ ...exactProfile, contextWindow: 24_000, maxOutputTokens: 4_000.5 },
			{ ...exactProfile, contextWindow: 0, maxOutputTokens: 4_000 },
			{ ...exactProfile, contextWindow: 24_000, maxOutputTokens: 0 },
			{ ...exactProfile, contextWindow: -1, maxOutputTokens: 4_000 },
			{ ...exactProfile, contextWindow: 24_000, maxOutputTokens: -1 },
			{ ...exactProfile, contextWindow: 4_000, maxOutputTokens: 4_000 },
			{ ...exactProfile, contextWindow: 3_999, maxOutputTokens: 4_000 },
		];

		for (const candidate of malformed) {
			expect(() =>
				parseModelRouteProfiles(JSON.stringify([candidate])),
			).toThrow("HOV_ROUTER_MODEL_ROUTE_PROFILES_JSON");
		}
	});

	it("rejects exclusive accounts on capability profiles", () => {
		expect(() =>
			parseModelRouteProfiles(
				JSON.stringify([
					{
						id: "capability-route",
						displayName: "Capability route",
						selection: "capability",
						logicalModel: "claude-fable-5",
						expectedProvider: "codex",
						expectedPhysicalModel: "gpt-5.6-sol",
						exclusiveAccount: true,
					},
				]),
			),
		).toThrow("HOV_ROUTER_MODEL_ROUTE_PROFILES_JSON");
	});

	it("rejects bounded fields on capability profiles", () => {
		expect(() =>
			parseModelRouteProfiles(
				JSON.stringify([
					{
						id: "bounded-capability-route",
						displayName: "Bounded capability route",
						selection: "capability",
						logicalModel: "claude-fable-5",
						expectedProvider: "codex",
						expectedPhysicalModel: "gpt-5.6-sol",
						contextWindow: 24_000,
						maxOutputTokens: 4_000,
					},
				]),
			),
		).toThrow("HOV_ROUTER_MODEL_ROUTE_PROFILES_JSON");
	});

	it("parses a capability profile without pinning an account", () => {
		const [configured] = parseModelRouteProfiles(
			JSON.stringify([
				{
					id: "sol-capability",
					displayName: "GPT-5.6 Sol · available account",
					selection: "capability",
					logicalModel: "claude-opus-5",
					expectedProvider: "CODEX",
					expectedPhysicalModel: "gpt-5.6-sol",
				},
			]),
		);
		expect(configured).toMatchObject({
			selection: "capability",
			expectedProvider: "codex",
			expectedPhysicalModel: "gpt-5.6-sol",
		});
		expect(configured?.accountId).toBeUndefined();
	});

	it("accepts every supported effort and omits optional fields", () => {
		for (const defaultEffort of [
			"minimal",
			"low",
			"medium",
			"high",
			"xhigh",
			"max",
		] as const) {
			const parsed = parseModelRouteProfiles(
				JSON.stringify([
					{
						id: `effort-${defaultEffort}`,
						displayName: "Effort route",
						accountId: "account",
						logicalModel: "claude-opus-5",
						defaultEffort,
					},
				]),
			);
			expect(parsed[0]?.defaultEffort).toBe(defaultEffort);
			expect(parsed[0]?.description).toBeUndefined();
			expect(parsed[0]?.expectedProvider).toBeUndefined();
			expect(parsed[0]?.expectedPhysicalModel).toBeUndefined();
		}
	});

	it("rejects malformed nonempty configuration instead of silently disabling routes", () => {
		for (const input of [
			"not-json",
			JSON.stringify({}),
			JSON.stringify([null]),
			JSON.stringify([
				{
					id: "Uppercase",
					displayName: "Route",
					accountId: "account",
					logicalModel: "claude-opus-5",
				},
			]),
			JSON.stringify([
				{
					id: "route",
					displayName: "",
					accountId: "account",
					logicalModel: "claude-opus-5",
				},
			]),
			JSON.stringify([
				{
					id: "route",
					displayName: "Route",
					accountId: "account",
					logicalModel: "claude-opus-5",
					defaultEffort: "ultra",
				},
			]),
			JSON.stringify([
				{
					id: "route",
					displayName: "Route",
					accountId: "account",
					logicalModel: "claude-opus-5",
					unexpected: true,
				},
			]),
			JSON.stringify([
				{
					id: "route",
					displayName: "Route",
					selection: "capability",
					logicalModel: "claude-opus-5",
					expectedProvider: "codex",
				},
			]),
			JSON.stringify([
				{
					id: "route",
					displayName: "Route",
					selection: "capability",
					accountId: "account",
					logicalModel: "claude-opus-5",
					expectedProvider: "codex",
					expectedPhysicalModel: "gpt-5.6-sol",
				},
			]),
			JSON.stringify([
				{
					id: "route",
					displayName: "Route",
					selection: "other",
					logicalModel: "claude-opus-5",
					accountId: "account",
				},
			]),
		]) {
			expect(() => parseModelRouteProfiles(input)).toThrow(
				"HOV_ROUTER_MODEL_ROUTE_PROFILES_JSON",
			);
		}
	});

	it("rejects more than 32 profiles and duplicate route identities", () => {
		const makeEntry = (id: string) => ({
			id,
			displayName: id,
			accountId: `account-${id}`,
			logicalModel: "claude-opus-5",
		});
		expect(() =>
			parseModelRouteProfiles(
				JSON.stringify(
					Array.from({ length: 33 }, (_, i) => makeEntry(`r-${i}`)),
				),
			),
		).toThrow("at most 32");
		expect(() =>
			parseModelRouteProfiles(
				JSON.stringify([makeEntry("same"), makeEntry("same")]),
			),
		).toThrow("duplicate");
	});
});

describe("route profile aliases", () => {
	const renamed = {
		id: "ai-gateway-chat",
		displayName: "Local gateway chat",
		accountId: "gateway-account",
		logicalModel: "claude-opus-5",
		aliases: ["glm-5-3-flash"],
	};
	const parseOne = (fields: Record<string, unknown>) => {
		const [configured] = parseModelRouteProfiles(JSON.stringify([fields]));
		if (!configured) throw new Error("Expected the aliased route to parse");
		return configured;
	};
	const explicit = (
		registry: ModelRouteSessionRegistry,
		requestModel: string,
	) =>
		resolveRequest(registry, {
			callerIdentity: null,
			requestModel,
			sessionId: null,
			isSubagent: false,
		});

	it("keeps the former id as an immutable alias of the renamed profile", () => {
		const configured = parseOne(renamed);
		expect(configured.id).toBe("ai-gateway-chat");
		expect(configured.publicModelId).toBe(
			`${MODEL_ROUTE_PROFILE_MODEL_PREFIX}ai-gateway-chat`,
		);
		expect(configured.aliases).toEqual(["glm-5-3-flash"]);
		expect(Object.isFrozen(configured.aliases)).toBe(true);
	});

	it("resolves a former picker id to the renamed profile and discovers only the new id", () => {
		const configured = parseOne(renamed);
		const registry = new ModelRouteSessionRegistry([configured]);
		const former = `${MODEL_ROUTE_PROFILE_MODEL_PREFIX}glm-5-3-flash`;

		expect(registry.hasPublicModelId(former)).toBe(true);
		expect(registry.isPublicModelIdForProfile(former, configured)).toBe(true);
		expect(explicit(registry, former)).toEqual({
			kind: "route",
			source: "explicit",
			profile: configured,
			generation: null,
		});
		expect(registry.getDiscoveryModels().map((row) => row.id)).toEqual([
			configured.publicModelId,
		]);
	});

	it("binds a session selected by its former id so children inherit the renamed profile", () => {
		const configured = parseOne(renamed);
		const registry = new ModelRouteSessionRegistry([configured]);
		const root = {
			callerIdentity: "caller",
			requestModel: `${MODEL_ROUTE_PROFILE_MODEL_PREFIX}glm-5-3-flash`,
			sessionId: "session",
			isSubagent: false,
		};
		resolveAndCommit(registry, root);

		expect(
			resolveRequest(registry, {
				...root,
				requestModel: "claude-haiku-5-5",
				isSubagent: true,
			}),
		).toEqual({ kind: "route", source: "inherited", profile: configured });
	});

	it("accepts the 1M form of an alias only when the profile advertises the hint", () => {
		const former = `${MODEL_ROUTE_PROFILE_MODEL_PREFIX}glm-5-3-flash[1m]`;
		const hinted = parseOne({ ...renamed, clientContextWindowHint: "1m" });
		const plain = parseOne(renamed);

		expect(
			new ModelRouteSessionRegistry([hinted]).hasPublicModelId(former),
		).toBe(true);
		expect(
			new ModelRouteSessionRegistry([plain]).hasPublicModelId(former),
		).toBe(false);
		expect(
			new ModelRouteSessionRegistry([hinted])
				.getDiscoveryModels()
				.map((row) => row.id),
		).toEqual([`${MODEL_ROUTE_PROFILE_MODEL_PREFIX}ai-gateway-chat[1m]`]);
	});

	it("lists every model id a profile accepts, canonical first", () => {
		const hinted = parseOne({
			...renamed,
			aliases: ["glm-5-3-flash", "local-chat"],
			clientContextWindowHint: "1m",
		});
		expect(modelRouteProfileModelIds(hinted)).toEqual([
			`${MODEL_ROUTE_PROFILE_MODEL_PREFIX}ai-gateway-chat`,
			`${MODEL_ROUTE_PROFILE_MODEL_PREFIX}ai-gateway-chat[1m]`,
			`${MODEL_ROUTE_PROFILE_MODEL_PREFIX}glm-5-3-flash`,
			`${MODEL_ROUTE_PROFILE_MODEL_PREFIX}glm-5-3-flash[1m]`,
			`${MODEL_ROUTE_PROFILE_MODEL_PREFIX}local-chat`,
			`${MODEL_ROUTE_PROFILE_MODEL_PREFIX}local-chat[1m]`,
		]);
		expect(modelRouteProfileModelIds(profile())).toEqual([
			`${MODEL_ROUTE_PROFILE_MODEL_PREFIX}pro-primary-sol`,
		]);
	});

	it("rejects malformed alias lists", () => {
		for (const aliases of [
			"glm-5-3-flash",
			{},
			null,
			[],
			[""],
			["Glm-5-3-flash"],
			["glm_5_3_flash"],
			[" glm-5-3-flash"],
			["implicit-codex:glm"],
			["a".repeat(49)],
			[1],
			[null],
			Array.from({ length: 9 }, (_, i) => `former-${i}`),
		]) {
			expect(() => parseOne({ ...renamed, aliases })).toThrow(
				"HOV_ROUTER_MODEL_ROUTE_PROFILES_JSON",
			);
		}
	});

	it("rejects an alias that collides with any profile id or alias", () => {
		const other = {
			id: "other-route",
			displayName: "Other",
			accountId: "other-account",
			logicalModel: "claude-opus-5",
		};
		const collisions = [
			[{ ...renamed, aliases: ["ai-gateway-chat"] }],
			[{ ...renamed, aliases: ["glm-5-3-flash", "glm-5-3-flash"] }],
			[{ ...renamed, aliases: ["other-route"] }, other],
			[other, { ...renamed, aliases: ["other-route"] }],
			[renamed, { ...other, id: "glm-5-3-flash" }],
			[renamed, { ...other, aliases: ["glm-5-3-flash"] }],
		];
		for (const config of collisions) {
			expect(() => parseModelRouteProfiles(JSON.stringify(config))).toThrow(
				"duplicate",
			);
		}
	});
});

describe("parseModelRouteProfiles line policy", () => {
	const linePool = {
		id: "pro-primary-sol",
		displayName: "Sol pool",
		selection: "capability",
		logicalModel: "claude-sonnet-5",
		expectedProvider: "codex",
		clientContextWindowHint: "1m",
		physicalModelPolicy: "line",
		line: "gpt-sol",
	};
	const PREFIX = "HOV_ROUTER_MODEL_ROUTE_PROFILES_JSON: profile 0";

	it("accepts a Codex capability pool that follows a model line", () => {
		const [sol, astra] = parseModelRouteProfiles(
			JSON.stringify([
				linePool,
				{ ...linePool, id: "codex-pool-astra", line: "gpt-astra" },
			]),
		);

		expect(sol).toMatchObject({
			selection: "capability",
			expectedProvider: "codex",
			physicalModelPolicy: "line",
			line: "gpt-sol",
			discoveryModelId: "claude-bccf-route-pro-primary-sol[1m]",
		});
		expect(sol?.expectedPhysicalModel).toBeUndefined();
		expect(astra).toMatchObject({
			physicalModelPolicy: "line",
			line: "gpt-astra",
		});
	});

	it("rejects a line without the line policy, and the line policy without a line", () => {
		const { line: _line, ...withoutLine } = linePool;
		expect(() =>
			parseModelRouteProfiles(JSON.stringify([withoutLine])),
		).toThrow(
			`${PREFIX} physicalModelPolicy line requires line gpt-astra or gpt-sol`,
		);
		for (const physicalModelPolicy of [undefined, "exact", "catalog-role"]) {
			expect(() =>
				parseModelRouteProfiles(
					JSON.stringify([
						{
							...linePool,
							physicalModelPolicy,
							...(physicalModelPolicy === "exact"
								? { expectedPhysicalModel: "gpt-6.1-sol" }
								: {}),
						},
					]),
				),
			).toThrow(`${PREFIX} field line requires physicalModelPolicy line`);
		}
	});

	it("accepts only the Codex lines that have supported identities", () => {
		for (const line of [
			"claude-opus",
			"claude-fable",
			"gpt-6.1-sol",
			"sol",
			"GPT-SOL",
			"",
			null,
			1,
		]) {
			expect(() =>
				parseModelRouteProfiles(JSON.stringify([{ ...linePool, line }])),
			).toThrow(
				`${PREFIX} physicalModelPolicy line requires line gpt-astra or gpt-sol`,
			);
		}
	});

	it("keeps a line pool on Codex, without a fixed model or capacity claim", () => {
		expect(() =>
			parseModelRouteProfiles(
				JSON.stringify([{ ...linePool, expectedProvider: "xai" }]),
			),
		).toThrow(
			`${PREFIX} physicalModelPolicy line requires expectedProvider codex`,
		);
		expect(() =>
			parseModelRouteProfiles(
				JSON.stringify([{ ...linePool, expectedPhysicalModel: "gpt-6.1-sol" }]),
			),
		).toThrow(
			`${PREFIX} physicalModelPolicy line must omit expectedPhysicalModel`,
		);
		expect(() =>
			parseModelRouteProfiles(
				JSON.stringify([{ ...linePool, logicalModel: "gpt-6.1-sol" }]),
			),
		).toThrow(
			`${PREFIX} physicalModelPolicy line requires a logicalModel in the fable, opus, sonnet or haiku family`,
		);
	});

	it("limits the line policy to capability pools", () => {
		const { selection: _selection, ...exactAccount } = linePool;
		expect(() =>
			parseModelRouteProfiles(
				JSON.stringify([{ ...exactAccount, accountId: "codex-account" }]),
			),
		).toThrow(
			`${PREFIX} physicalModelPolicy line requires selection capability`,
		);
	});
});

describe("parseModelRouteProfiles physicalModelPolicy", () => {
	const roleProfile = {
		id: "codex-opus",
		displayName: "Codex · opus role",
		accountId: "codex-account",
		logicalModel: "claude-opus-5",
		expectedProvider: "codex",
		physicalModelPolicy: "catalog-role",
	};
	const roleCapabilityProfile = {
		id: "codex-opus-pool",
		displayName: "Codex pool · opus role",
		selection: "capability",
		logicalModel: "claude-opus-5",
		expectedProvider: "codex",
		physicalModelPolicy: "catalog-role",
	};

	it("keeps existing exact and capability profiles byte-identical", () => {
		const parsed = parseModelRouteProfiles(
			JSON.stringify([
				JSON.parse(PROFILE_JSON)[0],
				{
					id: "sol-capability",
					displayName: "GPT-5.6 Sol · available account",
					selection: "capability",
					logicalModel: "claude-opus-5",
					expectedProvider: "CODEX",
					expectedPhysicalModel: "gpt-5.6-sol",
				},
			]),
		);

		// Literal output captured from the parser before physicalModelPolicy existed.
		expect(parsed.map((entry) => JSON.stringify(entry))).toEqual([
			'{"id":"pro-primary-sol","publicModelId":"claude-bccf-route-pro-primary-sol","discoveryModelId":"claude-bccf-route-pro-primary-sol","displayName":"GPT-5.6 Sol · pro-primary","description":"Pinned high-reasoning route","accountId":"df44bdf6-d646-45aa-b3d1-1b2b2cdbf774","logicalModel":"claude-opus-5","defaultEffort":"xhigh","expectedProvider":"codex","expectedPhysicalModel":"gpt-5.6-sol"}',
			'{"id":"sol-capability","publicModelId":"claude-bccf-route-sol-capability","discoveryModelId":"claude-bccf-route-sol-capability","displayName":"GPT-5.6 Sol · available account","selection":"capability","logicalModel":"claude-opus-5","expectedProvider":"codex","expectedPhysicalModel":"gpt-5.6-sol"}',
		]);
		expect(parsed.map((entry) => Object.keys(entry))).toEqual([
			[
				"id",
				"publicModelId",
				"discoveryModelId",
				"displayName",
				"description",
				"accountId",
				"logicalModel",
				"defaultEffort",
				"expectedProvider",
				"expectedPhysicalModel",
			],
			[
				"id",
				"publicModelId",
				"discoveryModelId",
				"displayName",
				"description",
				"selection",
				"logicalModel",
				"defaultEffort",
				"expectedProvider",
				"expectedPhysicalModel",
			],
		]);
	});

	it("accepts a catalog-role policy on an exact-account Codex profile", () => {
		const [configured] = parseModelRouteProfiles(
			JSON.stringify([{ ...roleProfile, expectedProvider: "CODEX" }]),
		);

		expect(configured).toEqual({
			id: "codex-opus",
			publicModelId: `${MODEL_ROUTE_PROFILE_MODEL_PREFIX}codex-opus`,
			discoveryModelId: `${MODEL_ROUTE_PROFILE_MODEL_PREFIX}codex-opus`,
			displayName: "Codex · opus role",
			description: undefined,
			accountId: "codex-account",
			logicalModel: "claude-opus-5",
			defaultEffort: undefined,
			expectedProvider: "codex",
			expectedPhysicalModel: undefined,
			physicalModelPolicy: "catalog-role",
		});
	});

	it("lets a catalog-role capability profile omit expectedPhysicalModel", () => {
		const [configured] = parseModelRouteProfiles(
			JSON.stringify([roleCapabilityProfile]),
		);

		expect(configured).toMatchObject({
			selection: "capability",
			expectedProvider: "codex",
			physicalModelPolicy: "catalog-role",
		});
		expect(configured?.accountId).toBeUndefined();
		expect(configured?.expectedPhysicalModel).toBeUndefined();
	});

	it("accepts an explicit exact policy with and without an expected physical model", () => {
		const [pinned, providerOnly, capability] = parseModelRouteProfiles(
			JSON.stringify([
				{ ...JSON.parse(PROFILE_JSON)[0], physicalModelPolicy: "exact" },
				{
					id: "provider-only",
					displayName: "Provider only",
					accountId: "account",
					logicalModel: "claude-opus-5",
					expectedProvider: "xai",
					physicalModelPolicy: "exact",
				},
				{
					id: "exact-capability",
					displayName: "Exact capability",
					selection: "capability",
					logicalModel: "claude-opus-5",
					expectedProvider: "codex",
					expectedPhysicalModel: "gpt-5.6-sol",
					physicalModelPolicy: "exact",
				},
			]),
		);

		expect(pinned).toMatchObject({
			expectedPhysicalModel: "gpt-5.6-sol",
			physicalModelPolicy: "exact",
		});
		expect(providerOnly).toMatchObject({
			expectedProvider: "xai",
			physicalModelPolicy: "exact",
		});
		expect(providerOnly?.expectedPhysicalModel).toBeUndefined();
		expect(capability).toMatchObject({
			expectedPhysicalModel: "gpt-5.6-sol",
			physicalModelPolicy: "exact",
		});
	});

	it("still requires expectedPhysicalModel on an exact capability profile", () => {
		expect(() =>
			parseModelRouteProfiles(
				JSON.stringify([
					{ ...roleCapabilityProfile, physicalModelPolicy: "exact" },
				]),
			),
		).toThrow(
			"HOV_ROUTER_MODEL_ROUTE_PROFILES_JSON: profile 0 capability selection requires expectedPhysicalModel",
		);
	});

	it("rejects unsupported physicalModelPolicy values", () => {
		for (const physicalModelPolicy of [
			"",
			"EXACT",
			"Catalog-Role",
			"catalog",
			"role",
			" exact",
			null,
			1,
			true,
			{},
			[],
		]) {
			expect(() =>
				parseModelRouteProfiles(
					JSON.stringify([{ ...roleProfile, physicalModelPolicy }]),
				),
			).toThrow(
				"HOV_ROUTER_MODEL_ROUTE_PROFILES_JSON: profile 0 field physicalModelPolicy must be exact, catalog-role or line",
			);
		}
	});

	it("requires the Codex provider for catalog-role", () => {
		const { expectedProvider: _omitted, ...withoutProvider } = roleProfile;
		for (const candidate of [
			withoutProvider,
			{ ...roleProfile, expectedProvider: "xai" },
			{ ...roleProfile, expectedProvider: "openai" },
			{ ...roleProfile, expectedProvider: "codex-compatible" },
		]) {
			expect(() =>
				parseModelRouteProfiles(JSON.stringify([candidate])),
			).toThrow(
				"HOV_ROUTER_MODEL_ROUTE_PROFILES_JSON: profile 0 physicalModelPolicy catalog-role requires expectedProvider codex",
			);
		}
	});

	it("keeps the existing capability expectedProvider error for a role pool without a provider", () => {
		const { expectedProvider: _omitted, ...withoutProvider } =
			roleCapabilityProfile;
		expect(() =>
			parseModelRouteProfiles(JSON.stringify([withoutProvider])),
		).toThrow(
			"HOV_ROUTER_MODEL_ROUTE_PROFILES_JSON: profile 0 capability selection requires expectedProvider",
		);
	});

	it("forbids a fixed physical model on catalog-role profiles", () => {
		for (const candidate of [
			{ ...roleProfile, expectedPhysicalModel: "gpt-7-nova" },
			{ ...roleCapabilityProfile, expectedPhysicalModel: "gpt-7-nova" },
		]) {
			expect(() =>
				parseModelRouteProfiles(JSON.stringify([candidate])),
			).toThrow(
				"HOV_ROUTER_MODEL_ROUTE_PROFILES_JSON: profile 0 physicalModelPolicy catalog-role must omit expectedPhysicalModel",
			);
		}
	});

	it("forbids fixed capacity claims on catalog-role profiles", () => {
		expect(() =>
			parseModelRouteProfiles(
				JSON.stringify([
					{ ...roleProfile, contextWindow: 272_000, maxOutputTokens: 4_000 },
				]),
			),
		).toThrow(
			"HOV_ROUTER_MODEL_ROUTE_PROFILES_JSON: profile 0 physicalModelPolicy catalog-role must omit contextWindow and maxOutputTokens",
		);
		for (const candidate of [
			{ ...roleProfile, contextWindow: 272_000 },
			{ ...roleProfile, maxOutputTokens: 4_000 },
			{
				...roleCapabilityProfile,
				contextWindow: 272_000,
				maxOutputTokens: 4_000,
			},
		]) {
			expect(() =>
				parseModelRouteProfiles(JSON.stringify([candidate])),
			).toThrow("HOV_ROUTER_MODEL_ROUTE_PROFILES_JSON");
		}
	});

	it("requires a logical model whose Claude family defines the role", () => {
		for (const logicalModel of ["gpt-5.6-sol", "gemini-3-pro", "claude-x"]) {
			expect(() =>
				parseModelRouteProfiles(
					JSON.stringify([{ ...roleProfile, logicalModel }]),
				),
			).toThrow(
				"HOV_ROUTER_MODEL_ROUTE_PROFILES_JSON: profile 0 physicalModelPolicy catalog-role requires a logicalModel in the fable, opus, sonnet or haiku family",
			);
		}
		for (const logicalModel of [
			"claude-fable-5",
			"claude-opus-5",
			"claude-sonnet-5",
			"claude-haiku-4-5",
		]) {
			expect(
				parseModelRouteProfiles(
					JSON.stringify([{ ...roleProfile, logicalModel }]),
				)[0]?.logicalModel,
			).toBe(logicalModel);
		}
	});

	it("keeps the reserved implicit-codex namespace closed to catalog-role profiles", () => {
		expect(() =>
			parseModelRouteProfiles(
				JSON.stringify([{ ...roleProfile, id: "implicit-codex:gpt-7-nova" }]),
			),
		).toThrow(
			"id namespace implicit-codex: is reserved for request-time Codex routing",
		);
	});

	it("discovers role-named catalog-role profiles exactly like other profiles", () => {
		const profiles = parseModelRouteProfiles(
			JSON.stringify([
				JSON.parse(PROFILE_JSON)[0],
				{ ...roleProfile, displayName: "Codex · opus" },
				{
					...roleProfile,
					id: "codex-sonnet",
					displayName: "Codex · sonnet",
					logicalModel: "claude-sonnet-5",
				},
				{
					...roleCapabilityProfile,
					id: "codex-haiku",
					displayName: "Codex · haiku",
					logicalModel: "claude-haiku-4-5",
					clientContextWindowHint: "1m",
				},
			]),
		);
		const registry = new ModelRouteSessionRegistry(profiles);

		expect(registry.getDiscoveryModels()).toEqual([
			{
				id: `${MODEL_ROUTE_PROFILE_MODEL_PREFIX}pro-primary-sol`,
				display_name: "GPT-5.6 Sol · pro-primary",
				description: EXACT_FLOW,
			},
			{
				id: `${MODEL_ROUTE_PROFILE_MODEL_PREFIX}codex-opus`,
				display_name: "Codex · opus",
				description: EXACT_FLOW,
			},
			{
				id: `${MODEL_ROUTE_PROFILE_MODEL_PREFIX}codex-sonnet`,
				display_name: "Codex · sonnet",
				description: EXACT_FLOW,
			},
			{
				id: `${MODEL_ROUTE_PROFILE_MODEL_PREFIX}codex-haiku[1m]`,
				display_name: "Codex · haiku",
				description: POOL_FLOW,
			},
		]);
		for (const id of ["codex-opus", "codex-sonnet", "codex-haiku"]) {
			expect(
				registry.hasPublicModelId(`${MODEL_ROUTE_PROFILE_MODEL_PREFIX}${id}`),
			).toBe(true);
		}
	});
});

describe("ModelRouteSessionRegistry", () => {
	it("routes an exact virtual model without requiring a session", () => {
		const configured = profile();
		const registry = new ModelRouteSessionRegistry([configured]);
		expect(
			resolveRequest(registry, {
				callerIdentity: null,
				requestModel: configured.publicModelId,
				sessionId: null,
				isSubagent: false,
			}),
		).toEqual({
			kind: "route",
			source: "explicit",
			profile: configured,
			generation: null,
		});
		expect(registry.size).toBe(0);
	});

	it("accepts legacy and hinted picker ids as one profile while discovering only the hint", () => {
		const [configured] = parseModelRouteProfiles(
			JSON.stringify([
				{
					id: "pro-primary-sol",
					displayName: "GPT-5.6 Sol · pro-primary",
					accountId: "df44bdf6-d646-45aa-b3d1-1b2b2cdbf774",
					logicalModel: "claude-opus-5",
					clientContextWindowHint: "1m",
				},
			]),
		);
		if (!configured) throw new Error("Expected the hinted route to parse");
		const registry = new ModelRouteSessionRegistry([configured]);

		for (const requestModel of [
			configured.publicModelId,
			configured.discoveryModelId,
		]) {
			expect(
				resolveRequest(registry, {
					callerIdentity: null,
					requestModel,
					sessionId: null,
					isSubagent: false,
				}),
			).toEqual({
				kind: "route",
				source: "explicit",
				profile: configured,
				generation: null,
			});
		}

		expect(registry.hasPublicModelId(`${configured.publicModelId}[2m]`)).toBe(
			false,
		);
		expect(registry.getDiscoveryModels()).toEqual([
			{
				id: configured.discoveryModelId,
				display_name: configured.displayName,
				description: EXACT_FLOW,
			},
		]);
	});

	it("binds an explicit route and inherits it for child-agent model overrides", () => {
		const configured = profile();
		const registry = new ModelRouteSessionRegistry([configured]);
		const input = {
			callerIdentity: "api-key:one",
			requestModel: configured.publicModelId,
			sessionId: "session-a",
			isSubagent: false,
		};
		const explicit = resolveRequest(registry, input);
		expect(registry.size).toBe(0);
		registry.commitExplicit(input, explicit);
		expect(explicit).toEqual({
			kind: "route",
			source: "explicit",
			profile: configured,
			generation: 1,
		});

		for (const requestModel of ["claude-sonnet-4-5", "claude-haiku-4-5"]) {
			expect(
				resolveRequest(registry, {
					callerIdentity: "api-key:one",
					requestModel,
					sessionId: "session-a",
					isSubagent: true,
				}),
			).toEqual({
				kind: "route",
				source: "inherited",
				profile: configured,
			});
		}
	});

	it("gives child inheritance precedence over configured profile ids", () => {
		const configured = profile();
		const [other] = parseModelRouteProfiles(
			JSON.stringify([
				{
					id: "other-route",
					displayName: "Other route",
					accountId: "other-account",
					logicalModel: "claude-fable-5",
					defaultEffort: "max",
				},
			]),
		);
		if (!other) throw new Error("Expected the second route profile to parse");
		const registry = new ModelRouteSessionRegistry([configured, other]);
		resolveAndCommit(registry, {
			callerIdentity: "caller",
			requestModel: configured.publicModelId,
			sessionId: "session",
			isSubagent: false,
		});

		expect(
			resolveRequest(registry, {
				callerIdentity: "caller",
				requestModel: other.publicModelId,
				sessionId: "session",
				isSubagent: true,
			}),
		).toEqual({ kind: "route", source: "inherited", profile: configured });
		expect(registry.size).toBe(1);
	});

	it("fails a configured child profile locally when no parent binding exists", () => {
		const configured = profile();
		const registry = new ModelRouteSessionRegistry([configured]);
		expect(
			resolveRequest(registry, {
				callerIdentity: "caller",
				requestModel: configured.publicModelId,
				sessionId: "session",
				isSubagent: true,
			}),
		).toEqual({ kind: "unavailable", reason: "unbound_child_profile" });
		expect(registry.size).toBe(0);
	});

	it("keeps a native root provisional until its accepted route commits", () => {
		const configured = profile();
		const registry = new ModelRouteSessionRegistry([configured]);
		const rootInput = {
			callerIdentity: "caller",
			sessionId: "session",
			isSubagent: false,
		};
		resolveAndCommit(registry, {
			...rootInput,
			requestModel: configured.publicModelId,
		});
		const nativeInput = { ...rootInput, requestModel: "claude-opus-5" };
		const generation = registry.beginRootIntent(nativeInput);
		const native = registry.resolve(nativeInput, generation);

		expect(
			resolveRequest(registry, {
				...rootInput,
				requestModel: "claude-sonnet-4-5",
				isSubagent: true,
			}),
		).toMatchObject({
			kind: "route",
			source: "inherited",
			profile: configured,
		});

		registry.commitNative(nativeInput, native, generation);
		expect(
			resolveRequest(registry, {
				...rootInput,
				requestModel: "claude-sonnet-4-5",
				isSubagent: true,
			}),
		).toEqual({ kind: "native" });
	});

	it("prevents an older explicit resolve from overwriting a newer explicit intent", () => {
		const configured = profile();
		const alternate = alternateProfile();
		const registry = new ModelRouteSessionRegistry([configured, alternate]);
		const baseInput = {
			callerIdentity: "caller",
			sessionId: "session",
			isSubagent: false,
		};
		const older = resolveRequest(registry, {
			...baseInput,
			requestModel: configured.publicModelId,
		});
		const newer = resolveRequest(registry, {
			...baseInput,
			requestModel: alternate.publicModelId,
		});

		expect(older).toMatchObject({ generation: 1 });
		expect(newer).toMatchObject({ generation: 2 });
		registry.commitExplicit(
			{ ...baseInput, requestModel: alternate.publicModelId },
			newer,
		);
		expect(registry.cancelRootIntent(baseInput, 1)).toBe(false);
		registry.commitExplicit(
			{ ...baseInput, requestModel: configured.publicModelId },
			older,
		);

		expect(
			resolveRequest(registry, {
				...baseInput,
				requestModel: "claude-sonnet-4-5",
				isSubagent: true,
			}),
		).toMatchObject({
			kind: "route",
			source: "inherited",
			profile: alternate,
		});
	});

	it("withdraws a rejected newer root reservation so an earlier valid root can commit", () => {
		const configured = profile();
		const alternate = alternateProfile();
		const registry = new ModelRouteSessionRegistry([configured, alternate]);
		const baseInput = {
			callerIdentity: "caller",
			sessionId: "withdraw-newer-root",
			isSubagent: false,
		};
		const earlierInput = {
			...baseInput,
			requestModel: configured.publicModelId,
		};
		const rejectedLaterInput = {
			...baseInput,
			requestModel: alternate.publicModelId,
		};
		const earlierIntent = registry.beginRootIntent(earlierInput);
		const rejectedLaterIntent = registry.beginRootIntent(rejectedLaterInput);

		expect(
			registry.cancelRootIntent(rejectedLaterInput, rejectedLaterIntent),
		).toBe(true);
		const earlier = registry.resolve(earlierInput, earlierIntent);
		registry.commitExplicit(earlierInput, earlier);

		expect(
			resolveRequest(registry, {
				...baseInput,
				requestModel: "claude-sonnet-4-5",
				isSubagent: true,
			}),
		).toMatchObject({
			kind: "route",
			source: "inherited",
			profile: configured,
		});
	});

	it("drops the oldest of three pending roots while preserving two-entry rollback", () => {
		const configured = profile();
		const alternate = alternateProfile();
		const registry = new ModelRouteSessionRegistry([configured, alternate]);
		const root = {
			callerIdentity: "caller",
			sessionId: "three-pending-roots",
			isSubagent: false,
		};
		const firstInput = { ...root, requestModel: configured.publicModelId };
		const secondInput = { ...root, requestModel: alternate.publicModelId };
		const thirdInput = { ...root, requestModel: configured.publicModelId };
		const first = registry.beginRootIntent(firstInput);
		const second = registry.beginRootIntent(secondInput);
		const third = registry.beginRootIntent(thirdInput);

		expect(registry.cancelRootIntent(thirdInput, third)).toBe(true);
		const staleFirst = registry.resolve(firstInput, first);
		const survivingSecond = registry.resolve(secondInput, second);
		registry.commitExplicit(firstInput, staleFirst);
		registry.commitExplicit(secondInput, survivingSecond);

		expect(
			resolveRequest(registry, {
				...root,
				requestModel: "claude-sonnet-4-5",
				isSubagent: true,
			}),
		).toMatchObject({
			kind: "route",
			source: "inherited",
			profile: alternate,
		});
	});

	it("prunes each pending root at its own TTL boundary", () => {
		const configured = profile();
		const alternate = alternateProfile();
		const clock = makeClock();
		const registry = new ModelRouteSessionRegistry([configured, alternate], {
			ttlMs: 1_000,
			now: clock.now,
		});
		const root = {
			callerIdentity: "caller",
			sessionId: "per-entry-intent-ttl",
			isSubagent: false,
		};
		const expiredInput = { ...root, requestModel: configured.publicModelId };
		const freshInput = { ...root, requestModel: alternate.publicModelId };
		const expired = registry.beginRootIntent(expiredInput);
		clock.advance(500);
		const fresh = registry.beginRootIntent(freshInput);
		clock.advance(500);

		expect(registry.cancelRootIntent(freshInput, fresh)).toBe(true);
		const staleExpired = registry.resolve(expiredInput, expired);
		registry.commitExplicit(expiredInput, staleExpired);
		expect(
			resolveRequest(registry, {
				...root,
				requestModel: "claude-sonnet-4-5",
				isSubagent: true,
			}),
		).toEqual({ kind: "native" });
	});

	it("withdraws an older reservation without disturbing a later root", () => {
		const configured = profile();
		const alternate = alternateProfile();
		const registry = new ModelRouteSessionRegistry([configured, alternate]);
		const baseInput = {
			callerIdentity: "caller",
			sessionId: "do-not-revive-older-root",
			isSubagent: false,
		};
		const earlierInput = {
			...baseInput,
			requestModel: configured.publicModelId,
		};
		const laterInput = {
			...baseInput,
			requestModel: alternate.publicModelId,
		};
		const earlierIntent = registry.beginRootIntent(earlierInput);
		const laterIntent = registry.beginRootIntent(laterInput);

		expect(registry.cancelRootIntent(earlierInput, earlierIntent)).toBe(true);
		const later = registry.resolve(laterInput, laterIntent);
		registry.commitExplicit(laterInput, later);

		expect(
			resolveRequest(registry, {
				...baseInput,
				requestModel: "claude-sonnet-4-5",
				isSubagent: true,
			}),
		).toMatchObject({
			kind: "route",
			source: "inherited",
			profile: alternate,
		});
	});

	it("keeps a withdrawn older reservation withdrawn when the newer root aborts", () => {
		const configured = profile();
		const alternate = alternateProfile();
		const registry = new ModelRouteSessionRegistry([configured, alternate]);
		const baseInput = {
			callerIdentity: "caller",
			sessionId: "withdrawn-helper-stays-withdrawn",
			isSubagent: false,
		};
		const helperInput = {
			...baseInput,
			requestModel: configured.publicModelId,
		};
		const abortedRootInput = {
			...baseInput,
			requestModel: alternate.publicModelId,
		};
		// A helper withdraws at classification while a newer root still holds the
		// newest reservation; that root then terminates before it commits.
		const helperIntent = registry.beginRootIntent(helperInput);
		const abortedRootIntent = registry.beginRootIntent(abortedRootInput);
		registry.cancelRootIntent(helperInput, helperIntent);
		registry.cancelRootIntent(abortedRootInput, abortedRootIntent);

		const helper = registry.resolve(helperInput, helperIntent);
		expect(helper).toMatchObject({ kind: "route", generation: null });
		registry.commitExplicit(helperInput, helper);

		expect(
			resolveRequest(registry, {
				...baseInput,
				requestModel: "claude-sonnet-4-5",
				isSubagent: true,
			}),
		).toEqual({ kind: "native" });
	});

	it("prevents an older explicit resolve from resurrecting after a newer native clear", () => {
		const configured = profile();
		const alternate = alternateProfile();
		const registry = new ModelRouteSessionRegistry([configured, alternate]);
		const baseInput = {
			callerIdentity: "caller",
			sessionId: "session",
			isSubagent: false,
		};
		resolveAndCommit(registry, {
			...baseInput,
			requestModel: configured.publicModelId,
		});
		const pending = resolveRequest(registry, {
			...baseInput,
			requestModel: alternate.publicModelId,
		});
		expect(pending).toMatchObject({ generation: 2 });
		const nativeInput = {
			...baseInput,
			requestModel: "claude-opus-5",
		};
		const nativeGeneration = registry.beginRootIntent(nativeInput);
		const native = registry.resolve(nativeInput, nativeGeneration);
		expect(native).toEqual({ kind: "native" });
		registry.commitNative(nativeInput, native, nativeGeneration);
		expect(registry.cancelRootIntent(baseInput, 2)).toBe(false);

		registry.commitExplicit(
			{ ...baseInput, requestModel: alternate.publicModelId },
			pending,
		);
		expect(
			resolveRequest(registry, {
				...baseInput,
				requestModel: "claude-sonnet-4-5",
				isSubagent: true,
			}),
		).toEqual({ kind: "native" });
	});

	it("orders root intent by reservation when a newer native resolve finishes first", () => {
		const configured = profile();
		const registry = new ModelRouteSessionRegistry([configured]);
		const baseInput = {
			callerIdentity: "caller",
			sessionId: "inverted-native-session",
			isSubagent: false,
		};
		const explicitInput = {
			...baseInput,
			requestModel: configured.publicModelId,
		};
		const nativeInput = {
			...baseInput,
			requestModel: "claude-opus-5",
		};
		const olderExplicit = registry.beginRootIntent(explicitInput);
		const newerNative = registry.beginRootIntent(nativeInput);

		expect(resolveRequest(registry, nativeInput, newerNative)).toEqual({
			kind: "native",
		});
		const staleExplicit = resolveRequest(
			registry,
			explicitInput,
			olderExplicit,
		);
		registry.commitExplicit(explicitInput, staleExplicit);

		expect(
			resolveRequest(
				registry,
				{
					...baseInput,
					requestModel: "claude-sonnet-4-5",
					isSubagent: true,
				},
				null,
			),
		).toEqual({ kind: "native" });
	});

	it("does not let an older native resolve clear a newer explicit intent", () => {
		const configured = profile();
		const alternate = alternateProfile();
		const registry = new ModelRouteSessionRegistry([configured, alternate]);
		const baseInput = {
			callerIdentity: "caller",
			sessionId: "inverted-explicit-session",
			isSubagent: false,
		};
		const nativeInput = {
			...baseInput,
			requestModel: "claude-opus-5",
		};
		const explicitInput = {
			...baseInput,
			requestModel: alternate.publicModelId,
		};
		const olderNative = registry.beginRootIntent(nativeInput);
		const newerExplicit = registry.beginRootIntent(explicitInput);

		const explicit = resolveRequest(registry, explicitInput, newerExplicit);
		registry.commitExplicit(explicitInput, explicit);
		expect(resolveRequest(registry, nativeInput, olderNative)).toEqual({
			kind: "native",
		});

		expect(
			resolveRequest(
				registry,
				{
					...baseInput,
					requestModel: "claude-sonnet-4-5",
					isSubagent: true,
				},
				null,
			),
		).toMatchObject({
			kind: "route",
			source: "inherited",
			profile: alternate,
		});
	});

	it("fails a pending commit closed when its intent watermark is evicted", () => {
		const configured = profile();
		const registry = new ModelRouteSessionRegistry([configured], {
			maxEntries: 1,
		});
		const pendingInput = {
			callerIdentity: "caller",
			requestModel: configured.publicModelId,
			sessionId: "evicted-pending-session",
			isSubagent: false,
		};
		const pendingIntent = registry.beginRootIntent(pendingInput);
		const pending = resolveRequest(registry, pendingInput, pendingIntent);

		const pressureInput = {
			callerIdentity: "caller",
			requestModel: "claude-opus-5",
			sessionId: "unrelated-native-session",
			isSubagent: false,
		};
		const pressureIntent = registry.beginRootIntent(pressureInput);
		expect(resolveRequest(registry, pressureInput, pressureIntent)).toEqual({
			kind: "native",
		});
		registry.commitExplicit(pendingInput, pending);

		expect(
			resolveRequest(
				registry,
				{
					...pendingInput,
					requestModel: "claude-sonnet-4-5",
					isSubagent: true,
				},
				null,
			),
		).toEqual({ kind: "native" });
	});

	it("fails a pending commit closed when its intent watermark expires", () => {
		const configured = profile();
		const clock = makeClock();
		const registry = new ModelRouteSessionRegistry([configured], {
			ttlMs: 1_000,
			now: clock.now,
		});
		const input = {
			callerIdentity: "caller",
			requestModel: configured.publicModelId,
			sessionId: "expired-watermark-session",
			isSubagent: false,
		};
		const intent = registry.beginRootIntent(input);
		const pending = resolveRequest(registry, input, intent);
		clock.advance(1_000);
		registry.commitExplicit(input, pending);

		expect(
			resolveRequest(
				registry,
				{
					...input,
					requestModel: "claude-sonnet-4-5",
					isSubagent: true,
				},
				null,
			),
		).toEqual({ kind: "native" });
	});

	it("does not evict a live binding for an uncommitted explicit selection", () => {
		const configured = profile();
		const alternate = alternateProfile();
		const registry = new ModelRouteSessionRegistry([configured, alternate], {
			maxEntries: 1,
		});
		resolveAndCommit(registry, {
			callerIdentity: "caller",
			requestModel: configured.publicModelId,
			sessionId: "admitted-session",
			isSubagent: false,
		});

		const failedInput = {
			callerIdentity: "caller",
			requestModel: alternate.publicModelId,
			sessionId: "failed-session",
			isSubagent: false,
		};
		const failedIntent = registry.beginRootIntent(failedInput);
		expect(resolveRequest(registry, failedInput, failedIntent)).toMatchObject({
			kind: "route",
			source: "explicit",
			profile: alternate,
		});

		expect(registry.size).toBe(1);
		expect(
			resolveRequest(registry, {
				callerIdentity: "caller",
				requestModel: "claude-sonnet-4-5",
				sessionId: "admitted-session",
				isSubagent: true,
			}),
		).toMatchObject({
			kind: "route",
			source: "inherited",
			profile: configured,
		});
	});

	it("does not let children advance, commit, replace, or clear root intent", () => {
		const configured = profile();
		const alternate = alternateProfile();
		const registry = new ModelRouteSessionRegistry([configured, alternate]);
		const rootInput = {
			callerIdentity: "caller",
			sessionId: "session",
			isSubagent: false,
		};
		resolveAndCommit(registry, {
			...rootInput,
			requestModel: configured.publicModelId,
		});
		const pendingRoot = resolveRequest(registry, {
			...rootInput,
			requestModel: alternate.publicModelId,
		});

		const childExplicit = resolveRequest(registry, {
			...rootInput,
			requestModel: alternate.publicModelId,
			isSubagent: true,
		});
		expect(childExplicit).toMatchObject({
			kind: "route",
			source: "inherited",
			profile: configured,
		});
		registry.commitExplicit(
			{
				...rootInput,
				requestModel: alternate.publicModelId,
				isSubagent: true,
			},
			pendingRoot,
		);
		expect(
			resolveRequest(registry, {
				...rootInput,
				requestModel: "claude-opus-5",
				isSubagent: true,
			}),
		).toMatchObject({ profile: configured, source: "inherited" });

		registry.commitExplicit(
			{ ...rootInput, requestModel: alternate.publicModelId },
			pendingRoot,
		);
		expect(
			resolveRequest(registry, {
				...rootInput,
				requestModel: "claude-haiku-4-5",
				isSubagent: true,
			}),
		).toMatchObject({ profile: alternate, source: "inherited" });
	});

	it("expires root intent before a delayed commit", () => {
		const configured = profile();
		const clock = makeClock();
		const registry = new ModelRouteSessionRegistry([configured], {
			ttlMs: 1_000,
			now: clock.now,
		});
		const input = {
			callerIdentity: "caller",
			requestModel: configured.publicModelId,
			sessionId: "session",
			isSubagent: false,
		};
		const pending = resolveRequest(registry, input);
		clock.advance(1_000);
		registry.commitExplicit(input, pending);

		expect(
			resolveRequest(registry, {
				...input,
				requestModel: "claude-sonnet-4-5",
				isSubagent: true,
			}),
		).toEqual({ kind: "native" });
	});

	it("does not let unrelated native roots evict a live intent watermark", () => {
		const configured = profile();
		const registry = new ModelRouteSessionRegistry([configured], {
			maxEntries: 2,
		});
		const pendingInput = {
			callerIdentity: "caller",
			requestModel: configured.publicModelId,
			sessionId: "older-session",
			isSubagent: false,
		};
		const pending = resolveRequest(registry, pendingInput);
		resolveRequest(registry, {
			callerIdentity: "caller",
			requestModel: "claude-opus-5",
			sessionId: "newer-session",
			isSubagent: false,
		});
		registry.commitExplicit(pendingInput, pending);

		expect(
			resolveRequest(registry, {
				...pendingInput,
				requestModel: "claude-sonnet-4-5",
				isSubagent: true,
			}),
		).toMatchObject({
			kind: "route",
			source: "inherited",
			profile: configured,
		});
	});

	it("does not let unrelated native roots consume capacity or evict a live binding", () => {
		const configured = profile();
		const registry = new ModelRouteSessionRegistry([configured], {
			maxEntries: 1,
		});
		resolveAndCommit(registry, {
			callerIdentity: "pinned-caller",
			requestModel: configured.publicModelId,
			sessionId: "pinned-session",
			isSubagent: false,
		});

		for (const sessionId of ["native-one", "native-two", "native-three"]) {
			expect(
				resolveRequest(registry, {
					callerIdentity: "ordinary-caller",
					requestModel: "claude-opus-5",
					sessionId,
					isSubagent: false,
				}),
			).toEqual({ kind: "native" });
		}

		expect(registry.size).toBe(1);
		expect(
			resolveRequest(registry, {
				callerIdentity: "pinned-caller",
				requestModel: "claude-sonnet-4-5",
				sessionId: "pinned-session",
				isSubagent: true,
			}),
		).toMatchObject({
			kind: "route",
			source: "inherited",
			profile: configured,
		});
	});

	it("orders unseen and expired native roots without creating bindings", () => {
		const configured = profile();
		const clock = makeClock();
		const registry = new ModelRouteSessionRegistry([configured], {
			ttlMs: 1_000,
			now: clock.now,
		});
		const expired = resolveRequest(registry, {
			callerIdentity: "caller",
			requestModel: configured.publicModelId,
			sessionId: "expired-session",
			isSubagent: false,
		});
		expect(expired).toMatchObject({ generation: 1 });
		clock.advance(1_000);

		for (const sessionId of ["unseen-session", "expired-session"]) {
			expect(
				resolveRequest(registry, {
					callerIdentity: "caller",
					requestModel: "claude-opus-5",
					sessionId,
					isSubagent: false,
				}),
			).toEqual({ kind: "native" });
		}

		expect(
			resolveRequest(registry, {
				callerIdentity: "caller",
				requestModel: configured.publicModelId,
				sessionId: "new-session",
				isSubagent: false,
			}),
		).toMatchObject({ generation: 4 });
	});

	it("isolates bindings by authenticated caller identity", () => {
		const configured = profile();
		const registry = new ModelRouteSessionRegistry([configured]);
		resolveAndCommit(registry, {
			callerIdentity: "caller-a",
			requestModel: configured.publicModelId,
			sessionId: "shared-session",
			isSubagent: false,
		});
		expect(
			resolveRequest(registry, {
				callerIdentity: "caller-b",
				requestModel: "claude-sonnet-4-5",
				sessionId: "shared-session",
				isSubagent: true,
			}),
		).toEqual({ kind: "native" });
	});

	it("expires bindings at the TTL boundary", () => {
		const configured = profile();
		const clock = makeClock();
		const registry = new ModelRouteSessionRegistry([configured], {
			ttlMs: 1_000,
			now: clock.now,
		});
		resolveAndCommit(registry, {
			callerIdentity: "caller",
			requestModel: configured.publicModelId,
			sessionId: "session",
			isSubagent: false,
		});
		clock.advance(1_000);
		expect(
			resolveAndCommit(registry, {
				callerIdentity: "caller",
				requestModel: "claude-sonnet-4-5",
				sessionId: "session",
				isSubagent: true,
			}),
		).toEqual({ kind: "native" });
		expect(registry.size).toBe(0);
	});

	it("can inspect inherited bindings without extending their TTL", () => {
		const configured = profile();
		const clock = makeClock();
		const registry = new ModelRouteSessionRegistry([configured], {
			ttlMs: 1_000,
			now: clock.now,
		});
		const root = {
			callerIdentity: "caller",
			requestModel: configured.publicModelId,
			sessionId: "session",
			isSubagent: false,
		};
		const child = {
			callerIdentity: "caller",
			requestModel: "claude-sonnet-4-5",
			sessionId: "session",
			isSubagent: true,
		};
		resolveAndCommit(registry, root);
		clock.advance(999);

		expect(
			registry.resolve(child, null, { touchInheritedBinding: false }),
		).toMatchObject({
			kind: "route",
			source: "inherited",
			profile: configured,
		});
		clock.advance(1);

		expect(resolveRequest(registry, child, null)).toEqual({ kind: "native" });
		expect(registry.size).toBe(0);
	});

	it("evicts the oldest binding when the entry cap is reached", () => {
		const configured = profile();
		const clock = makeClock();
		const registry = new ModelRouteSessionRegistry([configured], {
			maxEntries: 2,
			now: clock.now,
		});
		for (const sessionId of ["one", "two", "three"]) {
			resolveAndCommit(registry, {
				callerIdentity: "caller",
				requestModel: configured.publicModelId,
				sessionId,
				isSubagent: false,
			});
			clock.advance(1);
		}
		expect(registry.size).toBe(2);
		expect(
			resolveRequest(registry, {
				callerIdentity: "caller",
				requestModel: "claude-sonnet-4-5",
				sessionId: "one",
				isSubagent: true,
			}),
		).toEqual({ kind: "native" });
		expect(
			resolveRequest(registry, {
				callerIdentity: "caller",
				requestModel: "claude-sonnet-4-5",
				sessionId: "two",
				isSubagent: true,
			}),
		).toMatchObject({ kind: "route", source: "inherited" });
	});

	it("tracks exclusive accounts as profile-only across versioned exact profiles", () => {
		const [boundedV1, boundedV2, ordinary] = parseModelRouteProfiles(
			JSON.stringify([
				{
					id: "bounded-v1",
					displayName: "Bounded v1",
					accountId: "mac-studio",
					logicalModel: "claude-fable-5",
					exclusiveAccount: true,
				},
				{
					id: "bounded-v2",
					displayName: "Bounded v2",
					accountId: "mac-studio",
					logicalModel: "claude-fable-5",
					exclusiveAccount: true,
				},
				{
					id: "ordinary-route",
					displayName: "Ordinary route",
					accountId: "ordinary-account",
					logicalModel: "claude-fable-5",
				},
			]),
		);
		if (!boundedV1 || !boundedV2 || !ordinary) {
			throw new Error("Expected registry profiles to parse");
		}
		const registry = new ModelRouteSessionRegistry([
			boundedV1,
			boundedV2,
			ordinary,
		]);

		expect(registry.isProfileOnlyAccount("mac-studio")).toBe(true);
		expect(registry.isProfileOnlyAccount("ordinary-account")).toBe(false);
		expect(registry.isProfileOnlyAccount("unknown-account")).toBe(false);
		expect(registry.isExactProfileAccount(boundedV1, "mac-studio")).toBe(true);
		expect(registry.isExactProfileAccount(boundedV2, "mac-studio")).toBe(true);
		expect(registry.isExactProfileAccount(ordinary, "mac-studio")).toBe(false);
		expect(
			registry.isExactProfileRouteForAccount("bounded-v1", "mac-studio"),
		).toBe(true);
		expect(
			registry.isExactProfileRouteForAccount("ordinary-route", "mac-studio"),
		).toBe(false);
		expect(
			registry.isExactProfileRouteForAccount("unknown-route", "mac-studio"),
		).toBe(false);
	});
});

describe("describeModelRouteProfileFlow", () => {
	const base = {
		displayName: "Route",
		logicalModel: "claude-opus-5",
		expectedProvider: "codex",
		description: "operator-secret-note",
	};
	const kinds: Array<[string, Record<string, unknown>, string]> = [
		["exact", { id: "a", accountId: "acct-secret" }, EXACT_FLOW],
		[
			"bounded exact",
			{
				id: "b",
				accountId: "acct-secret",
				contextWindow: 272_000,
				maxOutputTokens: 32_000,
			},
			BOUNDED_FLOW,
		],
		[
			"capability pool",
			{ id: "c", selection: "capability", expectedPhysicalModel: "gpt-x" },
			POOL_FLOW,
		],
		[
			"catalog-role pool",
			{
				id: "d",
				selection: "capability",
				physicalModelPolicy: "catalog-role",
			},
			POOL_FLOW,
		],
		[
			"catalog-role exact",
			{
				id: "e",
				accountId: "acct-secret",
				physicalModelPolicy: "catalog-role",
			},
			EXACT_FLOW,
		],
	];

	it.each(
		kinds,
	)("describes a %s profile from its kind only", (_kind, extra, expected) => {
		const [parsed] = parseModelRouteProfiles(
			JSON.stringify([{ ...base, ...extra }]),
		);
		if (!parsed) throw new Error("Expected the profile to parse");
		expect(describeModelRouteProfileFlow(parsed)).toBe(expected);
		const [discovered] = new ModelRouteSessionRegistry([
			parsed,
		]).getDiscoveryModels();
		expect(discovered?.description).toBe(expected);
		const text = discovered?.description ?? "";
		expect(text.length).toBeLessThanOrEqual(100);
		expect(text).not.toMatch(/[\r\n<]/);
		for (const secret of [
			"operator-secret-note",
			"acct-secret",
			"claude-opus-5",
			"gpt-x",
			"catalog-role",
		]) {
			expect(JSON.stringify(discovered)).not.toContain(secret);
		}
	});

	it("leads with the account a live row runs on, on one line within Claude Code's 100 characters", () => {
		const [exact] = parseModelRouteProfiles(
			JSON.stringify([{ ...base, id: "a", accountId: "acct-secret" }]),
		);
		if (!exact) throw new Error("Expected the profile to parse");
		expect(describeModelRouteProfileFlow(exact, "max-primary-bros")).toBe(
			"max-primary-bros only · subagents too · no fallback",
		);
		const long = describeModelRouteProfileFlow(
			exact,
			`max\r\n\t${"x".repeat(200)}`,
		);
		expect(long.length).toBeLessThanOrEqual(100);
		expect(long).not.toMatch(/[\r\n\t]/);
		expect(long.startsWith("max x")).toBe(true);
		expect(long.endsWith("…")).toBe(true);

		// An emoji straddling the cut is dropped whole, never split in half.
		const emoji = describeModelRouteProfileFlow(exact, `${"a".repeat(98)}😀`);
		expect(emoji).toBe(`${"a".repeat(98)}…`);
		expect(emoji).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
	});
});

describe("ModelRouteSessionRegistry stored bindings (#1135)", () => {
	const caller = apiKeyRouteCallerIdentity("key-1");
	const STOCK = "claude-sonnet-4-5";
	const at = (sessionId: string, callerIdentity = caller) => ({
		callerIdentity,
		sessionId,
	});
	const root = (requestModel: string, sessionId = "session") => ({
		...at(sessionId),
		requestModel,
		isSubagent: false,
	});
	const child = (requestModel = STOCK, sessionId = "session") => ({
		...root(requestModel, sessionId),
		isSubagent: true,
	});
	/** The table: newest `touchedAt` wins, as ModelRouteBindingRepository writes it. */
	function makeStore() {
		const rows = new Map<string, ModelRouteStoredBinding>();
		const reads: string[] = [];
		const writes: ModelRouteStoredBinding[] = [];
		const store: ModelRouteBindingStore = {
			loadModelRouteBinding: async (apiKeyId, sessionId) => {
				reads.push(`${apiKeyId}/${sessionId}`);
				return rows.get(`${apiKeyId}/${sessionId}`) ?? null;
			},
			saveModelRouteBinding: async (apiKeyId, sessionId, binding) => {
				writes.push(binding);
				const key = `${apiKeyId}/${sessionId}`;
				const held = rows.get(key);
				if (!held || binding.touchedAt >= held.touchedAt)
					rows.set(key, binding);
			},
		};
		return { store, rows, reads, writes };
	}
	const chooseNative = (registry: ModelRouteSessionRegistry) => {
		const input = root(STOCK);
		const intent = registry.beginRootIntent(input);
		registry.commitNative(input, registry.resolve(input, intent), intent);
	};

	it("gives a new process the route the last one chose", async () => {
		const configured = profile();
		const { store, reads } = makeStore();
		const clock = makeClock(10_000);
		const options = { store, now: clock.now };
		resolveAndCommit(
			new ModelRouteSessionRegistry([configured], options),
			root(configured.publicModelId),
		);

		const next = new ModelRouteSessionRegistry([configured], options);
		await next.loadBinding(at("session"));
		for (const model of [STOCK, configured.publicModelId])
			expect(resolveRequest(next, child(model))).toEqual({
				kind: "route",
				source: "inherited",
				profile: configured,
			});
		// Read once per process, not once per request.
		expect(next.loadBinding(at("session"))).toBeNull();
		expect(reads).toEqual(["key-1/session"]);
	});

	it("keeps a switch back to a native model through a restart", async () => {
		const configured = profile();
		const { store, rows } = makeStore();
		const clock = makeClock(10_000);
		const options = { store, now: clock.now };
		const first = new ModelRouteSessionRegistry([configured], options);
		await first.loadBinding(at("session"));
		resolveAndCommit(first, root(configured.publicModelId));
		clock.advance(1);
		chooseNative(first);
		expect(rows.get("key-1/session")).toEqual({
			routeProfileId: null,
			touchedAt: 10_001,
		});

		const next = new ModelRouteSessionRegistry([configured], options);
		await next.loadBinding(at("session"));
		expect(resolveRequest(next, child())).toEqual({ kind: "native" });
	});

	it("writes nothing for a session that never leaves native models", async () => {
		const { store, writes } = makeStore();
		const registry = new ModelRouteSessionRegistry([profile()], { store });
		await registry.loadBinding(at("session"));
		chooseNative(registry);
		chooseNative(registry);
		expect(writes).toEqual([]);
	});

	it("re-stores a route in use every sixtieth of the TTL, so it expires on schedule", async () => {
		const configured = profile();
		const { store, writes } = makeStore();
		const clock = makeClock(10_000);
		const options = { store, now: clock.now, ttlMs: 60_000 };
		const registry = new ModelRouteSessionRegistry([configured], options);
		resolveAndCommit(registry, root(configured.publicModelId));
		clock.advance(999);
		resolveRequest(registry, child());
		expect(writes).toHaveLength(1);
		clock.advance(1);
		resolveRequest(registry, child());
		expect(writes.map((write) => write.touchedAt)).toEqual([10_000, 11_000]);

		const load = async () => {
			const next = new ModelRouteSessionRegistry([configured], options);
			await next.loadBinding(at("session"));
			return resolveRequest(next, child()).kind;
		};
		clock.advance(59_999);
		expect(await load()).toBe("route");
		// That read refreshed the route, so its TTL starts again from there.
		clock.advance(60_000);
		expect(await load()).toBe("native");
	});

	it("never lets a slow read undo what live traffic chose meanwhile", async () => {
		const configured = profile();
		const alternate = alternateProfile();
		for (const choose of ["native", "alternate"] as const) {
			let deliver!: (row: ModelRouteStoredBinding) => void;
			const registry = new ModelRouteSessionRegistry([configured, alternate], {
				loadBudgetMs: 1,
				store: {
					loadModelRouteBinding: () =>
						new Promise((resolve) => {
							deliver = resolve;
						}),
					saveModelRouteBinding: async () => {},
				},
			});
			// The budget lets the request go on before the row arrives.
			await registry.loadBinding(at("session"));
			if (choose === "native") chooseNative(registry);
			else resolveAndCommit(registry, root(alternate.publicModelId));
			deliver({ routeProfileId: configured.id, touchedAt: Date.now() });
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(resolveRequest(registry, child())).toEqual(
				choose === "native"
					? { kind: "native" }
					: { kind: "route", source: "inherited", profile: alternate },
			);
		}
	});

	it("still installs a row that arrives after the budget", async () => {
		const configured = profile();
		let deliver!: (row: ModelRouteStoredBinding) => void;
		const registry = new ModelRouteSessionRegistry([configured], {
			loadBudgetMs: 1,
			store: {
				loadModelRouteBinding: () =>
					new Promise((resolve) => {
						deliver = resolve;
					}),
				saveModelRouteBinding: async () => {},
			},
		});
		await registry.loadBinding(at("session"));
		expect(resolveRequest(registry, child())).toEqual({ kind: "native" });
		deliver({ routeProfileId: configured.id, touchedAt: Date.now() });
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(resolveRequest(registry, child()).kind).toBe("route");
	});

	it("shares one read between concurrent requests and retries a failed one", async () => {
		const configured = profile();
		let calls = 0;
		const registry = new ModelRouteSessionRegistry([configured], {
			store: {
				loadModelRouteBinding: async () => {
					calls += 1;
					if (calls === 1) throw new Error("disk I/O error");
					return { routeProfileId: configured.id, touchedAt: Date.now() };
				},
				saveModelRouteBinding: async () => {},
			},
		});
		await Promise.all([
			registry.loadBinding(at("session")),
			registry.loadBinding(at("session")),
		]);
		expect(calls).toBe(1);
		expect(resolveRequest(registry, child())).toEqual({ kind: "native" });
		await registry.loadBinding(at("session"));
		expect(resolveRequest(registry, child()).kind).toBe("route");
	});

	it("writes a choice again after its write failed", async () => {
		const configured = profile();
		const saved: Array<string | null> = [];
		const registry = new ModelRouteSessionRegistry([configured], {
			store: {
				loadModelRouteBinding: async () => null,
				saveModelRouteBinding: async (_key, _session, binding) => {
					saved.push(binding.routeProfileId);
					if (saved.length === 1) throw new Error("database is locked");
				},
			},
		});
		resolveAndCommit(registry, root(configured.publicModelId));
		await new Promise((resolve) => setTimeout(resolve, 0));
		resolveRequest(registry, child());
		resolveRequest(registry, child());
		expect(saved).toEqual([configured.id, configured.id]);
	});

	it("neither reads nor writes for a caller without an API key, or with no profiles", () => {
		const configured = profile();
		const { store, reads, writes } = makeStore();
		const registry = new ModelRouteSessionRegistry([configured], { store });
		expect(registry.loadBinding(at("session", "digest"))).toBeNull();
		resolveAndCommit(registry, {
			...root(configured.publicModelId),
			callerIdentity: "digest",
		});
		expect(
			new ModelRouteSessionRegistry([], { store }).loadBinding(at("session")),
		).toBeNull();
		expect({ reads, writes }).toEqual({ reads: [], writes: [] });
	});

	it("follows a renamed profile and leaves a deleted one unbound", async () => {
		const [renamed] = parseModelRouteProfiles(
			JSON.stringify([
				{
					id: "ai-gateway-chat",
					displayName: "Local gateway chat",
					accountId: "gateway-account",
					logicalModel: "claude-opus-5",
					aliases: ["glm-5-3-flash"],
				},
			]),
		);
		if (!renamed) throw new Error("Expected the aliased route to parse");
		const { store, rows } = makeStore();
		const touchedAt = Date.now();
		rows.set("key-1/old-name", { routeProfileId: "glm-5-3-flash", touchedAt });
		rows.set("key-1/deleted", { routeProfileId: "retired", touchedAt });
		const registry = new ModelRouteSessionRegistry([renamed], { store });
		await registry.loadBinding(at("old-name"));
		await registry.loadBinding(at("deleted"));
		expect(resolveRequest(registry, child(STOCK, "old-name"))).toEqual({
			kind: "route",
			source: "inherited",
			profile: renamed,
		});
		expect(
			resolveRequest(registry, child(renamed.publicModelId, "deleted")),
		).toEqual({ kind: "unavailable", reason: "unbound_child_profile" });
	});
});

describe("parseModelRouteProfiles family names", () => {
	const exactAnthropic = {
		displayName: "Opus · CVP primary",
		accountId: "max-primary-id",
		expectedProvider: "anthropic",
	};

	it("resolves a bare family name on an exact profile to the router's latest model in that family", () => {
		const parsed = parseModelRouteProfiles(
			JSON.stringify([
				{ ...exactAnthropic, id: "cvp-opus", logicalModel: "opus" },
				{ ...exactAnthropic, id: "cvp-fable", logicalModel: " Fable " },
				{ ...exactAnthropic, id: "cvp-sonnet", logicalModel: "SONNET" },
				{ ...exactAnthropic, id: "cvp-haiku", logicalModel: "haiku" },
			]),
		);
		expect(parsed.map((configured) => configured.logicalModel)).toEqual([
			LATEST_OPUS_MODEL,
			LATEST_FABLE_MODEL,
			LATEST_SONNET_MODEL,
			LATEST_HAIKU_MODEL,
		]);
	});

	it("resolves a bare mythos to the router's latest Mythos, a family only a route profile can name", () => {
		const parsed = parseModelRouteProfiles(
			JSON.stringify([
				{ ...exactAnthropic, id: "cvp-mythos", logicalModel: "mythos" },
				{ ...exactAnthropic, id: "cvp-mythos-cased", logicalModel: " Mythos " },
			]),
		);
		expect(parsed.map((configured) => configured.logicalModel)).toEqual([
			LATEST_MYTHOS_MODEL,
			LATEST_MYTHOS_MODEL,
		]);
	});

	it("resolves a family name on an exact capability pool too", () => {
		const [configured] = parseModelRouteProfiles(
			JSON.stringify([
				{
					id: "gateway-pool",
					displayName: "Gateway pool",
					selection: "capability",
					logicalModel: "sonnet",
					expectedProvider: "openai-compatible",
					expectedPhysicalModel: "chat",
				},
			]),
		);
		expect(configured?.logicalModel).toBe(LATEST_SONNET_MODEL);
	});

	it("rejects a bare mythos on a capability pool, which would spread it across every account of the provider", () => {
		expect(() =>
			parseModelRouteProfiles(
				JSON.stringify([
					{
						id: "mythos-pool",
						displayName: "Mythos pool",
						selection: "capability",
						logicalModel: "mythos",
						expectedProvider: "anthropic",
						expectedPhysicalModel: "claude-mythos-5-2",
					},
				]),
			),
		).toThrow("profile 0 logicalModel mythos requires an accountId");
	});

	it("keeps a concrete, major-version or non-Claude model id exactly as written", () => {
		const written = [
			"claude-opus-5-5",
			"claude-opus-5",
			"claude-mythos-5-2",
			"opus-latest",
			"grok-4",
		];
		const parsed = parseModelRouteProfiles(
			JSON.stringify(
				written.map((logicalModel, index) => ({
					...exactAnthropic,
					id: `written-${index}`,
					logicalModel,
				})),
			),
		);
		expect(parsed.map((configured) => configured.logicalModel)).toEqual(
			written,
		);
	});

	it("leaves a catalog-following profile's family signal alone", () => {
		const parsed = parseModelRouteProfiles(
			JSON.stringify([
				{
					id: "codex-opus-role",
					displayName: "Codex pool · opus role",
					selection: "capability",
					logicalModel: "opus",
					expectedProvider: "codex",
					physicalModelPolicy: "catalog-role",
				},
				{
					id: "codex-sol-line",
					displayName: "Codex pool · Sol line",
					selection: "capability",
					logicalModel: "claude-sonnet-5",
					expectedProvider: "codex",
					physicalModelPolicy: "line",
					line: "gpt-sol",
				},
			]),
		);
		expect(parsed.map((configured) => configured.logicalModel)).toEqual([
			"opus",
			"claude-sonnet-5",
		]);
	});
});

describe("ModelRouteSessionRegistry.setProfiles (#971)", () => {
	const ACCOUNT_A = "aaaaaaaa-0000-4000-8000-000000000001";
	const ACCOUNT_B = "bbbbbbbb-0000-4000-8000-000000000002";
	const lanes = (...entries: Record<string, unknown>[]) =>
		parseModelRouteProfiles(JSON.stringify(entries));
	const lane = (fields: Record<string, unknown> = {}) => ({
		id: "cvp-opus",
		displayName: "CVP Opus",
		accountId: ACCOUNT_A,
		logicalModel: "opus",
		...fields,
	});
	const root = (registry: ModelRouteSessionRegistry, requestModel: string) => {
		const input = {
			callerIdentity: "api-key:one",
			requestModel,
			sessionId: "session-a",
			isSubagent: false,
		};
		const resolution = resolveRequest(registry, input);
		registry.commitExplicit(input, resolution);
		return resolution;
	};
	const child = (registry: ModelRouteSessionRegistry) =>
		resolveRequest(registry, {
			callerIdentity: "api-key:one",
			requestModel: "claude-sonnet-5-5",
			sessionId: "session-a",
			isSubagent: true,
		});

	it("adds and removes picker ids, and flips hasProfiles both ways", () => {
		const registry = new ModelRouteSessionRegistry([]);
		expect(registry.hasProfiles).toBe(false);
		expect(
			registry.beginRootIntent({
				callerIdentity: "api-key:one",
				sessionId: "session-a",
				isSubagent: false,
			}),
		).toBeNull();

		registry.setProfiles(lanes(lane()));
		expect(registry.hasProfiles).toBe(true);
		expect(registry.hasPublicModelId("claude-bccf-route-cvp-opus")).toBe(true);
		expect(registry.getProfiles().map((p) => p.id)).toEqual(["cvp-opus"]);
		expect(registry.getDiscoveryModels().map((row) => row.id)).toEqual([
			"claude-bccf-route-cvp-opus",
		]);

		registry.setProfiles([]);
		expect(registry.hasProfiles).toBe(false);
		expect(registry.hasPublicModelId("claude-bccf-route-cvp-opus")).toBe(false);
		expect(registry.getProfiles()).toEqual([]);
	});

	it("moves a bound session to the edited lane, so its children follow the new account", () => {
		const [before] = lanes(lane());
		if (!before) throw new Error("Expected lane");
		const registry = new ModelRouteSessionRegistry([before]);
		root(registry, before.publicModelId);
		expect(child(registry)).toMatchObject({
			kind: "route",
			source: "inherited",
			profile: { accountId: ACCOUNT_A },
		});

		const [after] = lanes(lane({ accountId: ACCOUNT_B }));
		if (!after) throw new Error("Expected edited lane");
		registry.setProfiles([after]);

		const inherited = child(registry);
		expect(inherited).toEqual({
			kind: "route",
			source: "inherited",
			profile: after,
		});
		expect(registry.size).toBe(1);
		expect(registry.isExactProfileRouteForAccount("cvp-opus", ACCOUNT_B)).toBe(
			true,
		);
		expect(registry.isExactProfileRouteForAccount("cvp-opus", ACCOUNT_A)).toBe(
			false,
		);
	});

	it("drops a binding whose lane was deleted, and fails a child that still names it", () => {
		const configured = lanes(
			lane(),
			lane({ id: "cvp-mythos", logicalModel: "mythos" }),
		);
		const registry = new ModelRouteSessionRegistry(configured);
		root(registry, "claude-bccf-route-cvp-opus");
		expect(registry.size).toBe(1);

		registry.setProfiles(configured.filter((p) => p.id !== "cvp-opus"));
		expect(registry.size).toBe(0);
		// The deleted picker id is no longer configured, so the proxy refuses it
		// before resolution (proxy.ts reserved-prefix checks).
		expect(registry.hasPublicModelId("claude-bccf-route-cvp-opus")).toBe(false);
		// A stock-model child of that session is unbound, as after a deploy that
		// removed the lane.
		expect(child(registry)).toEqual({ kind: "native" });
		// A child naming a lane that still exists, with no binding, stays refused.
		expect(
			resolveRequest(registry, {
				callerIdentity: "api-key:one",
				requestModel: "claude-bccf-route-cvp-mythos",
				sessionId: "session-a",
				isSubagent: true,
			}),
		).toEqual({ kind: "unavailable", reason: "unbound_child_profile" });
	});

	it("binds the edited lane when a root resolved before the edit commits after it", () => {
		const [before] = lanes(lane());
		if (!before) throw new Error("Expected lane");
		const registry = new ModelRouteSessionRegistry([before]);
		const input = {
			callerIdentity: "api-key:one",
			requestModel: before.publicModelId,
			sessionId: "session-a",
			isSubagent: false,
		};
		const resolution = resolveRequest(registry, input);
		expect(resolution).toMatchObject({ kind: "route", profile: before });

		const [after] = lanes(lane({ accountId: ACCOUNT_B }));
		if (!after) throw new Error("Expected edited lane");
		registry.setProfiles([after]);
		// The request was admitted on the old definition and commits after the edit.
		registry.commitExplicit(input, resolution);

		expect(child(registry)).toEqual({
			kind: "route",
			source: "inherited",
			profile: after,
		});
	});

	it("binds nothing when a root resolved before its lane was deleted commits after it", () => {
		const [before] = lanes(lane());
		if (!before) throw new Error("Expected lane");
		const registry = new ModelRouteSessionRegistry([before]);
		const input = {
			callerIdentity: "api-key:one",
			requestModel: before.publicModelId,
			sessionId: "session-a",
			isSubagent: false,
		};
		const resolution = resolveRequest(registry, input);
		registry.setProfiles([]);
		registry.commitExplicit(input, resolution);

		expect(registry.size).toBe(0);
		expect(child(registry)).toEqual({ kind: "native" });
	});

	it("keeps a binding when its lane is renamed with the old id kept as an alias", () => {
		const [before] = lanes(lane({ exclusiveAccount: true }));
		if (!before) throw new Error("Expected lane");
		const registry = new ModelRouteSessionRegistry([before]);
		root(registry, before.publicModelId);

		const [renamed] = lanes(
			lane({
				id: "cvp-opus-max",
				aliases: ["cvp-opus"],
				exclusiveAccount: true,
			}),
		);
		if (!renamed) throw new Error("Expected renamed lane");
		registry.setProfiles([renamed]);

		expect(registry.size).toBe(1);
		expect(child(registry)).toEqual({
			kind: "route",
			source: "inherited",
			profile: renamed,
		});
		// A child still naming the former picker id inherits the renamed lane.
		expect(
			resolveRequest(registry, {
				callerIdentity: "api-key:one",
				requestModel: "claude-bccf-route-cvp-opus",
				sessionId: "session-a",
				isSubagent: true,
			}),
		).toEqual({ kind: "route", source: "inherited", profile: renamed });
		expect(
			registry.isPublicModelIdForProfile("claude-bccf-route-cvp-opus", before),
		).toBe(true);
	});

	it("binds the renamed lane when a root resolved before the rename commits after it", () => {
		const [before] = lanes(lane());
		if (!before) throw new Error("Expected lane");
		const registry = new ModelRouteSessionRegistry([before]);
		const input = {
			callerIdentity: "api-key:one",
			requestModel: before.publicModelId,
			sessionId: "session-a",
			isSubagent: false,
		};
		const resolution = resolveRequest(registry, input);
		const [renamed] = lanes(
			lane({ id: "cvp-opus-max", aliases: ["cvp-opus"] }),
		);
		if (!renamed) throw new Error("Expected renamed lane");
		registry.setProfiles([renamed]);
		registry.commitExplicit(input, resolution);

		expect(child(registry)).toEqual({
			kind: "route",
			source: "inherited",
			profile: renamed,
		});
	});

	it("drops a binding when a rename does not keep the old id as an alias", () => {
		const [before] = lanes(lane());
		if (!before) throw new Error("Expected lane");
		const registry = new ModelRouteSessionRegistry([before]);
		root(registry, before.publicModelId);

		const [renamed] = lanes(lane({ id: "cvp-opus-max" }));
		if (!renamed) throw new Error("Expected renamed lane");
		registry.setProfiles([renamed]);

		expect(registry.size).toBe(0);
		expect(child(registry)).toEqual({ kind: "native" });
	});

	it("matches a profile captured before a swap by id, not by object", () => {
		const [before] = lanes(lane());
		if (!before) throw new Error("Expected lane");
		const registry = new ModelRouteSessionRegistry([before]);
		const [after] = lanes(lane({ displayName: "CVP Opus (renamed)" }));
		if (!after) throw new Error("Expected edited lane");
		registry.setProfiles([after]);
		expect(
			registry.isPublicModelIdForProfile("claude-bccf-route-cvp-opus", before),
		).toBe(true);
		expect(
			registry.isPublicModelIdForProfile("claude-bccf-route-other", before),
		).toBe(false);
	});

	it("updates which accounts are reserved for lanes", () => {
		const registry = new ModelRouteSessionRegistry(lanes(lane()));
		expect(registry.isProfileOnlyAccount(ACCOUNT_A)).toBe(false);
		registry.setProfiles(lanes(lane({ exclusiveAccount: true })));
		expect(registry.isProfileOnlyAccount(ACCOUNT_A)).toBe(true);
		registry.setProfiles(
			lanes(lane({ exclusiveAccount: true, accountId: ACCOUNT_B })),
		);
		expect(registry.isProfileOnlyAccount(ACCOUNT_A)).toBe(false);
		expect(registry.isProfileOnlyAccount(ACCOUNT_B)).toBe(true);
	});

	it("keeps binding recency, so the least recently used session is still evicted first", () => {
		const configured = lanes(lane());
		const registry = new ModelRouteSessionRegistry(configured, {
			maxEntries: 2,
		});
		const commit = (sessionId: string) => {
			const input = {
				callerIdentity: "api-key:one",
				requestModel: "claude-bccf-route-cvp-opus",
				sessionId,
				isSubagent: false,
			};
			registry.commitExplicit(input, resolveRequest(registry, input));
		};
		commit("older");
		commit("newer");
		registry.setProfiles(lanes(lane({ displayName: "edited" })));
		commit("newest");
		const inheritsFor = (sessionId: string) =>
			resolveRequest(registry, {
				callerIdentity: "api-key:one",
				requestModel: "claude-sonnet-5-5",
				sessionId,
				isSubagent: true,
			}).kind;
		expect(inheritsFor("older")).toBe("native");
		expect(inheritsFor("newer")).toBe("route");
		expect(inheritsFor("newest")).toBe("route");
	});
});
