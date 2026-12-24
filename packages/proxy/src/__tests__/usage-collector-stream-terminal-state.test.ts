/**
 * End-to-end tests for propagating `EndMessage.streamTerminalState` onto the
 * `RequestResponse` summary emitted via `onSummary`
 * (packages/proxy/src/usage-collector.ts).
 *
 * The collector already persisted the value into the `stream_terminal_state`
 * column, but dropped it when building the real-time summary. That made the
 * live dashboard stream and a later /api/requests fetch disagree about the
 * same request: the row gained its terminal state only after a reload. These
 * tests pin both surfaces to the same value.
 *
 * The state itself is produced by the SSE observer in
 * packages/proxy/src/anthropic-terminal-recovery.ts.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, unlinkSync } from "node:fs";

import {
	AsyncDbWriter,
	DatabaseFactory,
	type DatabaseOperations,
} from "@hov-router/database";
import { SessionAffinityStrategy } from "@hov-router/load-balancer";
import type { RequestMeta, RequestResponse } from "@hov-router/types";
import { RoutingAttemptLedger } from "../handlers/routing-attempt-ledger";
import { getRequestLifecycleCoordinator } from "../routing-terminal-recorder";
import { UsageCollector } from "../usage-collector";
import type { EndMessage, StartMessage } from "../worker-messages";

const TEST_DB_PATH = "/tmp/test-usage-collector-stream-terminal-state.db";

describe("UsageCollector - stream terminal state in the live summary", () => {
	let dbOps: DatabaseOperations;
	let asyncWriter: AsyncDbWriter;
	let collector: UsageCollector;
	let summaries: Map<string, RequestResponse>;
	const ambientPricingOffline = process.env.CF_PRICING_OFFLINE;

	beforeAll(() => {
		// Keep pricing offline, so finalizing a request never waits on
		// outside pricing hosts (#1327).
		process.env.CF_PRICING_OFFLINE = "1";
		try {
			if (existsSync(TEST_DB_PATH)) unlinkSync(TEST_DB_PATH);
		} catch (error) {
			console.warn("Failed to clean up existing test database:", error);
		}
		DatabaseFactory.initialize(TEST_DB_PATH);
		dbOps = DatabaseFactory.getInstance();
		asyncWriter = new AsyncDbWriter();
		summaries = new Map();
		collector = new UsageCollector(
			dbOps,
			asyncWriter,
			() => false,
			(summary) => {
				summaries.set(summary.id, summary);
			},
		);
	});

	afterAll(async () => {
		collector.dispose();
		await collector.drain();
		await DatabaseFactory.reset();
		try {
			if (existsSync(TEST_DB_PATH)) unlinkSync(TEST_DB_PATH);
		} catch (error) {
			console.warn("Failed to clean up test database:", error);
		}
		if (ambientPricingOffline === undefined) {
			delete process.env.CF_PRICING_OFFLINE;
		} else {
			process.env.CF_PRICING_OFFLINE = ambientPricingOffline;
		}
	});

	function makeStart(requestId: string): StartMessage {
		return {
			type: "start",
			messageId: `msg-${requestId}`,
			requestId,
			accountId: null,
			method: "POST",
			path: "/v1/messages",
			timestamp: Date.now(),
			requestHeaders: {},
			requestBody: null,
			project: null,
			responseStatus: 200,
			responseHeaders: {},
			isStream: true,
			providerName: "anthropic",
			accountBillingType: null,
			accountName: null,
			agentUsed: null,
			comboName: null,
			apiKeyId: null,
			apiKeyName: null,
			retryAttempt: 0,
			failoverAttempts: 0,
		};
	}

	test.each([
		"success",
		"failure",
		"client-cancel",
	] as const)("persists the finalize-time lane through handleEnd's %s branch", async (outcome) => {
		const requestId = `affinity-${outcome}`;
		let now = 1_793_346_681_000;
		const strategy = new SessionAffinityStrategy(
			undefined,
			undefined,
			undefined,
			undefined,
			() => now,
		);
		const meta = {
			id: requestId,
			clientSessionId: "collector-client",
		} as RequestMeta;
		const owner = {
			candidateId: "account:test-account",
			accountId: "test-account",
		};
		strategy.commitAffinityOwner(meta, owner);
		const ledger = new RoutingAttemptLedger();
		ledger.recordPhysicalAttempt({
			accountId: "test-account",
			provider: "test",
		});
		ledger.observeOutputOrigin("test-account");
		const coordinator = getRequestLifecycleCoordinator(meta);
		coordinator.bindRoutingObservation(
			ledger,
			(status) => status,
			() => strategy.exportAffinityLaneRecord(meta),
		);
		coordinator.start({ collector, message: makeStart(requestId) });
		now += 500;
		strategy.commitAffinityOwner(meta, owner);
		await coordinator.finalize({
			type: "end",
			requestId,
			success: outcome !== "failure",
			...(outcome === "failure" ? { error: "upstream_error" } : {}),
			...(outcome === "client-cancel"
				? { streamTerminalState: "client_cancelled" as const }
				: {}),
		});
		await collector.drain();
		const row = await dbOps
			.getAdapter()
			.getMain<{ routing_attempt_summary: string }>(
				"SELECT routing_attempt_summary FROM requests WHERE id = ?",
				[requestId],
			);
		expect(row).not.toBeNull();
		const saved = JSON.parse(row?.routing_attempt_summary ?? "null");
		expect(saved.affinityLane).toMatchObject({
			observedAt: 1_793_346_681_500,
			owner: {
				...owner,
				assignedAt: 1_793_346_681_500,
				installedBelowBestConfiguredTier: false,
			},
		});
		expect(saved.winnerOrdinal).toBe(outcome === "success" ? 1 : null);
		expect(saved.terminalCause).toBe(
			outcome === "success"
				? null
				: outcome === "failure"
					? "upstream_error"
					: "client_cancelled",
		);
	});

	/**
	 * Drives a full start->end cycle through the REAL collector and returns the
	 * captured summary. Fails loudly if onSummary never fired, so a silently
	 * skipped request cannot produce a false pass.
	 */
	async function runRequestAndGetSummary(
		requestId: string,
		streamTerminalState: EndMessage["streamTerminalState"],
	): Promise<RequestResponse> {
		collector.handleStart(makeStart(requestId));
		const endMsg: EndMessage = {
			type: "end",
			requestId,
			success: true,
			streamTerminalState,
		};
		await collector.handleEnd(endMsg);
		const summary = summaries.get(requestId);
		if (!summary) {
			throw new Error(
				`onSummary was not invoked for requestId=${requestId} — request may have been silently skipped`,
			);
		}
		return summary;
	}

	test("native parser clears a provisional winner when its actual stream is incomplete", async () => {
		const requestId = "terminal-native-attempt";
		collector.handleStart({
			...makeStart(requestId),
			path: "/v1/responses",
			providerName: "codex",
			responseHeaders: {
				"x-hov-router-codex-response-format": "responses-api",
			},
		});
		collector.handleChunk(
			requestId,
			new TextEncoder().encode(
				'event: response.incomplete\ndata: {"type":"response.incomplete","response":{"model":"test-model","status":"incomplete","usage":{"input_tokens":1,"output_tokens":1}}}\n\n',
			),
		);
		await collector.handleEnd({
			type: "end",
			requestId,
			success: true,
			routingAttemptSummary: {
				version: 1,
				physicalAttemptCount: 1,
				routeCount: 1,
				truncated: false,
				completeness: "complete",
				outputOriginOrdinal: 1,
				winnerOrdinal: 1,
				nativeStatus: 200,
				wireStatus: 200,
				terminalCause: null,
				cancellationOrigin: null,
				attempts: [
					{
						ordinal: 1,
						accountId: "test-account",
						provider: "codex",
						logicalModel: "test-logical",
						physicalModel: "test-model",
						outcome: "succeeded",
						cause: null,
						startedAt: null,
						outcomeObservedAt: null,
						nativeStatus: 200,
						protocolFrames: null,
						meaningfulProgress: "unknown",
						terminalEvidenceSeen: null,
					},
				],
			},
		});
		const summary = summaries.get(requestId);
		if (!summary) throw new Error("Expected native final summary");
		expect(summary.success).toBe(false);
		expect(summary.streamTerminalState).toBe("truncated");
		expect(summary.routingAttemptSummary).toMatchObject({
			outputOriginOrdinal: 1,
			winnerOrdinal: null,
			terminalCause: "unknown",
			attempts: [{ outcome: "failed", cause: "unknown" }],
		});
		await collector.drain();
		const row = await dbOps
			.getAdapter()
			.getMain<{ routing_attempt_summary: string }>(
				"SELECT routing_attempt_summary FROM requests WHERE id=?",
				[requestId],
			);
		if (!row) throw new Error("Expected native final row");
		expect(JSON.parse(row.routing_attempt_summary).winnerOrdinal).toBeNull();
	});

	test("late downstream cancellation cannot erase a semantic cause or claim human intent", async () => {
		const requestId = "u2-late-downstream-cancel";
		collector.handleStart(makeStart(requestId));
		await collector.handleEnd({
			type: "end",
			requestId,
			success: false,
			error: "downstream_cancelled",
			streamTerminalState: "client_cancelled",
			routingAttemptSummary: {
				version: 1,
				physicalAttemptCount: 1,
				routeCount: 1,
				attempts: [
					{
						ordinal: 1,
						accountId: "test-account",
						provider: "codex",
						logicalModel: "logical",
						physicalModel: "physical",
						outcome: "failed",
						cause: "meaningful_progress_timeout",
						startedAt: 1000,
						outcomeObservedAt: 841000,
						nativeStatus: 200,
						protocolFrames: 9,
						meaningfulProgress: "absent",
						terminalEvidenceSeen: false,
					},
				],
				truncated: false,
				completeness: "complete",
				outputOriginOrdinal: 1,
				winnerOrdinal: null,
				nativeStatus: 503,
				wireStatus: 200,
				terminalCause: "meaningful_progress_timeout",
				cancellationOrigin: "semantic_deadline",
			},
		});
		const summary = summaries.get(requestId);
		expect(summary?.routingAttemptSummary).toMatchObject({
			terminalCause: "meaningful_progress_timeout",
			cancellationOrigin: "semantic_deadline",
			attempts: [{ cause: "meaningful_progress_timeout" }],
		});
		await collector.drain();
	});

	test("a client-cancelled stream reaches the live summary", async () => {
		const summary = await runRequestAndGetSummary(
			"terminal-state-cancelled",
			"client_cancelled",
		);

		expect(summary.streamTerminalState).toBe("client_cancelled");
		// The header status stays 200 — that is precisely why the separate
		// terminal state is needed to spot an incomplete response.
		expect(summary.statusCode).toBe(200);
	});

	test("a truncated stream reaches the live summary", async () => {
		const summary = await runRequestAndGetSummary(
			"terminal-state-truncated",
			"truncated",
		);

		expect(summary.streamTerminalState).toBe("truncated");
	});

	test("the field stays undefined when the stream reported no terminal state", async () => {
		const summary = await runRequestAndGetSummary(
			"terminal-state-absent",
			undefined,
		);

		expect(summary.streamTerminalState).toBeUndefined();
	});

	test("a null terminal state is normalised to undefined, not forwarded as null", async () => {
		const summary = await runRequestAndGetSummary("terminal-state-null", null);

		expect(summary.streamTerminalState).toBeUndefined();
	});

	test('a state outside the union is reported as "unknown", like the REST path', async () => {
		// The producer cannot emit this today — the cast is what a future
		// producer state (or a bug) would look like arriving here. Both write
		// surfaces of this field must narrow identically, otherwise the live
		// stream and a later fetch describe the same request differently.
		const summary = await runRequestAndGetSummary(
			"terminal-state-foreign",
			"totally_unknown" as unknown as EndMessage["streamTerminalState"],
		);

		expect(summary.streamTerminalState).toBe("unknown");
	});
});
