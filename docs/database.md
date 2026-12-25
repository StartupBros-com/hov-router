# Database Documentation

## Overview

HoV Router stores its data in SQLite (via `bun:sqlite`), a zero-configuration embedded database. SQLite is the only backend. PostgreSQL support was removed; a PostgreSQL `DATABASE_URL` is refused at startup. See [PostgreSQL support removed](hov-router-migration.md#postgresql-support-removed).

### Database file

The database file is `~/.config/hov-router/hov-router.db` (platform config directory) unless `HOV_ROUTER_DB_PATH` points elsewhere. `DATABASE_URL` does not choose the file and is not used.

### Key Features
- **Zero-configuration** deployment with SQLite
- **Automatic migrations** to handle schema evolution
- **Async API** over `bun:sqlite` through `BunSqlAdapter`
- **Comprehensive indexing** for fast query performance
- **Foreign key constraints** for data integrity
- **Asynchronous write operations** for improved performance
- **Singleton pattern** with dependency injection support

## Database Schema

### Entity Relationship Diagram

```mermaid
erDiagram
    accounts {
        TEXT id PK "UUID primary key"
        TEXT name "Display name for the account"
        TEXT provider "OAuth provider (default: anthropic)"
        TEXT api_key "API key (optional)"
        TEXT refresh_token "OAuth refresh token"
        TEXT access_token "OAuth access token"
        INTEGER expires_at "Token expiration timestamp"
        INTEGER created_at "Account creation timestamp"
        INTEGER last_used "Last request timestamp"
        INTEGER request_count "Total requests in current period"
        INTEGER total_requests "All-time request count"
        INTEGER rate_limited_until "Rate limit expiration timestamp"
        INTEGER session_start "Current session start timestamp"
        INTEGER session_request_count "Requests in current session"
        INTEGER paused "Account pause status (0 or 1)"
        INTEGER rate_limit_reset "Next rate limit reset timestamp"
        INTEGER rate_limit_reset_at "When rate_limit_reset was last written"
        TEXT rate_limit_status "Current rate limit status"
        INTEGER rate_limit_remaining "Remaining requests before limit"
    }
    
    requests {
        TEXT id PK "UUID primary key"
        INTEGER timestamp "Request timestamp"
        TEXT method "HTTP method"
        TEXT path "Request path"
        TEXT account_used FK "Account ID used (nullable)"
        INTEGER status_code "HTTP response status"
        BOOLEAN success "Request success flag"
        TEXT error_message "Terminal cause if failed"
        INTEGER response_time_ms "Response latency"
        INTEGER failover_attempts "Number of retry attempts"
        TEXT model "AI model used"
        INTEGER prompt_tokens "Input token count"
        INTEGER completion_tokens "Output token count"
        INTEGER total_tokens "Total token count"
        REAL cost_usd "Estimated cost in USD"
        REAL output_tokens_per_second "Output generation speed"
        INTEGER input_tokens "Detailed input tokens"
        INTEGER cache_read_input_tokens "Cached input tokens read"
        INTEGER cache_creation_input_tokens "Cached input tokens created"
        INTEGER cache_creation_1h_input_tokens "One-hour part of the created tokens"
        INTEGER output_tokens "Detailed output tokens"
        TEXT agent_used "Agent ID if request used an agent"
        TEXT api_key_id "API key ID used for the request"
        TEXT api_key_name "API key name used for the request"
    }
    
    request_payloads {
        TEXT id PK "Request ID (foreign key)"
        TEXT json "Full request/response JSON payload"
    }
    
    oauth_sessions {
        TEXT id PK "Session ID"
        TEXT account_name "Account name for OAuth flow"
        TEXT verifier "PKCE verifier for security"
        TEXT mode "OAuth mode (console or max)"
        INTEGER created_at "Session creation timestamp"
        INTEGER expires_at "Session expiration timestamp"
    }
    
    agent_preferences {
        TEXT agent_id PK "Agent identifier"
        TEXT model "Preferred model for the agent"
        INTEGER updated_at "Last update timestamp"
    }
    
    accounts ||--o{ requests : "handles"
    requests ||--|| request_payloads : "has payload"
```

## Table Documentation

### accounts Table

The `accounts` table stores OAuth account information and usage statistics for load balancing.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PRIMARY KEY | UUID identifier for the account |
| `name` | TEXT | NOT NULL | Human-readable name for the account |
| `provider` | TEXT | DEFAULT 'anthropic' | OAuth provider identifier |
| `api_key` | TEXT | NULL | Optional API key for non-OAuth providers |
| `refresh_token` | TEXT | NOT NULL | OAuth refresh token for token renewal |
| `access_token` | TEXT | NULL | Current OAuth access token |
| `expires_at` | INTEGER | NULL | Unix timestamp when access token expires |
| `created_at` | INTEGER | NOT NULL | Unix timestamp when account was added |
| `last_used` | INTEGER | NULL | Unix timestamp of last request |
| `request_count` | INTEGER | DEFAULT 0 | Rolling window request count |
| `total_requests` | INTEGER | DEFAULT 0 | All-time request count |
| `rate_limited_until` | INTEGER | NULL* | Unix timestamp when rate limit expires |
| `session_start` | INTEGER | NULL* | Start of current usage session |
| `session_request_count` | INTEGER | DEFAULT 0* | Requests in current session |
| `paused` | INTEGER | DEFAULT 0* | 1 if account is paused, 0 if active |
| `rate_limit_reset` | INTEGER | NULL* | Next rate limit window reset time |
| `rate_limit_reset_at` | INTEGER | NULL* | Unix timestamp when `rate_limit_reset` was last written; guards the compare-and-set stale-reset clear described in [session-drain-soonest](routing-architecture.md#session-drain-soonest-sessiondrainsooneststrategy) |
| `rate_limit_status` | TEXT | NULL* | Current rate limit status message |
| `rate_limit_remaining` | INTEGER | NULL* | Remaining requests in current window |
| `renewal_date` | TEXT | NULL* | A `YYYY-MM-DD` date the subscription renews, set by hand; display only |
| `renewal_interval` | TEXT | NULL* | `monthly` or `yearly` for `renewal_date`; NULL reads as monthly and is cleared with the date |
| `subscription_active_until` | INTEGER | NULL* | Paid-period end (Unix ms) from the ChatGPT sign-in token of a Codex account, written at sign-in and refresh; never erased by a token without it; display only |

*Note: Columns marked with * are added via migrations and may not exist in databases created before the migration was introduced.

### requests Table

The `requests` table logs all proxied requests for analytics and debugging.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PRIMARY KEY | UUID identifier for the request |
| `timestamp` | INTEGER | NOT NULL | Unix timestamp when request was made |
| `method` | TEXT | NOT NULL | HTTP method (GET, POST, etc.) |
| `path` | TEXT | NOT NULL | Request path/endpoint |
| `account_used` | TEXT | NULL | Account ID that handled the request |
| `status_code` | INTEGER | NULL | HTTP response status code |
| `success` | BOOLEAN | NULL | 1 for success, 0 for failure |
| `error_message` | TEXT | NULL | The failed request's [terminal cause](../CONCEPTS.md#terminal-cause): the router's terminal kind, or the last routing attempt's cause. Not the error code in the client's reply; Recent Errors groups by it |
| `response_time_ms` | INTEGER | NULL | Total response time in milliseconds |
| `failover_attempts` | INTEGER | DEFAULT 0 | Number of retry attempts |
| `model` | TEXT | NULL* | AI model used (e.g., claude-3-sonnet) |
| `prompt_tokens` | INTEGER | DEFAULT 0* | Legacy: Input token count |
| `completion_tokens` | INTEGER | DEFAULT 0* | Legacy: Output token count |
| `total_tokens` | INTEGER | DEFAULT 0* | Legacy: Total token count |
| `cost_usd` | REAL | DEFAULT 0* | Estimated cost in USD |
| `input_tokens` | INTEGER | DEFAULT 0* | Detailed input token count |
| `cache_read_input_tokens` | INTEGER | DEFAULT 0* | Tokens read from cache |
| `cache_creation_input_tokens` | INTEGER | DEFAULT 0* | Tokens written to cache |
| `cache_creation_1h_input_tokens` | INTEGER | NULL* | One-hour part of `cache_creation_input_tokens`; NULL when the provider reported no split |
| `output_tokens` | INTEGER | DEFAULT 0* | Detailed output token count |
| `output_tokens_per_second` | REAL | NULL* | Output generation speed (tokens/sec) |
| `agent_used` | TEXT | NULL* | Agent ID if request used an agent |
| `api_key_id` | TEXT | NULL* | API key ID used for the request |
| `api_key_name` | TEXT | NULL* | API key name used for the request |
| `project` | TEXT | NULL* | Project name resolved at request time (header / system-prompt path / Markdown H1) |

*Note: Columns marked with * are added via migrations and may not exist in databases created before the migration was introduced.

**Indexes:**
- `idx_requests_timestamp` on `timestamp DESC` for efficient time-based queries
- `idx_requests_timestamp_account` on `timestamp DESC, account_used` for time-based account queries
- `idx_requests_model_timestamp` on `model, timestamp DESC` WHERE `model IS NOT NULL` for model analytics
- `idx_requests_success_timestamp` on `success, timestamp DESC` for success rate calculations
- `idx_requests_account_timestamp` on `account_used, timestamp DESC` for per-account analytics
- `idx_requests_api_key_timestamp` on `api_key_id, timestamp DESC` WHERE `api_key_id IS NOT NULL` for API key filtering and time-based API key analytics
- `idx_requests_project_timestamp` on `project, timestamp DESC` WHERE `project IS NOT NULL` for project-scoped analytics
- `idx_requests_account_valuation` on `account_used, timestamp DESC, path, billing_type, model, input_tokens, cache_read_input_tokens, cache_creation_input_tokens, output_tokens, advisor_usage`, which holds every column usage-window valuation reads, so the public value feed never reads a request row (#959)

Startup creates `idx_requests_account_valuation` only while `requests` spans at most 100,000 rowids. CREATE INDEX reads the whole table under the write lock before the backend answers `/health`, and the runner restarts a backend that is not ready within 60 s, which rolls the build back. On a larger table, startup logs a warning to `app.log` and valuation reads through `idx_requests_account_timestamp`, as before, until [`--build-indexes`](cli.md#--build-indexes) builds the index.

Migrations drop `idx_requests_account_used` (on `account_used`) and `idx_requests_api_key` (on `api_key_id`), which earlier releases created: the `account_used, timestamp DESC` and `api_key_id, timestamp DESC` indexes start with the same column and serve every query they did.

Migrations also drop four indexes earlier releases created that no query uses: `idx_requests_cost_model` (`cost_usd, model, timestamp DESC`), `idx_requests_response_time` (`model, response_time_ms`), `idx_requests_tokens` (`timestamp DESC, total_tokens`) and `idx_requests_billing_type_timestamp` (`billing_type, timestamp DESC`). Planning every query in the repository that reads `requests` against production's schema and statistics chose none of them, apart from one illustrative query in the `bun run analyze` dev script (#762).

### request_payloads Table

The `request_payloads` table stores full request and response bodies for detailed analysis.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PRIMARY KEY, FOREIGN KEY | References requests.id |
| `json` | TEXT | NOT NULL | Complete request/response payload, optionally encrypted (see below) |
| `timestamp` | INTEGER | NULL* | Unix timestamp for retention queries (added via migration) |

**Foreign Key Constraints:**
- `id` references `requests(id)` with `ON DELETE CASCADE`

**Optional encryption at rest**: when `PAYLOAD_ENCRYPTION_KEY` is set, the `json` column stores AES-256-GCM ciphertext prefixed with `enc:` (see `docs/security.md` → Payload Encryption at Rest). Plaintext rows from before encryption was enabled remain readable.

### oauth_sessions Table

The `oauth_sessions` table stores temporary OAuth PKCE (Proof Key for Code Exchange) data for secure authentication flows.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PRIMARY KEY | Session identifier (UUID) |
| `account_name` | TEXT | NOT NULL | Name for the account being created |
| `verifier` | TEXT | NOT NULL | PKCE code verifier for security |
| `mode` | TEXT | NOT NULL | OAuth mode ('console' or 'claude-oauth') |
| `created_at` | INTEGER | NOT NULL | Unix timestamp when session was created |
| `expires_at` | INTEGER | NOT NULL | Unix timestamp when session expires |

**Indexes:**
- `idx_oauth_sessions_expires` on `expires_at` for efficient cleanup of expired sessions

### agent_preferences Table

The `agent_preferences` table stores user-defined model preferences for specific agents. This is a runtime-only override — it never modifies the agent's `.md` file — and a row is deleted automatically whenever a default model is saved for that agent via `PATCH /api/agents/:id`.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `agent_id` | TEXT | PRIMARY KEY | Unique identifier for the agent |
| `model` | TEXT | NOT NULL | Preferred model for this agent |
| `updated_at` | INTEGER | NOT NULL | Unix timestamp of last update |

### strategies Table (Unused)

The schema still creates an inherited `strategies` table so existing databases keep their shape, but no code reads or writes it. The load-balancing strategy lives in the config file (`lb_strategy`) and the `LB_STRATEGY` environment variable, not in this table.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `name` | TEXT | PRIMARY KEY | Strategy identifier |
| `config` | TEXT | NOT NULL | JSON configuration for the strategy |
| `updated_at` | INTEGER | NOT NULL | Unix timestamp of last update |

## Migration System

The database uses an incremental migration system that:

1. **Ensures Base Schema**: Creates core tables if they don't exist
2. **Applies Migrations**: Checks for missing columns and adds them incrementally
3. **Preserves Data**: All migrations are additive, never destructive
4. **Logs Changes**: Outputs migration progress to console

### Migration Process

```typescript
// Migration execution order (sync, at startup):
1. ensureSchema(adapter)      // Creates base tables via bun:sqlite
2. runMigrations(adapter)     // Applies incremental column additions
```

Key migrations include:
- Rate limiting columns (`rate_limited_until`, `rate_limit_status`, etc.)
- Session tracking (`session_start`, `session_request_count`)
- Account priorities and pausing
- Token usage tracking for cost analysis
- Output tokens per second tracking
- Agent usage tracking
- Performance indexes for common query patterns

## Database Architecture

### Core Components

#### BunSqlAdapter
Thin wrapper around `bun:sqlite` that provides an async interface:
- `queryOffThread<R>(sql, params, lane)` and `getOffThread<R>(sql, params, lane)`: SELECT on a reader thread, returning every row or one row (or `null`). `lane` is `"interactive"` for a read a page or request waits on and `"bulk"` for scans and background work. There is no default.
- `queryMain<R>(sql, params)` and `getMain<R>(sql, params)`: SELECT on the main connection, whose thread also relays every live stream. The reads left here are small lookups kept on the main connection on purpose; moving them off the thread was evaluated and declined (#1042). Aggregates and scans use `queryOffThread` with a lane.
- `run(sql, params)`: INSERT/UPDATE/DELETE with no return value
- `runWithChanges(sql, params)`: INSERT/UPDATE/DELETE returning the affected-row count
- `runReturningOne<R>(sql, params)`: one DML statement with a `RETURNING` clause
- `runBatchWithChanges(statements)`: a fixed DML batch, atomically. It is the only multi-statement write; there is no general transaction.
- `unsafe(sql)`: raw DDL / PRAGMA execution

Writes go through the off-thread writer when one is attached.

#### DatabaseOperations
The main database access layer that implements both `StrategyStore` and `Disposable` interfaces:
- Uses Repository Pattern for clean separation of concerns
- All public methods are `async` and return Promises
- `getAdapter()` — returns the `BunSqlAdapter` for direct SQL access
- Supports runtime configuration injection for session management

#### DatabaseFactory
Singleton pattern implementation for global database instance management:
- `getInstance()` — opens the SQLite database; refuses a PostgreSQL `DATABASE_URL` before opening any file
- Integrates with the dependency injection container

#### AsyncDbWriter
Asynchronous write queue for non-blocking database operations:
- Batches write operations to improve performance
- Processes queue every 100ms or immediately when jobs are added
- Gracefully flushes pending operations on shutdown
- Prevents blocking the main thread during heavy write loads

#### Repository Pattern Architecture
The database uses a clean Repository Pattern with the following repositories:
- **AccountRepository**: Manages all account-related operations
- **RequestRepository**: Handles request logging and analytics queries
- **OAuthRepository**: Manages OAuth session storage and cleanup
- **StatsRepository**: Provides consolidated statistics and analytics
- **AgentPreferenceRepository**: Manages agent-specific model preferences

Each repository:
- Extends a common `BaseRepository` class for shared functionality
- Encapsulates SQL queries and data transformations
- Provides type-safe interfaces for database operations
- Handles data mapping between database rows and application models

### Dependency Injection Integration
The database integrates with the DI container:
```typescript
// Registration in container
container.registerInstance(SERVICE_KEYS.Database, dbOps);

// Resolution from container
const db = container.resolve<DatabaseOperations>(SERVICE_KEYS.Database);
```

## Database Location and Configuration

### SQLite

The database file is stored in a platform-specific configuration directory:

- **macOS**: `~/Library/Application Support/hov-router/hov-router.db`
- **Linux**: `~/.config/hov-router/hov-router.db`
- **Windows**: `%APPDATA%\hov-router\hov-router.db`

You can override the default location using the `HOV_ROUTER_DB_PATH` environment variable:

```bash
export HOV_ROUTER_DB_PATH=/custom/path/to/database.db
```

`DATABASE_URL` is not used to choose the file. A `DATABASE_URL` starting with `postgres://` or `postgresql://` is refused at startup; see [PostgreSQL support removed](hov-router-migration.md#postgresql-support-removed). Any other value is ignored.

### Cleanup batch size

| Variable | Default | Description |
|----------|---------|--------------|
| `HOV_ROUTER_DB_CLEANUP_BATCH_SIZE` | `200` | Row batch size per DELETE statement during retention cleanup. Lower it if rows are large (e.g. big JSON payloads) and cleanup batches are slow (#412) |

### Runtime Configuration

The database supports runtime configuration for dynamic behavior:
```typescript
interface RuntimeConfig {
  sessionDurationMs?: number; // Default: 5 hours (5 * 60 * 60 * 1000)
}
```

### Database Initialization

The database is automatically initialized with:
- Directory creation if needed
- Schema creation on first use
- Migration application on startup
- Foreign key constraint enforcement

## Query Patterns and Indexes

### Common Query Patterns

1. **Account Selection for Load Balancing**
```sql
SELECT * FROM accounts 
WHERE paused = 0 
  AND (rate_limited_until IS NULL OR rate_limited_until < ?)
ORDER BY session_request_count ASC
```

2. **Request History Analysis**
```sql
SELECT * FROM requests 
WHERE timestamp >= ? 
ORDER BY timestamp DESC
LIMIT ?
```

3. **Usage Statistics by Account**
```sql
SELECT 
  account_used,
  COUNT(*) as request_count,
  AVG(response_time_ms) as avg_response_time,
  SUM(cost_usd) as total_cost
FROM requests
WHERE timestamp >= ?
GROUP BY account_used
```

4. **Request Payloads with Account Names**
```sql
SELECT rp.id, rp.json, a.name as account_name
FROM request_payloads rp
JOIN requests r ON rp.id = r.id
LEFT JOIN accounts a ON r.account_used = a.id
ORDER BY r.timestamp DESC
LIMIT ?
```

### Index Strategy

Current indexes optimize for:
- **Time-series queries**: `idx_requests_timestamp` enables fast filtering and sorting by time
- **Primary key lookups**: Automatic indexes on all primary keys
- **Foreign key joins**: Automatic indexes for referential integrity

### Performance Indexes

The database includes comprehensive performance indexes that are automatically added during initialization:

**Account Table Indexes:**
- `idx_accounts_paused` on `paused` WHERE `paused = 0` - For quickly finding active accounts
- `idx_accounts_name` on `name` - For account name lookups in analytics joins
- `idx_accounts_rate_limited` on `rate_limited_until` WHERE `rate_limited_until IS NOT NULL` - For rate limit checks
- `idx_accounts_session` on `session_start, session_request_count` WHERE `session_start IS NOT NULL` - For session management
- `idx_accounts_request_count` on `request_count DESC, last_used` - For account ordering in load balancer

**Request Table Indexes:**
- `idx_requests_timestamp` on `timestamp DESC` - For time-based queries
- `idx_requests_timestamp_account` on `timestamp DESC, account_used` - For time-based account queries
- `idx_requests_model_timestamp` on `model, timestamp DESC` WHERE `model IS NOT NULL` - For model analytics
- `idx_requests_success_timestamp` on `success, timestamp DESC` - For success rate calculations
- `idx_requests_account_timestamp` on `account_used, timestamp DESC` - For per-account analytics
- `idx_requests_account_valuation` - Covers usage-window valuation; startup builds it only on a small table (see [requests Table](#requests-table))

**OAuth Sessions Table Indexes:**
- `idx_oauth_sessions_expires` on `expires_at` - For efficient cleanup of expired sessions

## Performance Considerations

### SQLite Optimization

The database is automatically configured with the following optimizations:

1. **WAL Mode**: Write-Ahead Logging is enabled by default for better concurrency:
```sql
PRAGMA journal_mode = WAL;
```

2. **Busy Timeout**: Set to 5 seconds to handle concurrent access:
```sql
PRAGMA busy_timeout = 5000;
```

3. **Synchronous Mode**: Set to NORMAL for better performance while maintaining safety:
```sql
PRAGMA synchronous = NORMAL;
```

4. **Query Optimization**:
   - Prepared statements are used throughout via Bun's query API
   - Comprehensive indexing strategy based on actual query patterns
   - Partial indexes with WHERE clauses for efficient filtering

5. **Periodic Optimization**: The database supports an `optimize()` method that runs:
```sql
PRAGMA optimize;
PRAGMA wal_checkpoint(PASSIVE);
```

### Data Growth Management

Default data retention:
- Payloads: 3 days (configurable via `DATA_RETENTION_DAYS` / `data_retention_days`)
- Request metadata: 90 days (configurable via `REQUEST_RETENTION_DAYS` / `request_retention_days`)
- Usage history snapshots: 90 days (configurable via `USAGE_HISTORY_RETENTION_DAYS` / `usage_history_retention_days`)

The server performs automatic cleanup once at startup, then hourly for the lifetime of the process, removing payloads older than the payload retention window, any orphaned payloads, request rows older than the request metadata retention window, and usage-history snapshots older than the usage-history retention window. Startup and periodic runs share a single concurrency guard (`IntervalManager.runNow`), so a slow startup cleanup can never overlap the first hourly tick.

You can change retention windows via environment variables, the config file, or the dashboard (Overview → Data Retention). A manual "Clean up now" action is also available for use between the hourly ticks.

Deletes are batched (200 rows per statement by default, looped until exhausted) rather than issued as one unbounded `DELETE`, so cleanup keeps working on tables large enough that a single delete would hold the write lock for too long. The batch size is configurable via `HOV_ROUTER_DB_CLEANUP_BATCH_SIZE` — lower it further if rows are large (e.g. big JSON payloads) and batches are still slow (#412). Batches on `usage_snapshots` — which has no unique surrogate key — bound each statement by physical row identity (SQLite `rowid`) rather than by its natural key, so a batch of duplicate-keyed rows can't expand into an unbounded delete.

1. **Payload Storage**: Batched cleanup of old payloads, plus orphaned payloads left behind by deleted requests:
```sql
DELETE FROM request_payloads WHERE id IN (
  SELECT id FROM request_payloads WHERE timestamp IS NOT NULL AND timestamp < ? LIMIT 200
);
-- looped until a batch returns fewer rows than the configured batch size, then:
DELETE FROM request_payloads WHERE id IN (
  SELECT rp.id FROM request_payloads rp
  LEFT JOIN requests r ON r.id = rp.id
  WHERE r.id IS NULL
  LIMIT 200
);
```

2. **Request Metadata**: Batched cleanup of old request records:
```sql
DELETE FROM requests WHERE id IN (
  SELECT id FROM requests WHERE timestamp < ? LIMIT 200
);
```

3. **Usage History**: Batched cleanup of old usage snapshots, bounded by physical row identity:
```sql
DELETE FROM usage_snapshots WHERE rowid IN (
  SELECT rowid FROM usage_snapshots WHERE timestamp < ? LIMIT 200
);
```

4. **Retention health**: `/health` reports `runtime.storage.retention` (`lastSuccessAt`/`lastError`/`lastErrorAt`) so a stalled or failing cleanup job is visible without tailing logs — see [api-http.md](./api-http.md#get-health).

5. **Compaction**: After cleanup, SQLite doesn't shrink the main DB file automatically. To reclaim disk space:
```sql
PRAGMA wal_checkpoint(TRUNCATE);
VACUUM;
```
The dashboard exposes a "Compact database" button that runs these for you. Expect a brief pause during compaction.

6. **Statistics Aggregation**: Pre-aggregate statistics for common time windows to reduce query complexity.

## API Methods

### Core Database Operations

#### Account Management
- `getAllAccounts()`: Retrieve all accounts with computed fields
- `getAccount(accountId: string)`: Get a specific account by ID
- `updateAccountTokens(accountId, accessToken, expiresAt)`: Update OAuth tokens
- `updateAccountUsage(accountId)`: Increment usage counters and manage sessions
- `pauseAccount(accountId)` / `resumeAccount(accountId)`: Toggle account availability

#### Rate Limiting
- `markAccountRateLimited(accountId, until)`: Set rate limit expiration
- `updateAccountRateLimitMeta(accountId, status, reset, remaining?)`: Update rate limit metadata
- `resetAccountSession(accountId, timestamp)`: Reset session counters

#### Request Tracking
- `saveRequestMeta(id, method, path, accountUsed, statusCode, timestamp?)`: Save basic request metadata
- `saveRequest(id, method, path, ...)`: Log request with full metadata including usage and agent info
- `saveRequestPayload(id, data)`: Store request/response JSON
- `getRequestPayload(id)`: Retrieve specific payload
- `listRequestPayloadsWithAccountNames(limit?)`: List payloads with account names

#### OAuth Session Management
- `createOAuthSession(sessionId, accountName, verifier, mode, ttlMinutes?)`: Create OAuth session
- `getOAuthSession(sessionId)`: Retrieve session data
- `deleteOAuthSession(sessionId)`: Delete specific session
- `cleanupExpiredOAuthSessions()`: Remove expired sessions

#### Agent Preferences
- `getAgentPreference(agentId)`: Get model preference for an agent
- `getAllAgentPreferences()`: List all agent preferences
- `setAgentPreference(agentId, model)`: Set model preference
- `deleteAgentPreference(agentId)`: Remove agent preference

#### Analytics and Reporting
- `getRecentRequests(limit?)`: Get recent request history

Dashboard statistics (aggregates, top models, recent errors) come from `StatsRepository` and the `/api/stats` handlers, not from `DatabaseOperations`.

## CLI Commands

The database can be managed through CLI commands:

### Account Management
```bash
# Add a new account
bun cli add <name> [--mode <claude-oauth|console>] [--priority <0-100>]

# List all accounts with status
bun cli list

# Remove an account
bun cli remove <name>

# Pause/resume an account
bun cli pause <name>
bun cli resume <name>
```

### Database Maintenance
```bash
# Reset all usage statistics
bun cli reset-stats

# Clear all request history
bun cli clear-history
```

These commands directly interact with the database through the `DatabaseOperations` class.

## Backup and Maintenance

### Backup Strategies

1. **File-based Backup**: Copy the SQLite file only when the application is stopped. The database runs in WAL mode, so copy any `-wal` and `-shm` files alongside it; a `-wal` left by an unclean shutdown holds committed transactions the `.db` file alone does not:
```bash
cp hov-router.db hov-router.db.backup
[ -f hov-router.db-wal ] && cp hov-router.db-wal hov-router.db.backup-wal
[ -f hov-router.db-shm ] && cp hov-router.db-shm hov-router.db.backup-shm
```

2. **Online Backup**: While the server is running, use `VACUUM INTO`. It writes one consistent, compacted snapshot in a single read transaction, and the target file must not already exist. The snapshot holds the same plaintext tokens as the database, but SQLite creates it with the default `0644` mode under a typical umask, so set `umask 077` first to make it owner-only:
```bash
(umask 077 && sqlite3 hov-router.db ".timeout 30000" "VACUUM INTO 'hov-router-snapshot.db'")
```
Do not use the sqlite3 `.backup` command on a running server. SQLite restarts an online backup whenever another connection writes to the source, and the proxy writes continuously, so a large `.backup` can run for hours without finishing. The snapshot is written in rollback-journal mode; when the server opens a restored copy, `configureSqlite` switches it back to WAL unless `walMode` is disabled.

3. **Automated Backups**: Schedule the same `VACUUM INTO` command with cron or a system scheduler, giving each run a new dated target and keeping the same `umask 077`:
```bash
# Daily snapshot (cron needs % escaped as \%)
0 2 * * * umask 077 && sqlite3 /path/to/hov-router.db ".timeout 30000" "VACUUM INTO '/backups/hov-router-$(date +\%Y\%m\%d).db'"
```

### Maintenance Operations

The following maintenance operations are available through the CLI:

1. **Reset Statistics**:
```bash
# Resets request_count, session_start, and session_request_count for all accounts
bun cli reset-stats
```

2. **Clear History**:
```bash
# Removes all entries from the requests table
bun cli clear-history
```

3. **Manual Cleanup** (via SQL):
```sql
-- Clean up old requests (keep last 30 days)
DELETE FROM requests WHERE timestamp < strftime('%s', 'now') * 1000 - 30 * 24 * 60 * 60 * 1000;

-- Clean up orphaned payloads
DELETE FROM request_payloads WHERE id NOT IN (SELECT id FROM requests);
```

### Integrity Checks

Regular integrity checks should be performed:
```sql
-- Check database integrity
PRAGMA integrity_check;

-- Check foreign key constraints
PRAGMA foreign_key_check;

-- Analyze and optimize
ANALYZE;
VACUUM;
```

### Monitoring

Key metrics to monitor:
- Database file size growth
- Query performance (especially account selection)
- Request table row count
- Failed request rate
- Rate limit violations per account

## Security Considerations

1. **Token Storage**: OAuth tokens are stored in plaintext. In production environments, consider:
   - Encrypting sensitive columns
   - Using OS-level file encryption
   - Restricting file permissions

2. **Access Control**: At startup the server sets `0600` on the database, its `-wal`, `-shm` and `-journal` files, and any `hov-router.db.backup.*` file beside it, including the backup a migration writes. A database directory it creates gets `0700`; an existing directory is left as it is. A failed `chmod` logs a warning and does not stop startup, and nothing is changed on Windows. Copies or snapshots kept anywhere else are yours to protect: create them under `umask 077`, as in the backup commands above, and restrict an existing data directory yourself:
```bash
chmod 700 ~/.config/hov-router
```

3. **SQL Injection**: The codebase uses parameterized queries throughout, providing protection against SQL injection.

## Future Enhancements

1. **Partitioning**: Consider partitioning the requests table by timestamp for better performance with large datasets.

2. **Replication**: Add read replicas for analytics queries without impacting operational performance.

3. **Migration Versioning**: Implement a formal migration version tracking system with a `migrations` table to track applied migrations.

4. **Audit Logging**: Add a separate audit table for security-sensitive operations like account modifications and token refreshes.

5. **Performance Metrics**: Store query performance metrics for optimization.

6. **Encryption**: Implement column-level encryption for sensitive data (tokens, API keys).

7. **Compression**: Enable compression for the `request_payloads` table to reduce storage requirements.

8. **Analytics Tables**: Create pre-aggregated tables for common analytics queries.

9. **Streaming Backups**: Implement streaming backups to cloud storage providers.

10. **Request Archival**: Implement automatic archival of old request data to separate tables or external storage.
