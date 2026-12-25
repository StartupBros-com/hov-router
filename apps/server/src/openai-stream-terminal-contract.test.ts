import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runMigrations } from "@hov-router/database";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const DEFAULT_COMPILED_CLI = join(REPO_ROOT, "apps/cli/dist/hov-router");
const MOCK_ACCOUNT_ID = "00000000-0000-4000-8000-000000000001";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface ParsedSseEvent {
	event?: string;
	data?: string;
}

function parseSseEvents(raw: string): ParsedSseEvent[] {
	const events: ParsedSseEvent[] = [];
	for (const block of raw.split("\n\n")) {
		if (!block.trim()) continue;
		const ev: ParsedSseEvent = {};
		for (const line of block.split("\n")) {
			if (line.startsWith("event: ")) ev.event = line.slice(7).trim();
			if (line.startsWith("data: ")) ev.data = line.slice(6).trim();
		}
		events.push(ev);
	}
	return events;
}

function sseBytes(frames: string[]): Uint8Array {
	return new TextEncoder().encode(
		frames.map((frame) => `data: ${frame}\n\n`).join(""),
	);
}

interface SavedRequestRow {
	rowid: number;
	id: string;
	status_code: number | null;
	success: number | null;
	error_message: string | null;
	stream_terminal_state: string | null;
	routing_attempt_summary: string | null;
	input_tokens: number | null;
	output_tokens: number | null;
	account_used: string | null;
}

interface ParsedAttemptSummary {
	winnerOrdinal: number | null;
	attempts: Array<{ outcome?: string }>;
}

function parseAttemptSummary(raw: string | null): ParsedAttemptSummary | null {
	if (!raw) return null;
	return JSON.parse(raw) as ParsedAttemptSummary;
}

function readNextRequest(
	dbPath: string,
	afterRowId: number,
): SavedRequestRow | null {
	const db = new Database(dbPath, { readonly: true });
	try {
		return db
			.query<SavedRequestRow, [number]>(
				"SELECT rowid, id, status_code, success, error_message, stream_terminal_state, routing_attempt_summary, input_tokens, output_tokens, account_used FROM requests WHERE rowid > ? ORDER BY rowid ASC LIMIT 1",
			)
			.get(afterRowId);
	} finally {
		db.close();
	}
}

async function waitForFinalizedRequest(
	dbPath: string,
	afterRowId: number,
	expectTerminalState: boolean,
): Promise<SavedRequestRow> {
	const deadline = Date.now() + 5_000;
	while (Date.now() < deadline) {
		const row = readNextRequest(dbPath, afterRowId);
		if (
			row &&
			row.success !== null &&
			(!expectTerminalState || row.stream_terminal_state !== null)
		) {
			return row;
		}
		await sleep(25);
	}
	const last = readNextRequest(dbPath, afterRowId);
	throw new Error(
		`Timed out waiting for finalized request row after rowid=${afterRowId}; last=${JSON.stringify(last)}`,
	);
}

describe("compiled-Router loopback OpenAI-compatible terminal contract (#1234)", () => {
	let scratchDir = "";
	let dbPath = "";
	let routerPort = 0;
	let mockServer: ReturnType<typeof Bun.serve> | null = null;
	let routerProc: ReturnType<typeof Bun.spawn> | null = null;
	let routerStdout: Promise<string> | null = null;
	let routerStderr: Promise<string> | null = null;
	let activeCase = "clean_stop";
	let lastSeenRowId = 0;
	const sendCounts = new Map<string, number>();

	beforeAll(async () => {
		scratchDir = mkdtempSync(join(tmpdir(), "hov-1234-loopback-"));
		dbPath = join(scratchDir, "test.db");

		// Local loopback mock OpenAI `/v1/chat/completions` upstream — zero external network calls.
		mockServer = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			async fetch(req) {
				const url = new URL(req.url);
				if (url.pathname !== "/v1/chat/completions") {
					return new Response("not found", { status: 404 });
				}
				const scenario = activeCase;
				sendCounts.set(scenario, (sendCounts.get(scenario) ?? 0) + 1);
				await req.text();

				const sseHeaders = { "content-type": "text/event-stream" };
				switch (scenario) {
					case "clean_stop":
						return new Response(
							sseBytes([
								JSON.stringify({
									id: "chatcmpl-1",
									object: "chat.completion.chunk",
									model: "local-model",
									choices: [
										{
											index: 0,
											delta: { role: "assistant", content: "OK" },
											finish_reason: "stop",
										},
									],
									usage: { prompt_tokens: 12, completion_tokens: 3 },
								}),
								"[DONE]",
							]),
							{ status: 200, headers: sseHeaders },
						);
					case "eof_text_no_finish":
						return new Response(
							sseBytes([
								JSON.stringify({
									id: "chatcmpl-test",
									object: "chat.completion.chunk",
									model: "local-model",
									choices: [
										{
											index: 0,
											delta: { role: "assistant", content: "LOCAL" },
											finish_reason: null,
										},
									],
								}),
							]),
							{ status: 200, headers: sseHeaders },
						);
					case "eof_reasoning_no_finish":
						return new Response(
							sseBytes([
								JSON.stringify({
									id: "chatcmpl-reason-eof",
									object: "chat.completion.chunk",
									model: "local-model",
									choices: [
										{
											index: 0,
											delta: {
												role: "assistant",
												reasoning_content: "Thinking cut off",
											},
											finish_reason: null,
										},
									],
								}),
							]),
							{ status: 200, headers: sseHeaders },
						);
					case "length_with_done":
						return new Response(
							sseBytes([
								JSON.stringify({
									id: "chatcmpl-len",
									object: "chat.completion.chunk",
									model: "local-model",
									choices: [
										{
											index: 0,
											delta: { role: "assistant", content: "LOCAL" },
											finish_reason: null,
										},
									],
								}),
								JSON.stringify({
									id: "chatcmpl-len",
									object: "chat.completion.chunk",
									model: "local-model",
									choices: [{ index: 0, delta: {}, finish_reason: "length" }],
								}),
								"[DONE]",
							]),
							{ status: 200, headers: sseHeaders },
						);
					case "sentinel_free_explicit_stop":
						return new Response(
							sseBytes([
								JSON.stringify({
									id: "chatcmpl-nosentinel",
									object: "chat.completion.chunk",
									model: "local-model",
									choices: [
										{
											index: 0,
											delta: { role: "assistant", content: "DONE_NO_SENTINEL" },
											finish_reason: "stop",
										},
									],
								}),
							]),
							{ status: 200, headers: sseHeaders },
						);
					case "usage_after_finish":
						return new Response(
							sseBytes([
								JSON.stringify({
									id: "chatcmpl-usage-after",
									object: "chat.completion.chunk",
									model: "local-model",
									choices: [
										{
											index: 0,
											delta: { role: "assistant", content: "LIMITED" },
											finish_reason: "length",
										},
									],
								}),
								JSON.stringify({
									id: "chatcmpl-usage-after",
									object: "chat.completion.chunk",
									model: "local-model",
									choices: [],
									usage: { prompt_tokens: 25, completion_tokens: 9 },
								}),
								"[DONE]",
							]),
							{ status: 200, headers: sseHeaders },
						);
					case "valid_incremental_tool":
						return new Response(
							sseBytes([
								JSON.stringify({
									id: "chatcmpl-tool-ok",
									object: "chat.completion.chunk",
									model: "local-model",
									choices: [
										{
											index: 0,
											delta: {
												role: "assistant",
												tool_calls: [
													{
														index: 0,
														id: "call_1",
														type: "function",
														function: { name: "lookup", arguments: '{"q":' },
													},
												],
											},
											finish_reason: null,
										},
									],
								}),
								JSON.stringify({
									id: "chatcmpl-tool-ok",
									object: "chat.completion.chunk",
									model: "local-model",
									choices: [
										{
											index: 0,
											delta: {
												tool_calls: [
													{ index: 0, function: { arguments: '"ok"}' } },
												],
											},
											finish_reason: "tool_calls",
										},
									],
								}),
								"[DONE]",
							]),
							{ status: 200, headers: sseHeaders },
						);
					case "no_arg_tool":
						return new Response(
							sseBytes([
								JSON.stringify({
									id: "chatcmpl-noarg",
									object: "chat.completion.chunk",
									model: "local-model",
									choices: [
										{
											index: 0,
											delta: {
												role: "assistant",
												tool_calls: [
													{
														index: 0,
														id: "call_empty",
														type: "function",
														function: { name: "get_status", arguments: "" },
													},
												],
											},
											finish_reason: "tool_calls",
										},
									],
								}),
								"[DONE]",
							]),
							{ status: 200, headers: sseHeaders },
						);
					case "partial_tool_eof":
						return new Response(
							sseBytes([
								JSON.stringify({
									id: "chatcmpl-tool-eof",
									object: "chat.completion.chunk",
									model: "local-model",
									choices: [
										{
											index: 0,
											delta: {
												role: "assistant",
												tool_calls: [
													{
														index: 0,
														id: "call_cut_eof",
														type: "function",
														function: {
															name: "Write",
															arguments: '{"path":"src',
														},
													},
												],
											},
											finish_reason: null,
										},
									],
								}),
							]),
							{ status: 200, headers: sseHeaders },
						);
					case "partial_tool_done":
						return new Response(
							sseBytes([
								JSON.stringify({
									id: "chatcmpl-tool-done",
									object: "chat.completion.chunk",
									model: "local-model",
									choices: [
										{
											index: 0,
											delta: {
												role: "assistant",
												tool_calls: [
													{
														index: 0,
														id: "call_cut_done",
														type: "function",
														function: {
															name: "Write",
															arguments: '{"path":"src',
														},
													},
												],
											},
											finish_reason: "tool_calls",
										},
									],
								}),
								"[DONE]",
							]),
							{ status: 200, headers: sseHeaders },
						);
					case "partial_tool_length":
						return new Response(
							sseBytes([
								JSON.stringify({
									id: "chatcmpl-tool-len",
									object: "chat.completion.chunk",
									model: "local-model",
									choices: [
										{
											index: 0,
											delta: {
												role: "assistant",
												tool_calls: [
													{
														index: 0,
														id: "call_cut_len",
														type: "function",
														function: {
															name: "Write",
															arguments: '{"path":"src',
														},
													},
												],
											},
											finish_reason: "length",
										},
									],
								}),
								"[DONE]",
							]),
							{ status: 200, headers: sseHeaders },
						);
					case "upstream_error_object":
						return new Response(
							sseBytes([
								JSON.stringify({
									id: "chatcmpl-err",
									object: "chat.completion.chunk",
									model: "local-model",
									choices: [
										{
											index: 0,
											delta: { role: "assistant", content: "partial" },
											finish_reason: null,
										},
									],
								}),
								JSON.stringify({
									error: {
										type: "permission_error",
										code: "denied",
										message: "denied",
									},
								}),
								"[DONE]",
							]),
							{ status: 200, headers: sseHeaders },
						);
					case "client_cancellation": {
						const body = new ReadableStream<Uint8Array>({
							start(controller) {
								controller.enqueue(
									sseBytes([
										JSON.stringify({
											id: "chatcmpl-cancel",
											object: "chat.completion.chunk",
											model: "local-model",
											choices: [
												{
													index: 0,
													delta: { role: "assistant", content: "HOLD" },
													finish_reason: null,
												},
											],
										}),
									]),
								);
								// Keep stream open until client aborts/cancels.
							},
						});
						return new Response(body, { status: 200, headers: sseHeaders });
					}
					case "non_stream_length_control":
						return Response.json({
							id: "chatcmpl-nonstream-len",
							object: "chat.completion",
							model: "local-model",
							choices: [
								{
									index: 0,
									message: { role: "assistant", content: "CUT" },
									finish_reason: "length",
								},
							],
							usage: { prompt_tokens: 10, completion_tokens: 4 },
						});
					default:
						return new Response("unknown scenario", { status: 500 });
				}
			},
		});

		const mockPort = mockServer.port;
		if (mockPort === undefined) {
			throw new Error("Mock server failed to bind port");
		}

		// Seed scratch DB with ONLY the single local mock openai-compatible account.
		const db = new Database(dbPath);
		try {
			runMigrations(db, dbPath);
			db.run(
				"INSERT INTO accounts (id, name, provider, api_key, refresh_token, custom_endpoint, model_mappings, created_at) VALUES (?, ?, 'openai-compatible', 'sk-local-mock', 'sk-local-mock', ?, ?, ?)",
				[
					MOCK_ACCOUNT_ID,
					"local-mock",
					`http://127.0.0.1:${mockPort}/v1`,
					JSON.stringify({
						sonnet: "local-model",
						opus: "local-model",
						haiku: "local-model",
					}),
					Date.now(),
				],
			);
		} finally {
			db.close();
		}

		// Reserve a free loopback port for Router.
		const reservation = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch: () => new Response(),
		});
		routerPort = reservation.port ?? 0;
		reservation.stop(true);
		if (!routerPort) throw new Error("Failed to reserve router port");

		const compiledCli =
			process.env.HOV_ROUTER_TEST_COMPILED_CLI ||
			(existsSync(DEFAULT_COMPILED_CLI) ? DEFAULT_COMPILED_CLI : null);
		const cmd = compiledCli
			? [compiledCli, "--serve", "--port", String(routerPort)]
			: [
					process.execPath,
					"run",
					join(REPO_ROOT, "apps/cli/src/main.ts"),
					"--serve",
					"--port",
					String(routerPort),
				];

		routerProc = Bun.spawn(cmd, {
			cwd: scratchDir,
			env: {
				...process.env,
				HOME: scratchDir,
				XDG_CONFIG_HOME: scratchDir,
				HOV_ROUTER_DB_PATH: dbPath,
				HOV_ROUTER_CONFIG_PATH: join(scratchDir, "config.json"),
				HOV_ROUTER_PORT: String(routerPort),
				HOV_ROUTER_SHUTDOWN_DRAIN_MS: "500",
				// Keep pricing offline. Online, the first request's row waited
				// on outside pricing hosts and missed the 5 s deadline (#1327).
				CF_PRICING_OFFLINE: "1",
			},
			stdout: "pipe",
			stderr: "pipe",
		});
		routerStdout = new Response(routerProc.stdout).text();
		routerStderr = new Response(routerProc.stderr).text();

		// Wait for `/health` and assert version >= 8 before any `/v1/messages` request.
		let health: Record<string, unknown> | undefined;
		const deadline = Date.now() + 10_000;
		while (Date.now() < deadline) {
			try {
				const res = await fetch(`http://127.0.0.1:${routerPort}/health`);
				if (res.ok) {
					health = (await res.json()) as Record<string, unknown>;
					break;
				}
			} catch {
				// Not listening yet
			}
			await sleep(50);
		}
		if (!health) {
			throw new Error(
				`Router failed to start on 127.0.0.1:${routerPort} (stdout=${await routerStdout}, stderr=${await routerStderr})`,
			);
		}
		const version = String(health.version ?? "0.0.0");
		const major = Number.parseInt(version.split(".")[0] ?? "0", 10);
		expect(major).toBeGreaterThanOrEqual(8);
		expect(health.accounts).toBe(1);
	});

	afterAll(async () => {
		if (routerProc) {
			try {
				routerProc.kill("SIGTERM");
				await Promise.race([routerProc.exited, sleep(2_000)]);
			} catch {
				// Already exited
			}
		}
		mockServer?.stop(true);
		await Promise.allSettled([routerStdout, routerStderr]);
		if (scratchDir) {
			rmSync(scratchDir, { recursive: true, force: true });
		}
	});

	async function sendMessages(
		scenario: string,
		options: {
			stream?: boolean;
			abortAfterFirstChunk?: boolean;
			omitAnthropicVersion?: boolean;
		} = {},
	) {
		activeCase = scenario;
		sendCounts.set(scenario, 0);
		const stream = options.stream ?? true;
		const controller = new AbortController();
		const headers: Record<string, string> = {
			"content-type": "application/json",
			"x-hov-router-account-id": MOCK_ACCOUNT_ID,
		};
		if (!options.omitAnthropicVersion) {
			headers["anthropic-version"] = "2023-06-01";
		}

		const res = await fetch(`http://127.0.0.1:${routerPort}/v1/messages`, {
			method: "POST",
			headers,
			body: JSON.stringify({
				model: "claude-sonnet-4-5",
				max_tokens: 64,
				stream,
				messages: [{ role: "user", content: "ping" }],
			}),
			signal: controller.signal,
		});

		let raw = "";
		if (options.abortAfterFirstChunk && res.body) {
			const reader = res.body.getReader();
			const decoder = new TextDecoder();
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				raw += decoder.decode(value, { stream: true });
				if (raw.includes("text_delta")) {
					controller.abort();
					try {
						await reader.cancel("test abort");
					} catch {
						// Expected on abort
					}
					break;
				}
			}
		} else {
			raw = await res.text();
		}

		const row = await waitForFinalizedRequest(dbPath, lastSeenRowId, stream);
		lastSeenRowId = row.rowid;
		return {
			status: res.status,
			raw,
			events: stream ? parseSseEvents(raw) : [],
			row,
			sendCount: sendCounts.get(scenario) ?? 0,
		};
	}

	it("verifies the full #1234 streaming and non-streaming terminal matrix through compiled Router", async () => {
		const matrix: Array<{
			caseName: string;
			stopReason: string | null;
			errorType: string | null;
			messageStop: boolean;
			dbSuccess: number | null;
			terminalState: string | null;
			sendCount: number;
		}> = [];

		// 1. Clean control: stop + [DONE]
		{
			const r = await sendMessages("clean_stop");
			expect(r.status).toBe(200);
			const delta = r.events.find((e) => e.event === "message_delta");
			const stopReason = delta
				? JSON.parse(delta.data ?? "{}").delta?.stop_reason
				: null;
			expect(stopReason).toBe("end_turn");
			expect(r.events.some((e) => e.event === "message_stop")).toBe(true);
			expect(r.row.success).toBe(1);
			expect(r.row.stream_terminal_state).toBe("complete");
			expect(r.row.account_used).toBe(MOCK_ACCOUNT_ID);
			const attempt = parseAttemptSummary(r.row.routing_attempt_summary);
			if (attempt) {
				expect(attempt.winnerOrdinal).not.toBeNull();
			}
			expect(r.sendCount).toBe(1);
			matrix.push({
				caseName: "clean_stop",
				stopReason,
				errorType: null,
				messageStop: true,
				dbSuccess: r.row.success,
				terminalState: r.row.stream_terminal_state,
				sendCount: r.sendCount,
			});
		}

		// 2. Truncated text at EOF without finish_reason or [DONE] (Issue #1234 repro)
		{
			const r = await sendMessages("eof_text_no_finish");
			expect(r.status).toBe(200);
			expect(r.events.some((e) => e.event === "message_delta")).toBe(false);
			expect(r.events.some((e) => e.event === "message_stop")).toBe(false);
			const errEv = r.events.find((e) => e.event === "error");
			const errorType = errEv
				? JSON.parse(errEv.data ?? "{}").error?.type
				: null;
			expect(errorType).toBe("abrupt_stream_eof");
			expect(r.row.success).toBe(0);
			expect(r.row.stream_terminal_state).toBe("error");
			expect(r.row.error_message).toBe(
				"anthropic_midstream_error:abrupt_stream_eof",
			);
			const attempt = parseAttemptSummary(r.row.routing_attempt_summary);
			if (attempt) {
				expect(attempt.winnerOrdinal).toBeNull();
				expect(attempt.attempts[0]?.outcome).toBe("failed");
			}
			expect(r.sendCount).toBe(1);
			matrix.push({
				caseName: "eof_text_no_finish",
				stopReason: null,
				errorType,
				messageStop: false,
				dbSuccess: r.row.success,
				terminalState: r.row.stream_terminal_state,
				sendCount: r.sendCount,
			});
		}

		// 3. Truncated reasoning at EOF without finish_reason or [DONE]
		{
			const r = await sendMessages("eof_reasoning_no_finish");
			expect(r.status).toBe(200);
			expect(r.events.some((e) => e.event === "message_stop")).toBe(false);
			const errEv = r.events.find((e) => e.event === "error");
			const errorType = errEv
				? JSON.parse(errEv.data ?? "{}").error?.type
				: null;
			expect(errorType).toBe("abrupt_stream_eof");
			expect(r.row.success).toBe(0);
			expect(r.row.stream_terminal_state).toBe("error");
			expect(r.sendCount).toBe(1);
			matrix.push({
				caseName: "eof_reasoning_no_finish",
				stopReason: null,
				errorType,
				messageStop: false,
				dbSuccess: r.row.success,
				terminalState: r.row.stream_terminal_state,
				sendCount: r.sendCount,
			});
		}

		// 4. Explicit length + [DONE] -> max_tokens (NOT end_turn)
		{
			const r = await sendMessages("length_with_done");
			expect(r.status).toBe(200);
			const delta = r.events.find((e) => e.event === "message_delta");
			const stopReason = delta
				? JSON.parse(delta.data ?? "{}").delta?.stop_reason
				: null;
			expect(stopReason).toBe("max_tokens");
			expect(r.events.some((e) => e.event === "message_stop")).toBe(true);
			expect(r.row.success).toBe(1);
			expect(r.row.stream_terminal_state).toBe("complete");
			expect(r.sendCount).toBe(1);
			matrix.push({
				caseName: "length_with_done",
				stopReason,
				errorType: null,
				messageStop: true,
				dbSuccess: r.row.success,
				terminalState: r.row.stream_terminal_state,
				sendCount: r.sendCount,
			});
		}

		// 5. Sentinel-free explicit stop (no [DONE])
		{
			const r = await sendMessages("sentinel_free_explicit_stop");
			expect(r.status).toBe(200);
			const delta = r.events.find((e) => e.event === "message_delta");
			const stopReason = delta
				? JSON.parse(delta.data ?? "{}").delta?.stop_reason
				: null;
			expect(stopReason).toBe("end_turn");
			expect(r.events.some((e) => e.event === "message_stop")).toBe(true);
			expect(r.row.success).toBe(1);
			expect(r.row.stream_terminal_state).toBe("complete");
			expect(r.sendCount).toBe(1);
			matrix.push({
				caseName: "sentinel_free_explicit_stop",
				stopReason,
				errorType: null,
				messageStop: true,
				dbSuccess: r.row.success,
				terminalState: r.row.stream_terminal_state,
				sendCount: r.sendCount,
			});
		}

		// 6. Usage chunk after finish_reason
		{
			const r = await sendMessages("usage_after_finish");
			expect(r.status).toBe(200);
			const delta = r.events.find((e) => e.event === "message_delta");
			const parsed = JSON.parse(delta?.data ?? "{}");
			expect(parsed.delta?.stop_reason).toBe("max_tokens");
			expect(parsed.usage).toEqual({ input_tokens: 25, output_tokens: 9 });
			expect(r.row.success).toBe(1);
			expect(r.row.stream_terminal_state).toBe("complete");
			expect(r.row.input_tokens).toBe(25);
			expect(r.row.output_tokens).toBe(9);
			expect(r.sendCount).toBe(1);
			matrix.push({
				caseName: "usage_after_finish",
				stopReason: parsed.delta?.stop_reason ?? null,
				errorType: null,
				messageStop: true,
				dbSuccess: r.row.success,
				terminalState: r.row.stream_terminal_state,
				sendCount: r.sendCount,
			});
		}

		// 7. Valid incremental tool call
		{
			const r = await sendMessages("valid_incremental_tool");
			expect(r.status).toBe(200);
			const jsonDelta = r.events.find(
				(e) =>
					e.event === "content_block_delta" &&
					JSON.parse(e.data ?? "{}").delta?.type === "input_json_delta",
			);
			expect(JSON.parse(jsonDelta?.data ?? "{}").delta.partial_json).toBe(
				'{"q":"ok"}',
			);
			const delta = r.events.find((e) => e.event === "message_delta");
			const stopReason = delta
				? JSON.parse(delta.data ?? "{}").delta?.stop_reason
				: null;
			expect(stopReason).toBe("tool_use");
			expect(r.row.success).toBe(1);
			expect(r.row.stream_terminal_state).toBe("complete");
			expect(r.sendCount).toBe(1);
			matrix.push({
				caseName: "valid_incremental_tool",
				stopReason,
				errorType: null,
				messageStop: true,
				dbSuccess: r.row.success,
				terminalState: r.row.stream_terminal_state,
				sendCount: r.sendCount,
			});
		}

		// 8. No-argument tool call
		{
			const r = await sendMessages("no_arg_tool");
			expect(r.status).toBe(200);
			const jsonDelta = r.events.find(
				(e) =>
					e.event === "content_block_delta" &&
					JSON.parse(e.data ?? "{}").delta?.type === "input_json_delta",
			);
			expect(JSON.parse(jsonDelta?.data ?? "{}").delta.partial_json).toBe("{}");
			const delta = r.events.find((e) => e.event === "message_delta");
			const stopReason = delta
				? JSON.parse(delta.data ?? "{}").delta?.stop_reason
				: null;
			expect(stopReason).toBe("tool_use");
			expect(r.row.success).toBe(1);
			expect(r.row.stream_terminal_state).toBe("complete");
			expect(r.sendCount).toBe(1);
			matrix.push({
				caseName: "no_arg_tool",
				stopReason,
				errorType: null,
				messageStop: true,
				dbSuccess: r.row.success,
				terminalState: r.row.stream_terminal_state,
				sendCount: r.sendCount,
			});
		}

		// 9. Partial tool JSON + EOF without finish
		{
			const r = await sendMessages("partial_tool_eof");
			expect(r.status).toBe(200);
			expect(
				r.events.some(
					(e) =>
						e.event === "content_block_delta" &&
						JSON.parse(e.data ?? "{}").delta?.type === "input_json_delta",
				),
			).toBe(false);
			expect(r.events.some((e) => e.event === "message_stop")).toBe(false);
			const errEv = r.events.find((e) => e.event === "error");
			const errorType = errEv
				? JSON.parse(errEv.data ?? "{}").error?.type
				: null;
			expect(errorType).toBe("abrupt_stream_eof");
			expect(r.row.success).toBe(0);
			expect(r.row.stream_terminal_state).toBe("error");
			expect(r.sendCount).toBe(1);
			matrix.push({
				caseName: "partial_tool_eof",
				stopReason: null,
				errorType,
				messageStop: false,
				dbSuccess: r.row.success,
				terminalState: r.row.stream_terminal_state,
				sendCount: r.sendCount,
			});
		}

		// 10. Partial tool JSON + finish_reason:"tool_calls" + [DONE]
		{
			const r = await sendMessages("partial_tool_done");
			expect(r.status).toBe(200);
			expect(
				r.events.some(
					(e) =>
						e.event === "content_block_delta" &&
						JSON.parse(e.data ?? "{}").delta?.type === "input_json_delta",
				),
			).toBe(false);
			expect(r.events.some((e) => e.event === "message_stop")).toBe(false);
			const errEv = r.events.find((e) => e.event === "error");
			const errorType = errEv
				? JSON.parse(errEv.data ?? "{}").error?.type
				: null;
			expect(errorType).toBe("incomplete_tool_call");
			expect(r.row.success).toBe(0);
			expect(r.row.stream_terminal_state).toBe("error");
			expect(r.sendCount).toBe(1);
			matrix.push({
				caseName: "partial_tool_done",
				stopReason: null,
				errorType,
				messageStop: false,
				dbSuccess: r.row.success,
				terminalState: r.row.stream_terminal_state,
				sendCount: r.sendCount,
			});
		}

		// 11. Partial tool JSON + finish_reason:"length" + [DONE]
		{
			const r = await sendMessages("partial_tool_length");
			expect(r.status).toBe(200);
			expect(
				r.events.some(
					(e) =>
						e.event === "content_block_delta" &&
						JSON.parse(e.data ?? "{}").delta?.type === "input_json_delta",
				),
			).toBe(false);
			const delta = r.events.find((e) => e.event === "message_delta");
			const stopReason = delta
				? JSON.parse(delta.data ?? "{}").delta?.stop_reason
				: null;
			expect(stopReason).toBe("max_tokens");
			expect(r.events.some((e) => e.event === "message_stop")).toBe(true);
			expect(r.row.success).toBe(1);
			expect(r.row.stream_terminal_state).toBe("complete");
			expect(r.sendCount).toBe(1);
			matrix.push({
				caseName: "partial_tool_length",
				stopReason,
				errorType: null,
				messageStop: true,
				dbSuccess: r.row.success,
				terminalState: r.row.stream_terminal_state,
				sendCount: r.sendCount,
			});
		}

		// 12. Upstream SSE error object
		{
			const r = await sendMessages("upstream_error_object");
			expect(r.status).toBe(200);
			expect(r.events.some((e) => e.event === "message_stop")).toBe(false);
			const errEv = r.events.find((e) => e.event === "error");
			const errorType = errEv
				? JSON.parse(errEv.data ?? "{}").error?.type
				: null;
			expect(errorType).toBe("permission_error");
			expect(r.row.success).toBe(0);
			expect(r.row.stream_terminal_state).toBe("error");
			expect(r.sendCount).toBe(1);
			matrix.push({
				caseName: "upstream_error_object",
				stopReason: null,
				errorType,
				messageStop: false,
				dbSuccess: r.row.success,
				terminalState: r.row.stream_terminal_state,
				sendCount: r.sendCount,
			});
		}

		// 13. Client cancellation after committed visible output
		{
			const r = await sendMessages("client_cancellation", {
				abortAfterFirstChunk: true,
			});
			expect(r.status).toBe(200);
			expect(r.row.success).toBe(0);
			expect(r.row.stream_terminal_state).toBe("client_cancelled");
			expect(r.row.error_message).toBe("downstream_cancelled");
			expect(r.sendCount).toBe(1);
			matrix.push({
				caseName: "client_cancellation",
				stopReason: null,
				errorType: "downstream_cancelled",
				messageStop: false,
				dbSuccess: r.row.success,
				terminalState: r.row.stream_terminal_state,
				sendCount: r.sendCount,
			});
		}

		// 14. Non-stream length control (mapOpenAIFinishReason parity)
		{
			const r = await sendMessages("non_stream_length_control", {
				stream: false,
			});
			expect(r.status).toBe(200);
			const json = JSON.parse(r.raw) as { stop_reason?: string };
			expect(json.stop_reason).toBe("max_tokens");
			expect(r.row.success).toBe(1);
			expect(r.sendCount).toBe(1);
			matrix.push({
				caseName: "non_stream_length_control",
				stopReason: json.stop_reason ?? null,
				errorType: null,
				messageStop: false,
				dbSuccess: r.row.success,
				terminalState: r.row.stream_terminal_state,
				sendCount: r.sendCount,
			});
		}

		// 15. Truncated text at EOF without anthropic-version header (raw client parity)
		{
			const r = await sendMessages("eof_text_no_finish", {
				omitAnthropicVersion: true,
			});
			expect(r.status).toBe(200);
			expect(r.events.some((e) => e.event === "message_stop")).toBe(false);
			const errEv = r.events.find((e) => e.event === "error");
			const errorType = errEv
				? JSON.parse(errEv.data ?? "{}").error?.type
				: null;
			expect(errorType).toBe("abrupt_stream_eof");
			expect(r.row.success).toBe(0);
			expect(r.row.stream_terminal_state).toBe("error");
			expect(r.sendCount).toBe(1);
			matrix.push({
				caseName: "eof_text_no_finish_no_version_header",
				stopReason: null,
				errorType,
				messageStop: false,
				dbSuccess: r.row.success,
				terminalState: r.row.stream_terminal_state,
				sendCount: r.sendCount,
			});
		}

		// Confirm `/api/requests` history reflects saved outcomes consistently.
		const apiRes = await fetch(
			`http://127.0.0.1:${routerPort}/api/requests?limit=25`,
		);
		expect(apiRes.status).toBe(200);
		const apiRows = (await apiRes.json()) as Array<{
			success: boolean;
			streamTerminalState?: string | null;
		}>;
		expect(apiRows.length).toBeGreaterThanOrEqual(matrix.length);
		expect(apiRows.filter((row) => row.success === false).length).toBe(7);

		// Compact content-free verification matrix.
		console.info(
			JSON.stringify({
				revision: "loopback-1234-matrix",
				cases: matrix,
			}),
		);
	});
});
