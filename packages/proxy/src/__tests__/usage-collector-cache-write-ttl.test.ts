import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { AsyncDbWriter, DatabaseOperations } from "@hov-router/database";
import { UsageCollector } from "../usage-collector";
import type { StartMessage } from "../worker-messages";

// Bundled Claude prices only: these fixtures must never fetch models.dev.
let ambientOffline: string | undefined;
beforeAll(() => {
	ambientOffline = process.env.CF_PRICING_OFFLINE;
	process.env.CF_PRICING_OFFLINE = "1";
});
afterAll(() => {
	if (ambientOffline === undefined) delete process.env.CF_PRICING_OFFLINE;
	else process.env.CF_PRICING_OFFLINE = ambientOffline;
});

// Opus 5.5 per 1M: input 4, output 20, 5-minute write 5, one-hour write 8.
const MODEL = "claude-opus-5-5";

interface PersistedWrite {
	cache_creation_input_tokens: number | null;
	cache_creation_1h_input_tokens: number | null;
	cost_usd: number | null;
}

async function persist(response: {
	json?: unknown;
	events?: unknown[];
}): Promise<PersistedWrite> {
	const db = new DatabaseOperations(":memory:", { cacheSize: -2048 });
	const collector = new UsageCollector(
		db,
		new AsyncDbWriter(),
		() => false,
		() => {},
	);
	const isStream = response.events !== undefined;
	try {
		const start: StartMessage = {
			type: "start",
			messageId: "ttl",
			requestId: "ttl",
			accountId: null,
			method: "POST",
			path: "/v1/messages",
			timestamp: Date.now(),
			requestHeaders: {},
			requestBody: null,
			project: null,
			responseStatus: 200,
			responseHeaders: {},
			isStream,
			providerName: "anthropic",
			accountBillingType: null,
			accountName: null,
			agentUsed: null,
			originalModel: null,
			appliedModel: null,
			comboName: null,
			comboModelOverrideFrom: null,
			comboModelOverrideTo: null,
			apiKeyId: null,
			apiKeyName: null,
			retryAttempt: 0,
			failoverAttempts: 0,
		};
		collector.handleStart(start);
		for (const event of response.events ?? []) {
			const { type } = event as { type: string };
			collector.handleChunk(
				"ttl",
				new TextEncoder().encode(
					`event: ${type}\ndata: ${JSON.stringify(event)}\n\n`,
				),
			);
		}
		await collector.handleEnd({
			type: "end",
			requestId: "ttl",
			success: true,
			...(response.json
				? {
						responseBody: Buffer.from(JSON.stringify(response.json)).toString(
							"base64",
						),
					}
				: {}),
		});
		await collector.drain();
		const row = await db
			.getAdapter()
			.getMain<PersistedWrite>(
				"SELECT cache_creation_input_tokens, cache_creation_1h_input_tokens, cost_usd FROM requests WHERE id = 'ttl'",
			);
		if (!row) throw new Error("request was not saved");
		return row;
	} finally {
		collector.dispose();
		await collector.drain();
		await db.close();
	}
}

const split = (oneHour: number, fiveMinute: number) => ({
	ephemeral_5m_input_tokens: fiveMinute,
	ephemeral_1h_input_tokens: oneHour,
});

describe("one-hour cache writes", () => {
	it("keeps the message_start split when a later delta has only the total", async () => {
		const row = await persist({
			events: [
				{
					type: "message_start",
					message: {
						model: MODEL,
						usage: {
							input_tokens: 0,
							cache_creation_input_tokens: 1_000_000,
							cache_creation: split(600_000, 400_000),
							output_tokens: 0,
						},
					},
				},
				{
					type: "message_delta",
					usage: {
						cache_creation_input_tokens: 1_000_000,
						output_tokens: 1_000,
					},
				},
			],
		});
		expect(row.cache_creation_input_tokens).toBe(1_000_000);
		expect(row.cache_creation_1h_input_tokens).toBe(600_000);
		expect(row.cost_usd).toBeCloseTo(0.6 * 8 + 0.4 * 5 + 0.02, 9);
	});

	it("reads the split from a non-streaming body", async () => {
		const row = await persist({
			json: {
				model: MODEL,
				usage: {
					input_tokens: 0,
					cache_creation_input_tokens: 1_000_000,
					cache_creation: split(1_000_000, 0),
					output_tokens: 1_000,
				},
			},
		});
		expect(row.cache_creation_1h_input_tokens).toBe(1_000_000);
		expect(row.cost_usd).toBeCloseTo(8.02, 9);
	});

	it("stores NULL when the provider reports no split, and 0 when it says none", async () => {
		const usage = {
			input_tokens: 0,
			cache_creation_input_tokens: 1_000_000,
			output_tokens: 1_000,
		};
		const unknown = await persist({ json: { model: MODEL, usage } });
		expect(unknown.cache_creation_1h_input_tokens).toBeNull();
		expect(unknown.cost_usd).toBeCloseTo(5.02, 9);

		const none = await persist({
			json: {
				model: MODEL,
				usage: { ...usage, cache_creation: split(0, 1_000_000) },
			},
		});
		expect(none.cache_creation_1h_input_tokens).toBe(0);
		expect(none.cost_usd).toBeCloseTo(5.02, 9);
	});

	const start = (model: string) => ({
		type: "message_start",
		message: {
			model,
			usage: {
				input_tokens: 0,
				cache_creation_input_tokens: 1_000_000,
				cache_creation: split(1_000_000, 0),
				output_tokens: 1,
			},
		},
	});
	const fallbackBlock = {
		type: "content_block_start",
		content_block: {
			type: "fallback",
			from: { model: "claude-opus-5" },
			to: { model: MODEL },
		},
	};
	const delta = (usage: Record<string, unknown>) => ({
		type: "message_delta",
		usage: {
			cache_creation_input_tokens: 1_000_000,
			output_tokens: 1_000,
			...usage,
		},
	});

	it("drops the first model's split once a fallback model's usage arrives", async () => {
		const row = await persist({
			events: [start("claude-opus-5"), fallbackBlock, delta({})],
		});
		expect(row.cache_creation_1h_input_tokens).toBeNull();
		expect(row.cost_usd).toBeCloseTo(5.02, 9);
	});

	it("keeps a split the fallback model reports itself", async () => {
		const row = await persist({
			events: [
				start("claude-opus-5"),
				fallbackBlock,
				delta({ cache_creation: split(1_000_000, 0) }),
			],
		});
		expect(row.cache_creation_1h_input_tokens).toBe(1_000_000);
		expect(row.cost_usd).toBeCloseTo(8.02, 9);
	});

	it("keeps the split with the counters' owner when no later usage arrives", async () => {
		const row = await persist({
			events: [start("claude-opus-5"), fallbackBlock, { type: "ping" }],
		});
		expect(row.cache_creation_1h_input_tokens).toBe(1_000_000);
	});

	it("drops an earlier split when only iterations name the fallback model", async () => {
		const row = await persist({
			events: [
				start("claude-opus-5"),
				delta({
					iterations: [
						{
							type: "fallback_message",
							model: MODEL,
							output_tokens: 1_000,
							cache_creation_input_tokens: 1_000_000,
						},
					],
				}),
			],
		});
		expect(row.cache_creation_1h_input_tokens).toBeNull();
	});

	it("never counts more one-hour tokens than cache writes", async () => {
		const row = await persist({
			json: {
				model: MODEL,
				usage: {
					input_tokens: 0,
					cache_creation_input_tokens: 100,
					cache_creation: split(500, 0),
					output_tokens: 0,
				},
			},
		});
		expect(row.cache_creation_1h_input_tokens).toBe(100);
	});

	it("prices each fallback and advisor iteration's own split", async () => {
		const iteration = (type: string, model: string) => ({
			type,
			model,
			input_tokens: 0,
			output_tokens: 1_000,
			cache_creation_input_tokens: 1_000_000,
			cache_creation: split(1_000_000, 0),
		});
		const row = await persist({
			json: {
				model: MODEL,
				content: [
					{
						type: "fallback",
						from: { model: "claude-opus-5" },
						to: { model: MODEL },
					},
				],
				usage: {
					input_tokens: 0,
					cache_creation_input_tokens: 1_000_000,
					cache_creation: split(1_000_000, 0),
					output_tokens: 1_000,
					iterations: [
						iteration("message", "claude-opus-5"),
						iteration("fallback_message", MODEL),
						iteration("advisor_message", MODEL),
					],
				},
			},
		});
		// Opus 5: one-hour write 10, output 25. Opus 5.5 twice: 8 and 20.
		expect(row.cost_usd).toBeCloseTo(10.025 + 8.02 + 8.02, 9);
	});

	it("prices a truncated iterations snapshot's split", async () => {
		const row = await persist({
			json: {
				model: MODEL,
				content: [
					{
						type: "fallback",
						from: { model: "claude-opus-5" },
						to: { model: MODEL },
					},
				],
				usage: {
					input_tokens: 0,
					output_tokens: 1_000,
					iterations: Array.from({ length: 100 }, (_, i) => ({
						type: i === 99 ? "fallback_message" : "message",
						model: MODEL,
						output_tokens: 0 + 10,
						cache_creation_input_tokens: 10_000,
						cache_creation: split(10_000, 0),
					})),
				},
			},
		});
		// 1M one-hour writes at 8 and 1,000 output tokens at 20.
		expect(row.cost_usd).toBeCloseTo(8.02, 9);
	});
});
