import { decryptSecret } from '../worker/crypto';
import { getEncryptionKey } from '../worker/security';
import type { D1DatabaseLike, KVNamespaceLike, WorkerEnv } from '../worker/types';
import {
  DEFAULT_GATEWAY_POLICY,
  DEFAULT_HEADER_POLICY,
  isValidPublicHostname,
  normalizeHostname,
  validateUpstreamUrl,
  type HeaderForwardPolicy,
  type ProxyGatewayPolicy,
} from './proxy-config';
import { ProxyError } from './proxy-errors';

export interface ProxyRouteTarget {
  mappingId: string;
  organizationId: string;
  publicHostname: string;
  upstreamUrl: string;
  upstreamHostname: string;
  status: 'active' | 'disabled' | 'pending' | 'error';
  headerPolicy: HeaderForwardPolicy;
  gatewayPolicy: ProxyGatewayPolicy;
}

export interface ProxyEnvBindings {
  DB?: D1DatabaseLike;
  APP_KV?: KVNamespaceLike;
  PROXY_KV?: KVNamespaceLike;
  PROXY_MAPPINGS_JSON?: string;
  ENCRYPTION_KEY?: string;
}

export function getProxyKvKey(hostname: string): string {
  return `proxy:host:${normalizeHostname(hostname)}`;
}

function parseHeaderPolicy(raw?: string | HeaderForwardPolicy | null): HeaderForwardPolicy {
  if (!raw) return { ...DEFAULT_HEADER_POLICY };
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return {
      forwardAuthorization: Boolean(parsed.forwardAuthorization),
      forwardCookies: Boolean(parsed.forwardCookies),
      addForwardedHost: parsed.addForwardedHost !== false,
    };
  } catch {
    return { ...DEFAULT_HEADER_POLICY };
  }
}

export function parseGatewayPolicy(raw?: string | ProxyGatewayPolicy | null): ProxyGatewayPolicy {
  if (!raw) return { ...DEFAULT_GATEWAY_POLICY };
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return {
      rateLimitPerMinute:
        typeof parsed.rateLimitPerMinute === 'number' && parsed.rateLimitPerMinute > 0
          ? Math.floor(parsed.rateLimitPerMinute)
          : null,
      requireApiKey: Boolean(parsed.requireApiKey),
      apiKeyHashSha256: parsed.apiKeyHashSha256 || null,
      apiKeyHint: parsed.apiKeyHint || null,
      requireJwt: Boolean(parsed.requireJwt),
      jwtSecret: parsed.jwtSecret || null,
      corsEnabled: Boolean(parsed.corsEnabled),
      corsAllowOrigin: parsed.corsAllowOrigin || '*',
      ipAllowlist: Array.isArray(parsed.ipAllowlist)
        ? parsed.ipAllowlist.map((ip: unknown) => String(ip).trim()).filter(Boolean)
        : [],
    };
  } catch {
    return { ...DEFAULT_GATEWAY_POLICY };
  }
}

/**
 * Resolves a public hostname into a validated active upstream target.
 * Order of lookup:
 *   1. KV cache (`PROXY_KV` or `APP_KV`)
 *   2. D1 `worker_proxy_mappings`
 *   3. `PROXY_MAPPINGS_JSON` binding (for standalone deployed Account A Proxy Worker)
 */
export async function resolveProxyTarget(
  rawHostname: string,
  env: ProxyEnvBindings
): Promise<ProxyRouteTarget> {
  const hostname = normalizeHostname(rawHostname);
  if (!isValidPublicHostname(hostname)) {
    throw new ProxyError('INVALID_HOSTNAME', 'The requested hostname is malformed or invalid.', 400);
  }

  let candidate: ProxyRouteTarget | null = null;

  // 1. Check KV cache first
  const kv = env.PROXY_KV ?? env.APP_KV;
  if (kv) {
    const cached = await kv.get(getProxyKvKey(hostname)).catch(() => null);
    if (cached) {
      try {
        const parsed = JSON.parse(cached) as Partial<ProxyRouteTarget>;
        if (parsed.upstreamUrl && parsed.publicHostname === hostname) {
          candidate = {
            mappingId: parsed.mappingId || 'kv-cached',
            organizationId: parsed.organizationId || 'unknown',
            publicHostname: hostname,
            upstreamUrl: parsed.upstreamUrl,
            upstreamHostname: parsed.upstreamHostname || new URL(parsed.upstreamUrl).hostname,
            status: parsed.status || 'active',
            headerPolicy: parseHeaderPolicy(parsed.headerPolicy),
            gatewayPolicy: parseGatewayPolicy(parsed.gatewayPolicy),
          };
        }
      } catch {
        // Ignore malformed KV cache entry and fall through to D1
      }
    }
  }

  // 2. Fallback to D1 registry
  if (!candidate && env.DB) {
    const row = await env.DB.prepare(
      `SELECT id, organization_id, public_hostname, upstream_worker_url, status,
              header_policy_json, gateway_policy_json, jwt_secret_encrypted, jwt_secret_iv
       FROM worker_proxy_mappings
       WHERE public_hostname = ?
       LIMIT 1`
    )
      .bind(hostname)
      .first<{
        id: string;
        organization_id: string;
        public_hostname: string;
        upstream_worker_url: string;
        status: 'active' | 'disabled' | 'pending' | 'error';
        header_policy_json: string;
        gateway_policy_json?: string;
        jwt_secret_encrypted?: string | null;
        jwt_secret_iv?: string | null;
      }>();

    if (row) {
      const validation = validateUpstreamUrl(row.upstream_worker_url, { allowCustomHttpsOrigin: true });
      const gatewayPolicy = parseGatewayPolicy(row.gateway_policy_json);
      if (gatewayPolicy.requireJwt && row.jwt_secret_encrypted && row.jwt_secret_iv) {
        try {
          const encKey = getEncryptionKey(env as unknown as WorkerEnv);
          gatewayPolicy.jwtSecret = await decryptSecret(row.jwt_secret_encrypted, row.jwt_secret_iv, encKey);
        } catch {
          // Leave unset if key unavailable
        }
      }
      candidate = {
        mappingId: row.id,
        organizationId: row.organization_id,
        publicHostname: hostname,
        upstreamUrl: row.upstream_worker_url,
        upstreamHostname: validation.hostname || '',
        status: row.status,
        headerPolicy: parseHeaderPolicy(row.header_policy_json),
        gatewayPolicy,
      };

      if (kv) {
        await kv
          .put(getProxyKvKey(hostname), JSON.stringify(candidate), { expirationTtl: 300 })
          .catch(() => {});
      }
    }
  }

  // 3. Fallback to static PROXY_MAPPINGS_JSON binding on standalone deployed Primary Proxy Worker
  if (!candidate && env.PROXY_MAPPINGS_JSON) {
    try {
      const map = JSON.parse(env.PROXY_MAPPINGS_JSON) as Record<
        string,
        {
          mappingId?: string;
          organizationId?: string;
          upstreamUrl: string;
          status?: 'active' | 'disabled' | 'pending' | 'error';
          headerPolicy?: HeaderForwardPolicy;
          gatewayPolicy?: ProxyGatewayPolicy;
        }
      >;
      const entry = map[hostname];
      if (entry) {
        const validation = validateUpstreamUrl(entry.upstreamUrl, { allowCustomHttpsOrigin: true });
        candidate = {
          mappingId: entry.mappingId || 'static-binding',
          organizationId: entry.organizationId || 'standalone',
          publicHostname: hostname,
          upstreamUrl: entry.upstreamUrl,
          upstreamHostname: validation.hostname || '',
          status: entry.status || 'active',
          headerPolicy: parseHeaderPolicy(entry.headerPolicy),
          gatewayPolicy: parseGatewayPolicy(entry.gatewayPolicy),
        };
      }
    } catch {
      // Ignore parse failure
    }
  }

  if (!candidate) {
    throw new ProxyError(
      'UNKNOWN_HOSTNAME',
      `No Worker Proxy mapping is configured for hostname "${hostname}".`,
      404
    );
  }

  if (candidate.status === 'disabled') {
    throw new ProxyError(
      'MAPPING_DISABLED',
      `The Worker Proxy mapping for "${hostname}" is currently disabled.`,
      503
    );
  }

  if (candidate.status !== 'active') {
    throw new ProxyError(
      'MAPPING_DISABLED',
      `The Worker Proxy mapping for "${hostname}" is not active (status: ${candidate.status}).`,
      503
    );
  }

  const upstreamCheck = validateUpstreamUrl(candidate.upstreamUrl, { allowCustomHttpsOrigin: true });
  if (!upstreamCheck.valid || !upstreamCheck.normalizedUrl || !upstreamCheck.hostname) {
    throw new ProxyError(
      'INVALID_UPSTREAM_URL',
      upstreamCheck.error || 'Configured upstream Worker URL failed security validation.',
      502
    );
  }

  return {
    ...candidate,
    upstreamUrl: upstreamCheck.normalizedUrl,
    upstreamHostname: upstreamCheck.hostname,
  };
}
