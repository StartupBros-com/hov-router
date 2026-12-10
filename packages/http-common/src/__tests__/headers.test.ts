import { describe, expect, test } from "bun:test";

import {
	CODEX_LOGICAL_MODEL_FAMILY_HEADER,
	GUARD_CORRELATION_SECRET_HEADER,
	GUARD_FORWARDED_HOST_HEADER,
	GUARD_REQUEST_ID_HEADER,
	redactPersistedRequestHeaders,
	sanitizeProxyHeaders,
	sanitizeRequestHeaders,
	sanitizeResponseHeaders,
	stripClientForwardingHeaders,
	TAILSCALE_DASHBOARD_HEADER,
	withSanitizedProxyHeaders,
} from "../headers";

describe("the guard's forwarded host stays inside the router", () => {
	const values = {
		[GUARD_FORWARDED_HOST_HEADER]: "192.168.1.10:8788",
		"content-type": "application/json",
	};

	test("is not sent to a provider, persisted or returned", () => {
		const outbound = new Headers(values);
		stripClientForwardingHeaders(outbound);
		for (const headers of [
			outbound,
			sanitizeRequestHeaders(new Headers(values)),
			sanitizeProxyHeaders(new Headers(values)),
		]) {
			expect(Object.fromEntries(headers)).toEqual({
				"content-type": "application/json",
			});
		}
	});
});

describe("Tailscale identity privacy", () => {
	const values = {
		[TAILSCALE_DASHBOARD_HEADER]: "private-proof",
		"tailscale-user-login": "operator@example.com",
		"tailscale-user-name": "Operator",
		"content-type": "application/json",
	};

	test("does not send identity or its proof to providers", () => {
		const headers = new Headers(values);
		stripClientForwardingHeaders(headers);
		expect(Object.fromEntries(headers)).toEqual({
			"content-type": "application/json",
		});
	});

	test("does not persist request identity or its proof", () => {
		expect(
			Object.fromEntries(sanitizeRequestHeaders(new Headers(values))),
		).toEqual({ "content-type": "application/json" });
	});

	test("does not expose or persist private identity response headers", () => {
		expect(
			Object.fromEntries(sanitizeProxyHeaders(new Headers(values))),
		).toEqual({ "content-type": "application/json" });
		expect(sanitizeResponseHeaders(values)).toEqual({
			"content-type": "application/json",
		});
	});
});

// Ported from SijanC147/hov-router headers.test.ts (13115ce94519).
describe("sanitizeResponseHeaders", () => {
	test("drops credential-bearing response headers", () => {
		const out = sanitizeResponseHeaders({
			"set-cookie": "session=abc; HttpOnly",
			authorization: "Bearer upstream-token",
			"proxy-authenticate": "Basic realm=proxy",
			"www-authenticate": "Bearer realm=api",
			"content-type": "application/json",
		});
		expect(out).toEqual({ "content-type": "application/json" });
	});

	test("matches header names case-insensitively", () => {
		// Headers lowercases names, but the persisted object is also built from
		// plain records, so the strip cannot assume lowercase.
		const out = sanitizeResponseHeaders({
			"Set-Cookie": "session=abc",
			"X-Request-Id": "req_1",
		});
		expect(out).toEqual({ "X-Request-Id": "req_1" });
	});

	test("keeps the rate-limit headers the collector and dashboard read", () => {
		// Overage detection and the usage-window display read these names.
		// Widening the strip list to cover them would silently disable both.
		const out = sanitizeResponseHeaders({
			"anthropic-ratelimit-unified-overage-in-use": "true",
			"anthropic-ratelimit-unified-overage-status": "active",
			"set-cookie": "session=abc",
		});
		expect(out).toEqual({
			"anthropic-ratelimit-unified-overage-in-use": "true",
			"anthropic-ratelimit-unified-overage-status": "active",
		});
	});

	test("returns a new object and does not mutate the input", () => {
		const input = { "set-cookie": "session=abc", accept: "*/*" };
		const out = sanitizeResponseHeaders(input);
		expect(out).not.toBe(input);
		expect(input["set-cookie"]).toBe("session=abc");
	});
});

// P1 spoofing (proxy side): x-hov-router-pool-status is a reserved,
// guard-trusted signal. If an upstream provider response could carry it
// through to the client, a malicious or misbehaving upstream could spoof
// whole-pool exhaustion (or falsely deny it) to the guard sitting in front
// of the proxy. It must never pass through from an upstream response; only
// the proxy's own synthesized pool-exhausted responses may set it, and
// those never flow through this sanitizer.
describe("sanitizeProxyHeaders", () => {
	test("strips the reserved pool-status header from an upstream response", () => {
		const original = new Headers({
			"content-type": "application/json",
			"x-hov-router-pool-status": "exhausted",
			"x-hov-router-recovery-scope": "model",
		});

		const sanitized = sanitizeProxyHeaders(original);

		expect(sanitized.has("x-hov-router-pool-status")).toBe(false);
		expect(sanitized.has("x-hov-router-recovery-scope")).toBe(false);
		expect(sanitized.get("content-type")).toBe("application/json");
	});

	test("strips the header regardless of the value an upstream sets", () => {
		const original = new Headers({
			"x-hov-router-pool-status": "available",
		});

		expect(sanitizeProxyHeaders(original).has("x-hov-router-pool-status")).toBe(
			false,
		);
	});

	test("strips a mixed-case logical-family carrier from raw upstream responses", () => {
		const original = new Headers({
			"content-type": "application/json",
			"X-Hov-Router-Logical-Model-Family": "fable",
		});

		const sanitized = sanitizeProxyHeaders(original);

		expect(sanitized.has(CODEX_LOGICAL_MODEL_FAMILY_HEADER)).toBe(false);
		expect(sanitized.get("content-type")).toBe("application/json");
	});

	test("strips the Codex turn-state routing token from raw upstream responses", () => {
		const original = new Headers({
			"content-type": "application/json",
			"X-Codex-Turn-State": "server-private-turn-state",
		});

		const sanitized = sanitizeProxyHeaders(original);

		expect(sanitized.has("x-codex-turn-state")).toBe(false);
		expect(sanitized.get("content-type")).toBe("application/json");
	});
});

describe("withSanitizedProxyHeaders", () => {
	test("does not leak the Codex turn-state token on a raw error response", () => {
		// Terminal 400/404 and retained responses are returned raw through this
		// helper, bypassing the Codex provider's own response sanitizer.
		for (const status of [400, 404]) {
			const upstream = new Response("upstream error", {
				status,
				headers: {
					"content-type": "application/json",
					"x-codex-turn-state": "server-private-turn-state",
				},
			});

			const sanitized = withSanitizedProxyHeaders(upstream);

			expect(sanitized.headers.has("x-codex-turn-state")).toBe(false);
			expect(sanitized.status).toBe(status);
		}
	});

	test("produces a response without the reserved pool-status header", () => {
		const upstream = new Response("body", {
			status: 503,
			headers: {
				"content-type": "application/json",
				"x-hov-router-pool-status": "exhausted",
				"x-hov-router-recovery-scope": "pool",
			},
		});

		const sanitized = withSanitizedProxyHeaders(upstream);

		expect(sanitized.headers.has("x-hov-router-pool-status")).toBe(false);
		expect(sanitized.headers.has("x-hov-router-recovery-scope")).toBe(false);
		expect(sanitized.status).toBe(503);
	});
});

describe("request analytics privacy", () => {
	test("does not persist the logical-family carrier", () => {
		const original = new Headers({
			"content-type": "application/json",
			[CODEX_LOGICAL_MODEL_FAMILY_HEADER]: "fable",
		});

		const sanitized = sanitizeRequestHeaders(original);

		expect(sanitized.has(CODEX_LOGICAL_MODEL_FAMILY_HEADER)).toBe(false);
		expect(sanitized.get("content-type")).toBe("application/json");
	});

	test("strips all internal secret headers from persisted request payloads", () => {
		const original = new Headers({
			"content-type": "application/json",
			"x-hov-router-internal-probe-secret": "probe-secret",
			"x-hov-router-responses-adapter-secret": "adapter-secret",
			"x-hov-router-internal-auto-refresh-token": "refresh-secret",
			"x-hov-router-local-control-secret": "control-secret",
		});

		const sanitized = sanitizeRequestHeaders(original);

		expect(sanitized.has("x-hov-router-internal-probe-secret")).toBe(false);
		expect(sanitized.has("x-hov-router-responses-adapter-secret")).toBe(false);
		expect(sanitized.has("x-hov-router-internal-auto-refresh-token")).toBe(
			false,
		);
		expect(sanitized.has("x-hov-router-local-control-secret")).toBe(false);
		expect(sanitized.get("content-type")).toBe("application/json");
	});

	test("redactPersistedRequestHeaders strips internal secrets case-insensitively without mutating input", () => {
		const stored = {
			"Content-Type": "application/json",
			"X-Hov-Router-Responses-Adapter-Secret": "leaked-probe-secret",
			"X-Hov-Router-Internal-Probe-Secret": "leaked-probe-secret",
			"X-Hov-Router-Internal-Auto-Refresh-Token": "leaked-refresh-token",
			"X-Hov-Router-Local-Control-Secret": "leaked-control-secret",
			Authorization: "Bearer secret",
			"X-Api-Key": "sk-secret",
		};

		const redacted = redactPersistedRequestHeaders(stored);

		expect(redacted).toEqual({ "Content-Type": "application/json" });
		expect(stored["X-Hov-Router-Responses-Adapter-Secret"]).toBe(
			"leaked-probe-secret",
		);
	});
});

describe("guard request correlation privacy", () => {
	const guardId = "76110a75-9e91-4ab9-89a7-3e5d25a318fc";

	test("does not persist private guard correlation material in request analytics", () => {
		const original = new Headers({
			"content-type": "application/json",
			[GUARD_REQUEST_ID_HEADER]: guardId,
			[GUARD_CORRELATION_SECRET_HEADER]: "must-never-be-http",
		});

		const sanitized = sanitizeRequestHeaders(original);

		expect(sanitized.has(GUARD_REQUEST_ID_HEADER)).toBe(false);
		expect(sanitized.has(GUARD_CORRELATION_SECRET_HEADER)).toBe(false);
		expect(sanitized.get("content-type")).toBe("application/json");
	});

	test("does not expose same-named upstream response headers to clients", () => {
		const upstream = new Response("body", {
			headers: {
				[GUARD_REQUEST_ID_HEADER]: guardId,
				[GUARD_CORRELATION_SECRET_HEADER]: "must-never-be-http",
			},
		});

		const sanitized = withSanitizedProxyHeaders(upstream);

		expect(sanitized.headers.has(GUARD_REQUEST_ID_HEADER)).toBe(false);
		expect(sanitized.headers.has(GUARD_CORRELATION_SECRET_HEADER)).toBe(false);
	});
});
