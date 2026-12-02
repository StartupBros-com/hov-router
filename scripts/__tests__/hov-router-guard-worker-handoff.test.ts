import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolveNodeExecutable } from "./node-runtime";

test("parent loss reaps transport workers and removes their private sockets", async () => {
	const parent = spawn(
		resolveNodeExecutable(),
		[
			fileURLToPath(
				new URL("./fixtures/guard-worker-handoff/parent.mjs", import.meta.url),
			),
			"parent-loss",
		],
		{
			stdio: ["ignore", "ignore", "pipe", "ipc"],
		},
	);
	const workers: Array<{ pid: number; privatePath: string }> = [];
	let stderr = "";
	parent.stderr.on("data", (chunk) => {
		stderr += chunk;
	});
	parent.on("message", (message: any) => {
		if (message.privatePath) workers.push(message);
	});
	const until = async (check: () => boolean) => {
		const end = Date.now() + 3000;
		while (!check()) {
			if (Date.now() > end) throw new Error(`cleanup timeout: ${stderr}`);
			await Bun.sleep(10);
		}
	};
	try {
		await until(() => workers.length === 2);
		expect(workers.every((worker) => existsSync(worker.privatePath))).toBe(
			true,
		);
		const exited = new Promise((resolve) => parent.once("exit", resolve));
		parent.kill("SIGKILL");
		await exited;
		await until(() =>
			workers.every((worker) => !existsSync(worker.privatePath)),
		);
		await until(() =>
			workers.every((worker) => {
				try {
					process.kill(worker.pid, 0);
					return false;
				} catch {
					return true;
				}
			}),
		);
		expect(stderr).toBe("");
	} finally {
		if (parent.exitCode === null && parent.signalCode === null)
			parent.kill("SIGKILL");
		for (const worker of workers) {
			try {
				process.kill(worker.pid, "SIGKILL");
			} catch {}
		}
	}
}, 10000);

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
