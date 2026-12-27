import { Database } from "bun:sqlite";
import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	it,
	spyOn,
} from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Config } from "@hov-router/config";
import {
	KEY_REJECTION_MIN_SPAN_MS,
	KEY_REJECTION_THRESHOLD,
	noteKeyAccepted,
	noteKeyRejected,
	type PricingCatalog,
} from "@hov-router/core";
import {
	BunSqlAdapter,
	runMigrations,
	type UsageWindow,
} from "@hov-router/database";
import {
	IncidentEngine,
	IncidentEventBridge,
	IncidentReconciler,
	type RuntimeHealthProbes,
} from "../incidents";

const DISCORD_URL = "https://discord.com/api/webhooks/999/secret-tok";
const cleanups: Array<() => void> = [];

// Keep pricing offline, so warming the pricing catalogue never waits on
// outside pricing hosts (#1327).
const ambientPricingOffline = process.env.CF_PRICING_OFFLINE;
beforeAll(() => {
	process.env.CF_PRICING_OFFLINE = "1";
});
afterAll(() => {
	if (ambientPricingOffline === undefined) {
		delete process.env.CF_PRICING_OFFLINE;
	} else {
		process.env.CF_PRICING_OFFLINE = ambientPricingOffline;
	}
});

afterEach(() => {
	for (const fn of cleanups.splice(0)) fn();
});

function createReconcilerHarness(
	probes: RuntimeHealthProbes = {},
	configOverrides: Record<string, unknown> = {},
) {
	const dir = mkdtempSync(join(tmpdir(), "hov-router-reconciler-"));
	const cfgPath = join(dir, "config.json");
	writeFileSync(
		cfgPath,
		JSON.stringify({ alert_webhook_url: DISCORD_URL, ...configOverrides }),
	);
	const config = new Config(cfgPath);
	const rawDb = new Database(":memory:");
	runMigrations(rawDb);
	const db = new BunSqlAdapter(rawDb);
	const webhookCalls: Array<{ method: string; url: string }> = [];
	const engine = new IncidentEngine(db, config, {
		fetchImpl: async (url, init) => {
			webhookCalls.push({ method: init.method ?? "POST", url });
			return new Response(JSON.stringify({ id: "msg-1" }), { status: 200 });
		},
		sleep: async () => {},
		awaitDeliveries: true,
	});
	const reconciler = new IncidentReconciler(db, engine, probes);
	const events = new IncidentEventBridge(db, config, engine);
	cleanups.push(() => {
		rawDb.close();
		rmSync(dir, { recursive: true, force: true });
	});
	return { rawDb, db, config, engine, reconciler, events, webhookCalls };
}

describe("IncidentReconciler & IncidentEventBridge (#1202)", () => {
	it("computes blast-radius severity for account faults and stays silent on normal single-account 100% burn", async () => {
		const now = 1_800_000_000_000;
		const usageByAccount = new Map<
			string,
			{ utilization: number; resetMs: number | null }
		>([
			[
				"00000000-0000-4000-8000-000000000001",
				{ utilization: 100, resetMs: now + 3_600_000 },
			],
			[
				"00000000-0000-4000-8000-000000000002",
				{ utilization: 40, resetMs: now + 3_600_000 },
			],
		]);
		const orgRefused = new Map<string, number>();

		const h = createReconcilerHarness({
			getAccountUsageInfo: (acc) => usageByAccount.get(acc.id) ?? null,
			getOrgRefusedAt: (id) => orgRefused.get(id) ?? null,
		});

		const insertAccount = h.rawDb.prepare(`
			INSERT INTO accounts (id, name, provider, refresh_token, created_at, paused, pause_reason, requires_reauth, rate_limited_reason, rate_limited_at)
			VALUES (?, ?, ?, 'rt', ?, ?, ?, ?, ?, ?)
		`);
		insertAccount.run(
			"00000000-0000-4000-8000-000000000001",
			"max-primary",
			"anthropic",
			now,
			0,
			null,
			0,
			null,
			null,
		);
		insertAccount.run(
			"00000000-0000-4000-8000-000000000002",
			"max-secondary",
			"anthropic",
			now,
			0,
			null,
			0,
			null,
			null,
		);

		// Planted negative: one account at 100% while sibling is healthy produces ZERO incidents.
		await h.reconciler.reconcileAccountsAndPools(now);
		expect((await h.engine.list(50, now)).counts.active).toBe(0);
		expect(h.webhookCalls).toHaveLength(0);

		// Account 2 gets HTTP 402 Payment Required while Account 1 is exhausted -> 0 routable => critical!
		h.rawDb
			.prepare(
				`UPDATE accounts SET rate_limited_reason = 'upstream_402_payment_required', rate_limited_at = ? WHERE id = ?`,
			)
			.run(now, "00000000-0000-4000-8000-000000000002");
		await h.reconciler.reconcileAccountsAndPools(now);
		let list = await h.engine.list(50, now);
		const paymentInc = list.incidents.find(
			(i) => i.ruleId === "account.payment_required",
		);
		expect(paymentInc?.severity).toBe("critical");
		expect(paymentInc?.blastRadius).toContain("0 of 2");

		// Account 1 refills (20% used): Account 2's payment issue stays open, and Account 1 org refusal is only warning (1 of 2 still serving if acct2 fixed, or let's make acct1 healthy).
		usageByAccount.set("00000000-0000-4000-8000-000000000001", {
			utilization: 20,
			resetMs: now + 3_600_000,
		});
		h.rawDb
			.prepare(
				`UPDATE accounts SET rate_limited_reason = NULL, rate_limited_at = NULL WHERE id = ?`,
			)
			.run("00000000-0000-4000-8000-000000000002");
		orgRefused.set("00000000-0000-4000-8000-000000000002", now);
		await h.reconciler.reconcileAccountsAndPools(now + 10_000);

		list = await h.engine.list(50, now + 10_000);
		expect(
			list.incidents.find(
				(i) => i.ruleId === "account.payment_required" && i.status === "open",
			),
		).toBeUndefined();
		const refusedInc = list.incidents.find(
			(i) => i.ruleId === "account.org_refused" && i.status === "open",
		);
		expect(refusedInc?.severity).toBe("warning");
		expect(refusedInc?.blastRadius).toContain("1 of 2");
	});

	it("includes earliest usage-window reset ETA in pool.exhausted and avoids synthetic ETAs for lapsed 402/refused accounts (#1208)", async () => {
		const now = 1_800_000_000_000;
		const earlierReset = now + 2 * 3_600_000;
		const laterReset = now + 10 * 3_600_000;
		const holdDownDone = now + 5 * 60_000 + 1_000;

		const usageByAccount = new Map<
			string,
			{ utilization: number; resetMs: number | null }
		>([
			[
				"00000000-0000-4000-8000-000000000001",
				{ utilization: 100, resetMs: laterReset },
			],
			[
				"00000000-0000-4000-8000-000000000002",
				{ utilization: 100, resetMs: earlierReset },
			],
		]);

		const h = createReconcilerHarness({
			getAccountUsageInfo: (acc) => usageByAccount.get(acc.id) ?? null,
		});

		const insertAccount = h.rawDb.prepare(`
			INSERT INTO accounts (id, name, provider, refresh_token, created_at, paused, pause_reason, requires_reauth, rate_limited_reason, rate_limited_at)
			VALUES (?, ?, ?, 'rt', ?, 0, NULL, 0, ?, ?)
		`);
		// Anthropic pool: 2 active accounts, both at 100% with future resets.
		insertAccount.run(
			"00000000-0000-4000-8000-000000000001",
			"max-primary",
			"anthropic",
			now,
			null,
			null,
		);
		insertAccount.run(
			"00000000-0000-4000-8000-000000000002",
			"max-secondary",
			"anthropic",
			now,
			null,
			null,
		);
		// OpenRouter pool: 1 active account stuck in lapsed 402 payment-required (no cooldown timestamp).
		insertAccount.run(
			"00000000-0000-4000-8000-000000000003",
			"openrouter-primary",
			"openrouter",
			now,
			"upstream_402_payment_required",
			now - 600_000,
		);

		await h.reconciler.reconcileAccountsAndPools(now);
		await h.reconciler.reconcileAccountsAndPools(holdDownDone);

		const list = await h.engine.list(50, holdDownDone);
		const anthropicExhausted = list.incidents.find(
			(i) => i.fingerprint === "pool.exhausted:anthropic",
		);
		expect(anthropicExhausted?.status).toBe("open");
		expect(anthropicExhausted?.summary).toContain(
			`Next recovery expected around ${new Date(earlierReset).toISOString()}.`,
		);
		expect(anthropicExhausted?.evidence.nextAvailableAt).toBe(
			new Date(earlierReset).toISOString(),
		);

		const openrouterExhausted = list.incidents.find(
			(i) => i.fingerprint === "pool.exhausted:openrouter",
		);
		expect(openrouterExhausted?.status).toBe("open");
		expect(openrouterExhausted?.summary).toContain("1 requiring payment");
		expect(openrouterExhausted?.summary).toContain(
			"No automatic recovery time is known.",
		);
		expect(openrouterExhausted?.evidence.nextAvailableAt).toBeNull();
	});

	it("defers resolving pool.exhausted during cold-cache startup grace until confirmed routable or grace expires (#1211)", async () => {
		const t0 = 1_800_000_000_000;
		const resetAt = t0 + 6 * 3_600_000;
		const holdDownDone = t0 + 5 * 60_000 + 1_000;

		const usageByAccount = new Map<
			string,
			{ utilization: number; resetMs: number | null }
		>([
			[
				"00000000-0000-4000-8000-000000000001",
				{ utilization: 100, resetMs: resetAt },
			],
			[
				"00000000-0000-4000-8000-000000000002",
				{ utilization: 100, resetMs: resetAt + 3_600_000 },
			],
		]);

		const h = createReconcilerHarness({
			getAccountUsageInfo: (acc) => usageByAccount.get(acc.id) ?? null,
		});

		const insertAccount = h.rawDb.prepare(`
			INSERT INTO accounts (id, name, provider, refresh_token, created_at, paused, pause_reason, requires_reauth, rate_limited_reason, rate_limited_at)
			VALUES (?, ?, ?, 'rt', ?, 0, NULL, 0, ?, ?)
		`);
		insertAccount.run(
			"00000000-0000-4000-8000-000000000001",
			"max-primary",
			"anthropic",
			t0,
			null,
			null,
		);
		insertAccount.run(
			"00000000-0000-4000-8000-000000000002",
			"max-secondary",
			"anthropic",
			t0,
			null,
			null,
		);
		insertAccount.run(
			"00000000-0000-4000-8000-000000000003",
			"openrouter-primary",
			"openrouter",
			t0,
			"upstream_402_payment_required",
			t0,
		);

		// Open both pool.exhausted:anthropic and pool.exhausted:openrouter prior to restart.
		await h.reconciler.reconcileAccountsAndPools(t0);
		await h.reconciler.reconcileAccountsAndPools(holdDownDone);
		const beforeRestart = await h.engine.list(50, holdDownDone);
		const origAnthropic = beforeRestart.incidents.find(
			(i) =>
				i.fingerprint === "pool.exhausted:anthropic" && i.status === "open",
		);
		expect(origAnthropic).toBeDefined();
		expect(h.webhookCalls).toHaveLength(3); // 1 payment_required + 2 pool.exhausted

		// Simulate backend handoff: new reconciler starts with cold usageCache (empty),
		// while openrouter's 402 was cleared.
		const restartAt = holdDownDone + 60_000;
		usageByAccount.clear();
		h.rawDb
			.prepare(
				`UPDATE accounts SET rate_limited_reason = NULL, rate_limited_at = NULL WHERE id = ?`,
			)
			.run("00000000-0000-4000-8000-000000000003");

		const restartedReconciler = new IncidentReconciler(
			h.db,
			h.engine,
			{ getAccountUsageInfo: (acc) => usageByAccount.get(acc.id) ?? null },
			{ startedAtMs: restartAt, poolResolveGraceMs: 90_000 },
		);

		// t=+5s: cold usageCache -> anthropic MUST stay open (deferred), while non-usage-tracked openrouter resolves immediately!
		await restartedReconciler.reconcileAccountsAndPools(restartAt + 5_000);
		let afterWarmup = await h.engine.list(50, restartAt + 5_000);
		expect(
			afterWarmup.incidents.find((i) => i.id === origAnthropic?.id)?.status,
		).toBe("open");
		expect(
			afterWarmup.incidents.find(
				(i) => i.fingerprint === "pool.exhausted:openrouter",
			)?.status,
		).toBe("resolved");
		// Only openrouter's payment_required + pool.exhausted PATCHes fired; zero PATCHes for anthropic.
		const callsAfterOpenRouterResolve = h.webhookCalls.length;

		// t=+15s: 1 of 2 anthropic accounts polled at 100%, second still cold -> still held open!
		usageByAccount.set("00000000-0000-4000-8000-000000000001", {
			utilization: 100,
			resetMs: resetAt,
		});
		await restartedReconciler.reconcileAccountsAndPools(restartAt + 15_000);
		afterWarmup = await h.engine.list(50, restartAt + 15_000);
		expect(
			afterWarmup.incidents.find((i) => i.id === origAnthropic?.id)?.status,
		).toBe("open");
		expect(h.webhookCalls).toHaveLength(callsAfterOpenRouterResolve);

		// t=+25s: second account polls at 100% -> original incident stays open and updates in place, zero extra Discord posts!
		usageByAccount.set("00000000-0000-4000-8000-000000000002", {
			utilization: 100,
			resetMs: resetAt + 3_600_000,
		});
		await restartedReconciler.reconcileAccountsAndPools(restartAt + 25_000);
		afterWarmup = await h.engine.list(50, restartAt + 25_000);
		const sameAnthropic = afterWarmup.incidents.find(
			(i) => i.id === origAnthropic?.id,
		);
		expect(sameAnthropic?.status).toBe("open");
		expect(h.webhookCalls).toHaveLength(callsAfterOpenRouterResolve);

		// t=+35s: first account genuinely recovers (20% used) STILL inside 90s grace -> resolves IMMEDIATELY!
		usageByAccount.set("00000000-0000-4000-8000-000000000001", {
			utilization: 20,
			resetMs: resetAt,
		});
		await restartedReconciler.reconcileAccountsAndPools(restartAt + 35_000);
		afterWarmup = await h.engine.list(50, restartAt + 35_000);
		expect(
			afterWarmup.incidents.find((i) => i.id === origAnthropic?.id)?.status,
		).toBe("resolved");
		expect(h.webhookCalls).toHaveLength(callsAfterOpenRouterResolve + 1);

		// Fail-safe check: if a broken usage poller leaves usageCache empty past poolResolveGraceMs (90s),
		// pool.exhausted is not pinned open forever.
		usageByAccount.set("00000000-0000-4000-8000-000000000001", {
			utilization: 100,
			resetMs: resetAt,
		});
		const reopenT = restartAt + 2 * 60 * 60_000;
		await h.reconciler.reconcileAccountsAndPools(reopenT);
		await h.reconciler.reconcileAccountsAndPools(reopenT + 5 * 60_000 + 1_000);
		const stuckRestartAt = reopenT + 6 * 60_000;
		usageByAccount.clear();
		const stuckReconciler = new IncidentReconciler(
			h.db,
			h.engine,
			{ getAccountUsageInfo: (acc) => usageByAccount.get(acc.id) ?? null },
			{ startedAtMs: stuckRestartAt, poolResolveGraceMs: 90_000 },
		);
		await stuckReconciler.reconcileAccountsAndPools(stuckRestartAt + 91_000);
		const afterGrace = await h.engine.list(50, stuckRestartAt + 91_000);
		expect(
			afterGrace.incidents.find(
				(i) =>
					i.fingerprint === "pool.exhausted:anthropic" && i.status === "open",
			),
		).toBeUndefined();
	});

	it("pages for accounts whose API key keeps being rejected, and resolves each once it serves (#1335)", async () => {
		const now = 1_800_000_000_000;
		const holdDownDone = now + 5 * 60_000 + 1_000;
		const h = createReconcilerHarness();
		const insertAccount = h.rawDb.prepare(`
			INSERT INTO accounts (id, name, provider, api_key, refresh_token, created_at, paused)
			VALUES (?, ?, 'anthropic-compatible', 'k', '', ?, ?)
		`);
		insertAccount.run("rejected-1", "rejected-1", now, 0);
		insertAccount.run("rejected-2", "rejected-2", now, 0);
		insertAccount.run("rejected-paused", "rejected-paused", now, 1);
		let rejectedAt = now;
		const reject = (id: string, times: number) => {
			for (let i = 0; i < times; i++) {
				noteKeyRejected(id, rejectedAt);
				rejectedAt += KEY_REJECTION_MIN_SPAN_MS;
			}
		};
		const open = async (at: number) =>
			(await h.engine.list(50, at)).incidents
				.filter((i) => i.status === "open")
				.map((i) => `${i.fingerprint} ${i.severity}`)
				.sort();

		// Planted negatives: one short of the threshold, and a paused account.
		reject("rejected-1", KEY_REJECTION_THRESHOLD - 1);
		reject("rejected-paused", KEY_REJECTION_THRESHOLD);
		await h.reconciler.reconcileAccountsAndPools(now);
		expect(await open(now)).toEqual([]);
		expect(h.webhookCalls).toHaveLength(0);

		// One dead key beside a working one is a warning.
		reject("rejected-1", 1);
		await h.reconciler.reconcileAccountsAndPools(now);
		expect(await open(now)).toEqual([
			"account.auth_required:rejected-1 warning",
		]);
		expect(h.webhookCalls).toHaveLength(1);
		const page = (await h.engine.list(50, now)).incidents[0];
		expect(page?.title).toBe("Provider is rejecting an account's API key");
		expect(page?.summary).toContain("Account rejected-1");
		expect(page?.summary).toContain("HTTP 401");
		expect(h.reconciler.mayRecoverOnAccountSuccess("rejected-1")).toBe(true);

		// Both keys dead: nothing can serve, so the pool pages after its hold-down.
		reject("rejected-2", KEY_REJECTION_THRESHOLD);
		await h.reconciler.reconcileAccountsAndPools(now);
		await h.reconciler.reconcileAccountsAndPools(holdDownDone);
		expect(await open(holdDownDone)).toEqual([
			"account.auth_required:rejected-1 critical",
			"account.auth_required:rejected-2 critical",
			"pool.exhausted:anthropic-compatible critical",
		]);
		const pool = (await h.engine.list(50, holdDownDone)).incidents.find(
			(i) => i.fingerprint === "pool.exhausted:anthropic-compatible",
		);
		expect(pool?.summary).toContain("2 with a rejected API key");

		// One accepted request clears its own account and the pool, not the sibling.
		noteKeyAccepted("rejected-1", 200);
		await h.reconciler.reconcileAccountsAndPools(holdDownDone);
		expect(await open(holdDownDone)).toEqual([
			"account.auth_required:rejected-2 warning",
		]);
	});

	it("leaves a rejected-key incident as it is after a restart until the account is used (#1335)", async () => {
		const now = 1_800_000_000_000;
		const h = createReconcilerHarness();
		h.rawDb.run(
			`INSERT INTO accounts (id, name, provider, api_key, refresh_token, created_at)
			 VALUES ('key-restart', 'key-restart', 'anthropic-compatible', 'k', '', ?)`,
			[now],
		);
		// What the previous process left behind; this one has not used the account.
		await h.engine.observe(
			{
				ruleId: "account.auth_required",
				fingerprint: "account.auth_required:key-restart",
				severity: "critical",
				summary: "opened before the restart",
				accountId: "key-restart",
				evidence: { reason: "api_key_rejected" },
			},
			now,
		);
		const statusOf = async () =>
			(await h.engine.list(50, now)).incidents.find(
				(i) => i.fingerprint === "account.auth_required:key-restart",
			)?.status;
		expect(h.webhookCalls).toHaveLength(1);

		await h.reconciler.reconcileAccountsAndPools(now);
		expect(await statusOf()).toBe("open");
		expect(h.webhookCalls).toHaveLength(1);

		noteKeyAccepted("key-restart", 200);
		await h.reconciler.reconcileAccountsAndPools(now);
		expect(await statusOf()).not.toBe("open");
	});

	it("reconciles runtime health probes (corruption, disk full, writer unhealthy, retention advisory)", async () => {
		const now = 1_800_000_000_000;
		let corrupt = true;
		let diskFull = true;
		let retentionErr: string | null = "SQLITE_BUSY";

		const h = createReconcilerHarness({
			getIntegrityStatus: () => ({
				status: corrupt ? "corrupt" : "ok",
				runningKind: null,
				lastCheckAt: now,
				lastError: corrupt ? "malformed page" : null,
				lastQuickCheckAt: now,
				lastQuickResult: corrupt ? "corrupt" : "ok",
				lastFullCheckAt: null,
				lastFullResult: null,
			}),
			getFullDiskStatus: () => ({
				logFile: {
					suspended: diskFull,
					dropped: diskFull ? 12 : 0,
					failures: diskFull ? 1 : 0,
					lastError: diskFull ? "ENOSPC" : null,
					lastErrorAt: diskFull ? now : null,
				},
				startReserveArmed: !diskFull,
				uncaughtErrors: null,
			}),
			getRetentionStatus: () => ({
				lastSuccessAt: now - 3_600_000,
				lastError: retentionErr,
				lastErrorAt: retentionErr ? now : null,
			}),
		});

		await h.reconciler.reconcileRuntimeHealth(now);
		let list = await h.engine.list(50, now);
		expect(list.counts.active).toBe(2); // storage.corrupted + storage.disk_full
		expect(list.counts.advisories).toBe(1); // storage.retention_failed (advisory only!)
		expect(h.webhookCalls).toHaveLength(2); // retention advisory did NOT page Discord

		corrupt = false;
		diskFull = false;
		retentionErr = null;
		await h.reconciler.reconcileRuntimeHealth(now + 60_000);
		list = await h.engine.list(50, now + 60_000);
		expect(list.counts.active).toBe(0);
		expect(list.counts.advisories).toBe(0);
		expect(list.counts.resolved).toBe(3);
	});

	it("opens telemetry.cache_gap on measurement loss, NOT on low cache hit rate", async () => {
		const now = 1_800_000_000_000;
		const h = createReconcilerHarness();
		h.rawDb
			.prepare(
				`INSERT INTO accounts (id, name, provider, refresh_token, created_at) VALUES (?, ?, 'anthropic', 'rt', ?)`,
			)
			.run("00000000-0000-4000-8000-000000000001", "max-primary", now);

		const insertReq = h.rawDb.prepare(`
			INSERT INTO requests (id, timestamp, method, path, account_used, status_code, success, model, input_tokens, cache_read_input_tokens, cache_creation_input_tokens, cache_health_native, internal_origin)
			VALUES (?, ?, 'POST', '/v1/messages', '00000000-0000-4000-8000-000000000001', 200, 1, 'claude-sonnet-5-5', ?, ?, 0, 1, 0)
		`);

		// Baseline 2 hours ago: 20 fully measured requests.
		for (let i = 0; i < 20; i++) {
			insertReq.run(`base-${i}`, now - 2 * 3_600_000 + i * 1_000, 1000, 9000);
		}
		// Recent 15m: 20 requests with 10% cache reuse (100% measured!).
		for (let i = 0; i < 20; i++) {
			insertReq.run(
				`low-reuse-${i}`,
				now - 10 * 60_000 + i * 1_000,
				9000,
				1000,
			);
		}

		// Planted negative: low cache reuse with intact measurements triggers ZERO incidents!
		await h.reconciler.reconcileCacheTelemetryGap(now);
		expect((await h.engine.list(50, now)).counts.active).toBe(0);

		// Now replace recent rows with missing cache counters (NULL input/cache_read): telemetry blindness!
		h.rawDb.run("DELETE FROM requests WHERE id LIKE 'low-reuse-%'");
		for (let i = 0; i < 20; i++) {
			insertReq.run(`missing-${i}`, now - 5 * 60_000 + i * 1_000, null, null);
		}
		await h.reconciler.reconcileCacheTelemetryGap(now);
		const list = await h.engine.list(50, now);
		expect(list.counts.active).toBe(1);
		expect(list.incidents[0]?.ruleId).toBe("telemetry.cache_gap");
	});

	it("excludes /v1/messages/count_tokens without running a 24h baseline scan and coalesces multi-model baselines into one query", async () => {
		const now = 1_800_000_000_000;
		const h = createReconcilerHarness();
		h.rawDb
			.prepare(
				`INSERT INTO accounts (id, name, provider, refresh_token, created_at) VALUES (?, ?, 'anthropic', 'rt', ?)`,
			)
			.run("00000000-0000-4000-8000-000000000001", "max-primary", now);

		const insertReq = h.rawDb.prepare(`
			INSERT INTO requests (id, timestamp, method, path, account_used, status_code, success, model, input_tokens, cache_read_input_tokens, cache_creation_input_tokens, cache_health_native, internal_origin)
			VALUES (?, ?, 'POST', ?, '00000000-0000-4000-8000-000000000001', 200, 1, ?, ?, ?, 0, 1, 0)
		`);

		// Legacy /v1/messages/count_tokens rows with cache_health_native = 1 and NULL
		// model/usage must never trigger a 24h baseline table scan or an incident.
		for (let i = 0; i < 25; i++) {
			insertReq.run(
				`ct-base-${i}`,
				now - 2 * 3_600_000 + i * 1_000,
				"/v1/messages/count_tokens",
				null,
				null,
				null,
			);
			insertReq.run(
				`ct-recent-${i}`,
				now - 10 * 60_000 + i * 1_000,
				"/v1/messages/count_tokens",
				null,
				null,
				null,
			);
		}

		const querySpy = spyOn(h.db, "queryOffThread");
		const requestQueries = () =>
			querySpy.mock.calls.filter(([sql]) =>
				String(sql).includes("FROM requests r"),
			);
		try {
			await h.reconciler.reconcileCacheTelemetryGap(now);
			expect((await h.engine.list(50, now)).counts.active).toBe(0);
			// Only the 30-minute recent query runs against `requests`; zero 24-hour baseline scan.
			expect(requestQueries()).toHaveLength(1);

			// Two real models drop measurement simultaneously: baseline runs ONCE
			// (grouped), not once per model.
			for (const model of ["claude-sonnet-5-5", "claude-opus-5-5"]) {
				for (let i = 0; i < 20; i++) {
					insertReq.run(
						`base-${model}-${i}`,
						now - 2 * 3_600_000 + i * 1_000,
						"/v1/messages",
						model,
						1000,
						9000,
					);
					insertReq.run(
						`gap-${model}-${i}`,
						now - 5 * 60_000 + i * 1_000,
						"/v1/messages",
						model,
						null,
						null,
					);
				}
			}
			querySpy.mockClear();
			await h.reconciler.reconcileCacheTelemetryGap(now);
			const list = await h.engine.list(50, now);
			expect(list.counts.active).toBe(2);
			expect(requestQueries()).toHaveLength(2);
		} finally {
			querySpy.mockRestore();
		}
	});

	it("throttles reconcileCacheTelemetryGap inside reconcileAll to 5-minute intervals while keeping direct calls immediate", async () => {
		const now = 1_800_000_000_000;
		const h = createReconcilerHarness();
		const gapSpy = spyOn(h.reconciler, "reconcileCacheTelemetryGap");
		try {
			await h.reconciler.reconcileAll(now);
			expect(gapSpy).toHaveBeenCalledTimes(1);

			await h.reconciler.reconcileAll(now + 30_000);
			await h.reconciler.reconcileAll(now + 4 * 60_000);
			expect(gapSpy).toHaveBeenCalledTimes(1);

			await h.reconciler.reconcileAll(now + 5 * 60_000);
			expect(gapSpy).toHaveBeenCalledTimes(2);

			await h.reconciler.reconcileCacheTelemetryGap(now + 5 * 60_000 + 1_000);
			expect(gapSpy).toHaveBeenCalledTimes(3);
		} finally {
			gapSpy.mockRestore();
		}
	});

	it("keeps catalog advisories off Discord, filters healthcare variants, and deduplicates unknown_model per ID", async () => {
		const now = Date.parse("2026-12-09T12:00:00Z");
		const h = createReconcilerHarness();

		const catalog: PricingCatalog = {
			anthropic: {
				models: {
					"claude-nova-6-0": {
						id: "claude-nova-6-0",
						release_date: "2026-12-01",
						modalities: { output: ["text"] },
						cost: { input: 5, output: 25, cache_read: 0.5 },
					},
				},
			},
			openai: {
				models: {
					"gpt-6.2-astra-healthcare": {
						id: "gpt-6.2-astra-healthcare",
						release_date: "2026-12-01",
						modalities: { output: ["text"] },
						cost: { input: 8, output: 40 },
					},
				},
			},
		};

		await h.reconciler.reconcilePricingCatalog(catalog, now);
		let list = await h.engine.list(50, now);
		expect(list.counts.active).toBe(0);
		expect(list.counts.attention).toBe(0);
		expect(h.webhookCalls).toHaveLength(0);
		expect(
			list.incidents.some((i) => i.model === "gpt-6.2-astra-healthcare"),
		).toBe(false);
		expect(list.incidents.some((i) => i.model === "claude-nova-6-0")).toBe(
			true,
		);

		// Unknown model across 2 different hours stays ONE advisory (never repeats hourly!).
		for (const offset of [0, 3_600_000, 7_200_000]) {
			await h.events.evaluateRequest({
				id: `req-${offset}`,
				timestamp: new Date(now + offset).toISOString(),
				method: "POST",
				path: "/v1/messages",
				accountUsed: null,
				statusCode: 200,
				success: true,
				model: "claude-mythos-5-2",
				originalModel: "claude-mythos-5-2",
			});
		}
		list = await h.engine.list(50, now + 7_200_000);
		const unknownRows = list.incidents.filter(
			(i) => i.ruleId === "catalog.unknown_model",
		);
		expect(unknownRows).toHaveLength(1);
		expect(unknownRows[0]?.occurrences).toBe(3);
		expect(h.webhookCalls).toHaveLength(0);
	});

	it("raises one incident per account and family for a missing Codex line, and closes it when the line returns", async () => {
		const now = 1_800_000_000_000;
		const h = createReconcilerHarness();
		const accountId = "00000000-0000-4000-8000-000000000003";
		h.rawDb
			.prepare(
				`INSERT INTO accounts (id, name, provider, refresh_token, created_at) VALUES (?, 'pro-primary', 'codex', 'rt', ?)`,
			)
			.run(accountId, now);
		const published = (
			slotFallbackFamilies: Array<"sonnet" | "haiku">,
			at: number,
		) =>
			h.events.evaluateCodexCatalogEvent(
				{
					type: "own_catalog_published",
					accountId,
					accountName: "pro-primary",
					models: ["gpt-6.2-astra"],
					roleTargets: { sonnet: "gpt-6.2-astra", haiku: "gpt-6.2-astra" },
					slotFallbackFamilies,
				},
				at,
			);
		const active = async (at: number) =>
			(await h.engine.list(50, at)).incidents.filter(
				(i) => i.ruleId === "codex.family_line_missing",
			);

		await published(["sonnet", "haiku"], now);
		await published(["sonnet", "haiku"], now + 60_000);
		await published(["sonnet", "haiku"], now + 120_000);
		expect(await active(now + 120_000)).toHaveLength(2);

		await published(["haiku"], now + 180_000);
		const afterPartial = await active(now + 180_000);
		expect(afterPartial.filter((i) => i.status !== "resolved")).toHaveLength(1);

		await published([], now + 240_000);
		expect(
			(await active(now + 240_000)).filter((i) => i.status !== "resolved"),
		).toHaveLength(0);
	});

	it("ignores routine Codex role_target_changed and auto-resolves member notice & stale catalog failures", async () => {
		const now = 1_800_000_000_000;
		const h = createReconcilerHarness();
		h.rawDb
			.prepare(
				`INSERT INTO accounts (id, name, provider, refresh_token, created_at) VALUES (?, 'pro-primary', 'codex', 'rt', ?)`,
			)
			.run("00000000-0000-4000-8000-000000000003", now);

		// Planted negative: healthy automatic target update creates zero incidents.
		await h.events.evaluateCodexCatalogEvent(
			{
				type: "role_target_changed",
				accountId: "00000000-0000-4000-8000-000000000003",
				accountName: "pro-primary",
				family: "sonnet",
				from: "gpt-6.1-sol",
				to: "gpt-6.2-astra",
			},
			now,
		);
		expect((await h.engine.list(50, now)).incidents).toHaveLength(0);

		// Stale catalog opens, then fresh own_catalog_published auto-resolves it.
		await h.events.evaluateCodexCatalogEvent(
			{
				type: "catalog_stale",
				accountId: "00000000-0000-4000-8000-000000000003",
				accountName: "pro-primary",
				ageMs: 90 * 60_000,
			},
			now,
		);
		expect((await h.engine.list(50, now)).counts.active).toBe(1);

		await h.events.evaluateCodexCatalogEvent(
			{
				type: "own_catalog_published",
				accountId: "00000000-0000-4000-8000-000000000003",
				accountName: "pro-primary",
				models: ["gpt-6.2-astra"],
				roleTargets: { sonnet: "gpt-6.2-astra" },
				slotFallbackFamilies: [],
			},
			now + 60_000,
		);
		expect((await h.engine.list(50, now + 60_000)).counts.active).toBe(0);

		// Member notice failure opens, then next delivered notice auto-resolves it.
		await h.events.handleMemberNoticeDeliveryFailed("401", now);
		expect((await h.engine.list(50, now)).counts.active).toBe(1);
		await h.events.handleMemberNoticeDelivered(now + 60_000);
		expect((await h.engine.list(50, now + 60_000)).counts.active).toBe(0);

		// Unpriced window stays advisory (never pages Discord).
		const fakeWindow: UsageWindow = {
			id: "win-1",
			accountId: "00000000-0000-4000-8000-000000000003",
			windowKey: "seven_day",
			startedAt: now - 86_400_000,
			resetsAt: now,
			closedAt: now,
			peakUtilization: 100,
			requestCount: 10,
			inputTokens: 100_000,
			outputTokens: 10_000,
			cacheReadInputTokens: 0,
			cacheCreationInputTokens: 0,
			valueUsd: 10,
			unpricedTokens: 110_000,
			modelBreakdown: {
				"claude-opus-5": {
					inputTokens: 100_000,
					outputTokens: 10_000,
					cacheReadInputTokens: 0,
					cacheCreationInputTokens: 0,
					valueUsd: null,
				},
			},
			grantType: "rollover",
			observedMidWindow: false,
			projectionVersion: "test-v1",
			pointsUsed: null,
			counterResets: null,
		};
		await h.events.evaluateClosedWindowPricing(fakeWindow, "pro-primary", now);
		const finalList = await h.engine.list(50, now);
		expect(finalList.counts.active).toBe(0);
		expect(finalList.counts.advisories).toBe(1);
	});
});

describe("account.login_expiring", () => {
	const DAY_MS = 24 * 60 * 60 * 1000;
	const ID = "00000000-0000-4000-8000-000000000001";
	const now = Date.UTC(2027, 0, 1);

	function setup(expiresAt: number | null) {
		const h = createReconcilerHarness();
		h.rawDb
			.prepare(
				`INSERT INTO accounts (id, name, provider, refresh_token, created_at, refresh_token_expires_at)
				 VALUES (?, 'max-primary', 'anthropic', 'rt', ?, ?)`,
			)
			.run(ID, now, expiresAt);
		const expiring = async (at: number) =>
			(await h.engine.list(50, at)).incidents.filter(
				(i) => i.ruleId === "account.login_expiring" && i.status === "open",
			);
		return { h, expiring };
	}

	it("pages once within 7 days of the sign-in expiry, without touching the account", async () => {
		const { h, expiring } = setup(now + 6 * DAY_MS);
		await h.reconciler.reconcileAccountsAndPools(now);
		await h.reconciler.reconcileAccountsAndPools(now + 60_000);

		const [incident] = await expiring(now + 60_000);
		expect(incident.severity).toBe("warning");
		expect(incident.summary).toBe(
			"The Claude login for max-primary ends around 2027-01-07. Re-authenticate it before then, or it drops out of the pool.",
		);
		expect(h.webhookCalls).toHaveLength(1);
		expect(
			h.rawDb
				.query(
					"SELECT paused, requires_reauth, rate_limited_until FROM accounts",
				)
				.get(),
		).toEqual({ paused: 0, requires_reauth: 0, rate_limited_until: null });

		// A new sign-in moves the expiry out and resolves it.
		h.rawDb.run("UPDATE accounts SET refresh_token_expires_at = ?", [
			now + 30 * DAY_MS,
		]);
		await h.reconciler.reconcileAccountsAndPools(now + 120_000);
		expect(await expiring(now + 120_000)).toHaveLength(0);
	});

	it("stays quiet when the expiry is far off or unknown", async () => {
		for (const expiresAt of [now + 8 * DAY_MS, null]) {
			const { h, expiring } = setup(expiresAt);
			await h.reconciler.reconcileAccountsAndPools(now);
			expect(await expiring(now)).toHaveLength(0);
		}
	});

	it("does not report itself resolved when the login dies", async () => {
		const { h, expiring } = setup(now + DAY_MS);
		await h.reconciler.reconcileAccountsAndPools(now);
		h.rawDb.run(
			"UPDATE accounts SET requires_reauth = 1, paused = 1, pause_reason = 'oauth_invalid_grant'",
		);
		await h.reconciler.reconcileAccountsAndPools(now + 2 * DAY_MS);
		expect(await expiring(now + 2 * DAY_MS)).toHaveLength(1);
		// One page for the warning, then the existing re-authentication page.
		expect(h.webhookCalls.map((c) => c.method)).not.toContain("PATCH");
	});
});

describe("account verification hold", () => {
	it("pages the operator about verification, not organization billing", async () => {
		const now = Date.UTC(2027, 0, 1);
		const h = createReconcilerHarness();
		h.rawDb
			.prepare(
				`INSERT INTO accounts (id, name, provider, refresh_token, created_at, rate_limited_reason, rate_limited_at, rate_limited_until)
				 VALUES ('00000000-0000-4000-8000-000000000001', 'max-primary', 'anthropic', 'rt', ?, 'account_verification_required', ?, ?)`,
			)
			.run(now, now, now + 60_000);
		await h.reconciler.reconcileAccountsAndPools(now);
		// The bench lapsing is not a recovery.
		await h.reconciler.reconcileAccountsAndPools(now + 120_000);

		const open = (await h.engine.list(50, now + 120_000)).incidents.filter(
			(i) => i.ruleId === "account.org_refused" && i.status === "open",
		);
		expect(open).toHaveLength(1);
		expect(open[0].title).toBe("Anthropic requires account verification");
		expect(open[0].summary).toContain("verification_required");
	});
});

describe("catalog.unpriced_window reconciliation", () => {
	it("stays open while a closed window still holds the model unpriced", async () => {
		const h = createReconcilerHarness();
		const now = Date.parse("2026-12-25T00:00:00Z");
		const model = "claude-opus-5-5";
		await h.db.run(
			`INSERT INTO usage_windows
				(id, account_id, window_key, started_at, resets_at, closed_at,
				 unpriced_tokens, model_breakdown, grant_type)
			 VALUES ('w', 'a', 'seven_day', 0, 1, 1, 10, ?, 'natural')`,
			[JSON.stringify({ [model]: { valueUsd: null, inputTokens: 10 } })],
		);
		await h.engine.observe(
			{
				ruleId: "catalog.unpriced_window",
				fingerprint: `catalog.unpriced_window:${model}`,
				severity: "warning",
				title: "Unpriced tokens",
				summary: "unpriced",
				model,
			},
			now,
		);
		await h.reconciler.reconcileShippedCatalogFixes(now);
		expect((await h.engine.list(50, now)).counts.advisories).toBe(1);

		await h.db.run("UPDATE usage_windows SET unpriced_tokens = 0");
		await h.reconciler.reconcileShippedCatalogFixes(now);
		expect((await h.engine.list(50, now)).counts.advisories).toBe(0);
	});
});
