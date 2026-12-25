import { expect, test } from "bun:test";
import { APIRouter } from "../router";
import type { APIContext } from "../types";

const url = new URL("http://localhost/api/reset-advisories");
function get(
	keys: number,
	getResetAdvisories?: APIContext["getResetAdvisories"],
) {
	const router = new APIRouter({
		dbOps: {
			getAdapter: () => ({}),
			countActiveApiKeys: async () => keys,
			getActiveApiKeys: async () => [],
		},
		config: {},
		getResetAdvisories,
	} as unknown as APIContext);
	return router.handleRequest(url, new Request(url));
}

test("advisory GET is protected like the rest of the dashboard", async () => {
	const response = await get(1, () => {
		throw new Error("should not read");
	});
	expect(response?.status).toBe(401);
});

test("advisory GET is off by default and returns only the local snapshot when configured", async () => {
	expect(await (await get(0))?.json()).toEqual({
		status: "disabled",
		advisories: [],
	});
	const snapshot = {
		status: "current" as const,
		validUntil: "2030-01-15T15:00:00Z",
		issuedAt: "2030-01-15T12:00:00Z",
		advisories: [],
	};
	const response = await get(0, () => snapshot);
	expect(response?.headers.get("Cache-Control")).toContain("no-store");
	expect(await response?.json()).toEqual(snapshot);
});
