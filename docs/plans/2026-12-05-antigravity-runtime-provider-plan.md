---
title: Native Antigravity runtime integration
type: feat
date: 2026-12-05
status: proposed
---

# Native Antigravity runtime integration

## Status and purpose

This is a proposed architecture for using a personal Google AI Ultra subscription from Claude Code through HoV Router. It is a planning document, not an implemented provider or evidence of live subscription traffic. The code review baseline is [`6984cf0`](https://github.com/StartupBros-com/hov-router/tree/6984cf077f4e9c94dcc56947c54b9af897ac4f03), Router 8.1.0; external sources were checked on December 5, 2026.

The consumers are the developer implementing the Antigravity provider and the reviewer accepting its Claude Code integration. This plan gates that feature because the inspected interfaces have different credential, tool-execution, and workspace ownership: treating them as interchangeable can duplicate actions or execute in the wrong project. When the selected integration passes acceptance, move its supported behavior into the maintained provider/client documentation and delete this plan, retaining a short decision summary there and the history in Git.

## Recommendation

**Add a native Antigravity provider whose execution is owned by the unmodified official runtime. Reuse Router's account, setup, routing, and accounting systems. Run the runtime on the host that owns the project.**

The user experience should be one connect/reconnect flow, one account identity, and one place to see routing and usage. Google authentication remains inside Google's runtime. Sharing the existing lifecycle is the DRY goal; copying a token-refresh implementation into a different execution model is not.

Three decisions are proposed now:

1. **Official runtime boundary.** Use documented ACP interfaces, initially `agy acp`. The native process owns Google sign-in, model access, and its agent loop. HoV owns installation/status integration, policy, and the client connection.
2. **Local execution boundary.** Run that process under the developer's OS identity beside the actual worktree. Router remains the central account and policy service. A co-located deployment uses the same code only when its workspace and user context are explicitly configured.
3. **Shared orchestration, separate execution types.** Reuse current setup and routing owners; distinguish a model request from an agent task. Do not pretend ACP is an HTTP bearer-token provider.

**The Claude Code transport remains a decision to prove.** The requested outcome is automatic use of Ultra from the existing Claude Code workflow, ideally through transparent routing. ACP support alone does not establish that unmodified Claude Code can use Antigravity as a drop-in `/v1/messages` backend. The first implementation unit tests that exact boundary before substantial persistence or UI work.

If transparent routing cannot preserve execution ownership, permissions, and retries, an explicit local MCP task tool is a useful alternative. It lets Claude delegate whole tasks to Antigravity, but Claude still makes controller-model calls. Record that as a different product mode; do not claim it fulfills transparent model replacement.

Success means useful eligible work consumes the personal plan, with observable model/usage provenance, correct project changes, and no paid spillover. It does not mean exhausting quota for its own sake. A durable architecture isolates changing upstream contracts; it cannot make a third-party protocol permanently unchanging.

## Evidence and what it establishes

| Evidence | Finding | Architectural consequence |
| --- | --- | --- |
| [Google's current terms, section 6][google-terms] | The documented distinction is between supported use of the unmodified runtime and exporting credentials or turning the harness into a raw inference proxy. Supported wrappers, headless calls, and tool/subagent integrations are described. | Keep Google's runtime and agent loop intact. Bind an individual entitlement to its owner; do not add a Google account pool shared across users. This is not a blanket endorsement of an unbuilt HoV adapter. |
| [Google's FAQ][google-faq], read December 5 | Its third-party-software question names Claude Code, OpenClaw and OpenCode, and answers with the same split as section 6: wrapping the unmodified harness through ACP, headless use, and tool/subagent calls are permitted; exporting credentials, raw-model proxying, and pooling are not. Its next answer repeats that headless `agy -p`, including calls from another harness, is permitted, while raw-model proxying and pooling are not. It adds that connecting a third-party agent directly to Gemini models outside Antigravity needs a Gemini API key. An older FAQ sentence, quoted in one Hermes plugin's documentation, said wrapping is "not supported under consumer plans"; the December 5 FAQ no longer contains it. | Naming Claude Code in the question does not endorse a Messages gateway in front of it. The FAQ supports the pattern this plan relies on, an unmodified runtime behind a third-party interface; whether a specific HoV adapter stays inside it is decided by the execution-ownership rules below. Claude Code's own agent loop driving Gemini as a bare model would need an API key, which this plan does not use. |
| [Rody Davis's December 1 clarification][rody-provider] and [parent][rody-parent] | The exact post distinguishes the rebuilt ACP/headless provider from earlier OMP OAuth/proxy implementations and links discussion 17950. | A provider in a third-party UI can use the supported runtime pattern. Requiring a separate Meridian service is not inherent to that pattern. |
| [OMP discussion 17950][omp-discussion], especially the December 2 explanation | OMP submits a turn, Antigravity executes its tools, and OMP displays results while suppressing re-execution. | Preserve one execution owner. OMP's internal `kCursorExecResolved` marker is not an ACP field or something Claude Code is known to understand. |
| [Pinned OMP fork][omp-fork] | The referenced implementation is a separate fork/branch. Its credential ownership and process lifecycle are useful examples. | Do not label arbitrary current OMP providers, token-export code, historical runtime pins, or automatic permission approval as the approved implementation. |
| [Google's ACP integration][google-acp] and [ACP tool semantics][acp-tools] | The official process exposes sessions, native model options, and permission interaction. Tool updates report agent execution. | Separate execution reports from actual requests for a client to perform an operation. |
| [Headless documentation][google-headless], [usage command][google-usage], and [Rody's usage reply][rody-usage] | Task token counts and remaining subscription allowance are different. The documented standalone usage command is `agy -p "/usage"`. | Use supported reporting; do not call an internal quota endpoint or infer remaining allowance from token totals. |

Direct X retrieval was unavailable when this plan was first written, so the exact authored posts and replies were read through an [indexed thread copy][rody-copy]. A later direct read of the [parent post][rody-parent] on December 5 confirmed its full text, which lists four conditions for using Antigravity in other tools: do not modify the harness or binary, use only the ACP or headless `-p` method, do not use internal APIs, and do not pool accounts. The linked GitHub discussion and Google documentation were read directly. The older November policy description in the discussion must not override the later December clarification. No source above proves HoV-to-Claude-Code compatibility, and no live Google login or inference test was performed for this plan.

## Architecture and ownership

The diagram describes the proposed ownership split. The choice of Messages adapter versus MCP task adapter is deliberately unresolved until the feasibility gate.

```mermaid
flowchart TD
    CC["Claude Code"] --> Adapter["Local HoV client adapter"]
    Adapter -->|"Authenticated plan and result calls"| Router["HoV Router accounts and policy"]
    Router --> DB["Existing Router database"]
    Adapter -->|"ACP session"| AGY["Official Antigravity runtime"]
    AGY --> Workspace["Explicitly bound local worktree"]
    AGY --> Google["Google personal subscription"]
```

| Owner | Responsibilities | State it owns |
| --- | --- | --- |
| Router | Account identity; eligible model/account selection; setup job lifecycle; route revisions; usage/result persistence | Existing account and routing records, non-secret runtime bindings, recorded task outcomes |
| Local HoV adapter | Workspace enrollment; authenticated policy calls; ACP connection; permission delivery; task deduplication and cancellation | Local task/session association and a minimal crash-recovery journal |
| Official Antigravity runtime | Google authorization; model execution; agent loop; native tools and session state | Google credentials and native configuration/session storage |
| Claude Code | Its outer conversation and any work it performs itself | Claude conversation and native client configuration |

All network calls needed by the initial local driver are client-initiated. Do not introduce an inbound worker daemon, message broker, remote filesystem synchronization, or a second routing service. A local Messages front end, if selected, must forward ordinary non-Antigravity traffic through Router's existing path rather than reimplementing provider selection locally. It is a feasibility candidate, not an existing component.

The initial runtime component is concrete Antigravity code. Extract a general executor framework only when a second real consumer demonstrates a shared contract.

### Provider contract

Introduce explicit execution and credential ownership alongside common provider metadata. This sketch expresses the distinction; it is not a committed schema or a demand to rewrite all providers:

```ts
type ExecutionKind = "model-request" | "agent-task";
type CredentialOwner = "router" | "official-runtime";

// Proposed Antigravity metadata
const antigravity = {
  executionKind: "agent-task",
  credentialOwner: "official-runtime",
  defaultBillingType: "plan",
};
```

Existing HTTP providers keep their current execution interface and defaults. Common registry metadata can expose models and capabilities without requiring the runtime adapter to manufacture `buildUrl`, an API key, or a fake HTTP response. Extend the execution boundary only as far as the proven client transport requires.

An agent task needs a stable task ID and input fingerprint, authenticated caller/runtime/workspace binding, selected model, native session association, task content, and cancellation. Normalized events distinguish assistant output, execution progress, permission requests, usage observations, and terminal outcomes. Never emit forged Anthropic thinking/signature blocks or rebrand already-executed actions as client tool requests.

## Cross-repository integration

For the managed HoV environment, this feature spans Router, hov-stack, and the personal dotfiles layer. **One implementation supplies the capability; the environment layers install, select, and launch it.** Standalone Router users must not need hov-stack or a private dotfiles repository.

The public integration review inspected hov-stack at [`c5b33fe`][stack-snapshot]. Personal configuration informed the proposed adoption boundary, but no private configuration contents, machine inventory, or credential values belong in this public plan. Repository source inspection does not establish which symlink, shell, or configuration is currently active on a live host.

| Repository | Proposed responsibility | Integration boundary |
| --- | --- | --- |
| **hov-router** | Official runtime/ACP implementation; account and task lifecycle; model/routing/usage semantics; client-only connector commands and status; supported runtime-version policy | Publish one callable setup/status/execution contract. Keep client enrollment and transport-setting behavior in the existing [`claude-code-setup.ts`](../../packages/cli-commands/src/commands/claude-code-setup.ts) owner. Client-only use must not initialize another Router server or database. |
| **hov-stack** | Optional installation/detection through existing setup; harness reconciliation; client registration; shared launch integration and diagnostics | Call Router-owned commands and consume their version/status result. Reuse [`setup`][stack-setup], [`sync.sh`][stack-sync], and the [`hov-setup` workflow][stack-hov-setup]. Do not add an independent Google login implementation, version pin, provider selector, or task retry loop. |
| **Personal dotfiles** | Host opt-in and non-secret defaults; adoption through the shell entrypoint actually installed on that machine | Use the existing overlay mechanism and call shared code where needed. A thin preference or launcher change may suffice; no dotfiles change is required if the selected integration already works through its current contract. |

Google credentials, native sessions, and host-local Router credentials remain outside tracked configuration. The reusable connector owns its process lifecycle; hov-stack can install a user service through existing mechanisms only if the proven transport needs one. ACP over stdio alone does not justify a permanent daemon or a second supervisor.

### Resolve the existing configuration overlaps

The current repositories do not yet have a single owner for every transport field. Three concrete observations need implementation treatment:

1. **Endpoint reconciliation can undo connector selection.** Router's client setup writes `ANTHROPIC_BASE_URL`, while hov-stack's [`reconcile_runtime_env()`][stack-sync] derives that field from the host role and merges it over live settings. A one-time write of a local connector URL is therefore insufficient. Prefer an explicit per-launch connector configuration that leaves the shared Router origin intact. If persistent selection is necessary, teach the existing role/configuration resolver that selection; do not have setup and sync repeatedly overwrite each other.
2. **Key installation already has overlapping writers.** The stack's [`hov-router-key-install`][stack-key-install] also writes Router custom headers. Keep new enrollment behavior in Router's existing contract, and have any stack wrapper changed by this feature delegate to it. Avoid a third Antigravity-specific settings writer. Preserve the native Claude login, unrelated headers/settings, and existing credential locality.
3. **A tracked shell file is not proof of installation.** hov-stack's [layout contract][stack-layout] explicitly excludes its root `.bashrc` from public setup. Determine the installed launcher's source before changing it. If common launch glue must move into hov-stack, migrate the actual consumer to call that helper; do not maintain new provider logic in two shell-file copies.

Use one compatible runtime selection and one installation implementation. Hov-stack should invoke the Router-owned installation/validation path rather than independently upgrading `agy` through a generic updater. Repeat setup must preserve the account/runtime binding and must not create duplicate keys, processes, or client registrations. Signing into Google's runtime remains a native user interaction; cloning a repository is not sign-in.

### Test the real launch paths

The existing [managed launcher contract][stack-launcher] includes an authenticated gateway preflight, explicit-setting precedence, and native fallback. Other destinations/selectors can bypass that managed path. A local Messages front end must therefore integrate with the applicable readiness/auth contract and explicit route policy; merely answering `/v1/messages` does not establish everyday launch compatibility. A pinned Antigravity selection must not silently become native Claude when the connector is unavailable.

The [headless model helper][stack-headless] also applies a default model only within its existing local-gateway scope. Interactive shell functions, Agents View, and background/headless callers do not all enter through the same wrapper. Identify supported entrypoints and validate their effective model, endpoint, and workspace individually. Launcher success is not evidence that every other entrypoint is wired correctly.

ACP does not itself require a new skill, plugin, or MCP server in Claude Code. If the selected product mode is MCP task delegation, register it through the harness's actual [MCP placement and approval rules][stack-mcp], with project-scoped stdio where appropriate. Do not write an ineffective `settings.json.mcpServers` entry or register an unrestricted agent globally just to simplify setup. Claude Code hooks and approvals must not be claimed to govern tools executed inside Antigravity without a demonstrated bridge.

The cross-repository acceptance run must demonstrate:

- A fresh setup and repeated setup yield one intended binding and no local Router server/database on a client-only machine.
- Setup, update, sync, and SessionStart reconciliation preserve the selected mode, Router authentication, explicit model pins, and unrelated settings.
- The normal installed interactive launcher, Agents View, and applicable headless/background paths have tested behavior; unsupported paths are named explicitly.
- Connector unavailability, an incompatible runtime version, and cancelled login produce a useful status without silently changing the selected provider or billing mode.
- A small real task still reaches the intended runtime after reconciliation and a client restart. A direct native-binary experiment alone does not close this integration check.

Implement Router's reusable contract first, then the hov-stack consumer, then any necessary personal-overlay adoption. Keep those as linked implementation PRs with compatible version boundaries. Enable automatic usage only after the integrated launch/reconciliation check; do not open speculative scaffold PRs in every repository before the client transport is chosen.

## Account setup and authentication

### Reuse the current durable lifecycle

The setup coordinator already owns idempotency, immutable account IDs, leases/recovery, and routing finalization. Extend that owner with a runtime-authorization driver; do not create a second setup database or a shell-script-only onboarding state machine.

Its current provider type and database CHECK accept Qwen/Codex, and its authorization view requires a verification URL and user code. The extension must therefore include a typed authorization-view/result variant for runtime login, the provider constraint migration, and a local-driver completion channel. Do not invent a device code or put a runtime reference into a token field to fit existing types.

The intended flow is:

1. Create or recover the existing setup job using its idempotency key and fingerprint. Bind it to the authenticated caller and intended runtime. Reusing a key with different input is a conflict.
2. The local adapter locates a supported official binary and validates its identity/capabilities. If installation is needed, use the official distribution and the selected version's verification mechanism.
3. Inspect ACP's advertised authentication methods. Use `oauth-personal` through its documented method when offered, or the documented [native interactive login][google-install]. Protocol-driven and terminal authentication are [different contracts][acp-auth]; use only an advertised method type and ID.
4. The runtime completes sign-in locally. The authenticated driver reports completion, runtime/profile identity, and observed models to the same job; the server does not receive Google's grant.
5. Commit the account and non-secret binding idempotently, then use existing routing preview/finalization. Show partial routing outcomes instead of silently widening membership.

Reauthorization updates the same account and profile binding. Browser reload, duplicate CLI invocation, a dropped callback, or lease recovery must not create another account or duplicate family membership. Finishing an old job cannot replace a newer binding. Recovery can require renewed user interaction; it must not claim an interrupted sign-in succeeded.

### Credential and caller identity

Keep account `api_key`, `access_token`, and `refresh_token` columns `NULL`. Persist an opaque runtime/profile reference, connection state, and permitted owner binding. Explicitly bypass Router's OAuth token refresh for `credentialOwner: "official-runtime"`; a no-op refresh adapter would conceal the wrong ownership.

Use the existing authenticated API-key identity or verified dashboard identity for enrollment. Current API-key roles are not a full person/tenant ownership model. The first supported arrangement is one personal entitlement and its explicitly enrolled client credentials; a shared or anonymous credential cannot establish distinct owners. Additional devices require explicit bindings for that same owner, not automatic account pooling.

Propose a small `account_runtime_bindings` relation with a stable account reference, authenticated principal, runtime ID, and opaque profile reference. Enforce uniqueness appropriate to the chosen single-owner binding. The final key shape follows the proven multi-device requirements, rather than guessing a general tenancy schema. Implement both fresh-install and existing-database migrations.

Google's private credential store stays under the native runtime's control. HoV must not read token files, export/refresh Google tokens, spoof an official-client identity, or call internal inference/usage endpoints. Launch with an explicit environment that cannot accidentally select API-key or Cloud authentication; preserve the documented environment required by the local OS and runtime.

## Workspace authority and permissions

**A model request does not authorize filesystem execution on Router's host.** Production Router is a privileged service that holds every account's credentials; it must not become the implicit owner of an agent's shell/file tools. Where a Router unit runs unprivileged on the same host and under the same identity as the Claude Code sessions it serves, a co-located mode is technically reachable. It remains an explicit opt-in. Router's deploys replace the backend process while counting in-flight requests, not child processes, so a co-located runtime child needs its own shutdown handling to avoid being killed mid-task or orphaned.

The local driver binds an explicit canonical project/worktree under the invoking user's identity. The server knows an enrolled workspace identifier, not an arbitrary execution path supplied by a prompt. Check authorization independently of model content, forwarded session headers, source IP, or strings in Claude Code's system prompt. Existing agent-discovery paths and session-account observations are not execution authority.

A `cwd` is context, not a sandbox. The first writable acceptance run uses a disposable worktree and a constrained OS/runtime permission configuration. Enforce any promised path and command restrictions with actual sandbox/permission mechanisms, including symlink handling; do not promise confinement merely because `session/new` names a directory. A router-host mode is allowed only as an explicit co-located configuration under an appropriate unprivileged identity.

During a delegated writable turn, one agent owns the affected worktree. Start with one active mutating task per workspace and prevent HoV from dispatching overlapping writes. This cannot stop the user or an unrelated process from editing the files; surface conflicts and inspect the resulting diff. Parallel mutating agents require separate worktrees or a later proven ownership mechanism.

[ACP permission requests][acp-tools] must reach a real decision channel before the action proceeds. Return the actual offered option ID, not a guessed constant. If interaction is unavailable, deny/cancel and report that outcome. Never silently replace the missing path with blanket approval or a permission-bypass flag.

Without a working decision channel every native edit is cancelled and the Gemini route cannot do useful work, so Unit 1 tests these candidates in order:

1. **An explicit per-workspace policy chosen before the turn.** The ACP session stays in Antigravity's `default` mode. T3 Code found that the CLI's ACP side rejects its `yolo` and `auto_edit` modes and offers `auto` only on some sessions, and the headless `--mode accept-edits` option does not apply to ACP. The adapter answers each request from a policy the user set for that enrolled worktree, for example "edits inside this worktree yes, commands ask". It always picks the offered option by its `kind`, and fails closed for anything outside the policy, including paths outside the worktree after symlink resolution. Run it with `agy acp --sandbox` where available. The policy is the user's earlier decision, recorded with the session, not a blanket approval.
2. **Approval at the turn boundary.** When a request falls outside the policy, the adapter ends the Claude Code turn with the pending action shown as text: what, where, and the options offered. It keeps the ACP request open, and the user's next message answers it with the matching option ID. The wait is bounded. A timeout, an unrelated message, or a cancelled turn cancels the request. This needs a proof that the held prompt survives between Claude Code requests and that a late answer cannot approve a different action.
3. **MCP elicitation**, only if the whole-task delegation mode is selected (see below).

For MCP, test supported elicitation against the installed Claude Code version, including decline, timeout, and cancellation. [Claude Code documents mid-task elicitation][claude-mcp], but that is not evidence that every headless or remote surface provides an interactive approval UI. Approving the outer task is not automatically permission for every nested action. Any preauthorized native policy must be explicit and remain within the user's existing project permissions.

## Session lifecycle, retries, and cancellation

One local owner manages each native session, keyed to caller, runtime/profile, workspace, selected model, and conversation. Session IDs from a client are correlation data, not authorization. Keep auxiliary Claude Code requests, independent conversations, and different worktrees separate. Do not resend a full accumulated conversation as a new executable task on each request. Prove continuation and compaction behavior with the real client.

Negotiate [session restore/configuration capabilities][acp-sessions]. Do not assume `session/load` and `session/resume` are interchangeable, or replay history as new work. A model, workspace, or permission-policy change must explicitly continue or create a session according to the runtime contract.

Task state must distinguish `prepared`, `dispatched`, `running`, `completed`, `failed`, `cancelled`, and `interrupted-unknown`. The local journal records the dispatch boundary durably before `session/prompt`. Repeated requests with the same reliable identity return the running task or cached terminal result; mismatched fingerprints fail. Unidentifiable retries cannot be assumed safe.

**Once dispatched, no automatic retry or cross-provider failover.** Antigravity may edit files before emitting output. Zero received tokens therefore says nothing about side effects. If a crash occurs between the journal write and native acknowledgement, conservatively report uncertainty unless the native session provides an authoritative outcome. The guarantee is no deliberate duplicate dispatch of a known task, not exactly-once filesystem effects across arbitrary crashes.

Reuse central request/attempt IDs and accounting. The local journal exists only to prevent duplicate dispatch and recover active work; it is not a second analytics store. Bound terminal retention and payload size. Router records progress/results but does not run a competing execution retry loop.

[Cancellation][acp-prompt] sends `session/cancel`, resolves outstanding permission requests as cancelled, and consumes the original prompt's terminal response. Late updates must not reopen a completed task. Apply a finite cleanup grace, then terminate the owned process group if necessary and record incomplete cleanup truthfully. Cancelling does not undo edits already made. Test cancellation against a delayed fixture write, and inspect actual child-process termination rather than treating an HTTP disconnect as proof.

## Runtime compatibility and maintenance

Initially implement ACP v1 and advertise only capabilities actually supported by the adapter. [`initialize`][acp-initialize] must use honest HoV client identity; an unsupported negotiated major version ends the connection with an actionable error.

Record a compatibility tuple: official runtime family, version/artifact identity, verification metadata, ACP major version, observed capabilities, and HoV adapter version. The CLI and [separately distributed standalone ACP agent][acp-registry] have different artifacts and release histories; do not compare their version numbers as one release train.

Prefer the official CLI for the first implementation because it also supplies documented login, model discovery, and usage commands. CLI 1.5.25, installed through Google's install script on a Linux x86_64 (WSL2) host on December 5 and inspected only through its help output, offers:

- `agy acp` with `--login` (interactive Google sign-in for ACP, then exit), `--sandbox`, `--process-per-session`, `--add-dir`, `--agent`, and `--disable-telemetry`. Its `--dangerously-skip-permissions` flag stays forbidden here.
- A multi-turn headless mode, `agy -p --input-format stream-json --output-format stream-json`, which reads one NDJSON message per line and runs a turn for each. It is the documented fallback transport if ACP fails the real-client gate.
- `--effort low|medium|high|xhigh|max`, `--mode accept-edits|auto|plan`, and the `agy models` and `agy usage` subcommands.

The installer also appends a `PATH` line to the user's shell profiles. The CLI updates itself in the background during regular runs, so the version can change between sessions. The compatibility tuple must therefore be read from the running binary for each session, not assumed from install time, and a managed host needs a supported way to hold the version inside the known-compatible range. Do not copy the older OMP pin or silently install an unqualified latest release. Resolve a supported artifact during implementation, keep a bounded known-compatible range, and re-run the real-client checks before promoting it. Preserve active sessions across configuration changes where supported; never replace their executable mid-turn.

Do not patch the binary, replace its native tool set with a synthetic bare-model loop, or feed an external agent's full system/tool machinery into it as an inference backend. Supported task instructions and extensions remain available, but their presence does not erase the execution boundary.

## Reuse from existing open-source integrations

Several open-source agents already drive Google's runtime. A December 5 survey read their code in shallow clones at the commits shown, and a separate pass re-read each license file and spot-checked the compliance and reuse claims against fresh clones. **Most of them run Antigravity in a shape this plan forbids, so being listed in a plugin catalog or shipping in a popular tool is not evidence of compliance.** Reuse decisions follow the shape, not the project's popularity.

Limits of that survey: most readers lost shell access partway and finished by reading files without search, so some files were read in ranges rather than exhaustively; a fan-out cap left a few compliance and reuse claims unchecked by the second pass; and several failure reports below come from project READMEs or from older `agy` releases (1.2 to 1.5.17), not from 1.5.25. No cloned code was run. Treat the failures list as hypotheses for the Unit 1 checks, not as observed behavior of the selected runtime.

| Project (commit) | License | How it runs Antigravity | Decision for Router |
| --- | --- | --- | --- |
| [T3 Code][t3code] (`cdfc3a7`) | MIT | `agy acp` as a third-party UI. Antigravity runs its own tools; T3 declares no client file-write or terminal capability, and its own approval mode shows Antigravity's permission options to the user. Gray: its quota probe copies the token file into a private home, it reads Antigravity's private session database for turn outcomes, and its generic ACP permission policy allows by default in full-access mode or when no sandbox is set. | **Primary reference.** Port the session recipe, permission and question handling, and progress labelling. Port the policy without its allow-by-default branches. Do not copy the quota probe or session-file reads. |
| [Takalele/oh-my-pi][omp-fork] (`210ad1c`) | MIT | Registry ACP binary as a model in a third-party UI; renders Antigravity's own actions without re-executing them. Auto-selects `allow_once` for every permission request. | **Vendor the process transport with attribution; port the rendering logic.** Do not copy the auto-approval or the stale 1.4.5 pins. |
| [carrion256/omp-antigravity][carrion-omp] (`25ec0d0`) | none published | `agy acp --stdio` and headless `-p`; strict flag denylist; never sends the host's tools. Adds the bypass flag when no UI is attached. | **Ideas only** (no license). Its delta-only prompting and resume fallback are worth porting. |
| [can1357/oh-my-pi][omp-upstream] `antigravity-cli` (`8079c28`) | MIT | Strips Antigravity's tools, re-issues the model's calls as host tools over an MCP bridge, passes the bypass flag, and exports and refreshes the OAuth token itself. | **Do not reuse.** Prohibited on both counts. |
| [rhgo1749/hermes-antigravity-acp][hermes-acp] (`56945d5`) | MIT | Official ACP binary with native tools disabled and work re-issued as host tools; optional multi-account mux. | **Do not reuse the design.** Its permission-frame fixtures (1.4.0), process-group teardown, and stderr-classification lessons are useful. |
| Hermes headless plugins ([soyelmismo][hermes-soyelmismo], neerazz, Realtyxxx, gogogoogle) | MIT | Mostly tool re-issue or token-file linking around `agy -p`; gogogoogle delegates whole tasks. | **Knowledge only.** The stream-json event schema, quota output, and error strings help a headless fallback. |
| [rynfar/meridian][meridian] (v1.97.0) | MIT | Claude Code to `agy` bridge that parks Claude Code's tools behind MCP and needs the bypass flag. | **Do not reuse the runtime.** Its Claude Code session-identity and auxiliary-request classification code is MIT and worth porting. |
| [@agentclientprotocol/sdk][acp-sdk] 2.12.1 | Apache-2.0 | Official ACP library; no direct runtime dependencies, but a required `zod` peer dependency; Web-stream framing. | **Take as the dependency**, pinned exactly, stable v1 entry only, after a Bun smoke test against a fake agent. Record its notice. |
| [acpx][acpx] 0.23.0 | MIT | Node CLI client with approve-all modes, its own session store, and the registry binary. | **Do not depend on it.** Port its rule that cancels permission requests with no active owner. |

### What to take, by Router component

- **ACP client:** the official SDK, with Router-owned transport code adapted from the Takalele fork's `packages/utils/src/antigravity/connect.ts`: spawn in its own process group, divert non-JSON stdout, write stdin without blocking, and kill the group as a backstop.
- **Session recipe (from T3 Code):** resume rather than load, since loading replays tool calls; authenticate eagerly; on cancel, wait for the prompt response, then kill after a short grace; advertise no client file-write or terminal capability so Antigravity edits natively. Send only the new user turn on a resumed session. A cold session's bounded context is labelled as history so it is not taken as new work.
- **Model and effort:** set both through `session/set_config_option`, finding the effort option by its `thought_level` category rather than a hard-coded ID. Fail loudly when the account does not advertise the requested model.
- **Permissions:** select options by `kind`, never by title. Requests whose `toolCallId` starts with `interaction_` are questions with one `allow_once` option per answer. Surface them as questions and never auto-select one. A request with no live decision channel is cancelled.
- **Progress rendering (ported from the Takalele fork and T3 Code):** link a permission echo to its execution frame by ID or by kind and target; drop echoes for denied or never-run calls; close open blocks at turn end; show commands with their exit status. Router emits all of it as labelled text. It never emits `tool_use` or `server_tool_use`, whose only existing producer in Router is web search.
- **Claude Code request identity (ported from Meridian):** derive the conversation from `metadata.user_id`, key subagents by `x-claude-code-agent-id`, and send title, progress-caption and other side requests away from the runtime. These strings are version-specific, so keep fixtures per Claude Code version.
- **Install and verification:** reuse the pattern of a host-allowlisted URL, a mandatory digest, and an atomic rename from T3 Code's `antigravityCliRelease.ts`, or Router's existing deploy patterns. Never reuse another project's digests.

### Failures other implementations hit

- **Silent auto-approval** in two of the three compliant-shaped clients, and the bypass flag in every tool-re-issue design.
- **History replay** (Hermes core resends the whole transcript every turn), and a replay that produced two identical writes after a backend replacement (Meridian).
- **Orphaned children:** an Antigravity worker held a conversation for 17 hours after its parent exited, and the extracted `localharness_external` process can outlive the server.
- **Silent waits:** Antigravity retries rate limits internally for several minutes with no output, so the SSE stream needs keepalives rather than a short idle timeout.
- **Quota notices as answer text:** newer versions report exhaustion as a final assistant line (`Quota reached … Resets in …`). Hold such lines back and surface a rate-limit error instead.
- **Two processes on one login** contend for token refresh, and the loser reports that it is signed out. One owner per account and host.
- **Unknown conversation IDs** start a new conversation and still report success; very long single messages are truncated to their head.
- **Post-prompt work:** Antigravity's scheduler can resume after the prompt returns. Unattended permission requests after the turn ends are denied.
- **stderr misclassification:** informational lines containing rate-limit words were read as 429s. Classify by severity.

## Models, usage, and subscription-only operation

Discover models from the signed-in runtime's supported model/configuration interface, with [`agy models`][google-headless] as a documented inspection path. Store actual model IDs and capabilities; do not derive availability or quality from sample documentation, list position, or an old Gemini version name. Reject an unavailable pinned model truthfully.

### Selecting a model and effort level in Claude Code

The target experience is choosing a Gemini model in Claude Code's `/model` picker and setting `/effort xhigh`. Claude Code supports two documented ways to show a non-Claude model in its picker ([model configuration][claude-model-config], [gateway model discovery][claude-gateway-discovery]):

- **Gateway discovery through a route profile.** With `CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1`, Claude Code calls `GET /v1/models?limit=1000` at startup and keeps only IDs that contain `claude` or `anthropic`, so a bare `gemini-4-neon` never reaches the picker. Router already lists route profiles as `claude-bccf-route-<id>` rows ([`model-route-profiles.ts`](../../packages/proxy/src/model-route-profiles.ts), [picker learning](../solutions/integration-issues/claude-code-model-picker-wrong-labels-and-frozen-discovery-cache.md)), with the served model as `display_name`. A Gemini row is therefore a profile pinned to the runtime account with `exclusiveAccount`. `exclusiveAccount` reserves the account for exact profiles, but it does not bind it to a client. Add an owner check (the calling key belongs to the account's owner) before the row is listed or a request is admitted.
- **A single custom entry.** `ANTHROPIC_CUSTOM_MODEL_OPTION` adds one model ID without validation or filtering. `ANTHROPIC_CUSTOM_MODEL_OPTION_SUPPORTED_CAPABILITIES` declares its features.

Claude Code enables effort levels by recognizing model IDs, and a Gemini ID is not recognized. Its documentation says such features stay disabled unless the capability is declared, for example `effort,xhigh_effort`. Discovered models have no documented capability field, so the Unit 1 experiment must check which selection path actually delivers the requested level. A route profile's existing `defaultEffort` field can pin `xhigh` for a Gemini row when the client sends no effort, so the picker row alone can deliver the target level. Map the effort Claude Code sends (the Messages `output_config.effort` field) to the runtime's native thinking-level option. Use only levels the runtime advertises for the model; Google documents low, medium, high, and xhigh for Gemini 4 Neon. Clamp anything else to the nearest advertised level and report the effective level.

Anthropic documents that it does not support routing Claude Code to non-Claude models through a gateway. Router already does this for other providers; it is a support boundary, not a terms question.

Keep three observations separate:

| Observation | Meaning | Required behavior |
| --- | --- | --- |
| Runtime task usage | Tokens/counters reported for completed or active work | Record provenance; derive per-turn deltas only when the source is cumulative and scoped to the same session. Missing is unknown, not zero. |
| Remaining plan quota | Observed allowance and reset windows for a runtime/model group | Preserve source, observation time, scope, and unknown/stale state. Do not convert token totals into an invented percentage. |
| Credit/overage setting | Whether exhausted plan usage can consume credits | Verify the selected native configuration before enabling subscription-only dispatch. Never silently select a paid route. |

The current [headless documentation][google-headless] describes standalone [`/usage`][google-usage] as a text report, separate from task JSON/NDJSON. A stable public remaining-quota JSON schema was not established. First characterize the exact selected version; if parsing supported text is necessary, isolate a versioned parser with captured fixtures, timeouts, and unknown-on-change behavior. Do not make a new background poller a prerequisite. Use bounded refreshes through the owning runtime, cache observations centrally, and avoid concurrent refresh storms.

Reuse Router's usage persistence through a narrow runtime observation entry point. The current generic usage fetcher can fall through to Anthropic; Antigravity needs explicit dispatch before enabling refresh. Never attach a placeholder token to make that fallback run.

Subscription-only setup verifies personal authentication, [`useG1Credits: false`][google-settings], and account AI Credit Overages set to [**Never**][google-plans]. Google documents the native controls, not a universal ACP per-request no-overage switch. If the selected runtime cannot establish the intended billing mode, keep automatic routing disabled and report what is unknown. Do not enable API-key/Cloud fallback. A small normal task verifies the chosen path; do not intentionally exhaust the plan to test failure handling.

A successful setup check is not a permanent billing guarantee. Before each new dispatch, revalidate the supported authentication/configuration evidence and invalidate it on profile, environment, settings, or runtime changes. If the current subscription-only mode cannot be established through supported controls, suspend automatic admission. Include a settings-drift fixture that changes the credit/auth mode after setup and proves the next task does not silently use it.

## Routing useful work automatically

Apply execution-kind, authenticated-owner, runtime availability, workspace, model, and permission eligibility **before** existing selection policy. An `agent-task` account must not silently enter a normal model-request pool merely because its billing class is a subscription. Forced-account headers and manual routes do not waive those checks.

Start with an isolated exact canary selection. For a proven Messages adapter, reuse route profiles and `exclusiveAccount` isolation; for task delegation, enforce equivalent explicit task eligibility rather than pretending that a model route invokes MCP. Preserve revision checks and existing unrelated profiles. Account priority by itself does not authorize membership in managed family routes. Anthropic's `native_quota_wait` is not a generic Antigravity wait implementation.

After acceptance, apply an explicit preference for eligible Gemini work within the existing policy. Fresh quota/reset observations can inform pacing without moving a running conversation. Unknown quota gets a conservative bounded admission decision, not unlimited capacity or a fake exhausted state. Begin with one active task per profile and a bounded local queue as a product default, not a claim about Google's concurrency limit.

For delegation, publish one clear task tool and a small client instruction describing suitable tasks and write ownership. A prompt encouraging delegation does not guarantee every call uses Gemini. For transparent routing, prove how actual Claude Code requests are classified and routed. Do not resurrect the retired Auto-quality lane or add a second model-selection algorithm for this provider.

Measure the share of **completed eligible tasks** served by Antigravity out of **all completed eligible tasks**, alongside completion failures, latency, denied/cancelled tasks, duplicate actions, and reviewed output quality. Report existing-subscription consumption separately from metered cost; zero incremental API billing is not a zero-priced subscription. These measurements should come from existing request records, not a new reporting project.

## First implementation: prove the Claude Code boundary

Use one official runtime, one personal account, one discovered Gemini model, one disposable worktree, and one actual unmodified Claude Code process. Keep the experiment out of normal production routing and point all Router state at a scratch database. Follow the repository's [subscription-testing rules](../../AGENTS.md): Anthropic-backed traffic must come from Claude Code itself, and no paid overage is authorized.

First characterize the ACP handshake, native authentication, model selection, and one read-only turn. Then connect the smallest local `/v1/messages` experiment that can hand a complete turn to that runtime. Stream real assistant text and accurately labeled progress; do not emit `tool_use` for actions Antigravity already owns. Inspect the actual client requests, including auxiliary calls, before assigning sessions or translating history.

By code reading (not yet run), Router's existing path appears able to carry this experiment without proxy changes:

- **How Codex reaches the picker today.** Router serves Codex in Claude Code's picker through a route profile. It translates the request in `transformRequestBody` and the response stream in `processResponse`.
- **Why `agy acp` can't plug straight in.** Both inference dispatch sites in [`proxy-operations.ts`](../../packages/proxy/src/handlers/proxy-operations.ts) end in `makeProxyRequest`, an HTTP fetch, so no provider can supply its own inference transport today. Bedrock's `beforePhysicalTransport` gate covers SDK lookups during body transformation, not inference.
- **What makes a no-change route possible.** The `anthropic-compatible` provider forwards Messages requests to the account's endpoint. Endpoint validation ([`validation.ts`](../../packages/core/src/validation.ts)) accepts any `http` or `https` URL with a hostname, so a loopback endpoint is allowed. A route profile accepts any `expectedProvider` and any `logicalModel` string, so an exact-account profile can name a Gemini ID. The provider's body transform maps the model only when the account defines a mapping for it and does not touch `output_config`.
- **How `xhigh` arrives even if Claude Code sends no effort.** A route profile's `defaultEffort` (which accepts `xhigh`) is written into `output_config.effort` when the request carries none ([`proxy.ts`](../../packages/proxy/src/proxy.ts), `applyExplicitModelRoute`). An effort the client does send is kept.

Confirm each of those on the scratch instance before relying on it. The experiment can then run as: Claude Code → a scratch Router → a `claude-bccf-route-<id>` profile → an `anthropic-compatible` account → a throwaway loopback Messages shim that drives `agy acp`. That path exercises, through Router:

- the real picker row;
- effort delivery;
- auxiliary requests;
- streaming, continuation and cancellation.

The shim's rules:

- It listens only on loopback.
- It treats the account's API key as a per-run secret.
- It is deleted after the gate.
- The scratch Router holds no Anthropic-backed account, so no request can reach one.

The results decide where the permanent adapter lives:

- **Client side,** as this plan proposes.
- **A provider-owned transport in Router,** for the co-located mode. That would be a new optional attempt-plan member called at the dispatch site in place of `makeProxyRequest`. It would keep the existing admission gates and dispatch bookkeeping.

ACP also defines genuine **pre-execution** client [filesystem][acp-files] and [terminal][acp-terminals] RPCs. A narrow probe may implement and advertise those capabilities to see whether the selected Antigravity binary uses them. An actual pending RPC might support a later client-tool bridge; a tool-status notification never does. Do not build remote execution or a parked-tool protocol merely because the ACP standard permits client capabilities.

| Check | Evidence required from the real client | Stop or reduce scope when |
| --- | --- | --- |
| Correct project and action ownership | Read a nonce-bearing fixture; perform one bounded edit; inspect the resulting diff and operation count. Another worktree remains unchanged. | Wrong filesystem, duplicate execution, or fabricated client tool history is required. |
| Permissions | Deny one requested action with no side effect; separately approve one scoped operation through the selected real UI/policy path. | Missing interaction is replaced by blanket approval, a denial is ignored, or the product claims Claude permissions still apply when they do not. |
| Streaming and continuation | Claude Code accepts incremental output, a truthful terminal result, and a follow-up about the completed change in the correct native session. | Output is duplicated, history is re-executed, context mixes across conversations, or a successful HTTP response hides a failed task. |
| Conversation transitions | Exercise actual Claude Code compaction, exit/resume, and entry from an existing non-Antigravity conversation; inspect session identity and action counts. | A transition loses required context or replays completed work. Until proven, explicitly limit the route to fresh, pinned Antigravity conversations rather than offering it as general fallback. |
| Managed launch and reconciliation | After the direct-client experiment, repeat through the installed normal launcher and supported harness entrypoints, then run settings reconciliation and restart. | A sync overwrites connector selection, a launcher bypasses the intended route, or only a hand-invoked native binary works. |
| Client tool expectations | Exercise a representative local read/edit/command workflow and identify what happens to Claude-only tools, MCP tools, hooks, and auxiliary calls. | A working text demo is being advertised as general Claude Code compatibility. Unsupported features need explicit scope, not silent dropping. |
| Cancellation | Interrupt after a fixture command starts but before its delayed marker write. Observe cancelled approvals, terminal settlement, and child cleanup. | The task keeps mutating after cancellation is reported, leaves an orphan, or applies an old approval to a new turn. |
| Disconnect and retry | Drop transport after dispatch, observe the real client's retry, and correlate task identity and action count. | The client or Router repeats uncertain work, or sends it to another provider. |
| Subscription path | Record native personal auth/model mode, current overage settings, a small real result, and supported usage observations before/after; cover post-setup settings drift with a controlled fixture. | Auth/billing provenance is unknown, credit fallback is enabled, a stale setup check permits changed billing mode, or a different model is silently substituted. |

Use protocol fixtures for auth expiry, quota exhaustion, missing models, malformed events, and unsupported versions. Keep those results separate from live evidence. Do not burn the allowance to produce an exhaustion screenshot. In headless comparisons, inspect the task status and permission diagnostics: [a process can exit zero after a required action was soft-denied][google-headless].

The reviewer makes one of three explicit decisions:

1. **Messages integration is viable within a named compatibility scope.** Proceed with that adapter only if workspace authority, tool ownership, permissions, continuation, and non-replay behavior all pass. Record any limitations before calling it transparent.
2. **Only whole-task delegation is viable.** Build the local MCP task mode if that revised product behavior is selected. Demonstrate its own nested permission path, result, cancellation, and actual delegation; retain the statement that controller inference still uses Claude.
3. **Neither meets the contract.** Keep the feature unimplemented and report the precise blocker. Do not convert failure into success by exporting tokens, weakening permissions, or replacing the native loop.

The evidence is a short record in the implementation PR: exact code/client/runtime versions, selected model/auth mode, redacted event trace, fixture diff/action counts, permission and cancellation outcomes, and usage observations with their limits. Its consumer is the reviewer deciding which client adapter can ship; remove temporary traces and the spike adapter once the permanent path and regression tests replace them. No separate certification system is needed.

## Where the changes belong

Existing paths below are the inspected seams. Proposed paths describe ownership, not files to scaffold before the experiment.

| Concern | Existing owner | Bounded change |
| --- | --- | --- |
| Provider metadata and registration | [`providers/types.ts`](../../packages/providers/src/types.ts), [`registry.ts`](../../packages/providers/src/registry.ts), [`provider-config.ts`](../../packages/types/src/provider-config.ts) | Add execution/credential ownership and native Antigravity metadata; keep existing provider contracts working. |
| Runtime execution | [`provider-attempt-plan.ts`](../../packages/providers/src/provider-attempt-plan.ts), [`proxy-operations.ts`](../../packages/proxy/src/handlers/proxy-operations.ts) | Both inference dispatch sites call `makeProxyRequest` (HTTP fetch) unconditionally. Add a separate typed task execution seam if the proven adapter needs it; do not extend the Bedrock/synthetic-HTTP exception into a runtime framework. Proposed implementation: `packages/providers/src/providers/antigravity/`. |
| Task types and local client | Existing types and CLI packages | Proposed `packages/types/src/agent-runtime.ts` and a small CLI adapter under `packages/cli-commands/src/commands/`; select Messages or MCP after the gate. Reuse one runtime module for setup, status, and execution, consumed by hov-stack and personal launchers through the cross-repository contract. |
| Durable setup | [`device-setup-jobs.ts`](../../packages/http-api/src/services/device-setup-jobs.ts), [`server-device-setup.ts`](../../packages/http-api/src/services/server-device-setup.ts), [`device-setup-job.repository.ts`](../../packages/database/src/repositories/device-setup-job.repository.ts) | Extend authorization variants and local-driver completion; preserve idempotency, lease ownership, and routing finalization. |
| Credentials | [`token-manager.ts`](../../packages/proxy/src/handlers/token-manager.ts) | Make runtime ownership explicit; never route it through a fake Google token refresher. |
| Persistence and caller binding | [`migrations.ts`](../../packages/database/src/migrations.ts), [`auth-service.ts`](../../packages/http-api/src/services/auth-service.ts) | Add minimal non-secret runtime bindings; extend setup constraints for new and existing databases; authenticate task preparation/reporting. |
| Account experience | [`AccountAddForm.tsx`](../../packages/dashboard-web/src/components/accounts/AccountAddForm.tsx), [`account.ts`](../../packages/cli-commands/src/commands/account.ts) | Reuse account/status UI and setup coordinator; show runtime connection, sign-in, permission, and quota states truthfully. |
| Routing | [`account-routing-operations.ts`](../../packages/http-api/src/services/account-routing-operations.ts), [`account-routing-finalization.ts`](../../packages/http-api/src/services/account-routing-finalization.ts), [`request-capabilities.ts`](../../packages/providers/src/request-capabilities.ts) | Filter execution kind, owner, and runtime eligibility; retain existing revisions, previews, and membership authority. |
| Usage | [`usage-fetcher.ts`](../../packages/providers/src/usage-fetcher.ts) and existing request/usage collection | Add explicit runtime observations and provenance. Keep task counters separate from remaining allowance; avoid Anthropic fallback. |

If a local task client needs server APIs, add a small authenticated task-plan/result handler and application service in the existing HTTP API package. Reuse current selection/accounting functions. The server issues no remote shell RPC and does not spawn ACP. Final endpoint names and event schemas belong in the implementation that consumes them.

## Delivery sequence

Each implementation PR contains a usable increment and meaningful tests. Do not create placeholder packages, refusal-only milestones, or a broad provider refactor before a working consumer exists.

| Unit | Deliverable | Acceptance |
| --- | --- | --- |
| 1. Real-client feasibility | Narrow local official-runtime adapter and disposable-worktree experiment; explicit Messages/delegation decision | The boundary checks above have real results, with failures and simulated cases labeled. No production routing change. |
| 2. Runtime and selected client adapter | Native process/session owner, honest permissions, cancellation, workspace binding, deduplication, bounded queue | Protocol lifecycle tests plus one real supported client task. Crash after dispatch never causes automatic re-execution. Other providers remain unaffected. |
| 3. Shared account/setup integration | Native runtime account, local enrollment, migration, connect/reconnect/status UI and CLI; hov-stack consumes the same client contract | Duplicate setup, reload, interrupted login, reauth, and stale completion retain one account and the intended binding. Google credential columns remain empty. Harness reconciliation preserves the selected configuration. |
| 4. Routing and accounting | Existing policy integration, actual model discovery, runtime usage observations, isolated canary | Wrong execution kinds/owners/workspaces are ineligible; exact routing reports actual model; unknown quota remains unknown; no paid fallback. |
| 5. Automatic eligible usage | Selected client configuration, any required personal-overlay/launcher adoption, and explicit preference/delegation policy with operational docs | A representative workflow through the normal installed Claude Code entrypoints sends useful work to Ultra after sync/restart, reports its result and limitations, and can be disabled without replaying or abandoning active work. |

Write tests first for new behavior, run affected suites individually, and follow repository lint/typecheck/format requirements for code changes. Review the final implementation revision independently. Mock protocol coverage is not live subscription proof; this planning PR supplies neither.

### Rollout and rollback

The canary account is excluded from ordinary pools until its client contract passes. Account connection alone does not activate routing. Promotion records the exact tested versions and updates only the intended route/profile or task policy, preserving unrelated selections.

Disabling the feature stops new dispatches, drains or explicitly cancels active tasks, and leaves the Google profile intact. Retain uncertain outcomes for inspection instead of resubmitting them. A runtime upgrade can roll back to a known-compatible artifact for new sessions without rewriting existing account identity.

Any later server deployment follows the repository's merged-main deployment script and restart rules. This document does not authorize a production restart or claim that an account has been connected.

## Alternatives and remaining decisions

| Alternative | Assessment |
| --- | --- |
| Separate Meridian compatibility server | Useful as an experimental comparison; not the default permanent design because it introduces another service/configuration/state owner and does not itself prove this Claude Code boundary. |
| Direct consumer-token HTTP provider | Technically different from the supported runtime pattern. Excluded: token extraction, refresh duplication, and internal endpoint dependence conflict with the chosen ownership boundary. |
| Native Gemini API / [AI Studio credits][aistudio-plans] | A conventional API-provider option with separate billing/allowance semantics. It does not establish consumption of Antigravity's personal plan quota. |
| Always run the agent on Router | Suitable only for deliberately co-located, authorized workspaces under an appropriate user. It is not a default for remote Claude Code clients. |
| Universal remote agent platform | Defer until a concrete second use case needs it. This integration does not require a broker, scheduler cluster, or replicated project store. |

The outstanding decisions are concrete: which client transport passes the real-client gate; which official artifact and capabilities are supported; how the selected client exposes native approvals; whether its retries carry a reliable task identity; and what the selected runtime actually reports for remaining quota. Resolve them with the experiment and native interfaces before expanding the architecture. Everything else should reuse the current Router owners.

## Sources

The inline references separate current primary contracts from community implementation evidence. Pins are research snapshots, not automatic dependency/version recommendations.

- Google: [terms][google-terms], [ACP integration][google-acp], [authentication/install][google-install], [headless behavior][google-headless], [usage command][google-usage], [CLI settings][google-settings], [plan overages][google-plans].
- ACP v1: [initialization][acp-initialize], [authentication][acp-auth], [sessions][acp-sessions], [prompt/cancellation][acp-prompt], [tool permissions][acp-tools], [filesystem][acp-files], [terminals][acp-terminals].
- Developer clarification: [Rody's exact post][rody-provider], [parent conditions][rody-parent], [usage reply][rody-usage], and [retrieved thread copy][rody-copy].
- Implementation evidence: [OMP discussion][omp-discussion] and [`Takalele/oh-my-pi` at `210ad1c`][omp-fork], branch `feat/antigravity-acp-compliance`. This is not a claim about every current upstream OMP provider.
- Other public contracts: [Claude Code MCP][claude-mcp], [ACP Registry artifact manifest][acp-registry], [AI Studio plan credits][aistudio-plans].
- Managed HoV integration at [`c5b33fe`][stack-snapshot]: [setup][stack-setup], [sync/reconciliation][stack-sync], [layout/install ownership][stack-layout], [Router key helper][stack-key-install], [launcher contract][stack-launcher], [headless model helper][stack-headless], [MCP placement][stack-mcp], and [setup workflow][stack-hov-setup].

[google-terms]: https://antigravity.google/terms/
[google-faq]: https://antigravity.google/docs/faq/
[google-acp]: https://antigravity.google/docs/ide/extensions/acp/
[google-install]: https://antigravity.google/docs/install/
[google-headless]: https://antigravity.google/docs/cli/headless/
[google-usage]: https://antigravity.google/docs/cli/commands/usage/
[google-settings]: https://antigravity.google/docs/cli/reference/
[google-plans]: https://antigravity.google/docs/plans/
[acp-initialize]: https://agentclientprotocol.com/protocol/v1/initialization
[acp-auth]: https://agentclientprotocol.com/protocol/v1/authentication
[acp-sessions]: https://agentclientprotocol.com/protocol/v1/session-setup
[acp-prompt]: https://agentclientprotocol.com/protocol/v1/prompt-turn
[acp-tools]: https://agentclientprotocol.com/protocol/v1/tool-calls
[acp-files]: https://agentclientprotocol.com/protocol/v1/file-system
[acp-terminals]: https://agentclientprotocol.com/protocol/v1/terminals
[acp-registry]: https://github.com/agentclientprotocol/registry/blob/main/antigravity-acp/agent.json
[rody-provider]: https://x.com/rodydavis/status/2127794619060727866
[rody-parent]: https://x.com/rodydavis/status/2127794616963580208
[rody-usage]: https://x.com/rodydavis/status/2127795079528214756
[rody-copy]: https://nitter.gq/rodydavis/status/2127794619060727866
[omp-discussion]: https://github.com/can1357/oh-my-pi/discussions/17950
[omp-fork]: https://github.com/Takalele/oh-my-pi/tree/210ad1cc91466ae596e66b2e86c62bb34ce69549
[claude-mcp]: https://code.claude.com/docs/en/mcp
[t3code]: https://github.com/pingdotgg/t3code/tree/cdfc3a783e9a31d911fe4915bf0b7499984d2f77
[carrion-omp]: https://github.com/carrion256/omp-antigravity/tree/25ec0d0a153836bf8a2971ac3af0d91ef1775146
[omp-upstream]: https://github.com/can1357/oh-my-pi/tree/8079c28c3803d6c5de5378ca884c9d178680f55c
[hermes-acp]: https://github.com/rhgo1749/hermes-antigravity-acp
[hermes-soyelmismo]: https://github.com/soyelmismo/hermes-antigravity-subscription
[meridian]: https://github.com/rynfar/meridian
[acp-sdk]: https://github.com/agentclientprotocol/typescript-sdk
[acpx]: https://github.com/openclaw/acpx
[claude-model-config]: https://code.claude.com/docs/en/model-config#add-a-custom-model-option
[claude-gateway-discovery]: https://code.claude.com/docs/en/llm-gateway-protocol#model-discovery
[aistudio-plans]: https://aistudio.google.com/docs/google-ai-plans
[stack-snapshot]: https://github.com/StartupBros-com/hov-stack/tree/c5b33fe624a1e85521bc629308f68aa26cc22dad
[stack-setup]: https://github.com/StartupBros-com/hov-stack/blob/c5b33fe624a1e85521bc629308f68aa26cc22dad/setup
[stack-sync]: https://github.com/StartupBros-com/hov-stack/blob/c5b33fe624a1e85521bc629308f68aa26cc22dad/sync.sh
[stack-layout]: https://github.com/StartupBros-com/hov-stack/blob/c5b33fe624a1e85521bc629308f68aa26cc22dad/docs/layout.md
[stack-key-install]: https://github.com/StartupBros-com/hov-stack/blob/c5b33fe624a1e85521bc629308f68aa26cc22dad/bin/hov-router-key-install
[stack-launcher]: https://github.com/StartupBros-com/hov-stack/blob/c5b33fe624a1e85521bc629308f68aa26cc22dad/harness/hov-router-launcher.md
[stack-headless]: https://github.com/StartupBros-com/hov-stack/blob/c5b33fe624a1e85521bc629308f68aa26cc22dad/scripts/lib/headless-gateway-model.sh
[stack-mcp]: https://github.com/StartupBros-com/hov-stack/blob/c5b33fe624a1e85521bc629308f68aa26cc22dad/harness/cc-mcp-architecture.md
[stack-hov-setup]: https://github.com/StartupBros-com/hov-stack/tree/c5b33fe624a1e85521bc629308f68aa26cc22dad/plugins/hov-stack/skills/hov-setup
