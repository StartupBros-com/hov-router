// What agy's failures look like, and how the adapter answers them.
//
// agy reports quota, rate-limit, capacity and provider failures as an ordinary assistant chunk, "\n⚠ %s\n", followed by
// end_turn (agy #1684, #1570, #2059; the format string is in its binary). The suspension notice adds a blank line and
// an "Submit Appeal: https://..." line after the sentence. Other failures arrive as JSON-RPC errors on an ACP request.
//
// How each answer reaches the screen was measured on 2026-12-08 with Claude Code 2.1.340 behind HoV Router's guard and
// an exclusive route profile (a scratch Router and a fake upstream):
// - 409 with `x-should-retry: false` is shown once, as "API Error: 409 <message>", and the Router passes it through
//   without benching the account. A hold's refusal also carries `retry-after`; whether the Router passes it on was not
//   checked, and `x-should-retry: false` alone stops the retries.
// - 403 with it is shown once, as "Failed to authenticate. API Error: 403 <message>".
// - A 402 with `retry-after` benched the account, and Claude Code then retried the Router's own 503 for about 3
//   minutes. A 429 takes the same rate-limit bench in the Router's code; its runs found the account already benched,
//   so it was not observed. 400 and 422 run Claude Code's 6-request feature fallback; 500 and 503 add "This is a
//   server-side issue, usually temporary". So the adapter's own refusals (a folder outside the roots, a request type
//   this route does not take, a setting agy does not offer) answer 409 too, through refusal(): the production log of
//   2026-12-08/09 shows two turns refused with 400 that Claude Code sent six times each.
// - An in-stream error after some text makes Claude Code resend the turn once without streaming and show that answer.
//   An api_error before any text is a failed route to the Router, which answers 503 route_unavailable, and Claude Code
//   retried that for about 3 minutes, so the adapter always writes the message as text first.
// Details: docs/solutions/integration-issues/loopback-upstream-failure-status-decides-claude-code-retries-and-benching.md

import { errorResponse, HttpError } from "./errors";
import type { QuotaHold } from "./state";

export type FaultKind =
	| "suspended"
	| "quota"
	| "rate-limited"
	| "capacity"
	| "auth"
	| "session-gone"
	| "rejected"
	| "provider";

export interface Fault {
	kind: FaultKind;
	/** agy's own words: the notice line, or the JSON-RPC error message. */
	detail: string;
	/** Milliseconds until the reset agy stated, for a quota fault; null when it stated none. */
	resetMs: number | null;
}

// The in-band notice (agy 1.5.24), the sign-in-time block, and the reason a 403 body carries.
const SUSPENDED_RE =
	/disabled in this account for violation of Terms of Service|account is blocked due to a Terms of Service violation|\bTOS_VIOLATION\b/i;
const QUOTA_RE =
	/\b(?:Individual|Third-party) quota reached\b|exhausted your (?:quota|capacity) on this model|Usage Limit Reached|AI credits balance is too low|prepaid balance is insufficient/i;
const CAPACITY_RE =
	/No capacity available|MODEL_CAPACITY_EXHAUSTED|PREFILL_QUEUE_OVERLOADED|\bUNAVAILABLE \(code 503\)/;
const RATE_RE = /\bRESOURCE_EXHAUSTED\b|\bcode 429\b/;
const AUTH_RE = /\bUNAUTHENTICATED\b|\bError 401\b|\bcode 401\b/;
// The gRPC status family agy prints as "⚠ <STATUS> (code N): ..." (Orca's matcher), and agy's other failure lines.
const PROVIDER_RE =
	/^(?:(?:CANCELLED|UNKNOWN|INVALID_ARGUMENT|DEADLINE_EXCEEDED|NOT_FOUND|ALREADY_EXISTS|PERMISSION_DENIED|RESOURCE_EXHAUSTED|FAILED_PRECONDITION|ABORTED|OUT_OF_RANGE|UNIMPLEMENTED|INTERNAL|UNAVAILABLE|DATA_LOSS|UNAUTHENTICATED) \(code \d+\)|agent executor error|API error|The stream was interrupted|failed to construct executor|There was a network issue|Model produced invalid output)/;
const TERMINATED_RE =
	/^(?:\{Error Unknown: )?Agent execution terminated due to error\.\}?$/;
const NOTICE_RE = /^⚠️?\s*/;
// "Submit Appeal: https://antigravity.google.com/appeal": a short label, a colon, one URL.
const LINK_LINE_RE = /^[^\s:][^:]{0,40}:\s*https?:\/\/\S+$/;

/**
 * The notice that ends agy's output: its last line that starts with ⚠ (or agy's terminated-turn line), provided nothing
 * but blank lines and link lines follows it. A ⚠ line the model writes in the middle of a reply is followed by more
 * text, so it never counts.
 */
export function finalNotice(tail: string): string | null {
	const lines = tail.split("\n").map((l) => l.trim());
	let i = lines.length - 1;
	while (i >= 0 && (lines[i] === "" || LINK_LINE_RE.test(lines[i]))) i--;
	if (i < 0) return null;
	const line = lines[i];
	return NOTICE_RE.test(line) || TERMINATED_RE.test(line) ? line : null;
}

/** A chunk of nothing but blank and link lines: the appeal link agy may send after its notice as a chunk of its own. */
export const isLinkOnly = (chunk: string): boolean =>
	chunk.trim() !== "" &&
	chunk
		.split("\n")
		.map((l) => l.trim())
		.every((l) => l === "" || LINK_LINE_RE.test(l));

/**
 * agy's own failure notice: a chunk holding nothing but one ⚠ line (agy writes "\n⚠ %s\n" as a chunk of its own),
 * plus blank and link lines. A ⚠ line the model writes to close its reply streams in with the rest of its text, so it
 * never counts, whatever it quotes. A model chunk made of exactly one ⚠ line would still count; it has not been seen.
 */
export function agyNotice(chunk: string): string | null {
	const lines = chunk
		.split("\n")
		.map((l) => l.trim())
		.filter((l) => l !== "" && !LINK_LINE_RE.test(l));
	if (lines.length !== 1) return null;
	return NOTICE_RE.test(lines[0]) || TERMINATED_RE.test(lines[0])
		? lines[0]
		: null;
}

const UNIT_MS: Record<string, number> = {
	h: 3_600_000,
	m: 60_000,
	s: 1000,
	ms: 1,
	us: 0.001,
	µs: 0.001,
	μs: 0.001,
	ns: 0.000001,
};

/** Milliseconds in agy's "Resets in 130h31m17s" (a Go duration) or the older "reset in 4 hours, 33 minutes". */
export function parseReset(text: string): number | null {
	const go =
		/\bResets? in ((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?!\w)/i.exec(
			text,
		);
	if (go) {
		let ms = 0;
		for (const [, n, u] of go[1]
			.toLowerCase()
			.matchAll(/(\d+(?:\.\d+)?)(ns|us|µs|μs|ms|h|m|s)/g))
			ms += Number(n) * (UNIT_MS[u] ?? 0);
		return ms > 0 ? Math.round(ms) : null;
	}
	const worded =
		/\bresets? in ((?:\d+ (?:days?|hours?|minutes?|seconds?),? ?(?:and )?)+)/i.exec(
			text,
		);
	if (worded) {
		const unit: Record<string, number> = {
			d: 86_400_000,
			h: 3_600_000,
			m: 60_000,
			s: 1000,
		};
		let ms = 0;
		for (const [, n, u] of worded[1]
			.toLowerCase()
			.matchAll(/(\d+) (day|hour|minute|second)/g))
			ms += Number(n) * (unit[u[0]] ?? 0);
		return ms > 0 ? ms : null;
	}
	return null;
}

function classifyText(text: string): Fault | null {
	const fault = (kind: FaultKind, resetMs: number | null = null): Fault => ({
		kind,
		detail: text,
		resetMs,
	});
	if (SUSPENDED_RE.test(text)) return fault("suspended");
	if (QUOTA_RE.test(text)) return fault("quota", parseReset(text));
	if (CAPACITY_RE.test(text)) return fault("capacity");
	if (AUTH_RE.test(text)) return fault("auth");
	if (RATE_RE.test(text)) return fault("rate-limited");
	return null;
}

/** What a final notice line means; null for a ⚠ line that is not a failure. */
export function classifyNotice(line: string): Fault | null {
	const known = classifyText(line);
	if (known) return known;
	const body = line.replace(NOTICE_RE, "");
	if (PROVIDER_RE.test(body) || TERMINATED_RE.test(line))
		return { kind: "provider", detail: line, resetMs: null };
	return null;
}

/** Every string value under a key named "reason", anywhere in a JSON-RPC error's data (Google's ErrorInfo shape). */
function reasons(v: unknown, out: string[] = []): string[] {
	if (Array.isArray(v)) for (const x of v) reasons(x, out);
	else if (v && typeof v === "object")
		for (const [k, x] of Object.entries(v)) {
			if (k === "reason" && typeof x === "string") out.push(x);
			else reasons(x, out);
		}
	return out;
}

/** What a failed ACP request's JSON-RPC error means; null when it is none of the known shapes. */
export function classifyRpcError(e: unknown): Fault | null {
	const err = e as { code?: unknown; message?: unknown; data?: unknown };
	const message = String(err?.message ?? e);
	// TOS_VIOLATION is a reason code: matched only as one, since the data may echo request text that names it.
	if (reasons(err?.data).includes("TOS_VIOLATION"))
		return { kind: "suspended", detail: message, resetMs: null };
	// The words come from the message only: the data may echo the request. Which code agy puts on a quota or capacity
	// error is not known, so the code decides only when the words say nothing.
	const known = classifyText(message);
	if (known) return { ...known, detail: message };
	const code = typeof err?.code === "number" ? err.code : null;
	if (code === -32000) return { kind: "auth", detail: message, resetMs: null };
	if (code === -32002)
		return { kind: "session-gone", detail: message, resetMs: null };
	if (code === -32602)
		return { kind: "rejected", detail: message, resetMs: null };
	return null;
}

/** Headers that tell Claude Code not to retry; retry-after (whole seconds) when a hold says how long. */
export function noRetryHeaders(retryAfterMs?: number): Record<string, string> {
	return retryAfterMs !== undefined && retryAfterMs > 0
		? {
				"x-should-retry": "false",
				"retry-after": String(Math.ceil(retryAfterMs / 1000)),
			}
		: { "x-should-retry": "false" };
}

/**
 * The adapter's refusal of a request it will not serve. 409 with `x-should-retry: false`, never 400: Claude Code 2.1.340
 * answers a 400 by resending the turn six times with features removed, and shows this answer once (measured 2026-12-09
 * with `invalid_request_error` as the type, the same as with `api_error`).
 */
export function refusal(message: string): HttpError {
	return new HttpError(409, "invalid_request_error", message, {
		headers: noRetryHeaders(),
	});
}

export const refusalResponse = (message: string): Response =>
	errorResponse(refusal(message));

export const SUSPENDED_MESSAGE =
	"Antigravity reports this account is suspended for a Terms of Service violation. The adapter has stopped sending prompts.";

const said = (notice: string) => notice.replace(NOTICE_RE, "").trim();

/** The failure message for a quota notice: agy's words, and the hold it started if any. */
export function quotaMessage(
	model: string | null,
	notice: string,
	hold: QuotaHold | null,
): string {
	const head = `Antigravity's quota is used up${model ? ` for ${model}` : ""} (agy: ${said(notice)})`;
	if (!hold) return head;
	const capped = hold.until < hold.resetAt;
	return `${head}. agy's reset: ${new Date(hold.resetAt).toISOString()}. New ${model} turns are refused here until ${new Date(hold.until).toISOString()}${capped ? " (a shorter hold than agy's reset, in case a short window was all that ran out)" : ""}; removing quota-hold.json from the adapter's state folder lifts the hold sooner.`;
}

/** The refusal for every prompt while the suspension latch is set. */
export function suspendedRefusal(banFilePath: string): HttpError {
	return new HttpError(
		403,
		"permission_error",
		`${SUSPENDED_MESSAGE} Once the account is cleared, remove ${banFilePath}.`,
		{ headers: noRetryHeaders() },
	);
}

/**
 * The refusal for a new turn, before anything reaches agy: the suspension latch, then a quota hold on this model. Both
 * are files read at each check, so deleting one takes effect on the next request.
 */
export function refusalFor(
	state: {
		readonly banned: boolean;
		readonly banFilePath: string;
		quotaHold(model: string): QuotaHold | null;
	},
	model: string,
): HttpError | null {
	if (state.banned) return suspendedRefusal(state.banFilePath);
	const hold = state.quotaHold(model);
	if (!hold) return null;
	return new HttpError(
		409,
		"api_error",
		quotaMessage(model, hold.notice, hold),
		{
			headers: noRetryHeaders(hold.until - Date.now()),
		},
	);
}
