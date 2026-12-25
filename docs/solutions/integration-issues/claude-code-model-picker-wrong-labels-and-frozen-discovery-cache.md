---
title: The Claude Code /model picker named the wrong model and kept dead routes, from hand-written route labels and a client cache that discovery never refreshed
date: 2026-10-26
last_updated: 2026-10-28
category: integration-issues
module: model-route-profiles
problem_type: integration_issue
component: proxy
symptoms:
  - The picker row whose id named Sol (pro-primary-sol) served GPT-6-Astra, and the row whose id named Astra (codex-pool-astra) served GPT-6.1-Sol, after OpenAI reordered its Codex catalog
  - "Labels such as Codex pool, Sonnet-tier, auto-updating never said which model a row would run"
  - Rows for paused accounts and for a profile its account could never satisfy stayed in the picker and failed closed when picked
  - ~/.claude/cache/gateway-models.json went 12 days without a rewrite, so the picker kept 2026-10-14 rows after the router changed
  - "A fresh Claude Code session logged `[gatewayDiscovery] skipped: no credential (ANTHROPIC_AUTH_TOKEN, apiKeyHelper, or API key)`"
root_cause: incorrect_assumption
resolution_type: code_fix
severity: medium
retire_when: "The client-cache half retires once Claude Code runs gateway discovery under a claude.ai login. Check: a fresh session's debug log no longer shows `[gatewayDiscovery] skipped: no credential`. The label half stays while route profiles exist."
related_components:
  - providers
tags:
  - route-profiles
  - model-picker
  - gateway-model-discovery
  - catalog-role
  - line-policy
  - display-name
  - codex
  - claude-code-client
---

# The Claude Code /model picker named the wrong model and kept dead routes, from hand-written route labels and a client cache that discovery never refreshed

## Problem

The `/model` picker is filled from the router's `GET /v1/models`. Each route profile row showed the operator's hand-written `displayName`, which the router passed through unchanged. Codex catalog-role pools choose their model by position in OpenAI's catalog, so the served model changed under fixed labels and fixed, model-named ids. Rows also stayed listed for routes that could not run.

Separately, Claude Code caches the list on disk and refreshes it only when its gateway discovery runs. On a claude.ai subscription login, discovery skips silently, so the picker can show a list weeks old whatever the router serves.

These are two different bugs that look the same from the picker. Fixing the server half does not change what a client with a frozen cache shows.

## Symptoms

Pre-fix rows, from the cache backup taken before the rebuild (`gateway-models.json.bak-20261026-172418`, last written 2026-10-14 08:32 local):

| Picker id | Label shown | Served on 2026-10-26 |
|---|---|---|
| `claude-bccf-route-pro-primary-sol[1m]` | `Codex pool: Sonnet-tier, auto-updating (all Pro accounts, 1M)` | GPT-6-Astra |
| `claude-bccf-route-codex-pool-astra[1m]` | `Codex pool: Opus-tier, auto-updating (all Pro accounts, 1M)` | GPT-6.1-Sol |
| `claude-bccf-route-glm-5-3-flash` | `GLM-5.3-Flash (Mac Studio) · ai-gateway-chat` | the LiteLLM alias `chat`; the operator reported it serving DeepSeek-v1-flash |
| `claude-bccf-route-openrouter-fusion` | `Fusion · openrouter` | nothing: account paused, and the profile expects `fusion` while the account maps `openrouter/fusion` |
| `claude-bccf-route-ox-alpha` | `OX Alpha · openrouter` | nothing: account paused |

- The operator read the rows as "GPT Sonnet runs Astra, GPT Opus runs 6.1-Sol". The id named one model, the label named a tier, and the route served the other model.
- `~/.claude.json` had no `primaryApiKey` on 2026-10-26, so discovery was skipping on this machine. That placeholder was the workaround added on 2026-10-14 (session history).

## What Didn't Work

- **Naming the role instead of the model.** The 2026-09-26 catalog-role conversion relabelled both pools "Sonnet-tier, auto-updating" and "Opus-tier, auto-updating" (`route-profile-expected-physical-model-checked-before-provider-defaults.md`). That label stayed technically true but told the user nothing about which model they would get, and the model-named ids kept pointing at the model the route no longer served.
- **Rebuilding the cache by hand.** A machine-local script, `hov-router-refresh-picker-cache` (`~/.local/bin`, not in this repo), rewrites the cache from `GET /v1/models`. It went stale again as soon as routes changed, because nothing runs it (session history).
- **Looking for a picker filter in Claude Code.** On 2026-10-14 a missing row was first chased through the 2.1.299 picker code. Nothing there hid it; discovery had never run (session history).
- **`apiKeyHelper` to satisfy the discovery gate.** Any helper makes Claude Code treat the session as a non-subscriber. That turns off claude.ai connectors and the plan-usage panel, and sends the helper's output as the bearer instead of the OAuth token. It was declined (session history).
- **A placeholder `primaryApiKey` in `~/.claude.json`.** It passes the gate without changing inference: inference keeps the OAuth bearer, and the custom-header `x-api-key` replaces the placeholder on the wire. It worked from 2026-10-14, but it was gone by 2026-10-26 for an unknown reason (`/logout` clears it). It also costs a startup warning ("Both claude.ai and /login managed key set"), and `/install-github-app` would upload it as a repository secret.

## Solution

PR #617 (merged at 447f7dc7, deployed backend-only 2026-10-26) derives each row's label and visibility from what the route serves, on every discovery request.

- **`packages/proxy/src/model-route-discovery.ts`** builds the rows. `buildModelRouteDiscoveryModels` labelled each row `<served model>[ (1M)] · <where>` (the title alone has been the model since #978; see the 2026-11-22 follow-up). `<where>` is the exact account's name, or `<provider> pool` for a capability pool. A pool whose accounts disagree lists each distinct model. The label is cut at 120 characters.
  - `servedModel` (line 89): a catalog-role row reads each account's own catalog target for its family. A `line` row (added later by PR #635) reads the newest model of its line in the account's own catalog. Other rows use `expectedPhysicalModel`, else the previewed physical model (below).
  - `servedModelLabel` (line 109): the Codex catalog's display name for Codex rows, the Claude display name for Claude ids, the raw id otherwise.
  - `admits` (line 69) hides a paused account, and any account that `getRouteProfileConstraintViolation` (`packages/proxy/src/handlers/account-selector.ts:258`) rejects. The one exception is `catalog_role_unavailable`: a cold catalog after a restart is admitted, and the row shows the operator `displayName` until the catalog loads. Line profiles reuse that reason, so the same holds for them. A pool with no admitted account is left out.
  - `listModelRouteDiscoveryModels` (line 172) does one local account read. If it fails, discovery serves the static operator rows and hides nothing.
- **`previewAccountPhysicalModel`** (`packages/providers/src/request-capabilities.ts:196`) previews the physical model for a row that does not follow a catalog: the account mapping, else the provider default, or the logical model itself for a native Anthropic pass-through account.
- **`packages/proxy/src/proxy.ts:958`**: the `/v1/models` handler calls `listModelRouteDiscoveryModels` in place of the static list.

Rows served after the deploy:

```text
claude-bccf-route-pro-primary-sol[1m]   GPT-6-Astra (1M) · codex pool
claude-bccf-route-grok-primary          grok-4.7 · grok
claude-bccf-route-codex-pool-astra[1m]  GPT-6.1-Sol (1M) · codex pool
claude-bccf-route-glm-5-3-flash         chat · ai-gateway-chat
```

The fusion and ox-alpha rows are gone. The ids were left unchanged, because a renamed id broke saved picker choices at the time (PR #649 later made a rename safe; see the 2026-10-28 follow-up). The local cache was rebuilt by hand once with `hov-router-refresh-picker-cache` (9 rows to 7).

**Follow-up, 2026-10-27: the ids are true again.** #618 weighed id aliases against pools that follow a model line rather than a catalog slot, and was closed by the second. PR #635 (470b9db9) added `physicalModelPolicy: "line"`, which follows a named line (`gpt-sol` or `gpt-astra`) in each account's own catalog wherever OpenAI ranks it. Production switched both pools to it at 06:07Z. `pro-primary-sol` became `GPT-6.1-Sol (1M) · codex pool`, and every request routed on it in the next 20 minutes went to `gpt-6.1-sol` (278, all HTTP 200). `codex-pool-astra` became `GPT-6-Astra (1M) · codex pool`. No id was renamed or aliased.

**Follow-up, 2026-10-28: an id can be renamed without breaking saved choices.** PR #649 (e43c224e, Refs #648) added a profile field, `aliases`: one to eight former ids, each following the `id` rules and unused by any other id or alias. The `[1m]` form of an alias is accepted only when the profile sets `clientContextWindowHint`. A root or child request that names an alias resolves to the profile, and the request and its pricing record the current id. Discovery never lists an alias, so the picker shows one row. Production renamed `glm-5-3-flash` to `ai-gateway-chat` at 01:24Z with `aliases: ["glm-5-3-flash"]`, because the lane no longer served GLM-5.3-Flash. The picker row is now `claude-bccf-route-ai-gateway-chat`. Every request since the 01:26:55Z restart was recorded under `ai-gateway-chat`, including those from live sessions that still sent `claude-bccf-route-glm-5-3-flash`. Field reference: [configuration.md, "Claude Code Model Route Profiles"](../../configuration.md#claude-code-model-route-profiles).

**Follow-up, 2026-11-22: the title is the model alone.** The operator found `Claude Mythos 5.2 · max-primary` ugly, and the status line, which shows the title cut to 24 characters, read `Claude Mythos 5.2 · max-…`. Claude Code 2.1.330 reads only `id`, `display_name` and `description`. The title is `display_name`, and the dimmed text beside it is `description`, cut at 100 characters; under 60 columns only the description's first ` · ` segment stays on the row. Since #978 the title is just the served model (`Claude Mythos 5.2`, `GPT-6.1-Sol (1M)`), and the description leads with where the lane runs (`max-primary only · subagents too · no fallback`, `codex pool · subagents try the pool first · no fallback`). Rows whose titles would match, such as two Opus lanes on different accounts, get ` · <where>` back. The label still comes from the served model; only its layout moved. `/status` keeps showing the raw `claude-bccf-route-<id>`, which no router field changes.

## Why This Works

**Server half: catalog-role pools follow a position, not a model.** `deriveFamilyDefaults` (`packages/proxy/src/codex-model-catalog.ts:753-765`) maps fable and opus to the first entry of the account's normalized catalog, sonnet to the second and haiku to the third. The catalog is sorted by OpenAI's own priority. When OpenAI moved gpt-6-astra ahead of gpt-6.1-sol, the opus pool and the sonnet pool swapped models with no configuration change, exactly as designed. Only the text around them, the ids and the hand-written labels, still described the old order. A label computed from the same catalog lookup the selector uses cannot drift from it. A pool that should stay on one model now uses the `line` policy (PR #635), which a reorder cannot move.

**Server half: hiding uses the selector's own rule.** `admits` calls the same `getRouteProfileConstraintViolation` the selector runs before admitting an account. A row is therefore listed only when the selector could pick at least one of its accounts. A new admission rule in the selector hides rows with no change to discovery.

**Client half: discovery needs an API-key-style credential.** Read from the installed binary (observed in 2.1.296 and 2.1.299 on 2026-10-14, confirmed present in 2.1.310 on 2026-10-26), Claude Code's startup discovery does this:

1. It checks for `ANTHROPIC_AUTH_TOKEN`, an `apiKeyHelper`, or an API key. With none, it logs `[gatewayDiscovery] skipped: no credential (ANTHROPIC_AUTH_TOKEN, apiKeyHelper, or API key)` and stops.
2. Otherwise it calls `GET <ANTHROPIC_BASE_URL>/v1/models?limit=1000`, keeps ids matching `/(claude|anthropic)/i`, and writes `~/.claude/cache/gateway-models.json`.
3. The picker reads rows only from that file.

A claude.ai login is none of the three. The router key in `ANTHROPIC_CUSTOM_HEADERS` is applied after the check, so it never satisfies it. Discovery runs once per process, so even a working setup shows new rows only from the next fresh `claude` process. It also skips the write when nothing changed. In 2.1.330 (read from the binary), it returns with no log line when the cached `baseUrl` matches and the fetched rows deep-equal the cached ones. A cache older than a deploy that changed no row is therefore expected, not a sign that discovery failed. A change to titles and descriptions alone does rewrite it. On 2026-11-22, #979 changed every row's `display_name` and `description` but no `id`. A fresh `claude` started after that deploy rewrote the cache with the new rows, at 15:11Z.

## Prevention

- **When the picker looks wrong, split server from client first.** Compare `GET /v1/models` (sent with the router key) with the rows and `fetchedAt` in `~/.claude/cache/gateway-models.json`. If the router is right and the cache is old, the problem is client discovery, not routing.
- **Prove discovery with a fresh process that sends no prompt.** Start `claude --debug-file <path>`, exit without a prompt, and grep the file for `[gatewayDiscovery]`. `cached N models` means it ran and wrote new rows. No line at all can mean it ran and found nothing new, because 2.1.330 logs nothing in that case; compare `GET /v1/models` with the cache instead. A `skipped:` line names what blocked it, for example `no credential`, `apiKeyHelper requires workspace trust`, or `the address is the gateway of an organization sign-in` (all three are in 2.1.330). This spends no Anthropic inference, which the repository's testing restriction requires.
- **Fallbacks when discovery cannot run.** `/model claude-bccf-route-<id>` typed directly is accepted under a non-first-party base URL even when the picker has no row (read from 2.1.299, and used on 2026-10-14). On the operator machine, `hov-router-refresh-picker-cache` rebuilds the cache; since 2026-12-05 it keeps no backup, because each run rebuilds the whole file from the router. Its `GET /v1/models` reaches no account while route profiles are loaded: the router answers it from those profiles (`packages/proxy/src/proxy.ts`). Start a new `claude` after either.
- **A model-named id must follow that model's line.** Give a profile whose id names a model, such as `pro-primary-sol`, `physicalModelPolicy: "line"` with the matching `line`, so a catalog reorder cannot move it. A catalog-role profile follows a position, so give it a role name such as `codex-opus`. Either way the router writes the served model into the label, so the operator `displayName` is only a cold-start fallback. See `docs/configuration.md`, "Line Codex profiles".
- **Rename a profile id in this order.** First deploy a build whose parser knows every profile field you are about to add. `parseModelRouteProfiles` rejects an unknown field. Since #973, a `PUT /api/route-profiles` that names one gets a `400`, and a build that finds one in the stored set refuses to start. Then change `id` and list the old id in `aliases`, on the Route Lanes page or with `PUT /api/route-profiles`; the next request uses it, with no restart. Keep the old id's Claude Code per-model settings key until the alias goes. Refresh the picker cache, because discovery does not run under a claude.ai login. Remove the alias the same way once the old id has had no requests for about a week.
- **Don't add admission logic to discovery.** Hide rows through `getRouteProfileConstraintViolation`, so the picker and the selector cannot disagree.
- **An alias lane shows its alias.** An account mapped to a LiteLLM group such as `chat` shows `chat`, because the router can't see what the alias resolves to. Map the account to the concrete model id to show the model.

## Related Issues

- PR #617: the fix.
- #618 (closed 2026-10-27): alias old ids, or decide between catalog-slot and model-line pools. Resolved by model-line pools, with no aliases at the time.
- PR #635: the `line` policy that closed #618.
- PR #649 (Refs #648): route-profile `aliases`, used for the `glm-5-3-flash` to `ai-gateway-chat` rename.
- #398 (open): R17 asked for labels that describe current routing; R18, the unexplained GPT-5.6 row, has a lead (a stale cached label) but no provenance.
- PR #420: generated, kind-only descriptions for discovery rows.
- #387 (open): alert when a catalog role's target changes across a restart, the same silent reorder seen from the alerting side.
- #325 (open): cold Codex catalogs after a restart, which is why a cold row keeps the operator label.
- `docs/solutions/integration-issues/route-profile-expected-physical-model-checked-before-provider-defaults.md`: the catalog-role conversion and its role-named labels.
- `docs/solutions/integration-issues/new-claude-model-drift-alert-means-bundled-catalog-lag.md`: a different picker list, the bundled Claude catalog, which lags for its own reasons.
- `docs/configuration.md`, "Claude Code `/model` setup": the label format and hiding rules.
