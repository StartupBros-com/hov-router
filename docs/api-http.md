# HoV Router HTTP API Documentation

## Quick Start

```bash
# Check health status
curl http://localhost:8080/health

# Proxy a request to Claude
curl -X POST http://localhost:8080/v1/messages \
  -H "Content-Type: application/json" \
  -H "anthropic-version: 2023-06-01" \
  -d '{
    "model": "claude-3-opus-20240229",
    "messages": [{"role": "user", "content": "Hello!"}],
    "max_tokens": 100
  }'

# List all accounts
curl http://localhost:8080/api/accounts

# View dashboard
open http://localhost:8080/dashboard
```

## Overview

HoV Router provides a RESTful HTTP API for managing accounts, monitoring usage, and proxying requests to Claude. The API runs on port 8080 by default and requires no authentication.

### Base URL

```
http://localhost:8080
```

### Content Type

All API responses are in JSON format with `Content-Type: application/json`.

## Endpoints

### Health Check

#### GET /health

Check the health status of the HoV Router service.

**HTTP status codes:**
- `200` — `status: "ok"` (routable accounts available)
- `503` — `status: "degraded"` (pool empty, accounts will recover) or `status: "unhealthy"` (runtime broken or no recovery)

**Response:**
```json
{
  "status": "ok",
  "accounts": 5,
  "timestamp": "2024-12-17T10:30:45.123Z",
  "strategy": "session",
  "pool": {
    "configured": 5,
    "routable": 3,
    "paused": 1,
    "rate_limited": 1,
    "next_available_at": "2024-12-17T11:00:00.000Z"
  },
  "tailscaleDashboardOrigin": null
}
```

`tailscaleDashboardOrigin` is the HTTPS origin the guard serves the dashboard on over Tailscale (`HOV_ROUTER_TAILSCALE_ORIGIN`, see [Tailscale dashboard login](tailscale-dashboard.md)), or `null` when that ingress is not configured. The dashboard's API key dialog links there. Like the rest of `/health` it needs no key, so anyone who can reach `/health` can read the hostname. Tailscale already publishes that name on a public certificate ledger when it issues the HTTPS certificate ([Enabling HTTPS](https://tailscale.com/kb/1153/enabling-https)).

**Status values:**
- `ok` — runtime healthy and at least one account is routable
- `degraded` — runtime healthy but pool is empty; `next_available_at` indicates when the first account recovers
- `unhealthy` — runtime broken, no accounts configured, or pool empty with no recovery time

**Optional: per-account detail**

Set `HEALTH_DETAIL_ENABLED=true` to enable the `?detail=1` parameter. When disabled (default), `?detail=1` is silently ignored — the full health response is still returned, just without `accounts_detail`:

```bash
curl http://localhost:8080/health?detail=1
```

```json
{
  "status": "ok",
  "pool": { ... },
  "accounts_detail": [
    { "name": "my-account", "status": "available", "rate_limited_until": null },
    { "name": "other", "status": "rate_limited", "rate_limited_until": 1734429600000 }
  ]
}
```

**Example:**
```bash
curl http://localhost:8080/health
```

**Upstream reachability**

`runtime.upstreamTransport` says, per account provider, whether this machine is getting answers from upstream. Any HTTP response counts as an answer, a 429 or 529 included. A failure is a fetch that rejected before any answer: DNS, connect, TLS, reset or header timeout. Fetches the client or router aborted count as neither. A provider is `unreachable` when its last `unreachableAfter` or more fetches all failed and the latest failure falls inside the window (about `windowMs`). It is `reachable` when an answer arrived inside the window. Otherwise it is `unknown`, usually because there was no recent traffic. Counters reset on restart.

```bash
curl -s http://localhost:8080/health | jq .runtime.upstreamTransport
```

```json
{
  "windowMs": 300000,
  "unreachableAfter": 5,
  "unreachable": ["anthropic"],
  "providers": {
    "anthropic": {
      "state": "unreachable",
      "responses": 0,
      "failures": 42,
      "consecutiveFailures": 381,
      "lastResponseAt": "2026-11-03T03:30:32.475Z",
      "lastFailureAt": "2026-11-03T04:16:30.000Z",
      "lastFailureCode": "ConnectionRefused"
    },
    "openai-compatible": { "state": "reachable", "responses": 26, "failures": 0, "...": "..." }
  }
}
```

The `status` field and the HTTP status ignore this block on purpose. The guard's readiness probe, `scripts/deploy-hov-router.sh` and `scripts/run-hov-router.sh` all require a 200 from `/health`, so letting a network outage turn it into a 503 would also block deploys and recycles of a router that is working. The dashboard's System Status shows a warning instead. Labels are provider names and the failure code is a short token, never a host or an error message.

**Retention job telemetry**

The response includes `runtime.storage.retention`, reporting the health of the hourly data-retention cleanup job (request/payload/usage-snapshot pruning). Use `lastSuccessAt` for dead-man alerting — if it stops advancing, the job has stalled or is failing silently:

```json
{
  "runtime": {
    "storage": {
      "retention": {
        "lastSuccessAt": "2024-12-17T10:30:45.123Z",
        "lastError": null,
        "lastErrorAt": null
      }
    }
  }
}
```

- `lastSuccessAt` — ISO timestamp of the last successful cleanup run (startup or hourly), or `null` if none has completed yet
- `lastError` — message from the most recent failure, or `null` if the last run succeeded (cleared on the next success)
- `lastErrorAt` — ISO timestamp of `lastError`, or `null`

**Full-disk state**

The router keeps serving and starting when its disk has no space left. `runtime.storage.fullDisk` says what it is doing without while that lasts. The `status` field and the HTTP status ignore this block, for the reason given under upstream reachability.

```json
{
  "runtime": {
    "storage": {
      "fullDisk": {
        "logFile": {
          "suspended": true,
          "dropped": 412,
          "failures": 3,
          "lastError": "ENOSPC",
          "lastErrorAt": "2026-11-14T23:20:50.000Z"
        },
        "startReserveArmed": false,
        "uncaughtErrors": { "count": 0, "lastError": null, "lastErrorAt": null }
      }
    }
  }
}
```

- `logFile` — the log file's state, or `null` when the process writes none. While `suspended` is true the file cannot be written and `dropped` counts the lines lost since it last worked; `failures` counts every failure since the process started. Console output (stdout and stderr) is not affected.
- `startReserveArmed` — whether the 64 KiB start reserve beside the database is whole, as of a check every 30 seconds; `null` before the first check. A start on a full disk can release it to open the database, once. `false` means the next start on a disk that is still full may fail. A start that fails for lack of space exits with status 28, and the managed stack runner then waits for space and tries again instead of giving up (see [systemd](systemd.md#restart-policy-best-practices)).
- `uncaughtErrors` — full-disk errors that nothing caught and the process survived. A `count` above zero means some write has no handling of its own, and is a defect to report. `null` means nothing is watching for them, which is the case until a start has finished.
- Each `lastError` in this block is an error code such as `ENOSPC` or `SQLITE_FULL`, or the error's name when it has no code. It is never the message, which can name a path; the message goes to stderr.

---

### Claude Proxy

#### /v1/* (All Methods)

Proxy requests to Claude API. All requests to paths starting with `/v1/` are forwarded to Claude using the configured load balancing strategy. This includes POST, GET, and any other HTTP methods that Claude's API supports.

**Supported Endpoints:**
- `POST /v1/messages` - Native Anthropic messages endpoint
- `POST /v1/responses` - OpenAI Responses API compatibility endpoint (translated to `/v1/messages`)
- `POST /v1/responses/compact` - Compact Responses API compatibility endpoint (translated to `/v1/messages`)
- `POST /v1/complete` - Text completion (legacy)
- Any other Claude API v1 endpoint

**Codex CLI as a Client:**
Codex CLI (and other OpenAI Responses API clients) can target HoV Router directly. Requests to `/v1/responses` and `/v1/responses/compact` are intercepted before the normal proxy and translated to Anthropic `/v1/messages` internally, then routed through the account pool like any other request. See the [client reference](reference.md#codex-cli-as-a-client) for configuration details.

Note: this is distinct from the `codex` *provider*, which routes requests outbound to OpenAI's Codex endpoint.

**Known Limitations (`/v1/responses`):**
- `previous_response_id` is accepted but ignored — HoV Router is stateless and does not store prior responses. Codex uses this field only over WebSocket (which the router does not implement); for regular HTTP requests Codex always sends the full conversation history in `input`, so this field has no effect.
- Built-in tool types (`web_search_preview`, `code_interpreter`, `file_search`) are silently skipped; only `type: "function"` tools are forwarded to Anthropic.

**Note:** `GET /v1/models` is proxied through to Claude like any other `/v1/*` request. A successful response (from a console/API-key account) is also passively captured into HoV Router's own model catalog cache — see [Model Catalog](#model-catalog) below for the read endpoint (`GET /api/models`) and how the catalog is kept up to date.

**Headers:**
- All standard Claude API headers are supported
- `Authorization` header is managed by HoV Router (no need to provide)

**Request Body:**
Same as Claude API requirements for the specific endpoint.

**Response:**
Proxied response from Claude API, including streaming responses.

**Automatic Failover:**
If a request fails or an account is rate limited, HoV Router automatically retries with the next available account according to the configured load balancing strategy. This ensures high availability and reliability.

**Example:**
```bash
curl -X POST http://localhost:8080/v1/messages \
  -H "Content-Type: application/json" \
  -H "anthropic-version: 2023-06-01" \
  -d '{
    "model": "claude-3-opus-20240229",
    "messages": [{"role": "user", "content": "Hello!"}],
    "max_tokens": 100
  }'
```

---

### Account Management

#### GET /api/accounts

List all configured accounts with their current status.

**Response:**
```json
[
  {
    "id": "uuid-here",
    "name": "account1",
    "provider": "anthropic",
    "requestCount": 150,
    "totalRequests": 1500,
    "lastUsed": "2024-12-17T10:25:30.123Z",
    "created": "2024-12-01T08:00:00.000Z",
    "priority": 50,
    "paused": false,
    "tokenStatus": "valid",
    "rateLimitStatus": "allowed_warning (5m)",
    "rateLimitReset": "2024-12-17T10:30:00.000Z",
    "rateLimitRemaining": 100,
    "sessionInfo": "Session: 25 requests",
    "autoFallbackEnabled": false
  }
]
```

**Example:**
```bash
curl http://localhost:8080/api/accounts
```

**Extra usage (Claude logins only).** Each account whose provider is `anthropic` also carries three fields. Accounts of other providers carry none of them.

```json
{
  "autoPauseOnOverageEnabled": true,
  "extraUsage": { "state": "on", "readingAt": 1797000000000 },
  "extraUsageHolds": [
    {
      "windowKey": "seven_day_opus",
      "scope": "family",
      "modelFamily": "opus",
      "resetsAtMs": 1797300000000,
      "startedAt": 1796990000000
    }
  ],
  "extraUsageBilledHold": null
}
```

- `extraUsage.state` is the login's extra-usage setting at Anthropic, read from its cached usage reading: `spend.enabled`, or `extra_usage.is_enabled` when the reading has no `spend`. `unknown` means there is no cached reading, the reading is older than 3 minutes, or Anthropic reported off with a `disabled_reason` the router does not map. Do not treat `unknown` as off. `readingAt` is when the cached reading was taken (milliseconds), or `null` when there is none.
- `extraUsageHolds` lists the holds from usage readings and response headers that stop the router sending this login a request Anthropic would bill as extra usage. A hold with `scope` `"account"` comes from a spent `five_hour` or `seven_day` limit and covers every model. A hold with `scope` `"family"` comes from a spent weekly per-model limit and covers the models of `modelFamily`. A hold ends at `resetsAtMs`, and only holds whose reset is still ahead are listed. The list is empty while the switch (`autoPauseOnOverageEnabled`) is off.
- `extraUsageBilledHold` is set while the switch is on and the login is paused because a response was billed to extra usage (`pauseReason` `"overage"`); otherwise it is `null`. `billedAt` is when that response arrived and `family` its model family. Both are `null` for a pause from before the router recorded them.

---

### Session Account

#### GET /api/sessions/:sessionId/account

Return the HoV Router account that most recently served a given Claude Code
session, along with its usage-toward-limit and rate-limit/paused/throttled state.
This is the read endpoint the local status-line script polls to render a per-chat
account badge.

`sessionId` is the value of the `X-Claude-Code-Session-Id` request header that
Claude Code sends (CLI ≥ v2.1.86), which is the same `session_id` the status line
receives on stdin. The proxy records the serving account per session in memory as
requests flow through; the association is short-lived (5h TTL) and is not
persisted to the database.

This endpoint is **exempt from API-key authentication**: the caller is a local
status-line script with no credential store, and the payload is coarse
operational state (account name plus usage/health) with no secrets.

Ordinary account routing and implicit Codex routing include the account's existing
`id` field. Implicit Codex routes have no registered picker model, so they omit
`profileModelId`; their physical model is available in `upstreamModel`. When an
operator model-route profile served the request, the response omits that raw account UUID
and instead includes the public picker model id in `profileModelId` (for example,
`claude-bccf-route-pro-primary-sol`). This distinct field is display provenance,
not an account id that can be reused with the force-account header.

**Response — known session (200):**
```json
{
  "success": true,
  "data": {
    "status": "known",
    "account": {
      "id": "uuid-here",
      "name": "account1",
      "provider": "anthropic",
      "paused": false,
      "usageUtilization": 42,
      "usageWindow": "five_hour",
      "usageResetMs": 1765000000000,
      "windows": [
        { "window": "five_hour", "utilization": 42, "resetMs": 1765000000000 },
        { "window": "seven_day", "utilization": 61, "resetMs": 1765400000000 }
      ],
      "rateLimitStatus": "OK",
      "rateLimitedUntil": null,
      "rateLimitReset": null,
      "usageThrottledUntil": null,
      "usageThrottledWindows": []
    }
  }
}
```

**Response — known model-route profile session (200):**
```json
{
  "success": true,
  "data": {
    "status": "known",
    "account": {
      "profileModelId": "claude-bccf-route-pro-primary-sol",
      "name": "account1",
      "provider": "anthropic",
      "paused": false,
      "usageUtilization": 42,
      "usageWindow": "five_hour",
      "usageResetMs": 1765000000000,
      "windows": [],
      "rateLimitStatus": "OK",
      "rateLimitedUntil": null,
      "rateLimitReset": null,
      "usageThrottledUntil": null,
      "usageThrottledWindows": []
    }
  }
}
```

**Response — unknown session (200):**
```json
{
  "success": true,
  "data": { "status": "unknown" }
}
```

`windows` lists **all** of the account's active limit windows, each with its own
utilization and reset, so a caller can show them independently (an account can be
at its 5-hour limit while well under its 7-day weekly). It adapts to the account:
two entries for Anthropic (`five_hour` + `seven_day`), one for single-window
providers (e.g. Grok's `credits`), and an empty array when the account reports no
usage data (e.g. Codex during a no-limit promotion). `usageUtilization` /
`usageWindow` / `usageResetMs` remain the single representative (worst) window.

`status` is `"unknown"` when no association exists for the session id (a fresh
chat that has issued no request, a proxy restart that cleared the in-memory map,
a client that sends no session header, or a mapping that points at a
since-deleted account). It is never an error shape, so a caller can parse a
single response shape. An empty or whitespace session id segment returns `400`.

**Example:**
```bash
curl http://localhost:8080/api/sessions/abc123-session-id/account
```

---

### OAuth Flow

#### POST /api/oauth/init

Initialize OAuth flow for adding a new account.

**Request:**
```json
{
  "name": "myaccount",
  "mode": "claude-oauth",  // "claude-oauth" or "console" (default: "claude-oauth")
  "priority": 50  // 0-100, lower value = higher priority (optional, defaults: 0)
}
```

**Response:**
```json
{
  "success": true,
  "authUrl": "https://console.anthropic.com/oauth/authorize?...",
  "sessionId": "uuid-here",
  "step": "authorize"
}
```

**Example:**
```bash
curl -X POST http://localhost:8080/api/oauth/init \
  -H "Content-Type: application/json" \
  -d '{"name": "myaccount", "mode": "claude-oauth"}'
```

#### POST /api/oauth/callback

Complete OAuth flow after user authorization.

**Request:**
```json
{
  "sessionId": "uuid-from-init-response",
  "code": "authorization-code-from-oauth"
}
```

**Response:**
```json
{
  "success": true,
  "message": "Account 'myaccount' added successfully!",
  "mode": "Claude CLI",
  "priority": 50
}
```

**Example:**
```bash
curl -X POST http://localhost:8080/api/oauth/callback \
  -H "Content-Type: application/json" \
  -d '{"sessionId": "uuid-here", "code": "auth-code"}'
```

---

### Account Management

#### DELETE /api/accounts/:accountId

Remove an account. Requires confirmation.

**Request:**
```json
{
  "confirm": "account-name"
}
```

**Response:**
```json
{
  "success": true,
  "message": "Account 'account-name' removed successfully"
}
```

**Example:**
```bash
curl -X DELETE http://localhost:8080/api/accounts/uuid-here \
  -H "Content-Type: application/json" \
  -d '{"confirm": "myaccount"}'
```


#### POST /api/accounts/:accountId/priority

Update account priority. Lower priority values increase the likelihood of the account being selected by the load balancer.

**Request:**
```json
{
  "priority": 75  // 0-100, lower value = higher priority
}
```

**Response:**
```json
{
  "success": true,
  "priority": 75
}
```

**Example:**
```bash
curl -X POST http://localhost:8080/api/accounts/uuid-here/priority \
  -H "Content-Type: application/json" \
  -d '{"priority": 75}'
```

**How Priorities Work:**
- Priority values range from 0 to 100
- Lower values indicate higher priority in load balancing
- Priority is optional and defaults to 0 (highest priority) if not specified
- Priority affects both primary account selection and fallback order
- Changes take effect immediately without restarting the server

#### POST /api/accounts/:accountId/auto-fallback

Enable or disable auto-fallback for an account. When enabled, the system will automatically switch back to this account when its usage window resets and it has higher priority than the currently active account.

**Important**: Auto-fallback is available for `anthropic`, `codex`, and `zai` accounts because they expose the reset telemetry used by the scheduler. Attempts to enable auto-fallback on other providers will result in an error.

**Request:**
```json
{
  "enabled": 1  // 1 to enable, 0 to disable
}
```

**Response:**
```json
{
  "success": true,
  "message": "Auto-fallback enabled for account 'myaccount'",
  "autoFallbackEnabled": true
}
```

**Example:**
```bash
# Enable auto-fallback
curl -X POST http://localhost:8080/api/accounts/uuid-here/auto-fallback \
  -H "Content-Type: application/json" \
  -d '{"enabled": 1}'

# Disable auto-fallback
curl -X POST http://localhost:8080/api/accounts/uuid-here/auto-fallback \
  -H "Content-Type: application/json" \
  -d '{"enabled": 0}'
```

**How Auto-Fallback Works:**
- Auto-fallback is a per-account setting that defaults to disabled
- When enabled, the system monitors the account's API rate limit reset time
- If the account becomes available (usage window resets) and has higher priority than the current active account, the system automatically switches to it
- The system logs when auto-fallback is triggered for transparency
- Only accounts that are not paused and not currently rate limited will be considered for auto-fallback

**Use Cases:**
- **Primary Account Recovery**: Automatically switch back to your main account as soon as its rate limit window resets
- **Cost Optimization**: Prioritize lower-cost accounts when they become available
- **Performance Management**: Automatically use higher-performance accounts when they're ready
- **Tiered Access**: Ensure priority accounts get used first when available

#### POST /api/accounts/:accountId/codex-credit-drain

Enable or disable credit drain for a Codex account. When enabled, HoV Router keeps routing to the account after its five-hour or weekly subscription window reaches 100%, so OpenAI serves the requests from purchased credits. **This spends real credits.** The default is off.

Routing honors the flag only while fresh, poll-verified credit evidence exists (the usage poll reports `has_credits` or `unlimited`; a bare balance does not count). With no fresh evidence the account behaves as if the flag were off. Codex accounts only; other providers get `400`, unknown accounts `404`.

**Request Body:**
```json
{ "enabled": 1 }
```
`enabled` must be `0` or `1`.

**Response:**
```json
{
  "success": true,
  "message": "Credit drain enabled for account 'name'",
  "codexCreditDrainEnabled": true
}
```

`GET /api/accounts` returns `codexCreditDrainEnabled` (the setting) and `codexCreditDrainActive` (the setting AND fresh credit evidence, i.e. currently in effect). `codexCreditDrainServing` is true only while the account is active AND an account-wide plan window (`five_hour`/`seven_day`) is spent, i.e. requests are being served from purchased credits right now. While active, a spent window is not reported as `usage_exhausted` or throttled, and `/health` counts the account as routable.

#### POST /api/accounts/:accountId/auto-pause-on-overage

Turn the extra-usage switch on or off for a Claude login. The route and the `autoPauseOnOverageEnabled` field keep their original names so existing clients keep working. `anthropic` accounts only; other providers get `400`, unknown accounts `404`. The router never changes the extra-usage setting at Anthropic, and this route contacts nothing.

While the switch is on, the router does not send the login a request for a model a hold covers (`extraUsageHolds` and `extraUsageBilledHold` under [`GET /api/accounts`](#get-apiaccounts)):

- A usage reading that shows a limit spent holds the models that limit covers until its reset.
- Response headers that report the login's five-hour or weekly limit full hold every model until its reset, without waiting for the next usage reading. Headers never lift a pause for billed extra usage; only a usage reading does, and a reset further off than its window is long holds nothing.
- A response Anthropic bills to extra usage pauses the login with `pauseReason` `"overage"`.

Turning the switch on also holds the limits that a cached reading no older than 3 minutes already shows spent; an older reading, or none, starts no hold until the next poll. Turning it off clears the holds and ends an `"overage"` pause; a pause for any other reason stays. Posting the value already stored changes nothing.

**Request Body:**
```json
{ "enabled": 1 }
```
`enabled` must be `0` or `1`.

**Response:**
```json
{
  "success": true,
  "message": "Auto-pause on overage enabled for account 'name'",
  "autoPauseOnOverageEnabled": true
}
```

#### POST /api/accounts/:accountId/refresh-usage

Fetch a fresh usage reading for an `anthropic`, `codex` or `xai` account now instead of waiting for the next poll. Other providers get `400`, unknown accounts `404`, and an account with no tokens `400`.

For an Anthropic or xAI login the route restarts its usage poll, which first drops the cached reading and the per-model refusal markers, then waits for the poll's first fetch. Until a new reading arrives, a Claude login's `extraUsage.state` reads `unknown`.

**Response (Anthropic or xAI):**
```json
{
  "success": true,
  "message": "Usage refreshed for account 'name'.",
  "pollingRestarted": true,
  "cacheRefreshed": true
}
```

- `pollingRestarted`: the usage poll was restarted.
- `cacheRefreshed`: the first fetch finished and the cached reading is new. When it is `false`, `message` says why: the usage endpoint asked the router to wait (with the time), or the fetch did not finish and usage updates on the next poll.

A Codex account replies with `success`, `message` and `pollingRestarted: false`, and no `cacheRefreshed`.

#### Banked resets (Codex)

OpenAI grants ChatGPT accounts banked rate-limit resets that can be redeemed later. HoV Router reads the reset counts from each Codex usage poll and reads the per-credit list only when the counts change or the stored list is stale. Reading never spends a reset.

`GET /api/accounts` adds `bankedResets` to every Codex account. Other providers carry no such field. If the router cannot read its stored reset data, the accounts list still returns and the field is left off every account for that response.

```json
{
  "tracked": true,
  "availableCount": 2,
  "applicableCount": 2,
  "soonestExpiresAt": 1795996800000,
  "doesNotExpire": false,
  "appliesNow": true,
  "stale": false,
  "observedAt": 1793660000000
}
```

`bankedResets` also carries `lastAutomaticUse`: the account's latest request that [automatic use](#post-apiaccountsaccountidcodex-auto-redeem) opened, or `null` if it never opened one. A request a person opened never appears here.

```json
{
  "requestId": "3f2b8c1e-7a4d-4b9e-9c21-5d6e7f8a9b0c",
  "state": "done",
  "outcome": "reset",
  "requestedAt": 1793660000000,
  "completedAt": 1793660001200,
  "attempts": 1
}
```

`state` is `pending`, `unknown` or `retryable` while the request is open, and `done`, `refused` or `abandoned` once closed. `attempts` counts sends so far; the switch stops resending after 3.

- `availableCount` is OpenAI's count of banked resets, not the length of the credit list.
- `applicableCount` is OpenAI's `applicable_available_count`, passed through as reported, and `appliesNow` is true when it is above zero. Neither gates a redemption, and the dashboard shows neither: the Codex CLI never reads the field, and the router, like it, sends a redemption whenever a fresh count shows a reset held. On 2026-11-10 one account at its weekly limit read `applicableCount` 0, and a redemption still reset its windows.
- `soonestExpiresAt` is the earliest future expiry among listed, available resets, in epoch milliseconds. `doesNotExpire` is true only if a positive balance has at least one eligible listed reset and none of those resets has an expiry. For new redemptions Router picks the earliest future expiry, then non-expiring credits, breaking ties by ID. If no eligible ID is listed, a fresh positive count still permits a request without a credit ID. Retries reuse the original selection.
- `stale` is true when the count is more than 10 minutes old, when the latest poll lacked a valid `available_count`, or when list reads have failed for more than 12 hours. An incomplete poll keeps the same login's last good count and `observedAt`. Both are null before the first valid count. An explicit zero is a valid reading.
- `tracked` is false for a custom-endpoint Codex account, which does not report resets. Its values are null and it is never stale.

#### GET /api/reset-advisories

Read-only, same access rules as `/api/accounts`, `Cache-Control: no-store`. Returns cached [Codex announcements](reset-advisories.md) and local weekly observations. Requests never trigger a refresh, a file read or a provider call. The configured path, publisher URL, pin and login hashes are not returned.

- `{"status":"disabled","advisories":[]}` is the default. `unavailable` means no usable snapshot (including missing input or expired data).
- `current` and `stale` include `source` (`file` or `signed`), `issuedAt`, `validUntil` and the unexpired `advisories` from the last accepted snapshot. `stale` means a refresh failed. An empty current set is a successful withdrawal. Clients must honor both `validUntil` and each `expiresAt`, even offline. Never treat `expectedAt` as an account refill.
- `observations` is local only. Each row has `advisoryId`, `accountId`, `observedAt` (epoch milliseconds or `null`) and `status` (`early`, `possible_redemption`, `scheduled`, `unchanged`, or `unknown`). Missing rows are not evidence of a reset or of unchanged usage. Earlier servers omit `source` and `observations`.

#### GET /api/banked-resets

Fleet summary of banked Codex resets. Requires the same authentication as the other `/api` routes (`401` while an API key is active and the caller is unauthenticated).

```json
{
  "totalAvailable": 5,
  "hasKnownBalance": true,
  "soonestExpiresAt": 1795996800000,
  "appliesNow": [
    { "accountId": "uuid-here", "accountName": "codex-pro-1", "applicableCount": 2, "stale": false }
  ],
  "anyStale": false,
  "trackedAccounts": 3
}
```

`totalAvailable` counts each ChatGPT account once, from its freshest observation, so two router accounts signed in to one ChatGPT account are not double counted. `hasKnownBalance` is false when there is no valid count to sum, so a total of zero is not evidence that none are held. `soonestExpiresAt` is the earliest future expiry from those same observations. `appliesNow` lists every account whose `applicableCount` is above zero; the dashboard does not show it. `anyStale` is true when any tracked account is stale, so the total may include old values. Neither route returns the ChatGPT account id or anything derived from it.

#### POST /api/accounts/:accountId/codex-auto-redeem

Turn automatic use of banked resets on or off for a Codex subscription account. **A spent reset cannot be given back.** The default is off. Requires the same authentication as the other `/api` routes. Codex subscription accounts only: other providers and Codex accounts on a custom endpoint get `400`, unknown accounts `404`. The request must be sent as `Content-Type: application/json`; anything else gets `415`.

**Request Body:**
```json
{ "enabled": 1 }
```
`enabled` must be `0` or `1`. Send `{"enabled": 1, "waitForRefill": 1}` to [wait for announced refills](reset-advisories.md#wait-before-automatic-use). Send `{"enabled": 1, "onDemand": 1}` to require an actual quota-blocked request. The two optional flags must be numeric `0` or `1`; at most one can be `1`, and only when enabled. Both absent or zero selects immediate use. Disabling clears the choice. Invalid choices return `400` without changing settings.

**Response:**
```json
{
  "success": true,
  "message": "Automatic use of banked resets turned on for account 'name'",
  "codexAutoRedeemEnabled": true,
  "codexAutoRedeemWaitForRefill": false,
  "codexAutoRedeemOnDemand": false
}
```

`GET /api/accounts` returns `codexAutoRedeemEnabled`, `codexAutoRedeemWaitForRefill`, `codexAutoRedeemOnDemand` (booleans) and `bankedResets.lastAutomaticUse` (see [Banked resets](#banked-resets-codex)). During a wait, `bankedResets.automaticWaitUntil` is the last poll's deadline in epoch milliseconds. It is not a scheduled request. Check that the desired preference is present in the response before enabling. Older servers may ignore an unsupported field and enable immediate use instead.

**When it uses a reset.** After each Codex usage poll (about every 90 seconds) the router checks the account. When the selected policy allows it and the weekly window (`seven_day`) reads 100% or more, it sends one redemption through the same path as [`redeem-reset`](#post-apiaccountsaccountidredeem-reset). A full 5-hour window alone never triggers it. Active purchased-credit drain bypasses waiting in the announcement policy. It does not establish unmet quota demand.

**When it does not.** Nothing is sent when:

- the weekly window resets on its own within one hour, or its reset time is unknown;
- the account is paused, for any reason;
- the account is not a Codex subscription account;
- the counts are stale, or no banked reset is held. These are the same `counts_stale` and `none_held` checks as `redeem-reset`. Nothing is recorded; the router writes one debug log line;
- a request a person opened is still open on the account;
- another poll is already handling the same ChatGPT login.

It also holds back under the per-login wait and the resend limit below.

**One at a time per ChatGPT login.** Router accounts signed in to the same ChatGPT account share one guard. After any redemption on that login, manual or automatic, no automatic request opens until a usage poll fetched after that request shows the weekly window below 100%. OpenAI has kept reporting 100% for a while after a real reset, so a full reading alone is never taken as proof that the last reset failed. The full reading that triggers a request must itself have been fetched after the latest request on that login and after the room reading that released it, so a poll that went out before a reset the router sent and finished late cannot spend another one. The guard sees only redemptions made through the router: a reset used in the Codex CLI leaves no record, so a poll fetched before it can still read the window full afterwards. Only a reading of the same login counts as room: a room reading from a router account that has since signed in to another ChatGPT login does not release a request made on the old one. That account is then judged by its new login, and while its token names no login, every earlier request of its own holds it.

**Resends.** An automatic request that has no answer yet (`pending`, `unknown` or `retryable`) is resent with the same request id on later full polls, 3 attempts in all, the first send included. A resend follows the same guard: the full poll must have been fetched after the request's last attempt, and after every other request on the login and the room reading that released it. After the third, the request stays open and automatic use on that account waits until a person resends it from the Use reset dialog (or sends `redeem-reset` with the open request id). A request a person opened is never touched by the switch.

Only a full poll resends. If the next poll reads room, or the switch is off, an open automatic request waits unsent until the weekly window fills again or a person resends it. A poll that reads room is no proof the request was never applied, so the router does not resend it then. If OpenAI had in fact applied it, the later resend spends nothing (the request id is the same), and the switch then waits for room again, so that later full window gets no automatic reset. Resending an open request from Use reset settles it sooner. While an automatic request is unanswered, the dashboard keeps Use reset available on that account, even with no resets held or a stale count, and the dialog sends that same request again rather than a new one.

Turning the switch off stops new automatic requests. It never undoes a request already sent.

**Errors** carry `{ "error": "..." }`:

| Status | Meaning |
|---|---|
| `400` | `enabled` is missing or not `0` or `1`, the body is not JSON, or the account is not a Codex subscription account |
| `404` | Unknown account |
| `415` | The body was not sent as `application/json` |

**Example:**
```bash
curl -X POST http://localhost:8080/api/accounts/uuid-here/codex-auto-redeem \
  -H "Content-Type: application/json" \
  -H "x-api-key: $API_KEY" \
  -d '{"enabled": 1}'
```

#### POST /api/accounts/:accountId/redeem-reset

Spend one banked reset on a Codex subscription account. **A spent reset cannot be given back.** The router redeems on its own only for an account whose [`codex-auto-redeem`](#post-apiaccountsaccountidcodex-auto-redeem) switch is on; otherwise only this request does, and the dashboard sends it only after the operator confirms. A paused account may redeem. Requires the same authentication as the other `/api` routes.

The request must be sent as `Content-Type: application/json`; anything else gets `415`. A cross-site page can send that content type only after a CORS preflight, which this server never answers.

**Request Body:**
```json
{ "requestId": "3f2b8c1e-7a4d-4b9e-9c21-5d6e7f8a9b0c" }
```

`requestId` is a UUID v4. Mint one when the confirmation opens and send the same id on every retry of that confirmation; the server stores it in lower case. The server records the id before it calls OpenAI and sends it to OpenAI as the redemption's request id, so a retry with the same id never spends a second reset.

**Response (200):**
```json
{
  "requestId": "3f2b8c1e-7a4d-4b9e-9c21-5d6e7f8a9b0c",
  "accountId": "uuid-here",
  "state": "done",
  "outcome": "reset",
  "windowsReset": 2,
  "spend": "spent",
  "availableBefore": 2,
  "availableAfter": 1,
  "requestedAt": 1793660000000,
  "completedAt": 1793660001200
}
```

The body is built from the stored record; nothing OpenAI sends back is passed through. The router picks the credit to spend: the soonest-expiring one, with resets that never expire last. A retry reuses that credit.

| OpenAI answers | `state` | `outcome` |
|---|---|---|
| 200 `reset` | `done` | `reset` |
| 200 `already_redeemed` | `done` | `already_redeemed`: an earlier attempt with this id was applied |
| 200 `nothing_to_reset` | `done` | `nothing_to_reset` |
| 200 `no_credit` | `done` | `no_credit` |
| 200 with any other code, 5xx, timeout or network error | `unknown` | `unclear`: retrying with the same id is safe |
| 401 or 429 | `retryable` | `retry`: after a 401 the router refreshes the account's token, so the next attempt sends a new one |
| 403 or another 4xx | `refused` | `refused`: use `/usage` and Redeem reset in the Codex CLI instead |

If the server cannot record OpenAI's answer, it replies `200` with `state` `pending` and `outcome` `unclear`. The record stays open, so the same id is resent once it is 60 seconds old.

A request still open when two router accounts are merged is closed as `abandoned`, with outcome `abandoned`: whether it spent a reset is unknown.

The server stores which ChatGPT account the account's token named when the request was recorded, as a hash. Every attempt, first or retry, is sent only while the token still names that ChatGPT account. If the account was signed in to a different ChatGPT account in between, nothing is sent: the request is closed as `abandoned` with outcome `account_changed`, and the server replies `200`. Confirm again with a new id to spend a reset on the account it now signs in to.

After `reset` or `already_redeemed`, when the usage read that follows shows the account has room, the server lifts any rate-limit cooldown it recorded before the attempt, so routing uses the account again without waiting for the old reset time. A limit recorded after the attempt stays, and a paused account stays paused.

`spend` is set once `state` is `done`, and judged from OpenAI's reset count rather than the reply. The server stores the count before the call and reads it again from a usage read that starts after the call:

- `spent`: the count fell.
- `not_spent`: the count held after `nothing_to_reset` or `no_credit`.
- `not_confirmed`: no fresh count arrived, or the count held after `reset` or `already_redeemed` and may not show the spend yet.

**How a request is answered** (the first matching row wins):

| The server finds | It answers |
|---|---|
| A record for this id that is `done`, `refused` or `abandoned` | `200` with the stored outcome; nothing is sent |
| A record for this id that is `pending` and under 60 seconds old | `409 in_progress` |
| A record for this id that is `pending` and older, `unknown` or `retryable` | Resends the same id and credit, whatever the counts now say, unless the account now signs in to a different ChatGPT account |
| A different id still open on this account | `409 open_request` with `openRequestId`; retry with that id |
| Counts more than 10 minutes old, or a fresh count of zero or unknown resets held | `409 counts_stale` or `409 none_held`; nothing is sent |
| Otherwise | Records the id as `pending`, then calls OpenAI |

**Errors** carry `{ "error": "...", "reason": "..." }`:

| Status | `reason` | Meaning |
|---|---|---|
| `400` | `invalid_request` | The body has no UUID v4 `requestId` |
| `400` | `not_codex` | Not a Codex subscription account (other providers and custom endpoints hold no banked resets) |
| `404` | `account_not_found` | Unknown account |
| `409` | `in_progress` | This id is being sent right now; `requestId` names it |
| `409` | `open_request` | Another id is open on this account; `openRequestId` names it |
| `409` | `none_held` | A fresh count shows no banked reset held on this account |
| `409` | `counts_stale` | The counts are too old to rely on; refresh usage and try again |
| `409` | `request_conflict` | This id was already used for another account |
| `415` | `unsupported_media_type` | The body was not sent as `application/json` |
| `503` | `not_sent` | Nothing reached OpenAI (no running proxy could take the request, or no valid token); retry with the same id |
| `500` | none | An unexpected failure; the request may have reached OpenAI. Retrying with the same id is safe |

**Example:**
```bash
curl -X POST http://localhost:8080/api/accounts/uuid-here/redeem-reset \
  -H "Content-Type: application/json" \
  -H "x-api-key: $API_KEY" \
  -d "{\"requestId\": \"$(uuidgen | tr 'A-Z' 'a-z')\"}"
```

#### POST /api/accounts/:accountId/public-value

Publish or unpublish an account on the public subscription value feed (`GET /api/public/subscription-value`) when the server runs with `HOV_ROUTER_PUBLIC_SUBSCRIPTIONS=accounts`. Requires admin authentication like other account routes (`401` while an API key is active and the caller is unauthenticated). The default is unpublished. The feed answers `schemaVersion: 2`; its shape is in [docs/reference.md](reference.md#optional-public-subscription-value-feed).

**Request Body:**
```json
{ "enabled": true, "label": "Max #1", "plan": "claude-max" }
```
`enabled` must be a boolean. `label` is a string, required when publishing unless the account already has a stored label (it is reused). The label is public and must not contain the account name or ID (case-insensitive), must satisfy the feed label rules, and must be unique among other published accounts (case-insensitive). The label is kept when unpublishing. `plan` is optional: a plan catalog key (`claude-pro`, `claude-max`, `claude-ultra` for Anthropic accounts; `chatgpt-pro-100`, `chatgpt-pro-200`, `chatgpt-pro-500` for Codex accounts) or `null` to clear it; when absent the stored plan is kept. It is written in the same update as the label, and unpublishing keeps it. The feed sends the plan's object as each subscription's `plan`.

**Response:**
```json
{
  "success": true,
  "publicValueEnabled": true,
  "publicValueLabel": "Max #1",
  "publicValuePlan": "claude-max"
}
```

Errors: `404` unknown account; `400` for malformed JSON or body, a non-boolean `enabled`, a `plan` that is neither a string nor `null`, an unknown plan key, a plan that belongs to another provider than the account's, a non-string or invalid `label`, a label containing the account name or ID, a missing label on publish, a duplicate label, or a 17th published account (limit 16). A refused request changes nothing, including when a concurrent writer takes the last slot or the same label between the check and the write: the database write itself enforces the cap and label uniqueness and the request fails with `400`. An unpublish takes effect on the next feed request in the process that handled the write, and within 5 seconds in any other process sharing the database (which the single-instance-per-database deployment model does not support anyway). The public `id` is generated server-side and is never returned by admin routes.

`GET /api/accounts` returns `publicValueEnabled`, `publicValueLabel` and `publicValuePlan` (the stored plan key or `null`) for every account.

#### POST /api/accounts/:accountId/renewal

Set or clear the date an account's subscription renews, for display (for example, to cancel a subscription before it renews). Routing never reads it. Requires admin authentication like other account routes.

**Request Body:**
```json
{ "date": "2026-08-18", "interval": "monthly" }
```
`date` is required: a real calendar date written `YYYY-MM-DD`, past or future, or `null` to clear the date and its interval. `interval` is optional, `monthly` or `yearly`; when absent the stored interval is kept, or `monthly` when none is stored. The date repeats every interval: the dashboard and `--list` show the next renewal on or after today, in the viewer's time zone, keeping the original day of the month where it exists (a renewal on the 31st falls on the last day of shorter months).

**Response:**
```json
{ "success": true, "renewalDate": "2026-08-18", "renewalInterval": "monthly" }
```

Errors: `404` unknown account; `400` for malformed JSON or body, a missing `date`, a date that is not a real `YYYY-MM-DD` date (a bare day such as `"18"`, `2026-02-30`, or a timestamp), or an unknown `interval`. A refused request changes nothing.

`GET /api/accounts` returns `renewalDate`, `renewalInterval` and `subscriptionActiveUntil` for every account. `subscriptionActiveUntil` is the paid-period end (Unix ms) that a Codex account's ChatGPT sign-in token reported. It is captured at sign-in and on each token refresh, but the claim is fixed when the account signs in, so once it passes the dashboard rolls it forward monthly and marks it as estimated. A hand-set `renewalDate` always takes precedence. Anthropic and other providers report no renewal date, so theirs is set by hand.

#### Creating an account paused

Every API-key account-create route (`POST /api/accounts/<provider>` for `zai`, `openai-compatible`, `vertex-ai`, `minimax`, `deepseek`, `nanogpt`, `anthropic-compatible`, `meta`, `ollama`, `ollama-cloud`, `bedrock`, `kilo`, `alibaba-coding-plan` and `openrouter`) accepts an optional boolean `paused`. With `"paused": true` the row is inserted already paused (`paused = 1`, `pause_reason = 'manual'`), so it takes no pool request before you resume it or mark its route profile exclusive. Omitted means unpaused. A value that is not a boolean (`"maybe"`) is rejected with 400; as elsewhere, the strings `"true"`, `"1"`, `"yes"`, `"false"`, `"0"` and `"no"` are read as booleans. The OAuth add flow (`POST /api/accounts`) does not take this field.

#### POST /api/accounts/:accountId/pause

Pause an account temporarily.

**Response:**
```json
{
  "success": true,
  "message": "Account 'myaccount' paused"
}
```

**Example:**
```bash
curl -X POST http://localhost:8080/api/accounts/uuid-here/pause
```

#### POST /api/accounts/:accountId/force-reset-rate-limit

Force-clear persisted rate-limit lock state for an account and trigger immediate usage polling when possible.

**What it does:**
- Clears `rate_limited_until`
- Clears `rate_limit_reset`
- Clears `rate_limit_status`
- Clears `rate_limit_remaining`
- Triggers immediate usage poll for the account (if polling is configured in-process), except while the usage endpoint's last 429 `retry-after` is still running. Any usage request inside that wait restarts it, so none is sent and `usagePollTriggered` is `false`; polling resumes when the wait ends. A 429 drawn by this call starts such a wait.

**Response:**
```json
{
  "success": true,
  "message": "Rate limit state cleared for account 'myaccount'",
  "usagePollTriggered": true
}
```

**Example:**
```bash
curl -X POST http://localhost:8080/api/accounts/uuid-here/force-reset-rate-limit
```

#### POST /api/accounts/:accountId/resume

Resume a paused account.

**Response:**
```json
{
  "success": true,
  "message": "Account 'myaccount' resumed"
}
```

**Example:**
```bash
curl -X POST http://localhost:8080/api/accounts/uuid-here/resume
```

---

### Sessions

#### GET /api/sessions/:sessionId/account

Resolve the account that most recently served a given client session (the `x-claude-code-session-id` header value). Intended for local status-line integrations that want to show which account is currently serving a session.

DB-backed lookup only: the most recent `requests` row for this session id with a non-null account. There is no live/in-memory path — a session with no recorded requests, or whose serving account was since removed, resolves to `"unknown"`.

This endpoint is **exempt from API key authentication** (matches `GET /api/sessions/:id/account` exactly), since it's meant to be polled locally without credentials.

**Response (`known`):**
```json
{
  "status": "known",
  "account": {
    "id": "uuid-here",
    "name": "account1",
    "provider": "anthropic",
    "...": "same shape as GET /api/accounts"
  }
}
```

**Response (`unknown`):**
```json
{
  "status": "unknown"
}
```

**Example:**
```bash
curl http://localhost:8080/api/sessions/your-session-id/account
```

---

### Statistics

#### GET /api/stats

Get overall usage statistics.

**Response:**
```json
{
  "totalRequests": 5000,
  "successRate": 98.5,
  "activeAccounts": 4,
  "avgResponseTime": 1250.5,
  "totalTokens": 1500000,
  "totalCostUsd": 125.50,
  "avgTokensPerSecond": null,
  "topModels": [
    {"model": "claude-3-opus-20240229", "count": 3000},
    {"model": "claude-3-sonnet-20240229", "count": 2000}
  ]
}
```

**Example:**
```bash
curl http://localhost:8080/api/stats
```

#### GET /api/stats/recent-errors

Get recent error groups only: the same groups as `recentErrors` in `GET /api/stats`, without that endpoint's lifetime account and model totals. The dashboard's Recent Errors card uses it.

**Query parameters:**
- `errorsSinceHours`: window in hours (default 24, maximum 8760)

**Response:**
```json
{
  "recentErrors": [
    {
      "errorCode": "upstream_error",
      "accountId": "account-id",
      "accountName": "work",
      "occurrenceCount": 3,
      "latestTimestamp": 1761400000000,
      "firstTimestamp": 1761390000000,
      "latestRequestId": "request-id"
    }
  ]
}
```

Each group also carries `provider`, `model`, `statusCode`, `path`, `failoverAttempts` and the account's rate-limit fields, as in `GET /api/stats`.

`errorCode` is the request's stored `error_message`: the router's own terminal kind, or, when no route was left after an upstream attempt, that attempt's cause. It is not the error code in the reply the client received. For example, a request that ended in a 529 `native_route_temporarily_unavailable` reply is grouped as `upstream_error` ([why](solutions/observability/recent-errors-shows-the-stored-terminal-cause-not-the-client-reply-code.md)).

**Example:**
```bash
curl "http://localhost:8080/api/stats/recent-errors?errorsSinceHours=168"
```

#### POST /api/stats/reset

Reset all usage statistics.

**Response:**
```json
{
  "success": true,
  "message": "Statistics reset successfully"
}
```

**Example:**
```bash
curl -X POST http://localhost:8080/api/stats/reset
```

---

### Request History

#### GET /api/requests

Get recent request summary.

**Query Parameters:**
- `limit` - Number of requests to return (default: 50)
- `from`, `to` - Optional bounds in epoch milliseconds, both inclusive

**Response:**
```json
[
  {
    "id": "request-uuid",
    "timestamp": "2024-12-17T10:30:45.123Z",
    "method": "POST",
    "path": "/v1/messages",
    "accountUsed": "account1",
    "statusCode": 200,
    "success": true,
    "errorMessage": null,
    "responseTimeMs": 1234,
    "failoverAttempts": 0,
    "model": "claude-3-opus-20240229",
    "promptTokens": 50,
    "completionTokens": 100,
    "totalTokens": 150,
    "inputTokens": 50,
    "outputTokens": 100,
    "cacheReadInputTokens": 0,
    "cacheCreationInputTokens": 0,
    "costUsd": 0.0125,
    "agentUsed": null,
    "tokensPerSecond": null,
    "project": null,
    "projectAttributionSource": null,
    "agentAttributionSource": null,
    "clientSessionId": null,
    "streamTerminalState": null,
    "rateLimited": false
  }
]
```

**Example:**
```bash
curl "http://localhost:8080/api/requests?limit=100"
```

**Field notes:**
- `streamTerminalState` — the real SSE outcome for a streaming `/v1/messages` request. One of `complete`, `recovered`, `error`, `truncated`, or `client_cancelled`; `undefined` for non-streaming requests. A response can carry `statusCode: 200` and still be `truncated` or `client_cancelled`, so this is the authoritative "did the stream actually finish?" signal. An unrecognized value (e.g. written by a newer build, surviving a rollback) surfaces as `"unknown"` rather than vanishing.
- `clientSessionId` — the `x-claude-code-session-id` header value when the client sent one; used to attribute requests to a Claude Code session.
- `rateLimited` — convenience flag, `true` when `statusCode === 429`.

#### GET /api/requests/detail

Get detailed request information including payloads. Request and response bodies are base64-encoded to handle binary data and special characters.

**Query Parameters:**
- `limit` - Number of requests to return (default: 100)

**Response:**
```json
[
  {
    "id": "request-uuid",
    "timestamp": "2024-12-17T10:30:45.123Z",
    "method": "POST",
    "path": "/v1/messages",
    "accountUsed": "account1",
    "statusCode": 200,
    "success": true,
    "payload": {
      "request": {
        "headers": {...},
        "body": "base64-encoded-body"
      },
      "response": {
        "status": 200,
        "headers": {...},
        "body": "base64-encoded-body"
      },
      "meta": {
        "accountId": "uuid",
        "accountName": "account1",
        "retry": 0,
        "timestamp": 1234567890,
        "success": true,
        "rateLimited": false,
        "accountsAttempted": 1
      }
    }
  }
]
```

**Example:**
```bash
curl "http://localhost:8080/api/requests/detail?limit=10"
```

---

### Configuration

#### GET /api/config

Get current configuration.

**Response:**
```json
{
  "lb_strategy": "session",
  "port": 8080,
  "sessionDurationMs": 18000000
}
```

**Example:**
```bash
curl http://localhost:8080/api/config
```

#### GET /api/config/strategy

Get current load balancing strategy.

**Example response (strategy field):**
```json
{
  "strategy": "session"
}
```

The response also includes `strategySource`, describing the effective value's source and whether an environment override locks the setting.

**Example:**
```bash
curl http://localhost:8080/api/config/strategy
```

#### POST /api/config/strategy

Update load balancing strategy.

**Request:**
```json
{
  "strategy": "session"
}
```

**Response:**
```json
{
  "success": true,
  "strategy": "session"
}
```

**Available strategies:** See the [registered values and trade-offs](load-balancing.md#available-strategies). `session` is the installation default; a valid `LB_STRATEGY` environment override takes precedence over file/runtime changes.

**Example:**
```bash
curl -X POST http://localhost:8080/api/config/strategy \
  -H "Content-Type: application/json" \
  -d '{"strategy": "session"}'
```

#### GET /api/strategies

List all available load balancing strategies.

**Response:** A JSON array of registered strategy names, including both drain modes. See [available strategies](load-balancing.md#available-strategies) for the current values and behavior.

**Example:**
```bash
curl http://localhost:8080/api/strategies
```

#### GET /api/config/provider-model-defaults

Get the editable override layer sitting between account model mappings and each provider's compiled default model map (see [configuration.md](configuration.md#editable-provider-model-defaults)). Only providers enabled via `HOV_ROUTER_MODEL_DEFAULTS_PROVIDERS` (default: `codex` only) are listed.

**Response:**
```json
{
  "providers": [
    {
      "provider": "codex",
      "fields": [
        {
          "family": "opus",
          "factory": "gpt-5.3-codex",
          "override": null,
          "effective": "gpt-5.3-codex"
        }
      ]
    }
  ]
}
```

`factory` is the compiled default (`null` if nothing has been discovered yet for a provider that derives its map from a live account listing, e.g. Codex). `override` is the operator-set value, if any. `effective` is what's actually applied (`override` when set, otherwise `factory`).

**Example:**
```bash
curl http://localhost:8080/api/config/provider-model-defaults
```

#### POST /api/config/provider-model-defaults

Set or clear model-default overrides. Overrides are merged per family — updating `codex.opus` doesn't clear `codex.haiku`. Sending an empty string for `model` removes that family's override.

**Request:**
```json
{
  "overrides": [
    { "provider": "codex", "family": "opus", "model": "gpt-5.3-codex" },
    { "provider": "codex", "family": "haiku", "model": "" }
  ]
}
```

**Response:** Same shape as `GET /api/config/provider-model-defaults`, reflecting the change immediately (no restart required).

**Example:**
```bash
curl -X POST http://localhost:8080/api/config/provider-model-defaults \
  -H "Content-Type: application/json" \
  -d '{"overrides": [{"provider": "codex", "family": "opus", "model": "gpt-5.3-codex"}]}'
```

#### GET /api/config/combos-enabled

Whether saved combos take part in routing. Config-file-only setting, no environment variable — see [combos.md](combos.md).

**Response:**
```json
{ "enabled": false, "source": "default" }
```

`source` is `"file"` when the config file has a stored value, `"default"` otherwise.

**Example:**
```bash
curl http://localhost:8080/api/config/combos-enabled
```

#### POST /api/config/combos-enabled

Enable or disable combo routing. Saved combos are never deleted by turning this off — they just stop being consulted during account selection.

**Request:**
```json
{ "enabled": true }
```

**Response:**
```json
{ "success": true, "enabled": true, "source": "file", "effective": true }
```

**Example:**
```bash
curl -X POST http://localhost:8080/api/config/combos-enabled \
  -H "Content-Type: application/json" \
  -d '{"enabled": true}'
```

#### GET /api/config/force-account-model

Whether the model a client asks for must be the model that is sent — no combo slot, no account model mapping, no provider default map. Config-file-only setting, no environment variable, off by default — see [Force Account Model](configuration.md#force-account-model) in configuration.md.

**Response:**
```json
{ "enabled": false, "source": "default" }
```

**Example:**
```bash
curl http://localhost:8080/api/config/force-account-model
```

#### POST /api/config/force-account-model

Enable or disable forced account model. Takes effect immediately, no restart required.

**Request:**
```json
{ "enabled": true }
```

**Response:**
```json
{ "success": true, "enabled": true, "source": "file", "effective": true }
```

With this on, a request whose model can't be served as-written by any account gets a `503`:
```json
{
  "type": "error",
  "error": {
    "type": "service_unavailable_error",
    "message": "No available account can serve \"claude-opus-4-20250514\", and forcing the account model is enabled so no substitute was used.",
    "code": "force_account_model_no_account",
    "model": "claude-opus-4-20250514"
  }
}
```

**Example:**
```bash
curl -X POST http://localhost:8080/api/config/force-account-model \
  -H "Content-Type: application/json" \
  -d '{"enabled": true}'
```

---

### Analytics

#### GET /api/analytics

Get detailed analytics data.

**Query Parameters:**
- `range` - Time range: `1h`, `6h`, `24h`, `7d`, `30d` (default: `24h`)
- `accounts` - Filter by account names (comma-separated list)
- `models` - Filter by model names (comma-separated list)
- `apiKeys` - Filter by API key names (comma-separated list)
- `status` - Filter by request status: `all`, `success`, `error` (default: `all`)
- `mode` - Display mode: `normal`, `cumulative` (default: `normal`). Cumulative mode shows running totals over time
- `modelBreakdown` - Include per-model time series data: `true`, `false` (default: `false`)

**Response:**
```json
{
  "meta": {
    "range": "24h",
    "bucket": "1h",
    "cumulative": false
  },
  "totals": {
    "requests": 5000,
    "successRate": 98.5,
    "activeAccounts": 4,
    "avgResponseTime": 1250.5,
    "totalTokens": 1500000,
    "totalCostUsd": 125.50,
    "avgTokensPerSecond": null
  },
  "timeSeries": [
    {
      "ts": 1734430800000,
      "requests": 100,
      "tokens": 15000,
      "costUsd": 1.25,
      "successRate": 98,
      "errorRate": 2,
      "cacheHitRate": 15,
      "avgResponseTime": 1200,
      "avgTokensPerSecond": null
    }
  ],
  "tokenBreakdown": {
    "inputTokens": 500000,
    "cacheReadInputTokens": 100000,
    "cacheCreationInputTokens": 50000,
    "outputTokens": 850000
  },
  "modelDistribution": [
    {"model": "claude-3-opus-20240229", "count": 3000}
  ],
  "accountPerformance": [
    {"name": "account1", "requests": 2500, "successRate": 99}
  ],
  "apiKeyPerformance": [
    {"id": "key-123", "name": "Production App", "requests": 1500, "successRate": 99.5}
  ],
  "costByModel": [
    {"model": "claude-3-opus-20240229", "costUsd": 100.50, "requests": 3000, "totalTokens": 1200000}
  ],
  "modelPerformance": [
    {
      "model": "claude-3-opus-20240229",
      "avgResponseTime": 1300,
      "p95ResponseTime": 2500,
      "errorRate": 1.5,
      "avgTokensPerSecond": null,
      "minTokensPerSecond": null,
      "maxTokensPerSecond": null
    }
  ]
}
```

**Examples:**
```bash
# Basic analytics for last 7 days
curl "http://localhost:8080/api/analytics?range=7d"

# Analytics filtered by specific accounts
curl "http://localhost:8080/api/analytics?range=24h&accounts=account1,account2"

# Analytics for specific models with success status only
curl "http://localhost:8080/api/analytics?range=24h&models=claude-3-opus-20240229,claude-3-sonnet-20240229&status=success"

# Analytics filtered by API keys
curl "http://localhost:8080/api/analytics?range=24h&apiKeys=Production%20App,Development%20App"

# Combined filters (accounts, models, API keys, and status)
curl "http://localhost:8080/api/analytics?range=7d&accounts=premium1,premium2&models=claude-3-opus-20240229&apiKeys=Production%20App&status=error"
```

---

### Agent Management

#### GET /api/agents

List all available agents with their preferences.

**Response:**
```json
{
  "agents": [
    {
      "id": "agent-uuid",
      "name": "code-reviewer",
      "description": "Reviews code for quality and best practices",
      "model": "claude-3-5-sonnet-20241022",
      "source": "global",
      "workspace": null
    }
  ],
  "globalAgents": [...],
  "workspaceAgents": [...],
  "workspaces": [
    {
      "name": "my-workspace",
      "path": "/path/to/workspace"
    }
  ]
}
```

**Example:**
```bash
curl http://localhost:8080/api/agents
```

#### POST /api/agents/:agentId/preference

Update model preference for a specific agent.

**Request:**
```json
{
  "model": "claude-3-5-sonnet-20241022"
}
```

**Response:**
```json
{
  "success": true,
  "agentId": "agent-uuid",
  "model": "claude-3-5-sonnet-20241022"
}
```

**Example:**
```bash
curl -X POST http://localhost:8080/api/agents/agent-uuid/preference \
  -H "Content-Type: application/json" \
  -d '{"model": "claude-3-5-sonnet-20241022"}'
```

#### DELETE /api/agents/:agentId/preference

Remove an agent's model preference, reverting it to its default (the agent's frontmatter model, or the session model if it has none).

**Response:**
```json
{
  "success": true,
  "agentId": "agent-uuid",
  "deleted": true
}
```

**Example:**
```bash
curl -X DELETE http://localhost:8080/api/agents/agent-uuid/preference
```

#### PATCH /api/agents/:agentId

Update an agent's configuration. Changes are written to the agent's `.md` file.

**Request:** (all fields optional)
```json
{
  "description": "Reviews code for quality and best practices",
  "model": "claude-3-5-sonnet-20241022",
  "tools": ["Read", "Edit"],
  "color": "blue",
  "systemPrompt": "You are a code reviewer...",
  "mode": "edit"
}
```

`model` accepts a valid model id, `null`, or the string `"inherit"` (case-insensitive); the latter two remove the `model:` key from the agent file so it inherits the session model. **Side effect:** including `model` in the request body at all — even to set it to `null` — clears the agent's runtime model preference (see `POST`/`DELETE /api/agents/:agentId/preference` above), so the two override mechanisms don't end up conflicting.

**Response:**
```json
{
  "success": true,
  "agent": { ... }
}
```

**Example:**
```bash
curl -X PATCH http://localhost:8080/api/agents/agent-uuid \
  -H "Content-Type: application/json" \
  -d '{"model": null}'
```

---

### Model Catalog

#### GET /api/models

Return the cached Anthropic model catalog used to populate model dropdowns (dashboard agent/default-model selects). Returns the live catalog if a successful fetch has occurred (scheduled refresh, manual refresh, or passive capture from a proxied `GET /v1/models`); otherwise the bundled static fallback shipped with hov-router.

**Response:**
```json
{
  "models": [
    { "id": "claude-sonnet-5", "displayName": "Claude Sonnet 5", "createdAt": "2026-01-15T00:00:00Z" }
  ],
  "fetchedAt": 1751270400000,
  "source": "live"
}
```

`source` is `"live"` when the catalog came from a real Anthropic response, or `"fallback"` when no live fetch has ever succeeded and the bundled model list is being served instead (`fetchedAt` is then the bundled list's snapshot date, not the current time — see [Model Catalog](configuration.md#model-catalog) in the configuration guide).

**Example:**
```bash
curl http://localhost:8080/api/models
```

##### Scoped queries: `?provider=` and `&accountId=`

Without a `provider`/`accountId` query, `GET /api/models` returns exactly the unscoped Anthropic catalog above, unchanged for existing callers. Adding either query switches to an entitlement-aware response tagged with where each model id came from (`ModelListingSource`: `builtin` — HoV Router's own compiled table for that provider; `catalog` — the live Anthropic catalog; `reference` — the public models.dev listing, which proves a model exists but not that a given account's plan may call it; `account` — the account's own live listing, the only source that distinguishes an entitled model from one the plan does not reach).

- **`?provider=codex&accountId=<id>`** — the Codex account's own model listing (`chatgpt.com/backend-api/codex/models`), each entry additionally carrying `description`, `contextWindow`, `maxContextWindow`, `effectiveContextPercent`, and `supersededBy`. If the account cannot read its own listing, the response falls back to another account of the same provider and sets `source: "shared"` with a `warning` explaining that accounts on different plans can differ.
- **`?provider=openai-compatible&accountId=<id>`** — the saved OpenAI-compatible account's own live model listing (see [Model Discovery](providers.md#model-discovery) in the provider guide).
- **`?accountId=<id>`** alone, or an `accountId`/`provider` combination with no account-specific discovery path, returns `{"models": [], "source": "unavailable", "warning": "..."}` rather than erroring.
- **Any other `provider=<name>`** (no `accountId`) returns the union of HoV Router's built-in model list for that provider and the public models.dev catalogue, deduplicated by id with the stronger (`builtin`) marking winning; a failed or unavailable catalogue fetch degrades to the builtin list plus a `warning` rather than failing the request.

**Example:**
```bash
curl "http://localhost:8080/api/models?provider=openai-compatible&accountId=<account-id>"
```

#### POST /api/models/preview

List the models one **unsaved** OpenAI-compatible credential/endpoint pair can call, without persisting an account — the discovery step in the add-account wizard, used before a "Discover models" click has anything saved to query by `accountId`. The caller supplies `apiKey`/`endpoint` directly in the request body; this path shares no cache, state, or routing-default plumbing with the saved-account discovery above, and a successful call grants no routing eligibility and creates nothing.

**Request:**
```json
{
  "apiKey": "sk-...",
  "endpoint": "https://openrouter.ai/api/v1"
}
```

**Response:**
```json
{
  "provider": "openai-compatible",
  "source": "preview",
  "models": [
    { "id": "some-model", "displayName": "Some Model", "source": "preview" }
  ],
  "fetchedAt": 1751270400000
}
```

On a discovery failure (invalid credential, unreachable endpoint, non-JSON response) this returns `502` with a redacted error message — credentials and raw upstream response bodies are never forwarded in the error.

**Example:**
```bash
curl -X POST http://localhost:8080/api/models/preview \
  -H "Content-Type: application/json" \
  -d '{"apiKey":"sk-...","endpoint":"https://openrouter.ai/api/v1"}'
```

#### POST /api/models/refresh

Force an immediate live model catalog refresh, bypassing the scheduled interval. Prefers a console/API-key account and allows an OAuth fallback regardless of `HOV_ROUTER_MODELS_OAUTH_REFRESH`; that flag controls scheduled refreshes only. This lists models, not inference. The offline switch still prevents the refresh. Never throws — always returns `200` with the outcome, even on failure (e.g. no eligible account, network error).

**Response:**
```json
{
  "success": true,
  "catalog": {
    "models": [ ... ],
    "fetchedAt": 1751270400000,
    "source": "live"
  }
}
```

On failure, `success` is `false` and an `error` field describes the reason; `catalog` still reflects the current (unchanged) cached catalog.

**Example:**
```bash
curl -X POST http://localhost:8080/api/models/refresh
```

---

### Route Lanes

Claude Code `/model` route profiles (lanes), stored in the database and edited live: a change takes effect on the next request, with no restart or deploy. Admin keys only. Background and rollback: [Edit lanes live](configuration.md#edit-lanes-live).

#### GET /api/route-profiles

The lanes in force and the revision to edit against.

**Response:**
```json
{
  "success": true,
  "data": {
    "revision": 2,
    "profiles": [
      { "id": "cvp-opus", "displayName": "CVP Opus", "accountId": "<account-id>", "logicalModel": "opus" }
    ],
    "lanes": [
      {
        "id": "cvp-opus",
        "displayName": "CVP Opus",
        "modelIds": ["claude-bccf-route-cvp-opus"],
        "accountId": "<account-id>",
        "accountName": "max-primary",
        "logicalModel": "claude-opus-5-5",
        "exclusiveAccount": false
      }
    ],
    "status": { "source": "database", "status": "ok", "count": 1, "sha256": "…", "revision": 2 },
    "warnings": []
  }
}
```

`profiles` is the set exactly as written, the form a `PUT` sends back; a family name such as `opus` stays a family name. `lanes` is each lane resolved: its picker model ids, the account's name, and the model the family name stands for in this build. `warnings` names a lane whose `accountId` matches no account. `revision` is `0` when nothing is stored.

#### PUT /api/route-profiles

Replace the whole lane set. Send the revision you read; `"profiles": []` removes every lane.

**Request:**
```json
{ "revision": 2, "profiles": [ ... ] }
```

**Responses:** `200` with the same body as `GET`, now at the new revision. `400` when the set fails validation (`details.code` is `invalid_route_profiles`; the message names the field). `409` when the lanes changed since you read them (`details.code` is `stale_route_profiles`, `details.revision` is the current revision): read again and reapply the edit. `413` over 256 KiB. `503` on a server without a database store.

**Example:**
```bash
curl -s http://localhost:8080/api/route-profiles -H "x-api-key: $ADMIN_KEY" > lanes.json
# edit lanes.json's data.profiles, then:
jq '{revision: .data.revision, profiles: .data.profiles}' lanes.json |
  curl -X PUT http://localhost:8080/api/route-profiles \
    -H "x-api-key: $ADMIN_KEY" -H "content-type: application/json" --data-binary @-
```

---

### Logs

#### GET /api/logs/stream

Stream real-time logs via Server-Sent Events (SSE).

**Response:** SSE stream with log events

**Example:**
```bash
curl -N http://localhost:8080/api/logs/stream
```

#### GET /api/logs/history

Get historical logs.

**Response:**
```json
[
  {
    "timestamp": "2024-12-17T10:30:45.123Z",
    "level": "info",
    "component": "proxy",
    "message": "Request completed",
    "metadata": {...}
  }
]
```

**Example:**
```bash
curl http://localhost:8080/api/logs/history
```

---

### Alerts and Incidents

#### GET /api/alerts

List open incidents (active pages and advisories), resolved history, badge counts, per-rule effective tiers, and webhook delivery status.

**Query Parameters:**
- `limit` (optional): maximum resolved history rows to include (`1`–`500`, default `100`). All open incidents are always returned.

**Response:**
```json
{
  "incidents": [
    {
      "id": "00000000-0000-4000-8000-000000000001",
      "fingerprint": "account.auth_required:00000000-0000-4000-8000-000000000001",
      "ruleId": "account.auth_required",
      "category": "account",
      "tier": "page",
      "severity": "warning",
      "status": "open",
      "title": "Account needs re-authentication",
      "summary": "Account max-primary (anthropic) refresh failed; paused until re-authenticated.",
      "blastRadius": "3 of 4 anthropic accounts still routable",
      "action": { "label": "Re-authenticate in Accounts", "href": "/accounts" },
      "accountId": "00000000-0000-4000-8000-000000000001",
      "accountName": "max-primary",
      "provider": "anthropic",
      "model": null,
      "evidence": {},
      "occurrences": 1,
      "flapCount": 0,
      "firstSeenAt": 1734431445123,
      "openedAt": 1734431445123,
      "lastSeenAt": 1734431445123,
      "resolvedAt": null,
      "acknowledgedAt": null,
      "snoozedUntil": null,
      "notifiedAt": 1734431445456,
      "resolvedNotifiedAt": null,
      "discordMessageId": "1318500000000000000",
      "deliveryError": null
    }
  ],
  "counts": { "attention": 1, "active": 1, "advisories": 0, "resolved": 0 },
  "rules": [],
  "webhook": { "configured": true, "kind": "discord", "lastError": null }
}
```

#### GET /api/alerts/config

Read current alert configuration (`webhookUrl`, sparse `ruleOverrides`, `dailySpendUsd`, `tokensPerHour`, `requestTokens`, and read-only `memberNotices.state`).

#### POST /api/alerts

Update alert configuration. Accepts any subset of `{ webhookUrl, ruleOverrides, dailySpendUsd, tokensPerHour, requestTokens }`. Rejects invalid URLs, unknown rule IDs or tiers, and negative thresholds with `400`.

#### POST /api/alerts/test

Send a synthetic test notification to the configured webhook URL and return `{ ok, kind, status?, error? }` without opening a database incident.

#### POST /api/alerts/acknowledge-all

Acknowledge every currently open `page` incident. Returns `{ ok: true, acknowledged }`.

#### POST /api/alerts/:id/acknowledge

Acknowledge one open incident (also accepted on `POST /api/alerts/:id`). Returns `404` if the incident does not exist or is already resolved.

#### POST /api/alerts/:id/snooze

Snooze or unsnooze one open incident. Body accepts `{ durationMinutes: number }` (`> 0` to snooze up to 30 days, `0` to clear) or `{ until: number | null }`. Returns `{ ok: true, snoozedUntil }`.

#### POST /api/alerts/:id/resolve

Manually resolve/dismiss an open incident (and edit its Discord message to resolved if one was posted). Returns `404` if not found or already resolved.

#### GET /api/alerts/stream

Server-Sent Events (SSE) stream emitting incident lifecycle events (`incident_opened`, `incident_updated`, `incident_resolved`, `incidents_changed`). Mint a short-lived token with `POST /api/alerts/stream/token` when API-key authentication is enabled.

---

## Error Handling

All API errors follow a consistent format:

```json
{
  "error": "Error message",
  "details": {
    // Optional additional error details
  }
}
```

### Common Status Codes

- **200 OK** - Request successful
- **400 Bad Request** - Invalid request parameters
- **404 Not Found** - Resource not found
- **429 Too Many Requests** - Rate limited
- **500 Internal Server Error** - Server error
- **502 Bad Gateway** - Upstream provider error
- **503 Service Unavailable** - All accounts failed

### Rate Limiting

When an account hits rate limits, HoV Router automatically fails over to the next available account. If all accounts are rate limited, a 503 error is returned.

Rate limit information is included in account responses:
- `rateLimitStatus` - Current status (e.g., "allowed", "allowed_warning", "rate_limited")
- `rateLimitReset` - When the rate limit resets
- `rateLimitRemaining` - Remaining requests (if available)

---

## Streaming Responses

The proxy endpoints support streaming responses for compatible Claude API calls. When making a streaming request:

1. Include `"stream": true` in your request body
2. The response will be `Content-Type: text/event-stream`
3. Each chunk is delivered as a Server-Sent Event

**Streaming Response Capture:**
HoV Router automatically captures streaming response bodies for analytics and debugging purposes:
- Captured data is limited to `CF_STREAM_BODY_MAX_BYTES` (default: 256KB)
- The capture process doesn't interfere with the client's stream
- Captured bodies are stored base64-encoded in the request history
- If the response exceeds the size limit, it's marked as truncated in metadata

**Example:**
```bash
curl -X POST http://localhost:8080/v1/messages \
  -H "Content-Type: application/json" \
  -H "anthropic-version: 2023-06-01" \
  -d '{
    "model": "claude-3-opus-20240229",
    "messages": [{"role": "user", "content": "Write a poem"}],
    "max_tokens": 100,
    "stream": true
  }'
```

---

## Dashboard

A web dashboard is available at:

```
http://localhost:8080/dashboard
http://localhost:8080/          # Redirects to /dashboard
```

The dashboard provides a visual interface for:
- Monitoring account status and usage
- Viewing real-time analytics
- Managing configuration
- Examining request history

---

## Configuration

### Environment Variables

HoV Router can be configured using the following environment variables:

- `PORT` - Server port (default: 8080)
- `LB_STRATEGY` - Load balancing strategy (default: session)
- `SESSION_DURATION_MS` - Session/affinity lifetime in milliseconds for session-based strategies (default: 18000000 / 5 hours)
- `CLIENT_ID` - OAuth client ID for Anthropic authentication (default: 9d1c250a-e61b-44d9-88ed-5944d1962f5e)
- `CF_STREAM_BODY_MAX_BYTES` - Maximum bytes to capture from streaming responses (default: 262144 / 256KB)
- `RETRY_ATTEMPTS` - Number of retry attempts for failed requests (default: 3)
- `RETRY_DELAY_MS` - Initial delay between retries in milliseconds (default: 1000)
- `RETRY_BACKOFF` - Exponential backoff multiplier for retries (default: 2)
- `HOV_ROUTER_MODELS_REFRESH_HOURS` - Hours between scheduled model catalog refreshes, 0 disables scheduled refresh (default: 168 / 7 days). See [Model Catalog](configuration.md#model-catalog).
- `HOV_ROUTER_MODELS_OFFLINE` - Disable scheduled/manual model catalog refresh and passive `/v1/models` capture (default: unset)
- `HOV_ROUTER_MODELS_CACHE_DIR` - Directory for the persisted model catalog cache (`anthropic-models.json`) and the models.dev pricing cache (`models.dev.json`) (default: the router config directory)
- `HOV_ROUTER_MODELS_OAUTH_REFRESH` - Allow OAuth accounts as a fallback source for scheduled model catalog refreshes (default: unset / console-only). Manual refreshes allow the fallback regardless of this setting.

### Configuration File

In addition to environment variables, HoV Router supports configuration through a JSON file. The config file location varies by platform:
- macOS: `~/Library/Application Support/hov-router/config.json`
- Linux: `~/.config/hov-router/config.json`
- Windows: `%APPDATA%\hov-router\config.json`

**Supported Configuration Keys:**
```json
{
  "lb_strategy": "session",
  "client_id": "your-oauth-client-id",
  "retry_attempts": 3,
  "retry_delay_ms": 1000,
  "retry_backoff": 2,
  "session_duration_ms": 18000000,
  "port": 8080,
  "stream_body_max_bytes": 262144
}
```

**Note:** Environment variables take precedence over config file settings.

### Load Balancing Strategies

The following strategies are supported:
- `session` (default) - Account-level sticky sessions for providers with session-window tracking; Anthropic OAuth sessions also align to the provider's `rate_limit_reset` when available.
- `least-used` - Uses effective utilization for per-request balancing without retaining a sticky owner.
- `session-affinity` - Per-client or per-lane sticky ownership with automatic failover and session expiry; useful when several concurrent clients need cache-local routing.
- `session-drain-soonest` (opt-in) - Keeps the current affinity owner except on failover, or when a same-tier account reaches a higher weekly pace band (Codex owners stay; Anthropic owners get a bounded warm-cache hold). A fresh assignment or account failover ranks by pace band, then a known future all-model weekly reset; unknown or stale reset data falls back to ordinary affinity ordering.

- `session-drain-soonest-strict` - Prioritizes the earliest future weekly reset within each authorized class over active-session stickiness. See [load balancing](load-balancing.md) for cache and utilization tradeoffs.

## Notes

1. **No Authentication**: The API endpoints do not require authentication. HoV Router manages the OAuth tokens internally for proxying to Claude.

2. **Automatic Failover**: When a request fails or an account is rate limited, HoV Router automatically tries the next available account. If no accounts are available, requests are forwarded without authentication as a fallback.

3. **Token Refresh**: Access tokens are automatically refreshed when they expire.

4. **Request Logging**: All requests are logged with detailed metrics including tokens used, cost, and response times. Database writes are performed asynchronously to avoid blocking request processing.

5. **Account Priority System**: Accounts can have different priority values (0-100) which determine their order in load balancing.

6. **Session Affinity**: `session` maintains one active account-level session for providers that require session tracking; `session-affinity` maintains independent client/lane owners. The opt-in `session-drain-soonest` changes fresh and failover ordering, and can also replace a live owner when a same-tier account reaches a higher weekly pace band (Codex owners stay; Anthropic owners get a bounded warm-cache hold).

7. **Rate Limit Tracking**: Rate limit information is automatically extracted from responses and stored for each account, including reset times and remaining requests.

8. **Provider Filtering**: Accounts are automatically filtered by provider when selecting for requests, ensuring compatibility.

---
