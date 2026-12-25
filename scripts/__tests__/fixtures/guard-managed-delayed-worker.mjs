// Fault transport only: all parsing, scheduling and fetches use the real runtime.
// Delay real IPC delivery rather than supplying replies or fake runtime state.
const emit = process.emit.bind(process);
const send = process.send.bind(process);
process.emit = (event, ...args) => {
	const message = args[0];
	if (
		event === "message" &&
		message?.channel === "hov-router-serving-v1" &&
		message.type === "reply" &&
		message.value?.token &&
		Number(process.env.TEST_GRANT_DELAY_MS)
	) {
		setTimeout(
			() => emit(event, ...args),
			Number(process.env.TEST_GRANT_DELAY_MS),
		);
		return true;
	}
	return emit(event, ...args);
};
process.send = (...args) => {
	if (
		args[0]?.channel === "hov-router-serving-v1" &&
		args[0].type === "consumed" &&
		Number(process.env.TEST_CONSUMPTION_DELAY_MS)
	) {
		setTimeout(() => {
			if (process.connected) send(...args);
		}, Number(process.env.TEST_CONSUMPTION_DELAY_MS));
		return true;
	}
	return send(...args);
};
await import("../../hov-router-guard-worker.mjs");
