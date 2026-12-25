import { createAdmissionClient } from "../../hov-router-guard-admission.mjs";
const options = JSON.parse(process.argv[3]);
const client = createAdmissionClient({
	generation: process.argv[2],
	...options,
});
const leases = new Map(),
	controllers = new Map();
let heldGrant = null,
	delayGrant = false;
// Intercept only the bounded grant message to force both cancellation orders
// over the real IPC channel. The scheduler and owner remain unmodified.
const emit = process.emit.bind(process);
process.emit = (event, ...args) => {
	if (
		event === "message" &&
		args[0]?.channel &&
		args[0].type === "grant" &&
		delayGrant
	) {
		heldGrant = args;
		process.send({ event: "grant-held", id: args[0].id });
		return true;
	}
	return emit(event, ...args);
};
process.on("message", async (message) => {
	if (message?.command === "acquire") {
		const controller = new AbortController();
		controllers.set(message.id, controller);
		const metadata = {
			deadlineAt: message.deadlineAt ?? Date.now() + 5000,
			fair: { kind: "session", value: message.key ?? message.id },
		};
		try {
			const lease =
				message.resource === "body"
					? await client.acquireBodyReader(
							message.id,
							controller.signal,
							message.bytes,
							metadata,
						)
					: message.resource === "recovery"
						? await client.tryAcquireRecoveryWait(
								"pool",
								message.id,
								controller.signal,
								metadata,
							)
						: message.resource === "passthrough"
							? await client.acquirePassthrough(
									message.id,
									controller.signal,
									metadata,
								)
							: await client.acquire(message.id, controller.signal, metadata);
			if (lease)
				leases.set(`${message.id}/${message.resource ?? "active"}`, lease);
			process.send({
				event: lease ? "grant" : "full",
				id: message.id,
				resource: message.resource ?? "active",
			});
		} catch (error) {
			if (process.connected)
				process.send({ event: "error", id: message.id, code: error.code });
		}
	} else if (message?.command === "delay-grant") {
		delayGrant = true;
		process.send({ event: "delaying" });
	} else if (message?.command === "flush-grant") {
		delayGrant = false;
		if (heldGrant) {
			const args = heldGrant;
			heldGrant = null;
			emit("message", ...args);
		}
	} else if (message?.command === "raw") {
		process.send(message.message);
	} else if (message?.command === "release") {
		const key = message.resource
			? `${message.id}/${message.resource}`
			: [...leases.keys()].find((key) => key.startsWith(`${message.id}/`));
		leases.get(key)?.release();
		leases.get(key)?.release();
		leases.delete(key);
		process.send({ event: "released", id: message.id });
	} else if (message?.command === "cancel")
		controllers.get(message.id)?.abort();
	else if (message?.command === "close") client.close(message.id);
	else if (message?.command === "disconnect") process.disconnect();
});
// Deliberately stay alive after disconnect so the test can distinguish IPC loss
// from positive child exit. No sockets, bodies or credentials in this fixture.
setInterval(() => {}, 1000);
process.send({ event: "ready" });
