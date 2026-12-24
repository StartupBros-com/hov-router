---
title: Stateful Incident Engine, level-triggered pool reconciliation, and cold-cache startup grace
date: 2026-12-10
category: observability
module: incidents
problem_type: best_practice
component: observability
severity: high
symptoms:
  - "97% of /alerts entries and 98% of Discord alert posts were unactionable noise or hourly repeats (cache reuse flaps, per-account 5h/7d ceilings, hourly auth_failure and unknown_model re-fires, early_reset value-drop false alarms)"
  - "Genuine outages already tracked by /health (pool exhaustion, upstream unreachability, SQLite corruption, full disk, unhealthy async writer) never paged"
  - "Usage-capped pools reported 'No automatic recovery time is known' even though usageCache held future resets_at timestamps"
  - "Backend handoffs and restarts falsely auto-resolved open pool.exhausted incidents during the first ~30s while in-memory usageCache was still warming up"
root_cause: architecture_and_state_lifecycle
resolution_type: code_fix
applies_when:
  - Adding or modifying incident rules, reconciler probes, or webhook notification behavior
  - Debugging pool.exhausted ETAs, /health next_available_at, or alert churn across restarts and backend-only handoffs
  - Investigating repeated OAuth auth_failure incidents on already-paused accounts
tags:
  - incidents
  - alerts
  - observability
  - discord
  - pool-exhausted
  - usage-cache
  - sqlite
  - reconciliation
---

# Stateful Incident Engine, level-triggered pool reconciliation, and cold-cache startup grace

## Problem

HoV Router's legacy alert pipeline (`packages/http-api/src/services/alerts.ts` and `cache-health.ts`) operated as an append-only event log gated by clock-hour cooldown buckets and a flat `alert_webhook_types` allowlist. A 30-day live audit of production SQLite and Discord delivery showed that 97.2% of `/alerts` rows and 98.2% of Discord posts were noise or hourly repeats, while critical runtime and pool faults already computed for `/health` had no alerting path at all.

After replacing that pipeline with a stateful SQLite **Incident Engine** (PR #1204, `#1202`), two real production edge cases surfaced immediately on live traffic and were resolved in follow-up PRs (#1210 / `#1208` and #1212 / `#1211`):

1. **Missing usage-window recovery ETAs:** `pool.exhausted` reported `"No automatic recovery time is known."` when all active accounts were capped by `seven_day` / `five_hour` / `credits` limits rather than HTTP cooldowns.
2. **Cold-cache false auto-resolve across restarts:** right after a backend handoff or restart, open `pool.exhausted` incidents resolved for ~30 seconds because in-memory `usageCache` started empty and made unpolled accounts appear routable until their first usage polls completed.

## Root Causes

1. **Event-log model vs. standing state:** Appending rows per cooldown hour turns every standing failure into hourly spam and breaks across restarts because in-memory episodes are lost.
2. **Auth re-alert loop:** `AccountRepository.flagRequiresReauthIfTokenMatches` updated `requires_reauth = 1` without checking `AND COALESCE(requires_reauth, 0) = 0`, and `refreshPollingAccessToken` kept refreshing accounts already flagged `requires_reauth = 1` every 90 seconds.
3. **Cooldown-only recovery math in `computePoolStatus()`:** `packages/http-api/src/handlers/health.ts` computed `pool.next_available_at` solely from `rate_limited_until`, ignoring `usage.resetMs` on usage-exhausted accounts. Separately, synthesizing a fake `rate_limited_until = nowMs + 60_000` for lapsed HTTP 402 or org-refused accounts could fabricate a bogus +60s recovery ETA.
4. **Unpolled telemetry treated as healthy on cold start:** Before a usage-tracked provider finishes its first poll after startup, `usageCache.get(account.id)` returns `null`. `isAccountAvailable(account, now, undefined)` intentionally fails open for routing when telemetry is absent, so a naive level-triggered reconciler interprets `pool.routable > 0` during the first ~30 seconds after restart as pool recovery and closes the persisted `pool.exhausted` incident.

## Solution

### 1. Durable Incident Engine & Three Planes (PR #1204)

- **Schema (`packages/database/src/migrations.ts`):** Created `incidents` with partial unique index `idx_incidents_active_fingerprint ON incidents(fingerprint) WHERE status IN ('pending', 'open')` and dropped legacy `cache_health_state`. It dropped the old `alerts` table too; a later fix, before 9.0.0 was released, keeps that table, unread, so an upgrade does not delete history. Concurrent observations and process restarts converge onto one row per standing condition.
- **Declarative registry (`packages/http-api/src/services/incidents/registry.ts`):** 24 rules split across three explicit tiers — **`page`** (15 urgent/actionable rules driving `/alerts` Active, the sidebar badge `counts.attention`, and Discord), **`advisory`** (6 catalog/maintenance rules shown in Advisories only, never paging Discord or incrementing the badge), and **`off`** (3 opt-in budget guards that auto-activate when configured `> 0`). Overridden sparsely via `alert_rule_overrides` / `ALERT_RULE_OVERRIDES`; retired legacy config keys stay inert on disk.
- **Noise controls (`engine.ts`, `reconciler.ts`, `discord.ts`):**
  - Hold-down (`pending -> open`): `pool.exhausted` (5m), `upstream.unreachable` (2m), `runtime.writer_unhealthy` (1m).
  - Provider-level inhibition: active `upstream.unreachable:<provider>` inhibits per-account pages for that provider.
  - Blast-radius severity: account faults open as `warning` while sibling accounts still serve and escalate to `critical` when 0 routable accounts remain.
  - Live-updating Discord embeds: `POST ?wait=true` stores `discord_message_id` and edits in place via `PATCH` on escalation or resolution, with 3-attempt bounded retry honoring `Retry-After` and surfacing failures in `webhook.lastError`.
- **Root-cause auth fixes:** `flagRequiresReauthIfTokenMatches` (`packages/database/src/repositories/account.repository.ts`) guards on `AND COALESCE(requires_reauth, 0) = 0`; `refreshPollingAccessToken` (`apps/server/src/server.ts`) skips refresh while `requires_reauth` is true.

### 2. Per-Account Blocker Recovery Math (PR #1210)

In `computePoolStatus()` (`packages/http-api/src/handlers/health.ts`):

- For each unpaused account blocked by an active cooldown (`rate_limited_until >= now`) and/or usage exhaustion (`isUsageExhausted(usage.utilization, usage.resetMs, now)`):
  - If usage-exhausted with `usage.resetMs === null`, that account has no known automatic recovery ETA (skip it rather than letting a shorter cooldown masquerade as recovery).
  - Otherwise, the account's recovery time is `Math.max(rateLimitMs, usageResetMs)` when both apply, or whichever blocker is present.
- The pool's `next_available_at` is the minimum recovery time across those accounts.
- In `IncidentReconciler.reconcileAccountsAndPools()` (`reconciler.ts`), lapsed `payment` or `refused` accounts without a live cooldown are marked `paused: true` on the local copy passed to `computePoolStatus()` rather than mutating `rate_limited_until`, so they never fabricate a fake ETA while still appearing in `activePoolSize` and `causes`.

### 3. Cold-Cache Startup Grace for `pool.exhausted` (PR #1212)

- Added optional `deferredResolveFingerprints?: ReadonlySet<string>` to `IncidentEngine.reconcileRule()` (`engine.ts`) so telemetry that is still warming up can suppress auto-close without blocking active observations.
- In `IncidentReconciler` (`reconciler.ts`), during the first `poolResolveGraceMs` (`90_000` ms) after startup (`0 <= nowMs - startedAtMs < poolResolveGraceMs`), if `supportsUsageTracking(provider)` is true and `nonManuallyPaused > 0 && pool.routable > 0`:
  - Check whether any active account is **confirmed routable**: either `isCodexCreditDrainActive(account, nowMs) && isAccountAvailable(account, nowMs)`, or `getUsageInfo(account) !== null && isAccountAvailable(account, nowMs, usage)`.
  - If none is confirmed yet, add `pool.exhausted:<provider>` to `deferredResolveFingerprints`.
- Result:
  - Open `pool.exhausted` incidents survive restarts and backend-only handoffs with zero false resolve/reopen churn and the same `discord_message_id`.
  - Genuine recoveries still resolve immediately (within seconds, as soon as the first healthy usage poll lands) without waiting 90s.
  - Non-usage-tracked providers (`!supportsUsageTracking`) resolve immediately, and the 90s cap prevents a broken usage poller from pinning `pool.exhausted` open indefinitely.

## Prevention & Invariants

When extending the Incident Engine or adding new rules:

1. **Default to `advisory`, never `page`, for catalog drift or maintenance items.** Reserve `page` strictly for active service degradation or operator-blocking faults.
2. **Never add per-account utilization percentage alerts.** Individual accounts hitting 50–100% is normal pooled load balancing; only whole-pool exhaustion (`pool.exhausted`) is actionable.
3. **Always gate level-triggered auto-resolve on cold-start readiness when the signal depends on an in-memory cache.** Passing `deferredResolveFingerprints` with both a positive confirmation predicate and a bounded wall-clock fail-safe avoids both false resolves and stuck incidents.
4. **Never synthesize fake timestamps to coerce a classifier.** Mutating `rate_limited_until` to exclude an account leaks into `next_available_at` and user-facing summaries; pass a separate view or explicit predicate instead.
5. **Preserve `startedAtMs` across probe wiring.** `IncidentService.setProbes()` rebuilds `IncidentReconciler`; always pass `startedAtMs` and `poolResolveGraceMs` through so startup grace stays anchored to process start.

## Related

- PRs: [#1204](https://github.com/StartupBros-com/hov-router/pull/1204) (Incident Engine), [#1210](https://github.com/StartupBros-com/hov-router/pull/1210) (usage-window reset ETA), [#1212](https://github.com/StartupBros-com/hov-router/pull/1212) (cold-cache startup grace)
- Issues: [#1202](https://github.com/StartupBros-com/hov-router/issues/1202), [#1208](https://github.com/StartupBros-com/hov-router/issues/1208), [#1211](https://github.com/StartupBros-com/hov-router/issues/1211)
- Reference docs: [docs/configuration.md](../../configuration.md#alerts), [docs/api-http.md](../../api-http.md#alerts-and-incidents), [docs/hov-router-migration.md](../../hov-router-migration.md#stateful-incident-engine)
- Related solutions: [diagnose-new-model-cache-alerts-by-context-mix-and-sample-support.md](diagnose-new-model-cache-alerts-by-context-mix-and-sample-support.md), [new-claude-model-drift-alert-means-bundled-catalog-lag.md](../integration-issues/new-claude-model-drift-alert-means-bundled-catalog-lag.md)
