# Production Deployment Guide (Cloudflare Workers)

**FlareOS** runs natively on **Cloudflare Workers** backed by **D1**, **R2**, **KV**, **Cron Triggers**, **Worker Secrets**, and optional **Cloudflare Queues**.

---

## Option A: One-Click Deploy / Zero-Config `npm run deploy` (Recommended)

`wrangler.toml` omits static resource IDs and hardcoded bucket names so Cloudflare automatically creates, provisions, and binds:
- **D1 Database** (`DB`) — with automatic runtime schema bootstrap on the first request/cron/queue invocation (`src/worker/d1-bootstrap.ts`), so no manual `wrangler d1 create` or `migrations apply` is needed before first launch.
- **R2 Bucket** (`SOURCE_BUCKET`) — automatically provisioned and bound for Worker source bundles and revision snapshots.
- **KV Namespace** (`APP_KV`) — automatically provisioned and bound for rate limiting, session state, OAuth state, and durable fallback encryption keys when `ENCRYPTION_KEY` is not manually set.
- **SPA + API Routing** — `[assets]` serves the React dashboard with `run_worker_first = ["/api/*", "/_proxy-gateway/*"]` so API routes and proxy health checks always execute in the Worker before SPA fallback.
- **Workers Free & Paid Compatible** — `[[queues]]` are disabled by default in `wrangler.toml`; when `DEPLOY_QUEUE` is unbound, FlareOS executes deployments cleanly via `ctx.waitUntil` / inline tasks.

### 1. Deploy via Cloudflare Dashboard Button

Click **Deploy to Cloudflare** from your Git repository:

```markdown
[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/your-org/flareos)
```

Cloudflare automatically builds (`npm run build`), provisions D1 (`DB`), R2 (`SOURCE_BUCKET`), and KV (`APP_KV`), assigns all bindings, and deploys `flareos`.

### 2. Or Deploy via CLI

```bash
npm install
npx wrangler login
npm run deploy
```

(`npm run deploy` runs `npm run build && npx wrangler deploy`.)

---

## Option B: Production Hardening & High-Scale Setup (Optional)

### 1. Install & Verify Locally

```bash
npm install
npm run lint
npm run test
npm run build
```

### 2. Configure Explicit Application Secrets (Recommended for Production)

If `ENCRYPTION_KEY` is unset, FlareOS automatically generates and persists a 256-bit key in `APP_KV`. For strict secret isolation, push explicit 32-byte secrets via Wrangler:

```bash
openssl rand -base64 32 | npx wrangler secret put ENCRYPTION_KEY
openssl rand -base64 32 | npx wrangler secret put SESSION_SECRET
echo "https://flareos.your-domain.com" | npx wrangler secret put APP_URL
```

### 3. Enable Dedicated Cloudflare Queues (Workers Paid Plan)

For high-concurrency bulk deployments across 50–100+ accounts with dead-letter queues and automatic delayed retries:

1. Create the queues:
```bash
npx wrangler queues create flareos-deploy-dlq
npx wrangler queues create flareos-deploy-queue
```
2. Uncomment the `[[queues.producers]]` and `[[queues.consumers]]` sections in `wrangler.toml`.
3. Re-deploy with `npm run deploy`.

### 4. Apply Manual D1 Migrations (Optional)

Runtime bootstrap keeps auto-assigned D1 databases up to date automatically. If you prefer explicit Wrangler CLI migrations on a named database:

```bash
npm run deploy:migrate
```

### 5. Register Cloudflare OAuth 2.0 Application (Optional for OAuth Account Connections)

1. Open your Cloudflare Dashboard -> **Manage Account** -> **OAuth clients** (or register your OAuth 2.0 application).
2. Register the exact Authorized Redirect URI(s) for your environment:
   - **Development Preview**: `https://ais-dev-5mac5joeoapolngtt7iwvo-228018365095.asia-east1.run.app/api/accounts/oauth/callback`
   - **Shared Preview**: `https://ais-pre-5mac5joeoapolngtt7iwvo-228018365095.asia-east1.run.app/api/accounts/oauth/callback`
   - **Your Cloudflare Production Domain**: `https://flareos.your-domain.com/api/accounts/oauth/callback`
3. Configure requested scopes:
   `openid profile email offline_access workers-platform.read workers-platform.write account:read`
4. Store OAuth credentials as Worker Secrets:
```bash
npx wrangler secret put CLOUDFLARE_OAUTH_CLIENT_ID
npx wrangler secret put CLOUDFLARE_OAUTH_CLIENT_SECRET
```

### 6. API Token Permissions for Target Cloudflare Accounts

When connecting independent Cloudflare accounts via the API Token Wizard, create a scoped token in the target account's Cloudflare Dashboard with:
- **Account -> Account Settings -> Read**
- **Account -> Workers Scripts -> Edit**
- *(Optional)* **Account -> Workers KV Storage / R2 / D1 -> Edit** if managing remote resources

For the **Primary Gateway Account** (hosting the centralized Proxy Worker and public zones/routes), additionally include:
- **Zone -> Zone -> Read**
- **Zone -> Workers Routes -> Edit**

### 7. Centralized Worker Proxy: Wildcard Worker Routes vs Custom Domains & DNS

- **Wildcard Worker Routes (Supported)**: Cloudflare supports wildcard Worker Routes on zones (for example, `*.sub.example.com/*`) routed to your Primary Proxy Worker. Multiple secondary Workers (from Accounts B, C, D) can share a single wildcard Worker Route in Account A cleanly.
- **DNS Setup Required**: Creating a Worker Route does **not** automatically create Cloudflare DNS records. In Account A's DNS dashboard for the target zone, add proxied (orange-cloud) `A`, `AAAA`, or `CNAME` records (e.g., `api.sub` or `*.sub` if your zone plan supports wildcard proxy DNS) so requests resolve through Cloudflare's edge before hitting the Worker Route.
- **Custom Domains Limitation**: Cloudflare Workers **Custom Domains** do **not** support wildcard hostnames (`*.sub.example.com`). If you prefer Custom Domains instead of Worker Routes, each hostname must be configured explicitly as its own Custom Domain with DNS managed by Cloudflare.
- **Secondary Worker Origins**: Secondary Workers must have their `workers.dev` route enabled (or specify an explicit verified custom HTTPS origin) so Account A's Primary Proxy Worker can forward traffic over HTTPS.

### 8. Custom Domain Setup

Add routes or a custom domain in `wrangler.toml` or Cloudflare Dashboard -> **Workers & Pages** -> **flareos** -> **Settings** -> **Domains & Routes**. Update the `APP_URL` secret to match your custom domain.

