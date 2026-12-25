import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Config } from "@hov-router/config";
import { registerLatestModelResolver, requestEvents } from "@hov-router/core";
import { BunSqlAdapter, runMigrations } from "@hov-router/database";
import {
	IncidentEngine,
	IncidentEventBridge,
	IncidentService,
} from "../incidents";

const DISCORD_URL = "https://discord.com/api/webhooks/123456/secret-token-abc";

interface CapturedFetch {
	url: string;
	method: string;
	body: Record<string, unknown>;
}

function setupHarness(configOverrides: Record<string, unknown> = {}) {
	const dir = mkdtempSync(join(tmpdir(), "hov-router-incident-engine-"));
	const cfgPath = join(dir, "config.json");
	writeFileSync(
		cfgPath,
		JSON.stringify({
			alert_webhook_url: DISCORD_URL,
			...configOverrides,
		}),
	);
	const config = new Config(cfgPath);
	const rawDb = new Database(":memory:");
	runMigrations(rawDb);
	const db = new BunSqlAdapter(rawDb);

	const calls: CapturedFetch[] = [];
	let msgSeq = 0;
	const fetchImpl = async (url: string, init: RequestInit) => {
		const method = (init.method ?? "GET").toUpperCase();
		const body = init.body
			? (JSON.parse(String(init.body)) as Record<string, unknown>)
			: {};
		calls.push({ url, method, body });
		if (method === "POST") {
			msgSeq++;
			return new Response(JSON.stringify({ id: `discord-msg-${msgSeq}` }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		}
		return new Response(JSON.stringify({ id: `discord-msg-${msgSeq}` }), {
			status: 200,
			headers: { "Content-Type": "application/json" },
		});
	};

	const engine = new IncidentEngine(db, config, {
		fetchImpl,
		sleep: async () => {},
		getDashboardOrigin: () => "https://router.example.ts.net",
		awaitDeliveries: true,
	});

	return {
		dir,
		config,
		rawDb,
		db,
		engine,
		calls,
		fetchImpl,
		cleanup: () => {
			rawDb.close();
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

let cleanups: Array<() => void> = [];

beforeEach(() => {
	cleanups = [];
});

afterEach(() => {
	for (const fn of cleanups.splice(0)) fn();
});

describe("IncidentEngine stateful lifecycle (#1202)", () => {
	it("deduplicates concurrent observations into one row and one Discord POST", async () => {
		const h = setupHarness();
		cleanups.push(h.cleanup);
		const now = 1_800_000_000_000;

		await Promise.all([
			h.engine.observe(
				{
					ruleId: "account.auth_required",
					fingerprint:
						"account.auth_required:00000000-0000-4000-8000-000000000001",
					severity: "warning",
					summary: "OAuth refresh failed (invalid_grant)",
					blastRadius: "4 of 5 Anthropic accounts still serving",
					accountId: "00000000-0000-4000-8000-000000000001",
					accountName: "max-secondary",
					provider: "anthropic",
				},
				now,
			),
			h.engine.observe(
				{
					ruleId: "account.auth_required",
					fingerprint:
						"account.auth_required:00000000-0000-4000-8000-000000000001",
					severity: "warning",
					summary: "OAuth refresh failed (invalid_grant)",
					blastRadius: "4 of 5 Anthropic accounts still serving",
					accountId: "00000000-0000-4000-8000-000000000001",
					accountName: "max-secondary",
					provider: "anthropic",
				},
				now + 1_000,
			),
		]);

		const list = await h.engine.list(50, now + 2_000);
		expect(list.counts.active).toBe(1);
		expect(list.counts.attention).toBe(1);
		expect(list.incidents).toHaveLength(1);
		expect(list.incidents[0]?.occurrences).toBe(2);
		expect(list.incidents[0]?.discordMessageId).toBe("discord-msg-1");
		expect(h.calls).toHaveLength(1);
		expect(h.calls[0]?.method).toBe("POST");
		expect(h.calls[0]?.url).toContain("wait=true");
	});

	it("holds transient pool.exhausted in pending (<5m) and drops silently if recovered", async () => {
		const h = setupHarness();
		cleanups.push(h.cleanup);
		const t0 = 1_800_000_000_000;

		const first = await h.engine.observe(
			{
				ruleId: "pool.exhausted",
				fingerprint: "pool.exhausted:anthropic",
				severity: "critical",
				summary: "0 of 5 Anthropic accounts serving",
				provider: "anthropic",
			},
			t0,
		);
		expect(first.kind).toBe("pending");
		expect(h.calls).toHaveLength(0);
		expect((await h.engine.list(50, t0 + 60_000)).counts.active).toBe(0);

		// Still < 5 minutes: stays pending, zero Discord POSTs.
		const second = await h.engine.observe(
			{
				ruleId: "pool.exhausted",
				fingerprint: "pool.exhausted:anthropic",
				severity: "critical",
				summary: "0 of 5 Anthropic accounts serving",
				provider: "anthropic",
			},
			t0 + 4 * 60_000,
		);
		expect(second.kind).toBe("pending");
		expect(h.calls).toHaveLength(0);

		// Recovers before 5m: deleted silently with zero history noise and zero Discord calls.
		const resolved = await h.engine.resolveByFingerprint(
			"pool.exhausted:anthropic",
			t0 + 4 * 60_000 + 30_000,
		);
		expect(resolved).toBeNull();
		expect(h.calls).toHaveLength(0);
		const rows = h.rawDb
			.prepare("SELECT COUNT(*) AS cnt FROM incidents")
			.get() as {
			cnt: number;
		};
		expect(rows.cnt).toBe(0);
	});

	it("matures pool.exhausted from pending to open at 5m, escalates, and PATCHes Discord on resolve", async () => {
		const h = setupHarness();
		cleanups.push(h.cleanup);
		const t0 = 1_800_000_000_000;

		await h.engine.observe(
			{
				ruleId: "pool.exhausted",
				fingerprint: "pool.exhausted:codex",
				severity: "critical",
				summary: "0 of 3 Codex accounts serving",
				provider: "codex",
			},
			t0,
		);
		expect(h.calls).toHaveLength(0);

		const matured = await h.engine.observe(
			{
				ruleId: "pool.exhausted",
				fingerprint: "pool.exhausted:codex",
				severity: "critical",
				summary: "0 of 3 Codex accounts serving",
				provider: "codex",
			},
			t0 + 5 * 60_000,
		);
		expect(matured.kind).toBe("opened");
		expect(h.calls).toHaveLength(1);
		expect(h.calls[0]?.method).toBe("POST");

		// Resolve 20 minutes later: PATCHes the original Discord embed in place.
		const resolved = await h.engine.resolveByFingerprint(
			"pool.exhausted:codex",
			t0 + 25 * 60_000,
		);
		expect(resolved?.status).toBe("resolved");
		expect(h.calls).toHaveLength(2);
		expect(h.calls[1]?.method).toBe("PATCH");
		expect(h.calls[1]?.url).toEndWith("/messages/discord-msg-1");
		const embeds = h.calls[1]?.body.embeds as Array<{ title: string }>;
		expect(embeds[0]?.title).toContain("RESOLVED");
	});

	it("inhibits per-account alerts while upstream.unreachable is open for that provider", async () => {
		const h = setupHarness();
		cleanups.push(h.cleanup);
		const t0 = 1_800_000_000_000;

		// Mature upstream.unreachable (2m hold-down) for anthropic.
		await h.engine.observe(
			{
				ruleId: "upstream.unreachable",
				fingerprint: "upstream.unreachable:anthropic",
				severity: "critical",
				summary: "Cannot reach Anthropic from this host",
				provider: "anthropic",
			},
			t0,
		);
		await h.engine.observe(
			{
				ruleId: "upstream.unreachable",
				fingerprint: "upstream.unreachable:anthropic",
				severity: "critical",
				summary: "Cannot reach Anthropic from this host",
				provider: "anthropic",
			},
			t0 + 2 * 60_000,
		);
		expect(h.calls).toHaveLength(1);

		const inhibited = await h.engine.observe(
			{
				ruleId: "account.auth_required",
				fingerprint:
					"account.auth_required:00000000-0000-4000-8000-000000000001",
				severity: "warning",
				summary: "Token refresh failed",
				provider: "anthropic",
			},
			t0 + 3 * 60_000,
		);
		expect(inhibited.kind).toBe("inhibited");
		expect(h.calls).toHaveLength(1);

		// Unrelated provider (codex) is NOT inhibited.
		const codex = await h.engine.observe(
			{
				ruleId: "account.auth_required",
				fingerprint:
					"account.auth_required:00000000-0000-4000-8000-000000000002",
				severity: "warning",
				summary: "Codex refresh failed",
				provider: "codex",
			},
			t0 + 3 * 60_000,
		);
		expect(codex.kind).toBe("opened");
		expect(h.calls).toHaveLength(2);
	});

	it("survives process restart without duplicate POST and PATCHes original message on recovery", async () => {
		const h = setupHarness();
		cleanups.push(h.cleanup);
		const t0 = 1_800_000_000_000;

		// Seed one account flagged requires_reauth = 1.
		h.rawDb
			.prepare(
				`INSERT INTO accounts (id, name, provider, refresh_token, created_at, paused, pause_reason, requires_reauth)
				 VALUES (?, ?, ?, ?, ?, 1, 'oauth_invalid_grant', 1)`,
			)
			.run(
				"00000000-0000-4000-8000-000000000001",
				"max-primary",
				"anthropic",
				"rt-dead",
				t0,
			);

		const service1 = new IncidentService(h.db, h.config, {
			fetchImpl: h.fetchImpl,
			sleep: async () => {},
			getDashboardOrigin: () => "https://router.example.ts.net",
			awaitDeliveries: true,
		});
		await service1.reconcileNow(t0);
		expect(h.calls).toHaveLength(1);
		expect(h.calls[0]?.method).toBe("POST");

		// Simulate process restart with a brand new IncidentService instance on the same SQLite DB.
		const service2 = new IncidentService(h.db, h.config, {
			fetchImpl: h.fetchImpl,
			sleep: async () => {},
			getDashboardOrigin: () => "https://router.example.ts.net",
			awaitDeliveries: true,
		});
		await service2.reconcileNow(t0 + 60_000);
		// Must NOT send a second Discord POST after restart!
		expect(h.calls).toHaveLength(1);

		// Now re-authenticate the account in DB and reconcile on service2.
		h.rawDb
			.prepare(
				`UPDATE accounts SET requires_reauth = 0, paused = 0, pause_reason = NULL WHERE id = ?`,
			)
			.run("00000000-0000-4000-8000-000000000001");
		await service2.reconcileNow(t0 + 120_000);

		expect(h.calls).toHaveLength(2);
		expect(h.calls[1]?.method).toBe("PATCH");
		expect(h.calls[1]?.url).toEndWith("/messages/discord-msg-1");
		const list = await service2.list(50, t0 + 120_000);
		expect(list.counts.attention).toBe(0);
		expect(list.counts.active).toBe(0);
		expect(list.counts.resolved).toBe(1);
	});

	it("applies flap hysteresis, acknowledge, snooze, and rule tier overrides", async () => {
		const h = setupHarness();
		cleanups.push(h.cleanup);
		const t0 = 1_800_000_000_000;

		const opened = await h.engine.observe(
			{
				ruleId: "account.auth_required",
				fingerprint:
					"account.auth_required:00000000-0000-4000-8000-000000000001",
				severity: "warning",
				summary: "First failure",
				provider: "anthropic",
			},
			t0,
		);
		expect(opened.kind).toBe("opened");
		expect(h.calls).toHaveLength(1);

		// Snooze removes it from nav attention count while staying open in Active.
		const id = opened.kind === "opened" ? opened.incident.id : "";
		await h.engine.snooze(id, t0 + 24 * 60 * 60_000, t0 + 1_000);
		let list = await h.engine.list(50, t0 + 2_000);
		expect(list.counts.active).toBe(1);
		expect(list.counts.attention).toBe(0);

		// Unsnooze brings attention count back to 1; acknowledge drops attention to 0.
		await h.engine.snooze(id, null, t0 + 3_000);
		expect((await h.engine.list(50, t0 + 3_000)).counts.attention).toBe(1);
		await h.engine.acknowledge(id, t0 + 4_000);
		expect((await h.engine.list(50, t0 + 4_000)).counts.attention).toBe(0);

		// Resolve then quickly reopen within reopenGraceMs (15m): increments flapCount and suppresses repeat warning POST.
		await h.engine.resolveById(id, t0 + 60_000);
		expect(h.calls).toHaveLength(2); // PATCH resolve
		const reopened = await h.engine.observe(
			{
				ruleId: "account.auth_required",
				fingerprint:
					"account.auth_required:00000000-0000-4000-8000-000000000001",
				severity: "warning",
				summary: "Flapped back",
				provider: "anthropic",
			},
			t0 + 2 * 60_000,
		);
		expect(reopened.kind).toBe("opened");
		if (reopened.kind === "opened") {
			expect(reopened.incident.flapCount).toBe(1);
		}
		// No third Discord POST during warning flap grace!
		expect(h.calls).toHaveLength(2);

		// Escalation to critical PATCHes/POSTs even after flap suppression.
		const escalated = await h.engine.observe(
			{
				ruleId: "account.auth_required",
				fingerprint:
					"account.auth_required:00000000-0000-4000-8000-000000000001",
				severity: "critical",
				summary: "Last account failed",
				provider: "anthropic",
			},
			t0 + 3 * 60_000,
		);
		expect(escalated.kind).toBe("updated");
		expect(h.calls).toHaveLength(3);

		// Turning a rule `off` resolves active rows cleanly.
		h.config.setAlertRuleOverrides({ "account.auth_required": "off" });
		await h.engine.syncRuleTiers(t0 + 4 * 60_000);
		list = await h.engine.list(50, t0 + 4 * 60_000);
		expect(list.counts.active).toBe(0);
	});

	it("skips per-request account reconciliation and account-name lookups on healthy traffic, while still recovering faulted accounts immediately", async () => {
		const h = setupHarness();
		cleanups.push(h.cleanup);
		const t0 = 1_800_000_000_000;

		// Seed 1 faulted Anthropic account (auth_required + pool.exhausted) and 1 healthy Codex account.
		h.rawDb
			.prepare(
				`INSERT INTO accounts (id, name, provider, refresh_token, created_at, paused, pause_reason, requires_reauth)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				"00000000-0000-4000-8000-000000000001",
				"max-primary",
				"anthropic",
				"rt-dead",
				t0,
				1,
				"oauth_invalid_grant",
				1,
			);
		h.rawDb
			.prepare(
				`INSERT INTO accounts (id, name, provider, refresh_token, created_at, paused, pause_reason, requires_reauth)
				 VALUES (?, ?, ?, ?, ?, 0, NULL, 0)`,
			)
			.run(
				"00000000-0000-4000-8000-000000000002",
				"pro-primary",
				"codex",
				"rt-ok",
				t0,
			);

		const service = new IncidentService(h.db, h.config, {
			fetchImpl: h.fetchImpl,
			sleep: async () => {},
			getDashboardOrigin: () => "https://router.example.ts.net",
			awaitDeliveries: true,
			reconcileIntervalMs: 60 * 60_000,
		});
		service.start();
		cleanups.push(() => {
			void service.stop();
		});
		// Wait for initial startup reconciliation to settle.
		await service.reconcileNow(t0);
		await new Promise((r) => setTimeout(r, 15));

		const beforeList = await service.list(50, t0);
		const authBefore = beforeList.incidents.find(
			(i) =>
				i.fingerprint ===
				"account.auth_required:00000000-0000-4000-8000-000000000001",
		);
		expect(authBefore?.status).toBe("open");
		const occurrencesBefore = authBefore?.occurrences ?? 0;

		// Spy on DB calls during 50 healthy Codex 2xx request summaries.
		const getMainSpy = spyOn(h.db, "getMain");
		const queryMainSpy = spyOn(h.db, "queryMain");
		const runSpy = spyOn(h.db, "run");

		for (let i = 0; i < 50; i++) {
			requestEvents.emit("event", {
				type: "summary",
				payload: {
					id: `healthy-codex-${i}`,
					timestamp: new Date(t0 + 1_000 + i).toISOString(),
					method: "POST",
					path: "/v1/messages",
					accountUsed: "00000000-0000-4000-8000-000000000002",
					statusCode: 200,
					success: true,
					model: "gpt-5.6-sol",
					originalModel: "claude-opus-4-6",
				},
			});
		}
		await new Promise((r) => setTimeout(r, 20));

		// Healthy traffic on an unrelated healthy pool must execute ZERO SQLite reads/writes
		// and must NOT inflate occurrences on the unrelated Anthropic incident.
		expect(getMainSpy).toHaveBeenCalledTimes(0);
		expect(queryMainSpy).toHaveBeenCalledTimes(0);
		expect(runSpy).toHaveBeenCalledTimes(0);
		getMainSpy.mockRestore();
		queryMainSpy.mockRestore();
		runSpy.mockRestore();

		const midList = await service.list(50, t0 + 2_000);
		const authMid = midList.incidents.find(
			(i) =>
				i.fingerprint ===
				"account.auth_required:00000000-0000-4000-8000-000000000001",
		);
		expect(authMid?.occurrences).toBe(occurrencesBefore);

		// Now fix the Anthropic account in DB and emit a 2xx summary on IT:
		// recovery reconciliation MUST fire immediately and resolve the incident!
		h.rawDb
			.prepare(
				`UPDATE accounts SET requires_reauth = 0, paused = 0, pause_reason = NULL WHERE id = ?`,
			)
			.run("00000000-0000-4000-8000-000000000001");
		requestEvents.emit("event", {
			type: "summary",
			payload: {
				id: "recovered-anthropic-1",
				timestamp: new Date(t0 + 3_000).toISOString(),
				method: "POST",
				path: "/v1/messages",
				accountUsed: "00000000-0000-4000-8000-000000000001",
				statusCode: 200,
				success: true,
				model: "claude-opus-4-6",
				originalModel: "claude-opus-4-6",
			},
		});
		await new Promise((r) => setTimeout(r, 25));

		const afterList = await service.list(50, t0 + 4_000);
		expect(afterList.counts.active).toBe(0);
		expect(
			afterList.incidents.find(
				(i) =>
					i.fingerprint ===
					"account.auth_required:00000000-0000-4000-8000-000000000001",
			)?.status,
		).toBe("resolved");

		// Verify lazy lookupAccountName still populates accountName when a request rule DOES fire.
		const bridge = new IncidentEventBridge(h.db, h.config, h.engine);
		await bridge.evaluateRequest({
			id: "unknown-model-req",
			timestamp: new Date(t0 + 5_000).toISOString(),
			method: "POST",
			path: "/v1/messages",
			accountUsed: "00000000-0000-4000-8000-000000000001",
			statusCode: 200,
			success: true,
			model: "claude-future-9-9",
			originalModel: "claude-future-9-9",
		});
		const afterUnknown = await service.list(50, t0 + 6_000);
		const unknownInc = afterUnknown.incidents.find(
			(i) => i.fingerprint === "catalog.unknown_model:claude-future-9-9",
		);
		expect(unknownInc?.accountName).toBe("max-primary");
		await service.stop();
	});
});

describe("stale combo override incident follows the latest-model resolver", () => {
	afterEach(() => registerLatestModelResolver(null));

	async function observeDowngrade(): Promise<string[]> {
		const h = setupHarness();
		cleanups.push(h.cleanup);
		const bridge = new IncidentEventBridge(h.db, h.config, h.engine);
		await bridge.evaluateRequest({
			id: "downgrade-req",
			timestamp: new Date(1_800_000_000_000).toISOString(),
			method: "POST",
			path: "/v1/messages",
			accountUsed: "00000000-0000-4000-8000-000000000001",
			statusCode: 200,
			success: true,
			model: "claude-opus-5-5",
			originalModel: "claude-opus-5-6",
			comboModelOverride: {
				from: "claude-opus-5-6",
				to: "claude-opus-5-5",
			},
		} as Parameters<typeof bridge.evaluateRequest>[0]);
		const list = await h.engine.list(50, 1_800_000_001_000);
		return list.incidents.map((i) => i.fingerprint);
	}

	it("fires when the overridden model is the resolver's latest", async () => {
		registerLatestModelResolver((family) =>
			family === "opus" ? "claude-opus-5-6" : null,
		);
		expect(await observeDowngrade()).toContain(
			"route.silent_downgrade:opus:claude-opus-5-5",
		);
	});

	it("stays quiet when the overridden model is not the latest the resolver knows", async () => {
		expect(await observeDowngrade()).not.toContain(
			"route.silent_downgrade:opus:claude-opus-5-5",
		);
	});
});
