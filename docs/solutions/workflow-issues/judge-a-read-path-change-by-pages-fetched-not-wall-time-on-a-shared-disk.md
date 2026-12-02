---
title: Judge a SQLite read-path change by pages fetched, not wall time, while the host's disk is shared
date: 2026-11-30
category: workflow-issues
module: deploy-measurement-provenance
problem_type: workflow_issue
component: development_workflow
severity: medium
applies_when:
  - Measuring a production read path before and after a change such as an index, a query plan or a moved read
  - Timing a production scan or a hov-router --build-indexes run against a cap
  - The router's host shares its disk with other workloads such as agent sessions, benchmarks or builds
  - Judging from the public value feed or the slow-SQL log whether a read-path change fixed slow builds
symptoms:
  - A before/after wall-time ratio far larger than the change can explain
  - The same statements on the same plan run 177 times faster on another day
  - A second back-to-back read of the database file is nearly as slow as the first
  - A slow log that went quiet after a fix logs a slow line again once the host's load returns
root_cause: measurement_methodology
resolution_type: workflow_improvement
related_components:
  - database
  - infrastructure
tags: [psi, page-cache-misses, sqlite-stats, before-after, co-tenant-disk, covering-index, build-indexes, measurement-provenance]
---

# Judge a SQLite read-path change by pages fetched, not wall time, while the host's disk is shared

## Context

Production runs on a WSL2 host that it shares with other agent workloads. On 2026-11-29, another session's retrieval benchmark held host IO pressure (`some avg60` in `/proc/pressure/io`) at 64–78% for hours. In that window, #959 item 2 (PR #1073) added the covering index `idx_requests_account_valuation` for usage-window valuation, and its acceptance needed production numbers from before and after the build.

The "before" was taken under that load. Sixteen statements shaped like `aggregateTokensByModel` (`packages/database/src/repositories/request.repository.ts`), covering 8 open usage windows with a fixed upper bound, took 12.8 s. The "after" came the next morning, once the load had stopped, and the same statements took 17 ms. Reported as is, that credits the index with a win of roughly 750 times. A replay of the old-plan statements on the calm disk, run just before the build, took 72 ms. Most of the 12.8 s was the disk.

The same load held up the build itself. A fit test estimated the production `--build-indexes` run at about 48 s, against the approved cap of 30 s, so it waited until the next morning. When it finally ran on a calm disk, it held the write lock for 1.9 s.

## Guidance

**1. Count pages fetched, not time.** Run the statements on a fresh read-only `sqlite3` connection with `.stats on`. The shell prints `Page cache misses` after each statement, and their sum is the number of pages the statements had to fetch from the OS, whether or not the OS page cache held them. A new process starts with an empty SQLite page cache, so the count does not depend on what ran before it. Keep the connection's `cache_size` the same across runs: with the shell's small default cache, a statement can fetch a page again after evicting it, so the count measures pages fetched, not distinct pages.

```bash
{ echo ".stats on"; cat statements.sql; } > stats.sql
sqlite3 -readonly ~/.config/hov-router/hov-router.db < stats.sql > stats-before.out
grep -F 'Page cache misses' stats-before.out | awk '{s+=$NF} END{print s}'
```

This is the SQLite analogue of the per-thread `syscr` count in [verify-worker-thread-lanes-by-per-thread-syscr.md](verify-worker-thread-lanes-by-per-thread-syscr.md). It counts the work requested, which the cache cannot hide.

**2. Replay one saved statement file.** Generate the statements once, with literal account IDs, window starts and a fixed upper bound, and save them. Replay that same file for every run. Then a window that opens or closes between runs, or rows that arrive after the bound, cannot show up as a difference, and the result lines from two runs can be compared byte for byte with `cmp` as the parity check.

**3. Record the host's state beside every timed number.** Note `some avg60` from `/proc/pressure/io`, and check whether the OS cache holds the file: read it twice back to back (`cat db > /dev/null`) and time the second read. On this host, the 4.0 GB database re-read in 0.4–1.6 s on a calm disk and in 19.3 s under the benchmark's churn. Under load the cache does not keep the file, so warming it first does not help.

**4. Take before and after under the same host state.** When the "before" was taken under load, replay the old plan again under the after's conditions before you make the change. Once the index exists, the planner no longer picks the old plan, so this has to happen before the build.

**5. Size a production scan or index build from the disk as well as from traffic.** The `--build-indexes` section of [docs/cli.md](../../cli.md) sizes the cap from the writer's queue limits. How long the build runs depends on the disk:
- **The fit test:** copy the indexed columns into a scratch database with `ATTACH 'file:<db>?mode=ro'` and `CREATE TABLE … AS SELECT`, then run `CREATE INDEX` on the copy with the production connection settings. Delete the copy afterwards, because it holds production data. Under saturation this estimated 48 s for 1,075,191 rows (a 37.3 s scan plus a 10.6 s index build), about 45 µs per row.
- **The real build:** on a calm disk it took 1.9 s, about 1.8 µs per row.

The comment on `STARTUP_INDEX_BUILD_MAX_ROWS` in `packages/database/src/performance-indexes.ts` records the same 45 µs-per-row worst case from a 251,019-row copy.

Before a capped run, check the re-read time and that the writer queue is empty (`runtime.asyncWriter.metadataQueuedJobs` in `/health`). Don't plan around the co-tenant finishing: a three-hour wait for its load to end timed out, and the load stopped later on its own.

**6. Judge a fix's effect on the feed under the same host state, in both directions.** A quiet log on a calm disk doesn't show that a fix worked, and one slow build under load doesn't show that it failed.
- **The quiet log:** between 22:58Z and 06:23Z overnight, before the index and under saturation, the public value feed logged 40 builds of 60 s or more. The longest took 627 s and 25 were rejected. `Public subscription value unavailable` logged the `request_deadline` reason 8 times. Only a request that waited out its 4 s raises that reason, and each reason logs at most once a minute, so this counts minutes with a deadline 503, not 503s. The feed's other `unavailable` lines are also logged when a build fails, timer builds included, so they don't count clients. The slow builds stopped at 06:23:50Z, half an hour before the index existed, as the disk calmed. So the quiet log after the build said nothing about the index.
- **The single slow build:** at 07:17:33Z, as IO pressure rose again and a deploy handed off, a build took 60.8 s with the index in place. On its own, that looked like the index hadn't helped the feed.
- **The comparison that says something:** use reads the change can't affect as the control for host state.
  - Load came back mainly in two stretches, about 07:16–07:56Z and 14:18–15:08Z.
  - The alert predictor's `usage_snapshots` read and the session-totals read logged as slow about as often in both periods (130 lines overnight, 144 since), and were as slow as overnight or slower. Since the index, 18 of them took 30 s or more, the longest 118 s. Overnight it was 11, the longest 103 s.
  - Yet the feed logged only 4 builds of 60 s or more (60.8–76.1 s, none rejected), and `request_deadline` once.
  - Compare reads that logged about as often. The cache-health scan took 30 s or more 7 times since the index and never overnight, but it logged as slow 68 times against 9.
  - The control is mixed. The two external-usage reads on the bulk lane went the other way: 4 of them took 30 s or more overnight, none since. Sampled PSI was lower than overnight, 43–56% at 07:27–07:43Z. The host states are comparable but not matched, so the index probably helped the feed, by an amount this data can't measure (#959, 2026-11-30 comments).
- **When the remaining slow builds landed:**
  - The feed's closed-window list (`listWindows` in `usage-windows.repository.ts`) runs on the interactive reader lane, and its valuation runs on the bulk lane. A lane runs one read at a time, and a queued read waits up to 120 s before it fails as busy.
  - Each of the 4 builds landed within 0.4 s of a long read finishing on one of those lanes. The 07:17:33Z build, for example, landed 94 ms after a 62.5 s `getSessionStats` read (`stats.repository.ts`) on the interactive lane. The other three landed just after the alert predictor read, the cache-health scan or external-usage reads finished on the bulk lane.
  - None of their valuation statements logged as slow.
  - Builds of this length don't reach clients. By the comment on `SLOW_BUILD_MS`, a gap opens only when two consecutive builds plus the 45 s wait pass `MAX_AGE_MS` (240 s).
- **Long reads with no slow build:** some reads of 60 s or more left no slow build. A hold pushes a build past 60 s only when it starts close to that build. Also, a new process serves the feed cold until its first request, because nothing warms it at startup.
- **What the log can't show:** a typical build. `runBuild` in `packages/http-api/src/handlers/public-subscription-value.ts` logs at warn level only when a build takes `SLOW_BUILD_MS` (60 s) or longer, and production's app log keeps warnings only.
- **Measure a typical build from the feed itself:** each body's `generatedAt` is the time its build started (`generatedAt: at` in `refresh`), and the timer re-arms when a build lands (`armAhead(entry, landedAt)`). It fires `CACHE_MS - REBUILD_LEAD_MS`, or 45 s, later, unless the body expires sooner: `expiresAt` is the earlier of `generatedAt` plus `MAX_AGE_MS` (240 s) and an open window's reset. So, away from a window reset and for builds under about three minutes, the gap between consecutive `generatedAt` values, minus 45 s, is the earlier build's duration.

## Why This Matters

On this host, a wall-time number measures the co-tenant as much as the code. The router read under 1% of the host disk's bytes over the 44 hours that #1074 records, so its own SQL is a small part of what the disk is doing.

A comparison taken across host states would have credited the index with a win of roughly 750 times. A quiet log on a calm disk would have credited it with fixing the feed, and one slow build under load would have denied it any effect there. The fair comparison on a warm cache was about four times (72 ms to 17 ms). Pages fetched fell 61 times (53,687 to 881), and that is the number that predicts behaviour once the cache goes cold.

A wrong number written into an issue or a doc then becomes the justification for the next decision. That is the failure class of [verify-fix-ancestry-before-citing-a-measured-rate.md](verify-fix-ancestry-before-citing-a-measured-rate.md), along a second dimension: the host state the number was taken under, alongside the build.

## When to Apply

- Any before/after measurement of a production SQLite read path on this host.
- Any timed production scan, `CREATE INDEX` or `VACUUM` with a cap or a lock budget.
- Any claim that a change "fixed" slow reads when the evidence is a quiet log after the change.

## Examples

| Measurement | Saturated disk (2026-11-29) | Calm disk, old plan (2026-11-30) | Calm disk, with the index |
|---|---|---|---|
| 16 valuation statements, wall time | 12.8 s | 72 ms | 17 ms |
| Pages fetched (`.stats on` page-cache misses) | not measured (same plan as the next column) | 53,687 | 881 |
| Back-to-back second read of the 4.0 GB file | 19.3 s | 0.4–1.6 s | |
| `--build-indexes` write lock | about 48 s (fit-test estimate) | | 1.9 s |
| Feed builds of 60 s or more in the app log | 40 overnight (25 rejected), the last at 06:23:50Z | none from 06:23:50Z to the build | none in the 23 minutes before pressure returned |

With the index and under load again (the two stretches in guidance 6), the feed logged 4 builds of 60 s or more (longest 76 s, none rejected) and one `request_deadline` line, against 8 overnight.

The results of the before and after replays were byte-identical (109 lines). #959's 2026-11-30 comments have the full run and the comparison under load.

## Related

- [read-event-loop-stall-host-fields-before-blaming-sql.md](../performance-issues/read-event-loop-stall-host-fields-before-blaming-sql.md): the same host cause, read from stall lines after the fact.
- [sqlite-planner-tie-between-low-cardinality-and-account-index.md](../performance-issues/sqlite-planner-tie-between-low-cardinality-and-account-index.md): the earlier plan fix for the same valuation statements.
- [polled-endpoint-waiting-on-an-unbounded-read-dies-on-a-slow-disk.md](../performance-issues/polled-endpoint-waiting-on-an-unbounded-read-dies-on-a-slow-disk.md): a read on a saturated disk that no index would have fixed.
- [sse-translation-hot-path-and-benchmark-noise.md](../performance-issues/sse-translation-hot-path-and-benchmark-noise.md): the CPU-benchmark version of the same noise.
- [judge-a-startup-fix-per-start-class-and-tie-journal-lines-to-their-backend-pid.md](judge-a-startup-fix-per-start-class-and-tie-journal-lines-to-their-backend-pid.md): split by condition before comparing counts.
- #959 (item 2), PR #1073 (the index), #1076 (the build decision), #710 (where the valuation cost was first found).
