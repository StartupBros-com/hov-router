---
title: Silent background SQLite read amplification and Codex stat sweeps hidden from request benchmarks
date: 2026-12-14
category: performance-issues
module: background-reconcilers-and-scanners
problem_type: performance_issue
component: database
severity: high
applies_when:
  - Adding or changing periodic background reconcilers, incident probes, or filesystem scanners
  - Classifying new routes under cache_health_native or similar telemetry eligibility flags
  - Evaluating live production performance after hot-path optimizations
symptoms:
  - "Live backend /proc/<pid>/io shows tens of GiB of rchar / read_bytes (peaking above 800 MB/min) despite low request volume"
  - "Per-thread /proc/<pid>/task/*/stat shows Bun Pool 0..5 and db-read-bulk burning tens of seconds in the background"
  - "Slow off-thread SQL warnings fire repeatedly on 24h requests scans or full-table external_usage_events queries"
  - "Single-request microbenchmarks and unit tests show large wins while live production CPU/req stays flat or regresses"
root_cause: background_io_amplification
resolution_type: code_fix
related_components:
  - database
  - http-api
  - proxy
  - observability
tags:
  - sqlite
  - read-amplification
  - proc-io
  - reconcile-cache-telemetry-gap
  - count-tokens
  - external-codex-scanner
  - async-writer
  - production-soak
---

# Silent background SQLite read amplification and Codex `stat()` sweeps hidden from request benchmarks

## Problem

After PR #1270 (`4ae25379`) cut Anthropic SSE hot-path CPU by `2.25×` in microbenchmarks and `1.42×` on the main thread in e2e streaming benchmarks, a 161.3-minute live production soak (`2,679` requests) showed backend CPU rising to `113.16 ms/req`, `rchar` reaching **`37.88 GB`** (`234.8 MB/min`, peaking at `814 MB/min`), `read_bytes` reaching **`23.13 GB`** (`143.4 MB/min`), and `Bun Pool 0..5` burning **`21.83 s`**.

None of that came from the request hot path. Inspecting `/proc/<pid>/io`, per-thread CPU (`/proc/<pid>/task/*/stat`), slow SQL warnings, and live read-only SQLite queries isolated two background leaks:

1. **Runaway 30-second 24-hour `requests` heap scans (`reconcileCacheTelemetryGap`):**
   - `isNativeCacheHealthRoute` (`packages/types/src/cache-health.ts`) returned `true` for every Anthropic request, including `/v1/messages/count_tokens`.
   - `/v1/messages/count_tokens` only returns an advisory `input_tokens` count — never `model`, `cache_read_input_tokens`, or `cache_creation_input_tokens` — so 100% of Anthropic `count_tokens` rows (`369/369` in 24h) were persisted as `cache_health_native = 1`, `model = NULL`, `measured = 0`.
   - Every **30 seconds**, `IncidentReconciler.reconcileCacheTelemetryGap` saw `0% < 80%` measurement coverage for `('anthropic', 'unknown')` and fired a 24-hour non-covering heap scan across the `requests` table (`~200–250 MB` of SQLite pages per tick, logging up to `3,320 ms` under disk contention). Multi-model drops also ran N+1 separate 24h scans.
2. **Every-5-minute full-history Codex `stat()` sweeps & full-table rollout re-voting:**
   - Every 5 minutes, `ExternalCodexScanner` (`packages/http-api/src/services/external-codex-scanner.ts`) walked all `192` dated `YYYY/MM/DD` directories under `~/.codex/sessions`, sequentially `stat()`-ed all `4,906` files on `Bun Pool 0..5`, and ran per-file retirement path joins (`4,906 × 6`) even when nothing changed.
   - Whenever any single rollout file appended a line, `ExternalUsageRepository.ingest()` (`packages/database/src/repositories/external-usage.repository.ts`) scanned all `241k` rows of `external_usage_events` back to the earliest recorded 7-day window and re-voted every historical unattributed session, even when `usage_windows` had not changed (`770 ms` warm, `2,508 ms` under disk pressure). Empty `replaceSources([])` also queried `usage_windows` twice.
3. **Idle timer churn:** `AsyncDbWriter` ran a permanent 100 ms `setInterval` even when both queues were empty, and `apps/server/src/host-counters.ts` compiled 5 `RegExp` objects per second on `/proc/pressure/*`.

## Solution

PR #1271 (`af3f02be`) fixed each root cause strictly `backend-only` (zero schema or migration changes, zero-downtime deploy):

- **Exclude non-generation helper endpoints at both write and read boundaries:**
  - `isNativeCacheHealthRoute(provider, officialXai, path)` returns `false` for `/v1/messages/count_tokens` (passed from `packages/proxy/src/response-handler.ts`).
  - `reconcileCacheTelemetryGap` (`packages/http-api/src/services/incidents/reconciler.ts`) also filters `COALESCE(r.path, '') != '/v1/messages/count_tokens'` in both 30m and 24h queries so already-persisted rows stop triggering scans immediately on deploy, coalesces multi-model `<80%` candidates into a single grouped 24h query, and is throttled inside `reconcileAll` to 5-minute intervals (keeping direct calls immediate for tests).
- **Recent-window calendar pruning + session-scoped rollout resolution:**
  - `discoverCodexFiles` (`packages/http-api/src/services/external-codex-files.ts`) accepts `minDate` and prunes `YYYY/MM/DD` directories strictly older than the cutoff without calling `readdir` on them, while always traversing root files and non-date directories.
  - `ExternalCodexScanner.scan` adds `mode: "recent"` (default remains `"full"`), seeds `sessionPaths` from persisted non-retired metadata so recent forks still find historical parents for replay suppression (treating deleted historical parents' `ENOENT` identically to full discovery), and pre-filters retirement candidates to unvisited non-retired sources. `apps/server/src/server.ts` runs `"recent"` (7-day lookback + 1-day timezone slack) on 5-minute ticks and `"full"` on startup, source changes, and hourly.
  - `ExternalUsageRepository` tracks `changedSessionIds` and scopes incremental rollout resolution to `session_id IN (...)` via the existing `idx_external_usage_source_session` index whenever `usage_windows` are unchanged and no cloud dedupe claim/conflict occurred; empty `replaceSources([])` goes straight to a single `ingest([])`.
- **Demand-driven writer drain & static PSI regexes:**
  - `AsyncDbWriter` (`packages/database/src/async-writer.ts`) arms a one-shot 100 ms resume timer only when queues remain non-empty after a budgeted yield, eliminating idle wakeups.
  - `apps/server/src/host-counters.ts` hoists static `SOME_TOTAL_RE` / `FULL_TOTAL_RE` regexes and parses without per-source `partial` object allocations.

## Verified Impact

Read-only corpus benchmarks (Bun 1.4.2):
- Codex rollout discovery + `stat()` (`4,906` files): `272.8 ms` (`4,906` stats) → `3.0 ms` (`29` stats) — **`90.9×` faster, `169.2×` fewer `stat()` calls** on 11/12 ticks.
- `reconcileCacheTelemetryGap` on active `count_tokens` window: `9,299 ms` (cold) / `210.6 ms` (warm) → `0.93 ms` (**`0` baseline scans**, `10×` less frequent).
- `ExternalUsageRepository` incremental rollout resolve (`241k` rows): `770.8 ms` → `0.16 ms` (**`4,718×` faster**).

Live 77.7-minute production soak on `af3f02be` (`1,694` requests, `+31%` higher req/min than the `4ae25379` soak):
- Backend `rchar/min`: `234.8 → 29.8 MB/min` (**`-87.3%`**, `7.9×` lower)
- Backend `read_bytes/min`: `143.4 → 13.3 MB/min` (**`-90.8%`**, `10.8×` lower)
- `Bun Pool 0..5`: `135.3 → 32.0 ms/min` (**`-76.3%`**, `4.2×` lower)
- Backend CPU/req: `113.16 → 63.48 ms/req` (**`-43.9%`**); total 3-process stack CPU: `76.46 ms/req` (`2.78%` of 1 core)
- `/v1/messages/count_tokens`: `123/123` rows stamped `cache_health_native = 0`; `0` `reconcileCacheTelemetryGap` slow SQL warnings; `0` post-boot `external_usage_events` slow resolve warnings.

## Prevention

- **Always check `/proc/<pid>/io` and per-thread `/proc/<pid>/task/*/stat` on live soaks.** Unit tests and single-request benchmarks never run 30 s / 5 min background timers against multi-gigabyte tables or multi-thousand-file directories; high `rchar`/`read_bytes` or `Bun Pool` / `db-read-bulk` CPU immediately exposes background amplification.
- **Gate telemetry eligibility by endpoint, not provider alone.** Auxiliary endpoints (`/v1/messages/count_tokens`, `/v1/models`) do not emit generation usage fields. Any invariant probe that scans a long baseline window when a recent bucket looks "broken" must filter those endpoints in SQL as well as at ingestion so historical rows cannot trap the probe in a permanent scan loop.
- **Scope incremental resolvers by the mutated partition key.** When a periodic resolver depends on `(global_config, per_partition_rows)` and `global_config` (`usage_windows`) did not change, re-evaluate only the partitions (`session_id`s) mutated since the last pass, falling back to a full scan only when global state changes or a cross-partition mutation occurs.
- **Use demand-driven timers for bounded background queues.** Permanent short-interval pollers (`100 ms`) should arm a one-shot timer only when work remains after a yield.

## Related Docs & Issues

- #1265 / PR #1271 (`af3f02be`): background reconciliation, Codex scanner, and writer fixes.
- [judge-a-read-path-change-by-pages-fetched-not-wall-time-on-a-shared-disk.md](../workflow-issues/judge-a-read-path-change-by-pages-fetched-not-wall-time-on-a-shared-disk.md): why page reads / `rchar` catch what warm wall-time hides.
- [polled-endpoint-waiting-on-an-unbounded-read-dies-on-a-slow-disk.md](polled-endpoint-waiting-on-an-unbounded-read-dies-on-a-slow-disk.md): slow-disk contention on `db-read-bulk` / interactive reader lanes.
- [stateful-incident-engine-and-level-triggered-pool-reconciliation.md](../observability/stateful-incident-engine-and-level-triggered-pool-reconciliation.md): incident reconciler architecture.
