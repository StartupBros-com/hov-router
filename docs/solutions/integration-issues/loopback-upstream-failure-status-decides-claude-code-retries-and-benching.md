---
title: A loopback upstream's failure answer decides whether Claude Code shows it once, degrades the request, or the Router benches the account
date: 2026-12-08
category: integration-issues
module: agy-adapter
problem_type: integration_issue
component: proxy
symptoms:
  - "A 400 failure answer turned one Claude Code turn into six requests to the adapter, each sent with fewer features"
  - "A 402 failure answer benched the only account on an exclusive route; Claude Code then retried the Router's own 503 for about 3 minutes"
  - "An api_error event sent before any text came back as 503 route_unavailable, and Claude Code retried it 10 times over about 3 minutes"
  - "A 500 for a setting agy rejected was retried by Claude Code ten times"
root_cause: incorrect_assumption
resolution_type: code_fix
severity: high
framework_version: claude-code 2.1.340
related_components:
  - agy-adapter
  - guard
retire_when: "Claude Code changes how it answers a gateway's 400/422, 409 or x-should-retry false (measured on 2.1.340); after a Claude Code upgrade, re-run the status matrix in Prevention against a fake upstream"
tags:
  - claude-code
  - anthropic-compatible
  - error-status
  - x-should-retry
  - rate-limit-bench
  - fallback-ladder
  - precommit-preflight
  - agy-adapter
---

# A loopback upstream's failure answer decides whether Claude Code shows it once, degrades the request, or the Router benches the account

## Problem

An `anthropic-compatible` account whose endpoint is a local adapter, here the Antigravity adapter in `packages/agy-adapter`, has to tell Claude Code that a turn failed: a quota ran out, the account was suspended, a setting was rejected. Claude Code and the Router each act on the status, headers and stream shape of that answer. Most obvious choices turn one failure into many requests or take the account out of the pool. On an exclusive route profile that account is the only one, so the route stops working.

## Symptoms

- A 400 or 422 made Claude Code send the turn six times, about 10 ms apart, each time with fewer features. Each resend reached the adapter as a new request.
- A 402 benched the account. Every later request got the Router's `503 Force-routed account unavailable: rate_limited_or_unavailable`, and Claude Code retried it for about 3 minutes.
- An `api_error` event before any text got 11 Router rows of `503 route_unavailable`, spaced 0.6 s, 1 s, 2.2 s, 4.2 s, 9.4 s, 18.8 s and then about 37 s apart: Claude Code's own backoff. The last ended 3 min 7 s after the first.
- A 500 was retried ten times. A 500 or 503 that Claude Code did not retry was still shown with "This is a server-side issue, usually temporary — try again in a moment."

## What Didn't Work

These answers were measured on 2026-12-08. The client was real Claude Code 2.1.340, run headless. It went through the Router's guard to a scratch Router, using an exclusive route profile, and on to a fake upstream that logged every request it received (#1167).

| Answer from the upstream | Requests | What Claude Code showed | Account |
|---|---|---|---|
| 409, `x-should-retry: false` | 1 | `API Error: 409 <message>` | stays in the pool |
| 403, `x-should-retry: false` | 1 | `Failed to authenticate. API Error: 403 <message>` | stays in the pool |
| 400 or 422 | 6 | the 400 or 422 | stays in the pool |
| 500 or 503, `x-should-retry: false` | 1 | the message plus "This is a server-side issue, usually temporary" | stays in the pool |
| 402 with `retry-after` | 1 | the Router's 503, retried for minutes | benched |
| `api_error` event before any text | 11 | 503 after about 3 minutes | stays in the pool |

- **400 and 422 start Claude Code's feature fallback.** Claude Code answers either one by resending the turn with features removed, as if something it sent were unsupported. A 409 or 403 did not set this off. The Router's request rows for one 400 turn show the ladder:

  | Request | `thinking-token-count-2026-05-13` beta | `thinking.display: "omitted"` | `advanced-tool-use-2025-11-20` beta (tool search) |
  |---|---|---|---|
  | 1 | sent | sent | sent (12 tools, 1 deferred) |
  | 2 | dropped | sent | sent |
  | 3 | dropped | dropped | sent |
  | 4 | sent | sent | dropped (21 tools, none deferred) |
  | 5 | dropped | sent | dropped |
  | 6 | dropped | dropped | dropped |

  A quota or a suspension is not a feature problem, so all six requests are waste. Behind an agent wrapper, each one can also start or resume a session.
- **429 and 402 mean "this account is out" to the Router.** An upstream 429 goes through `applyRateLimitCooldown` (`packages/proxy/src/handlers/rate-limit-cooldown.ts`). A 402 is recorded with the reason `upstream_402_payment_required` (`RequestRateLimitOutcome` in `rate-limit-scope.ts`). Either way the account is benched. A benched account on an exclusive route leaves nothing to serve the request, so the Router answers with its own `ForceRouteUnavailableError` (`account-selector.ts`). That error stays retryable unless the cause is a configuration mismatch or the account needs an operator to resume it, after a reauthentication or a manual pause. A rate-limit bench is neither, so Claude Code keeps retrying (#1166). The 402 row above was measured. The 429 runs found the account already benched by the 402 run just before, and the fake upstream logged no 429 request at all. So the 429 bench rests on the code path, not on a measurement.
- **An early `api_error` is a route failure to the Router.** The Router holds an Anthropic stream until its first meaningful frame: a non-empty text, thinking or tool-input delta (`classifyContentDelta` in `packages/proxy/src/anthropic-sse-frame-classifier.ts`). An error event typed `api_error`, `overloaded_error` or `rate_limit_error` (`ANTHROPIC_TRANSIENT_SSE_ERROR_TYPES`) before that frame fails the attempt as transient (`AnthropicPreCommitTransientError` in `anthropic-semantic-preflight.ts`). The client then gets `503 route_unavailable`. The Router did not retry anything itself: each of the 11 rows is a separate Claude Code request that reached the upstream. This session's first notes said the Router "retried the route", which was wrong. A `permission_error` before any text is not transient, and the Router passed it through (2 requests).
- **5xx answers.** Without `x-should-retry: false`, Claude Code retries them. With it, they are shown once, but with a server-side wording that is wrong for a quota or a ban.

## Solution

Every failure answer from the adapter carries `x-should-retry: false` (`noRetryHeaders` in `packages/agy-adapter/src/agy-errors.ts`; the failure path in `agent-host.ts`). The status depends on what failed:

- **409** when agy reports that the turn failed: quota, rate limit, no capacity, provider errors, sign-in, a lost session, a rejected setting. The Router logs it as `upstream_http_409` and passes it through. In the measured runs the account stayed in the pool. A quota hold's refusal adds `retry-after`.
- **403** for an account suspension, which Claude Code shows as an authentication failure.
- **503** when the agy process itself is unavailable: it is not running, it did not answer its setup in time, or it was stuck and could not be stopped. Claude Code shows this once, with the server-side wording.
- **Text before the error event.** When a failure ends a stream, the adapter writes the message as a text delta first. That commits the Router's preflight, so the error event that follows is relayed instead of being turned into `503 route_unavailable`.
- **The same answer for the resend.** After an error event inside a stream, Claude Code resends the turn once without streaming and shows that answer. The adapter keeps the turn's failure and answers the resend with the 409 or 403, so a streamed failure costs two requests. A failed turn is never sent to the agent a second time.

`packages/agy-adapter/src/__tests__/errors.test.ts` runs against a fake agy. It asserts the status and `x-should-retry: false` for a quota hold, a bare `RESOURCE_EXHAUSTED`, a rejected setting, an adapter-side 503 and a suspension. It also checks that text comes before the error event, and it runs the sequence of a streamed failure followed by the non-streaming resend.

## Why This Works

Anthropic's TypeScript SDK decides retries in `shouldRetry`. It checks `x-should-retry` before anything else: `false` means never retry. Without the header it retries 408, 409, 429 and every 5xx. So the header does the work, and a bare 409 would be retried. Claude Code's measured behaviour followed the same rule: the 409 and the 5xx answers that carried the header each went once.

The status then chooses everything else. 409 is not in Claude Code's 4xx feature fallback. It is not a rate-limit or payment status to the Router's bench, and Claude Code shows it plainly. 403 is the only status that tells the user the account itself is the problem. Writing text first makes the stream count as committed. A failure after that point is the upstream's answer, not a route outage, so neither the Router nor Claude Code tries again.

## Prevention

- When something new sits behind an `anthropic-compatible` account, or the Router writes its own refusal for one, pick the failure answer from the table above. Use 409 with `x-should-retry: false` for "this turn failed and retrying won't help", and 403 only for a suspended account. Never use 400 or 422 for something that isn't a bad request, never 429 or 402 unless benching the account is the intent, and always write text before an error event that ends a stream.
- The type in the error body does not change this. A 409 with `x-should-retry: false` typed `invalid_request_error` was shown once after one request, the same as `api_error`, while a 400 with that type took six (Claude Code 2.1.340 against a fake upstream, 2026-12-09). So a refusal keeps its accurate type and changes only the status.
- The rule covers the adapter's own refusals too, not only `agy`'s failures. Until 2026-12-09 the adapter answered 400 when it refused a request itself (a folder outside its roots, a request type it does not take), and the production log shows two such turns sent six times each.
- The Router's own refusal for a benched exclusive account is still retryable, so a bench caused by any upstream answer still costs minutes of retries (#1166).
- To measure another status, or to re-check after a Claude Code upgrade, use this setup:
  - Run real Claude Code headless with a scratch `CLAUDE_CONFIG_DIR` and a fixture API key.
  - Send it through a scratch guard and Router, with an exclusive route profile, to a fake upstream that logs each request.
  - Count the fake's log and the Router's request rows for each run.
  - Reset the account's rate-limit state between runs with `POST /api/accounts/:id/force-reset-rate-limit`, and confirm the fake received that run's request. A run that finds the account benched by the previous run measures the bench, not the status; that is how the 429 run was lost.
  - Never point this at an Anthropic or Google account.

## Related Issues

- #1167: the adapter change that adopted these answers, with the full measurements.
- #1166 (open): the Router's refusal for a benched exclusive-route account carries no `retry-after` and stays retryable.
- #627: force-route 503s that cannot clear say `x-should-retry: false`.
- [Antigravity adapter: Failure handling](../../antigravity-adapter.md#failure-handling): the product reference for the adapter's answers.
- [Rate-limit holds](../rate-limit-scope-and-duration.md): how the Router sizes the bench a 429 or 402 starts.
- [Recent Errors shows the stored cause](../observability/recent-errors-shows-the-stored-terminal-cause-not-the-client-reply-code.md): for tracing which 409 or 503 a client actually saw.
