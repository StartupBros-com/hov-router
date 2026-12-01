import { describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { APIContext } from "../types";

// Set isolation before importing modules that can initialize database singletons.
const scratch = mkdtempSync(join(tmpdir(), "hov-router-api-terminal-"));
process.env.HOV_ROUTER_DB_PATH = join(scratch, "test.db");
process.env.HOV_ROUTER_CONFIG_PATH = join(scratch, "config.json");
process.env.DATABASE_URL = "";
const { APIRouter } = await import("../router");

// No active keys: authentication is open, so every request reaches routing.
const context = {
	dbOps: {
		getAdapter: () => ({}),
		countActiveApiKeys: async () => 0,
		getActiveApiKeys: async () => [],
	},
	config: {},
} as unknown as APIContext;

async function call(path: string, method = "GET"): Promise<Response | null> {
	const router = new APIRouter(context);
	const url = new URL(`http://localhost${path}`);
	return router.handleRequest(url, new Request(url, { method }));
}

describe("the /api namespace is terminal (#1054)", () => {
	it("answers an unknown /api path with a local 404", async () => {
		for (const path of ["/api/nope", "/api", "/api/accounts/x/nope/deeper"]) {
			const response = await call(path);
			expect(response?.status, path).toBe(404);
			expect(await response?.json(), path).toEqual({ error: "Not found" });
		}
	});

	it("answers a wrong method on a dynamic route with 405 and Allow", async () => {
		const response = await call("/api/accounts/x/public-value", "PUT");
		expect(response?.status).toBe(405);
		expect(response?.headers.get("Allow")).toBe("POST");
	});

	it("answers a wrong method on an exact route with 405 and Allow", async () => {
		const response = await call("/api/stats", "DELETE");
		expect(response?.status).toBe(405);
		expect(response?.headers.get("Allow")).toBe("GET");
	});

	it("lists every method a dynamic path answers", async () => {
		const response = await call("/api/combos/c1", "POST");
		expect(response?.status).toBe(405);
		expect(response?.headers.get("Allow")).toBe("DELETE, GET, PUT");
	});

	it("keeps the removed-endpoint 410 ahead of 404", async () => {
		const response = await call("/api/system/info", "GET");
		expect(response?.status).toBe(410);
	});

	it("keeps the /api/public answers exactly", async () => {
		const value = await call("/api/public/subscription-value", "POST");
		expect(value?.status).toBe(405);
		expect(value?.headers.get("Allow")).toBe("GET");
		expect((await call("/api/public/x"))?.status).toBe(404);
	});

	it("serves Claude Code's event logging from the router for any method", async () => {
		for (const method of ["POST", "GET", "PUT", "DELETE"]) {
			const response = await call("/api/event_logging/batch", method);
			expect(response?.status, method).toBe(200);
			expect(await response?.json(), method).toEqual({ success: true });
		}
	});

	it("serves the package-manager provenance from the router", async () => {
		const response = await call("/api/system/package-manager");
		expect(response?.status).toBe(200);
		const body = (await response?.json()) as {
			provenance: Record<string, unknown>;
		};
		expect(Object.keys(body.provenance).sort()).toEqual([
			"artifactMode",
			"identity",
			"producer",
			"proven",
			"reason",
		]);
		expect((await call("/api/system/package-manager", "POST"))?.status).toBe(
			405,
		);
	});

	it("leaves non-/api paths to the proxy", async () => {
		expect(await call("/v1/messages", "POST")).toBeNull();
		expect(await call("/apix")).toBeNull();
		expect(await call("/")).toBeNull();
	});
});
