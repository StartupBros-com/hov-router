---
title: Adapter side-request routing needs one shared wire classifier, structured-output translation, and no-retry 529 handling
date: 2026-12-10
last_updated: 2026-12-12
category: integration-issues
module: agy-adapter
problem_type: integration_issue
component: proxy
symptoms:
  - "Claude Code subagents and tool-bearing structured-output helpers on an Antigravity route failed with HTTP 409 (`refused-unknown`) even after `sideRequests` was enabled"
  - "Duplicate request classifiers in `packages/proxy` and `packages/agy-adapter` drifted: one admitted requests the other refused, or relied on prompt-text regexes"
  - "Anthropic `output_config.format` (`json_schema`) requests forwarded to OpenAI-compatible or Codex upstreams silently dropped the schema and returned prose instead of valid JSON"
  - "A 120 s local adapter `529` queue timeout was retried in place by `proxyWithAccount` for another 120 s (240 s total), crossing `ANTHROPIC_PRECOMMIT_RESCUE_ACTIVATION_MS` (135 s) and surfacing as a generic stream error followed by a 409 non-streaming error"
  - "Rolling back from 8.4.0 to 8.3.0 with `sideRequests` stored in `route_profile_config` caused 8.3.0 to exit 1 at startup"
root_cause: architectural_drift
resolution_type: code_fix
severity: high
framework_version: claude-code 2.1.340
related_components:
  - proxy
  - providers
  - core
retire_when: "Claude Code separates auxiliary helpers/subagents onto an explicit model header or protocol field, and OpenAI/Codex stop requiring strict-schema validation on `json_schema` outputs"
tags:
  - agy-adapter
  - side-requests
  - claude-code-wire
  - output-config-format
  - json-schema
  - codex
  - openai-compatible
  - x-should-retry
  - http-529
  - rollback
---

# Adapter side-request routing needs one shared wire classifier, structured-output translation, and no-retry 529 handling

## Problem

Running unmodified Claude Code against an Antigravity adapter route (`hov-router agy-adapter`) exposed four coupled integration bugs once real sessions ran long enough to trigger subagents, structured-output helpers, and queue contention:

1. **Classifier drift and refusal gaps.** `packages/proxy/src/route-side-requests.ts` and `packages/agy-adapter/src/request.ts` each implemented their own Claude Code request classification. Requests that carried tools alongside `output_config.format` or subagent markers fell between the two classifiers and returned `409 refused-unknown` (~119/day on an active host).
2. **Dropped structured-output schemas.** When side requests routed to OpenAI-compatible or Codex upstreams, both converters ignored Anthropic's `output_config.format` (`type: "json_schema"`), so callers expecting strict JSON received free-form text.
3. **Doubled local 529 waits.** `pool.ts` and `agent-host.ts` threw `529 overloaded_error` without `x-should-retry: false` after `queueWaitMs` (120 s), and `proxyWithAccount`'s reset-less `529` retry loop in `packages/proxy/src/handlers/proxy-operations.ts` did not check `x-should-retry: false`. Retrying an already-elapsed 120 s wait pushed wall time to 240 s, tripping `ANTHROPIC_PRECOMMIT_RESCUE_ACTIVATION_MS` (135 s) and turning a clear overload into `anthropic_rescue_non_sse_response`. (See also [loopback-upstream-failure-status-decides-claude-code-retries-and-benching.md](loopback-upstream-failure-status-decides-claude-code-retries-and-benching.md).)
4. **Strict-key rollback failure.** Exact route profiles validate keys strictly against `PROFILE_KEYS`. A database carrying `8.4.0`'s `sideRequests` field caused `8.3.0` to exit 1 at startup during real-binary rollback verification.

## Root Cause

- **Two classifiers instead of one protocol boundary:** Duplicating wire inspection across proxy and adapter guaranteed drift whenever Claude Code emitted a new auxiliary request shape (subagents, `output_config.format`, headless `claude -p`).
- **Missing schema translation:** Anthropic encodes structured output under `output_config.format`, whereas OpenAI Chat Completions uses `response_format` and Codex Responses uses `text.format` with strict JSON Schema requirements (`additionalProperties: false` and all properties listed in `required`, recursively).
- **Unchecked retry opt-out on 529:** The reset-less `529` in-place retry gate only checked `!rlInfo.resetTime` and ignored `x-should-retry: false`.

## Solution

1. **Classify once, then route by purpose** (#1200, #1218, #1226, #1252):
   - The original three-way split kept recaps local. That avoided a model call but could display fragments of the last exchange instead of a summary. Classifying every tool-less request as a helper also sent compaction to a short-answer model, even though its output becomes the next turn’s working history.
   - `classifyClaudeCodeRequest` and `sideRequestClassForKind` in `packages/core/src/claude-code-wire.ts` now distinguish `served`, `helper`, `agent` and `compact`. The shared classifier recognizes anchored recap and compaction prompts. A compaction can lack tools; a subagent or structured-output request still takes precedence. Quoting the prompt mid-sentence must not reroute a human turn.
   - On a split profile, titles and recaps use `helperModel`. `resolveSideRequestModel` in `packages/proxy/src/model-route-profiles.ts` uses `compactModel ?? agentModel` for compaction. `{ model }` still covers all side requests. For an otherwise unchanged exact or capability profile, `{ compactModel: "sonnet" }` moves only compaction. See [route side requests](../../routing-architecture.md#claude-code-route-side-requests) for eligibility, binding and budget rules.

2. **Structured-output schema translation (`#1199`, `5b7a1698`):**
   - Added `translateAnthropicOutputFormat` and recursive `isOpenAIStrictJsonSchema` in `packages/openai-formats/src/utils.ts`.
   - Wired OpenAI `response_format` in `packages/openai-formats/src/converters.ts` and Codex Responses `text.format` in `packages/providers/src/providers/codex/provider.ts` while preserving any explicit `__hov_router_codex_passthrough.text`.

3. **Honor `x-should-retry: false` on reset-less 529s (`#1201`, `affa7639`):**
   - Attached `noRetryHeaders()` (`x-should-retry: false`) to all three local `529` throws in `packages/agy-adapter/src/pool.ts` and `packages/agy-adapter/src/agent-host.ts`.
   - Checked `x-should-retry: false` before entering and inside `proxyWithAccount`'s reset-less `529` loop in `packages/proxy/src/handlers/proxy-operations.ts` while leaving bare reset-less `529`s retryable.

4. **Verified rollback guidance (`v8.4.0`, `028f17f5`):**
   - Exercised `8.3.0 -> 8.4.0 -> 8.3.0 -> 8.4.0` against real release binaries and scratch SQLite, plus a `sideRequests` rollback check, and documented that `sideRequests` must be removed via `PUT /api/route-profiles` before rolling back to `8.3.0`.

## Prevention

- **Use the shared classifier, not free-text matching.** Test both a real fork and a human quoting its prompt. An independent caller such as `outside-read` should declare its own `--model` instead of relying on Router to infer intent.
- **Verify both sides of a compaction.** Score what the agent does after resuming. A convincing summary or an unchanged client model label cannot establish that the compactor changed, or that the main model stayed put. In [#1249](https://github.com/StartupBros-com/hov-router/issues/1249), distinct router records identified the compactor and resumed model. The six synthetic tasks passed with and without the hook; that does not establish superiority.
- **Any local upstream that has already waited out a bounded queue must emit `x-should-retry: false`**, and proxy retry loops must honor that header on both initial and subsequent attempts.
- **Always run a real-binary rollback check with new profile/config fields populated** before cutting a release; strict allowlists (`PROFILE_KEYS`) turn additive profile keys into startup failures on the previous binary.
- **Verification boundary:** OpenAI-compatible `response_format` (`200` strict JSON), `sideRequests` live split (`0` `refused-unknown` after deploy), and `x-should-retry: false` unit/integration tests were verified; Codex `text.format` translation is unit-tested (308/308) and awaits the first live Codex call after quota reset.

## Related

- [docs/antigravity-adapter.md](../../antigravity-adapter.md)
- [docs/routing-architecture.md](../../routing-architecture.md)
- [loopback-upstream-failure-status-decides-claude-code-retries-and-benching.md](loopback-upstream-failure-status-decides-claude-code-retries-and-benching.md)
- PRs `#1195`, `#1199`, `#1200`, `#1201`; issues `#1178`, `#1196`, `#1197`, `#1198`
