/**
 * Tests for RequestRepository.aggregateTokensByModel — the requests-side
 * aggregation feeding the Window Value Ledger (issue #252, task P1.3). Rows
 * are inserted with raw SQL (not repo.save(), which stamps its own
 * Date.now() timestamp) so each test can pin an exact `timestamp` and
 * exercise the [fromMs, toMs) boundary precisely.
 */
import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { logBus } from "@hov-router/logger";
import { BunSqlAdapter } from "../../adapters/bun-sql-adapter";
import { runMigrations } from "../../migrations";
import { RequestRepository } from "../request.repository";

interface SeedRow {
	id: string;
	timestamp: number;
	path?: string;
	billingType?: string | null;
	model?: string | null;
	accountId?: string;
	inputTokens?: number | null;
	cacheReadInputTokens?: number | null;
	cacheCreationInputTokens?: number | null;
	outputTokens?: number | null;
}

const NO_LONG_CONTEXT = {
	requestCount: 0,
	inputTokens: 0,
	cacheReadInputTokens: 0,
	cacheCreationInputTokens: 0,
	outputTokens: 0,
};

function seed(db: Database, row: SeedRow): void {
	db.run(
		`INSERT INTO requests (
			id, timestamp, method, path, account_used, status_code, success,
			model, billing_type, input_tokens, cache_read_input_tokens,
			cache_creation_input_tokens, output_tokens
		) VALUES (?, ?, 'POST', ?, ?, 200, 1, ?, ?, ?, ?, ?, ?)`,
		[
			row.id,
			row.timestamp,
			row.path ?? "/v1/messages",
			row.accountId ?? "acc1",
			row.model ?? "claude-sonnet-5",
			row.billingType === undefined ? "plan" : row.billingType,
			row.inputTokens === undefined ? 100 : row.inputTokens,
			row.cacheReadInputTokens === undefined ? 10 : row.cacheReadInputTokens,
			row.cacheCreationInputTokens === undefined
				? 5
				: row.cacheCreationInputTokens,
			row.outputTokens === undefined ? 50 : row.outputTokens,
		],
	);
}

describe("RequestRepository.aggregateTokensByModel", () => {
	let db: Database;
	let repo: RequestRepository;

	beforeEach(() => {
		db = new Database(":memory:");
		runMigrations(db);
		repo = new RequestRepository(new BunSqlAdapter(db));
	});

	it("aggregates matching rows into a single per-model group", async () => {
		seed(db, { id: "r1", timestamp: 1000, model: "claude-sonnet-5" });
		seed(db, { id: "r2", timestamp: 2000, model: "claude-sonnet-5" });

		const rows = await repo.aggregateTokensByModel("acc1", 0, 5000);
		expect(rows).toEqual([
			{
				model: "claude-sonnet-5",
				requestCount: 2,
				inputTokens: 200,
				cacheReadInputTokens: 20,
				cacheCreationInputTokens: 10,
				outputTokens: 100,
				longContext: NO_LONG_CONTEXT,
			},
		]);
	});

	it("groups distinct models into separate rows", async () => {
		seed(db, { id: "r1", timestamp: 1000, model: "claude-sonnet-5" });
		seed(db, { id: "r2", timestamp: 1000, model: "claude-opus-4" });

		const rows = await repo.aggregateTokensByModel("acc1", 0, 5000);
		const byModel = Object.fromEntries(rows.map((r) => [r.model, r]));
		expect(Object.keys(byModel).sort()).toEqual([
			"claude-opus-4",
			"claude-sonnet-5",
		]);
		expect(byModel["claude-sonnet-5"].requestCount).toBe(1);
		expect(byModel["claude-opus-4"].requestCount).toBe(1);
	});

	it("excludes rows before fromMs and at/after toMs (half-open range)", async () => {
		seed(db, { id: "before", timestamp: 999 });
		seed(db, { id: "at-from", timestamp: 1000 });
		seed(db, { id: "inside", timestamp: 1500 });
		seed(db, { id: "at-to", timestamp: 2000 });
		seed(db, { id: "after", timestamp: 2001 });

		const rows = await repo.aggregateTokensByModel("acc1", 1000, 2000);
		expect(rows).toHaveLength(1);
		// at-from + inside only => 2 requests; at-to and after/before excluded.
		expect(rows[0].requestCount).toBe(2);
	});

	it("excludes /v1/messages/count_tokens (exact path equality, not prefix)", async () => {
		seed(db, { id: "messages", timestamp: 1000, path: "/v1/messages" });
		seed(db, {
			id: "count-tokens",
			timestamp: 1000,
			path: "/v1/messages/count_tokens",
		});

		const rows = await repo.aggregateTokensByModel("acc1", 0, 5000);
		expect(rows).toHaveLength(1);
		expect(rows[0].requestCount).toBe(1);
	});

	it("excludes non-plan billing_type rows", async () => {
		seed(db, { id: "plan", timestamp: 1000, billingType: "plan" });
		seed(db, { id: "api", timestamp: 1000, billingType: "api" });
		seed(db, { id: "null-billing", timestamp: 1000, billingType: null });

		const rows = await repo.aggregateTokensByModel("acc1", 0, 5000);
		expect(rows).toHaveLength(1);
		expect(rows[0].requestCount).toBe(1);
	});

	it("excludes rows for other accounts", async () => {
		seed(db, { id: "mine", timestamp: 1000, accountId: "acc1" });
		seed(db, { id: "theirs", timestamp: 1000, accountId: "acc2" });

		const rows = await repo.aggregateTokensByModel("acc1", 0, 5000);
		expect(rows).toHaveLength(1);
		expect(rows[0].requestCount).toBe(1);
	});

	it("treats NULL token columns as 0 rather than dropping the row or producing NULL sums", async () => {
		seed(db, {
			id: "nulls",
			timestamp: 1000,
			inputTokens: null,
			cacheReadInputTokens: null,
			cacheCreationInputTokens: null,
			outputTokens: null,
		});

		const rows = await repo.aggregateTokensByModel("acc1", 0, 5000);
		expect(rows).toEqual([
			{
				model: "claude-sonnet-5",
				requestCount: 1,
				inputTokens: 0,
				cacheReadInputTokens: 0,
				cacheCreationInputTokens: 0,
				outputTokens: 0,
				longContext: NO_LONG_CONTEXT,
			},
		]);
	});

	it("pro-gate r1 P1: splits requests over 100,000 prompt tokens into longContext (exactly 100,000 stays base)", async () => {
		seed(db, {
			id: "at-threshold",
			timestamp: 1000,
			inputTokens: 60_000,
			cacheReadInputTokens: 39_000,
			cacheCreationInputTokens: 1_000,
			outputTokens: 7,
		});
		let rows = await repo.aggregateTokensByModel("acc1", 0, 5000);
		expect(rows[0].longContext).toEqual(NO_LONG_CONTEXT);

		seed(db, {
			id: "over-threshold",
			timestamp: 2000,
			inputTokens: 60_000,
			cacheReadInputTokens: 39_000,
			cacheCreationInputTokens: 1_001,
			outputTokens: 9,
		});
		rows = await repo.aggregateTokensByModel("acc1", 0, 5000);
		expect(rows).toEqual([
			{
				model: "claude-sonnet-5",
				requestCount: 2,
				inputTokens: 120_000,
				cacheReadInputTokens: 78_000,
				cacheCreationInputTokens: 2_001,
				outputTokens: 16,
				longContext: {
					requestCount: 1,
					inputTokens: 60_000,
					cacheReadInputTokens: 39_000,
					cacheCreationInputTokens: 1_001,
					outputTokens: 9,
				},
			},
		]);
	});

	it("pro-gate r1 P1: NULL token columns count as prompt 0 and stay out of longContext", async () => {
		seed(db, {
			id: "nulls",
			timestamp: 1000,
			inputTokens: null,
			cacheReadInputTokens: null,
			cacheCreationInputTokens: null,
			outputTokens: 500_000,
		});
		const rows = await repo.aggregateTokensByModel("acc1", 0, 5000);
		expect(rows[0].outputTokens).toBe(500_000);
		expect(rows[0].longContext).toEqual(NO_LONG_CONTEXT);
	});

	it("returns an empty array when nothing matches", async () => {
		const rows = await repo.aggregateTokensByModel("acc1", 0, 5000);
		expect(rows).toEqual([]);
	});

	describe("advisor tokens (R14)", () => {
		const OPUS_ADVISOR = {
			model: "claude-opus-4",
			inputTokens: 7,
			outputTokens: 3,
			cacheReadInputTokens: 2,
			cacheCreationInputTokens: 1,
		};

		function seedAdvisor(
			id: string,
			advisorUsage: unknown,
			opts: { billingType?: string | null; timestamp?: number } = {},
		): void {
			seed(db, {
				id,
				timestamp: opts.timestamp ?? 1000,
				model: "claude-sonnet-5",
				billingType: opts.billingType,
			});
			db.run("UPDATE requests SET advisor_usage = ? WHERE id = ?", [
				typeof advisorUsage === "string"
					? advisorUsage
					: JSON.stringify(advisorUsage),
				id,
			]);
		}

		it("adds advisor tokens to the advisor model's own line with zero request count", async () => {
			seedAdvisor("a1", [OPUS_ADVISOR]);

			const rows = await repo.aggregateTokensByModel("acc1", 0, 5000);
			const byModel = Object.fromEntries(rows.map((r) => [r.model, r]));
			expect(byModel["claude-sonnet-5"]).toEqual({
				model: "claude-sonnet-5",
				requestCount: 1,
				inputTokens: 100,
				cacheReadInputTokens: 10,
				cacheCreationInputTokens: 5,
				outputTokens: 50,
				longContext: NO_LONG_CONTEXT,
			});
			expect(byModel["claude-opus-4"]).toEqual({
				model: "claude-opus-4",
				requestCount: 0,
				inputTokens: 7,
				cacheReadInputTokens: 2,
				cacheCreationInputTokens: 1,
				outputTokens: 3,
				longContext: NO_LONG_CONTEXT,
			});
		});

		it("merges into an existing executor line for the same model without adding a request", async () => {
			seed(db, { id: "x1", timestamp: 1000, model: "claude-opus-4" });
			seedAdvisor("a1", [OPUS_ADVISOR]);

			const rows = await repo.aggregateTokensByModel("acc1", 0, 5000);
			const opus = rows.find((r) => r.model === "claude-opus-4");
			expect(opus).toEqual({
				model: "claude-opus-4",
				requestCount: 1,
				inputTokens: 107,
				cacheReadInputTokens: 12,
				cacheCreationInputTokens: 6,
				outputTokens: 53,
				longContext: NO_LONG_CONTEXT,
			});
		});

		it("credits each advisor model in one request to its own line", async () => {
			seedAdvisor("a1", [
				OPUS_ADVISOR,
				{
					model: "claude-haiku-4",
					inputTokens: 4,
					outputTokens: 6,
					cacheReadInputTokens: 0,
					cacheCreationInputTokens: 8,
				},
			]);
			seedAdvisor("a2", [OPUS_ADVISOR]);

			const rows = await repo.aggregateTokensByModel("acc1", 0, 5000);
			const byModel = Object.fromEntries(rows.map((r) => [r.model, r]));
			expect(byModel["claude-opus-4"]).toEqual({
				model: "claude-opus-4",
				requestCount: 0,
				inputTokens: 14,
				cacheReadInputTokens: 4,
				cacheCreationInputTokens: 2,
				outputTokens: 6,
				longContext: NO_LONG_CONTEXT,
			});
			expect(byModel["claude-haiku-4"]).toEqual({
				model: "claude-haiku-4",
				requestCount: 0,
				inputTokens: 4,
				cacheReadInputTokens: 0,
				cacheCreationInputTokens: 8,
				outputTokens: 6,
				longContext: NO_LONG_CONTEXT,
			});
		});

		it("counts a model-less advisor entry on the empty-model line rather than dropping it", async () => {
			seedAdvisor("a1", [{ ...OPUS_ADVISOR, model: null }]);

			const rows = await repo.aggregateTokensByModel("acc1", 0, 5000);
			expect(rows.find((r) => r.model === "")).toEqual({
				model: "",
				requestCount: 0,
				inputTokens: 7,
				cacheReadInputTokens: 2,
				cacheCreationInputTokens: 1,
				outputTokens: 3,
				longContext: NO_LONG_CONTEXT,
			});
		});

		it("skips malformed advisor_usage, keeps valid entries beside it, and warns with the request ids", async () => {
			seedAdvisor("a1", "not json");
			seedAdvisor("a2", { model: "claude-opus-4", outputTokens: 3 });
			seedAdvisor("a3", [null, "claude-opus-4"]);
			seedAdvisor("a4", [
				OPUS_ADVISOR,
				{ ...OPUS_ADVISOR, model: 123 },
				{ ...OPUS_ADVISOR, outputTokens: "9", inputTokens: -4 },
			]);
			seedAdvisor("a5", [OPUS_ADVISOR]);
			const warnings: Array<{ level: string; data?: unknown }> = [];
			const onLog = (event: { level: string; data?: unknown }) => {
				if (event.level === "WARN") warnings.push(event);
			};
			logBus.on("log", onLog);
			const rows = await repo
				.aggregateTokensByModel("acc1", 0, 5000)
				.finally(() => logBus.off("log", onLog));

			const byModel = Object.fromEntries(rows.map((r) => [r.model, r]));
			expect(byModel["claude-sonnet-5"]?.requestCount).toBe(5);
			// a4's valid entry and the readable fields of its partly bad entry
			// still count; a5 is untouched.
			expect(byModel["claude-opus-4"]).toEqual({
				model: "claude-opus-4",
				requestCount: 0,
				inputTokens: 7 + 7,
				cacheReadInputTokens: 2 + 2 + 2,
				cacheCreationInputTokens: 1 + 1 + 1,
				outputTokens: 3 + 3,
				longContext: NO_LONG_CONTEXT,
			});
			expect(warnings).toHaveLength(1);
			expect(warnings[0]?.data).toEqual({
				accountId: "acc1",
				count: 4,
				requestIds: expect.arrayContaining(["a1", "a2", "a3", "a4"]),
			});
		});

		it("leaves output identical when no row carries advisor data", async () => {
			seed(db, { id: "r1", timestamp: 1000 });
			const rows = await repo.aggregateTokensByModel("acc1", 0, 5000);
			expect(rows).toEqual([
				{
					model: "claude-sonnet-5",
					requestCount: 1,
					inputTokens: 100,
					cacheReadInputTokens: 10,
					cacheCreationInputTokens: 5,
					outputTokens: 50,
					longContext: NO_LONG_CONTEXT,
				},
			]);
		});

		it("pro-gate r1 P1: an advisor entry over the prompt threshold joins longContext without a request count; one at the threshold does not", async () => {
			seedAdvisor("a1", [
				{
					model: "claude-haiku-5-5",
					inputTokens: 90_000,
					cacheReadInputTokens: 10_000,
					cacheCreationInputTokens: 1,
					outputTokens: 4,
				},
				{
					model: "claude-opus-4",
					inputTokens: 60_000,
					cacheReadInputTokens: 40_000,
					cacheCreationInputTokens: 0,
					outputTokens: 5,
				},
			]);
			const rows = await repo.aggregateTokensByModel("acc1", 0, 5000);
			const byModel = Object.fromEntries(rows.map((r) => [r.model, r]));
			expect(byModel["claude-haiku-5-5"]).toEqual({
				model: "claude-haiku-5-5",
				requestCount: 0,
				inputTokens: 90_000,
				cacheReadInputTokens: 10_000,
				cacheCreationInputTokens: 1,
				outputTokens: 4,
				longContext: {
					requestCount: 0,
					inputTokens: 90_000,
					cacheReadInputTokens: 10_000,
					cacheCreationInputTokens: 1,
					outputTokens: 4,
				},
			});
			expect(byModel["claude-opus-4"]?.inputTokens).toBe(60_000);
			expect(byModel["claude-opus-4"]?.longContext).toEqual(NO_LONG_CONTEXT);
		});

		it("excludes advisor tokens on non-plan rows", async () => {
			seedAdvisor("a1", [OPUS_ADVISOR], { billingType: "api" });
			const rows = await repo.aggregateTokensByModel("acc1", 0, 5000);
			expect(rows).toEqual([]);
		});
	});

	describe("advisor persistence via save()", () => {
		const base = {
			id: "s1",
			method: "POST",
			path: "/v1/messages",
			accountUsed: "acc1",
			statusCode: 200,
			success: true,
			errorMessage: null,
			responseTime: 10,
			failoverAttempts: 0,
		};
		const advisorUsage = [
			{
				model: "claude-opus-4",
				inputTokens: 11,
				outputTokens: 22,
				cacheReadInputTokens: 33,
				cacheCreationInputTokens: 44,
			},
			{
				model: null,
				inputTokens: 1,
				outputTokens: 2,
				cacheReadInputTokens: 3,
				cacheCreationInputTokens: 4,
			},
		];

		it("stores per-model advisor usage that the window aggregate reads back", async () => {
			await repo.save({
				...base,
				billingType: "plan",
				usage: {
					model: "claude-sonnet-5",
					inputTokens: 1,
					outputTokens: 2,
					advisorUsage,
				},
			});
			const row = db
				.query<{ advisor_usage: string }, []>(
					"SELECT advisor_usage FROM requests WHERE id = 's1'",
				)
				.get();
			expect(JSON.parse(row?.advisor_usage ?? "null")).toEqual(advisorUsage);

			const rows = await repo.aggregateTokensByModel(
				"acc1",
				0,
				Number.MAX_SAFE_INTEGER,
			);
			const byModel = Object.fromEntries(rows.map((r) => [r.model, r]));
			expect(byModel["claude-opus-4"]).toEqual({
				model: "claude-opus-4",
				requestCount: 0,
				inputTokens: 11,
				cacheReadInputTokens: 33,
				cacheCreationInputTokens: 44,
				outputTokens: 22,
				longContext: NO_LONG_CONTEXT,
			});
			expect(byModel[""]).toEqual({
				model: "",
				requestCount: 0,
				inputTokens: 1,
				cacheReadInputTokens: 3,
				cacheCreationInputTokens: 4,
				outputTokens: 2,
				longContext: NO_LONG_CONTEXT,
			});
		});

		it("stores null when the request has no advisor usage", async () => {
			for (const [id, usage] of [
				["s2", { model: "claude-sonnet-5", inputTokens: 1 }],
				["s3", { model: "claude-sonnet-5", inputTokens: 1, advisorUsage: [] }],
			] as const) {
				await repo.save({ ...base, id, usage: { ...usage } });
				const row = db
					.query<{ advisor_usage: string | null }, [string]>(
						"SELECT advisor_usage FROM requests WHERE id = ?",
					)
					.get(id);
				expect(row).toEqual({ advisor_usage: null });
			}
		});
	});

	describe("with and without idx_requests_account_valuation", () => {
		function seedExternal(
			id: string,
			accountId: string,
			eventTs: number,
			model: string,
			tokens: { input: number; cacheRead: number; output: number },
		): void {
			db.run(
				`INSERT INTO external_usage_events (
					id, account_id, attribution_basis, source_kind, event_ts, timestamp,
					model, input_tokens, cache_read_input_tokens, output_tokens,
					reasoning_output_tokens, total_tokens, is_fallback_model,
					session_id, ingested_at
				) VALUES (?, ?, 'exact', 'rollout', ?, ?, ?, ?, ?, ?, 0, ?, 0, 's', 0)`,
				[
					id,
					accountId,
					eventTs,
					`2026-11-29T00:00:${id}Z`,
					model,
					tokens.input,
					tokens.cacheRead,
					tokens.output,
					tokens.input + tokens.cacheRead + tokens.output,
				],
			);
		}

		function setAdvisor(id: string, usage: unknown): void {
			db.run("UPDATE requests SET advisor_usage = ? WHERE id = ?", [
				typeof usage === "string" ? usage : JSON.stringify(usage),
				id,
			]);
		}

		function seedFixture(): void {
			const models = ["claude-sonnet-5", "claude-opus-4", null, ""];
			for (let i = 0; i < 60; i++) {
				seed(db, {
					id: `r${i}`,
					timestamp: 900 + i * 50,
					accountId: i % 3 === 0 ? "acc2" : "acc1",
					model: models[i % models.length],
					path: i % 7 === 0 ? "/v1/messages/count_tokens" : "/v1/messages",
					billingType: i % 5 === 0 ? "api" : i % 11 === 0 ? null : "plan",
					inputTokens: i % 13 === 0 ? null : 1_000 * i,
					cacheReadInputTokens: i % 4 === 0 ? 99_000 : 10 * i,
					cacheCreationInputTokens: i % 6 === 0 ? 1_000 : i,
					outputTokens: i % 9 === 0 ? null : 7 * i,
				});
			}
			setAdvisor("r1", [
				{
					model: "claude-haiku-5-5",
					inputTokens: 90_000,
					cacheReadInputTokens: 20_000,
					cacheCreationInputTokens: 0,
					outputTokens: 4,
				},
			]);
			setAdvisor("r2", "not json");
			setAdvisor("r4", [
				{
					inputTokens: 3,
					cacheReadInputTokens: 0,
					cacheCreationInputTokens: 0,
					outputTokens: 1,
				},
			]);
			setAdvisor("r8", [
				{
					model: "claude-haiku-5-5",
					inputTokens: 5,
					cacheReadInputTokens: 1,
					cacheCreationInputTokens: 1,
					outputTokens: 2,
				},
			]);
			setAdvisor("r10", [
				{
					model: "claude-haiku-5-5",
					inputTokens: 9,
					cacheReadInputTokens: 0,
					cacheCreationInputTokens: 0,
					outputTokens: 9,
				},
			]);
			setAdvisor("r13", [null]);
			setAdvisor("r22", [
				{
					model: "claude-fable-5-2",
					inputTokens: 2,
					cacheReadInputTokens: 2,
					cacheCreationInputTokens: 2,
					outputTokens: 2,
				},
			]);
			setAdvisor("r47", [
				{
					model: "claude-opus-4",
					inputTokens: 1,
					cacheReadInputTokens: 1,
					cacheCreationInputTokens: 1,
					outputTokens: 1,
				},
			]);
			seedExternal("01", "acc1", 1_000, "gpt-5.5", {
				input: 10,
				cacheRead: 2,
				output: 3,
			});
			seedExternal("02", "acc1", 2_400, "claude-sonnet-5", {
				input: 120_000,
				cacheRead: 0,
				output: 5,
			});
			seedExternal("03", "acc2", 1_500, "gpt-5.5", {
				input: 4,
				cacheRead: 4,
				output: 4,
			});
			seedExternal("04", "acc1", 9_000, "gpt-5.5", {
				input: 1,
				cacheRead: 1,
				output: 1,
			});
		}

		const WINDOWS: Array<[string, number, number]> = [
			["acc1", 0, 10_000],
			["acc1", 1_000, 2_400],
			["acc1", 1_950, 3_300],
			["acc2", 0, 10_000],
			["acc2", 2_000, 2_001],
			["acc3", 0, 10_000],
		];

		it("returns the same lines and the same malformed-row warning from either plan", async () => {
			seedFixture();
			const adapter = new BunSqlAdapter(db);
			const queryOffThread = adapter.queryOffThread.bind(adapter);
			const plans: string[] = [];
			adapter.queryOffThread = ((sql: string, params: unknown[] = [], lane) => {
				if (/\bFROM requests\b/.test(sql) && /\baccount_used\b/.test(sql)) {
					// Finalized: a cached EXPLAIN statement stays active in bun:sqlite
					// and makes the DROP INDEX below fail with SQLITE_LOCKED.
					const explain = db.prepare(`EXPLAIN QUERY PLAN ${sql}`);
					const detail = (
						explain.all(...(params as never[])) as Array<{ detail: string }>
					)
						.map((row) => row.detail)
						.join(" | ");
					explain.finalize();
					plans.push(detail);
				}
				return queryOffThread(sql, params, lane);
			}) as typeof adapter.queryOffThread;
			const windowRepo = new RequestRepository(adapter);

			async function runAll(): Promise<{
				lines: unknown[];
				warnings: unknown[];
			}> {
				const warnings: unknown[] = [];
				const onLog = (event: { level: string; data?: unknown }) => {
					if (event.level === "WARN") warnings.push(event.data);
				};
				logBus.on("log", onLog);
				try {
					const lines: unknown[] = [];
					for (const [accountId, fromMs, toMs] of WINDOWS) {
						lines.push(
							await windowRepo.aggregateTokensByModel(accountId, fromMs, toMs),
						);
					}
					return { lines, warnings };
				} finally {
					logBus.off("log", onLog);
				}
			}

			const withIndex = await runAll();
			expect(plans.length).toBe(WINDOWS.length * 2);
			for (const plan of plans) {
				expect(plan).toContain(
					"USING COVERING INDEX idx_requests_account_valuation",
				);
			}

			db.run("DROP INDEX idx_requests_account_valuation");
			plans.length = 0;
			const withoutIndex = await runAll();
			expect(plans.length).toBe(WINDOWS.length * 2);
			for (const plan of plans) {
				expect(plan).toContain("idx_requests_account_timestamp");
			}

			expect(withoutIndex).toEqual(withIndex);
			// The fixture reaches every branch the comparison is meant to cover.
			const allLines = withIndex.lines.flat() as Array<{
				model: string;
				requestCount: number;
				longContext: { requestCount: number; inputTokens: number };
			}>;
			expect(allLines.some((line) => line.model === "")).toBe(true);
			expect(allLines.some((line) => line.requestCount === 0)).toBe(true);
			expect(allLines.some((line) => line.longContext.requestCount > 0)).toBe(
				true,
			);
			expect(
				allLines.some(
					(line) => line.requestCount === 0 && line.longContext.inputTokens > 0,
				),
			).toBe(true);
			// r2 and r13 fall in both acc1 windows that reach back to 1,550.
			expect(withIndex.warnings).toEqual([
				{ accountId: "acc1", count: 2, requestIds: ["r2", "r13"] },
				{ accountId: "acc1", count: 2, requestIds: ["r2", "r13"] },
			]);
		});
	});
});
