import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runMigrations } from "../../../packages/database/src/migrations";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function canConnect(port: number): Promise<boolean> {
	return new Promise((resolve) => {
		const socket = connect(port, "127.0.0.1");
		socket.once("connect", () => {
			socket.destroy();
			resolve(true);
		});
		socket.once("error", () => resolve(false));
	});
}

test("real SIGUSR2 releases the listener and ends dashboard feeds, while a model stream and a pre-header upload finish, then SIGTERM drains", async () => {
	const dir = mkdtempSync(join(tmpdir(), "hov-quiesce-"));
	// One account, served by a model that says "one", waits, then says "two".
	let finishModel = () => {};
	const finished = new Promise<void>((resolve) => {
		finishModel = resolve;
	});
	const chunk = (delta: object, finish_reason: string | null = null) =>
		new TextEncoder().encode(
			`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", model: "local", choices: [{ index: 0, delta, finish_reason }] })}\n\n`,
		);
	const model = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		idleTimeout: 60,
		fetch: () =>
			new Response(
				new ReadableStream({
					async start(controller) {
						controller.enqueue(chunk({ role: "assistant", content: "one" }));
						await finished;
						controller.enqueue(chunk({ content: "two" }));
						controller.enqueue(chunk({}, "stop"));
						controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
						controller.close();
					},
				}),
				{ headers: { "content-type": "text/event-stream" } },
			),
	});
	const db = new Database(join(dir, "test.db"));
	runMigrations(db, join(dir, "test.db"));
	db.run(
		"INSERT INTO accounts (id, name, provider, api_key, refresh_token, custom_endpoint, model_mappings, created_at) VALUES ('mock', 'mock', 'openai-compatible', 'sk-mock', 'sk-mock', ?, ?, ?)",
		[
			`http://127.0.0.1:${model.port}/v1`,
			JSON.stringify({ sonnet: "local", opus: "local", haiku: "local" }),
			Date.now(),
		],
	);
	db.close();
	const reservation = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch: () => new Response(),
	});
	const port = reservation.port;
	if (port === undefined) throw new Error("TCP reservation has no port");
	reservation.stop(true);
	const child = Bun.spawn(
		[
			process.execPath,
			"run",
			"apps/server/src/server.ts",
			"--port",
			String(port),
		],
		{
			env: {
				...process.env,
				HOME: dir,
				XDG_CONFIG_HOME: dir,
				HOV_ROUTER_DB_PATH: join(dir, "test.db"),
				HOV_ROUTER_SHUTDOWN_DRAIN_MS: "1000",
				CF_PRICING_OFFLINE: "1",
			},
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	// Consume both pipes continuously so logging cannot stall the child.
	const out = new Response(child.stdout).text();
	const err = new Response(child.stderr).text();
	let upload: Socket | undefined;
	let replacement: ReturnType<typeof Bun.serve> | undefined;
	try {
		let health: Record<string, unknown> | undefined;
		const deadline = Date.now() + 25000;
		while (Date.now() < deadline) {
			try {
				health = (await (
					await fetch(`http://127.0.0.1:${port}/health`)
				).json()) as Record<string, unknown>;
				break;
			} catch {
				await sleep(100);
			}
		}
		expect(health).toBeDefined();
		expect(health?.accounts).toBe(1);
		expect(health?.handoff).toEqual({ protocol: "quiesce-v1", pid: child.pid });
		/** Reads a stream to its end in the background, keeping its text. */
		const follow = async (path: string, init?: RequestInit) => {
			const response = await fetch(`http://127.0.0.1:${port}${path}`, init);
			expect(response.status).toBe(200);
			const reader = response.body?.getReader();
			if (!reader) throw new Error(`${path} has no body`);
			const state = { text: "", ended: false, cut: false };
			const decoder = new TextDecoder();
			const first = await reader.read();
			expect(first.done).toBe(false);
			state.text += decoder.decode(first.value, { stream: true });
			const done = (async () => {
				try {
					for (;;) {
						const next = await reader.read();
						if (next.done) break;
						state.text += decoder.decode(next.value, { stream: true });
					}
				} catch {
					state.cut = true;
				}
				state.ended = true;
			})();
			return Object.assign(state, { done });
		};
		const feeds = await Promise.all(
			["/api/requests/stream", "/api/alerts/stream", "/api/logs/stream"].map(
				(path) => follow(path),
			),
		);
		const answer = await follow("/v1/messages", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"anthropic-version": "2023-06-01",
				"x-hov-router-account-id": "mock",
			},
			body: JSON.stringify({
				model: "claude-sonnet-4-5",
				max_tokens: 64,
				stream: true,
				messages: [{ role: "user", content: "hi" }],
			}),
		});
		upload = connect(port, "127.0.0.1");
		await new Promise<void>((resolve, reject) => {
			upload?.once("connect", resolve);
			upload?.once("error", reject);
		});
		let response = "";
		upload.on("data", (chunk) => {
			response += chunk.toString();
		});
		const body = '{"enabled":false}';
		upload.write(
			`POST /api/config/combos-enabled HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n{`,
		);
		await sleep(100);
		expect(response).toBe("");
		child.kill("SIGUSR2");
		const signalAt = Date.now();
		while (await canConnect(port)) {
			if (Date.now() - signalAt > 2000)
				throw new Error("listener did not release within 2 seconds");
			await sleep(20);
		}
		await Promise.all(feeds.map((feed) => feed.done));
		expect(answer.ended).toBe(false);
		expect(child.exitCode).toBeNull();
		child.kill("SIGUSR2");
		replacement = Bun.serve({
			port,
			hostname: "127.0.0.1",
			fetch: () => new Response("replacement"),
		});
		upload.write(body.slice(1));
		const responseDeadline = Date.now() + 2000;
		while (!response.includes("HTTP/1.1") && Date.now() < responseDeadline)
			await sleep(10);
		expect(response).toMatch(/^HTTP\/1\.1 200/);
		await sleep(100);
		expect(answer.ended).toBe(false);
		finishModel();
		await answer.done;
		expect(answer.cut).toBe(false);
		expect(answer.text).toContain("two");
		expect(answer.text).toContain("message_stop");
		child.kill("SIGTERM");
		await sleep(50);
		child.kill("SIGUSR2");
		expect(
			await Promise.race([child.exited, sleep(6000).then(() => "timeout")]),
		).toBe(0);
	} finally {
		finishModel();
		model.stop(true);
		upload?.destroy();
		replacement?.stop(true);
		if (child.exitCode === null) child.kill("SIGKILL");
		await child.exited;
		console.error(await err);
		const output = await out;
		if (child.exitCode !== 0) console.error(output);
		rmSync(dir, { recursive: true, force: true });
	}
}, 35000);

test("idle quiesced backend stays alive until SIGTERM", async () => {
	const dir = mkdtempSync(join(tmpdir(), "hov-idle-quiesce-"));
	const reservation = Bun.serve({ port: 0, fetch: () => new Response() });
	const port = reservation.port;
	reservation.stop(true);
	if (port === undefined) throw new Error("TCP reservation has no port");
	const child = Bun.spawn(
		[
			process.execPath,
			"run",
			"apps/server/src/server.ts",
			"--port",
			String(port),
		],
		{
			env: {
				...process.env,
				HOME: dir,
				XDG_CONFIG_HOME: dir,
				HOV_ROUTER_DB_PATH: join(dir, "test.db"),
				HOV_ROUTER_SHUTDOWN_DRAIN_MS: "1000",
			},
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	const out = new Response(child.stdout).text();
	const err = new Response(child.stderr).text();
	try {
		const deadline = Date.now() + 25000;
		let ready = false;
		while (Date.now() < deadline) {
			try {
				const health = await (
					await fetch(`http://127.0.0.1:${port}/health`)
				).json();
				expect(health.accounts).toBe(0);
				ready = true;
				break;
			} catch {
				await sleep(100);
			}
		}
		expect(ready).toBe(true);
		child.kill("SIGUSR2");
		const signalAt = Date.now();
		while (await canConnect(port)) {
			if (Date.now() - signalAt > 2000)
				throw new Error("idle listener did not release");
			await sleep(20);
		}
		await sleep(300);
		expect(child.exitCode).toBeNull();
		child.kill("SIGUSR2");
		await sleep(100);
		expect(child.exitCode).toBeNull();
		child.kill("SIGTERM");
		expect(
			await Promise.race([child.exited, sleep(6000).then(() => "timeout")]),
		).toBe(0);
		const output = await out;
		expect(output.split('"event":"backend_quiesced"').length - 1).toBe(1);
	} finally {
		if (child.exitCode === null) child.kill("SIGKILL");
		await child.exited;
		console.error(await err);
		if (child.exitCode !== 0) console.error(await out);
		rmSync(dir, { recursive: true, force: true });
	}
}, 35000);

test("SIGTERM does not wait out the drain for open dashboard feeds", async () => {
	const dir = mkdtempSync(join(tmpdir(), "hov-dashboard-stop-"));
	const reservation = Bun.serve({ port: 0, fetch: () => new Response() });
	const port = reservation.port;
	reservation.stop(true);
	if (port === undefined) throw new Error("TCP reservation has no port");
	const child = Bun.spawn(
		[
			process.execPath,
			"run",
			"apps/server/src/server.ts",
			"--port",
			String(port),
		],
		{
			env: {
				...process.env,
				HOME: dir,
				XDG_CONFIG_HOME: dir,
				HOV_ROUTER_DB_PATH: join(dir, "test.db"),
				HOV_ROUTER_SHUTDOWN_DRAIN_MS: "20000",
			},
			stdout: "ignore",
			stderr: "ignore",
		},
	);
	try {
		const base = `http://127.0.0.1:${port}`;
		const deadline = Date.now() + 25000;
		while (!(await canConnect(port)) && Date.now() < deadline) await sleep(100);
		const feeds = await Promise.all(
			["/api/requests/stream", "/api/alerts/stream", "/api/logs/stream"].map(
				async (path) => {
					const response = await fetch(base + path);
					expect(response.status).toBe(200);
					const reader = response.body?.getReader();
					expect((await reader?.read())?.done).toBe(false);
					return reader;
				},
			),
		);
		child.kill("SIGTERM");
		expect(
			await Promise.race([child.exited, sleep(8000).then(() => "timeout")]),
		).toBe(0);
		for (const reader of feeds) await reader?.cancel().catch(() => {});
	} finally {
		if (child.exitCode === null) child.kill("SIGKILL");
		await child.exited;
		rmSync(dir, { recursive: true, force: true });
	}
}, 45000);
