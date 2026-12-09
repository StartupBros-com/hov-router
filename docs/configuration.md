# HoV Router Configuration Guide

This guide covers all configuration options for HoV Router, including file-based configuration, environment variables, and runtime API updates.

## Table of Contents

- [Configuration Overview](#configuration-overview)
- [Configuration Precedence](#configuration-precedence)
- [Configuration File Format](#configuration-file-format)
- [Configuration Options](#configuration-options)
- [Environment Variables](#environment-variables)
- [External Codex Usage](#external-codex-usage)
- [Service-Lifetime Cohort Seal](#service-lifetime-cohort-seal)
- [Claude Code Model Route Profiles](#claude-code-model-route-profiles)
- [Anthropic Degraded Mode](#anthropic-degraded-mode)
- [Implicit Fallback Drain Policy](#implicit-fallback-drain-policy)
- [Guard Request-Body and Admission Limits](#guard-request-body-and-admission-limits)
- [Model Catalog](#model-catalog)
- [Editable Provider Model Defaults](#editable-provider-model-defaults)
- [Force Account Model](#force-account-model)
- [Runtime Configuration API](#runtime-configuration-api)
- [Example Configurations](#example-configurations)
- [Auto-Fallback Setup](#auto-fallback-setup)
- [Configuration Validation](#configuration-validation)
- [Migration Guide](#migration-guide)

## Configuration Overview

HoV Router uses a flexible configuration system that supports:

- **File-based configuration**: JSON configuration file for persistent settings
- **Environment variables**: Override configuration for deployment flexibility
- **Runtime updates**: Modify certain settings via API without restart

Configuration is managed through the `@hov-router/config` package, which provides automatic loading, validation, and change notifications.

## Configuration Precedence

Configuration values are resolved in the following order (highest to lowest priority):

1. **Environment variables** - Always take precedence when set
2. **Configuration file** - Values from `~/.config/hov-router/hov-router.json` (or custom path)
3. **Default values** - Built-in defaults when no other value is specified

### Special Cases

- **Load balancing strategy**: Environment variable `LB_STRATEGY` overrides file configuration
- **Runtime configuration**: Some values (like strategy) can be changed at runtime via API
- **Anthropic degraded mode**: All policy and diagnostic settings are captured at process start; changing them requires a full restart

## Configuration File Format

The configuration file is stored at:

- **Linux/macOS**: `~/.config/hov-router/hov-router.json` (or `$XDG_CONFIG_HOME/hov-router/hov-router.json`)
- **Windows**: `%LOCALAPPDATA%\hov-router\hov-router.json` (or `%APPDATA%\hov-router\hov-router.json`)
- **Custom path**: Set via `HOV_ROUTER_CONFIG_PATH` environment variable

### File Structure

```json
{
  "lb_strategy": "session",
  "client_id": "9d1c250a-e61b-44d9-88ed-5944d1962f5e",
  "retry_attempts": 3,
  "retry_delay_ms": 1000,
  "retry_backoff": 2,
  "session_duration_ms": 18000000,
  "port": 8080
}
```

## Configuration Options

### Complete Options Table

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `lb_strategy` | string | `"session"` | Load balancing strategy; see [available strategies](load-balancing.md#available-strategies) |
| `client_id` | string | `"9d1c250a-e61b-44d9-88ed-5944d1962f5e"` | OAuth client ID for authentication |
| `retry_attempts` | number | `3` | Maximum number of retry attempts for failed requests. Whole number from `0` to `10` |
| `retry_delay_ms` | number | `1000` | Initial delay in milliseconds between retry attempts. Whole number from `0` to `30000` |
| `retry_backoff` | number | `2` | Exponential backoff multiplier for retry delays. From `1` to `5` |
| `session_duration_ms` | number | `18000000` (5 hours) | Session persistence duration in milliseconds. `0` turns session stickiness off; a negative or non-numeric value uses the default and logs a warning |

At startup, a retry value outside its range is moved to the nearest bound, and a fractional `retry_attempts` or `retry_delay_ms` is rounded down. A value that is not a number uses the default. Each adjustment logs a warning naming the setting, the value received and the value applied. The same rules apply whether the value comes from the config file or from `RETRY_ATTEMPTS`, `RETRY_DELAY_MS` or `RETRY_BACKOFF`.
| `port` | number | `8080` | HTTP server port |
| `model_scoped_capacity_routing` | `"off"` \| `"exhausted"` | `"off"` | Per-model-family capacity exclusion mode. `"off"` leaves account selection unchanged; `"exhausted"` enables fail-open exclusion for exhausted model-family capacity. `MODEL_SCOPED_CAPACITY_ROUTING` takes precedence when it contains a valid value. |
| `external_codex_homes` | string | unset | Comma-separated Codex home directories whose CLI/Desktop rollouts count toward Codex Window Value. See [External Codex Usage](#external-codex-usage) |
| `external_codex_cloud_roots` | string | unset | Comma-separated `account-name=path` pairs mapping a Codex account to a cloud usage collector directory. See [External Codex Usage](#external-codex-usage) |

### Load Balancing Strategy

Choose `session-affinity` when each client should reuse its account's prompt cache. `least-used` ranks each request independently, trading cache locality for utilization balancing. `session-drain-soonest` uses quota-aware fresh-session/failover ordering within the authorized structural routing class. Existing eligible Codex owners and temporary fallbacks also retain affinity across same-tier/rung quota-pressure changes and usage-window rollovers, while account session counters still reset. Explicit retain-owner, exclusions, route circuits, and better-tier/rung recovery remain authoritative. An existing Anthropic owner gets a bounded warm-cache hold across the same change (see [Drain ordering](load-balancing.md#drain-ordering)). Other providers and `session-drain-soonest-strict` keep their existing behavior; see [affinity lifetime limits](load-balancing.md#account-and-client-stickiness).

The [available-strategies table](load-balancing.md#available-strategies) is the operator reference for all registered values and their trade-offs. `session` remains the installation default; the effective value on an existing server may differ.

### Logging Configuration (Environment Only)

| Variable | Type | Default | Description |
|----------|------|---------|-------------|
| `LOG_LEVEL` | string | `"INFO"` | Logging level: `DEBUG`, `INFO`, `WARN`, `ERROR` |
| `LOG_FORMAT` | string | `"pretty"` | Log format: `"pretty"` or `"json"` |
| `HOV_ROUTER_DEBUG` | string | - | Set to `"1"` to enable debug mode with console output |

## Environment Variables

### Configuration Mapping

| Environment Variable | Config Field | Type | Example |
|---------------------|--------------|------|---------|
| `LB_STRATEGY` | `lb_strategy` | string | `LB_STRATEGY=session` |
| `CLIENT_ID` | `client_id` | string | `CLIENT_ID=your-client-id` |
| `RETRY_ATTEMPTS` | `retry_attempts` | number | `RETRY_ATTEMPTS=5` |
| `RETRY_DELAY_MS` | `retry_delay_ms` | number | `RETRY_DELAY_MS=2000` |
| `RETRY_BACKOFF` | `retry_backoff` | number | `RETRY_BACKOFF=1.5` |
| `SESSION_DURATION_MS` | `session_duration_ms` | number | `SESSION_DURATION_MS=3600000` |
| `PORT` | `port` | number | `PORT=3000` |
| `DATA_RETENTION_DAYS` | `data_retention_days` | number | `DATA_RETENTION_DAYS=3` (payloads) |
| `REQUEST_RETENTION_DAYS` | `request_retention_days` | number | `REQUEST_RETENTION_DAYS=90` (metadata) |
| `HOV_ROUTER_EXTERNAL_CODEX_HOMES` | `external_codex_homes` | string (comma-separated paths) | `HOV_ROUTER_EXTERNAL_CODEX_HOMES=/home/me/.codex` |
| `HOV_ROUTER_EXTERNAL_CODEX_CLOUD_ROOTS` | `external_codex_cloud_roots` | string (comma-separated `account=path`) | `HOV_ROUTER_EXTERNAL_CODEX_CLOUD_ROOTS=codex-main=/srv/codex-cloud/codex` |
| `HOV_ROUTER_CONFIG_PATH` | - | string | `HOV_ROUTER_CONFIG_PATH=/etc/hov-router.json` |

### Additional Environment Variables

These environment variables are not stored in the configuration file and must be set via environment:

| Variable | Description | Default | Example |
|----------|-------------|---------|---------|
| `LOG_LEVEL` | Set logging verbosity (DEBUG, INFO, WARN, ERROR) | `INFO` | `LOG_LEVEL=DEBUG` |
| `LOG_FORMAT` | Set log output format (pretty, json) | `pretty` | `LOG_FORMAT=json` |
| `HOV_ROUTER_DEBUG` | Enable debug mode with console output | - | `HOV_ROUTER_DEBUG=1` |
| `HOV_ROUTER_DB_PATH` | Custom database file path | Platform-specific | `HOV_ROUTER_DB_PATH=/var/lib/hov-router/db.sqlite` |
| `DATABASE_URL` | Not used. A value starting with `postgres://` or `postgresql://` is refused at startup (see [PostgreSQL support removed](hov-router-migration.md#postgresql-support-removed)); any other value is ignored. | - | - |
| `CF_PRICING_REFRESH_HOURS` | Hours between pricing data refreshes | `24` | `CF_PRICING_REFRESH_HOURS=12` |
| `CF_PRICING_OFFLINE` | Disable online pricing updates | - | `CF_PRICING_OFFLINE=1` |
| `CF_PRICING_TIMEOUT_MS` | Pricing estimate deadline in milliseconds. Accepts integers from `1` through `60000`; unset or invalid values fall back to `5000` | `5000` | `CF_PRICING_TIMEOUT_MS=10000` |
| `HOV_ROUTER_MODELS_REFRESH_HOURS` | Hours between scheduled model catalog refreshes; `0` disables scheduled refresh entirely | `168` (7 days) | `HOV_ROUTER_MODELS_REFRESH_HOURS=48` |
| `HOV_ROUTER_MODELS_OFFLINE` | Disable scheduled/manual model catalog refresh **and** passive `/v1/models` capture | - | `HOV_ROUTER_MODELS_OFFLINE=1` |
| `HOV_ROUTER_MODELS_CACHE_DIR` | Directory for the persisted model catalog cache file. Use a persistent directory (not a tmpdir that's wiped on restart) to keep the refresh schedule stable across restarts | Platform tmp dir | `HOV_ROUTER_MODELS_CACHE_DIR=/var/lib/hov-router` |
| `HOV_ROUTER_MODELS_OAUTH_REFRESH` | Allow OAuth accounts as a fallback source for *scheduled* model catalog refreshes when no console/API-key account is eligible. Same as the `model_catalog_oauth_refresh_enabled` config file field; env var takes precedence. Manual refreshes (`POST /api/models/refresh`) always allow the OAuth fallback regardless of this setting | - (console-only) | `HOV_ROUTER_MODELS_OAUTH_REFRESH=1` |
| `HOV_ROUTER_MODEL_ROUTE_PROFILES_JSON` | Claude Code `/model` route profiles as a strict JSON array; malformed nonblank input prevents startup. Read only until the first start stores the profiles in the database; after that it is ignored and the lanes are edited live | unset (disabled) | See [Claude Code Model Route Profiles](#claude-code-model-route-profiles) |
| `HOV_ROUTER_MODEL_ROUTE_PROFILES_FILE` | Absolute path to a file holding the same JSON array. A file that cannot be used falls back to the last copy that loaded. Like the JSON variable, read only until the first start stores the profiles in the database. Setting both this and a nonblank `HOV_ROUTER_MODEL_ROUTE_PROFILES_JSON` prevents startup | unset | See [Profiles in a file](#profiles-in-a-file) |
| `HOV_ROUTER_HOST` | Server binding host | `0.0.0.0` | `HOV_ROUTER_HOST=127.0.0.1` (localhost-only) |
| `HOV_ROUTER_SHUTDOWN_DRAIN_MS` | How long, in milliseconds, the server waits on SIGTERM for in-flight responses to finish before closing them; it then has 15 s more for cleanup. Digits only, capped at `900000`; other values fall back to the default. Your service manager's stop timeout must be longer than this value plus 15 s (see [Docker: stopping the container](docker.md#stopping-the-container)) | `60000` | `HOV_ROUTER_SHUTDOWN_DRAIN_MS=120000` |
| `SSL_KEY_PATH` / `SSL_CERT_PATH` | SSL private key / certificate paths for HTTPS | - | `SSL_KEY_PATH=/path/to/key.pem` |
| `HOV_ROUTER_OVERLOAD_RETRY_ENABLED` | In-place retry of Anthropic 529 "no reset" overloads before falling back to account cooldown | `true` | `HOV_ROUTER_OVERLOAD_RETRY_ENABLED=false` |
| `HOV_ROUTER_OVERLOAD_RETRY_MAX_ATTEMPTS` | Total attempts including the original request: a whole number from 1 to 10. A fraction is truncated, a value above 10 is capped at 10, and anything below 1 or not a finite number uses the default. To turn the retry off, set `HOV_ROUTER_OVERLOAD_RETRY_ENABLED=false` | `2` | `HOV_ROUTER_OVERLOAD_RETRY_MAX_ATTEMPTS=3` |
| `HOV_ROUTER_OVERLOAD_RETRY_BASE_MS` | Overload retry backoff base in ms; `0` = no sleep | `750` | `HOV_ROUTER_OVERLOAD_RETRY_BASE_MS=500` |
| `HOV_ROUTER_OVERLOAD_RETRY_MAX_MS` | Overload retry backoff ceiling in ms | `3000` | `HOV_ROUTER_OVERLOAD_RETRY_MAX_MS=5000` |
| `HOV_ROUTER_OVERLOAD_COOLDOWN_MS` | Fixed per-account cooldown after a 529 (overloaded) response with no Retry-After header. Unlike 429 cooldowns it never ramps with a streak; pairs with a single-flight recovery probe that admits exactly one request once the cooldown expires, as long as another account is available to defer to — if every account in the pool is currently suppressed, the request runs ungated instead | `10000` (10s) | `HOV_ROUTER_OVERLOAD_COOLDOWN_MS=15000` |
| `HOV_ROUTER_OVERLOAD_WITH_RESET_MAX_MS` | Cap on a 529-with-reset cooldown duration (`min(resetTime, now + cap)`). Guards against a multi-hour quota-window reset header (`anthropic-ratelimit-unified-reset`) being mistaken for a short, real retry-after | `60000` (60s) | `HOV_ROUTER_OVERLOAD_WITH_RESET_MAX_MS=120000` |
| `HOV_ROUTER_RATE_LIMIT_BACKOFF_BASE_MS` | Base delay for adaptive per-account 429 cooldown backoff | `30000` (30s) | `HOV_ROUTER_RATE_LIMIT_BACKOFF_BASE_MS=15000` |
| `HOV_ROUTER_RATE_LIMIT_BACKOFF_MAX_MS` | Ceiling for adaptive per-account 429 cooldown backoff | `300000` (5min) | `HOV_ROUTER_RATE_LIMIT_BACKOFF_MAX_MS=600000` |
| `HOV_ROUTER_RATE_LIMIT_RESET_STABILITY_MS` | Window after which a clean streak resets the consecutive-429 counter | `300000` (5min) | `HOV_ROUTER_RATE_LIMIT_RESET_STABILITY_MS=600000` |
| `HEALTH_DETAIL_ENABLED` | Expose per-account status on `GET /health?detail=1` | `false` | `HEALTH_DETAIL_ENABLED=true` |
| — (no env var) | Whether saved combos take part in routing at all. Config-file-only (`combos_enabled`), default off; the Combos tab remains visible and this switch controls routing only. Manage via Settings → Advanced → Combos or `GET`/`POST /api/config/combos-enabled` | `false` | n/a — config file or API only |
| — (no env var) | Whether the model requested by a client must be the model sent upstream (`force_account_model`), skipping combos, agent model preferences, and provider default-model mapping | `false` | n/a — config file or API only |
| `MODEL_SCOPED_CAPACITY_ROUTING` | `off` suppresses family/model snapshots and reactive blockers for ordinary, capability, combo, and fallback lanes; account-wide availability blockers remain, and exact forced routes still fail closed. `exhausted` skips an account for a request when its weekly per-model-family cap (`limits[] kind=weekly_scoped`, e.g. a Fable/Opus/Sonnet-specific quota) is at/above 100% with a future reset AND overage cannot serve the account (`spend`/`extra_usage` signal unavailable; unknown or available fails open). Observed `out_of_credits` 429s additionally sideline the (account, family) pair for 5 minutes to bridge telemetry lag. When the model-scoped filter removes every account from an otherwise non-empty candidate pool, the fork returns retryable HTTP `503` JSON: `type: error`, `error.type: service_unavailable`, `error.code: model_pool_exhausted`. When a finite model recovery is known, the response may also include capped `Retry-After`, `x-hov-router-pool-status: exhausted`, and `x-hov-router-recovery-scope: model`; `Retry-After` is not guaranteed. Telemetry can lag up to the poll interval; with polling degraded, expect one probe 429 per family every ~5 minutes. Same as the `model_scoped_capacity_routing` config-file field; a valid environment value takes precedence and locks the dashboard setting read-only. | `off` | `MODEL_SCOPED_CAPACITY_ROUTING=exhausted` |
| `HOV_ROUTER_IMPLICIT_FALLBACK_MODE` | Restart-scoped policy for implicit normal/combo fallback. `observe` reports what enforcement would exclude; `enforce` removes denied route classes. Explicit forced and capability-profile routes are outside this policy | `off` | `HOV_ROUTER_IMPLICIT_FALLBACK_MODE=observe` |
| `HOV_ROUTER_IMPLICIT_FALLBACK_ALLOWED_CLASSES` | Comma-separated route classes that are explicit exceptions to the active denial set: `oauth-subscription`, `api-key`, `local`, or `cloud-credential` | empty | `HOV_ROUTER_IMPLICIT_FALLBACK_ALLOWED_CLASSES=oauth-subscription,local` |
| `HOV_ROUTER_IMPLICIT_FALLBACK_DENIED_CLASSES` | Comma-separated route classes to deny for implicit fallback. In `observe`/`enforce`, `api-key` and `cloud-credential` are denied by default unless allowed explicitly | empty (plus active defaults) | `HOV_ROUTER_IMPLICIT_FALLBACK_DENIED_CLASSES=api-key,cloud-credential` |
| `GUARD_MAX_REQUEST_BODY_BYTES` | Maximum request wire body retained by the front guard before it returns a local 413. Limited requests acquire guard admission before body buffering; valid values are 1 KiB–32 MiB | `33554432` (32 MiB) | `GUARD_MAX_REQUEST_BODY_BYTES=16777216` (16 MiB) |
| `GUARD_MAX_BUFFERED_REQUEST_BODY_BYTES` | Aggregate weighted reservation budget for guarded request bodies. Must be at least twice `GUARD_MAX_REQUEST_BODY_BYTES` and no more than 256 MiB | `268435456` (256 MiB) | `GUARD_MAX_BUFFERED_REQUEST_BODY_BYTES=33554432` (32 MiB; requires request limit ≤16 MiB) |
| `GUARD_MAX_BODY_READERS` | Maximum concurrent bounded request-body readers. This independent cardinality pool is separate from the aggregate reservation budget and upstream permits, so operators may tune it without weakening byte bounds | `8` (or `2 * GUARD_MAX_ACTIVE`, whichever is larger; hard max 256) | `GUARD_MAX_BODY_READERS=16` |
| `HOV_ROUTER_MAX_BUFFERED_REQUEST_BODY_BYTES` | Bun proxy process-local weighted body-admission budget. Valid values are 256 MiB–1 GiB; it is independent of the front guard's encoded-buffer budget. The managed production pin is 1 GiB (`1073741824`) | `268435456` (256 MiB) | `HOV_ROUTER_MAX_BUFFERED_REQUEST_BODY_BYTES=536870912` |
| `HOV_ROUTER_MAX_BODY_ADMISSION_QUEUE` | Maximum FIFO waiters for Bun proxy body admission. Valid values are 0–5000; `0` rejects immediately when the weighted budget is full | `500` | `HOV_ROUTER_MAX_BODY_ADMISSION_QUEUE=100` |
| `GUARD_REQUEST_DRAIN_TIMEOUT_MS` | Maximum time the guard spends draining a rejected or oversized upload before it destroys the request socket. Prevents stalled clients from pinning file descriptors | `10000` (10s; range 1s-60s) | `GUARD_REQUEST_DRAIN_TIMEOUT_MS=5000` |
| `HOV_ROUTER_ENABLE_HEADING_PROJECT_ATTRIBUTION` | When project attribution finds no `x-hov-router-project` header and no workspace path in the system prompt, it can fall back to the first eligible H1 heading (`# Heading`) in the system prompt. This heading is usually client boilerplate rather than a real project identifier, so this fallback is off by default | `false` | `HOV_ROUTER_ENABLE_HEADING_PROJECT_ATTRIBUTION=true` |
| `HOV_ROUTER_DISCOVER_PLUGIN_AGENTS` | Discover agents distributed by Claude Code plugins (reads `~/.claude/plugins/installed_plugins.json`) | `false` | `HOV_ROUTER_DISCOVER_PLUGIN_AGENTS=true` |
| `STORE_PAYLOADS` | Set to `false` to stop storing request/response bodies (token counts, cost, model, status, and timing are still recorded) | `true` | `STORE_PAYLOADS=false` |
| `PAYLOAD_ENCRYPTION_KEY` | AES-256-GCM key encrypting `request_payloads` at rest. 64-char hex (32 bytes), generate with `openssl rand -hex 32`. Unset = plaintext storage. Losing the key makes encrypted rows unreadable; read once at process start (and per Bun worker), so rotation needs a re-encrypt migration (not yet built) | - (plaintext) | `PAYLOAD_ENCRYPTION_KEY=$(openssl rand -hex 32)` |
| `HOV_ROUTER_CODEX_PROMPT_CACHE_KEY` | Enabled by default: attach an OpenAI `prompt_cache_key` to converted Codex requests, per [OpenAI's prompt-caching guidance](https://platform.openai.com/docs/guides/prompt-caching) for GPT-5.6-family models. Only applies when the account's resolved endpoint is OpenAI's own `chatgpt.com` / `api.openai.com` — custom/self-hosted OpenAI-compatible endpoints and native Anthropic accounts are unaffected regardless of this setting. Set to `0` to opt out | `1` | `HOV_ROUTER_CODEX_PROMPT_CACHE_KEY=0` |
| `HOV_ROUTER_CODEX_AFFINITY_HEADERS` | Enabled by default: send the ChatGPT subscription backend's prompt-cache affinity headers on every converted Codex request — `session-id` and `thread-id` set to the request's `prompt_cache_key`, plus `x-codex-routing-hint: model=<physical model>`. The backend derives cache affinity from the `session-id` header, exactly as the official Codex CLI sends it (openai/codex `core/src/client.rs`); with only the body key, byte-identical continuations on one account measured ~45% zero-cache in Sept 2026 while the CLI stayed above 93%. A native `/v1/responses` client's own `session-id`/`thread-id` are preserved; legacy `/v1/messages` clients cannot supply them. The routing hint always follows the proxy's resolved physical model. Off the exact subscription endpoint the headers are left untouched. Set to `0` to restore pass-through behavior | `1` | `HOV_ROUTER_CODEX_AFFINITY_HEADERS=0` |
| `HOV_ROUTER_CODEX_CACHE_KEY_MODE` | Cache key granularity when the above is enabled. `conversation` keys off session id + instructions + first input item, stable per conversation turn and distinct per subagent, so concurrent subagent fan-out does not thrash one OpenAI cache machine. A continuation of the session's orchestration root, such as a turn after context compaction, keeps the root's key ([continuity](#codex-cache-key-continuity)). `session` explicitly uses one coarse key per session, shared by all subagents in it. Independent of `LB_STRATEGY`/`SESSION_DURATION_MS`, which pick the upstream *account* for a session rather than the OpenAI-side cache key | `conversation` | `HOV_ROUTER_CODEX_CACHE_KEY_MODE=session` |
| `HOV_ROUTER_CODEX_CACHE_KEY_CONTINUITY_PERCENT` | Removed: cache-key continuity is always on in conversation mode (see [Codex cache-key continuity](#codex-cache-key-continuity)). The variable is ignored | — | — |
| `HOV_ROUTER_CODEX_CACHE_KEY_SESSION_PERCENT`, `HOV_ROUTER_CODEX_CACHE_KEY_PREFIX_SHARD_PERCENT`, `HOV_ROUTER_CODEX_CACHE_PACING_SETTLE_MS`, `HOV_ROUTER_CODEX_PACING_BYPASS_PERCENT`, `HOV_ROUTER_CODEX_GPT56_EXPLICIT_CACHE_BREAKPOINT_PERCENT` | Removed Codex cache experiments: session-wide keys, prefix-sharded keys, a hold after Codex response EOF, a pacing-bypass arm, and a GPT-5.6 explicit cache breakpoint. All five were off at `0` in production and none was kept as a parity mechanism (see [Codex cache parity ownership](#codex-cache-parity-ownership)); Codex requests now always get the `0` behavior. The variables are ignored | — | — |
| `HOV_ROUTER_CODEX_MESSAGES_CONTINUATION` | Opt-in: let the Codex provider retain server-owned Responses continuation (`previous_response_id`) while serving Anthropic `/v1/messages` clients, instead of replaying the full translated conversation history every turn. Requires an authenticated API key, a selected account, and a nonempty prompt cache key; state is partitioned by account, model, authenticated caller, session, and protocol, so a Messages-lane checkpoint can never leak into native `/v1/responses` traffic. Ambiguous, failed, expired, or cancelled turns never create or reuse a checkpoint, a rejected `previous_response_id` triggers a one-time full-history repair rather than looping, and the switch never changes model selection, fallback policy, or `store:false`. See [technical reference](reference.md#codex-messages-lane-continuation-opt-in-off-by-default) for details | unset (off) | `HOV_ROUTER_CODEX_MESSAGES_CONTINUATION=1` |
| `HOV_ROUTER_CODEX_MESSAGES_CONTINUATION_MODELS` | Restricts the above bridge to an exact, comma-separated allowlist of resolved model names. Unset enables all models (when the switch above is on); an empty string enables none | unset (all models) | `HOV_ROUTER_CODEX_MESSAGES_CONTINUATION_MODELS=gpt-6-astra,gpt-5.6-sol` |
| `HOV_ROUTER_CODEX_TRACE_DIR` | Directory for Codex trace records, one `codex-trace-YYYY-MM-DD.jsonl` file per UTC day. Records are request and response summaries without prompt content; `HOV_ROUTER_CODEX_TRACE_FULL=1` also embeds full request bodies. Writes are best-effort and never affect the request | unset (tracing off) | `HOV_ROUTER_CODEX_TRACE_DIR=/var/lib/hov-router/codex-traces` |
| `HOV_ROUTER_CODEX_TRACE_RETENTION_DAYS` | Days of Codex trace files to keep. The first record written each UTC day deletes daily trace files dated more than this many days earlier; other files in the directory are left alone. `0` keeps every file; a value that is not a whole number uses the default | `7` | `HOV_ROUTER_CODEX_TRACE_RETENTION_DAYS=30` |

### Cache pacing

`HOV_ROUTER_CACHE_PACING_MS` turns on cache pacing for `/v1/messages`. While a request for a session and model is in flight, a later request for the same pair waits before it selects an account, so it can read the cache entry the first one is writing. The first request releases its followers at its first response chunk, whatever provider served it, and immediately on cancellation or error. The setting caps each follower's wait, and a leader slot that never finishes is released after twice the cap. Unset or `0` disables pacing, and internal keepalive requests are never paced. The Codex-only hold after response EOF (`HOV_ROUTER_CODEX_CACHE_PACING_SETTLE_MS`) was removed.

### Codex cache parity ownership

`GET /api/cache-parity` is the read-only operator surface. Its rolling seven-day verdict is authoritative; the 24-hour window is advisory. It reports additive durable usage as logical-final scope and keeps schema-20 physical-attempt pacing/cache analysis separate. A nonzero global keepalive TTL makes the durable verdict `insufficient_evidence` until synthetic request origin is persisted.

The response's `driftReport` field diffs the live policy snapshot against the declared defaults in `packages/http-api/src/services/cache-parity-expectations.ts` (which mirrors the KEEP/DEFER/RETIRE table below). It no longer carries the 75% weighted / 12% zero-hit Codex follow-up floor or its `floor` and `floorHeld` fields: nothing read them. A lever that differs from its declared default shows up as a `deviations` entry and reports unacknowledged until it is either retired back to its default or added to that file's acknowledgement map with an owning issue. The snapshot and the declared defaults hold only the live levers: `promptCacheKeyEnabled`, `cacheKeyMode`, `pacingMs`, `globalKeepaliveTtlMinutes` and `xaiCacheKeepaliveTtlMinutes`. The removed levers (session keys, prefix sharding, the continuity percentage, terminal settle, pacing bypass, the GPT-5.6 explicit breakpoint, WebSocket transport and turn-state replay) were reported at fixed values through 6.x and left the response in 7.0.0 ([migration note](hov-router-migration.md#codex-lever-fields-removed)).

| Lever | State | Permanent contract or re-entry condition |
|---|---|---|
| Conversation `prompt_cache_key`, exact-account/session affinity, ordinary 60-second first-chunk pacing | KEEP | Preserve on the Claude Code → HoV Router → ChatGPT subscription path |
| `session-id`/`thread-id` affinity headers carrying the conversation `prompt_cache_key`, plus `x-codex-routing-hint` | KEEP | The subscription backend derives cache affinity from the `session-id` header (official Codex CLI contract); the body key alone stopped holding a warm machine in Sept 2026. Schema-21 traces record `affinity_session_identity` / `affinity_routing_hint` per request |
| Bounded orchestration continuity | KEEP | Always on in conversation mode. Applies only after identity or exact tool-lineage admission rejects siblings and unrelated instructions |
| Source-correct metrics and physical model/account/turn/gap/context reporting | KEEP | Durable additive usage uses `read / (uncached + read + write)`; cache-inclusive traces use `read / total_input` |
| Pacing role, wait, and release receipts | KEEP | Schema-20 traces classify leader, follower/leader release, follower/cap release, or unknown without changing requests |
| Explicit GPT-5.6 stable boundary | REMOVED | The ChatGPT subscription endpoint rejected 26/26 Sol and Terra treatments. The treatment, its per-scope suppression, and its marker-free retry are gone, and `HOV_ROUTER_CODEX_GPT56_EXPLICIT_CACHE_BREAKPOINT_PERCENT` is ignored. Re-opening needs new code, once the endpoint accepts the documented marker on naturally initiated Sol and Terra traffic |
| Backend publication, replica consistency, and cross-thread cache lineage | DEFER | Requires an OpenAI backend change or documented affinity/lineage contract |
| Session keys, prefix sharding, terminal settle, pacing bypass | REMOVED | Session keys, prefix sharding, and terminal settle measured no better than the KEEP baseline; the pacing bypass was a diagnostic arm with no parity claim. The code is gone and the settings are ignored. Re-open only with a new causal backend contract, not another percentage or shard count |
| Turn-state replay as parity | REMOVED | Replay was removed; client and upstream headers are still stripped |
| Active WebSocket locality | REMOVED | Natural traffic measured 75.43% cache reuse, worse than HTTP. The transport and its `HOV_ROUTER_CODEX_WS_*` settings are gone; Codex requests always go over HTTP |
| Retry after a successful zero-cache response; Codex CLI compaction/fork/side work | RETIRE | Successful tool-bearing requests are not replay-safe, and Codex CLI is outside this production path |

### Codex cache-key continuity

In conversation mode on an eligible OpenAI endpoint, a request that continues the session's elected orchestration root keeps the root's cache identity instead of its own derived one, so a turn after context compaction, for example, keeps reading the root's OpenAI cache. Only requests that offer `Agent` or `Task` and are not attributed descendants take part in the election. A request continues the root when its derived identity is one the root already holds (`identity_match`), or when its orchestration instructions are unchanged and its `function_call`/`function_call_output` lineage overlaps the root's (`lineage_match`). Continuity never merges rejected siblings, attributed descendants, unrelated instructions, custom endpoints, or session-mode traffic. The election state is process-local, bounded, and cleared on restart; it is not a durable identity registry and does not authorize cache reuse from a read-only snapshot.

Continuity used to be gated by `HOV_ROUTER_CODEX_CACHE_KEY_CONTINUITY_PERCENT`, which production ran at `100`; that variable is now ignored. Its default was `0`, so an install that never set it ran without continuity and now gets it on upgrade, with nothing logged. To turn continuity off, use one of the existing switches: `HOV_ROUTER_CODEX_CACHE_KEY_MODE=session` (one key per session, no continuity), `HOV_ROUTER_CODEX_PROMPT_CACHE_KEY=0` (no prompt cache key at all), or `HOV_ROUTER_CODEX_SINGLE_ORCHESTRATION_ROOT=0` (no root election, which also turns off orchestration containment). None of the three reproduces the old `0` exactly, since each also changes something else.

The opt-in Codex JSONL trace records categorical continuity evidence plus whether the canonical identity was applied. In conversation mode, `cache_key_continuity_applied` is true whenever the election admits the request as the session's root, and `canonical_conversation_id` is emitted only then. That includes the root's own first turn, whose basis is recorded as `derived`; the outbound key differs from the request's own derived key only when its identity is not the root's. A bounded `continuity_evidence_id` sequences validated turns. The analyzer keeps compaction turns together, counts their key rotations, and reports rows by application (`canonical`, `derived`, or `unknown`), basis, safe model family, observed turn/gap band, cache-read and cache-write measurements, effective-key concentration, joined responses, and unknown measurements. It never adds prompts, instructions, raw call IDs, raw session UUIDs, credentials, or full cache keys to this provenance output. Traces written before continuity was always on can show `lineage_match` turns with `derived` application, from installs that left the old percentage at `0`. Legacy traces without schema-17 application fields remain readable but are conservatively classified as unknown.

Validate Codex continuity with focused fixtures or naturally initiated authorized Codex turns. A single Claude route check does not exercise Codex turn continuity.

A client-sent `x-codex-turn-state` is dropped before the request goes upstream, and an upstream copy is never returned to clients.

The cache-experiment analyzer's top-level `promptKeyConcentration` reports pressure across every physical attempt of every logical sample, excluding abandoned attempts. It applies the 15 requests/minute/key guard over one sliding 60-second window per key and never prints key text.

| Variable | Description | Default | Example |
|---|---|---|---|
| `HOV_ROUTER_CODEX_TURN_STATE_PERCENT`, `HOV_ROUTER_CODEX_TURN_STATE_ACCOUNT_IDS`, `HOV_ROUTER_CODEX_TURN_STATE_MODELS`, `HOV_ROUTER_CODEX_TURN_STATE_COHORT_IDS`, `HOV_ROUTER_CODEX_TURN_STATE_OBSERVE_ONLY`, `HOV_ROUTER_CODEX_TURN_STATE_MAX_ENTRIES`, `HOV_ROUTER_CODEX_TURN_STATE_IDLE_TTL_MS` | Removed: HTTP turn-state replay. Ignored | — | — |
| `HOV_ROUTER_CODEX_WS_*` | Removed with the Codex WebSocket transport, which measured worse cache reuse than HTTP. Codex requests always go over HTTP. These variables are ignored | — | — |
| `CF_STREAM_USAGE_BUFFER_KB` | Stream usage buffer size in KB | `64` | `CF_STREAM_USAGE_BUFFER_KB=128` |
| `CF_STREAM_TIMEOUT_MS` | How long a request's usage state may go without activity before it is dropped as abandoned, in milliseconds. A dropped request never gets its row. Keep it above `GUARD_RESPONSE_IDLE_TIMEOUT_MS` and `HOV_ROUTER_ANTHROPIC_PRECOMMIT_TIMEOUT_MS`, or streams those timers cut lose their rows | `900000` (15 minutes) | `CF_STREAM_TIMEOUT_MS=1800000` |
| `HOV_ROUTER_OUTBOUND_PROXY` | Routes all outbound HTTP(S) traffic through a forward proxy | unset | `HOV_ROUTER_OUTBOUND_PROXY=http://127.0.0.1:3636` |
| `HOV_ROUTER_MODEL_DEFAULTS_PROVIDERS` | Comma-separated list of providers whose model-default map is editable via `POST /api/config/provider-model-defaults` and the dashboard's Advanced Settings card. Gates only the override *surface* — every provider's built-in factory map keeps translating models regardless | `codex` | `HOV_ROUTER_MODEL_DEFAULTS_PROVIDERS=codex,xai,qwen` |
| `HOV_ROUTER_CODEX_IMPLICIT_ROUTE` | Admits physical Codex model IDs on `/v1/responses` through a request-time Codex capability route, preserving the requested wire model. Enabled by default; only the literal value `0` disables it. Explicit operator profiles take precedence; model discovery and session binding behavior are unchanged. See [Implicit Codex routes](./routing-architecture.md#implicit-codex-routes) | `1` (on) | `HOV_ROUTER_CODEX_IMPLICIT_ROUTE=0` |
| `HOV_ROUTER_CODEX_CLIENT_VERSION` | Explicit Codex client version (strict `X.Y.Z`) that the Codex provider advertises in inference `Version`/`User-Agent` headers and in the account catalog query. Takes precedence over the verified record below. An invalid value is ignored and resolution falls through to the record and then to the compiled version. The identity then reports `invalid_explicit`, unless a problem with the record takes its place: a missing, invalid or stale record, or a bad path. The effective version and its source (`explicit`, `verified` or `default`) appear as `codexClientIdentity` in `GET /api/config/provider-model-defaults` | unset (the adapter's compiled version) | `HOV_ROUTER_CODEX_CLIENT_VERSION=0.157.1` |
| `HOV_ROUTER_CODEX_VERIFIED_VERSION_FILE` | Absolute path to a verified Codex CLI version record that a managed updater writes after each verified CLI promotion. The record is a regular file of at most 4 KiB: `{"schemaVersion":1,"packageName":"@openai/codex","version":"X.Y.Z","verifiedAt":"<UTC>Z"}`. It is only read: the proxy never runs the CLI, and a symlink is rejected. It is re-read at most once per second, so a promotion applies without a restart. A record that goes missing or invalid after a valid read keeps the last valid version within the same process. After a restart with the record still missing or invalid, it falls back to the compiled version. One older than 30 days is still used but reported as not fresh. While set, a stale or unreadable record raises `codex_identity_record_stale` (see [Codex catalog alerts](#codex-catalog-alerts)). Ignored when a valid `HOV_ROUTER_CODEX_CLIENT_VERSION` is set; see [systemd](systemd.md#codex-client-identity-drop-in) for the production drop-in | unset | `HOV_ROUTER_CODEX_VERIFIED_VERSION_FILE=/home/<user>/.local/state/codex-update/verified-version.json` |
| `HOV_ROUTER_XAI_CACHE_NATIVE` | Opt-in: derive a privacy-safe conversation id from the client's Claude session id and attach it as `x-grok-conv-id` on requests to `api.x.ai`, with sticky account affinity so a conversation stays on the account owning its upstream cache partition. Byte-for-byte no-op when unset | unset (off) | `HOV_ROUTER_XAI_CACHE_NATIVE=1` |
| `CODEX_FIVE_HOUR_WINDOW_ENABLED` | Whether Codex accounts on this install still report a 5-hour usage window alongside the weekly one. Defaults to `false`: OpenAI removed the 5-hour limit for Plus, Business and Pro on 2026-07-12 ([announcement](https://x.com/thsottiaux/status/2076365965915467978), never added to the Codex changelog; user-visible report in [openai/codex#32791](https://github.com/openai/codex/issues/32791)), so the `x-codex-*` response headers carry the weekly window alone. With the flag off, Codex session expiry follows whichever usage window the account actually reports; set it to `true` to restore the earlier behaviour, which tracks the 5-hour window specifically and treats a weekly rollover as no rollover at all. The removal was announced as temporary, which is why this is a switch rather than a new built-in assumption. Scope: the flag selects the window the rollover detector watches in the proxy; it does not reach the load-balancer's session expiry, which reads the single `rate_limit_reset` column and cannot tell which window wrote it — so with the flag on and no 5-hour window reported, a session still ends at the weekly boundary. Same as the `codex_five_hour_window_enabled` config file field; env var takes precedence | `false` | `CODEX_FIVE_HOUR_WINDOW_ENABLED=true` |

## External Codex Usage

Codex subscription usage that never passes through the proxy (Codex CLI, Codex Desktop,
and Codex cloud tasks) can be counted in each Codex account's seven-day Window Value.
Both settings are unset by default, which leaves scanning off.

- `external_codex_homes` lists Codex home directories. Each home's `sessions/` and
  `archived_sessions/` trees (or the home itself when neither exists) are scanned for
  `.jsonl` and `.jsonl.zst` rollouts. A file whose name starts with `auth`,
  `credential(s)` or `secret(s)` followed by `.`, `-`, `_` or nothing (for example
  `auth.jsonl`) is never read. Parsing and replay suppression mirror ccusage v20.0.19.
- `external_codex_cloud_roots` maps a Codex account name to a cloud usage collector
  directory. Rows from that directory belong to that account. An entry whose account
  name is missing or matches more than one Codex account is skipped, and so is a
  malformed entry; each is reported in the scan summary's `skippedCloudRoots`.

Usage the proxy already counted is skipped. Codex records the model provider in each
rollout's `session_meta`. A rollout whose provider is anything but `openai` (older
rollouts name none) went to a custom endpoint, so none of its usage is counted. Nor is
usage under a route-profile model (`claude-bccf-route-…`), whatever the provider.
Rows already stored from such a rollout are removed the next time its file changes.
Codex pointed at the proxy with `openai_base_url` or `OPENAI_BASE_URL` can still record
the provider as `openai`, and its usage under a plain model name then reads as direct
usage. Give the proxy its own `[model_providers.<name>]` block instead (see
[Codex CLI as a Client](reference.md#codex-cli-as-a-client)), or leave that home out of
`external_codex_homes`.

When either setting is present, the server scans 30 seconds after startup and every
5 minutes afterwards. `hov-router --scan-external-codex [--json]` runs one scan
and prints the summary plus a per-model, per-account report. A database lease keeps
the server and the CLI from scanning at the same time. Unchanged files are skipped
on later scans.

Rollout rows are attributed by the primary rate-limit reset recorded with each event:

1. **exact**: exactly one Codex account has a seven-day window resetting at that second.
   Two or more exact matches leave the row unattributed.
2. **near**: when no account resets at exactly that second, exactly one account resets
   within two seconds of it.
3. **vote**: an event without a usable reset takes the strict-majority account of
   its session's exact and near rows. A tie leaves a new row unattributed and keeps
   an earlier vote unchanged.

A cloud root's account mapping is explicit, so it outranks all three: when a cloud
event matches a row already attributed by exact, near or vote, the row moves to the
mapped account and both accounts' closed windows are rebuilt. If two cloud roots
mapped to different accounts claim the same event, the row is left unattributed
for good (basis `conflict`), no later claim or vote re-attributes it, and the scan
summary counts it in `rowsCloudConflict`.

Rows that match no account, or more than one, are stored and reported but excluded
from Window Value. So is usage from before the first tracked window. Usage paid with
credits is not separated from subscription usage.

When attributed rows land in an already-closed window, that window is re-aggregated.
A window keeps its stored value instead when its proxy half can no longer be
recomputed: it starts before the oldest retained proxy request (see
`request_retention_days`), or fewer of that account's proxy requests are retained
for its range than the close counted. The scan summary counts these as
`windowsSkippedRetention`. A window's `requestCount` counts proxy requests only.

## Service-Lifetime Cohort Seal

The Service-Lifetime Cohort Seal is opt-in, passive evidence provenance for eligible official-xAI cache-flight recorder observations. It records which service/profile occurrence and concurrent observation partition produced a retained turn. It does not enable, disable, or tune routing, native cache, keepalive, or provider behavior.

### Activation and eligibility

There is no independent seal flag. A seal receipt follows the existing recorder and native-cache eligibility gates; both environment variables must equal the exact string `1`:

| Setting | Default | Operator contract |
|---|---:|---|
| `HOV_ROUTER_CACHE_FLIGHT_RECORDER` | unset (disabled) | `1` enables privacy-safe recorder IDs and turn capture. Other values, including `true`, are disabled |
| `HOV_ROUTER_XAI_CACHE_NATIVE` | unset (disabled) | `1` enables the native xAI cache path. Other values, including `true`, are disabled |
| `CACHE_FLIGHT_RECORDER_RETENTION_HOURS` / `cache_flight_recorder_retention_hours` | `72` | Retains recorder evidence for 1–336 hours; the environment value takes precedence and values are clamped to that range |
| `CACHE_KEEPALIVE_TTL_MINUTES` / `cache_keepalive_ttl_minutes` | `0` | Captured global keepalive input, clamped to 0–60 minutes; `0` is disabled |
| `HOV_ROUTER_XAI_CACHE_KEEPALIVE_TTL_MINUTES` / `xai_cache_keepalive_ttl_minutes` | `0` | Captured official-xAI override, clamped to 0–60 minutes; a positive value overrides the global TTL for xAI, otherwise xAI inherits a positive global TTL |

A receipt is issued only for a delivered recorder observation when both opt-ins are active, the attempt is for `/v1/messages`, the recorder derived an opaque conversation ID, and the final serving account/provider is xAI on the official xAI endpoint. `HOV_ROUTER_CACHE_FLIGHT_RECORDER=1` can record an otherwise eligible turn while native cache is disabled; that turn remains unsealed. When either opt-in is inactive or the request is ineligible, no seal is issued and the existing provider, routing, cache, and keepalive behavior is unchanged.

### Service epochs and observation partitions

A **service epoch** identifies one occurrence of the captured service profile. Its visible dimensions cover seal-contract semantics, deployment revision, opaque service instance, process start, native-cache state, recorder state, the captured xAI keepalive profile, and a distinct occurrence ID. Any captured profile change or process restart creates a new occurrence. Returning from profile A to B and later to A creates a third occurrence; the original A occurrence is never reopened.

An **observation partition** identifies a concurrent privacy-safe serving-account scope plus route/model epoch inside that service occurrence. Interleaved accounts, routes, or models create or reuse their own partitions without rotating, closing, or merging the service epoch. A report cohort ID combines the privacy-safe service-epoch ID and observation-partition ID as `<serviceEpochId>:<observationPartitionId>`.

This distinction matters operationally: a deployment, restart, recorder/native-cache state change, or changed keepalive profile is a service-lifetime boundary; ordinary interleaving among serving accounts and route/model choices is not.

### Report and health commands

The recorder commands are standalone CLI operations; only the optional `--json` flag may accompany them:

```text
--cache-flight-recorder-report <id> [--json]
--cache-flight-recorder-health [--json]
```

`--cache-flight-recorder-report` reads one retained recorder conversation by opaque ID. Its existing report fields remain unchanged, and the cohort projection is additive under `cohortAnalysis` in JSON and under `Cohort analysis` in human output. Both forms are produced from the same report object and expose the same boundaries, eligibility decisions, unknowns, and rejection reasons; they are not byte-for-byte renderings of one another.

The cohort analysis shows:

- privacy-safe cohort, service-epoch, occurrence, and observation-partition IDs;
- first/last retained observation boundaries, observation counts, and hit/miss/unknown descriptive counts;
- visible `seal_contract_version`, `deployment_revision`, `service_instance`, `process_started_at`, `native_cache_state`, `recorder_state`, `keepalive_policy`, `service_epoch_occurrence`, `serving_account_scope`, `route_model_epoch`, and `seal_receipt` dimensions as known values or `unknown`;
- deterministic, chronologically ordered contributors, represented as recorder conversation ID plus turn sequence;
- blockers whose kind is one of three, kept deliberately distinct because they answer different questions: `changed` when multiple known cohort-selection values genuinely differ; `unknown` when required seal or turn evidence is missing and so cannot support a conclusion; and `not_comparable` when the values are present and known but cannot be compared at all. The last applies to `serving_account_scope` and `route_model_epoch` across a restart: those identifiers are derived per process, so the same account and route produce different identifiers in the next process. Reporting that as `changed` would claim the account changed when only the process restarted, and reporting it as `unknown` would claim the evidence is missing when it is not. A blocker also carries the scope it applies to, so a dimension can legitimately be reported as `changed` within one service instance and `not_comparable` across instances in the same report without contradiction; and
- safe within-cohort subsets containing only complete, dimension-complete, gap-free turns with a known cache outcome under a complete seal with no `changed` blocker. An ineligible cohort can still expose a smaller safe subset when only some of its turns are unsound.

`crossCohortMetric` and `cachePolicyRecommendation` are explicitly `null` in every report. Cohort output is descriptive evidence: never pool incompatible cohorts or infer a cache-policy change across them.

`--cache-flight-recorder-health` is recorder-wide rather than conversation-specific. Its `enabled` field reflects `HOV_ROUTER_CACHE_FLIGHT_RECORDER`, not the combined seal gate. Count units and persistence ratings are:

| Health field | Unit or rule |
|---|---|
| `Retained` / `retainedCount` | Retained conversation count |
| `Incomplete` / `incompleteCount` | Conversations marked incomplete |
| `Dropped` / `droppedCount` | Accumulated lost-evidence events; any value above zero is `unhealthy` |
| `Sealed turns` / `sealedTurnCount` | Turns with a complete projected seal |
| `Unsealed turns` / `unsealedTurnCount` | Turns with no seal reference, including historical turns |
| `Incomplete-seal turns` / `incompleteSealTurnCount` | Turns whose present seal reference is incomplete or malformed |
| `Persistence` / `persistenceHealth` | `unhealthy` for any drop; otherwise `degraded` for an incomplete conversation or incomplete-seal turn; otherwise `healthy` |

Historical unsealed turns alone do not degrade persistence health.

### Evidence completeness and retention

Required facts are captured from the delivered response attempt at write time only. Missing deployment, serving-account-scope, route, or model facts remain `unknown` and make the relevant seal incomplete. An absent or ineligible final serving account produces no receipt instead. A historical null seal reference remains explicitly unsealed. Nothing is reconstructed, inferred, or backfilled from later state.

Seal completeness and turn completeness are independent. A complete seal never upgrades partial, incomplete, gapped, lost, or contradictory turn evidence. Unsound turns remain visible descriptively and are excluded from safe subsets; their evidence is not silently repaired.

There is no durable cohort summary or aggregate. Normalized epoch/partition provenance and turn references are durable, while each report recomputes `cohortAnalysis` from the retained turns in the one requested recorder conversation. Deleting or expiring the final retained contributor removes its cohort summary on the next query. Retention pruning also removes orphan observation partitions and then orphan service epochs after their retained turn references disappear.

### Privacy and behavior boundaries

The seal and additive `cohortAnalysis` store and expose evidence provenance only. No prompt text, request body, credential, raw cache key, raw host, raw serving account ID, raw model, raw route candidate, or secret configuration value enters seal storage or seal output. Serving-account and route/model dimensions are restart-scoped privacy-safe identifiers, and the captured keepalive policy values are non-secret evidence dimensions.

These guarantees apply to the seal additions. Existing legacy recorder report fields are neither removed nor narrowed. The seal observes final routing/native-cache/recorder/keepalive conditions; it does not select an account, alter cache control, schedule keepalives, rewrite a request, or change provider behavior. A seal-capture failure leaves the delivered request behavior intact and records no receipt.

### Runtime verification safety

> [!CAUTION]
> Current builds treat `x-hov-router-account-id` as an exact-account, fail-closed route: a conflicting directive, missing or unavailable target, lookup failure, provider exclusion, or exhausted account/model capacity fails before transport instead of entering ordinary account selection. Verify the runtime build before relying on that contract. For evidence-boundary testing, the header is still only an attribution assertion—not the sole isolation boundary—and does not replace disposable catalog isolation.

Live runtime verification may proceed only after proving, before startup and before transport, that the **complete disposable account catalog contains exactly one available approved official-xAI non-Anthropic fixture**. Use a disposable database and runtime, never a normal user or production catalog. If any Anthropic account is present, the intended target is unavailable, or no safe official-xAI non-Anthropic fixture exists, skip the smoke test before sending a proxy request.

Only after that preflight may the request carry `x-hov-router-account-id` for attribution. Afterward, verify the persisted serving account and provider match the approved fixture, then compare the human and JSON conversation report boundaries and contributors. A force-route header alone is never evidence that the safe account served the request.

## Claude Code Model Route Profiles

Route profiles (lanes) add operator-defined routes to Claude Code's native `/model` picker. A profile can retain the legacy exact-account behavior or use an additive capability pool that resolves an eligible account at request time. The router keeps them in its database and you edit them live through the API, with no restart or deploy (see [Edit lanes live](#edit-lanes-live)). `HOV_ROUTER_MODEL_ROUTE_PROFILES_JSON` and `HOV_ROUTER_MODEL_ROUTE_PROFILES_FILE` seed them: the first start of a build with database lanes stores what either one holds, and later starts ignore both. With nothing stored and neither variable set, no profiles are configured and `/v1/models` passes through as before. Every set must be valid and conform to the schema below; malformed JSON, unknown fields, duplicate IDs, or invalid values are refused instead of silently disabling an intended route.

The value is a JSON array with at most 32 objects. This example deliberately uses placeholder account and model values:

```bash
HOV_ROUTER_MODEL_ROUTE_PROFILES_JSON='[
  {
    "id": "premium-reasoning",
    "displayName": "Premium reasoning route",
    "description": "Pins one Claude Code session tree to a dedicated account",
    "accountId": "00000000-0000-0000-0000-000000000000",
    "logicalModel": "claude-example-model",
    "defaultEffort": "xhigh",
    "expectedProvider": "example-provider",
    "expectedPhysicalModel": "example-physical-model"
  }
]'
```

To let one picker entry use every current and future account that serves the same
provider/model capability, omit `accountId` and set `selection` to `capability`:

```bash
HOV_ROUTER_MODEL_ROUTE_PROFILES_JSON='[
  {
    "id": "pro-primary-sol",
    "displayName": "GPT 5.6 Sol pool",
    "description": "Uses any healthy Codex account mapped to GPT 5.6 Sol",
    "selection": "capability",
    "logicalModel": "claude-opus-5",
    "defaultEffort": "xhigh",
    "expectedProvider": "codex",
    "expectedPhysicalModel": "gpt-5.6-sol",
    "clientContextWindowHint": "1m"
  }
]'
```

Capability profiles are evaluated against the live account catalog on every request. An account joins the root-capable pool when its provider matches `expectedProvider` and the first physical model produced by its mapping for the root `logicalModel` matches `expectedPhysicalModel`. The normal strategy, availability checks, and model or account capacity checks then order and filter that matching set.

An explicit root selection remains exact to that capability and fails closed if the root-capable pool cannot serve it. Descendant agents are availability-oriented before dispatch: they try their requested logical model inside the root-capable pool, then the profile root model inside that pool, then the requested stock Claude model through ordinary same-model routing. A mapped provider cannot enter the global rung merely because it is available. Under `session-affinity` and sticky `session-drain-soonest`, the first successful descendant route becomes that child/model lane's process-local home and remains sticky until it is unavailable; priority edits and preferred-route recovery do not move a healthy child. The default `session` strategy and `least-used` install no child home, and neither does `session-drain-soonest-strict` except while Anthropic degraded mode `enforce` retains a native Anthropic OAuth owner for that lane: each child turn is ordered by that strategy within the same rung plan.

A same-session provider-owned WebSearch helper without a child marker inherits the active capability profile and uses its exact proven server-tool route first. If that soft capability pool is unavailable before hosted dispatch, the helper may use the global proven capability lane. Exact-account, public force-routed, and bounded routes never escape their hard boundary. Once a hosted tool is dispatched, HoV Router does not replay it through another lane within that inbound request.

Adding a new account later therefore requires no profile edit, provided its provider and root mapping satisfy the same capability predicate. Route fallback, served model, and re-pin provenance is exposed through response metadata and authenticated request history; account and candidate identifiers remain operator-only.

To migrate an existing single-account Sol picker without changing the public
model ID that Claude Code has saved, keep its `id` and replace `accountId` with
`selection: "capability"`, `expectedProvider: "codex"`, and
`expectedPhysicalModel: "gpt-5.6-sol"`. The next process start will resolve the
same picker against every currently eligible matching account; no session or
account UUID is copied into the public discovery response.

### Edit lanes live

The lanes live in the router's database as one JSON array with a revision number (#971). Edit them on the dashboard's **Route Lanes** page, or read and replace them through the API; every `/api/*` route needs an admin API key once any key exists.

- **On the dashboard.** The Route Lanes page lists each lane with its picker model id, account and the model its family name stands for today. **Add lane** and **Edit** use a form with an account picker and keep every field the form does not show. **Edit as JSON** shows the whole set as written, for those fields and for capability lanes. **Delete** asks first. Each save sends the whole set at the revision the dialog opened with, so if someone saved in between, the dialog says nothing was saved and you reopen it to edit the lanes as they are now.

- **Read.** `GET /api/route-profiles` returns, under `data` (the body is `{"success": true, "data": {...}}`), `revision`, `profiles` (the array exactly as written, family names such as `"logicalModel": "mythos"` kept), `lanes` (each lane resolved: its picker model ids, account name, and the model a family name stands for today), `status` (what `/health` reports) and `warnings` (a lane whose `accountId` matches no account).
- **Replace.** `PUT /api/route-profiles` with `{"revision": <the revision you read>, "profiles": [...]}` replaces the whole set. Use revision `0` when nothing is stored yet. The set must pass the same checks as at startup and be at most 256 KiB, or the router answers `400` with the reason and changes nothing. If someone saved in between, the answer is `409` with the current revision in `details.revision`: read again and reapply your edit. Send `"profiles": []` to remove every lane.
- **It takes effect at once.** The next request uses the new lanes, with no restart. `/v1/models` lists them on the next call and `/health` within 2 seconds. A session already bound to a lane follows that lane's new definition on its next request, its subagents included; a session whose lane you deleted gets the usual `model_route_unavailable` answer until it picks another model. A request already in flight finishes on the account it started on; if it binds its session when it completes, it binds the lane as it is now, or nothing if the lane is gone.
- **Several backends.** During a backend-only deploy the old and new backend share the database. Each one checks the stored revision every 5 seconds, on every `GET`, and when a `PUT` finds the revision moved, so an edit made through either reaches both.
- **Where they came from.** `/health` reports `routeProfiles` with `source: "database"`, the stored `revision` and the `sha256` of the stored text. When `HOV_ROUTER_MODEL_ROUTE_PROFILES_FILE` or `HOV_ROUTER_MODEL_ROUTE_PROFILES_JSON` is still set, `ignored` names it (`file` or `env`) and the backend log says so at start. That is informational: the variable can stay as a rollback source (see below).
- **A stored set this build cannot read.** If a newer build stored a field this build does not know, this build refuses to start rather than serve no lanes, so a deploy's health gate rejects it. A running backend that sees such a revision keeps serving the lanes it has and logs the reason.

On the first start of a build with database lanes, a profiles file or JSON variable is copied into the database byte for byte as revision 1, so the `sha256` in `/health` stays the file's. That happens only when the file loaded cleanly; a file served from its last good copy is not stored, and the next start tries again. If two backends start at once, the first to store wins and the other serves what it stored.

### Profiles in a file

`HOV_ROUTER_MODEL_ROUTE_PROFILES_FILE` names a file holding the same JSON array, as an alternative to `HOV_ROUTER_MODEL_ROUTE_PROFILES_JSON`. Set only one of the two; both at once prevents startup. Since #971 either one only seeds the database on the first start (see [Edit lanes live](#edit-lanes-live)); the rest of this section is how the file behaves until then, and on a build from before #971.

The backend reads the file each time it starts. Under the production guard that includes a backend-only deploy, so an edit takes effect without a full restart. A value in the service environment, by contrast, reaches the backend only when the whole unit restarts. To load an edit, run `scripts/deploy-hov-router.sh`; with `main` unchanged it rebuilds the same commit and hands off to a new backend. The runner's memory recycle and a deploy rollback also start a backend, so either can load an edit before you deploy.

- **Path and permissions.** The path must be absolute and must not be a symlink or anything but a regular file. It must be owned by root or by the user the router runs as, and group and others must not be able to write it, since it decides which account traffic goes to. On a systemd host a good choice is `/etc/hov-router/model-route-profiles.json`, owned by root with a group the router's user belongs to, mode `0640`, so only root can edit it and the backend can read it. An empty file is an error; write `[]` for no profiles.
- **Replace it whole.** A backend can start at any moment (a memory recycle), so write the new version beside it and move it into place rather than editing in place: `sudo install -o root -g <router-group> -m 0640 new.json /etc/hov-router/model-route-profiles.json`, where `<router-group>` is that group.
- **A broken edit falls back.** Each load that succeeds keeps a copy at `<config dir>/model-route-profiles.last-good.json`, private to the router's user. If the file is missing, unreadable, wrongly owned or permitted, or invalid, the backend serves that last good copy and logs the reason. If there is no copy for that path, startup fails as with the environment variable. This keeps a typo from taking routing down at the next unattended memory recycle.
- **Check what is loaded.** The deploy prints a `route profiles:` line after `health: VERIFIED` and warns when the file was not loaded or no fallback copy could be saved; the deploy itself still succeeds. `/health` reports `routeProfiles` with `source` (`database`, `file`, `env` or `none`), `status`, `count`, the `sha256` of the profiles in force, for a file `fallbackReady`, and for the database `revision` and `ignored`. Compare that `sha256` with `sha256sum` of the file. `status: "last_good"` means the file was not used; the reason is in the backend log (`journalctl -u hov-router.service`), not in `/health`, which anyone who can reach the port can read.
- **Rolling back past database lanes.** A build from before #971 never reads the database table; it reads the file or JSON variable again. Before pinning or rolling back to such a build, write the current lanes into the file (the `data.profiles` array from `GET /api/route-profiles`, installed as above) and keep `HOV_ROUTER_MODEL_ROUTE_PROFILES_FILE` set, then roll back. When you come forward again, the stored lanes win over the file: apply any edit you made to the file meanwhile through the API. A deploy's own automatic rollback after the first deploy of database lanes is safe, because the file still holds what was imported.
- **Rolling back past this feature.** A build from before #960 ignores `HOV_ROUTER_MODEL_ROUTE_PROFILES_FILE` and starts with no profiles. Before pinning or rolling back to such a build, put the profiles back in `HOV_ROUTER_MODEL_ROUTE_PROFILES_JSON` (the unit's environment file) and restart the whole unit, then roll back. A deploy's own automatic rollback returns to the build it replaced, which reads the file once the switch is made.

### Catalog-role Codex profiles

An `expectedPhysicalModel` is a fixed string, so a pool or pinned route that
names one has to be edited and restarted for every new model generation. Set
`physicalModelPolicy: "catalog-role"` instead to follow whatever model sits at
the profile's role in each Codex account's own model catalog:

```bash
HOV_ROUTER_MODEL_ROUTE_PROFILES_JSON='[
  {
    "id": "codex-opus",
    "displayName": "Codex · opus",
    "selection": "capability",
    "logicalModel": "claude-opus-5",
    "expectedProvider": "codex",
    "physicalModelPolicy": "catalog-role"
  },
  {
    "id": "codex-sonnet",
    "displayName": "Codex · sonnet",
    "selection": "capability",
    "logicalModel": "claude-sonnet-5",
    "expectedProvider": "codex",
    "physicalModelPolicy": "catalog-role"
  },
  {
    "id": "codex-haiku",
    "displayName": "Codex · haiku",
    "accountId": "00000000-0000-0000-0000-000000000000",
    "logicalModel": "claude-haiku-4-5",
    "expectedProvider": "codex",
    "physicalModelPolicy": "catalog-role"
  }
]'
```

- **The role comes from `logicalModel`.** Its Claude family picks a position in
  the account's catalog, which the provider already orders frontier first:
  `fable` and `opus` take the first model, `sonnet` the second, and `haiku` the
  third. A shorter catalog falls back to its last model. There is no separate
  role field that could disagree with `logicalModel`, and a `logicalModel`
  outside those four families is rejected at startup.
- **Only the account's own catalog counts.** An account qualifies only when it
  has read its own model listing, even an older last-good copy. A listing
  borrowed from another Codex account is advisory and never names a target,
  because plans can differ. Listings are kept in memory, so after a restart an
  account has none until one is read. An account with no listing of its own is
  primed once at request time, bounded by the account-selection deadline. If
  that read fails, the route fails closed with `catalog_role_unavailable`.
  Custom-endpoint Codex accounts are never primed or refreshed in the
  background, so they qualify only after ordinary traffic has read their own
  listing.
- **Every model the route could send must be the role target.** The check
  covers the account's `model_mappings` (including fallback arrays), `OPENAI_COMPATIBLE_MODEL_MAPPINGS`, and the global
  provider default override. A pin that differs keeps that account out. A pin
  that happens to equal the target is admitted, and a pin for another family
  does not matter.
- **Both selection modes work.** A capability profile admits exactly the Codex
  accounts that pass this check. Paused, excluded and rate-limited accounts
  stay out as before, and non-Codex accounts are never admitted. An
  exact-account profile applies the same check to its one account.
- **An attempt keeps the target it was admitted with.** If a catalog refresh
  lands while a request is in flight, that attempt still sends the model that
  admitted the account. The next request, or a later selection within the same
  request, follows the new order. No profile edit or restart is involved.
- **The policy needs the Codex provider and no fixed capacity claim.**
  `catalog-role` requires `expectedProvider: "codex"` and rejects
  `expectedPhysicalModel`, `contextWindow`, and `maxOutputTokens`. The model
  changes with the catalog, so capacity comes from the catalog, not from a
  number in the profile.

Two failure reasons are specific to this policy. Both follow the existing
`force_route_unavailable` 503 shape, and request history records them as
`force_route_<reason>`:

| Reason | Meaning |
|---|---|
| `catalog_role_unavailable` | The account (or, for a pool, every candidate) has no role target from its own catalog |
| `catalog_role_mismatch` | The account has a role target, but a mapping, fallback, environment mapping, or provider override would send a different model |

### Line Codex profiles

A catalog-role pool follows a position in the catalog, and OpenAI's ordering
can put a different model line in that position. A reorder that listed Sol
first moved Astra into the sonnet slot, so a sonnet catalog-role pool built to
serve Sol started serving Astra with no config change. Set
`physicalModelPolicy: "line"` and a `line` to follow a named model line
instead:

```bash
HOV_ROUTER_MODEL_ROUTE_PROFILES_JSON='[
  {
    "id": "codex-sol",
    "displayName": "Sol pool",
    "selection": "capability",
    "logicalModel": "claude-sonnet-5",
    "expectedProvider": "codex",
    "physicalModelPolicy": "line",
    "line": "gpt-sol"
  },
  {
    "id": "codex-astra",
    "displayName": "Astra pool",
    "selection": "capability",
    "logicalModel": "claude-opus-5",
    "expectedProvider": "codex",
    "physicalModelPolicy": "line",
    "line": "gpt-astra"
  }
]'
```

- **`line` names the model, not a position.** It is `gpt-sol` or `gpt-astra`.
  Each account sends the newest supported model of that line that its own
  catalog lists, wherever OpenAI ranks it. The own-catalog rules above apply
  unchanged: borrowed listings never count, a cold account is primed once at
  request time, and an attempt keeps the model it was admitted with.
- **Mappings are not consulted.** The profile names the model, so an account
  whose `model_mappings` pin the family elsewhere is still admitted and sent
  the line's model on this route. Its other routes keep using the pin.
- **Pools only.** `line` requires `selection: "capability"`, because the pool is
  what keeps same-family Claude Code subagents on the line's model. It also
  requires `expectedProvider: "codex"`, a `logicalModel` in the fable, opus,
  sonnet or haiku family, and no `expectedPhysicalModel`, `contextWindow` or
  `maxOutputTokens`. The family in `logicalModel` only decides which subagent
  requests stay on the route; it does not choose the model.
- **New numeric versions follow automatically.** The shared family resolver
  recognizes canonical `gpt-<numeric-version>-astra` and
  `gpt-<numeric-version>-sol` IDs in each account's own visible catalog. It
  compares numeric components (`6.10` is newer than `6.2`), not catalog rank,
  and needs no per-release source edit or deployment. Hidden entries, preview
  or date suffixes, aliases, malformed versions and other families are not
  guessed into the line. A new naming convention needs a resolver update;
  a new numeric generation does not. Provider replacement hints cannot switch
  the family. Capability checks and intentional exact-model requests are
  unchanged.
- **Availability is account-local.** An account that lists only an older
  version can still serve it. Discovery labels the versions actually available
  across the pool, and request records retain the selected physical model.
  Existing catalog refresh and last-good behavior apply; a failed refresh does
  not make old evidence fresh or prove that every account has a new release.

Line profiles reuse the catalog-role failure reasons.
`catalog_role_unavailable` means no candidate has read its own catalog yet,
and a retry may succeed. `catalog_role_mismatch` means every own catalog that
has loaded lists no supported model of the line. Once every candidate's own
catalog has loaded, that 503 carries `x-should-retry: false`, and discovery
hides the row until a catalog lists the line again.

Picker IDs are chosen by the operator and stay `claude-bccf-route-<id>`, so
role-named IDs such as `codex-opus` keep working across model generations.
Discovery lists catalog-role profiles like other profiles, labelled with the
model at the role in each account's own catalog. Existing
profiles without `physicalModelPolicy` behave as `"exact"`: their parsing,
routing, error reasons, and saved picker IDs are unchanged.

| Field | Required | Contract |
|---|---:|---|
| `id` | yes | Unique lowercase kebab-case slug, up to 48 characters. HoV Router generates the reserved public model ID `claude-bccf-route-<id>`; clients cannot configure a different public ID |
| `aliases` | no | Former `id` values that still resolve to this profile, so a session or setting that saved `claude-bccf-route-<old-id>` keeps working after a rename. A list of 1–8 slugs, each following the `id` rules exactly (no surrounding spaces) and unused by any profile's `id` or alias. The `[1m]` form is accepted only when the profile sets `clientContextWindowHint`. Discovery lists only the `id`, and requests record the `id`. Remove an alias once nothing sends it |
| `displayName` | yes | Fallback picker label, 1–120 characters. Discovery labels each row with the model it serves (see [Claude Code `/model` setup](#claude-code-model-setup)); this label shows only while that model is unknown, for example before Codex catalogs load after a restart |
| `description` | no | Operator-facing description, up to 500 characters. It is never returned by discovery; the picker description is generated from the profile kind and, for an exact lane, its account's name instead |
| `selection` | no | Set to `capability` for a live matching-account pool. When omitted, the profile retains legacy exact-account selection |
| `accountId` | conditional | Required for legacy profiles; omit it for `selection: "capability"`. It is never returned by the discovery endpoint |
| `logicalModel` | yes | Claude request model written on an explicit root selection before the account's normal model mapping is applied. On a profile that does not follow a catalog, a bare family name (`opus`, `fable`, `sonnet` or `haiku`) resolves once, when the profiles load, to the router's latest model in that family (the same per-release table combo family aliases use), so the profile follows each new release with no config edit; a concrete id such as `claude-opus-5-5` stays pinned. `mythos` resolves the same way, but only on a profile pinned to one `accountId`. Anthropic serves Mythos only to accounts with a Cyber Verification grant, so the router keeps it out of combo families, model validation and the model catalog, and a capability pool that names it fails to load. On a first-party Anthropic account the picker row is labelled with the Mythos it serves. A `catalog-role` or `line` profile keeps the value as written |
| `defaultEffort` | no | Default used only when the request omits effort. Accepted values: `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`; an explicit client effort always wins |
| `expectedProvider` | capability: yes; legacy: no | Lowercase provider guard. Capability profiles use it to build the candidate pool; legacy profiles fail closed if the pinned account differs |
| `physicalModelPolicy` | no | `exact` (the default when omitted), `catalog-role` or `line`. Both non-exact policies require `expectedProvider: "codex"`, a `logicalModel` in the fable, opus, sonnet or haiku family, and no `expectedPhysicalModel`, `contextWindow` or `maxOutputTokens`; `line` also requires `selection: "capability"` and a `line`. See [Catalog-role Codex profiles](#catalog-role-codex-profiles) and [Line Codex profiles](#line-codex-profiles) |
| `line` | with `physicalModelPolicy: "line"` only | `gpt-sol` or `gpt-astra`: the model line the pool follows in each account's own catalog |
| `expectedPhysicalModel` | capability: yes, unless `physicalModelPolicy` is `catalog-role` or `line` (then forbidden); legacy: no | Guard for the first physical model produced by the account's mapping for `logicalModel`. Capability profiles use it as the pool predicate; legacy profiles fail closed if the pinned account differs. The guard reads the account's own configured `model_mappings`, not a provider default filled in later (for example xAI's catalog-derived default). Changing or clearing a pinned account's mapping without updating this field therefore fails every request on the profile. Omit it on a legacy profile that should follow the provider's newest model; see `docs/solutions/integration-issues/route-profile-expected-physical-model-checked-before-provider-defaults.md` |
| `exclusiveAccount` | no | Exact-account profiles only; defaults to `false`. When `true`, reserves the named account for exact configured route profiles that name it |
| `contextWindow` | no | Exact-account profiles only; required with `maxOutputTokens`. Positive integer total context bound |
| `maxOutputTokens` | no | Exact-account profiles only; required with `contextWindow`. Positive integer less than `contextWindow`; caps request output |
| `clientContextWindowHint` | no | Only `"1m"` is accepted. It is a Claude Code context-classification hint and is invalid with bounded `contextWindow` or `maxOutputTokens` |
| `webSearchHelper` | no | Exact-account, unbounded profiles only: invalid with `selection`, `contextWindow` or `maxOutputTokens`. An object with exactly one field: `accountIds`, a non-empty list of unique account IDs allowed to serve this profile's standalone WebSearch helpers, or `"accounts": "anthropic-subscription"`, which allows every first-party Anthropic subscription account that passes the same checks. Never returned by discovery. See [Subscription WebSearch helper opt-in](#subscription-websearch-helper-opt-in) |
| `sideRequests` | no | Exact-account profiles with `exclusiveAccount: true` only. Either `{ "model": "<stock-model>" }` (shorthand for both tiers) or `{ "helperModel": "<stock-model>", "agentModel": "<stock-model>" }`: stock model ids that ordinary routing (and any assigned family Combos) serves, never picker ids or route-only models such as Mythos. Bare family names (`haiku`, `sonnet`, `opus`, `fable`) resolve as `logicalModel` does. For an account that answers only some Claude Code requests itself, such as the [Antigravity adapter](antigravity-adapter.md), it sends the rest to ordinary routing using pure wire-protocol structure: stateless tool-less requests (`tools` absent or empty, excluding titles) use `helperModel`; subagents (by Claude Code's subagent markers) and tool-bearing requests with `output_config.format` use `agentModel` (keeping any stock model a subagent explicitly named). A main-thread turn, a session title, a token count, and any request without Claude Code's user agent stay on the profile. A side request neither refreshes nor changes the session's binding, and the profile's `defaultEffort` does not apply to it. The user-agent check is not a trust boundary: a client with a router key may already name a stock model. Remove the field before rolling back to a build that predates it: such a build refuses to start while it is stored, and a running one keeps its previous profiles |

At startup, HoV Router logs only the configured profile count, never the JSON, account IDs, logical models, or physical models. Legacy profiles name exact account IDs, so keep those values in a protected environment file or service-manager credential rather than committing a real deployment value. Capability profiles contain no account IDs, but their provider/model constraints are still operational configuration and should be protected accordingly.

### Bounded exact-account profiles

`exclusiveAccount`, `contextWindow`, and `maxOutputTokens` are optional additions to an exact-account profile. `exclusiveAccount` defaults to `false`; it is invalid on capability profiles. When it is `true`, normal routing, combo routing, capability profiles, and public `x-hov-router-account-id` force routes cannot reach that account. Only an exact configured route profile that names the account can select it. Manual pause, rate-limit, and capacity checks remain authoritative, so selecting the profile does not bypass an unavailable account.

`contextWindow` and `maxOutputTokens` must either both be absent or both be positive integers, and `maxOutputTokens` must be less than `contextWindow`. Their fixed input limit is derived as `contextWindow - maxOutputTokens`; it is not configured separately. For a bounded profile, HoV Router clamps a larger client `max_tokens` value to `maxOutputTokens` (while preserving a smaller valid value), estimates the complete serialized Anthropic request envelope conservatively, and reserves the full configured output cap. A malformed or unestimable request, an input estimate above the derived limit, or a total above `contextWindow` fails closed before account selection, with no fallback. The nominal context window of a model does not override an operator's profile bound.

Bounded profiles reject requests using deferred custom tools. Use a native Anthropic route instead, or start a fresh non-Anthropic client with `ENABLE_TOOL_SEARCH=0`; do not reuse a client session that has already declared deferred tools.

For example, the complete environment value for the bounded GLM route is:

```bash
HOV_ROUTER_MODEL_ROUTE_PROFILES_JSON='[
  {
    "id": "glm-5-2-bounded-v1",
    "displayName": "GLM-5.2 Local: 2.5k input, 4k output, no deferred tools",
    "description": "Mac Studio local champion; calibrated 2.5k input / 4k output; no deferred tools; no fallback",
    "accountId": "00000000-0000-4000-8000-000000000001",
    "logicalModel": "claude-fable-5",
    "expectedProvider": "anthropic-compatible",
    "expectedPhysicalModel": "local-champion",
    "exclusiveAccount": true,
    "contextWindow": 6500,
    "maxOutputTokens": 4000
  }
]'
```

This profile has a fixed 2,500-token input limit, a 4,000-token output cap, and a 6,500-token total envelope. That limit is calibrated for the current 440 GB DQ4plus-q8 champion on a 512 GB M3 Ultra: unique 1.5k–2.5k envelopes reached semantic output in 17–23 seconds, while 3k took 37 seconds, 4k took 60 seconds, and 8k took 108 seconds. Treat this as an emergency focused-worker route, not a normal Claude Code daily-driver profile; raise it only under a new versioned profile after runtime or model changes pass the same cold-prefix gate. The deployment account ID shown here is protected operational configuration: do not commit real deployment IDs to a public configuration file. This repository is private, but use the same protected-environment or service-manager credential posture for deployed values. If other profiles exist, include this object in the same complete JSON array rather than replacing them or supplying the object alone. Its public picker ID is `claude-bccf-route-glm-5-2-bounded-v1`.

### Subscription WebSearch helper opt-in

An exact-account profile whose account cannot run Claude Code's hosted WebSearch tool refuses every WebSearch helper. When the account uses the built-in OpenAI-compatible adapter, which only converts client function tools, the refusal is permanent: HTTP 400 `server_tool_force_route_unavailable` with `x-should-retry: false`. `webSearchHelper` lets that profile send only its standalone WebSearch helpers to approved first-party Anthropic subscription accounts, while ordinary root and subagent inference stays on the profile's own account:

```bash
HOV_ROUTER_MODEL_ROUTE_PROFILES_JSON='[
  {
    "id": "local-chat",
    "displayName": "Local chat",
    "accountId": "<local-account-id>",
    "logicalModel": "claude-sonnet-4-5",
    "expectedProvider": "openai-compatible",
    "expectedPhysicalModel": "chat",
    "exclusiveAccount": true,
    "webSearchHelper": { "accounts": "anthropic-subscription" }
  }
]'
```

`"accounts": "anthropic-subscription"` lets any first-party Anthropic subscription account serve the helpers, in the order the load-balancing strategy (`lb_strategy`) gives them, so accounts added, paused or exhausted later need no configuration change. To restrict helpers to named accounts instead, use `"webSearchHelper": { "accountIds": ["<approved-anthropic-oauth-account-id>"] }`. A profile sets one form or the other, never both. The configuration names the profile, not the model behind it, so swapping the local model leaves the option in place.

The helper is sent to the approved account with the profile's `logicalModel`, so that model must be in the fable, opus, sonnet or haiku family. An account in either form serves a helper only while all of these hold, checked at selection and again immediately before the send:

- It is a first-party Anthropic OAuth account: no custom endpoint, no API key, a refresh token, and the same access token the usage poll observed.
- The router's own usage poll observed it less than 180 seconds ago, the relevant subscription allowance remains, and provider-side extra usage is explicitly disabled. Unknown or enabled extra usage, passive header observations, spend grants and credit-drain settings never admit it.
- It is available and not excluded or reserved by another profile's `exclusiveAccount`.

Only a fresh standalone helper qualifies: one user text message and one valid `web_search_20250305` declaration, with no client tools and no assistant, search or replay history, both as received and after request rewriting. A public `x-hov-router-account-id` header disables the opt-in for that request. When no account qualifies, for example because every subscription account has exhausted its allowance, the helper gets a temporary 503 `route_unavailable`, never a paid fallback, and the response names no account.

Helpers from one client session prefer the account that last served that session's helpers, in a lane separate from the session's ordinary inference; every helper still passes the checks above. A revoked candidate can yield to another qualifying account before the send. Once a send starts, the helper is never retried on the same or another account, and an ambiguous outcome returns 502 `server_tool_dispatch_terminal`. An upstream 429 or 529 reaches the client once and puts that account on the usual rate-limit cooldown, so the next helper selects a different account. That rule covers one inbound request; it is not exactly-once execution across client retries. The extra-usage check is an observation, not an atomic provider guarantee. With named accounts, verify extra usage is disabled on every listed account before enabling the option and keep it disabled. With the subscription pool, an account whose poll shows extra usage enabled or unknown is skipped rather than refused outright, so turning extra usage on for one account removes it from the pool instead of making helpers spend.

Adding this field to a deployed configuration is a separate, approved activation step; merging or deploying the code changes nothing until it is configured. To roll back, remove `webSearchHelper` from the profile through the same protected configuration path and restart the service; helpers on an OpenAI-compatible profile then return the permanent 400 above. Routing semantics are in [routing-architecture.md](routing-architecture.md#exact-profile-subscription-websearch-helpers).

### Claude Code `/model` setup

Point Claude Code's Anthropic base URL and authentication at HoV Router as usual, then enable [gateway model discovery](https://code.claude.com/docs/en/llm-gateway):

```bash
CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1
```

Claude Code runs discovery only when it holds an API-key-style credential: `ANTHROPIC_AUTH_TOKEN`, an `apiKeyHelper`, or an API key. A claude.ai subscription login is none of these. A router key sent through `ANTHROPIC_CUSTOM_HEADERS` is applied after that check, so it does not count either. With that setup, discovery skips silently and `/model` keeps whatever rows are already cached in `~/.claude/cache/gateway-models.json`. An `apiKeyHelper` passes the check, but it makes every session a non-subscriber session, which turns off claude.ai connectors and the plan-usage panel.

To see whether discovery ran:

1. Start a fresh `claude --debug-file <path>`.
2. Exit without sending a prompt.
3. Look in the file for `[gatewayDiscovery] cached N models` or `[gatewayDiscovery] skipped: no credential`.

Discovery runs once at startup, so new or relabelled rows appear from the next fresh `claude` process. A route without a picker row stays usable: type `/model claude-bccf-route-<id>`. This behaviour was read from Claude Code 2.1.299, and the credential check is unchanged in 2.1.310. [The picker troubleshooting learning](solutions/integration-issues/claude-code-model-picker-wrong-labels-and-frozen-discovery-cache.md) covers workarounds and their costs.

When at least one route profile is configured, authenticated `GET /v1/models` requests are answered locally with one preferred public model ID and display name for each profile that can currently run.

Each display name, the row's title in `/model`, says what the route serves right now: the served model alone, such as `Claude Mythos 5.2` or `GPT-6.1-Sol (1M)`. The served model is the Codex catalog's own display name for Codex rows, the Claude display name for a Claude model, and the raw model ID otherwise, and a `clientContextWindowHint: "1m"` row adds `(1M)` after the model. When pool accounts disagree, every distinct model is listed. Where the route runs leads the row's description instead (below). When two rows would get the same title, each gets ` · <where>` back, for example `Claude Opus 5.5 · max-primary` and `Claude Opus 5.5 · max-spare`. `<where>` is the exact account's name (`one account` when the name is blank), or `<provider> pool` for a `capability` profile. Two lanes serving the same model from the same place, such as two `codex` pools on one model, still read the same, and so do two rows showing the same operator `displayName` while their model is unknown. A catalog reorder, a new model generation or a remapped account therefore relabels the picker with no configuration change. The operator `displayName` appears only while the served model is unknown, for example before Codex catalogs load after a restart.

A row is left out when its account is paused or missing, when the account can never pass the profile's provider and model constraints, or, for a pool, when no account remains. Rate limits and reauthentication do not hide a row. Labels come from one local account read and in-memory catalogs; discovery never refreshes a catalog or contacts a provider. If the account read fails, discovery serves the operator labels and hides nothing. An account mapped to an upstream alias, such as a LiteLLM model group named `chat`, shows the alias, because the router cannot see what the alias resolves to; map the account to the concrete model ID to show that instead.

Each entry also carries a generated one-line `description`: where the route runs, then its routing flow, joined by ` · `. Where comes first because Claude Code keeps only the first ` · ` segment on the row in a terminal narrower than 60 columns and shows the rest below it. Descriptions are generated from the profile kind and, in live discovery, the exact account's name, never from the operator `description`, an account ID or model names:

- an exact profile reads `<account> only · subagents too · no fallback`;
- a bounded exact profile reads `<account> only · size-capped · subagents too · no fallback`;
- a `capability` pool reads `<provider> pool · subagents try the pool first · no fallback`;
- a profile with `webSearchHelper` reads `inference on <account> · subagents too · search may use subscription accounts`, or `approved accounts` for an `accountIds` list;
- a profile with `sideRequests` reads `inference on <account> · subagents and helpers use <model>` (or `helpers use <helperModel> · subagents use <agentModel>` when split).

The static rows served when the account read fails say `one account` in place of the name. "No fallback" means the route fails instead of switching to another account or model. The subagent clause describes a bound session. Pool subagents try the pool first, then ordinary same-model routing, as described for descendant agents above. A root request that carries no caller and session identity saves no binding, so its subagents route natively. Claude Code shows the description dimmed beside the title, collapses whitespace, cuts it at 100 characters (the router clips to the same limit), and shows "From gateway" when it is absent (observed in Claude Code 2.1.288; the row layout was read from 2.1.330). The title is also what the status line receives as `model.display_name`. `/status` shows the raw `claude-bccf-route-<id>` instead, which the router cannot change. Discovery metadata is not enforcement: it does not select an account, impose profile bounds, or contact an upstream provider. Claude Code labels these entries as gateway models in `/model`.

Every profile keeps the stable legacy ID `claude-bccf-route-<id>`. For a profile with `clientContextWindowHint: "1m"`, discovery instead emits the preferred ID `claude-bccf-route-<id>[1m]`; HoV Router accepts both exact spellings for that profile, but emits only the preferred row. Claude Code strips `[1m]` before API transport, while the router also accepts the suffixed spelling verbatim for protocol robustness. This opt-in is a Claude Code client context-classification hint, not a provider-capacity claim or admission enforcement.

Keep `autoCompactWindow` below independently verified effective provider capacity. For the current Sol route, the configured 800,000-token compaction target is below its 828,400-token effective capacity; the raw catalog maximum is 872,000 tokens.

Lane edits apply on the next request with no restart (see [Edit lanes live](#edit-lanes-live)); Claude Code shows changed picker rows from its next fresh process. Removing `clientContextWindowHint` makes discovery return the unsuffixed legacy ID again, while that legacy ID remains stable throughout.

Reserved IDs normally remain intentionally opaque to Claude Code's built-in model-family inference. The `clientContextWindowHint: "1m"` suffix is the opt-in exception, motivated by Claude Code 2.1.243's unknown-alias fallback. To expose effort, `xhigh`, and `max` controls for one discovered profile, pair that same public ID with Claude Code's [custom model option](https://code.claude.com/docs/en/model-config):

```bash
ANTHROPIC_CUSTOM_MODEL_OPTION=claude-bccf-route-premium-reasoning
ANTHROPIC_CUSTOM_MODEL_OPTION_NAME="Premium reasoning route"
ANTHROPIC_CUSTOM_MODEL_OPTION_DESCRIPTION="Pinned account with explicit effort controls"
ANTHROPIC_CUSTOM_MODEL_OPTION_SUPPORTED_CAPABILITIES=effort,xhigh_effort,max_effort,thinking,adaptive_thinking,interleaved_thinking
```

Gateway discovery can list multiple profiles; Claude Code's custom-model variables describe one option. Pairing the exact same ID augments that discovered row with the declared capabilities instead of creating a different route. `xhigh` and `max` remain explicit picker/request overrides: choosing the route does not silently force `max`, and `defaultEffort` applies only when Claude Code sends no effort.

Selecting a profile on a root agent pins only that authenticated caller's Claude Code session tree. Legacy profiles inherit the exact account. Capability profiles inherit the root capability predicate (provider plus root logical/physical mapping), then use each child request's own model for capacity and dispatch; children cannot broaden the pool to accounts that do not satisfy the root predicate. Other sessions continue through ordinary HoV Router routing. Switching the same root session back to a native Claude model clears its profile binding on the next root request.

Bindings are process-local and bounded. Their TTL matches `session_duration_ms`. A restart restores API-key callers' bindings from recent request history, best-effort; if that read fails or exceeds its 3-second budget, the restart clears every binding. Missing, paused, unavailable, rate-limited, or quota-exhausted exact accounts fail closed; capability profiles fail closed when no matching candidate remains, without falling back outside the profile. Configured provider and physical-model guards also fail closed (including the catalog-role reasons `catalog_role_unavailable` and `catalog_role_mismatch`), as does a conflicting `x-hov-router-account-id` header. Matching is exact: an OpenRouter account mapped to `fusion`, for example, does not satisfy a capability profile expecting provider `codex` and physical model `gpt-5.6-sol`. See [Account Routing Architecture](./routing-architecture.md#claude-code-model-route-profiles) for the request flow and inheritance boundary.

When retrying the same request cannot succeed, the 503 also carries `x-should-retry: false`, so Claude Code shows the error at once instead of retrying it about ten times, and the message tells the user to choose another model with `/model`. That covers a missing account, an account paused manually, by the failure threshold, or waiting for reauthentication (every candidate, for a pool), an excluded provider, a provider or physical-model guard, `catalog_role_mismatch`, and a conflicting header. It also covers an exact account whose spent usage limit the provider reports as resetting more than 6 hours away, typically a weekly window, and an exact account benched by a rate limit whose provider-stated reset is more than 6 hours away: the message names the earliest reset time instead, and since an early limit reset can reopen the account sooner, resend after one. Pauses that clear on their own (overage, peak hours, a rate-limit window, or no recorded reason), rate limits that end within 6 hours or come from the Router's own cooldown, exhausted capacity that resets within 6 hours or at an unknown time, exhausted capacity in a capability pool, a failed lookup and `catalog_role_unavailable` send no retry instruction, and neither does a pool mismatch while another candidate's catalog has not loaded.

## Anthropic Degraded Mode

Anthropic degraded mode is an opt-in, restart-scoped safety layer for large native Anthropic OAuth requests during a confirmed provider-cohort overload. It is `off` by default. For the routing and recovery model, see [Account Routing Architecture](./routing-architecture.md#anthropic-degraded-mode); for staged activation and rollback, see [Systemd Deployment](./systemd.md#anthropic-degraded-mode-rollout).

| Mode | Effect |
|---|---|
| `off` | No cohort evidence is retained and existing routing, ownership, transport, response, and retry behavior is unchanged. |
| `observe` | Builds isolated shadow state and reports the decisions enforcement would make. It does not change candidate order, cache-owner mappings, provider sends, responses, or retry counts. Shadow state is discarded on restart and is never promoted into enforcement state. |
| `enforce` | Bounds large-request sends and preserves an established cache owner when available after a matching cross-account overload quorum. This is supported only when all affected traffic shares one server-process coordinator. Separate replicas can each elect one recovery probe. |

Environment values take precedence over the matching configuration-file fields. All numeric settings require safe integers, including when supplied as strings through the environment.

| Environment variable | Configuration-file field | Default | Accepted value or bound |
|---|---|---:|---|
| `HOV_ROUTER_ANTHROPIC_DEGRADED_MODE` | `anthropic_degraded_mode` | `off` | `off`, `observe`, or `enforce` |
| `HOV_ROUTER_ANTHROPIC_DEGRADED_LARGE_REQUEST_TOKENS` | `anthropic_degraded_large_request_tokens` | `100000` | `10000`–`2000000` tokens |
| `HOV_ROUTER_ANTHROPIC_DEGRADED_LARGE_REQUEST_BYTES` | `anthropic_degraded_large_request_bytes` | `262144` | `65536`–`16777216` bytes |
| `HOV_ROUTER_ANTHROPIC_DEGRADED_EVIDENCE_WINDOW_MS` | `anthropic_degraded_evidence_window_ms` | `30000` | `5000`–`300000` ms |
| `HOV_ROUTER_ANTHROPIC_DEGRADED_QUORUM` | `anthropic_degraded_quorum` | `2` | `2`–`8` distinct underlying accounts |
| `HOV_ROUTER_ANTHROPIC_DEGRADED_RETRY_MIN_MS` | `anthropic_degraded_retry_min_ms` | `5000` | `1000`–`60000` ms |
| `HOV_ROUTER_ANTHROPIC_DEGRADED_RETRY_FALLBACK_MS` | `anthropic_degraded_retry_fallback_ms` | `10000` | `1000`–`300000` ms |
| `HOV_ROUTER_ANTHROPIC_DEGRADED_RETRY_MAX_MS` | `anthropic_degraded_retry_max_ms` | `60000` | `5000`–`300000` ms |
| `HOV_ROUTER_ANTHROPIC_DEGRADED_RECOVERY_WINDOW_MS` | `anthropic_degraded_recovery_window_ms` | `30000` | `5000`–`300000` ms |
| `HOV_ROUTER_ANTHROPIC_DEGRADED_PROBE_LEASE_MS` | `anthropic_degraded_probe_lease_ms` | `600000` | `60000`–`900000` ms |
| `HOV_ROUTER_ANTHROPIC_DEGRADED_MAX_COHORTS` | `anthropic_degraded_max_cohorts` | `1024` | `1`–`10000` retained cohorts |
| `HOV_ROUTER_ANTHROPIC_DEGRADED_DIAGNOSTICS` | `anthropic_degraded_diagnostics_enabled` | `false` | Environment: `true`/`1` or `false`/`0`; file: JSON boolean |

The retry values must also satisfy `retry min <= retry fallback <= retry max`. If the mode or any numeric policy setting is malformed, out of range, or violates that relationship, the entire policy resolves atomically to the built-in defaults (including mode `off`) and writes a warning. It never runs with a partially accepted policy. An invalid diagnostic flag separately leaves detailed diagnostics off and writes a warning.

All cohort, probe, shadow-owner, and diagnostic-correlation state is in memory. A restart clears it, rotates the opaque boot identity, and starts fresh in the configured mode; there is no database migration or cleanup step. Configuration API writes do not hot-switch a running coordinator.

### Aggregate health

Ordinary `GET /health` includes a fixed, aggregate-only `runtime.anthropicDegraded` object. The existing short health cache can delay a new snapshot by about two seconds.

| Group | Fields |
|---|---|
| Identity and policy | `schemaVersion`, opaque `bootId`, `mode`, `diagnosticsEnabled`, and `thresholds.{largeRequestTokenThreshold,largeRequestByteThreshold,evidenceWindowMs,quorum,retryMinMs,retryFallbackMs,retryMaxMs,recoveryWindowMs,probeLeaseMs,maxCohorts}` |
| Cohort state | `cohorts.total`, `cohorts.byState.{collecting,open,probing,recovering}`, `cohorts.ageBands.{under30Seconds,from30SecondsTo5Minutes,atLeast5Minutes}`, and `activeProbes` |
| Attempt accounting | `attempts.{logical,guard,local,physical}` |
| Decisions and terminals | `decisions.{suppressedSends,wouldSuppressSends,probeSends,wouldProbeSends}` and `terminals.{success,overload,suppressed,failure,cancelled,timeout}` |
| Pressure | `droppedEvents`, `droppedEvidence`, and `saturation` |

Health never exposes exact request sizes, per-cohort/account/owner identifiers, or diagnostic event history. Enabling `HEALTH_DETAIL_ENABLED` does not add degraded-mode joins or a detailed degraded-mode route.

### Detailed diagnostics

`HOV_ROUTER_ANTHROPIC_DEGRADED_DIAGNOSTICS=true` enables bounded, privacy-safe structured events after the next restart. The default is `false`. Each accepted line is written to stdout as JSON with `event: "anthropic_degraded_mode"` and is captured by journald in the production unit. Event kinds cover request risk, physical attempts, would-suppress/suppress decisions, quorum/probe/owner transitions, and terminal outcomes. Exact bounded byte/token estimates and boot-scoped opaque joins appear only in this stream.

Detailed events never include prompts, reasoning, tool payloads, response bodies, credentials, raw account or session identifiers, endpoint URLs, or arbitrary serialized errors. Delivery is bounded and nonblocking; dropped events increment `droppedEvents` and cannot affect routing or lease cleanup. The application provides no public HTTP endpoint or queryable history for these records.

Enable diagnostics only for a bounded observation window after verifying who can read the service journal and that journald has explicit size and time retention. See [Journal access and retention](./systemd.md#journal-access-and-retention). Disable diagnostics and restart when the window ends.

Model-family capacity handling is integrated into account selection and does not require a standalone feature flag. Fresh Anthropic `limits[]` telemetry is interpreted by scope: exhausted `session` and `weekly_all` windows exclude the account, while an exhausted `weekly_scoped` row excludes only requests for the matching model family when paid overage is confirmed unavailable. Stale, malformed, unrelated, or incomplete scoped telemetry fails open, and observed upstream capacity responses provide short-lived reactive evidence while telemetry catches up.

## Implicit Fallback Drain Policy

The implicit fallback drain is a **restart-scoped** policy for ordinary and combo candidate selection. It is `off` by default. The process snapshots the policy at startup; changing an environment variable or config-file value does not hot-switch a running process. This documentation is an operator example and does not imply that any current live deployment has been changed.

| Mode | Behavior |
|---|---|
| `off` | Preserve existing implicit normal/combo candidate admission and ordering. |
| `observe` | Evaluate the policy and emit bounded diagnostics, but return the original candidates; no candidate order, provider send, response, or retry changes. Unknown route classes are observed but allowed. |
| `enforce` | Remove denied route classes from implicit normal/combo candidates. Unknown route classes fail closed. If every implicit candidate is removed, selection ends locally with no provider attempt. |

Route classes are derived from provider and credential shape, not from secret values:

| Route class | Examples |
|---|---|
| `oauth-subscription` | Native subscription/OAuth credentials. |
| `api-key` | API-key routes, including OpenRouter and compatible API providers. |
| `local` | Local Ollama routes. |
| `cloud-credential` | Cloud-credential routes such as Bedrock or Vertex AI. |

`HOV_ROUTER_IMPLICIT_FALLBACK_ALLOWED_CLASSES` and `HOV_ROUTER_IMPLICIT_FALLBACK_DENIED_CLASSES` accept comma-separated, case-insensitive class names (duplicates are ignored). In an active mode, the conservative default denial set is `api-key,cloud-credential`; an allowed class removes that class from the denial set, and a denied class adds to it. The allowed list is therefore an exception list, not an exclusive allowlist. Malformed modes or class names resolve the entire policy to the built-in `off` policy and write a warning. The equivalent file fields are `implicit_fallback_mode`, `implicit_fallback_allowed_classes`, and `implicit_fallback_denied_classes`; environment values win per field.

The policy applies only to **implicit** normal and combo fallback. An explicit `x-hov-router-account-id` route, an exact model route profile, and a capability model route profile retain their own fail-closed admission and bypass this drain policy. This lets an operator stop accidental OpenRouter/API-key spillover while preserving intentional, explicitly selected routes.

### Safe production activation example

For a deployment that should keep OAuth and local routes in the implicit pool while excluding OpenRouter/API-key and cloud-credential spillover, stage `observe` first, then use `enforce` after reviewing the bounded diagnostics. The following shell values are illustrative; apply them to the service environment and restart the service for each mode change:

```sh
# Stage first: no routing behavior changes, only policy observations.
export HOV_ROUTER_IMPLICIT_FALLBACK_MODE=observe
export HOV_ROUTER_IMPLICIT_FALLBACK_ALLOWED_CLASSES=oauth-subscription,local
export HOV_ROUTER_IMPLICIT_FALLBACK_DENIED_CLASSES=api-key,cloud-credential

# After review, switch the same environment to:
# export HOV_ROUTER_IMPLICIT_FALLBACK_MODE=enforce
```

OpenRouter accounts classify as `api-key` and are consequently excluded from **implicit** fallback in the enforced example. OAuth and local accounts remain eligible. An explicit force route or capability profile can still select its declared route by design.

### Monitoring, guardrails, and rollback

After an activation restart, inspect the service journal for the rate-limited terms `Implicit fallback policy` (candidate counts by `normal`/`combo` lane) and `Routing selection terminal diagnostics` (selection-terminal counts and reason). Sample route-unavailable responses for the bounded `error.routing_diagnostics` object described in [Account Routing Architecture](./routing-architecture.md#selection-diagnostics). Do not treat a policy observation as proof that a provider was contacted: `attempted_routes: 0` means selection ended before any provider attempt.

The front guard exposes its effective body limits and bounded counters at `GET /_guard/health`; monitor root and `runtime.limits` `maxRequestBodyBytes` and `maxBufferedRequestBodyBytes`, plus root `maxBodyReaders`, `requestDrainTimeoutMs`, `active`, `queued`, `bodyReaders`, `draining`, and `counters.oversizedRequestBodies`/`counters.requestDrainTimeouts`. Root `bodyReaders.reservationLimitBytes`, `reservedBytes`, and `reservedBytesPeak` show the aggregate budget, current reservation, and high-water mark. Useful journal terms are `guard_request_body_too_large`, `guard_request_drain_timeout`, `guard_queue_full`, `guard_body_reader_queue_full`, `guard_admission_error`, and `guard_draining`. These records contain bounded metadata only; request bodies and credentials are not logged.

To roll back the drain, set `HOV_ROUTER_IMPLICIT_FALLBACK_MODE=off` in the service environment and **restart** the process (run `systemctl daemon-reload` first if a systemd drop-in changed). Restarting clears the process-local policy snapshot and diagnostics; it does not alter account data or current production state outside that restart.

## Guard Request-Body and Admission Limits

`GUARD_MAX_REQUEST_BODY_BYTES` bounds the request **wire** body retained by the local front guard. The managed deployment sets **32 MiB** (`33,554,432` bytes); valid values are 1 KiB through 32 MiB. `GUARD_MAX_BUFFERED_REQUEST_BODY_BYTES` is the separate aggregate reservation budget, managed at **256 MiB** (`268,435,456` bytes). It may not exceed 256 MiB and must remain at least twice the per-request limit. At the defaults, the 256 MiB budget admits four worst-case 32 MiB bodies because each reserves 64 MiB. Invalid, missing, or incompatible settings are rejected before a managed restart. A declared `Content-Length` above the wire limit is rejected before buffering. Chunked or misleading uploads are counted as bytes arrive and stopped at that same limit; the guard drains the remainder so keep-alive parsing stays synchronized. The client receives `413` with error type `guard_request_body_too_large`.

For limited inference paths (`/v1/messages` except `count_tokens`, and `/v1/complete`), the guard first reserves fair admission **before** attaching body listeners or buffering bytes. A valid `Content-Length` reserves twice its declared size (weighted admission); missing, chunked, invalid, or misleading lengths reserve twice the full per-request limit. The aggregate reservation prevents the retained-body total from exceeding its budget. `GUARD_MAX_BODY_READERS` is an independent reader-cardinality limit, not a managed pin: it and the byte budget can be tuned separately. A completed body keeps its reader slot until it acquires an upstream permit.

Both the upstream-permit queue (`GUARD_MAX_ACTIVE`) and the body-reader queue share slots fairly between clients. When a slot frees, it goes to the waiter whose client holds the fewest slots of that kind; among equals, the oldest waiter wins, so one client's own requests keep their arrival order. A client is identified, in order, by:
1. its Claude Code session (`X-Claude-Code-Session-Id`, which subagents send with their parent's ID);
2. else the credential it presented;
3. else one shared anonymous key.

The policy never leaves a slot idle while anyone waits. A busy batch session still gets every slot no other client is waiting for, but it can no longer make an interactive session wait behind its whole backlog. The client header is self-reported, so this shares capacity between well-behaved clients and is not an abuse control.

`proxy_response` events carry `queueKey`, a per-process salted hash with its kind (`session:…`, `credential:…` or `anonymous`), and `queueKeyHeld`, the number of permits that client already held when this one was granted. Abort and deadline events (`client_aborted`, `guard_abort_unknown`, `guard_deadline_exceeded` and the other abort outcomes) carry `queueKey` too. Use them to group queue waits and abandonment by client. `/_guard/health` does not expose them.

A limited request passes the permit queue twice: it takes a permit for admission and hands it back before its body is read, then queues again for the permit it holds upstream. `queuedMs` records only that second pass, so it understates the wait, often by half under load. To measure the whole wait from accept to dispatch, use `responseHeadersMs − firstBodyByteMs` on the same `proxy_response` event: the first is measured from accept and the second from dispatch.

A body-reader pick that does not fit the byte budget still blocks later, smaller uploads until enough aggregate budget is released. This preserves fairness rather than bypassing the queue. Queue-full, shutdown, and abort decisions therefore happen before an unadmitted request can consume an aggregate body buffer. Other paths still receive the wire-size bound but do not consume a limited-path admission slot.

The OpenAI Responses endpoint applies the same 32 MiB bound to both the encoded request body and its decoded `gzip`, `deflate`, or `zstd` representation; compressed expansion cannot bypass the wire limit. Rejected, oversized, invalid-target, and shutdown uploads are drained only for the configured drain window (`GUARD_REQUEST_DRAIN_TIMEOUT_MS`). If the client does not finish, the guard destroys that request socket and emits `guard_request_drain_timeout`; this prevents a stalled peer from pinning a keep-alive connection or file descriptor indefinitely. A request whose client has already disconnected (for example, one that left while queued) or whose body has already been read has nothing to drain, so it does not emit that event.

Both limits are restart-scoped in the guard process. Lower `GUARD_MAX_REQUEST_BODY_BYTES` and `GUARD_MAX_BUFFERED_REQUEST_BODY_BYTES` as a compatible pair: keep the aggregate at least twice the lowered request limit. After a restart, observe naturally arriving authorized traffic rather than generating synthetic traffic, and confirm root and `runtime.limits` `maxRequestBodyBytes`/`maxBufferedRequestBodyBytes` in `/_guard/health`. Use root `bodyReaders.reservationLimitBytes`, `reservedBytes`, and `reservedBytesPeak` to compare the configured budget, current reservations, and high-water mark; correlate 413s with `guard_request_body_too_large` and `counters.oversizedRequestBodies`. No request content is retained in these diagnostics.

### Bun Proxy Body Admission

The Bun proxy has a separate, process-local admission controller for authenticated body-bearing proxy routes. `HOV_ROUTER_MAX_BUFFERED_REQUEST_BODY_BYTES` defaults to **256 MiB** (`268435456` bytes) and accepts only 256 MiB–1 GiB; the managed production deployment pins it to **1 GiB** (`1073741824` bytes). `HOV_ROUTER_MAX_BODY_ADMISSION_QUEUE` defaults to **500** and accepts 0–5000. These settings neither share a reservation nor form a lock with the Node guard's 256 MiB encoded-buffer budget: each process protects its own work independently.

Before a proxy handler reads a request body, Bun reserves a fixed conservative weight of **8×** a canonical unencoded/`identity` `Content-Length`, up to the 32 MiB request limit. Zero reserves zero. Missing, chunked, malformed, over-limit, compressed, and unknown-encoding metadata — and any caller that must hold the full worst case up front, such as the OpenAI Responses routes while read, decompress, parse, and translate are in flight — instead reserve the worst case: `8 × 32 MiB = 256 MiB`, capped at the configured budget rather than claiming its entirety. At the managed **1 GiB** pin, that worst-case reservation admits four concurrent worst-case requests before a fifth queues; at 24-way concurrency the same 1 GiB budget admits roughly **5.3 MiB** bodies concurrently. The multiplier bounds weighted admitted work, not heap or RSS; it is an admission weight, not a direct measurement. Exact request-size enforcement remains with the downstream body readers.

Admission is FIFO: a request at the head may intentionally block smaller later bodies until it fits. A full queue returns a local `503` with `Retry-After: 1` before proxy/provider work starts; aborted queued requests are removed. Restarting clears queued and active process-local state. `GET /health` exposes only aggregate `runtime.bodyAdmission` configuration, current/peak reservations, active/queued counts, and lifecycle counters—never paths, accounts, session/request identifiers, or payloads.

## Outbound Proxy

HoV Router can route all of its outbound HTTP(S) traffic — provider requests, OAuth flows, usage polling, and webhooks — through an explicit forward proxy using HTTP CONNECT. This is useful for enterprises that want every egress connection from the router to pass through a security/inspection proxy.

Configure it via the `HOV_ROUTER_OUTBOUND_PROXY` environment variable (or the equivalent `outbound_proxy` config file key); env var takes precedence over the config file value, matching the pattern used elsewhere in this doc. A dedicated variable is used instead of the conventional `HTTPS_PROXY`/`HTTP_PROXY` because those affect every process on the machine by convention — a dedicated variable lets operators scope the proxy to just this application (e.g. via MDM/provisioning) without redirecting traffic for every other tool.

Loopback destinations (`localhost`, `127.0.0.0/8` addresses, `::1`) are always exempt and never routed through the configured proxy, so local testing setups (e.g. a local Ollama or LiteLLM instance) keep working unaffected.

If the forward proxy performs TLS interception (MITM), such as an LLM security/inspection gateway, its CA certificate must be trusted by the Node/Bun process. Set `NODE_EXTRA_CA_CERTS` as a real environment variable at process launch — not inside a `.env` file loaded at runtime — since it must be present before the process starts.

This setting operates at the transport layer and is unrelated to a per-account `custom_endpoint`, which is a URL/routing-level override rather than a proxy.

Coverage spans both the running server process and CLI-only commands that never start the server (e.g. `hov-router --add-account`, `--reauthenticate`) — account management and OAuth flows invoked directly from the CLI are proxied the same way; the one carve-out is the embedded database-maintenance worker threads, which run in their own global scope outside this wrapper, but they make no outbound HTTP requests themselves so no traffic escapes unproxied through them.

## Alerts

HoV Router emits threshold alerts and the other alerts described below, and delivers them via webhook and the dashboard. Alerts are persisted to the same database as requests and deduplicated per cooldown bucket; persistence is best-effort — a database failure is logged and skipped rather than failing the request or crashing the proxy. All `ALERT_*` env vars have equivalent config-file fields (`alert_daily_spend_usd`, `alert_tokens_per_hour`, `alert_request_tokens`, `alert_cooldown_minutes`, `alert_webhook_url`, `alert_webhook_types`); env vars take precedence.

| Variable | Purpose | Default | Example |
|----------|---------|---------|---------|
| `ALERT_DAILY_SPEND_USD` | Fire a warning alert when aggregate spend since local midnight meets or exceeds this USD amount. Clamped to `[0, 1000000]`; `0` disables | `0` | `ALERT_DAILY_SPEND_USD=25` |
| `ALERT_TOKENS_PER_HOUR` | Fire a warning alert when total tokens consumed in the trailing hour meets or exceeds this count. `0` disables | `0` | `ALERT_TOKENS_PER_HOUR=500000` |
| `ALERT_REQUEST_TOKENS` | Fire a critical alert when a single request's total token count meets or exceeds this value. `0` disables | `0` | `ALERT_REQUEST_TOKENS=200000` |
| `ALERT_COOLDOWN_MINUTES` | Per-alert-type-and-scope cooldown bucket size in minutes — within a bucket, only the first alert is persisted and delivered (no SSE storms or duplicate webhooks). Clamped to `[1, 1440]` | `60` | `ALERT_COOLDOWN_MINUTES=120` |
| `ALERT_WEBHOOK_URL` | `http(s)` URL to receive `POST` deliveries of alert payloads (see "Webhook delivery" below for the body shape). Unset = no webhook delivery. Must be a valid URL or the setter rejects it | unset | `ALERT_WEBHOOK_URL=https://example.com/alerts` |
| `ALERT_WEBHOOK_TYPES` | Comma-separated webhook allowlist. A nonempty parsed list admits exactly the named types, including quiet and opt-in types. An empty parsed list for a recognized Discord webhook suppresses cache-efficiency observations (opening, critical, and recovery) and unknown-model catalog observations; monitoring-blindness alerts (including cache telemetry gaps and recovery), urgent/auth/capacity alerts, and actual stale-policy rewrite warnings remain eligible. A generic non-Discord destination with an empty parsed list admits all types except `codex_role_target_changed` and `codex_pin_superseded`; these two informational types remain opt-in for Discord too. Unknown type names are rejected when the setting is written | unset (destination-specific defaults) | `ALERT_WEBHOOK_TYPES=auth_failure,model_routing_drift` |

An explicitly empty `ALERT_WEBHOOK_TYPES` environment variable overrides the saved file value and parses as an empty list; only an unset environment variable falls back to the file's `alert_webhook_types`. Webhook admission does not suppress alert history or dashboard SSE; history persistence remains best-effort as described above.

In addition to threshold alerts, an `auth_failure` alert (severity `critical`) fires automatically when an OAuth account's refresh token fails definitively (e.g. `invalid_grant`) and the account is marked `requires_reauth`. It is deduplicated by the same cooldown bucket as the threshold alerts.

An `org_permission_denied` alert fires once when Anthropic starts refusing an account's organization (a 403 `permission_error`, such as `oauth_not_allowed_for_organization`). A failed subscription payment causes this, as does an admin turning off OAuth or Claude Code access. That first alert is `critical`. The router keeps benching the account and retrying it while the refusal lasts, and those later refusals send nothing. Anthropic's usage check counts too: a usage check refused with `oauth_not_allowed_for_organization` raises the same alert for an account no request has reached, unless the account is paused. When the account next serves a successful request that started after its latest refusal, a second `org_permission_denied` alert (severity `info`) says it is accepted again. A usage check that returns usage and started after the latest refusal sends it too, without waiting for traffic, but only if a usage check was refused during that refusal; a request refusal alone is closed only by a served request. While the latest usage check is refused, the account card shows **Anthropic refused** unless a cooldown for another cause is live, and a Refresh usage whose own check is refused says so; the next usage check that returns usage clears it. The phase is the second segment of the alert id (`org_permission_denied:refused:…` or `org_permission_denied:recovered:…`). The episode is not tied to the cooldown bucket, so a refusal that returns after a recovery alerts again within the same hour. Episodes are held in memory: a restart during a refusal alerts once more on the next refusal, and a restart before the recovery sends no recovered alert. With a nonempty `ALERT_WEBHOOK_TYPES` allowlist, add `org_permission_denied` to it for the webhook to receive these.

The anomaly alert sweep was removed in 7.0.0. `ALERT_ANOMALY_ENABLED`, `ALERT_ANOMALY_INTERVAL_MINUTES`, `ALERT_ANOMALY_BASELINE_WINDOW_MINUTES`, `ALERT_ANOMALY_LOOP_MIN_REQUESTS` and the matching `alert_anomaly_*` config-file keys are ignored. The four `anomaly_*` type names (`anomaly_token_outlier`, `anomaly_output_blowup`, `anomaly_runaway_loop`, `anomaly_model_misrouting`) are still accepted in `ALERT_WEBHOOK_TYPES`, so a saved allowlist loads and saves as before, but nothing raises them. See [Insights page removed](hov-router-migration.md#insights-page-removed).

Alerts are listed on the dashboard and via the API; unacknowledged counts surface in `/health`. Persistence uses `INSERT OR IGNORE`, so a repeated alert id is stored once.

### Recorded cache health

Cache monitoring defaults to enabled in the application. Implementation or merge does not change the running service; production rollout requires a separate approved deployment from main. Keep the existing webhook destination and any nonempty `ALERT_WEBHOOK_TYPES` or saved `alert_webhook_types` unchanged during implementation. For a recognized Discord webhook, an empty parsed allowlist keeps `cache_efficiency_low`, `cache_efficiency_critical`, and efficiency recovery quiet, while `cache_telemetry_gap` and telemetry recovery (`cache_efficiency_recovered`) remain eligible. A nonempty exact allowlist can opt into any of these four type names; naming the shared `cache_efficiency_recovered` type includes both efficiency and telemetry recoveries. A generic non-Discord destination with an empty parsed list admits all four types.

| Variable | Purpose | Default |
|----------|---------|---------|
| `ALERT_CACHE_HEALTH_ENABLED` | Background evaluation on/off; accepts `1`/`true`/`0`/`false` | `true` |
| `ALERT_CACHE_HEALTH_THRESHOLD_PERCENT` | Warning threshold for recorded input-token reuse; integer clamped to `[1, 100]` | `90` |
| `ALERT_CACHE_HEALTH_DURATION_MINUTES` | Consecutive qualified evidence duration; rounded up to a whole ten-minute bucket and clamped to `[10, 1440]` | `30` |
| `ALERT_CACHE_HEALTH_MIN_REQUESTS` | Minimum successful measured requests per reuse bucket, or eligible completions per telemetry bucket; integer clamped to `[1, 1000000]` | `10` |
| `ALERT_CACHE_HEALTH_MIN_INPUT_TOKENS` | Minimum total input tokens per reuse bucket; integer clamped to `[1, 1000000000]` | `100000` |
| `ALERT_CACHE_HEALTH_REMINDER_MINUTES` | Elapsed time between reminders while fresh bad traffic continues; integer clamped to `[1, 43200]` | `360` |

The corresponding file keys are lowercase (for example, `alert_cache_health_duration_minutes`). Environment values take precedence. Invalid or nonfinite numeric settings fall back to the shared policy default; finite numbers are clamped and fractional values are rounded down, except duration, which rounds up to a whole bucket. The `/api/alerts/config` payload exposes optional `cacheHealthEnabled`, `cacheHealthThresholdPercent`, `cacheHealthDurationMinutes`, `cacheHealthMinRequests`, `cacheHealthMinInputTokens`, and `cacheHealthReminderMinutes`. Older clients and partial updates preserve omitted cache settings without saving environment overrides into those fields.

Every five minutes the service examines up to three completed ten-minute buckets, with a two-minute settlement delay. Buckets are processed chronologically once per account generation/provider/physical model and per provider/physical model. The physical model prefers recorded response usage over routing fallbacks. State and alert history are committed together; only the winning evaluator publishes. Persisted streaks support durations longer than the thirty-minute catchup bound. Restarting does not replay older traffic, and missing buckets break incomplete streaks without recovering an active incident. Policy changes reset incompatible incomplete streaks. No cache scan is performed on an inference request.

Recorded reuse is the unrounded, token-weighted ratio `cache_read / (uncached_input + cache_read + cache_creation)`, expressed as a percent. It is not an average of request percentages or the fraction of requests with any cache hit. A default reuse bucket needs at least ten measured successful requests, 100,000 total input tokens, and 90% usable stored-usage coverage. Coverage is measured requests divided by eligible successful completions; unavailable and invalid stored usage reduce coverage. Failed, cancelled, truncated, internal keepalive, and known zero-input requests are excluded. NULL values remain unavailable except for protocol-specific absent cache-write counters that normalize to zero. Historical rows without a recorded account generation are unclassified rather than attributed to a potentially recreated account.

Three qualifying buckets below 90% open a warning. A scope with two earlier qualifying healthy buckets within 24 hours can instead open or escalate to critical after one qualifying bucket below `min(50, warning threshold)` that also has at least 30 measured requests; thinner buckets below that threshold still count toward the warning streak. Reuse recovers after two qualifying buckets at `min(100, warning threshold + 2)` or better. Telemetry has an independent incident: after a prior reporting baseline of at least 95% coverage, three buckets below 80% stored coverage open a gap alert, each requiring at least ten eligible completions but no measured-token floor. Two buckets with at least ten eligible completions and at least 90% coverage recover that gap; restored records can still show poor reuse. No traffic is never recovery. An incident has one opening, at most one escalation, fresh-traffic reminders no sooner than six elapsed hours by default, and one recovery. Acknowledging an alert is not recovery.

Native Anthropic, Codex, and official xAI cache routes are eligible without requiring a previous hit. Other routes enroll after recorded positive reuse; that enrollment carries into subsequent all-zero buckets. Unsupported zero-only routes stay unclassified. Providers aggregate eligible account buckets before applying sample floors, so several small accounts can qualify together. A redundant single-account provider opening is suppressed when that account is already covered. Suppression does not leave an invisible active provider incident; new multi-account problems can still open, and an earlier real provider opening retains its recovery notification.

Messages include account display names, provider, model, the UTC evidence window, request/token counts, recorded reuse, zero-hit share, and stored coverage. They contain no prompts or session identifiers. Sparse traffic, first-turn misses and cold traffic may not qualify; these sample and time guards do not prove a warmed prefix. Some adapters synthesize numeric compatibility zeros when cache fields are absent, so a recorded zero cannot distinguish a true miss from missing upstream cache telemetry. A telemetry alert means **cache usage is unavailable in request records**, not that the upstream stopped reporting. Neither alert proves a cache-backend cause.

History persistence is not a delivery receipt. Webhooks remain best effort, with no outbox or delivery replay after an outage. Stop, disable, and reconfiguration invalidate pending evaluations and cancel pending cache webhook fetches. An atomic database batch already admitted can finish before awaited shutdown completes; an invalidated evaluation cannot publish it. A transport failure can therefore leave an alert in dashboard history without a delivered Discord message.

### Codex catalog alerts

Six alert types report on each Codex account's own model catalog, its family pins (fable, opus, sonnet, haiku), [catalog-role](#catalog-role-codex-profiles) and [line](#line-codex-profiles) route profiles, and the verified Codex CLI version record. Messages carry account names, family names, route-profile ids, and model slugs; never credentials, file paths, or emails.

| Type | Severity | Fires when | Dedup | Empty allowlist delivers |
|------|----------|------------|-------|--------------------------|
| `codex_role_target_changed` | `info` | A successful read of an account's own catalog puts a different model at a family's role than the previous own catalog in this process did. Unpinned families follow the new target | Content-addressed: once per account, family, and new target | No (opt-in) |
| `codex_pin_superseded` | `info` | A family pinned on the account names a model the account's own fresh catalog still offers but no longer puts at that role | Content-addressed: once per account, family, pin, and role target | No (opt-in) |
| `codex_pin_unavailable` | `warning` | A family pinned on the account names a model absent from the account's own fresh catalog; that family's requests on the account may fail until the pin changes | Content-addressed: once per account, family, and pin | Yes |
| `codex_catalog_stale` | `warning` | The account's last successful own catalog is older than four refresh intervals (one hour at the 15-minute cadence) **and** its latest refresh attempt failed. Routing keeps serving the last-good catalog. An account that never loaded a catalog of its own is not reported. Checked once per refresh cycle | Cooldown bucket per account | Yes |
| `codex_route_role_unavailable` | `warning` | A catalog-role or line route profile failed closed and refused the request: no own-catalog target exists yet (`catalog_role_unavailable`), or the account's effective mapping pins a different model than the role target, or no own catalog lists the line (`catalog_role_mismatch`) | At most one report per minute per profile, account, and reason, then a cooldown bucket per that scope | Yes |
| `codex_identity_record_stale` | `warning` | Only when `HOV_ROUTER_CODEX_VERIFIED_VERSION_FILE` is set: the record is older than its 30-day freshness window, missing, unreadable, or the configured path is not absolute, meaning the managed updater has stalled. A valid explicit `HOV_ROUTER_CODEX_CLIENT_VERSION` takes precedence over the record and suppresses this alert. Checked once per refresh cycle | Cooldown bucket per failure kind | Yes |

Content-addressed alerts derive their id from the state itself, so a standing condition is recorded and delivered once rather than on every 15-minute republication; only a change in the fields its Dedup cell lists produces a new alert. An intentional pin is never an error just because a newer model exists: a superseded pin is `info`, and only a pin the catalog no longer offers is a `warning`.

Catalogs are held in memory only. The first own-catalog read after a restart, or after an account is recreated, is a baseline, so a role target that changed across a restart is not alerted (#387). Pin alerts are still evaluated on that first read.

An empty `ALERT_WEBHOOK_TYPES` delivers the four warning types and keeps the two `info` types in the dashboard, SSE stream, and alert history. An operator with a non-empty allowlist must add `codex_pin_unavailable`, `codex_catalog_stale`, `codex_route_role_unavailable`, and `codex_identity_record_stale` to receive them by webhook, plus either `info` type if wanted.

### Webhook delivery

Every webhook `POST` carries an explicit `User-Agent: hov-router-alerts/1.0` header (some receivers, including Discord, reject generic default user agents). Delivery is fire-and-forget with a ten-second timeout and never fails the request that triggered the alert; a non-2xx response is logged as a warning with the status code but never with the URL, since a webhook URL — Discord's especially — embeds a bearer-equivalent secret token. Network exception text is also omitted because it can contain the URL.

If `ALERT_WEBHOOK_URL` resolves to a Discord webhook endpoint (host `discord.com`, `discordapp.com`, `ptb.discord.com`, or `canary.discord.com`, path starting with `/api/webhooks/`), the body is shaped for Discord instead of the generic form: `{ "content": "...", "allowed_mentions": { "parse": [] } }`. `content` is a human-readable Markdown rendering with bold severity and condition, the affected account/model, impact, action, and guidance for finding evidence in the dashboard or server logs. The original raw observation remains in alert history, subject to best-effort persistence. Discord content is capped at 2000 codepoints (Discord's hard limit); a longer message is cut and the cut point states how many characters were omitted.

Any other URL keeps the original body shape, `{ "type": "alert", "alert": { ... } }`, unchanged.

### Member notices

Member notices are reset events for HoV members: new banked resets, a wave of banked resets about to expire, and weekly limits that appear to have reset early. The router detects them and sends each one, signed, to a receiver you run. House of Vibe's receiver stores the event, holds it for an operator's review, and then posts the member message with the vendor's help link. The router never posts to Discord itself. An event names only its kind, the provider (`codex` or `claude`), when it was detected, the wave's expiry and the lead time. It never names an account, an email, a count or an address.

| Variable | Purpose | Default |
|----------|---------|---------|
| `MEMBER_NOTICE_WEBHOOK_URL` | `https` address of the receiver's intake route. Unset or empty means member notices are off. The config file key is `member_notice_webhook_url` | unset |
| `MEMBER_NOTICE_SIGNING_SECRET` | The secret each request is signed with. The receiver holds the same value. The config file key is `member_notice_signing_secret` | unset |

For both, the environment variable wins over the config file key, including when it is set to an empty value. Neither has an API or dashboard setter, and the settings API never returns either value. `GET /api/alerts/config` reports only `memberNotices.state`:

- `off`: no address is set.
- `invalid_address`: the address is not an `https` URL. This is checked before the secret.
- `missing_secret`: the address is valid, but no signing secret is set. An empty or blank value counts as unset.
- `on`: both are set.

In the `invalid_address` and `missing_secret` states the server logs one warning at startup, which names neither value.

A background pass runs every minute, starting 30 seconds after startup. It does nothing while the state is not `on`, so no notice is claimed while the receiver could not receive it.

| Notice | Sent when | Sent at most |
|--------|-----------|--------------|
| New banked resets | A wave of Codex banked resets appeared, it holds at least one credit that arrived after the router's first read of that account, and no new credit has joined it for 30 minutes. A wave whose newest credit was first seen more than 24 hours ago is never announced | Once per wave |
| Expiry reminder | 3 days and 1 day before the earliest expiry in a wave. Each reminder is sent only in the 6 hours after its time arrives, never later | Once per wave and lead time |
| Early weekly reset | At least two accounts of one provider group (Codex, or Claude across Anthropic API and Claude OAuth accounts) show a weekly window that opened early between 10 and 60 minutes ago. An account's early reset is ignored when a router redemption on it (in any state but refused) or a credit recorded as redeemed happened after the weekly window that ended early began | Once per provider group per 6 hours, also across several router processes sharing one database |

Each event is a JSON object with these fields, in this order:

| Field | Value |
|-------|-------|
| `version` | `1` |
| `noticeKey` | `grant:<wave id>`, `remind:<wave id>:<3d or 1d>` or `early:<codex or claude>:after:<minute or none>`. The receiver should store one event per key |
| `kind` | `grant`, `reminder` or `early_reset` |
| `provider` | `codex` or `claude`. New banked resets and expiry reminders are always `codex` |
| `detectedAt` | ISO 8601 time the router claimed the notice |
| `waveExpiresAt` | ISO 8601 expiry of the wave, or `null`. Always set for a reminder; `null` for an early reset and for a wave with no expiry |
| `lead` | `3d` or `1d` for a reminder, otherwise `null` |

The router builds the body when it claims the notice, so every retry sends the same bytes. Each request is signed with a v1 HMAC scheme. `X-Request-Signature` is `v1=` followed by the hex HMAC-SHA256, under the signing secret, of five lines: the method, the address's path, the timestamp, the request id, and the body's SHA-256 in hex. `X-Request-Timestamp` is in milliseconds, `X-Request-Id` is a fresh UUID, and `X-Key-Version` is `1`. A request is signed when it is sent, so a retry carries a new timestamp and request id. The secret itself is never sent. House of Vibe's receiver refuses a request more than 5 minutes old, so the router's clock must be within 5 minutes of the receiver's. Each request carries the same `User-Agent` as alert webhooks and a ten-second timeout.

Each notice is sent once. A pass leases a due notice for 60 seconds, so two passes never send the same one. A `5xx` answer or a network error retries after 1 minute, doubling to at most 30 minutes; House of Vibe's receiver answers `503` until its own secret is set. A `429` waits for its `Retry-After` value. Redirects are not followed. Any other answer stops retrying and raises one `member_notice_delivery_failed` alert (severity `warning`) on the operator alert webhook. That includes a `3xx`, a `400` (the receiver rejected the body) and a `401` (the receiver refused the signature, usually because the two secrets differ). That alert carries the status code or a fixed reason, never the address, the secret or a response body. It is delivered when `ALERT_WEBHOOK_TYPES` is empty; a non-empty allowlist must name it. A notice that is still undelivered when it expires is dropped without an alert: 24 hours after a new-resets notice is claimed, at the end of a reminder's 6-hour window, and 1 hour after an early-reset notice is claimed. On shutdown the pass starts no further send and waits for a send already in flight to record its result, so a restart does not send that notice again. Logs never contain the address, the secret, an error message or a response body.

The early-reset notice is an inference from usage polls, not a provider announcement, and it misses some resets:

- An account with no usage poll in the window has no window record, so idle accounts are not counted.
- Only weekly windows are read; a reset of only the 5-hour window is not detected.
- A genuine early reset in the same weekly window as a redemption on that account is treated as the redemption.
- Two accounts pair only when both early opens fall in the same 50-minute span (10 to 60 minutes before a pass).

Replaying production usage windows from 2026-08-24 to 2026-10-28 through these rules gives 21 early-reset notices (20 Codex, 1 Claude), about two a week.

## Database Configuration

HoV Router stores its data in SQLite. No configuration is required: the database is created automatically in the platform-specific directory (`~/.config/hov-router/hov-router.db`).

```bash
# Optional: store database at a custom path
export HOV_ROUTER_DB_PATH=/var/lib/hov-router/hov-router.db
```

`DATABASE_URL` does not choose the database file. A `DATABASE_URL` starting with `postgres://` or `postgresql://` makes the server stop at startup; see [PostgreSQL support removed](hov-router-migration.md#postgresql-support-removed).

| Variable | Default | Description |
|----------|---------|-------------|
| `HOV_ROUTER_DB_CLEANUP_BATCH_SIZE` | `200` | Row batch size per DELETE statement during retention cleanup. Lower it if rows are large (e.g. big JSON payloads) and cleanup batches are slow |

## Model Catalog

HoV Router maintains a cache of the Anthropic model catalog (id, display name, creation date) used to populate model dropdowns in the dashboard (agent preferences). It's exposed read-only via `GET /api/models` and force-refreshable via `POST /api/models/refresh` — see [api-http.md](api-http.md#model-catalog) for the endpoint reference. This is the unscoped Anthropic catalog only; per-account live discovery for Codex and OpenAI-compatible accounts (`?provider=&accountId=` and the unsaved-credential preview endpoint) is a separate mechanism — see [Model Discovery](providers.md#model-discovery).

### Why this isn't fetched from every account

A consumer OAuth account (`claude-oauth` mode) is meant for Claude Code traffic. Recurring background API calls made by Router itself — and the proactive OAuth token refreshes they can trigger — are an atypical automation pattern for that account type and risk a flag or ban. API-key accounts (`console`, `zai`, `minimax`, `muse-spark`, `anthropic-compatible`, `openai-compatible`) are the sanctioned surface for unattended, programmatic requests. Because of this, the model catalog refresh is deliberately restrictive by default:

The catalog implementation lists models (`/v1/models`), not inference. It prefers an eligible Anthropic Console API-key account over OAuth regardless of priority and excludes paused accounts and custom endpoints. The following describes its existing behavior, not an exception to the [subscription-account usage rule](../AGENTS.md):

- **Scheduled (automatic) refresh**: only console/API-key accounts are eligible, unless `HOV_ROUTER_MODELS_OAUTH_REFRESH=1` (or the `model_catalog_oauth_refresh_enabled` config field) opts in to an OAuth fallback.
- **Manual refresh** (`POST /api/models/refresh`, human-triggered from the dashboard or `curl`): always allows the OAuth fallback in addition to console accounts, regardless of the scheduled-refresh setting.
- If no eligible account exists at all, a refresh (scheduled or manual) is a no-op — the existing cached catalog (live or bundled fallback) is left untouched; it's never emptied or errored out.

### Refresh cadence

When at least one eligible account exists, the catalog refreshes automatically on a schedule controlled by `HOV_ROUTER_MODELS_REFRESH_HOURS` (default **168 hours / 7 days**; `0` disables scheduled refresh). To avoid many independently-restarting instances all hitting Anthropic at the same wall-clock moment, each scheduled refresh is smeared with random jitter (up to 24 hours) on top of the configured interval. Every successful catalog write — scheduled, manual, or passive (see below) — recomputes and persists the next scheduled refresh time, so the schedule stays anchored to the most recent real data rather than drifting.

### Passive capture

Any successful `GET /v1/models` response proxied through HoV Router from a console/API-key account (a client calling the pass-through endpoint directly) is also captured into the catalog cache opportunistically, independent of the scheduled/manual refresh paths. This never triggers extra outbound calls — it only observes traffic that was going to happen anyway.

### Bundled fallback

If no live fetch has ever succeeded (fresh install, no eligible account, or `HOV_ROUTER_MODELS_OFFLINE=1`), `GET /api/models` serves a static list bundled with HoV Router (`CLAUDE_MODEL_IDS` in `packages/core/src/models.ts`). Its response reports `source: "fallback"` and a `fetchedAt` timestamp equal to the bundled list's snapshot date (`BUNDLED_MODELS_AS_OF`), not the current time — this is an intentional, honest "as of `<date>`" provenance rather than a `Date.now()` that would misleadingly imply the list was just fetched. The dashboard surfaces this distinction next to the model catalog's refresh button ("Live model list · fetched ..." vs. "Bundled model list · as of ...").

## Editable Provider Model Defaults

When a request has no combo-slot model and no account-level model mapping, HoV Router falls back to a per-provider, per-family default model map. For most providers that map is compiled in; for Codex it's derived live from the account's own model listing (`chatgpt.com/backend-api/codex/models`), since the compiled guess (`gpt-5.3-codex` for opus/sonnet) 400s on ChatGPT-subscription accounts that don't support it.

Resolution order:

```
combo slot model -> account.model_mappings -> global override -> account listing (Codex only) -> factory map
```

The **global override** is an editable layer in between: an operator-set default per provider+family that applies when no combo slot or account mapping specifies a model. It's stored in the config file, applied via an in-memory registry populated at boot and refreshed on every `POST`, and takes effect immediately — no restart required. Overrides are merged per family, so setting `codex.opus` never clears `codex.haiku`. Setting a family to an empty string removes its override rather than mapping it to an empty model.

Only `codex` is editable by default. `xai` and `qwen` use the same mechanism but are gated behind `HOV_ROUTER_MODEL_DEFAULTS_PROVIDERS` (see [Additional Environment Variables](#additional-environment-variables)) since they haven't been exercised against real accounts as extensively. Disabling a provider doesn't discard its stored override — it just stops applying until the provider is re-enabled.

Manage this via the dashboard (Settings → Advanced → Provider Model Defaults) or directly through the API — see [api-http.md](api-http.md#get-apiconfigprovider-model-defaults).

## Force Account Model

`force_account_model` (config file only — no environment variable, off by default) makes HoV Router serve the model a client asked for, or nothing. With it on:

- **Combos are skipped** — no slot model is applied.
- **Agent model preferences are not applied** — the agent is still attributed, but the rewrite that would send a different model does not happen.
- **`mapModelName` and `CodexProvider.mapModel` return the model untouched** — the compiled per-provider default map (see [Editable Provider Model Defaults](#editable-provider-model-defaults) above) never substitutes a model, including the global override layer.
- **Account selection keeps only accounts that can serve the requested model as written.** Codex accounts require their own catalog to list the model; an unprimed catalog does not establish support. Other providers retain their namespace check, since a Claude model id can only travel untranslated to a provider that speaks Claude ids. A request with no eligible account gets a `503` with `error.code: force_account_model_no_account` instead of a substitute — this also applies to a request pinned with `x-hov-router-account-id`.
- **Switching accounts to serve the same model is still allowed.** The setting is about the model, not the account, so failover across accounts continues to work.

Verified cache-keepalive probes are exempt: each replays an earlier request to the account that served it, carrying the model that account already resolved, so the switch is treated as off for the lifetime of a verified keepalive request.

This is off by default because it changes what a Claude family model name means for the install: with it on, asking for a Claude model no longer silently reaches an OpenAI-compatible account through a mapping.

Manage this via the dashboard (Settings → Advanced → Force Account Model) or the API — see [api-http.md](api-http.md#get-apiconfigforce-account-model).

## Runtime Configuration API

Some configuration values can be updated at runtime through the HTTP API without restarting the server.

### Available Endpoints

#### Get Current Configuration
```http
GET /api/config
```

Response:
```json
{
  "lb_strategy": "session",
  "port": 8080,
  "sessionDurationMs": 18000000
}
```

Note: The API response uses camelCase (`sessionDurationMs`) while the configuration file uses snake_case (`session_duration_ms`).

#### Get Current Strategy
```http
GET /api/config/strategy
```

Example response (strategy field):
```json
{
  "strategy": "session"
}
```

The response also includes `strategySource`, describing the effective value's source and whether an environment override locks the setting.

#### Update Strategy
```http
POST /api/config/strategy
Content-Type: application/json

{
  "strategy": "session"
}
```

Response:
```json
{
  "success": true,
  "strategy": "session"
}
```

#### Get Available Strategies
```http
GET /api/strategies
```

Returns a JSON array of registered strategy names. See [available strategies](load-balancing.md#available-strategies) for the current values and [Drain ordering](load-balancing.md#drain-ordering) for reset, pressure, and owner-retention behavior.

### Runtime Update Behavior

- Strategy changes take effect immediately for new requests
- Existing sessions (for session strategy) are maintained until expiration
- Configuration file is automatically updated when changed via API
- Change events are emitted for monitoring and logging

## Example Configurations

### High Throughput Setup

Optimized for maximum request throughput with minimal overhead:

```json
{
  "lb_strategy": "session",
  "retry_attempts": 2,
  "retry_delay_ms": 500,
  "retry_backoff": 1.5,
  "session_duration_ms": 300000,
  "port": 8080
}
```

Environment variables:
```bash
export LB_STRATEGY=session
export RETRY_ATTEMPTS=2
export RETRY_DELAY_MS=500
export SESSION_DURATION_MS=300000  # 5 minutes
export LOG_LEVEL=WARN  # Reduce logging overhead
```

### Session Persistence Setup

Ideal for maintaining conversation context with Claude:

```json
{
  "lb_strategy": "session",
  "retry_attempts": 3,
  "retry_delay_ms": 1000,
  "retry_backoff": 2,
  "session_duration_ms": 21600000,
  "port": 8080
}
```

Environment variables:
```bash
export LB_STRATEGY=session
export SESSION_DURATION_MS=21600000  # 6 hours
export RETRY_ATTEMPTS=3
export LOG_LEVEL=INFO
```

### Development Setup

Configuration for local development and debugging:

```json
{
  "lb_strategy": "session",
  "retry_attempts": 5,
  "retry_delay_ms": 2000,
  "retry_backoff": 2,
  "session_duration_ms": 3600000,
  "port": 3000
}
```

Environment variables:
```bash
export PORT=3000
export LOG_LEVEL=DEBUG
export LOG_FORMAT=pretty
export HOV_ROUTER_DEBUG=1
export RETRY_ATTEMPTS=5
```

### Production Setup

Recommended configuration for production deployments:

```json
{
  "lb_strategy": "session",
  "retry_attempts": 3,
  "retry_delay_ms": 1000,
  "retry_backoff": 2,
  "session_duration_ms": 7200000,
  "port": 8080
}
```

Environment variables:
```bash
export LB_STRATEGY=session
export SESSION_DURATION_MS=7200000  # 2 hours
export LOG_LEVEL=INFO
export LOG_FORMAT=json
export CF_PRICING_OFFLINE=1  # Reduce external API calls
```

### Auto-Fallback Setup

Configuration for optimizing account usage with automatic fallback to higher priority accounts. **Note**: Auto-fallback is only available for Anthropic accounts.

```json
{
  "lb_strategy": "session",
  "retry_attempts": 3,
  "retry_delay_ms": 1000,
  "retry_backoff": 2,
  "session_duration_ms": 18000000,
  "port": 8080
}
```

**Setup Script for Auto-Fallback Configuration:**

```bash
#!/bin/bash
# Setup accounts with auto-fallback for optimal usage

# Add primary account with highest priority and auto-fallback enabled
hov-router --add-account primary-account --mode claude-oauth --priority 0

# Add secondary accounts with lower priorities
hov-router --add-account secondary-1 --mode claude-oauth --priority 10
hov-router --add-account secondary-2 --mode claude-oauth --priority 20

# Add backup account with lowest priority
hov-router --add-account backup --mode console --priority 50

# Enable auto-fallback on primary account (API call)
ACCOUNT_ID=$(hov-router --list | grep "primary-account" | jq -r '.id')
curl -X POST http://localhost:8080/api/accounts/$ACCOUNT_ID/auto-fallback \
  -H "Content-Type: application/json" \
  -d '{"enabled": 1}'

echo "Auto-fallback setup complete!"
echo "Primary account (priority 0): auto-fallback enabled"
echo "Secondary accounts (priorities 10, 20): standard usage"
echo "Backup account (priority 50): emergency fallback"
```

**Use Case Scenarios:**

1. **Cost Optimization**: Configure free accounts with auto-fallback to automatically use them when available:
   ```bash
   # Free account (priority 0) - auto-fallback enabled
   # Paid accounts (priorities 10+) - used when free account is rate limited
   ```

2. **Performance Prioritization**: Configure highest-priority accounts with auto-fallback:
   ```bash
   # High priority account (priority 0) - auto-fallback enabled for best performance
   # Medium priority account (priority 10) - fallback when high priority is rate limited
   # Low priority account (priority 20) - emergency backup
   ```

3. **Mixed Priority Strategy**: Combine different account priorities for optimal performance:
   ```bash
   # High priority account (priority 0) - auto-fallback enabled for maximum performance
   # Medium priority account (priority 10) - balanced performance and cost
   # Low priority account (priority 20) - cost-effective backup
   ```

**Monitoring Auto-Fallback:**

```bash
# Monitor logs for auto-fallback events
tail -f ~/.local/share/hov-router/logs/hov-router.log | grep "Auto-fallback"

# Check account status
curl http://localhost:8080/api/accounts | jq '.[] | {name, priority, autoFallbackEnabled, rateLimitStatus}'

# Real-time monitoring
watch -n 5 'curl -s http://localhost:8080/api/accounts | jq ".[] | select(.autoFallbackEnabled == true)"'
```

## Configuration Validation

### Automatic Validation

HoV Router performs validation on:

1. **Strategy names**: Must be one of the valid strategy options (validated by `isValidStrategy`)
2. **Numeric values**: Parsed and validated as integers/floats; the retry settings are held to their ranges (see the [options table](#complete-options-table))
3. **Port ranges**: Should be valid port numbers (1-65535)
4. **File permissions**: The config file holds credentials, so it is kept owner-only (`0600`) when it is loaded and saved. A config directory the server creates gets `0700`; an existing directory is left as it is. Neither is changed on Windows

### Validation Errors

Invalid configurations result in:

- **Strategy errors**: Throws error when setting via API, falls back to default strategy when loading
- **Parse errors**: Logged to console, uses default values
- **File errors**: Creates new config file with defaults
- **Invalid numeric values**: Falls back to default values

### Best Practices

1. **Test configuration changes**: Use the API to test strategy changes before updating files
2. **Monitor logs**: Check logs after configuration updates for validation errors
3. **Use environment variables**: For deployment-specific settings that shouldn't be committed
4. **Backup configurations**: Keep backups before major changes

## Migration Guide

### From Environment-Only Configuration

If migrating from environment variables to file-based configuration:

1. Create the configuration file:
   ```bash
   mkdir -p ~/.config/hov-router
   ```

2. Export current configuration:
   ```bash
   curl http://localhost:8080/api/config > ~/.config/hov-router/hov-router.json
   ```

3. Edit and format the file:
   ```bash
   jq '.' ~/.config/hov-router/hov-router.json > temp.json && mv temp.json ~/.config/hov-router/hov-router.json
   ```

### From Older Versions

#### Pre-1.0 to Current

1. **Configuration location**: Move from `~/.hov-router/config.json` to platform-specific paths
2. **Field naming**: Update any deprecated field names (none currently deprecated)
3. **Strategy names**: Use one of the supported lowercase values: `"session"`,
   `"least-used"`, `"session-affinity"`, or the opt-in
   `"session-drain-soonest"`.

### Configuration Backup

Always backup your configuration before upgrades:

```bash
cp ~/.config/hov-router/hov-router.json ~/.config/hov-router/hov-router.json.backup
```

### Rollback Procedure

If issues occur after configuration changes:

1. **Via API**: Revert strategy changes using the runtime API
2. **File restoration**: Restore from backup configuration file
3. **Environment override**: Use environment variables to override problematic settings

## Auto quality routing (removed)

The opt-in Auto quality lane was removed. [Auto quality lane removed](hov-router-migration.md#auto-quality-lane-removed) says what a client that still requests it now gets. A leftover `quality_routing_policy` in the config file, or a `HOV_ROUTER_QUALITY_ROUTING_POLICY_JSON` environment variable, configures nothing. It is not validated any more, so a policy that an older release refused no longer stops startup. The value stays in the config file when other settings are saved. Delete it whenever convenient.

## Troubleshooting

### Common Issues

1. **Configuration not loading**:
   - Check file permissions: `ls -la ~/.config/hov-router/`
   - Verify JSON syntax: `jq '.' ~/.config/hov-router/hov-router.json`
   - Check logs for parse errors

2. **Environment variables not working**:
   - Ensure variables are exported: `export VAR=value`
   - Check variable names match exactly (case-sensitive)
   - Verify no typos in variable names

3. **Runtime updates not persisting**:
   - Check file write permissions
   - Ensure configuration directory exists
   - Look for save errors in logs

### Debug Mode

Enable comprehensive debugging:

```bash
export HOV_ROUTER_DEBUG=1
export LOG_LEVEL=DEBUG
export LOG_FORMAT=json  # For structured logging
```

This provides detailed configuration loading information and operation logs.

#### Get Retention
```http
GET /api/config/retention
```

Response:
```json
{ "payloadDays": 7, "requestDays": 365 }
```

Note: Payload retention applies to request/response JSON payloads. Request metadata retention controls how long rows in the `requests` table are kept (affects analytics beyond the window).

#### Set Retention
```http
POST /api/config/retention
Content-Type: application/json

{ "payloadDays": 14, "requestDays": 180 }
```

Response: `204 No Content`

#### Manual Cleanup
```http
POST /api/maintenance/cleanup
```

Response:
```json
{ "removedRequests": 0, "removedPayloads": 123, "cutoffIso": "2025-08-20T12:34:56.000Z" }
```
