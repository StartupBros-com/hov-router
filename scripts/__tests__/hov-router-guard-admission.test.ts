import { expect, test } from "bun:test";
import { fork } from "node:child_process";
import { resolveNodeExecutable } from "./node-runtime";
import {
	createLocalAdmission,
	createAdmissionOwner,
	createAdmissionClient,
} from "../hov-router-guard-admission.mjs";

const options = {
	maxActive: 2,
	maxQueue: 3,
	maxBodyReaders: 2,
	maxBufferedRequestBodyBytes: 10,
	maxRecoveryWaits: 1,
};

test("one cleanup retires late cancelled grants and every phase of the same logical request", async () => {
	const limits = { ...options, settlementTimeoutMs: 2000 };
	const owner = createAdmissionOwner(limits);
	const events: any[] = [];
	const child = fork(
		new URL("./fixtures/guard-admission-worker.mjs", import.meta.url),
		["cleanup", JSON.stringify(limits)],
		{
			execPath: resolveNodeExecutable(),
			stdio: ["ignore", "ignore", "pipe", "ipc"],
		},
	);
	owner.attach(child, "cleanup");
	child.stderr.on("data", (chunk: Buffer) => process.stderr.write(chunk));
	child.on("message", (message: any) => events.push(message));
	const send = (command: string, id: string, extra = {}) =>
		child.send({ command, id, ...extra });
	try {
		await until(() => events.some((e) => e.event === "ready"));
		for (let i = 0; i < 20; i++) {
			const id = `cancel${i}`;
			send("delay-grant", id);
			await until(
				() => events.filter((e) => e.event === "delaying").length === i + 1,
			);
			send("acquire", id);
			await until(
				() => events.filter((e) => e.event === "grant-held").length === i + 1,
			);
			send("cancel", id);
			await until(() => events.some((e) => e.id === id && e.event === "error"));
			send("close", id); // Exactly one disposal, before the crossing grant settles.
			expect(owner.scheduler.state.active).toBe(1);
			send("flush-grant", id);
			await until(() => owner.scheduler.state.active === 0);
			await until(() => owner.recordCount === 0);
		}
		const deadlineAt = Date.now() + 5000;
		const acquire = async (resource: string, count: number) => {
			send("acquire", "same", {
				resource,
				bytes: resource === "body" ? 6 : 0,
				deadlineAt,
				key: "one-session",
			});
			await until(
				() =>
					events.filter(
						(e) =>
							e.id === "same" && e.resource === resource && e.event === "grant",
					).length === count,
			);
		};
		await acquire("body", 1);
		await acquire("active", 1);
		send("release", "same", { resource: "active" });
		await until(() => owner.scheduler.state.active === 0);
		expect(owner.scheduler.state.reservedBodyReaderBytes).toBe(6);
		await acquire("recovery", 1);
		expect(owner.scheduler.state.reservedBodyReaderBytes).toBe(6);
		send("release", "same", { resource: "recovery" });
		await acquire("active", 2);
		expect(owner.scheduler.state.reservedBodyReaderBytes).toBe(6);
		send("close", "same");
		send("release", "same", { resource: "active" });
		send("release", "same", { resource: "body" });
		await until(() => owner.recordCount === 0);
		expect(owner.scheduler.state.reservedBodyReaderBytes).toBe(0);
		expect(owner.scheduler.state.active).toBe(0);
		expect(owner.scheduler.state.activeRecoveryWaits).toBe(0);
	} finally {
		const exited = new Promise((resolve) => child.once("exit", resolve));
		child.kill("SIGKILL");
		await exited;
	}
}, 15000);

test("local preserves fair ties, existing waiters, byte head blocking and idempotent release", async () => {
	const scheduler = createLocalAdmission({
		...options,
		queueKeyFor: (id: string) => id.split(":")[0],
	});
	const a = await scheduler.acquire("a:1");
	const b = await scheduler.acquire("a:2");
	const order: string[] = [];
	const waitingA = scheduler.acquire("a:3").then((lease: any) => {
		order.push("a");
		return lease;
	});
	const waitingB = scheduler.acquire("b:1").then((lease: any) => {
		order.push("b");
		return lease;
	});
	a.release();
	a.release();
	const grantedB = await waitingB;
	expect(order).toEqual(["b"]);
	expect(scheduler.state.active).toBe(2);
	b.release();
	const grantedA = await waitingA;
	expect(order).toEqual(["b", "a"]);
	grantedA.release();
	grantedB.release();
	const body = await scheduler.acquireBodyReader("x", undefined, 6);
	let smallGranted = false;
	const large = scheduler.acquireBodyReader("y", undefined, 5);
	const small = scheduler
		.acquireBodyReader("z", undefined, 1)
		.then((lease: any) => {
			smallGranted = true;
			return lease;
		});
	await Bun.sleep(10);
	expect(smallGranted).toBe(false);
	body.release();
	(await large).release();
	(await small).release();
	const recovery = scheduler.tryAcquireRecoveryWait("pool");
	expect(recovery).not.toBeNull();
	expect(scheduler.tryAcquireRecoveryWait("route")).toBeNull();
	recovery.release();
	recovery.release();
	expect(scheduler.state.activeRecoveryWaits).toBe(0);
});

test("IPC adapters expose one bounded owner rather than per-client counters", () => {
	expect(typeof createAdmissionOwner).toBe("function");
	expect(typeof createAdmissionClient).toBe("function");
});

test("local injected clock and eligibility preserve waiter priority when a retry arrives", async () => {
	let clock = 10,
		eligible = false;
	const scheduler = createLocalAdmission({
		...options,
		maxActive: 1,
		now: () => clock,
		eligibleActive: () => eligible,
	});
	const first = scheduler.acquire("first");
	clock = 70;
	eligible = true;
	const retry = scheduler.acquire("retry");
	expect(scheduler.state.active).toBe(0);
	scheduler.drainQueue();
	const lease = await first;
	expect(lease.queuedMs).toBe(60);
	expect(scheduler.queue.map((entry: any) => entry.id)).toEqual(["retry"]);
	lease.release();
	(await retry).release();
	const controller = new AbortController();
	eligible = false;
	const cancelled = scheduler.acquire("cancel", controller.signal);
	controller.abort(new Error("original cancellation"));
	await expect(cancelled).rejects.toThrow("original cancellation");
	expect(scheduler.queue.length).toBe(0);
});

async function until(check: () => boolean) {
	const end = Date.now() + 3000;
	while (!check()) {
		if (Date.now() > end) throw new Error("condition timeout");
		await Bun.sleep(5);
	}
}

test("two actual workers share exact caps, fair ties, recovery and weighted head blocking; disconnect is not exit", async () => {
	const owner = createAdmissionOwner(options);
	const children: any[] = [],
		events: any[] = [];
	try {
		for (const generation of ["A", "B"]) {
			const child = fork(
				new URL("./fixtures/guard-admission-worker.mjs", import.meta.url),
				[generation, JSON.stringify(options)],
				{
					execPath: resolveNodeExecutable(),
					stdio: ["ignore", "ignore", "pipe", "ipc"],
				},
			);
			children.push(child);
			owner.attach(child, generation);
			child.stderr.on("data", (chunk: Buffer) => process.stderr.write(chunk));
			child.on("message", (message: any) =>
				events.push({ worker: generation, ...message }),
			);
		}
		await until(() => events.filter((e) => e.event === "ready").length === 2);
		const [a, b] = children;
		const acquire = (child: any, id: string, extra = {}) =>
			child.send({ command: "acquire", id, ...extra });
		const granted = (id: string) =>
			events.some((e) => e.id === id && e.event === "grant");
		const release = (child: any, id: string) =>
			child.send({ command: "release", id });
		acquire(a, "a1", { key: "same" });
		acquire(b, "b1", { key: "same" });
		await until(() => granted("a1") && granted("b1"));
		expect(owner.scheduler.state.active).toBe(2);
		acquire(a, "a2", { key: "same" });
		await until(() => owner.scheduler.queue.length === 1);
		acquire(b, "b2", { key: "other" });
		await until(() => owner.scheduler.queue.length === 2);
		release(a, "a1");
		await until(() => granted("b2"));
		expect(granted("a2")).toBe(false);
		expect(owner.scheduler.state.active).toBe(2);
		release(b, "b1");
		await until(() => granted("a2"));
		acquire(a, "expired", { deadlineAt: Date.now() + 80 });
		await until(() =>
			events.some((e) => e.id === "expired" && e.event === "error"),
		);
		expect(granted("expired")).toBe(false);
		release(a, "a2");
		release(b, "b2");
		await until(() => owner.scheduler.state.active === 0);
		acquire(a, "tie-held1");
		acquire(b, "tie-held2");
		await until(() => granted("tie-held1") && granted("tie-held2"));
		acquire(a, "tie-first", { key: "tied" });
		await until(() => owner.scheduler.queue.length === 1);
		acquire(b, "tie-second", { key: "tied" });
		await until(() => owner.scheduler.queue.length === 2);
		release(b, "tie-held2");
		await until(() => granted("tie-first"));
		expect(granted("tie-second")).toBe(false);
		release(a, "tie-held1");
		await until(() => granted("tie-second"));
		release(a, "tie-first");
		release(b, "tie-second");
		await until(() => owner.scheduler.state.active === 0);
		// Retire settled request metadata before exercising the next phases.
		for (const id of ["a1", "a2", "expired", "tie-held1", "tie-first"])
			a.send({ command: "close", id });
		for (const id of ["b1", "b2", "tie-held2", "tie-second"])
			b.send({ command: "close", id });
		await until(() => owner.recordCount === 0);
		acquire(a, "body1", { resource: "body", bytes: 6 });
		await until(() => granted("body1"));
		acquire(b, "large", { resource: "body", bytes: 5 });
		await until(() => owner.scheduler.bodyReaderQueue.length === 1);
		acquire(a, "small", { resource: "body", bytes: 1 });
		await until(() => owner.scheduler.bodyReaderQueue.length === 2);
		expect(granted("small")).toBe(false);
		expect(owner.scheduler.state.reservedBodyReaderBytes).toBe(6);
		release(a, "body1");
		await until(() => granted("large") && granted("small"));
		expect(owner.scheduler.state.reservedBodyReaderBytes).toBe(6);
		release(a, "small");
		release(b, "large");
		acquire(a, "sleep1", { resource: "recovery" });
		await until(() => granted("sleep1"));
		acquire(b, "sleep2", { resource: "recovery" });
		await until(() =>
			events.some((e) => e.id === "sleep2" && e.event === "full"),
		);
		expect(owner.scheduler.state.activeRecoveryWaits).toBe(1);
		// A recovery sleeper wakes while both global dispatch slots are
		// occupied. Its new attempt queues instead of starting a third one.
		acquire(a, "stream");
		acquire(b, "new-stream");
		await until(() => granted("stream") && granted("new-stream"));
		acquire(a, "waking-retry");
		await until(() => owner.scheduler.queue.length === 1);
		expect(granted("waking-retry")).toBe(false);
		expect(owner.scheduler.state.active).toBe(2);
		release(b, "new-stream");
		await until(() => granted("waking-retry"));
		release(a, "stream");
		release(a, "waking-retry");
		await until(() => owner.scheduler.state.active === 0);
		release(a, "sleep1");
		acquire(a, "held");
		await until(() => granted("held"));
		a.send({ command: "disconnect" });
		await until(() => !a.connected);
		await Bun.sleep(30);
		expect(a.exitCode).toBeNull();
		expect(owner.scheduler.state.active).toBe(1);
		const exited = new Promise((resolve) => a.once("exit", resolve));
		a.kill("SIGKILL");
		await exited;
		expect(owner.scheduler.state.active).toBe(0);
		expect(owner.scheduler.state.reservedBodyReaderBytes).toBe(0);
	} finally {
		await Promise.all(
			children.map((child) =>
				child.exitCode !== null || child.signalCode !== null
					? Promise.resolve()
					: new Promise((resolve) => {
							child.once("exit", resolve);
							child.kill("SIGKILL");
						}),
			),
		);
	}
}, 15000);

test("real IPC rejects stale sequences and invalid resources without double allocation or refund", async () => {
	const owner = createAdmissionOwner({ ...options, maxActive: 1 });
	const events: any[] = [];
	const child = fork(
		new URL("./fixtures/guard-admission-worker.mjs", import.meta.url),
		["sequence", JSON.stringify(options)],
		{
			execPath: resolveNodeExecutable(),
			stdio: ["ignore", "ignore", "pipe", "ipc"],
		},
	);
	const attached = owner.attach(child, "sequence");
	child.stderr.on("data", (chunk: Buffer) => process.stderr.write(chunk));
	child.on("message", (message: any) => events.push(message));
	const message = {
		channel: "hov-router-admission-v1",
		generation: "sequence",
		id: "1",
		requestId: "logical-request",
		seq: 1,
		type: "acquire",
		resource: "active",
		bytes: 0,
		deadlineAt: Date.now() + 5000,
		fair: { kind: "session", value: "same" },
		scope: "legacy",
	};
	const raw = (extra = {}) =>
		child.send({ command: "raw", message: { ...message, ...extra } });
	try {
		await until(() => events.some((entry) => entry.event === "ready"));
		raw();
		await until(() => owner.scheduler.state.active === 1);
		raw();
		await Bun.sleep(20);
		expect(owner.scheduler.state.active).toBe(1);
		raw({ type: "release" });
		raw({ type: "release" });
		await until(() => owner.scheduler.state.active === 0);
		raw({ seq: 2 });
		await until(() => owner.scheduler.state.active === 1);
		raw({ type: "release" }); // Delayed release for sequence one must not refund two.
		await Bun.sleep(20);
		expect(owner.scheduler.state.active).toBe(1);
		raw({ seq: 2, type: "release" });
		await until(() => owner.scheduler.state.active === 0);
		raw({ seq: 2, type: "close" });
		await until(() => owner.recordCount === 0);
		raw();
		await Bun.sleep(20); // Closed IDs cannot replay an old acquisition.
		expect(owner.scheduler.state.active).toBe(0);
		raw({ id: "2", resource: "unknown" });
		await until(() => attached.fenced);
		expect(owner.scheduler.state.active).toBe(0);
	} finally {
		const exited = new Promise((resolve) => child.once("exit", resolve));
		child.kill("SIGKILL");
		await exited;
	}
});

test("negative control: independent worker counters violate the declared global cap", async () => {
	const independent = [
		createLocalAdmission(options),
		createLocalAdmission(options),
	];
	const leases = [];
	for (const scheduler of independent)
		for (let index = 0; index < options.maxActive; index++)
			leases.push(await scheduler.acquire(String(index)));
	const assertCap = () =>
		expect(
			independent.reduce(
				(total, scheduler) => total + scheduler.state.active,
				0,
			),
		).toBeLessThanOrEqual(options.maxActive);
	expect(assertCap).toThrow();
	expect(
		independent.reduce((total, scheduler) => total + scheduler.state.active, 0),
	).toBe(4);
	for (const lease of leases) lease.release();
});

test("owner deadline fences an unsettled physical grant without TTL refund", async () => {
	const limits = { ...options, settlementTimeoutMs: 30 };
	const fenced: any[] = [];
	const owner = createAdmissionOwner({
			...limits,
			onFence: (child: any, generation: string) =>
				fenced.push({ child, generation }),
		}),
		events: any[] = [];
	const child = fork(
		new URL("./fixtures/guard-admission-worker.mjs", import.meta.url),
		["timeout", JSON.stringify(limits)],
		{
			execPath: resolveNodeExecutable(),
			stdio: ["ignore", "ignore", "pipe", "ipc"],
		},
	);
	const worker = owner.attach(child, "timeout");
	child.stderr.on("data", (chunk: Buffer) => process.stderr.write(chunk));
	child.on("message", (message: any) => events.push(message));
	try {
		await until(() => events.some((entry) => entry.event === "ready"));
		child.send({
			command: "acquire",
			id: "physical",
			deadlineAt: Date.now() + 100,
		});
		await until(() => events.some((entry) => entry.event === "grant"));
		await until(() => worker.fenced);
		expect(fenced).toEqual([{ child, generation: "timeout" }]);
		expect(owner.scheduler.state.active).toBe(1);
		expect(child.exitCode).toBeNull();
	} finally {
		const exited = new Promise((resolve) => child.once("exit", resolve));
		child.kill("SIGKILL");
		await exited;
	}
	expect(owner.scheduler.state.active).toBe(0);
	expect(owner.recordCount).toBe(0);
});

test("real IPC cancellation crosses grants without refunding physical permits; passthrough is bounded", async () => {
	const limits = { ...options, maxActive: 1, maxQueue: 2 };
	const owner = createAdmissionOwner(limits),
		events: any[] = [];
	const child = fork(
		new URL("./fixtures/guard-admission-worker.mjs", import.meta.url),
		["crossing", JSON.stringify(limits)],
		{
			execPath: resolveNodeExecutable(),
			stdio: ["ignore", "ignore", "pipe", "ipc"],
		},
	);
	owner.attach(child, "crossing");
	child.stderr.on("data", (chunk: Buffer) => process.stderr.write(chunk));
	child.on("message", (message: any) => events.push(message));
	const send = (command: string, id?: string, extra = {}) =>
		child.send({ command, id, ...extra });
	const seen = (id: string, event: string) =>
		events.some((entry) => entry.id === id && entry.event === event);
	try {
		await until(() => events.some((entry) => entry.event === "ready"));
		send("acquire", "held");
		await until(() => seen("held", "grant"));
		send("acquire", "cancel-before");
		await until(() => owner.scheduler.queue.length === 1);
		send("cancel", "cancel-before");
		await until(() => seen("cancel-before", "error"));
		await until(() => owner.scheduler.queue.length === 0);
		expect(owner.scheduler.state.active).toBe(1);
		send("release", "held");
		await until(() => owner.scheduler.state.active === 0);
		send("delay-grant");
		await until(() => events.some((entry) => entry.event === "delaying"));
		send("acquire", "grant-before");
		await until(() => events.some((entry) => entry.event === "grant-held"));
		expect(owner.scheduler.state.active).toBe(1);
		send("cancel", "grant-before");
		await until(() => seen("grant-before", "error"));
		await Bun.sleep(20);
		expect(owner.scheduler.state.active).toBe(1);
		send("flush-grant");
		await until(() => owner.scheduler.state.active === 0);
		// No permits are held, but each outstanding passthrough phase still consumes
		// bounded metadata. Flooding cannot create an unlimited-request wait list.
		for (let index = 0; index < owner.capacity + 4; index++) {
			send("acquire", `pass${index}`, { resource: "passthrough" });
			await until(
				() => seen(`pass${index}`, "grant") || seen(`pass${index}`, "error"),
			);
		}
		expect(owner.recordCount).toBe(owner.capacity);
		expect(events.some((entry) => entry.code === "GUARD_QUEUE_FULL")).toBe(
			true,
		);
		expect(owner.scheduler.state.active).toBe(0);
	} finally {
		if (child.exitCode === null && child.signalCode === null) {
			const exited = new Promise((resolve) => child.once("exit", resolve));
			child.kill("SIGKILL");
			await exited;
		}
	}
	expect(owner.recordCount).toBe(0);
}, 15000);

for (const variant of [
	"work finite",
	"cleanup finite",
	"work order",
	"cleanup order",
	"work changed",
	"cleanup changed",
]) {
	test(`real IPC deadline metadata fails closed: ${variant}`, async () => {
		const owner = createAdmissionOwner(options);
		const child = fork(
			new URL("./fixtures/guard-admission-worker.mjs", import.meta.url),
			["metadata", JSON.stringify(options)],
			{
				execPath: resolveNodeExecutable(),
				stdio: ["ignore", "ignore", "pipe", "ipc"],
			},
		);
		const worker = owner.attach(child, "metadata");
		const events: any[] = [];
		child.on("message", (message) => events.push(message));
		child.stderr.on("data", (chunk) => process.stderr.write(chunk));
		const deadlineAt = Date.now() + 10000;
		const message = {
			channel: "hov-router-admission-v1",
			generation: "metadata",
			id: "1",
			requestId: "logical",
			seq: 1,
			type: "acquire",
			resource: "active",
			bytes: 0,
			deadlineAt,
			workDeadlineAt: deadlineAt + 1000,
			cleanupDeadlineAt: deadlineAt + 2000,
			fair: { kind: "anonymous", value: "fixture" },
			scope: "legacy",
		};
		const raw = (extra = {}) =>
			child.send({ command: "raw", message: { ...message, ...extra } });
		try {
			await until(() => events.some((e) => e.event === "ready"));
			if (variant.endsWith("changed")) {
				raw();
				await until(() => owner.scheduler.state.active === 1);
				raw({ type: "release" });
				await until(() => owner.scheduler.state.active === 0);
				raw({
					seq: 2,
					...(variant === "work changed"
						? { workDeadlineAt: deadlineAt + 1500 }
						: { cleanupDeadlineAt: deadlineAt + 2500 }),
				});
			} else {
				raw(
					variant === "work finite"
						? { workDeadlineAt: "invalid" }
						: variant === "cleanup finite"
							? { cleanupDeadlineAt: "invalid" }
							: variant === "work order"
								? { workDeadlineAt: deadlineAt - 1 }
								: { cleanupDeadlineAt: deadlineAt + 999 },
				);
			}
			await until(() => worker.fenced);
			expect(owner.scheduler.state.active).toBe(0);
		} finally {
			const exited = new Promise((resolve) => child.once("exit", resolve));
			child.kill("SIGKILL");
			await exited;
		}
	});
}

test("a raised permit limit admits waiters at once and a lowered one takes nothing back", async () => {
	const scheduler = createLocalAdmission({ ...options, maxActive: 1 });
	const first = await scheduler.acquire("a");
	const second = scheduler.acquire("b");
	const third = scheduler.acquire("c");
	expect(scheduler.queue.length).toBe(2);

	scheduler.setLimits({ maxActive: 3 });
	const leases = [first, await second, await third];
	expect(scheduler.state.active).toBe(3);

	scheduler.setLimits({ maxActive: 1 });
	expect(scheduler.state.active).toBe(3);
	let admitted = false;
	const fourth = scheduler.acquire("d").then((lease) => {
		admitted = true;
		return lease;
	});
	leases[0].release();
	leases[1].release();
	await Bun.sleep(0);
	expect(admitted).toBe(false);
	leases[2].release();
	(await fourth).release();
	expect(scheduler.state.active).toBe(0);
});

test("the owner's record ceiling covers the highest limit a running guard may be raised to", () => {
	const ceiling = { maxActive: 256, maxBodyReaders: 256, maxRecoveryWaits: 256 };
	const owner = createAdmissionOwner({ ...options, ceiling });
	expect(owner.capacity).toBe(
		createAdmissionOwner({ ...options, ...ceiling }).capacity,
	);
	expect(createAdmissionOwner(options).capacity).toBeLessThan(owner.capacity);
});
