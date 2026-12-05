# API Authentication Guide

## Overview

HoV Router (formerly better-ccflare) supports optional API authentication that allows you to secure your proxy endpoint with API keys. When API keys are configured, all requests to the proxy API must include a valid API key.

For a private tailnet dashboard, [Tailscale dashboard access](tailscale-dashboard.md)
lets explicitly allowed Tailscale users sign in automatically, without a key in
the browser. It is opt-in, uses a dedicated private guard ingress, and leaves AI
clients' API-key authentication unchanged.

## 🚀 Quick Start

### 1. Generate Your First API Key

```bash
# Generate a new API key
hov-router --generate-api-key "Production App"

# ✅ API Key Generated Successfully!
# Name: Production App
# Key: btr-abcdef1234567890...  ⚠️  Save this key now - it won't be shown again
# Prefix: 12345678
# Created: Tue Dec 10 2024 10:30:45 GMT

# Usage:
#   Include this key in your requests using the 'x-api-key' header:
#   x-api-key: btr-abcdef1234567890...

# Example:
# curl -X POST http://localhost:8080/v1/messages \
#   -H "Content-Type: application/json" \
#   -H "x-api-key: btr-abcdef1234567890..." \
#   -d '{"model": "claude-3-haiku-20240307", "messages": [{"role": "user", "content": "Hello"}]}'
```

### 2. Use the API Key

```bash
# Make API requests with your key
curl -X POST http://localhost:8080/v1/messages \
  -H "Content-Type: application/json" \
  -H "x-api-key: btr-abcdef1234567890..." \
  -d '{
    "model": "claude-3-haiku-20240307",
    "messages": [{"role": "user", "content": "Hello!"}],
    "max_tokens": 100
  }'
```

### 3. Connect Claude Code

`--setup-claude-code` creates a key and writes it into Claude Code's user
settings, so the key never has to be copied by hand:

```bash
# On the machine that runs the router. --base-url is the address Claude Code
# should use: the router's port (8080 by default), or the guard's port on a
# managed install.
hov-router --setup-claude-code laptop --base-url http://localhost:8080

# From another device on the tailnet, when the router has
# Tailscale dashboard access set up (docs/tailscale-dashboard.md):
hov-router --setup-claude-code laptop --enroll https://router.example.ts.net
```

It writes `ANTHROPIC_BASE_URL` and an `x-api-key` line in
`ANTHROPIC_CUSTOM_HEADERS` into `$CLAUDE_CONFIG_DIR/settings.json`, or
`~/.claude/settings.json` (`--claude-settings <path>` picks another file). The
router reads `x-api-key` before `Authorization`, so Claude Code keeps its
subscription login. The command also:

- keeps every other setting and every other header line, and replaces only an
  existing `x-api-key` line;
- removes `ANTHROPIC_AUTH_TOKEN`, which Claude Code treats as an auth source,
  turning off subscription login features;
- writes the file owner-only (mode 0600) in one atomic step, and never prints
  the key;
- refuses, changing nothing, when the file is a symbolic link, is not a JSON
  object, or sets `apiKeyHelper` or `env.ANTHROPIC_API_KEY`;
- refuses a key name that is already in use. To replace a key, delete the old
  one first.

With `--base-url`, the key is API-only unless you pass `--admin`, and, as with
`--generate-api-key`, the router's first key is an admin key; creating it makes
the router ask every client for a key. `--enroll` always creates an API-only
key and does not take `--admin`, since a Tailscale login cannot create admin
keys. On a router with no keys yet it is refused: create the first key on the
router's host with `hov-router --generate-api-key <name> --admin`. If the
settings file cannot be written, the new key is deleted again.

`--enroll` needs no key. It sends the request to the router's Tailscale address
with this device's Tailscale login, which must be on the router's
`HOV_ROUTER_TAILSCALE_USERS` list. Claude Code then uses that address too,
unless `--base-url` names another. When `HTTPS_PROXY` or `https_proxy` is set
and `no_proxy` (or `NO_PROXY`, if `no_proxy` is unset) does not name the
router's host, `--enroll` refuses before sending anything, since the request
would reach the router through the proxy instead of with this device's login.
Run it again with `no_proxy` and `NO_PROXY` set to the router's host.

Start a new Claude Code session afterwards.

## 🔐 Authentication Features

### **Secure Key Generation**
- **32+ character random keys** with `btr-` prefix
- **One-way hashing** using scrypt with unique salts
- **Usage tracking** with last used timestamp and request count
- **One-time display** - full key shown only during generation

### **Multiple Header Formats**
```bash
# x-api-key header (Anthropic format)
x-api-key: btr-abcdef1234567890...

# Authorization: Bearer header (Standard format)
Authorization: Bearer btr-abcdef1234567890...
```

### **Flexible Management**
- **CLI commands** for key generation and management
- **Web dashboard** with visual key management
- **REST API** for programmatic access
- **Enable/disable** keys without deletion
- **Usage statistics** and monitoring

## 📋 CLI Commands

### Generate API Keys
```bash
# Generate new API key
hov-router --generate-api-key "My App"

# Generate multiple keys for different environments
hov-router --generate-api-key "Production"
hov-router --generate-api-key "Development"
hov-router --generate-api-key "Testing"
```

### List API Keys
```bash
# List all API keys with status
hov-router --list-api-keys

# Output:
# API Keys:
#   Production (12345678)
#     Status: Active
#     Created: December 10, 2024
#     Last Used: Never
#     Usage Count: 0
#
# Statistics:
#   Total: 1
#   Active: 1
#   Inactive: 0
```

### Manage API Keys
```bash
# Disable an API key (temporary)
hov-router --disable-api-key "Production"

# Enable a disabled API key
hov-router --enable-api-key "Production"

# Delete an API key permanently
hov-router --delete-api-key "Production"
```

## 🌐 Web Dashboard

### Access the API Keys Interface
1. Navigate to your HoV Router dashboard (default: http://localhost:8080)
2. Click **"API Keys"** in the navigation menu
3. View statistics, generate new keys, and manage existing ones

### Dashboard Features
- **Statistics cards** showing total, active, and inactive keys
- **One-time key display** with secure copy functionality
- **Real-time status updates** with toggle controls
- **Usage tracking** with last used timestamps
- **Delete confirmation** with security warnings

## 🔌 REST API

### API Key Management Endpoints

#### List All API Keys
```bash
curl -X GET http://localhost:8080/api/api-keys \
  -H "x-api-key: your-api-key"
```

**Response:**
```json
{
  "success": true,
  "data": [
    {
      "id": "550e8400-e29b-41d4-a716-446655440000",
      "name": "Production App",
      "prefixLast8": "12345678",
      "createdAt": "2024-12-10T10:30:45.123Z",
      "lastUsed": "2024-12-10T11:15:22.456Z",
      "usageCount": 15,
      "isActive": true
    }
  ],
  "count": 1
}
```

#### Generate New API Key
```bash
curl -X POST http://localhost:8080/api/api-keys \
  -H "Content-Type: application/json" \
  -H "x-api-key: your-api-key" \
  -d '{"name": "New Integration"}'
```

**Response:**
```json
{
  "success": true,
  "data": {
    "id": "550e8400-e29b-41d4-a716-446655440001",
    "name": "New Integration",
    "apiKey": "btr-abcdef1234567890...",
    "prefixLast8": "12345678",
    "createdAt": "2024-12-10T10:30:45.123Z"
  }
}
```

#### Get API Key Statistics
```bash
curl -X GET http://localhost:8080/api/api-keys/stats \
  -H "x-api-key: your-api-key"
```

**Response:**
```json
{
  "success": true,
  "data": {
    "total": 3,
    "active": 2,
    "inactive": 1
  }
}
```

#### Enable/Disable API Keys
```bash
# Disable API key
curl -X POST http://localhost:8080/api/api-keys/Production/disable \
  -H "x-api-key: your-api-key"

# Enable API key
curl -X POST http://localhost:8080/api/api-keys/Production/enable \
  -H "x-api-key: your-api-key"

# Delete API key
curl -X DELETE http://localhost:8080/api/api-keys/Production \
  -H "x-api-key: your-api-key"
```

## 🔒 Security Features

### **Key Storage Security**
- **Hashed Storage**: API keys are stored using scrypt with unique salts
- **Prefix Only**: Only the last 8 characters are stored in clear text
- **Secure Generation**: Cryptographically secure random key generation
- **One-Time Display**: Full API keys are shown only during generation

### **Authentication Flow**
1. **Check if authentication enabled** (active API keys exist)
2. **Validate request path** (a short list of routes is exempt; see [Path Exemptions](#path-exemptions))
3. **Extract API key** from request headers
4. **Verify against hashed keys** in database
5. **Update usage statistics** on successful authentication

### **Rate Limiting & Usage Tracking**
- **Request counting** per API key
- **Last used timestamp** tracking
- **Usage statistics** available in dashboard and CLI
- **Performance monitoring** with minimal overhead

## 🛡️ Security Best Practices

### **API Key Management**
- **Never share API keys** in public code or repositories
- **Use descriptive names** for easier management (e.g., "Production-Web-App")
- **Rotate keys regularly** for high-security applications
- **Delete unused keys** to minimize attack surface
- **Monitor usage** to detect unauthorized access

### **Environment-Specific Keys**
```bash
# Production environment
hov-router --generate-api-key "Production-Web-App"
hov-router --generate-api-key "Production-API"

# Development environment
hov-router --generate-api-key "Dev-Local"
hov-router --generate-api-key "Dev-Testing"

# Staging environment
hov-router --generate-api-key "Staging-App"
```

### **Access Control**
```bash
# Create keys with limited scope
hov-router --generate-api-key "Read-Only-Integration"
hov-router --generate-api-key "Write-Access-Service"
```

## ⚡ Performance

### **Authentication Overhead**
- **< 10ms average overhead** per request
- **Minimal database impact** with efficient queries
- **Optimized key validation** with fast hash verification
- **Concurrent request support** for high-throughput scenarios

### **Performance Benchmark**
Run the performance benchmark script to test your setup:

```bash
# Run comprehensive performance tests
./test-performance-benchmark.sh
```

**Expected Results:**
- **< 10ms authentication overhead**
- **> 1000 requests/second** with authentication
- **< 1MB memory increase** under sustained load

## 🔄 Migration Guide

### **From No Authentication to Authenticated**

1. **Current Setup**: No authentication required
   ```bash
   curl -X POST http://localhost:8080/v1/messages \
     -H "Content-Type: application/json" \
     -d '{"model": "claude-3-haiku-20240307", "messages": [...]}'
   ```

2. **Generate First API Key**:
   ```bash
   hov-router --generate-api-key "First Key"
   ```

3. **Update Client Code**:
   ```bash
   curl -X POST http://localhost:8080/v1/messages \
     -H "Content-Type: application/json" \
     -H "x-api-key: btr-abcdef1234567890..." \
     -d '{"model": "claude-3-haiku-20240307", "messages": [...]}'
   ```

4. **Rollout Gradually**: Deploy to different environments with different keys

## 🐛 Troubleshooting

### **Common Issues**

#### API Key Not Working
```bash
# Check if API key exists and is active
hov-router --list-api-keys

# Verify key format (should start with "btr-")
echo "btr-abcdef1234567890..." | grep -E "^btr-[a-zA-Z0-9]{32}$"
```

#### Authentication Errors
```bash
# Test API key validity
curl -v -X GET http://localhost:8080/api/stats \
  -H "x-api-key: your-key-here"

# Check server logs for authentication details (HOV_ROUTER_LOG_DIR, or
# hov-router-logs in the system temp directory)
tail -f "${HOV_ROUTER_LOG_DIR:-${TMPDIR:-/tmp}/hov-router-logs}/app.log"
```

#### Dashboard Issues
```bash
# Check if server is running
curl http://localhost:8080/health

# Restart server with clean state
pkill -x hov-router
hov-router --serve
```

### **Debug Mode**
Enable verbose logging for authentication debugging:

```bash
# Start server with debug logging
DEBUG=auth:* hov-router --serve
```

## 📚 Reference

### **API Key Format**
- **Format**: `btr-` + 32 random alphanumeric characters
- **Example**: `btr-AbCdEfGhIjKlMnOpQrStUvWxYz1234567890`
- **Total Length**: 36 characters
- **Valid Characters**: A-Z, a-z, 0-9

### **Header Priority**
1. `x-api-key` (preferred for Claude API compatibility)
2. `Authorization: Bearer <key>` (standard HTTP format)

### **Path Exemptions**
Once an API key exists, these are the requests a client can make without authentication:
- The dashboard page and its static assets (data requests authenticate separately)
- `GET /health` (health check)
- `GET /api/version/check` (the dashboard's update notice)
- `GET /api/sessions/:id/account` (the status-line badge)
- `GET /api/oauth/qwen/status/:id` and `GET /api/oauth/codex/status/:id` (read-only setup polling)
- `GET /api/public/subscription-value` (answers 404 unless the feed is turned on)

Each exemption covers that method and path only. Every other request needs
an authenticated principal, including every other method on these paths, the rest
of `/api/oauth/*` and all of `/api/api-keys/*`. Normally that means an API key;
opted-in [Tailscale dashboard access](tailscale-dashboard.md) supplies a verified
admin identity for dashboard routes instead, with
[a few limits](tailscale-dashboard.md#what-a-login-can-and-cannot-do) on admin
keys and heap snapshots. It is authentication, not a public path exemption, and
never authorizes inference. None of these exemptions reaches
a provider.

A request that a browser marks as coming from another site is never let through
by the router having no keys or by the first-key exemption; it needs an API key
or the Tailscale identity above. Browsers send `Sec-Fetch-Site` only over HTTPS
and to localhost. Over plain HTTP the router compares the page's `Origin` with
the address the request was sent to, and a match counts only when that address
is an IP address or `localhost`. A page reached by a DNS name over plain HTTP
counts as another site, because any web page can point a DNS name at the router
(DNS rebinding). On a router with no keys, open the dashboard at its IP address,
at `localhost`, or over HTTPS, or create the first key on the host with
`hov-router --generate-api-key`. A heap snapshot (`GET /api/debug/snapshot`)
needs an admin API key, including on a router that has no keys yet.

Two kinds of request from the router's own machine pass on a secret instead of
a key:
- The cache keepalive, which the server sends to itself on `/v1` and `/messages`
  paths with a secret it generates at startup and keeps in memory. It is the
  only request with no key that reaches a provider.
- Commands the CLI sends to the running server, with a secret kept in the
  config file: `POST /api/accounts/:id/reload`,
  `POST /api/accounts/:id/force-reset-rate-limit`, and
  `POST /api/routing/family-aliases/preview` and `/apply`.

Before the first key is created nothing requires a key, and `POST /api/api-keys`
is how that first key is made.

### **CLI Reference**
```bash
# Help
hov-router --help

# Version
hov-router --version

# API Key Commands
hov-router --generate-api-key <name>
hov-router --list-api-keys
hov-router --disable-api-key <name>
hov-router --enable-api-key <name>
hov-router --delete-api-key <name>
hov-router --setup-claude-code <name> --base-url <url> [--admin] [--claude-settings <path>]
hov-router --setup-claude-code <name> --enroll <https-url> [--base-url <url>] [--claude-settings <path>]
```

## 🚀 Advanced Usage

### **Programmatic Key Management**
```javascript
// Generate API key via REST API
const response = await fetch('http://localhost:8080/api/api-keys', {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'x-api-key': 'admin-key'
  },
  body: JSON.stringify({
    name: 'Programmatic Key'
  })
});

const { apiKey, prefixLast8 } = await response.json();
console.log(`Generated key: ${apiKey} (prefix: ${prefixLast8})`);
```

### **Automation Scripts**
```bash
#!/bin/bash
# deploy.sh - Deployment automation script

# Generate deployment keys
PROD_KEY=$(hov-router --generate-api-key "production" | grep "Key:" | awk '{print $2}')
STAGING_KEY=$(hov-router --generate-api-key "staging" | grep "Key:" | awk '{print $2}')

# Store keys securely (example with environment variables)
export PROD_API_KEY="$PROD_KEY"
export STAGING_API_KEY="$STAGING_KEY"

echo "✅ API keys generated for deployment"
```

### Docker Integration
HoV Router publishes no container image. Build it from a checkout of this repository, as [Run HoV Router in Docker](docker.md) describes (`docker compose up -d --build`, or `docker build -t hov-router:local .` with the repository `Dockerfile`).

Generate keys in the running container, not at build time, so a key never lands in an image layer. The container's data volume holds the database, and `hov-router` is on its `PATH`:

```bash
# The first key must be an admin key
docker exec hov-router hov-router --generate-api-key "first-admin" --admin

# Later keys are API-only unless you pass --admin
docker exec hov-router hov-router --generate-api-key "docker-container"
```

---

## 🆘 Need Help?

- **Documentation**: [Full Documentation](https://github.com/StartupBros-com/hov-router)
- **Issues**: [GitHub Issues](https://github.com/StartupBros-com/hov-router/issues)

---

*API authentication is optional. Your HoV Router instance will work exactly as before until you generate your first API key.*