# Security Architecture & Threat Model

## Threat Model

| Threat Vector | Mitigation Implemented |
| --- | --- |
| **Credential Theft from Database** | API tokens, OAuth access/refresh tokens, PKCE verifiers, and Worker `secret_text` bindings are encrypted with Web Crypto AES-256-GCM using a 256-bit key derived from `ENCRYPTION_KEY` (stored in Cloudflare Worker Secrets, never D1). Unique 12-byte random IVs and `key_version` tags are stored per record. |
| **Credential Leakage to Browser** | `sanitizeAccountForClient()` strips all encrypted columns. `secret_text` bindings return `plain_value = NULL` and `isSecretConfigured = true` after saving. `redactSecrets()` scrubs `Bearer` tokens, JWTs, and Cloudflare tokens from logs and API errors. |
| **Password Cracking** | Passwords are hashed using Argon2id (`@noble/hashes/argon2`) with 16-byte random cryptographic salts and constant-time equality checks. |
| **Cross-Tenant Data Access (IDOR)** | Every D1 query scopes by `auth.organizationId` derived strictly from the server-verified session record. Browser-supplied `userId` or `organizationId` fields are ignored. |
| **Privilege Escalation** | `requireRole()` enforces `viewer < developer < org_admin < super_admin` on all mutating and administrative routes. |
| **CSRF Attacks** | Cookie-authenticated `POST`/`PUT`/`PATCH`/`DELETE` requests require a session-bound `X-CSRF-Token` or verified matching `Origin` + `X-Requested-With: WorkerManager`. Session cookies use `HttpOnly; Secure; SameSite=None; Partitioned`. |
| **Zip Slip / Path Traversal** | `sanitizeModulePath()` rejects `..`, `.`, absolute paths, Windows backslashes, null bytes, non-alphanumeric path segments, and unsupported extensions. Uploads are capped at 10 MB. |
| **OAuth State Tampering & Replay** | OAuth `state` is hashed with SHA-256, bound to `organization_id` + `user_id`, expires in 10 minutes, and is atomically marked `consumed_at` on callback. PKCE `S256` protects the code exchange. |
| **SQL Injection** | All D1/SQLite queries use parameterized `?` bindings (`stmt.bind(...)`). |
| **Brute-Force & Abuse** | `APP_KV` sliding-window rate limiting protects `/api/auth/register`, `/api/auth/login`, `/api/auth/forgot-password`, `/api/accounts/token`, `/api/deployments`, and `/api/proxy/mappings`. |
| **Worker Proxy SSRF & Header Spoofing** | Proxy mappings validate public hostnames strictly, enforce HTTPS upstream origins, block private/loopback/link-local IP ranges (`127.0.0.0/8`, `10.0.0.0/8`, `169.254.169.254`, `172.16.0.0/12`, `192.168.0.0/16`, `localhost`), disable redirects (`redirect: 'manual'`), never blindly copy `Host` headers, sanitize `X-Forwarded-Host` / `X-Forwarded-Proto`, strip `Authorization`, `Cookie`, and `Set-Cookie` by default, and redact all logs. |
| **Shared Wildcard Route Destruction** | Deleting one proxy mapping checks remaining dependencies on `(zone_id, route_pattern)` and refuses to delete Cloudflare Zone Worker Routes shared by other active mappings. |

## Security Checklist

- [x] Argon2id password hashing
- [x] HTTP-only secure cookies & SHA-256 hashed session tokens
- [x] CSRF verification on cookie mutations
- [x] Strict origin-checked CORS (no `*` with credentials)
- [x] Parameterized SQL across all endpoints
- [x] AES-256-GCM credential & secret encryption
- [x] Secret redaction in logs and API responses
- [x] ZIP path traversal & size validation
- [x] SSRF prevention, header sanitization, and metadata-only proxy logging
- [x] Organization isolation & RBAC enforcement
- [x] Comprehensive audit logging
