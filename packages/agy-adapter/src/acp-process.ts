import { appendFileSync } from "node:fs";
import type * as acp from "@agentclientprotocol/sdk";
import { client, ndJsonStream, RequestError } from "@agentclientprotocol/sdk";

export type Trace = (dir: string, data: unknown) => void;

export function makeTrace(path: string | null): Trace {
	if (!path) return () => {};
	return (dir, data) => {
		try {
			appendFileSync(
				path,
				`${JSON.stringify({ t: new Date().toISOString(), dir, data })}\n`,
			);
		} catch {}
	};
}

export interface AgentHandlers {
	onUpdate(n: acp.SessionNotification): void;
	onPermission(
		r: acp.RequestPermissionRequest,
		signal: AbortSignal,
	): Promise<acp.RequestPermissionResponse>;
}

// The agent inherits only these, plus what the adapter sets. Measured: agy finds its sign-in through HOME;
// GEMINI_HOME and the XDG folders only relocate where it looks, so they pass through when set.
const ENV_ALLOW = [
	"HOME",
	"USER",
	"LOGNAME",
	"PATH",
	"LANG",
	"LC_ALL",
	"SHELL",
	"TERM",
	"GEMINI_HOME",
	"XDG_CONFIG_HOME",
	"XDG_DATA_HOME",
	"XDG_STATE_HOME",
	"XDG_CACHE_HOME",
	"HOV_AGY_BYPASS",
	// "on" makes hov-stack's agy guard check commands with hov-guard; DCG_BYPASS=1 makes dcg allow every call.
	// A service that sets the second without the first leaves agy's commands checked by neither.
	"HOV_GUARD_COMMANDS",
	"DCG_BYPASS",
];

export function childEnv(
	extra: Record<string, string>,
): Record<string, string> {
	const env: Record<string, string> = {};
	for (const k of ENV_ALLOW) {
		const v = process.env[k];
		if (v !== undefined) env[k] = v;
	}
	return { ...env, ...extra };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Passes only JSON lines to the SDK; agy and its hooks can print other text on stdout. */
function lineFilter(trace: Trace): TransformStream<Uint8Array, Uint8Array> {
	const dec = new TextDecoder();
	const enc = new TextEncoder();
	let buf = "";
	const flushLine = (
		line: string,
		ctl: TransformStreamDefaultController<Uint8Array>,
	) => {
		const s = line.trim();
		if (!s) return;
		if (s.startsWith("{")) {
			try {
				trace("in", JSON.parse(s));
			} catch {
				trace("nonjson", s.slice(0, 2000));
				return;
			}
			ctl.enqueue(enc.encode(`${s}\n`));
		} else trace("nonjson", s.slice(0, 2000));
	};
	return new TransformStream({
		transform(chunk, ctl) {
			buf += dec.decode(chunk, { stream: true });
			let i = buf.indexOf("\n");
			while (i >= 0) {
				flushLine(buf.slice(0, i), ctl);
				buf = buf.slice(i + 1);
				i = buf.indexOf("\n");
			}
		},
		flush(ctl) {
			flushLine(buf, ctl);
		},
	});
}

export interface AgentProcess {
	pid: number;
	argv: string[];
	conn: acp.ClientConnection;
	exited: Promise<number>;
	stop(): Promise<{ exitCode: number | null; groupSignalled: boolean }>;
}

export function startAgent(opts: {
	cmd: string[];
	cwd: string;
	env: Record<string, string>;
	trace: Trace;
	handlers: AgentHandlers;
}): AgentProcess {
	const { trace } = opts;
	// A new session leader lets stop() signal the whole group: agy can outlive its stdin closing.
	const setsid = Bun.which("setsid");
	const argv = setsid ? [setsid, ...opts.cmd] : opts.cmd;
	const proc = Bun.spawn(argv, {
		cwd: opts.cwd,
		env: childEnv(opts.env),
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
	});
	trace("note", { spawned: { pid: proc.pid, argv, cwd: opts.cwd } });
	(async () => {
		const dec = new TextDecoder();
		for await (const chunk of proc.stderr as ReadableStream<Uint8Array>) {
			for (const line of dec.decode(chunk).split("\n"))
				if (line.trim()) trace("stderr", line.slice(0, 2000));
		}
	})().catch(() => {});
	const dec = new TextDecoder();
	const writable = new WritableStream<Uint8Array>({
		write(chunk) {
			for (const line of dec.decode(chunk).split("\n")) {
				if (!line.trim()) continue;
				try {
					trace("out", JSON.parse(line));
				} catch {
					trace("out", line);
				}
			}
			proc.stdin.write(chunk);
			proc.stdin.flush();
		},
		close() {
			proc.stdin.end();
		},
	});
	const readable = (proc.stdout as ReadableStream<Uint8Array>).pipeThrough(
		lineFilter(trace),
	);
	const app = client()
		.onNotification("session/update", (ctx) =>
			opts.handlers.onUpdate(ctx.params),
		)
		.onRequest("session/request_permission", (ctx) =>
			opts.handlers.onPermission(ctx.params, ctx.signal),
		)
		.onRequest("*", (ctx) => {
			trace("note", { unhandledRequest: ctx.method });
			throw RequestError.methodNotFound(ctx.method);
		})
		.onNotification("*", (ctx) => {
			trace("note", { unhandledNotification: ctx.method });
		});
	const conn = app.connect(ndJsonStream(writable, readable));
	const pgid = proc.pid;
	const signalGroup = (sig: NodeJS.Signals): boolean => {
		try {
			process.kill(setsid ? -pgid : pgid, sig);
			return true;
		} catch {
			return false;
		}
	};
	return {
		pid: proc.pid,
		argv,
		conn,
		exited: proc.exited,
		async stop() {
			try {
				conn.close();
			} catch {}
			try {
				proc.stdin.end();
			} catch {}
			await Promise.race([proc.exited, sleep(2000)]);
			const groupSignalled = signalGroup("SIGTERM");
			await Promise.race([proc.exited, sleep(3000)]);
			signalGroup("SIGKILL");
			const exitCode = await Promise.race([
				proc.exited,
				sleep(2000).then(() => null),
			]);
			trace("note", { stopped: { exitCode, groupSignalled } });
			return { exitCode, groupSignalled };
		},
	};
}
