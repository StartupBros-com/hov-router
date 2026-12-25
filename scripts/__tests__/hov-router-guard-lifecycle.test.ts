import { expect, test } from "bun:test";
import { createGuardLifecycle } from "../hov-router-guard-lifecycle.mjs";

const secret = Buffer.alloc(32, 7).toString("base64url");
function fixture(grace = 1000) {
	const contexts = new Map();
	const events: string[] = [];
	const backend = createGuardLifecycle({
		options: {
			lifecycleEnabled: true,
			guardCorrelationSecret: secret,
			verifyReplacement: async () => ({ pid: 123, startTime: "456" }),
		},
		env: {},
		sourceId: "retained-source",
		contexts,
		counters: {
			recycles: 0,
			retires: 0,
			retireForcedRequests: 0,
			recycleForcedRequests: 0,
		},
		shutdownGraceMs: grace,
		maxQueue: 4,
		upstreamUrl: new URL("http://127.0.0.1:1"),
		runtimeIdentity: { artifacts: {} },
		fetchImpl: fetch,
		managedTimingEnabled: false,
		log: () => {},
		abortError: () => new Error("aborted"),
		rotateTransport: () => {
			events.push("rotate");
			return () => events.push("release");
		},
		wakeAdmission: () =>
			events.push(`wake:${backend.generation}:${backend.backendSourceSha}`),
	});
	return { backend, contexts, events };
}

test("retirement tracks disposed generation contexts including sleepers across attach", async () => {
	const { backend, contexts, events } = fixture();
	contexts.set("sleeping", {
		generation: 1,
		abortRecycle: () => {
			throw new Error("unexpected abort");
		},
	});
	expect(backend.fenceReplacement(1)).toEqual({ ok: true, generation: 1 });
	const retired = backend.retireGeneration(1);
	expect(
		await backend.attachReplacement({
			generation: 2,
			correlationSecret: secret,
		}),
	).toEqual({ ok: true, generation: 2 });
	expect(backend.lifecycleSnapshot().retiring).toEqual({
		generation: 1,
		dispatched: 1,
	});
	await expect(
		backend.waitForServing({ generation: 1, ensureBudget() {} }),
	).rejects.toHaveProperty("code", "GUARD_RECYCLE_UNAVAILABLE");
	expect(events).toEqual(["rotate", "wake:2:retained-source"]);
	contexts.delete("sleeping");
	backend.checkRecycle();
	expect(await retired).toEqual({
		ok: true,
		generation: 1,
		outcome: "natural",
	});
	expect(events).toEqual(["rotate", "wake:2:retained-source", "release"]);
});

test("retirement grace aborts only its bound contexts and releases its transport", async () => {
	const { backend, contexts, events } = fixture(10);
	let aborts = 0;
	contexts.set("old", {
		generation: 1,
		abortRecycle: () => {
			aborts++;
		},
	});
	backend.fenceReplacement(1);
	const retired = backend.retireGeneration(1);
	await backend.attachReplacement({ generation: 2, correlationSecret: secret });
	contexts.set("new", {
		generation: 2,
		abortRecycle: () => {
			throw new Error("replacement aborted");
		},
	});
	// Keep a referenced timer while the production retirement timer is unref'ed.
	await Bun.sleep(30);
	expect(await retired).toEqual({ ok: true, generation: 1, outcome: "forced" });
	expect(aborts).toBe(1);
	expect(backend.generation).toBe(2);
	expect(events.at(-1)).toBe("release");
});
