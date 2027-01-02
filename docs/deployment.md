# HoV Router Deployment Documentation

## Overview

HoV Router (formerly hov-router) is a load balancer proxy for Claude API accounts that can be deployed in various configurations, from simple local development to production-grade distributed systems. This document covers all deployment options, from single-instance setups to scalable architectures.

> **Important**: HoV Router provides a powerful CLI interface and web dashboard for monitoring and management. The primary command is `hov-router` (older command names such as `hov-router` also work); the executable provides all functionality through command-line flags.

## Table of Contents

1. [Deployment Options Overview](#deployment-options-overview)
2. [Local Development Setup](#local-development-setup)
3. [Production Deployment](#production-deployment)
   - [System Requirements](#system-requirements)
   - [Bun Binary Compilation](#bun-binary-compilation)
   - [Process Management](#process-management)
4. [Docker Deployment](#docker-deployment)
5. [Reverse Proxy Setup](#reverse-proxy-setup)
6. [Monitoring and Logging](#monitoring-and-logging)
7. [Performance Tuning](#performance-tuning)
8. [Scaling Considerations](#scaling-considerations)
9. [Environment Variables Reference](#environment-variables-reference)

## Deployment Options Overview

```mermaid
graph TB
    subgraph "Deployment Options"
        DEV[Local Development<br/>bun start]
        BINARY[Compiled Binary<br/>Single executable]
        DOCKER[Docker Container<br/>Containerized deployment]
        PM2[PM2 Process<br/>Node process manager]
        SYSTEMD[Systemd Service<br/>Linux service]
        K8S[Kubernetes<br/>Container orchestration]
    end
    
    subgraph "Frontend Options"
        EMBEDDED[Embedded Dashboard<br/>Served by server]
    end
    
    DEV --> EMBEDDED
    BINARY --> EMBEDDED
    DOCKER --> EMBEDDED
    PM2 --> EMBEDDED
    SYSTEMD --> EMBEDDED
    K8S --> EMBEDDED
```

## Local Development Setup

### Prerequisites

- Bun runtime (>= 1.2.8)
- SQLite (included with Bun - no external database setup required)
- Git
- Node.js compatible system (Linux, macOS, Windows)

### Quick Start

```bash
# Clone the repository
git clone https://github.com/StartupBros-com/hov-router.git
cd hov-router

# Install dependencies
bun install

# Build the project (dashboard and CLI)
bun run build

# Start HoV Router (Server + Dashboard)
bun run hov-router

# Or use CLI commands:
bun run cli --serve

# Server with hot-reload (development)
bun run dev:server

# In another terminal, add Claude accounts
bun run cli --add-account myaccount --mode claude-oauth --priority 0
```

### Development Configuration

```bash
# Environment variables for development
export PORT=8080
export LB_STRATEGY=session  # Default; see docs/load-balancing.md for supported alternatives
export LOG_LEVEL=DEBUG
export LOG_FORMAT=pretty  # Options: pretty, json

# Start with custom config
bun run hov-router
```

## Production Deployment

### System Requirements

#### Minimum Requirements
- CPU: 2 cores
- RAM: 2GB
- Storage: 10GB (for logs and database)
- OS: Linux (Ubuntu 20.04+, Debian 11+), macOS, Windows Server 2019+

#### Recommended Requirements
- CPU: 4+ cores
- RAM: 4GB+
- Storage: 50GB+ SSD
- Network: Low-latency connection to Claude API

### Bun Binary Compilation

Compile HoV Router into a single executable for easy deployment:

```bash
# Build all components (dashboard and CLI)
bun run build

# Build the main HoV Router binary (includes CLI and server)
cd apps/cli
bun build src/main.ts --compile --outfile dist/hov-router --target=bun

# Copy binary to deployment location
cp apps/cli/dist/hov-router /opt/hov-router/
# Make it executable
chmod +x /opt/hov-router/hov-router
```

#### Binary Deployment Structure

```
/opt/hov-router/
├── hov-router             # Main binary (CLI + Server)
├── config/
│   └── config.json     # Configuration (optional)
└── data/
    ├── hov-router.db      # SQLite database
    └── logs/           # Log files (if configured)
```

**Note**: The configuration and database are automatically created in platform-specific directories:
- **Linux/macOS**: `~/.config/hov-router/`
- **Windows**: `%LOCALAPPDATA%\hov-router\` or `%APPDATA%\hov-router\`

### Process Management

#### PM2 Setup

```bash
# Install PM2 globally
npm install -g pm2

# Create ecosystem file
cat > ecosystem.config.js << 'EOF'
module.exports = {
  apps: [{
    name: 'hov-router',
    script: '/opt/hov-router/hov-router',
    args: '--serve',
    instances: 1,
    exec_mode: 'fork',
    env: {
      PORT: 8080,
      LB_STRATEGY: 'session',
      LOG_LEVEL: 'INFO',
      LOG_FORMAT: 'json',
      CLIENT_ID: '9d1c250a-e61b-44d9-88ed-5944d1962f5e',
      SESSION_DURATION_MS: 18000000,
      RETRY_ATTEMPTS: 3,
      RETRY_DELAY_MS: 1000,
      RETRY_BACKOFF: 2
    },
    error_file: '/opt/hov-router/data/logs/error.log',
    out_file: '/opt/hov-router/data/logs/out.log',
    log_file: '/opt/hov-router/data/logs/combined.log',
    time: true,
    autorestart: true,
    max_restarts: 10,
    min_uptime: '10s',
    watch: false
  }]
};
EOF

# Start with PM2
pm2 start ecosystem.config.js
pm2 save
pm2 startup
```

#### Systemd Service

Create a systemd service file:

```bash
# Create service file
sudo cat > /etc/systemd/system/hov-router.service << 'EOF'
[Unit]
Description=HoV Router Load Balancer
After=network.target

StartLimitIntervalSec=300
StartLimitBurst=5

[Service]
Type=simple
User=hov-router
Group=hov-router
WorkingDirectory=/opt/hov-router
ExecStart=/opt/hov-router/hov-router --serve
Restart=on-failure
RestartSec=5
RestartPreventExitStatus=143 78

# Environment
Environment="PORT=8080"
Environment="LB_STRATEGY=session"
Environment="LOG_LEVEL=INFO"
Environment="LOG_FORMAT=json"
Environment="CLIENT_ID=9d1c250a-e61b-44d9-88ed-5944d1962f5e"
Environment="SESSION_DURATION_MS=18000000"
Environment="RETRY_ATTEMPTS=3"
Environment="RETRY_DELAY_MS=1000"
Environment="RETRY_BACKOFF=2"

# Security
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/opt/hov-router/data

# Resource limits
LimitNOFILE=65536
LimitNPROC=4096

[Install]
WantedBy=multi-user.target
EOF

When this unit is backed by `scripts/run-hov-router.sh`, unexpected child
failures use the runner's bounded aggregate cleanup setting
`RUNNER_FAILURE_STOP_BUDGET_MS` (30,000 ms by default; hard maximum 120,000 ms).
It is failure-only: an operator `TERM`/`INT` still receives the full guard
shutdown grace and cushion so active requests can drain. Keep the failure
budget below the unit's `StartLimitIntervalSec` window and verify the runner's
startup log reports both budgets after changing the environment.

# Create user and directories
sudo useradd -r -s /bin/false hov-router
sudo mkdir -p /opt/hov-router/{config,data/logs}
sudo chown -R hov-router:hov-router /opt/hov-router

# Enable and start service
sudo systemctl daemon-reload
sudo systemctl enable hov-router
sudo systemctl start hov-router
```

## Docker Deployment

The repository ships a `Dockerfile` and `docker-compose.yml` that build HoV Router from source. No prebuilt image is published.

```bash
docker compose up -d --build
```

See [Run HoV Router in Docker](docker.md) for plain `docker run`, the data volume and backups, environment variables, health and provenance, and upgrades.

## Reverse Proxy Setup

### Nginx Configuration

```nginx
# /etc/nginx/sites-available/hov-router
upstream hov-router_backend {
    server 127.0.0.1:8080 max_fails=3 fail_timeout=30s;
    keepalive 32;
}

server {
    listen 80;
    server_name hov-router.yourdomain.com;
    return 301 https://$server_name$request_uri;
}

server {
    listen 443 ssl http2;
    server_name hov-router.yourdomain.com;

    # SSL configuration
    ssl_certificate /etc/letsencrypt/live/hov-router.yourdomain.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/hov-router.yourdomain.com/privkey.pem;
    ssl_protocols TLSv1.2 TLSv1.3;
    ssl_ciphers HIGH:!aNULL:!MD5;
    ssl_prefer_server_ciphers on;

    # Security headers
    add_header X-Frame-Options "SAMEORIGIN" always;
    add_header X-Content-Type-Options "nosniff" always;
    add_header X-XSS-Protection "1; mode=block" always;
    add_header Referrer-Policy "strict-origin-when-cross-origin" always;

    # Proxy settings
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    
    # Timeouts
    proxy_connect_timeout 60s;
    proxy_send_timeout 300s;
    proxy_read_timeout 300s;

    # Main proxy
    location / {
        proxy_pass http://hov-router_backend;
    }

    # API endpoints
    location /v1/ {
        proxy_pass http://hov-router_backend;
        
        # Increase limits for AI requests
        client_max_body_size 100M;
        proxy_buffering off;
        proxy_request_buffering off;
    }

    # Dashboard live updates use Server-Sent Events. Without this block nginx
    # buffers them, so events and the 20-second keepalives arrive late.
    # The $ anchor leaves the /stream/token POSTs under location /.
    location ~ ^/api/(requests|logs|alerts)/stream$ {
        proxy_pass http://hov-router_backend;
        proxy_buffering off;
        proxy_cache off;
    }

    # Static assets caching
    location ~* \.(js|css|png|jpg|jpeg|gif|ico|svg|woff|woff2|ttf|eot)$ {
        proxy_pass http://hov-router_backend;
        expires 1y;
        add_header Cache-Control "public, immutable";
    }
}
```

### Caddy Configuration

```caddyfile
hov-router.yourdomain.com {
    # Automatic HTTPS
    tls your-email@example.com

    # Reverse proxy
    reverse_proxy localhost:8080 {
        # Load balancing if multiple instances
        lb_policy least_conn
        lb_try_duration 30s
        
        # Headers
        header_up Host {host}
        header_up X-Real-IP {remote}
        header_up X-Forwarded-For {remote}
        header_up X-Forwarded-Proto {scheme}
        
        # Health check
        health_uri /health
        health_interval 30s
        health_timeout 5s
    }

    # API specific configuration
    handle_path /v1/* {
        reverse_proxy localhost:8080 {
            # Streaming support
            flush_interval -1
            buffer_requests off
            buffer_responses off
            
            # Timeouts
            transport http {
                read_timeout 5m
                write_timeout 5m
            }
        }
    }

    # Compression
    encode gzip

    # Security headers
    header {
        X-Frame-Options SAMEORIGIN
        X-Content-Type-Options nosniff
        X-XSS-Protection "1; mode=block"
        Referrer-Policy strict-origin-when-cross-origin
    }
}
```

## Monitoring and Logging

### Log Management

```mermaid
graph TB
    subgraph "Logging Architecture"
        APP[HoV Router Server]
        
        subgraph "Log Outputs"
            FILE[File Logs<br/>/var/log/hov-router/]
            STDOUT[Container Stdout]
            SYSLOG[Syslog]
        end
        
        subgraph "Log Aggregation"
            LOKI[Loki]
            ELK[ELK Stack]
            CLOUDWATCH[CloudWatch]
        end
        
        subgraph "Visualization"
            GRAFANA[Grafana]
            KIBANA[Kibana]
        end
    end
    
    APP --> FILE
    APP --> STDOUT
    APP --> SYSLOG
    
    FILE --> LOKI
    STDOUT --> ELK
    SYSLOG --> CLOUDWATCH
    
    LOKI --> GRAFANA
    ELK --> KIBANA
    CLOUDWATCH --> GRAFANA
```

### Monitoring Stack

```yaml
# docker-compose.monitoring.yml
version: '3.8'

services:
  grafana:
    image: grafana/grafana:latest
    environment:
      - GF_SECURITY_ADMIN_PASSWORD=admin
      - GF_INSTALL_PLUGINS=grafana-clock-panel
    volumes:
      - grafana_data:/var/lib/grafana
      - ./grafana/dashboards:/etc/grafana/provisioning/dashboards
      - ./grafana/datasources:/etc/grafana/provisioning/datasources
    ports:
      - "3000:3000"

  loki:
    image: grafana/loki:latest
    volumes:
      - ./loki-config.yaml:/etc/loki/local-config.yaml
      - loki_data:/loki
    ports:
      - "3100:3100"

  promtail:
    image: grafana/promtail:latest
    volumes:
      - ./promtail-config.yaml:/etc/promtail/config.yml
      - /var/log:/var/log:ro
      - /opt/hov-router/data/logs:/app/logs:ro
    command: -config.file=/etc/promtail/config.yml

volumes:
  grafana_data:
  loki_data:
```

## Performance Tuning

### System Optimization

```bash
# Increase file descriptor limits
echo "hov-router soft nofile 65536" >> /etc/security/limits.conf
echo "hov-router hard nofile 65536" >> /etc/security/limits.conf

# TCP tuning for high throughput
cat >> /etc/sysctl.conf << EOF
# TCP tuning
net.core.somaxconn = 65535
net.ipv4.tcp_max_syn_backlog = 65535
net.ipv4.tcp_fin_timeout = 15
net.ipv4.tcp_keepalive_time = 300
net.ipv4.tcp_keepalive_probes = 5
net.ipv4.tcp_keepalive_intvl = 15

# Buffer sizes
net.core.rmem_default = 262144
net.core.wmem_default = 262144
net.core.rmem_max = 16777216
net.core.wmem_max = 16777216
EOF

# Apply changes
sysctl -p
```

### Application Tuning

```json
// ~/.config/hov-router/config.json (or platform-specific location)
{
  "lb_strategy": "session",
  "client_id": "9d1c250a-e61b-44d9-88ed-5944d1962f5e",
  "retry_attempts": 3,
  "retry_delay_ms": 1000,
  "retry_backoff": 2,
  "session_duration_ms": 18000000,  // 5 hours
  "port": 8080
}
```

**Note**: These settings can also be configured via environment variables, which take precedence over the config file.
```

### Database Optimization

```sql
-- Optimize SQLite for production
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA cache_size = -20000;
PRAGMA temp_store = MEMORY;
PRAGMA mmap_size = 268435456;

-- Create indexes for common queries
CREATE INDEX IF NOT EXISTS idx_requests_timestamp ON requests(timestamp);
CREATE INDEX IF NOT EXISTS idx_requests_account ON requests(account_used);
CREATE INDEX IF NOT EXISTS idx_accounts_active ON accounts(paused, expires_at);
```

## Scaling Considerations

### Horizontal Scaling Architecture

```mermaid
graph TB
    subgraph "Load Balancer Layer"
        LB[HAProxy/Nginx<br/>Load Balancer]
    end
    
    subgraph "Application Instances"
        APP1[hov-router-1<br/>Port 8081]
        APP2[hov-router-2<br/>Port 8082]
        APP3[hov-router-N<br/>Port 808N]
    end
    
    subgraph "Shared Data Layer"
        REDIS[(Redis<br/>Session Store)]
        DB[(Per-instance<br/>SQLite database)]
        S3[S3-Compatible<br/>Object Storage]
    end
    
    subgraph "Service Discovery"
        CONSUL[Consul/etcd]
    end
    
    LB --> APP1
    LB --> APP2
    LB --> APP3
    
    APP1 --> REDIS
    APP1 --> DB
    APP1 --> S3
    APP1 --> CONSUL
    
    APP2 --> REDIS
    APP2 --> DB
    APP2 --> S3
    APP2 --> CONSUL
    
    APP3 --> REDIS
    APP3 --> DB
    APP3 --> S3
    APP3 --> CONSUL
```

### Database Considerations

HoV Router stores its data in SQLite, which suits single-instance deployments. On Kubernetes, keep the database file on a persistent volume so it survives a restart or reschedule (see [Kubernetes Deployment](#kubernetes-deployment)). This does not permit running multiple replicas — see [Multi-Instance Deployment](#multi-instance-deployment-single-instance-per-database) below. PostgreSQL is not supported; see [PostgreSQL support removed](hov-router-migration.md#postgresql-support-removed).

#### SQLite Optimization

```sql
-- These optimizations are automatically applied by HoV Router
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA cache_size = -20000;  -- 20MB cache
PRAGMA temp_store = MEMORY;
PRAGMA mmap_size = 268435456;
```

### Kubernetes Deployment

> **Important**: HoV Router is [single-instance-per-database](#multi-instance-deployment-single-instance-per-database) — run exactly **one** replica per database. Put the SQLite file on a persistent volume so the pod's state survives a restart or reschedule, and do not scale this deployment horizontally. To scale, run separate deployments, each with its own database and a disjoint account set (see [Multi-Instance Deployment](#multi-instance-deployment-single-instance-per-database)).

```yaml
# hov-router-deployment.yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: hov-router
  labels:
    app: hov-router
spec:
  replicas: 1 # single-instance-per-database — do not scale this without a separate database
  strategy:
    type: Recreate # stop the old pod before starting its replacement
  selector:
    matchLabels:
      app: hov-router
  template:
    metadata:
      labels:
        app: hov-router
    spec:
      securityContext:
        fsGroup: 1000 # the image runs as UID 1000; make the mounted volume writable to it
      containers:
      - name: hov-router
        image: your-registry/hov-router:latest
        ports:
        - containerPort: 8080
        env:
        - name: HOV_ROUTER_HOST
          value: "0.0.0.0" # the Service and the probes reach the pod IP, not loopback
        - name: HOV_ROUTER_DB_PATH
          value: "/data/hov-router.db"
        - name: LB_STRATEGY
          value: "session"
        - name: LOG_LEVEL
          value: "INFO"
        - name: LOG_FORMAT
          value: "json"
        volumeMounts:
        - name: data
          mountPath: /data
        resources:
          requests:
            memory: "512Mi"
            cpu: "500m"
          limits:
            memory: "2Gi"
            cpu: "2000m"
        livenessProbe:
          httpGet:
            path: /health
            port: 8080
          initialDelaySeconds: 30
          periodSeconds: 10
        readinessProbe:
          httpGet:
            path: /health
            port: 8080
          initialDelaySeconds: 5
          periodSeconds: 5
      volumes:
      - name: data
        persistentVolumeClaim:
          claimName: hov-router-data
---
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: hov-router-data
spec:
  accessModes: ["ReadWriteOnce"]
  resources:
    requests:
      storage: 10Gi
---
apiVersion: v1
kind: Service
metadata:
  name: hov-router
spec:
  selector:
    app: hov-router
  ports:
  - port: 80
    targetPort: 8080
  type: LoadBalancer
```

Two settings in this manifest matter for the volume:

- **`strategy: Recreate`.** The default rolling update starts the replacement pod before stopping the old one. With a `ReadWriteOnce` volume, a replacement scheduled on another node cannot mount it, so the rollout stalls. If both pods do get the volume, two instances share one database, which this deployment must never do. `Recreate` stops the old pod first.
- **`fsGroup: 1000`.** The image runs as the non-root `hov-router` user (UID 1000). A fresh volume is usually owned by root, and the mount hides the image's own `/data`, so without `fsGroup` the app cannot create its database or config. If your storage driver ignores `fsGroup`, make the volume writable by UID 1000 some other way, such as an init container that runs `chown`.

### High Availability Checklist

- [ ] Database file on a persistent volume, with backups
- [ ] Redis sentinel or cluster mode enabled
- [ ] Load balancer health checks configured
- [ ] Automatic failover tested
- [ ] Backup and restore procedures documented
- [ ] Monitoring alerts configured
- [ ] Disaster recovery plan in place
- [ ] Performance baselines established
- [ ] Security audit completed
- [ ] Documentation up to date

## Multi-Instance Deployment: Single-Instance-per-Database

> **Operator rule (read first):** HoV Router is **single-instance-per-database**. Run exactly one process per database. Running two or more instances against the same database is unsupported and will silently diverge.

This is the most important sentence in the deployment guide. The rest of this section explains why, what diverges, and what the operator should do instead.

### What this rule means

A second instance sharing the same database is not a "high availability" setup — it is a hidden divergent state. The database is shared, but the seven categories of in-process coordination state below are not. They diverge silently: each instance sees consistent durable state and inconsistent transient state, so nothing errors. Routing decisions, rate-limit handling, and OAuth refreshes simply start to disagree across instances.

### What diverges when two instances share a database

In operator terms, the seven categories of in-process coordination state are:

- **Sticky client-to-account routing.** A client talking to instance A can be routed to a different account than the same client talking to instance B. The same conversation can hop between accounts mid-flight.
- **Account recency penalty.** Recently-used accounts are penalised to spread load. Two instances independently keep this recency map, so they can both pick the same "fresh" account, or both penalise the same account.
- **In-memory usage cache.** Used to make rate-limit decisions. Two instances have two views of the same account's recent usage. Each instance may decide the account has headroom when the other has seen it exhausted.
- **Keepalive body replay cache.** Cached upstream responses can be replayed by one instance and missed by another, leading to duplicate upstream requests or missed replay-style fast paths.
- **OAuth token refresh.** Each instance keeps its own single-flight refresh lock and pending-rotation registry, so a second instance refreshes the same OAuth token concurrently. This is a **race against the upstream provider**, not just a duplicate request — concurrent refreshes can invalidate the token the other instance is about to use.
- **Rate-limit recovery probe lease map.** A single-flight probe map prevents two probes from running at once on the same account. Two instances each run their own probe map, so the recovery probe can run twice in parallel.
- **Session-volume circuit breaker.** A circuit breaker that opens on session overage fires per-instance. Sessions can be ended earlier or later than expected depending on which instance handles them.

### Why it is silent

There is no error. Each instance sees the same database and the same set of accounts. There is no coordination layer (no Redis, no leader election, no distributed lock) that would let an instance know the other has fresher in-process state. The divergence is a property of the design, not a bug in the steady-state.

### What to do instead

- **Run one instance per database.** This is the standard, supported, and only safe configuration.
- **For zero-downtime deploys, use a cold handoff (rolling restart), not blue/green.** Because the rule above forbids two live instances against one database, true blue/green — run both and cut over — is not achievable here. The supported pattern is: stop instance A, wait for it to exit, then start instance B. New connections are refused, or behind the managed guard [wait in a queue](#full-restart-deploys), from the moment A starts draining until B listens: A's drain, which lasts as long as its slowest open stream up to its shutdown grace, plus a few seconds of startup. The managed deploy bounds that drain ([full-restart deploys](#full-restart-deploys)). Eliminating that window entirely would require either a second database or an external coordination layer (leader election or advisory lock) — the project provides neither. The managed stack's [backend-only deployment](#retained-ingress-backend-transactions) shortens the window without breaking this rule. Its quiesced old process stays connected to the database only to finish requests it had already accepted. It holds no listener, runs no schedulers and refreshes no tokens, while exactly one process admits new work.
- **For horizontal scaling, scale the accounts, not the instances — and only with one database per instance.** Each instance must own its own database holding its own disjoint account subset, and the client (or upstream load balancer) routes to the instance owning the account it needs. This partitioning is an operator-maintained convention: the product does not enforce it. If two instances share one database, every instance loads the full account set and selects server-side, so the partition is imaginary and all seven divergence categories above remain reachable.

## Security Considerations

### Production Security Checklist

1. **Network Security**
   - [ ] Firewall rules configured
   - [ ] SSL/TLS certificates installed
   - [ ] Rate limiting configured
   - [ ] DDoS protection enabled

2. **Application Security**
   - [ ] Authentication implemented for admin endpoints
   - [ ] API keys properly secured
   - [ ] Input validation enabled
   - [ ] Security headers configured

3. **Data Security**
   - [ ] Database encryption at rest
   - [ ] Backup encryption enabled
   - [ ] Access logs configured
   - [ ] Audit trail implemented

4. **Operational Security**
   - [ ] Least privilege user accounts
   - [ ] Regular security updates
   - [ ] Intrusion detection configured
   - [ ] Incident response plan

## Health Monitoring

### Health Check Endpoint

HoV Router provides a health check endpoint for monitoring:

```bash
# Check health status
curl http://localhost:8080/health
```

Response format:
```json
{
  "status": "ok",
  "accounts": 5,
  "timestamp": "2025-01-27T12:00:00.000Z",
  "strategy": "session",
  "pool": {
    "configured": 5,
    "routable": 3,
    "paused": 1,
    "rate_limited": 1,
    "next_available_at": null
  }
}
```

**HTTP status codes:** `200` for `ok`, `503` for `degraded` or `unhealthy`. Infrastructure health checkers (Kubernetes readiness probes, load balancers) gate on the HTTP status code automatically.

**Status values:**
- `ok` — runtime healthy and at least one account is routable
- `degraded` — pool empty but accounts will recover (`next_available_at` set); k8s readiness probe marks pod NotReady until recovery
- `unhealthy` — runtime broken or no recovery possible

**Per-account detail (opt-in):** Set `HEALTH_DETAIL_ENABLED=true` to enable `GET /health?detail=1`, which returns per-account status and rate-limit timestamps. Disabled by default to prevent unauthenticated account enumeration.

### Monitoring Integration

Use the health endpoint with monitoring tools:

```yaml
# Kubernetes readiness probe — marks pod NotReady when degraded/unhealthy (503)
readinessProbe:
  httpGet:
    path: /health
    port: 8080
  initialDelaySeconds: 10
  periodSeconds: 30

# Kubernetes liveness probe
livenessProbe:
  httpGet:
    path: /health
    port: 8080
  initialDelaySeconds: 10
  periodSeconds: 30

# Docker Compose health check  
healthcheck:
  test: ["CMD", "curl", "-f", "http://localhost:8080/health"]
  interval: 30s
  timeout: 10s
  retries: 3
```

## API Endpoints Reference

### Management API

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/health` | GET | Health check and system status |
| `/api/stats` | GET | Account statistics and usage |
| `/api/stats/reset` | POST | Reset usage statistics |
| `/api/requests` | GET | Request history with pagination |
| `/api/accounts` | GET | List all accounts |
| `/api/accounts/:id/pause` | POST | Pause an account |
| `/api/accounts/:id/resume` | POST | Resume a paused account |
| `/api/accounts/:id` | DELETE | Remove an account |
| `/api/config` | GET | Get current configuration |
| `/api/config/<setting>` | POST | Update one setting, for example `/api/config/strategy` |

### Analytics API

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/analytics` | GET | Analytics data, filterable by time range, account, model and status |
| `/api/requests/detail` | GET | Recent requests with their payloads |

[api-http.md](api-http.md) is the full endpoint reference.

### Real-time API

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/logs/stream` | GET | Real-time log streaming (SSE) |
| `/api/logs/history` | GET | Historical logs (paginated) |

### Claude API Proxy

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/v1/*` | * | All Claude API endpoints |

## Troubleshooting

### Common Issues

1. **Database Lock Errors**
   ```bash
   # Find the actual database location
   # Linux/macOS:
   sqlite3 ~/.config/hov-router/hov-router.db "PRAGMA journal_mode=WAL;"
   
   # Windows:
   sqlite3 %LOCALAPPDATA%\hov-router\hov-router.db "PRAGMA journal_mode=WAL;"
   ```

2. **High Memory Usage**
   ```bash
   # Check for memory leaks
   node --inspect=0.0.0.0:9229 /opt/hov-router/hov-router-server
   ```

3. **Connection Refused**
   ```bash
   # Check if service is running
   systemctl status hov-router
   # Check logs
   journalctl -u hov-router -f
   ```

4. **Rate Limit Issues**
   ```bash
   # Check account status
   hov-router --list
   # Reset statistics
   hov-router --reset-stats
   ```

## Maintenance

### Regular Tasks

```bash
# Daily: Check recent errors (systemd install; use your unit's name)
journalctl -u hov-router --since "24 hours ago" | grep ERROR

# Weekly: Database maintenance
# Linux/macOS:
sqlite3 ~/.config/hov-router/hov-router.db "VACUUM;"
sqlite3 ~/.config/hov-router/hov-router.db "ANALYZE;"

# Monthly: Clean old request history
hov-router --clear-history

# Quarterly: Update dependencies (if running from source)
cd /path/to/hov-router
bun update
```

### Backup Procedures

```bash
#!/bin/bash
# backup.sh - Run daily via cron

# The database and config file hold plaintext credentials. Without this,
# VACUUM INTO, mkdir and tar create world-readable files under a typical umask.
umask 077

BACKUP_DIR="/backup/hov-router/$(date +%Y%m%d)"
mkdir -p "$BACKUP_DIR"

# Determine config directory based on OS
if [[ "$OSTYPE" == "darwin"* ]] || [[ "$OSTYPE" == "linux-gnu"* ]]; then
    CONFIG_DIR="$HOME/.config/hov-router"
elif [[ "$OSTYPE" == "msys" ]] || [[ "$OSTYPE" == "cygwin" ]]; then
    CONFIG_DIR="$LOCALAPPDATA/hov-router"
else
    CONFIG_DIR="$HOME/.config/hov-router"  # Default fallback
fi

# Back up the database with VACUUM INTO, not the sqlite3 `.backup` command.
# The server writes continuously, and SQLite restarts an online `.backup`
# whenever another connection writes to the source, so on a busy database it
# may never finish. VACUUM INTO writes one consistent snapshot in a single
# read transaction, including changes still in the -wal file. Its target must
# not already exist, and an interrupted run can leave a partial file, so write
# to a temporary name and rename only on success.
SNAPSHOT="$BACKUP_DIR/hov-router.db"
if ! sqlite3 "$CONFIG_DIR/hov-router.db" ".timeout 30000" "VACUUM INTO '$SNAPSHOT.partial'"; then
    rm -f "$SNAPSHOT.partial"
    exit 1
fi
mv "$SNAPSHOT.partial" "$SNAPSHOT"
cp "$CONFIG_DIR/hov-router.json" "$BACKUP_DIR/" 2>/dev/null || true

# Compress
tar -czf "$BACKUP_DIR.tar.gz" "$BACKUP_DIR"
rm -rf "$BACKUP_DIR"

# Keep only last 30 days
find /backup/hov-router -name "*.tar.gz" -mtime +30 -delete
```

## Environment Variables Reference

### Core Configuration

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | 8080 | Server port |
| `LB_STRATEGY` | session | Load balancing strategy: `session`, `least-used`, `session-affinity`, or opt-in `session-drain-soonest`. Session-based strategies preserve OAuth stickiness; `least-used` spreads requests by utilization. |
| `LOG_LEVEL` | INFO | Logging level: `DEBUG`, `INFO`, `WARN`, `ERROR` |
| `LOG_FORMAT` | pretty | Log format: `pretty` (human-readable) or `json` (structured) |
| `HOV_ROUTER_DEBUG` | 0 | Enable debug mode (1/0) - enables console output |

### Advanced Configuration

| Variable | Default | Description |
|----------|---------|-------------|
| `CLIENT_ID` | 9d1c250a-e61b-44d9-88ed-5944d1962f5e | OAuth client ID for authentication |
| `SESSION_DURATION_MS` | 18000000 | Session duration in milliseconds (5 hours) |
| `RETRY_ATTEMPTS` | 3 | Number of retry attempts for failed requests |
| `RETRY_DELAY_MS` | 1000 | Initial delay between retries in milliseconds |
| `RETRY_BACKOFF` | 2 | Backoff multiplier for exponential retry delays |
| `HOV_ROUTER_CONFIG_PATH` | Platform-specific | Path to configuration file |
| `HOV_ROUTER_DB_PATH` | Platform-specific | Path to SQLite database file |
| `DATABASE_URL` | - | Not used. A value starting with `postgres://` or `postgresql://` is refused at startup; see [PostgreSQL support removed](hov-router-migration.md#postgresql-support-removed). |

### Configuration File

HoV Router also supports a JSON configuration file that takes precedence over environment variables:

```json
{
  "lb_strategy": "session",
  "client_id": "your-client-id",
  "retry_attempts": 5,
  "retry_delay_ms": 2000,
  "retry_backoff": 1.5,
  "session_duration_ms": 7200000,
  "port": 3000
}
```

The configuration file is located at:
- **Linux/macOS**: `~/.config/hov-router/config.json`
- **Windows**: `%APPDATA%\hov-router\config.json`

## Conclusion

HoV Router is designed to be flexible and scalable, supporting everything from simple local deployments to complex distributed architectures. Choose the deployment option that best fits your needs and scale as your requirements grow.

### Key Features Summary

- **Integrated Binary**: Single executable combining CLI and server functionality
- **Web Dashboard**: Access analytics and logs through a modern web interface
- **Async Database Writer**: Improved performance for high-throughput scenarios
- **Four Load-Balancing Strategies**: Choose account-level sessions, per-client affinity, utilization-based spreading, or the opt-in drain-soonest ordering
- **Binary Compilation**: Deploy as standalone executable without runtime dependencies

### Additional Resources

- [Main Documentation](./index.md)
- [Configuration Guide](./configuration.md)
- [Load Balancing Strategies](./load-balancing.md)
- [API Reference](./api-http.md)
- [GitHub Repository](https://github.com/StartupBros-com/hov-router)

## Web Dashboard

HoV Router includes a powerful web-based dashboard for monitoring and management.

### Accessing the Dashboard

```bash
# Start HoV Router server with embedded dashboard
hov-router --serve

# Or from source:
bun run hov-router

# Dashboard will be available at:
# http://localhost:8080 (or your configured port)
```

### Dashboard Features

- **Real-time Metrics**: Live system status and request analytics
- **Account Management**: View and manage Claude accounts
  - Account status and rate limits
  - Pause/unpause accounts
  - View usage statistics
  - Re-authenticate accounts
- **Request History**: Track requests with detailed information
  - Request details and timing
  - Success/failure status
  - Token usage per request
- **Analytics**: Comprehensive analytics and visualizations
  - Usage patterns over time
  - Cost breakdown
  - Performance metrics
  - Account distribution

### Remote API Connection

The HoV Router CLI can connect to a remote API server for distributed deployments:

```bash
# Set API URL for remote connection
export HOV_ROUTER_API_URL=https://hov-router.example.com
hov-router --list  # Will query the remote server
```

For support and updates, check the project repository and documentation.

### Full-restart deploys

A deploy that changes the owner/scheduler closure, runner, shared protocol/timing contract, listener topology or incompatible managed pin requires a full restart, and so does a [database change that does more than add](#database-changes). Mixed backend/worker changes also require a full restart; merge and deploy the two parts one after the other to avoid it. The deploy script refuses a full restart unless it is started with `--full-restart`, and refuses before it builds anything. Pass that flag only with the operator's go for that deploy. Compatible worker-only changes use the transaction below. First installation of the managed split requires an approved full restart. `systemctl restart` stops the unit before it starts it, and the stopping guard closes its listener and then waits for its open streams.

**The port stays open meanwhile.** The guard hands a copy of its public listener, and of its [Tailscale socket](tailscale-dashboard.md) when it has one, to systemd (`FileDescriptorStoreMax=2` and `NotifyAccess=all` in the pin), which keeps them while the unit restarts and gives them to the next runner. A connection made in between, on this machine or over Tailscale, waits in that listener's queue and the new guard answers it: it is neither refused nor answered until the old guard has drained and the new stack is up. The same holds when the runner dies, or the guard dies in a runner that was given the listener. A runner that systemd started cold (a first start, or a reboot) was not given one: a guard that dies there is replaced in about 3 s, and connections made in between are reset, until the unit has restarted once. The guard logs how each opened as `guard_listening` with `acrossRestarts` and `privateAcrossRestarts`: `held` (opened here and handed to systemd), `inherited` (taken over from the last guard) or `not_held` (systemd has no copy, so a restart refuses connections; this needs `systemd-notify --fd`, from systemd 254). `systemctl show hov-router.service -p NFileDescriptorStore` prints how many systemd has: 2 with a Tailscale socket, else 1. `systemctl stop` closes the port as before. While the unit is up but the runner keeps the stack down, waiting for disk space or held for an operator, connections wait too instead of being refused, so give a health check a time limit. The Tailscale socket's path has to outlast the restart as well, so the pin keeps the runtime directory (`RuntimeDirectoryPreserve=restart`), and a guard replaces a socket it finds there only when nothing answers on it. A rollback to a pin from before this stops the service and removes that directory first, because an older guard refuses to start while a socket is there. The restart that first installs this still refuses connections, because the old guard never handed anything over.

Left alone, the guard waits up to `GUARD_SHUTDOWN_GRACE_MS` (600 s), so one long stream keeps new connections waiting, or refused where systemd holds no listener, for 10 minutes. Claude Code retries a refused connection for about 9 minutes and then ends the turn: a 10-minute refusal on 2026-12-01 ended 6 turns. So `scripts/deploy-hov-router.sh` gives the running guard `HOV_ROUTER_DEPLOY_STOP_GRACE_SECS` (300 by default, 0 to 3600) from the moment it stops listening, and then sends SIGKILL to that one process:
- It reads the guard's PID, script and port from its health just before the restart, and signals only a process whose PID, start time and script still match. A guard it cannot verify, or that is not listening on its port or cannot be checked, keeps the full grace.
- The clock starts when the guard closes its own copy of the listener, which is when new connections start to wait and only after the runner has asked the guard to stop, so even a grace of 0 never cuts a guard that is still serving.
- It logs the number of connections the old guard still has open before the cut. Those waiting for the new guard are not among them.
- The runner sees its guard exit, stops the backend (allowed up to 80 s by default) and the tunnel, and the new stack starts.

New connections then wait, or are refused, for the grace plus that stop and startup. The cut ends only the guard's own process: its worker keeps the open streams, and the backend gives them up to 60 s more (`HOV_ROUTER_SERVER_DRAIN_MS`) before it closes them. So the longest wait with the defaults is about 6 minutes: 6 min 3 s on 2026-12-31. Streams still open then end mid-response, and Claude Code ends those turns ("Connection lost mid-response"); a request that has received no response yet is retried. The default trades the two losses. Over 48 hours of production request history, at moments with 15 or more streams in flight (21 on average), a stop would have cut:

| Grace | Streams cut, mean | 90th percentile | Moments with none cut |
|---|---|---|---|
| 60 s | 4.95 | 9 | 2% |
| 120 s | 2.28 | 5 | 17% |
| 180 s | 1.16 | 3 | 42% |
| 300 s | 0.35 | 1 | 73% |
| 420 s | 0.13 | 1 | 89% |

300 s keeps the wait about 3 minutes inside Claude Code's retry budget, leaving room for a slow start and for clients that retry for less time, while cutting no stream at most busy moments. Set `HOV_ROUTER_DEPLOY_STOP_GRACE_SECS=600` for a deploy that should keep the full drain.

A dashboard's live feeds (`/api/requests/stream`, `/api/alerts/stream`, `/api/logs/stream`) never end by themselves, so the guard ends them as soon as it stops, and whenever its backend or its worker is replaced. Before it did, one open dashboard held the port closed for the whole grace: on 2026-12-31 the last model response ended 73 s into a restart that refused connections for 6 min 3 s. The dashboard reconnects by itself.

Only the deploy cuts. Host shutdowns, a `systemctl restart` run by hand and the runner's memory recycles keep the full grace. Measured on a scratch guard with default settings and one stream held open: its port refused connections from 0.5 s after SIGTERM for the whole 600 s, and then the guard cut the stream and exited. The backend's stop and the new stack's start come on top of that. A router run without the guard, as in [systemd.md](systemd.md), waits only `HOV_ROUTER_SHUTDOWN_DRAIN_MS` (60 s): in the same test it refused connections for 61 s and reset the held request. Compatible worker replacement avoids this terminal lifecycle by retaining the listener owner. [#1101](https://github.com/StartupBros-com/hov-router/issues/1101) tracks the full restart.

### Database changes

During a backend-only deploy two builds share one database: the new one upgrades it as it starts, while the old one finishes its streams, and a rollback starts the old one again. That is safe when the upgrade only adds tables and columns. So every deploy, and `--check`, runs `scripts/hov-router-schema-check.ts`, which applies the new build's migrations to an empty in-memory copy of the live database's layout and compares the two. It opens the live database read-only, reads no rows, and takes about a second. `--check` prints the finding on a `schema:` line.

A backend-only deploy stays possible when the upgrade only adds new tables, columns at the end of existing tables, and rows in the new tables. These need a full restart:
- a table, index, trigger or column removed, renamed, changed or rebuilt;
- an index or trigger added to an existing table, since an index can refuse the old build's rows or take minutes to build;
- a foreign key into an existing table without `ON DELETE CASCADE` or `ON DELETE SET NULL`, since the old build could then no longer delete the row it points at;
- a statement the running build does not already run at startup that updates, deletes or selects rows in an existing table (the copy is empty, so what a migration would do with the rows it finds cannot be seen), or a new write to one that the source spells out but the copy never reached;
- a check that could not run: `--check` and the refusal say why.

To keep a deploy backend-only, add the column in one release and fill it from application code.

### Retained-ingress backend transactions

The managed Linux stack distinguishes terminal shutdown, backend replacement and compatible worker replacement. A terminal service shutdown closes the public listener and drains existing requests. A compatible backend-only deployment keeps that listener and its Node guard running, fences new backend dispatch, and queues a bounded number of unread requests while replacing the single Bun database/routing owner. It preserves admission, not continuous dispatch or completion. Queue expiry and forced old-stream retirement remain possible and are reported separately.

When the running backend's `/health` advertises `handoff: {"protocol": "quiesce-v1", "pid": <its pid>}`, the deployment overlaps the old backend instead of draining it first:

1. The guard fences the old generation, which holds new admission and starts that generation's retire timer (`GUARD_SHUTDOWN_GRACE_MS`, 600 s by default). Fencing also discards pooled upstream connections, so no keep-alive socket to the old backend can carry later traffic.
2. The runner sends `SIGUSR2`. The old backend stops its schedulers and usage polls, stops refreshing OAuth tokens (it may still adopt fresher tokens from the database), deletes its heartbeat row, and releases the backend port without cutting in-flight responses.
3. The transaction records `quiescing`, then `old_quiesced` only once nothing listens on the port over IPv4 or IPv6. The candidate then boots on the same port and is verified, committed and attached as below, so queued and new requests wait for the candidate's boot rather than for old streams.
4. After attach, a background reaper waits for the guard to retire the old generation, when its last request ends or the retire timer aborts it. The reaper then stops the old process by PID and start time. `/_guard/health` shows the pending retirement as `lifecycle.retiring` (generation and dispatched count) and the result as `lifecycle.lastRetireOutcome`.

A retiring request that would need a guard retry after the fence gets a 503 instead, because the port now belongs to the replacement. A backend that does not advertise the capability (Bun exits on an unhandled `SIGUSR2`), or that still listens after `RUNNER_QUIESCE_PORT_TIMEOUT_MS` (default 10000, range 100-120000), takes the drain path described below. A deployment that arrives while the previous handoff's backend is still retiring waits for it first, for up to the retire timer plus the backend stop allowance. Run one deployment at a time: if `lifecycle.retiring` is not `null`, that wait plus a drain fallback can outlast the deployment script's 800-second verification window.

The deployment script and `--check` use one classifier, `scripts/hov-router-deploy-classify.mjs`. Missing or conflicting live ownership or actual pin evidence holds deployment without stopping processes. Proven owner, runner, listener or shared protocol changes require a full restart, and so does a [database change that does more than add](#database-changes). Unchanged executable inputs require no runtime change; backend inputs alone use the backend transaction; compatible worker inputs alone use a durable worker transaction. Mixed changes require a full restart. `scripts/deploy-hov-router.sh` and its library write the unit, so a change to them requires one only when they would now write a different unit: the deploy renders the installed pin again from its own values and compares the bytes. Docs, tests, workflows under `.github/` and Markdown files are not executable inputs. Any other file, such as a Dockerfile, can at worst change the binary, so it counts as a backend input. Each file is compared with the commit its user was built from: the ingress, the selected worker or the backend. The first installation of managed workers requires the full-stack bootstrap path. No database-sharing blue/green instance is started.

Worker transactions retain the exact backend binary path, hash and source SHA: a newly compiled binary embeds the deployment SHA even when backend inputs have not changed. Immutable owner and worker dependency closures and their source identities are reported separately in `managedWorkers`. Candidate readiness binds its process/start identity, backend generation and nonce, signing context, protocol, configuration and transaction. Production sockets reach the candidate only after the actual pin and transaction-matched durable receipt agree. The previous worker remains rollback-ready through verification; rollback requires its original process and artifact proof plus the exact previous pin. If that worker has exited, rollback reports failure and holds. After release, selected-worker death restarts the verified committed bundle without replaying its requests. Owner death instead triggers terminal family/backend cleanup and pin-reconciled cold startup.

### Compatible worker classification and recovery

Run `scripts/deploy-hov-router.sh --check` before choosing a deployment path. Its actual output prefixes are:

```text
restart: backend-only (the running guard and runner stay up)
restart: compatible worker transaction: <reason>
restart: full restart: <reason>
restart: no runtime change: <reason>
restart: unknown: <reason>
```

Unknown means hold until ownership/pin evidence is resolved. Backend-only retains the owner and selected worker; worker-only retains the owner, runner and exact backend. No runtime change needs neither transaction. Imported owner/worker dependencies and backend build inputs participate in classification; a module the guard imports must be in the owner or worker list, and a test fails when one is missing.

The stable owner holds public TCP, private HTTP and authenticated control sockets and one admission scheduler. It transfers fresh paused connections to the selected worker. A retiring worker finishes accepted requests under the same active, reader, byte, recovery-wait and queue bounds and fairness. Promotion preserves original deadlines and never replays physically dispatched work. Another worker promotion waits for retirement; backend replacement can operate across both workers.

In `/_guard/health`, inspect `managedWorkers.owner`, `managedWorkers.selected`, `managedWorkers.retiring` and `managedWorkers.backend` separately. Worker and backend `sourceId` can differ; the backend's `/health` field `git_sha` still names its actual compiled source. The deployment target does not relabel retained components. The owner closure stays immutable until full restart, and a later backend-only pin preserves the selected worker.

The exact candidate pin and transaction-matched durable receipt precede worker selection. A pin write alone does not authorize the candidate; a matching receipt and pin survive a lost selection acknowledgement. Before verification completes, live rollback requires the exact previous pin and verified original worker; loss of that process fails and holds. Cold recovery can select verified previous bytes according to the durable decision. Ambiguous receipt, pin or artifact evidence holds. Selected-worker death restarts its committed bundle without replacing the backend or replaying interrupted requests. Owner death instead requires terminal worker-family/backend cleanup before reconciled cold startup.

The existing standing deployment permission covers backend-only handoff. A compatible worker verdict does not itself authorize deployment. Bootstrap and full restart require the operator's go, and the `--full-restart` flag.

**Bootstrap rollback.** Restoring the previous systemd pin alone can leave the old runner looking at the candidate's `handoff/bootstrap.json`. Before changing either file, the deploy saves the prior receipt (or records that it was absent) alongside the pin backup. On failure, it checks both files against the saved state, restores the receipt and pin, then restarts if a restart was already attempted. The two restores are separate writes: if the deployer dies between them, the legacy runner can refuse startup with `transaction_ambiguous`. Preserve the backup and its snapshot for operator recovery; restarting again does not repair a mismatched pair.

Pruning keeps one pin backup: the one this deploy took, which holds the pin it replaced and is the only backup a rollback restores. Older backups go with their `.bootstrap.json` snapshots, and a snapshot whose backup is already gone is removed, since nothing can restore from it ([#1111](https://github.com/StartupBros-com/hov-router/issues/1111)). A snapshot never counts as a backup. Binaries, guard folders and runner folders follow the same rule. Pruning keeps this deploy's own and whatever the live pin or the kept backup names, then removes the rest. A backend-only or worker deploy writes the guard, worker and runner it keeps running into its pin, so those stay. To go back further than one build, revert on `main` and deploy. `--no-prune` skips pruning entirely.

Build assets first and run local proof files separately:

```bash
bun run build:dashboard
bun run build:cli
bun test --timeout 15000 scripts/__tests__/hov-router-worker-deployment.test.ts
bun test --timeout 15000 scripts/__tests__/hov-router-deploy-worker-shell.test.ts
bun test --timeout 120000 scripts/__tests__/hov-router-managed-cutover.test.ts
bun test --timeout 120000 scripts/__tests__/hov-router-zero-account.test.ts
```

The long fixture checks fresh connections and new-worker backend responses while old public/private streams run beyond 60 seconds. Negative controls reject sparse/delayed-connect evidence, withheld responses and the old drain order. The real-Router suite rebuilds at HEAD, checks build identity and uses an isolated zero-account database. These tests do not establish production acceptance or measure queue delay separately.

**Production rollout (2026-12-02).** Managed workers were installed at `18186bfc`. The guard, backend and selected worker reported that revision, and the bootstrap receipt matched the installed pin and binary. During that full restart, the observer recorded 113 refusals in 156 health probes and a 57-second gap between successful probes. The probes did not measure the first client acceptance or individual stream cuts. [The full-restart target of at most 10 seconds remains open (#1101).](https://github.com/StartupBros-com/hov-router/issues/1101#issuecomment-7361726193)

**First compatible worker-only upgrade (2027-01-01).** `6403d4d0` to `e4ffae52` took 10 s. Of 6,234 fresh connections to the public port over the next 26 minutes none was refused or failed, and the longest gap between two successes was 0.38 s. The old worker kept an open dashboard on the private socket for 21 minutes and then exited by itself; three requests to the new worker on that socket answered in about 2 ms. Two model replies that spanned the swap finished. This does not prove full-restart availability.

The classifier observes the managed pin, recorded process identities, installed artifacts and source/build inputs. It does **not** prove that other systemd drop-ins or environment files are unchanged. A deployment accompanied by such changes still requires the full restart mandated by the repository deployment policy, even if `--check` reports a compatible class. Scratch transaction tests are not production rollout or availability acceptance.

The runner records a private, fsynced intent with a transaction ID, old generation and PID/start identity, exact prior pin hash, immutable candidate binary hash/source, candidate nonce and compatibility digest. It authenticates a permissioned local control command, replies once that intent is durable, and starts the handoff only after the deploy acknowledges the reply. A prepared intent that no deploy acknowledges goes back to the intent it replaced, so a deploy that stopped waiting cannot leave a handoff that nothing will commit. On the drain path it records draining, fences dispatch, then reaps the old PID/start before starting the candidate. While draining, the guard still sends dashboard reads (GET or HEAD outside `/v1/`, excluding paths ending in `/stream`) to the old backend; they join its generation, so the drain waits for them. Guard verification checks the executable, listener ownership, source, nonce, generation, readiness and timing contract. The candidate remains fenced until the exact systemd pin and committed phase are durable. Attach rotates the per-generation credential before releasing queued requests. Health reports the retained ingress source separately from `backendSourceSha`.

An incompatible manifest, stale command, ambiguous owner, changed pin, or unfinished transaction holds dispatch. Pre-commit failure may restore the prior compatible binary only after the candidate has been reaped and the prior pin still matches exactly. A restart reconciles the durable intent before any new database owner starts; unresolved phases require explicit operator recovery. Inspect the private `handoff/intent.json` beside the managed configuration before taking recovery action. Do not remove that journal or guess a rollback across schema changes.

### Managed accepted-request timing

The guard owns first-header acceptance before queueing or reading an upload. The new accepted cap is **1,470,000 ms**: 1,440,000 ms of work plus a 30,000 ms cleanup reserve. This is an intentional new finite limit after response commitment; healthy periodic chunks no longer permit an indefinitely long response. Existing 600,000 ms response-start, 120,000 ms idle, and user-agent-selected backend semantic/rescue budgets remain independent and may terminate earlier.

A caller may narrow the cap with `x-hov-router-timeout-ms`; it cannot expand the policy or provide trusted absolute timing. For a narrower cap, cleanup reserve is `min(30000, floor(cap/5))`. Managed timing uses the Linux boot-time clock from `/proc/uptime` with declared 10 ms precision and boot identity. It includes suspend time. Bun and Node `process.hrtime` do not share an origin in the tested Bun version and are deliberately not serialized as a common clock. Wall-clock changes cannot renew the budget. This shared-clock protocol is Linux-only; standalone ingress keeps its local lifecycle.

The bounded HMAC envelope binds original acceptance/deadlines, boot, ingress nonce, backend nonce/source/generation, request/attempt, method and path. Managed ingress rejects missing, malformed, mismatched or replayed envelopes before authentication, body admission or provider work. Pending requests retain their original acceptance when a new generation attaches. The backend publishes `accepted_request_deadline` to the native first-terminal arbiter before owned cancellation; a cancellation that remains unsettled at the original cleanup ceiling adds `cleanup_timeout` evidence without replacing that primary cause.

The supervisor permits the application's configured drain plus its 15-second cleanup watchdog and a 5-second cushion: 80 seconds at the 60-second application default. Native SQLite cleanup can still require forced retirement; candidate admission waits for positive PID/start reaping. Raising application drain requires the corresponding service stop allowance, not a hidden five-second kill.

The private ownership receipt is fsynced before backend spawn, then records the exact PID/start before readiness verification. A crash between those writes leaves an explicit ambiguous spawn and holds recovery. `/proc` permission, malformed identity and I/O errors are ambiguity; only an absent identity or positively different PID/start proves the prior process is gone. A later bootstrap of changed lifecycle/schema artifacts requires a durable receipt binding its new pin hash, binary hash, source and schema, plus no surviving recorded owner. This keeps a completed earlier transaction from either blocking a valid later bootstrap or authorizing a stale binary.

Owned response cancellation settles no later than the original accepted cleanup ceiling, including downstream cancellation and responses returned after expiry. Uncooperative cleanup emits the fixed secondary `cleanup_timeout` without replacing the selected primary cause. This bounds the wrapper's settlement; it does not prove an arbitrary noncooperating native resource obeyed cancellation. Supervisor process reaping remains the final ownership boundary.

The installed binary filename includes its complete content SHA-256 in addition to version and source identity. Rebuilding the same source from a different verified snapshot may produce different Bun bytes; each artifact remains immutable and a same-source retry can safely select the newly built artifact. Identical bytes reuse the existing path. Pruning protects the current and captured previous binary paths and removes only recognized guard/runner module sets.

Committed accepted-deadline failures use the downstream protocol: Messages gets an Anthropic SSE error, Responses gets `response.failed`, and Chat gets an OpenAI data-only error without a success `[DONE]`. Responses retains only bounded identity/model/sequence metadata while observing frames under the existing transport limits; it does not retain streamed output or fabricate usage. A committed non-stream JSON response, including Responses compact, closes with the typed internal cause rather than appending an SSE frame. The native terminal recorder still selects the cause before cancellation.
