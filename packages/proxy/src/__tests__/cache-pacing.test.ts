import { afterEach, describe, expect, test } from "bun:test";
import {
	createStreamLifecycleController,
	registerStreamLifecycle,
} from "@hov-router/core";
import {
	CACHE_PACING_MS_ENV,
	derivePacingCohortKey,
	finishPacing,
	getCachePacingRouteStats,
	getCachePacingStats,
	observeCachePacing,
	readCachePacingMs,
	recordCachePacingRoute,
	resetCachePacing,
} from "../cache-pacing";

// Retired in schema 23: the server warns once at startup and nothing reads it.
const RETIRED_CODEX_SETTLE_MS_ENV = "HOV_ROUTER_CODEX_CACHE_PACING_SETTLE_MS";

afterEach(() => {
	resetCachePacing();
	delete process.env[CACHE_PACING_MS_ENV];
	delete process.env[RETIRED_CODEX_SETTLE_MS_ENV];
});

function sseResponse(chunks: string[], delayMs = 0): Response {
	const encoder = new TextEncoder();
	const stream = new ReadableStream<Uint8Array>({
		async start(controller) {
			for (const chunk of chunks) {
				if (delayMs > 0) {
					await new Promise((r) => setTimeout(r, delayMs));
				}
				controller.enqueue(encoder.encode(chunk));
			}
			controller.close();
		},
	});
	return new Response(stream, {
		status: 200,
		headers: { "content-type": "text/event-stream" },
	});
}

function controlledResponse(): {
	response: Response;
	enqueue(chunk: string): void;
	close(): void;
	error(error: Error): void;
} {
	const encoder = new TextEncoder();
	let controller!: ReadableStreamDefaultController<Uint8Array>;
	const stream = new ReadableStream<Uint8Array>({
		start(nextController) {
			controller = nextController;
		},
	});
	return {
		response: new Response(stream, { status: 200 }),
		enqueue(chunk) {
			controller.enqueue(encoder.encode(chunk));
		},
		close() {
			controller.close();
		},
		error(error) {
			controller.error(error);
		},
	};
}

function route(
	observation: Awaited<ReturnType<typeof observeCachePacing>>,
	provider: string,
): void {
	recordCachePacingRoute(observation, {
		accountId: `${provider}-account`,
		accountName: `${provider}-account`,
		provider,
	});
}

function wait(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function requireReader(
	response: Response,
): ReadableStreamDefaultReader<Uint8Array> {
	if (!response.body) throw new Error("expected response body");
	return response.body.getReader();
}

describe("readCachePacingMs", () => {
	test("disabled by default, parses overrides, rejects nonsense", () => {
		expect(readCachePacingMs()).toBe(0);
		process.env[CACHE_PACING_MS_ENV] = "15000";
		expect(readCachePacingMs()).toBe(15_000);
		process.env[CACHE_PACING_MS_ENV] = "junk";
		expect(readCachePacingMs()).toBe(0);
	});
});

describe("derivePacingCohortKey", () => {
	test("is stable across a conversation's turns and distinct across siblings", () => {
		const turn1 = derivePacingCohortKey("session-a", {
			system: "same system",
			messages: [{ role: "user", content: "task A" }],
		});
		const turn2 = derivePacingCohortKey("session-a", {
			system: "same system",
			messages: [
				{ role: "user", content: "task A" },
				{ role: "assistant", content: "working" },
				{ role: "user", content: "continue" },
			],
		});
		const sibling = derivePacingCohortKey("session-a", {
			system: "same system",
			messages: [{ role: "user", content: "task B" }],
		});
		expect(turn1).toMatch(/^[a-f0-9]{64}$/);
		expect(turn1).toBe(turn2);
		expect(sibling).not.toBe(turn1);
		expect(derivePacingCohortKey(null, { messages: [] })).toBeNull();
		expect(derivePacingCohortKey("session-a", { messages: [] })).toBeNull();
	});
});

describe("observeCachePacing", () => {
	test("uses an opaque coordination key and exposes no raw session material", async () => {
		process.env[CACHE_PACING_MS_ENV] = "5000";
		const rawSession = "raw-private-session-key";
		const rawModel = "claude-private-model-marker";
		const observation = await observeCachePacing({
			sessionKey: rawSession,
			model: rawModel,
		});

		expect(observation?.key).toMatch(/^pacing_[a-f0-9]{64}$/);
		expect(observation?.key).not.toContain(rawSession);
		expect(observation?.key).not.toContain(rawModel);
		expect(observation?.slot?.key).toBe(observation?.key);
		expect(JSON.stringify(getCachePacingStats())).not.toContain(rawSession);
		expect(JSON.stringify(getCachePacingRouteStats())).not.toContain(
			rawSession,
		);
		observation?.slot?.abandon();
	});

	test("preserves one coordination cohort for omitted, null, and empty models", async () => {
		process.env[CACHE_PACING_MS_ENV] = "5000";
		const omitted = await observeCachePacing({ sessionKey: "same-session" });
		omitted?.slot?.abandon();
		const nullModel = await observeCachePacing({
			sessionKey: "same-session",
			model: null,
		});
		nullModel?.slot?.abandon();
		const emptyModel = await observeCachePacing({
			sessionKey: "same-session",
			model: "",
		});
		emptyModel?.slot?.abandon();

		expect(omitted?.key).toBe(nullModel?.key);
		expect(nullModel?.key).toBe(emptyModel?.key);
	});

	test("first request leads immediately, follower waits for first body chunk", async () => {
		process.env[CACHE_PACING_MS_ENV] = "5000";
		const leader = await observeCachePacing({ sessionKey: "s1", model: "m" });
		expect(leader).not.toBeNull();

		let followerReleased = false;
		const followerPromise = observeCachePacing({
			sessionKey: "s1",
			model: "m",
		}).then((observation) => {
			followerReleased = true;
			return observation;
		});

		await new Promise((r) => setTimeout(r, 30));
		expect(followerReleased).toBe(false);

		// Leader's response starts streaming: first chunk releases the follower.
		const wrapped = finishPacing(
			leader?.slot ?? null,
			sseResponse(["event: a\n\n"], 10),
		);
		await wrapped.text();

		const followerObservation = await followerPromise;
		expect(followerReleased).toBe(true);
		expect(followerObservation?.slot).toBeNull();
	});

	test("wrapped body passes through byte-identical", async () => {
		process.env[CACHE_PACING_MS_ENV] = "5000";
		const leader = await observeCachePacing({ sessionKey: "s2", model: "m" });
		const wrapped = finishPacing(
			leader?.slot ?? null,
			sseResponse(["hello ", "world"], 1),
		);
		expect(await wrapped.text()).toBe("hello world");
		expect(wrapped.headers.get("content-type")).toBe("text/event-stream");
	});

	test("Codex releases a follower at the first chunk even with the retired settle env set", async () => {
		process.env[CACHE_PACING_MS_ENV] = "500";
		process.env[RETIRED_CODEX_SETTLE_MS_ENV] = "200";
		const leader = await observeCachePacing({
			sessionKey: "codex-first",
			model: "gpt-5.6-sol",
		});
		route(leader, "codex");
		const follower = observeCachePacing({
			sessionKey: "codex-first",
			model: "gpt-5.6-sol",
		});
		const source = controlledResponse();
		const reader = requireReader(
			finishPacing(leader?.slot ?? null, source.response),
		);
		source.enqueue("first");
		expect(new TextDecoder().decode((await reader.read()).value)).toBe("first");
		// Released at the first chunk: well inside the retired 200 ms settle and
		// the 500 ms cap, with the leader's stream still open.
		const released = await follower;
		expect(released?.role).toBe("follower");
		expect(released?.releaseReason).toBe("leader");
		expect(released?.waitedMs).toBeLessThan(150);
		source.close();
	});

	test("Codex cancellation and stream errors release followers immediately", async () => {
		process.env[CACHE_PACING_MS_ENV] = "500";
		for (const mode of ["cancel", "error"] as const) {
			const leader = await observeCachePacing({
				sessionKey: `codex-${mode}`,
				model: "m",
			});
			route(leader, "codex");
			const follower = observeCachePacing({
				sessionKey: `codex-${mode}`,
				model: "m",
			});
			const source = controlledResponse();
			const reader = requireReader(
				finishPacing(leader?.slot ?? null, source.response),
			);
			if (mode === "cancel") {
				await reader.cancel();
			} else {
				source.error(new Error("upstream failed"));
				await expect(reader.read()).rejects.toThrow("upstream failed");
			}
			await follower;
		}
		// The serving route is bound, so leader releases count against it.
		expect(
			getCachePacingRouteStats()["codex-account"]
				.leadersReleasedOnCancelOrError,
		).toBe(2);
		expect(getCachePacingStats().other?.leadersReleasedOnCancelOrError).toBe(2);
	});

	test("bodyless and non-OK responses release Codex leaders immediately", async () => {
		process.env[CACHE_PACING_MS_ENV] = "500";
		for (const response of [
			new Response(null, { status: 204 }),
			new Response("bad", { status: 503 }),
		]) {
			const leader = await observeCachePacing({
				sessionKey: `immediate-${response.status}`,
				model: "m",
			});
			route(leader, "codex");
			const follower = observeCachePacing({
				sessionKey: `immediate-${response.status}`,
				model: "m",
			});
			finishPacing(leader?.slot ?? null, response);
			await follower;
		}
	});

	test("a stale leader that finishes late cannot delete its replacement", async () => {
		process.env[CACHE_PACING_MS_ENV] = "100";
		let clock = 0;
		const now = () => clock;
		const first = await observeCachePacing({
			sessionKey: "replace",
			model: "m",
			now,
		});
		// Past twice the cap the first leader is stale and gets replaced.
		clock = 300;
		const replacement = await observeCachePacing({
			sessionKey: "replace",
			model: "m",
			now,
		});
		expect(replacement?.role).toBe("leader");
		// The stale leader's stream only now produces its first chunk.
		await finishPacing(first?.slot ?? null, sseResponse(["done"])).text();
		const follower = observeCachePacing({
			sessionKey: "replace",
			model: "m",
			now,
		});
		await wait(5);
		let released = false;
		void follower.then(() => {
			released = true;
		});
		expect(released).toBe(false);
		replacement?.slot?.abandon();
		const held = await follower;
		expect(held?.role).toBe("follower");
		expect(held?.releaseReason).toBe("leader");
	});

	test("abandon releases followers immediately", async () => {
		process.env[CACHE_PACING_MS_ENV] = "5000";
		const leader = await observeCachePacing({ sessionKey: "s3", model: "m" });
		const start = Date.now();
		const followerPromise = observeCachePacing({
			sessionKey: "s3",
			model: "m",
		});
		leader?.slot?.abandon();
		await followerPromise;
		expect(Date.now() - start).toBeLessThan(1_000);
	});

	test("non-ok leader response abandons instead of wrapping", async () => {
		process.env[CACHE_PACING_MS_ENV] = "5000";
		const leader = await observeCachePacing({ sessionKey: "s4", model: "m" });
		const followerPromise = observeCachePacing({
			sessionKey: "s4",
			model: "m",
		});
		const errorResponse = new Response("nope", { status: 503 });
		const finished = finishPacing(leader?.slot ?? null, errorResponse);
		expect(finished.status).toBe(503);
		await followerPromise; // resolves promptly because abandon fired
	});

	test("follower releases at the cap when the leader never streams", async () => {
		process.env[CACHE_PACING_MS_ENV] = "50";
		await observeCachePacing({ sessionKey: "s5", model: "m" });
		const start = Date.now();
		await observeCachePacing({ sessionKey: "s5", model: "m" });
		const held = Date.now() - start;
		expect(held).toBeGreaterThanOrEqual(40);
		expect(held).toBeLessThan(2_000);
	});

	test("different sessions and models do not block each other", async () => {
		process.env[CACHE_PACING_MS_ENV] = "5000";
		const start = Date.now();
		await observeCachePacing({ sessionKey: "s6", model: "m1" });
		await observeCachePacing({ sessionKey: "s6", model: "m2" });
		await observeCachePacing({ sessionKey: "s7", model: "m1" });
		expect(Date.now() - start).toBeLessThan(1_000);
	});

	test("stale leader is replaced instead of waited on", async () => {
		process.env[CACHE_PACING_MS_ENV] = "100";
		let clock = 1_000_000;
		const now = () => clock;
		const first = await observeCachePacing({
			sessionKey: "s8",
			model: "m",
			now,
		});
		expect(first).not.toBeNull();
		// Advance beyond 2x the cap: the dead leader must not hold newcomers.
		clock += 500;
		const start = Date.now();
		const second = await observeCachePacing({
			sessionKey: "s8",
			model: "m",
			now,
		});
		expect(second).not.toBeNull();
		expect(Date.now() - start).toBeLessThan(1_000);
		expect(getCachePacingStats().other?.staleLeadersReplaced).toBe(1);
	});
});

describe("getCachePacingStats", () => {
	test("attributes leaders and leader-released followers per family", async () => {
		process.env[CACHE_PACING_MS_ENV] = "5000";
		const leader = await observeCachePacing({
			sessionKey: "st1",
			model: "claude-opus-4-8",
		});
		const followerPromise = observeCachePacing({
			sessionKey: "st1",
			model: "claude-opus-4-8",
		});
		await new Promise((r) => setTimeout(r, 10));
		const wrapped = finishPacing(
			leader?.slot ?? null,
			sseResponse(["event: a\n\n"], 1),
		);
		await wrapped.text();
		await followerPromise;

		const stats = getCachePacingStats();
		expect(stats.anthropic.leaders).toBe(1);
		expect(stats.anthropic.followersHeld).toBe(1);
		expect(stats.anthropic.followersReleasedByLeader).toBe(1);
		expect(stats.anthropic.followersReleasedByCap).toBe(0);
		expect(stats.anthropic.followerWaitMsTotal).toBeGreaterThanOrEqual(0);
		expect(stats.codex).toBeUndefined();
	});

	test("attributes cap releases and abandons, families separated", async () => {
		process.env[CACHE_PACING_MS_ENV] = "30";
		await observeCachePacing({ sessionKey: "st2", model: "gpt-5.6-sol" });
		// Leader never streams: the follower must release at the cap.
		await observeCachePacing({ sessionKey: "st2", model: "gpt-5.6-sol" });
		const abandoned = await observeCachePacing({
			sessionKey: "st3",
			model: "gpt-5.6-sol",
		});
		abandoned?.slot?.abandon();

		const stats = getCachePacingStats();
		expect(stats.openai.leaders).toBe(2);
		expect(stats.openai.followersHeld).toBe(1);
		expect(stats.openai.followersReleasedByCap).toBe(1);
		expect(stats.openai.followersReleasedByLeader).toBe(0);
		expect(stats.openai.leadersAbandoned).toBe(1);
		expect(stats.openai.followerWaitMsMax).toBeGreaterThanOrEqual(20);
		expect(stats.anthropic).toBeUndefined();
	});

	test("attributes observations only after the serving route is known", async () => {
		process.env[CACHE_PACING_MS_ENV] = "5000";
		const leader = await observeCachePacing({
			sessionKey: "shadow",
			model: "claude-opus-4-8",
		});
		const followerPromise = observeCachePacing({
			sessionKey: "shadow",
			model: "claude-opus-4-8",
		});
		await new Promise((r) => setTimeout(r, 10));
		const wrapped = finishPacing(
			leader?.slot ?? null,
			sseResponse(["event: a\n\n"], 1),
		);
		await wrapped.text();
		const follower = await followerPromise;

		// No selection-time attribution: only successful routes are counted.
		expect(getCachePacingRouteStats()).toEqual({});
		recordCachePacingRoute(leader, {
			accountId: "acct-a",
			accountName: "failed-first-account",
			provider: "anthropic",
		});
		recordCachePacingRoute(follower, {
			accountId: "acct-pro",
			accountName: "pro-primary",
			provider: "codex",
		});

		const routes = getCachePacingRouteStats();
		expect(routes["acct-a"].leaders).toBe(1);
		expect(routes["acct-a"].requestsServed).toBe(1);
		expect(routes["acct-pro"].followersHeld).toBe(1);
		expect(routes["acct-pro"].followersReleasedByLeader).toBe(1);
		expect(routes["acct-pro"].followerWaitMsTotal).toBeGreaterThanOrEqual(0);
		expect(routes["acct-pro"].provider).toBe("codex");
	});

	// Family stats key on the model name; route stats carry the provider that
	// actually served the request.
	test("preserves openai family compatibility while routes carry actual provider", async () => {
		process.env[CACHE_PACING_MS_ENV] = "5000";
		const observation = await observeCachePacing({
			sessionKey: "codex",
			model: "gpt-5.6-sol",
		});
		recordCachePacingRoute(observation, {
			accountId: "acct-pro",
			accountName: "pro-primary",
			provider: "codex",
		});
		expect(getCachePacingStats().openai.leaders).toBe(1);
		expect(getCachePacingRouteStats()["acct-pro"].provider).toBe("codex");
		observation?.slot?.abandon();
	});
	test("reset clears family and route stats", async () => {
		process.env[CACHE_PACING_MS_ENV] = "5000";
		const observation = await observeCachePacing({
			sessionKey: "st4",
			model: "claude-opus-4-8",
		});
		recordCachePacingRoute(observation, {
			accountId: "acct",
			accountName: "account",
			provider: "anthropic",
		});
		resetCachePacing();
		expect(getCachePacingStats()).toEqual({});
		expect(getCachePacingRouteStats()).toEqual({});
	});

	test("attaches to StreamLifecycleHandle without adding a ReadableStream wrapper and preserves release semantics", async () => {
		process.env[CACHE_PACING_MS_ENV] = "5000";
		const encoder = new TextEncoder();

		// 1. Normal chunk release: same body reference, follower released on chunk 1
		const leader1 = await observeCachePacing({
			sessionKey: "lifecycle-ok",
			model: "claude-sonnet-4-6",
		});
		const follower1 = observeCachePacing({
			sessionKey: "lifecycle-ok",
			model: "claude-sonnet-4-6",
		});
		let pullCount = 0;
		const lc1 = createStreamLifecycleController(() => {});
		const body1 = registerStreamLifecycle(
			new ReadableStream<Uint8Array>(
				{
					start(c) {
						lc1.bindController(c);
					},
					pull() {
						if (pullCount++ === 0) {
							lc1.emitChunk(encoder.encode("event: a\n\n"));
						} else {
							lc1.close();
						}
					},
					cancel(r) {
						return lc1.cancel(r);
					},
				},
				{ highWaterMark: 0 },
			),
			lc1.handle,
		);
		const resp1 = new Response(body1, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});
		const wrapped1 = finishPacing(leader1?.slot ?? null, resp1);
		expect(wrapped1).toBe(resp1);
		expect(wrapped1.body).toBe(body1);
		expect(await wrapped1.text()).toBe("event: a\n\n");
		const f1 = await follower1;
		expect(f1?.releaseReason).toBe("leader");
		expect(getCachePacingStats().anthropic.leadersReleasedOnCancelOrError).toBe(
			0,
		);

		// 2. Cancel before first chunk increments leadersReleasedOnCancelOrError
		const leader2 = await observeCachePacing({
			sessionKey: "lifecycle-cancel",
			model: "claude-sonnet-4-6",
		});
		const follower2 = observeCachePacing({
			sessionKey: "lifecycle-cancel",
			model: "claude-sonnet-4-6",
		});
		let cancelled = false;
		const lc2 = createStreamLifecycleController(() => {
			cancelled = true;
		});
		const body2 = registerStreamLifecycle(
			new ReadableStream<Uint8Array>(
				{
					start(c) {
						lc2.bindController(c);
					},
					cancel(r) {
						return lc2.cancel(r);
					},
				},
				{ highWaterMark: 0 },
			),
			lc2.handle,
		);
		const wrapped2 = finishPacing(
			leader2?.slot ?? null,
			new Response(body2, { status: 200 }),
		);
		expect(wrapped2.body).toBe(body2);
		await wrapped2.body?.cancel("client gone");
		expect(cancelled).toBe(true);
		const f2 = await follower2;
		expect(f2?.releaseReason).toBe("leader");
		expect(getCachePacingStats().anthropic.leadersReleasedOnCancelOrError).toBe(
			1,
		);
	});
});
