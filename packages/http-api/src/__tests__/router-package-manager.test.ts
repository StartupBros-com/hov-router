import { afterEach, describe, expect, it, mock } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { APIContext } from "../types";

// Set isolation before importing modules that can initialize database singletons.
const scratch = mkdtempSync(join(tmpdir(), "hov-router-package-manager-"));
process.env.HOV_ROUTER_DB_PATH = join(scratch, "test.db");
process.env.HOV_ROUTER_CONFIG_PATH = join(scratch, "config.json");
process.env.DATABASE_URL = "";
const { APIRouter } = await import("../router");

const ENV_KEYS = [
	"HOV_ROUTER_DISTRIBUTION",
	"HOV_ROUTER_VERSION",
	"HOV_ROUTER_GIT_SHA",
	"HOV_ROUTER_GIT_REF",
	"HOV_ROUTER_SOURCE_SHA",
	"HOV_ROUTER_SOURCE_REF",
	"HOV_ROUTER_PRODUCER",
	"HOV_ROUTER_ARTIFACT_MODE",
	"HOV_ROUTER_UPDATE_CHANNEL",
] as const;
const originalFetch = globalThis.fetch;
const savedEnv = Object.fromEntries(
	ENV_KEYS.map((key) => [key, process.env[key]]),
) as Record<(typeof ENV_KEYS)[number], string | undefined>;

function restoreEnv(): void {
	for (const key of ENV_KEYS) {
		if (savedEnv[key] === undefined) delete process.env[key];
		else process.env[key] = savedEnv[key];
	}
}

// No active keys: authentication is open, so the request reaches the route.
const context = {
	dbOps: {
		getAdapter: () => ({}),
		countActiveApiKeys: async () => 0,
		getActiveApiKeys: async () => [],
	},
	config: {},
} as unknown as APIContext;

async function checkPackageManager(): Promise<Response> {
	const url = new URL("http://router.local/api/system/package-manager");
	const response = await new APIRouter(context).handleRequest(
		url,
		new Request(url),
	);
	if (!response) throw new Error("the router did not answer the route");
	return response;
}

afterEach(() => {
	restoreEnv();
	globalThis.fetch = originalFetch;
});

describe("/api/system/package-manager", () => {
	it("remains a resolver-only compatibility route, served by the router", async () => {
		for (const [name, evidence, expected] of [
			[
				"valid managed evidence",
				{
					HOV_ROUTER_DISTRIBUTION: "v1:startupbros-managed-source",
					HOV_ROUTER_GIT_SHA: "abcdef1234567890abcdef1234567890abcdef12",
					HOV_ROUTER_GIT_REF: "refs/heads/main",
					HOV_ROUTER_SOURCE_SHA: "abcdef1234567890abcdef1234567890abcdef12",
					HOV_ROUTER_SOURCE_REF: "refs/heads/main",
					HOV_ROUTER_PRODUCER: "startupbros",
					HOV_ROUTER_ARTIFACT_MODE: "managed-source",
				},
				{
					identity: "v1:startupbros-managed-source",
					producer: "startupbros",
					artifactMode: "managed-source",
					proven: true,
					reason: "proven_non_actionable",
				},
			],
			[
				"absent evidence",
				{},
				{
					identity: null,
					producer: null,
					artifactMode: null,
					proven: false,
					reason: "unknown_distribution",
				},
			],
			[
				"invalid evidence",
				{
					HOV_ROUTER_DISTRIBUTION: "v1:tombii-ghcr-docker",
					HOV_ROUTER_GIT_SHA: "short",
					HOV_ROUTER_GIT_REF: "refs/tags/v1.0.0",
				},
				{
					identity: "v1:tombii-ghcr-docker",
					producer: "tombii",
					artifactMode: "docker",
					proven: false,
					reason: "invalid_source_sha",
				},
			],
		] as const) {
			restoreEnv();
			Object.assign(process.env, evidence);
			let fetches = 0;
			globalThis.fetch = mock(async () => {
				fetches += 1;
				return new Response("unexpected");
			}) as unknown as typeof fetch;

			const response = await checkPackageManager();
			expect(response.status, name).toBe(200);
			expect(await response.json(), name).toEqual({ provenance: expected });
			expect(fetches, name).toBe(0);
		}
	});
});
