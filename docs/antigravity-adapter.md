# Antigravity (Gemini) through Claude Code: `hov-router agy-adapter`

`hov-router agy-adapter` lets an unmodified Claude Code pick a Gemini model in `/model` and run it as the agent, on the operator's own Google AI Ultra subscription. Router needs no change: the adapter is the endpoint of an `anthropic-compatible` account, and a route profile puts that account in the `/model` picker.

```
Claude Code ──► Router ──► anthropic-compatible account ──► agy-adapter (loopback) ──ACP──► agy acp --disable-telemetry --sandbox
```

The adapter serves Anthropic Messages on `127.0.0.1` and drives the unmodified Antigravity CLI (`agy`) over the Agent Client Protocol. `agy` owns its tools, permissions and retries. The adapter never emits `tool_use`: what `agy` does appears in Claude Code as streamed text (progress lines and permission cards). Evidence for the design is in the [Unit 1 report](reports/2026-12-08-antigravity-unit1-evidence.md), and [Design decisions](#design-decisions) records what was chosen and what was not built.

**Not for Anthropic accounts.** Nothing here sends a request to an Anthropic-backed account. The route replaces Claude Code's model, not its login.

## Where it runs

The adapter runs as your user, on the host that owns the projects. `agy` edits the folders Claude Code is working in, so the adapter must see the same filesystem. Serving a Claude Code that runs on another machine is out of scope: the adapter refuses a conversation whose Claude Code transcript is not on its own host (see [Host binding](#host-binding)).

The runtime module is `packages/agy-adapter`; the command is a thin entry point in `apps/cli/src/main.ts`.

## Setup

Requirements: `agy` installed and signed in (sign in with `agy` itself; Claude Code's `/login` does not apply to this route), a `hov-router` build that includes the `agy-adapter` command on the host, and hov-stack's agy hooks installed (see [Guard precondition](#guard-precondition)).

1. **Install the launcher.** A service that names one deployed build stops starting once a later deploy deletes that build, so `scripts/run-agy-adapter.sh` finds the binary each time the service starts: `HOV_ROUTER_AGY_ADAPTER_BIN` if set, else the build that `scripts/deploy-hov-router.sh` pinned for `hov-router.service` (the last `HOV_ROUTER_BIN` line of `/etc/systemd/system/hov-router.service.d/50-pinned-build.conf`, or of `HOV_ROUTER_PIN_PATH`), else `hov-router` on `PATH`. The first source that names a binary decides. If that binary is missing or has no `agy-adapter` command (8.2.0 and earlier exit 1 with "unknown argument"), the launcher exits 78 and says which binary it found where. From a checkout of `main`:

   ```bash
   install -m 0755 scripts/run-agy-adapter.sh ~/.local/bin/hov-router-agy-adapter
   ```

   Until a deploy includes the adapter, point `HOV_ROUTER_AGY_ADAPTER_BIN` at a build of `main` kept outside `~/.config/hov-router`, where the deploy deletes old builds.

2. **Start the adapter once by hand** to create its key and check the preconditions:

   ```bash
   hov-router-agy-adapter --port 8793
   ```

   It prints the binary it chose and the state folder, and exits 78 with the reason if a precondition is missing. If its check of the binary is killed, as in a memory storm, it exits 75 and the service tries again. The first start creates `~/.local/state/hov-router/agy-adapter/adapter-key` (mode 0600). The key authenticates Router to the adapter; it is not an Anthropic or Google credential. Stop it with Ctrl-C.

3. **Run it as a user service.** `~/.config/systemd/user/hov-router-agy-adapter.service`:

   ```ini
   [Unit]
   Description=HoV Router Antigravity adapter
   After=network.target
   # Optional: OnFailure=<your alert unit>@%n.service

   [Service]
   ExecStart=%h/.local/bin/hov-router-agy-adapter --port 8793
   # always, not on-failure: a SIGTERM sent straight to the process ends it with exit 0, which on-failure leaves
   # down without calling OnFailure=. `systemctl stop` still keeps it down.
   Restart=always
   # A stop lets running turns finish for up to 10 minutes (--drain-ms): the signal goes to the adapter alone, which
   # stops its agy processes itself; systemd kills what is left once it exits, or after TimeoutStopSec.
   KillMode=mixed
   TimeoutStopSec=660
   RestartSec=5
   # 78 is a failed precondition (hooks, agy, no usable binary) and 2 a usage error; restarting fixes neither.
   RestartPreventExitStatus=78 2
   # agy's commands get this PATH, after agy's own bin directory: put the runtimes your projects need on it
   # (bun, mise shims). Claude Code's CLAUDE_ENV_FILE never runs in agy's shell, so a tool directory it adds
   # belongs here too. Two hov-stack directories come first. hov-guard's rm stand-in (installed by hov-stack's
   # scripts/install-hov-guard-rm.sh; tools/hov-guard/README.md lists what it refuses) stops a recursive rm of
   # what cannot be got back, such as the home folder, a system folder, a Git checkout or its history, and
   # hands every other call to the next rm on this PATH; it needs no variable set to check. Then the account
   # stand-ins (bin/accounts): gws, gcloud and aws name the other signed-in accounts. A directory that does
   # not exist is skipped, so without the stand-in installed agy's commands find the system rm.
   Environment=PATH=%h/.local/lib/hov-guard/bin:%h/.claude/bin/accounts:%h/.local/bin:%h/.bun/bin:%h/.local/share/mise/shims:/usr/local/bin:/usr/bin:/bin
   # The CLI opens a log file when it loads; keep the adapter's apart from the Router's.
   Environment=HOV_ROUTER_LOG_DIR=%h/.local/state/hov-router/agy-adapter/logs
   # Opt-in, see "Disclosed limits": HOV_AGY_BYPASS=allow lets agy retry a failed command outside its sandbox.
   # Environment=HOV_AGY_BYPASS=allow
   # Independent opt-ins: omit the OS sandbox, or trust hooks for ordinary ACP requests.
   # Hooks do not confine writes to one workspace.
   # Environment=HOV_ROUTER_AGY_ADAPTER_NO_SANDBOX=1
   # Environment=HOV_ROUTER_AGY_ADAPTER_TRUST_HOOKS=1

   [Install]
   WantedBy=default.target
   ```

   ```bash
   systemctl --user daemon-reload
   systemctl --user enable --now hov-router-agy-adapter.service
   systemctl --user status hov-router-agy-adapter.service
   ```

   Stopping the unit stops every `agy` process it started, after a drain:
   - The running turns get up to 10 minutes to finish (`--drain-ms`), and a continuation or permission answer for one is still served.
   - A finished answer that nobody has come back for gets up to 2 minutes of that, since a deploy can restart the adapter seconds after the Router.
   - A new message meanwhile gets a 409 with a `retry-after` of at most 60 s. Claude Code sends it again by itself, up to 10 times, so it reaches the restarted adapter.
   - A turn still running at the end is stopped. A second stop signal (`systemctl --user kill -s TERM hov-router-agy-adapter`) skips the drain.

   The adapter keeps the build it started with. `scripts/deploy-hov-router.sh` restarts it (with `--no-block`, so running turns drain) when `packages/agy-adapter` or `packages/core`, whose Claude Code request classifiers it imports, changed since that build, and `--check` says whether a deploy would. After a deploy made any other way, restart the service yourself (conversations resume). From inside an `agy` turn, restart with `systemctl --user restart --no-block hov-router-agy-adapter`: a blocking restart waits for the drain, and the drain waits for the turn that is waiting on the restart. The restart takes effect once that turn ends: until it replies, the turn still talks to the old process, which `/status` shows as `draining`, so report the restart as pending instead of waiting for the new build.

4. **Add the account** to Router, paused, so it cannot take a request before the profile in step 5 reserves it. The account's key is the adapter's key and its endpoint is the adapter's loopback address, so this must run against a Router on the same host (Router posts to `127.0.0.1`). Use an admin key:

   ```bash
   KEY=$(cat ~/.local/state/hov-router/agy-adapter/adapter-key)
   curl -s -X POST http://localhost:8080/api/accounts/anthropic-compatible \
     -H "x-api-key: $ADMIN_KEY" -H "content-type: application/json" \
     -d "{\"name\":\"agy-neon\",\"apiKey\":\"$KEY\",\"customEndpoint\":\"http://127.0.0.1:8793\",\"priority\":0,\"paused\":true,\"modelMappings\":{\"opus\":\"gemini-4-neon\",\"sonnet\":\"gemini-4-neon\",\"haiku\":\"gemini-4-neon\"}}"
   ```

   Check `account.paused` in the response. A Router that ignores `paused` at creation for this provider (8.2.0 does) returns `false`: pause the account at once (`POST /api/accounts/<id>/pause`), or create it while the adapter is stopped so nothing answers on its port.

5. **Add the route profile** that puts the account in `/model` (read the revision, add the profile, send it back; see [Edit lanes live](configuration.md#edit-lanes-live)). `exclusiveAccount` keeps ordinary routing from ever reaching the account:

   ```bash
   curl -s http://localhost:8080/api/route-profiles -H "x-api-key: $ADMIN_KEY" > lanes.json
   jq --arg id "$ACCOUNT_ID" '{revision: .data.revision, profiles: (.data.profiles + [{id: "gemini-neon", displayName: "Gemini 4 Neon (Antigravity)", accountId: $id, logicalModel: "claude-opus-5-5", defaultEffort: "xhigh", expectedProvider: "anthropic-compatible", expectedPhysicalModel: "gemini-4-neon", exclusiveAccount: true}])}' lanes.json |
     curl -s -X PUT http://localhost:8080/api/route-profiles \
       -H "x-api-key: $ADMIN_KEY" -H "content-type: application/json" --data-binary @-
   ```

   `ACCOUNT_ID` is the `id` returned by step 4. A profile edit takes effect on the next request with no restart. Read the profiles back, check that `exclusiveAccount` is `true` and the other profiles are unchanged, then resume the account (`POST /api/accounts/<id>/resume`).

   The route's row appears in `/model` only after Claude Code's gateway model discovery runs again, which a setup that sends the Router key only through `ANTHROPIC_CUSTOM_HEADERS` skips; [Claude Code `/model` setup](configuration.md#claude-code-model-setup) says how to check and what to do then.

6. **Optional: serve Claude Code's helper requests elsewhere.** With the route as the default model, Claude Code also sends its own helper requests with the route's model: a hook's headless `claude -p` reader with no `--model`, the check it runs after each turn, session titles, away-summary recaps (`fork_recap`), `/compact` / precompact summarizations (`fork_compact`), structured-output headless runs, and subagents. Without `sideRequests`, the adapter answers titles, recaps, and compactions locally and refuses the rest (see [What it does with a request](#what-it-does-with-a-request)). Adding `sideRequests` to the profile makes the Router send all side requests to ordinary routing (and any configured family Combos) instead — either one model for all tiers (`{ "model": "sonnet" }`) or split by tier (`helperModel` for stateless tool-less helpers, titles, and recaps; `agentModel` for subagents and structured-output tool runs; and optional `compactModel` for `/compact` and auto-compaction, defaulting to `agentModel` when omitted):

   ```json
   "sideRequests": { "helperModel": "haiku", "agentModel": "sonnet", "compactModel": "sonnet" }
   ```

   Edit the profile the same way as in step 5. The [`sideRequests` field](configuration.md#claude-code-model-route-profiles) lists which requests move and which stay. A prompt you send yourself with no tools (`claude -p --tools ''`) moves to `helperModel`, so ordinary routing answers it instead of `agy`. To turn it off, remove the field the same way; do that before rolling Router back to a build without it, which refuses to start while it is stored.

Adding the account and profile to a shared production Router, setting `sideRequests` on it, and enabling the user service are operator decisions.

## What it does with a request

| Request | Behaviour |
| --- | --- |
| Main-thread turn with new human text | Sent to `agy` as one prompt in the conversation's own ACP session. Only the newest user text goes; Claude Code's reminder blocks, wrapper blocks and interrupt markers are stripped, and a text block that neither begins with the opening reminder tag nor ends with the closing one goes as typed. Also stripped is the workflow-authoring reference that ultracode attaches to every message as its own text block (about 17,000 characters), unless that message typed `/workflow-authoring`; the request log counts such blocks as `droppedAttachments`. When a conversation switches `/model` into Antigravity mid-chat (`session/new` with earlier turns), returns after substantive turns on another model (`idx > lastUserIndex + 2` or merged prior-model `tool_result` blocks, with `lastUserIndex` persisted in `sessions.json`), or returns after compaction happened while routed to another model (a new continuation summary fingerprint at `messages[0]`, persisted as `compactionSig` in `sessions.json`, which opens a fresh ACP session whether history shrank, stayed equal, or grew past `lastUserIndex`), the adapter writes a budgeted Markdown digest (64,000 chars by default via `--handoff-max-chars`, anchoring the opening goal on mid-chat/compaction switches, stripping reminders/wrappers/thinking, collapsing routine read-tool outputs to 1-line receipts, and keeping longer tails on error `tool_result`s) of the unseen turns to `agy`'s private `TMPDIR`, prepends one plain pointer line to that turn's prompt only (never `systemPrompt.append`), streams a `› Context handoff` status line, and logs only message/char counts. |
| Title generation | With `sideRequests` on the route profile, Router routes session titles to `helperModel` (or `model`). Without `sideRequests`, answered locally from the first words. Never reaches `agy`. |
| Away summary (`fork_recap`, starting "The user stepped away and is coming back." at block start) | With `sideRequests` on the route profile, Router distills the fork (keeping the billing/identity `system` header, stripping `tools`, `tool_choice`, `thinking`, `output_config.effort`, and `clear_thinking_*` edits, flattening historical `tool_use`/`tool_result` blocks into plain-text receipts, and budgeting context to 60K chars) and routes it to `helperModel` (or `model`). Without `sideRequests`, answered locally from the conversation in the request and logged as `recap-local`. Never reaches `agy`, so it cannot answer a pending permission card; human turns that merely quote the sentence mid-message remain `main_turn` and reach `agy`. |
| `/compact` and auto-compaction (`fork_compact`, anchored compaction prompt at block start) | With `sideRequests` on the route profile, Router distills the fork (keeping `system` and `PreCompact` hook instructions verbatim, stripping `tools`, `tool_choice`, `thinking`, `output_config.effort`, and `clear_thinking_*` edits, flattening historical tool blocks with fuller recency-aware limits for the active working set, including bounded historical user-role excerpts when possible, and [budgeting for the destination model](routing-architecture.md#claude-code-route-side-requests)) and routes it to `compactModel`, defaulting to `agentModel` (or `model`). Without `sideRequests`, answered locally with a pointer to the ACP session, modified files observed over ACP, and bounded per-turn request/reply summaries (or a reconstructed digest after a restart). Human turns that merely quote compaction phrasing mid-sentence remain `main_turn`. |
| Subagent | Refused with a 409 (fail closed). A subagent is any request carrying Claude Code's own subagent marker: the `x-claude-code-agent-id` or `x-claude-code-parent-agent-id` header, or `cc_is_subagent=true` on the billing line Claude Code puts first in the system prompt. The Router's own subagent test reads the same markers. With [`sideRequests`](#setup) on the route profile, the Router sends a Claude Code subagent to ordinary routing instead, so it never reaches the adapter. |
| A request with no tools (a headless reader, Claude Code's after-turn check) | Refused with a 409 (fail closed). With `sideRequests` on the route profile, the Router sends a Claude Code request of this shape to ordinary routing instead. |
| Tools with structured output (`output_config.format`) | Refused with a 409 (fail closed). With `sideRequests` on the route profile, the Router sends a Claude Code request of this shape to ordinary routing using `agentModel` (or `model`). |
| Non-streaming main turn | Refused with a 409 (fail closed), with or without `sideRequests`. |
| Non-streaming retry of a turn that ended in an error | Gets that turn's own error and status back, and nothing is sent to `agy` again. Claude Code 2.1.339+ answers an in-stream error or exhausted streaming `529`/`503` by sending the same turn again without streaming and shows that reply's error; the adapter replays both in-stream errors and recent pre-dispatch errors (such as a `529` process-cap wait naming the busy workspace) as a non-retryable 409 carrying the real message, instead of masking them as "non-streaming requests are not supported". |
| Model and `/effort` | Set on the ACP session with `session/set_config_option` (`model`, `thought_level`). An unknown model or unrecognized effort is refused with a 409 listing the values `agy` offers. A recognized effort level that the active model does not offer (such as `xhigh` on `gemini-4-carbon`, or `max`/`ultra` on `gemini-4-neon`) is clamped to the nearest offered level (preferring lower on ties), or skipped when a model offers no thought levels, and noted in the streamed reply. |
| Session mode | `auto` by default (`--mode`); `default` stays available. Mode is re-applied after a resume because a new process reverts to its defaults. |

A conversation resumes after an adapter restart or an idle stop with `session/resume`. If `agy` no longer has the session (`-32002`), by default the adapter transparently clears the stale ACP id, opens a fresh `session/new`, writes a goal-anchored `TMPDIR` handoff digest (never `_meta.antigravity.systemPrompt.append`), updates `sessions.json`, and streams `› Recovered expired Antigravity session (context handed off)`. Pass `--no-recover-lost-session` (`HOV_ROUTER_AGY_ADAPTER_NO_RECOVER_LOST_SESSION=1`) to preserve 409 fail-closed behavior instead.

Authenticated loopback endpoints `GET /health` and `GET /status` (requiring `x-api-key` matching `adapter-key`) return JSON `{ ok, version, banned, draining, activeTurns, liveProcesses, maxProcesses, queueLength, workspaces, quotaHolds }`; `draining` is true while a stop waits for running turns.

## Per-conversation workspace

On its first turn a conversation binds to the project folder Claude Code reports ("Primary working directory"). The folder must

- exist on this host,
- resolve, after symlinks, strictly under one of the project roots (`--project-root`, repeatable; default: the user's home, and the home itself is never a workspace),
- and stay the same: a later turn that names another folder is refused. The binding is stored with the ACP session id in the state folder and survives restarts.

## Host binding

The shared Router has no caller restriction, so another machine's Claude Code could name a folder that also exists here. The adapter therefore serves a conversation only if Claude Code's own transcript for that session id exists on this host, at `<config dir>/projects/<slug>/<session id>.jsonl`.

- The slug is the project folder path with every character that is not a letter or digit replaced by `-` (checked against a real `~/.claude/projects` listing; Claude Code also shortens slugs past 200 characters with a hash suffix, which the adapter matches by prefix).
- Config dirs are `--claude-config-dir` (repeatable; default `~/.claude`).
- The first turn of a conversation waits up to `--transcript-wait-ms` (default 2000) for the transcript; later turns check once. Measured live with Claude Code 2.1.339 (2026-12-08): in a folder Claude Code had used before, the transcript existed before the first main request (2 of 2, one of them right after `/clear`, which writes the new session's transcript at once); in a folder it had never used, the first main request arrived about 8 ms before Claude Code created the transcript folder (1 of 1). So keep the wait above zero. `--host-binding off` turns the check off for a single-user host where it does not apply.
- **Header fallback (design note, not built; not needed so far).** If the transcript ever appears only after the first response, the fallback is a host header written by `claude-code-setup` into Claude Code's settings (`ANTHROPIC_CUSTOM_HEADERS`), which Router forwards unchanged to an `anthropic-compatible` upstream (it strips only `x-hov-router-*`). The adapter would then require that header to equal a host id it knows. The shipped mechanism is the transcript.

## Guard precondition

`agy` runs the user hooks in `~/.gemini/config/hooks.json` before each tool call. They fail open: a crash, a timeout or a missing command lets the call through. The adapter therefore refuses to start (exit 78) unless that file

- has a `PreToolUse` hook that runs `dcg` for `run_command`, unless hov-guard checks the commands (below),
- has a `PreToolUse` hook that runs the agy guard (`agy-guard.sh`, hov-stack) for all tools,
- and every one of those hook commands resolves: the executable exists and is executable, and the script an interpreter such as `sh` is given exists.

It checks the file and the commands, not agy's behaviour; the hooks' behaviour is covered by the Unit 1 hooks results. `--hooks-file` points at a different file.

- **The check runs again before every new turn.** The file can change while the adapter runs for weeks. If it fails, the turn is refused with a 409 that names the problem and no prompt is sent; the same message goes through once the hooks are back. A reply to a permission card continues a turn `agy` already has, so it is not refused; under `--trust-hooks` that turn's later requests fall back to the policy (see [Permissions](#permissions-and-agys-own-tools)).
- **`GEMINI_HOME`.** The adapter passes `GEMINI_HOME` on to `agy`, and it moves where `agy` looks for its files. Whether that moves the hooks file too has not been measured. The adapter still checks `~/.gemini/config/hooks.json` unless `--hooks-file` (or `HOV_ROUTER_AGY_ADAPTER_HOOKS_FILE`) names another file; when `GEMINI_HOME` points at a folder the checked file is not in, it says so at start (on stderr and as `hooks-file-note` in `adapter.ndjson`). If your `agy` reads its hooks from under `GEMINI_HOME`, pass `--hooks-file`, or the check says nothing about the hooks that run.
- **The guard's own files.** No tool that changes files is allowed to name the hooks file, a program or script a `PreToolUse` hook runs, anything in the folder that holds the agy guard script, or anything in the adapter's state folder apart from the agents' temporary folders. Removing or moving a folder that contains one of them is refused too. This holds in both permission modes and whatever folder the conversation is bound to. It covers the requests `agy` sends for its file tools; a shell command is judged by the command hooks, not by this list.

The adapter launches `agy` with `HOV_AGY_ADAPTER=1`, a private `TMPDIR` under the state folder, and a small environment allowlist. `HOV_AGY_BYPASS`, `HOV_GUARD_COMMANDS` and `DCG_BYPASS` pass through when set.

To use hov-stack's hov-guard for `agy`'s commands in place of `dcg`, set `HOV_GUARD_COMMANDS=on` on the service: the agy guard then checks commands with hov-guard. The check above then asks for hov-guard's checker, `~/.local/lib/hov-guard/decide`, and for no `dcg` hook. Where `dcg` is still registered, `DCG_BYPASS=1` makes it allow every call. Never set that alone: nothing would check the commands.

**The workspace binds the conversation; it is not a filesystem boundary.** In adapter mode the host guard denies rather than asking. Since [hov-stack #1241](https://github.com/StartupBros-com/hov-stack/pull/1241), the guard permits ordinary writes to sibling worktrees and other repositories. It still protects hook and configuration files and checks commands. A particular write may still be denied by the sandbox or by [ACP permission policy](#permissions-and-agys-own-tools). Checking that the hook commands exist does not verify the installed guard's behavior.

## Process owner and queue

- One `agy` process per workspace, shared by that workspace's conversations. One private temporary folder per process (the environment is per process, so it is per workspace rather than per ACP session).
- At most `--max-processes` processes at once. **The default is 1.** Two processes for two folders ran side by side once live with `--max-processes 2` (see [Live results](#live-results-2026-12-08)); raise the cap with that flag. A request for another workspace stops the least recently used idle process to make room (the first workspace resumes later).
- When every process is busy, up to `--max-queue` requests wait (default 4, for at most `--queue-wait-ms`, default 120 s). Beyond that the request gets an `overloaded_error` (HTTP 529). A request is never re-routed to another account.
- One start or session open at a time across all processes: an `agy` start (through `initialize`), `session/new` and `session/resume` wait for each other, at most `--queue-wait-ms` (then HTTP 529 with `x-should-retry: false`), while prompts and turns in conversations that already have a session never wait. Hermes saw two near-simultaneous cold opens hang the second `session/new` for 60 s and open a Google sign-in page in the browser ([hermes-antigravity-acp #177](https://github.com/rhgo1749/hermes-antigravity-acp/pull/177)). A process that is still starting counts as busy, so another folder's request waits for it instead of stopping it mid-start. Since the adapter keeps a turn going after the client disconnects (a retry attaches to it), a wait does not end when the client goes away; the 529 bounds it, and `x-should-retry: false` stops Router's in-place 529 retry loop from doubling the wait.
- A process idle for 30 minutes is stopped.

## Slash commands in your text

`agy` runs a `/name` written anywhere in a prompt after whitespace as its own command (`/goal`, `/swarm`, `/schedule`, `/compact`, your `agy` skills, and `/logout`, which would sign the shared account out). The adapter puts a zero-width space after such a slash in the text it sends, so typed text never runs an `agy` command; paths such as `/Users/a/plan.md`, URLs, `` `/compact` `` in backticks and `(/plan)` keep their slashes. This is Orca's rule ([stablyai/orca @1a0b89f2](https://github.com/stablyai/orca/blob/1a0b89f2/src/main/acp/acp-dialects/antigravity-dialect.ts), MIT). Orca reports that `agy` 1.5.25 drops the zero-width space before the model reads the prompt; a single-segment path such as `/tmp` is escaped too, so if that ever stops holding, the model would see the extra character. Claude Code's own slash commands (`/model`, `/compact`, `/clear`) never reach `agy` as text and are unaffected.

## Permissions and `agy`'s own tools

The adapter decides only the permission requests `agy` sends over ACP. `--policy-file` maps a tool kind to `allow-in-workspace`, `allow`, `ask` or `deny`. Without `--trust-hooks`:

- **Workspace checks** apply to `allow-in-workspace` (the default for `read`, `search`, `think` and `edit`). A matching request must name at least one path, or the adapter asks. Every path must land inside the workspace however a tool reads it: with symlinks followed, both when `..` is dropped first and when the operating system applies it after following a link (`link/../file` is written beside the link's target), and for `~/` and `file://` spellings also where a tool that expands them would write. A path with one reading outside is denied. Only `read` also accepts paths in the process's private temporary folder, for example a handoff file.
- **Denied** if a required path check fails or the tool is on the deny list. An explicit `allow` policy skips the path check, not the deny list.
- **Asked** otherwise (commands, fetches, deletes, a request with no earlier `tool_call` for its id, a kind that disagrees). The card is streamed as text and the turn ends. The user answers in the next message with the option number or name; any other message cancels the request and is sent to `agy` as a new prompt. The card expires after 10 minutes. `allow_always` is never offered.
- **`BypassSandbox`.** `agy` retries a command that failed in its sandbox (typically for lack of network) with `BypassSandbox: true`; title, kind and options are identical to the first request. The card says `BYPASS SANDBOX` in capitals, also when only the earlier `tool_call` carried the field, and such a request always asks (unless `--trust-hooks` is set).

**Hook-guarded fleet mode.** The two opt-ins are independent. `--no-sandbox` (`HOV_ROUTER_AGY_ADAPTER_NO_SANDBOX=1`) omits `--sandbox` from the default `agy acp --disable-telemetry --sandbox` launch. `--trust-hooks` (`HOV_ROUTER_AGY_ADAPTER_TRUST_HOOKS=1`) answers ordinary ACP permission requests with `allow_once` without the workspace path check. It still enforces `denyTools` and explicit `deny` policies, refuses a file tool that names one of [the guard's own files](#guard-precondition), asks on `question`, and never selects `allow_always`. It rests on the hooks having judged the call: when the guard precondition no longer holds at the moment of a request, that request is judged by the policy as if the flag were off. Hooks do not provide OS isolation.

### `schedule`, `swarm`, `run_workflow`

`agy` also has `define_subagent`, `invoke_subagent`, `manage_subagents`, `send_message`, `schedule`, `run_workflow` and `swarm`. Subagents and `send_message` run inside the turn and show up as ordinary tool lines, so they stay allowed. `schedule` creates one-shot or cron wakeups of the same conversation that keep firing after the turn, and `run_workflow` and `swarm` start parallel work; none of that output can be shown in Claude Code.

**Decision: adapter runs refuse `schedule`, `swarm` and `run_workflow`** (`--deny-tool` replaces the list). `agy` 1.5.26 calls its swarm tool `swarm` in its own coordinator docs and implements it as `manage_swarm`, so the default list carries both names. The adapter side:

- a permission request for one is rejected;
- a `tool_call` frame for one (agy runs them without asking) stops the turn with `session/cancel` and a notice naming the tool;
- output that arrives with no open turn is counted and reported at the start of the next turn.

The adapter cannot recall work agy has already started, and the frame shape for these tools is unrecorded (the match is on the tool name or a `Run <tool>` title). The layer that refuses them before they run is the guard: hov-stack's agy guard denies the same four names when `HOV_AGY_ADAPTER=1` ([hov-stack#1194](https://github.com/StartupBros-com/hov-stack/issues/1194)), and `HOV_AGY_BYPASS=allow` does not widen that.

## Failure handling

- **Retries.** If Claude Code drops a stream and re-sends the same request within 3 s, it re-attaches to the running turn. After the grace, with nobody attached, the turn is cancelled.
- **Never re-dispatched.** Each turn's fingerprint (session, message index, text) is journaled before it is sent. A fingerprint seen before, in this or an earlier adapter process, is refused with "not re-sending", including after an `agy` crash. Text of a failed earlier turn that Claude Code merges into the next message is sent only once.
- **Cancel.** A new message cancels the running turn (`session/cancel`), waits up to 15 s, and signals the `agy` process group if it is still running; only the next message starts a new process. A turn with no output for 15 minutes is cancelled the same way; while one of `agy`'s commands is running the limit is 2 hours, since a command prints nothing until it ends (a CI wait inside `agy` passed 15 minutes twice on 2026-12-11). A turn stopped by killing the process ends with "outcome unknown".
- **Errors.** `agy` reports quota, capacity and provider failures as a chunk of its own holding one `⚠` line, sent as the turn ends. That is its format string; `agy` 1.5.25 sent the suspension notice that way live, and the other notices have not been seen live. A turn fails only when that chunk is the last non-blank text and no thinking or tool call follows it. The adapter logs `notice-not-own-chunk` for a turn whose last line is a failure notice that shares its chunk with other text, so a live case of that shows up. A `⚠` line followed by more text, such as a retry `agy` recovered from, stays in the reply and the turn goes on, and so does a `⚠` line the model writes to close its reply, since it arrives with the model's other text. The adapter never sends a failed turn again, and every failure answer carries `x-should-retry: false`:
  - `agy`'s own failures end the stream with an `api_error`, and Claude Code's non-streaming resend of that turn gets HTTP 409. That covers quota, rate limits, "No capacity", provider errors, sign-in, a lost session (`-32002`) and a setting `agy` rejects (`-32602`). Measured with Claude Code 2.1.340 behind the Router on 2026-12-08: a 409 is shown once as "API Error: 409 …" and leaves the account in the pool. A 402 benched the account, and Claude Code then retried the Router's 503 for minutes; a 429 takes the same bench in the Router's code but was not observed. A 400 or 422 starts Claude Code's six-request fallback, which resends the turn with features removed, and a 500 or 503 adds "This is a server-side issue, usually temporary". The full measurements are in [this learning](solutions/integration-issues/loopback-upstream-failure-status-decides-claude-code-retries-and-benching.md).
  - The adapter's own refusals answer 409 with `x-should-retry: false` for the same reason: a subagent or other request this route does not take, a folder outside the project roots, a setting `agy` does not offer, a rewind, a turn already sent. They answered 400 until 2026-12-09, and the production log of 2026-12-08 and 2026-12-09 shows two refused turns that Claude Code sent six times each. Only a body that is not JSON still gets a 400.
  - An error before any text goes out as text first. With no content in the stream, the Router took it for a failed route and answered 503, which Claude Code retried for about 3 minutes.
  - The adapter's own timeouts and a stuck process stay HTTP 503.
  - Sign-in failures (`-32000`, or a 401 line) say to sign in with `agy` itself.
- **Quota hold.** A quota notice that states a reset ("Resets in 130h31m17s") puts that model on hold. New prompts for it get a 409 with `retry-after` before anything reaches `agy`, until `agy`'s reset or 15 minutes, whichever comes first. The cap is there because the stated reset can be days away when only a short window ran out; after it, the next turn reaches `agy` and finds out. Recap and compaction answers, a re-attached stream and a permission answer still go through. The hold lives in `quota-hold.json` in the state folder and is read at every check, so deleting the file lifts it without a restart. A quota notice with no reset, a rate limit or "No capacity" fails only the turn it ended.
- **Ban latch.** The adapter writes `BANNED` in the state folder when `agy`'s last output is the Terms-of-Service suspension notice, however the turn ended, or when an ACP error carries it (the sentence, or `TOS_VIOLATION` as an error reason). From then on every prompt gets HTTP 403, also after a restart. The file is read on every request: remove it only after the account is restored, and the next prompt goes through without a restart. If the file cannot be written, the latch holds in memory until the adapter restarts. The sentence quoted in the middle of a reply does not latch; a reply whose own last line quotes it does.
- **Not seen live:** `agy` 1.5.26's exact wording for these notices, a suspension arriving as an ACP error, the real `-32602` text, and how interactive Claude Code shows the 409 (the measurements above are headless).
- **Rewinds.** Claude Code history that moves backwards without a compaction is refused (including rewinds after an earlier compaction whose continuation fingerprint is unchanged). When a new compaction continuation summary arrives at `messages[0]` after compaction on another model — whether history shrank, stayed equal, or grew past `lastUserIndex` — the adapter resets the stale ACP binding, opens a fresh ACP session, and hands off the compacted context via `TMPDIR`.
- **Manual or auto compaction.** A manual `/compact` opens a fresh ACP session and hands the summary off; an auto or idle compaction keeps the warm one. The adapter tells them apart by the last `compact_boundary` in Claude Code's transcript. Claude Code can send the first request after a compaction before that boundary reaches the transcript, so a manual boundary older than the conversation's last turn here is not taken for this compaction: the turn re-reads the transcript for up to 1.5 s until the new boundary appears (logged as `compaction-boundary-wait`), and keeps the warm session if none does.

## Compatibility scope

Works: interactive and headless (`claude -p`) Claude Code turns on the main thread; `/model` and `/effort`; streaming text; permission cards; `/compact`; `/clear`; resuming a conversation after a restart; several folders at once up to `--max-processes`.

Headless `claude -p` main-thread turns are admitted. Before this, the adapter told the main thread from other requests by the "You are Claude Code" line in the system prompt. Claude Code 2.1.339 sends that line only from an interactive main thread: a headless main thread and every subagent open with "You are a Claude agent, built on Anthropic's Claude Agent SDK." instead. Every `claude -p` turn was therefore refused (seen live 2026-12-08), and a subagent request that did carry the interactive line would have been sent to `agy`. The subagent markers above tell them apart in both modes (request shapes captured 2026-12-08 from Claude Code 2.1.339 against a local fake endpoint). The request log records each main turn's `entrypoint` (`cli` interactive, `sdk-cli` headless).

Live on 2026-12-08 at 21:03 UTC, with the Router and the adapter at 4f465623: `claude -p --model claude-bccf-route-gemini-neon` asked for the newest commit subject. `agy` ran `git log` with its own tool and the run printed the right subject, exit 0 after 11 s. The adapter logged one main turn with entrypoint `sdk-cli` at effort `xhigh` (the route profile's default), and the Router logged one 200.

In headless use, nobody is there to answer a permission card. A turn whose `agy` action needs approval ends with the card as its output, and the pending request is cancelled when the card expires after 10 minutes. A follow-up `claude -p --continue` with the option number, sent within that time, would answer it; this was not run live. In `auto` mode most in-workspace commands run in `agy`'s sandbox without asking.

Does not work, by design:

- **No Claude Code tools, MCP servers or hooks** reach `agy`. It uses its own tools and its own skills; Claude Code's typed skills are plain text to it.
- **Network access depends on the sandbox.** In the tested sandbox, commands had no network. The host guard denies `BypassSandbox` retries unless `HOV_AGY_BYPASS=allow`. That retry rule does not restrict unsandboxed network access.
- **No non-base64 images, standalone tool results or non-streaming requests.** Base64 `image` blocks (`image/png`, `image/jpeg`, `image/gif`, `image/webp`) in the newest user message are forwarded as native ACP image blocks when `agy` advertises `promptCapabilities.image` (live-checked on `agy` 1.5.27, 2026-12-09), subject to `--max-image-bytes` (default 160,000 bytes, safely below the unverified ~192 KB truncation report). A standalone `tool_result`-only user turn is refused with 409; when a user switches `/model` into Antigravity after another model errored mid-tool-loop and Claude Code merges the new human text into the unanswered `tool_result` message, those `tool_result` blocks are folded into the one-time `TMPDIR` handoff digest. Subagents started by Claude Code's `Task` tool and side queries are refused, unless the profile's `sideRequests` sends them to ordinary routing.
- **One folder per conversation**, under the project roots, on the adapter's host.

**Token usage.** The final `message_delta` carries `input_tokens` as the size of the request Claude Code sent (its system prompt, tools and messages at 4 characters a token, an image at 1,600), and `output_tokens` as the turn's `outputTokens` from `agy`, thinking included. Claude Code reads input as its own conversation's size and compacts when it nears the route's window: against a local fake endpoint, Claude Code 2.1.339, which assumes a 1,000,000-token window for this route, compacted at 1,500,000 and not at 950,000 (2026-12-08). Until 2026-12-11 input was `agy`'s context (the last `usage_update` `used`), which rose to 414k-515k within a session while Claude Code's own history held 33k-65k, so Claude Code compacted every 10-35 minutes and before every continuation of a long turn. `agy` trims its own context. Input is not `agy`'s turn total either: that sums every model call in the turn; [Hermes' adapter](https://github.com/rhgo1749/hermes-antigravity-acp/blob/8ab6b2b/docs/acp-usage-telemetry.md) saw 861,529 summed cache-read tokens against a ~57K transcript. The full totals (`inputTokens`, `cachedReadTokens`, `cachedWriteTokens`, `thoughtTokens`, `outputTokens`, `totalTokens`) and the context size go to the adapter's `prompt-result` log line. When `agy` sends no usage (a turn that ends on a permission card, a cancelled turn), output is estimated from the streamed text. Set the account's billing type to `plan` so the dashboard does not price these subscription tokens as API spend.

## Long turns

A response older than `--yield-after-ms` (default 1,320,000 ms, 22 minutes, under the guard's cap) ends with `stop_reason: max_tokens` and a line saying `agy` is still working, while the turn goes on in `agy`. Claude Code 2.1.346 answers a `max_tokens` stop by sending the conversation again with an "Output token limit hit" reminder as the newest user message, at once and up to 3 times per human message; it compacts first when the history is large, and the continuation then holds only the summary (probed against a local fake endpoint, 2026-12-11). The adapter attaches that request to the running turn and streams what the last response did not deliver, including the turn's end if it finished meanwhile. Nothing is sent to `agy`, and a compaction in between keeps the same `agy` session. After the third continuation the response ends with `end_turn` and asks for a typed `continue`, which attaches the same way and starts a new count; any other message stops the turn and becomes the next one. A yielded turn that nothing continues is stopped, so a closed terminal does not leave `agy` working unwatched for good: after 5 minutes when it waits for Claude Code, after 4 hours when it waits for a typed `continue`. (The second wait was also 5 minutes until 2026-12-21; it had stopped 14 of the 19 turns that reached it.) A turn that finishes during the wait keeps its answer, and the idle `agy` process that holds it, until the wait ends. The answer is in memory only: after an adapter restart, or when another folder needed the last process slot, a `continue` goes to `agy` as a message instead, and its session still has the work. A `continue` typed after the wait stopped the turn shows what `agy` wrote meanwhile and that it was stopped; a second one sends it back to work. A waiting turn still counts in `/status` `activeTurns`. `--yield-after-ms 0` turns this off. The log lines are `turn-yield` and `turn-resume`.

**When the Router stops.** A client that disconnects (Esc, a closed terminal) stops its turn 3 seconds later. A full Router restart drops every client too, and none can return until the new Router listens, so for those 3 seconds the adapter also checks the Router's port: 8788 (the front guard) or 8080 (a Router without the guard), whichever answered when the request came in. If both did, it is the one whose `/health` page is a Router's. A Router on any other port needs `--router-port`. If the port refuses connections, the turn runs on for up to 4 hours and keeps its answer, the same wait as above. A typed `continue` picks it up where the last response stopped; a client that retries by itself gets the whole response again. The adapter can't tell a client that left on purpose while the port was closed, so that turn runs on as well and keeps its process slot, until the next message in its conversation replaces it or the wait ends. A permission request it raises meanwhile still expires after 10 minutes, which ends the turn. A Router update that keeps the port open leaves the 3 seconds as they are. `--router-port 0` turns this off. The log line is `router-lost`.

A continuation with no turn waiting (after an adapter restart, or when `agy` itself stopped on `max_tokens`) sends `agy` "Continue from where we left off." in the conversation's session; a continuation that was already answered before a restart is refused like any turn sent before. A second continuation while the first is streaming the turn is refused. Before this change, Claude Code continuing on its own while a turn ran would have stopped that turn.

## Disclosed limits

From the [Unit 1 report](reports/2026-12-08-antigravity-unit1-evidence.md):

- In the tested `auto` mode, `agy` ran sandboxed commands without asking. The startup hook requirement is independent of the sandbox and does not guarantee workspace-only writes.
- In Unit 1, `--sandbox` blocked network inside commands. A failed network command led to a `BypassSandbox` request.
- The tested `default` mode did not ask about every read and edit. ACP policy cannot reject a call it never sees. The private `TMPDIR` keeps temporary files apart from the workspace, not the process confined to either folder.
- A new `agy` process starts with agy's default model, thinking level and mode; the adapter re-applies them every time.
- `agy` updates itself; frames recorded against 1.5.25 and 1.5.26 may change.
- Google can suspend an account for a Terms-of-Service violation, and a repeat may be permanent. The adapter drives only the unmodified `agy`, with telemetry off, and latches on the first sign of a suspension.

- **Commits in a plain repository.** `agy`'s sandbox mounts the workspace's `.git` read-only, so `git commit` fails there (`Unable to create '.git/index.lock': Read-only file system`). `agy` then retries outside the sandbox, which the guard refuses unless `HOV_AGY_BYPASS=allow`. In a linked worktree, whose git directory is outside the workspace, the commit went through without a bypass (see [Live results](#live-results-2026-12-08)).
- **Turn length.** Behind a deployed Router the guard ends any response at its accepted-request cap (`GUARD_ACCEPTED_CAP_MS`, 1,470,000 ms by default, about 24.5 minutes). It is a fixed timer from the moment the guard accepts the request, and the adapter's pings and `agy`'s progress do not extend it ([timer table](solutions/integration-issues/translated-stream-keepalive-ping-timer-contract.md)). Each request gets its own timer, so a turn outlives it across responses (see [Long turns](#long-turns)). On a deployed Router, Claude Code continued 200 such stops by itself between 2026-12-12 and 2026-12-21.

- In `auto` mode `agy` announces a tool with a `tool_call` frame whose status is already `in_progress`, without a permission request (seen for `search_web`). The adapter's tool refusal therefore stops the turn after the tool has started; only a guard hook that denies the tool can prevent it.

### Live results (2026-12-08)

One run with real Claude Code 2.1.339 through a scratch Router to this adapter and the unmodified `agy` 1.5.26 (`gemini-4-neon` at `xhigh`, `auto` mode), the installed user hooks, and a disposable repository under the home folder with two linked worktrees:

- **Refusals that never start `agy`:** a hooks file without the guard (exit 78), a folder outside the project roots (409), and a conversation whose transcript is not where the adapter looks (409).
- **A real task:** fix two bugs, run the tests, and commit, in about 40 s. The commit writes into the main repository's `.git`, outside the worktree, and `agy`'s sandbox allowed it without a bypass retry.
- **Session ids:** `/clear` and `claude --resume` (which keeps the session id) both worked; after an adapter restart the conversation resumed its ACP session.
- **Cancel:** Esc stopped `agy` 3 s after the disconnect (the retry grace); the next turn was clean.
- **Refused tool:** `search_web` was matched by the `name` field of agy's `tool_call` frame and the turn stopped; the user saw the refusal after the non-streaming fix above.
- **Two folders:** at a cap of 1 the second folder's turn queued for about 30 s, then took the slot and resumed its session; at a cap of 2 two `agy` processes ran side by side and both committed in their own worktree.

The same route on a production Router (8.2.0) with the adapter built from `main` and run as the user service above, the same day: an everyday Claude Code 2.1.339 session picked the route in `/model` (after its model cache was refreshed, see step 5) and `agy` fixed two bugs and ran the tests in about 60 s. In that plain repository the commit failed in the sandbox and the guard refused the bypass retry (see [Disclosed limits](#disclosed-limits)). No ordinary request reached the account during the run or in the 5 minutes after it was resumed (46 production requests).

Later the same day, after a deploy put the adapter into the pinned build, the user service ran it through the launcher above. With `HOV_AGY_BYPASS=allow` added to the service and nothing else changed, the same repository's commit went through: `git add` and `git commit` each ran twice (the sandbox attempt, then the bypass retry), and the turn took 1 min 39 s.

Not run live: the frames of `schedule`, `swarm` and `run_workflow` (the refusal matches the same `name` field), and macOS.

## Design decisions

The 2026-12-05 plan ([#1129](https://github.com/StartupBros-com/hov-router/pull/1129)) was closed unmerged once the adapter shipped, as the plan itself said to do. Its history stays on that pull request. This section keeps what it decided.

- **Kept from the plan.** Google sign-in, model access and the agent loop stay in the unmodified `agy`, driven over ACP. It runs as the developer's user, on the host that owns the project.
- **Messages route, not task delegation.** The plan left open whether unmodified Claude Code could use `agy` as a drop-in Messages backend or would need an MCP tool that hands whole tasks to `agy`. The Unit 1 report showed that the Messages route works, so that route shipped. Under delegation, Claude would still make the controller-model calls, so Gemini would not replace the model.
- **No Router provider type.** The plan proposed a native Antigravity provider in Router, with its own execution type, connect flow and usage accounting. The adapter is instead the endpoint of an ordinary `anthropic-compatible` account created by hand ([Setup](#setup)), so Router needed no change. Sign-in stays in `agy`.
- **Picked explicitly.** The route runs when someone selects it in `/model` or names its model. Nothing sends eligible work to it automatically.
- **Gemini API route removed.** A route over the Gemini API's OpenAI-compatible endpoint also shipped ([#1133](https://github.com/StartupBros-com/hov-router/pull/1133)). It spends an API key's credit, not the subscription, so it was taken out of production.
- **Plan sign-in not available for Router.** On 2026-12-09 Google launched a fixed 30-day pilot (through 2027-01-09, [Use your Google AI Ultra plan in eligible coding agents](https://aistudio.google.com/docs/google-ai-plan-in-other-apps)) using OAuth (`generative-language.peruserquota`), host-bound RFC 9449 DPoP refresh tokens (7-day reconnect), and the native Gemini Interactions API (`v1beta/interactions:createPerUserQuota`) under Unpaid Services data terms. The pilot is restricted to seven allowlisted coding agents (Amp, fx, Hermes Agent, omp, OpenClaw, OpenCode, and Pi) with a separate monthly bonus allowance, offers no public application path, and explicitly prohibits unlisted apps, unofficial plugins, and proxies (warning of permanent loss of access to the feature). Router therefore has no approved client and must not proxy or reuse another app's client. Google's pilot docs reaffirm Antigravity (including ACP and headless CLI mode) as the primary home for Ultra with the highest weekly limits.

The initial feature, display, bench-retry, and `-32002` recovery trackers ([#1160](https://github.com/StartupBros-com/hov-router/issues/1160), [#1162](https://github.com/StartupBros-com/hov-router/issues/1162), [#1166](https://github.com/StartupBros-com/hov-router/issues/1166), [#1177](https://github.com/StartupBros-com/hov-router/issues/1177), [#1178](https://github.com/StartupBros-com/hov-router/issues/1178), [#1196](https://github.com/StartupBros-com/hov-router/issues/1196), [#1216](https://github.com/StartupBros-com/hov-router/issues/1216)) track the native Claude Code parity milestones on `main` (live verification remains required after deploy + service restart).

## Tests

`packages/agy-adapter/src/__tests__` drives the adapter over HTTP against `fixtures/fake-agent.ts`, a fake ACP agent built from public recordings of agy 1.5.x frames. It never starts the real `agy`. Run the files one at a time:

```bash
bun test packages/agy-adapter/src/__tests__/admission.test.ts
bun test packages/agy-adapter/src/__tests__/lifecycle.test.ts
bun test packages/agy-adapter/src/__tests__/pool.test.ts
bun test packages/agy-adapter/src/__tests__/open-lock.test.ts
bun test packages/agy-adapter/src/__tests__/handoff.test.ts
bun test packages/agy-adapter/src/__tests__/side-requests.test.ts
bun test packages/agy-adapter/src/__tests__/errors.test.ts
bun test packages/agy-adapter/src/__tests__/guard-and-config.test.ts
bun test apps/cli/src/__tests__/agy-adapter.test.ts
```
