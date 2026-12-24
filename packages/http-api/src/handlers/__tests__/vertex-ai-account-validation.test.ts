import { describe, expect, it } from "bun:test";
import { createVertexAIAccountAddHandler } from "../accounts";

function makeStubDbOps() {
	return {
		getAdapter: () => ({
			run: async () => {
				throw new Error("DB write should not be reached for invalid input");
			},
		}),
		getAccountByName: async () => null,
	} as never;
}

describe("createVertexAIAccountAddHandler validation", () => {
	const handler = createVertexAIAccountAddHandler(makeStubDbOps());

	it("rejects host-hijack regions with 400", async () => {
		for (const region of [
			"attacker.example?",
			"us-east5.evil.com",
			"../global",
			"",
		]) {
			const res = await handler(
				new Request("http://localhost/api/accounts/vertex-ai", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						name: "vertex-bad-region",
						projectId: "my-project",
						region,
					}),
				}),
			);
			expect(res.status).toBe(400);
		}
	});

	it("rejects traversal and invalid projectIds with 400", async () => {
		for (const projectId of [
			"../../victim",
			"my-project?x=1",
			"UPPERCASE-PROJ",
			"short",
		]) {
			const res = await handler(
				new Request("http://localhost/api/accounts/vertex-ai", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						name: "vertex-bad-proj",
						projectId,
						region: "us-east5",
					}),
				}),
			);
			expect(res.status).toBe(400);
		}
	});
});
