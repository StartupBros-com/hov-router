import { beforeEach, describe, expect, it } from "bun:test";
import { createHmac } from "node:crypto";
import { TAILSCALE_DASHBOARD_HEADER } from "@hov-router/http-common";
import "@hov-router/core";
import { type ApiKey, NodeCryptoUtils } from "@hov-router/types/api-key";
import { APIRouter } from "../router";
import { AuthService } from "../services/auth-service";
import { createTailscaleDashboardVerifier } from "../services/tailscale-dashboard-auth";
import type { APIContext } from "../types";

/**
 * server.ts sends every request through APIRouter.handleRequest, then sends
 * one no route answered through APIRouter.authorizeProxyRequest. Both passes
 * authenticate the same Request and each accepted key stamps usage_count, so
 * both must run on the router's one AuthService (#1075).
 */
const ADMIN = "test-usage-admin";
const API_ONLY = "test-usage-api-only";
const secret = Buffer.alloc(32, 7);
const origin = "https://router.example.test";

let keys: ApiKey[];
let usage: Map<string, number>;
let context: APIContext;

beforeEach(async () => {
	const crypto = new NodeCryptoUtils();
	keys = await Promise.all(
		[ADMIN, API_ONLY].map(async (raw, index) => ({
			id: String(index),
			name: raw,
			hashedKey: await crypto.hashApiKey(raw),
			prefixLast8: raw.slice(-8),
			role: index === 0 ? ("admin" as const) : ("api-only" as const),
			isActive: true,
			createdAt: 0,
			lastUsed: null,
			usageCount: 0,
		})),
	);
	usage = new Map();
	context = {
		config: {
			getStrategy: () => "session",
			getStrategySource: () => "config",
		},
		dbOps: {
			getAdapter: () => ({}),
			countActiveApiKeys: async () => keys.filter((key) => key.isActive).length,
			getActiveApiKeys: async () => keys.filter((key) => key.isActive),
			getApiKey: async (id: string) =>
				keys.find((key) => key.id === id) ?? null,
			updateApiKeyUsage: async (id: string) => {
				usage.set(id, (usage.get(id) ?? 0) + 1);
			},
		},
	} as unknown as APIContext;
});

function newRouter() {
	return new APIRouter(context, {
		dashboardIdentityVerifier: createTailscaleDashboardVerifier(secret),
	});
}

async function dispatch(router: APIRouter, req: Request) {
	const url = new URL(req.url);
	const routed = await router.handleRequest(url, req);
	if (routed) return { routed, proxy: null };
	return { routed: null, proxy: await router.authorizeProxyRequest(url, req) };
}

function keyed(path: string, method: string, key: string) {
	return new Request(`http://localhost${path}`, {
		method,
		headers: { "x-api-key": key },
	});
}

function signed(path: string, method = "GET") {
	const payload = Buffer.from(
		JSON.stringify({
			login: "operator@example.test",
			origin,
			method,
			path,
			issuedAt: Date.now(),
		}),
	).toString("base64url");
	const signature = createHmac("sha256", secret)
		.update(`hov-router/tailscale-dashboard/v1\n${payload}`)
		.digest("base64url");
	return new Request(`http://localhost${path}`, {
		method,
		headers: {
			origin,
			[TAILSCALE_DASHBOARD_HEADER]: `v1.${payload}.${signature}`,
		},
	});
}

// The usage stamp is fire-and-forget.
const settle = () => Bun.sleep(5);

describe("one request moves usage_count by one", () => {
	it("counts a proxied /v1/messages request once", async () => {
		const router = newRouter();
		const result = await dispatch(
			router,
			keyed("/v1/messages", "POST", API_ONLY),
		);
		await settle();

		expect(result.routed).toBeNull();
		expect(result.proxy?.allowed && result.proxy.auth.apiKeyId).toBe("1");
		expect(usage.get("1")).toBe(1);
	});

	it("counts an /api request the router answers once", async () => {
		const router = newRouter();
		const result = await dispatch(
			router,
			keyed("/api/config/strategy", "GET", ADMIN),
		);
		await settle();

		expect(result.routed?.status).toBe(200);
		expect(usage.get("0")).toBe(1);
	});

	it("counts separate requests separately", async () => {
		const router = newRouter();
		for (let i = 0; i < 3; i++) {
			await dispatch(router, keyed("/v1/messages", "POST", API_ONLY));
		}
		await settle();

		expect(usage.get("1")).toBe(3);
	});

	it("a second AuthService for the proxy pass counts the request twice", async () => {
		// The wiring #1075 removed. Kept so this suite shows it can tell the two apart.
		const router = newRouter();
		const req = keyed("/v1/messages", "POST", API_ONLY);
		expect(await router.handleRequest(new URL(req.url), req)).toBeNull();
		const separate = new AuthService(context.dbOps);
		await separate.authenticateProxyRequest(req, "/v1/messages", "POST");
		await settle();

		expect(usage.get("1")).toBe(2);
	});
});

describe("sharing the router's AuthService with the proxy fallback", () => {
	it("answers a path no route matches itself, and the proxy pass still refuses the identity", async () => {
		const router = newRouter();
		const req = signed("/api/no-such-route");
		const url = new URL(req.url);

		// #1054: the router owns /api, so it answers 404 and the request never
		// reaches the proxy pass. Called directly, that pass must still refuse a
		// keyless Tailscale identity.
		const routed = await router.handleRequest(url, req);
		expect(routed?.status).toBe(404);
		const proxy = await router.authorizeProxyRequest(url, req);
		expect(proxy.allowed).toBe(false);
		if (proxy.allowed === false) {
			expect(proxy.response.status).toBe(401);
		}
	});

	it("never accepts a Tailscale identity for a proxied path", async () => {
		const router = newRouter();
		const result = await dispatch(router, signed("/v1/messages", "POST"));

		expect(result.routed?.status).toBe(401);
	});
});
