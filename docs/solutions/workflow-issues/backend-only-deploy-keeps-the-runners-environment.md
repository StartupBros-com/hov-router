---
title: A backend-only deploy keeps the runner's environment, so a new systemd env file needs a full restart
date: 2026-11-04
category: workflow-issues
module: production-deploy
problem_type: workflow_issue
component: development_workflow
severity: medium
applies_when:
  - Adding or changing a drop-in, Environment= line, or EnvironmentFile for hov-router.service
  - Switching on an environment-gated feature such as member notices on the production host
  - "`scripts/deploy-hov-router.sh --check` prints `restart: backend-only` after a service environment change"
  - Hand-editing hov-router.json on a host whose router is running
root_cause: incorrect_assumption
resolution_type: workflow_improvement
related_components:
  - infrastructure
tags:
  - backend-only
  - retained-ingress
  - systemd
  - environmentfile
  - drop-in
  - deploy
  - member-notices
  - config-file
  - saveconfig
last_updated: 2026-12-04
---

# A backend-only deploy keeps the runner's environment, so a new systemd env file needs a full restart

## Context

Member notices (PR #720 here; the receiver lives in a separate, private repository) are
switched on in production by two new host files: an EnvironmentFile holding `MEMBER_NOTICE_WEBHOOK_URL` and
`MEMBER_NOTICE_SIGNING_SECRET`, and a drop-in under
`/etc/systemd/system/hov-router.service.d/` that names it. Planning that activation turned up
two ways the feature can come up `off` while every file looks right. Neither is written down in
`docs/deployment.md`, `docs/systemd.md`, or the Member notices section of
`docs/configuration.md`.

The 2026-11-04 deploy that switched it on was a full restart, so it hit neither trap: the
member-notice state read `on` afterwards. Both traps below come from reading the code at that
revision. Neither was observed in production.

## Guidance

### 1. Service environment changes reach the backend only on a full restart

`scripts/deploy-hov-router.sh` takes one of two paths (`:609-624`):

- **Full restart**: `sudo systemctl restart hov-router.service` (`:746`). systemd starts a
  new runner with the current merged environment, so every drop-in and EnvironmentFile takes
  effect.
- **Backend-only handoff**: the running runner (`scripts/run-hov-router.sh`) stays up and
  starts the candidate binary as its own child. `run-hov-router.sh:979` points `HOV_ROUTER_BIN`
  at `manifest.candidateBinary`, and `run-hov-router.sh:1071-1081` launches
  `"$HOV_ROUTER_BIN" --serve ... &`. The child inherits the runner's environment, which systemd
  fixed when the runner started; the launch overrides only a few fixed variables such as `PORT`
  and `LOG_LEVEL`. The runner sources no env file of its own.

The eligibility check (`backend_handoff_eligible`, `scripts/deploy-hov-router-lib.sh:1634`)
compares three things: the schema digest (`:1666`); the runner, guard, policy, timing and
transaction bytes (`:1667`); and the managed pin `50-pinned-build.conf` (`:1669`). The checks
after that only confirm the running generation is alive. It reads no other drop-in and no
EnvironmentFile. A deploy after you add a drop-in can therefore still be
backend-only, and the new backend then runs without the new variables.

The deploy also runs `systemctl daemon-reload` on both paths
(`reload_validate_or_restore_systemd_policy`, `deploy-hov-router.sh:717`). After a backend-only
deploy, `systemctl show -p EnvironmentFiles hov-router.service` therefore lists the new file
even though the running process never loaded it. That listing describes the next start, not the
running process.

What to do:

1. Run `scripts/deploy-hov-router.sh --check` first (it works from any checkout).
   `restart: full restart: <reason>` means the deploy itself loads the new environment. With
   the operator's go, start that deploy with `--full-restart`.
   `restart: backend-only (the running guard and runner stay up)` means it will not.
2. If it says backend-only, finish the deploy, then run
   `sudo systemctl daemon-reload && sudo systemctl restart hov-router.service`. A full
   restart is a persistence change on this host, so get the operator's go first.
3. Verify the running backend, not systemd. Count the variable without printing its value:

   ```bash
   PID=$(sudo ss -ltnp 'sport = :8789' | grep -o 'pid=[0-9]*' | head -1 | cut -d= -f2)
   sudo tr '\0' '\n' < "/proc/$PID/environ" | grep -c '^MEMBER_NOTICE_WEBHOOK_URL='   # 1 = loaded
   ```

   Then check the router's own verdict. `GET /api/alerts/config` (it needs the prod API
   key) returns `memberNotices.state`: `off` with no address, `invalid_address` when the address
   is not https, `missing_secret` without a signing secret, and `on` otherwise.

### 2. Never stage keys in hov-router.json while the router runs

`ConfigManager` reads `hov-router.json` once (`packages/config/src/index.ts:1520`) and keeps
it in memory. Every write serializes that whole copy back to disk (`saveConfig`, `:1546-1554`),
and ordinary reads write too: `get(key, default)` calls `set` when the key is absent (`:1579`),
and `set` saves (`:1589`). Nothing watches the file. A key you add by hand while the process
runs is overwritten the next time the process writes any config value, so the file ends up as
if you never edited it.

Member notices read the environment first and the file second (`:2632-2648`). Put them in the
service environment. If a file key is unavoidable, stop the service, edit the file, and start it
again.

### Route profiles: use the file, not the environment (#960)

Route profiles were the setting edited most often. From August 2026 the production host's profiles env file collected about 20 `.bak-*` copies, and each edit cost a full restart. The file, its backups and the drop-in that loaded it were removed on 2026-12-04, once the profiles lived in the database. The backend can now read them from `HOV_ROUTER_MODEL_ROUTE_PROFILES_FILE`, a file it opens at every start, so a backend-only deploy loads an edit. A broken edit falls back to the last good copy instead of failing the next unattended restart. See [Profiles in a file](../../configuration.md#profiles-in-a-file). Switching a host from `EnvironmentFile=` to the file variable is itself a drop-in change, so it takes one last full restart. Since #971 the profiles live in the database and are edited live through `PUT /api/route-profiles`, with no deploy at all; the file only seeds the database on the first start. See [Edit lanes live](../../configuration.md#edit-lanes-live).

The switch also reverses rollback safety. A build from before #960 ignores the file variable and starts with no profiles, and nothing fails loudly: Claude Code just loses the profile rows in `/model`. So the rollback order is settings first, then version. On a host that still uses the profiles env file (this one no longer does), restore the `EnvironmentFile=` drop-in and full-restart on the current build, then pin the older one. The deploy prints a `route profiles:` line from `/health` and warns when the file was not loaded, because a deploy whose health check passes can still be serving the last good copy.

### Proposed check (not built)

A check that would catch trap 1 needs a product change, so it is only proposed here: the runner
could record a fingerprint of the unit's environment when it starts (the
`systemctl show -p Environment -p EnvironmentFiles` output plus a hash of each listed file).
`backend_handoff_eligible` would then compare that fingerprint with the current one and force a
full restart when they differ.

## Why This Matters

Both failures are silent. With member notices `off` the router sends nothing, and the first
expected event (a three-day expiry reminder) can be weeks away, so the gap shows up as a missed
member notice. Meanwhile the deploy reports success, `systemctl show` lists the file, and the
file holds the key. Only the running process's environment is authoritative.

## When to Apply

- Any new or changed environment for `hov-router.service`, not just member notices. Every
  setting the router reads from its environment at start behaves this way.
  `docs/configuration.md` already says this for Anthropic degraded mode ("captured at process
  start; changing them requires a full restart"), but not for deploys.
- Any hand edit of `hov-router.json` on a host with a running router.

## Examples

Switching on member notices, done safely:

1. Install the EnvironmentFile (mode 600) and the drop-in that names it.
2. Run `scripts/deploy-hov-router.sh --check`. A full restart loads the file during the deploy
   itself, which is what happened on 2026-11-04. If it prints backend-only, follow step 2 under
   trap 1 above.
3. Read the backend's `/proc/<pid>/environ` count and `memberNotices.state` (`on`).

Rolling back is the same in reverse: remove the drop-in, reload, and do a full restart. A
backend-only deploy after removing the drop-in would keep sending notices.

## Related

- `docs/solutions/integration-issues/config-preservation-requires-persisted-oauth-recovery-key.md`:
  the same `saveConfig` path, from the angle of preserving a config file the router cannot
  parse.
- `docs/deployment.md` (backend-only handoff selection) and `docs/systemd.md` (the managed pin
  and operator drop-ins) describe the two deploy paths but not how each treats the environment.
