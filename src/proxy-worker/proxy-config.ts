export interface HeaderForwardPolicy {
  forwardAuthorization: boolean;
  forwardCookies: boolean;
  addForwardedHost: boolean;
}

export const DEFAULT_HEADER_POLICY: HeaderForwardPolicy = {
  forwardAuthorization: false,
  forwardCookies: false,
  addForwardedHost: true,
};

export interface ProxyGatewayPolicy {
  rateLimitPerMinute?: number | null;
  requireApiKey?: boolean;
  apiKeyHashSha256?: string | null;
  apiKeyHint?: string | null;
  requireJwt?: boolean;
  jwtSecret?: string | null;
  corsEnabled?: boolean;
  corsAllowOrigin?: string | null;
  ipAllowlist?: string[];
}

export const DEFAULT_GATEWAY_POLICY: ProxyGatewayPolicy = {
  rateLimitPerMinute: null,
  requireApiKey: false,
  apiKeyHashSha256: null,
  apiKeyHint: null,
  requireJwt: false,
  jwtSecret: null,
  corsEnabled: false,
  corsAllowOrigin: '*',
  ipAllowlist: [],
};

export const ALLOWED_HTTP_METHODS = new Set([
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'OPTIONS',
  'HEAD',
]);

export const DEFAULT_PROXY_TIMEOUT_MS = 15_000;
export const MAX_PROXY_BODY_BYTES = 10 * 1024 * 1024; // 10 MB

/**
 * Headers that MUST never be forwarded blindly from client requests.
 * Host is omitted so Fetch derives the exact upstream Host from target URL.
 */
export const RESTRICTED_REQUEST_HEADERS = new Set([
  'host',
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'content-length',
  'x-forwarded-host',
  'x-forwarded-for',
  'x-forwarded-proto',
  'x-real-ip',
  'cf-connecting-ip',
  'cf-ipcountry',
  'cf-ray',
  'cf-visitor',
  'cf-worker',
]);

export const SENSITIVE_AUTH_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'x-api-key',
  'cf-access-jwt-assertion',
]);

export const HOP_BY_HOP_RESPONSE_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

export function normalizeHostname(raw: string): string {
  return raw.trim().toLowerCase().replace(/:\d+$/, '').replace(/\.$/, '');
}

export function isValidPublicHostname(hostname: string): boolean {
  const clean = normalizeHostname(hostname);
  if (!clean || clean.length > 253) return false;
  if (!clean.includes('.')) return false;
  if (clean.includes('*') || clean.includes('/') || clean.includes(' ')) return false;
  // Standard DNS label check
  const labels = clean.split('.');
  return labels.every(
    (label) =>
      label.length >= 1 &&
      label.length <= 63 &&
      /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)
  );
}

export function isPrivateOrLoopbackHost(hostname: string): boolean {
  const h = normalizeHostname(hostname);
  if (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    h.endsWith('.local') ||
    h.endsWith('.internal') ||
    h === '0.0.0.0' ||
    h === '[::1]' ||
    h === '::1'
  ) {
    return true;
  }

  // IPv4 private / link-local / loopback / CGNAT blocks
  const ipv4Match = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const a = Number(ipv4Match[1]);
    const b = Number(ipv4Match[2]);
    if (a === 10) return true;
    if (a === 127) return true;
    if (a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }

  return false;
}

export interface UpstreamValidationResult {
  valid: boolean;
  normalizedUrl?: string;
  hostname?: string;
  error?: string;
}

/**
 * Validates that a target upstream Worker URL uses HTTPS, is not private/loopback,
 * and does not include credentials or fragments.
 */
export function validateUpstreamUrl(
  rawUrl: string,
  options?: { allowCustomHttpsOrigin?: boolean }
): UpstreamValidationResult {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { valid: false, error: 'Upstream URL is not a valid URL.' };
  }

  if (parsed.protocol !== 'https:') {
    return { valid: false, error: 'Upstream Worker URL must use HTTPS.' };
  }
  if (parsed.username || parsed.password) {
    return { valid: false, error: 'Upstream URL must not embed credentials.' };
  }
  if (!parsed.hostname || isPrivateOrLoopbackHost(parsed.hostname)) {
    return { valid: false, error: 'Upstream hostname resolves to a disallowed internal or loopback address.' };
  }

  const host = normalizeHostname(parsed.hostname);
  const isWorkersDev = host.endsWith('.workers.dev') && host.split('.').length >= 4;
  if (!isWorkersDev && !options?.allowCustomHttpsOrigin) {
    return {
      valid: false,
      error: 'Upstream origin must be a verified *.workers.dev hostname unless an explicit custom HTTPS origin is configured.',
    };
  }

  // Normalize without trailing slash
  const basePath = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '');
  return {
    valid: true,
    normalizedUrl: `https://${host}${parsed.port ? `:${parsed.port}` : ''}${basePath}`,
    hostname: host,
  };
}
