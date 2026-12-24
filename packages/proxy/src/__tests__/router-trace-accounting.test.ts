/**
 * Joins a caller's trace to Router's own request rows. The proxy, database and
 * usage collector are the real ones; only the provider and the span receiver
 * are synthetic, on loopback.
 */
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AsyncDbWriter, DatabaseOperations } from "@hov-router/database";
import { getProvider } from "@hov-router/providers";
import type { Account } from "@hov-router/types";
import type { ProxyContext } from "../handlers";
import { handleProxy } from "../proxy";
import * as usage from "../usage-collector";

const TRACE = "12345678123456781234567812345678";
const OTHER_TRACE = "abcdefabcdefabcdefabcdefabcdefab";
const RETRY_TRACE = "23456789234567892345678923456789";
const UNPRICED_TRACE = "45678904567890456789045678904567";
const UNEXPORTED_TRACE = "34567893456789345678934567893456";
const CALL_1 = "1111111111111111";
const CALL_2 = "2222222222222222";
const SESSION = "0b5f9d0e-7c1a-4b57-9d53-3f0f0a6f1c11";
const ENV = {
	CF_PRICING_OFFLINE: "1",
	HOV_ROUTER_OVERLOAD_RETRY_ENABLED: "true",
	HOV_ROUTER_OVERLOAD_RETRY_MAX_ATTEMPTS: "2",
	HOV_ROUTER_OVERLOAD_RETRY_BASE_MS: "0",
	HOV_ROUTER_OVERLOAD_RETRY_MAX_MS: "0",
};

interface AccountingRow {
	call_span_id: string;
	request_span_id: string;
	request_id: string;
	status_code: number;
	success: number;
	provider_attempts: number;
	billing_type: string;
	cost_usd: number | null;
	cost_evidence: string;
}

/** The query the reference documents, so the published text is what is tested. */
const documentedQuery = (() => {
	const doc = readFileSync(
		join(import.meta.dir, "../../../../docs/reference.md"),
		"utf8",
	);
	const section = doc.split("#### Find what a trace used")[1] ?? "";
	return /```sql\n([\s\S]*?)```/.exec(section)?.[1] ?? "";
})();

/**
 * A status; or a stream that reports usage and then stops short of its end; or a
 * whole reply from a model with no price, alone or as the advisor.
 */
type Reply = number | "cut" | "unpriced" | "unpriced-advisor";
const CUT_STREAM = [
	[
		"message_start",
		{
			message: {
				id: "msg_1",
				type: "message",
				role: "assistant",
				model: "claude-opus-4-8",
				content: [],
				usage: { input_tokens: 1000, output_tokens: 1 },
			},
		},
	],
	[
		"content_block_start",
		{ index: 0, content_block: { type: "text", text: "" } },
	],
	[
		"content_block_delta",
		{ index: 0, delta: { type: "text_delta", text: "o" } },
	],
]
	.map(
		([type, body]) =>
			`event: ${type}\ndata: ${JSON.stringify({ type, ...(body as object) })}\n\n`,
	)
	.join("");

const replies: Reply[] = [];
const spans: Array<{ name: string; spanId: string }> = [];
const cleanup: Array<() => void> = [];
let db: DatabaseOperations;
let collector: usage.UsageCollector;
let ctx: ProxyContext;

beforeAll(async () => {
	const provider = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			await req.text();
			const status = replies.shift() ?? 500;
			if (status === "cut")
				return new Response(CUT_STREAM, {
					headers: { "content-type": "text/event-stream" },
				});
			return typeof status === "string" || status === 200
				? Response.json({
						id: "msg_1",
						type: "message",
						role: "assistant",
						model:
							status === "unpriced" ? "synthetic-no-price" : "claude-opus-4-8",
						content: [{ type: "text", text: "ok" }],
						stop_reason: "end_turn",
						usage: {
							input_tokens: 1000,
							output_tokens: 100,
							...(status === "unpriced-advisor"
								? {
										iterations: [
											{
												type: "message",
												input_tokens: 1000,
												output_tokens: 100,
											},
											{
												type: "advisor_message",
												model: "synthetic-no-price",
												input_tokens: 50_000,
												output_tokens: 5_000,
											},
										],
									}
								: {}),
						},
					})
				: Response.json(
						{ type: "error", error: { type: "synthetic", message: "no" } },
						{ status },
					);
		},
	});
	const receiver = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			const batch = await req.json();
			for (const resource of batch.resourceSpans)
				for (const scope of resource.scopeSpans) spans.push(...scope.spans);
			return Response.json({});
		},
	});
	for (const [key, value] of Object.entries({
		...ENV,
		HOV_ROUTER_OTLP_TRACES_ENDPOINT: `http://127.0.0.1:${receiver.port}/v1/traces`,
	})) {
		const previous = process.env[key];
		process.env[key] = value;
		cleanup.push(() => {
			if (previous === undefined) delete process.env[key];
			else process.env[key] = previous;
		});
	}
	db = new DatabaseOperations(":memory:", { cacheSize: -2048 });
	await db
		.getAdapter()
		.run(
			"INSERT INTO accounts (id, name, provider, api_key, custom_endpoint, created_at) VALUES (?, ?, ?, ?, ?, ?)",
			["a1", "a1", "anthropic", "synthetic-key", provider.url.origin, 1],
		);
	const writer = new AsyncDbWriter();
	collector = new usage.UsageCollector(
		db,
		writer,
		() => false,
		() => undefined,
	);
	for (const name of ["getUsageCollector", "tryGetUsageCollector"] as const) {
		const spy = spyOn(usage, name).mockReturnValue(collector);
		cleanup.push(() => spy.mockRestore());
	}
	cleanup.push(
		() => void provider.stop(true),
		() => void receiver.stop(true),
	);
	ctx = {
		strategy: { select: (accounts: Account[]) => accounts },
		dbOps: db,
		runtime: { port: 8080, clientId: "test" },
		config: {
			getUsageThrottlingFiveHourEnabled: () => false,
			getUsageThrottlingWeeklyEnabled: () => false,
			getSystemPromptCacheTtl1h: () => false,
			getAgentFrontmatterModelFallback: () => false,
			getModelScopedCapacityRouting: () => "exhausted",
			getStorePayloads: () => false,
		},
		provider: getProvider("anthropic"),
		refreshInFlight: new Map(),
		asyncWriter: writer,
	} as unknown as ProxyContext;
});

afterAll(async () => {
	collector.dispose();
	await collector.drain();
	await db.close();
	for (const step of cleanup.reverse()) step();
});

/** One request in SESSION; `answers` is what the provider sends in turn. */
async function send(traceparent: string | null, ...answers: Reply[]) {
	replies.push(...answers);
	const request = new Request("http://router.test/v1/messages", {
		method: "POST",
		headers: {
			"content-type": "application/json",
			"x-claude-code-session-id": SESSION,
			...(traceparent ? { traceparent } : {}),
		},
		body: JSON.stringify({
			model: "claude-opus-4-8",
			messages: [{ role: "user", content: "synthetic" }],
			max_tokens: 1,
			stream: answers.includes("cut"),
		}),
	});
	const response = await handleProxy(request, new URL(request.url), ctx);
	await response.text();
	await collector.drain();
	expect(replies).toEqual([]);
	return response.status;
}

const read = <T>(sql: string, ...params: object[]) =>
	db.getAdapter().queryMain<T>(sql, params);

const accounting = (trace: string) =>
	read<AccountingRow>(documentedQuery, { ":trace": trace, ":since": 0 });

test("finds a call's exact cost row and leaves out the rest of its session", async () => {
	expect(await send(`00-${TRACE}-${CALL_1}-01`, 200)).toBe(200);
	// Same session, same model, same moment: another trace, and no trace at all.
	expect(await send(`00-${OTHER_TRACE}-${CALL_1}-01`, 200)).toBe(200);
	expect(await send(null, 200)).toBe(200);

	expect(await read("SELECT id FROM requests")).toHaveLength(3);
	expect(
		await read("SELECT DISTINCT client_session_id FROM requests"),
	).toHaveLength(1);
	const rows = await accounting(TRACE);
	expect(rows).toHaveLength(1);
	expect(rows[0]).toMatchObject({
		call_span_id: CALL_1,
		status_code: 200,
		success: 1,
		provider_attempts: 1,
		cost_evidence: "priced",
	});
	expect(rows[0].cost_usd).toBeGreaterThan(0);

	// The stored span is the one a trace viewer shows, so the join works both ways.
	const deadline = performance.now() + 1_500;
	const exported = () => spans.filter((s) => s.name === "hov.router.request");
	while (exported().length < 2 && performance.now() < deadline)
		await Bun.sleep(5);
	expect(exported()[0].spanId).toBe(rows[0].request_span_id);
	expect(JSON.stringify(spans)).not.toContain(rows[0].request_id);
});

test("keeps every failed retry, and never prices one as zero", async () => {
	// Router retries inside one request; the client retries as new requests.
	expect(await send(`00-${RETRY_TRACE}-${CALL_1}-01`, 529, 200)).toBe(200);
	expect(await send(`00-${RETRY_TRACE}-${CALL_2}-01`, 400)).toBe(400);
	expect(await send(`00-${RETRY_TRACE}-${CALL_2}-01`, 400)).toBe(400);
	await send(`00-${RETRY_TRACE}-${CALL_2}-01`, "cut");
	expect(await send(`00-${RETRY_TRACE}-${CALL_2}-01`, 200)).toBe(200);

	const rows = await accounting(RETRY_TRACE);
	expect(
		rows.map((r) => [
			r.call_span_id,
			r.success,
			r.provider_attempts,
			r.cost_evidence,
		]),
	).toEqual([
		[CALL_1, 1, 2, "priced"],
		[CALL_2, 0, 1, "unknown"],
		[CALL_2, 0, 1, "unknown"],
		[CALL_2, 0, 1, "partial"],
		[CALL_2, 1, 1, "priced"],
	]);
	expect(new Set(rows.map((r) => r.request_span_id)).size).toBe(5);
	for (const row of rows)
		expect(row.cost_usd === null).toBe(row.cost_evidence === "unknown");
});

test("shows usage it could not price as unknown or partial, never as zero", async () => {
	await send(`00-${UNPRICED_TRACE}-${CALL_1}-01`, "unpriced");
	await send(`00-${UNPRICED_TRACE}-${CALL_2}-01`, "unpriced-advisor");

	const [unpriced, advised] = await accounting(UNPRICED_TRACE);
	expect(unpriced).toMatchObject({
		success: 1,
		cost_usd: null,
		cost_evidence: "unknown",
	});
	expect(advised).toMatchObject({ success: 1, cost_evidence: "partial" });
	expect(advised.cost_usd).toBeGreaterThan(0);
});

test("saves no trace identity while span export is off", async () => {
	delete process.env.HOV_ROUTER_OTLP_TRACES_ENDPOINT;
	expect(await send(`00-${UNEXPORTED_TRACE}-${CALL_1}-01`, 200)).toBe(200);
	expect(await accounting(UNEXPORTED_TRACE)).toEqual([]);
	expect(
		await read(
			"SELECT id FROM requests WHERE INSTR(routing_attempt_summary, :trace)",
			{ ":trace": UNEXPORTED_TRACE },
		),
	).toEqual([]);
});
