# Moving to HoV Router

HoV Router is a House of Vibe project at [StartupBros-com/hov-router](https://github.com/StartupBros-com/hov-router). HoV Router and hovstack are independent sibling products; neither requires the other. Router continues tombii/better-ccflare and snipeship/ccflare under the existing MIT license. Git history, contributor acknowledgements, and license terms remain intact.

The public repository moved from `StartupBros-com/better-ccflare` to the `StartupBros` account on 2026-10-19, was renamed `StartupBros/hov-router` on 2026-10-21, and has been `StartupBros-com/hov-router` since 2026-11-20. It is the same repository, ID `1278801682` (see [the repository move](#repository-move)). Use `StartupBros-com/hov-router` in clone, download, and support URLs. [Report Router issues here](https://github.com/StartupBros-com/hov-router/issues).

The current [Linux x86_64 binary](reference.md#install-the-linux-x86_64-release), release 8.4.0, displays HoV Router, as do 3.7.0, 3.7.1, 4.0.0, 5.0.0, 5.0.1, 5.1.0, 6.0.0, 6.1.0, 6.2.0, 6.2.1, 6.2.2, 6.3.0, 6.4.0, 7.0.0, 8.0.0, 8.1.0, 8.2.0, 8.3.0 and new source builds. The earlier 3.6.2 binary keeps its original product name, exact bytes, source SHA, tag, and signing identity, and prints that original name even through `hov-router`; a filesystem alias cannot relabel its embedded output. See [the historical 3.6.2 release](hov-router-releases.md#verify-the-historical-362-release). Router npm packages, container images, and other-platform binaries are not published.

## Install without replacing your current executable

Follow the [source quickstart](reference.md#install-from-source). It builds the current fork with `bun install --frozen-lockfile` and `bun run build`, then installs `apps/cli/dist/hov-router` as `hov-router` in a fresh directory. Coming from a release before 8.0.0, first move its storage and settings as [Renamed in 8.0.0](#renamed-in-800) describes.

Record the current executable location with `command -v` and the command name you use today before changing PATH. Keep that executable. The quickstart changes only the current shell's PATH unless you explicitly make it permanent; it does not replace a global package or repoint a service. Do not run two installs as separate servers against the same database.

`hov-router --show-config` reads configuration without opening the account database or contacting a provider, and tags each value it took from the config file `[Config file]`. `--help` and `--version` alone do not prove that configuration was loaded. When a config file exists, `--show-config` leaves its contents unchanged; when none exists, it creates one holding only the default load-balancing strategy.

## Stateful Incident Engine

**What changed.** The append-only `alerts` event log and the `cache_health_state` subsystem are replaced by a stateful Incident Engine (`incidents` table):

- **Database migration (breaking schema change).** Startup creates the `incidents` table with a partial unique index enforcing at most one active (`pending` or `open`) row per `fingerprint`, and drops the legacy `alerts` and `cache_health_state` tables. Deploying this change requires a **full restart** of `hov-router.service` (not a backend-only handoff). Existing alert history does not carry over. When there is any, startup first writes a copy of the whole database beside it as `hov-router.db.backup.<timestamp>`, so leave about as much free disk as the database uses.
- **HTTP API changes.** `GET /api/alerts` now returns `{ incidents, counts: { attention, active, advisories, resolved }, rules, webhook }` instead of `{ alerts, unacknowledgedCount }`. `GET /api/alerts/config` and `POST /api/alerts` replace `webhookTypes`, `cooldownMinutes`, `cacheHealth*`, and `usageWindow*` with sparse `ruleOverrides` (`Record<IncidentRuleId, "page" | "advisory" | "off">`). New routes: `POST /api/alerts/test`, `POST /api/alerts/:id/acknowledge`, `POST /api/alerts/:id/snooze`, and `POST /api/alerts/:id/resolve`.
- **Retired settings stay inert.** Existing keys in `hov-router.json` (`alert_webhook_types`, `alert_cooldown_minutes`, `alert_cache_health_*`, `alert_usage_window_*`, `alert_anomaly_*`) and their `ALERT_*` environment variables are ignored without blocking startup; remove them from your config file at your convenience. A webhook type filter (`alert_webhook_types` or `ALERT_WEBHOOK_TYPES`) therefore stops applying: set each rule you do not want sent to `advisory` or `off`, on the Alerts page or through `ruleOverrides`.
- **Webhook format.** Discord webhooks now use structured embeds sent with `?wait=true` and edited in place on escalation/resolution; generic webhooks receive `{ type: "incident", event, incident }`.

## Renamed in 8.0.0

**What changed.** Until 8.0.0 this fork kept the names it inherited from better-ccflare for its command, storage, settings and headers. Release 8.0.0 renames them and reads only the new names:

| Before 8.0.0 | From 8.0.0 |
| --- | --- |
| Commands `hov-router` and `better-ccflare`, plus `wstack-router` from the guides for 3.6.2 through 3.7.1 | `hov-router` |
| Linux/macOS config directory `$XDG_CONFIG_HOME/better-ccflare`, or `~/.config/better-ccflare` when XDG is unset | `$XDG_CONFIG_HOME/hov-router`, or `~/.config/hov-router` |
| Windows config directory `better-ccflare` beneath `LOCALAPPDATA`, then `APPDATA`, then `~/AppData/Local` | `hov-router` in the same place |
| Config file `better-ccflare.json` in that directory | `hov-router.json` |
| Database `better-ccflare.db` in that directory, with its `-wal` and `-shm` files | `hov-router.db`, `hov-router.db-wal` and `hov-router.db-shm` |
| Agent workspaces `~/.better-ccflare/workspaces.json` | `~/.hov-router/workspaces.json` |
| Environment variables `BETTER_CCFLARE_*`, `CCFLARE_*` and `ccflare_*`, such as `BETTER_CCFLARE_DB_PATH` | `HOV_ROUTER_*` with the same ending, such as `HOV_ROUTER_DB_PATH` |
| `BETTER_CCFLARE_GIT_SHA`, the source-build SHA that `/health` reports | `HOV_ROUTER_HEALTH_GIT_SHA` |
| Request and response headers `x-better-ccflare-*`, such as `x-better-ccflare-account-id` | `x-hov-router-*`, such as `x-hov-router-account-id` |
| Default log directory `better-ccflare-logs` in the system temp directory | `hov-router-logs` |
| Build output `apps/cli/dist/better-ccflare` | `apps/cli/dist/hov-router` |
| Release asset `better-ccflare-linux-amd64` | `hov-router-linux-amd64` |
| systemd unit `ccflare-stack.service` in the [systemd guide](systemd.md) and the deploy script | `hov-router.service` |
| Docker Compose service and container `better-ccflare`, volume `better-ccflare-data`, image user `ccflare` | `hov-router`, `hov-router-data` and `hov-router`, still uid 1000 |

The rename changes no database schema and no saved data, and the default port stays `8080`.

**Old names are refused.** An old name that was simply ignored would fall back without a word: an ignored database path opens an empty default database, and an ignored account header sends the request into the pool. So:

- The server and every command, including `--version` and `--help`, stop with exit status 78 when an old variable is set, in the environment or in a `.env` file the router reads. They also stop when old storage was not moved: the old config directory with no new one beside it, a `better-ccflare.json` or `better-ccflare.db` where the new file is missing, a `better-ccflare.db-wal` beside the new database, or old agent workspaces with none at the new path. The message lists each old name with its new one and never prints a value.
- Variables that earlier releases had already stopped reading count too, such as `CCFLARE_CACHE_DIAG` and the PostgreSQL `BETTER_CCFLARE_DB_POOL_MAX`. Delete those instead of renaming them.
- A request with an `x-better-ccflare-*` header gets a `400` `invalid_request_error` naming the new header, before an account is chosen, so nothing is sent upstream.
- A file you name with `HOV_ROUTER_DB_PATH` or `HOV_ROUTER_CONFIG_PATH` may keep its old file name.

**Codex prompt cache.** Codex `prompt_cache_key` values now start with `hov-router-` instead of `ccflare-`, so each Codex conversation misses OpenAI's prompt cache once, on its first request after the upgrade.

**Upgrade a host that `scripts/deploy-hov-router.sh` manages.** From 8.0.0 the deploy script refuses a host that still runs `ccflare-stack.service`, and `--check` names the reason. Move such a host once, as the service's user, from a checkout whose `origin/main` is 8.0.0 or later:

1. `scripts/hov-router-cutover.sh --check` changes nothing. It requires both the service user's `mv` and `sudo`'s `mv` to support GNU `--no-copy`; apply and revert check this before stopping either service. Storage moves and rollback set-asides are rename-only: a failed rename never falls back to copying and removing the source. It prints each variable it would rename, the directories it would move, the systemd files it would write and the live build. It stops on anything it cannot move safely: a line outside a comment that would still name ccflare (it names the file, line and directive, never a value), a database or config path set elsewhere, an `EnvironmentFile` outside `/etc/better-ccflare` that sets an old variable, a `.env` the router reads at startup that sets one, or a new path that already exists.
2. `scripts/hov-router-cutover.sh --apply` checks the host, starts a background worker, and prints the log and result paths. The worker repeats the checks and builds `origin/main` while the old unit still serves. It stops `ccflare-stack.service` and moves `~/.config/better-ccflare`, `/etc/better-ccflare` and `~/.better-ccflare` to their new names, renaming the `better-ccflare.*` files. It renames the variables in the environment files the unit loads, keeping each original as `*.pre-8.0.0`. It writes `hov-router.service` and its drop-ins from the old ones with the variables and paths renamed, disables the old unit, and runs the deploy, a full restart. The router is down from the stop until that deploy starts it, which comes after the deploy's own build.
3. Read the first line of the result file. `ok` names the build `/health` reports after the deploy verified it. `failed` means preflight or prebuild failed before the worker stopped the old unit; read the log and retry without reverting. `reverted` means a step failed and the old unit serves the old build again; the log names the step. `revert-failed` means the log needs reading before `scripts/hov-router-cutover.sh --revert`, which can safely be run again.

`--revert` also undoes a cutover that succeeded. The old unit file stays in place for it until you delete it, and so do the 7.x binary, guard and runner in the config directory, which the old pin starts. The deploy prunes only artifacts with 8.0.0 names, so it logs each 7.x guard and runner directory as non-standard and leaves it; delete them once you no longer need `--revert`. Comments that still say ccflare and files nothing loads keep their contents.

**Upgrade a binary or source install.** For Docker, follow [Moving an install from before 8.0.0](docker.md#moving-an-install-from-before-800) instead.

1. Stop every router process, including a service and any server started in a terminal. On Linux, `pgrep -af 'better-ccflare|hov-router'` should then print nothing.
2. Back up the config directory with your usual procedure.
3. Move the directories and rename their files. These Bash recipes require GNU coreutils 9.5 or later (`mv --update=none-fail --no-copy`); on macOS install GNU coreutils and replace `mv` with `gmv`.

   Keep both flags: `--update=none-fail` refuses collisions, while `--no-copy` forbids copying and removing the source when a rename fails. That includes different filesystems and an `EXDEV` refusal from OverlayFS even for sibling directories. Stop all writers first and keep the directories private throughout. Check every destination, including dangling symlinks, before the first move. A failure can leave earlier renames completed; inspect the remaining paths before retrying or reverting, rather than copying or merging directories:

   ```bash
   (
     set -eu
     base="${XDG_CONFIG_HOME:-$HOME/.config}"
     source="$base/better-ccflare"
     target="$base/hov-router"
     test -d "$source"
     test ! -e "$target"
     test ! -L "$target"
     test ! -e "$HOME/.hov-router"
     test ! -L "$HOME/.hov-router"
     for f in "$source"/better-ccflare.*; do
       if [ -e "$f" ] || [ -L "$f" ]; then
         dest="$source/hov-router.${f##*/better-ccflare.}"
         test ! -e "$dest"
         test ! -L "$dest"
       fi
     done
     mv -T --update=none-fail --no-copy "$source" "$target"
     for f in "$target"/better-ccflare.*; do
       if [ -e "$f" ] || [ -L "$f" ]; then
         mv -T --update=none-fail --no-copy "$f" "$target/hov-router.${f##*/better-ccflare.}"
       fi
     done
     if [ -e "$HOME/.better-ccflare" ] || [ -L "$HOME/.better-ccflare" ]; then
       mv -T --update=none-fail --no-copy "$HOME/.better-ccflare" "$HOME/.hov-router"
     fi
   )
   ```

   It renames `better-ccflare.db` together with its `-wal` and `-shm` files, which hold changes SQLite has not yet written into the database file, and with the `.integrity.json` and `.start-reserve` files named after it. On Windows, rename the `better-ccflare` folder to `hov-router` and each `better-ccflare.*` file in it to `hov-router.*` the same way. A database or config file elsewhere, named by `BETTER_CCFLARE_DB_PATH` or `BETTER_CCFLARE_CONFIG_PATH`, can stay where it is once you rename the variable.
4. Rename the variables wherever you set them: shell profiles, `.env` files in the directory you start the router from or beside its binary, systemd units with their drop-ins and `EnvironmentFile`s, Docker files and CI. Each `BETTER_CCFLARE_`, `CCFLARE_` or `ccflare_` prefix becomes `HOV_ROUTER_`, except that `BETTER_CCFLARE_GIT_SHA` becomes `HOV_ROUTER_HEALTH_GIT_SHA`. This prints the names of any still set in the current shell:

   ```bash
   env | grep -E '^(BETTER_CCFLARE_|CCFLARE_|ccflare_)' | cut -d= -f1
   ```

5. Rename the headers in clients, scripts and proxies that send `x-better-ccflare-*` request headers or read the router's `x-better-ccflare-*` response headers.
6. In a systemd unit, set `RestartPreventExitStatus=143 78`, so a start that refuses an old name stays stopped instead of restarting ([systemd guide](systemd.md)).
7. Install 8.0.0 as `hov-router` and remove the `better-ccflare` and `wstack-router` commands an earlier guide created, such as the links in `~/.local/bin`: they keep running the release they point at. Start it, and check with `hov-router --show-config` that it reads your moved settings.

**Roll back to 7.0.0.** Stop 8.0.0, run the moves in reverse, then rename the variables and headers back and start 7.0.0. The rename changes no database schema, so 7.0.0 opens the database again unless the 8.0.0 release notes list some other schema change.

```bash
(
  set -eu
  base="${XDG_CONFIG_HOME:-$HOME/.config}"
  source="$base/hov-router"
  target="$base/better-ccflare"
  test -d "$source"
  test ! -e "$target"
  test ! -L "$target"
  test ! -e "$HOME/.better-ccflare"
  test ! -L "$HOME/.better-ccflare"
  for f in "$source"/hov-router.*; do
    if [ -e "$f" ] || [ -L "$f" ]; then
      dest="$source/better-ccflare.${f##*/hov-router.}"
      test ! -e "$dest"
      test ! -L "$dest"
    fi
  done
  mv -T --update=none-fail --no-copy "$source" "$target"
  for f in "$target"/hov-router.*; do
    if [ -e "$f" ] || [ -L "$f" ]; then
      mv -T --update=none-fail --no-copy "$f" "$target/better-ccflare.${f##*/hov-router.}"
    fi
  done
  if [ -e "$HOME/.hov-router" ] || [ -L "$HOME/.hov-router" ]; then
    mv -T --update=none-fail --no-copy "$HOME/.hov-router" "$HOME/.better-ccflare"
  fi
)
```

## PostgreSQL support removed

**What changed.** HoV Router now runs on SQLite only. Upstream added PostgreSQL support for multi-pod deployments. This fork removed it because no install of this fork uses it and it doubled every schema change.

**What happens now.** If `DATABASE_URL` starts with `postgres://` or `postgresql://`, the server and every command that opens the database stop at startup with a message. Before this change such a URL would have let the router start on an empty SQLite database. `--version`, `--help` and the other commands that never open the database still work. Any other `DATABASE_URL` value is ignored, as before; the SQLite file is chosen by `HOV_ROUTER_DB_PATH` or the default.

**Ways forward.**

1. Stay on v3.7.1, the last release that supports PostgreSQL ([verify and install it](hov-router-releases.md#verify-release-371)).
2. Unset `DATABASE_URL` and start fresh on SQLite, at `HOV_ROUTER_DB_PATH` or the default `~/.config/hov-router/hov-router.db`.

There is no PostgreSQL-to-SQLite migration tool, so option 2 starts with an empty database: accounts and history in PostgreSQL are not carried over.

**Environment variables no longer read:** `BETTER_CCFLARE_DB_POOL_MAX`, `BETTER_CCFLARE_DB_IDLE_TIMEOUT`, `BETTER_CCFLARE_DB_STATEMENT_TIMEOUT`, `BETTER_CCFLARE_DB_CLIENT_TIMEOUT`, `BETTER_CCFLARE_DB_PG_PREPARE`, `BETTER_CCFLARE_TEST_POSTGRES_URL`, and the `CCFLARE_REQUIRE_LIVE_PG_*` family. From 8.0.0 a start with one of them set stops instead ([Renamed in 8.0.0](#renamed-in-800)); delete them. `HOV_ROUTER_DB_CLEANUP_BATCH_SIZE` and every SQLite setting still work.

## Auto-refresh removed

**What changed.** The per-account auto-refresh setting no longer does anything. Upstream used it to send a short scripted message to an account when its usage window reset, so the next window opened before anyone needed it. That is automated traffic sent on the account's behalf, which this fork does not send, and this fork's own install never had the setting on. Three behaviors stopped with it:

1. **Window-opening messages.** Nothing is sent on an account's behalf. A usage window opens when real traffic first uses it.
2. **Background OAuth token refresh.** Tokens are still refreshed when a request needs one: an expired or nearly expired token is refreshed before the request is sent, and a `401` on an Anthropic OAuth, Codex or xAI account triggers one refresh and retry. An account left idle until its refresh token lapses needs a re-login when it is next used (see [Re-authenticating an account](oauth-reauthentication.md)).
3. **Resuming paused accounts after a successful message.** An account paused after repeated failures (`failure_threshold`) now stays paused until you resume it from the dashboard or with `POST /api/accounts/<id>/resume`. Release 7.0.0 relabels those pauses as manual; see [Failure-threshold pauses relabelled](#failure-threshold-pauses-relabelled). An overage pause still clears on its own once its usage window resets, but only on Anthropic, Codex and Z.ai accounts with auto-fallback on.

**Who is affected.** Only accounts that had auto-refresh turned on. Release 4.0.0 logs one startup warning naming each of them and what they no longer get. Release 5.0.0 drops that warning, because the stored value has no effect. The Z.ai peak-hours pause, which ran on the same timer, is unchanged and now runs as its own job (see [Z.ai Peak-Hours Pause](providers.md#zai-peak-hours-pause)).

**The stored setting.** Nothing needs clearing. The database column is kept, with no migration, and nothing acts on it. Release 4.0.0 kept `POST /api/accounts/<id>/auto-refresh` answering and kept `autoRefreshEnabled` (always `false`) in account API responses, so existing scripts had one release to change. Release 5.0.0 removes both; see [Removed in 5.0.0](#removed-in-500). The dashboard toggle is gone. A request that still sends the `x-better-ccflare-auto-refresh` header is treated as an ordinary client request; the header is removed at ingress.

## Removed in 5.0.0

**Endpoints.** Each of these now answers `410 Gone` from the router itself, for every method, with a JSON body naming the endpoint, `removedIn: "5.0.0"` and the replacement, if any. A path the router does not recognize can be passed on to an upstream provider, so the router answers these itself rather than forwarding a stale call.

| Removed | Use instead |
|---|---|
| `GET` and `POST /api/config/model` | Nothing. The Default Agent Model setting never changed which model an agent used. Set a model per agent on the Agents tab or with `POST /api/agents/<id>/preference`. |
| `POST /api/accounts/<id>/auto-refresh` | Nothing. Auto-refresh was removed in 4.0.0 ([above](#auto-refresh-removed)). |
| `POST /api/accounts/<id>/model-fallbacks` | `POST /api/accounts/<id>/model-mappings` with an array per model family, first choice first: `{"modelMappings": {"sonnet": ["model-a", "model-b"]}}`. A mapping holds at most 16 models. |
| `GET /api/system/info` | Nothing. `GET /health` reports the running version and build SHA. |
| `GET /api/workspaces` | `GET /api/agents`, whose `workspaces` field lists the same workspaces. For a per-workspace agent count, count its `workspaceAgents` entries by `workspace`. |
| `POST /api/debug/cache-diagnosis` | Nothing. It ran only when `CCFLARE_CACHE_DIAG` was set. |

**Fields.** Account API responses no longer include `autoRefreshEnabled`. `GET /api/config` no longer includes `default_agent_model`. Through the 5.x and 6.x releases, `GET /api/cache-parity` (`/api/insights/cache-parity` before 7.0.0) kept reporting the removed Codex levers at fixed values, and `GET /api/debug/cache-pacing` kept reporting `codex_settle_ms` as `0`. Release 7.0.0 removes those fields; see [Codex lever fields removed](#codex-lever-fields-removed).

**Commands.** `--get-model` and `--set-model` are gone and now exit with status 1 as unknown arguments. `--show-config` still reads the configuration file without writing it.

**Settings now ignored.** These are ignored and left in place. From 8.0.0, a start with one of the `CCFLARE_*` variables set stops instead ([Renamed in 8.0.0](#renamed-in-800)), so delete them:

- a `default_agent_model` key in the config file and the `DEFAULT_AGENT_MODEL` environment variable;
- `CCFLARE_CACHE_DIAG`;
- the Codex variables for features that are gone:
  - `CCFLARE_CODEX_WS_*`, removed with the WebSocket transport;
  - `CCFLARE_CODEX_TURN_STATE_*`, removed with the turn-state replay;
  - the cache-key and pacing experiment variables, starting with `CCFLARE_CODEX_CACHE_KEY_CONTINUITY_PERCENT`.

Release 5.0.0 logs one startup warning naming each Codex variable that is still set, without its value. Release 5.0.1 and later drop that warning and ignore the variables without logging anything. [Configuration](configuration.md) lists every name.

## Auto quality lane removed

**What changed.** The opt-in Auto quality lane is gone: the `claude-bccf-quality-*` model choices that picked an account and model by quality preference. Stock models and `claude-bccf-route-*` route profiles are unchanged.

**Before upgrading.** Point every client that requests a `claude-bccf-quality-*` model at another model first, such as a launcher that defaults headless sessions to `claude-bccf-quality-auto`. Use a stock model such as `opus`, or a route profile listed by `GET /v1/models`.

**Model ids.** A request for any model starting with `claude-bccf-quality-` gets a `400` `invalid_request_error` with code `quality_route_retired`, before any account is chosen, so nothing is sent upstream. `GET /v1/models` no longer lists the quality choices.

**Endpoints.** The session status and retry controls under `/v1/quality-routing/` answer `410 Gone` from the router itself, for every method, with `removedIn: "6.0.0"` and no replacement.

**Commands.** Any `--quality-routing-*` flag exits with status 2 and a message saying the commands were removed, without opening the database.

**Settings now ignored.** A leftover `quality_routing_policy` in the config file, or `CCFLARE_QUALITY_ROUTING_POLICY_JSON` in the environment, is ignored and left in place, with one startup warning naming where it was found. Release 7.0.0 drops that warning, because the setting has no effect. From 8.0.0, a start with the variable set stops instead ([Renamed in 8.0.0](#renamed-in-800)); delete it. It is no longer validated, so a policy that an older release refused no longer stops startup.

**History.** Requests the lane served keep their stored quality decision in request history. Its database tables are kept, with no migration.

**Alerts.** The alert for a new model outside its approved line now checks only the Codex lines a route profile can pin (`gpt-astra`, `gpt-sol`). A newer Claude model is no longer flagged this way.

## Insights page removed

**What changed.** Release 7.0.0 removes the dashboard's Insights page and its cache efficiency, context composition and anomalies sections. The alert list it held moved to a new Alerts page at `/alerts`, and an old `/insights` link opens Alerts. The sidebar badge on Alerts counts unacknowledged warning and critical alerts from the last 24 hours. It used to count every unacknowledged alert ever stored, including info notices. Older alerts are still listed on the page.

**Endpoints.** Nothing is served under `/api/insights` any more. Every path under it answers `410 Gone` from the router itself, for every method, with `removedIn: "7.0.0"` and the replacement, if any. These were removed:

| Removed | Use instead |
|---|---|
| `GET /api/insights/cache` | `GET /api/analytics?modelBreakdown=true`, which reports the cache hit rate per model over time from the same token columns. The Analytics page charts it. |
| `GET /api/insights/context` | Nothing. A request's stored payload is still shown in its details on the Requests page. |
| `GET /api/insights/anomalies` | Nothing. The Requests and Analytics pages show per-request tokens and cost. |

**Moved.** The alert and cache-parity routes moved out from under `/api/insights`. Point any script or proxy rule at the new path; the old one answers `410 Gone` naming it. Requests and responses are unchanged apart from the alert settings fields listed under Anomaly alerts below and the cache-parity fields listed under [Codex lever fields removed](#codex-lever-fields-removed).

| Old path | New path |
|---|---|
| `GET /api/insights/alerts` (list alerts) | `GET /api/alerts` |
| `POST /api/insights/alerts` (save alert settings) | `POST /api/alerts` |
| `GET /api/insights/alerts/config` | `GET /api/alerts/config` |
| `POST /api/insights/alerts/acknowledge-all` | `POST /api/alerts/acknowledge-all` |
| `POST /api/insights/alerts/<id>` (acknowledge one alert) | `POST /api/alerts/<id>` |
| `GET /api/insights/alerts/stream` and `POST /api/insights/alerts/stream/token` | `GET /api/alerts/stream` and `POST /api/alerts/stream/token` |
| `GET /api/insights/cache-parity` | `GET /api/cache-parity` |

A dashboard tab left open across the upgrade keeps calling the old paths, so its alert list and badge fail until the tab is reloaded. An nginx config copied from an older [deployment guide](deployment.md) matches `insights/alerts` in its event-stream location; change it to `alerts` or the alert stream is buffered again.

**Anomaly alerts.** Release 7.0.0 also removes the anomaly alert sweep. It was off by default and raised `anomaly_token_outlier`, `anomaly_output_blowup`, `anomaly_runaway_loop` and `anomaly_model_misrouting` alerts. Its settings are ignored and left where they are: `ALERT_ANOMALY_ENABLED`, `ALERT_ANOMALY_INTERVAL_MINUTES`, `ALERT_ANOMALY_BASELINE_WINDOW_MINUTES`, `ALERT_ANOMALY_LOOP_MIN_REQUESTS` and the matching `alert_anomaly_*` config-file keys. The alert settings that `GET /api/alerts/config` and `POST /api/alerts` return no longer include `anomalyEnabled`, `anomalyIntervalMinutes`, `anomalyBaselineWindowMinutes` or `loopMinRequests`. A `POST` that still sends them succeeds and ignores them. The four `anomaly_*` type names are still accepted in `ALERT_WEBHOOK_TYPES` and `alert_webhook_types`, so a saved allowlist loads and saves as before; nothing raises those types any more.

**Kept.** Stored alerts are untouched, including any `anomaly_*` alerts.

## Codex lever fields removed

**What changed.** Release 7.0.0 removes the response fields that still reported removed Codex cache levers at fixed values. The 5.0.0 notes kept them for one release, and 5.1.0 changed that to until the next major release; 6.0.0 still carried them.

- `GET /api/cache-parity`: `policy` and `driftReport.declaredDefaults` no longer include `cacheKeySessionPercent`, `cacheKeyContinuityPercent`, `cacheKeyPrefixShardPercent`, `codexSettleMs`, `pacingBypassPercent`, `explicitBreakpointPercent`, `explicitBreakpointSuppressedScopes`, `turnStatePercent`, `turnStateObserveOnly` or `webSocketPercent`, so no `driftReport.deviations` entry can name them. `backendCapability` no longer includes `explicitBreakpoint`, which was always `"not_requested"`.
- `GET /api/debug/cache-pacing` no longer includes `codex_settle_ms`, which was always `0`.

**Kept.** `policy` still reports `promptCacheKeyEnabled`, `cacheKeyMode`, `pacingMs`, `globalKeepaliveTtlMinutes` and `xaiCacheKeepaliveTtlMinutes`, and the verdict, windows and `backendCapability.endpoint` are unchanged. The removed levers' environment variables stay ignored until 8.0.0, which refuses them, as listed under [Removed in 5.0.0](#removed-in-500).

## Upgrade leftovers removed

Release 7.0.0 no longer copies `~/.ccflare/workspaces.json`. Only the original
ccflare before v1.2.28 wrote that path. Move it to
`~/.hov-router/workspaces.json` by hand if you still need those workspaces.

The guard no longer reads `GUARD_ALLOW_LEGACY_POOL_BODY`. Responses without the
proxy recovery header are forwarded without retrying. Rollback validation now
requires the guard body limits and systemd policies introduced in 3.6.0.

A first start with no database no longer copies the pre-fork
`~/.config/ccflare/ccflare.db` into place. If you are moving from ccflare, stop
it, then copy the database with SQLite's backup command before the first start.
A plain file copy can miss changes still held in the `-wal` file beside it.

```bash
mkdir -p ~/.config/hov-router
sqlite3 ~/.config/ccflare/ccflare.db ".backup '$HOME/.config/hov-router/hov-router.db'"
sqlite3 ~/.config/hov-router/hov-router.db "PRAGMA integrity_check;"   # prints ok
```

Rename a `ccflare_DB_PATH` setting to `HOV_ROUTER_DB_PATH`.

Pending token rotations saved by releases before 6.0.0 as `.wal` files are no
longer read; 6.0.0 and later save them as `.slot` files. Before upgrading from
6.x, run `ls ~/.config/better-ccflare/pending-rotations/*.wal`. If it lists a file, keep
6.x running until that account next refreshes its token, which removes the
file. If you upgrade first and the account then asks you to sign in, log in to
it again.

The guard's `/_guard/health` counters no longer include
`recoverySleepCapExceeded`. Read `recoverySilenceBudgetExceeded`, which always
held the same count.

## Old model mapping formats removed

On first start, 7.0.0 moves mappings stored in `custom_endpoint` JSON
(`modelMappings`) and in `model_fallbacks` into `model_mappings`, in the order
the router applied them. The endpoint mapping overrides a family, and a fallback
is appended as the next candidate. It then drops the `model_fallbacks` column.
Values the router could not parse were never used and are dropped with a warning
in the log. When removing `modelMappings` would leave an account with the same
name, provider and endpoint as another account, the key is replaced with
`foldedLegacyMappingsFor`, holding an account ID, so the two stay distinct.
Nothing reads that key.

The API and CLI no longer accept `modelFallbacks`, a `modelMappings` key inside
`customEndpoint`, or a `model_mappings` value wrapped as
`{"modelMappings": {...}}`. Send ordered candidates as `modelMappings` arrays.
The API returns HTTP 400 for these retired inputs.

One case changes routing: a fallback for a family that had no account mapping
but did have one from `OPENAI_COMPATIBLE_MODEL_MAPPINGS` used to be tried after
the environment mapping. It is now the account's mapping for that family and
replaces the environment one. Add the family's full candidate list to the
account to keep the old order.

## Legacy headers and routes removed

- The `x-anthropic-agent-id` request header no longer names the agent. Send
  `x-hov-router-agent-id` (`x-better-ccflare-agent-id` before 8.0.0).
- The `x-project` request header no longer names the project. Send
  `x-hov-router-project` (`x-better-ccflare-project` before 8.0.0).
- `POST /api/accounts/muse-spark` answers `410 Gone`. Add Meta accounts with
  `POST /api/accounts/meta`. Stored `muse-spark` accounts were already renamed
  to `meta`, and model IDs such as `muse-spark-1.2` keep their names.

## Failure-threshold pauses relabelled

Only releases before 4.0.0 paused an account with the reason
`failure_threshold`. On first start, 7.0.0 changes that reason to `manual`.
Those accounts stay paused until you resume them, as before. The dashboard no
longer marks them "Auto-paused: repeated failures".

## max account mode removed

Use `--mode claude-oauth` in the CLI or `mode: "claude-oauth"` in the API.
The removed mode is rejected as an unknown mode.

## Retired 5h rate-limit reason renamed

Accounts stored with `upstream_429_no_reset_default_5h`, written only by ccflare
3.5.x and earlier, are renamed to `upstream_429_no_reset_probe_cooldown`, which
the router treats the same way.

## Manual source updates

Branded builds do not offer an actionable upstream update. Do not install a registry package or a tombii release to update this fork: those are upstream distributions, not HoV Router.

1. Keep the prior installed directory and record its `--version` and `--git-sha` output. Back up configuration and database using your existing backup procedure before running a newer server; an identity change is not a promise that future schema changes can be downgraded.
2. In the clean source checkout created by the quickstart, inspect `git remote -v` and confirm `origin` points to `StartupBros-com/hov-router` (see [the repository move](#repository-move)). Confirm `git symbolic-ref HEAD` reports `refs/heads/main` before updating; use a separate fresh checkout if you are working on another branch. Fetch and fast-forward from the unambiguous remote reference (the repository also has a `main` tag):

   ```bash
   git fetch origin refs/heads/main
   git merge --ff-only origin/main
   bun install --frozen-lockfile
   bun run build
   ```

   If you have local changes or a diverged branch, stop and resolve them; do not reset or overwrite your work. These are manual maintainer commands, not an auto-updater.
3. Repeat the [source installation](reference.md#install-from-source) local installation block. It creates another fresh directory instead of overwriting the previous executable. Verify `hov-router --version` and `--git-sha` output before choosing that directory in PATH. Repointing or restarting an existing service is a separate deployment operation, not part of this installation guide.

## Roll back the command choice

1. Stop a newly started local server before returning to the prior executable. Do not start a second process against its database.
2. Remove the new install directory from the shell PATH configuration you added, or open a shell that still uses the previous PATH. You can also invoke the retained previous executable by its absolute path. Keep the new directory until you have verified the rollback; no deletion is needed.
3. Check `command -v` for the command you use, then the selected executable's `--version` and `--git-sha`. This verifies command selection, not database downgrade safety. If you ran a version with schema changes, use that version's migration/backup guidance before restarting an older server. Going back across 8.0.0 also needs the old names back; see [Renamed in 8.0.0](#renamed-in-800).

## Maintainer: prepare local release artifacts

Preparation is not publication. From the repository root on **Linux x86_64**, install dependencies with `bun install --frozen-lockfile`, then run the helper with a new output directory:

```bash
bun run apps/cli/prepare-router-artifacts.ts /tmp/hov-router-prep-001
```

The destination must not already exist; choose a different path for each run. The helper builds the dashboard and reuses the selected-platform CLI builder. Its output directory contains exactly:

- `hov-router-linux-amd64` — the executable. Releases before 8.0.0 named it `better-ccflare-linux-amd64`.
- `SHA256SUMS` — the checksum for that executable.

The helper checks the executable as `hov-router` with `--help` and `--version` in an isolated environment. These checks do not start a server, exercise provider inference, or prove configuration/database compatibility. Existing all-platform build support remains available; this preparation helper only covers Linux x86_64.

Verify the bytes from inside the output directory:

```bash
cd /tmp/hov-router-prep-001
sha256sum -c SHA256SUMS
```

Expect `hov-router-linux-amd64: OK`. A checksum detects a byte mismatch against the manifest; it does **not** authenticate the publisher. An untagged preparation build has no proven release SHA or distribution identity, even if its version output looks familiar. Do not use its `--git-sha` output as release proof. The updater remains non-actionable.

The CI counterpart is the separate [artifact preparation](../.github/workflows/prepare-router-artifacts.yml) job for pull requests and manual runs, with read-only repository permissions and no artifact uploads. It is not a publishing workflow: router releases come from `router-release.yml` and `router-release-artifacts.yml` ([release policy](hov-router-releases.md)). Upstream's npm, multi-architecture and SignPath publishers were deleted from this fork on 2026-11-03.

Do not invoke the release workflows for preparation, change versions manually, or push a tag to test this path. Actual publication requires separate approval and validation of release wiring, version/tag agreement, provenance, and intended destinations **before** creating a release tag. These locally prepared files are not a published downloadable release. For the current published artifact, use the [consumer installation](reference.md#install-the-linux-x86_64-release).

## Repository move

On 2026-10-19 the source repository was transferred from `StartupBros-com/better-ccflare` to the `StartupBros` personal account. The repository then moved to the `StartupBros-com` organization on 2026-11-20 ([#911](https://github.com/StartupBros-com/hov-router/issues/911)), keeping ID `1278801682`, as `StartupBros-com/hov-router`. The transfers kept the Git history and the MIT license, and contributor credits are unchanged. The repository was a GitHub fork of tombii/better-ccflare through both moves. It left that fork network on 2026-11-21 ([#910](https://github.com/StartupBros-com/hov-router/issues/910)); see [the next section](#leaving-the-fork-network). The post-transfer check confirmed the same repository ID, default-branch commit, branches/tags, issue and pull-request identities, and active workflows. The old repository URL redirects to the new home. At the time of the transfer check, there were no releases or assets before or immediately after the move; the move itself was not a binary release. Router 3.6.2 was published separately afterward.

After [PR #579](https://github.com/StartupBros-com/hov-router/pull/579) merged, the same repository was renamed from `StartupBros/wstack-router` on 2026-10-21 to `StartupBros/hov-router`, retaining ID `1278801682`. The [verified cutover record](https://github.com/StartupBros-com/hov-router/issues/578#issuecomment-6308306333) records the checks, including successful old repository-root, PR #579, release 3.6.2, and agent-setup document URL checks. This rename did not publish a new binary or change the historical release evidence.

Existing checkouts keep working under their current directory name; do not rename it. Inspect and update an existing checkout's remote to the current home:

```bash
git remote -v
git remote set-url origin https://github.com/StartupBros-com/hov-router.git
git remote -v
```

Old repository URLs redirect, but old issue redirects have a request-header-dependent exception. Anonymous checks of the old-name URL for [issue #578](https://github.com/StartupBros-com/hov-router/issues/578) with curl's default `Accept: */*` returned HTTP 404 with no redirect; the same request with `Accept: text/html` returned HTTP 301 to the canonical issue, which returned HTTP 200. Repeating the wildcard request still returned HTTP 404. The authenticated browser also opened the old URL successfully, but authentication is not required for the successful HTML request. GitHub's internal cause remains unknown; this is not a platform fix. Use canonical issue URLs rather than relying on old redirects. A fresh clone uses the [source guide's](reference.md#install-from-source) `git clone https://github.com/StartupBros-com/hov-router.git` form, which creates a `hov-router` directory; an existing checkout keeps its directory name.

At transfer time, npm publication, GHCR images, signing, and release workflows still required separate approval and validation. The move did not validate any of them; subsequent Router release automation is documented in the [release guide](hov-router-releases.md). The existing publishing workflows listed above must not be invoked merely to move the repository. The transfer-time check also found that `.github/workflows/managed-routing-postgres.yml` used an exact repository match for its self-hosted runner, with the moved repository taking the hosted fallback; inspect current workflow configuration before making runner assumptions. The exact-origin allowlist in `apps/cli/build-provenance.ts` accepts the verified new origin forms while retaining the old ones. Its clean-tree, explicit-context, version, and exact-tag checks remain unchanged; untagged builds still have no proven release identity and branded builds have no actionable update channel.

GitHub redirects can be broken by reuse of the old repository path.

## Leaving the fork network

On 2026-11-21 the repository left tombii/better-ccflare's fork network ([detaching a fork](https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/working-with-forks/detaching-a-fork), [#910](https://github.com/StartupBros-com/hov-router/issues/910)). GitHub does not undo this. The repository ID, issues, pull requests, releases, refs and attestations were kept. GitHub no longer marks the repository as a fork, so the fleet's Renovate run and Dependabot update it like any other repository. Upstream ports are unaffected: they stay cherry-picks ([UPSTREAM.md](../UPSTREAM.md)), and [the fork-network survey method](solutions/workflow-issues/survey-the-fork-network-then-check-each-port-applies-here.md) already fetches upstream by URL. The two changes that matter:

- GitHub's cross-fork compare (`compare/tombii:main...main`) returns 404, so read upstream changes from a fetched copy instead.
- The "forked from" banner is gone. Credit to tombii stays in [LICENSE](../LICENSE), the README and [docs/acknowledgements.md](acknowledgements.md).

## Not included

No visibility change; registry/package, image or release publication; tag push; production deployment; provider inference; new installer; config migration; update adapter; or integration with other HoV tooling was part of the identity-change and repository-transfer handoff. Upstream Docker Compose recipes retain their existing behavior and images. A new product name does not change the provider usage rules.

## If installation fails

- **Repository not found:** use the current home, `https://github.com/StartupBros-com/hov-router`, and canonical issue links rather than old redirects. Check your network/Git configuration; hovstack is a separate product, not an alternate Router repository.
- **Missing build artifact:** run `bun run build` from the checkout root before copying. The build includes the dashboard and compiled CLI; do not invoke `prepublish`.
- **Command not found or old branding:** check PATH order and the printed installation directory with `command -v`; an older global command may still be selected.
- **Missing accounts/config:** check HOME, `XDG_CONFIG_HOME` and the `HOV_ROUTER_CONFIG_PATH` and `HOV_ROUTER_DB_PATH` overrides. Coming from a release before 8.0.0, move its storage as [Renamed in 8.0.0](#renamed-in-800) describes; a start that still finds an old name stops and lists it.
- **Port occupied:** leave the existing server alone and select a different local port, or perform a separate planned service handoff.
