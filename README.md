# FlareOS

*One dashboard. Multiple Cloudflare accounts. Centralized Worker deployments.*

FlareOS is a multi-tenant SaaS control plane that connects independent Cloudflare accounts via scoped API Tokens or Cloudflare OAuth 2.0, synchronizes Worker inventories, manages multi-module JS/TS source packages, and orchestrates isolated bulk deployments across 1 to 100+ Cloudflare accounts.

## Core Capabilities

- **Multi-Account Connectivity**: Connect accounts via scoped Cloudflare API Tokens or Cloudflare OAuth 2.0 (Authorization Code + PKCE).
- **AES-256-GCM Credential Vault**: All API tokens, OAuth access/refresh tokens, and Worker secrets are encrypted at rest via Web Crypto AES-256-GCM and never returned to browser clients.
- **Worker Inventory Synchronization**: Manual and scheduled (Cron Trigger) sync fetching scripts, versions, deployments, and settings while detecting remote deletions and external modifications without overwriting managed projects.
- **Multi-Module Project Workspace**: Manage JS/TS/JSON/SQL/HTML files, upload `.zip` packages (with Zip-Slip traversal protection), configure compatibility dates/flags, and manage bindings and encrypted secrets.
- **Bulk Deployment Engine**: Deploy one project to selected or all connected accounts with per-account script name overrides, `create-new` / `update-existing` modes, Cloudflare Queues concurrency, idempotency keys, exponential backoff retries, cancellation, and CSV/JSON reports.
- **Centralized Worker Proxy**: Expose Workers deployed in secondary accounts (`*.workers.dev`) through custom hostnames and wildcard Worker Routes (`*.sub.example.com/*`) managed in a single Primary Account with SSRF protection, sanitized forwarding headers, and live metadata logging.
- **Version History & Rollback**: Immutable source and configuration snapshots preserved in R2 with per-account or bulk rollback.

## Quick Start (Local Development)

```bash
npm install
npm run test
npm run dev
```

Open `http://localhost:3000` and register an organization and Super Admin user.

## One-Click Deploy to Cloudflare

FlareOS is pre-configured for zero-config Cloudflare deployment with automatic provisioning and assignment of **D1 (`DB`)**, **R2 (`SOURCE_BUCKET`)**, and **KV (`APP_KV`)** — compatible with both **Workers Free** and **Workers Paid** plans:

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/your-org/flareos)

*(Replace the `url=` query parameter with your forked Git repository URL.)*

Or deploy from your terminal in one command:

```bash
npm install
npm run deploy
```

On first request, FlareOS automatically initializes all D1 schema tables (`ensureD1SchemaBootstrapped`), routes `/api/*` and `/_proxy-gateway/*` ahead of SPA static assets (`run_worker_first`), persists a fallback AES-256-GCM key in `APP_KV` if `ENCRYPTION_KEY` is not yet set, and executes deployment jobs asynchronously without requiring Cloudflare Queues. See [DEPLOYMENT.md](./DEPLOYMENT.md) for optional custom domain, Worker Secrets, OAuth, and Queues scaling setup.

## Documentation

- [ARCHITECTURE.md](./ARCHITECTURE.md) — System architecture, module boundaries, and queue pipeline
- [DATABASE.md](./DATABASE.md) — D1 relational schema and migration guide
- [SECURITY.md](./SECURITY.md) — Threat model, encryption, RBAC, and security checklist
- [DEPLOYMENT.md](./DEPLOYMENT.md) — Exact Cloudflare D1, R2, Queues, KV, OAuth, and Worker deployment commands
- [API.md](./API.md) — Documented REST API endpoints
- [PROXY_ARCHITECTURE.md](./PROXY_ARCHITECTURE.md) — Multi-account Worker Proxy architecture, wildcard routes, and observability boundaries
- [PROXY_SETUP.md](./PROXY_SETUP.md) — Token permissions, DNS prerequisites, setup steps, and troubleshooting
- [PROXY_API.md](./PROXY_API.md) — Worker Proxy REST API reference
- [PROXY_SECURITY.md](./PROXY_SECURITY.md) — Multi-tenant proxy security model and protections
- [CONTRIBUTING.md](./CONTRIBUTING.md) — Development workflow and testing standards

