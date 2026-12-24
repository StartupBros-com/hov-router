import { type RunningAdapter, startAdapter } from "./adapter";
import {
	ADAPTER_HELP,
	AdapterUsageError,
	buildConfig,
	parseFlags,
} from "./config";
import { PreconditionError } from "./errors";

/**
 * The stop-signal handler. The first signal refuses new turns and lets running ones finish for up to drainMs, then
 * stops; a second signal skips the drain.
 */
export function stopOnSignal(
	running: Pick<RunningAdapter, "drain" | "stop">,
	drainMs: number,
	exit: (code: number) => never,
	log: (line: string) => void = console.log,
): () => Promise<void> {
	let stopping = false;
	return async () => {
		if (stopping) {
			log("agy-adapter: second stop signal; skipping the drain");
			await running.stop();
			return exit(0);
		}
		stopping = true;
		log(
			`agy-adapter: stopping; running turns get up to ${drainMs} ms to finish (a second signal skips the drain)`,
		);
		const left = await running.drain(drainMs);
		if (left > 0)
			log(`agy-adapter: ${left} turn(s) still running; stopping them`);
		await running.stop();
		return exit(0);
	};
}

/**
 * `hov-router agy-adapter ...`. Runs until SIGTERM or SIGINT, draining running turns first (see stopOnSignal). Exit
 * codes: 2 usage error, 78 a precondition (hooks file, agy binary) is not met.
 */
export async function runAgyAdapterCli(
	args: string[],
	exit: (code: number) => never = (c) => process.exit(c),
): Promise<void> {
	let flags: ReturnType<typeof parseFlags>;
	try {
		flags = parseFlags(args);
	} catch (e) {
		console.error(`agy-adapter: ${(e as Error).message}\n\n${ADAPTER_HELP}`);
		return exit(2);
	}
	if (flags.bools.has("help")) {
		console.log(ADAPTER_HELP);
		return exit(0);
	}
	let running: ReturnType<typeof startAdapter>;
	let drainMs: number;
	try {
		const cfg = buildConfig(args);
		drainMs = cfg.drainMs;
		running = startAdapter(cfg);
		console.log(
			`agy-adapter listening on ${cfg.host}:${running.port} (state ${cfg.stateDir}, mode ${cfg.mode ?? "agy default"}, sandbox ${cfg.sandbox ? "on" : "off"}, trust-hooks ${cfg.trustHooks ? "on" : "off"}, up to ${cfg.maxProcesses} agy process(es))`,
		);
	} catch (e) {
		if (e instanceof AdapterUsageError) {
			console.error(`agy-adapter: ${e.message}`);
			return exit(2);
		}
		if (e instanceof PreconditionError) {
			console.error(`agy-adapter: refusing to start: ${e.message}`);
			return exit(78);
		}
		throw e;
	}
	const shutdown = stopOnSignal(running, drainMs, exit);
	process.on("SIGTERM", shutdown);
	process.on("SIGINT", shutdown);
	await new Promise<never>(() => {});
}
