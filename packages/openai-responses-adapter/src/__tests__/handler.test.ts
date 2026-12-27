import { describe, expect, it, test } from "bun:test";
import * as zlib from "node:zlib";
import { handleResponsesRequest } from "../handler";
import {
	MAX_RESPONSES_CONTENT_PARTS,
	MAX_RESPONSES_INPUT_ITEMS,
	MAX_RESPONSES_TOOLS,
} from "../request-limits";
import type { HandleProxyFn } from "../types";

const ANTHROPIC_MESSAGE_BODY = JSON.stringify({
	id: "msg_1",
	type: "message",
	role: "assistant",
	model: "claude-haiku-4-5",
	content: [{ type: "text", text: "Hello" }],
	stop_reason: "end_turn",
	stop_sequence: null,
	usage: { input_tokens: 10, output_tokens: 5 },
});

describe("handleResponsesRequest", () => {
	// Responses-API clients (Codex CLI and other OpenAI SDK harnesses) are not
	// Claude Code, so their traffic must never reach a Claude subscription login.
	// The account selector enforces this only because the adapter stamps the
	// exclusion on every forwarded request; this pins that stamp.
	it.each([
		["/v1/responses", "gpt-6-astra", null],
		["/v1/responses", "claude-sonnet-5-5", null],
		["/v1/responses/compact", "gpt-6-astra", null],
		["/v1/responses/compact", "claude-opus-5-5", null],
		["/v1/responses", "gpt-6-astra", "codex"],
		["/v1/responses", "claude-sonnet-5-5", ""],
	])("excludes Anthropic logins on %s for %s (client sent %p)", async (path, model, clientValue) => {
		const header = "x-hov-router-exclude-providers";
		let forwardedHeaders: Headers | undefined;
		const mockHandleProxy: HandleProxyFn = async (request) => {
			forwardedHeaders = request.headers;
			return new Response(ANTHROPIC_MESSAGE_BODY, {
				headers: { "content-type": "application/json" },
			});
		};
		const headers: Record<string, string> = {
			"content-type": "application/json",
		};
		if (clientValue !== null) headers[header] = clientValue;
		const request = new Request(`http://localhost${path}`, {
			method: "POST",
			headers,
			body: JSON.stringify({ model, input: "hello" }),
		});

		const response = await handleResponsesRequest(
			request,
			new URL(request.url),
			mockHandleProxy,
			{},
		);

		expect(response.status).toBe(200);
		expect(forwardedHeaders?.get(header)).toBe("anthropic-oauth");
	});

	it.each([
		"process-secret",
		"",
		undefined,
	])("overwrites a client-supplied adapter marker with the process secret %s", async (internalProbeSecret) => {
		const marker = "x-hov-router-responses-adapter-secret";
		let forwardedHeaders: Headers | undefined;
		const mockHandleProxy: HandleProxyFn = async (request) => {
			forwardedHeaders = request.headers;
			return new Response(ANTHROPIC_MESSAGE_BODY, {
				headers: { "content-type": "application/json" },
			});
		};
		const request = new Request("http://localhost/v1/responses", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				[marker]: "client-forgery",
			},
			body: JSON.stringify({ model: "gpt-6-astra", input: "hello" }),
		});

		const response = await handleResponsesRequest(
			request,
			new URL(request.url),
			mockHandleProxy,
			{ internalProbeSecret },
		);

		expect(response.status).toBe(200);
		expect(forwardedHeaders?.get(marker)).toBe(internalProbeSecret ?? "");
	});

	test("Test 1: invalid request (no input field) → 400", async () => {
		const mockHandleProxy: HandleProxyFn = async () =>
			new Response("should not be called", { status: 200 });

		const req = new Request("http://localhost/v1/responses", {
			method: "POST",
			body: JSON.stringify({ model: "claude-haiku-4-5" }), // no input
			headers: { "Content-Type": "application/json" },
		});

		const resp = await handleResponsesRequest(
			req,
			new URL(req.url),
			mockHandleProxy,
			{},
		);
		expect(resp.status).toBe(400);

		const body = await resp.json();
		expect(body.type).toBe("error");
		expect(body.error.type).toBe("invalid_request_error");
	});

	describe("model type guard", () => {
		const post = (payload: Record<string, unknown>) => {
			let called = false;
			const mockHandleProxy: HandleProxyFn = async () => {
				called = true;
				return new Response(ANTHROPIC_MESSAGE_BODY, {
					headers: { "content-type": "application/json" },
				});
			};
			const req = new Request("http://localhost/v1/responses", {
				method: "POST",
				body: JSON.stringify(payload),
				headers: { "Content-Type": "application/json" },
			});
			return handleResponsesRequest(
				req,
				new URL(req.url),
				mockHandleProxy,
				{},
			).then((resp) => ({ resp, called: () => called }));
		};

		it.each([
			["number", 123],
			["object", { id: "gpt-6" }],
			["array", ["gpt-6"]],
			["boolean", true],
			["null", null],
		])("rejects a %s model with 400 invalid_request_error", async (_n, model) => {
			const { resp, called } = await post({ model, input: "hello" });
			expect(resp.status).toBe(400);
			const body = await resp.json();
			expect(body.type).toBe("error");
			expect(body.error.type).toBe("invalid_request_error");
			expect(called()).toBe(false);
		});

		it("still accepts a string model", async () => {
			const { resp } = await post({
				model: "claude-haiku-4-5",
				input: "hello",
			});
			expect(resp.status).toBe(200);
		});
	});

	test("Test 2: non-streaming path → calls handleProxy with /v1/messages, returns translated response", async () => {
		let capturedPath = "";

		const mockHandleProxy: HandleProxyFn = async (_req, url) => {
			capturedPath = url.pathname;
			return new Response(ANTHROPIC_MESSAGE_BODY, {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		};

		const req = new Request("http://localhost/v1/responses", {
			method: "POST",
			body: JSON.stringify({
				model: "claude-haiku-4-5",
				input: [
					{
						type: "message",
						role: "user",
						content: [{ type: "input_text", text: "Hi" }],
					},
				],
				stream: false,
			}),
			headers: { "Content-Type": "application/json" },
		});

		const resp = await handleResponsesRequest(
			req,
			new URL(req.url),
			mockHandleProxy,
			{},
		);

		expect(capturedPath).toBe("/v1/messages");
		expect(resp.status).toBe(200);

		const body = await resp.json();
		expect(body.object).toBe("response");
		expect(Array.isArray(body.output)).toBe(true);
		expect(body.output[0].type).toBe("message");
	});

	test("preserves additional_tools in the private Codex passthrough carrier", async () => {
		let forwardedBody: Record<string, unknown> | null = null;
		const mockHandleProxy: HandleProxyFn = async (request) => {
			forwardedBody = (await request.json()) as Record<string, unknown>;
			return new Response(ANTHROPIC_MESSAGE_BODY, {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		};
		const additionalTools = {
			type: "additional_tools",
			tools: [{ type: "computer_use_preview" }],
		};
		const request = new Request("http://localhost/v1/responses", {
			method: "POST",
			body: JSON.stringify({
				model: "gpt-5.4-mini",
				input: [
					{
						type: "message",
						role: "user",
						content: [{ type: "input_text", text: "Use the supplied tools" }],
					},
					additionalTools,
				],
				stream: false,
			}),
			headers: { "Content-Type": "application/json" },
		});

		const response = await handleResponsesRequest(
			request,
			new URL(request.url),
			mockHandleProxy,
			{},
		);

		expect(response.status).toBe(200);
		expect(forwardedBody).toMatchObject({
			__hov_router_codex_passthrough: {
				additional_tools: [additionalTools],
			},
		});
	});

	describe("Codex CLI history and controls", () => {
		const carrierFor = async (
			body: Record<string, unknown>,
			options?: { requestBodyLimit?: number },
		) => {
			let forwarded: Record<string, unknown> = {};
			const response = await handleResponsesRequest(
				new Request("http://localhost/v1/responses", {
					method: "POST",
					body: JSON.stringify({ model: "gpt-6-astra", ...body }),
					headers: { "Content-Type": "application/json" },
				}),
				new URL("http://localhost/v1/responses"),
				async (request) => {
					forwarded = (await request.json()) as Record<string, unknown>;
					return new Response(ANTHROPIC_MESSAGE_BODY, {
						headers: { "Content-Type": "application/json" },
					});
				},
				{},
				undefined,
				undefined,
				options,
			);
			expect(response.status).toBe(200);
			return forwarded.__hov_router_codex_passthrough as Record<
				string,
				unknown
			>;
		};
		const user = {
			type: "message",
			role: "user",
			content: [{ type: "input_text", text: "Hi" }],
		};
		const additionalTools = {
			type: "additional_tools",
			role: "developer",
			tools: [{ type: "custom", name: "exec" }],
		};
		const reasoning = {
			type: "reasoning",
			id: "rs_1",
			summary: [],
			encrypted_content: "cipher",
		};

		test("carries the input untouched when the client gets Codex's own frames back", async () => {
			const input = [additionalTools, user, reasoning];

			expect((await carrierFor({ input })).input).toEqual(input);
			expect(
				(
					await carrierFor({
						input: [user],
						instructions: "You are Codex.",
						tools: [{ type: "custom", name: "exec" }],
					})
				).input,
			).toEqual([user]);
		});

		// Codex takes these shapes only from the translation, which supplies
		// instructions and folds system messages into them.
		test.each([
			[
				"gets translated frames",
				{
					input: [user],
					instructions: "Be brief.",
					tools: [{ type: "function", name: "lookup", parameters: {} }],
				},
			],
			[
				"sends no instructions",
				{ input: [user], tools: [{ type: "web_search" }] },
			],
			[
				"sends a system message",
				{
					input: [{ ...user, role: "system" }, user],
					instructions: "Be brief.",
					tools: [{ type: "web_search" }],
				},
			],
		])("leaves a client that %s on the translated history", async (_, body) => {
			const carrier = await carrierFor({
				...body,
				service_tier: "auto",
				text: { verbosity: "low" },
			});

			expect(carrier).not.toHaveProperty("input");
			expect(carrier).not.toHaveProperty("service_tier");
			expect(carrier.text).toEqual({ verbosity: "low" });
		});

		test("falls back to the translated history when both copies do not fit", async () => {
			const long = {
				...user,
				content: [{ type: "input_text", text: "x".repeat(3000) }],
			};

			const carrier = await carrierFor(
				{ input: [additionalTools, long] },
				{ requestBodyLimit: 5000 },
			);

			expect(carrier).not.toHaveProperty("input");
			expect(carrier.additional_tools).toEqual([additionalTools]);
		});

		test("carries text, service tier and instructions", async () => {
			const controls = {
				text: { verbosity: "medium" },
				service_tier: "priority",
				instructions: "Be brief.",
			};

			expect(
				await carrierFor({ input: [additionalTools, user], ...controls }),
			).toMatchObject(controls);
		});
	});

	test("carries the KTD6 response-id continuation opt-in into the private Codex passthrough carrier when the exact header value is present", async () => {
		let forwardedBody: Record<string, unknown> | null = null;
		const mockHandleProxy: HandleProxyFn = async (request) => {
			forwardedBody = (await request.json()) as Record<string, unknown>;
			return new Response(ANTHROPIC_MESSAGE_BODY, {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		};
		const makeReq = (headerValue: string | undefined) =>
			new Request("http://localhost/v1/responses", {
				method: "POST",
				body: JSON.stringify({
					model: "gpt-5.4-mini",
					input: [
						{
							type: "message",
							role: "user",
							content: [{ type: "input_text", text: "Hi" }],
						},
					],
					stream: false,
				}),
				headers: {
					"Content-Type": "application/json",
					...(headerValue !== undefined
						? { "x-hov-router-codex-continuation": headerValue }
						: {}),
				},
			});

		const optedIn = makeReq("previous_response_id");
		await handleResponsesRequest(
			optedIn,
			new URL(optedIn.url),
			mockHandleProxy,
			{},
		);
		expect(
			(
				forwardedBody?.__hov_router_codex_passthrough as
					| Record<string, unknown>
					| undefined
			)?.continuation_strategy,
		).toBe("previous_response_id");

		// Any other value, or a missing header, must never set the flag: this
		// is a client-facing opt-in only, not a default-on behavior change.
		forwardedBody = null;
		const wrongValue = makeReq("something-else");
		await handleResponsesRequest(
			wrongValue,
			new URL(wrongValue.url),
			mockHandleProxy,
			{},
		);
		expect(
			(
				forwardedBody?.__hov_router_codex_passthrough as
					| Record<string, unknown>
					| undefined
			)?.continuation_strategy,
		).toBeUndefined();

		forwardedBody = null;
		const absent = makeReq(undefined);
		await handleResponsesRequest(
			absent,
			new URL(absent.url),
			mockHandleProxy,
			{},
		);
		expect(
			(
				forwardedBody?.__hov_router_codex_passthrough as
					| Record<string, unknown>
					| undefined
			)?.continuation_strategy,
		).toBeUndefined();
	});

	test("surfaces a privacy-safe Codex CLI session identity as metadata.user_id", async () => {
		let forwardedBody: Record<string, unknown> | null = null;
		const mockHandleProxy: HandleProxyFn = async (req2) => {
			forwardedBody = (await req2.json()) as Record<string, unknown>;
			return new Response(ANTHROPIC_MESSAGE_BODY, {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		};

		const makeReq = (extra: Record<string, unknown>) =>
			new Request("http://localhost/v1/responses", {
				method: "POST",
				body: JSON.stringify({
					model: "claude-haiku-4-5",
					input: [
						{
							type: "message",
							role: "user",
							content: [{ type: "input_text", text: "Hi" }],
						},
					],
					stream: false,
					...extra,
				}),
				headers: { "Content-Type": "application/json" },
			});

		// prompt_cache_key is Codex CLI's stable conversation identity; without
		// surfacing it, /v1/responses traffic is anonymous to the session
		// governor and load-balancer session affinity.
		const req = makeReq({ prompt_cache_key: "conv-abc123" });
		await handleResponsesRequest(req, new URL(req.url), mockHandleProxy, {});
		const forwardedUserId = (
			forwardedBody as unknown as { metadata?: { user_id?: string } }
		)?.metadata?.user_id;
		expect(forwardedUserId).not.toContain("conv-abc123");
		expect(JSON.parse(forwardedUserId ?? "{}").session_id).toMatch(
			/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
		);

		// Without any identity the body stays metadata-free (anonymous).
		const anonReq = makeReq({});
		await handleResponsesRequest(
			anonReq,
			new URL(anonReq.url),
			mockHandleProxy,
			{},
		);
		expect(
			(forwardedBody as unknown as { metadata?: unknown })?.metadata,
		).toBeUndefined();
	});

	test("Test 3: error passthrough → if handleProxy returns 429, handler returns 429", async () => {
		const mockHandleProxy: HandleProxyFn = async () =>
			new Response("rate limited", { status: 429 });

		const req = new Request("http://localhost/v1/responses", {
			method: "POST",
			body: JSON.stringify({
				model: "claude-haiku-4-5",
				input: [
					{
						type: "message",
						role: "user",
						content: [{ type: "input_text", text: "Hi" }],
					},
				],
			}),
			headers: { "Content-Type": "application/json" },
		});

		const resp = await handleResponsesRequest(
			req,
			new URL(req.url),
			mockHandleProxy,
			{},
		);
		expect(resp.status).toBe(429);
	});

	describe("upstream rejection without a content-type (#324)", () => {
		const post = (upstream: Response) => {
			const req = new Request("http://localhost/v1/responses", {
				method: "POST",
				body: JSON.stringify({ model: "gpt-6-astra", input: "hello" }),
				headers: { "Content-Type": "application/json" },
			});
			return handleResponsesRequest(
				req,
				new URL(req.url),
				async () => upstream,
				{},
			);
		};

		test("relays the provider's message, type, code and param", async () => {
			const upstream = new Response(
				JSON.stringify({
					error: {
						message: "Unsupported value: 'instructions' is not supported.",
						type: "invalid_request_error",
						param: "instructions",
						code: "unsupported_value",
					},
				}),
				{ status: 400 },
			);
			upstream.headers.delete("content-type");
			expect(upstream.headers.get("content-type")).toBeNull();

			const resp = await post(upstream);

			expect(resp.status).toBe(400);
			const body = (await resp.json()) as { error: Record<string, unknown> };
			expect(body.error).toEqual({
				message: "Unsupported value: 'instructions' is not supported.",
				type: "invalid_request_error",
				param: "instructions",
				code: "unsupported_value",
			});
		});

		test("still answers Unknown error for a body that is not an error envelope", async () => {
			for (const text of ["upstream down", '{"error":"flat"}', "[]"]) {
				const resp = await post(new Response(text, { status: 502 }));
				expect(resp.status).toBe(502);
				const body = (await resp.json()) as { error: Record<string, unknown> };
				expect(body.error).toEqual({
					message: "Unknown error",
					type: "api_error",
					code: "api_error",
				});
			}
		});
	});

	describe("a route whose accounts have spent their usage", () => {
		const refuse = async (
			error: Record<string, unknown>,
			headers: Record<string, string> = {
				"x-hov-router-force-route": "unavailable",
			},
		) => {
			const response = await handleResponsesRequest(
				new Request("http://localhost/v1/responses", {
					method: "POST",
					body: JSON.stringify({ model: "gpt-6-astra", input: "Hi" }),
					headers: { "Content-Type": "application/json" },
				}),
				new URL("http://localhost/v1/responses"),
				async () =>
					new Response(
						JSON.stringify({
							error: {
								type: "force_route_unavailable",
								reason: "account_capacity_exhausted",
								message: "Its usage limit resets later",
								...error,
							},
						}),
						{ status: 503, headers },
					),
				{},
			);
			return {
				status: response.status,
				error: ((await response.json()) as { error: Record<string, unknown> })
					.error,
			};
		};
		const inOneDay = () => Math.floor(Date.now() / 1000) + 86_400;

		// The last account ran out during this request. Codex CLI obeys Retry-After,
		// so passing on this 503 leaves the turn silent until the hour is up.
		test("is answered the same way when this request spent the last account", async () => {
			const resetsAt = inOneDay();
			const { status, error } = await refuse(
				{ type: "pool_exhausted", code: "pool_exhausted", resets_at: resetsAt },
				{
					"retry-after": "3600",
					"x-hov-router-pool-status": "exhausted",
					"x-hov-router-recovery-scope": "pool",
				},
			);

			expect(status).toBe(429);
			expect(error).toMatchObject({
				type: "usage_limit_reached",
				resets_at: resetsAt,
			});
		});

		// Codex CLI ends the turn and shows the reset time only for this exact
		// answer; it sends the same request 30 times against a 503.
		test("is answered as the usage limit Codex CLI recognises", async () => {
			const resetsAt = inOneDay();
			const { status, error } = await refuse({ resets_at: resetsAt });

			expect(status).toBe(429);
			expect(error).toMatchObject({
				type: "usage_limit_reached",
				code: "usage_limit_reached",
				resets_at: resetsAt,
				message: "Its usage limit resets later",
			});
		});

		test("stays a 503 when no account states a reset", async () => {
			const { status, error } = await refuse({});

			expect(status).toBe(503);
			expect(error.type).toBe("force_route_unavailable");
		});

		test("stays a 503 when the client's own retries can reach the reset", async () => {
			const { status } = await refuse({
				resets_at: Math.floor(Date.now() / 1000) + 60,
			});

			expect(status).toBe(503);
		});

		test("does not take the shape from a response the router did not mark", async () => {
			const { status } = await refuse({ resets_at: inOneDay() }, {});

			expect(status).toBe(503);
		});
	});

	test("preserves stable routing error codes and only finite pool recovery headers", async () => {
		const request = () =>
			new Request("http://localhost/v1/responses", {
				method: "POST",
				body: JSON.stringify({
					model: "claude-fable-4-5",
					input: "Hi",
				}),
				headers: { "Content-Type": "application/json" },
			});

		const poolResp = await handleResponsesRequest(
			request(),
			new URL("http://localhost/v1/responses"),
			async () =>
				new Response(
					JSON.stringify({
						type: "error",
						error: {
							type: "pool_exhausted",
							code: "pool_exhausted",
							message: "Temporarily unavailable",
							next_available_at: "2026-07-17T12:01:00.000Z",
						},
					}),
					{
						status: 503,
						headers: {
							"content-type": "application/json",
							"retry-after": "60",
							"x-hov-router-pool-status": "exhausted",
							"x-hov-router-recovery-scope": "pool",
						},
					},
				),
			{},
		);
		const poolBody = (await poolResp.json()) as {
			error: { type: string; code: string };
		};
		expect(poolBody.error.type).toBe("pool_exhausted");
		expect(poolBody.error.code).toBe("pool_exhausted");
		expect(poolResp.headers.get("retry-after")).toBe("60");
		expect(poolResp.headers.get("x-hov-router-pool-status")).toBe("exhausted");
		expect(poolResp.headers.get("x-hov-router-recovery-scope")).toBe("pool");

		const modelResp = await handleResponsesRequest(
			request(),
			new URL("http://localhost/v1/responses"),
			async () =>
				new Response(
					JSON.stringify({
						type: "error",
						error: {
							type: "service_unavailable",
							code: "model_pool_exhausted",
							message: "Fable exhausted",
						},
					}),
					{
						status: 503,
						headers: {
							"content-type": "application/json",
							// The proxy's reserved marker pair makes this finite
							// request-compatible model-pool recovery authoritative.
							"retry-after": "60",
							"x-hov-router-pool-status": "exhausted",
							"x-hov-router-recovery-scope": "model",
						},
					},
				),
			{},
		);
		const modelBody = (await modelResp.json()) as {
			error: { type: string; code: string };
		};
		expect(modelBody.error.type).toBe("service_unavailable");
		expect(modelBody.error.code).toBe("model_pool_exhausted");
		expect(modelResp.headers.get("retry-after")).toBe("60");
		expect(modelResp.headers.get("x-hov-router-pool-status")).toBe("exhausted");
		expect(modelResp.headers.get("x-hov-router-recovery-scope")).toBe("model");

		for (const { code, headers: invalidHeaders } of [
			{
				code: "model_pool_exhausted",
				headers: {
					"retry-after": "0",
					"x-hov-router-pool-status": "exhausted",
					"x-hov-router-recovery-scope": "model",
				},
			},
			{ code: "model_pool_exhausted", headers: { "retry-after": "60" } },
			{
				code: "model_pool_exhausted",
				headers: {
					"x-hov-router-pool-status": "exhausted",
					"x-hov-router-recovery-scope": "model",
				},
			},
			{
				code: "model_pool_exhausted",
				headers: {
					"retry-after": "60",
					"x-hov-router-pool-status": "exhausted",
					"x-hov-router-recovery-scope": "pool",
				},
			},
			{
				code: "model_pool_exhausted",
				headers: {
					"retry-after": "01",
					"x-hov-router-pool-status": "exhausted",
					"x-hov-router-recovery-scope": "model",
				},
			},
			{
				code: "model_pool_exhausted",
				headers: {
					"retry-after": "9007199254741",
					"x-hov-router-pool-status": "exhausted",
					"x-hov-router-recovery-scope": "model",
				},
			},
			{
				code: "route_unavailable",
				headers: {
					"retry-after": "60",
					"x-hov-router-pool-status": "exhausted",
					"x-hov-router-recovery-scope": "model",
				},
			},
		]) {
			const invalidModelResp = await handleResponsesRequest(
				request(),
				new URL("http://localhost/v1/responses"),
				async () =>
					new Response(
						JSON.stringify({
							type: "error",
							error: {
								type: "service_unavailable",
								code,
								message: "Fable exhausted",
							},
						}),
						{ status: 503, headers: invalidHeaders },
					),
				{},
			);
			expect(invalidModelResp.headers.get("retry-after")).toBeNull();
			expect(
				invalidModelResp.headers.get("x-hov-router-pool-status"),
			).toBeNull();
			expect(
				invalidModelResp.headers.get("x-hov-router-recovery-scope"),
			).toBeNull();
		}

		const non503 = await handleResponsesRequest(
			request(),
			new URL("http://localhost/v1/responses"),
			async () =>
				new Response(
					JSON.stringify({
						error: {
							type: "service_unavailable",
							code: "model_pool_exhausted",
							message: "not a retryable terminal",
						},
					}),
					{
						status: 429,
						headers: {
							"content-type": "application/json",
							"retry-after": "60",
							"x-hov-router-pool-status": "exhausted",
							"x-hov-router-recovery-scope": "model",
						},
					},
				),
			{},
		);
		expect(non503.headers.get("retry-after")).toBeNull();
		expect(non503.headers.get("x-hov-router-pool-status")).toBeNull();
		expect(non503.headers.get("x-hov-router-recovery-scope")).toBeNull();
	});

	test("Test 4: streaming path → returns a text/event-stream response", async () => {
		const sseBody =
			"event: message_start\ndata: " +
			JSON.stringify({
				type: "message_start",
				message: {
					id: "msg_1",
					type: "message",
					role: "assistant",
					model: "claude-haiku-4-5",
					content: [],
					stop_reason: null,
					stop_sequence: null,
					usage: { input_tokens: 10, output_tokens: 0 },
				},
			}) +
			"\n\n" +
			"event: content_block_start\ndata: " +
			JSON.stringify({
				type: "content_block_start",
				index: 0,
				content_block: { type: "text", text: "" },
			}) +
			"\n\n" +
			"event: content_block_delta\ndata: " +
			JSON.stringify({
				type: "content_block_delta",
				index: 0,
				delta: { type: "text_delta", text: "Hello" },
			}) +
			"\n\n" +
			"event: content_block_stop\ndata: " +
			JSON.stringify({
				type: "content_block_stop",
				index: 0,
			}) +
			"\n\n" +
			"event: message_delta\ndata: " +
			JSON.stringify({
				type: "message_delta",
				delta: { stop_reason: "end_turn", stop_sequence: null },
				usage: { output_tokens: 5 },
			}) +
			"\n\n" +
			"event: message_stop\ndata: " +
			JSON.stringify({ type: "message_stop" }) +
			"\n\n";

		const mockHandleProxy: HandleProxyFn = async () =>
			new Response(sseBody, {
				status: 200,
				headers: { "Content-Type": "text/event-stream" },
			});

		const req = new Request("http://localhost/v1/responses", {
			method: "POST",
			body: JSON.stringify({
				model: "claude-haiku-4-5",
				input: [
					{
						type: "message",
						role: "user",
						content: [{ type: "input_text", text: "Hi" }],
					},
				],
				stream: true,
			}),
			headers: { "Content-Type": "application/json" },
		});

		const resp = await handleResponsesRequest(
			req,
			new URL(req.url),
			mockHandleProxy,
			{},
		);
		expect(resp.headers.get("content-type")).toContain("text/event-stream");

		// Read body and verify the translation actually ran
		const rawBody = await resp.text();
		expect(rawBody).toContain("response.created");
		expect(rawBody).toContain("response.completed");
	});

	test("streaming custom-tool-call response passes native Responses SSE through unchanged", async () => {
		const nativeSseBody =
			"event: response.custom_tool_call\ndata: " +
			JSON.stringify({
				type: "response.custom_tool_call",
				call_id: "call_1",
				name: "shell",
			}) +
			"\n\n" +
			"event: response.completed\ndata: " +
			JSON.stringify({
				type: "response.completed",
				response: { id: "resp_native", model: "gpt-5.6-sol", output: [] },
			}) +
			"\n\n";

		const mockHandleProxy: HandleProxyFn = async () =>
			new Response(nativeSseBody, {
				status: 200,
				headers: {
					"Content-Type": "text/event-stream",
					"x-hov-router-codex-response-format": "responses-api",
				},
			});

		const req = new Request("http://localhost/v1/responses", {
			method: "POST",
			body: JSON.stringify({
				model: "gpt-5.6-sol",
				input: [
					{
						type: "message",
						role: "user",
						content: [{ type: "input_text", text: "Hi" }],
					},
				],
				stream: true,
			}),
			headers: { "Content-Type": "application/json" },
		});

		const resp = await handleResponsesRequest(
			req,
			new URL(req.url),
			mockHandleProxy,
			{},
		);

		expect(resp.headers.get("content-type")).toContain("text/event-stream");
		expect(resp.headers.get("x-hov-router-codex-response-format")).toBeNull();
		const rawBody = await resp.text();
		expect(rawBody).toBe(nativeSseBody);
	});

	test("non-streaming custom-tool-call response returns the native Responses JSON instead of a 502", async () => {
		const nativeSseBody =
			"event: response.custom_tool_call\ndata: " +
			JSON.stringify({
				type: "response.custom_tool_call",
				call_id: "call_1",
				name: "shell",
			}) +
			"\n\n" +
			"event: response.completed\ndata: " +
			JSON.stringify({
				type: "response.completed",
				response: { id: "resp_native", model: "gpt-5.6-sol", output: [] },
			}) +
			"\n\n";

		const mockHandleProxy: HandleProxyFn = async () =>
			new Response(nativeSseBody, {
				status: 200,
				headers: {
					"Content-Type": "text/event-stream",
					"x-hov-router-codex-response-format": "responses-api",
				},
			});

		const req = new Request("http://localhost/v1/responses", {
			method: "POST",
			body: JSON.stringify({
				model: "gpt-5.6-sol",
				input: [
					{
						type: "message",
						role: "user",
						content: [{ type: "input_text", text: "Hi" }],
					},
				],
				stream: false,
			}),
			headers: { "Content-Type": "application/json" },
		});

		const resp = await handleResponsesRequest(
			req,
			new URL(req.url),
			mockHandleProxy,
			{},
		);

		expect(resp.status).toBe(200);
		expect(resp.headers.get("content-type")).toContain("application/json");
		const body = await resp.json();
		expect(body).toEqual({
			id: "resp_native",
			model: "gpt-5.6-sol",
			output: [],
		});
	});

	test.each([
		"response.incomplete",
		"response.failed",
	])("non-streaming native %s terminal returns its response object", async (terminalType) => {
		const terminalResponse = {
			id: `resp_${terminalType}`,
			model: "gpt-5.6-sol",
			status: terminalType === "response.failed" ? "failed" : "incomplete",
		};
		const mockHandleProxy: HandleProxyFn = async () =>
			new Response(
				`event: ${terminalType}\ndata: ${JSON.stringify({ type: terminalType, response: terminalResponse })}\n\n`,
				{
					status: 200,
					headers: {
						"Content-Type": "text/event-stream",
						"x-hov-router-codex-response-format": "responses-api",
					},
				},
			);
		const req = new Request("http://localhost/v1/responses", {
			method: "POST",
			body: JSON.stringify({
				model: "gpt-5.6-sol",
				input: "Hi",
				stream: false,
			}),
			headers: { "Content-Type": "application/json" },
		});

		const response = await handleResponsesRequest(
			req,
			new URL(req.url),
			mockHandleProxy,
			{},
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual(terminalResponse);
	});

	test("non-streaming native terminal response survives CRLF-framed SSE with a trailing non-terminal frame (upstream 7862a9df parity)", async () => {
		// extractTerminalNativeResponse's frame split must recognize \r\n\r\n
		// boundaries, not only \n\n. Without that, a CRLF-framed stream
		// collapses into one merged blob and a later non-terminal event's
		// data: line overwrites the real terminal event's data: line, losing
		// it entirely.
		const terminalResponse = {
			id: "resp_crlf",
			model: "gpt-5.6-sol",
			output: [],
		};
		const sseBody =
			"event: response.completed\r\ndata: " +
			JSON.stringify({
				type: "response.completed",
				response: terminalResponse,
			}) +
			"\r\n\r\n" +
			"event: response.output_text.delta\r\ndata: " +
			JSON.stringify({ type: "response.output_text.delta", delta: "stray" }) +
			"\r\n\r\n";
		const mockHandleProxy: HandleProxyFn = async () =>
			new Response(sseBody, {
				status: 200,
				headers: {
					"Content-Type": "text/event-stream",
					"x-hov-router-codex-response-format": "responses-api",
				},
			});
		const req = new Request("http://localhost/v1/responses", {
			method: "POST",
			body: JSON.stringify({
				model: "gpt-5.6-sol",
				input: "Hi",
				stream: false,
			}),
			headers: { "Content-Type": "application/json" },
		});

		const response = await handleResponsesRequest(
			req,
			new URL(req.url),
			mockHandleProxy,
			{},
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual(terminalResponse);
	});

	test("non-streaming native terminal response joins a multi-line data field instead of keeping only its last line (upstream 7862a9df parity)", async () => {
		// Per the SSE spec, a data field spanning multiple `data:` lines must
		// be reassembled by joining those lines with \n, not by keeping only
		// the last one.
		const terminalResponse = {
			id: "resp_multiline",
			model: "gpt-5.6-sol",
			output: [],
		};
		const fullData = JSON.stringify({
			type: "response.completed",
			response: terminalResponse,
		});
		const splitPoint = fullData.indexOf('"response":');
		const sseBody = `event: response.completed\ndata: ${fullData.slice(0, splitPoint)}\ndata: ${fullData.slice(splitPoint)}\n\n`;
		const mockHandleProxy: HandleProxyFn = async () =>
			new Response(sseBody, {
				status: 200,
				headers: {
					"Content-Type": "text/event-stream",
					"x-hov-router-codex-response-format": "responses-api",
				},
			});
		const req = new Request("http://localhost/v1/responses", {
			method: "POST",
			body: JSON.stringify({
				model: "gpt-5.6-sol",
				input: "Hi",
				stream: false,
			}),
			headers: { "Content-Type": "application/json" },
		});

		const response = await handleResponsesRequest(
			req,
			new URL(req.url),
			mockHandleProxy,
			{},
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual(terminalResponse);
	});
});

describe("Responses request body admission", () => {
	const limit = 4 * 1024;
	const encoder = new TextEncoder();

	function validBody(input = "Hi"): Record<string, unknown> {
		return { model: "claude-haiku-4-5", input, stream: false };
	}

	async function compressWithRuntimeStream(
		bytes: Uint8Array,
		format: "gzip" | "deflate",
	): Promise<Uint8Array> {
		const source = new Response(copiedArrayBuffer(bytes)).body;
		if (!source) throw new Error("Missing compression source stream");
		return new Uint8Array(
			await new Response(
				source.pipeThrough(new CompressionStream(format)),
			).arrayBuffer(),
		);
	}

	function copiedArrayBuffer(bytes: Uint8Array): ArrayBuffer {
		const copy = new Uint8Array(bytes.byteLength);
		copy.set(bytes);
		return copy.buffer;
	}

	function responseRequest(
		body: BodyInit | Uint8Array,
		contentEncoding?: string,
		controller?: AbortController,
	): Request {
		const headers = new Headers({ "content-type": "application/json" });
		if (contentEncoding) headers.set("content-encoding", contentEncoding);
		return new Request("http://localhost/v1/responses", {
			method: "POST",
			headers,
			body: body instanceof Uint8Array ? copiedArrayBuffer(body) : body,
			signal: controller?.signal,
		});
	}

	function countingProxy(): [HandleProxyFn, () => number] {
		let calls = 0;
		return [
			async () => {
				calls += 1;
				return new Response(ANTHROPIC_MESSAGE_BODY, {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			},
			() => calls,
		];
	}

	async function handleWithLimit(
		req: Request,
		proxy: HandleProxyFn,
		requestBodyLimit = limit,
		onBodySizeKnown?: (bytes: number) => void | Promise<void>,
	): Promise<Response> {
		return handleResponsesRequest(
			req,
			new URL(req.url),
			proxy,
			{},
			undefined,
			undefined,
			{ requestBodyLimit, onBodySizeKnown },
		);
	}

	async function expectRejectedWithoutProxy(
		req: Request,
		status: 400 | 413,
		requestBodyLimit = limit,
	): Promise<void> {
		const [proxy, calls] = countingProxy();
		const response = await handleWithLimit(req, proxy, requestBodyLimit);
		expect(response.status).toBe(status);
		expect(calls()).toBe(0);
		const payload = (await response.json()) as {
			type: string;
			error: { type: string; message: string };
		};
		expect(payload.type).toBe("error");
		expect(payload.error.type).toBe("invalid_request_error");
		expect(payload.error.message).not.toContain("x".repeat(20));
	}

	it("admits an identity body at the exact encoded limit and rejects one byte over", async () => {
		const serialized = JSON.stringify(validBody());
		const exact = encoder.encode(
			serialized + " ".repeat(limit - Buffer.byteLength(serialized, "utf8")),
		);
		const [proxy, calls] = countingProxy();
		const exactResponse = await handleWithLimit(responseRequest(exact), proxy);
		expect(exactResponse.status).toBe(200);
		expect(calls()).toBe(1);
		await expectRejectedWithoutProxy(
			responseRequest(encoder.encode(`${new TextDecoder().decode(exact)} `)),
			413,
			limit,
		);
	});

	it("translates identity, gzip, deflate, and zstd requests from bounded input", async () => {
		const encoded = encoder.encode(JSON.stringify(validBody()));
		const compressed: Array<[string | undefined, Uint8Array]> = [
			[undefined, encoded],
			["gzip", await compressWithRuntimeStream(encoded, "gzip")],
			["deflate", await compressWithRuntimeStream(encoded, "deflate")],
			["zstd", Bun.zstdCompressSync(encoded)],
		];

		for (const [contentEncoding, bytes] of compressed) {
			const [proxy, calls] = countingProxy();
			const response = await handleWithLimit(
				responseRequest(bytes, contentEncoding),
				proxy,
			);
			expect(response.status).toBe(200);
			expect(calls()).toBe(1);
		}
	});

	it("rejects a zstd frame whose declared window exceeds the decoded limit", async () => {
		const oversizedWindowFrame = copiedArrayBuffer(
			new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0xa0]),
		);

		await expectRejectedWithoutProxy(
			responseRequest(oversizedWindowFrame, "zstd"),
			413,
		);
	});

	it("rejects a zstd checksum mismatch without invoking the proxy", async () => {
		const compressed = zlib.zstdCompressSync(
			encoder.encode(JSON.stringify(validBody())),
			{
				params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 },
			},
		);
		const corruptChecksum = new Uint8Array(compressed.byteLength);
		corruptChecksum.set(compressed);
		const finalByte = corruptChecksum.byteLength - 1;
		corruptChecksum[finalByte] ^= 0xff;

		await expectRejectedWithoutProxy(
			responseRequest(copiedArrayBuffer(corruptChecksum), "zstd"),
			400,
		);
	});

	it("rejects declared encoded overflow before decompression", async () => {
		const req = responseRequest(
			encoder.encode(JSON.stringify(validBody())),
			"gzip",
		);
		Object.defineProperty(req, "headers", {
			value: new Headers({
				"content-type": "application/json",
				"content-encoding": "gzip",
				"content-length": String(limit + 1),
			}),
		});
		await expectRejectedWithoutProxy(req, 413);
	});

	it("rejects gzip, deflate, and zstd decoded expansion without invoking the proxy", async () => {
		const expanded = encoder.encode(
			JSON.stringify(validBody("x".repeat(limit))),
		);
		const compressed: Array<[string, Uint8Array]> = [
			["gzip", await compressWithRuntimeStream(expanded, "gzip")],
			["deflate", await compressWithRuntimeStream(expanded, "deflate")],
			["zstd", Bun.zstdCompressSync(expanded)],
		];

		for (const [contentEncoding, bytes] of compressed) {
			await expectRejectedWithoutProxy(
				responseRequest(bytes, contentEncoding),
				413,
			);
		}
	});

	it("returns 400 for corrupt and truncated recognized encodings without parsing compressed bytes", async () => {
		const encoded = encoder.encode(JSON.stringify(validBody()));
		const cases: Array<[string, Uint8Array]> = [
			["gzip", Bun.gzipSync(encoded).subarray(0, -2)],
			["deflate", Bun.deflateSync(encoded).subarray(0, -2)],
			["zstd", Bun.zstdCompressSync(encoded).subarray(0, -1)],
			// These are valid JSON bodies, so forwarding them proves a recognized
			// decompression error cannot fall through to identity parsing.
			["gzip", encoded],
			["deflate", encoded],
			["zstd", encoded],
		];

		for (const [contentEncoding, bytes] of cases) {
			await expectRejectedWithoutProxy(
				responseRequest(bytes, contentEncoding),
				400,
			);
		}
	});

	it("keeps unsupported encoding compatibility by parsing the bounded identity bytes", async () => {
		const [proxy, calls] = countingProxy();
		const response = await handleWithLimit(
			responseRequest(encoder.encode(JSON.stringify(validBody())), "br"),
			proxy,
		);
		expect(response.status).toBe(200);
		expect(calls()).toBe(1);
	});

	it("reports the larger decoded or synthetic body before forwarding", async () => {
		const source = JSON.stringify(validBody("Hi"));
		let knownBytes: number | undefined;
		let callbackFinished = false;
		let forwardedBytes: number | undefined;
		const proxy: HandleProxyFn = async (request) => {
			expect(callbackFinished).toBe(true);
			forwardedBytes = Buffer.byteLength(await request.text(), "utf8");
			return new Response(ANTHROPIC_MESSAGE_BODY, {
				headers: { "content-type": "application/json" },
			});
		};

		const response = await handleWithLimit(
			responseRequest(source),
			proxy,
			limit,
			async (bytes) => {
				knownBytes = bytes;
				callbackFinished = true;
			},
		);

		expect(response.status).toBe(200);
		expect(knownBytes).toBe(
			Math.max(Buffer.byteLength(source, "utf8"), forwardedBytes ?? 0),
		);
	});

	it("fails before proxy work when the size callback fails", async () => {
		let proxyCalled = false;
		await expect(
			handleWithLimit(
				responseRequest(JSON.stringify(validBody())),
				async () => {
					proxyCalled = true;
					return new Response(ANTHROPIC_MESSAGE_BODY);
				},
				limit,
				() => {
					throw new Error("lease update failed");
				},
			),
		).rejects.toThrow("lease update failed");
		expect(proxyCalled).toBe(false);
	});

	it("rejects a translated synthetic body that exceeds the same limit", async () => {
		const source = encoder.encode(JSON.stringify(validBody("x".repeat(64))));
		await expectRejectedWithoutProxy(
			responseRequest(source),
			413,
			source.byteLength + 1,
		);
	});

	it("stops admission on client abort before parsing or calling the proxy", async () => {
		const controller = new AbortController();
		const reason = new DOMException("client disconnected", "AbortError");
		let startReading: (() => void) | undefined;
		const reading = new Promise<void>((resolve) => {
			startReading = resolve;
		});
		let cancellations = 0;
		const delayedBody = new ReadableStream<Uint8Array>({
			pull() {
				startReading?.();
				return new Promise<void>(() => {});
			},
			cancel() {
				cancellations += 1;
			},
		});
		const [proxy, calls] = countingProxy();
		const response = handleWithLimit(
			responseRequest(delayedBody, undefined, controller),
			proxy,
		);
		await reading;
		controller.abort(reason);

		await expect(response).rejects.toBe(reason);
		expect(calls()).toBe(0);
		expect(cancellations).toBe(1);
	});

	it("preserves the client abort signal on the synthetic proxy request", async () => {
		const controller = new AbortController();
		let forwarded: Request | undefined;
		const proxy: HandleProxyFn = async (req) => {
			forwarded = req;
			return new Response(ANTHROPIC_MESSAGE_BODY, {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		};
		const req = responseRequest(
			encoder.encode(JSON.stringify(validBody())),
			undefined,
			controller,
		);

		const response = await handleWithLimit(req, proxy);
		expect(response.status).toBe(200);
		expect(forwarded).toBeDefined();
		expect(forwarded?.signal.aborted).toBe(false);
		controller.abort();
		expect(forwarded?.signal.aborted).toBe(true);
	});

	describe("Responses structural request admission", () => {
		function request(body: Record<string, unknown>): Request {
			return new Request("http://localhost/v1/responses", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			});
		}

		function countingProxy(): [HandleProxyFn, () => number] {
			let calls = 0;
			return [
				async () => {
					calls += 1;
					return new Response(ANTHROPIC_MESSAGE_BODY, {
						headers: { "content-type": "application/json" },
					});
				},
				() => calls,
			];
		}

		test("rejects more than the input-item limit without truncating or proxying", async () => {
			const [proxy, calls] = countingProxy();
			const req = request({
				model: "claude-haiku-4-5",
				input: Array.from({ length: MAX_RESPONSES_INPUT_ITEMS + 1 }, () => ({
					type: "message",
					role: "user",
					content: "x",
				})),
			});

			const response = await handleResponsesRequest(
				req,
				new URL(req.url),
				proxy,
				{},
			);
			expect(response.status).toBe(413);
			expect(calls()).toBe(0);
			expect(await response.json()).toEqual({
				type: "error",
				error: {
					type: "invalid_request_error",
					message: "Too many input items",
				},
			});
		});

		test("accepts exactly the input-item limit", async () => {
			const [proxy, calls] = countingProxy();
			const req = request({
				model: "claude-haiku-4-5",
				input: Array.from({ length: MAX_RESPONSES_INPUT_ITEMS }, () => ({
					type: "message",
					role: "user",
					content: "x",
				})),
			});

			const response = await handleResponsesRequest(
				req,
				new URL(req.url),
				proxy,
				{},
			);
			expect(response.status).toBe(200);
			expect(calls()).toBe(1);
		});

		test("rejects oversized message and agent_message content arrays without proxying", async () => {
			const oversizedContent = Array.from(
				{ length: MAX_RESPONSES_CONTENT_PARTS + 1 },
				() => ({ type: "input_text", text: "x" }),
			);
			for (const item of [
				{ type: "message", role: "user", content: oversizedContent },
				{
					type: "agent_message",
					author: "planner",
					recipient: "coder",
					content: oversizedContent,
				},
			]) {
				const [proxy, calls] = countingProxy();
				const req = request({ model: "claude-haiku-4-5", input: [item] });
				const response = await handleResponsesRequest(
					req,
					new URL(req.url),
					proxy,
					{},
				);
				expect(response.status).toBe(413);
				expect(calls()).toBe(0);
				expect(await response.json()).toEqual({
					type: "error",
					error: {
						type: "invalid_request_error",
						message: `Too many ${item.type} content parts`,
					},
				});
			}
		});

		test("rejects an aggregate content-part overflow without proxying", async () => {
			const [proxy, calls] = countingProxy();
			const firstItemParts = Math.floor(MAX_RESPONSES_CONTENT_PARTS / 2);
			const req = request({
				model: "claude-haiku-4-5",
				input: [
					{
						type: "message",
						role: "user",
						content: Array.from({ length: firstItemParts }, () => ({
							type: "input_text",
							text: "x",
						})),
					},
					{
						type: "agent_message",
						author: "planner",
						recipient: "coder",
						content: Array.from(
							{
								length: MAX_RESPONSES_CONTENT_PARTS - firstItemParts + 1,
							},
							() => ({ type: "input_text", text: "x" }),
						),
					},
				],
			});

			const response = await handleResponsesRequest(
				req,
				new URL(req.url),
				proxy,
				{},
			);
			expect(response.status).toBe(413);
			expect(calls()).toBe(0);
			expect(await response.json()).toEqual({
				type: "error",
				error: {
					type: "invalid_request_error",
					message: "Too many agent_message content parts",
				},
			});
		});

		test("accepts exactly the message content-part limit", async () => {
			const [proxy, calls] = countingProxy();
			const req = request({
				model: "claude-haiku-4-5",
				input: [
					{
						type: "message",
						role: "user",
						content: Array.from(
							{ length: MAX_RESPONSES_CONTENT_PARTS },
							() => ({ type: "input_text", text: "x" }),
						),
					},
				],
			});
			const response = await handleResponsesRequest(
				req,
				new URL(req.url),
				proxy,
				{},
			);
			expect(response.status).toBe(200);
			expect(calls()).toBe(1);
		});

		test("accepts the exact content-part limit split across same-role messages", async () => {
			let forwarded: { messages?: Array<{ content?: unknown[] }> } | undefined;
			let calls = 0;
			const proxy: HandleProxyFn = async (proxyRequest) => {
				calls += 1;
				forwarded = (await proxyRequest.json()) as typeof forwarded;
				return new Response(ANTHROPIC_MESSAGE_BODY, {
					headers: { "content-type": "application/json" },
				});
			};
			const req = request({
				model: "claude-haiku-4-5",
				input: [
					{
						type: "message",
						role: "user",
						content: [{ type: "input_text", text: "first" }],
					},
					{
						type: "message",
						role: "user",
						content: Array.from(
							{ length: MAX_RESPONSES_CONTENT_PARTS - 1 },
							() => ({ type: "input_text", text: "x" }),
						),
					},
				],
			});

			const response = await handleResponsesRequest(
				req,
				new URL(req.url),
				proxy,
				{},
			);
			expect(response.status).toBe(200);
			expect(calls).toBe(1);
			expect(forwarded?.messages).toHaveLength(1);
			expect(forwarded?.messages?.[0].content).toHaveLength(
				MAX_RESPONSES_CONTENT_PARTS,
			);
		});

		test("drops a hostile non-string content discriminator without throwing", async () => {
			let forwarded: { messages?: unknown } | undefined;
			let calls = 0;
			const proxy: HandleProxyFn = async (proxyRequest) => {
				calls += 1;
				forwarded = (await proxyRequest.json()) as typeof forwarded;
				return new Response(ANTHROPIC_MESSAGE_BODY, {
					headers: { "content-type": "application/json" },
				});
			};
			const req = request({
				model: "claude-haiku-4-5",
				input: [
					{
						type: "message",
						role: "user",
						content: [
							{ type: { toString: null, valueOf: null } },
							{ type: "input_text", text: "keep me" },
						],
					},
				],
			});

			const response = await handleResponsesRequest(
				req,
				new URL(req.url),
				proxy,
				{},
			);
			expect(response.status).toBe(200);
			expect(calls).toBe(1);
			expect(forwarded?.messages).toEqual([
				{ role: "user", content: [{ type: "text", text: "keep me" }] },
			]);
		});

		test("preserves system policy and developer instructions before user input", async () => {
			let forwarded: { messages?: unknown; system?: unknown } | undefined;
			let calls = 0;
			const proxy: HandleProxyFn = async (proxyRequest) => {
				calls += 1;
				forwarded = (await proxyRequest.json()) as typeof forwarded;
				return new Response(ANTHROPIC_MESSAGE_BODY, {
					headers: { "content-type": "application/json" },
				});
			};
			const req = request({
				model: "claude-haiku-4-5",
				input: [
					{ type: "message", role: "system", content: "system first" },
					{ type: "message", role: "developer", content: "developer second" },
					{ type: "message", role: "system", content: "system third" },
					{ type: "message", role: "user", content: "hello" },
				],
			});

			const response = await handleResponsesRequest(
				req,
				new URL(req.url),
				proxy,
				{},
			);
			expect(response.status).toBe(200);
			expect(calls).toBe(1);
			expect(forwarded?.system).toBe(
				"system first\n\ndeveloper second\n\nsystem third",
			);
			expect(forwarded?.messages).toEqual([
				{ role: "user", content: [{ type: "text", text: "hello" }] },
			]);
		});

		test("rejects non-text system content before proxying", async () => {
			const [proxy, calls] = countingProxy();
			const req = request({
				model: "claude-haiku-4-5",
				input: [
					{
						type: "message",
						role: "system",
						content: [
							{
								type: "input_image",
								image_url: "https://example.com/policy.png",
							},
						],
					},
					{ type: "message", role: "user", content: "hello" },
				],
			});

			const response = await handleResponsesRequest(
				req,
				new URL(req.url),
				proxy,
				{},
			);

			expect(response.status).toBe(400);
			expect(calls()).toBe(0);
			expect(await response.json()).toEqual({
				type: "error",
				error: {
					type: "invalid_request_error",
					message: "system message content must be text-only",
				},
			});
		});

		test("rejects late non-text system and developer instructions before proxying", async () => {
			for (const role of ["system", "developer"]) {
				const [proxy, calls] = countingProxy();
				const req = request({
					model: "claude-haiku-4-5",
					input: [
						{ type: "message", role: "user", content: "first user" },
						{
							type: "message",
							role,
							content: [{ type: "input_file", file_id: "file_policy" }],
						},
					],
				});

				const response = await handleResponsesRequest(
					req,
					new URL(req.url),
					proxy,
					{},
				);

				expect(response.status).toBe(400);
				expect(calls()).toBe(0);
				expect(await response.json()).toEqual({
					type: "error",
					error: {
						type: "invalid_request_error",
						message: `${role} message content must be text-only`,
					},
				});
			}
		});

		test("forwards a system message after conversation content as wrapped user text", async () => {
			let forwarded: { messages?: unknown; system?: unknown } | undefined;
			const proxy: HandleProxyFn = async (proxyRequest) => {
				forwarded = (await proxyRequest.json()) as typeof forwarded;
				return new Response(ANTHROPIC_MESSAGE_BODY, {
					headers: { "content-type": "application/json" },
				});
			};
			const req = request({
				model: "claude-haiku-4-5",
				input: [
					{ type: "message", role: "user", content: "first user" },
					{ type: "message", role: "system", content: "late policy" },
					{ type: "message", role: "user", content: "second user" },
				],
			});

			const response = await handleResponsesRequest(
				req,
				new URL(req.url),
				proxy,
				{},
			);

			expect(response.status).toBe(200);
			expect(forwarded?.system).toBeUndefined();
			expect(JSON.stringify(forwarded?.messages)).toContain(
				"<system-instructions>\\nlate policy\\n</system-instructions>",
			);
		});

		test("drops a hostile non-string message role without throwing", async () => {
			let forwarded: { messages?: unknown } | undefined;
			let calls = 0;
			const proxy: HandleProxyFn = async (proxyRequest) => {
				calls += 1;
				forwarded = (await proxyRequest.json()) as typeof forwarded;
				return new Response(ANTHROPIC_MESSAGE_BODY, {
					headers: { "content-type": "application/json" },
				});
			};
			const req = request({
				model: "claude-haiku-4-5",
				input: [
					{
						type: "message",
						role: { toString: null, valueOf: null },
						content: [],
					},
					{ type: "message", role: "user", content: "keep me" },
				],
			});

			const response = await handleResponsesRequest(
				req,
				new URL(req.url),
				proxy,
				{},
			);
			expect(response.status).toBe(200);
			expect(calls).toBe(1);
			expect(forwarded?.messages).toEqual([
				{ role: "user", content: [{ type: "text", text: "keep me" }] },
			]);
		});

		test("rejects empty string input before proxying", async () => {
			const [proxy, calls] = countingProxy();
			const req = request({ model: "claude-haiku-4-5", input: "" });

			const response = await handleResponsesRequest(
				req,
				new URL(req.url),
				proxy,
				{},
			);
			expect(response.status).toBe(400);
			expect(calls()).toBe(0);
			expect(await response.json()).toEqual({
				type: "error",
				error: {
					type: "invalid_request_error",
					message: "input must contain at least one translatable message",
				},
			});
		});

		test("rejects non-array tools with the invalid-request envelope before proxying", async () => {
			for (const tools of [null, {}, "not-an-array"]) {
				const [proxy, calls] = countingProxy();
				const req = request({ model: "claude-haiku-4-5", input: "Hi", tools });
				const response = await handleResponsesRequest(
					req,
					new URL(req.url),
					proxy,
					{},
				);
				expect(response.status).toBe(400);
				expect(calls()).toBe(0);
				expect(await response.json()).toEqual({
					type: "error",
					error: {
						type: "invalid_request_error",
						message: "tools must be an array",
					},
				});
			}
		});

		test("rejects non-object tool entries with required choice before proxying", async () => {
			for (const tool of [null, 1, "tool", []]) {
				const [proxy, calls] = countingProxy();
				const req = request({
					model: "claude-haiku-4-5",
					input: "Hi",
					tools: [tool],
					tool_choice: "required",
				});
				const response = await handleResponsesRequest(
					req,
					new URL(req.url),
					proxy,
					{},
				);
				expect(response.status).toBe(400);
				expect(calls()).toBe(0);
				expect(await response.json()).toEqual({
					type: "error",
					error: {
						type: "invalid_request_error",
						message: "Invalid tool definition",
					},
				});
			}
		});

		test("rejects a non-string tool discriminator without proxying", async () => {
			const [proxy, calls] = countingProxy();
			const req = request({
				model: "claude-haiku-4-5",
				input: "Hi",
				tools: [{ type: { toString: null, valueOf: null } }],
			});

			const response = await handleResponsesRequest(
				req,
				new URL(req.url),
				proxy,
				{},
			);
			expect(response.status).toBe(400);
			expect(calls()).toBe(0);
			expect(await response.json()).toEqual({
				type: "error",
				error: {
					type: "invalid_request_error",
					message: "Invalid tool definition",
				},
			});
		});

		test("forwards a null-parameter function tool with required choice", async () => {
			let forwarded: Record<string, unknown> | undefined;
			const proxy: HandleProxyFn = async (request) => {
				forwarded = (await request.json()) as Record<string, unknown>;
				return new Response(ANTHROPIC_MESSAGE_BODY, {
					headers: { "content-type": "application/json" },
				});
			};
			const req = request({
				model: "claude-haiku-4-5",
				input: "Hi",
				tools: [{ type: "function", name: "lookup", parameters: null }],
				tool_choice: "required",
			});

			const response = await handleResponsesRequest(
				req,
				new URL(req.url),
				proxy,
				{},
			);

			expect(response.status).toBe(200);
			expect(forwarded?.tools).toEqual([{ name: "lookup", input_schema: {} }]);
			expect(forwarded?.tool_choice).toEqual({ type: "any" });
		});

		test("forwards a named choice when its function tool is compatible", async () => {
			let forwarded: Record<string, unknown> | undefined;
			const proxy: HandleProxyFn = async (proxyRequest) => {
				forwarded = (await proxyRequest.json()) as Record<string, unknown>;
				return new Response(ANTHROPIC_MESSAGE_BODY, {
					headers: { "content-type": "application/json" },
				});
			};
			const req = request({
				model: "claude-haiku-4-5",
				input: "Hi",
				tools: [
					{ type: "web_search_preview" },
					{ type: "function", name: "lookup" },
				],
				tool_choice: { type: "function", name: "lookup" },
			});

			const response = await handleResponsesRequest(
				req,
				new URL(req.url),
				proxy,
				{},
			);
			expect(response.status).toBe(200);
			expect(forwarded?.tools).toEqual([{ name: "lookup", input_schema: {} }]);
			expect(forwarded?.tool_choice).toEqual({ type: "tool", name: "lookup" });
		});

		test("rejects malformed function tools before proxying", async () => {
			for (const tool of [
				{ type: "function", name: "" },
				{ type: "function", name: 1 },
				{ type: "function", name: "lookup", description: 1 },
				{ type: "function", name: "lookup", parameters: "schema" },
				{ type: "function", name: "lookup", parameters: [] },
			]) {
				const [proxy, calls] = countingProxy();
				const req = request({
					model: "claude-haiku-4-5",
					input: "Hi",
					tools: [tool],
				});
				const response = await handleResponsesRequest(
					req,
					new URL(req.url),
					proxy,
					{},
				);
				expect(response.status).toBe(400);
				expect(calls()).toBe(0);
				expect(await response.json()).toEqual({
					type: "error",
					error: {
						type: "invalid_request_error",
						message: "Invalid function tool definition",
					},
				});
			}
		});

		test("keeps unsupported non-function built-ins skippable", async () => {
			const [proxy, calls] = countingProxy();
			const req = request({
				model: "claude-haiku-4-5",
				input: "Hi",
				tools: [{ type: "web_search_preview" }],
			});
			const response = await handleResponsesRequest(
				req,
				new URL(req.url),
				proxy,
				{},
			);
			expect(response.status).toBe(200);
			expect(calls()).toBe(1);
		});

		test("rejects required or named tool choices with no compatible function tool", async () => {
			for (const toolChoice of [
				"required",
				{ type: "function", name: "lookup" },
			]) {
				const [proxy, calls] = countingProxy();
				const req = request({
					model: "claude-haiku-4-5",
					input: "Hi",
					tools: [{ type: "web_search_preview" }],
					tool_choice: toolChoice,
				});
				const response = await handleResponsesRequest(
					req,
					new URL(req.url),
					proxy,
					{},
				);
				expect(response.status).toBe(400);
				expect(calls()).toBe(0);
				expect(await response.json()).toEqual({
					type: "error",
					error: {
						type: "invalid_request_error",
						message: "tool_choice requires a compatible function tool",
					},
				});
			}
		});

		test("rejects more than the tool limit without proxying", async () => {
			const [proxy, calls] = countingProxy();
			const req = request({
				model: "claude-haiku-4-5",
				input: "Hi",
				tools: Array.from({ length: MAX_RESPONSES_TOOLS + 1 }, () => ({
					type: "function",
					name: "tool",
				})),
			});

			const response = await handleResponsesRequest(
				req,
				new URL(req.url),
				proxy,
				{},
			);
			expect(response.status).toBe(413);
			expect(calls()).toBe(0);
			expect(await response.json()).toEqual({
				type: "error",
				error: {
					type: "invalid_request_error",
					message: "Too many tools",
				},
			});
		});
	});
});

describe("handleResponsesRequest output limit", () => {
	async function forwarded(extra: Record<string, unknown>) {
		let body: Record<string, unknown> = {};
		const request = new Request("http://localhost/v1/responses", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ model: "gpt-6-astra", input: "hi", ...extra }),
		});
		await handleResponsesRequest(
			request,
			new URL(request.url),
			async (synthetic) => {
				body = (await synthetic.json()) as Record<string, unknown>;
				return new Response(ANTHROPIC_MESSAGE_BODY, {
					headers: { "content-type": "application/json" },
				});
			},
			{},
		);
		return body;
	}

	it("says when the client named no limit", async () => {
		const body = await forwarded({});
		expect(body.max_tokens).toBe(4096);
		expect(body.__hov_router_codex_passthrough).toMatchObject({
			output_limit_unset: true,
		});
	});

	it("says nothing when the client named one", async () => {
		const body = await forwarded({ max_output_tokens: 100 });
		expect(body.max_tokens).toBe(100);
		expect(body.__hov_router_codex_passthrough).not.toHaveProperty(
			"output_limit_unset",
		);
	});
});
