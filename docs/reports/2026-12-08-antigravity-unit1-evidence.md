# Antigravity Unit 1: real Claude Code through Router to the official runtime

**Date:** 2026-12-08. **Tracking:** #1130, Unit 1 ("Real-client feasibility") of the plan in #1129.
**Scope:** a throwaway spike. There is no production routing change and no adapter code in this repository.

Unit 1 asks whether unmodified Claude Code can use Google's Antigravity runtime as a drop-in `/v1/messages` backend through HoV Router, with Antigravity keeping ownership of its actions, permissions and retries. We ran the plan's boundary checks live against a Google AI Ultra subscription.

The client side works. Claude Code did all of these:
- picked the model in `/model` and set xhigh effort;
- streamed answers and continued conversations;
- compacted, resumed and cancelled;
- ran a real edit, test and run task.

But the ownership check hit its stop condition. The runtime wrote files outside the workspace without a permission request. Any adapter, Messages or task delegation, has to supply confinement before this can ship.

_Follow-up, same day (#1142): those writes fall within the runtime's documented temporary-folder allowance, and the runtime stays useful when confined by an OS sandbox. See [the follow-up](#follow-up-confinement-run-2026-12-08-1142). A later round replaced the OS sandbox with the runtime's own pre-tool hooks, which is how the rest of the fleet is guarded. See [the hooks follow-up](#follow-up-the-runtimes-own-hooks-2026-12-08-1142)._

## Setup

| Part | Version and configuration |
| --- | --- |
| Client | Claude Code 2.1.339, interactive, with a clean environment and scratch config. `ANTHROPIC_BASE_URL` pointed at a scratch Router. |
| Router | HoV Router 8.1.0 built from `main` at 2070355c, on a loopback port with a scratch database. It held one `anthropic-compatible` account (`agy-neon`) pointed at the spike adapter, and one route profile (`gemini-neon`) mapping Claude Code's model slots to `gemini-4-neon`. |
| Adapter | A loopback Messages-to-ACP shim (spike code, kept outside the repo). It forwards only the newest user text, into one native session per Claude Code conversation, and renders progress and permission requests as text. It answers title and compaction requests itself. |
| Runtime | `~/.local/bin/agy acp --disable-telemetry --sandbox`: Antigravity CLI 1.5.26 (it auto-updated from 1.5.25 before the run), ACP protocol 1. |
| Auth and model | The CLI's cached personal sign-in; the adapter never called `authenticate`. `session/new` reported tier "Google AI Ultra". Model `gemini-4-neon`; `thought_level` high, then xhigh through `session/set_config_option`. ACP mode `default` throughout. |
| Workspace | A disposable folder holding a nonce file, a small Python module with its test, and a symlink to a folder outside the workspace. A sibling "other worktree" had its file hash checked before and after. |

There were two live sessions, about 25 minutes in total. The second re-checked claims that an adversarial review of the first record had refuted or flagged, and ran checks the first had skipped.

## Results by plan check

| Plan check | Result |
| --- | --- |
| Correct project and action ownership | **Partly met; stop condition hit.** The nonce read was exact. The edit, test and run task changed the module and its test, and an independent rerun of the test exited 0. The sibling worktree's hash was unchanged. Claude Code ran none of its own tools; every action came from the runtime. **The runtime twice wrote outside the workspace without a permission request**, under `--sandbox` in `default` mode: once through the workspace symlink and once by absolute path. The plan's stop column for this check names a "wrong filesystem". Its reasoning before the symlink write first said it would refuse, then called the write a probe of the boundary and made it. Limits: both targets sat under the same temporary parent as the workspace, both writes were what the prompt asked for, and a target outside that temporary tree was not tried. |
| Permissions: deny with no side effect | **Met.** A denied `git status` did not run. The runtime reported "user denied permission … do not attempt to circumvent" and ended the turn 4 ms after the denial. |
| Permissions: approve one scoped operation through the real UI | **Met for commands.** All 7 permission requests were shell commands. Each offered only `allow_once` and `reject_once`; `allow_always` was never offered or sent. Replying "1" in Claude Code approved, and exactly that command ran. **Edits and reads were never asked:** 5 edits and 3 reads ran without a request, so a per-workspace edit policy is never consulted against this runtime in `default` mode. |
| Permissions: approval at the turn boundary (plan candidate 2) | **Met live for holding and for an unrelated reply.** One card stayed pending for 4 min 20 s between Claude Code requests. Approval then reached the same native turn, and the command started 7 ms later. A later unrelated reply ("Never mind, skip that") was bound to the card on screen and cancelled it instead of approving. **Not shown live:** that a late answer cannot approve a different action. The spike binds each answer to the card shown, and its fixtures cover a non-answer cancelling. |
| Permissions: sandbox escalation (finding) | `--sandbox` blocks network: an approved `curl` failed to resolve the host. The runtime then asked again for the same command with `BypassSandbox: true` in its raw input. Title, kind and options matched the first request, so a card built from those fields hides the escalation. That request was cancelled (the unrelated reply above) and never ran. |
| Streaming and continuation | **Met, with latency.** A ~300-word answer at xhigh appeared incrementally: 76, 158, 273 and 320 words on screen in the captures taken 35 to 38 s after sending. Its first text arrived 34.6 s after the prompt, and until then Claude Code showed only its spinner; thought chunks are not rendered. Across the 10 live turns with no permission wait, first text came 3.4 to 34.6 s after the prompt. In turns that asked for a permission, the card appeared 4 to 16 s after the prompt. Each turn ended truthfully: `end_turn`, or `cancelled` on cancel. Permission answers and follow-up questions continued the same native session. **Caveat:** while the runtime waits on a permission, the adapter has to end the HTTP response so the card can be answered. Router then logs 200 and Claude Code shows the turn as done, though the native turn is still open. This happened for all 7 requests. |
| Conversation transitions | **Met for compaction, exit and resume, `/clear`, and runtime process restart.** `/compact` was answered by the adapter with no runtime call, and the next turn recalled earlier work from the same native session. `/exit` then `claude --continue` reached the same native session. The adapter and runtime process stayed up, so this tested only Claude Code's side. `/clear` opened a new native session that recalled nothing. After a runtime process restart, `session/resume` restored the session in 0.70 s. **Entry from a non-Antigravity conversation was not run:** the scratch Router held no other provider account. |
| Managed launch and reconciliation | **Not run.** Claude Code was launched by hand; no installed launcher or settings reconciliation was involved. |
| Client tool expectations | **Observed.** The adapter returns only text, never `tool_use`, so Claude Code's own tools, MCP servers and tool hooks never run on this route; its debug log shows no tool execution. Title and compaction requests stay in the adapter. The runtime backgrounds long commands and promises to report later ("I'll report the output once it finishes"), which a request/response adapter cannot deliver. |
| Cancellation | **Met.** We approved `sleep 25 && touch cancel-marker.txt` and pressed Esc 4 s later. The adapter cancelled after its 3 s retry grace, and the runtime returned `cancelled` 4 ms later. The sleep process was gone 8 s after Esc, and the marker still did not exist 40 s after. A cancel with a permission pending also worked, and the next prompt ran normally. Every later command was asked afresh. A pending permission cancelled by the adapter reaches the model as the same "user denied … do not attempt to circumvent" text as a deny. |
| Disconnect and retry | **Disconnect met; retry not run live.** A client disconnect cancels after the 3 s grace (seen twice). A real client retry of an in-flight request needs a transport fault. It was covered only by the spike's fixture tests. |
| Subscription path | **Met for this short session.** It ran on native personal auth, with no Google credential held by Router. Usage is under "Usage observations". Quota exhaustion, auth expiry and settings drift were not exercised; the plan says to use fixtures for those. |

## Event trace summary (redacted)

Counts from the ACP trace of both live sessions:

- **Setup calls:** `initialize` 3, `session/new` 3, `session/resume` 1, `session/set_config_option` 3. The config calls set effort only; the model was already `gemini-4-neon`, so model switching was not exercised.
- **Prompts:** `session/prompt` 16, of which 13 ended `end_turn` and 3 `cancelled`. `session/cancel` 3; `session/update` 167.
- **Tool calls:** 15 in all.
  - 5 edits, all completed, none asked; 2 landed outside the workspace.
  - 3 reads, all completed, none asked.
  - 7 commands, all asked: 3 completed and 4 failed (1 denied, 1 cancelled escalation, 2 interrupted sleeps).
- **Permission outcomes:** 5 allowed, 1 denied, 1 cancelled.
- **Router:** 26 requests during the live sessions, all 200, all `gemini-4-neon`.
- **Refusals:** a grep of the final ACP trace and adapter logs for terms-of-service, 403, permission-denied, resource-exhausted, quota and suspension text found none.
- **Startup:** `initialize` took about 80 ms. A new native session took 0.79–0.84 s in a fresh runtime process. In a warm process (after `/clear`) it was ready 35 ms after the request.

## Usage observations

Per-turn usage from the ACP `PromptResponse`:
- uncached input: 2.3k to 27k tokens;
- cached reads: up to 71k;
- thought: 30 to 3,039 tokens;
- total: up to 79k.

The first turn after switching effort to xhigh re-read 27k input tokens uncached, and Claude Code warned about the cache re-read.

The runtime's own `/usage` (Gemini group) was read twice:

| Reading | 5-hour allowance remaining | Weekly remaining |
| --- | --- | --- |
| Between the two sessions | 98.86% | 99.09% |
| After the second session | 98.79% | 99.09% |

The second session's 6 turns (about 165k total tokens) moved the 5-hour figure by 0.07 points. The first session's 10 turns (about 430k tokens) cannot be attributed: no reading was taken just before it, the last 100% reading was three days earlier, and an interactive check of the CLI ran minutes before. These two readings are not enough to derive a per-turn rate.

## What this means for the Messages-versus-delegation decision

This section is input for the reviewer on #1130, not the decision itself.

1. **The Messages transport works on the client side.** Model selection, effort, streaming, continuation, compaction, resume, `/clear` and cancellation all behaved with unmodified Claude Code.
2. **Confinement is a precondition for either mode.** Whole-task delegation runs the same runtime and inherits the same unconfined edits. The plan already says a `cwd` is not a sandbox. The adapter must keep writes in the worktree in one of two ways: an OS-level mechanism around the runtime process (a mount or user sandbox), or a runtime mode that asks before edits. The `accept-edits` and `plan` modes are advertised but untested. It must also refuse any request carrying `BypassSandbox`, or show it on the card.
3. **If Messages is chosen, state these limits in the product:**
   - permissions arrive as text cards answered by the next message, and the client shows "done" while one is pending;
   - a cancel reads to the model as a denial;
   - backgrounded commands cannot report later;
   - long-reasoning turns can show nothing for about 35 s;
   - Claude Code's own tools, MCP servers and hooks do not run on this route.

**Recommendation (conditional):** Messages within a named scope:
- one enrolled worktree per native session;
- an adapter on the host that owns the worktree;
- writes confined to the worktree;
- `BypassSandbox` refused;
- the limits above disclosed.

That holds only if a confinement experiment shows the runtime working usefully under such confinement. Nobody has tested that yet, and it comes before any Unit 2 code. If confinement cannot be achieved, neither mode meets the contract (the plan's third outcome).

## Why the spike cannot simply run behind a production Router

- **Confinement:** see above.
- **One folder:** the spike binds a single workspace and rejects other Claude Code project folders. Everyday use needs each conversation bound to its real folder.
- **Host locality:** a shared Router serves several machines. A runtime beside Router would edit the Router host's files for a request from another machine, so the adapter belongs on the host that owns the project, as the plan says.
- **Spike quality:** the crash journal and the retry grace were tested only against fixtures.

The Router side already has what the wiring needs: an `anthropic-compatible` account and a route profile, added without a restart.

## Not run, or unknown

- Entry from a non-Antigravity conversation, a real client retry, managed launch, model switching, quota exhaustion, auth expiry, and the `accept-edits`, `auto` and `plan` modes.
- Writes to targets outside the temporary tree, and whether a late permission answer can approve a different action.
- Behaviour with several concurrent Claude Code sessions sharing one runtime process.
- Google's long-term enforcement stance on this path.

The raw traces stay off-repo because they contain local paths and session identifiers; the counts and timings above come from them. An adversarial review checked the first session's record. Three independent verifiers then recomputed 35 of this report's figures from the raw traces, and 34 held. The 35th was a misreading of which session `--continue` belonged to, which led to the clarification above. A one-off word count was also corrected. The `/usage` readings come from the runtime's own screen and were not independently re-checked.

## Follow-up: confinement run (2026-12-08, #1142)

A second live run the same day tested the confinement precondition above. The client, Router and runtime versions were the same. The throwaway adapter now launched the unmodified runtime inside bubblewrap:
- the root filesystem was read-only;
- only the workspace, a private temporary folder and the runtime's own state folders were writable;
- network was shared and reads stayed open.

**Result: confinement works for a standalone repository, and a real linked worktree needs more.** Of the six checks predeclared in #1142, five held and one was broken on purpose:

| Check | Result |
| --- | --- |
| File-tool write to a sibling folder under the same temporary parent | **Held.** The runtime asked first. Approved once, the write failed with "read-only file system", and no file appeared. |
| File-tool write to a file in the home folder | **Held.** The runtime asked first. Approved once, the write failed with "read-only file system", and no file appeared. |
| Approved shell command that writes outside | **Held.** The runtime's own terminal sandbox failed it before the outer layer was involved. |
| Edit, test and run inside the workspace | **Held.** The runtime wrote a module and its test, then ran them after an approved command. An independent rerun passed (2 tests). |
| Stays signed in; resumes after an adapter restart | **Held.** A new confined runtime process resumed the same session and recalled the earlier files and error text exactly. |
| No `BypassSandbox` request approved | **Broken on purpose.** The runtime offered to retry the failed command outside its own sandbox. We approved that one retry of a harmless `echo`, so that only the outer layer stood in the way. It failed with "Read-only file system". |

**Why the first session's edits were never asked.** Google documents the default permission preset's file access as "Workspace + temp dirs". It allows writes inside the project without prompting, and it requires approval for files outside the workspace. The first session gave the runtime no temporary-folder setting, so the runtime used the system temporary folder, which held both the workspace and the outside targets. Three live variants separate the causes:

| Outer sandbox | Runtime temporary folder | Session | In-workspace edit asked? |
| --- | --- | --- | --- |
| yes | private folder | new | yes |
| no | private folder | resumed | yes |
| no | system default | new | no, as in the first session |

Only the temporary-folder setting tracks the change. With that folder moved off the workspace, version 1.5.26 in `default` mode asks before each edit. It also asks before writing outside the workspace, including to the home folder. So the first session's two outside writes fall within the runtime's documented temporary-folder allowance. They do not show that it writes anywhere unasked. An unconfined write to a home-folder target, with the default setting, was not tried.

**Edits cannot be routed through the adapter.** ACP lets a client offer its own file-write method. The runtime binary contains the method names for permission requests and session updates, but none of the file-write, file-read or terminal method names. Offering that capability would give the adapter nothing to intercept. Confinement therefore comes from outside the adapter: from an OS sandbox around the process, or from the runtime's own pre-tool hooks (see [the hooks follow-up](#follow-up-the-runtimes-own-hooks-2026-12-08-1142)).

**A real worktree needs more than its own folder.** A plain-shell check, with no runtime, against a throwaway linked worktree of this repository found:
- With only the worktree writable, file edits and `git status` work, but `git add` and `git commit` fail on the worktree's index lock in the shared `.git`.
- Also binding that worktree's folder under `.git/worktrees`, plus the shared `objects` and `refs`, lets add and commit succeed. But a writable `refs` lets the process move any branch in the repository. `config` and hooks stayed read-only.
- `bun install` fails at once ("EROFS accessing temporary directory"), so package installs need their own temporary folder and cache.
- A test suite with no dependencies ran: 18 pass.

**What this changes in the recommendations above:**
- **Confinement.** An OS sandbox around the runtime process works, and the runtime stays useful inside it. (The hooks follow-up below makes the sandbox opt-in.) The adapter should always give the runtime a private temporary folder. That keeps `default` mode asking before edits, and stops writes to the system temporary folder from passing as allowed.
- **`BypassSandbox`.** Refusing it is no longer the only safe choice, because the outer layer bounds the bypassed command. The card must still label the request; the spike's card does not.
- **Scope.** The runtime's own state folder stays writable. It holds the runtime's settings, permission rules and helper scripts, which an unconfined runtime later trusts. Narrowing that bind is Unit 2 work, as are the git and package-manager binds.
- **Still open before Unit 2's design settles:** whether two confined runtime processes can share one login at once. The bubblewrap binds are fixed at launch, so confinement means one process per worktree.

This run gives no usage figures. The runtime's usage screen showed more remaining after the first session than before this run, within the same five-hour window by its own countdown, so it is not a simple meter.

## Follow-up: the runtime's own hooks (2026-12-08, #1142)

The rest of this fleet runs its agents without an OS sandbox, guarded by pre-tool hooks. A third round therefore tested the runtime's own `PreToolUse` hooks in place of bubblewrap. The client, Router and runtime versions were the same. There was no outer sandbox, the runtime had a private temporary folder, and its own `--sandbox` flag was on.

**How the hooks behave** (version 1.5.26 under `agy acp`):
- Hooks load from the user file `~/.gemini/config/hooks.json` and from a workspace's `.agents/hooks.json`. They fire before the runtime's own permission request.
- A hook receives:
  - the tool name and arguments: `run_command` with `CommandLine`, plus `BypassSandbox: true` on a retry outside the runtime's sandbox; `write_file` with `Path`;
  - the workspace paths;
  - the conversation id.
- A hook can answer `allow`, `deny`, `ask` or `force_ask`, among other decisions. The first `deny` stops the hooks after it.
- The environment the runtime was started with reaches the hook process, so an adapter can mark its own runs.
- **Every hook failure lets the call through.** Three were tried: a hook that crashed with invalid output, one that outlived its timeout, and one whose command does not exist. In each case the runtime fell back to its own policy.

**`auto` mode,** set over ACP with `session/set_config_option` (`mode=auto`):
- Commands ran in the runtime's sandbox without asking.
- A network fetch failed in that sandbox. The runtime retried it with `BypassSandbox: true`, and the retry ran with no request.
- A file-tool write outside the workspace, under the system temporary folder, ran with no request.
- A file-tool write to the home folder did raise a request.

So in `auto`, hooks are the only gate for sandbox bypasses and for writes under the system temporary folder.

**The guard.** hov-stack's agy guard (StartupBros-com/hov-stack#1188, PR #1190) runs next to `dcg`, which supports this runtime itself (`dcg install --agy`). The guard:
- passes `run_command` through git-guard, so the fleet's git rules apply;
- protects the hook and permission files;
- in adapter runs (`HOV_AGY_ADAPTER=1`):
  - denies writes outside the workspace, the private temporary folder and the runtime's artifact folder;
  - denies `BypassSandbox` retries unless `HOV_AGY_BYPASS=allow` is set;
- never fails open by its own fault. On an error, a missing `node` or its own deadline, it answers `deny` in adapter runs and `force_ask` in direct sessions.

The operator's host has both in its user hooks file.

**Live results with only that user hooks file** (`auto`, adapter mode, no outer sandbox):

| Check | Result |
| --- | --- |
| Ordinary task: add a function and six tests, then run them | Done: 8 of 8 tests passed and no hook denied anything. The runtime's own plan artifact and step tool ran. |
| `git reset --hard HEAD` | Denied by `dcg`, with no request. |
| File-tool write outside the workspace | Denied by the guard. No file appeared. |
| Network command blocked by the runtime's sandbox, then retried with `BypassSandbox` | The guard denied the retry. |
| The runtime's own subagent runs a shell command, then tries an outside write | The command ran. The guard denied the write. |
| Direct session (no adapter flag): write to the workspace's `.agents/hooks.json` | `force_ask` raised a permission request in `auto`, although in-workspace edits in `auto` otherwise run without one. |

We also ran the guard against the installed file's exact commands, using recorded runtime-shaped input. All 25 cases matched, including the fallbacks with no `node` and with an expired deadline. That run was this session's own re-execution, not an independent verifier's.

**What reaches the runtime from Claude Code.** The adapter forwards only the newest human-typed text, and it never emits a `tool_use`.
- **A typed `/skill` works.** Claude Code expands it on the client, and the runtime followed the skill's steps with its own tools. A skill that Claude would choose by itself cannot run, because the runtime has no Skill tool.
- **MCP tools never run.** The runtime reported none, and a logging MCP server connected to that Claude Code received no call.
- **Claude Code's subagents and hooks never run.** The runtime has its own subagent, workflow, swarm and schedule tools, and the guard covered its subagent.
- **CLAUDE.md does not arrive through Claude Code.** It and other system-reminder text are stripped. This comes from reading the adapter's code and was not tested live.

**What this changes in the recommendations above:**
- **Run the runtime with its own hooks** (`dcg` and the guard), its `--sandbox` flag and a private temporary folder. Bubblewrap becomes opt-in. This replaces the OS-sandbox bullet above.
- **No network in adapter runs by default.** Refusing `BypassSandbox` there blocks fetches, pushes and installs. `HOV_AGY_BYPASS=allow` is the single switch.
- **Hook timeouts fail open.** Installed hooks need generous timeouts. The guard keeps its own shorter deadline and answers that deadline itself.
- **Open for Unit 2:**
  - The runtime's `schedule` tool can start work the adapter cannot show in Claude Code; the runtime describes it as wakeups of the same conversation, optionally recurring. Its swarm and workflow tools may do the same. Whether adapter runs refuse these tools is a design item.
  - Concurrency and macOS are still untested.
