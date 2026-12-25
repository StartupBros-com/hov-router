import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import {
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUFFER_SIZES } from "@hov-router/core";
import { CODEX_LOGICAL_MODEL_FAMILY_HEADER } from "@hov-router/http-common";
import { logBus } from "@hov-router/logger";
import { setDerivedProviderModelDefaults } from "../../provider-model-defaults";
import {
	clearCodexAccountModelContextMetadata,
	setCodexAccountModelContextMetadata,
} from "../../request-capabilities";
import {
	getResponseDrainTransport,
	registerResponseDrainTransport,
} from "../../utils/stream-drain";
import { analyzeCodexCacheExperiments } from "./analyze-trace";
import { CODEX_CACHE_DIAGNOSTICS_ENV } from "./cache-diagnostics";
import { resolveCodexClientIdentity } from "./client-identity";
import { fetchCodexUsageOnDemand } from "./on-demand-fetch";
import {
	CODEX_SINGLE_ORCHESTRATION_ROOT_ENV,
	resetOrchestrationElectionForTest,
} from "./orchestration-election";
import {
	CODEX_CACHE_KEY_MODE_ENV,
	CODEX_DEFAULT_ENDPOINT,
	CODEX_PING_MODEL,
	CODEX_PROMPT_CACHE_KEY_ENV,
	CODEX_SYNTHETIC_COUNT_TOKENS_ENV,
	CODEX_VERSION,
	CodexProvider,
	codexEventCommitsOutput,
	resolveCodexRequestModel,
} from "./provider";
import { CODEX_TRACE_DIR_ENV, CODEX_TRACE_HMAC_KEY_ENV } from "./trace";
import { parseCodexUsageHeaders } from "./usage";

const sseBody = (lines: string[]) => `${lines.join("\n")}\n`;
const eventLine = (name: string, data: unknown) => [
	`event: ${name}`,
	`data: ${typeof data === "string" ? data : JSON.stringify(data)}`,
	"",
];

async function waitForAbort(
	signal: AbortSignal,
	timeoutMs: number,
): Promise<void> {
	const start = Date.now();
	while (!signal.aborted) {
		if (Date.now() - start > timeoutMs) {
			throw new Error("drain transport did not abort within expected time");
		}
		await Bun.sleep(5);
	}
}

const readTraceRecords = (dir: string): Array<Record<string, unknown>> => {
	const file = readdirSync(dir).find((f) => f.endsWith(".jsonl"));
	if (!file) return [];
	return readFileSync(join(dir, file), "utf8")
		.trim()
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as Record<string, unknown>);
};

describe("Codex verified client identity", () => {
	it("resolves explicit, verified, stale, rollback and path-isolated defaults", () => {
		const dir = mkdtempSync(join(tmpdir(), "hov-router-identity-"));
		const record = join(dir, "verified.json");
		const other = join(dir, "other.json");
		const oldPath = process.env.HOV_ROUTER_CODEX_VERIFIED_VERSION_FILE;
		const oldVersion = process.env.HOV_ROUTER_CODEX_CLIENT_VERSION;
		// Injected clock for every direct resolveCodexClientIdentity() call
		// below: the resolver now memoizes a source-path read for READ_CACHE_MS,
		// so a same-path rewrite must be followed by an advance past that
		// window to be observed. `buildUrl`/`prepareHeaders` go through
		// CodexProvider's own internal resolveCodexClientIdentity() call, which
		// has no clock parameter and always uses the real Date.now(); those two
		// calls are intentionally left uninjected below -- they run immediately
		// after the direct call that primed the memo, with the file unchanged
		// in between, so the result is identical whether they hit the memo or
		// revalidate.
		const clock = { time: Date.now() };
		const getNow = () => clock.time;
		try {
			process.env.HOV_ROUTER_CODEX_VERIFIED_VERSION_FILE = record;
			delete process.env.HOV_ROUTER_CODEX_CLIENT_VERSION;
			writeFileSync(
				record,
				JSON.stringify({
					schemaVersion: 1,
					packageName: "@openai/codex",
					version: "0.160.0",
					verifiedAt: new Date(Date.now() - 60_000).toISOString(),
				}),
			);
			expect(resolveCodexClientIdentity(getNow)).toMatchObject({
				version: "0.160.0",
				source: "verified",
				fresh: true,
			});
			expect(new CodexProvider().buildUrl("/v1/models", "")).toContain(
				"client_version=0.160.0",
			);
			expect(
				new CodexProvider().prepareHeaders(new Headers()).get("User-Agent"),
			).toContain("codex-cli/0.160.0");
			process.env.HOV_ROUTER_CODEX_CLIENT_VERSION = "0.161.0";
			expect(resolveCodexClientIdentity(getNow)).toMatchObject({
				version: "0.161.0",
				source: "explicit",
			});
			delete process.env.HOV_ROUTER_CODEX_CLIENT_VERSION;
			writeFileSync(record, "{partial");
			clock.time += 1_100;
			expect(resolveCodexClientIdentity(getNow)).toMatchObject({
				version: "0.160.0",
				source: "verified",
				fresh: false,
			});
			writeFileSync(
				record,
				JSON.stringify({
					schemaVersion: 1,
					packageName: "@openai/codex",
					version: "0.159.0",
					verifiedAt: new Date(Date.now() - 60_000).toISOString(),
				}),
			);
			clock.time += 1_100;
			expect(resolveCodexClientIdentity(getNow)).toMatchObject({
				version: "0.159.0",
				fresh: true,
			});
			process.env.HOV_ROUTER_CODEX_VERIFIED_VERSION_FILE = other;
			expect(resolveCodexClientIdentity(getNow)).toMatchObject({
				version: CODEX_VERSION,
				source: "default",
			});
			writeFileSync(
				other,
				JSON.stringify({
					schemaVersion: 1,
					packageName: "@openai/codex",
					version: "0.170.0",
					verifiedAt: "2050-01-01T00:00:00Z",
				}),
			);
			clock.time += 1_100;
			expect(resolveCodexClientIdentity(getNow)).toMatchObject({
				version: CODEX_VERSION,
				source: "default",
				error: "invalid_record",
			});
			writeFileSync(
				other,
				JSON.stringify({
					schemaVersion: 1,
					packageName: "@openai/codex",
					version: "0.170.0",
					verifiedAt: "2020-01-01T00:00:00Z",
				}),
			);
			clock.time += 1_100;
			expect(resolveCodexClientIdentity(getNow)).toMatchObject({
				version: "0.170.0",
				source: "verified",
				fresh: false,
				error: "stale_record",
			});
			writeFileSync(
				other,
				JSON.stringify({
					schemaVersion: 1,
					packageName: "@openai/codex",
					version: "0.158.0",
					verifiedAt: new Date().toISOString(),
				}),
			);
			clock.time += 1_100;
			expect(resolveCodexClientIdentity(getNow)).toMatchObject({
				version: "0.158.0",
				source: "verified",
				fresh: true,
			});
			writeFileSync(other, "{".repeat(4097));
			clock.time += 1_100;
			expect(resolveCodexClientIdentity(getNow)).toMatchObject({
				version: "0.158.0",
				fresh: false,
				error: "invalid_record",
			});
		} finally {
			if (oldPath === undefined)
				delete process.env.HOV_ROUTER_CODEX_VERIFIED_VERSION_FILE;
			else process.env.HOV_ROUTER_CODEX_VERIFIED_VERSION_FILE = oldPath;
			if (oldVersion === undefined)
				delete process.env.HOV_ROUTER_CODEX_CLIENT_VERSION;
			else process.env.HOV_ROUTER_CODEX_CLIENT_VERSION = oldVersion;
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("CodexProvider release identity", () => {
	it("uses the exact upstream version and overwrites stale client identity", () => {
		expect(CODEX_VERSION).toBe("0.180.0");

		const provider = new CodexProvider();
		expect(provider.buildUrl("/v1/models", "")).toBe(
			"https://chatgpt.com/backend-api/codex/models?client_version=0.180.0",
		);

		const headers = provider.prepareHeaders(
			new Headers({
				Version: "0.154.0",
				"User-Agent": "codex-cli/0.154.0 (Windows 10.0.26100; x64)",
				originator: "stale-client",
			}),
			"test-token",
		);
		expect(headers.get("Version")).toBe("0.180.0");
		expect(headers.get("User-Agent")).toBe(
			"codex-cli/0.180.0 (Windows 10.0.26100; x64)",
		);
		expect(headers.get("originator")).toBe("codex_cli_rs");
	});

	it("does not forward the Responses Lite header for a body it rebuilt as classic (#324)", () => {
		const headers = new CodexProvider().prepareHeaders(
			new Headers({
				"x-openai-internal-codex-responses-lite": "true",
				"x-codex-beta-features": "remote_compaction_v2",
			}),
			"test-token",
		);
		expect(headers.has("x-openai-internal-codex-responses-lite")).toBe(false);
		expect(headers.get("x-codex-beta-features")).toBe("remote_compaction_v2");
	});
});

describe("CodexProvider selected account identity", () => {
	function tokenWithAccountId(accountId: unknown): string {
		const payload = Buffer.from(
			JSON.stringify({
				"https://api.openai.com/auth": { chatgpt_account_id: accountId },
			}),
		).toString("base64url");
		return `header.${payload}.signature`;
	}

	it("uses the selected token's ChatGPT account for inference quota", () => {
		const token = tokenWithAccountId("selected-chatgpt-account");
		const headers = new CodexProvider().prepareHeaders(new Headers(), token);

		expect(headers.get("Authorization")).toBe(`Bearer ${token}`);
		expect(headers.get("ChatGPT-Account-ID")).toBe("selected-chatgpt-account");
	});

	it("replaces stale caller account identity on each selected-account attempt", () => {
		const inbound = new Headers({
			Authorization: "Bearer caller-token",
			"cHaTgPt-AcCoUnT-iD": "caller-chatgpt-account",
			"X-Account-ID": "caller-account-alias",
			session_id: "stable-session",
		});
		const provider = new CodexProvider();
		const first = provider.prepareHeaders(inbound, tokenWithAccountId("first"));
		const secondToken = tokenWithAccountId("second");
		const second = provider.prepareHeaders(first, secondToken);

		expect(first.get("ChatGPT-Account-ID")).toBe("first");
		expect(first.has("X-Account-ID")).toBe(false);
		expect(second.get("ChatGPT-Account-ID")).toBe("second");
		expect(second.get("Authorization")).toBe(`Bearer ${secondToken}`);
		expect(second.get("session_id")).toBe("stable-session");
		expect(inbound.get("ChatGPT-Account-ID")).toBe("caller-chatgpt-account");
	});

	it.each([
		undefined,
		"opaque-custom-endpoint-token",
		"a.!!!not-base64!!!.c",
		...[
			undefined,
			null,
			42,
			[],
			"",
			" ",
			"account\r\ninjected: value",
			"account\u0000",
			"account\u{1f600}",
		].map(tokenWithAccountId),
	])("clears caller identity without throwing for missing or malformed claims (%#)", (token) => {
		const headers = new CodexProvider().prepareHeaders(
			new Headers({
				"ChatGPT-Account-ID": "caller-chatgpt-account",
				"X-Account-ID": "caller-account-alias",
			}),
			token,
		);

		expect(headers.has("ChatGPT-Account-ID")).toBe(false);
		expect(headers.has("X-Account-ID")).toBe(false);
		expect(headers.get("Authorization")).toBe(token ? `Bearer ${token}` : null);
	});
});

// Retired cache-key canary settings. The server warns once at startup when
// one is set, and nothing reads them.
const RETIRED_CODEX_CACHE_KEY_ENVS = [
	"HOV_ROUTER_CODEX_CACHE_KEY_CONTINUITY_PERCENT",
	"HOV_ROUTER_CODEX_CACHE_KEY_SESSION_PERCENT",
	"HOV_ROUTER_CODEX_CACHE_KEY_PREFIX_SHARD_PERCENT",
] as const;

afterEach(() => {
	delete process.env[CODEX_PROMPT_CACHE_KEY_ENV];
	delete process.env[CODEX_CACHE_KEY_MODE_ENV];
	for (const key of RETIRED_CODEX_CACHE_KEY_ENVS) delete process.env[key];
	delete process.env[CODEX_SINGLE_ORCHESTRATION_ROOT_ENV];
	delete process.env.HOV_ROUTER_CODEX_REASONING_RETENTION;
	delete process.env[CODEX_TRACE_DIR_ENV];
	delete process.env[CODEX_TRACE_HMAC_KEY_ENV];
	resetOrchestrationElectionForTest();
});

describe("CodexProvider header isolation and abandoned attempts", () => {
	it("strips an untrusted client turn-state header before conversion", () => {
		const prepared = new CodexProvider().prepareHeaders(
			new Headers({ "x-codex-turn-state": "client-controlled" }),
			"access-token",
		);
		expect(prepared.get("x-codex-turn-state")).toBeNull();
	});
	it("strips the client header through transformRequestBody", async () => {
		const request = new Request("http://localhost/v1/messages", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-codex-turn-state": "client-controlled",
			},
			body: JSON.stringify({
				model: "gpt-5.4",
				messages: [{ role: "user", content: "hello" }],
				max_tokens: 10,
			}),
		});
		const transformed = await new CodexProvider().transformRequestBody(request);
		expect(transformed.headers.get("x-codex-turn-state")).toBeNull();
	});
	it("releases an abandoned attempt immediately and excludes its trace", async () => {
		const traceDir = mkdtempSync(join(tmpdir(), "codex-attempt-abort-"));
		process.env[CODEX_TRACE_DIR_ENV] = traceDir;
		process.env[CODEX_TRACE_HMAC_KEY_ENV] = "test-only-key";
		const provider = new CodexProvider();
		try {
			const requestFor = (id: string, attempt: string) =>
				new Request("http://localhost/v1/messages", {
					method: "POST",
					headers: {
						"content-type": "application/json",
						"x-hov-router-request-id": id,
						"x-hov-router-attempt-id": attempt,
					},
					body: JSON.stringify({
						model: "gpt-5.4",
						messages: [{ role: "user", content: "hello" }],
						max_tokens: 10,
					}),
				});
			await provider.transformRequestBody(
				requestFor("request-abandoned", "attempt-abandoned"),
			);
			provider.abortAttempt("attempt-abandoned");
			await provider.transformRequestBody(
				requestFor("request-after-abort", "attempt-after-abort"),
			);
			const records = readTraceRecords(traceDir);
			expect(
				records.filter((record) => record.attempt_id === "attempt-abandoned"),
			).toMatchObject([
				{ phase: "request" },
				{ phase: "attempt_aborted", request_id: "request-abandoned" },
			]);
			const report = analyzeCodexCacheExperiments(records as never);
			expect(
				report.pacing.rows.reduce(
					(sum, row) => sum + row.observedCodexAttempts,
					0,
				),
			).toBe(1);
		} finally {
			rmSync(traceDir, { recursive: true, force: true });
		}
	});
	it("releases a dispatched attempt without annulling its request record", async () => {
		const traceDir = mkdtempSync(join(tmpdir(), "codex-attempt-release-"));
		process.env[CODEX_TRACE_DIR_ENV] = traceDir;
		process.env[CODEX_TRACE_HMAC_KEY_ENV] = "test-only-key";
		const provider = new CodexProvider();
		try {
			await provider.transformRequestBody(
				new Request("http://localhost/v1/messages", {
					method: "POST",
					headers: {
						"content-type": "application/json",
						"x-hov-router-request-id": "request-dispatched",
						"x-hov-router-attempt-id": "attempt-dispatched",
					},
					body: JSON.stringify({
						model: "gpt-5.4",
						messages: [{ role: "user", content: "hello" }],
						max_tokens: 10,
					}),
				}),
			);
			provider.releaseDispatchedAttempt("attempt-dispatched");
			provider.releaseDispatchedAttempt("attempt-dispatched");
			provider.releaseDispatchedAttempt("unknown-attempt");
			const records = readTraceRecords(traceDir);
			expect(
				records.filter((record) => record.phase === "attempt_aborted"),
			).toEqual([]);
			expect(
				records.filter((record) => record.attempt_id === "attempt-dispatched"),
			).toMatchObject([{ phase: "request" }]);
		} finally {
			rmSync(traceDir, { recursive: true, force: true });
		}
	});
	it.each([
		{
			name: "an SSE body converted to JSON for a non-streaming client",
			response: () =>
				new Response(
					sseBody([
						...eventLine("response.created", {
							response: { id: "resp_json", model: "gpt-5.4" },
						}),
						...eventLine("response.completed", {
							response: {
								id: "resp_json",
								model: "gpt-5.4",
								usage: { input_tokens: 1, output_tokens: 0 },
							},
						}),
					]),
					{
						status: 200,
						headers: {
							"content-type": "text/event-stream",
							"x-hov-router-request-stream": "false",
							"x-codex-turn-state": "private-turn-state",
						},
					},
				),
		},
		{
			name: "an HTTP-level error that never reached an SSE body",
			response: () =>
				new Response(JSON.stringify({ error: { message: "boom" } }), {
					status: 500,
					headers: {
						"content-type": "application/json",
						"x-codex-turn-state": "private-turn-state",
					},
				}),
		},
	])("strips the upstream turn-state header from $name", async ({
		response,
	}) => {
		const processed = await new CodexProvider().processResponse(
			response(),
			null,
		);
		expect(processed.headers.has("x-codex-turn-state")).toBe(false);
		await processed.text();
	});
});

describe("CodexProvider stream liveness", () => {
	it("keeps a silent SSE stream alive until response.completed arrives", async () => {
		const provider = new CodexProvider({
			streamHeartbeatIntervalMs: 20,
			streamRawSilenceTimeoutMs: 200,
			streamDrainDeadlineMs: 100,
		});
		let upstreamController: ReadableStreamDefaultController<Uint8Array>;
		const upstream = new ReadableStream<Uint8Array>({
			start(controller) {
				upstreamController = controller;
				controller.enqueue(
					new TextEncoder().encode(
						sseBody(
							eventLine("response.in_progress", {
								type: "response.in_progress",
								response: { id: "resp_silent", model: "gpt-5.6-sol" },
							}),
						),
					),
				);
			},
		});
		const upstreamResponse = new Response(upstream, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});
		const drainAbort = new AbortController();
		registerResponseDrainTransport(upstreamResponse, drainAbort);
		const transformed = await provider.processResponse(upstreamResponse, null);
		const reader = transformed.body?.getReader();
		if (!reader) throw new Error("transformed response has no body");
		const decoder = new TextDecoder();

		const first = await reader.read();
		expect(decoder.decode(first.value)).toBe(
			'event: ping\ndata: {"type":"ping"}\n\n',
		);
		const second = await Promise.race([
			reader.read(),
			Bun.sleep(100).then(() => {
				throw new Error("Codex heartbeat did not arrive");
			}),
		]);
		expect(decoder.decode(second.value)).toBe(
			'event: ping\ndata: {"type":"ping"}\n\n',
		);

		upstreamController.enqueue(
			new TextEncoder().encode(
				sseBody(
					eventLine("response.completed", {
						type: "response.completed",
						response: {
							id: "resp_silent",
							model: "gpt-5.6-sol",
							usage: { input_tokens: 1, output_tokens: 0 },
						},
					}),
				),
			),
		);

		let terminalBody = "";
		while (true) {
			const { value, done } = await reader.read();
			if (done) break;
			terminalBody += decoder.decode(value, { stream: true });
		}
		expect(terminalBody).toContain("event: message_stop");
		expect(terminalBody).not.toContain("event: ping");
		await waitForAbort(drainAbort.signal, 1000);
	});

	it("terminates raw upstream silence after synthetic heartbeats", async () => {
		const provider = new CodexProvider({
			streamHeartbeatIntervalMs: 15,
			streamRawSilenceTimeoutMs: 70,
			streamDrainDeadlineMs: 100,
		});
		const upstream = new ReadableStream<Uint8Array>({
			pull() {
				return new Promise<void>(() => {});
			},
		});
		const upstreamResponse = new Response(upstream, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});
		const drainAbort = new AbortController();
		registerResponseDrainTransport(upstreamResponse, drainAbort);
		const transformed = await provider.processResponse(upstreamResponse, null);

		const body = await Promise.race([
			transformed.text(),
			Bun.sleep(300).then(() => {
				throw new Error("timed-out Codex stream did not terminate");
			}),
		]);
		expect(body).toContain("event: error");
		expect(body).toContain(
			"Codex upstream timed out while waiting for response data.",
		);
		expect(body).not.toContain("rawSilenceTimeoutMs");
		await waitForAbort(drainAbort.signal, 1000);
	});

	it("does not await a hanging upstream drain after a terminal event", async () => {
		const provider = new CodexProvider({
			streamHeartbeatIntervalMs: 100,
			streamRawSilenceTimeoutMs: 500,
			streamDrainDeadlineMs: 100,
		});
		const upstream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(
					new TextEncoder().encode(
						sseBody(
							eventLine("response.completed", {
								type: "response.completed",
								response: {
									id: "resp_terminal_cancel",
									model: "gpt-5.6-sol",
									usage: { input_tokens: 1, output_tokens: 0 },
								},
							}),
						),
					),
				);
			},
			pull() {
				return new Promise<void>(() => {});
			},
		});
		const upstreamResponse = new Response(upstream, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});
		const drainAbort = new AbortController();
		registerResponseDrainTransport(upstreamResponse, drainAbort);
		const transformed = await provider.processResponse(upstreamResponse, null);
		const body = await Promise.race([
			transformed.text(),
			Bun.sleep(300).then(() => {
				throw new Error("terminal Codex stream did not reach EOF");
			}),
		]);
		expect(body).toContain("event: message_stop");
		expect(drainAbort.signal.aborted).toBe(false);
		await waitForAbort(drainAbort.signal, 1000);
	});
});

describe("CodexProvider request conversion", () => {
	it("keeps capability defaults in parity with the request model resolver", () => {
		const provider = new CodexProvider();
		for (const model of [
			"claude-opus-4-8",
			"claude-sonnet-5",
			"claude-haiku-4-5-20251001",
		]) {
			expect(
				provider.getLogicalModelCapability(model, {} as never).status,
			).toBe("supported");
			expect(resolveCodexRequestModel(model)).not.toBe(model);
		}
		expect(
			provider.getLogicalModelCapability("claude-fable-5", {} as never),
		).toMatchObject({ status: "supported", provenance: "provider_default" });
		expect(resolveCodexRequestModel("claude-fable-5")).not.toBe(
			"claude-fable-5",
		);
	});

	it("handles messages and synthetic count_tokens paths", () => {
		const provider = new CodexProvider();
		expect(provider.canHandle("/v1/messages")).toBeTrue();
		expect(provider.canHandle("/v1/messages/count_tokens")).toBeTrue();
		expect(provider.canHandle("/v1/complete")).toBeFalse();
	});

	it("drops tool schema keywords the Codex backend rejects", async () => {
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-sonnet-5",
				messages: [{ role: "user", content: "hi" }],
				tools: [
					{
						name: "tag",
						input_schema: {
							type: "object",
							properties: {
								tags: {
									type: "array",
									uniqueItems: true,
									items: { type: "string", pattern: "^\\p{L}+$" },
								},
							},
						},
					},
				],
			}),
		});

		const transformed = await new CodexProvider().transformRequestBody(request);
		const body = await transformed.json();

		expect(body.tools[0].parameters).toEqual({
			type: "object",
			properties: { tags: { type: "array", items: { type: "string" } } },
		});
	});

	it("forwards Claude reasoning effort to Codex reasoning.effort", async () => {
		const provider = new CodexProvider();
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-3-5-sonnet-20241022",
				max_tokens: 100,
				reasoning: { effort: "high" },
				messages: [{ role: "user", content: "Hello" }],
			}),
		});

		const transformed = await provider.transformRequestBody(request);
		const body = await transformed.json();

		expect(body.reasoning).toEqual({ effort: "high" });
	});

	it("adds a continuation nudge after Skill tool results", async () => {
		const provider = new CodexProvider();
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-3-7-sonnet",
				max_tokens: 10,
				messages: [
					{ role: "user", content: "load /ce-plan" },
					{
						role: "assistant",
						content: [
							{
								type: "tool_use",
								id: "call_skill_1",
								name: "Skill",
								input: { skill: "ce-plan" },
							},
						],
					},
					{
						role: "user",
						content: [
							{
								type: "tool_result",
								tool_use_id: "call_skill_1",
								content: [{ type: "text", text: "Successfully loaded skill" }],
							},
						],
					},
				],
			}),
		});

		const transformed = await provider.transformRequestBody(request, undefined);
		const body = await transformed.json();

		expect(body.input).toContainEqual({
			role: "user",
			content: [
				{
					type: "input_text",
					text: "The requested Skill tool has loaded additional instructions. Continue the user's original request now, applying those instructions. Do not wait for another user message.",
				},
			],
		});
	});

	it("does not add a continuation nudge after non-Skill tool results", async () => {
		const provider = new CodexProvider();
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-3-7-sonnet",
				max_tokens: 10,
				messages: [
					{ role: "user", content: "search" },
					{
						role: "assistant",
						content: [
							{
								type: "tool_use",
								id: "call_search_1",
								name: "WebSearch",
								input: { query: "news" },
							},
						],
					},
					{
						role: "user",
						content: [
							{
								type: "tool_result",
								tool_use_id: "call_search_1",
								content: [{ type: "text", text: "results" }],
							},
						],
					},
				],
			}),
		});

		const transformed = await provider.transformRequestBody(request, undefined);
		const body = await transformed.json();

		expect(JSON.stringify(body.input)).not.toContain(
			"Continue the user's original request now",
		);
	});

	it("does not inject a Skill continuation nudge into replayed mid-history", async () => {
		const provider = new CodexProvider();
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-3-7-sonnet",
				max_tokens: 10,
				messages: [
					{ role: "user", content: "load /ce-plan" },
					{
						role: "assistant",
						content: [
							{
								type: "tool_use",
								id: "call_skill_1",
								name: "Skill",
								input: { skill: "ce-plan" },
							},
						],
					},
					{
						role: "user",
						content: [
							{
								type: "tool_result",
								tool_use_id: "call_skill_1",
								content: [{ type: "text", text: "Successfully loaded skill" }],
							},
						],
					},
					{ role: "assistant", content: "I will apply the plan skill." },
					{ role: "user", content: "continue" },
				],
			}),
		});

		const transformed = await provider.transformRequestBody(request, undefined);
		const body = await transformed.json();

		expect(JSON.stringify(body.input)).not.toContain(
			"Continue the user's original request now",
		);
	});

	it("forwards xhigh reasoning effort to Codex unchanged", async () => {
		const provider = new CodexProvider();
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-3-5-sonnet-20241022",
				max_tokens: 100,
				reasoning: { effort: "xhigh" },
				messages: [{ role: "user", content: "Hello" }],
			}),
		});

		const transformed = await provider.transformRequestBody(request);
		const body = await transformed.json();

		expect(body.reasoning).toEqual({ effort: "xhigh" });
	});

	it("uses role-appropriate text block types in Codex input", async () => {
		const provider = new CodexProvider();
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-3-5-sonnet-20241022",
				max_tokens: 100,
				messages: [
					{ role: "user", content: "hello" },
					{ role: "assistant", content: "hi" },
					{ role: "developer", content: "follow policy" },
				],
			}),
		});

		const transformed = await provider.transformRequestBody(request);
		const body = await transformed.json();

		expect(body.input[0]).toEqual({
			role: "user",
			content: [{ type: "input_text", text: "hello" }],
		});
		expect(body.input[1]).toEqual({
			role: "assistant",
			content: [{ type: "output_text", text: "hi" }],
		});
		expect(body.input[2]).toEqual({
			role: "system",
			content: [{ type: "input_text", text: "follow policy" }],
		});
	});

	it("replays retained assistant reasoning before later text and tool items", async () => {
		const provider = new CodexProvider();
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-3-5-sonnet-20241022",
				max_tokens: 100,
				messages: [
					{
						role: "assistant",
						content: [
							{ type: "text", text: "Let me inspect it." },
							{
								type: "redacted_thinking",
								data: "bccfr1.rs_turn_1.cipher.part.more",
							},
							{ type: "text", text: "I found it." },
							{
								type: "tool_use",
								id: "call_1",
								name: "search",
								input: { query: "reasoning retention" },
							},
						],
					},
				],
			}),
		});

		const transformed = await provider.transformRequestBody(request);
		const body = await transformed.json();

		expect(body.input).toEqual([
			{
				role: "assistant",
				content: [{ type: "output_text", text: "Let me inspect it." }],
			},
			{
				type: "reasoning",
				id: "rs_turn_1",
				summary: [],
				encrypted_content: "cipher.part.more",
			},
			{
				role: "assistant",
				content: [{ type: "output_text", text: "I found it." }],
			},
			{
				type: "function_call",
				call_id: "call_1",
				name: "search",
				arguments: JSON.stringify({ query: "reasoning retention" }),
				status: "completed",
			},
		]);
		expect(body.include).toEqual(["reasoning.encrypted_content"]);
	});

	it("drops legacy retained reasoning with an empty id while preserving siblings", async () => {
		const provider = new CodexProvider();
		const transformed = await provider.transformRequestBody(
			new Request("https://example.com/v1/messages", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					model: "claude-3-5-sonnet-20241022",
					max_tokens: 100,
					messages: [
						{
							role: "assistant",
							content: [
								{ type: "text", text: "before" },
								{
									type: "redacted_thinking",
									data: "bccfr1..ciphertext",
								},
								{ type: "text", text: "after" },
							],
						},
					],
				}),
			}),
		);

		expect((await transformed.json()).input).toEqual([
			{
				role: "assistant",
				content: [
					{ type: "output_text", text: "before" },
					{ type: "output_text", text: "after" },
				],
			},
		]);
	});

	it("skips foreign redacted and signed thinking while preserving siblings", async () => {
		const provider = new CodexProvider();
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-3-5-sonnet-20241022",
				max_tokens: 100,
				messages: [
					{
						role: "assistant",
						content: [
							{ type: "text", text: "before" },
							{
								type: "redacted_thinking",
								data: "foreign-provider-ciphertext",
							},
							{
								type: "redacted_thinking",
								data: "bccfr1.missing_second_separator",
							},
							{
								type: "redacted_thinking",
								data: "bccfr1.rs$invalid.ciphertext",
							},
							{
								type: "redacted_thinking",
								data: "bccfr1.rs_empty.",
							},
							{
								type: "thinking",
								thinking: "private thought",
								signature: "anthropic-signature",
							},
							{ type: "text", text: "after" },
							{
								type: "tool_use",
								id: "call_2",
								name: "lookup",
								input: { term: "value" },
							},
						],
					},
				],
			}),
		});

		const transformed = await provider.transformRequestBody(request);
		const body = await transformed.json();

		expect(body.input).toEqual([
			{
				role: "assistant",
				content: [
					{ type: "output_text", text: "before" },
					{ type: "output_text", text: "after" },
				],
			},
			{
				type: "function_call",
				call_id: "call_2",
				name: "lookup",
				arguments: JSON.stringify({ term: "value" }),
				status: "completed",
			},
		]);
		expect(
			body.input.some((item: { type?: string }) => item.type === "reasoning"),
		).toBeFalse();
	});

	it("restores legacy request behavior when reasoning retention is disabled", async () => {
		process.env.HOV_ROUTER_CODEX_REASONING_RETENTION = "0";
		const provider = new CodexProvider();
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-3-5-sonnet-20241022",
				max_tokens: 100,
				messages: [
					{
						role: "assistant",
						content: [
							{ type: "text", text: "before" },
							{
								type: "redacted_thinking",
								data: "bccfr1.rs_disabled.do-not-replay",
							},
							{ type: "text", text: "after" },
						],
					},
				],
			}),
		});

		const transformed = await provider.transformRequestBody(request);
		const body = await transformed.json();

		expect(body.input).toEqual([
			{
				role: "assistant",
				content: [
					{ type: "output_text", text: "before" },
					{ type: "output_text", text: "after" },
				],
			},
		]);
		expect(body.include).toBeUndefined();
	});

	it("marks replayed tool call items as completed", async () => {
		const provider = new CodexProvider();
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-3-5-sonnet-20241022",
				max_tokens: 100,
				messages: [
					{
						role: "assistant",
						content: [
							{
								type: "tool_use",
								id: "call_1",
								name: "search",
								input: { query: "hello" },
							},
						],
					},
					{
						role: "user",
						content: [
							{
								type: "tool_result",
								tool_use_id: "call_1",
								content: [{ type: "text", text: "result" }],
							},
						],
					},
				],
			}),
		});

		const transformed = await provider.transformRequestBody(request);
		const body = await transformed.json();

		expect(body.input[0]).toMatchObject({
			type: "function_call",
			call_id: "call_1",
			name: "search",
			arguments: JSON.stringify({ query: "hello" }),
			status: "completed",
		});
		expect(body.input[1]).toMatchObject({
			type: "function_call_output",
			call_id: "call_1",
			output: "result",
			status: "completed",
		});
	});

	it("keeps default Codex reasoning effort when Claude effort is absent", async () => {
		const provider = new CodexProvider();
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-3-5-sonnet-20241022",
				max_tokens: 100,
				messages: [{ role: "user", content: "Hello" }],
			}),
		});

		const transformed = await provider.transformRequestBody(request);
		const body = await transformed.json();

		expect(body.reasoning).toEqual({ effort: "medium" });
	});

	it("defaults omitted Fable-origin GPT-5.6 Sol effort to xhigh and consumes the logical-family header", async () => {
		const provider = new CodexProvider();
		const account = {
			model_mappings: JSON.stringify({ opus: "gpt-5.6-sol" }),
		} as Parameters<typeof provider.transformRequestBody>[1];
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				[CODEX_LOGICAL_MODEL_FAMILY_HEADER]: "fable",
			},
			body: JSON.stringify({
				// The concrete fallback body no longer identifies the logical origin.
				model: "claude-opus-5",
				max_tokens: 100,
				messages: [{ role: "user", content: "Hello" }],
			}),
		});

		const transformed = await provider.transformRequestBody(request, account);
		const body = await transformed.clone().json();

		expect(body.model).toBe("gpt-5.6-sol");
		expect(body.reasoning).toEqual({ effort: "xhigh" });
		expect(
			transformed.headers.get(CODEX_LOGICAL_MODEL_FAMILY_HEADER),
		).toBeNull();
	});

	it("infers Fable origin from the direct request body when the trusted carrier is absent", async () => {
		const provider = new CodexProvider();
		const account = {
			model_mappings: JSON.stringify({ fable: "gpt-5.6-sol" }),
		} as Parameters<typeof provider.transformRequestBody>[1];
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-fable-5",
				max_tokens: 100,
				messages: [{ role: "user", content: "Hello" }],
			}),
		});

		const transformed = await provider.transformRequestBody(request, account);
		const body = await transformed.json();

		expect(body.model).toBe("gpt-5.6-sol");
		expect(body.reasoning).toEqual({ effort: "xhigh" });
	});

	it("keeps a present trusted family carrier authoritative over the request body", async () => {
		const provider = new CodexProvider();
		const account = {
			model_mappings: JSON.stringify({ fable: "gpt-5.6-sol" }),
		} as Parameters<typeof provider.transformRequestBody>[1];
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				[CODEX_LOGICAL_MODEL_FAMILY_HEADER]: "opus",
			},
			body: JSON.stringify({
				model: "claude-fable-5",
				max_tokens: 100,
				messages: [{ role: "user", content: "Hello" }],
			}),
		});

		const transformed = await provider.transformRequestBody(request, account);
		const body = await transformed.json();

		expect(body.model).toBe("gpt-5.6-sol");
		expect(body.reasoning).toEqual({ effort: "medium" });
	});

	it.each([
		"  openai/gpt-5.6-sol  ",
		"azure/openai/gpt-5.6-sol-preview",
	])("defaults omitted Fable-origin %j effort to xhigh", async (targetModel) => {
		const provider = new CodexProvider();
		const account = {
			model_mappings: JSON.stringify({ fable: targetModel }),
		} as Parameters<typeof provider.transformRequestBody>[1];
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				[CODEX_LOGICAL_MODEL_FAMILY_HEADER]: "fable",
			},
			body: JSON.stringify({
				model: "claude-fable-5",
				max_tokens: 100,
				messages: [{ role: "user", content: "Hello" }],
			}),
		});

		const transformed = await provider.transformRequestBody(request, account);
		const body = await transformed.json();

		expect(body.reasoning).toEqual({ effort: "xhigh" });
	});

	it.each([
		"minimal",
		"low",
		"medium",
		"high",
		"xhigh",
		"max",
	])("preserves explicit %s effort for Fable-origin GPT-5.6 Sol requests", async (effort) => {
		const provider = new CodexProvider();
		const account = {
			model_mappings: JSON.stringify({ fable: "gpt-5.6-sol" }),
		} as Parameters<typeof provider.transformRequestBody>[1];
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				[CODEX_LOGICAL_MODEL_FAMILY_HEADER]: "fable",
			},
			body: JSON.stringify({
				model: "claude-fable-5",
				max_tokens: 100,
				reasoning: { effort },
				messages: [{ role: "user", content: "Hello" }],
			}),
		});

		const transformed = await provider.transformRequestBody(request, account);
		const body = await transformed.json();
		expect(body.reasoning).toEqual({ effort });
	});

	it("honors Claude Code output_config effort without forwarding the Anthropic field", async () => {
		const provider = new CodexProvider();
		const account = {
			model_mappings: JSON.stringify({ fable: "gpt-5.6-sol" }),
		} as Parameters<typeof provider.transformRequestBody>[1];
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				[CODEX_LOGICAL_MODEL_FAMILY_HEADER]: "fable",
			},
			body: JSON.stringify({
				model: "claude-fable-5",
				max_tokens: 100,
				output_config: { effort: "max" },
				messages: [{ role: "user", content: "Hello" }],
			}),
		});

		const transformed = await provider.transformRequestBody(request, account);
		const body = await transformed.json();

		expect(body.reasoning).toEqual({ effort: "max" });
		expect(body.output_config).toBeUndefined();
	});

	it("translates Anthropic output_config.format json_schema into Responses text.format", async () => {
		const provider = new CodexProvider();
		const account = {
			model_mappings: JSON.stringify({ haiku: "gpt-5.4-mini" }),
		} as Parameters<typeof provider.transformRequestBody>[1];
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				[CODEX_LOGICAL_MODEL_FAMILY_HEADER]: "haiku",
			},
			body: JSON.stringify({
				model: "claude-haiku-5-5",
				max_tokens: 200,
				output_config: {
					effort: "low",
					format: {
						type: "json_schema",
						schema: {
							$schema: "https://json-schema.org/draft/2020-12/schema",
							type: "object",
							properties: {
								status: { type: "string", enum: ["working", "done"] },
							},
							required: ["status"],
							additionalProperties: false,
						},
					},
				},
				messages: [{ role: "user", content: "Classify status" }],
			}),
		});

		const transformed = await provider.transformRequestBody(request, account);
		const body = await transformed.json();

		expect(body.reasoning).toEqual({ effort: "low" });
		expect(body.output_config).toBeUndefined();
		expect(body.text).toEqual({
			format: {
				type: "json_schema",
				name: "response",
				strict: true,
				schema: {
					type: "object",
					properties: {
						status: { type: "string", enum: ["working", "done"] },
					},
					required: ["status"],
					additionalProperties: false,
				},
			},
		});
	});

	it("sets strict: false on Codex text.format when json_schema has optional fields or omits additionalProperties", async () => {
		const provider = new CodexProvider();
		const account = {
			model_mappings: JSON.stringify({ haiku: "gpt-5.4-mini" }),
		} as Parameters<typeof provider.transformRequestBody>[1];
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				[CODEX_LOGICAL_MODEL_FAMILY_HEADER]: "haiku",
			},
			body: JSON.stringify({
				model: "claude-haiku-5-5",
				max_tokens: 200,
				output_config: {
					format: {
						type: "json_schema",
						name: "verdict_schema",
						schema: {
							type: "object",
							properties: {
								verdict: { type: "string" },
								detail: { type: "string" },
							},
							required: ["verdict"],
						},
					},
				},
				messages: [{ role: "user", content: "Judge" }],
			}),
		});

		const transformed = await provider.transformRequestBody(request, account);
		const body = await transformed.json();

		expect(body.text).toEqual({
			format: {
				type: "json_schema",
				name: "verdict_schema",
				strict: false,
				schema: {
					type: "object",
					properties: {
						verdict: { type: "string" },
						detail: { type: "string" },
					},
					required: ["verdict"],
				},
			},
		});
	});

	it("omits Codex text when output_config.format is absent or non-json_schema", async () => {
		const provider = new CodexProvider();
		const account = {
			model_mappings: JSON.stringify({ haiku: "gpt-5.4-mini" }),
		} as Parameters<typeof provider.transformRequestBody>[1];
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				[CODEX_LOGICAL_MODEL_FAMILY_HEADER]: "haiku",
			},
			body: JSON.stringify({
				model: "claude-haiku-5-5",
				max_tokens: 200,
				output_config: { format: { type: "text" } },
				messages: [{ role: "user", content: "Hi" }],
			}),
		});

		const transformed = await provider.transformRequestBody(request, account);
		const body = await transformed.json();

		expect(body.text).toBeUndefined();
	});

	it("preserves explicit passthrough text over output_config.format on Codex", async () => {
		const provider = new CodexProvider();
		const account = {
			model_mappings: JSON.stringify({ haiku: "gpt-5.4-mini" }),
		} as Parameters<typeof provider.transformRequestBody>[1];
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				[CODEX_LOGICAL_MODEL_FAMILY_HEADER]: "haiku",
			},
			body: JSON.stringify({
				model: "claude-haiku-5-5",
				max_tokens: 200,
				__hov_router_codex_passthrough: {
					text: { verbosity: "low" },
				},
				output_config: {
					format: {
						type: "json_schema",
						schema: {
							type: "object",
							properties: { a: { type: "string" } },
							required: ["a"],
							additionalProperties: false,
						},
					},
				},
				messages: [{ role: "user", content: "Hi" }],
			}),
		});

		const transformed = await provider.transformRequestBody(request, account);
		const body = await transformed.json();

		expect(body.text).toEqual({ verbosity: "low" });
	});

	it("uses captured account-local catalog efforts without changing explicit requests after refresh", async () => {
		const account = {
			id: "reasoning-first",
			model_mappings: JSON.stringify({ fable: "gpt-6-wide" }),
		} as NonNullable<Parameters<CodexProvider["transformRequestBody"]>[1]>;
		const model = {
			id: "gpt-6-wide",
			contextWindow: 272_000,
			maxContextWindow: 4_000_000,
			effectiveContextPercent: 95,
		};
		setCodexAccountModelContextMetadata(account.id, [
			{
				...model,
				supportedReasoningEfforts: ["high"],
				defaultReasoningEffort: "high",
			},
		]);
		try {
			const provider = new CodexProvider();
			const identity = provider.captureAttemptIdentity(account);
			setCodexAccountModelContextMetadata(account.id, [
				{
					...model,
					supportedReasoningEfforts: ["low", "xhigh"],
					defaultReasoningEffort: "low",
				},
			]);
			const request = (effort?: string) =>
				new Request("https://example.com/v1/messages", {
					method: "POST",
					headers: {
						"content-type": "application/json",
						[CODEX_LOGICAL_MODEL_FAMILY_HEADER]: "fable",
						"x-hov-router-final-model": "gpt-6-wide",
					},
					body: JSON.stringify({
						model: "claude-fable-5",
						max_tokens: 100,
						...(effort ? { output_config: { effort } } : {}),
						messages: [{ role: "user", content: "Hello" }],
					}),
				});
			const explicit = await provider.transformRequestBody(
				request("xhigh"),
				account,
				undefined,
				identity,
			);
			expect((await explicit.clone().json()).reasoning).toEqual({
				effort: "high",
			});
			const automatic = await provider.transformRequestBody(
				request(),
				account,
				undefined,
				identity,
			);
			expect((await automatic.clone().json()).reasoning).toEqual({
				effort: "high",
			});
		} finally {
			clearCodexAccountModelContextMetadata(account.id);
		}
	});

	it("sends ultra where the account's catalog advertises it and clamps it where it does not", async () => {
		const account = {
			id: "reasoning-ultra",
			model_mappings: null,
		} as NonNullable<Parameters<CodexProvider["transformRequestBody"]>[1]>;
		const noContext = {
			contextWindow: 272_000,
			maxContextWindow: 4_000_000,
			effectiveContextPercent: 95,
		};
		setCodexAccountModelContextMetadata(account.id, [
			{
				id: "gpt-7-nova",
				...noContext,
				supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "ultra"],
				defaultReasoningEffort: "medium",
			},
			{
				id: "gpt-7-lumen",
				...noContext,
				supportedReasoningEfforts: ["low", "medium", "high", "xhigh"],
				defaultReasoningEffort: "medium",
			},
		]);
		try {
			const provider = new CodexProvider();
			const sent = async (physicalModel: string, effort: string) => {
				const request = new Request("https://example.com/v1/messages", {
					method: "POST",
					headers: {
						"content-type": "application/json",
						"x-hov-router-final-model": physicalModel,
					},
					body: JSON.stringify({
						model: physicalModel,
						max_tokens: 100,
						reasoning: { effort },
						messages: [{ role: "user", content: "Hello" }],
					}),
				});
				const body = await provider.transformRequestBody(request, account);
				return (await body.clone().json()).reasoning;
			};
			expect(await sent("gpt-7-nova", "ultra")).toEqual({ effort: "ultra" });
			// The catalog list, not a pass-through, decides: nova lists no max.
			expect(await sent("gpt-7-nova", "max")).toEqual({ effort: "xhigh" });
			expect(await sent("gpt-7-lumen", "ultra")).toEqual({ effort: "xhigh" });

			// A /v1/responses request reaches the provider with its reasoning in
			// the adapter's Codex passthrough rather than on the message body.
			const responses = new Request("https://example.com/v1/messages", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"x-hov-router-final-model": "gpt-7-nova",
				},
				body: JSON.stringify({
					model: "gpt-7-nova",
					max_tokens: 100,
					messages: [{ role: "user", content: "Hello" }],
					__hov_router_codex_passthrough: {
						model: "gpt-7-nova",
						reasoning: { effort: "ultra" },
					},
				}),
			});
			const responsesBody = await provider.transformRequestBody(
				responses,
				account,
			);
			expect((await responsesBody.clone().json()).reasoning).toEqual({
				effort: "ultra",
			});
		} finally {
			clearCodexAccountModelContextMetadata(account.id);
		}
	});

	it("rejects conflicting official and legacy Anthropic effort fields", async () => {
		const provider = new CodexProvider();
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-fable-5",
				max_tokens: 100,
				output_config: { effort: "max" },
				reasoning: { effort: "xhigh" },
				messages: [{ role: "user", content: "Hello" }],
			}),
		});

		await expect(provider.transformRequestBody(request)).rejects.toThrow(
			"output_config.effort conflicts with reasoning.effort",
		);
	});

	it.each([
		["sonnet", "claude-sonnet-4-5", "gpt-5.6-sol"],
		["fable", "claude-fable-5", "gpt-5.5"],
		["fable", "claude-fable-5", "gpt-5.6-terra"],
		["fable", "claude-fable-5", "gpt-5.6-solar"],
	])("keeps the medium default for %s-origin %s requests targeting %s", async (logicalFamily, sourceModel, targetModel) => {
		const provider = new CodexProvider();
		const account = {
			model_mappings: JSON.stringify({
				[logicalFamily]: targetModel,
			}),
		} as Parameters<typeof provider.transformRequestBody>[1];
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				[CODEX_LOGICAL_MODEL_FAMILY_HEADER]: logicalFamily,
			},
			body: JSON.stringify({
				model: sourceModel,
				max_tokens: 100,
				messages: [{ role: "user", content: "Hello" }],
			}),
		});

		const transformed = await provider.transformRequestBody(request, account);
		const body = await transformed.json();
		expect(body.reasoning).toEqual({ effort: "medium" });
	});

	it.each([
		"",
		"   ",
	])("ignores a blank final-model carrier %j", async (finalModel) => {
		const provider = new CodexProvider();
		const account = {
			model_mappings: JSON.stringify({ sonnet: "gpt-5.4" }),
		} as Parameters<typeof provider.transformRequestBody>[1];
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-hov-router-final-model": finalModel,
			},
			body: JSON.stringify({
				model: "claude-sonnet-4-5",
				max_tokens: 100,
				messages: [{ role: "user", content: "Hello" }],
			}),
		});

		const transformed = await provider.transformRequestBody(request, account);
		const body = await transformed.json();

		expect(body.model).toBe("gpt-5.4");
		expect(body.reasoning).toEqual({ effort: "medium" });
	});

	it("validates explicit effort against the final physical model", async () => {
		const provider = new CodexProvider();
		const requestFor = (finalModel: string) =>
			new Request("https://example.com/v1/messages", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					[CODEX_LOGICAL_MODEL_FAMILY_HEADER]: "fable",
					"x-hov-router-final-model": finalModel,
				},
				body: JSON.stringify({
					model: "claude-fable-5",
					max_tokens: 100,
					output_config: { effort: "max" },
					messages: [{ role: "user", content: "Hello" }],
				}),
			});

		const finalSol = await provider.transformRequestBody(
			requestFor("gpt-5.6-sol"),
			{
				model_mappings: JSON.stringify({ fable: "gpt-5.4-mini" }),
			} as Parameters<typeof provider.transformRequestBody>[1],
		);
		expect(await finalSol.json()).toMatchObject({
			model: "gpt-5.6-sol",
			reasoning: { effort: "max" },
		});

		const finalMini = await provider.transformRequestBody(
			requestFor("gpt-5.4-mini"),
			{
				model_mappings: JSON.stringify({ fable: "gpt-5.6-sol" }),
			} as Parameters<typeof provider.transformRequestBody>[1],
		);
		expect(await finalMini.json()).toMatchObject({
			model: "gpt-5.4-mini",
			reasoning: { effort: "medium" },
		});
	});

	it("strips the logical-family header from processed responses", async () => {
		const provider = new CodexProvider();
		const transformed = await provider.processResponse(
			new Response(JSON.stringify({ error: { message: "bad request" } }), {
				status: 400,
				headers: {
					"content-type": "application/json",
					[CODEX_LOGICAL_MODEL_FAMILY_HEADER]: "fable",
				},
			}),
			null,
		);

		expect(
			transformed.headers.get(CODEX_LOGICAL_MODEL_FAMILY_HEADER),
		).toBeNull();
	});

	it("rejects unsupported reasoning effort values", async () => {
		const provider = new CodexProvider();
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-3-5-sonnet-20241022",
				max_tokens: 100,
				reasoning: { effort: "extreme" },
				messages: [{ role: "user", content: "Hello" }],
			}),
		});

		await expect(provider.transformRequestBody(request)).rejects.toThrow(
			"reasoning.effort must be one of: minimal, low, medium, high, xhigh, max",
		);
	});

	it("downgrades efforts unsupported by the mapped Codex model", async () => {
		const provider = new CodexProvider();
		const account = {
			model_mappings: JSON.stringify({ sonnet: "gpt-5.4-mini" }),
		} as Parameters<typeof provider.transformRequestBody>[1];

		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-3-5-sonnet-20241022",
				max_tokens: 100,
				reasoning: { effort: "xhigh" },
				messages: [{ role: "user", content: "Hello" }],
			}),
		});

		const transformed = await provider.transformRequestBody(request, account);
		const body = await transformed.json();
		expect(body.reasoning).toEqual({ effort: "medium" });
	});

	it("omits empty Read.pages when replaying Anthropic history to Codex", async () => {
		const provider = new CodexProvider();
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-3-5-sonnet-20241022",
				max_tokens: 100,
				messages: [
					{
						role: "assistant",
						content: [
							{
								type: "tool_use",
								id: "call_read_1",
								name: "Read",
								input: {
									file_path: "/tmp/full.diff",
									offset: 0,
									limit: 2000,
									pages: "",
								},
							},
						],
					},
				],
			}),
		});

		const transformed = await provider.transformRequestBody(request);
		const body = await transformed.json();

		expect(body.input[0]).toMatchObject({
			type: "function_call",
			call_id: "call_read_1",
			name: "Read",
		});
		expect(JSON.parse(body.input[0].arguments)).toEqual({
			file_path: "/tmp/full.diff",
			offset: 0,
			limit: 2000,
		});
	});

	it("normalizes stored WebSearch tool_use input when replaying Anthropic history to Codex", async () => {
		const provider = new CodexProvider();
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-3-5-sonnet-20241022",
				max_tokens: 100,
				messages: [
					{
						role: "assistant",
						content: [
							{
								type: "tool_use",
								id: "call_search_1",
								name: "WebSearch",
								input: {
									query: "latest earnings",
									allowed_domains: [" investors.example.com ", ""],
									blocked_domains: ["spam.example.com"],
								},
							},
						],
					},
				],
			}),
		});

		const transformed = await provider.transformRequestBody(request);
		const body = await transformed.json();

		expect(body.input[0]).toMatchObject({
			type: "function_call",
			call_id: "call_search_1",
			name: "WebSearch",
		});
		expect(JSON.parse(body.input[0].arguments)).toEqual({
			query: "latest earnings",
			allowed_domains: ["investors.example.com"],
		});
	});

	it("preserves falsy non-object tool_use input when replaying Anthropic history to Codex", async () => {
		const provider = new CodexProvider();
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-3-5-sonnet-20241022",
				max_tokens: 100,
				messages: [
					{
						role: "assistant",
						content: [
							{
								type: "tool_use",
								id: "call_generic_1",
								name: "generic_tool",
								input: "",
							},
							{
								type: "tool_use",
								id: "call_generic_2",
								name: "generic_tool",
								input: null,
							},
						],
					},
				],
			}),
		});

		const transformed = await provider.transformRequestBody(request);
		const body = await transformed.json();

		expect(body.input[0]).toMatchObject({
			type: "function_call",
			call_id: "call_generic_1",
			name: "generic_tool",
		});
		expect(body.input[0].arguments).toBe('""');
		expect(body.input[1]).toMatchObject({
			type: "function_call",
			call_id: "call_generic_2",
			name: "generic_tool",
		});
		expect(body.input[1].arguments).toBe("null");
	});

	it("omits max_output_tokens for the ChatGPT subscription endpoint and URL variants", async () => {
		const provider = new CodexProvider();
		const cases = [
			{ url: CODEX_DEFAULT_ENDPOINT, maxTokens: 4096 },
			{ url: `${CODEX_DEFAULT_ENDPOINT}/`, maxTokens: 100.7 },
			{ url: `${CODEX_DEFAULT_ENDPOINT}?source=test`, maxTokens: 100.7 },
		];

		for (const { url, maxTokens } of cases) {
			const request = new Request(url, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					model: "claude-3-5-sonnet-20241022",
					max_tokens: maxTokens,
					messages: [{ role: "user", content: "Hello" }],
				}),
			});

			const transformed = await provider.transformRequestBody(request);
			const body = await transformed.json();

			expect(body).not.toHaveProperty("max_output_tokens");
		}
	});

	it("preserves legacy max_output_tokens mapping for valid custom endpoints", async () => {
		const provider = new CodexProvider();
		const cases = [
			{ maxTokens: 4096, expected: 4096 },
			{ maxTokens: 100.7, expected: 100 },
			{ maxTokens: 0.7, expected: 0 },
			{ maxTokens: 0, expected: 1 },
			{ maxTokens: -1, expected: undefined },
			{ maxTokens: undefined, expected: undefined },
		];

		for (const { maxTokens, expected } of cases) {
			const requestBody: Record<string, unknown> = {
				model: "claude-3-5-sonnet-20241022",
				messages: [{ role: "user", content: "Hello" }],
			};
			if (maxTokens !== undefined) requestBody.max_tokens = maxTokens;
			const request = new Request("https://example.test/codex/responses", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(requestBody),
			});

			const transformed = await provider.transformRequestBody(request);
			const body = await transformed.json();

			if (expected === undefined) {
				expect(body).not.toHaveProperty("max_output_tokens");
			} else {
				expect(body.max_output_tokens).toBe(expected);
			}
		}
	});

	it("returns a local Anthropic error for max_tokens: 0 on the subscription endpoint", async () => {
		const provider = new CodexProvider();
		const request = new Request(CODEX_DEFAULT_ENDPOINT, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-3-5-sonnet-20241022",
				max_tokens: 0,
				messages: [{ role: "user", content: "Hello" }],
			}),
		});

		const transformed = await provider.transformRequestBody(request);
		const body = await transformed.json();

		expect(transformed.headers.get("x-hov-router-synthetic-response")).toBe(
			"true",
		);
		expect(transformed.headers.get("x-hov-router-synthetic-status")).toBe(
			"400",
		);
		expect(transformed.url).toBe("https://hov-router.local/codex/response");
		expect(body).toEqual({
			type: "error",
			error: {
				type: "invalid_request_error",
				message: "Codex subscription requests do not support max_tokens: 0.",
			},
		});
	});

	it("rejects negative max_tokens locally for the subscription endpoint", async () => {
		const provider = new CodexProvider();
		const request = new Request(CODEX_DEFAULT_ENDPOINT, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-3-5-sonnet-20241022",
				max_tokens: -1,
				messages: [{ role: "user", content: "Hello" }],
			}),
		});

		const transformed = await provider.transformRequestBody(request);
		const body = await transformed.json();

		expect(transformed.headers.get("x-hov-router-synthetic-response")).toBe(
			"true",
		);
		expect(transformed.headers.get("x-hov-router-synthetic-status")).toBe(
			"400",
		);
		expect(body).toEqual({
			type: "error",
			error: {
				type: "invalid_request_error",
				message: "Codex subscription requests do not support max_tokens: -1.",
			},
		});
	});

	it("falls back from an invalid custom endpoint and applies subscription rules", async () => {
		const provider = new CodexProvider();
		const account = {
			name: "invalid-codex",
			custom_endpoint: "not-a-url",
		} as Parameters<typeof provider.buildUrl>[2];
		const resolvedUrl = provider.buildUrl("/v1/messages", "", account);
		expect(resolvedUrl).toBe(CODEX_DEFAULT_ENDPOINT);

		const request = new Request(resolvedUrl, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-3-5-sonnet-20241022",
				max_tokens: 4096,
				messages: [{ role: "user", content: "Hello" }],
			}),
		});

		const transformed = await provider.transformRequestBody(request, account);
		const body = await transformed.json();

		expect(body).not.toHaveProperty("max_output_tokens");
	});
});

describe("CodexProvider.parseRateLimit", () => {
	it("treats 529 with no reset headers as rate limited, with no synthesized resetTime", () => {
		const provider = new CodexProvider();
		const response = new Response(null, { status: 529 });

		const info = provider.parseRateLimit(response);

		expect(info.isRateLimited).toBeTrue();
		expect(info.resetTime).toBeUndefined();
	});

	it("uses the soonest reset header when a 529 carries reset hints", () => {
		const provider = new CodexProvider();
		const secondaryResetSeconds = Math.floor(Date.now() / 1000) + 120;
		const primaryResetSeconds = Math.floor(Date.now() / 1000) + 60;
		const response = new Response(null, {
			status: 529,
			headers: {
				"x-codex-primary-reset-at": String(primaryResetSeconds),
				"x-codex-secondary-reset-at": String(secondaryResetSeconds),
			},
		});

		const info = provider.parseRateLimit(response);

		expect(info.isRateLimited).toBeTrue();
		expect(info.resetTime).toBe(primaryResetSeconds * 1000);
	});

	it("keeps a 429 without an upstream reset unverified", () => {
		const provider = new CodexProvider();
		const response = new Response(null, { status: 429 });

		const info = provider.parseRateLimit(response);

		expect(info.isRateLimited).toBeTrue();
		expect(info.resetTime).toBeUndefined();
		expect(info.reason).toBeUndefined();
	});

	it("does not treat a non-exhausted Codex usage-window reset as verified 429 provenance", () => {
		const provider = new CodexProvider();
		const resetSeconds = Math.floor(Date.now() / 1000) + 120;
		const response = new Response(null, {
			status: 429,
			headers: {
				"x-codex-primary-used-percent": "42",
				"x-codex-primary-window-minutes": "300",
				"x-codex-primary-reset-at": String(resetSeconds),
			},
		});

		const info = provider.parseRateLimit(response);

		expect(info).toEqual({
			isRateLimited: true,
			resetTime: undefined,
			reason: undefined,
		});
	});

	it("does not infer recovery from conflicting Codex usage windows", () => {
		const provider = new CodexProvider();
		const earlierSiblingReset = Math.floor(Date.now() / 1000) + 30;
		const exhaustedWindowReset = Math.floor(Date.now() / 1000) + 180;
		const response = new Response(null, {
			status: 429,
			headers: {
				"x-codex-primary-used-percent": "100",
				"x-codex-primary-reset-at": String(exhaustedWindowReset),
				"x-codex-secondary-used-percent": "42",
				"x-codex-secondary-reset-at": String(earlierSiblingReset),
			},
		});

		expect(provider.parseRateLimit(response)).toEqual({
			isRateLimited: true,
			resetTime: undefined,
			reason: undefined,
		});
	});

	it("uses only the reset paired with an exhausted Codex usage window", () => {
		const provider = new CodexProvider();
		const earlierNonExhaustedReset = Math.floor(Date.now() / 1000) + 30;
		const exhaustedWindowReset = Math.floor(Date.now() / 1000) + 180;
		const response = new Response(null, {
			status: 429,
			headers: {
				"x-codex-primary-used-percent": "100",
				"x-codex-primary-window-minutes": "300",
				"x-codex-primary-reset-at": String(exhaustedWindowReset),
				"x-codex-secondary-used-percent": "42",
				"x-codex-secondary-window-minutes": "10080",
				"x-codex-secondary-reset-at": String(earlierNonExhaustedReset),
			},
		});

		expect(provider.parseRateLimit(response)).toEqual({
			isRateLimited: true,
			resetTime: exhaustedWindowReset * 1000,
			reason: "upstream_429_with_reset",
		});
	});

	it("uses the latest reset when multiple Codex usage windows are exhausted", () => {
		const provider = new CodexProvider();
		const primaryReset = Math.floor(Date.now() / 1000) + 60;
		const secondaryReset = Math.floor(Date.now() / 1000) + 180;
		const response = new Response(null, {
			status: 429,
			headers: {
				"x-codex-primary-used-percent": "100",
				"x-codex-primary-window-minutes": "300",
				"x-codex-primary-reset-at": String(primaryReset),
				"x-codex-secondary-used-percent": "101",
				"x-codex-secondary-window-minutes": "10080",
				"x-codex-secondary-reset-at": String(secondaryReset),
			},
		});

		expect(provider.parseRateLimit(response)).toEqual({
			isRateLimited: true,
			resetTime: secondaryReset * 1000,
			reason: "upstream_429_with_reset",
		});
	});

	it("accepts a relative reset paired with an exhausted Codex usage window", () => {
		const provider = new CodexProvider();
		const before = Date.now();
		const response = new Response(null, {
			status: 429,
			headers: {
				"x-codex-primary-used-percent": "100",
				"x-codex-primary-window-minutes": "300",
				"x-codex-primary-reset-after-seconds": "3600",
			},
		});

		const info = provider.parseRateLimit(response);

		expect(info.reason).toBe("upstream_429_with_reset");
		expect(info.resetTime).toBeGreaterThanOrEqual(before + 3_600_000);
		expect(info.resetTime).toBeLessThan(before + 3_601_000);
	});

	it("keeps inferred recovery unverified when any exhausted Codex window lacks a valid reset", () => {
		const provider = new CodexProvider();
		const primaryReset = Math.floor(Date.now() / 1000) + 60;
		const response = new Response(null, {
			status: 429,
			headers: {
				"x-codex-primary-used-percent": "100",
				"x-codex-primary-window-minutes": "300",
				"x-codex-primary-reset-at": String(primaryReset),
				"x-codex-secondary-used-percent": "100",
				"x-codex-secondary-window-minutes": "10080",
			},
		});

		expect(provider.parseRateLimit(response)).toEqual({
			isRateLimited: true,
			resetTime: undefined,
			reason: undefined,
		});
	});

	it("does not infer verified 429 recovery from legacy Codex reset aliases", () => {
		const provider = new CodexProvider();
		const response = new Response(null, {
			status: 429,
			headers: {
				"x-codex-5h-reset-at": String(Math.floor(Date.now() / 1000) + 60),
				"x-codex-7d-reset-at": String(Math.floor(Date.now() / 1000) + 180),
			},
		});

		expect(provider.parseRateLimit(response)).toEqual({
			isRateLimited: true,
			resetTime: undefined,
			reason: undefined,
		});
	});

	it("accepts direct standard 429 recovery headers with verified provenance", () => {
		const provider = new CodexProvider();
		const before = Date.now();
		const retryAfter = provider.parseRateLimit(
			new Response(null, {
				status: 429,
				headers: { "retry-after": "120" },
			}),
		);
		const resetSeconds = Math.floor(before / 1000) + 180;
		const resetHeader = provider.parseRateLimit(
			new Response(null, {
				status: 429,
				headers: { "x-ratelimit-reset": String(resetSeconds) },
			}),
		);

		expect(retryAfter.reason).toBe("upstream_429_with_reset");
		expect(retryAfter.resetTime).toBeGreaterThanOrEqual(before + 120_000);
		expect(resetHeader).toMatchObject({
			resetTime: resetSeconds * 1000,
			reason: "upstream_429_with_reset",
		});
	});

	it("keeps Retry-After as a lower bound when earlier reset metadata conflicts", () => {
		const provider = new CodexProvider();
		const before = Date.now();
		const response = new Response(null, {
			status: 429,
			headers: {
				"retry-after": "120",
				"x-ratelimit-reset": String(Math.floor(before / 1000) + 60),
				"x-codex-primary-used-percent": "42",
				"x-codex-primary-reset-at": String(Math.floor(before / 1000) + 30),
			},
		});

		const info = provider.parseRateLimit(response);

		expect(info.reason).toBe("upstream_429_with_reset");
		expect(info.resetTime).toBeGreaterThanOrEqual(before + 120_000);
		expect(info.resetTime).toBeLessThan(before + 121_000);
	});

	it("uses a valid direct recovery hint when its sibling is invalid", () => {
		const provider = new CodexProvider();
		const resetSeconds = Math.floor(Date.now() / 1000) + 180;
		const response = new Response(null, {
			status: 429,
			headers: {
				"retry-after": String(Number.MAX_SAFE_INTEGER),
				"x-ratelimit-reset": String(resetSeconds),
			},
		});

		expect(provider.parseRateLimit(response)).toEqual({
			isRateLimited: true,
			resetTime: resetSeconds * 1000,
			reason: "upstream_429_with_reset",
		});
	});

	it("keeps valid direct recovery when exhausted-window telemetry is incomplete", () => {
		const provider = new CodexProvider();
		const before = Date.now();
		const response = new Response(null, {
			status: 429,
			headers: {
				"retry-after": "120",
				"x-codex-primary-used-percent": "100",
				"x-codex-primary-window-minutes": "300",
			},
		});

		const info = provider.parseRateLimit(response);

		expect(info.reason).toBe("upstream_429_with_reset");
		expect(info.resetTime).toBeGreaterThanOrEqual(before + 120_000);
		expect(info.resetTime).toBeLessThan(before + 121_000);
	});

	it("lets a verified exhausted-window horizon extend direct Retry-After", () => {
		const provider = new CodexProvider();
		const before = Date.now();
		const exhaustedReset = Math.floor(before / 1000) + 3600;
		const response = new Response(null, {
			status: 429,
			headers: {
				"retry-after": "120",
				"x-codex-primary-used-percent": "100",
				"x-codex-primary-window-minutes": "300",
				"x-codex-primary-reset-at": String(exhaustedReset),
				"x-codex-secondary-used-percent": "82",
				"x-codex-secondary-window-minutes": "10080",
				"x-codex-secondary-reset-at": String(
					Math.floor(before / 1000) + 6 * 24 * 60 * 60,
				),
			},
		});

		expect(provider.parseRateLimit(response)).toEqual({
			isRateLimited: true,
			resetTime: exhaustedReset * 1000,
			reason: "upstream_429_with_reset",
		});
	});

	it.each([
		"retry-after",
		"x-ratelimit-reset",
	])("rejects an overflowing %s recovery value", (header) => {
		const provider = new CodexProvider();
		const response = new Response(null, {
			status: 429,
			headers: { [header]: String(Number.MAX_SAFE_INTEGER) },
		});

		expect(provider.parseRateLimit(response)).toEqual({
			isRateLimited: true,
			resetTime: undefined,
			reason: undefined,
		});
	});

	it.each([
		[
			"retry-after",
			String(8 * 24 * 60 * 60 + 60),
			{} as Record<string, string>,
		],
		[
			"x-ratelimit-reset",
			String(Math.floor(Date.now() / 1000) + 8 * 24 * 60 * 60 + 60),
			{} as Record<string, string>,
		],
		[
			"x-codex-primary-reset-at",
			String(Math.floor(Date.now() / 1000) + 8 * 24 * 60 * 60 + 60),
			{
				"x-codex-primary-used-percent": "100",
				"x-codex-primary-window-minutes": "300",
			},
		],
	])("rejects an out-of-horizon %s recovery value", (header, value, paired) => {
		const provider = new CodexProvider();
		const response = new Response(null, {
			status: 429,
			headers: { ...paired, [header]: value },
		});

		expect(provider.parseRateLimit(response)).toEqual({
			isRateLimited: true,
			resetTime: undefined,
			reason: undefined,
		});
	});

	it.each([
		["malformed", "not-a-timestamp"],
		["non-finite", "1e309"],
		["past", String(Math.floor(Date.now() / 1000) - 60)],
	])("does not trust a %s canonical Codex reset", (_label, resetAt) => {
		const provider = new CodexProvider();
		const response = new Response(null, {
			status: 429,
			headers: { "x-codex-primary-reset-at": resetAt },
		});

		const info = provider.parseRateLimit(response);

		expect(info.isRateLimited).toBeTrue();
		expect(info.resetTime).toBeUndefined();
		expect(info.reason).toBeUndefined();
	});

	it("does not treat unrelated Codex window metadata as reset provenance", () => {
		const provider = new CodexProvider();
		const response = new Response(null, {
			status: 429,
			headers: {
				"x-codex-primary-window-minutes": "300",
				"x-codex-primary-used-percent": "100",
			},
		});

		expect(provider.parseRateLimit(response)).toEqual({
			isRateLimited: true,
			resetTime: undefined,
			reason: undefined,
		});
	});

	it("does not treat a plain 200 as rate limited even with reset headers present", () => {
		const provider = new CodexProvider();
		const resetSeconds = Math.floor(Date.now() / 1000) + 60;
		const response = new Response(null, {
			status: 200,
			headers: { "x-codex-primary-reset-at": String(resetSeconds) },
		});

		const info = provider.parseRateLimit(response);

		expect(info.isRateLimited).toBeFalse();
		expect(info.resetTime).toBe(resetSeconds * 1000);
	});
});

describe("CodexProvider.processResponse", () => {
	for (const contentType of ["text/event-stream", undefined]) {
		it(`transfers the exact drain transport through the ${contentType ?? "missing content-type"} streaming transform`, async () => {
			const provider = new CodexProvider();
			const headers = new Headers({
				"x-hov-router-request-stream": "true",
			});
			if (contentType) headers.set("content-type", contentType);
			const upstream = new Response(
				sseBody(
					eventLine("response.completed", {
						type: "response.completed",
						response: {
							id: "resp_drain_transport",
							model: "gpt-5.6-sol",
							usage: { input_tokens: 1, output_tokens: 0 },
						},
					}),
				),
				{ status: 200, headers },
			);
			const transportAbort = new AbortController();
			registerResponseDrainTransport(upstream, transportAbort);

			const transformed = await provider.processResponse(upstream, null);

			expect(getResponseDrainTransport(transformed)).toBe(transportAbort);
			await transformed.text();
		});
	}

	it("transfers the exact drain transport to the non-SSE same-body wrapper", async () => {
		const provider = new CodexProvider();
		const upstream = new Response('{"ok":true}', {
			status: 200,
			headers: { "content-type": "application/json" },
		});
		const transportAbort = new AbortController();
		registerResponseDrainTransport(upstream, transportAbort);

		const transformed = await provider.processResponse(upstream, null);

		expect(getResponseDrainTransport(transformed)).toBe(transportAbort);
		expect(await transformed.text()).toBe('{"ok":true}');
	});

	it("throttles response.in_progress pings, reopens after one second, and resets per stream", async () => {
		const provider = new CodexProvider();
		// One clock read per event, in order: each stream's response.created
		// stamps once (#643), then each response.in_progress.
		const nowValues = [9_500, 10_000, 10_999, 11_000, 11_050, 11_100];
		const nowSpy = spyOn(Date, "now").mockImplementation(
			() => nowValues.shift() ?? 11_100,
		);
		const makeProgressResponse = (id: string, progressCount: number) =>
			new Response(
				sseBody([
					...eventLine("response.created", {
						type: "response.created",
						response: { id, model: "gpt-5.4" },
					}),
					...Array.from({ length: progressCount }, () =>
						eventLine("response.in_progress", {
							type: "response.in_progress",
							response: { id, model: "gpt-5.4" },
						}),
					).flat(),
					...eventLine("response.completed", {
						type: "response.completed",
						response: {
							id,
							model: "gpt-5.4",
							usage: { input_tokens: 1, output_tokens: 0 },
						},
					}),
				]),
				{
					status: 200,
					headers: { "content-type": "text/event-stream" },
				},
			);

		try {
			const first = await provider.processResponse(
				makeProgressResponse("resp_progress_1", 3),
				null,
			);
			const firstBody = await first.text();
			const second = await provider.processResponse(
				makeProgressResponse("resp_progress_2", 1),
				null,
			);
			const secondBody = await second.text();

			expect(firstBody.match(/event: ping\n/g) ?? []).toHaveLength(2);
			expect(secondBody.match(/event: ping\n/g) ?? []).toHaveLength(1);
			expect(firstBody).toContain('event: ping\ndata: {"type":"ping"}\n\n');
			expect(firstBody).not.toContain("event: response.in_progress");
			expect(secondBody).not.toContain("event: response.in_progress");
			expect(
				codexEventCommitsOutput("response.in_progress", {
					type: "response.in_progress",
				}),
			).toBeFalse();
		} finally {
			nowSpy.mockRestore();
		}
	});

	it("keeps the HTTP Codex SSE path alive during silent reasoning", async () => {
		const provider = new CodexProvider({
			streamHeartbeatIntervalMs: 20,
			streamRawSilenceTimeoutMs: 200,
			streamDrainDeadlineMs: 150,
		});
		let upstreamController: ReadableStreamDefaultController<Uint8Array>;
		const upstream = new ReadableStream<Uint8Array>({
			start(controller) {
				upstreamController = controller;
				controller.enqueue(
					new TextEncoder().encode(
						`${eventLine("response.in_progress", {
							type: "response.in_progress",
							response: { id: "resp_silent", model: "gpt-5.6-sol" },
						}).join("\n")}\n`,
					),
				);
			},
		});
		const upstreamResponse = new Response(upstream, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});
		const drainAbort = new AbortController();
		registerResponseDrainTransport(upstreamResponse, drainAbort);
		const transformed = await provider.processResponse(
			upstreamResponse,
			null,
			undefined,
			undefined,
		);
		const reader = transformed.body?.getReader();
		if (!reader) throw new Error("transformed response has no body");
		const decoder = new TextDecoder();

		const immediate = await reader.read();
		expect(decoder.decode(immediate.value)).toBe(
			'event: ping\ndata: {"type":"ping"}\n\n',
		);

		const periodic = await Promise.race([
			reader.read(),
			Bun.sleep(100).then(() => {
				throw new Error("periodic Codex heartbeat did not arrive");
			}),
		]);
		expect(decoder.decode(periodic.value)).toBe(
			'event: ping\ndata: {"type":"ping"}\n\n',
		);

		upstreamController.enqueue(
			new TextEncoder().encode(
				`${eventLine("response.completed", {
					type: "response.completed",
					response: {
						id: "resp_silent",
						model: "gpt-5.6-sol",
						usage: { input_tokens: 1, output_tokens: 0 },
					},
				}).join("\n")}\n`,
			),
		);
		let terminalBody = "";
		while (true) {
			const { value, done } = await reader.read();
			if (done) break;
			terminalBody += decoder.decode(value, { stream: true });
		}
		expect(terminalBody).toContain("event: message_stop");
		expect(terminalBody).not.toContain("event: ping");
		await waitForAbort(drainAbort.signal, 1000);
	});

	it("keeps a committed Codex stream alive during post-output silence", async () => {
		const provider = new CodexProvider({
			streamHeartbeatIntervalMs: 20,
			streamRawSilenceTimeoutMs: 300,
		});
		let upstreamController: ReadableStreamDefaultController<Uint8Array>;
		const upstream = new ReadableStream<Uint8Array>({
			start(controller) {
				upstreamController = controller;
			},
		});
		const transformed = await provider.processResponse(
			new Response(upstream, {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			}),
			null,
		);
		const reader = transformed.body?.getReader();
		if (!reader) throw new Error("transformed response has no body");
		const decoder = new TextDecoder();

		upstreamController.enqueue(
			new TextEncoder().encode(
				`${[
					...eventLine("response.created", {
						type: "response.created",
						response: { id: "resp_committed", model: "gpt-5.6-sol" },
					}),
					...eventLine("response.output_item.added", {
						type: "response.output_item.added",
						item: { type: "message" },
						output_index: 0,
					}),
					...eventLine("response.content_part.added", {
						type: "response.content_part.added",
						part: { type: "output_text" },
					}),
					...eventLine("response.output_text.delta", {
						type: "response.output_text.delta",
						delta: "hello",
					}),
				].join("\n")}\n`,
			),
		);

		let committedBody = "";
		while (!committedBody.includes('"text":"hello"')) {
			const next = await Promise.race([
				reader.read(),
				Bun.sleep(200).then(() => {
					throw new Error("committed Codex output did not arrive");
				}),
			]);
			if (next.done) throw new Error("committed Codex stream ended early");
			committedBody += decoder.decode(next.value, { stream: true });
		}
		expect(committedBody).toContain("event: message_start");
		expect(committedBody).toContain("event: content_block_delta");

		const heartbeat = await Promise.race([
			reader.read(),
			Bun.sleep(100).then(() => {
				throw new Error("postcommit Codex heartbeat did not arrive");
			}),
		]);
		expect(decoder.decode(heartbeat.value)).toBe(
			'event: ping\ndata: {"type":"ping"}\n\n',
		);

		upstreamController.enqueue(
			new TextEncoder().encode(
				`${eventLine("response.completed", {
					type: "response.completed",
					response: {
						id: "resp_committed",
						model: "gpt-5.6-sol",
						usage: { input_tokens: 1, output_tokens: 1 },
					},
				}).join("\n")}\n`,
			),
		);
		let terminalBody = "";
		while (true) {
			const { value, done } = await reader.read();
			if (done) break;
			terminalBody += decoder.decode(value, { stream: true });
		}
		expect(terminalBody).toContain("event: message_stop");
		expect(terminalBody).not.toContain("event: ping");
	});

	it("does not let a backpressured heartbeat overtake settled terminal data", async () => {
		const provider = new CodexProvider({
			streamHeartbeatIntervalMs: 15,
			streamRawSilenceTimeoutMs: 300,
			streamDrainDeadlineMs: 100,
		});
		let upstreamController: ReadableStreamDefaultController<Uint8Array>;
		const upstream = new ReadableStream<Uint8Array>({
			start(controller) {
				upstreamController = controller;
			},
		});
		const upstreamResponse = new Response(upstream, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});
		const drainAbort = new AbortController();
		registerResponseDrainTransport(upstreamResponse, drainAbort);
		const transformed = await provider.processResponse(upstreamResponse, null);

		// The first heartbeat fills the downstream queue. Let the next heartbeat
		// become due without pulling, then settle the retained upstream read.
		await Bun.sleep(40);
		upstreamController.enqueue(
			new TextEncoder().encode(
				`${[
					...eventLine("response.created", {
						type: "response.created",
						response: { id: "resp_terminal", model: "gpt-5.6-sol" },
					}),
					...eventLine("response.completed", {
						type: "response.completed",
						response: {
							id: "resp_terminal",
							model: "gpt-5.6-sol",
							usage: { input_tokens: 1, output_tokens: 0 },
						},
					}),
				].join("\n")}\n`,
			),
		);
		await Bun.sleep(5);

		const body = await Promise.race([
			transformed.text(),
			Bun.sleep(500).then(() => {
				throw new Error("backpressured Codex stream did not terminate");
			}),
		]);
		expect(body.match(/event: ping\n/g) ?? []).toHaveLength(1);
		expect(body).toContain("event: message_start");
		expect(body).toContain("event: message_stop");
		await waitForAbort(drainAbort.signal, 1000);
	});

	it("closes a terminal stream without awaiting a hanging upstream drain", async () => {
		const provider = new CodexProvider({
			streamHeartbeatIntervalMs: 100,
			streamRawSilenceTimeoutMs: 500,
			streamDrainDeadlineMs: 150,
		});
		let readCalls = 0;
		const upstream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(
					new TextEncoder().encode(
						`${eventLine("response.completed", {
							type: "response.completed",
							response: {
								id: "resp_terminal_cancel",
								model: "gpt-5.6-sol",
								usage: { input_tokens: 1, output_tokens: 0 },
							},
						}).join("\n")}\n`,
					),
				);
			},
			pull() {
				readCalls++;
				if (readCalls === 1) return;
				return new Promise<void>(() => {});
			},
		});
		const upstreamResponse = new Response(upstream, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});
		const drainAbort = new AbortController();
		registerResponseDrainTransport(upstreamResponse, drainAbort);
		const transformed = await provider.processResponse(upstreamResponse, null);

		const body = await Promise.race([
			transformed.text(),
			Bun.sleep(500).then(() => {
				throw new Error("terminal Codex stream did not reach EOF");
			}),
		]);
		expect(body).toContain("event: message_stop");
		await waitForAbort(drainAbort.signal, 1000);
	});

	it("prefers exact-response transport ownership over an explicit controller", async () => {
		const provider = new CodexProvider({
			streamHeartbeatIntervalMs: 15,
			streamRawSilenceTimeoutMs: 70,
			streamDrainDeadlineMs: 100,
		});
		const upstream = new ReadableStream<Uint8Array>({
			pull() {
				return new Promise<void>(() => {});
			},
		});
		const upstreamResponse = new Response(upstream, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});
		const registeredDrainAbort = new AbortController();
		const explicitDrainAbort = new AbortController();
		registerResponseDrainTransport(upstreamResponse, registeredDrainAbort);

		const transformed = await provider.processResponse(
			upstreamResponse,
			null,
			undefined,
			explicitDrainAbort,
		);
		await Promise.race([
			transformed.text(),
			Bun.sleep(300).then(() => {
				throw new Error("timed-out Codex stream did not reach EOF");
			}),
		]);
		await waitForAbort(registeredDrainAbort.signal, 1000);
		expect(explicitDrainAbort.signal.aborted).toBe(false);
	});

	it("terminates raw-upstream silence after synthetic keepalive output", async () => {
		const provider = new CodexProvider({
			streamHeartbeatIntervalMs: 15,
			streamRawSilenceTimeoutMs: 70,
			streamDrainDeadlineMs: 150,
		});
		const upstream = new ReadableStream<Uint8Array>({
			pull() {
				return new Promise<void>(() => {});
			},
		});
		const upstreamResponse = new Response(upstream, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});
		const drainAbort = new AbortController();
		registerResponseDrainTransport(upstreamResponse, drainAbort);
		const transformed = await provider.processResponse(upstreamResponse, null);
		// Do not consume downstream until after the hard deadline. Upstream
		// cleanup must not wait for capacity to emit the terminal error.
		await Bun.sleep(90);
		const body = await Promise.race([
			transformed.text(),
			Bun.sleep(300).then(() => {
				throw new Error("timed-out Codex stream did not reach EOF");
			}),
		]);

		expect(body.match(/event: ping\n/g) ?? []).toHaveLength(1);
		expect(body.match(/event: error\n/g) ?? []).toHaveLength(1);
		expect(body).toContain(
			'"error":{"type":"api_error","message":"Codex upstream timed out while waiting for response data."}',
		);
		expect(body).not.toContain("rawSilenceTimeoutMs");
		expect(body).not.toContain("upstream_stream_read_error");
		expect(body).not.toContain("abrupt_stream_eof");
		await waitForAbort(drainAbort.signal, 1000);
	});

	it("does not prematurely close an in-flight function-call block when reasoning completes", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_interleaved", model: "gpt-5.6-sol" },
			}),
			...eventLine("response.output_item.added", {
				item: { type: "function_call", call_id: "call_1", name: "Read" },
				output_index: 0,
			}),
			...eventLine("response.function_call_arguments.delta", {
				delta: '{"path":',
				output_index: 0,
			}),
			...eventLine("response.output_item.done", {
				item: {
					type: "reasoning",
					id: "rs_mid",
					encrypted_content: "midstream",
				},
				output_index: 1,
			}),
			...eventLine("response.function_call_arguments.delta", {
				delta: '"x"}',
				output_index: 0,
			}),
			...eventLine("response.output_item.done", {
				item: { type: "function_call", call_id: "call_1", name: "Read" },
				output_index: 0,
			}),
			...eventLine("response.completed", {
				response: {
					model: "gpt-5.6-sol",
					usage: { input_tokens: 1, output_tokens: 1 },
				},
			}),
		]);
		const transformed = await provider.processResponse(
			new Response(upstreamBody, {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			}),
			null,
		);

		const transformedBody = await transformed.text();
		const events = transformedBody
			.split("\n")
			.filter((line) => line.startsWith("data:"))
			.map(
				(line) =>
					JSON.parse(line.slice("data:".length).trim()) as Record<
						string,
						unknown
					>,
			);

		// Block lifecycles must be strictly sequential on the wire: the deferred
		// reasoning block emits only after the in-flight tool block fully closes.
		const blockEvents = events
			.filter((event) =>
				[
					"content_block_start",
					"content_block_delta",
					"content_block_stop",
				].includes(event.type as string),
			)
			.map((event) => ({
				type: event.type,
				index: event.index,
				blockType:
					(event.content_block as Record<string, unknown>)?.type ??
					(event.delta as Record<string, unknown>)?.type,
			}));
		expect(blockEvents).toEqual([
			{ type: "content_block_start", index: 0, blockType: "tool_use" },
			{ type: "content_block_delta", index: 0, blockType: "input_json_delta" },
			{ type: "content_block_stop", index: 0, blockType: undefined },
			{
				type: "content_block_start",
				index: 1,
				blockType: "redacted_thinking",
			},
			{ type: "content_block_stop", index: 1, blockType: undefined },
		]);
		expect(events).toContainEqual({
			type: "content_block_start",
			index: 1,
			content_block: {
				type: "redacted_thinking",
				data: "bccfr1.rs_mid.midstream",
			},
		});
	});

	it("flushes deferred reasoning at stream end when the tool block never closes", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_truncated", model: "gpt-5.6-sol" },
			}),
			...eventLine("response.output_item.added", {
				item: { type: "function_call", call_id: "call_1", name: "Read" },
				output_index: 0,
			}),
			...eventLine("response.output_item.done", {
				item: {
					type: "reasoning",
					id: "rs_trunc",
					encrypted_content: "kept",
				},
				output_index: 1,
			}),
			...eventLine("response.completed", {
				response: {
					model: "gpt-5.6-sol",
					usage: { input_tokens: 1, output_tokens: 1 },
				},
			}),
		]);
		const transformed = await provider.processResponse(
			new Response(upstreamBody, {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			}),
			null,
		);

		const transformedBody = await transformed.text();
		const events = transformedBody
			.split("\n")
			.filter((line) => line.startsWith("data:"))
			.map(
				(line) =>
					JSON.parse(line.slice("data:".length).trim()) as Record<
						string,
						unknown
					>,
			);

		// The truncated tool block is closed by the terminal path, then the
		// deferred reasoning flushes at the next index — never lost, never
		// interleaved.
		expect(events).toContainEqual({
			type: "content_block_start",
			index: 1,
			content_block: {
				type: "redacted_thinking",
				data: "bccfr1.rs_trunc.kept",
			},
		});
		const stopsByIndex = events
			.filter((event) => event.type === "content_block_stop")
			.map((event) => event.index);
		expect(stopsByIndex).toEqual([0, 1]);
		const messageStopAt = events.findIndex(
			(event) => event.type === "message_stop",
		);
		const reasoningStopAt = events.findIndex(
			(event) => event.type === "content_block_stop" && event.index === 1,
		);
		expect(messageStopAt).toBeGreaterThan(reasoningStopAt);
	});

	it("skips retained reasoning with unrepresentable ids and terminates the stream", async () => {
		const provider = new CodexProvider();
		const emit = async (item: Record<string, unknown>) => {
			const upstreamBody = sseBody([
				...eventLine("response.created", {
					response: { id: "resp_ids", model: "gpt-5.6-sol" },
				}),
				...eventLine("response.output_item.done", {
					item,
					output_index: 0,
				}),
				...eventLine("response.completed", {
					response: {
						model: "gpt-5.6-sol",
						usage: { input_tokens: 1, output_tokens: 1 },
					},
				}),
			]);
			const transformed = await provider.processResponse(
				new Response(upstreamBody, {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				}),
				null,
			);
			return await transformed.text();
		};

		for (const item of [
			{ type: "reasoning", encrypted_content: "enc" },
			{ type: "reasoning", id: "", encrypted_content: "enc" },
			{ type: "reasoning", id: "rs.dotted", encrypted_content: "enc" },
			{ type: "reasoning", id: "rs$invalid", encrypted_content: "enc" },
		]) {
			const body = await emit(item);
			expect(body).not.toContain("redacted_thinking");
			expect(body).not.toContain("bccfr1.");
			expect(body.match(/event: message_delta/g)).toHaveLength(1);
			expect(body.match(/event: message_stop/g)).toHaveLength(1);
		}

		const validBody = await emit({
			type: "reasoning",
			id: "rs_deadbeef",
			encrypted_content: "enc",
		});
		expect(validBody).toContain('"data":"bccfr1.rs_deadbeef.enc"');
		expect(validBody.match(/event: message_delta/g)).toHaveLength(1);
		expect(validBody.match(/event: message_stop/g)).toHaveLength(1);

		const hyphenatedBody = await emit({
			type: "reasoning",
			id: "rs-hyphen-probe",
			encrypted_content: "enc",
		});
		expect(hyphenatedBody).toContain('"data":"bccfr1.rs-hyphen-probe.enc"');

		const replayed = await provider.transformRequestBody(
			new Request("http://localhost/v1/messages", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					model: "gpt-5.6-sol",
					max_tokens: 10,
					messages: [
						{
							role: "assistant",
							content: [
								{
									type: "redacted_thinking",
									data: "bccfr1.rs-hyphen-probe.enc",
								},
							],
						},
					],
				}),
			}),
		);
		expect((await replayed.json()).input).toContainEqual({
			type: "reasoning",
			id: "rs-hyphen-probe",
			summary: [],
			encrypted_content: "enc",
		});
	});

	it("emits retained reasoning atomically before following text", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_reasoning", model: "gpt-5.6-sol" },
			}),
			...eventLine("response.output_item.done", {
				item: {
					type: "reasoning",
					id: "rs_x",
					encrypted_content: "abc.def",
				},
				output_index: 0,
			}),
			...eventLine("response.output_item.added", {
				item: { type: "message" },
				output_index: 1,
			}),
			...eventLine("response.content_part.added", {
				part: { type: "output_text" },
			}),
			...eventLine("response.output_text.delta", { delta: "hello" }),
			...eventLine("response.output_item.done", {
				item: { type: "message" },
				output_index: 1,
			}),
			...eventLine("response.completed", {
				response: {
					model: "gpt-5.6-sol",
					usage: { input_tokens: 1, output_tokens: 1 },
				},
			}),
		]);
		const transformed = await provider.processResponse(
			new Response(upstreamBody, {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			}),
			null,
		);

		const transformedBody = await transformed.text();
		const events = transformedBody
			.split("\n")
			.filter((line) => line.startsWith("data:"))
			.map(
				(line) =>
					JSON.parse(line.slice("data:".length).trim()) as Record<
						string,
						unknown
					>,
			);
		const reasoningStartIndex = events.findIndex(
			(event) =>
				event.type === "content_block_start" &&
				(event.content_block as Record<string, unknown>)?.type ===
					"redacted_thinking",
		);

		expect(events[reasoningStartIndex]).toEqual({
			type: "content_block_start",
			index: 0,
			content_block: {
				type: "redacted_thinking",
				data: "bccfr1.rs_x.abc.def",
			},
		});
		expect(events[reasoningStartIndex + 1]).toEqual({
			type: "content_block_stop",
			index: 0,
		});
		expect(events).toContainEqual({
			type: "content_block_start",
			index: 1,
			content_block: { type: "text", text: "" },
		});
		expect(events.at(-2)?.type).toBe("message_delta");
		expect(events.at(-1)?.type).toBe("message_stop");
	});

	it("does not close a live text block when an invalid-id reasoning item is skipped", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_skip_interleave", model: "gpt-5.6-sol" },
			}),
			...eventLine("response.output_item.added", {
				item: { type: "message" },
				output_index: 0,
			}),
			...eventLine("response.content_part.added", {
				part: { type: "output_text" },
			}),
			...eventLine("response.output_text.delta", { delta: "he" }),
			// Unrepresentable id: nothing may be minted, and the live text block
			// must stay open so its remaining delta is not orphaned.
			...eventLine("response.output_item.done", {
				item: {
					type: "reasoning",
					id: "rs.invalid",
					encrypted_content: "cipher",
				},
				output_index: 1,
			}),
			...eventLine("response.output_text.delta", { delta: "llo" }),
			...eventLine("response.output_item.done", {
				item: { type: "message" },
				output_index: 0,
			}),
			...eventLine("response.completed", {
				response: {
					model: "gpt-5.6-sol",
					usage: { input_tokens: 1, output_tokens: 1 },
				},
			}),
		]);
		const transformed = await provider.processResponse(
			new Response(upstreamBody, {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			}),
			null,
		);
		const events = (await transformed.text())
			.split("\n")
			.filter((line) => line.startsWith("data:"))
			.map(
				(line) =>
					JSON.parse(line.slice("data:".length).trim()) as Record<
						string,
						unknown
					>,
			);

		const blockEvents = events
			.filter((event) =>
				[
					"content_block_start",
					"content_block_delta",
					"content_block_stop",
				].includes(event.type as string),
			)
			.map((event) => ({
				type: event.type,
				index: event.index,
				blockType:
					(event.content_block as Record<string, unknown>)?.type ??
					(event.delta as Record<string, unknown>)?.type,
			}));

		// Both deltas land inside the single open text block, which closes once.
		expect(blockEvents).toEqual([
			{ type: "content_block_start", index: 0, blockType: "text" },
			{ type: "content_block_delta", index: 0, blockType: "text_delta" },
			{ type: "content_block_delta", index: 0, blockType: "text_delta" },
			{ type: "content_block_stop", index: 0, blockType: undefined },
		]);
		// Nothing was minted for the unrepresentable id.
		expect(
			events.some(
				(event) =>
					(event.content_block as Record<string, unknown>)?.type ===
					"redacted_thinking",
			),
		).toBe(false);
	});

	it("defers reasoning that completes between text deltas of a live block", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_text_interleave", model: "gpt-5.6-sol" },
			}),
			...eventLine("response.output_item.added", {
				item: { type: "message" },
				output_index: 0,
			}),
			...eventLine("response.content_part.added", {
				part: { type: "output_text" },
			}),
			...eventLine("response.output_text.delta", { delta: "he" }),
			...eventLine("response.output_item.done", {
				item: {
					type: "reasoning",
					id: "rs_between",
					encrypted_content: "mid",
				},
				output_index: 1,
			}),
			...eventLine("response.output_text.delta", { delta: "llo" }),
			...eventLine("response.output_item.done", {
				item: { type: "message" },
				output_index: 0,
			}),
			...eventLine("response.completed", {
				response: {
					model: "gpt-5.6-sol",
					usage: { input_tokens: 1, output_tokens: 1 },
				},
			}),
		]);
		const transformed = await provider.processResponse(
			new Response(upstreamBody, {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			}),
			null,
		);
		const events = (await transformed.text())
			.split("\n")
			.filter((line) => line.startsWith("data:"))
			.map(
				(line) =>
					JSON.parse(line.slice("data:".length).trim()) as Record<
						string,
						unknown
					>,
			);

		// Both text deltas must land at index 0 inside one open block — the
		// pre-fix behavior closed the block at the reasoning boundary and
		// orphaned the second delta at an unstarted index.
		const blockEvents = events
			.filter((event) =>
				[
					"content_block_start",
					"content_block_delta",
					"content_block_stop",
				].includes(event.type as string),
			)
			.map((event) => ({
				type: event.type,
				index: event.index,
				blockType:
					(event.content_block as Record<string, unknown>)?.type ??
					(event.delta as Record<string, unknown>)?.type,
			}));
		expect(blockEvents).toEqual([
			{ type: "content_block_start", index: 0, blockType: "text" },
			{ type: "content_block_delta", index: 0, blockType: "text_delta" },
			{ type: "content_block_delta", index: 0, blockType: "text_delta" },
			{ type: "content_block_stop", index: 0, blockType: undefined },
			{
				type: "content_block_start",
				index: 1,
				blockType: "redacted_thinking",
			},
			{ type: "content_block_stop", index: 1, blockType: undefined },
		]);
		expect(events).toContainEqual({
			type: "content_block_start",
			index: 1,
			content_block: {
				type: "redacted_thinking",
				data: "bccfr1.rs_between.mid",
			},
		});
	});

	it("closes open text before emitting retained reasoning atomically", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_reasoning_after_text", model: "gpt-5.6-sol" },
			}),
			...eventLine("response.output_item.added", {
				item: { type: "message" },
				output_index: 0,
			}),
			...eventLine("response.content_part.added", {
				part: { type: "output_text" },
			}),
			...eventLine("response.output_text.delta", { delta: "before" }),
			...eventLine("response.output_item.done", {
				item: {
					type: "reasoning",
					id: "rs_after_text",
					encrypted_content: "ciphertext",
				},
				output_index: 1,
			}),
			...eventLine("response.completed", {
				response: {
					model: "gpt-5.6-sol",
					usage: { input_tokens: 1, output_tokens: 1 },
				},
			}),
		]);
		const transformed = await provider.processResponse(
			new Response(upstreamBody, {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			}),
			null,
		);
		const events = (await transformed.text())
			.split("\n")
			.filter((line) => line.startsWith("data:"))
			.map(
				(line) =>
					JSON.parse(line.slice("data:".length).trim()) as Record<
						string,
						unknown
					>,
			);
		const textStopIndex = events.findIndex(
			(event) => event.type === "content_block_stop" && event.index === 0,
		);

		expect(events.slice(textStopIndex, textStopIndex + 3)).toEqual([
			{ type: "content_block_stop", index: 0 },
			{
				type: "content_block_start",
				index: 1,
				content_block: {
					type: "redacted_thinking",
					data: "bccfr1.rs_after_text.ciphertext",
				},
			},
			{ type: "content_block_stop", index: 1 },
		]);
	});

	it("round-trips retained reasoning through Anthropic content", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_round_trip", model: "gpt-5.6-sol" },
			}),
			...eventLine("response.output_item.done", {
				item: {
					type: "reasoning",
					id: "rs_round_trip",
					encrypted_content: "cipher.with.dots",
				},
				output_index: 0,
			}),
			...eventLine("response.completed", {
				response: {
					model: "gpt-5.6-sol",
					usage: { input_tokens: 1, output_tokens: 1 },
				},
			}),
		]);
		const inbound = await provider.processResponse(
			new Response(upstreamBody, {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			}),
			null,
		);
		const retainedBlock = (await inbound.text())
			.split("\n")
			.filter((line) => line.startsWith("data:"))
			.map(
				(line) =>
					JSON.parse(line.slice("data:".length).trim()) as Record<
						string,
						unknown
					>,
			)
			.find(
				(event) =>
					event.type === "content_block_start" &&
					(event.content_block as Record<string, unknown>)?.type ===
						"redacted_thinking",
			)?.content_block;
		expect(retainedBlock).toBeDefined();

		const outbound = await provider.transformRequestBody(
			new Request("https://example.test/v1/messages", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					model: "claude-sonnet-4-5",
					max_tokens: 16,
					messages: [
						{
							role: "assistant",
							content: [retainedBlock, { type: "text", text: "answer" }],
						},
					],
				}),
			}),
		);
		const outboundBody = await outbound.json();

		expect(outboundBody.input[0]).toEqual({
			type: "reasoning",
			id: "rs_round_trip",
			summary: [],
			encrypted_content: "cipher.with.dots",
		});
	});

	it("does not emit redacted thinking for unencrypted reasoning items", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_reasoning", model: "gpt-5.6-sol" },
			}),
			...eventLine("response.output_item.done", {
				item: { type: "reasoning", id: "rs_plain", summary: [] },
				output_index: 0,
			}),
			...eventLine("response.output_item.added", {
				item: { type: "message" },
				output_index: 1,
			}),
			...eventLine("response.content_part.added", {
				part: { type: "output_text" },
			}),
			...eventLine("response.output_text.delta", { delta: "hello" }),
			...eventLine("response.output_item.done", {
				item: { type: "message" },
				output_index: 1,
			}),
			...eventLine("response.completed", {
				response: {
					model: "gpt-5.6-sol",
					usage: { input_tokens: 1, output_tokens: 1 },
				},
			}),
		]);
		const transformed = await provider.processResponse(
			new Response(upstreamBody, {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			}),
			null,
		);

		const transformedBody = await transformed.text();

		expect(transformedBody).not.toContain("redacted_thinking");
		expect(transformedBody).toContain(
			'"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}',
		);
		expect(transformedBody).toContain("event: message_delta");
		expect(transformedBody).toContain("event: message_stop");
	});

	it("restores legacy response behavior when reasoning retention is disabled", async () => {
		process.env.HOV_ROUTER_CODEX_REASONING_RETENTION = "0";
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_disabled", model: "gpt-5.6-sol" },
			}),
			...eventLine("response.output_item.done", {
				item: {
					type: "reasoning",
					id: "rs_disabled",
					encrypted_content: "do-not-emit",
				},
				output_index: 0,
			}),
			...eventLine("response.completed", {
				response: {
					model: "gpt-5.6-sol",
					usage: { input_tokens: 1, output_tokens: 1 },
				},
			}),
		]);
		const transformed = await provider.processResponse(
			new Response(upstreamBody, {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			}),
			null,
		);
		const transformedBody = await transformed.text();

		expect(transformedBody).not.toContain("redacted_thinking");
		expect(transformedBody).toContain("event: message_delta");
		expect(transformedBody).toContain("event: message_stop");
	});

	it("buffers tool-call arguments and emits them once before content_block_stop", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_test", model: "gpt-5.4" },
			}),
			...eventLine("response.output_item.added", {
				item: { type: "function_call", call_id: "call_1", name: "search" },
				output_index: 0,
			}),
			...eventLine("response.function_call_arguments.delta", {
				delta: '{"query":"hel',
				output_index: 0,
			}),
			...eventLine("response.function_call_arguments.delta", {
				delta: 'lo"}',
				output_index: 0,
			}),
			...eventLine("response.output_item.done", {
				item: { type: "function_call", call_id: "call_1", name: "search" },
				output_index: 0,
			}),
			...eventLine("response.completed", {
				response: {
					model: "gpt-5.4",
					usage: { input_tokens: 1, output_tokens: 1 },
				},
			}),
		]);

		const response = new Response(upstreamBody, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});

		const transformed = await provider.processResponse(response, null);
		const transformedBody = await transformed.text();

		expect(
			transformedBody.match(/event: content_block_delta/g)?.length ?? 0,
		).toBe(1);
		expect(transformedBody).toContain('"index":0');
		expect(transformedBody).toContain(
			'"partial_json":"{\\"query\\":\\"hello\\"}"',
		);
		const deltaPos = transformedBody.indexOf("event: content_block_delta");
		const stopPos = transformedBody.indexOf("event: content_block_stop");
		expect(deltaPos).toBeGreaterThanOrEqual(0);
		expect(stopPos).toBeGreaterThan(deltaPos);
		expect(transformedBody).toContain('"stop_reason":"tool_use"');
	});

	it("omits empty Read.pages from streaming tool-call arguments", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_test", model: "gpt-5.4" },
			}),
			...eventLine("response.output_item.added", {
				item: { type: "function_call", call_id: "call_1", name: "Read" },
				output_index: 0,
			}),
			...eventLine("response.function_call_arguments.delta", {
				delta: '{"file_path":"/tmp/full.diff","offset":0,',
				output_index: 0,
			}),
			...eventLine("response.function_call_arguments.delta", {
				delta: '"limit":2000,"pages":""}',
				output_index: 0,
			}),
			...eventLine("response.output_item.done", {
				item: { type: "function_call", call_id: "call_1", name: "Read" },
				output_index: 0,
			}),
			...eventLine("response.completed", {
				response: {
					model: "gpt-5.4",
					usage: { input_tokens: 1, output_tokens: 1 },
				},
			}),
		]);

		const response = new Response(upstreamBody, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});

		const transformed = await provider.processResponse(response, null);
		const transformedBody = await transformed.text();

		expect(transformedBody).toContain(
			'"partial_json":"{\\"file_path\\":\\"/tmp/full.diff\\",\\"offset\\":0,\\"limit\\":2000}"',
		);
		expect(transformedBody).not.toContain('\\"pages\\"');
	});

	it("omits invalid WebSearch domain filters from streaming tool-call arguments", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_test", model: "gpt-5.4" },
			}),
			...eventLine("response.output_item.added", {
				item: { type: "function_call", call_id: "call_1", name: "WebSearch" },
				output_index: 0,
			}),
			...eventLine("response.function_call_arguments.delta", {
				delta: '{"query":"earnings","allowed_domains":[],',
				output_index: 0,
			}),
			...eventLine("response.function_call_arguments.delta", {
				delta: '"blocked_domains":[""]}',
				output_index: 0,
			}),
			...eventLine("response.output_item.done", {
				item: { type: "function_call", call_id: "call_1", name: "WebSearch" },
				output_index: 0,
			}),
			...eventLine("response.completed", {
				response: {
					model: "gpt-5.4",
					usage: { input_tokens: 1, output_tokens: 1 },
				},
			}),
		]);

		const response = new Response(upstreamBody, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});

		const transformed = await provider.processResponse(response, null);
		const transformedBody = await transformed.text();

		expect(transformedBody).toContain(
			'"partial_json":"{\\"query\\":\\"earnings\\"}"',
		);
		expect(transformedBody).not.toContain("allowed_domains");
		expect(transformedBody).not.toContain("blocked_domains");
	});

	it("uses the function_call block index rather than the current text block index", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_test", model: "gpt-5.4" },
			}),
			...eventLine("response.output_item.added", {
				item: { type: "function_call", call_id: "call_1", name: "search" },
				output_index: 0,
			}),
			...eventLine("response.output_item.added", {
				item: { type: "message" },
				output_index: 1,
			}),
			...eventLine("response.content_part.added", {
				part: { type: "output_text" },
			}),
			...eventLine("response.output_text.delta", { delta: "hello" }),
			...eventLine("response.function_call_arguments.delta", {
				delta: '{"query":"hel',
				output_index: 0,
			}),
			...eventLine("response.function_call_arguments.delta", {
				delta: 'lo"}',
				output_index: 0,
			}),
			...eventLine("response.output_item.done", {
				item: { type: "function_call", call_id: "call_1", name: "search" },
				output_index: 0,
			}),
			...eventLine("response.completed", {
				response: {
					model: "gpt-5.4",
					usage: { input_tokens: 1, output_tokens: 1 },
				},
			}),
		]);

		const response = new Response(upstreamBody, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});

		const transformed = await provider.processResponse(response, null);
		const transformedBody = await transformed.text();
		const deltaLine = transformedBody
			.split("\n")
			.find(
				(line) =>
					line.includes('"type":"content_block_delta"') &&
					line.includes('"input_json_delta"'),
			);

		expect(deltaLine).not.toBeUndefined();
		expect(deltaLine).toContain('"index":0');
		expect(deltaLine).toContain('"partial_json":"{\\"query\\":\\"hello\\"}"');
	});

	it("does not emit premature content_block_stop for function-call when text block opens concurrently", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_test", model: "gpt-5.4" },
			}),
			...eventLine("response.output_item.added", {
				item: { type: "function_call", call_id: "call_1", name: "search" },
				output_index: 0,
			}),
			...eventLine("response.output_item.added", {
				item: { type: "message" },
				output_index: 1,
			}),
			...eventLine("response.content_part.added", {
				part: { type: "output_text" },
			}),
			...eventLine("response.output_text.delta", { delta: "hello" }),
			...eventLine("response.function_call_arguments.delta", {
				delta: '{"q":1}',
				output_index: 0,
			}),
			...eventLine("response.output_item.done", {
				item: { type: "function_call", call_id: "call_1", name: "search" },
				output_index: 0,
			}),
			...eventLine("response.completed", {
				response: {
					model: "gpt-5.4",
					usage: { input_tokens: 1, output_tokens: 1 },
				},
			}),
		]);

		const response = new Response(upstreamBody, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});

		const transformed = await provider.processResponse(response, null);
		const transformedBody = await transformed.text();
		const events = transformedBody
			.split("\n")
			.filter((l) => l.startsWith("data:"))
			.map(
				(l) =>
					JSON.parse(l.slice("data:".length).trim()) as Record<string, unknown>,
			);

		// Collect events for block index 0 in order
		const block0Events = events
			.filter(
				(e) =>
					(e.type === "content_block_start" ||
						e.type === "content_block_stop" ||
						e.type === "content_block_delta") &&
					(e.index === 0 ||
						(e.type === "content_block_start" &&
							(e.content_block as Record<string, unknown>)?.type ===
								"tool_use")),
			)
			.map((e) => e.type);

		// Must be: start → delta → stop (no premature stop before delta)
		expect(block0Events).toEqual([
			"content_block_start",
			"content_block_delta",
			"content_block_stop",
		]);

		// Text block (index 1) must come after function-call block opens
		const block1Start = events.findIndex(
			(e) => e.type === "content_block_start" && e.index === 1,
		);
		const block0Stop = events.findIndex(
			(e) => e.type === "content_block_stop" && e.index === 0,
		);
		expect(block1Start).toBeGreaterThan(-1);
		expect(block0Stop).toBeGreaterThan(block1Start);
	});

	it("includes input_tokens when model metadata is unavailable", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_test", model: "unknown-model" },
			}),
			...eventLine("response.completed", {
				response: {
					model: "unknown-model",
					usage: {
						input_tokens: 12,
						output_tokens: 3,
						input_tokens_details: { cached_tokens: 4 },
					},
				},
			}),
		]);

		const response = new Response(upstreamBody, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});

		const transformed = await provider.processResponse(response, null);
		const transformedBody = await transformed.text();
		const messageDeltaLine = transformedBody
			.split("\n")
			.find((line) => line.includes('"type":"message_delta"'));

		expect(messageDeltaLine).not.toBeUndefined();
		expect(messageDeltaLine).not.toContain('"context_window"');
		expect(messageDeltaLine).toContain('"usage":{');
		expect(messageDeltaLine).toContain('"output_tokens":3');
		expect(messageDeltaLine).toContain('"input_tokens":8');
		expect(messageDeltaLine).toContain('"cache_read_input_tokens":4');
	});

	it("normalizes message_delta usage and delta defaults when missing", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_test", model: "gpt-5.4" },
			}),
			...eventLine("response.completed", {
				response: {
					model: "gpt-5.4",
					usage: { input_tokens: 5, output_tokens: 2 },
				},
			}),
		]);

		const response = new Response(upstreamBody, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});

		const transformed = await provider.processResponse(response, null);
		const transformedBody = await transformed.text();
		const messageDeltaLine = transformedBody
			.split("\n")
			.find((line) => line.includes('"type":"message_delta"'));

		expect(messageDeltaLine).not.toBeUndefined();
		const dataPrefix = "data: ";
		expect(messageDeltaLine?.startsWith(dataPrefix)).toBeTrue();
		const payload = JSON.parse(
			(messageDeltaLine as string).slice(dataPrefix.length),
		);
		expect(payload.usage.input_tokens).toBe(5);
		expect(payload.usage.output_tokens).toBe(2);
		expect(payload.usage.cache_read_input_tokens).toBe(0);
		expect(payload.usage.cache_creation_input_tokens).toBe(0);
		expect(payload.delta.stop_reason).toBe("end_turn");
		expect(payload.delta.stop_sequence).toBe(null);
	});

	it("successful JSON responses pass through unchanged", async () => {
		const provider = new CodexProvider();
		const body = JSON.stringify({
			type: "message",
			message: { role: "assistant", content: [] },
		});
		const response = new Response(body, {
			status: 200,
			headers: { "content-type": "application/json" },
		});

		const transformed = await provider.processResponse(response, null);
		expect(transformed.headers.get("content-type")).toContain(
			"application/json",
		);
		expect(await transformed.text()).toBe(body);
	});

	it("returns Anthropic JSON for non-streaming requests when upstream returns SSE", async () => {
		const provider = new CodexProvider();
		const requestId = "req_non_stream_1";
		const originalRequest = new Request("https://example.test/v1/messages", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-hov-router-request-id": requestId,
			},
			body: JSON.stringify({
				model: "claude-sonnet-4-5",
				max_tokens: 16,
				stream: false,
				messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
			}),
		});
		await provider.transformRequestBody(originalRequest);

		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_test", model: "gpt-5.4" },
			}),
			...eventLine("response.output_item.added", {
				item: { type: "message" },
				output_index: 0,
			}),
			...eventLine("response.content_part.added", {
				part: { type: "output_text" },
			}),
			...eventLine("response.output_text.delta", { delta: "Hi" }),
			...eventLine("response.completed", {
				response: {
					model: "gpt-5.4",
					usage: { input_tokens: 7, output_tokens: 2 },
				},
			}),
		]);
		const response = new Response(upstreamBody, {
			status: 200,
			headers: {
				"content-type": "text/event-stream",
				"x-hov-router-request-id": requestId,
				"x-hov-router-request-stream": "false",
			},
		});

		const transformed = await provider.processResponse(response, null);
		expect(transformed.headers.get("content-type")).toContain(
			"application/json",
		);
		const payload = JSON.parse(await transformed.text()) as Record<
			string,
			unknown
		>;
		expect(payload.type).toBe("message");
		expect(payload.role).toBe("assistant");
		expect(payload.content).toEqual([{ type: "text", text: "Hi" }]);
		expect(payload.usage).toEqual({
			input_tokens: 7,
			output_tokens: 2,
			cache_read_input_tokens: 0,
			cache_creation_input_tokens: 0,
		});
	});

	it("tolerates CRLF-framed SSE in the buffered non-streaming fallback (upstream 4cdd64fc parity)", async () => {
		// Isolates the parsing loop at transformSseResponseToJson's
		// `pending.split(...)` line, independent of transformStreamingResponse's
		// own upstream-facing framing (which already tolerates CRLF via
		// SseFrameBuffer/findCodexSseFrameLines). The internal Anthropic-format
		// stream that fallback re-parses is self-generated, but the fallback's
		// own split must still match upstream's CRLF-tolerant /\r?\n/ pattern
		// for defensive parity, not silently drop or mis-parse a field whose
		// line happens to end in \r.
		const provider = new CodexProvider();
		const crlfBody =
			"event: message_start\r\ndata: " +
			JSON.stringify({
				type: "message_start",
				message: {
					id: "msg_crlf",
					type: "message",
					role: "assistant",
					model: "gpt-5.4",
					content: [],
					usage: { input_tokens: 0, output_tokens: 0 },
				},
			}) +
			"\r\n\r\n" +
			"event: content_block_start\r\ndata: " +
			JSON.stringify({
				type: "content_block_start",
				index: 0,
				content_block: { type: "text", text: "" },
			}) +
			"\r\n\r\n" +
			"event: content_block_delta\r\ndata: " +
			JSON.stringify({
				type: "content_block_delta",
				index: 0,
				delta: { type: "text_delta", text: "Hi" },
			}) +
			"\r\n\r\n" +
			"event: message_delta\r\ndata: " +
			JSON.stringify({
				type: "message_delta",
				delta: { stop_reason: "end_turn", stop_sequence: null },
				usage: { input_tokens: 7, output_tokens: 2 },
			}) +
			"\r\n\r\n";

		const providerInternals = provider as unknown as {
			transformStreamingResponse: (...args: unknown[]) => Response;
			transformSseResponseToJson: (...args: unknown[]) => Promise<Response>;
		};
		// Shadow the prototype method with an own-property override so the
		// buffered fallback under test reads exactly this CRLF-framed body,
		// bypassing the (already CRLF-tolerant) upstream frame parser.
		providerInternals.transformStreamingResponse = () =>
			new Response(crlfBody, {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			});

		const rawResponse = new Response(null, {
			status: 200,
			headers: {
				"content-type": "text/event-stream",
				"x-hov-router-request-id": "req_crlf_1",
			},
		});

		const result =
			await providerInternals.transformSseResponseToJson(rawResponse);
		const payload = JSON.parse(await result.text()) as Record<string, unknown>;
		expect(payload.type).toBe("message");
		expect(payload.role).toBe("assistant");
		expect(payload.content).toEqual([{ type: "text", text: "Hi" }]);
		expect(payload.usage).toEqual({
			input_tokens: 7,
			output_tokens: 2,
			cache_read_input_tokens: 0,
			cache_creation_input_tokens: 0,
		});
	});

	it("preserves retained reasoning with a representable id in non-streaming SSE-to-JSON conversion", async () => {
		const provider = new CodexProvider();
		const requestId = "req_non_stream_reasoning_1";
		const originalRequest = new Request("https://example.test/v1/messages", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-hov-router-request-id": requestId,
			},
			body: JSON.stringify({
				model: "claude-sonnet-4-5",
				max_tokens: 16,
				stream: false,
				messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
			}),
		});
		await provider.transformRequestBody(originalRequest);

		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_reasoning_json", model: "gpt-5.6-sol" },
			}),
			...eventLine("response.output_item.done", {
				item: {
					type: "reasoning",
					id: "rs_c0ffee",
					encrypted_content: "json.ciphertext",
				},
				output_index: 0,
			}),
			...eventLine("response.output_item.added", {
				item: { type: "message" },
				output_index: 1,
			}),
			...eventLine("response.content_part.added", {
				part: { type: "output_text" },
			}),
			...eventLine("response.output_text.delta", { delta: "Hi" }),
			...eventLine("response.output_item.done", {
				item: { type: "message" },
				output_index: 1,
			}),
			...eventLine("response.completed", {
				response: {
					model: "gpt-5.6-sol",
					usage: { input_tokens: 7, output_tokens: 2 },
				},
			}),
		]);
		const response = new Response(upstreamBody, {
			status: 200,
			headers: {
				"content-type": "text/event-stream",
				"x-hov-router-request-id": requestId,
				"x-hov-router-request-stream": "false",
			},
		});

		const transformed = await provider.processResponse(response, null);
		const payload = JSON.parse(await transformed.text()) as Record<
			string,
			unknown
		>;

		expect(payload.content).toEqual([
			{
				type: "redacted_thinking",
				data: "bccfr1.rs_c0ffee.json.ciphertext",
			},
			{ type: "text", text: "Hi" },
		]);
	});

	it("skips retained reasoning with unrepresentable ids in non-streaming responses", async () => {
		const invalidItems: Array<Record<string, unknown>> = [
			{ type: "reasoning", encrypted_content: "json.ciphertext" },
			{ type: "reasoning", id: "", encrypted_content: "json.ciphertext" },
			{
				type: "reasoning",
				id: "rs.dotted",
				encrypted_content: "json.ciphertext",
			},
			{
				type: "reasoning",
				id: "rs$invalid",
				encrypted_content: "json.ciphertext",
			},
		];

		for (const [index, item] of invalidItems.entries()) {
			const provider = new CodexProvider();
			const requestId = `req_non_stream_invalid_reasoning_${index}`;
			await provider.transformRequestBody(
				new Request("https://example.test/v1/messages", {
					method: "POST",
					headers: {
						"content-type": "application/json",
						"x-hov-router-request-id": requestId,
					},
					body: JSON.stringify({
						model: "claude-sonnet-4-5",
						max_tokens: 16,
						stream: false,
						messages: [{ role: "user", content: "hi" }],
					}),
				}),
			);

			const upstreamBody = sseBody([
				...eventLine("response.created", {
					response: { id: `resp_invalid_${index}`, model: "gpt-5.6-sol" },
				}),
				...eventLine("response.output_item.done", {
					item,
					output_index: 0,
				}),
				...eventLine("response.content_part.added", {
					part: { type: "output_text" },
				}),
				...eventLine("response.output_text.delta", { delta: "Hi" }),
				...eventLine("response.output_item.done", {
					item: { type: "message" },
					output_index: 1,
				}),
				...eventLine("response.completed", {
					response: {
						model: "gpt-5.6-sol",
						usage: { input_tokens: 7, output_tokens: 2 },
					},
				}),
			]);
			const transformed = await provider.processResponse(
				new Response(upstreamBody, {
					status: 200,
					headers: {
						"content-type": "text/event-stream",
						"x-hov-router-request-id": requestId,
						"x-hov-router-request-stream": "false",
					},
				}),
				null,
			);
			const payload = await transformed.json();

			expect(payload.content).toEqual([{ type: "text", text: "Hi" }]);
			expect(JSON.stringify(payload)).not.toContain("bccfr1.");
		}
	});

	it("preserves tool_use content in non-streaming SSE->JSON conversion", async () => {
		const provider = new CodexProvider();
		const requestId = "req_non_stream_tool_1";
		const originalRequest = new Request("https://example.test/v1/messages", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-hov-router-request-id": requestId,
			},
			body: JSON.stringify({
				model: "claude-sonnet-4-5",
				max_tokens: 16,
				stream: false,
				tools: [
					{
						name: "search",
						description: "search",
						input_schema: {
							type: "object",
							properties: { query: { type: "string" } },
						},
					},
				],
				messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
			}),
		});
		await provider.transformRequestBody(originalRequest);

		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_tool", model: "gpt-5.4" },
			}),
			...eventLine("response.output_item.added", {
				item: { type: "function_call", call_id: "call_1", name: "search" },
				output_index: 0,
			}),
			...eventLine("response.function_call_arguments.delta", {
				delta: '{"query":"hel',
				output_index: 0,
			}),
			...eventLine("response.function_call_arguments.delta", {
				delta: 'lo"}',
				output_index: 0,
			}),
			...eventLine("response.output_item.done", {
				item: { type: "function_call", call_id: "call_1", name: "search" },
				output_index: 0,
			}),
			...eventLine("response.completed", {
				response: {
					model: "gpt-5.4",
					usage: { input_tokens: 9, output_tokens: 4 },
				},
			}),
		]);
		const response = new Response(upstreamBody, {
			status: 200,
			headers: {
				"content-type": "text/event-stream",
				"x-hov-router-request-id": requestId,
				"x-hov-router-request-stream": "false",
			},
		});

		const transformed = await provider.processResponse(response, null);
		const payload = JSON.parse(await transformed.text()) as Record<
			string,
			unknown
		>;
		expect(payload.content).toEqual([
			{
				type: "tool_use",
				id: "call_1",
				name: "search",
				input: { query: "hello" },
			},
		]);
		expect(payload.stop_reason).toBe("tool_use");
	});

	it("omits invalid WebSearch domain filters from non-streaming tool_use input", async () => {
		const provider = new CodexProvider();
		const requestId = "req_non_stream_websearch_domains";
		const originalRequest = new Request("https://example.test/v1/messages", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-hov-router-request-id": requestId,
			},
			body: JSON.stringify({
				model: "claude-sonnet-4-5",
				max_tokens: 16,
				stream: false,
				tools: [
					{
						name: "WebSearch",
						description: "search",
						input_schema: {
							type: "object",
							properties: {
								allowed_domains: { type: "array", items: { type: "string" } },
								blocked_domains: { type: "array", items: { type: "string" } },
							},
						},
					},
				],
				messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
			}),
		});
		await provider.transformRequestBody(originalRequest);

		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_tool", model: "gpt-5.4" },
			}),
			...eventLine("response.output_item.added", {
				item: { type: "function_call", call_id: "call_1", name: "WebSearch" },
				output_index: 0,
			}),
			...eventLine("response.function_call_arguments.delta", {
				delta:
					'{"query":"earnings","allowed_domains":["reuters.com"],"blocked_domains":["seekingalpha.com"]}',
				output_index: 0,
			}),
			...eventLine("response.output_item.done", {
				item: { type: "function_call", call_id: "call_1", name: "WebSearch" },
				output_index: 0,
			}),
			...eventLine("response.completed", {
				response: {
					model: "gpt-5.4",
					usage: { input_tokens: 9, output_tokens: 4 },
				},
			}),
		]);
		const response = new Response(upstreamBody, {
			status: 200,
			headers: {
				"content-type": "text/event-stream",
				"x-hov-router-request-id": requestId,
				"x-hov-router-request-stream": "false",
			},
		});

		const transformed = await provider.processResponse(response, null);
		const payload = JSON.parse(await transformed.text()) as Record<
			string,
			unknown
		>;
		expect(payload.content).toEqual([
			{
				type: "tool_use",
				id: "call_1",
				name: "WebSearch",
				input: { query: "earnings", allowed_domains: ["reuters.com"] },
			},
		]);
	});

	it("strips a schema-confirmed-empty optional string param from non-streaming tool_use input (refs #133)", async () => {
		const provider = new CodexProvider();
		const requestId = "req_non_stream_enterworktree_empty_name";
		const originalRequest = new Request("https://example.test/v1/messages", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-hov-router-request-id": requestId,
			},
			body: JSON.stringify({
				model: "claude-sonnet-4-5",
				max_tokens: 16,
				stream: false,
				tools: [
					{
						name: "EnterWorktree",
						description: "Switch into a worktree",
						input_schema: {
							type: "object",
							properties: {
								name: { type: "string" },
								path: { type: "string" },
							},
						},
					},
				],
				messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
			}),
		});
		await provider.transformRequestBody(originalRequest);

		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_tool", model: "gpt-5.4" },
			}),
			...eventLine("response.output_item.added", {
				item: {
					type: "function_call",
					call_id: "call_1",
					name: "EnterWorktree",
				},
				output_index: 0,
			}),
			...eventLine("response.function_call_arguments.delta", {
				delta: '{"name":"","path":"/x/y"}',
				output_index: 0,
			}),
			...eventLine("response.output_item.done", {
				item: {
					type: "function_call",
					call_id: "call_1",
					name: "EnterWorktree",
				},
				output_index: 0,
			}),
			...eventLine("response.completed", {
				response: {
					model: "gpt-5.4",
					usage: { input_tokens: 9, output_tokens: 4 },
				},
			}),
		]);
		const response = new Response(upstreamBody, {
			status: 200,
			headers: {
				"content-type": "text/event-stream",
				"x-hov-router-request-id": requestId,
				"x-hov-router-request-stream": "false",
			},
		});

		const transformed = await provider.processResponse(response, null);
		const payload = JSON.parse(await transformed.text()) as Record<
			string,
			unknown
		>;
		expect(payload.content).toEqual([
			{
				type: "tool_use",
				id: "call_1",
				name: "EnterWorktree",
				input: { path: "/x/y" },
			},
		]);
	});

	it("strips a schema-confirmed-empty optional string param from streaming tool-call arguments (refs #133)", async () => {
		const provider = new CodexProvider();
		const requestId = "req_stream_enterworktree_empty_name";
		const originalRequest = new Request("https://example.test/v1/messages", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-hov-router-request-id": requestId,
			},
			body: JSON.stringify({
				model: "claude-sonnet-4-5",
				max_tokens: 16,
				stream: true,
				tools: [
					{
						name: "EnterWorktree",
						description: "Switch into a worktree",
						input_schema: {
							type: "object",
							properties: {
								name: { type: "string" },
								path: { type: "string" },
							},
						},
					},
				],
				messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
			}),
		});
		await provider.transformRequestBody(originalRequest);

		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_test", model: "gpt-5.4" },
			}),
			...eventLine("response.output_item.added", {
				item: {
					type: "function_call",
					call_id: "call_1",
					name: "EnterWorktree",
				},
				output_index: 0,
			}),
			...eventLine("response.function_call_arguments.delta", {
				delta: '{"name":"",',
				output_index: 0,
			}),
			...eventLine("response.function_call_arguments.delta", {
				delta: '"path":"/x/y"}',
				output_index: 0,
			}),
			...eventLine("response.output_item.done", {
				item: {
					type: "function_call",
					call_id: "call_1",
					name: "EnterWorktree",
				},
				output_index: 0,
			}),
			...eventLine("response.completed", {
				response: {
					model: "gpt-5.4",
					usage: { input_tokens: 1, output_tokens: 1 },
				},
			}),
		]);

		const response = new Response(upstreamBody, {
			status: 200,
			headers: {
				"content-type": "text/event-stream",
				"x-hov-router-request-id": requestId,
				"x-hov-router-request-stream": "true",
			},
		});

		const transformed = await provider.processResponse(response, null);
		const transformedBody = await transformed.text();

		expect(transformedBody).toContain(
			'"partial_json":"{\\"path\\":\\"/x/y\\"}"',
		);
		expect(transformedBody).not.toContain('\\"name\\":\\"\\"');
	});

	it("strips null-valued tool-call arguments even without a registered schema", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_test", model: "gpt-5.4" },
			}),
			...eventLine("response.output_item.added", {
				item: { type: "function_call", call_id: "call_1", name: "AnyTool" },
				output_index: 0,
			}),
			...eventLine("response.function_call_arguments.delta", {
				delta: '{"a":null,"b":"keep"}',
				output_index: 0,
			}),
			...eventLine("response.output_item.done", {
				item: { type: "function_call", call_id: "call_1", name: "AnyTool" },
				output_index: 0,
			}),
			...eventLine("response.completed", {
				response: {
					model: "gpt-5.4",
					usage: { input_tokens: 1, output_tokens: 1 },
				},
			}),
		]);

		// requestId is never passed through transformRequestBody, so no schema
		// is ever registered for it -- this isolates the unconditional
		// null-strip behavior from the schema-confirmed empty-string strip.
		const response = new Response(upstreamBody, {
			status: 200,
			headers: {
				"content-type": "text/event-stream",
				"x-hov-router-request-id": "req_never_registered_null_strip",
			},
		});

		const transformed = await provider.processResponse(response, null);
		const transformedBody = await transformed.text();

		expect(transformedBody).toContain('"partial_json":"{\\"b\\":\\"keep\\"}"');
		expect(transformedBody).not.toContain('\\"a\\"');
	});

	it("keeps a schema-confirmed empty string when the key is required", async () => {
		const provider = new CodexProvider();
		const requestId = "req_non_stream_required_guard";
		const originalRequest = new Request("https://example.test/v1/messages", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-hov-router-request-id": requestId,
			},
			body: JSON.stringify({
				model: "claude-sonnet-4-5",
				max_tokens: 16,
				stream: false,
				tools: [
					{
						name: "WriteNote",
						description: "Write a note",
						input_schema: {
							type: "object",
							properties: {
								content: { type: "string" },
							},
							required: ["content"],
						},
					},
				],
				messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
			}),
		});
		await provider.transformRequestBody(originalRequest);

		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_tool", model: "gpt-5.4" },
			}),
			...eventLine("response.output_item.added", {
				item: { type: "function_call", call_id: "call_1", name: "WriteNote" },
				output_index: 0,
			}),
			...eventLine("response.function_call_arguments.delta", {
				delta: '{"content":""}',
				output_index: 0,
			}),
			...eventLine("response.output_item.done", {
				item: { type: "function_call", call_id: "call_1", name: "WriteNote" },
				output_index: 0,
			}),
			...eventLine("response.completed", {
				response: {
					model: "gpt-5.4",
					usage: { input_tokens: 9, output_tokens: 4 },
				},
			}),
		]);
		const response = new Response(upstreamBody, {
			status: 200,
			headers: {
				"content-type": "text/event-stream",
				"x-hov-router-request-id": requestId,
				"x-hov-router-request-stream": "false",
			},
		});

		const transformed = await provider.processResponse(response, null);
		const payload = JSON.parse(await transformed.text()) as Record<
			string,
			unknown
		>;
		expect(payload.content).toEqual([
			{
				type: "tool_use",
				id: "call_1",
				name: "WriteNote",
				input: { content: "" },
			},
		]);
	});

	it("keeps empty-string tool-call arguments on a schema cache miss (planted negative, refs #133)", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_test", model: "gpt-5.4" },
			}),
			...eventLine("response.output_item.added", {
				item: {
					type: "function_call",
					call_id: "call_1",
					name: "EnterWorktree",
				},
				output_index: 0,
			}),
			...eventLine("response.function_call_arguments.delta", {
				delta: '{"name":"","path":"/x"}',
				output_index: 0,
			}),
			...eventLine("response.output_item.done", {
				item: {
					type: "function_call",
					call_id: "call_1",
					name: "EnterWorktree",
				},
				output_index: 0,
			}),
			...eventLine("response.completed", {
				response: {
					model: "gpt-5.4",
					usage: { input_tokens: 1, output_tokens: 1 },
				},
			}),
		]);

		// requestId is never passed through transformRequestBody: this tool's
		// schema was never registered for this request id. On a cache miss the
		// generic pass must not guess -- "" survives on every key, including
		// `name`, exactly as it arrived from the model.
		const response = new Response(upstreamBody, {
			status: 200,
			headers: {
				"content-type": "text/event-stream",
				"x-hov-router-request-id": "req_never_registered_cache_miss",
			},
		});

		const transformed = await provider.processResponse(response, null);
		const transformedBody = await transformed.text();

		expect(transformedBody).toContain(
			'"partial_json":"{\\"name\\":\\"\\",\\"path\\":\\"/x\\"}"',
		);
	});

	it("preserves non-object tool arguments in non-streaming SSE-to-JSON conversion", async () => {
		const provider = new CodexProvider();
		const requestId = "req_non_stream_non_object_tool_input";
		const originalRequest = new Request("https://example.test/v1/messages", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-hov-router-request-id": requestId,
			},
			body: JSON.stringify({
				model: "claude-sonnet-4-5",
				max_tokens: 16,
				stream: false,
				tools: [
					{
						name: "generic_tool",
						description: "generic",
						input_schema: { type: "object" },
					},
				],
				messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
			}),
		});
		await provider.transformRequestBody(originalRequest);

		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_tool", model: "gpt-5.4" },
			}),
			...eventLine("response.output_item.added", {
				item: {
					type: "function_call",
					call_id: "call_1",
					name: "generic_tool",
				},
				output_index: 0,
			}),
			...eventLine("response.function_call_arguments.delta", {
				delta: "null",
				output_index: 0,
			}),
			...eventLine("response.output_item.done", {
				item: {
					type: "function_call",
					call_id: "call_1",
					name: "generic_tool",
				},
				output_index: 0,
			}),
			...eventLine("response.completed", {
				response: {
					model: "gpt-5.4",
					usage: { input_tokens: 9, output_tokens: 4 },
				},
			}),
		]);
		const response = new Response(upstreamBody, {
			status: 200,
			headers: {
				"content-type": "text/event-stream",
				"x-hov-router-request-id": requestId,
				"x-hov-router-request-stream": "false",
			},
		});

		const transformed = await provider.processResponse(response, null);
		const payload = JSON.parse(await transformed.text()) as Record<
			string,
			unknown
		>;
		expect(payload.content).toEqual([
			{
				type: "tool_use",
				id: "call_1",
				name: "generic_tool",
				input: null,
			},
		]);
	});

	it.each([
		{
			label: "normal cached usage",
			total: 100,
			cached: 25,
			uncached: 65,
			cacheRead: 25,
			cacheCreation: 10,
		},
		{
			label: "zero usage",
			total: 0,
			cached: 0,
			uncached: 0,
			cacheRead: 0,
			cacheCreation: 0,
		},
		{
			label: "cached usage above total",
			total: 10,
			cached: 25,
			uncached: 0,
			cacheRead: 10,
			cacheCreation: 0,
		},
	])("maps response.completed $label into additive Anthropic usage", async ({
		total,
		cached,
		uncached,
		cacheRead,
		cacheCreation,
	}) => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_test", model: "gpt-5.3-codex" },
			}),
			...eventLine("response.completed", {
				response: {
					model: "gpt-5.3-codex",
					usage: {
						input_tokens: total,
						output_tokens: 50,
						input_tokens_details: {
							cached_tokens: cached,
							cache_creation_input_tokens: 10,
						},
					},
				},
			}),
		]);

		const response = new Response(upstreamBody, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});

		const transformed = await provider.processResponse(response, null);
		const transformedBody = await transformed.text();
		const messageDeltaLine = transformedBody
			.split("\n")
			.find((line) => line.includes('"type":"message_delta"'));
		const messageDelta = JSON.parse(
			(messageDeltaLine as string).slice("data: ".length),
		);

		expect(messageDelta.usage.input_tokens).toBe(uncached);
		expect(messageDelta.usage.cache_read_input_tokens).toBe(cacheRead);
		expect(messageDelta.usage.cache_creation_input_tokens).toBe(cacheCreation);
		expect(
			messageDelta.usage.input_tokens +
				messageDelta.usage.cache_read_input_tokens +
				messageDelta.usage.cache_creation_input_tokens,
		).toBe(total);
		expect(messageDelta.context_window.current_usage.input_tokens).toBe(
			uncached,
		);
		expect(
			messageDelta.context_window.current_usage.cache_read_input_tokens,
		).toBe(cacheRead);
		expect(
			messageDelta.context_window.current_usage.cache_creation_input_tokens,
		).toBe(cacheCreation);
		expect(messageDelta.context_window.context_window_size).toBe(272_000);
	});

	it.each([
		{
			label: "negative cached",
			total: 12,
			cached: -4,
			input: 12,
			cacheRead: 0,
		},
		{
			label: "non-finite cached",
			total: 12,
			cached: Number.POSITIVE_INFINITY,
			input: 12,
			cacheRead: 0,
		},
	])("sanitizes $label usage", async ({ total, cached, input, cacheRead }) => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.completed", {
				response: {
					model: "gpt-5.3-codex",
					usage: {
						input_tokens: total,
						output_tokens: 3,
						input_tokens_details: { cached_tokens: cached },
					},
				},
			}),
		]);
		const transformed = await provider.processResponse(
			new Response(upstreamBody, {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			}),
			null,
		);
		const messageDeltaLine = (await transformed.text())
			.split("\n")
			.find((line) => line.includes('"type":"message_delta"'));
		const messageDelta = JSON.parse(
			(messageDeltaLine as string).slice("data: ".length),
		);

		expect(messageDelta.usage.input_tokens).toBe(input);
		expect(messageDelta.usage.cache_read_input_tokens).toBe(cacheRead);
	});

	it("maps cached usage for non-streaming clients", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.completed", {
				response: {
					model: "gpt-5.4",
					usage: {
						input_tokens: 20,
						output_tokens: 3,
						input_tokens_details: { cached_tokens: 8 },
					},
				},
			}),
		]);
		const transformed = await provider.processResponse(
			new Response(upstreamBody, {
				status: 200,
				headers: {
					"content-type": "text/event-stream",
					"x-hov-router-request-stream": "false",
				},
			}),
			null,
		);
		const payload = JSON.parse(await transformed.text());

		expect(payload.usage.input_tokens).toBe(12);
		expect(payload.usage.cache_read_input_tokens).toBe(8);
	});

	it("reports the effective context window when HOV_ROUTER_CODEX_EFFECTIVE_CONTEXT=1", async () => {
		process.env.HOV_ROUTER_CODEX_EFFECTIVE_CONTEXT = "1";
		try {
			const provider = new CodexProvider();
			const upstreamBody = sseBody([
				...eventLine("response.created", {
					response: { id: "resp_test", model: "gpt-5.6-sol" },
				}),
				...eventLine("response.completed", {
					response: {
						model: "gpt-5.6-sol",
						usage: { input_tokens: 100, output_tokens: 50 },
					},
				}),
			]);

			const response = new Response(upstreamBody, {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			});

			const transformed = await provider.processResponse(response, null);
			const transformedBody = await transformed.text();
			const messageDeltaLine = transformedBody
				.split("\n")
				.find((line) => line.includes('"type":"message_delta"'));

			// 872000 * 95% effective = 828400
			expect(messageDeltaLine).toContain('"context_window_size":828400');
		} finally {
			delete process.env.HOV_ROUTER_CODEX_EFFECTIVE_CONTEXT;
		}
	});

	it("uses an account-local response capacity captured before a generation refresh", async () => {
		const account = { id: "telemetry-first" } as never;
		const model = {
			id: "gpt-6-wide",
			contextWindow: 272_000,
			maxContextWindow: 4_000_000,
			effectiveContextPercent: 95,
		};
		setCodexAccountModelContextMetadata("telemetry-first", [model]);
		try {
			const provider = new CodexProvider();
			const response = new Response(
				sseBody([
					...eventLine("response.created", {
						response: { id: "resp_wide", model: "gpt-6-wide" },
					}),
					...eventLine("response.completed", {
						response: {
							model: "gpt-6-wide",
							usage: { input_tokens: 100, output_tokens: 50 },
						},
					}),
				]),
				{ headers: { "content-type": "text/event-stream" } },
			);
			const pending = await provider.processResponse(response, account);
			setCodexAccountModelContextMetadata("telemetry-first", [
				{ ...model, maxContextWindow: 1_000_000 },
			]);
			const body = await pending.text();
			expect(body).toContain('"context_window_size":4000000');
		} finally {
			clearCodexAccountModelContextMetadata("telemetry-first");
		}
	});

	it("reports the 872k operational context_window for GPT-5.6 models", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_test", model: "gpt-5.6-sol" },
			}),
			...eventLine("response.completed", {
				response: {
					model: "gpt-5.6-sol",
					usage: { input_tokens: 100, output_tokens: 50 },
				},
			}),
		]);

		const response = new Response(upstreamBody, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});

		const transformed = await provider.processResponse(response, null);
		const transformedBody = await transformed.text();
		const messageDeltaLine = transformedBody
			.split("\n")
			.find((line) => line.includes('"type":"message_delta"'));

		expect(messageDeltaLine).toContain('"context_window_size":872000');
	});

	it("resolves dated model variants to their family context window", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_test", model: "gpt-5.6-sol-2026-05-13" },
			}),
			...eventLine("response.completed", {
				response: {
					model: "gpt-5.6-sol-2026-05-13",
					usage: { input_tokens: 100, output_tokens: 50 },
				},
			}),
		]);

		const response = new Response(upstreamBody, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});

		const transformed = await provider.processResponse(response, null);
		const transformedBody = await transformed.text();
		const messageDeltaLine = transformedBody
			.split("\n")
			.find((line) => line.includes('"type":"message_delta"'));

		expect(messageDeltaLine).toContain('"context_window_size":872000');
	});

	it("omits context_window when model metadata is unavailable", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_test", model: "unknown-model" },
			}),
			...eventLine("response.completed", {
				response: {
					model: "unknown-model",
					usage: {
						input_tokens: 12,
						output_tokens: 3,
						input_tokens_details: { cached_tokens: 4 },
					},
				},
			}),
		]);

		const response = new Response(upstreamBody, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});

		const transformed = await provider.processResponse(response, null);
		const transformedBody = await transformed.text();
		const messageDeltaLine = transformedBody
			.split("\n")
			.find((line) => line.includes('"type":"message_delta"'));

		expect(messageDeltaLine).not.toContain('"context_window"');
		expect(messageDeltaLine).toContain('"output_tokens":3');
	});

	it("fallback message_start includes top-level usage", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.output_item.added", {
				item: { type: "message" },
				output_index: 0,
			}),
			...eventLine("response.content_part.added", {
				part: { type: "output_text" },
			}),
			...eventLine("response.output_text.delta", { delta: "hello" }),
		]);
		const response = new Response(upstreamBody, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});
		const transformed = await provider.processResponse(response, null);
		const transformedBody = await transformed.text();
		const messageStartLine = transformedBody
			.split("\n")
			.find((line) => line.includes('"type":"message_start"'));
		const errorLine = transformedBody
			.split("\n")
			.find((line) => line.includes('"type":"abrupt_stream_eof"'));

		expect(messageStartLine).not.toBeUndefined();
		const payload = JSON.parse(
			(messageStartLine as string).slice("data: ".length),
		);
		expect(payload.usage.input_tokens).toBe(0);
		expect(payload.usage.output_tokens).toBe(0);
		expect(payload.usage.cache_read_input_tokens).toBe(0);
		expect(payload.usage.cache_creation_input_tokens).toBe(0);
		expect(payload.message.usage.input_tokens).toBe(0);
		expect(payload.message.usage.output_tokens).toBe(0);
		expect(errorLine).not.toBeUndefined();
		expect(transformedBody).not.toContain('"type":"message_delta"');
		expect(transformedBody).not.toContain('"type":"message_stop"');
	});

	it("includes cache_creation_input_tokens in synthesized context_window when present", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_test", model: "gpt-5.4-mini" },
			}),
			...eventLine("response.completed", {
				response: {
					model: "gpt-5.4-mini",
					usage: {
						input_tokens: 42,
						output_tokens: 7,
						input_tokens_details: {
							cached_tokens: 5,
							cache_creation_input_tokens: 9,
						},
					},
				},
			}),
		]);

		const response = new Response(upstreamBody, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});

		const transformed = await provider.processResponse(response, null);
		const transformedBody = await transformed.text();
		const messageDeltaLine = transformedBody
			.split("\n")
			.find((line) => line.includes('"type":"message_delta"'));

		expect(messageDeltaLine).not.toBeUndefined();
		expect(messageDeltaLine).toContain('"cache_creation_input_tokens":9');
		expect(messageDeltaLine).toContain('"context_window"');
		expect(messageDeltaLine).toContain('"context_window_size":272000');
	});

	it("normalizes current cache_write_tokens to Anthropic cache creation usage", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_test", model: "gpt-5.4" },
			}),
			...eventLine("response.completed", {
				response: {
					model: "gpt-5.4",
					usage: {
						input_tokens: 42,
						output_tokens: 7,
						input_tokens_details: {
							cached_tokens: 5,
							cache_write_tokens: 11,
							cache_creation_input_tokens: 99,
						},
					},
				},
			}),
		]);

		const response = new Response(upstreamBody, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});
		const transformedBody = await (
			await provider.processResponse(response, null)
		).text();
		const messageDeltaLine = transformedBody
			.split("\n")
			.find((line) => line.includes('"type":"message_delta"'));

		expect(messageDeltaLine).not.toBeUndefined();
		const messageDelta = JSON.parse(
			(messageDeltaLine as string).slice("data: ".length),
		);
		expect(messageDelta.usage).toEqual({
			input_tokens: 26,
			output_tokens: 7,
			cache_read_input_tokens: 5,
			cache_creation_input_tokens: 11,
		});
		expect(messageDelta.context_window.current_usage).toEqual({
			input_tokens: 26,
			cache_read_input_tokens: 5,
			cache_creation_input_tokens: 11,
		});
	});

	it.each([
		"response.created",
		"response.failed",
		"response.completed",
	])("uses the shared cache-write normalization for %s usage", async (eventName) => {
		const provider = new CodexProvider();
		const traceDir = mkdtempSync(join(tmpdir(), "codex-trace-usage-"));
		process.env[CODEX_TRACE_DIR_ENV] = traceDir;
		try {
			const responsePayload: Record<string, unknown> = {
				id: `resp_${eventName}`,
				model: "gpt-5.4",
				usage: {
					input_tokens: 42,
					output_tokens: 7,
					input_tokens_details: {
						cached_tokens: 5,
						cache_write_tokens: 99,
					},
				},
			};
			if (eventName === "response.failed") {
				responsePayload.error = {
					type: "api_error",
					message: "failed",
				};
			}
			const transformed = await provider.processResponse(
				new Response(
					sseBody(eventLine(eventName, { response: responsePayload })),
					{
						status: 200,
						headers: { "content-type": "text/event-stream" },
					},
				),
				null,
			);
			await transformed.text();
			const record = readTraceRecords(traceDir).find(
				(candidate) => candidate.phase === "response",
			);

			expect(record).toMatchObject({
				input_tokens: 42,
				cache_read_input_tokens: 5,
				cache_creation_input_tokens: 37,
			});
		} finally {
			rmSync(traceDir, { recursive: true, force: true });
		}
	});

	it("traces response protocol identities only as keyed markers", async () => {
		const provider = new CodexProvider();
		const traceDir = mkdtempSync(join(tmpdir(), "codex-trace-protocol-"));
		process.env[CODEX_TRACE_DIR_ENV] = traceDir;
		process.env[CODEX_TRACE_HMAC_KEY_ENV] = "test-only-key";
		try {
			const upstreamBody = sseBody([
				...eventLine("response.created", {
					response: { id: "private-response-id", model: "gpt-5.4" },
				}),
				...eventLine("response.completed", {
					response: {
						id: "private-response-id",
						model: "gpt-5.4",
						usage: {
							input_tokens: 10,
							output_tokens: 1,
							input_tokens_details: { cached_tokens: 0 },
						},
					},
				}),
			]);
			const response = new Response(upstreamBody, {
				status: 200,
				headers: {
					"content-type": "text/event-stream",
					"x-codex-turn-state": "private-turn-state",
				},
			});

			const processed = await provider.processResponse(response, null);
			expect(processed.headers.has("x-codex-turn-state")).toBe(false);
			await processed.text();
			const rawTrace = readFileSync(
				join(
					traceDir,
					readdirSync(traceDir).find((name) =>
						name.endsWith(".jsonl"),
					) as string,
				),
				"utf8",
			);
			const record = readTraceRecords(traceDir).find(
				(candidate) => candidate.phase === "response",
			);

			expect(record).toMatchObject({
				response_id_present: true,
			});
			expect(record?.response_id_hmac).toBeString();
			expect(rawTrace).not.toContain("private-turn-state");
			expect(rawTrace).not.toContain("private-response-id");
		} finally {
			rmSync(traceDir, { recursive: true, force: true });
		}
	});

	for (const contentType of [undefined, "text/event-stream"]) {
		it(`streams the first SSE event before upstream closes with ${contentType ?? "missing"} content-type`, async () => {
			const provider = new CodexProvider();
			const encoder = new TextEncoder();
			let closeUpstream!: () => void;
			const upstreamBody = new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(
						encoder.encode(
							sseBody(
								eventLine("response.created", {
									response: { id: "resp_live", model: "gpt-5.4" },
								}),
							),
						),
					);
					closeUpstream = () => controller.close();
				},
			});
			const headers = new Headers();
			if (contentType !== undefined) {
				headers.set("content-type", contentType);
			}
			const response = new Response(upstreamBody, { status: 200, headers });

			const transformed = await provider.processResponse(response, null);
			const reader = transformed.body?.getReader();
			expect(reader).toBeDefined();
			const firstRead = await reader?.read();
			expect(firstRead?.done).toBeFalse();
			expect(new TextDecoder().decode(firstRead?.value)).toContain(
				"event: message_start",
			);

			closeUpstream();
			while (!(await reader?.read())?.done) {
				// Drain the transformed stream so its writer can close cleanly.
			}
		});
	}

	it("treats successful missing-content-type SSE bodies as streams", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_test", model: "gpt-5.4" },
			}),
			...eventLine("response.output_item.added", {
				item: { type: "message" },
				output_index: 0,
			}),
			...eventLine("response.content_part.added", {
				part: { type: "output_text" },
			}),
			...eventLine("response.output_text.delta", { delta: "hello" }),
			...eventLine("response.completed", {
				response: {
					model: "gpt-5.4",
					usage: { input_tokens: 2, output_tokens: 1 },
				},
			}),
		]);

		const response = new Response(upstreamBody, {
			status: 200,
			headers: {},
		});

		const transformed = await provider.processResponse(response, null);
		expect(transformed.headers.get("content-type")).toContain(
			"text/event-stream",
		);
		const transformedBody = await transformed.text();
		expect(transformedBody).toContain("event: message_start");
		expect(transformedBody).toContain("event: message_delta");
		expect(transformedBody).toContain(
			'"usage":{"input_tokens":2,"output_tokens":1',
		);
	});

	it("preserves request id in traces for missing-content-type SSE streams", async () => {
		const provider = new CodexProvider();
		const requestId = "req_trace_stream_missing_content_type";
		const traceDir = mkdtempSync(join(tmpdir(), "codex-trace-"));
		process.env[CODEX_TRACE_DIR_ENV] = traceDir;
		try {
			const upstreamBody = sseBody([
				...eventLine("response.created", {
					response: { id: "resp_trace", model: "gpt-5.4" },
				}),
				...eventLine("response.completed", {
					response: {
						model: "gpt-5.4",
						usage: { input_tokens: 3, output_tokens: 1 },
					},
				}),
			]);
			const response = new Response(upstreamBody, {
				status: 200,
				headers: {
					"x-hov-router-request-id": requestId,
					"x-hov-router-request-stream": "true",
				},
			});

			const transformed = await provider.processResponse(response, null);
			await transformed.text();

			const responseRecord = readTraceRecords(traceDir).find(
				(r) => r.phase === "response",
			);
			expect(responseRecord?.request_id).toBe(requestId);
		} finally {
			delete process.env[CODEX_TRACE_DIR_ENV];
			rmSync(traceDir, { recursive: true, force: true });
		}
	});

	it("preserves request id in traces for missing-content-type SSE to JSON", async () => {
		const provider = new CodexProvider();
		const requestId = "req_trace_json_missing_content_type";
		const traceDir = mkdtempSync(join(tmpdir(), "codex-trace-"));
		process.env[CODEX_TRACE_DIR_ENV] = traceDir;
		try {
			const upstreamBody = sseBody([
				...eventLine("response.created", {
					response: { id: "resp_trace", model: "gpt-5.4" },
				}),
				...eventLine("response.completed", {
					response: {
						model: "gpt-5.4",
						usage: { input_tokens: 3, output_tokens: 1 },
					},
				}),
			]);
			const response = new Response(upstreamBody, {
				status: 200,
				headers: {
					"x-hov-router-request-id": requestId,
					"x-hov-router-request-stream": "false",
				},
			});

			const transformed = await provider.processResponse(response, null);
			await transformed.text();

			const responseRecord = readTraceRecords(traceDir).find(
				(r) => r.phase === "response",
			);
			expect(responseRecord?.request_id).toBe(requestId);
		} finally {
			delete process.env[CODEX_TRACE_DIR_ENV];
			rmSync(traceDir, { recursive: true, force: true });
		}
	});

	it("passes through successful explicitly typed JSON bodies", async () => {
		const provider = new CodexProvider();
		const response = new Response('{"ok":true}', {
			status: 200,
			headers: { "content-type": "application/json" },
		});

		const transformed = await provider.processResponse(response, null);
		expect(transformed.headers.get("content-type")).toContain(
			"application/json",
		);
		expect(await transformed.text()).toBe('{"ok":true}');
	});

	it("returns Anthropic JSON for non-streaming missing-content-type SSE bodies", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_test", model: "gpt-5.4" },
			}),
			...eventLine("response.output_item.added", {
				item: { type: "message" },
				output_index: 0,
			}),
			...eventLine("response.content_part.added", {
				part: { type: "output_text" },
			}),
			...eventLine("response.output_text.delta", { delta: "hello" }),
			...eventLine("response.completed", {
				response: {
					model: "gpt-5.4",
					usage: { input_tokens: 2, output_tokens: 1 },
				},
			}),
		]);

		const response = new Response(upstreamBody, {
			status: 200,
			headers: { "x-hov-router-request-stream": "false" },
		});

		const transformed = await provider.processResponse(response, null);
		expect(transformed.headers.get("content-type")).toContain(
			"application/json",
		);
		const payload = await transformed.json();
		expect(payload.content).toEqual([{ type: "text", text: "hello" }]);
		expect(payload.usage).toEqual({
			input_tokens: 2,
			output_tokens: 1,
			cache_read_input_tokens: 0,
			cache_creation_input_tokens: 0,
		});
	});

	it("surfaces Codex SSE errors instead of fabricating an empty streaming success", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_failed", model: "gpt-5.5" },
			}),
			...eventLine("response.failed", {
				response: {
					status: "failed",
					error: {
						type: "invalid_request_error",
						code: "context_length_exceeded",
						message: "Input is too large",
					},
				},
			}),
		]);

		const response = new Response(upstreamBody, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});

		const transformed = await provider.processResponse(response, null);
		const transformedBody = await transformed.text();

		expect(transformedBody).toContain("event: error");
		expect(transformedBody).toContain(
			"Prompt is too long. Codex reported: Input is too large",
		);
		expect(transformedBody).toContain("context_length_exceeded");
		expect(transformedBody).not.toContain("event: message_delta");
		expect(transformedBody).not.toContain("event: message_stop");
	});

	it("closes an open content block before surfacing a streaming Codex error", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_failed", model: "gpt-5.5" },
			}),
			...eventLine("response.output_item.added", {
				item: { type: "message" },
				output_index: 0,
			}),
			...eventLine("response.content_part.added", {
				part: { type: "output_text" },
			}),
			...eventLine("response.output_text.delta", { delta: "partial" }),
			...eventLine("response.failed", {
				response: {
					status: "failed",
					error: {
						type: "invalid_request_error",
						message: "Codex failed after partial output",
					},
				},
			}),
		]);

		const response = new Response(upstreamBody, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});

		const transformed = await provider.processResponse(response, null);
		const transformedBody = await transformed.text();

		const stopPos = transformedBody.indexOf("event: content_block_stop");
		const errorPos = transformedBody.indexOf("event: error");
		expect(stopPos).toBeGreaterThan(-1);
		expect(errorPos).toBeGreaterThan(stopPos);
		expect(transformedBody).toContain("Codex failed after partial output");
	});

	it("surfaces Codex SSE errors as JSON errors for non-streaming clients", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_failed", model: "gpt-5.5" },
			}),
			...eventLine("response.failed", {
				response: {
					status: "failed",
					error: {
						type: "invalid_request_error",
						message: "Codex failed",
					},
				},
			}),
		]);

		const response = new Response(upstreamBody, {
			status: 200,
			headers: {
				"content-type": "text/event-stream",
				"x-hov-router-request-stream": "false",
			},
		});

		const transformed = await provider.processResponse(response, null);
		const body = await transformed.json();

		expect(transformed.status).toBe(400);
		expect(body).toEqual({
			type: "error",
			error: {
				type: "invalid_request_error",
				message: "Codex failed",
			},
		});
	});

	it("normalizes the subscription endpoint context-window message for streaming clients", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.failed", {
				response: {
					status: "failed",
					error: {
						type: "invalid_request_error",
						message:
							"Your input exceeds the context window of this model. Please adjust your input and try again.",
					},
				},
			}),
		]);

		const response = new Response(upstreamBody, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});

		const transformed = await provider.processResponse(response, null);
		const body = await transformed.text();

		expect(body).toContain(
			"Prompt is too long. Codex reported: Your input exceeds the context window of this model. Please adjust your input and try again.",
		);
	});

	it("normalizes the subscription endpoint context-window message for non-streaming clients", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.failed", {
				response: {
					status: "failed",
					error: {
						type: "invalid_request_error",
						message:
							"Your input exceeds the context window of this model. Please adjust your input and try again.",
					},
				},
			}),
		]);

		const response = new Response(upstreamBody, {
			status: 200,
			headers: {
				"content-type": "text/event-stream",
				"x-hov-router-request-stream": "false",
			},
		});

		const transformed = await provider.processResponse(response, null);
		const body = await transformed.json();

		expect(transformed.status).toBe(400);
		expect(body).toEqual({
			type: "error",
			error: {
				type: "invalid_request_error",
				message:
					"Prompt is too long. Codex reported: Your input exceeds the context window of this model. Please adjust your input and try again.",
			},
		});
	});

	it("forces message-detected context overflow to a non-retryable invalid request", async () => {
		const provider = new CodexProvider();
		const upstreamMessage =
			"Your input exceeds the context window of this model. Please adjust your input and try again.";
		const upstreamBody = sseBody([
			...eventLine("response.failed", {
				response: {
					status: "failed",
					error: { type: "api_error", message: upstreamMessage },
				},
			}),
		]);

		const response = new Response(upstreamBody, {
			status: 200,
			headers: {
				"content-type": "text/event-stream",
				"x-hov-router-request-stream": "false",
			},
		});

		const transformed = await provider.processResponse(response, null);
		const body = await transformed.json();

		expect(transformed.status).toBe(400);
		expect(body.error).toEqual({
			type: "invalid_request_error",
			message: `Prompt is too long. Codex reported: ${upstreamMessage}`,
		});
	});

	it("maps non-streaming Codex context-window SSE errors to non-retryable bad requests", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_failed", model: "gpt-5.5" },
			}),
			...eventLine("error", {
				type: "error",
				code: "context_length_exceeded",
				message: "Input is too large",
			}),
		]);

		const response = new Response(upstreamBody, {
			status: 200,
			headers: {
				"content-type": "text/event-stream",
				"x-hov-router-request-stream": "false",
			},
		});

		const transformed = await provider.processResponse(response, null);
		const body = await transformed.json();

		expect(transformed.status).toBe(400);
		expect(body).toEqual({
			type: "error",
			error: {
				type: "invalid_request_error",
				message: "Prompt is too long. Codex reported: Input is too large",
				code: "context_length_exceeded",
			},
		});
	});

	it("maps generic Codex error events to a valid Anthropic api_error type", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("error", {
				type: "error",
				code: "some_other_code",
				message: "Generic Codex failure",
			}),
		]);

		const response = new Response(upstreamBody, {
			status: 200,
			headers: {
				"content-type": "text/event-stream",
				"x-hov-router-request-stream": "false",
			},
		});

		const transformed = await provider.processResponse(response, null);
		const body = await transformed.json();

		expect(transformed.status).toBe(502);
		expect(body.error.type).toBe("api_error");
		expect(body.error.code).toBe("some_other_code");
	});

	it("maps Codex rate-limited status to a non-streaming 429", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.failed", {
				response: {
					status: "rate_limited",
					error: {
						type: "error",
						message: "Rate limited by Codex",
					},
				},
			}),
		]);

		const response = new Response(upstreamBody, {
			status: 200,
			headers: {
				"content-type": "text/event-stream",
				"x-hov-router-request-stream": "false",
			},
		});

		const transformed = await provider.processResponse(response, null);
		const body = await transformed.json();

		expect(transformed.status).toBe(429);
		expect(body.error.type).toBe("rate_limit_error");
		expect(body.error.status).toBe("rate_limited");
	});

	it.each([
		["error", { type: "error", message: "Terminal error" }],
		[
			"response.failed",
			{
				response: {
					status: "failed",
					error: { type: "api_error", message: "Terminal failure" },
				},
			},
		],
		[
			"response.completed",
			{ response: { model: "gpt-5.5", status: "completed" } },
		],
		[
			"response.incomplete",
			{
				response: {
					model: "gpt-5.5",
					status: "incomplete",
					incomplete_details: { reason: "max_output_tokens" },
				},
			},
		],
	] as const)("keeps missing usage unavailable for %s", async (event, data) => {
		const provider = new CodexProvider();
		const traceDir = mkdtempSync(join(tmpdir(), "codex-trace-"));
		process.env[CODEX_TRACE_DIR_ENV] = traceDir;
		try {
			const transformed = await provider.processResponse(
				new Response(sseBody(eventLine(event, data)), {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				}),
				null,
			);
			await transformed.text();
			const record = readTraceRecords(traceDir).find(
				(candidate) => candidate.phase === "response",
			);

			expect(record).toMatchObject({
				usage_measurement_available: false,
				cache_measurement_available: false,
				cache_creation_measurement_available: false,
				input_tokens: null,
				output_tokens: null,
				cache_read_input_tokens: null,
				cache_creation_input_tokens: null,
			});
		} finally {
			delete process.env[CODEX_TRACE_DIR_ENV];
			rmSync(traceDir, { recursive: true, force: true });
		}
	});

	it.each([
		"response.failed",
		"response.completed",
		"response.incomplete",
	])("keeps missing cached-token usage unavailable for %s", async (event) => {
		const provider = new CodexProvider();
		const traceDir = mkdtempSync(join(tmpdir(), "codex-trace-"));
		process.env[CODEX_TRACE_DIR_ENV] = traceDir;
		try {
			const responseData: Record<string, unknown> = {
				model: "gpt-5.5",
				status:
					event === "response.failed"
						? "failed"
						: event === "response.incomplete"
							? "incomplete"
							: "completed",
				usage: { input_tokens: 12, output_tokens: 3 },
			};
			if (event === "response.failed") {
				responseData.error = { type: "api_error", message: "Failure" };
			} else if (event === "response.incomplete") {
				responseData.incomplete_details = { reason: "max_output_tokens" };
			}
			const transformed = await provider.processResponse(
				new Response(sseBody(eventLine(event, { response: responseData })), {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				}),
				null,
			);
			await transformed.text();
			const record = readTraceRecords(traceDir).find(
				(candidate) => candidate.phase === "response",
			);

			expect(record).toMatchObject({
				usage_measurement_available: true,
				cache_measurement_available: false,
				cache_creation_measurement_available: false,
				input_tokens: 12,
				output_tokens: 3,
				cache_read_input_tokens: null,
				cache_creation_input_tokens: null,
			});
		} finally {
			delete process.env[CODEX_TRACE_DIR_ENV];
			rmSync(traceDir, { recursive: true, force: true });
		}
	});

	it("traces an explicit zero cache write as measured", async () => {
		const provider = new CodexProvider();
		const traceDir = mkdtempSync(join(tmpdir(), "codex-trace-"));
		process.env[CODEX_TRACE_DIR_ENV] = traceDir;
		try {
			const transformed = await provider.processResponse(
				new Response(
					sseBody(
						eventLine("response.completed", {
							response: {
								model: "gpt-5.5",
								status: "completed",
								usage: {
									input_tokens: 12,
									output_tokens: 3,
									input_tokens_details: {
										cached_tokens: 0,
										cache_write_tokens: 0,
									},
								},
							},
						}),
					),
					{ status: 200, headers: { "content-type": "text/event-stream" } },
				),
				null,
			);
			await transformed.text();
			const record = readTraceRecords(traceDir).find(
				(candidate) => candidate.phase === "response",
			);

			expect(record).toMatchObject({
				cache_creation_measurement_available: true,
				cache_creation_input_tokens: 0,
			});
		} finally {
			delete process.env[CODEX_TRACE_DIR_ENV];
			rmSync(traceDir, { recursive: true, force: true });
		}
	});

	it("emits and traces abrupt_stream_eof while preserving known usage", async () => {
		const provider = new CodexProvider();
		const traceDir = mkdtempSync(join(tmpdir(), "codex-trace-"));
		process.env[CODEX_TRACE_DIR_ENV] = traceDir;
		try {
			const upstreamBody = sseBody([
				...eventLine("response.created", {
					response: {
						id: "resp_abrupt",
						model: "gpt-5.5",
						usage: {
							input_tokens: 100,
							output_tokens: 7,
							input_tokens_details: {
								cached_tokens: 60,
								cache_creation_input_tokens: 5,
							},
						},
					},
				}),
			]);
			const response = new Response(upstreamBody, {
				status: 200,
				headers: {
					"content-type": "text/event-stream",
					"x-hov-router-request-id": "logical-abrupt",
					"x-hov-router-attempt-id": "attempt-abrupt",
				},
			});

			const body = await (
				await provider.processResponse(response, null)
			).text();
			expect(body).toContain("event: error");
			expect(body).toContain('"type":"abrupt_stream_eof"');
			expect(body).not.toContain("event: message_delta");
			expect(body).not.toContain("event: message_stop");
			const record = readTraceRecords(traceDir).find(
				(candidate) => candidate.phase === "response",
			);
			expect(record).toMatchObject({
				request_id: "logical-abrupt",
				attempt_id: "attempt-abrupt",
				stop_reason: "error",
				error_type: "abrupt_stream_eof",
				usage_measurement_available: true,
				cache_measurement_available: true,
				cache_creation_measurement_available: true,
				input_tokens: 100,
				output_tokens: 7,
				cache_read_input_tokens: 60,
				cache_creation_input_tokens: 5,
			});
		} finally {
			delete process.env[CODEX_TRACE_DIR_ENV];
			rmSync(traceDir, { recursive: true, force: true });
		}
	});

	it("keeps usage unavailable and uses final wire model on abrupt EOF", async () => {
		const provider = new CodexProvider();
		const traceDir = mkdtempSync(join(tmpdir(), "codex-trace-"));
		process.env[CODEX_TRACE_DIR_ENV] = traceDir;
		try {
			const response = new Response(sseBody([]), {
				status: 200,
				headers: {
					"content-type": "text/event-stream",
					"x-hov-router-request-id": "logical-empty",
					"x-hov-router-attempt-id": "attempt-empty",
					"x-hov-router-final-model": "gpt-5.4-mini",
				},
			});

			const body = await (
				await provider.processResponse(response, null)
			).text();
			expect(body).toContain('"model":"gpt-5.4-mini"');
			expect(body).toContain('"type":"abrupt_stream_eof"');
			const record = readTraceRecords(traceDir).find(
				(candidate) => candidate.phase === "response",
			);
			expect(record).toMatchObject({
				model_out: "gpt-5.4-mini",
				usage_measurement_available: false,
				cache_measurement_available: false,
				input_tokens: null,
				output_tokens: null,
				cache_read_input_tokens: null,
			});
		} finally {
			delete process.env[CODEX_TRACE_DIR_ENV];
			rmSync(traceDir, { recursive: true, force: true });
		}
	});

	it("aborts exact upstream transport and traces downstream cancellation", async () => {
		const provider = new CodexProvider({ streamDrainDeadlineMs: 50 });
		const traceDir = mkdtempSync(join(tmpdir(), "codex-trace-"));
		process.env[CODEX_TRACE_DIR_ENV] = traceDir;
		try {
			const upstream = new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(
						new TextEncoder().encode(
							[
								"event: response.created",
								'data: {"response":{"id":"resp_cancel","model":"gpt-5.5","usage":{"input_tokens":11,"output_tokens":2,"input_tokens_details":{"cached_tokens":4}}}}',
								"",
								"",
							].join("\n"),
						),
					);
				},
			});
			const upstreamResponse = new Response(upstream, {
				headers: {
					"content-type": "text/event-stream",
					"x-hov-router-request-id": "logical-cancel",
					"x-hov-router-attempt-id": "attempt-cancel",
				},
			});
			const transportAbort = new AbortController();
			let abortCalls = 0;
			transportAbort.signal.addEventListener("abort", () => abortCalls++);
			registerResponseDrainTransport(upstreamResponse, transportAbort);
			const transformed = await provider.processResponse(
				upstreamResponse,
				null,
			);
			const reader = transformed.body?.getReader();
			await reader?.cancel("client disconnected");
			expect(transportAbort.signal.aborted).toBe(true);
			expect(abortCalls).toBe(1);
			const record = readTraceRecords(traceDir).find(
				(candidate) => candidate.phase === "response",
			);
			expect(record).toMatchObject({
				request_id: "logical-cancel",
				attempt_id: "attempt-cancel",
				stop_reason: "error",
				error_type: "downstream_cancelled",
			});
		} finally {
			delete process.env[CODEX_TRACE_DIR_ENV];
			rmSync(traceDir, { recursive: true, force: true });
		}
	});

	it("writes one terminal trace when cancellation races completion", async () => {
		const provider = new CodexProvider();
		const traceDir = mkdtempSync(join(tmpdir(), "codex-trace-"));
		process.env[CODEX_TRACE_DIR_ENV] = traceDir;
		try {
			const transformed = await provider.processResponse(
				new Response(
					sseBody(
						eventLine("response.completed", {
							response: {
								model: "gpt-5.5",
								status: "completed",
								usage: {
									input_tokens: 20,
									output_tokens: 3,
									input_tokens_details: { cached_tokens: 8 },
								},
							},
						}),
					),
					{
						status: 200,
						headers: {
							"content-type": "text/event-stream",
							"x-hov-router-request-id": "logical-race",
							"x-hov-router-attempt-id": "attempt-race",
						},
					},
				),
				null,
			);
			const reader = transformed.body?.getReader();
			await reader?.read();
			await reader?.cancel("client disconnected");
			await Bun.sleep(10);

			const records = readTraceRecords(traceDir).filter(
				(candidate) =>
					candidate.phase === "response" &&
					candidate.attempt_id === "attempt-race",
			);
			expect(records).toHaveLength(1);
		} finally {
			delete process.env[CODEX_TRACE_DIR_ENV];
			rmSync(traceDir, { recursive: true, force: true });
		}
	});

	it("pauses upstream reads until the downstream consumer pulls", async () => {
		const provider = new CodexProvider();
		let upstreamReads = 0;
		const chunk = (index: number) =>
			new TextEncoder().encode(
				[
					"event: response.output_text.delta",
					`data: {"delta":"chunk-${index}"}`,
					"",
					"",
				].join("\n"),
			);
		const upstream = new ReadableStream<Uint8Array>({
			pull(controller) {
				upstreamReads++;
				if (upstreamReads > 64) {
					controller.close();
					return;
				}
				controller.enqueue(chunk(upstreamReads));
			},
		});
		const transformed = await provider.processResponse(
			new Response(upstream, {
				headers: {
					"content-type": "text/event-stream",
					"x-hov-router-request-id": "logical-backpressure",
					"x-hov-router-attempt-id": "attempt-backpressure",
				},
			}),
			null,
		);

		// No downstream reader yet: the transform must not drain the upstream.
		await Bun.sleep(25);
		const readsBeforeConsumption = upstreamReads;
		expect(readsBeforeConsumption).toBeLessThan(16);

		const reader = transformed.body?.getReader();
		while (true) {
			const { done } = (await reader?.read()) ?? { done: true };
			if (done) break;
		}
		expect(upstreamReads).toBeGreaterThan(readsBeforeConsumption);
	});

	it("traces upstream stream read failures as terminal errors", async () => {
		const provider = new CodexProvider();
		const traceDir = mkdtempSync(join(tmpdir(), "codex-trace-"));
		process.env[CODEX_TRACE_DIR_ENV] = traceDir;
		try {
			const upstream = new ReadableStream<Uint8Array>({
				pull() {
					throw new Error("upstream reset");
				},
			});
			const transformed = await provider.processResponse(
				new Response(upstream, {
					headers: {
						"content-type": "text/event-stream",
						"x-hov-router-request-id": "logical-read-error",
						"x-hov-router-attempt-id": "attempt-read-error",
					},
				}),
				null,
			);
			const body = await transformed.text();
			expect(body).toContain('"type":"upstream_stream_read_error"');
			const record = readTraceRecords(traceDir).find(
				(candidate) => candidate.phase === "response",
			);
			expect(record).toMatchObject({
				request_id: "logical-read-error",
				attempt_id: "attempt-read-error",
				stop_reason: "error",
				error_type: "upstream_stream_read_error",
				usage_measurement_available: false,
				cache_measurement_available: false,
				input_tokens: null,
			});
		} finally {
			delete process.env[CODEX_TRACE_DIR_ENV];
			rmSync(traceDir, { recursive: true, force: true });
		}
	});

	it("does not emit terminal events after response.failed when response.completed follows", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_failed", model: "gpt-5.5" },
			}),
			...eventLine("response.failed", {
				response: {
					status: "failed",
					error: { type: "invalid_request_error", message: "Context exceeded" },
				},
			}),
			...eventLine("response.completed", {
				response: {
					model: "gpt-5.5",
					usage: { input_tokens: 5, output_tokens: 0 },
				},
			}),
		]);

		const response = new Response(upstreamBody, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});

		const transformed = await provider.processResponse(response, null);
		const body = await transformed.text();

		expect(body).toContain("event: error");
		expect(body).not.toContain("event: message_delta");
		expect(body).not.toContain("event: message_stop");
	});

	it("traces failed response usage and context as a true error", async () => {
		const provider = new CodexProvider();
		const traceDir = mkdtempSync(join(tmpdir(), "codex-trace-"));
		process.env[CODEX_TRACE_DIR_ENV] = traceDir;
		try {
			const upstreamBody = sseBody([
				...eventLine("response.failed", {
					response: {
						model: "gpt-5.5-2026-07-14",
						status: "failed",
						error: {
							type: "invalid_request_error",
							message: "Context exceeded",
						},
						usage: {
							input_tokens: 10000,
							output_tokens: 4,
							input_tokens_details: { cached_tokens: 7500 },
						},
					},
				}),
			]);
			const response = new Response(upstreamBody, {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			});

			await (await provider.processResponse(response, null)).text();
			const record = readTraceRecords(traceDir).find(
				(candidate) => candidate.phase === "response",
			);
			expect(record?.stop_reason).toBe("error");
			expect(record?.input_tokens).toBe(10000);
			expect(record?.cache_read_input_tokens).toBe(7500);
			expect(record?.output_tokens).toBe(4);
			expect(record?.cache_hit_pct).toBe(75);
			expect(record?.context_utilization_pct).toBeGreaterThan(0);
		} finally {
			delete process.env[CODEX_TRACE_DIR_ENV];
			rmSync(traceDir, { recursive: true, force: true });
		}
	});

	it("maps response.incomplete with a content_filter reason to a refusal stop_reason", async () => {
		const provider = new CodexProvider();
		const traceDir = mkdtempSync(join(tmpdir(), "codex-trace-"));
		process.env[CODEX_TRACE_DIR_ENV] = traceDir;
		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_incomplete", model: "gpt-5.5-2026-07-14" },
			}),
			...eventLine("response.incomplete", {
				response: {
					model: "gpt-5.5-2026-07-14",
					status: "incomplete",
					incomplete_details: { reason: "content_filter" },
					usage: { input_tokens: 3000, output_tokens: 1 },
				},
			}),
		]);

		const response = new Response(upstreamBody, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});

		const transformed = await provider.processResponse(response, null);
		const body = await transformed.text();

		expect(body).toContain('"stop_reason":"refusal"');
		expect(body).toContain("event: message_delta");
		const responseRecord = readTraceRecords(traceDir).find(
			(r) => r.phase === "response",
		);
		expect(responseRecord?.stop_reason).toBe("refusal");
		expect(responseRecord?.context_utilization_pct).toBeGreaterThan(0);
		expect(responseRecord?.error_type).toBeUndefined();
		expect(body).toContain("event: message_stop");
		delete process.env[CODEX_TRACE_DIR_ENV];
		rmSync(traceDir, { recursive: true, force: true });
	});

	it("maps response.incomplete with a non-content_filter reason to max_tokens", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_incomplete", model: "gpt-5.5" },
			}),
			...eventLine("response.incomplete", {
				response: {
					model: "gpt-5.5",
					status: "incomplete",
					incomplete_details: { reason: "max_output_tokens" },
					usage: { input_tokens: 3, output_tokens: 512 },
				},
			}),
		]);

		const response = new Response(upstreamBody, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});

		const transformed = await provider.processResponse(response, null);
		const body = await transformed.text();

		expect(body).toContain('"stop_reason":"max_tokens"');
	});

	it("treats a response.completed event carrying status incomplete the same as response.incomplete", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_incomplete", model: "gpt-5.5" },
			}),
			...eventLine("response.completed", {
				response: {
					model: "gpt-5.5",
					status: "incomplete",
					incomplete_details: { reason: "unknown_future_reason" },
					usage: { input_tokens: 3, output_tokens: 10 },
				},
			}),
		]);

		const response = new Response(upstreamBody, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});

		const transformed = await provider.processResponse(response, null);
		const body = await transformed.text();

		expect(body).toContain('"stop_reason":"max_tokens"');
	});

	it("never resolves an incomplete response with a pending tool call to a success stop_reason", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_incomplete", model: "gpt-5.5" },
			}),
			...eventLine("response.output_item.added", {
				item: { type: "function_call", call_id: "call_1", name: "search" },
				output_index: 0,
			}),
			...eventLine("response.output_item.done", {
				item: { type: "function_call", call_id: "call_1", name: "search" },
				output_index: 0,
			}),
			...eventLine("response.incomplete", {
				response: {
					model: "gpt-5.5",
					status: "incomplete",
					incomplete_details: { reason: "max_output_tokens" },
					usage: { input_tokens: 3, output_tokens: 50 },
				},
			}),
		]);

		const response = new Response(upstreamBody, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});

		const transformed = await provider.processResponse(response, null);
		const body = await transformed.text();

		expect(body).not.toContain('"stop_reason":"tool_use"');
		expect(body).not.toContain('"stop_reason":"end_turn"');
		expect(body).toContain('"stop_reason":"max_tokens"');
	});

	it("passes through non-streaming error responses", async () => {
		const provider = new CodexProvider();
		const response = new Response('{"error":"bad_request"}', {
			status: 400,
			headers: { "content-type": "application/json" },
		});

		const processed = await provider.processResponse(response, null);

		expect(processed.status).toBe(400);
		expect(await processed.text()).toBe('{"error":"bad_request"}');
	});
});

describe("codexEventCommitsOutput", () => {
	// Wraps a downstream reader with a `drain(idleMs)` method that returns
	// whatever SSE frames are currently available, stopping as soon as no
	// further frame shows up within `idleMs`. Because the upstream is never
	// closed in these fixtures, the transform's unconditional end-of-stream
	// flush (which always calls ensureMessageStart, regardless of whether
	// anything actually committed) never fires, so any frame observed here is
	// provably caused by the event that was just pushed, not by
	// stream-teardown bookkeeping.
	//
	// A single in-flight `read()` promise is kept across drain() calls
	// (instead of issuing a fresh read() each time and abandoning whichever
	// one didn't resolve before the idle timeout): ReadableStreamDefaultReader
	// resolves concurrent read() calls in FIFO order, so abandoning a pending
	// read and issuing a new one on the next drain() would queue the new read
	// behind the abandoned one, silently misattributing the next chunk to the
	// wrong drain() call.
	const makeFrameReader = (reader: ReadableStreamDefaultReader<Uint8Array>) => {
		const decoder = new TextDecoder();
		let buffer = "";
		let pending: ReturnType<typeof reader.read> | null = null;
		const drain = async (idleMs = 40): Promise<string[]> => {
			const frames: string[] = [];
			while (true) {
				if (!pending) pending = reader.read();
				const inFlight = pending;
				const winner = await Promise.race([
					inFlight.then((r) => ({ timedOut: false as const, ...r })),
					Bun.sleep(idleMs).then(() => ({ timedOut: true as const })),
				]);
				if (winner.timedOut) break;
				pending = null;
				if (winner.done) break;
				buffer += decoder.decode(winner.value, { stream: true });
				let idx = buffer.indexOf("\n\n");
				while (idx !== -1) {
					const frameText = buffer.slice(0, idx);
					buffer = buffer.slice(idx + 2);
					const eventLine = frameText
						.split(/\r?\n/)
						.find((l) => l.startsWith("event:"));
					if (eventLine) frames.push(eventLine.slice("event:".length).trim());
					idx = buffer.indexOf("\n\n");
				}
			}
			return frames;
		};
		return { drain };
	};

	type PushableUpstream = {
		response: Response;
		push: (lines: string[]) => void;
	};
	const makePushableUpstream = (): PushableUpstream => {
		let controller: ReadableStreamDefaultController<Uint8Array>;
		const stream = new ReadableStream<Uint8Array>({
			start(c) {
				controller = c;
			},
		});
		const encoder = new TextEncoder();
		return {
			response: new Response(stream, {
				headers: {
					"content-type": "text/event-stream",
					"x-hov-router-request-id": "commit-predicate-corpus",
				},
			}),
			push: (lines: string[]) => {
				controller.enqueue(encoder.encode(`${lines.join("\n")}\n`));
			},
		};
	};

	// Runs `setupEvents` then `targetEvent` against a real transform, on a
	// stream that is never closed, and returns whether the target event alone
	// caused any new downstream frame to appear. Setup events are drained
	// (and discarded) before the target event is pushed, so only the target's
	// own marginal contribution is observed.
	const targetEventCommittedOutput = async (
		setupEvents: string[][],
		targetEvent: string[],
	): Promise<boolean> => {
		const provider = new CodexProvider();
		const upstream = makePushableUpstream();
		const transformed = await provider.processResponse(upstream.response, null);
		const reader = transformed.body?.getReader();
		if (!reader) throw new Error("transformed response has no body reader");
		const frameReader = makeFrameReader(reader);
		try {
			for (const setupEvent of setupEvents) {
				upstream.push(setupEvent);
			}
			if (setupEvents.length > 0) {
				await frameReader.drain();
			}
			upstream.push(targetEvent);
			const framesAfterTarget = await frameReader.drain();
			return framesAfterTarget.length > 0;
		} finally {
			await reader.cancel().catch(() => undefined);
		}
	};

	it("response.created commits (eagerly emits message_start, not just at stream end)", async () => {
		const committed = await targetEventCommittedOutput(
			[],
			eventLine("response.created", {
				response: { id: "resp_1", model: "gpt-5.4" },
			}),
		);
		expect(committed).toBe(
			codexEventCommitsOutput("response.created", {
				response: { id: "resp_1", model: "gpt-5.4" },
			}),
		);
		expect(committed).toBeTrue();
	});

	it("response.output_item.added commits for function_call items", async () => {
		const data = {
			item: { type: "function_call", call_id: "call_1", name: "Bash" },
		};
		const committed = await targetEventCommittedOutput(
			[eventLine("response.created", { response: { id: "resp_1" } })],
			eventLine("response.output_item.added", data),
		);
		expect(committed).toBe(
			codexEventCommitsOutput("response.output_item.added", data),
		);
		expect(committed).toBeTrue();
	});

	it("response.output_item.added does not commit for message items", async () => {
		const data = { item: { type: "message" } };
		const committed = await targetEventCommittedOutput(
			[eventLine("response.created", { response: { id: "resp_1" } })],
			eventLine("response.output_item.added", data),
		);
		expect(committed).toBe(
			codexEventCommitsOutput("response.output_item.added", data),
		);
		expect(committed).toBeFalse();
	});

	it("response.content_part.added commits for output_text parts", async () => {
		const data = { part: { type: "output_text" } };
		const committed = await targetEventCommittedOutput(
			[
				eventLine("response.created", { response: { id: "resp_1" } }),
				eventLine("response.output_item.added", { item: { type: "message" } }),
			],
			eventLine("response.content_part.added", data),
		);
		expect(committed).toBe(
			codexEventCommitsOutput("response.content_part.added", data),
		);
		expect(committed).toBeTrue();
	});

	it("response.content_part.added does not commit for non-text parts", async () => {
		const data = { part: { type: "refusal" } };
		const committed = await targetEventCommittedOutput(
			[
				eventLine("response.created", { response: { id: "resp_1" } }),
				eventLine("response.output_item.added", { item: { type: "message" } }),
			],
			eventLine("response.content_part.added", data),
		);
		expect(committed).toBe(
			codexEventCommitsOutput("response.content_part.added", data),
		);
		expect(committed).toBeFalse();
	});

	it("response.output_text.delta commits when delta is non-empty", async () => {
		const data = { delta: "Hello" };
		const committed = await targetEventCommittedOutput(
			[
				eventLine("response.created", { response: { id: "resp_1" } }),
				eventLine("response.output_item.added", { item: { type: "message" } }),
				eventLine("response.content_part.added", {
					part: { type: "output_text" },
				}),
			],
			eventLine("response.output_text.delta", data),
		);
		expect(committed).toBe(
			codexEventCommitsOutput("response.output_text.delta", data),
		);
		expect(committed).toBeTrue();
	});

	it("response.output_text.delta does not commit when delta is empty", async () => {
		const data = { delta: "" };
		const committed = await targetEventCommittedOutput(
			[
				eventLine("response.created", { response: { id: "resp_1" } }),
				eventLine("response.output_item.added", { item: { type: "message" } }),
				eventLine("response.content_part.added", {
					part: { type: "output_text" },
				}),
			],
			eventLine("response.output_text.delta", data),
		);
		expect(committed).toBe(
			codexEventCommitsOutput("response.output_text.delta", data),
		);
		expect(committed).toBeFalse();
	});

	it("response.function_call_arguments.delta never commits", async () => {
		const data = { delta: '{"command":', output_index: 0 };
		const committed = await targetEventCommittedOutput(
			[
				eventLine("response.created", { response: { id: "resp_1" } }),
				eventLine("response.output_item.added", {
					item: { type: "function_call", call_id: "call_1", name: "Bash" },
					output_index: 0,
				}),
			],
			eventLine("response.function_call_arguments.delta", data),
		);
		expect(committed).toBe(
			codexEventCommitsOutput("response.function_call_arguments.delta", data),
		);
		expect(committed).toBeFalse();
	});

	it("unknown event names never commit", async () => {
		const data = { anything: true };
		const committed = await targetEventCommittedOutput(
			[eventLine("response.created", { response: { id: "resp_1" } })],
			eventLine("response.some_future_event", data),
		);
		expect(committed).toBe(
			codexEventCommitsOutput("response.some_future_event", data),
		);
		expect(committed).toBeFalse();
	});

	// The remaining switch cases (output_item.done, error/response.failed,
	// response.completed/response.incomplete) gate their writes on stream
	// STATE (hasSentContentBlockStart, hasSentTerminalEvents, upstreamError),
	// not on the event's own data, so they cannot be answered by a pure
	// (eventName, data) predicate the way the four ensureMessageStart() call
	// sites can. They are intentionally outside codexEventCommitsOutput's
	// scope (it only covers "the same decision points [the transform]
	// currently uses inline") and keep their existing independent gating,
	// verified separately by the pre-existing CodexProvider.processResponse
	// suite above. Assert the documented default here so any future case
	// added to the predicate without a matching corpus fixture is caught.
	it("state-gated switch cases fall through to the documented false default", () => {
		expect(
			codexEventCommitsOutput("response.output_item.done", {
				item: { type: "function_call" },
			}),
		).toBeFalse();
		expect(
			codexEventCommitsOutput("error", { error: { message: "boom" } }),
		).toBeFalse();
		expect(
			codexEventCommitsOutput("response.failed", {
				response: { error: { message: "boom" } },
			}),
		).toBeFalse();
		expect(
			codexEventCommitsOutput("response.completed", {
				response: { status: "completed" },
			}),
		).toBeFalse();
		expect(
			codexEventCommitsOutput("response.incomplete", {
				response: { status: "incomplete" },
			}),
		).toBeFalse();
	});
});

describe("CodexProvider SSE frame bounds", () => {
	const normalizeMessageId = (text: string) =>
		text.replace(/msg_[0-9a-f]{24}/g, "msg_TEST");

	// Counts how many times a given SSE event name appears in a translated
	// body, so cap-trip tests can assert exactly one terminal failure instead
	// of only "at least one".
	const countEventOccurrences = (body: string, eventName: string): number =>
		(body.match(new RegExp(`event: ${eventName}\\n`, "g")) ?? []).length;

	const crlfSseBody = (events: Array<[string, unknown]>) =>
		`${events
			.map(
				([name, data]) =>
					`event: ${name}\r\ndata: ${typeof data === "string" ? data : JSON.stringify(data)}\r\n`,
			)
			.join("\r\n")}\r\n`;

	it("produces identical output for CRLF-terminated frames as for LF-terminated frames", async () => {
		const events: Array<[string, unknown]> = [
			["response.created", { response: { id: "resp_crlf", model: "gpt-5.4" } }],
			[
				"response.output_item.added",
				{ item: { type: "message" }, output_index: 0 },
			],
			["response.content_part.added", { part: { type: "output_text" } }],
			["response.output_text.delta", { delta: "hello" }],
			[
				"response.completed",
				{
					response: {
						model: "gpt-5.4",
						usage: { input_tokens: 2, output_tokens: 1 },
					},
				},
			],
		];

		const lfBody = sseBody(
			events.flatMap(([name, data]) => eventLine(name, data)),
		);
		const lfResponse = new Response(lfBody, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});
		const lfText = normalizeMessageId(
			await (
				await new CodexProvider().processResponse(lfResponse, null)
			).text(),
		);

		const crlfResponse = new Response(crlfSseBody(events), {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});
		const crlfText = normalizeMessageId(
			await (
				await new CodexProvider().processResponse(crlfResponse, null)
			).text(),
		);

		expect(crlfText).toBe(lfText);
	});

	it("closes the open content block before an error when a single frame exceeds the per-frame cap", async () => {
		const provider = new CodexProvider({ streamDrainDeadlineMs: 100 });
		const encoder = new TextEncoder();
		const upstreamBody = new ReadableStream<Uint8Array>({
			start(controller) {
				// First chunk: opens a text content block, fully processed on its own.
				controller.enqueue(
					encoder.encode(
						sseBody([
							...eventLine("response.created", {
								response: { id: "resp_frame_cap", model: "gpt-5.4" },
							}),
							...eventLine("response.output_item.added", {
								item: { type: "message" },
								output_index: 0,
							}),
							...eventLine("response.content_part.added", {
								part: { type: "output_text" },
							}),
							...eventLine("response.output_text.delta", { delta: "partial" }),
						]),
					),
				);
				// Second chunk: a single complete frame whose payload alone exceeds
				// the per-frame cap. Sized against the new 4MiB transport frame
				// cap (SSE_TRANSPORT_FRAME_MAX_BYTES), not the old 64KiB shared
				// cap: a frame this size is now legal traffic well below the
				// ceiling everywhere except right here where it is the ceiling
				// itself that is being tripped.
				const oversizedPayload = "x".repeat(
					BUFFER_SIZES.SSE_TRANSPORT_FRAME_MAX_BYTES + 1024,
				);
				controller.enqueue(
					encoder.encode(
						sseBody(
							eventLine("response.output_text.delta", {
								delta: oversizedPayload,
							}),
						),
					),
				);
				// Deliberately left open: a real upstream connection just idles
				// after the cap trip. Bounded drain cleanup must abort the exact
				// transport rather than relying on EOF that never arrives.
			},
		});

		const response = new Response(upstreamBody, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});
		const drainAbort = new AbortController();
		registerResponseDrainTransport(response, drainAbort);

		const transformed = await provider.processResponse(response, null);
		const body = await transformed.text();

		expect(body).toContain("event: error");
		expect(body).toContain('"type":"api_error"');
		expect(body).toContain('"code":"sse_limit_exceeded"');
		expect(countEventOccurrences(body, "error")).toBe(1);
		expect(body).not.toContain("event: message_delta");
		const startPos = body.indexOf("event: message_start");
		const stopPos = body.indexOf("event: content_block_stop");
		const errorPos = body.indexOf("event: error");
		expect(startPos).toBeGreaterThanOrEqual(0);
		expect(stopPos).toBeGreaterThan(startPos);
		expect(errorPos).toBeGreaterThan(stopPos);
		await waitForAbort(drainAbort.signal, 1000);
	});

	// AE1: this is the exact real-world scenario that motivated raising the
	// SSE transport frame cap from 64KiB to 4MiB (see
	// packages/core/src/constants.ts, SSE_TRANSPORT_FRAME_MAX_BYTES). Under
	// the pre-U2 shared 64KiB cap this frame alone would have tripped the
	// per-frame limit and the stream would never have reached
	// response.completed; it must now translate successfully end to end,
	// with no limit error and no early upstream cancellation.
	it("accepts a 110,079-byte response.created frame (the largest complete frame observed in the field) and completes normally", async () => {
		const provider = new CodexProvider();
		const encoder = new TextEncoder();
		const targetFrameBytes = 110_079;
		const buildCreatedFrame = (padding: string) =>
			`event: response.created\ndata: ${JSON.stringify({
				response: {
					id: "resp_incident",
					model: "gpt-5.4",
					instructions: padding,
				},
			})}`;
		const baseBytes = encoder.encode(buildCreatedFrame("")).length;
		const padLength = targetFrameBytes - baseBytes;
		expect(padLength).toBeGreaterThan(0);
		const createdFrame = buildCreatedFrame("x".repeat(padLength));
		expect(encoder.encode(createdFrame).length).toBe(targetFrameBytes);

		const upstreamBody = sseBody([
			...createdFrame.split("\n"),
			"",
			...eventLine("response.completed", {
				response: {
					model: "gpt-5.4",
					usage: { input_tokens: 2, output_tokens: 1 },
				},
			}),
		]);

		const response = new Response(upstreamBody, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});

		const transformed = await provider.processResponse(response, null);
		const body = await transformed.text();

		expect(body).not.toContain("event: error");
		expect(body).not.toContain("sse_limit_exceeded");
		expect(body).toContain("event: message_start");
		expect(body).toContain("event: message_stop");
	});

	it("closes the open content block before an error when an unterminated tail exceeds the buffer cap", async () => {
		const provider = new CodexProvider({ streamDrainDeadlineMs: 100 });
		const encoder = new TextEncoder();
		const upstreamBody = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(
					encoder.encode(
						sseBody([
							...eventLine("response.created", {
								response: { id: "resp_buffer_cap", model: "gpt-5.4" },
							}),
							...eventLine("response.output_item.added", {
								item: { type: "message" },
								output_index: 0,
							}),
							...eventLine("response.content_part.added", {
								part: { type: "output_text" },
							}),
							...eventLine("response.output_text.delta", { delta: "partial" }),
						]),
					),
				);
				// Never terminated: no blank-line delimiter arrives, so the tail
				// keeps growing past the unterminated-buffer cap.
				const runaway = `event: response.output_text.delta\ndata: {"delta":"${"y".repeat(
					BUFFER_SIZES.SSE_TRANSPORT_TAIL_MAX_BYTES + 1024,
				)}`;
				controller.enqueue(encoder.encode(runaway));
				// Deliberately left open: bounded drain cleanup must abort the
				// exact transport rather than relying on EOF that never arrives.
			},
		});

		const response = new Response(upstreamBody, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});
		const drainAbort = new AbortController();
		registerResponseDrainTransport(response, drainAbort);

		const transformed = await provider.processResponse(response, null);
		const body = await transformed.text();

		expect(body).toContain("event: error");
		expect(body).toContain('"type":"api_error"');
		expect(body).toContain('"code":"sse_limit_exceeded"');
		expect(countEventOccurrences(body, "error")).toBe(1);
		expect(body).not.toContain("event: message_delta");
		const startPos = body.indexOf("event: message_start");
		const stopPos = body.indexOf("event: content_block_stop");
		const errorPos = body.indexOf("event: error");
		expect(startPos).toBeGreaterThanOrEqual(0);
		expect(stopPos).toBeGreaterThan(startPos);
		expect(errorPos).toBeGreaterThan(stopPos);
		await waitForAbort(drainAbort.signal, 1000);
	});

	it("trips the aggregate tool-args cap when five parallel calls each stay under the per-call cap but exceed it together", async () => {
		const provider = new CodexProvider({ streamDrainDeadlineMs: 100 });
		const perCallArgBytes = 15_000;
		expect(perCallArgBytes).toBeLessThan(
			BUFFER_SIZES.TOOL_ARGUMENTS_PER_CALL_MAX_BYTES,
		);
		expect(perCallArgBytes * 5).toBeGreaterThan(
			BUFFER_SIZES.TOOL_ARGUMENTS_TOTAL_MAX_BYTES,
		);

		const lines: string[] = [
			...eventLine("response.created", {
				response: { id: "resp_aggregate_cap", model: "gpt-5.4" },
			}),
		];
		for (let i = 0; i < 5; i++) {
			lines.push(
				...eventLine("response.output_item.added", {
					item: {
						type: "function_call",
						call_id: `call_${i}`,
						name: `tool_${i}`,
					},
					output_index: i,
				}),
			);
		}
		for (let i = 0; i < 5; i++) {
			lines.push(
				...eventLine("response.function_call_arguments.delta", {
					delta: "a".repeat(perCallArgBytes),
					output_index: i,
				}),
			);
		}

		const encoder = new TextEncoder();
		const upstreamBody = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encoder.encode(sseBody(lines)));
				// Deliberately left open: bounded drain cleanup must abort the
				// exact transport rather than relying on EOF that never arrives.
			},
		});

		const response = new Response(upstreamBody, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});
		const drainAbort = new AbortController();
		registerResponseDrainTransport(response, drainAbort);

		const transformed = await provider.processResponse(response, null);
		const body = await transformed.text();

		expect(body).toContain("event: error");
		expect(body).toContain('"type":"api_error"');
		expect(body).toContain('"code":"sse_limit_exceeded"');
		expect(body).toContain("Aggregate tool call arguments totaled");
		expect(countEventOccurrences(body, "error")).toBe(1);
		expect(body).not.toContain("event: message_delta");
		await waitForAbort(drainAbort.signal, 1000);
	});

	// AE2: a single tool call's own arguments alone exceed the per-call cap,
	// even though the frame ceiling is 4MiB and this call's individual delta
	// frames are nowhere near it.
	it("trips the per-call tool-args cap when a single call's own arguments alone exceed it", async () => {
		const provider = new CodexProvider({ streamDrainDeadlineMs: 100 });

		// Each individual delta frame stays well under the per-frame SSE cap
		// (now 4MiB); only their accumulated total for this one call exceeds
		// the per-call argument byte cap (still 64KiB, but sourced from the
		// dedicated TOOL_ARGUMENTS_PER_CALL_MAX_BYTES constant). This is
		// distinct from the aggregate-cap test above, which requires several
		// concurrently open calls that each individually stay under the
		// per-call cap.
		const chunkSize = 4096;
		const chunkCount =
			Math.ceil(BUFFER_SIZES.TOOL_ARGUMENTS_PER_CALL_MAX_BYTES / chunkSize) + 2;

		const lines: string[] = [
			...eventLine("response.created", {
				response: { id: "resp_single_call_cap", model: "gpt-5.4" },
			}),
			...eventLine("response.output_item.added", {
				item: {
					type: "function_call",
					call_id: "call_0",
					name: "tool_0",
				},
				output_index: 0,
			}),
		];
		for (let i = 0; i < chunkCount; i++) {
			lines.push(
				...eventLine("response.function_call_arguments.delta", {
					delta: "a".repeat(chunkSize),
					output_index: 0,
				}),
			);
		}

		const encoder = new TextEncoder();
		const upstreamBody = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encoder.encode(sseBody(lines)));
				// Deliberately left open: bounded drain cleanup must abort the
				// exact transport rather than relying on EOF that never arrives.
			},
		});

		const response = new Response(upstreamBody, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});
		const drainAbort = new AbortController();
		registerResponseDrainTransport(response, drainAbort);

		const transformed = await provider.processResponse(response, null);
		const body = await transformed.text();

		expect(body).toContain("event: error");
		expect(body).toContain('"type":"api_error"');
		expect(body).toContain('"code":"sse_limit_exceeded"');
		expect(body).toContain("Tool call arguments for output_index 0 totaled");
		expect(body).not.toContain("Aggregate tool call arguments");
		expect(countEventOccurrences(body, "error")).toBe(1);
		await waitForAbort(drainAbort.signal, 1000);
	});

	it("emits message_start before an error that arrives as the literal first SSE event", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody(
			eventLine("response.failed", {
				response: {
					status: "failed",
					error: {
						type: "invalid_request_error",
						message: "immediate failure",
					},
				},
			}),
		);

		const response = new Response(upstreamBody, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});

		const transformed = await provider.processResponse(response, null);
		const body = await transformed.text();

		const messageStartPos = body.indexOf("event: message_start");
		const errorPos = body.indexOf("event: error");
		expect(messageStartPos).toBeGreaterThanOrEqual(0);
		expect(errorPos).toBeGreaterThan(messageStartPos);
	});
});

it("leaves Claude Code's billing line out of the instructions", async () => {
	const transformed = await new CodexProvider().transformRequestBody(
		new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-opus-5-6",
				max_tokens: 10,
				system: [
					{
						type: "text",
						text: "x-anthropic-billing-header: cc_version=2.1.358.32e; cc_entrypoint=cli;",
					},
					// A client that leaves the text out must not break the request.
					{ type: "text" },
					{ type: "text", text: "You are a helper." },
				],
				messages: [{ role: "user", content: "hi" }],
			}),
		}),
	);
	expect((await transformed.json()).instructions).toBe("You are a helper.");
});

describe("CodexProvider upstream error code classification", () => {
	const errorForCode = async (code: string, type?: string) => {
		const provider = new CodexProvider();
		const error = { code, message: `Codex reported ${code}` };
		const upstreamBody = sseBody([
			...eventLine("error", {
				type: "error",
				...(type ? { error: { ...error, type } } : error),
			}),
		]);

		const response = new Response(upstreamBody, {
			status: 200,
			headers: {
				"content-type": "text/event-stream",
				"x-hov-router-request-stream": "false",
			},
		});

		const transformed = await provider.processResponse(response, null);
		const body = (await transformed.json()) as {
			error: { type: string; code?: string };
		};
		return { status: transformed.status, body };
	};

	it("maps insufficient_quota to rate_limit_error", async () => {
		const { status, body } = await errorForCode("insufficient_quota");
		expect(body.error.type).toBe("rate_limit_error");
		expect(status).toBe(429);
	});

	it("maps usage_limit_reached to rate_limit_error", async () => {
		const { status, body } = await errorForCode("usage_limit_reached");
		expect(body.error.type).toBe("rate_limit_error");
		expect(status).toBe(429);
	});

	it("reads usage_limit_reached from error.type on a streaming response.failed", async () => {
		const provider = new CodexProvider();
		const response = new Response(
			sseBody(
				eventLine("response.failed", {
					response: {
						status: "failed",
						error: {
							type: "usage_limit_reached",
							message: "The usage limit has been reached",
						},
					},
				}),
			),
			{ status: 200, headers: { "content-type": "text/event-stream" } },
		);

		const body = await (await provider.processResponse(response, null)).text();

		expect(body).toContain("event: error");
		expect(body).toContain('"type":"rate_limit_error"');
	});

	const usageLimit = (
		error: Record<string, unknown>,
		stream: boolean,
		headers: Record<string, string> = {},
	) =>
		new CodexProvider().processResponse(
			new Response(
				sseBody(
					eventLine("response.failed", {
						response: {
							status: "failed",
							error: {
								type: "usage_limit_reached",
								message: "The usage limit has been reached",
								...error,
							},
						},
					}),
				),
				{
					status: 200,
					headers: {
						"content-type": "text/event-stream",
						"x-hov-router-request-stream": String(stream),
						...headers,
					},
				},
			),
			null,
		);

	it("carries a usage limit's reset time in the streamed error frame", async () => {
		const resetsAt = Math.floor(Date.now() / 1000) + 3600;

		const absolute = await (
			await usageLimit({ resets_at: resetsAt }, true)
		).text();
		const relative = await (
			await usageLimit({ resets_in_seconds: 3600 }, true)
		).text();

		expect(absolute).toContain(`"resets_at":${resetsAt},"type"`);
		const stated = Number(relative.match(/"resets_at":(\d+)/)?.[1]);
		expect(stated).toBeGreaterThanOrEqual(resetsAt);
		expect(stated).toBeLessThan(resetsAt + 60);
	});

	it("gives a collected usage-limit 429 the reset a transport 429 would have", async () => {
		const resetsAt = Math.floor(Date.now() / 1000) + 3600;

		const response = await usageLimit({ resets_at: resetsAt }, false);

		expect(new CodexProvider().parseRateLimit(response)).toMatchObject({
			isRateLimited: true,
			resetTime: resetsAt * 1000,
		});
	});

	it("adds no reset header while both account windows have room", async () => {
		const response = await usageLimit(
			{ resets_at: Math.floor(Date.now() / 1000) + 3600 },
			false,
			{
				"x-codex-primary-used-percent": "12",
				"x-codex-primary-window-minutes": "300",
				"x-codex-secondary-used-percent": "20",
				"x-codex-secondary-window-minutes": "10080",
			},
		);

		expect(response.status).toBe(429);
		expect(response.headers.get("x-ratelimit-reset")).toBeNull();
	});

	it("carries no reset for another rate-limit error", async () => {
		const resets_at = Math.floor(Date.now() / 1000) + 3600;

		for (const error of [
			{ type: undefined, code: "rate_limit_exceeded" },
			{ type: "rate_limit_error" },
		]) {
			const body = await (
				await usageLimit({ ...error, resets_at }, true)
			).text();
			expect(body).toContain('"type":"rate_limit_error"');
			expect(body).not.toContain('"resets_at"');
		}
	});

	it("ignores an implausible usage-limit reset", async () => {
		const nineDaysOut = Math.floor(Date.now() / 1000) + 9 * 24 * 60 * 60;

		for (const resets_at of [1, nineDaysOut, nineDaysOut * 1000]) {
			const body = await (await usageLimit({ resets_at }, true)).text();
			expect(body).not.toContain('"resets_at"');
		}
	});

	it("maps server_is_overloaded to overloaded_error", async () => {
		const { status, body } = await errorForCode("server_is_overloaded");
		expect(body.error.type).toBe("overloaded_error");
		expect(status).toBe(529);
	});

	it("maps slow_down to overloaded_error", async () => {
		const { status, body } = await errorForCode("slow_down");
		expect(body.error.type).toBe("overloaded_error");
		expect(status).toBe(529);
	});

	it("maps cyber_policy to invalid_request_error", async () => {
		const { status, body } = await errorForCode("cyber_policy");
		expect(body.error.type).toBe("invalid_request_error");
		expect(status).toBe(400);
	});

	it.each([
		"invalid_prompt",
		"bio_policy",
		"misalignment_policy_violation",
	])("maps %s to invalid_request_error, so clients do not retry it", async (code) => {
		const { status, body } = await errorForCode(code);
		expect(body.error.type).toBe("invalid_request_error");
		expect(status).toBe(400);
	});

	it.each([
		"tool_rate_limit_exceeded",
		"turn_rate_limit_exceeded",
	])("does not report %s as a limit on the account", async (code) => {
		const { status, body } = await errorForCode(code, "rate_limit_error");
		expect(body.error.type).toBe("api_error");
		expect(status).toBe(502);
	});

	it("maps usage_not_included to permission_error", async () => {
		const { status, body } = await errorForCode("usage_not_included");
		expect(body.error.type).toBe("permission_error");
		expect(status).toBe(403);
	});

	it("maps server_error to api_error", async () => {
		const { status, body } = await errorForCode("server_error");
		expect(body.error.type).toBe("api_error");
		expect(status).toBe(502);
	});

	it.each([
		{ transportStatus: 401, code: "login_required", expectedType: "api_error" },
		{
			transportStatus: 403,
			code: "usage_not_included",
			expectedType: "permission_error",
		},
		{
			transportStatus: 429,
			code: "permission_denied",
			expectedType: "api_error",
		},
		{
			transportStatus: 529,
			code: "permission_denied",
			expectedType: "api_error",
		},
	] as const)("preserves a definitive transport status ($transportStatus) over a less-specific SSE body mapping", async ({
		transportStatus,
		code,
		expectedType,
	}) => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("error", {
				type: "error",
				code,
				message: `Codex reported ${code}`,
			}),
		]);
		const response = new Response(upstreamBody, {
			status: transportStatus,
			statusText: `Upstream ${transportStatus}`,
			headers: {
				"content-type": "text/event-stream",
				"x-hov-router-request-stream": "false",
			},
		});

		const transformed = await provider.processResponse(response, null);
		const body = (await transformed.json()) as {
			error: { type: string; code?: string };
		};

		expect(transformed.status).toBe(transportStatus);
		expect(transformed.statusText).toBe(`Upstream ${transportStatus}`);
		expect(body.error.type).toBe(expectedType);
		expect(body.error.code).toBe(code);
	});

	it("keeps body-derived status for HTTP 200 even when the body is a permission error", async () => {
		const provider = new CodexProvider();
		const response = new Response(
			sseBody([
				...eventLine("error", {
					type: "error",
					code: "usage_not_included",
					message: "Codex plan does not include usage",
				}),
			]),
			{
				status: 200,
				headers: {
					"content-type": "text/event-stream",
					"x-hov-router-request-stream": "false",
				},
			},
		);

		const transformed = await provider.processResponse(response, null);
		expect(transformed.status).toBe(403);
	});
});

describe("CodexProvider.transformRequestBody", () => {
	it("keeps an explicit account mapping ahead of a native Responses model", async () => {
		const provider = new CodexProvider();
		const account = {
			model_mappings: JSON.stringify({ sonnet: "gpt-5.3-codex" }),
		} as Parameters<typeof provider.transformRequestBody>[1];
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-3-7-sonnet",
				max_tokens: 10,
				messages: [{ role: "user", content: "hello" }],
				__hov_router_codex_passthrough: { model: "gpt-5.4-mini" },
			}),
		});

		const transformed = await provider.transformRequestBody(request, account);
		const body = (await transformed.json()) as Record<string, unknown>;

		expect(body.model).toBe("gpt-5.3-codex");
		expect(body).not.toHaveProperty("__hov_router_codex_passthrough");
	});

	it("uses a native Responses model ahead of an advisory family default", async () => {
		setDerivedProviderModelDefaults("codex", "native-model-account", {
			fable: "gpt-5.6-sol",
			opus: "gpt-5.6-sol",
			sonnet: "gpt-5.6-terra",
			haiku: "gpt-5.6-luna",
		});
		const provider = new CodexProvider();
		const account = {
			id: "native-model-account",
		} as Parameters<typeof provider.transformRequestBody>[1];
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-3-7-sonnet",
				max_tokens: 10,
				messages: [{ role: "user", content: "hello" }],
				__hov_router_codex_passthrough: { model: "gpt-5.4-mini" },
			}),
		});

		const transformed = await provider.transformRequestBody(request, account);
		const body = (await transformed.json()) as Record<string, unknown>;

		expect(body.model).toBe("gpt-5.4-mini");
	});

	it("returns a synthetic Anthropic count_tokens response", async () => {
		const provider = new CodexProvider();
		const url = provider.buildUrl("/v1/messages/count_tokens", "");
		const request = new Request(url, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-3-7-sonnet",
				messages: [{ role: "user", content: "hello world" }],
			}),
		});

		const transformed = await provider.transformRequestBody(request, undefined);
		const body = await transformed.json();

		expect(transformed.headers.get("content-type")).toContain(
			"application/json",
		);
		expect(transformed.headers.get("x-hov-router-synthetic-response")).toBe(
			"true",
		);
		expect(transformed.headers.get("x-hov-router-synthetic-status")).toBe(
			"200",
		);
		expect(body.input_tokens).toBeNumber();
		expect(body.input_tokens).toBeGreaterThan(0);
		expect(body).not.toHaveProperty("input");
		expect(body).not.toHaveProperty("stream");
		expect(body).not.toHaveProperty("store");
	});

	it("returns a typed 501 for count_tokens when the synthetic estimate is opted out", async () => {
		const previous = process.env[CODEX_SYNTHETIC_COUNT_TOKENS_ENV];
		process.env[CODEX_SYNTHETIC_COUNT_TOKENS_ENV] = "0";
		try {
			const provider = new CodexProvider();
			const url = provider.buildUrl("/v1/messages/count_tokens", "");
			const request = new Request(url, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					model: "claude-3-7-sonnet",
					messages: [{ role: "user", content: "hello world" }],
				}),
			});

			const transformed = await provider.transformRequestBody(
				request,
				undefined,
			);
			const body = await transformed.json();

			expect(transformed.headers.get("x-hov-router-synthetic-response")).toBe(
				"true",
			);
			expect(transformed.headers.get("x-hov-router-synthetic-status")).toBe(
				"501",
			);
			expect(body).toEqual({
				type: "error",
				error: {
					type: "not_implemented_error",
					message:
						"Codex does not support count_tokens; synthetic estimates are disabled (HOV_ROUTER_CODEX_SYNTHETIC_COUNT_TOKENS=0).",
				},
			});
		} finally {
			if (previous === undefined) {
				delete process.env[CODEX_SYNTHETIC_COUNT_TOKENS_ENV];
			} else {
				process.env[CODEX_SYNTHETIC_COUNT_TOKENS_ENV] = previous;
			}
		}
	});

	it("keeps the default character-based count_tokens estimate when the opt-out is unset", async () => {
		const previous = process.env[CODEX_SYNTHETIC_COUNT_TOKENS_ENV];
		delete process.env[CODEX_SYNTHETIC_COUNT_TOKENS_ENV];
		try {
			const provider = new CodexProvider();
			const url = provider.buildUrl("/v1/messages/count_tokens", "");
			const request = new Request(url, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					model: "claude-3-7-sonnet",
					messages: [{ role: "user", content: "hello world" }],
				}),
			});

			const transformed = await provider.transformRequestBody(
				request,
				undefined,
			);
			const body = await transformed.json();

			expect(transformed.headers.get("x-hov-router-synthetic-status")).toBe(
				"200",
			);
			expect(body.input_tokens).toBeNumber();
			expect(body.input_tokens).toBeGreaterThan(0);
		} finally {
			if (previous === undefined) {
				delete process.env[CODEX_SYNTHETIC_COUNT_TOKENS_ENV];
			} else {
				process.env[CODEX_SYNTHETIC_COUNT_TOKENS_ENV] = previous;
			}
		}
	});

	it("estimates count_tokens from prompt material instead of the full JSON envelope", async () => {
		const provider = new CodexProvider();
		const url = provider.buildUrl("/v1/messages/count_tokens", "");
		const request = new Request(url, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-3-7-sonnet",
				messages: [{ role: "user", content: "hello" }],
			}),
		});

		const transformed = await provider.transformRequestBody(request, undefined);
		const body = await transformed.json();

		expect(body.input_tokens).toBeGreaterThan(0);
		expect(body.input_tokens).toBeLessThan(10);
	});

	it("returns a synthetic error for malformed count_tokens requests", async () => {
		const provider = new CodexProvider();
		const url = provider.buildUrl("/v1/messages/count_tokens", "");
		const request = new Request(url, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: "{not-json",
		});

		const transformed = await provider.transformRequestBody(request, undefined);
		const body = await transformed.json();

		expect(transformed.headers.get("x-hov-router-synthetic-response")).toBe(
			"true",
		);
		expect(transformed.headers.get("x-hov-router-synthetic-status")).toBe(
			"400",
		);
		expect(body).toEqual({
			type: "error",
			error: {
				type: "invalid_request_error",
				message: "Codex count_tokens requires a valid JSON request body.",
			},
		});
	});

	it("returns a synthetic error for non-JSON count_tokens requests", async () => {
		const provider = new CodexProvider();
		const url = provider.buildUrl("/v1/messages/count_tokens", "");
		const request = new Request(url, {
			method: "POST",
			headers: { "content-type": "text/plain" },
			body: "hello",
		});

		const transformed = await provider.transformRequestBody(request, undefined);
		const body = await transformed.json();

		expect(transformed.headers.get("x-hov-router-synthetic-response")).toBe(
			"true",
		);
		expect(transformed.headers.get("x-hov-router-synthetic-status")).toBe(
			"400",
		);
		expect(body.error.message).toBe(
			"Codex count_tokens requires an application/json request body.",
		);
	});

	it("maps sonnet-family models to the default Codex model", async () => {
		const provider = new CodexProvider();
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-3-7-sonnet",
				max_tokens: 10,
				messages: [{ role: "user", content: "hello" }],
			}),
		});

		const transformed = await provider.transformRequestBody(request, undefined);
		const body = await transformed.json();

		expect(body.model).toBe(resolveCodexRequestModel("claude-3-7-sonnet"));
	});

	// Regression: mapModel translates by substring and had no branch for
	// `fable`, so the family was not resolvable at all. It is resolvable now —
	// what it resolves TO comes from the account, not from a constant.
	it("resolves a fable-family model from the account listing", async () => {
		const provider = new CodexProvider();
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-fable-5",
				max_tokens: 10,
				messages: [{ role: "user", content: "hello" }],
			}),
		});

		// What the account's own listing implied, recorded when it was read.
		setDerivedProviderModelDefaults("codex", "acc-1", {
			fable: "gpt-5.6-sol",
			opus: "gpt-5.6-sol",
			sonnet: "gpt-5.6-terra",
			haiku: "gpt-5.6-luna",
		});
		const account = {
			id: "acc-1",
			provider: "codex",
		} as Parameters<typeof provider.transformRequestBody>[1];

		const transformed = await provider.transformRequestBody(request, account);
		const body = await transformed.json();

		expect(body.model).toBe("gpt-5.6-sol");
	});

	it("uses account sonnet mapping for sonnet-family models", async () => {
		const provider = new CodexProvider();
		const account = {
			model_mappings: JSON.stringify({ sonnet: "gpt-5.3-codex" }),
		} as Parameters<typeof provider.transformRequestBody>[1];
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-3-7-sonnet",
				max_tokens: 10,
				messages: [{ role: "user", content: "hello" }],
			}),
		});

		const transformed = await provider.transformRequestBody(request, account);
		const body = await transformed.json();

		expect(body.model).toBe("gpt-5.3-codex");
	});

	it("uses first model when account mapping value is an ordered array", async () => {
		const provider = new CodexProvider();
		const account = {
			model_mappings: JSON.stringify({
				sonnet: ["gpt-5.3-codex", "gpt-5.4"],
			}),
		} as Parameters<typeof provider.transformRequestBody>[1];
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-3-7-sonnet",
				max_tokens: 10,
				messages: [{ role: "user", content: "hello" }],
			}),
		});

		const transformed = await provider.transformRequestBody(request, account);
		const body = await transformed.json();

		expect(body.model).toBe("gpt-5.3-codex");
	});

	// Before, this asserted the compiled fallback. Now the fallback IS the
	// account's listing, so the test says which model that listing implied.
	it("fills families missing from the account mappings from its listing", async () => {
		setDerivedProviderModelDefaults("codex", "acc-1", {
			fable: "gpt-5.6-sol",
			opus: "gpt-5.6-sol",
			sonnet: "gpt-5.6-terra",
			haiku: "gpt-5.6-luna",
		});
		const provider = new CodexProvider();
		const account = {
			// The derived map is keyed by account: two accounts of the same
			// provider can be on different plans, so there is nothing to look up
			// without an id.
			id: "acc-1",
			model_mappings: JSON.stringify({ sonnet: "gpt-5.3-codex" }),
		} as Parameters<typeof provider.transformRequestBody>[1];
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-3-haiku",
				max_tokens: 10,
				messages: [{ role: "user", content: "hello" }],
			}),
		});

		const transformed = await provider.transformRequestBody(request, account);
		const body = await transformed.json();

		// The account maps some families explicitly; the ones it does not are
		// filled from its own listing, never from a constant.
		expect(body.model).toBe("gpt-5.6-luna");
	});

	it("passes through unknown model names unchanged", async () => {
		const provider = new CodexProvider();
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "gpt-5.4-mini",
				max_tokens: 10,
				messages: [{ role: "user", content: "hello" }],
			}),
		});

		const transformed = await provider.transformRequestBody(request, undefined);
		const body = await transformed.json();

		expect(body.model).toBe("gpt-5.4-mini");
	});

	it("forces StructuredOutput tool_choice when the Claude Code schema tool is present", async () => {
		const provider = new CodexProvider();
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-haiku-4-5-20251001",
				max_tokens: 10,
				messages: [{ role: "user", content: "return structured output" }],
				tools: [
					{
						name: "StructuredOutput",
						description: "Return the validated payload.",
						input_schema: {
							type: "object",
							additionalProperties: false,
							properties: { ok: { type: "boolean" } },
							required: ["ok"],
						},
					},
				],
			}),
		});

		const transformed = await provider.transformRequestBody(request, undefined);
		const body = await transformed.json();

		expect(body.tools.map((t: { name: string }) => t.name)).toContain(
			"StructuredOutput",
		);
		expect(body.tool_choice).toEqual({
			type: "function",
			name: "StructuredOutput",
		});
	});

	it("does not force tool_choice for ordinary tool-enabled requests", async () => {
		const provider = new CodexProvider();
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-haiku-4-5-20251001",
				max_tokens: 10,
				messages: [{ role: "user", content: "read a file" }],
				tools: [
					{
						name: "Read",
						description: "Read a file.",
						input_schema: {
							type: "object",
							properties: { file_path: { type: "string" } },
							required: ["file_path"],
						},
					},
				],
			}),
		});

		const transformed = await provider.transformRequestBody(request, undefined);
		const body = await transformed.json();

		expect(body.tool_choice).toBeUndefined();
	});

	it.each([
		[{ type: "auto" }, "auto"],
		[{ type: "any" }, "required"],
		[{ type: "none" }, "none"],
		[
			{ type: "tool", name: "Read" },
			{ type: "function", name: "Read" },
		],
	] as const)("maps Anthropic tool_choice %j to Codex", async (toolChoice, expected) => {
		const provider = new CodexProvider();
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-opus-4-8",
				max_tokens: 10,
				messages: [{ role: "user", content: "read a file" }],
				tools: [
					{
						name: "Read",
						description: "Read a file.",
						input_schema: { type: "object" },
					},
				],
				tool_choice: toolChoice,
			}),
		});

		const transformed = await provider.transformRequestBody(request);
		const body = await transformed.json();
		expect(body.tool_choice).toEqual(expected);
	});

	it("preserves tool-choice controls even when no tools are declared", async () => {
		const provider = new CodexProvider();
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-opus-4-8",
				max_tokens: 10,
				messages: [{ role: "user", content: "answer directly" }],
				tool_choice: { type: "auto", disable_parallel_tool_use: true },
			}),
		});

		const transformed = await provider.transformRequestBody(request);
		const body = await transformed.json();

		expect(body.tools).toBeUndefined();
		expect(body.tool_choice).toBe("auto");
		expect(body.parallel_tool_calls).toBe(false);
	});

	it("preserves explicit tool_choice precedence over StructuredOutput fallback", async () => {
		const provider = new CodexProvider();
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-opus-4-8",
				max_tokens: 10,
				messages: [{ role: "user", content: "return text" }],
				tools: [
					{
						name: "StructuredOutput",
						description: "Return structured output.",
						input_schema: { type: "object" },
					},
				],
				tool_choice: { type: "none" },
			}),
		});

		const transformed = await provider.transformRequestBody(request);
		const body = await transformed.json();
		expect(body.tool_choice).toBe("none");
	});

	it("leaves tool_choice unset when StructuredOutput coexists with another current tool", async () => {
		const provider = new CodexProvider();
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-opus-4-8",
				max_tokens: 10,
				messages: [
					{ role: "user", content: "read then return structured output" },
				],
				tools: [
					{
						name: "Read",
						description: "Read a file.",
						input_schema: { type: "object" },
					},
					{
						name: "StructuredOutput",
						description: "Return structured output.",
						input_schema: { type: "object" },
					},
				],
			}),
		});

		const transformed = await provider.transformRequestBody(request);
		const body = await transformed.json();
		expect(body.tools.map((t: { name: string }) => t.name)).toEqual([
			"Read",
			"StructuredOutput",
		]);
		expect(body.tool_choice).toBeUndefined();
	});

	it("forces StructuredOutput tool_choice once orchestration filtering leaves it as the sole current tool for an attributed descendant", async () => {
		const provider = new CodexProvider();
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-hov-router-attributed-agent": "true",
			},
			body: JSON.stringify({
				model: "claude-opus-4-8",
				max_tokens: 10,
				messages: [
					{ role: "user", content: "delegate then return structured output" },
				],
				tools: [
					{
						name: "Agent",
						description: "Delegate work.",
						input_schema: { type: "object" },
					},
					{
						name: "StructuredOutput",
						description: "Return structured output.",
						input_schema: { type: "object" },
					},
				],
			}),
		});

		const transformed = await provider.transformRequestBody(request);
		const body = await transformed.json();
		// Agent is filtered by descendant admission, leaving StructuredOutput as
		// the sole current tool, so the implicit function choice now applies.
		expect(body.tools.map((t: { name: string }) => t.name)).toEqual([
			"StructuredOutput",
		]);
		expect(body.tool_choice).toEqual({
			type: "function",
			name: "StructuredOutput",
		});
	});

	it("leaves tool_choice unset when orchestration filtering still leaves multiple current tools for an attributed descendant", async () => {
		const provider = new CodexProvider();
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-hov-router-attributed-agent": "true",
			},
			body: JSON.stringify({
				model: "claude-opus-4-8",
				max_tokens: 10,
				messages: [
					{
						role: "user",
						content: "delegate, read, then return structured output",
					},
				],
				tools: [
					{
						name: "Agent",
						description: "Delegate work.",
						input_schema: { type: "object" },
					},
					{
						name: "Read",
						description: "Read a file.",
						input_schema: { type: "object" },
					},
					{
						name: "StructuredOutput",
						description: "Return structured output.",
						input_schema: { type: "object" },
					},
				],
			}),
		});

		const transformed = await provider.transformRequestBody(request);
		const body = await transformed.json();
		// Agent is filtered by descendant admission, but Read + StructuredOutput
		// still coexist, so the implicit function choice must stay unset.
		expect(body.tools.map((t: { name: string }) => t.name)).toEqual([
			"Read",
			"StructuredOutput",
		]);
		expect(body.tool_choice).toBeUndefined();
	});

	it("sanitizes tool input_schema: strips lookaround pattern and $schema", async () => {
		const provider = new CodexProvider();
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-opus-4-8",
				max_tokens: 10,
				messages: [{ role: "user", content: "send an email" }],
				tools: [
					{
						name: "send_email",
						description: "Send an email.",
						input_schema: {
							$schema: "http://json-schema.org/draft-07/schema#",
							type: "object",
							properties: {
								to: {
									type: "array",
									items: {
										type: "string",
										pattern:
											"^(?!\\.)(?!.*\\.\\.)([A-Za-z0-9_'+\\-\\.]*)[A-Za-z0-9_+-]@([A-Za-z0-9][A-Za-z0-9\\-]*\\.)+[A-Za-z]{2,}$",
									},
								},
							},
							required: ["to"],
						},
					},
				],
			}),
		});

		const transformed = await provider.transformRequestBody(request);
		const body = await transformed.json();
		const params = body.tools[0].parameters;
		expect(params).not.toHaveProperty("$schema");
		expect(params.type).toBe("object");
		expect(params.required).toEqual(["to"]);
		const items = params.properties.to.items;
		expect(items).not.toHaveProperty("pattern");
		expect(items.type).toBe("string");
	});

	it("rejects a named tool_choice that is absent from tools", async () => {
		const provider = new CodexProvider();
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-opus-4-8",
				max_tokens: 10,
				messages: [{ role: "user", content: "search" }],
				tools: [
					{
						name: "Read",
						description: "Read a file.",
						input_schema: { type: "object" },
					},
				],
				tool_choice: { type: "tool", name: "WebSearch" },
			}),
		});

		await expect(provider.transformRequestBody(request)).rejects.toThrow(
			"tool_choice references unknown tool: WebSearch",
		);
	});

	// One finished tool call, so an unmatched conversation is rejected for sharing
	// no call id with the root, not for having none.
	const orchestrationTurn = (opening: string, callId: string) => [
		{ role: "user", content: opening },
		{
			role: "assistant",
			content: [{ type: "tool_use", id: callId, name: "Read", input: {} }],
		},
		{
			role: "user",
			content: [{ type: "tool_result", tool_use_id: callId, content: "ok" }],
		},
	];

	it.each([
		{
			change: "a client update rewrote the instructions",
			system: "client v2",
			messages: orchestrationTurn("start the task", "call_first"),
		},
		{
			change: "compaction left no tool call in common",
			system: "client v1",
			messages: orchestrationTurn("summary of the work so far", "call_later"),
		},
		{
			change: "both changed at once",
			system: "client v2",
			messages: orchestrationTurn("summary of the work so far", "call_later"),
		},
	])("keeps Agent/Task for a main conversation after $change", async (next) => {
		const provider = new CodexProvider();
		const sessionId = "55555555-5555-4555-8555-555555555555";
		const send = async (
			requestId: string,
			turn: { system: string; messages: unknown[] },
		) => {
			const transformed = await provider.transformRequestBody(
				new Request("https://example.com/v1/messages", {
					method: "POST",
					headers: {
						"content-type": "application/json",
						"x-hov-router-request-id": requestId,
					},
					body: JSON.stringify({
						model: "claude-opus-4-8",
						max_tokens: 10,
						metadata: { user_id: JSON.stringify({ session_id: sessionId }) },
						system: turn.system,
						messages: turn.messages,
						tools: ["Agent", "Task", "Read"].map((name) => ({
							name,
							input_schema: { type: "object" },
						})),
					}),
				}),
			);
			const body = await transformed.json();
			return {
				tools: body.tools.map((tool: { name: string }) => tool.name),
				cacheKey: body.prompt_cache_key,
			};
		};
		const first = {
			system: "client v1",
			messages: orchestrationTurn("start the task", "call_first"),
		};

		const traceDir = mkdtempSync(join(tmpdir(), "codex-trace-"));
		process.env[CODEX_TRACE_DIR_ENV] = traceDir;
		try {
			const root = await send("root", first);
			const changed = await send("changed", next);
			const rootAgain = await send("root-again", first);

			expect(root.tools).toEqual(["Agent", "Task", "Read"]);
			expect(changed.tools).toEqual(["Agent", "Task", "Read"]);
			expect(rootAgain.tools).toEqual(["Agent", "Task", "Read"]);

			// The election still decides cache identity: an unmatched conversation
			// gets its own key and leaves the root's alone.
			expect(root.cacheKey).toBeString();
			expect(changed.cacheKey).toBeString();
			expect(changed.cacheKey).not.toBe(root.cacheKey);
			expect(rootAgain.cacheKey).toBe(root.cacheKey);

			const record = readTraceRecords(traceDir).find(
				(entry) => entry.phase === "request" && entry.request_id === "changed",
			);
			expect(record).toMatchObject({
				orchestration_admission: "non_root",
				orchestration_basis: "rejected",
				orchestration_demotion_observed: true,
				cache_key_continuity_applied: false,
				filtered_tool_names: [],
			});
			expect(record?.elapsed_ms_since_root).toBeGreaterThanOrEqual(0);
		} finally {
			delete process.env[CODEX_TRACE_DIR_ENV];
			rmSync(traceDir, { recursive: true, force: true });
		}
	});

	it("keeps Agent/Task for a compaction-shaped follow-up turn via shared call_id lineage", async () => {
		const provider = new CodexProvider();
		const sessionId = "44444444-4444-4444-8444-444444444444";
		const tools = ["Agent", "Task", "Read"].map((name) => ({
			name,
			input_schema: { type: "object" },
		}));
		const send = async (
			messages: unknown[],
			headers: Record<string, string> = {},
		) => {
			const transformed = await provider.transformRequestBody(
				new Request("https://example.com/v1/messages", {
					method: "POST",
					headers: { "content-type": "application/json", ...headers },
					body: JSON.stringify({
						model: "claude-opus-4-8",
						max_tokens: 10,
						metadata: { user_id: JSON.stringify({ session_id: sessionId }) },
						messages,
						tools,
					}),
				}),
			);
			return transformed.json();
		};

		const originalMessages = [
			{ role: "user", content: "start the task" },
			{
				role: "assistant",
				content: [
					{
						type: "tool_use",
						id: "agent-1",
						name: "Agent",
						input: { prompt: "look into it" },
					},
				],
			},
			{
				role: "user",
				content: [
					{ type: "tool_result", tool_use_id: "agent-1", content: "findings" },
				],
			},
		];

		const root = await send(originalMessages);
		expect(root.tools.map((tool: { name: string }) => tool.name)).toEqual([
			"Agent",
			"Task",
			"Read",
		]);

		// Compaction drops the earliest input item, keeps the tail, and appends
		// a new turn. Same session and instructions, still the same logical
		// conversation continuing, but the first surviving item is now what
		// used to be item[1], so admission's derived identity changes anyway.
		const compactedMessages = [
			...originalMessages.slice(1),
			{ role: "user", content: "continue the task" },
		];

		const traceDir = mkdtempSync(join(tmpdir(), "codex-trace-"));
		process.env[CODEX_TRACE_DIR_ENV] = traceDir;
		let compacted: {
			tools: Array<{ name: string }>;
			prompt_cache_key?: string;
		};
		try {
			compacted = await send(compactedMessages, {
				"x-hov-router-request-id": "compacted-follow-up",
			});
			const requestTrace = readTraceRecords(traceDir).find(
				(record) =>
					record.phase === "request" &&
					record.request_id === "compacted-follow-up",
			);
			// FIXED: the compacted turn still carries the "agent-1" call_id as a
			// function_call/function_call_output pair, so it overlaps the root's
			// recorded lineage and is admitted as root (basis: lineage_match), not
			// demoted.
			expect(requestTrace).toMatchObject({
				trace_schema_version: 24,
				orchestration_admission: "root",
				orchestration_basis: "lineage_match",
				cache_key_continuity_basis: "lineage_match",
				cache_key_continuity_applied: true,
				orchestration_demotion_observed: false,
			});
			// Continuity is always on, so the lineage match also carries the
			// root's canonical identity, and with it the root's cache key.
			expect(requestTrace?.canonical_conversation_id).toBeString();
			expect(requestTrace?.canonical_conversation_id).toBe(
				requestTrace?.continuity_evidence_id,
			);
			expect(compacted.prompt_cache_key).toBe(root.prompt_cache_key);
			expect(requestTrace?.elapsed_ms_since_root).toBeNull();
		} finally {
			delete process.env[CODEX_TRACE_DIR_ENV];
			rmSync(traceDir, { recursive: true, force: true });
		}

		// FIXED: Agent/Task survive for what is still logically the
		// orchestrator's own session, because the shared call_id lineage
		// carries continuity across the compaction-reshaped identity.
		expect(compacted.tools.map((tool: { name: string }) => tool.name)).toEqual([
			"Agent",
			"Task",
			"Read",
		]);
	});

	it("only an exact zero turns off root cache continuity", async () => {
		const provider = new CodexProvider();
		const callAndResult = [
			{
				role: "assistant",
				content: [{ type: "tool_use", id: "call-1", name: "Read", input: {} }],
			},
			{
				role: "user",
				content: [
					{ type: "tool_result", tool_use_id: "call-1", content: "file" },
				],
			},
		];
		// Same session and instructions, new first message, one shared call: the
		// shape the election recognizes as the root continuing after compaction.
		const keysFor = async (sessionId: string) => {
			const keys: unknown[] = [];
			for (const opening of ["start the task", "summary so far"]) {
				const transformed = await provider.transformRequestBody(
					new Request("https://example.com/v1/messages", {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({
							model: "claude-opus-4-8",
							max_tokens: 10,
							metadata: { user_id: JSON.stringify({ session_id: sessionId }) },
							messages: [{ role: "user", content: opening }, ...callAndResult],
							tools: ["Agent", "Read"].map((name) => ({
								name,
								input_schema: { type: "object" },
							})),
						}),
					}),
				);
				const body = await transformed.json();
				expect(body.tools).toHaveLength(2);
				expect(body.prompt_cache_key).toBeString();
				keys.push(body.prompt_cache_key);
			}
			return keys;
		};

		process.env[CODEX_SINGLE_ORCHESTRATION_ROOT_ENV] = "0";
		const [offBefore, offAfter] = await keysFor(
			"22222222-2222-4222-8222-222222222222",
		);
		expect(offAfter).not.toBe(offBefore);

		process.env[CODEX_SINGLE_ORCHESTRATION_ROOT_ENV] = "false";
		const [onBefore, onAfter] = await keysFor(
			"33333333-3333-4333-8333-333333333333",
		);
		expect(onAfter).toBe(onBefore);
	});

	it("filters current Agent and Task tools for attributed descendants only", async () => {
		const provider = new CodexProvider();
		const payload = {
			model: "claude-opus-4-8",
			max_tokens: 10,
			messages: [
				{
					role: "assistant",
					content: [
						{
							type: "tool_use",
							id: "agent-history",
							name: "Agent",
							input: { prompt: "historical call" },
						},
					],
				},
				{
					role: "user",
					content: [
						{
							type: "tool_result",
							tool_use_id: "agent-history",
							content: "historical result",
						},
					],
				},
			],
			tools: ["Agent", "Task", "Read"].map((name) => ({
				name,
				description: `${name} tool`,
				input_schema: { type: "object" },
			})),
		};
		const transform = (attributed: boolean) =>
			provider.transformRequestBody(
				new Request("https://example.com/v1/messages", {
					method: "POST",
					headers: {
						"content-type": "application/json",
						...(attributed ? { "x-hov-router-attributed-agent": "true" } : {}),
					},
					body: JSON.stringify(payload),
				}),
			);

		const topLevel = await transform(false);
		const topLevelBody = await topLevel.json();
		expect(
			topLevelBody.tools.map((tool: { name: string }) => tool.name),
		).toEqual(["Agent", "Task", "Read"]);

		const traceDir = mkdtempSync(join(tmpdir(), "codex-trace-"));
		process.env[CODEX_TRACE_DIR_ENV] = traceDir;
		let descendant: Request;
		try {
			descendant = await provider.transformRequestBody(
				new Request("https://example.com/v1/messages", {
					method: "POST",
					headers: {
						"content-type": "application/json",
						"x-hov-router-attributed-agent": "true",
						"x-hov-router-request-id": "descendant-trace",
					},
					body: JSON.stringify(payload),
				}),
			);
			const requestTrace = readTraceRecords(traceDir).find(
				(record) => record.phase === "request",
			);
			expect(requestTrace).toMatchObject({
				trace_schema_version: 24,
				orchestration_admission: "attributed_descendant",
				orchestration_basis: null,
				is_descendant: true,
				tools_before_count: 3,
				tools_after_count: 1,
				filtered_tool_names: ["Agent", "Task"],
			});
		} finally {
			delete process.env[CODEX_TRACE_DIR_ENV];
			rmSync(traceDir, { recursive: true, force: true });
		}
		const descendantBody = await descendant.json();
		expect(descendant.headers.get("x-hov-router-attributed-agent")).toBeNull();
		expect(
			descendantBody.tools.map((tool: { name: string }) => tool.name),
		).toEqual(["Read"]);
		expect(descendantBody.input).toContainEqual(
			expect.objectContaining({
				type: "function_call",
				name: "Agent",
				call_id: "agent-history",
			}),
		);
		expect(descendantBody.input).toContainEqual(
			expect.objectContaining({
				type: "function_call_output",
				call_id: "agent-history",
				output: "historical result",
			}),
		);
	});

	it("never lets an attributed descendant claim the empty orchestration root slot for its session", async () => {
		const provider = new CodexProvider();
		const sessionId = "66666666-6666-4666-8666-666666666666";
		const tools = ["Agent", "Task", "Read"].map((name) => ({
			name,
			input_schema: { type: "object" },
		}));
		const send = async (attributed: boolean, content: string) => {
			const transformed = await provider.transformRequestBody(
				new Request("https://example.com/v1/messages", {
					method: "POST",
					headers: {
						"content-type": "application/json",
						...(attributed ? { "x-hov-router-attributed-agent": "true" } : {}),
					},
					body: JSON.stringify({
						model: "claude-opus-4-8",
						max_tokens: 10,
						metadata: { user_id: JSON.stringify({ session_id: sessionId }) },
						messages: [{ role: "user", content }],
						tools,
					}),
				}),
			);
			return transformed.json();
		};

		// A descendant request lands first in this session, with a valid
		// session id. It must be filtered immediately (attributed_descendant)
		// and must never touch election: no snapshot, no derived identity, no
		// admit() call, no recorded root.
		const descendant = await send(true, "delegated subtask");
		expect(descendant.tools.map((tool: { name: string }) => tool.name)).toEqual(
			["Read"],
		);

		// An ordinary (non-attributed) root request follows in the very same
		// session. Because the descendant above never claimed the slot, this
		// is still an uncontested initial claim and keeps Agent/Task.
		const root = await send(false, "the real orchestrator turn");
		expect(root.tools.map((tool: { name: string }) => tool.name)).toEqual([
			"Agent",
			"Task",
			"Read",
		]);
	});

	it.each([
		"Agent",
		"Task",
	])("rejects explicit %s tool_choice after descendant filtering", async (toolName) => {
		const provider = new CodexProvider();
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-hov-router-attributed-agent": "true",
			},
			body: JSON.stringify({
				model: "claude-opus-4-8",
				max_tokens: 10,
				messages: [{ role: "user", content: "delegate" }],
				tools: [
					{
						name: toolName,
						description: "Delegate work.",
						input_schema: { type: "object" },
					},
				],
				tool_choice: { type: "tool", name: toolName },
			}),
		});

		await expect(provider.transformRequestBody(request)).rejects.toThrow(
			`tool_choice references unknown tool: ${toolName}`,
		);
	});

	describe("prompt cache key selection", () => {
		const sessionA = "11111111-1111-4111-8111-111111111111";
		const transform = async (
			sessionId: string,
			content = "task A",
			system = "shared system prompt",
			messages?: Array<Record<string, unknown>>,
			account?: Parameters<CodexProvider["transformRequestBody"]>[1],
			tools?: Array<Record<string, unknown>>,
			headers: Record<string, string> = {},
			endpoint = "https://example.com/v1/messages",
		) => {
			const request = new Request(endpoint, {
				method: "POST",
				headers: { "content-type": "application/json", ...headers },
				body: JSON.stringify({
					model: "claude-opus-4-8",
					max_tokens: 10,
					system,
					metadata: { user_id: JSON.stringify({ session_id: sessionId }) },
					messages: messages ?? [{ role: "user", content }],
					...(tools ? { tools } : {}),
				}),
			});
			return new CodexProvider()
				.transformRequestBody(request, account)
				.then((response) => response.json());
		};

		it("ignores the retired cache-key canary percentages", async () => {
			process.env[CODEX_PROMPT_CACHE_KEY_ENV] = "1";
			const baseline = await transform(sessionA);
			const officialBaseline = await transform(
				sessionA,
				"task A",
				"shared system prompt",
				undefined,
				undefined,
				undefined,
				{},
				CODEX_DEFAULT_ENDPOINT,
			);
			process.env.HOV_ROUTER_CODEX_CACHE_KEY_SESSION_PERCENT = "100";
			process.env.HOV_ROUTER_CODEX_CACHE_KEY_PREFIX_SHARD_PERCENT = "100";
			process.env.HOV_ROUTER_CODEX_CACHE_KEY_CONTINUITY_PERCENT = "0";
			expect(await transform(sessionA)).toEqual(baseline);
			expect(
				await transform(
					sessionA,
					"task A",
					"shared system prompt",
					undefined,
					undefined,
					undefined,
					{},
					CODEX_DEFAULT_ENDPOINT,
				),
			).toEqual(officialBaseline);
			expect(officialBaseline.prompt_cache_key).toMatch(
				/^hov-router-convo-[0-9a-f]{47}$/,
			);
		});

		it("reuses and traces the canonical root key for compaction continuations", async () => {
			process.env[CODEX_PROMPT_CACHE_KEY_ENV] = "1";
			// Continuity is always on: the retired percentage cannot turn it off.
			process.env.HOV_ROUTER_CODEX_CACHE_KEY_CONTINUITY_PERCENT = "0";
			const traceDir = mkdtempSync(join(tmpdir(), "codex-continuity-trace-"));
			process.env[CODEX_TRACE_DIR_ENV] = traceDir;
			const tools = [{ name: "Agent", input_schema: { type: "object" } }];
			const rootMessages = [
				{ role: "user", content: "start" },
				{
					role: "assistant",
					content: [
						{ type: "tool_use", id: "call_1", name: "Agent", input: {} },
					],
				},
				{
					role: "user",
					content: [
						{ type: "tool_result", tool_use_id: "call_1", content: "done" },
					],
				},
			];
			const compactedMessages = [
				rootMessages[1],
				rootMessages[2],
				{ role: "user", content: "continue" },
			];
			try {
				const root = await transform(
					sessionA,
					"start",
					"shared system prompt",
					rootMessages,
					undefined,
					tools,
					{ "x-hov-router-request-id": "continuity-root" },
				);
				const compacted = await transform(
					sessionA,
					"continue",
					"shared system prompt",
					compactedMessages,
					undefined,
					tools,
					{ "x-hov-router-request-id": "continuity-compacted" },
				);
				expect(compacted.prompt_cache_key).toBe(root.prompt_cache_key);
				const records = readTraceRecords(traceDir).filter(
					(record) => record.phase === "request",
				);
				const rootTrace = records.find(
					(record) => record.request_id === "continuity-root",
				);
				const compactedTrace = records.find(
					(record) => record.request_id === "continuity-compacted",
				);
				expect(rootTrace).toMatchObject({
					trace_schema_version: 24,
					cache_key_continuity_applied: true,
				});
				expect(compactedTrace).toMatchObject({
					trace_schema_version: 24,
					cache_key_continuity_basis: "lineage_match",
					cache_key_continuity_applied: true,
				});
				expect(rootTrace?.continuity_evidence_id).toBeString();
				expect(compactedTrace?.continuity_evidence_id).toBe(
					rootTrace?.continuity_evidence_id,
				);
				expect(rootTrace?.canonical_conversation_id).toBe(
					rootTrace?.continuity_evidence_id,
				);
				expect(compactedTrace?.canonical_conversation_id).toBe(
					rootTrace?.canonical_conversation_id,
				);

				// With no root on record, the same compacted turn keeps the key
				// derived from its own first input item.
				resetOrchestrationElectionForTest();
				const unmatched = await transform(
					sessionA,
					"continue",
					"shared system prompt",
					compactedMessages,
					undefined,
					tools,
				);
				expect(unmatched.prompt_cache_key).toMatch(/^hov-router-convo-/);
				expect(unmatched.prompt_cache_key).not.toBe(root.prompt_cache_key);
			} finally {
				delete process.env[CODEX_TRACE_DIR_ENV];
				rmSync(traceDir, { recursive: true, force: true });
			}
		});

		it("session mode marks continuity inapplicable in traces", async () => {
			process.env[CODEX_PROMPT_CACHE_KEY_ENV] = "1";
			process.env[CODEX_CACHE_KEY_MODE_ENV] = "session";
			const traceDir = mkdtempSync(join(tmpdir(), "codex-session-trace-"));
			process.env[CODEX_TRACE_DIR_ENV] = traceDir;
			try {
				const body = await transform(
					sessionA,
					"task A",
					"shared system prompt",
					undefined,
					undefined,
					undefined,
					{ "x-hov-router-request-id": "session-mode" },
				);
				expect(body.prompt_cache_key).toMatch(/^hov-router-session-/);
				const trace = readTraceRecords(traceDir).find(
					(record) => record.request_id === "session-mode",
				);
				expect(trace).toMatchObject({
					cache_key_mode: "session",
					cache_key_continuity_basis: "session",
					cache_key_continuity_applied: null,
					continuity_evidence_id: null,
					canonical_conversation_id: null,
				});
			} finally {
				delete process.env[CODEX_TRACE_DIR_ENV];
				rmSync(traceDir, { recursive: true, force: true });
			}
		});

		it("falls back to the session key when there is no input", async () => {
			process.env[CODEX_PROMPT_CACHE_KEY_ENV] = "1";
			const body = await transform(sessionA, "", "shared system prompt", []);
			expect(body.prompt_cache_key).toMatch(/^hov-router-session-/);
		});

		it("attaches the key only at OpenAI prompt-cache endpoints", async () => {
			process.env[CODEX_PROMPT_CACHE_KEY_ENV] = "1";
			const official = await transform(
				sessionA,
				"task A",
				"shared system prompt",
				undefined,
				undefined,
				undefined,
				{},
				CODEX_DEFAULT_ENDPOINT,
			);
			const apiEndpoint = "https://api.openai.com/v1/responses";
			const api = await transform(
				sessionA,
				"task A",
				"shared system prompt",
				undefined,
				{ name: "api-openai", custom_endpoint: apiEndpoint } as Parameters<
					CodexProvider["transformRequestBody"]
				>[1],
				undefined,
				{},
				apiEndpoint,
			);
			const customEndpoint = "https://proxy.example.com/v1/responses";
			const custom = await transform(
				sessionA,
				"task A",
				"shared system prompt",
				undefined,
				{ name: "custom", custom_endpoint: customEndpoint } as Parameters<
					CodexProvider["transformRequestBody"]
				>[1],
				undefined,
				{},
				customEndpoint,
			);
			const lookalikeEndpoint =
				"https://chatgpt.com.example.com/backend-api/codex/responses";
			const lookalike = await transform(
				sessionA,
				"task A",
				"shared system prompt",
				undefined,
				{ name: "lookalike", custom_endpoint: lookalikeEndpoint } as Parameters<
					CodexProvider["transformRequestBody"]
				>[1],
				undefined,
				{},
				lookalikeEndpoint,
			);
			expect(official.prompt_cache_key).toMatch(
				/^hov-router-convo-[0-9a-f]{47}$/,
			);
			expect(api.prompt_cache_key).toMatch(/^hov-router-convo-[0-9a-f]{47}$/);
			expect(custom.prompt_cache_key).toBeUndefined();
			expect(lookalike.prompt_cache_key).toBeUndefined();

			process.env[CODEX_CACHE_KEY_MODE_ENV] = "session";
			expect(
				(
					await transform(
						sessionA,
						"task A",
						"shared system prompt",
						undefined,
						undefined,
						undefined,
						{},
						CODEX_DEFAULT_ENDPOINT,
					)
				).prompt_cache_key,
			).toMatch(/^hov-router-session-[0-9a-f]{45}$/);
		});

		it("re-evaluates endpoint eligibility for the selected account", async () => {
			const eligible = await transform(sessionA);
			const customAccount = {
				name: "custom-codex",
				custom_endpoint: "https://my-openai-proxy.example.com/v1/responses",
			} as Parameters<CodexProvider["transformRequestBody"]>[1];
			const ineligible = await transform(
				sessionA,
				"task A",
				"shared system prompt",
				undefined,
				customAccount,
			);
			expect(eligible.prompt_cache_key).toMatch(/^hov-router-convo-/);
			expect(ineligible.prompt_cache_key).toBeUndefined();
		});

		it("omits the key for a session id that is not a UUID", async () => {
			const malformed = await transform("not-a-uuid");
			expect(malformed.prompt_cache_key).toBeUndefined();
		});
	});

	it("attaches prompt_cache_key by default", async () => {
		const provider = new CodexProvider();
		const request = new Request(CODEX_DEFAULT_ENDPOINT, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-opus-4-8",
				max_tokens: 10,
				metadata: {
					user_id: JSON.stringify({
						session_id: "11111111-1111-4111-8111-111111111111",
					}),
				},
				messages: [{ role: "user", content: "hello" }],
			}),
		});

		const transformed = await provider.transformRequestBody(request);
		const body = await transformed.json();
		expect(body.prompt_cache_key).toMatch(/^hov-router-convo-[0-9a-f]{47}$/);
	});

	it("rotates only an official subscription cache key for a cache-lane rescue", async () => {
		process.env[CODEX_PROMPT_CACHE_KEY_ENV] = "1";
		const provider = new CodexProvider();
		const payload = JSON.stringify({
			model: "claude-opus-4-8",
			max_tokens: 10,
			metadata: {
				user_id: JSON.stringify({
					session_id: "11111111-1111-4111-8111-111111111111",
				}),
			},
			messages: [{ role: "user", content: "hello" }],
		});
		const transform = async (
			cause: "initial" | "cache_lane_rescue",
			requestId: string,
			endpoint = CODEX_DEFAULT_ENDPOINT,
			account?: Parameters<CodexProvider["transformRequestBody"]>[1],
		) => {
			const request = new Request(endpoint, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"x-hov-router-request-id": requestId,
					"x-hov-router-attempt-id": `${cause}-attempt`,
					"x-hov-router-attempt-ordinal": cause === "initial" ? "1" : "2",
					"x-hov-router-attempt-cause": cause,
				},
				body: payload,
			});
			return provider
				.transformRequestBody(request, account)
				.then((response) => response.json()) as Promise<{
				prompt_cache_key?: string;
			}>;
		};

		const initial = await transform("initial", "logical-request-a");
		const repeatedInitial = await transform("initial", "logical-request-a");
		const rescue = await transform("cache_lane_rescue", "logical-request-a");
		const repeatedRescue = await transform(
			"cache_lane_rescue",
			"logical-request-a",
		);
		const otherRequestRescue = await transform(
			"cache_lane_rescue",
			"logical-request-b",
		);

		expect(initial.prompt_cache_key).toMatch(/^hov-router-convo-[0-9a-f]{47}$/);
		expect(repeatedInitial.prompt_cache_key).toBe(initial.prompt_cache_key);
		expect(rescue.prompt_cache_key).toMatch(/^hov-router-rescue-[0-9a-f]{46}$/);
		expect(rescue.prompt_cache_key).not.toBe(initial.prompt_cache_key);
		expect(repeatedRescue.prompt_cache_key).toBe(rescue.prompt_cache_key);
		expect(otherRequestRescue.prompt_cache_key).not.toBe(
			rescue.prompt_cache_key,
		);

		const customAccount = {
			name: "custom-codex",
			custom_endpoint: "https://my-openai-proxy.example.com/v1/responses",
		} as Parameters<CodexProvider["transformRequestBody"]>[1];
		const customRescue = await transform(
			"cache_lane_rescue",
			"logical-request-a",
			customAccount.custom_endpoint ?? undefined,
			customAccount,
		);
		expect(customRescue.prompt_cache_key).toBeUndefined();
	});

	it("traces cache-lane rescue as a distinct physical attempt cause", async () => {
		const traceDir = mkdtempSync(join(tmpdir(), "codex-trace-"));
		process.env[CODEX_TRACE_DIR_ENV] = traceDir;
		try {
			const request = new Request(CODEX_DEFAULT_ENDPOINT, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"x-hov-router-request-id": "logical-rescue",
					"x-hov-router-attempt-id": "physical-rescue",
					"x-hov-router-attempt-ordinal": "2",
					"x-hov-router-attempt-cause": "cache_lane_rescue",
				},
				body: JSON.stringify({
					model: "claude-opus-4-8",
					max_tokens: 10,
					metadata: {
						user_id: JSON.stringify({
							session_id: "11111111-1111-4111-8111-111111111111",
						}),
					},
					messages: [{ role: "user", content: "hello" }],
				}),
			});

			await new CodexProvider().transformRequestBody(request);
			const record = readTraceRecords(traceDir).find(
				(candidate) => candidate.phase === "request",
			);

			expect(record).toMatchObject({
				request_id: "logical-rescue",
				attempt_id: "physical-rescue",
				attempt_ordinal: 2,
				attempt_cause: "cache_lane_rescue",
				prompt_cache_key_set: true,
			});
		} finally {
			delete process.env[CODEX_TRACE_DIR_ENV];
			rmSync(traceDir, { recursive: true, force: true });
		}
	});

	it("rotates and traces a precommit SSE retry under its own attempt cause", async () => {
		const traceDir = mkdtempSync(join(tmpdir(), "codex-trace-"));
		process.env[CODEX_TRACE_DIR_ENV] = traceDir;
		const payload = JSON.stringify({
			model: "claude-opus-4-8",
			max_tokens: 10,
			metadata: {
				user_id: JSON.stringify({
					session_id: "11111111-1111-4111-8111-111111111111",
				}),
			},
			messages: [{ role: "user", content: "hello" }],
		});
		const transform = async (
			cause: "initial" | "precommit_sse_retry",
			attemptId: string,
		) => {
			const request = new Request(CODEX_DEFAULT_ENDPOINT, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"x-hov-router-request-id": "logical-sse-retry",
					"x-hov-router-attempt-id": attemptId,
					"x-hov-router-attempt-ordinal": cause === "initial" ? "1" : "2",
					"x-hov-router-attempt-cause": cause,
				},
				body: payload,
			});
			return (await new CodexProvider()
				.transformRequestBody(request)
				.then((response) => response.json())) as {
				prompt_cache_key?: string;
			};
		};

		try {
			const initial = await transform("initial", "physical-initial");
			const retry = await transform(
				"precommit_sse_retry",
				"physical-sse-retry",
			);

			expect(initial.prompt_cache_key).toMatch(
				/^hov-router-convo-[0-9a-f]{47}$/,
			);
			expect(retry.prompt_cache_key).toMatch(
				/^hov-router-rescue-[0-9a-f]{46}$/,
			);
			expect(retry.prompt_cache_key).not.toBe(initial.prompt_cache_key);
			const retryRecord = readTraceRecords(traceDir).find(
				(candidate) => candidate.attempt_id === "physical-sse-retry",
			);
			expect(retryRecord).toMatchObject({
				request_id: "logical-sse-retry",
				attempt_id: "physical-sse-retry",
				attempt_ordinal: 2,
				attempt_cause: "precommit_sse_retry",
				prompt_cache_key_set: true,
			});
		} finally {
			delete process.env[CODEX_TRACE_DIR_ENV];
			rmSync(traceDir, { recursive: true, force: true });
		}
	});

	it("omits prompt_cache_key when explicitly disabled", async () => {
		process.env[CODEX_PROMPT_CACHE_KEY_ENV] = "0";
		const provider = new CodexProvider();
		const request = new Request(CODEX_DEFAULT_ENDPOINT, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-opus-4-8",
				max_tokens: 10,
				metadata: {
					user_id: JSON.stringify({
						session_id: "11111111-1111-4111-8111-111111111111",
					}),
				},
				messages: [{ role: "user", content: "hello" }],
			}),
		});

		const transformed = await provider.transformRequestBody(request);
		const body = await transformed.json();
		expect(body.prompt_cache_key).toBeUndefined();
	});

	it("omits prompt_cache_key for custom endpoints", async () => {
		process.env[CODEX_PROMPT_CACHE_KEY_ENV] = "1";
		const provider = new CodexProvider();
		const account = {
			name: "custom-codex",
			custom_endpoint: "https://my-openai-proxy.example.com/v1/responses",
		} as Parameters<typeof provider.buildUrl>[2];
		const request = new Request(
			"https://my-openai-proxy.example.com/v1/responses",
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					model: "claude-opus-4-8",
					max_tokens: 10,
					metadata: {
						user_id: JSON.stringify({
							session_id: "11111111-1111-4111-8111-111111111111",
						}),
					},
					messages: [{ role: "user", content: "hello" }],
				}),
			},
		);

		const transformed = await provider.transformRequestBody(request, account);
		const body = await transformed.json();
		expect(body.prompt_cache_key).toBeUndefined();
	});

	it("derives a deterministic prompt_cache_key from Claude Code session metadata when enabled", async () => {
		process.env[CODEX_PROMPT_CACHE_KEY_ENV] = "1";
		const transform = async (sessionId: string) => {
			const request = new Request("https://example.com/v1/messages", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					model: "claude-opus-4-8",
					max_tokens: 10,
					metadata: { user_id: JSON.stringify({ session_id: sessionId }) },
					messages: [{ role: "user", content: "hello" }],
				}),
			});
			return new CodexProvider()
				.transformRequestBody(request)
				.then((r) => r.json());
		};

		const first = await transform("11111111-1111-4111-8111-111111111111");
		const repeated = await transform("11111111-1111-4111-8111-111111111111");
		const different = await transform("22222222-2222-4222-8222-222222222222");

		expect(first.prompt_cache_key).toMatch(/^hov-router-convo-[0-9a-f]{47}$/);
		expect(repeated.prompt_cache_key).toBe(first.prompt_cache_key);
		expect(different.prompt_cache_key).not.toBe(first.prompt_cache_key);
		expect(first.prompt_cache_key).not.toContain("11111111");
	});

	it("conversation keys are stable across turns and distinct across conversations", async () => {
		process.env[CODEX_PROMPT_CACHE_KEY_ENV] = "1";
		const transform = async (payload: Record<string, unknown>) => {
			const request = new Request("https://example.com/v1/messages", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					model: "claude-opus-4-8",
					max_tokens: 10,
					metadata: {
						user_id: JSON.stringify({
							session_id: "11111111-1111-4111-8111-111111111111",
						}),
					},
					...payload,
				}),
			});
			return new CodexProvider()
				.transformRequestBody(request)
				.then((r) => r.json());
		};

		const turn1 = await transform({
			system: "main loop system prompt",
			messages: [{ role: "user", content: "task A" }],
		});
		// Same conversation, one turn later: identical first message, longer tail.
		const turn2 = await transform({
			system: "main loop system prompt",
			messages: [
				{ role: "user", content: "task A" },
				{ role: "assistant", content: "working on it" },
				{ role: "user", content: "continue" },
			],
		});
		// Sibling subagent: same session and system, different first message.
		const sibling = await transform({
			system: "main loop system prompt",
			messages: [{ role: "user", content: "task B" }],
		});
		// Different agent type: same first message, different system prompt.
		const otherAgent = await transform({
			system: "subagent system prompt",
			messages: [{ role: "user", content: "task A" }],
		});

		expect(turn1.prompt_cache_key).toMatch(/^hov-router-convo-[0-9a-f]{47}$/);
		expect(turn2.prompt_cache_key).toBe(turn1.prompt_cache_key);
		expect(sibling.prompt_cache_key).not.toBe(turn1.prompt_cache_key);
		expect(otherAgent.prompt_cache_key).not.toBe(turn1.prompt_cache_key);
	});

	it("session mode restores the coarse per-session key", async () => {
		process.env[CODEX_PROMPT_CACHE_KEY_ENV] = "1";
		process.env[CODEX_CACHE_KEY_MODE_ENV] = "session";
		const transform = async (content: string) => {
			const request = new Request("https://example.com/v1/messages", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					model: "claude-opus-4-8",
					max_tokens: 10,
					metadata: {
						user_id: JSON.stringify({
							session_id: "11111111-1111-4111-8111-111111111111",
						}),
					},
					messages: [{ role: "user", content }],
				}),
			});
			return new CodexProvider()
				.transformRequestBody(request)
				.then((r) => r.json());
		};

		const first = await transform("task A");
		const other = await transform("completely different task");

		expect(first.prompt_cache_key).toMatch(/^hov-router-session-[0-9a-f]{45}$/);
		expect(other.prompt_cache_key).toBe(first.prompt_cache_key);
	});

	it("omits prompt_cache_key for malformed session metadata", async () => {
		process.env[CODEX_PROMPT_CACHE_KEY_ENV] = "1";
		const provider = new CodexProvider();
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-opus-4-8",
				max_tokens: 10,
				metadata: { user_id: "not-json" },
				messages: [{ role: "user", content: "hello" }],
			}),
		});

		const transformed = await provider.transformRequestBody(request);
		const body = await transformed.json();
		expect(body.prompt_cache_key).toBeUndefined();
	});
});

describe("parseCodexUsageHeaders", () => {
	it("normalizes primary and secondary codex quota headers", () => {
		const headers = new Headers({
			"x-codex-primary-used-percent": "11",
			"x-codex-primary-window-minutes": "10080",
			"x-codex-primary-reset-at": "1775000000",
			"x-codex-secondary-used-percent": "4",
			"x-codex-secondary-window-minutes": "300",
			"x-codex-secondary-reset-at": "1774600000",
		});

		const usage = parseCodexUsageHeaders(headers);

		expect(usage).not.toBeNull();
		expect(usage?.five_hour).toEqual({
			utilization: 4,
			resets_at: new Date(1774600000 * 1000).toISOString(),
		});
		expect(usage?.seven_day).toEqual({
			utilization: 11,
			resets_at: new Date(1775000000 * 1000).toISOString(),
		});
	});

	it("treats zero secondary window as an empty placeholder", () => {
		const headers = new Headers({
			"x-codex-primary-used-percent": "11",
			"x-codex-primary-window-minutes": "10080",
			"x-codex-primary-reset-at": "1775000000",
			"x-codex-secondary-used-percent": "0",
			"x-codex-secondary-window-minutes": "0",
			"x-codex-secondary-reset-at": "1774600000",
		});

		const usage = parseCodexUsageHeaders(headers);

		expect(usage).toEqual({
			five_hour: {
				utilization: 0,
				resets_at: new Date(1774600000 * 1000).toISOString(),
			},
			seven_day: {
				utilization: 11,
				resets_at: new Date(1775000000 * 1000).toISOString(),
			},
		});
	});

	it("returns null when no Codex usage headers are present", () => {
		expect(parseCodexUsageHeaders(new Headers())).toBeNull();
	});

	it("drops invalid reset timestamps instead of throwing", () => {
		const headers = new Headers({
			"x-codex-primary-used-percent": "12",
			"x-codex-primary-window-minutes": "300",
			"x-codex-primary-reset-at": "1e309",
		});

		expect(parseCodexUsageHeaders(headers)).toEqual({
			five_hour: { utilization: 12, resets_at: null },
			// Upstream reported no weekly window, so the slot is null rather than a
			// fabricated zero.
			seven_day: null,
		});
	});
});

describe("parseCodexUsageHeaders absent windows", () => {
	const bothWindows = () =>
		new Headers({
			"x-codex-primary-used-percent": "11",
			"x-codex-primary-window-minutes": "10080",
			"x-codex-primary-reset-at": "1775000000",
			"x-codex-secondary-used-percent": "4",
			"x-codex-secondary-window-minutes": "300",
			"x-codex-secondary-reset-at": "1774600000",
		});

	const weeklyOnly = () =>
		new Headers({
			"x-codex-primary-used-percent": "87",
			"x-codex-primary-window-minutes": "10080",
			"x-codex-primary-reset-at": "1775000000",
		});

	it("reports both windows when upstream reported both", () => {
		const usage = parseCodexUsageHeaders(bothWindows());
		expect(usage?.five_hour).toEqual({
			utilization: 4,
			resets_at: new Date(1774600000 * 1000).toISOString(),
		});
		expect(usage?.seven_day).toEqual({
			utilization: 11,
			resets_at: new Date(1775000000 * 1000).toISOString(),
		});
	});

	it("leaves five_hour null when upstream reported only the weekly window", () => {
		const usage = parseCodexUsageHeaders(weeklyOnly());
		expect(usage?.five_hour).toBeNull();
		expect(usage?.seven_day).toEqual({
			utilization: 87,
			resets_at: new Date(1775000000 * 1000).toISOString(),
		});
	});

	it("keeps both keys present so the usage-throttling shape guard still matches", () => {
		const usage = parseCodexUsageHeaders(weeklyOnly());
		expect(usage).not.toBeNull();
		expect("five_hour" in (usage as object)).toBe(true);
		expect("seven_day" in (usage as object)).toBe(true);
	});

	it("does not fabricate a window from a non-zero defaultUtilization", () => {
		const usage = parseCodexUsageHeaders(weeklyOnly(), {
			defaultUtilization: 100,
		});
		expect(usage?.five_hour).toBeNull();
	});
});

describe("parseCodexUsageHeaders reset-after handling", () => {
	it("uses the supplied base time for relative reset headers", () => {
		const baseTimeMs = Date.UTC(2026, 2, 27, 16, 0, 0);
		const headers = new Headers({
			"x-codex-primary-used-percent": "12",
			"x-codex-primary-window-minutes": "300",
			"x-codex-primary-reset-after-seconds": "600",
		});

		const usage = parseCodexUsageHeaders(headers, {
			baseTimeMs,
			allowRelativeResetAfter: true,
		});

		expect(usage?.five_hour?.resets_at).toBe(
			new Date(baseTimeMs + 600_000).toISOString(),
		);
	});
});

describe("fetchCodexUsageOnDemand", () => {
	it("uses the resolved explicit identity for both version and user agent", async () => {
		const originalFetch = globalThis.fetch;
		const previous = process.env.HOV_ROUTER_CODEX_CLIENT_VERSION;
		let headers: Headers | undefined;
		try {
			process.env.HOV_ROUTER_CODEX_CLIENT_VERSION = "0.171.0";
			globalThis.fetch = (async (input, init) => {
				headers = new Request(input, init).headers;
				return new Response(null, { status: 200 });
			}) as typeof fetch;
			await fetchCodexUsageOnDemand("test-token");
			expect(headers?.get("Version")).toBe("0.171.0");
			expect(headers?.get("User-Agent")).toBe(
				"codex-cli/0.171.0 (Windows 10.0.26100; x64)",
			);
		} finally {
			globalThis.fetch = originalFetch;
			if (previous === undefined)
				delete process.env.HOV_ROUTER_CODEX_CLIENT_VERSION;
			else process.env.HOV_ROUTER_CODEX_CLIENT_VERSION = previous;
		}
	});
	let originalFetch: typeof fetch;
	let recorded: { url: string; init: RequestInit } | null;

	beforeEach(() => {
		originalFetch = globalThis.fetch;
		recorded = null;
	});

	afterEach(() => {
		globalThis.fetch = originalFetch;
	});

	const makeMockFetch = (response: Response) => {
		return async (input: RequestInfo | URL, init?: RequestInit) => {
			recorded = { url: String(input), init: init ?? {} };
			return response;
		};
	};

	it("sends a minimal codex request and parses usage headers", async () => {
		globalThis.fetch = makeMockFetch(
			new Response("event: ignored\n\n", {
				status: 200,
				headers: {
					"x-codex-primary-used-percent": "11",
					"x-codex-primary-window-minutes": "10080",
					"x-codex-primary-reset-at": "1775000000",
					"x-codex-secondary-used-percent": "4",
					"x-codex-secondary-window-minutes": "300",
					"x-codex-secondary-reset-at": "1774600000",
				},
			}),
		) as unknown as typeof fetch;

		const result = await fetchCodexUsageOnDemand(
			"test-token",
			"https://example.test/codex/responses",
		);

		expect(recorded).not.toBeNull();
		expect(recorded?.url).toBe("https://example.test/codex/responses");
		expect(recorded?.init.method).toBe("POST");

		const body = JSON.parse(recorded?.init.body as string);
		expect(body.stream).toBe(true);
		expect(body.store).toBe(false);
		expect(body.max_output_tokens).toBe(1);
		expect(body.reasoning?.effort).toBe("low");
		expect(body.input).toHaveLength(1);
		expect(body.input[0].role).toBe("user");

		const headersInit = recorded?.init.headers as Record<string, string>;
		const headers = new Headers(headersInit);
		expect(headers.get("Authorization")).toBe("Bearer test-token");
		expect(headers.get("Version")).toBe(CODEX_VERSION);
		expect(headers.get("Openai-Beta")).toBe("responses=experimental");
		expect(headers.get("User-Agent")).toContain(`codex-cli/${CODEX_VERSION}`);
		expect(headers.get("originator")).toBe("codex_cli_rs");
		expect(headers.get("Content-Type")).toBe("application/json");

		expect(result.data?.five_hour).toEqual({
			utilization: 4,
			resets_at: new Date(1774600000 * 1000).toISOString(),
		});
		expect(result.data?.seven_day).toEqual({
			utilization: 11,
			resets_at: new Date(1775000000 * 1000).toISOString(),
		});
		expect(result.response.status).toBe(200);
		expect(result.response.headers.get("x-codex-primary-reset-at")).toBe(
			"1775000000",
		);
		expect(recorded?.init.signal?.aborted).toBe(true);
	});

	it("uses the account-selected model and falls back on blank input", async () => {
		expect(CODEX_PING_MODEL).toBe("gpt-5.6-sol");
		expect(CODEX_PING_MODEL).not.toBe("gpt-5-codex");

		globalThis.fetch = makeMockFetch(
			new Response("event: ignored\n\n", { status: 200 }),
		) as unknown as typeof fetch;

		await fetchCodexUsageOnDemand(
			"test-token",
			"https://example.test/codex/responses",
			"gpt-5.4-mini",
		);
		expect(JSON.parse(recorded?.init.body as string).model).toBe(
			"gpt-5.4-mini",
		);

		await fetchCodexUsageOnDemand(
			"test-token",
			"https://example.test/codex/responses",
			"   ",
		);
		expect(JSON.parse(recorded?.init.body as string).model).toBe(
			CODEX_PING_MODEL,
		);
	});

	it("omits max_output_tokens for default subscription usage refreshes", async () => {
		globalThis.fetch = makeMockFetch(
			new Response("event: ignored\n\n", { status: 200 }),
		) as unknown as typeof fetch;

		await fetchCodexUsageOnDemand("test-token");

		expect(recorded?.url).toBe(CODEX_DEFAULT_ENDPOINT);
		const body = JSON.parse(recorded?.init.body as string);
		expect(body).not.toHaveProperty("max_output_tokens");
	});

	it("falls back from an invalid usage endpoint and applies subscription rules", async () => {
		globalThis.fetch = makeMockFetch(
			new Response("event: ignored\n\n", { status: 200 }),
		) as unknown as typeof fetch;

		await fetchCodexUsageOnDemand("test-token", "not-a-url");

		expect(recorded?.url).toBe(CODEX_DEFAULT_ENDPOINT);
		const body = JSON.parse(recorded?.init.body as string);
		expect(body).not.toHaveProperty("max_output_tokens");
	});

	it("preserves the response snapshot when body cancellation throws", async () => {
		const body = new ReadableStream({
			cancel() {
				throw new Error("cancel failed");
			},
		});
		globalThis.fetch = makeMockFetch(
			new Response(body, {
				status: 429,
				headers: {
					"x-codex-primary-used-percent": "100",
					"x-codex-primary-window-minutes": "300",
					"x-codex-primary-reset-at": "1775000000",
				},
			}),
		) as unknown as typeof fetch;

		const result = await fetchCodexUsageOnDemand(
			"test-token",
			"https://example.test/codex/responses",
		);

		expect(recorded?.init.signal?.aborted).toBe(true);
		expect(result.response.status).toBe(429);
		expect(result.response.headers.get("x-codex-primary-reset-at")).toBe(
			"1775000000",
		);
		expect(result.data?.five_hour.utilization).toBe(100);
	});

	it("aborts a pending usage refresh when the request timeout fires", async () => {
		const originalSetTimeout = globalThis.setTimeout;
		const originalClearTimeout = globalThis.clearTimeout;
		let timeoutCallback: (() => void) | null = null;
		let observedSignal: AbortSignal | null = null;
		let clearTimeoutCalls = 0;

		globalThis.setTimeout = ((callback: (...args: unknown[]) => void) => {
			timeoutCallback = () => callback();
			return 1 as unknown as ReturnType<typeof setTimeout>;
		}) as typeof setTimeout;
		globalThis.clearTimeout = (() => {
			clearTimeoutCalls += 1;
		}) as typeof clearTimeout;
		globalThis.fetch = (async (
			input: RequestInfo | URL,
			init?: RequestInit,
		) => {
			recorded = { url: String(input), init: init ?? {} };
			observedSignal = init?.signal ?? null;
			return await new Promise<Response>((_resolve, reject) => {
				observedSignal?.addEventListener(
					"abort",
					() =>
						reject(
							new DOMException("The operation was aborted.", "AbortError"),
						),
					{ once: true },
				);
			});
		}) as typeof fetch;

		try {
			const pending = fetchCodexUsageOnDemand("test-token");
			expect(timeoutCallback).not.toBeNull();
			timeoutCallback?.();

			await expect(pending).rejects.toMatchObject({ name: "AbortError" });
			expect(observedSignal?.aborted).toBe(true);
			expect(clearTimeoutCalls).toBe(1);
		} finally {
			globalThis.setTimeout = originalSetTimeout;
			globalThis.clearTimeout = originalClearTimeout;
		}
	});

	it("aborts before cancelling the body and preserves the response snapshot", async () => {
		let cancelCalled = 0;
		let signalWasAbortedDuringCancel = false;
		const body = new ReadableStream({
			cancel() {
				cancelCalled += 1;
				signalWasAbortedDuringCancel = recorded?.init.signal?.aborted === true;
			},
		});
		globalThis.fetch = makeMockFetch(
			new Response(body, {
				status: 202,
				headers: {
					"x-codex-primary-used-percent": "42",
					"x-codex-primary-window-minutes": "300",
					"x-codex-primary-reset-at": "1775000000",
				},
			}),
		) as unknown as typeof fetch;

		const result = await fetchCodexUsageOnDemand("test-token");

		expect(cancelCalled).toBe(1);
		expect(signalWasAbortedDuringCancel).toBe(true);
		expect(recorded?.init.signal?.aborted).toBe(true);
		expect(result.response.status).toBe(202);
		expect(result.response.headers.get("x-codex-primary-reset-at")).toBe(
			"1775000000",
		);
		expect(result.data?.five_hour.utilization).toBe(42);
	});

	it("returns null data when no Codex usage headers are present", async () => {
		globalThis.fetch = makeMockFetch(
			new Response("event: ignored\n\n", { status: 200 }),
		) as unknown as typeof fetch;

		const result = await fetchCodexUsageOnDemand(
			"test-token",
			"https://example.test/codex/responses",
		);

		expect(result.data).toBeNull();
		expect(result.response.status).toBe(200);
	});

	it("preserves headers and status on a 429 so callers can persist rate_limit_reset", async () => {
		globalThis.fetch = makeMockFetch(
			new Response("rate limited", {
				status: 429,
				headers: {
					"x-codex-primary-used-percent": "100",
					"x-codex-primary-window-minutes": "300",
					"x-codex-primary-reset-at": "1775000000",
					"x-codex-secondary-used-percent": "82",
					"x-codex-secondary-window-minutes": "10080",
					"x-codex-secondary-reset-at": "1774700000",
				},
			}),
		) as unknown as typeof fetch;

		const result = await fetchCodexUsageOnDemand(
			"test-token",
			"https://example.test/codex/responses",
		);

		expect(result.response.status).toBe(429);
		expect(result.data?.five_hour.utilization).toBe(100);
		expect(result.data?.five_hour.resets_at).toBe(
			new Date(1775000000 * 1000).toISOString(),
		);
		expect(result.response.headers.get("x-codex-primary-reset-at")).toBe(
			"1775000000",
		);
	});

	it("rejects an empty access token before issuing a request", async () => {
		let called = false;
		globalThis.fetch = (async () => {
			called = true;
			return new Response(null, { status: 200 });
		}) as unknown as typeof fetch;

		await expect(fetchCodexUsageOnDemand("")).rejects.toThrow(
			/non-empty access token/,
		);
		expect(called).toBe(false);
	});
});

describe("CodexProvider.observeUpstream", () => {
	const previousDiagnosticsEnv = process.env[CODEX_CACHE_DIAGNOSTICS_ENV];

	afterEach(() => {
		if (previousDiagnosticsEnv === undefined) {
			delete process.env[CODEX_CACHE_DIAGNOSTICS_ENV];
		} else {
			process.env[CODEX_CACHE_DIAGNOSTICS_ENV] = previousDiagnosticsEnv;
		}
	});

	function makeWireRequest(): Request {
		return new Request("https://chatgpt.com/backend-api/codex/responses", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "gpt-5.4",
				input: [{ type: "message", role: "user", content: "hi" }],
			}),
		});
	}

	it("is observational-only: undefined when diagnostics are disabled (default)", async () => {
		delete process.env[CODEX_CACHE_DIAGNOSTICS_ENV];
		const provider = new CodexProvider();
		const request = makeWireRequest();
		const observation = await provider.observeUpstream?.(request, {
			requestId: "req-1",
			account: null,
			sourceBody: await request.clone().arrayBuffer(),
			sourceHeaders: new Headers(),
			nativeResponses: false,
			signal: new AbortController().signal,
		});
		expect(observation).toBeUndefined();
	});

	it("does not observe GET requests even when diagnostics are enabled", async () => {
		process.env[CODEX_CACHE_DIAGNOSTICS_ENV] = "1";
		const provider = new CodexProvider();
		const request = new Request(
			"https://chatgpt.com/backend-api/codex/models",
			{ method: "GET" },
		);
		const observation = await provider.observeUpstream?.(request, {
			requestId: "req-2",
			account: null,
			sourceBody: null,
			sourceHeaders: new Headers(),
			nativeResponses: false,
			signal: new AbortController().signal,
		});
		expect(observation).toBeUndefined();
	});

	it("returns an observation handle that passes a non-ok response through unmodified (identity) when diagnostics are enabled", async () => {
		process.env[CODEX_CACHE_DIAGNOSTICS_ENV] = "1";
		const provider = new CodexProvider();
		const request = makeWireRequest();
		const observation = await provider.observeUpstream?.(request, {
			requestId: "req-3",
			account: null,
			sourceBody: await request.clone().arrayBuffer(),
			sourceHeaders: new Headers(),
			nativeResponses: false,
			signal: new AbortController().signal,
		});
		expect(observation).toBeDefined();
		expect(observation?.response).toBeFunction();
		expect(observation?.error).toBeFunction();

		// A non-ok upstream response is diagnostics-inert: returned by identity,
		// never re-wrapped or consumed, so a caller's error-handling path (which
		// may itself read the body) is never disturbed by the observer.
		const upstreamErrorResponse = new Response("boom", { status: 500 });
		const passedThrough = observation?.response(upstreamErrorResponse);
		expect(passedThrough).toBe(upstreamErrorResponse);

		// Must never throw into the caller's request path, even on a transport
		// failure it merely observed.
		expect(() => observation?.error(new Error("upstream boom"))).not.toThrow();
	});

	it("preserves an ok response's body content byte-for-byte when diagnostics are enabled", async () => {
		process.env[CODEX_CACHE_DIAGNOSTICS_ENV] = "1";
		const provider = new CodexProvider();
		const request = makeWireRequest();
		const observation = await provider.observeUpstream?.(request, {
			requestId: "req-4",
			account: null,
			sourceBody: await request.clone().arrayBuffer(),
			sourceHeaders: new Headers(),
			nativeResponses: false,
			signal: new AbortController().signal,
		});
		expect(observation).toBeDefined();

		const upstreamResponse = new Response('{"ok":true}', {
			status: 200,
			headers: { "content-type": "application/json" },
		});
		const observed = observation?.response(upstreamResponse);
		expect(observed?.status).toBe(200);
		const text = await observed?.text();
		expect(text).toBe('{"ok":true}');
	});
});

describe("CodexProvider.observeRequest", () => {
	const previousDiagnosticsEnv = process.env[CODEX_CACHE_DIAGNOSTICS_ENV];

	afterEach(() => {
		if (previousDiagnosticsEnv === undefined) {
			delete process.env[CODEX_CACHE_DIAGNOSTICS_ENV];
		} else {
			process.env[CODEX_CACHE_DIAGNOSTICS_ENV] = previousDiagnosticsEnv;
		}
	});

	it("is observational-only: undefined when diagnostics are disabled (default)", () => {
		delete process.env[CODEX_CACHE_DIAGNOSTICS_ENV];
		const provider = new CodexProvider();
		const observation = provider.observeRequest?.(new Headers(), false);
		expect(observation).toBeUndefined();
	});

	it("returns an observation handle with bindRequestId/response/error when diagnostics are enabled", () => {
		process.env[CODEX_CACHE_DIAGNOSTICS_ENV] = "1";
		const provider = new CodexProvider();
		const observation = provider.observeRequest?.(new Headers(), false);
		expect(observation).toBeDefined();
		expect(observation?.bindRequestId).toBeFunction();
		expect(observation?.response).toBeFunction();
		expect(observation?.error).toBeFunction();
	});

	it("passes a response through unmodified (identity), even a refusal response", () => {
		process.env[CODEX_CACHE_DIAGNOSTICS_ENV] = "1";
		const provider = new CodexProvider();
		const observation = provider.observeRequest?.(new Headers(), false);
		const refusalResponse = new Response("refused", {
			status: 503,
			headers: { "x-hov-router-pool-status": "exhausted" },
		});
		const observed = observation?.response(refusalResponse);
		expect(observed).toBe(refusalResponse);
	});

	it("reports refusal_reason: pool_exhausted only when the pool-status header says exhausted", () => {
		process.env[CODEX_CACHE_DIAGNOSTICS_ENV] = "1";
		const provider = new CodexProvider();
		const lifecycleEvents: Array<Record<string, unknown>> = [];
		const handler = (event: { msg: string; data?: unknown }) => {
			if (event.msg === "Codex cache observation lifecycle") {
				lifecycleEvents.push(event.data as Record<string, unknown>);
			}
		};
		logBus.on("log", handler);
		try {
			const exhausted = provider.observeRequest?.(new Headers(), false);
			exhausted?.response(
				new Response(null, {
					status: 503,
					headers: { "x-hov-router-pool-status": "exhausted" },
				}),
			);

			const notExhausted = provider.observeRequest?.(new Headers(), false);
			notExhausted?.response(new Response(null, { status: 200 }));

			const headerEvents = lifecycleEvents.filter(
				(e) => e.event === "request_headers",
			);
			expect(headerEvents).toHaveLength(2);
			expect(headerEvents[0]?.refusal_reason).toBe("pool_exhausted");
			expect(headerEvents[0]?.status_code).toBe(503);
			expect(headerEvents[1]?.refusal_reason).toBeNull();
			expect(headerEvents[1]?.status_code).toBe(200);
		} finally {
			logBus.off("log", handler);
		}
	});

	it("never throws from bindRequestId or error(), even with unusual input", () => {
		process.env[CODEX_CACHE_DIAGNOSTICS_ENV] = "1";
		const provider = new CodexProvider();
		const observation = provider.observeRequest?.(new Headers(), true);
		expect(() => observation?.bindRequestId("req-1")).not.toThrow();
		expect(() => observation?.error(new Error("local refusal"))).not.toThrow();
	});
});
