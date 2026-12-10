import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	mock,
	spyOn,
} from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	AsyncDbWriter,
	DatabaseFactory,
	type DatabaseOperations,
} from "@hov-router/database";
import type { Account } from "@hov-router/types";
import type { ProxyContext } from "../handlers";
import { INTERNAL_PROBE_SECRET_HEADER } from "../handlers";
import { processProxyResponse } from "../handlers/response-processor";
import { handleProxy } from "../proxy";
import * as usageCollectorModule from "../usage-collector";
import { UsageCollector } from "../usage-collector";

const PROBE_SECRET = "test-keepalive-probe-secret";

describe("account usage single increment, keepalive session bypass, and spoof stripping", () => {
	let dir: string;
	let dbOps: DatabaseOperations;
	let asyncWriter: AsyncDbWriter;
	let collector: UsageCollector;
	let restoreCollector = (): void => {};
	const originalFetch = globalThis.fetch;

	beforeEach(async () => {
		dir = mkdtempSync(join(tmpdir(), "hov-router-usage-single-"));
		DatabaseFactory.initialize(join(dir, "router.db"));
		dbOps = DatabaseFactory.getInstance();
		asyncWriter = new AsyncDbWriter();
		collector = new UsageCollector(dbOps, asyncWriter, () => false);
		const reqSpy = spyOn(
			usageCollectorModule,
			"getUsageCollector",
		).mockReturnValue(collector);
		const optSpy = spyOn(
			usageCollectorModule,
			"tryGetUsageCollector",
		).mockReturnValue(collector);
		restoreCollector = () => {
			reqSpy.mockRestore();
			optSpy.mockRestore();
		};
	});

	afterEach(async () => {
		globalThis.fetch = originalFetch;
		restoreCollector();
		restoreCollector = () => {};
		await asyncWriter.dispose();
		await DatabaseFactory.reset();
		rmSync(dir, { recursive: true, force: true });
	});

	async function drainAsyncWriter(): Promise<void> {
		await new Promise<void>((resolve) => {
			asyncWriter.enqueue(async () => {
				resolve();
			});
		});
	}

	async function insertAccount(id: string): Promise<Account> {
		const now = Date.now();
		await dbOps.getAdapter().run(
			`INSERT INTO accounts (
				id, name, provider, api_key, refresh_token, access_token,
				expires_at, created_at, request_count, total_requests,
				session_start, session_request_count, paused, priority
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, NULL, 0, 0, 0)`,
			[id, id, "anthropic", "sk-test-key", "", null, null, now],
		);
		const acct = await dbOps.getAccount(id);
		if (!acct) throw new Error(`Account ${id} not found`);
		return acct;
	}

	function makeCtx(
		account: Account,
		observedSelectHeaders?: Headers[],
	): ProxyContext {
		return {
			strategy: {
				select: mock((_accounts: Account[], meta?: { headers?: Headers }) => {
					if (meta?.headers) {
						observedSelectHeaders?.push(new Headers(meta.headers));
					}
					return [account];
				}),
			},
			dbOps,
			runtime: { port: 8080, clientId: "test" },
			internalProbeSecret: PROBE_SECRET,
			config: {
				getUsageThrottlingFiveHourEnabled: () => false,
				getUsageThrottlingWeeklyEnabled: () => false,
				getSystemPromptCacheTtl1h: () => false,
				getAgentFrontmatterModelFallback: () => false,
				getStorePayloads: () => false,
			},
			provider: {
				name: "anthropic",
				canHandle: () => true,
				buildUrl: () => "https://upstream.test/v1/messages",
				prepareHeaders: (headers: Headers) => new Headers(headers),
				processResponse: async (response: Response) => response,
				parseRateLimit: () => ({ isRateLimited: false, resetTime: null }),
			},
			refreshInFlight: new Map(),
			asyncWriter,
		} as unknown as ProxyContext;
	}

	it("increments account usage once (not twice) per delivered request across response-processor + UsageCollector", async () => {
		const account = await insertAccount("acct-single");
		const ctx = makeCtx(account);
		globalThis.fetch = mock(
			async () =>
				new Response(
					JSON.stringify({
						id: "msg_1",
						type: "message",
						role: "assistant",
						content: [{ type: "text", text: "ok" }],
						usage: { input_tokens: 10, output_tokens: 5 },
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				),
		) as unknown as typeof fetch;

		const req = new Request("http://proxy.local/v1/messages", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-hov-router-account-id": account.id,
			},
			body: JSON.stringify({
				model: "claude-haiku-4-5",
				max_tokens: 16,
				messages: [{ role: "user", content: "hi" }],
			}),
		});

		const res = await handleProxy(req, new URL(req.url), ctx);
		expect(res.status).toBe(200);
		await res.text();
		await drainAsyncWriter();

		const after = await dbOps.getAccount(account.id);
		expect(after?.request_count).toBe(1);
		expect(after?.total_requests).toBe(1);
		expect(after?.session_request_count).toBe(1);
		expect(after?.session_start).not.toBeNull();
	});

	it("trusted keepalive replay increments usage once without starting a session window", async () => {
		const account = await insertAccount("acct-keepalive");
		const ctx = makeCtx(account);
		globalThis.fetch = mock(
			async () =>
				new Response(
					JSON.stringify({
						id: "msg_ka",
						type: "message",
						role: "assistant",
						content: [{ type: "text", text: "ok" }],
						usage: { input_tokens: 10, output_tokens: 1 },
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				),
		) as unknown as typeof fetch;

		const req = new Request("http://proxy.local/v1/messages", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-hov-router-account-id": account.id,
				"x-hov-router-keepalive": "true",
				"x-hov-router-bypass-session": "true",
				[INTERNAL_PROBE_SECRET_HEADER]: PROBE_SECRET,
			},
			body: JSON.stringify({
				model: "claude-haiku-4-5",
				max_tokens: 1,
				messages: [{ role: "user", content: "ping" }],
			}),
		});

		const res = await handleProxy(req, new URL(req.url), ctx);
		expect(res.status).toBe(200);
		await res.text();
		await drainAsyncWriter();

		const after = await dbOps.getAccount(account.id);
		expect(after?.request_count).toBe(1);
		expect(after?.total_requests).toBe(1);
		expect(after?.session_start).toBeNull();
		expect(after?.session_request_count).toBe(0);
	});

	it("strips spoofed x-hov-router-bypass-session at ingress and ignores untrusted bypass in response-processor", async () => {
		const account = await insertAccount("acct-spoof");
		const observedSelectHeaders: Headers[] = [];
		const ctx = makeCtx(account, observedSelectHeaders);
		let upstreamHeaders: Headers | null = null;
		globalThis.fetch = mock(async (input: RequestInfo | URL) => {
			const upstream = input instanceof Request ? input : new Request(input);
			upstreamHeaders = new Headers(upstream.headers);
			return new Response(
				JSON.stringify({
					id: "msg_spoof",
					type: "message",
					role: "assistant",
					content: [{ type: "text", text: "ok" }],
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}) as unknown as typeof fetch;

		const req = new Request("http://proxy.local/v1/messages", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-hov-router-bypass-session": "true",
			},
			body: JSON.stringify({
				model: "claude-haiku-4-5",
				max_tokens: 16,
				messages: [{ role: "user", content: "spoof" }],
			}),
		});

		const res = await handleProxy(req, new URL(req.url), ctx);
		expect(res.status).toBe(200);
		await res.text();
		await drainAsyncWriter();

		// Ingress stripped the spoofed header before selection and forwarding
		expect(req.headers.has("x-hov-router-bypass-session")).toBe(false);
		expect(observedSelectHeaders).toHaveLength(1);
		expect(observedSelectHeaders[0]?.has("x-hov-router-bypass-session")).toBe(
			false,
		);
		expect(upstreamHeaders).not.toBeNull();
		expect(upstreamHeaders?.has("x-hov-router-bypass-session")).toBe(false);

		// Session tracking was NOT bypassed
		const afterIngress = await dbOps.getAccount(account.id);
		expect(afterIngress?.request_count).toBe(1);
		expect(afterIngress?.session_start).not.toBeNull();
		expect(afterIngress?.session_request_count).toBe(1);

		// Defense-in-depth: direct processProxyResponse call with untrusted
		// x-hov-router-bypass-session (no valid keepalive secret) also starts session
		const directAccount = await insertAccount("acct-direct-spoof");
		const directCtx = makeCtx(directAccount);
		await processProxyResponse(
			new Response("ok", { status: 200 }),
			directAccount,
			directCtx,
			{
				headers: new Headers({
					"x-hov-router-bypass-session": "true",
					"x-hov-router-keepalive": "true",
				}),
			},
		);
		await drainAsyncWriter();

		const afterDirect = await dbOps.getAccount(directAccount.id);
		expect(afterDirect?.request_count).toBe(1);
		expect(afterDirect?.session_start).not.toBeNull();
		expect(afterDirect?.session_request_count).toBe(1);
	});
});
