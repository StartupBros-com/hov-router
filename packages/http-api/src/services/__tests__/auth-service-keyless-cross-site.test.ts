import { describe, expect, test } from "bun:test";
import { type ApiKey, NodeCryptoUtils } from "@hov-router/types/api-key";
import { AuthService } from "../auth-service";

const request = (path: string, init?: RequestInit) =>
	new Request(`http://localhost:8080${path}`, init);

function service(keys: ApiKey[] = []) {
	return new AuthService({
		countActiveApiKeys: async () => keys.length,
		getActiveApiKeys: async () => keys,
		getApiKey: async (id: string) => keys.find((key) => key.id === id),
		updateApiKeyUsage: async () => {},
	} as never);
}

async function adminKey(): Promise<{ raw: string; record: ApiKey }> {
	const raw = "test-router-key-for-cross-site-boundary";
	return {
		raw,
		record: {
			id: "00000000-0000-4000-8000-000000000001",
			name: "test-client",
			hashedKey: await new NodeCryptoUtils().hashApiKey(raw),
			prefixLast8: raw.slice(-8),
			createdAt: 0,
			lastUsed: null,
			usageCount: 0,
			isActive: true,
			role: "admin",
		},
	};
}

const post = (headers: Record<string, string>) =>
	request("/api/api-keys", { method: "POST", headers, body: "{}" });

async function auth(svc: AuthService, req: Request) {
	const url = new URL(req.url);
	return svc.authenticateRequest(req, url.pathname, req.method);
}

describe("keyless router and cross-site browser requests", () => {
	test("refuses a cross-site first-key POST", async () => {
		const result = await auth(
			service(),
			post({ "sec-fetch-site": "cross-site", "content-type": "text/plain" }),
		);
		expect(result.isAuthenticated).toBe(false);
	});

	test("refuses a same-site (sibling origin) POST", async () => {
		const result = await auth(
			service(),
			post({ "sec-fetch-site": "same-site" }),
		);
		expect(result.isAuthenticated).toBe(false);
	});

	test("refuses a foreign Origin without fetch metadata", async () => {
		const result = await auth(
			service(),
			post({ origin: "https://evil.example" }),
		);
		expect(result.isAuthenticated).toBe(false);
	});

	test("refuses cross-site requests to other keyless routes", async () => {
		const req = request("/api/accounts", {
			headers: { "sec-fetch-site": "cross-site" },
		});
		expect((await auth(service(), req)).isAuthenticated).toBe(false);
	});

	test("refuses a cross-site proxy request", async () => {
		const req = request("/v1/messages", {
			method: "POST",
			headers: { origin: "https://evil.example" },
		});
		const result = await service().authenticateProxyRequest(
			req,
			"/v1/messages",
			"POST",
		);
		expect(result.isAuthenticated).toBe(false);
	});

	test("still allows same-origin and header-less (CLI) first-key POSTs", async () => {
		for (const headers of [
			{ "sec-fetch-site": "same-origin" },
			{ "sec-fetch-site": "none" },
			{ origin: "http://localhost:8080", "sec-fetch-site": "same-origin" },
			{ origin: "http://localhost:8080" },
			{},
		]) {
			const result = await auth(service(), post(headers));
			expect(result.isAuthenticated).toBe(true);
		}
	});

	test("keeps static exemptions reachable cross-site", async () => {
		const req = request("/health", {
			headers: { "sec-fetch-site": "cross-site" },
		});
		expect((await auth(service(), req)).isAuthenticated).toBe(true);
	});

	test("an explicit key still works with cross-site headers", async () => {
		const { raw, record } = await adminKey();
		const req = request("/api/accounts", {
			headers: {
				"x-api-key": raw,
				"sec-fetch-site": "cross-site",
			},
		});
		const result = await auth(service([record]), req);
		expect(result.isAuthenticated).toBe(true);
		expect(result.apiKey?.id).toBe(record.id);
	});

	test("keyed mode still refuses a keyless first-key POST", async () => {
		const { record } = await adminKey();
		const result = await auth(service([record]), post({}));
		expect(result.isAuthenticated).toBe(false);
	});
});

describe("heap snapshot needs an admin key", () => {
	test("refused with zero keys, including for a CLI caller", async () => {
		const req = request("/api/debug/snapshot");
		const result = await auth(service(), req);
		expect(result.isAuthenticated).toBe(false);
	});

	test("admin key is unchanged", async () => {
		const { raw, record } = await adminKey();
		const req = request("/api/debug/snapshot", {
			headers: { "x-api-key": raw },
		});
		const svc = service([record]);
		const result = await auth(svc, req);
		expect(result.isAuthenticated).toBe(true);
		expect(result.apiKey?.id).toBe(record.id);
		expect(
			(
				await svc.authorizeEndpoint(
					result.apiKey as ApiKey,
					"/api/debug/snapshot",
					"GET",
				)
			).authorized,
		).toBe(true);
	});
});
