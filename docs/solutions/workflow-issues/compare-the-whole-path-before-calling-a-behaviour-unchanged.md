---
title: Compare the whole path on the old and new build before calling a behaviour unchanged
date: 2026-12-21
category: workflow-issues
module: agy-adapter
problem_type: workflow_issue
component: development_workflow
severity: medium
applies_when:
  - "Writing \"reads the same on main\", \"unchanged\" or \"known limit, not new\" in a pull request"
  - A change edits a shared helper and also a caller that filtered text before or after calling it
  - A before/after check ran the helper alone
  - Repeating an earlier pull request's "same as main" while production runs an older build
symptoms:
  - A pull request listed a behaviour as an old limit while the change had introduced it at the caller
  - The shared function printed the same output on both builds, and the caller did not
root_cause: incorrect_assumption
resolution_type: workflow_improvement
related_components:
  - proxy
tags:
  - before-after-comparison
  - unchanged-behaviour
  - known-limits
  - shared-helper
  - caller-side-filter
  - system-reminder
  - agy-adapter
---

# Compare the whole path on the old and new build before calling a behaviour unchanged

## Context

PR #1315 stopped the agy adapter from cutting a typed message off at an unclosed `<system-reminder>` mention. Its description listed this under "Known limits. The first two read the same on main":

> A block whose own text has a line holding only the closing tag ends there; what follows it in the block stays.

That was true of the shared strip function, `stripSystemReminders` in `packages/core/src/claude-code-wire.ts`, and false of the adapter that calls it. Before #1315, `humanParts` in `packages/agy-adapter/src/request.ts` also threw away any user text block that began with the opening tag. A reminder that was a block of its own never reached the agent, whatever its own text held. #1315 removed that filter for a good reason: it also dropped typed messages that began with the tag. On main, from then until #1320, the text after such a line would have reached the agent as if the person had typed it.

So the sentence that told reviewers a behaviour was old described one the change had introduced. PR #1319 then repeated it ("All three same as main"). By that time it was true of main, because #1315 had merged, and still false of the build that was running. A later review compared the adapter itself, and PR #1320 restored the old result for a block laid out as one reminder: its first line the opening tag alone, its last line the closing tag alone. No build from in between was deployed. The layouts still open are split between #1320's description ("Still open, as on main") and issue #1318.

## Guidance

Before writing that a behaviour is unchanged, run the same input through the path production runs, on the old build and on the new one, and compare what comes out of the end.

1. **Start at the function the program calls**, not at the helper that holds the logic. For the newest message, `adapter.ts` calls `newestHuman`, which calls `humanParts`. Which strip runs below that depends on the block, and has changed since #1315.
2. **Name the old build, and choose it by the claim.** "Same as main" needs the merge base. "Nothing changes for people using it" needs the deployed build, which can be older than main because merging never deploys here. The two disagree when an earlier change that is merged and not deployed brought the behaviour in, as #1319 shows. The Router's `/health` reports its `git_sha`. The adapter keeps the build it started with, and its launcher logs that build's path on its `run-agy-adapter:` line (see [the adapter's guide](../../antigravity-adapter.md)).
3. **Choose inputs from what the change took out of the callers.** A filter, guard or early return that a caller loses may have been hiding the helper's limit. Feed it the input that used to stop there.
4. **When the outputs differ, read the lines that differ.** A count of differing outputs, or a longer or shorter length, does not say whether typed words were lost or machine text got through.

If only the helper was compared, say so: "the strip function reads the same on main; the adapter was not compared".

## Why This Matters

"Same as before" is the claim that tells a reviewer not to look, so a wrong one hides the defect it describes.

Reading the diff is unlikely to settle it. The helper's limit was old, and the caller's filter was removed for a sound reason. The defect exists only where the two meet, and running the whole path on the input the filter used to stop shows it.

## When to Apply

- A change touches a shared helper and any of its callers.
- A pull request, issue or comment is about to list a limit as already there, or to repeat that from an earlier pull request.

Comparing the helper alone is enough when its output is identical on the inputs its callers really pass, and no caller changed.

## Examples

One reminder whose own text holds a line with only the closing tag, then a block of typed words:

```ts
// probe.ts: bun probe.ts <absolute path of a checkout>
const root = process.argv[2];
const { newestHuman } = await import(
	`${root}/packages/agy-adapter/src/request.ts`
);
const { stripSystemReminders } = await import(
	`${root}/packages/core/src/claude-code-wire.ts`
);
const reminder = [
	"<system-reminder>",
	"Contents of notes.md:",
	"</system-reminder>",
	"a line from the file",
	"</system-reminder>",
].join("\n");
const content = [reminder, "typed words"].map((text) => ({ type: "text", text }));
console.log(JSON.stringify(stripSystemReminders(reminder)));
console.log(JSON.stringify(newestHuman([{ role: "user", content }]).parts));
```

Output on three checkouts, run on 2026-12-21:

| Checkout | `stripSystemReminders` | `newestHuman(...).parts` |
|---|---|---|
| The commit before #1315 | `"\na line from the file\n</system-reminder>"` | `["typed words"]` |
| #1315 as merged | the same | `["a line from the file\n</system-reminder>","typed words"]` |
| main on that date, which holds #1320 | the same | `["typed words"]` |

The middle column is the comparison behind "reads the same on main". The right-hand column is what the adapter takes as the person's words.

For the old build, `git archive <sha> | tar -x -C <empty scratch folder>` gives a checkout without registering a worktree. Run `bun install --frozen-lockfile --ignore-scripts` in it first.

PR #1320 did the same comparison on made-up texts: every sequence of up to nine tokens (the two tags, a word, a line break, a space), on the code before #1315, on main as it was before #1320, and on the fix. Among texts laid out as one reminder, main let through a word that the older code dropped on 247 texts at the adapter, and the fix on none.

## Related

- [Verify a capacity-exhausted provider lane by running the deployed and previous binaries side by side against a mock upstream](verify-capacity-exhausted-provider-lane-fixes-against-a-mock-upstream.md): two whole binaries on the same requests, for a provider lane.
- [Per-unit green gates hide cross-unit regressions](per-unit-gates-hide-cross-unit-regressions.md): compares failing suites against a baseline checkout, where this compares outputs.
- Issue #1318: limits of reminder stripping left after #1319.
