import { buildPrimaryProxyWorkerModules, type ProxyMappingBindingEntry } from '../../proxy-worker/bundle-builder';
import { getProxyKvKey, parseGatewayPolicy } from '../../proxy-worker/hostname-resolver';
import {
  DEFAULT_GATEWAY_POLICY,
  DEFAULT_HEADER_POLICY,
  isValidPublicHostname,
  normalizeHostname,
  validateUpstreamUrl,
  type HeaderForwardPolicy,
  type ProxyGatewayPolicy,
} from '../../proxy-worker/proxy-config';
import { handleProxyRequest } from '../../proxy-worker/proxy-router';
import { CloudflareApiClient, CloudflareApiException } from '../cloudflare-api';
import { decryptSecret, encryptSecret, generateUuid, redactSecrets, sha256Hex } from '../crypto';
import { getEncryptionKey } from '../security';
import type { WorkerEnv } from '../types';
import { dispatchAlertEvent } from './alerts';
import { resolveAccountToken, type CloudflareAccountRow } from './credentials';

export type ProxyOperationStatus =
  | 'Draft'
  | 'Validating'
  | 'Deploying Proxy'
  | 'Configuring Route'
  | 'Configuring DNS'
  | 'Verifying'
  | 'Active'
  | 'Failed'
  | 'Disabled';

export interface ProxyOperationStep {
  step: ProxyOperationStatus;
  status: 'completed' | 'failed' | 'skipped' | 'running';
  message: string;
  timestamp: string;
}

export interface ProxyMappingRow {
  id: string;
  organization_id: string;
  primary_cloudflare_account_id: string;
  primary_zone_id: string;
  primary_zone_name: string;
  proxy_worker_script_name: string;
  public_hostname: string;
  route_pattern: string;
  route_id: string | null;
  route_status: 'active' | 'pending' | 'error' | 'removed';
  secondary_cloudflare_account_id: string;
  worker_project_id: string | null;
  secondary_worker_script_name: string;
  upstream_worker_url: string;
  status: 'active' | 'disabled' | 'pending' | 'error';
  operation_status?: ProxyOperationStatus;
  health_status: 'healthy' | 'unhealthy' | 'unknown';
  health_check_path: string;
  last_health_check_at: string | null;
  last_health_latency_ms: number | null;
  last_health_error: string | null;
  header_policy_json: string;
  gateway_policy_json?: string;
  jwt_secret_encrypted?: string | null;
  jwt_secret_iv?: string | null;
  deployment_step_error: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface GatewayPolicyInput {
  rateLimitPerMinute?: number | null;
  requireApiKey?: boolean;
  apiKey?: string | null;
  requireJwt?: boolean;
  jwtSecret?: string | null;
  corsEnabled?: boolean;
  corsAllowOrigin?: string | null;
  ipAllowlist?: string[];
}

export function sanitizeGatewayPolicyForApi(
  rawJson?: string | null,
  hasJwtEncrypted?: boolean
): {
  rateLimitPerMinute: number | null;
  requireApiKey: boolean;
  apiKeyConfigured: boolean;
  apiKeyHint: string | null;
  requireJwt: boolean;
  jwtConfigured: boolean;
  corsEnabled: boolean;
  corsAllowOrigin: string;
  ipAllowlist: string[];
} {
  const p = parseGatewayPolicy(rawJson);
  return {
    rateLimitPerMinute: p.rateLimitPerMinute ?? null,
    requireApiKey: Boolean(p.requireApiKey),
    apiKeyConfigured: Boolean(p.apiKeyHashSha256),
    apiKeyHint: p.apiKeyHint ?? null,
    requireJwt: Boolean(p.requireJwt),
    jwtConfigured: Boolean(hasJwtEncrypted || p.jwtSecret),
    corsEnabled: Boolean(p.corsEnabled),
    corsAllowOrigin: p.corsAllowOrigin || '*',
    ipAllowlist: p.ipAllowlist || [],
  };
}

async function prepareGatewayPolicyPersistence(
  env: WorkerEnv,
  input: GatewayPolicyInput | undefined,
  existingJson?: string | null,
  existingJwtEnc?: string | null,
  existingJwtIv?: string | null
): Promise<{
  gatewayPolicyJson: string;
  jwtSecretEncrypted: string | null;
  jwtSecretIv: string | null;
}> {
  const prev = parseGatewayPolicy(existingJson);
  const next: ProxyGatewayPolicy = {
    rateLimitPerMinute:
      input?.rateLimitPerMinute !== undefined
        ? input.rateLimitPerMinute && input.rateLimitPerMinute > 0
          ? Math.floor(input.rateLimitPerMinute)
          : null
        : prev.rateLimitPerMinute ?? null,
    requireApiKey: input?.requireApiKey ?? prev.requireApiKey ?? false,
    apiKeyHashSha256: prev.apiKeyHashSha256 ?? null,
    apiKeyHint: prev.apiKeyHint ?? null,
    requireJwt: input?.requireJwt ?? prev.requireJwt ?? false,
    corsEnabled: input?.corsEnabled ?? prev.corsEnabled ?? false,
    corsAllowOrigin:
      input?.corsAllowOrigin !== undefined
        ? input.corsAllowOrigin?.trim() || '*'
        : prev.corsAllowOrigin || '*',
    ipAllowlist:
      input?.ipAllowlist !== undefined
        ? input.ipAllowlist.map((s) => s.trim()).filter(Boolean)
        : prev.ipAllowlist || [],
  };

  if (input?.apiKey && input.apiKey.trim().length > 0) {
    const cleanKey = input.apiKey.trim();
    next.apiKeyHashSha256 = sha256Hex(cleanKey);
    next.apiKeyHint = cleanKey.length >= 4 ? `••••${cleanKey.slice(-4)}` : '••••';
    next.requireApiKey = true;
  } else if (input?.requireApiKey === false) {
    next.requireApiKey = false;
  }

  let jwtSecretEncrypted = existingJwtEnc ?? null;
  let jwtSecretIv = existingJwtIv ?? null;
  if (input?.jwtSecret && input.jwtSecret.trim().length > 0) {
    const enc = await encryptSecret(input.jwtSecret.trim(), getEncryptionKey(env), env.ENCRYPTION_KEY_VERSION || 'v1');
    jwtSecretEncrypted = enc.ciphertext;
    jwtSecretIv = enc.iv;
    next.requireJwt = true;
  } else if (input?.requireJwt === false) {
    next.requireJwt = false;
  }

  return {
    gatewayPolicyJson: JSON.stringify(next),
    jwtSecretEncrypted,
    jwtSecretIv,
  };
}

export function deriveDefaultWildcardPattern(publicHostname: string, zoneName: string): string {
  const host = normalizeHostname(publicHostname);
  const zone = normalizeHostname(zoneName);
  if (host === zone) {
    return `${zone}/*`;
  }
  const suffix = `.${zone}`;
  if (!host.endsWith(suffix)) {
    return `${host}/*`;
  }
  const subPart = host.slice(0, -suffix.length);
  const labels = subPart.split('.');
  if (labels.length >= 2) {
    return `*.${labels.slice(1).join('.')}.${zone}/*`;
  }
  return `*.${zone}/*`;
}

export function hostnameMatchesRoutePattern(publicHostname: string, routePattern: string): boolean {
  const host = normalizeHostname(publicHostname);
  const cleanPattern = routePattern.trim().toLowerCase().replace(/\/\*$/, '').replace(/\/.*$/, '');
  if (cleanPattern.startsWith('*.')) {
    const base = cleanPattern.slice(2);
    return host.endsWith(`.${base}`) && host.length > base.length + 1;
  }
  return host === cleanPattern;
}

export function validateHostnameBelongsToZone(publicHostname: string, zoneName: string): boolean {
  const host = normalizeHostname(publicHostname);
  const zone = normalizeHostname(zoneName);
  if (!isValidPublicHostname(host)) return false;
  return host === zone || host.endsWith(`.${zone}`);
}

async function getConnectedOrgAccount(
  env: WorkerEnv,
  organizationId: string,
  accountId: string,
  label: string
): Promise<CloudflareAccountRow> {
  const account = await env.DB.prepare(
    `SELECT * FROM cloudflare_accounts WHERE id = ? AND organization_id = ?`
  )
    .bind(accountId, organizationId)
    .first<CloudflareAccountRow>();

  if (!account) {
    throw new Error(`${label} Cloudflare account was not found in your organization.`);
  }
  if (account.status !== 'connected') {
    throw new Error(`${label} Cloudflare account "${account.account_name}" is currently "${account.status}".`);
  }
  return account;
}

async function createProxyOperation(
  env: WorkerEnv,
  params: {
    organizationId: string;
    mappingId: string;
    action: 'create' | 'update' | 'retry' | 'enable' | 'disable' | 'cleanup';
    userId: string | null;
  }
): Promise<string> {
  const opId = generateUuid();
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO worker_proxy_operations (
      id, organization_id, mapping_id, action, operation_status,
      steps_json, created_resources_json, initiated_by, started_at, created_at
    ) VALUES (?, ?, ?, ?, 'Validating', '[]', '{}', ?, ?, ?)`
  )
    .bind(opId, params.organizationId, params.mappingId, params.action, params.userId, now, now)
    .run();
  return opId;
}

async function updateProxyOperation(
  env: WorkerEnv,
  params: {
    opId: string;
    mappingId: string;
    operationStatus: ProxyOperationStatus;
    steps: ProxyOperationStep[];
    createdResources?: Record<string, unknown>;
    errorMessage?: string | null;
    completed?: boolean;
  }
) {
  const now = new Date().toISOString();
  await env.DB.prepare(
    `UPDATE worker_proxy_operations SET
      operation_status = ?,
      steps_json = ?,
      created_resources_json = COALESCE(?, created_resources_json),
      error_message = ?,
      completed_at = CASE WHEN ? = 1 THEN ? ELSE completed_at END
     WHERE id = ?`
  )
    .bind(
      params.operationStatus,
      JSON.stringify(params.steps),
      params.createdResources ? JSON.stringify(params.createdResources) : null,
      params.errorMessage ?? null,
      params.completed ? 1 : 0,
      now,
      params.opId
    )
    .run();

  await env.DB.prepare(
    `UPDATE worker_proxy_mappings SET operation_status = ?, updated_at = ? WHERE id = ?`
  )
    .bind(params.operationStatus, now, params.mappingId)
    .run();
}

async function recordHealthCheckHistory(
  env: WorkerEnv,
  params: {
    organizationId: string;
    mappingId: string;
    healthStatus: 'healthy' | 'unhealthy' | 'unknown' | 'disabled';
    httpStatus: number | null;
    latencyMs: number;
    errorMessage: string | null;
  }
) {
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO worker_proxy_health_checks (
      id, organization_id, mapping_id, health_status, http_status, latency_ms, error_message, checked_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      generateUuid(),
      params.organizationId,
      params.mappingId,
      params.healthStatus,
      params.httpStatus,
      Math.max(0, Math.round(params.latencyMs)),
      params.errorMessage ? redactSecrets(params.errorMessage).slice(0, 300) : null,
      now
    )
    .run();
}

export async function listPrimaryAccountZones(
  env: WorkerEnv,
  organizationId: string,
  primaryAccountId: string
) {
  const account = await getConnectedOrgAccount(env, organizationId, primaryAccountId, 'Primary');
  const token = await resolveAccountToken(env, account);
  const cf = new CloudflareApiClient({ fetchFn: env.fetchImpl });
  const zones = await cf.listZones(token, account.cf_account_id);
  return {
    account: {
      id: account.id,
      accountName: account.account_name,
      cfAccountId: account.cf_account_id,
    },
    zones: zones.map((z) => ({
      id: z.id,
      name: z.name,
      status: z.status,
    })),
  };
}

export async function listPrimaryZoneRoutes(
  env: WorkerEnv,
  organizationId: string,
  primaryAccountId: string,
  zoneId: string
) {
  const account = await getConnectedOrgAccount(env, organizationId, primaryAccountId, 'Primary');
  const token = await resolveAccountToken(env, account);
  const cf = new CloudflareApiClient({ fetchFn: env.fetchImpl });

  const [zone, routes, customDomains] = await Promise.all([
    cf.getZone(token, zoneId),
    cf.listWorkerRoutes(token, zoneId),
    cf.listCustomDomains(token, account.cf_account_id).catch(() => []),
  ]);

  const localMappings = await env.DB.prepare(
    `SELECT id, public_hostname, route_pattern, route_id, status
     FROM worker_proxy_mappings
     WHERE organization_id = ? AND primary_zone_id = ?`
  )
    .bind(organizationId, zoneId)
    .all<{
      id: string;
      public_hostname: string;
      route_pattern: string;
      route_id: string | null;
      status: string;
    }>();

  return {
    zone: { id: zone.id, name: zone.name, status: zone.status },
    workerRoutes: routes.map((r) => ({
      id: r.id,
      pattern: r.pattern,
      script: r.script || null,
      dependentMappingsCount: localMappings.results.filter(
        (m) => m.route_id === r.id || m.route_pattern === r.pattern
      ).length,
    })),
    customDomains: customDomains.filter((d) => d.zone_id === zoneId),
  };
}

export async function inspectZoneDnsForHostname(
  env: WorkerEnv,
  organizationId: string,
  primaryAccountId: string,
  zoneId: string,
  rawHostname: string
) {
  const hostname = normalizeHostname(rawHostname);
  if (!isValidPublicHostname(hostname)) {
    throw new Error('Invalid hostname for DNS inspection.');
  }

  const account = await getConnectedOrgAccount(env, organizationId, primaryAccountId, 'Primary');
  const token = await resolveAccountToken(env, account);
  const cf = new CloudflareApiClient({ fetchFn: env.fetchImpl });

  const zone = await cf.getZone(token, zoneId);
  if (!validateHostnameBelongsToZone(hostname, zone.name)) {
    throw new Error(`Hostname "${hostname}" does not belong to zone "${zone.name}".`);
  }

  try {
    const exactRecords = await cf.listDnsRecords(token, zoneId, hostname);
    const wildcardHost = hostname.includes('.') ? `*.${hostname.split('.').slice(1).join('.')}` : '';
    const wildcardRecords = wildcardHost ? await cf.listDnsRecords(token, zoneId, wildcardHost).catch(() => []) : [];
    const matched = [...exactRecords, ...wildcardRecords];
    const hasProxiedRecord = matched.some((r) => r.proxied === true);

    return {
      inspected: true,
      permissionGranted: true,
      hostname,
      zoneName: zone.name,
      hasProxiedRecord,
      records: matched,
      guidance: hasProxiedRecord
        ? `Proxied Cloudflare DNS record detected for ${hostname}.`
        : `No proxied DNS record found for ${hostname}. Create a proxied (orange-cloud) A, AAAA, or CNAME record in Cloudflare DNS for "${zone.name}".`,
    };
  } catch (err) {
    if (err instanceof CloudflareApiException && (err.status === 401 || err.status === 403)) {
      return {
        inspected: false,
        permissionGranted: false,
        hostname,
        zoneName: zone.name,
        hasProxiedRecord: false,
        records: [],
        guidance:
          'API token lacks Zone:DNS:Read permission. Manually ensure a proxied (orange-cloud) A, AAAA, or CNAME DNS record exists in Cloudflare DNS for this hostname.',
      };
    }
    throw err;
  }
}

export async function createProxiedDnsRecord(
  env: WorkerEnv,
  organizationId: string,
  primaryAccountId: string,
  zoneId: string,
  input: {
    hostname: string;
    type?: 'A' | 'AAAA' | 'CNAME';
    content?: string;
  }
) {
  const hostname = normalizeHostname(input.hostname);
  if (!isValidPublicHostname(hostname)) {
    throw new Error('Invalid hostname for DNS record creation.');
  }

  const account = await getConnectedOrgAccount(env, organizationId, primaryAccountId, 'Primary');
  const token = await resolveAccountToken(env, account);
  const cf = new CloudflareApiClient({ fetchFn: env.fetchImpl });

  const zone = await cf.getZone(token, zoneId);
  if (!validateHostnameBelongsToZone(hostname, zone.name)) {
    throw new Error(`Hostname "${hostname}" does not belong to zone "${zone.name}".`);
  }

  const type = input.type || 'A';
  const content = input.content?.trim() || (type === 'A' ? '192.0.2.1' : type === 'AAAA' ? '100::' : zone.name);

  try {
    const created = await cf.createDnsRecord(token, zoneId, {
      type,
      name: hostname,
      content,
      proxied: true,
      ttl: 1,
    });
    return { created: true, record: created };
  } catch (err) {
    if (err instanceof CloudflareApiException && (err.status === 401 || err.status === 403)) {
      throw new Error(
        'API token lacks Zone:DNS:Edit permission. Add a proxied DNS record manually in the Cloudflare Dashboard or update your token permissions.'
      );
    }
    throw err;
  }
}

export async function inspectSecondaryWorkerUrl(
  env: WorkerEnv,
  organizationId: string,
  secondaryAccountId: string,
  scriptName: string
) {
  const account = await getConnectedOrgAccount(env, organizationId, secondaryAccountId, 'Secondary');
  const token = await resolveAccountToken(env, account);
  const cf = new CloudflareApiClient({ fetchFn: env.fetchImpl });

  const [accountSubdomain, scriptSubdomain] = await Promise.all([
    cf.getAccountWorkersSubdomain(token, account.cf_account_id),
    cf.getScriptSubdomain(token, account.cf_account_id, scriptName),
  ]);

  if (accountSubdomain) {
    await env.DB.prepare(
      `UPDATE cloudflare_accounts SET workers_dev_subdomain = ?, updated_at = ? WHERE id = ?`
    )
      .bind(accountSubdomain, new Date().toISOString(), account.id)
      .run();
  }

  const verifiedUrl =
    accountSubdomain && scriptSubdomain.enabled
      ? `https://${scriptName}.${accountSubdomain}.workers.dev`
      : null;

  await env.DB.prepare(
    `UPDATE account_worker_inventory SET
      workers_dev_url = ?,
      workers_dev_enabled = ?,
      updated_at = ?
     WHERE organization_id = ? AND cloudflare_account_id = ? AND script_name = ?`
  )
    .bind(
      verifiedUrl,
      verifiedUrl ? 1 : 0,
      new Date().toISOString(),
      organizationId,
      account.id,
      scriptName
    )
    .run();

  return {
    accountId: account.id,
    accountName: account.account_name,
    scriptName,
    accountSubdomain,
    scriptSubdomainEnabled: scriptSubdomain.enabled,
    workersDevUrl: verifiedUrl,
    setupRequired: !verifiedUrl
      ? !accountSubdomain
        ? 'This Cloudflare account does not have a workers.dev subdomain configured yet.'
        : `The "${scriptName}" Worker does not have its workers.dev route enabled yet.`
      : null,
  };
}

export async function enableSecondaryScriptSubdomain(
  env: WorkerEnv,
  organizationId: string,
  secondaryAccountId: string,
  scriptName: string
) {
  const account = await getConnectedOrgAccount(env, organizationId, secondaryAccountId, 'Secondary');
  const token = await resolveAccountToken(env, account);
  const cf = new CloudflareApiClient({ fetchFn: env.fetchImpl });

  const accountSubdomain = await cf.getAccountWorkersSubdomain(token, account.cf_account_id);
  if (!accountSubdomain) {
    throw new Error(
      `Account "${account.account_name}" has no workers.dev subdomain registered in Cloudflare. Register a workers.dev subdomain in Cloudflare Workers & Pages first, or enter a custom HTTPS origin.`
    );
  }

  await cf.setScriptSubdomain(token, account.cf_account_id, scriptName, true);
  const verifiedUrl = `https://${scriptName}.${accountSubdomain}.workers.dev`;

  await env.DB.prepare(
    `UPDATE account_worker_inventory SET
      workers_dev_url = ?,
      workers_dev_enabled = 1,
      updated_at = ?
     WHERE organization_id = ? AND cloudflare_account_id = ? AND script_name = ?`
  )
    .bind(verifiedUrl, new Date().toISOString(), organizationId, account.id, scriptName)
    .run();

  return { workersDevUrl: verifiedUrl, accountSubdomain, enabled: true };
}

/**
 * Lists Workers in a secondary account directly from Cloudflare + local inventory with verified workers.dev URLs.
 */
export async function listSecondaryAccountWorkers(
  env: WorkerEnv,
  organizationId: string,
  secondaryAccountId: string
) {
  const account = await getConnectedOrgAccount(env, organizationId, secondaryAccountId, 'Secondary');
  const token = await resolveAccountToken(env, account);
  const cf = new CloudflareApiClient({ fetchFn: env.fetchImpl });

  const [scripts, accountSubdomain] = await Promise.all([
    cf.listWorkerScripts(token, account.cf_account_id),
    cf.getAccountWorkersSubdomain(token, account.cf_account_id).catch(() => null),
  ]);

  if (accountSubdomain) {
    await env.DB.prepare(
      `UPDATE cloudflare_accounts SET workers_dev_subdomain = ?, updated_at = ? WHERE id = ?`
    )
      .bind(accountSubdomain, new Date().toISOString(), account.id)
      .run();
  }

  const workers = await Promise.all(
    scripts.map(async (s) => {
      const sub = await cf
        .getScriptSubdomain(token, account.cf_account_id, s.id)
        .catch(() => ({ enabled: false }));
      const workersDevEnabled = Boolean(accountSubdomain && sub.enabled);
      const workersDevUrl = workersDevEnabled ? `https://${s.id}.${accountSubdomain}.workers.dev` : null;
      return {
        scriptName: s.id,
        etag: s.etag || null,
        modifiedOn: s.modified_on || null,
        workersDevEnabled,
        workersDevUrl,
        accountSubdomain,
      };
    })
  );

  return {
    account: {
      id: account.id,
      accountName: account.account_name,
      cfAccountId: account.cf_account_id,
      workersDevSubdomain: accountSubdomain,
    },
    workers,
  };
}

export async function syncPrimaryProxyWorkerDeployment(
  env: WorkerEnv,
  organizationId: string,
  primaryAccount: CloudflareAccountRow,
  proxyWorkerScriptName: string
): Promise<{ deployed: boolean; etag?: string }> {
  const token = await resolveAccountToken(env, primaryAccount);
  const cf = new CloudflareApiClient({ fetchFn: env.fetchImpl });

  const mappings = await env.DB.prepare(
    `SELECT id, public_hostname, upstream_worker_url, status, header_policy_json,
            gateway_policy_json, jwt_secret_encrypted, jwt_secret_iv
     FROM worker_proxy_mappings
     WHERE organization_id = ? AND primary_cloudflare_account_id = ? AND proxy_worker_script_name = ?`
  )
    .bind(organizationId, primaryAccount.id, proxyWorkerScriptName)
    .all<{
      id: string;
      public_hostname: string;
      upstream_worker_url: string;
      status: 'active' | 'disabled' | 'pending' | 'error';
      header_policy_json: string;
      gateway_policy_json?: string;
      jwt_secret_encrypted?: string | null;
      jwt_secret_iv?: string | null;
    }>();

  const bindingMap: Record<string, ProxyMappingBindingEntry> = {};
  const encKey = getEncryptionKey(env);
  for (const m of mappings.results) {
    let policy: HeaderForwardPolicy = { ...DEFAULT_HEADER_POLICY };
    try {
      const p = JSON.parse(m.header_policy_json || '{}');
      policy = {
        forwardAuthorization: Boolean(p.forwardAuthorization),
        forwardCookies: Boolean(p.forwardCookies),
        addForwardedHost: p.addForwardedHost !== false,
      };
    } catch {
      policy = { ...DEFAULT_HEADER_POLICY };
    }

    const gatewayPolicy = parseGatewayPolicy(m.gateway_policy_json);
    if (gatewayPolicy.requireJwt && m.jwt_secret_encrypted && m.jwt_secret_iv) {
      try {
        gatewayPolicy.jwtSecret = await decryptSecret(m.jwt_secret_encrypted, m.jwt_secret_iv, encKey);
      } catch {
        // Ignore if unavailable
      }
    }

    bindingMap[m.public_hostname] = {
      mappingId: m.id,
      organizationId,
      upstreamUrl: m.upstream_worker_url,
      status: m.status,
      headerPolicy: policy,
      gatewayPolicy,
    };

    await env.APP_KV.put(
      getProxyKvKey(m.public_hostname),
      JSON.stringify({
        mappingId: m.id,
        organizationId,
        publicHostname: m.public_hostname,
        upstreamUrl: m.upstream_worker_url,
        upstreamHostname: new URL(m.upstream_worker_url).hostname,
        status: m.status,
        headerPolicy: policy,
        gatewayPolicy,
      }),
      { expirationTtl: 3600 }
    );
  }

  const bundle = buildPrimaryProxyWorkerModules();
  const uploadRes = await cf.uploadWorkerModule(
    token,
    primaryAccount.cf_account_id,
    proxyWorkerScriptName,
    {
      main_module: bundle.mainModule,
      compatibility_date: '2025-02-01',
      compatibility_flags: ['nodejs_compat'],
      observability: { enabled: true },
      bindings: [
        {
          type: 'plain_text',
          name: 'PROXY_MAPPINGS_JSON',
          text: JSON.stringify(bindingMap),
        },
      ],
    },
    bundle.files
  );

  return { deployed: true, etag: uploadRes.etag };
}

export async function probeUpstreamHealth(
  env: WorkerEnv,
  upstreamWorkerUrl: string,
  healthCheckPath = '/'
): Promise<{ healthy: boolean; status: number | null; latencyMs: number; error: string | null }> {
  const valid = validateUpstreamUrl(upstreamWorkerUrl, { allowCustomHttpsOrigin: true });
  if (!valid.valid || !valid.normalizedUrl) {
    return {
      healthy: false,
      status: null,
      latencyMs: 0,
      error: valid.error || 'Invalid upstream Worker URL',
    };
  }

  const safePath = healthCheckPath.startsWith('/') ? healthCheckPath : `/${healthCheckPath}`;
  const targetUrl = `${valid.normalizedUrl}${safePath}`;
  const fetchFn = env.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  const startedAt = Date.now();

  try {
    const res = await fetchFn(targetUrl, {
      method: 'GET',
      redirect: 'manual',
      signal: controller.signal,
    });
    const latencyMs = Date.now() - startedAt;
    const healthy = res.status >= 200 && res.status < 500;
    return {
      healthy,
      status: res.status,
      latencyMs,
      error: healthy ? null : `Upstream returned HTTP ${res.status}`,
    };
  } catch (err) {
    const latencyMs = Date.now() - startedAt;
    return {
      healthy: false,
      status: null,
      latencyMs,
      error: redactSecrets(err instanceof Error ? err.message : 'Upstream health check failed'),
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function createProxyMapping(
  env: WorkerEnv,
  input: {
    organizationId: string;
    userId: string;
    primaryCloudflareAccountId: string;
    primaryZoneId: string;
    proxyWorkerScriptName: string;
    publicHostname: string;
    routePattern?: string;
    secondaryCloudflareAccountId: string;
    secondaryWorkerScriptName: string;
    workerProjectId?: string | null;
    upstreamWorkerUrl?: string;
    allowCustomHttpsOrigin?: boolean;
    healthCheckPath?: string;
    headerPolicy?: Partial<HeaderForwardPolicy>;
    gatewayPolicy?: GatewayPolicyInput;
    allowTakeoverExistingRoute?: boolean;
    autoCreateDnsRecord?: boolean;
  }
) {
  const publicHostname = normalizeHostname(input.publicHostname);
  if (!isValidPublicHostname(publicHostname)) {
    throw new Error('Public hostname must be a valid DNS hostname (no wildcards, protocols, or paths).');
  }

  const [primaryAccount, secondaryAccount] = await Promise.all([
    getConnectedOrgAccount(env, input.organizationId, input.primaryCloudflareAccountId, 'Primary'),
    getConnectedOrgAccount(env, input.organizationId, input.secondaryCloudflareAccountId, 'Secondary'),
  ]);

  const primaryToken = await resolveAccountToken(env, primaryAccount);
  const secondaryToken = await resolveAccountToken(env, secondaryAccount);
  const cf = new CloudflareApiClient({ fetchFn: env.fetchImpl });

  const zone = await cf.getZone(primaryToken, input.primaryZoneId);
  if (!zone || !zone.name) {
    throw new Error('Selected Primary Zone was not found in the Primary Cloudflare account.');
  }
  if (!validateHostnameBelongsToZone(publicHostname, zone.name)) {
    throw new Error(`Public hostname "${publicHostname}" does not belong to zone "${zone.name}".`);
  }

  const existingHostname = await env.DB.prepare(
    `SELECT id FROM worker_proxy_mappings WHERE organization_id = ? AND public_hostname = ?`
  )
    .bind(input.organizationId, publicHostname)
    .first<{ id: string }>();

  if (existingHostname) {
    throw new Error(`A Worker Proxy mapping already exists for hostname "${publicHostname}".`);
  }

  let resolvedUpstreamUrl = input.upstreamWorkerUrl?.trim() || '';
  if (!resolvedUpstreamUrl) {
    const [sub, scriptSub] = await Promise.all([
      cf.getAccountWorkersSubdomain(secondaryToken, secondaryAccount.cf_account_id),
      cf.getScriptSubdomain(secondaryToken, secondaryAccount.cf_account_id, input.secondaryWorkerScriptName),
    ]);
    if (!sub) {
      throw new Error(
        `Secondary account "${secondaryAccount.account_name}" does not have a workers.dev subdomain configured.`
      );
    }
    if (!scriptSub.enabled) {
      throw new Error(
        `Worker "${input.secondaryWorkerScriptName}" does not have workers.dev enabled. Enable its workers.dev route first or provide a custom HTTPS origin.`
      );
    }
    resolvedUpstreamUrl = `https://${input.secondaryWorkerScriptName}.${sub}.workers.dev`;
  }

  const upstreamCheck = validateUpstreamUrl(resolvedUpstreamUrl, {
    allowCustomHttpsOrigin: Boolean(input.allowCustomHttpsOrigin),
  });
  if (!upstreamCheck.valid || !upstreamCheck.normalizedUrl) {
    throw new Error(upstreamCheck.error || 'Invalid upstream Worker URL');
  }

  const routePattern = (input.routePattern?.trim() || deriveDefaultWildcardPattern(publicHostname, zone.name)).toLowerCase();
  if (!hostnameMatchesRoutePattern(publicHostname, routePattern)) {
    throw new Error(
      `Public hostname "${publicHostname}" does not match Worker Route pattern "${routePattern}".`
    );
  }

  const existingZoneRoutes = await cf.listWorkerRoutes(primaryToken, zone.id);
  const matchingRoute = existingZoneRoutes.find((r) => r.pattern.toLowerCase() === routePattern);
  if (
    matchingRoute &&
    matchingRoute.script &&
    matchingRoute.script !== input.proxyWorkerScriptName &&
    !input.allowTakeoverExistingRoute
  ) {
    throw new Error(
      `Wildcard route "${routePattern}" already exists in zone "${zone.name}" pointing to Worker "${matchingRoute.script}". Enable route takeover or use that script name.`
    );
  }

  const headerPolicy: HeaderForwardPolicy = {
    forwardAuthorization: Boolean(input.headerPolicy?.forwardAuthorization),
    forwardCookies: Boolean(input.headerPolicy?.forwardCookies),
    addForwardedHost: input.headerPolicy?.addForwardedHost !== false,
  };
  const persistedGateway = await prepareGatewayPolicyPersistence(env, input.gatewayPolicy);
  const healthCheckPath = (input.healthCheckPath || '/').trim() || '/';
  const now = new Date().toISOString();
  const mappingId = generateUuid();

  await env.DB.prepare(
    `INSERT INTO worker_proxy_mappings (
      id, organization_id, primary_cloudflare_account_id, primary_zone_id, primary_zone_name,
      proxy_worker_script_name, public_hostname, route_pattern, route_id, route_status,
      secondary_cloudflare_account_id, worker_project_id, secondary_worker_script_name,
      upstream_worker_url, status, operation_status, health_status, health_check_path,
      header_policy_json, gateway_policy_json, jwt_secret_encrypted, jwt_secret_iv,
      created_by, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, 'pending', 'Validating', 'unknown', ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      mappingId,
      input.organizationId,
      primaryAccount.id,
      zone.id,
      zone.name,
      input.proxyWorkerScriptName,
      publicHostname,
      routePattern,
      matchingRoute?.id ?? null,
      secondaryAccount.id,
      input.workerProjectId ?? null,
      input.secondaryWorkerScriptName,
      upstreamCheck.normalizedUrl,
      healthCheckPath,
      JSON.stringify(headerPolicy),
      persistedGateway.gatewayPolicyJson,
      persistedGateway.jwtSecretEncrypted,
      persistedGateway.jwtSecretIv,
      input.userId,
      now,
      now
    )
    .run();

  const opId = await createProxyOperation(env, {
    organizationId: input.organizationId,
    mappingId,
    action: 'create',
    userId: input.userId,
  });

  const steps: ProxyOperationStep[] = [
    {
      step: 'Validating',
      status: 'completed',
      message: `Validated Primary zone "${zone.name}", Secondary Worker "${input.secondaryWorkerScriptName}", and HTTPS upstream.`,
      timestamp: now,
    },
  ];
  const createdResources: { routeCreatedId?: string; dnsRecordCreatedId?: string } = {};

  try {
    // Step: Deploying Proxy Worker
    await updateProxyOperation(env, {
      opId,
      mappingId,
      operationStatus: 'Deploying Proxy',
      steps,
    });

    await env.DB.prepare(`UPDATE worker_proxy_mappings SET status = 'active' WHERE id = ?`)
      .bind(mappingId)
      .run();

    await syncPrimaryProxyWorkerDeployment(
      env,
      input.organizationId,
      primaryAccount,
      input.proxyWorkerScriptName
    );
    steps.push({
      step: 'Deploying Proxy',
      status: 'completed',
      message: `Deployed/updated Proxy Worker "${input.proxyWorkerScriptName}" in Primary Account "${primaryAccount.account_name}".`,
      timestamp: new Date().toISOString(),
    });

    // Step: Configuring Route
    await updateProxyOperation(env, {
      opId,
      mappingId,
      operationStatus: 'Configuring Route',
      steps,
    });

    let finalRouteId = matchingRoute?.id ?? null;
    if (!matchingRoute) {
      const createdRoute = await cf.createWorkerRoute(
        primaryToken,
        zone.id,
        routePattern,
        input.proxyWorkerScriptName
      );
      finalRouteId = createdRoute.id;
      createdResources.routeCreatedId = createdRoute.id;
    } else if (matchingRoute.script !== input.proxyWorkerScriptName) {
      const updatedRoute = await cf.updateWorkerRoute(
        primaryToken,
        zone.id,
        matchingRoute.id,
        routePattern,
        input.proxyWorkerScriptName
      );
      finalRouteId = updatedRoute.id;
    }

    if (finalRouteId) {
      await env.DB.prepare(
        `INSERT INTO worker_proxy_routes (
          id, organization_id, primary_cloudflare_account_id, zone_id, zone_name,
          cf_route_id, pattern, script_name, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
        ON CONFLICT(organization_id, zone_id, pattern) DO UPDATE SET
          cf_route_id = excluded.cf_route_id,
          script_name = excluded.script_name,
          status = 'active',
          updated_at = excluded.updated_at`
      )
        .bind(
          generateUuid(),
          input.organizationId,
          primaryAccount.id,
          zone.id,
          zone.name,
          finalRouteId,
          routePattern,
          input.proxyWorkerScriptName,
          now,
          now
        )
        .run();
    }

    steps.push({
      step: 'Configuring Route',
      status: 'completed',
      message: matchingRoute
        ? `Bound to wildcard Worker Route "${routePattern}" (${finalRouteId}).`
        : `Created wildcard Worker Route "${routePattern}" (${finalRouteId}).`,
      timestamp: new Date().toISOString(),
    });

    // Step: Configuring DNS (inspect or optionally create proxied record)
    await updateProxyOperation(env, {
      opId,
      mappingId,
      operationStatus: 'Configuring DNS',
      steps,
      createdResources,
    });

    const dnsCheck = await inspectZoneDnsForHostname(
      env,
      input.organizationId,
      primaryAccount.id,
      zone.id,
      publicHostname
    ).catch(() => ({
      inspected: false,
      permissionGranted: false,
      hasProxiedRecord: false,
      guidance: 'DNS check skipped due to token permissions.',
    }));

    if (input.autoCreateDnsRecord && dnsCheck.permissionGranted && !dnsCheck.hasProxiedRecord) {
      const dnsRes = await createProxiedDnsRecord(env, input.organizationId, primaryAccount.id, zone.id, {
        hostname: publicHostname,
        type: 'A',
        content: '192.0.2.1',
      });
      createdResources.dnsRecordCreatedId = dnsRes.record.id;
      steps.push({
        step: 'Configuring DNS',
        status: 'completed',
        message: `Created proxied A record for ${publicHostname}.`,
        timestamp: new Date().toISOString(),
      });
    } else {
      steps.push({
        step: 'Configuring DNS',
        status: dnsCheck.hasProxiedRecord ? 'completed' : 'skipped',
        message: dnsCheck.guidance,
        timestamp: new Date().toISOString(),
      });
    }

    // Step: Verifying upstream & mapping resolution
    await updateProxyOperation(env, {
      opId,
      mappingId,
      operationStatus: 'Verifying',
      steps,
      createdResources,
    });

    const health = await probeUpstreamHealth(env, upstreamCheck.normalizedUrl, healthCheckPath);
    const completedAt = new Date().toISOString();

    await recordHealthCheckHistory(env, {
      organizationId: input.organizationId,
      mappingId,
      healthStatus: health.healthy ? 'healthy' : 'unhealthy',
      httpStatus: health.status,
      latencyMs: health.latencyMs,
      errorMessage: health.error,
    });

    steps.push({
      step: 'Verifying',
      status: 'completed',
      message: health.healthy
        ? `Upstream health check passed (HTTP ${health.status}, ${health.latencyMs}ms).`
        : `Mapping deployed; initial upstream health check reported unhealthy (${health.error || `HTTP ${health.status}`}).`,
      timestamp: completedAt,
    });

    await env.DB.prepare(
      `UPDATE worker_proxy_mappings SET
        route_id = ?,
        route_status = 'active',
        status = 'active',
        operation_status = 'Active',
        health_status = ?,
        last_health_check_at = ?,
        last_health_latency_ms = ?,
        last_health_error = ?,
        deployment_step_error = NULL,
        updated_at = ?
      WHERE id = ?`
    )
      .bind(
        finalRouteId,
        health.healthy ? 'healthy' : 'unhealthy',
        completedAt,
        health.latencyMs,
        health.error,
        completedAt,
        mappingId
      )
      .run();

    await updateProxyOperation(env, {
      opId,
      mappingId,
      operationStatus: 'Active',
      steps,
      createdResources,
      completed: true,
    });

    await env.DB.prepare(
      `UPDATE account_worker_inventory SET proxy_status = 'proxied', updated_at = ?
       WHERE organization_id = ? AND cloudflare_account_id = ? AND script_name = ?`
    )
      .bind(completedAt, input.organizationId, secondaryAccount.id, input.secondaryWorkerScriptName)
      .run();

    return {
      mappingId,
      operationId: opId,
      publicHostname,
      routePattern,
      routeId: finalRouteId,
      upstreamWorkerUrl: upstreamCheck.normalizedUrl,
      status: 'active',
      operationStatus: 'Active' as ProxyOperationStatus,
      routeStatus: 'active',
      health,
      steps,
      dnsGuidance: dnsCheck.guidance,
    };
  } catch (err) {
    const safeError = redactSecrets(
      err instanceof CloudflareApiException
        ? `${err.message} (Cloudflare HTTP ${err.status})`
        : err instanceof Error
          ? err.message
          : 'Failed to configure Worker Proxy'
    );

    steps.push({
      step: 'Failed',
      status: 'failed',
      message: safeError,
      timestamp: new Date().toISOString(),
    });

    await env.DB.prepare(
      `UPDATE worker_proxy_mappings SET
        status = 'error',
        operation_status = 'Failed',
        route_status = 'error',
        deployment_step_error = ?,
        updated_at = ?
      WHERE id = ?`
    )
      .bind(safeError, new Date().toISOString(), mappingId)
      .run();

    await updateProxyOperation(env, {
      opId,
      mappingId,
      operationStatus: 'Failed',
      steps,
      createdResources,
      errorMessage: safeError,
      completed: true,
    });

    await env.APP_KV.delete(getProxyKvKey(publicHostname)).catch(() => {});

    throw new Error(safeError);
  }
}

export async function getProxyMappingDetails(
  env: WorkerEnv,
  organizationId: string,
  mappingId: string
) {
  const row = await env.DB.prepare(
    `SELECT
      m.*,
      pa.account_name AS primary_account_name,
      pa.cf_account_id AS primary_cf_account_id,
      sa.account_name AS secondary_account_name,
      sa.cf_account_id AS secondary_cf_account_id,
      p.name AS project_name
     FROM worker_proxy_mappings m
     JOIN cloudflare_accounts pa ON pa.id = m.primary_cloudflare_account_id
     JOIN cloudflare_accounts sa ON sa.id = m.secondary_cloudflare_account_id
     LEFT JOIN worker_projects p ON p.id = m.worker_project_id
     WHERE m.id = ? AND m.organization_id = ?`
  )
    .bind(mappingId, organizationId)
    .first<Record<string, unknown>>();

  if (!row) {
    throw new Error('Proxy mapping not found.');
  }

  const [operations, healthChecks, metricsRow] = await Promise.all([
    env.DB.prepare(
      `SELECT id, action, operation_status, steps_json, created_resources_json, error_message, started_at, completed_at, created_at
       FROM worker_proxy_operations
       WHERE mapping_id = ? AND organization_id = ?
       ORDER BY created_at DESC
       LIMIT 20`
    )
      .bind(mappingId, organizationId)
      .all<Record<string, unknown>>(),
    env.DB.prepare(
      `SELECT id, health_status, http_status, latency_ms, error_message, checked_at
       FROM worker_proxy_health_checks
       WHERE mapping_id = ? AND organization_id = ?
       ORDER BY checked_at DESC
       LIMIT 25`
    )
      .bind(mappingId, organizationId)
      .all<Record<string, unknown>>(),
    env.DB.prepare(
      `SELECT
        COUNT(*) AS totalRequests,
        SUM(CASE WHEN response_status < 400 AND error_category IS NULL THEN 1 ELSE 0 END) AS successfulRequests,
        SUM(CASE WHEN response_status >= 400 OR error_category IS NOT NULL THEN 1 ELSE 0 END) AS failedRequests,
        AVG(latency_ms) AS avgLatencyMs
       FROM worker_proxy_logs
       WHERE mapping_id = ? AND organization_id = ?`
    )
      .bind(mappingId, organizationId)
      .first<Record<string, number | null>>(),
  ]);

  const sanitizedGatewayPolicy = sanitizeGatewayPolicyForApi(
    typeof row.gateway_policy_json === 'string' ? row.gateway_policy_json : null,
    Boolean(row.jwt_secret_encrypted)
  );
  const { jwt_secret_encrypted: _enc, jwt_secret_iv: _iv, ...safeRow } = row;

  return {
    mapping: {
      ...safeRow,
      headerPolicy: JSON.parse(String(row.header_policy_json || '{}')),
      gatewayPolicy: sanitizedGatewayPolicy,
    },
    operations: operations.results.map((o) => ({
      ...o,
      steps: JSON.parse(String(o.steps_json || '[]')),
      createdResources: JSON.parse(String(o.created_resources_json || '{}')),
    })),
    healthChecks: healthChecks.results,
    metrics: {
      totalRequests: metricsRow?.totalRequests ?? 0,
      successfulRequests: metricsRow?.successfulRequests ?? 0,
      failedRequests: metricsRow?.failedRequests ?? 0,
      avgLatencyMs: metricsRow?.avgLatencyMs ? Math.round(metricsRow.avgLatencyMs) : 0,
    },
  };
}

export async function updateProxyMapping(
  env: WorkerEnv,
  organizationId: string,
  mappingId: string,
  patch: {
    status?: 'active' | 'disabled';
    publicHostname?: string;
    secondaryCloudflareAccountId?: string;
    secondaryWorkerScriptName?: string;
    upstreamWorkerUrl?: string;
    allowCustomHttpsOrigin?: boolean;
    healthCheckPath?: string;
    headerPolicy?: Partial<HeaderForwardPolicy>;
    gatewayPolicy?: GatewayPolicyInput;
    userId?: string | null;
  }
) {
  const existing = await env.DB.prepare(
    `SELECT * FROM worker_proxy_mappings WHERE id = ? AND organization_id = ?`
  )
    .bind(mappingId, organizationId)
    .first<ProxyMappingRow>();

  if (!existing) {
    throw new Error('Proxy mapping not found.');
  }

  let nextHostname = existing.public_hostname;
  if (patch.publicHostname && normalizeHostname(patch.publicHostname) !== existing.public_hostname) {
    const clean = normalizeHostname(patch.publicHostname);
    if (!validateHostnameBelongsToZone(clean, existing.primary_zone_name)) {
      throw new Error(`Hostname "${clean}" does not belong to zone "${existing.primary_zone_name}".`);
    }
    if (!hostnameMatchesRoutePattern(clean, existing.route_pattern)) {
      throw new Error(`Hostname "${clean}" does not match existing route pattern "${existing.route_pattern}".`);
    }
    const duplicate = await env.DB.prepare(
      `SELECT id FROM worker_proxy_mappings WHERE organization_id = ? AND public_hostname = ? AND id != ?`
    )
      .bind(organizationId, clean, mappingId)
      .first<{ id: string }>();
    if (duplicate) {
      throw new Error(`Another mapping already uses hostname "${clean}".`);
    }
    nextHostname = clean;
  }

  let nextSecondaryAccountId = existing.secondary_cloudflare_account_id;
  let nextSecondaryScript = existing.secondary_worker_script_name;
  let nextUpstream = existing.upstream_worker_url;

  const secondaryChanged =
    (patch.secondaryCloudflareAccountId &&
      patch.secondaryCloudflareAccountId !== existing.secondary_cloudflare_account_id) ||
    (patch.secondaryWorkerScriptName &&
      patch.secondaryWorkerScriptName !== existing.secondary_worker_script_name);

  if (secondaryChanged) {
    nextSecondaryAccountId = patch.secondaryCloudflareAccountId || existing.secondary_cloudflare_account_id;
    nextSecondaryScript = patch.secondaryWorkerScriptName || existing.secondary_worker_script_name;
    const secAcct = await getConnectedOrgAccount(env, organizationId, nextSecondaryAccountId, 'Secondary');

    if (!patch.upstreamWorkerUrl) {
      const secToken = await resolveAccountToken(env, secAcct);
      const cf = new CloudflareApiClient({ fetchFn: env.fetchImpl });
      const [sub, scriptSub] = await Promise.all([
        cf.getAccountWorkersSubdomain(secToken, secAcct.cf_account_id),
        cf.getScriptSubdomain(secToken, secAcct.cf_account_id, nextSecondaryScript),
      ]);
      if (!sub || !scriptSub.enabled) {
        throw new Error(
          `Worker "${nextSecondaryScript}" in "${secAcct.account_name}" does not have workers.dev enabled. Enable workers.dev or specify an explicit HTTPS upstream URL.`
        );
      }
      nextUpstream = `https://${nextSecondaryScript}.${sub}.workers.dev`;
    }
  }

  if (patch.upstreamWorkerUrl) {
    const check = validateUpstreamUrl(patch.upstreamWorkerUrl, {
      allowCustomHttpsOrigin: patch.allowCustomHttpsOrigin ?? true,
    });
    if (!check.valid || !check.normalizedUrl) {
      throw new Error(check.error || 'Invalid upstream URL');
    }
    nextUpstream = check.normalizedUrl;
  }

  // Validate new target upstream before activating if upstream changed and status will be active
  const nextStatus = patch.status ?? existing.status;
  if ((patch.upstreamWorkerUrl || secondaryChanged) && nextStatus === 'active') {
    const check = validateUpstreamUrl(nextUpstream, { allowCustomHttpsOrigin: true });
    if (!check.valid) {
      throw new Error(check.error || 'Upstream URL failed validation');
    }
  }

  const currentPolicy = JSON.parse(existing.header_policy_json || '{}') as Partial<HeaderForwardPolicy>;
  const nextPolicy: HeaderForwardPolicy = {
    forwardAuthorization:
      patch.headerPolicy?.forwardAuthorization ?? Boolean(currentPolicy.forwardAuthorization),
    forwardCookies: patch.headerPolicy?.forwardCookies ?? Boolean(currentPolicy.forwardCookies),
    addForwardedHost:
      patch.headerPolicy?.addForwardedHost ?? currentPolicy.addForwardedHost !== false,
  };

  const persistedGateway = await prepareGatewayPolicyPersistence(
    env,
    patch.gatewayPolicy,
    existing.gateway_policy_json,
    existing.jwt_secret_encrypted,
    existing.jwt_secret_iv
  );

  const nextHealthPath = patch.healthCheckPath?.trim() || existing.health_check_path;
  const nextOpStatus: ProxyOperationStatus =
    nextStatus === 'active' ? 'Active' : nextStatus === 'disabled' ? 'Disabled' : 'Failed';
  const now = new Date().toISOString();

  await env.DB.prepare(
    `UPDATE worker_proxy_mappings SET
      public_hostname = ?,
      secondary_cloudflare_account_id = ?,
      secondary_worker_script_name = ?,
      status = ?,
      operation_status = ?,
      upstream_worker_url = ?,
      health_check_path = ?,
      header_policy_json = ?,
      gateway_policy_json = ?,
      jwt_secret_encrypted = ?,
      jwt_secret_iv = ?,
      updated_at = ?
     WHERE id = ? AND organization_id = ?`
  )
    .bind(
      nextHostname,
      nextSecondaryAccountId,
      nextSecondaryScript,
      nextStatus,
      nextOpStatus,
      nextUpstream,
      nextHealthPath,
      JSON.stringify(nextPolicy),
      persistedGateway.gatewayPolicyJson,
      persistedGateway.jwtSecretEncrypted,
      persistedGateway.jwtSecretIv,
      now,
      mappingId,
      organizationId
    )
    .run();

  if (nextHostname !== existing.public_hostname) {
    await env.APP_KV.delete(getProxyKvKey(existing.public_hostname)).catch(() => {});
  }

  const primaryAccount = await getConnectedOrgAccount(
    env,
    organizationId,
    existing.primary_cloudflare_account_id,
    'Primary'
  );

  await syncPrimaryProxyWorkerDeployment(
    env,
    organizationId,
    primaryAccount,
    existing.proxy_worker_script_name
  );

  const opId = await createProxyOperation(env, {
    organizationId,
    mappingId,
    action: patch.status === 'active' ? 'enable' : patch.status === 'disabled' ? 'disable' : 'update',
    userId: patch.userId ?? null,
  });
  await updateProxyOperation(env, {
    opId,
    mappingId,
    operationStatus: nextOpStatus,
    steps: [
      {
        step: nextOpStatus,
        status: 'completed',
        message: `Updated mapping "${nextHostname}" -> "${nextUpstream}" (${nextStatus}).`,
        timestamp: now,
      },
    ],
    completed: true,
  });

  return {
    mappingId,
    publicHostname: nextHostname,
    status: nextStatus,
    operationStatus: nextOpStatus,
    upstreamWorkerUrl: nextUpstream,
    headerPolicy: nextPolicy,
    gatewayPolicy: sanitizeGatewayPolicyForApi(
      persistedGateway.gatewayPolicyJson,
      Boolean(persistedGateway.jwtSecretEncrypted)
    ),
  };
}

export async function retryFailedProxyMapping(
  env: WorkerEnv,
  organizationId: string,
  mappingId: string,
  userId: string
) {
  const existing = await env.DB.prepare(
    `SELECT * FROM worker_proxy_mappings WHERE id = ? AND organization_id = ?`
  )
    .bind(mappingId, organizationId)
    .first<ProxyMappingRow>();

  if (!existing) throw new Error('Proxy mapping not found.');
  if (existing.status !== 'error' && existing.operation_status !== 'Failed') {
    throw new Error('Only failed proxy mappings can be retried.');
  }

  const primaryAccount = await getConnectedOrgAccount(
    env,
    organizationId,
    existing.primary_cloudflare_account_id,
    'Primary'
  );
  const primaryToken = await resolveAccountToken(env, primaryAccount);
  const cf = new CloudflareApiClient({ fetchFn: env.fetchImpl });

  const opId = await createProxyOperation(env, {
    organizationId,
    mappingId,
    action: 'retry',
    userId,
  });

  const steps: ProxyOperationStep[] = [];
  try {
    await env.DB.prepare(`UPDATE worker_proxy_mappings SET status = 'active' WHERE id = ?`)
      .bind(mappingId)
      .run();

    await syncPrimaryProxyWorkerDeployment(
      env,
      organizationId,
      primaryAccount,
      existing.proxy_worker_script_name
    );
    steps.push({
      step: 'Deploying Proxy',
      status: 'completed',
      message: `Synced Primary Proxy Worker "${existing.proxy_worker_script_name}".`,
      timestamp: new Date().toISOString(),
    });

    const zoneRoutes = await cf.listWorkerRoutes(primaryToken, existing.primary_zone_id);
    let route = zoneRoutes.find((r) => r.pattern.toLowerCase() === existing.route_pattern.toLowerCase());
    if (!route) {
      route = await cf.createWorkerRoute(
        primaryToken,
        existing.primary_zone_id,
        existing.route_pattern,
        existing.proxy_worker_script_name
      );
    }

    const health = await probeUpstreamHealth(env, existing.upstream_worker_url, existing.health_check_path);
    const now = new Date().toISOString();
    await recordHealthCheckHistory(env, {
      organizationId,
      mappingId,
      healthStatus: health.healthy ? 'healthy' : 'unhealthy',
      httpStatus: health.status,
      latencyMs: health.latencyMs,
      errorMessage: health.error,
    });

    await env.DB.prepare(
      `UPDATE worker_proxy_mappings SET
        route_id = ?,
        route_status = 'active',
        status = 'active',
        operation_status = 'Active',
        health_status = ?,
        last_health_check_at = ?,
        last_health_latency_ms = ?,
        last_health_error = ?,
        deployment_step_error = NULL,
        updated_at = ?
       WHERE id = ?`
    )
      .bind(
        route.id,
        health.healthy ? 'healthy' : 'unhealthy',
        now,
        health.latencyMs,
        health.error,
        now,
        mappingId
      )
      .run();

    steps.push({
      step: 'Active',
      status: 'completed',
      message: `Retry succeeded for "${existing.public_hostname}".`,
      timestamp: now,
    });
    await updateProxyOperation(env, {
      opId,
      mappingId,
      operationStatus: 'Active',
      steps,
      completed: true,
    });

    return { retried: true, status: 'active', operationStatus: 'Active', health };
  } catch (err) {
    const safeError = redactSecrets(err instanceof Error ? err.message : 'Retry failed');
    await env.DB.prepare(
      `UPDATE worker_proxy_mappings SET status = 'error', operation_status = 'Failed', deployment_step_error = ?, updated_at = ? WHERE id = ?`
    )
      .bind(safeError, new Date().toISOString(), mappingId)
      .run();
    steps.push({ step: 'Failed', status: 'failed', message: safeError, timestamp: new Date().toISOString() });
    await updateProxyOperation(env, {
      opId,
      mappingId,
      operationStatus: 'Failed',
      steps,
      errorMessage: safeError,
      completed: true,
    });
    throw new Error(safeError);
  }
}

export async function testProxyMapping(
  env: WorkerEnv,
  organizationId: string,
  mappingId: string,
  options?: { path?: string; method?: string; testE2EForward?: boolean }
) {
  const existing = await env.DB.prepare(
    `SELECT * FROM worker_proxy_mappings WHERE id = ? AND organization_id = ?`
  )
    .bind(mappingId, organizationId)
    .first<ProxyMappingRow>();

  if (!existing) {
    throw new Error('Proxy mapping not found.');
  }

  const testPath = options?.path || existing.health_check_path || '/';
  const normalizedPath = testPath.startsWith('/') ? testPath : `/${testPath}`;

  if (options?.testE2EForward) {
    const req = new Request(`https://${existing.public_hostname}${normalizedPath}`, {
      method: options.method || 'GET',
      headers: { Host: existing.public_hostname },
    });
    const startedAt = Date.now();
    const res = await handleProxyRequest(req, {
      DB: env.DB,
      APP_KV: env.APP_KV,
      fetchImpl: env.fetchImpl,
    });
    const latencyMs = Date.now() - startedAt;
    const bodyPreview = await res.clone().text().catch(() => '');
    const healthy = res.status >= 200 && res.status < 500 && existing.status === 'active';
    const healthStatus = existing.status === 'disabled' ? 'disabled' : healthy ? 'healthy' : 'unhealthy';
    const now = new Date().toISOString();

    await recordHealthCheckHistory(env, {
      organizationId,
      mappingId,
      healthStatus,
      httpStatus: res.status,
      latencyMs,
      errorMessage: healthy ? null : `Proxy test returned HTTP ${res.status}`,
    });

    await env.DB.prepare(
      `UPDATE worker_proxy_mappings SET
        health_status = ?,
        last_health_check_at = ?,
        last_health_latency_ms = ?,
        last_health_error = ?,
        updated_at = ?
       WHERE id = ?`
    )
      .bind(
        healthy ? 'healthy' : 'unhealthy',
        now,
        latencyMs,
        healthy ? null : `Proxy test returned HTTP ${res.status}`,
        now,
        mappingId
      )
      .run();

    return {
      healthy,
      status: res.status,
      latencyMs,
      correlationId: res.headers.get('X-Correlation-ID'),
      bodyPreview: redactSecrets(bodyPreview.slice(0, 500)),
    };
  }

  const health = await probeUpstreamHealth(env, existing.upstream_worker_url, normalizedPath);
  const now = new Date().toISOString();
  await recordHealthCheckHistory(env, {
    organizationId,
    mappingId,
    healthStatus: health.healthy ? 'healthy' : 'unhealthy',
    httpStatus: health.status,
    latencyMs: health.latencyMs,
    errorMessage: health.error,
  });

  await env.DB.prepare(
    `UPDATE worker_proxy_mappings SET
      health_status = ?,
      last_health_check_at = ?,
      last_health_latency_ms = ?,
      last_health_error = ?,
      updated_at = ?
     WHERE id = ?`
  )
    .bind(
      health.healthy ? 'healthy' : 'unhealthy',
      now,
      health.latencyMs,
      health.error,
      now,
      mappingId
    )
    .run();

  if (!health.healthy) {
    await dispatchAlertEvent(env, {
      organizationId,
      eventType: 'proxy.unhealthy',
      severity: 'warning',
      title: `Proxy upstream unhealthy: ${existing.public_hostname}`,
      summary: health.error || `Upstream health probe returned HTTP ${health.status ?? 'timeout'}`,
      details: {
        publicHostname: existing.public_hostname,
        upstreamUrl: existing.upstream_worker_url,
        httpStatus: health.status,
        latencyMs: health.latencyMs,
      },
    });
  }

  return health;
}

export async function deleteProxyMapping(
  env: WorkerEnv,
  organizationId: string,
  mappingId: string,
  options?: { deleteCloudflareRouteIfUnused?: boolean }
) {
  const existing = await env.DB.prepare(
    `SELECT * FROM worker_proxy_mappings WHERE id = ? AND organization_id = ?`
  )
    .bind(mappingId, organizationId)
    .first<ProxyMappingRow>();

  if (!existing) {
    throw new Error('Proxy mapping not found.');
  }

  const otherDependents = await env.DB.prepare(
    `SELECT COUNT(*) AS cnt FROM worker_proxy_mappings
     WHERE organization_id = ? AND id != ? AND primary_zone_id = ?
       AND (route_pattern = ? OR (? IS NOT NULL AND route_id = ?))`
  )
    .bind(
      organizationId,
      mappingId,
      existing.primary_zone_id,
      existing.route_pattern,
      existing.route_id,
      existing.route_id
    )
    .first<{ cnt: number }>();

  const remainingOnRoute = otherDependents?.cnt ?? 0;
  let routeDeleted = false;

  await env.DB.prepare(`DELETE FROM worker_proxy_mappings WHERE id = ? AND organization_id = ?`)
    .bind(mappingId, organizationId)
    .run();
  await env.APP_KV.delete(getProxyKvKey(existing.public_hostname)).catch(() => {});

  const otherSecondaryUses = await env.DB.prepare(
    `SELECT COUNT(*) AS cnt FROM worker_proxy_mappings
     WHERE organization_id = ? AND secondary_cloudflare_account_id = ? AND secondary_worker_script_name = ?`
  )
    .bind(organizationId, existing.secondary_cloudflare_account_id, existing.secondary_worker_script_name)
    .first<{ cnt: number }>();

  if ((otherSecondaryUses?.cnt ?? 0) === 0) {
    await env.DB.prepare(
      `UPDATE account_worker_inventory SET proxy_status = 'unconfigured', updated_at = ?
       WHERE organization_id = ? AND cloudflare_account_id = ? AND script_name = ?`
    )
      .bind(
        new Date().toISOString(),
        organizationId,
        existing.secondary_cloudflare_account_id,
        existing.secondary_worker_script_name
      )
      .run();
  }

  const primaryAccount = await env.DB.prepare(
    `SELECT * FROM cloudflare_accounts WHERE id = ? AND organization_id = ?`
  )
    .bind(existing.primary_cloudflare_account_id, organizationId)
    .first<CloudflareAccountRow>();

  if (primaryAccount && primaryAccount.status === 'connected') {
    await syncPrimaryProxyWorkerDeployment(
      env,
      organizationId,
      primaryAccount,
      existing.proxy_worker_script_name
    ).catch(() => {});

    if (options?.deleteCloudflareRouteIfUnused && remainingOnRoute === 0 && existing.route_id) {
      const token = await resolveAccountToken(env, primaryAccount);
      const cf = new CloudflareApiClient({ fetchFn: env.fetchImpl });
      await cf.deleteWorkerRoute(token, existing.primary_zone_id, existing.route_id);
      await env.DB.prepare(
        `DELETE FROM worker_proxy_routes WHERE organization_id = ? AND zone_id = ? AND cf_route_id = ?`
      )
        .bind(organizationId, existing.primary_zone_id, existing.route_id)
        .run();
      routeDeleted = true;
    }
  }

  return {
    deleted: true,
    routeDeleted,
    sharedRoutePreserved: remainingOnRoute > 0,
    remainingMappingsOnRoute: remainingOnRoute,
  };
}
