import { createManagedGuard } from "../../hov-router-guard-owner.mjs";
const guard = createManagedGuard({
	listenPort: 0,
	shutdownGraceMs: 200,
	logger() {},
});
const address = await guard.listen();
process.send({ address, workers: guard.state.workers });
process.on("SIGTERM", () =>
	guard.shutdown("SIGTERM").then((result) => process.exit(result.exitStatus)),
);
process.on("disconnect", () =>
	guard.shutdown("disconnect").then(() => process.exit(0)),
);
