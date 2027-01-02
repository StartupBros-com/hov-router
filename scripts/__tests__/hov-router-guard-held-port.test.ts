import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { type AddressInfo, connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { resolveNodeExecutable } from "./node-runtime";

// systemd keeps a copy of the guard's public listener while the unit restarts
// and hands it to the next runner as fd 3, so connections wait instead of being
// refused (#1101). Here a bash process that owns fd 3 and never accepts stands
// in for systemd, another bash for the runner, and the guard owner is real.
const NAME = "hov-router-public";
const PRIVATE = "hov-router-tailscale";
const nodeBin = resolveNodeExecutable();
const dir = mkdtempSync(join(tmpdir(), "hov-held-port-"));
const file = (name: string, text: string) => {
	const path = join(dir, name);
	writeFileSync(path, text);
	chmodSync(path, 0o755);
	return path;
};
const guardScript = file(
	"guard.mjs",
	`import { createServer } from "node:http";
import { createManagedGuard } from ${JSON.stringify(join(import.meta.dir, "..", "hov-router-guard-owner.mjs"))};
const upstream = createServer((_req, res) => res.end("ok"));
await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
const guard = createManagedGuard({
	upstreamBase: "http://127.0.0.1:" + upstream.address().port,
	listenPort: Number(process.env.TEST_PORT),
	shutdownGraceMs: 2000,
	logger() {},
});
if (process.env.TEST_STOP_EARLY) {
	setTimeout(() => guard.shutdown("test").then(() => console.log("DOWN")), 500);
	setTimeout(() => process.exit(0), 20_000);
	guard.listen().catch(() => {});
} else {
	process.on("SIGTERM", () => guard.shutdown("test").then(() => process.exit(0)));
	console.log("READY " + (await guard.listen()).port);
}
`,
);
const runner = file(
	"runner.sh",
	`export LISTEN_PID="\${TEST_LISTEN_PID:-$$}" LISTEN_FDS="\${TEST_FDS:-1}" LISTEN_FDNAMES="$TEST_FD_NAME"
"$TEST_NODE" ${guardScript} & guard=$!
trap 'kill -TERM "$guard"' TERM
wait "$guard"; wait "$guard"
`,
);
const systemd = file(
	"systemd.sh",
	`while read -r command; do
  case "$command" in
    start) bash ${runner} </dev/null & runner=$! ;;
    stop) kill -TERM "$runner"; wait "$runner"; echo "STOPPED" ;;
  esac
done
`,
);
const launcher = file(
	"launcher.mjs",
	`import { spawn } from "node:child_process";
import { fstatSync, lstatSync, renameSync, symlinkSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
const held = createServer();
const socket = process.env.HOV_ROUTER_TAILSCALE_SOCKET;
const fds = [];
if (socket) {
	const listenAt = async (server) => {
		await new Promise((resolve) => server.listen(socket + ".bound", resolve));
		renameSync(socket + ".bound", socket);
	};
	const heldSocket = createServer();
	await listenAt(heldSocket);
	const { fd } = heldSocket._handle;
	// What the guard that opened it left behind.
	symlinkSync(fstatSync(fd).ino + "-" + lstatSync(socket).ino, join(dirname(socket), ".held"));
	fds.push(fd);
	if (process.env.TEST_DEAD_SOCKET) {
		const dead = createServer();
		await listenAt(dead);
		await new Promise((resolve) => dead.close(resolve));
	}
	setTimeout(() => heldSocket.close(), 1000);
}
held.listen({ port: 0, host: "127.0.0.1", backlog: 4096 }, () => {
	const { port } = held.address();
	const env = { ...process.env, TEST_PORT: process.env.TEST_PORT ?? String(port) };
	const child = spawn("bash", [${JSON.stringify(systemd)}], { env, stdio: ["inherit", "inherit", "inherit", held._handle.fd, ...fds] });
	held.close();
	console.log("HELD " + port);
	child.on("exit", () => process.exit(0));
});
`,
);
const notifyLog = join(dir, "notify.log");
mkdirSync(join(dir, "bin"));
file(
	"bin/systemd-notify",
	`#!/usr/bin/env bash
printf '%s %s\\n' "$*" "$(readlink /proc/$$/fd/3 2>/dev/null)" >>${notifyLog}
exit "\${TEST_NOTIFY_STATUS:-0}"
`,
);
const notified = () =>
	existsSync(notifyLog)
		? readFileSync(notifyLog, "utf8").trim().split("\n")
		: [];

const children: ChildProcess[] = [];
function run(script: string, env: Record<string, string> = {}) {
	const child = spawn(nodeBin, [script], {
		stdio: ["pipe", "pipe", "inherit"],
		detached: true,
		env: {
			PATH: `${join(dir, "bin")}:${process.env.PATH}`,
			HOME: dir,
			TEST_NODE: nodeBin,
			TEST_FD_NAME: NAME,
			...env,
		},
	});
	children.push(child);
	const lines: string[] = [];
	createInterface({ input: child.stdout }).on("line", (line) =>
		lines.push(line),
	);
	return {
		tell: (command: string) => child.stdin.write(`${command}\n`),
		async line(prefix: string, nth = 1) {
			for (const end = Date.now() + 10_000; Date.now() < end; ) {
				const found = lines.filter((line) => line.startsWith(prefix));
				if (found.length >= nth)
					return Number(found[nth - 1].split(" ")[1] ?? 0);
				await Bun.sleep(20);
			}
			throw new Error(`no "${prefix}" #${nth} in: ${lines.join(" / ")}`);
		},
	};
}
// One connection, one request; resolves to the status line, or what went wrong.
const ask = (target: number | string) =>
	new Promise<string>((resolve) => {
		let answer = "";
		const where =
			typeof target === "number"
				? { port: target, host: "127.0.0.1" }
				: { path: target };
		const socket = connect(where, () =>
			socket.write(
				"GET /_guard/health HTTP/1.1\r\nhost: guard\r\nconnection: close\r\n\r\n",
			),
		);
		socket.setTimeout(8_000, () => socket.destroy(new Error("timeout")));
		socket.on("data", (chunk) => {
			answer += chunk;
		});
		socket.on("error", (error: NodeJS.ErrnoException) =>
			resolve(error.code ?? error.message),
		);
		socket.on("close", () => resolve(answer.split("\r\n")[0] || "no answer"));
	});
const OK = "HTTP/1.1 200 OK";
// What a guard with a Tailscale socket needs; the caller here has no Tailscale
// identity, so any HTTP status means the guard answered.
const tailscale = () => {
	const own = mkdtempSync(join(dir, "ts-"));
	return {
		HOV_ROUTER_TAILSCALE_SOCKET: join(own, "serve.sock"),
		HOV_ROUTER_TAILSCALE_ORIGIN: "https://router.example.ts.net",
		HOV_ROUTER_TAILSCALE_USERS: "someone@example.com",
		HOV_ROUTER_GUARD_CORRELATION_SECRET: randomBytes(32).toString("base64url"),
	};
};
const ANSWERED = expect.stringMatching(/^HTTP\/1\.1 \d{3} /);

afterEach(() => {
	for (const child of children.splice(0)) {
		try {
			process.kill(-(child.pid as number), "SIGKILL");
		} catch {}
	}
	rmSync(notifyLog, { force: true });
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("the public listener across a restart of the unit", () => {
	test("connections made while no guard runs wait for the next one", async () => {
		const host = run(launcher, { NOTIFY_SOCKET: "/held/by/the/stand-in" });
		const port = await host.line("HELD");
		host.tell("start");
		expect(await host.line("READY")).toBe(port);
		expect(await ask(port)).toBe(OK);
		host.tell("stop");
		await host.line("STOPPED");
		const waiting = Array.from({ length: 5 }, () => ask(port));
		expect(
			await Promise.race([...waiting, Bun.sleep(300).then(() => "waiting")]),
		).toBe("waiting");
		host.tell("start");
		expect(await host.line("READY", 2)).toBe(port);
		expect(await Promise.all(waiting)).toEqual(Array(5).fill(OK));
		// systemd still has its copy; sending another would only pile them up.
		expect(notified()).toEqual([]);
	}, 30_000);

	test("a long queue is served, not reset", async () => {
		const host = run(launcher);
		const port = await host.line("HELD");
		const waiting = Array.from({ length: 800 }, () => ask(port));
		await Bun.sleep(200);
		host.tell("start");
		await host.line("READY");
		const answers = await Promise.all(waiting);
		expect(answers.filter((answer) => answer !== OK)).toEqual([]);
	}, 30_000);

	test.each([
		["meant for another process", { TEST_LISTEN_PID: "1" }],
		["with another name", { TEST_FD_NAME: "something-else" }],
		["on another port than the guard's", {}],
	])("an inherited listener %s is left alone", async (_case, env) => {
		const host = run(launcher, { TEST_PORT: "0", ...env });
		const held = await host.line("HELD");
		host.tell("start");
		const port = await host.line("READY");
		expect(port).not.toBe(held);
		expect(await ask(port)).toBe(OK);
	}, 30_000);

	test("a guard that had to open the port itself replaces systemd's copy", async () => {
		const host = run(guardScript, {
			TEST_PORT: "0",
			NOTIFY_SOCKET: "/held/by/the/stand-in",
		});
		expect(await ask(await host.line("READY"))).toBe(OK);
		// The stale copy goes first: systemd holding it would keep the port taken.
		const [removed, stored, ...more] = notified();
		expect(removed).toStartWith(`FDSTOREREMOVE=1 FDNAME=${NAME} `);
		expect(stored).toStartWith(`--fd=3 --fdname=${NAME} socket:[`);
		expect(more).toEqual([]);
	}, 30_000);

	test("the guard waits for systemd to close the copy it was told to drop", async () => {
		const copy = createServer();
		await new Promise<void>((resolve) =>
			copy.listen(0, "127.0.0.1", () => resolve()),
		);
		const { port } = copy.address() as AddressInfo;
		const host = run(guardScript, {
			TEST_PORT: String(port),
			NOTIFY_SOCKET: "/held/by/the/stand-in",
		});
		while (notified().length === 0) await Bun.sleep(5);
		await Bun.sleep(300);
		copy.close();
		expect(await host.line("READY")).toBe(port);
		expect(await ask(port)).toBe(OK);
	}, 30_000);

	test("a guard told to stop while it waits for the port does not open it", async () => {
		const copy = createServer();
		await new Promise<void>((resolve) =>
			copy.listen(0, "127.0.0.1", () => resolve()),
		);
		const { port } = copy.address() as AddressInfo;
		const host = run(guardScript, {
			TEST_PORT: String(port),
			TEST_STOP_EARLY: "1",
			NOTIFY_SOCKET: "/held/by/the/stand-in",
		});
		await host.line("DOWN");
		copy.close();
		await Bun.sleep(300);
		expect(await ask(port)).toBe("ECONNREFUSED");
	}, 30_000);

	test("connections on the Tailscale socket wait for the next guard too", async () => {
		const env = tailscale();
		const socket = env.HOV_ROUTER_TAILSCALE_SOCKET;
		const host = run(launcher, {
			...env,
			NOTIFY_SOCKET: "/held/by/the/stand-in",
			TEST_FDS: "2",
			TEST_FD_NAME: `${NAME}:${PRIVATE}`,
		});
		const port = await host.line("HELD");
		host.tell("start");
		await host.line("READY");
		expect(await ask(socket)).toEqual(ANSWERED);
		await Bun.sleep(1000); // until the launcher has let go of its own copy
		host.tell("stop");
		await host.line("STOPPED");
		const waiting = [ask(socket), ask(socket), ask(port)];
		expect(
			await Promise.race([...waiting, Bun.sleep(300).then(() => "waiting")]),
		).toBe("waiting");
		host.tell("start");
		await host.line("READY", 2);
		expect(await Promise.all(waiting)).toEqual([ANSWERED, ANSWERED, OK]);
		expect(notified()).toEqual([]);
	}, 30_000);

	test("a held Tailscale listener that its path no longer leads to is replaced", async () => {
		const env = tailscale();
		const host = run(launcher, {
			...env,
			NOTIFY_SOCKET: "/held/by/the/stand-in",
			TEST_DEAD_SOCKET: "1",
			TEST_FDS: "2",
			TEST_FD_NAME: `${NAME}:${PRIVATE}`,
		});
		await host.line("HELD");
		host.tell("start");
		await host.line("READY");
		expect(await ask(env.HOV_ROUTER_TAILSCALE_SOCKET)).toEqual(ANSWERED);
		expect(notified().map((line) => line.split(" socket:")[0])).toEqual([
			expect.stringContaining(`FDSTOREREMOVE=1 FDNAME=${PRIVATE} `),
			`--fd=3 --fdname=${PRIVATE}`,
		]);
	}, 30_000);

	test("a guard whose Tailscale socket was turned off has systemd drop the old one", async () => {
		const host = run(launcher, {
			NOTIFY_SOCKET: "/held/by/the/stand-in",
			TEST_FDS: "2",
			TEST_FD_NAME: `${NAME}:${PRIVATE}`,
		});
		const port = await host.line("HELD");
		host.tell("start");
		await host.line("READY");
		expect(await ask(port)).toBe(OK);
		expect(notified()).toEqual([
			expect.stringContaining(`FDSTOREREMOVE=1 FDNAME=${PRIVATE} `),
		]);
	}, 30_000);

	test("a Tailscale socket handed to systemd stays reachable when its guard ends", async () => {
		const env = tailscale();
		const socket = env.HOV_ROUTER_TAILSCALE_SOCKET;
		const guard = {
			...env,
			TEST_PORT: "0",
			NOTIFY_SOCKET: "/held/by/the/stand-in",
		};
		const first = run(guardScript, guard);
		await first.line("READY");
		expect(await ask(socket)).toEqual(ANSWERED);
		expect(statSync(socket).mode & 0o777).toBe(0o600);
		expect(notified().map((line) => line.split(" socket:")[0])).toEqual([
			expect.stringContaining(`FDSTOREREMOVE=1 FDNAME=${PRIVATE} `),
			`--fd=3 --fdname=${PRIVATE}`,
			expect.stringContaining(`FDSTOREREMOVE=1 FDNAME=${NAME} `),
			`--fd=3 --fdname=${NAME}`,
		]);
		// The path outlives a guard that stops, and one that is killed; with no
		// copy behind it, the next guard replaces it.
		for (const signal of ["SIGTERM", "SIGKILL"] as const) {
			const child = children.at(-1) as ChildProcess;
			const gone = new Promise((resolve) => child.once("exit", resolve));
			child.kill(signal);
			await gone;
			expect(existsSync(socket)).toBe(true);
			expect(await ask(socket)).toBe("ECONNREFUSED");
			await run(guardScript, guard).line("READY");
			expect(await ask(socket)).toEqual(ANSWERED);
		}
	}, 30_000);

	test("without systemd the Tailscale socket goes with its guard, and a live one is left alone", async () => {
		const env = { ...tailscale(), TEST_PORT: "0" };
		const socket = env.HOV_ROUTER_TAILSCALE_SOCKET;
		await run(guardScript, env).line("READY");
		const first = children.at(-1) as ChildProcess;
		run(guardScript, env);
		const second = children.at(-1) as ChildProcess;
		expect(
			await new Promise((resolve) => second.once("exit", resolve)),
		).not.toBe(0);
		expect(await ask(socket)).toEqual(ANSWERED);
		const gone = new Promise((resolve) => first.once("exit", resolve));
		first.kill("SIGTERM");
		await gone;
		expect(existsSync(socket)).toBe(false);
	}, 30_000);

	test("without systemd, or when it refuses, the guard serves as before", async () => {
		const plain = run(guardScript, { TEST_PORT: "0" });
		expect(await ask(await plain.line("READY"))).toBe(OK);
		expect(notified()).toEqual([]);
		const refused = run(guardScript, {
			TEST_PORT: "0",
			NOTIFY_SOCKET: "/held/by/the/stand-in",
			TEST_NOTIFY_STATUS: "1",
		});
		expect(await ask(await refused.line("READY"))).toBe(OK);
	}, 30_000);
});
