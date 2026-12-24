---
title: Replay a reset timing rule from the announcement through the rollout, and read arrival from snapshots
date: 2026-12-14
category: workflow-issues
module: codex-reset-timing
problem_type: workflow_issue
component: development_workflow
severity: medium
root_cause: incorrect_assumption
applies_when:
  - Choosing or changing a timing rule that reacts to an announced provider reset (waiting, cutoffs, lookaheads, grace periods)
  - Replaying recorded usage readings to judge a banked-reset or redemption policy
  - Measuring when a reset reached each login
symptoms:
  - A replay that starts at the announced deadline credits a short cutoff with saving a redemption
  - "usage_windows.closed_at and started_at disagree with the first low usage_snapshots reading by minutes"
related_components:
  - database
tags:
  - codex
  - banked-resets
  - reset-advisories
  - replay
  - usage-windows
  - usage-snapshots
  - rollout
---

# Replay a reset timing rule from the announcement through the rollout, and read arrival from snapshots

## Context

PR #1260 added a wait before automatic banked-reset use. It applied only when the announced refill was within an hour, and it resumed automatic use five minutes after the announced time. That rule was judged by replaying 18 recorded weekly readings against the auto-redeem service with synthetic credits and the network disabled. The replay's clock started at the announced deadline (2026-12-12 04:00 UTC) and covered about eight minutes. It reported 2 redemptions for immediate use and 1 for the five-minute rule, so the rule looked like it saved one.

It saved none. The operator reported that announced resets can take five hours or more to reach every login. Replaying all 2,126 weekly readings from the announcement (2026-12-11 21:00:18 UTC) through six hours after the deadline gave this result (per this session's replay, synthetic credits, no network):

| Rule | Redemptions | When |
|---|---:|---|
| Immediate | 2 | first poll after the announcement |
| One-hour lookahead, five-minute cutoff (#1260) | 2 | first poll after the announcement |
| Rollout-aware wait (#1262) | 0 | the logins found room 7.0 and 7.6 hours after their first reading in the window, having been full for days |

The short replay hid two separate defects, one at each end:

- **Start edge.** pro-primary and pro-secondary had been at 100% of their weekly limit since before the announcement. The one-hour lookahead did not hold a login exhausted seven hours before the deadline, so #1260 redeemed both at the first poll after the announcement. A replay that starts at the deadline never sees that stretch. Even 1,124 readings from the deadline to six hours after still showed the five-minute rule spending only one credit.
- **End edge.** The first low readings came 3 minutes after the deadline for pro-primary and pro-tertiary, and 38 minutes after it for pro-secondary. Within an eight-minute window, pro-secondary looked like a login that was never going to refill, so a redemption at +5 minutes looked necessary. The 1,124-reading replay shows that same request 305 s after the login's first full reading in that window, on a login that found room on its own 2,233 s after that reading.

PR #1262 replaced the rule. A wait-opted login now conserves its credit from the first current, matching announcement until a fresh poll of that login shows room. The wait ends at `rolloutEnd` in `packages/core/src/reset-timing.ts`, the earlier of the notice expiry and the announced time plus `ROLLOUT_WINDOW_MS` (24 hours), or sooner when a banked credit would expire first. The test "protects a seven-hour lead and a 5h45 rollout across stale, unavailable and missing feeds" in `packages/http-api/src/services/__tests__/codex-auto-redeem.test.ts` pins both edges. The five-minute constant still in `reset-timing.ts`, `CREDIT_EXPIRY_MARGIN`, protects credits near expiry. It is not the retired cutoff.

## Guidance

**Bound the replay by the policy's lifetime, not by the event.** Start at the announcement's publication, or earlier if logins were already exhausted then, and end at `rolloutEnd`. When the data stops sooner, say so, and treat a login still full at the end as unknown, not as one that will never refill. Count the readings in the window and state the bounds with the result.

**Replay each login separately.** Refills were first observed at the three logins 3, 3 and 38 minutes after the deadline in the one event measured. One login refilling does not show that the others will, and a rule judged on the first one to refill will misjudge the slowest.

**Include a late and a missing refill.** A reset arriving hours after the deadline, and one that never arrives, test the two failure directions: spending too early and waiting forever. The #1262 test covers a 5h45 arrival. In the session's replay, a login whose refill never came was still full six hours after the deadline under the rollout-aware rule. That cost in availability is why the on-demand option exists.

**Bound arrival from above with `usage_snapshots` and `started_at`, never with `closed_at`.** No stored field records the moment a reset arrived. The first weekly reading where utilization drops or `resets_at` jumps to a new cluster is late by at most one poll interval:

```sql
SELECT account_id, timestamp, utilization, resets_at,
       LAG(utilization) OVER (PARTITION BY account_id ORDER BY timestamp) AS prev
FROM usage_snapshots
WHERE window_key = 'seven_day' AND timestamp BETWEEN :announced_at AND :rollout_end;
```

For a login used soon after its refill, the new ledger window's `started_at` can be the earlier bound. It is normally `resets_at` minus seven days, and the provider anchors `resets_at` at the first use after the refill. On December 11, pro-tertiary's new window started at 04:01:47, its 04:01:58 reading still showed 41% on the old window, and its first low reading came at 04:03:28. For pro-primary and pro-secondary, which sat idle after their refills, `started_at` came 5 and 15 minutes after the first low reading. Take the earlier of the two bounds.

`closed_at` comes later than both:

- After a refill, an idle login reports 0% with `resets_at` equal to poll time plus seven days, sliding with every poll. `isAnchoredWeeklyWindow` in `packages/http-api/src/services/usage-window-ledger.ts` skips those readings ("Idle accounts can report 0% with a sliding poll time + 7 days instead of a real anchor"), so the ledger cannot see a refilled but unused login until its first use.
- `closed_at` on the old window is the poll that let the ledger observe the new one. On December 11 it came 1, 8 and 18 minutes after the first low reading (pro-tertiary, pro-primary, pro-secondary).

## Why This Matters

A timing constant justified by a replay that ends too early, or starts too late, gets merged with evidence that seems to support it. #1260 passed its tests and its replay. In the full replay it spent both synthetic credits seven hours before refills that arrived on their own. It was corrected before deployment only because the operator knew rollouts run for hours. Deployed as merged, it would have done the same at the next announcement to any login opted into waiting that was exhausted more than an hour before the announced time or refilled more than five minutes after it.

The ledger trap catches the same work from the other side. A rollout measured from `closed_at` reports refill delays of 5, 11 and 56 minutes for an event whose first observed delays were 3, 3 and 38. A cutoff fitted to the ledger would sit later than the data supports for the fast logins and still miss the slow one.

## When to Apply

- Choosing or changing any timing around an announced provider reset: waits, cutoffs, lookaheads, grace periods, or a new provider's bonus resets.
- Replaying stored readings to compare redemption policies.
- Reporting when a reset reached each login, or how long a rollout took.

## Examples

**Before:** "18 readings from 04:00 UTC: immediate 2 redemptions, five-minute rule 1, so the rule avoids one."

**After:** "2,126 weekly readings from the announcement (21:00:18 UTC) to deadline + 6 h, three logins, synthetic credits, no network. Immediate 2, five-minute rule 2 (both at the first poll after the announcement), rollout-aware 0. First observed arrival (first low snapshot, within one poll): +3, +3 and +38 min. Not covered: a refill later than six hours."

Related: [validate provider logic against live payloads](../validate-against-live-payloads.md) applies the same rule to fixtures, and [a banked-reset gate built on an inferred vendor field](../integration-issues/codex-banked-reset-gated-on-an-inferred-field.md) is an earlier banked-reset rule set from one capture of three accounts.
