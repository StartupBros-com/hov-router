import { startAdapter } from "./adapter";
import {
	ADAPTER_HELP,
	AdapterUsageError,
	buildConfig,
	parseFlags,
} from "./config";
import { PreconditionError } from "./errors";

/**
 * `hov-router agy-adapter ...`. Runs until SIGTERM or SIGINT. Exit codes: 2 usage error, 78 a precondition
 * (hooks file, agy binary) is not met.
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
	try {
		const cfg = buildConfig(args);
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
	const shutdown = async () => {
		await running.stop();
		exit(0);
	};
	process.on("SIGTERM", shutdown);
	process.on("SIGINT", shutdown);
	await new Promise<never>(() => {});
}
