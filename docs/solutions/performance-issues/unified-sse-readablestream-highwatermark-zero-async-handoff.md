---
title: ReadableStream default highWaterMark of 1 breaks zero-wrap async stream handoffs via eager pull()
date: 2026-12-14
category: performance-issues
module: anthropic-sse-pipeline
problem_type: performance_issue
component: proxy
severity: high
applies_when:
  - Creating a ReadableStream whose chunks or lifecycle hooks are attached asynchronously by outer callers (StreamLifecycleHandle, claimReleasedStreamSource)
  - Collapsing stacked ReadableStream wrappers into a single-pass pipeline
  - Debugging missing ping rewrites, missed lifecycle callbacks, or pre-consumed first chunks under Bun
symptoms:
  - "claimReleasedStreamSource() returns null on a freshly returned stream because entry.used is already true"
  - "Outer StreamLifecycleHandle chunk transforms (e.g. ClaudeCodePingFrameRewriter) miss the first SSE frame or never run on fast responses"
  - "A unified ReadableStream fires terminal completion before downstream Response middleware finishes awaiting and attaching cleanup hooks"
root_cause: stream_backpressure_default
resolution_type: code_fix
related_components:
  - core
  - proxy
  - server
tags:
  - readablestream
  - highwatermark
  - sse
  - stream-lifecycle
  - async-handoff
  - bun
  - backpressure
---

# ReadableStream default `highWaterMark: 1` breaks zero-wrap async stream handoffs via eager `pull()`

## Problem

PR #1270 (`4ae25379`) collapsed Anthropic Messages SSE processing from up to 10 nested `ReadableStream` wrappers into a single stream (`createUnifiedAnthropicSseStream` in `packages/proxy/src/anthropic-sse-pipeline.ts`) composed with zero-wrap lifecycle hooks (`StreamLifecycleHandle` in `packages/core/src/stream-lifecycle.ts`) and direct preflight reader adoption (`claimReleasedStreamSource` in `packages/proxy/src/anthropic-semantic-preflight.ts`).

When constructing `new ReadableStream({ pull, cancel })` without an explicit queuing strategy, the WHATWG Streams spec (and Bun's implementation) defaults to `{ highWaterMark: 1 }`. At construction time, `controller.desiredSize` starts at `1 > 0`, so the runtime schedules an immediate `pull(controller)` on the microtask queue even though no consumer has started reading the stream yet.

## Symptoms

Across any `await` boundary between constructing the stream and returning the final `Response` to Bun's HTTP server, that eager `pull()` fires prematurely and creates cascading failures:

1. **Silent preflight handoff failure:** On `createReleasedStream`, an eager `pull()` flips `entry.used = true` before `createUnifiedAnthropicSseStream` calls `claimReleasedStreamSource(upstream)`. Adoption quietly returns `null`, falling back to an extra stream wrapper layer or reading past buffered chunks.
2. **Skipped chunk transforms:** `forwardToClient` constructs the unified stream before outer layers (`adaptAnthropicSsePingsForClaudeCode`, `finishPacing`, `trackDegradedResponseTerminal`, `holdBodyAdmissionLease`, `trackStreamForShutdown`, `managedIngress`) attach hooks to its `StreamLifecycleHandle`. If `pull()` runs while an `await` yields control, the first chunk is pulled and enqueued before the ping rewriter or transform is attached.
3. **Premature close / missed teardown:** On a short or cached-in-memory response, eager `pull()` can drain the entire body and settle lifecycle callbacks before outer callers register release hooks (e.g. body-admission lease or shutdown tracking).

## Solution

Pass `{ highWaterMark: 0 }` as the queuing strategy on every intermediate or handoff `ReadableStream` whose source may be adopted or whose lifecycle hooks are attached after construction:

```ts
const stream = new ReadableStream<Uint8Array>(
	{
		async pull(controller) {
			// Only executes once a real downstream reader requests a chunk.
		},
		cancel(reason) {
			return lifecycle.cancel(reason);
		},
	},
	{ highWaterMark: 0 },
);
```

Both `createReleasedStream` (`packages/proxy/src/anthropic-semantic-preflight.ts`) and `createUnifiedAnthropicSseStream` (`packages/proxy/src/anthropic-sse-pipeline.ts`) set `{ highWaterMark: 0 }`.

## Why This Works

With `highWaterMark: 0`, `controller.desiredSize` is `0` immediately after construction. The stream engine does not invoke `pull()` until a real consumer acquires a reader and calls `read()` (or `Bun.serve` begins pumping `Response.body` onto the socket). Every `async` wrapper in the response chain can attach transforms, completion callbacks, or adopt the underlying source cleanly without racing an unrequested background pull.

Throughput is unaffected on streaming responses because backpressure-driven reads from `Response.body` immediately request the next chunk as soon as the socket drains, while avoiding speculative buffering of an extra chunk before the response is even handed to the client.

## Prevention

- **Default to `{ highWaterMark: 0 }` on handoff streams.** Any `ReadableStream` registered in a side-table (`WeakMap` for `StreamLifecycleHandle`, `releasedStreamSources`, or generation-start readers) must set `{ highWaterMark: 0 }` so construction itself has zero I/O or mutation side effects.
- **Test with an `await` gap before consumption.** Unit tests for unified streams and lifecycle handles should yield at least one microtask/macrotask (`await Promise.resolve()` / `await Bun.sleep(0)`) between stream construction, hook attachment, and first `reader.read()` so an accidental reversion to default `highWaterMark: 1` fails loudly.
- **Keep chunk-transform buffering from stalling `pull()`.** When a `{ highWaterMark: 0 }` stream attaches a chunk transform that buffers an entire incoming chunk without emitting bytes, `pull()` must loop internally until at least one byte is enqueued or the upstream closes (see the `if (emitted) return;` loop in `packages/proxy/src/anthropic-sse-pipeline.ts`), otherwise a `highWaterMark: 0` stream would return from `pull()` with nothing enqueued and stall the reader.

## Related Docs & Issues

- #1265 / PR #1270 (`4ae25379`): unified Anthropic Messages SSE pipeline and `StreamLifecycleHandle`.
- [sse-translation-hot-path-and-benchmark-noise.md](sse-translation-hot-path-and-benchmark-noise.md): SSE hot-path parsing and benchmark methodology.
- [stream-reader-deadline-settlement-before-lock-release.md](stream-reader-deadline-settlement-before-lock-release.md): reader lock release and deadline ordering.
- [bun-1-4-stream-cancel-and-net-close-semantics.md](../workflow-issues/bun-1-4-stream-cancel-and-net-close-semantics.md): Bun 1.4 stream cancellation semantics.
