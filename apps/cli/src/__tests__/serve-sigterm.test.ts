import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const MAIN_PATH = join(import.meta.dir, "..", "main.ts");

// server-quiesce.test.ts starts server.ts itself; only the real command also runs startCli()'s signal handlers, which
// exit at once unless the server has claimed shutdown (serverOwnsShutdown).
test("SIGTERM lets a request in progress finish before hov-router --serve exits", async () => {
	const dir = mkdtempSync(join(tmpdir(), "hov-serve-sigterm-"));
	const reservation = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch: () => new Response(),
	});
	const port = Number(reservation.port);
	reservation.stop(true);
	const child = Bun.spawn(
		[process.execPath, "run", MAIN_PATH, "--serve", "--port", String(port)],
		{
			env: {
				PATH: process.env.PATH ?? "",
				HOME: dir,
				XDG_CONFIG_HOME: dir,
				HOV_ROUTER_DB_PATH: join(dir, "test.db"),
				HOV_ROUTER_LOG_DIR: join(dir, "logs"),
				HOV_ROUTER_SHUTDOWN_DRAIN_MS: "20000",
			},
			stdout: "ignore",
			stderr: "ignore",
		},
	);
	let socket: ReturnType<typeof connect> | undefined;
	try {
		let up = false;
		for (let i = 0; i < 250 && !up; i++) {
			up = await fetch(`http://127.0.0.1:${port}/health`).then(
				() => true,
				() => false,
			);
			if (!up) await Bun.sleep(100);
		}
		expect(up).toBe(true);

		// Send the headers and the first byte of the body, so the server holds a request it cannot answer yet.
		const body = '{"enabled":false}';
		let response = "";
		const client = connect(port, "127.0.0.1");
		socket = client;
		const closed = new Promise<void>((resolve) =>
			client.once("close", () => resolve()),
		);
		client.on("data", (chunk) => {
			response += chunk.toString();
		});
		client.on("error", () => {});
		await new Promise<void>((resolve) => client.once("connect", resolve));
		client.write(
			`POST /api/config/combos-enabled HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body[0]}`,
		);
		await Bun.sleep(200);
		expect(response).toBe("");

		child.kill("SIGTERM");
		// A command that exits on the signal is gone well within this time.
		await Promise.race([child.exited, Bun.sleep(2000)]);
		expect(child.exitCode).toBeNull();

		client.write(body.slice(1));
		await closed;
		expect(response).toMatch(/^HTTP\/1\.1 200/);
		expect(await child.exited).toBe(0);
	} finally {
		socket?.destroy();
		child.kill("SIGKILL");
		await child.exited;
		rmSync(dir, { recursive: true, force: true });
	}
}, 60_000);
