import { describe, expect, it } from "bun:test";
import {
	createRequestPayloadHandler,
	createRequestsDetailHandler,
} from "../requests";

/**
 * A stored payload is optional by design: capture can be switched off, and the
 * usage collector releases payloads of requests that are still active after
 * REQUEST_PAYLOAD_RETENTION_MS to bound memory. The endpoint must therefore not
 * report a missing payload as a missing request — that reading cost real
 * debugging time when a 340 s request came back as "Request not found".
 */

function dbWithPayload(payload: unknown) {
	return {
		getRequestPayload: async () => payload,
		getAdapter: () => ({ getMain: async () => null }),
	} as never;
}

describe("createRequestPayloadHandler", () => {
	it("returns the payload when one is stored", async () => {
		const handler = createRequestPayloadHandler(
			dbWithPayload({ requestBody: "e30=" }),
		);

		const response = await handler("req-1");

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			requestBody: "e30=",
			qualityDecision: null,
		});
	});

	it("does not claim the request is missing when only the payload is absent", async () => {
		const handler = createRequestPayloadHandler(dbWithPayload(null));

		const response = await handler("req-2");
		const body = (await response.json()) as {
			error: string;
			detail?: string;
		};

		expect(response.status).toBe(404);
		// The old wording asserted something the endpoint cannot know.
		expect(body.error).not.toBe("Request not found");
		expect(body.error.toLowerCase()).toContain("payload");
		// And it explains why a payload can legitimately be absent.
		expect(body.detail).toBeDefined();
	});

	it("answers with JSON content type in the absent case", async () => {
		const handler = createRequestPayloadHandler(dbWithPayload(null));

		const response = await handler("req-3");

		expect(response.headers.get("Content-Type")).toBe("application/json");
	});

	it("redacts legacy persisted internal secret headers on single-payload read", async () => {
		const handler = createRequestPayloadHandler(
			dbWithPayload({
				request: {
					headers: {
						"content-type": "application/json",
						"x-hov-router-responses-adapter-secret": "plaintext-probe-secret",
						"X-Hov-Router-Internal-Probe-Secret": "plaintext-probe-secret",
						"x-hov-router-internal-auto-refresh-token": "auto-refresh-secret",
						"x-hov-router-local-control-secret": "local-control-secret",
						authorization: "Bearer client-secret",
					},
					body: "e30=",
				},
				response: { status: 200, headers: {}, body: null },
			}),
		);

		const response = await handler("req-legacy-secret");
		expect(response.status).toBe(200);
		const body = (await response.json()) as {
			request: { headers: Record<string, string>; body: string };
		};
		expect(body.request.headers).toEqual({
			"content-type": "application/json",
		});
		expect(body.request.body).toBe("e30=");
	});
});

describe("createRequestsDetailHandler", () => {
	it("redacts legacy persisted internal secret headers in detail listings", async () => {
		const dbOps = {
			listRequestPayloadsWithAccountNames: async () => [
				{
					id: "req-detail-secret",
					timestamp: 1700000000000,
					account_name: "acc-1",
					quality_decision: null,
					json: JSON.stringify({
						request: {
							headers: {
								"content-type": "application/json",
								"x-hov-router-responses-adapter-secret":
									"plaintext-probe-secret",
								"x-hov-router-internal-probe-secret": "plaintext-probe-secret",
								"x-hov-router-internal-auto-refresh-token": "refresh-secret",
								"x-hov-router-local-control-secret": "control-secret",
							},
							body: "e30=",
						},
						response: { status: 200, headers: {}, body: null },
					}),
				},
			],
		} as never;

		const handler = createRequestsDetailHandler(dbOps);
		const response = await handler(10);
		expect(response.status).toBe(200);
		const rows = (await response.json()) as Array<{
			id: string;
			request: { headers: Record<string, string> };
		}>;
		expect(rows).toHaveLength(1);
		expect(rows[0].request.headers).toEqual({
			"content-type": "application/json",
		});
	});
});
