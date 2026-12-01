import { describe, expect, test } from "bun:test";
import { GUARD_FORWARDED_HOST_HEADER } from "@hov-router/http-common";
import { type ApiKey, NodeCryptoUtils } from "@hov-router/types/api-key";
// The builder is the guard's side of the envelope; the package exports only
// the verifier, so the test reaches the module itself.
import {
	createGuardCorrelationEnvelope,
	createGuardCorrelationVerifier,
} from "../../../../proxy/src/handlers/guard-correlation-auth";
import { AuthService } from "../auth-service";
import {
	createForwardedHostReader,
	type ForwardedHostReader,
} from "../tailscale-dashboard-auth";

const request = (path: string, init?: RequestInit) =>
	new Request(`http://localhost:8080${path}`, init);

function service(keys: ApiKey[] = [], forwardedHost?: ForwardedHostReader) {
	return new AuthService(
		{
			countActiveApiKeys: async () => keys.length,
			getActiveApiKeys: async () => keys,
			getApiKey: async (id: string) => keys.find((key) => key.id === id),
			updateApiKeyUsage: async () => {},
		} as never,
		undefined,
		undefined,
		undefined,
		forwardedHost,
	);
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

describe("the host the guard accepted the request on (#1099)", () => {
	// The guard forwards to its backend at 127.0.0.1:8789, so that is the Host
	// and URL the backend sees; the browser's address arrives in the header.
	const viaGuard = (headers: Record<string, string>) =>
		new Request("http://127.0.0.1:8789/api/api-keys", {
			method: "POST",
			headers,
			body: "{}",
		});
	const forwarded = (host: string | null) => () => host;

	test("accepts a first-key POST from the dashboard at the LAN address the guard took it on", async () => {
		const result = await auth(
			service([], forwarded("192.168.1.10:8788")),
			viaGuard({ origin: "http://192.168.1.10:8788" }),
		);
		expect(result.isAuthenticated).toBe(true);
	});

	test("refuses a foreign Origin on the same forwarded request", async () => {
		for (const origin of [
			"http://192.168.1.20:8788",
			"http://192.168.1.10:3000",
			"https://evil.example",
		]) {
			const result = await auth(
				service([], forwarded("192.168.1.10:8788")),
				viaGuard({ origin }),
			);
			expect(result.isAuthenticated).toBe(false);
		}
	});

	test("an Origin naming the guard's upstream address is not the browser's page", async () => {
		const result = await auth(
			service([], forwarded("192.168.1.10:8788")),
			viaGuard({ origin: "http://127.0.0.1:8789" }),
		);
		expect(result.isAuthenticated).toBe(false);
	});

	test("without a verified guard hop the Origin is compared with the backend's own host", async () => {
		const result = await auth(
			service([], forwarded(null)),
			viaGuard({ origin: "http://192.168.1.10:8788" }),
		);
		expect(result.isAuthenticated).toBe(false);
	});
});

describe("an Origin that names a DNS name proves nothing (DNS rebinding)", () => {
	const at = (base: string, origin: string) =>
		new Request(`${base}/api/api-keys`, {
			method: "POST",
			headers: { origin },
			body: "{}",
		});

	test("refuses a first-key POST whose Origin and host are the same DNS name", async () => {
		const result = await auth(
			service(),
			at("http://rebind.example:8080", "http://rebind.example:8080"),
		);
		expect(result.isAuthenticated).toBe(false);
	});

	test("refuses it through the guard too", async () => {
		const req = new Request("http://127.0.0.1:8789/api/api-keys", {
			method: "POST",
			headers: { origin: "http://rebind.example:8788" },
			body: "{}",
		});
		const result = await auth(
			service([], () => "rebind.example:8788"),
			req,
		);
		expect(result.isAuthenticated).toBe(false);
	});

	test("still accepts a page at an IP address or localhost", async () => {
		for (const base of [
			"http://192.168.1.10:8080",
			"http://[::1]:8080",
			"http://localhost:8080",
			"http://dashboard.localhost:8080",
		]) {
			const result = await auth(service(), at(base, base));
			expect(result.isAuthenticated).toBe(true);
		}
	});

	test("an Origin with no host is refused, not an error", async () => {
		for (const origin of ["file:///etc/passwd", "about:blank", "null"]) {
			const result = await auth(service(), at("http://localhost:8080", origin));
			expect(result.isAuthenticated).toBe(false);
		}
	});

	test("a browser's fetch metadata still decides on its own", async () => {
		const req = new Request("http://router.example:8080/api/api-keys", {
			method: "POST",
			headers: {
				origin: "http://router.example:8080",
				"sec-fetch-site": "same-origin",
			},
			body: "{}",
		});
		expect((await auth(service(), req)).isAuthenticated).toBe(true);
	});
});

describe("createForwardedHostReader", () => {
	const secret = new Uint8Array(32).fill(7);
	const reader = createForwardedHostReader(
		createGuardCorrelationVerifier(secret),
	);
	const withHeaders = (headers: Record<string, string>) =>
		new Request("http://127.0.0.1:8789/api/api-keys", { headers });
	const requestId = "3f2b8c1e-5d4a-4b6f-9a7c-1e2d3c4b5a69";

	test("reads the host on a request the guard signed", () => {
		const req = withHeaders({
			"x-hov-router-guard-request-id": createGuardCorrelationEnvelope(
				secret,
				requestId,
				1,
			),
			[GUARD_FORWARDED_HOST_HEADER]: "192.168.1.10:8788",
		});
		expect(reader(req)).toBe("192.168.1.10:8788");
	});

	test("ignores the header without a valid guard signature", () => {
		const other = new Uint8Array(32).fill(9);
		for (const headers of [
			{ [GUARD_FORWARDED_HOST_HEADER]: "192.168.1.10:8788" },
			{
				"x-hov-router-guard-request-id": createGuardCorrelationEnvelope(
					other,
					requestId,
					1,
				),
				[GUARD_FORWARDED_HOST_HEADER]: "192.168.1.10:8788",
			},
		]) {
			expect(reader(withHeaders(headers))).toBeNull();
		}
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
