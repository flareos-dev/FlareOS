# Worker Proxy Setup & Operations Guide

## 1. Required Cloudflare Permissions

### Primary Gateway Account (Account A)
Your API Token or OAuth connection for Account A requires:
- **Account → Workers Scripts → Edit**: Deploy and update `flareos-proxy`.
- **Zone → Zone → Read**: List available zones in Account A.
- **Zone → Workers Routes → Edit**: Create, reassign, and delete wildcard Worker Routes (`*.sub.example.com/*`).
- **Zone → DNS → Read** *(Optional)*: Allows FlareOS to check if a proxied DNS record exists for your public hostname.
- **Zone → DNS → Edit** *(Optional)*: Allows one-click creation of a proxied `A` placeholder record (`192.0.2.1`) if missing.

### Secondary Worker Accounts (Account B, C, ...)
Your connection for each secondary account requires:
- **Account → Workers Scripts → Read** *(or Edit if deploying from FlareOS)*: List Worker scripts and inspect `workers.dev` subdomain status.

## 2. Step-by-Step Setup

1. **Connect Primary and Secondary Accounts**: Add Account A and Accounts B/C in **Cloudflare Accounts** using scoped API Tokens or Cloudflare OAuth.
2. **Verify Secondary Worker URL**: Ensure your target Worker in Account B has its `workers.dev` route enabled (or use the **Enable workers.dev Route on Worker** action in the Create Proxy wizard). Never guess `*.workers.dev` hostnames—FlareOS reads the actual account subdomain and script status from Cloudflare API v4.
3. **Open Worker Proxy → Create Proxy**:
   - Select **Primary Account (Account A)** and **Primary Zone** (e.g. `example.com`).
   - Select **Secondary Account (Account B)** and **Target Worker Script** (e.g. `api-worker`).
   - Enter **Public Proxy Hostname** (e.g. `api.sub.example.com`) and verify or customize the **Wildcard Worker Route Pattern** (default: `*.sub.example.com/*`).
   - Click **Check DNS** to inspect whether a proxied DNS record exists in Account A. If missing, either click **Create Proxied DNS A Record** (if `Zone:DNS:Edit` is granted) or create a proxied (`orange-cloud`) `A` (`192.0.2.1`), `AAAA` (`100::`), or `CNAME` record manually in Cloudflare DNS.
   - Review header forwarding policies (default strips `Authorization`, `Cookie`, and `Set-Cookie`, and sets sanitized `X-Forwarded-Host`).
   - Confirm remote deployment and click **Save, Deploy Proxy & Verify**.

## 3. Adding Additional Secondary Accounts on the Same Wildcard Route

To expose `billing.sub.example.com` backed by `billing-worker` in Account C:
1. Create a second mapping using the same **Primary Account**, **Zone**, **Proxy Script (`flareos-proxy`)**, and **Wildcard Route (`*.sub.example.com/*`)**.
2. FlareOS detects the existing shared route, reuses it without duplicating Cloudflare routes, updates `flareos-proxy` bindings and KV, and routes `billing.sub.example.com` independently.

## 4. Troubleshooting

| Symptom | Cause | Resolution |
|---|---|---|
| Browser cannot resolve `api.sub.example.com` (`NXDOMAIN`) | Wildcard Worker Route exists, but no proxied DNS record was created in Account A. | Create an orange-cloud proxied `A` (`192.0.2.1`) or `CNAME` record for `api.sub.example.com` or `*.sub` in Cloudflare DNS. |
| `403` when checking/creating DNS | Primary API Token lacks `Zone:DNS:Read` or `Zone:DNS:Edit`. | Add the record manually in the Cloudflare Dashboard or expand the token's Zone DNS permissions. |
| `503 Proxy Mapping Disabled` | Mapping was explicitly disabled in Worker Proxy. | Click **Enable** on the mapping row. Sibling mappings remain unaffected. |
| `502` or `504` from proxy | Secondary `workers.dev` Worker is unreachable, disabled, or timed out (`15s`). | Verify the Secondary Worker's `workers.dev` URL in **Proxy Details → Run Proxy Test** and inspect `Proxy Logs`. |
| `409 Conflict` when deleting route | One or more mappings still reference the wildcard route. | Delete dependent mappings first; the final deletion can automatically remove the unused Cloudflare route. |
