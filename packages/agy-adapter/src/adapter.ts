import { timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { getVersionSync } from "@hov-router/core";
import { makeTrace } from "./acp-process";
import { fingerprint } from "./agent-host";
import {
	noRetryHeaders,
	refusalFor,
	refusalResponse,
	suspendedRefusal,
} from "./agy-errors";
import type { AdapterConfig } from "./config";
import {
	errorResponse,
	HttpError,
	jsonError,
	PreconditionError,
} from "./errors";
import {
	checkGuardPrecondition,
	geminiHomeNote,
	guardProblem,
} from "./guard-check";
import { buildHandoffDigest } from "./handoff";
import { HostPool } from "./pool";
import {
	compactionContinuationText,
	entrypoint,
	estimateRequestTokens,
	isCompaction,
	isContinuation,
	isMainThread,
	isRecap,
	isSubagent,
	isTitle,
	newestHuman,
	projectDir,
	recapText,
	systemText,
	titleFromRequest,
} from "./request";
import { localTextResponse } from "./sse";
import { refusesConnections } from "./sse-streamer";
import { AdapterState, keyHash, sha } from "./state";
import {
	findTranscript,
	isValidSessionId,
	resolveWorkspace,
	waitForTranscript,
} from "./workspace";

// biome-ignore lint/suspicious/noExplicitAny: Anthropic request bodies are untyped JSON.
type Body = any;

export interface RunningAdapter {
	port: number;
	state: AdapterState;
	pool: HostPool;
	/**
	 * Refuse new turns and wait until no turn is running or ms has passed. Answers and continuations for running turns
	 * are still served. Resolves with the number of turns still running.
	 */
	drain(ms: number): Promise<number>;
	stop(): Promise<void>;
}

/**
 * Start the adapter. Refuses (throws PreconditionError) unless agy's hooks file confines an adapter run.
 * Serves only loopback; every request must carry the configured API key.
 */
export function startAdapter(cfg: AdapterConfig): RunningAdapter {
	const guard = checkGuardPrecondition(cfg.hooksFile);
	const bin = cfg.agentCommand[0] ?? "";
	if (!(bin.includes("/") ? existsSync(bin) : Bun.which(bin)))
		throw new PreconditionError(
			`the agent command '${bin}' was not found; install agy or pass --agy-bin`,
		);
	const state = new AdapterState(cfg.stateDir);
	state.log("start", {
		hooks: guard.commands.length,
		mode: cfg.mode,
		sandbox: cfg.sandbox,
		trustHooks: cfg.trustHooks,
		maxProcesses: cfg.maxProcesses,
		hostBinding: cfg.hostBinding,
	});
	const hooksNote = geminiHomeNote(cfg.hooksFile, process.env.GEMINI_HOME);
	if (hooksNote) {
		state.log("hooks-file-note", { note: hooksNote });
		console.error(`agy-adapter: ${hooksNote}`);
	}
	const trace = makeTrace(
		cfg.trace ? join(cfg.stateDir, "acp-trace.ndjson") : null,
	);
	const pool = new HostPool({
		cfg,
		state,
		trace,
		drainRefusal: (key) => (drainUntil === null ? null : drainRefusal(key)),
	});
	const KEY = Buffer.from(cfg.apiKey);

	// One admission at a time per conversation, from the retry/attach lookup until the turn is dispatched, so a
	// retry or a second message cannot start a second ACP session or send the same prompt twice. Streaming runs
	// outside the lock.
	const admission = new Map<string, Promise<unknown>>();
	// Short-lived record of pre-dispatch errors (e.g. 529 queue timeout before a Task exists) keyed by turn
	// fingerprint, so Claude Code's immediate non-streaming fallback shows the real reason instead of
	// "non-streaming requests are not supported".
	const PRE_DISPATCH_ERR_TTL_MS = 5 * 60_000;
	const PRE_DISPATCH_ERR_MAX = 256;
	const recentErrors = new Map<
		string,
		{ status: number; etype: string; message: string; at: number }
	>();
	function rememberError(fp: string, e: HttpError) {
		const now = Date.now();
		recentErrors.delete(fp);
		recentErrors.set(fp, {
			status: e.status,
			etype: e.etype,
			message: e.message,
			at: now,
		});
		if (recentErrors.size > PRE_DISPATCH_ERR_MAX) {
			for (const [k, v] of recentErrors) {
				if (
					now - v.at > PRE_DISPATCH_ERR_TTL_MS ||
					recentErrors.size > PRE_DISPATCH_ERR_MAX
				)
					recentErrors.delete(k);
				if (recentErrors.size <= PRE_DISPATCH_ERR_MAX) break;
			}
		}
	}
	function recallError(fp: string) {
		const hit = recentErrors.get(fp);
		if (!hit) return null;
		if (Date.now() - hit.at > PRE_DISPATCH_ERR_TTL_MS) {
			recentErrors.delete(fp);
			return null;
		}
		return hit;
	}
	// Set by drain(): the time after which a stop no longer waits for running turns.
	let drainUntil: number | null = null;
	// Claude Code 2.1.346 resends a 409 by itself (10 times) and waits at least its retry-after when that is 60 s or
	// less, so a message sent during a drain of up to 10 minutes reaches the restarted adapter without anyone retyping it.
	function drainRefusal(key: string): HttpError {
		const left = Math.max(0, (drainUntil ?? 0) - Date.now());
		const turns = pool.statusSnapshot().activeTurns;
		state.log("refused-draining", {
			sessionKey: key.slice(0, 8),
			turns,
			leftMs: left,
		});
		return new HttpError(
			409,
			"api_error",
			`The Antigravity adapter is restarting. It lets running turns finish first, for at most ${Math.ceil(left / 60_000)} more min; Claude Code sends this message again by itself.`,
			{
				headers: {
					"x-should-retry": "true",
					"retry-after": String(Math.min(60, Math.ceil(left / 1000) + 2)),
				},
			},
		);
	}
	async function withAdmission<T>(
		key: string,
		fn: () => Promise<T>,
	): Promise<T> {
		const prev = admission.get(key) ?? Promise.resolve();
		const run = prev.then(fn, fn);
		const tail = run.catch(() => {});
		admission.set(key, tail);
		try {
			return await run;
		} finally {
			if (admission.get(key) === tail) admission.delete(key);
		}
	}

	async function handleMessages(
		req: Request,
		body: Body,
		acceptedAt: number,
	): Promise<Response> {
		// Asked before anything waits (a transcript, a free process): the Router can stop meanwhile.
		const routerWasUp =
			cfg.routerPort > 0
				? refusesConnections(cfg.routerPort).then((refused) => !refused)
				: Promise.resolve(false);
		const model = String(body.model ?? "");
		const stream = body.stream === true;
		const key = req.headers.get("x-claude-code-session-id") ?? "";
		const retry = req.headers.get("x-stainless-retry-count") ?? "0";
		if (isTitle(body)) {
			const title = titleFromRequest(body);
			state.log("request", {
				kind: "title-local",
				sessionKey: key.slice(0, 8),
				retry,
			});
			return localTextResponse(model, JSON.stringify({ title }), stream);
		}
		if (!isMainThread(body, req.headers)) {
			state.log("request", {
				kind: isSubagent(req.headers, body)
					? "refused-subagent"
					: "refused-unknown",
				sessionKey: key.slice(0, 8),
				systemHead: systemText(body).slice(0, 120),
				tools: body.tools?.length ?? 0,
				messages: body.messages?.length ?? 0,
				topKeys: Object.keys(body),
			});
			return refusalResponse(
				"agy-adapter: this request type is not supported on the Antigravity route (fail closed)",
			);
		}
		if (!key) return refusalResponse("missing x-claude-code-session-id");
		if (!isValidSessionId(key))
			return refusalResponse(
				"x-claude-code-session-id is not a plausible session id",
			);
		if (state.banned) {
			state.log("refused-suspended", { sessionKey: key.slice(0, 8) });
			return errorResponse(suspendedRefusal(state.banFilePath));
		}

		// Per-conversation workspace: the folder Claude Code reports must exist here, sit under a project root, and
		// stay the same for the whole conversation.
		const reported = projectDir(body);
		const workspace = resolveWorkspace(reported, cfg.projectRoots);
		const bound = state.binding(key);
		if (bound && bound.workspace !== workspace)
			return refusalResponse(
				`this conversation is bound to ${bound.workspace}; Claude Code now reports ${reported}. Start a new conversation (/clear) in the other folder.`,
			);
		// Host binding: Claude Code's own transcript for this session must exist on this host.
		const folders = [reported ?? "", workspace];
		let transcriptPath: string | null = null;
		if (cfg.hostBinding === "transcript") {
			// The first turn waits briefly (Claude Code may write the transcript just after the request); later turns check once.
			transcriptPath = bound
				? findTranscript(cfg.claudeConfigDirs, folders, key)
				: await waitForTranscript(
						cfg.claudeConfigDirs,
						folders,
						key,
						cfg.transcriptWaitMs,
					);
			if (!transcriptPath) {
				state.log("host-binding-refused", { sessionKey: key.slice(0, 8) });
				return refusalResponse(
					"no Claude Code transcript for this session exists on the host that runs the Antigravity adapter; this route serves only conversations that run on its host",
				);
			}
		} else {
			transcriptPath = findTranscript(cfg.claudeConfigDirs, folders, key);
		}

		const {
			idx,
			human,
			parts,
			images,
			mergedToolResults,
			prevAssistant,
			droppedAttachments,
			resume,
		} = newestHuman(body.messages);
		const freshParts = state.undelivered(keyHash(key), idx, parts);
		if (isRecap(parts) || isRecap(freshParts)) {
			// Claude Code's away summary: answered from the conversation in the request, so it never reaches agy and
			// cannot settle a pending permission card. Also checked against undelivered blocks in case Claude Code
			// merged an interrupted prior turn's text ahead of the recap at the same index.
			state.log("request", {
				kind: "recap-local",
				sessionKey: key.slice(0, 8),
				idx,
				retry,
			});
			return localTextResponse(
				model,
				recapText(body.messages, idx, prevAssistant),
				stream,
			);
		}
		const effort = body.output_config?.effort ?? null;
		// A continuation carries the same substituted text every time, often at index 0 after a compaction. What tells
		// two apart, and stays the same when Claude Code retries one, is the compaction summary and the reply it follows.
		// A typed message needs the summary too: positions restart after a compaction, so the same text at the same
		// position as an answered message from before it is a new turn (#1288). Before any compaction the fingerprint
		// is the plain one, so turns recorded before this change still match.
		const continuedFrom = compactionContinuationText(body.messages);
		const fp = fingerprint(
			key,
			idx,
			resume
				? `${human}\u0000resume:${sha(continuedFrom ?? "")}:${sha(prevAssistant)}`
				: continuedFrom !== null
					? `${human}\u0000after:${sha(continuedFrom)}`
					: human,
			images,
		);
		const imageBytes = images.reduce((sum, img) => sum + img.data.length, 0);
		state.log("request", {
			kind: "main",
			entrypoint: entrypoint(req.headers, body),
			sessionKey: key.slice(0, 8),
			fp: fp.slice(0, 12),
			idx,
			humanChars: human.length,
			...(resume ? { resume } : {}),
			...(images.length ? { images: images.length, imageBytes } : {}),
			...(droppedAttachments ? { droppedAttachments } : {}),
			model,
			effort,
			retry,
			messages: body.messages.length,
		});
		if (!human && images.length === 0)
			return refusalResponse(
				"the newest user message has no human-typed text (fail closed)",
			);
		if (images.length > 0) {
			const totalBytes = Buffer.byteLength(human, "utf8") + imageBytes;
			if (totalBytes > cfg.maxImageBytes)
				return refusalResponse(
					`image prompt is ${totalBytes} bytes, exceeding the ${cfg.maxImageBytes}-byte guard (--max-image-bytes) to avoid agy prompt truncation`,
				);
		}

		if (isCompaction(parts) || isCompaction(freshParts)) {
			// Antigravity keeps the real context in its own ACP session, so the Claude Code side only needs a pointer
			// plus a bounded digest of replies and edited files in case the user later switches /model back to another provider.
			const info = pool.peek(workspace)?.compactionInfo(key) ?? {
				acpId: bound?.acpId ?? "(none yet)",
				turns: [],
				digests: [],
				editedFiles: [],
				lastUserIndex:
					typeof bound?.lastUserIndex === "number" ? bound.lastUserIndex : null,
			};
			if (info.lastUserIndex !== null && info.lastUserIndex >= 0) {
				state.setLocalCompactedAtIndex(key, info.lastUserIndex);
			}
			const turnLines = info.digests.length
				? info.digests.map((d, i) =>
						d.reply
							? `${i + 1}. ${d.asked}\n   Reply: ${d.reply}`
							: `${i + 1}. ${d.asked}`,
					)
				: info.turns.map((t, i) => `${i + 1}. ${t}`);
			const fallbackDigest =
				turnLines.length === 0 && Array.isArray(body.messages) && idx > 0
					? buildHandoffDigest(body.messages.slice(0, idx), {
							reason: "mid-chat",
							maxChars: Math.min(cfg.handoffMaxChars, 8_000),
						})
					: null;
			const summaryParts = [
				"<analysis>This conversation runs on the Antigravity route; Antigravity holds the full working context in its own session.</analysis>",
				"<summary>",
				`Antigravity session: ${info.acpId}. Its context is unchanged by this compaction; continue normally.`,
			];
			if (info.editedFiles.length) {
				summaryParts.push(
					`Files modified in Antigravity: ${info.editedFiles.join(", ")}`,
				);
			}
			if (turnLines.length) {
				summaryParts.push(
					`User requests so far (most recent last):\n${turnLines.join("\n")}`,
				);
			} else if (fallbackDigest) {
				summaryParts.push(
					`Recent conversation digest (reconstructed from request history):\n${fallbackDigest.markdown.trim()}`,
				);
			} else {
				summaryParts.push("No requests have been sent to Antigravity yet.");
			}
			summaryParts.push("</summary>");
			const summary = summaryParts.join("\n");
			state.log("compaction-local", {
				sessionKey: key.slice(0, 8),
				acpSession: info.acpId,
				turns: info.turns.length,
				editedFiles: info.editedFiles.length,
				...(fallbackDigest ? { fallbackChars: fallbackDigest.chars } : {}),
			});
			return localTextResponse(model, summary, stream);
		}
		// Refuse before anything reaches Antigravity. Claude Code answers an in-stream error by sending the same
		// turn again without streaming and shows that reply's error (2.1.339, measured 2026-12-08), so a turn that
		// already ended in an error gets its own message back here; it is never dispatched again.
		if (!stream) {
			// A quota hold answers first, so the resend of the turn that hit the quota carries the hold's retry-after.
			const held = refusalFor(state, model);
			if (held) return errorResponse(held);
			const ended = pool
				.peek(workspace)
				?.segment(key, fp)
				?.task.events.find((ev) => ev.k === "error");
			if (ended?.k === "error")
				return jsonError(
					ended.status,
					ended.etype,
					ended.message,
					noRetryHeaders(),
				);
			const recent = recallError(fp);
			if (recent)
				return jsonError(
					recent.status === 403 ? 403 : 409,
					recent.etype,
					recent.message,
					noRetryHeaders(),
				);
			const prior = state.priorRuns.get(fp);
			return refusalResponse(
				prior
					? `this turn was already dispatched to Antigravity (last state ${prior}); not re-sending`
					: "non-streaming requests are not supported on the Antigravity route",
			);
		}

		const ctx = {
			acceptedAt,
			requestTokens: estimateRequestTokens(body),
			routerWasUp,
		};
		return withAdmission(key, async () => {
			const live = pool.peek(workspace);
			const known = live?.segment(key, fp);
			if (known && live) {
				state.log("attach", {
					fp: fp.slice(0, 12),
					taskState: known.task.state,
					from: known.start,
					events: known.task.events.length,
					retry,
				});
				return live.streamSegment(known, model, ctx);
			}
			// Claude Code continuing after a yield, or a typed "continue": the turn is still running (or finished
			// meanwhile); attach to it instead of sending anything to Antigravity.
			// Claude Code merges a message typed after a response that dropped before its first text into the one before it.
			if (
				live &&
				(resume || isContinuation(parts) || isContinuation(freshParts))
			) {
				const attached = await live.attachYielded({
					key,
					fp,
					idx,
					model,
					human: resume === null,
					messages: body.messages,
					transcriptPath,
					ctx,
				});
				if (attached) return attached;
			}
			if (state.priorRuns.has(fp))
				return refusalResponse(
					`this turn was already dispatched to Antigravity (last state ${state.priorRuns.get(fp)}); not re-sending`,
				);

			// A stop is draining: a new turn waits for the restarted adapter. A permission answer continues a running turn.
			// The queue and the host check again, since the stop can begin while this message waits for a process.
			if (drainUntil !== null && !live?.awaitingAnswer(key))
				return errorResponse(drainRefusal(key));
			// A quota hold refuses a new prompt before it waits for a process; the host checks again once it has one.
			// A reattach (above) or a permission answer continues a turn agy already has, so neither is refused.
			if (!live?.awaitingAnswer(key)) {
				const held = refusalFor(state, model);
				if (held) {
					state.log("refused-held", { sessionKey: key.slice(0, 8), model });
					return errorResponse(held);
				}
			}
			// agy's hooks fail open, so a new prompt goes out only while they are still in place (they were at start).
			// A permission answer continues a turn agy already has; that turn's requests are judged in onPermission.
			if (!live?.awaitingAnswer(key)) {
				const problem = guardProblem(cfg.hooksFile);
				if (problem) {
					state.log("refused-guard", {
						sessionKey: key.slice(0, 8),
						why: problem.slice(0, 300),
					});
					return refusalResponse(
						`The adapter is not sending prompts: ${problem}. Nothing was sent to Antigravity; put the hooks back and send the message again.`,
					);
				}
			}
			// Bind on the first accepted turn; later turns must name the same folder.
			if (!state.binding(key))
				state.setBinding(key, { workspace, acpId: null });
			let host: Awaited<ReturnType<HostPool["acquire"]>>;
			try {
				host = await pool.acquire(workspace, key);
			} catch (e) {
				if (e instanceof HttpError) rememberError(fp, e);
				throw e;
			}
			try {
				const res = await host.turn({
					key,
					model,
					effort,
					idx,
					fp,
					parts,
					images,
					mergedToolResults,
					prevAssistant,
					messages: body.messages,
					transcriptPath,
					ctx,
					resume,
				});
				recentErrors.delete(fp);
				return res;
			} catch (e) {
				if (e instanceof HttpError) rememberError(fp, e);
				throw e;
			} finally {
				host.releaseIfUnused();
			}
		});
	}

	const server = Bun.serve({
		hostname: cfg.host,
		port: cfg.port,
		idleTimeout: 255,
		async fetch(req) {
			const url = new URL(req.url);
			const got = Buffer.from(req.headers.get("x-api-key") ?? "");
			if (got.length !== KEY.length || !timingSafeEqual(got, KEY)) {
				state.log("auth-refused", { path: url.pathname });
				return jsonError(401, "authentication_error", "invalid key");
			}
			if (
				req.method === "GET" &&
				(url.pathname === "/health" || url.pathname === "/status")
			) {
				const snap = pool.statusSnapshot();
				return Response.json({
					ok: !state.banned,
					version: getVersionSync(),
					banned: state.banned,
					draining: drainUntil !== null,
					activeTurns: snap.activeTurns,
					liveProcesses: snap.liveProcesses,
					maxProcesses: cfg.maxProcesses,
					queueLength: pool.queueLength,
					workspaces: snap.workspaces,
					quotaHolds: state.activeQuotaHolds(),
				});
			}
			if (
				req.method === "POST" &&
				url.pathname === "/v1/messages/count_tokens"
			) {
				const t = await req.text();
				return Response.json({ input_tokens: Math.ceil(t.length / 4) });
			}
			if (req.method !== "POST" || url.pathname !== "/v1/messages")
				return jsonError(404, "not_found_error", "not found");
			const acceptedAt = Date.now();
			let body: Body;
			try {
				body = await req.json();
			} catch {
				return jsonError(400, "invalid_request_error", "body is not JSON");
			}
			try {
				return await handleMessages(req, body, acceptedAt);
			} catch (e) {
				if (e instanceof HttpError) {
					state.log("http-error", { status: e.status, message: e.message });
					return errorResponse(e);
				}
				state.log("internal-error", {
					error: String(e),
					stack: (e as Error)?.stack?.slice(0, 600),
				});
				return jsonError(
					500,
					"api_error",
					`agy-adapter internal error: ${String(e).slice(0, 200)}`,
					noRetryHeaders(),
				);
			}
		},
	});
	const sweep = setInterval(
		() => void pool.sweepIdle(cfg.idleProcessMs),
		60_000,
	);
	(sweep as { unref?: () => void }).unref?.();
	state.log("listening", { port: server.port });
	return {
		port: server.port ?? cfg.port,
		state,
		pool,
		async drain(ms: number) {
			const started = Date.now();
			drainUntil = started + ms;
			const turns = () => pool.statusSnapshot().activeTurns;
			state.log("drain-start", { activeTurns: turns(), drainMs: ms });
			pool.wake();
			// A deploy restarts the adapter seconds after the Router, before the clients the Router dropped are back for
			// what finished meanwhile or finishes during the drain.
			let busyAt = started;
			while (Date.now() < drainUntil) {
				if (turns() > 0 || server.pendingRequests > 0) busyAt = Date.now();
				else if (!pool.holdsAnswer || Date.now() >= busyAt + cfg.drainAnswerMs)
					break;
				await new Promise((r) => setTimeout(r, 250));
			}
			const left = turns();
			state.log("drain-end", {
				waitedMs: Date.now() - started,
				activeTurns: left,
			});
			return left;
		},
		async stop() {
			clearInterval(sweep);
			server.stop(true);
			await pool.shutdown();
		},
	};
}
