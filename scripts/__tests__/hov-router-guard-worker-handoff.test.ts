import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { resolveNodeExecutable } from "./node-runtime";

// Each scenario owns a real Node parent, its children, and its local sockets.
const scenarios = [
	"bytes-origin-keepalive-pipeline",
	"absolute-first-and-second-headers",
	"transfer-failure-no-replay",
	"availability-negative-controls",
	"long-stream-overlap",
];
for (const scenario of scenarios) {
	test(`supported worker handoff: ${scenario}`, async () => {
		const child = spawn(
			resolveNodeExecutable(),
			[
				fileURLToPath(
					new URL(
						"./fixtures/guard-worker-handoff/parent.mjs",
						import.meta.url,
					),
				),
				scenario,
			],
			{ env: process.env, stdio: ["ignore", "pipe", "pipe"] },
		);
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk) => {
			stdout += chunk;
		});
		child.stderr.on("data", (chunk) => {
			stderr += chunk;
		});
		const watchdog = setTimeout(() => child.kill("SIGKILL"), 85_000);
		try {
			const code = await new Promise((resolve, reject) => {
				child.once("error", reject);
				child.once("exit", resolve);
			});
			expect({ code, stderr, stdout }).toMatchObject({ code: 0, stderr: "" });
			const result = JSON.parse(stdout);
			expect(result.scenario).toBe(scenario);
			expect(result.cleanedWorkers).toBe(2);
			process.stdout.write(`${stdout}`);
		} finally {
			clearTimeout(watchdog);
			if (child.exitCode === null) child.kill("SIGKILL");
		}
	}, 90_000);
}
