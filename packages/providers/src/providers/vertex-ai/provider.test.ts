import { describe, expect, test } from "bun:test";
import { ValidationError } from "@hov-router/core";
import type { Account } from "@hov-router/types";
import { materializeProviderAttemptPlan } from "../../provider-attempt-plan";
import { VertexAIProvider } from "./provider";

function makeVertexAccount(
	customEndpoint: unknown = { projectId: "my-project", region: "us-east5" },
): Account {
	return {
		id: "vertex-1",
		name: "Vertex Test",
		provider: "vertex-ai",
		api_key: null,
		refresh_token: "",
		access_token: null,
		expires_at: null,
		request_count: 0,
		total_requests: 0,
		last_used: null,
		created_at: 1,
		rate_limited_until: null,
		rate_limited_reason: null,
		rate_limited_at: null,
		session_start: null,
		session_request_count: 0,
		paused: false,
		requires_reauth: false,
		rate_limit_reset: null,
		rate_limit_status: null,
		rate_limit_remaining: null,
		priority: 0,
		auto_fallback_enabled: false,
		auto_refresh_enabled: false,
		auto_pause_on_overage_enabled: false,
		peak_hours_pause_enabled: false,
		custom_endpoint:
			typeof customEndpoint === "string"
				? customEndpoint
				: JSON.stringify(customEndpoint),
		model_mappings: null,
		cross_region_mode: null,
		billing_type: null,
		pause_reason: null,
		refresh_token_issued_at: null,
		consecutive_rate_limits: 0,
	};
}

function toArrayBuffer(body: unknown): ArrayBuffer {
	const encoded = new TextEncoder().encode(JSON.stringify(body));
	return encoded.buffer.slice(
		encoded.byteOffset,
		encoded.byteOffset + encoded.byteLength,
	) as ArrayBuffer;
}

describe("VertexAIProvider URL and config validation", () => {
	const provider = new VertexAIProvider();

	test("builds valid regional and global Vertex AI URLs for valid config and model", () => {
		const regional = makeVertexAccount({
			projectId: "test-proj",
			region: "us-east5",
		});
		provider.prepareRequest(
			new Request("http://proxy.local/v1/messages", { method: "POST" }),
			toArrayBuffer({ model: "claude-haiku-4-5-20251001" }),
			regional,
		);
		expect(provider.buildUrl("/v1/messages", "stream=true", regional)).toBe(
			"https://us-east5-aiplatform.googleapis.com/v1/projects/test-proj/locations/us-east5/publishers/anthropic/models/claude-haiku-4-5@20251001:streamRawPredict",
		);

		const globalAcct = makeVertexAccount({
			projectId: "my-project",
			region: "global",
		});
		provider.prepareRequest(
			new Request("http://proxy.local/v1/messages", { method: "POST" }),
			toArrayBuffer({ model: "claude-sonnet-4-5@20250929" }),
			globalAcct,
		);
		expect(provider.buildUrl("/v1/messages", "", globalAcct)).toBe(
			"https://aiplatform.googleapis.com/v1/projects/my-project/locations/global/publishers/anthropic/models/claude-sonnet-4-5@20250929:rawPredict",
		);
	});

	test("rejects traversal, query, fragment, and special characters in body.model", () => {
		const maliciousModels = [
			"../../projects/victim/locations/global/publishers/google/models/gemini#",
			"../other-model",
			"claude/../../evil",
			"claude-sonnet?key=leak",
			"claude-sonnet#fragment",
			"claude-sonnet..v2",
			"claude:rawPredict",
			"claude%2f..",
			"",
		];

		for (const malicious of maliciousModels) {
			const account = makeVertexAccount();
			expect(() =>
				provider.prepareRequest(
					new Request("http://proxy.local/v1/messages", { method: "POST" }),
					toArrayBuffer({ model: malicious }),
					account,
				),
			).toThrow(ValidationError);

			// Direct buildUrl with tainted _vertexModel also fails closed
			const tainted = makeVertexAccount() as Account & {
				_vertexModel?: string;
			};
			tainted._vertexModel = malicious;
			expect(() =>
				provider.buildUrl("/v1/messages", "stream=true", tainted),
			).toThrow(ValidationError);

			// Attempt-plan materialization fails closed too
			expect(() =>
				materializeProviderAttemptPlan(provider, {
					request: new Request("http://proxy.local/v1/messages", {
						method: "POST",
						body: JSON.stringify({ model: malicious, messages: [] }),
					}),
					requestBodyBuffer: toArrayBuffer({ model: malicious, messages: [] }),
					account: makeVertexAccount(),
					path: "/v1/messages",
					query: "stream=true",
					physicalModel: "claude-sonnet-4-5-20250929",
					capabilityProofKey: null,
					inputReplayMode: [],
					outputReplayMode: [],
				}),
			).toThrow(ValidationError);
		}
	});

	test("rejects host-hijack and malformed region values", () => {
		const maliciousRegions = [
			"attacker.example?",
			"attacker.example#",
			"us-east5.attacker.example",
			"us-east5/../../evil",
			"us-east5@attacker.example",
			"GLOBAL",
			"us-east",
			"",
		];

		for (const region of maliciousRegions) {
			const account = makeVertexAccount({ projectId: "my-project", region });
			expect(() =>
				provider.buildUrl("/v1/messages", "stream=true", account),
			).toThrow(ValidationError);
		}
	});

	test("rejects path-traversal and malformed projectId values", () => {
		const maliciousProjects = [
			"../../victim-proj",
			"my-project?foo=bar",
			"my-project#frag",
			"my-project/locations/evil",
			"My-Project",
			"-bad-start",
			"bad-end-",
			"short",
			"",
		];

		for (const projectId of maliciousProjects) {
			const account = makeVertexAccount({ projectId, region: "us-east5" });
			expect(() =>
				provider.buildUrl("/v1/messages", "stream=true", account),
			).toThrow(ValidationError);
		}
	});
});
