import type { HeaderForwardPolicy, ProxyGatewayPolicy } from './proxy-config';

export interface ProxyMappingBindingEntry {
  mappingId: string;
  organizationId: string;
  upstreamUrl: string;
  status: 'active' | 'disabled' | 'pending' | 'error';
  headerPolicy: HeaderForwardPolicy;
  gatewayPolicy?: ProxyGatewayPolicy;
}

export interface ProxyWorkerDeployModule {
  filePath: string;
  content: string;
  contentType: string;
}

/**
 * Produces modular ES Module JavaScript source files deployed directly to the
 * Primary Cloudflare Account (Account A) as the Primary Proxy Worker.
 * Keep in sync with src/proxy-worker/*.ts behavior.
 */
export function buildPrimaryProxyWorkerModules(): {
  mainModule: string;
  files: ProxyWorkerDeployModule[];
} {
  const proxyConfigJs = `export const DEFAULT_HEADER_POLICY = {
  forwardAuthorization: false,
  forwardCookies: false,
  addForwardedHost: true,
};

export const ALLOWED_HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD']);
export const DEFAULT_PROXY_TIMEOUT_MS = 15000;
export const MAX_PROXY_BODY_BYTES = 10 * 1024 * 1024;

export const RESTRICTED_REQUEST_HEADERS = new Set([
  'host', 'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'content-length',
  'x-forwarded-host', 'x-forwarded-for', 'x-forwarded-proto', 'x-real-ip',
  'cf-connecting-ip', 'cf-ipcountry', 'cf-ray', 'cf-visitor', 'cf-worker',
]);

export const SENSITIVE_AUTH_HEADERS = new Set([
  'authorization', 'proxy-authorization', 'cookie', 'x-api-key', 'cf-access-jwt-assertion',
]);

export const HOP_BY_HOP_RESPONSE_HEADERS = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
]);

export function normalizeHostname(raw) {
  return String(raw || '').trim().toLowerCase().replace(/:\\d+$/, '').replace(/\\.$/, '');
}

export function isValidPublicHostname(hostname) {
  const clean = normalizeHostname(hostname);
  if (!clean || clean.length > 253 || !clean.includes('.')) return false;
  if (clean.includes('*') || clean.includes('/') || clean.includes(' ')) return false;
  return clean.split('.').every((l) => l.length >= 1 && l.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(l));
}

export function isPrivateOrLoopbackHost(hostname) {
  const h = normalizeHostname(hostname);
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal') || h === '0.0.0.0' || h === '[::1]' || h === '::1') {
    return true;
  }
  const m = h.match(/^(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})$/);
  if (m) {
    const a = Number(m[1]), b = Number(m[2]);
    if (a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)) {
      return true;
    }
  }
  return false;
}

export function validateUpstreamUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    return { valid: false, error: 'Upstream URL is invalid.' };
  }
  if (parsed.protocol !== 'https:') return { valid: false, error: 'Upstream URL must use HTTPS.' };
  if (parsed.username || parsed.password) return { valid: false, error: 'Credentials are not allowed in upstream URL.' };
  if (!parsed.hostname || isPrivateOrLoopbackHost(parsed.hostname)) {
    return { valid: false, error: 'Private or loopback upstream addresses are blocked.' };
  }
  const host = normalizeHostname(parsed.hostname);
  const basePath = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\\/+$/, '');
  return { valid: true, normalizedUrl: 'https://' + host + (parsed.port ? ':' + parsed.port : '') + basePath, hostname: host };
}
`;

  const proxyErrorsJs = `export class ProxyError extends Error {
  constructor(category, message, status) {
    super(message);
    this.name = 'ProxyError';
    this.category = category;
    this.status = status;
  }
}

export function createProxyErrorResponse(err, correlationId) {
  if (err instanceof ProxyError) {
    return new Response(JSON.stringify({ error: err.category, message: err.message, correlationId }), {
      status: err.status,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'X-Correlation-ID': correlationId,
        'X-Proxy-Error': err.category,
        'Cache-Control': 'no-store',
      },
    });
  }
  return new Response(JSON.stringify({ error: 'INTERNAL_PROXY_ERROR', message: 'Proxy routing error.', correlationId }), {
    status: 500,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'X-Correlation-ID': correlationId,
      'X-Proxy-Error': 'INTERNAL_PROXY_ERROR',
      'Cache-Control': 'no-store',
    },
  });
}
`;

  const proxyHeadersJs = `import { DEFAULT_HEADER_POLICY, HOP_BY_HOP_RESPONSE_HEADERS, RESTRICTED_REQUEST_HEADERS, SENSITIVE_AUTH_HEADERS } from './proxy-config.js';

export function buildUpstreamHeaders(incoming, publicHostname, originalProto, correlationId, policy = DEFAULT_HEADER_POLICY) {
  const outbound = new Headers();
  incoming.forEach((value, rawName) => {
    const name = rawName.toLowerCase();
    if (RESTRICTED_REQUEST_HEADERS.has(name)) return;
    if (SENSITIVE_AUTH_HEADERS.has(name)) {
      if ((name === 'authorization' || name === 'x-api-key') && policy.forwardAuthorization) outbound.set(rawName, value);
      else if (name === 'cookie' && policy.forwardCookies) outbound.set(rawName, value);
      return;
    }
    outbound.set(rawName, value);
  });
  if (policy.addForwardedHost) {
    outbound.set('X-Forwarded-Host', publicHostname);
    outbound.set('X-Forwarded-Proto', String(originalProto || 'https').replace(/:$/, '') || 'https');
  }
  outbound.set('X-Correlation-ID', correlationId);
  return outbound;
}

export function buildClientResponseHeaders(upstream, correlationId, policy = DEFAULT_HEADER_POLICY) {
  const out = new Headers();
  upstream.forEach((value, rawName) => {
    const name = rawName.toLowerCase();
    if (HOP_BY_HOP_RESPONSE_HEADERS.has(name)) return;
    if (name === 'set-cookie' && !policy.forwardCookies) return;
    out.append(rawName, value);
  });
  out.set('X-Correlation-ID', correlationId);
  out.set('X-Proxy-By', 'FlareOS');
  return out;
}
`;

  const hostnameResolverJs = `import { DEFAULT_HEADER_POLICY, isValidPublicHostname, normalizeHostname, validateUpstreamUrl } from './proxy-config.js';
import { ProxyError } from './proxy-errors.js';

export async function resolveProxyTarget(rawHostname, env) {
  const hostname = normalizeHostname(rawHostname);
  if (!isValidPublicHostname(hostname)) {
    throw new ProxyError('INVALID_HOSTNAME', 'Invalid request hostname.', 400);
  }
  let entry = null;
  if (env.PROXY_KV) {
    const cached = await env.PROXY_KV.get('proxy:host:' + hostname).catch(() => null);
    if (cached) {
      try { entry = JSON.parse(cached); } catch {}
    }
  }
  if (!entry && env.PROXY_MAPPINGS_JSON) {
    try {
      const map = JSON.parse(env.PROXY_MAPPINGS_JSON);
      entry = map[hostname] || null;
    } catch {}
  }
  if (!entry) {
    throw new ProxyError('UNKNOWN_HOSTNAME', 'No Worker Proxy mapping found for hostname ' + hostname, 404);
  }
  if (entry.status !== 'active') {
    throw new ProxyError('MAPPING_DISABLED', 'Proxy mapping is disabled for ' + hostname, 503);
  }
  const check = validateUpstreamUrl(entry.upstreamUrl);
  if (!check.valid) {
    throw new ProxyError('INVALID_UPSTREAM_URL', check.error, 502);
  }
  return {
    publicHostname: hostname,
    upstreamUrl: check.normalizedUrl,
    upstreamHostname: check.hostname,
    headerPolicy: entry.headerPolicy || DEFAULT_HEADER_POLICY,
    gatewayPolicy: entry.gatewayPolicy || null,
  };
}
`;

  const gatewayPolicyJs = `import { ProxyError } from './proxy-errors.js';

const enc = new TextEncoder();

function ctEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function sha256Hex(str) {
  const buf = await crypto.subtle.digest('SHA-256', enc.encode(str));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

function b64uToBytes(str) {
  const pad = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
  const bin = atob(pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToB64u(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
}

async function verifyJwt(token, secret) {
  const parts = token.split('.');
  if (parts.length !== 3) return false;
  try {
    const hdr = JSON.parse(new TextDecoder().decode(b64uToBytes(parts[0])));
    if (hdr.alg !== 'HS256') return false;
    const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const mac = await crypto.subtle.sign('HMAC', key, enc.encode(parts[0] + '.' + parts[1]));
    if (!ctEqual(bytesToB64u(new Uint8Array(mac)), parts[2])) return false;
    const payload = JSON.parse(new TextDecoder().decode(b64uToBytes(parts[1])));
    if (typeof payload.exp === 'number' && payload.exp * 1000 < Date.now()) return false;
    return true;
  } catch { return false; }
}

function parseIpv4(ip) {
  const parts = ip.trim().split('.');
  if (parts.length !== 4) return null;
  let num = 0;
  for (const p of parts) {
    if (!/^\\d+$/.test(p)) return null;
    const o = Number(p);
    if (o < 0 || o > 255) return null;
    num = ((num << 8) | o) >>> 0;
  }
  return num >>> 0;
}
function ipMatches(clientIp, entry) {
  const e = String(entry || '').trim();
  const c = String(clientIp || '').trim();
  if (!e) return false;
  if (e === c) return true;
  const idx = e.indexOf('/');
  if (idx === -1) return false;
  const base = parseIpv4(e.slice(0, idx));
  const cli = parseIpv4(c);
  const pfx = Number(e.slice(idx + 1));
  if (base === null || cli === null || !Number.isInteger(pfx) || pfx < 0 || pfx > 32) return false;
  const mask = pfx === 0 ? 0 : (0xffffffff << (32 - pfx)) >>> 0;
  return (base & mask) === (cli & mask);
}
export async function enforceGatewayPolicy(request, hostname, policy, kv, correlationId) {
  if (!policy) return {};
  const corsOrigin = policy.corsEnabled ? (policy.corsAllowOrigin || '*') : undefined;
  if (Array.isArray(policy.ipAllowlist) && policy.ipAllowlist.length > 0) {
    const ip = request.headers.get('cf-connecting-ip') || (request.headers.get('x-forwarded-for') || '').split(',')[0].trim() || '0.0.0.0';
    if (!policy.ipAllowlist.some((entry) => ipMatches(ip, entry))) {
      throw new ProxyError('IP_NOT_ALLOWED', 'Client IP blocked by Edge Gateway allowlist.', 403);
    }
  }
  if (policy.corsEnabled && request.method.toUpperCase() === 'OPTIONS') {
    return {
      preflightResponse: new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': corsOrigin,
          'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS, HEAD',
          'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-API-Key, X-Correlation-ID',
          'Access-Control-Max-Age': '86400',
          'X-Correlation-ID': correlationId,
        },
      }),
      corsOrigin,
    };
  }
  if (policy.requireApiKey && policy.apiKeyHashSha256) {
    const auth = request.headers.get('authorization') || '';
    const key = request.headers.get('x-api-key') || (auth.startsWith('Bearer ') ? auth.slice(7).trim() : '');
    if (!key || !ctEqual(await sha256Hex(key.trim()), policy.apiKeyHashSha256.toLowerCase())) {
      throw new ProxyError('UNAUTHORIZED_API_KEY', 'Missing or invalid API key.', 401);
    }
  }
  if (policy.requireJwt && policy.jwtSecret) {
    const auth = request.headers.get('authorization') || '';
    const tok = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    if (!tok || !(await verifyJwt(tok, policy.jwtSecret))) {
      throw new ProxyError('UNAUTHORIZED_JWT', 'Missing or invalid JWT.', 401);
    }
  }
  return { corsOrigin };
}
`;

  const upstreamFetchJs = `import { ALLOWED_HTTP_METHODS, DEFAULT_PROXY_TIMEOUT_MS, MAX_PROXY_BODY_BYTES } from './proxy-config.js';
import { ProxyError } from './proxy-errors.js';
import { buildClientResponseHeaders, buildUpstreamHeaders } from './proxy-headers.js';

export async function forwardToUpstream(request, target, incomingUrl, correlationId) {
  const method = request.method.toUpperCase();
  if (!ALLOWED_HTTP_METHODS.has(method)) {
    throw new ProxyError('METHOD_NOT_ALLOWED', 'Method not allowed.', 405);
  }
  const cl = request.headers.get('content-length');
  if (cl && Number(cl) > MAX_PROXY_BODY_BYTES) {
    throw new ProxyError('PAYLOAD_TOO_LARGE', 'Payload exceeds 10 MB limit.', 413);
  }
  let body;
  if (method !== 'GET' && method !== 'HEAD') {
    body = await request.arrayBuffer();
    if (body.byteLength > MAX_PROXY_BODY_BYTES) {
      throw new ProxyError('PAYLOAD_TOO_LARGE', 'Payload exceeds 10 MB limit.', 413);
    }
  }
  const base = new URL(target.upstreamUrl);
  const basePath = base.pathname === '/' ? '' : base.pathname.replace(/\\/+$/, '');
  const fullTargetUrl = base.origin + basePath + incomingUrl.pathname + incomingUrl.search;
  const headers = buildUpstreamHeaders(request.headers, target.publicHostname, incomingUrl.protocol, correlationId, target.headerPolicy);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DEFAULT_PROXY_TIMEOUT_MS);
  try {
    const upstreamRes = await fetch(fullTargetUrl, {
      method,
      headers,
      body: body && body.byteLength > 0 ? body : undefined,
      redirect: 'manual',
      signal: controller.signal,
    });
    return new Response(upstreamRes.body, {
      status: upstreamRes.status,
      statusText: upstreamRes.statusText,
      headers: buildClientResponseHeaders(upstreamRes.headers, correlationId, target.headerPolicy),
    });
  } catch (err) {
    if (err && err.name === 'AbortError') {
      throw new ProxyError('UPSTREAM_TIMEOUT', 'Upstream Worker timed out.', 504);
    }
    throw new ProxyError('UPSTREAM_UNREACHABLE', 'Upstream Worker unreachable.', 502);
  } finally {
    clearTimeout(timer);
  }
}
`;

  const indexJs = `import { enforceGatewayPolicy } from './gateway-policy.js';
import { resolveProxyTarget } from './hostname-resolver.js';
import { normalizeHostname } from './proxy-config.js';
import { createProxyErrorResponse } from './proxy-errors.js';
import { forwardToUpstream } from './upstream-fetch.js';

export default {
  async fetch(request, env) {
    const correlationId = request.headers.get('x-correlation-id') || crypto.randomUUID();
    const url = new URL(request.url);
    const hostname = normalizeHostname(request.headers.get('host') || url.hostname);
    if (url.pathname === '/_flareos/proxy-health' || url.pathname === '/_worker-manager/proxy-health') {
      return new Response(JSON.stringify({ ok: true, service: 'flareos-primary-proxy', hostname, correlationId }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'X-Correlation-ID': correlationId },
      });
    }
    try {
      const target = await resolveProxyTarget(hostname, env);
      const gw = await enforceGatewayPolicy(request, hostname, target.gatewayPolicy, env.PROXY_KV, correlationId);
      if (gw.preflightResponse) return gw.preflightResponse;
      const res = await forwardToUpstream(request, target, url, correlationId);
      if (gw.corsOrigin) {
        const h = new Headers(res.headers);
        h.set('Access-Control-Allow-Origin', gw.corsOrigin);
        h.set('Vary', 'Origin');
        return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
      }
      return res;
    } catch (err) {
      return createProxyErrorResponse(err, correlationId);
    }
  },
};
`;

  return {
    mainModule: 'index.js',
    files: [
      { filePath: 'index.js', content: indexJs, contentType: 'application/javascript+module' },
      { filePath: 'proxy-config.js', content: proxyConfigJs, contentType: 'application/javascript+module' },
      { filePath: 'proxy-errors.js', content: proxyErrorsJs, contentType: 'application/javascript+module' },
      { filePath: 'proxy-headers.js', content: proxyHeadersJs, contentType: 'application/javascript+module' },
      { filePath: 'gateway-policy.js', content: gatewayPolicyJs, contentType: 'application/javascript+module' },
      { filePath: 'hostname-resolver.js', content: hostnameResolverJs, contentType: 'application/javascript+module' },
      { filePath: 'upstream-fetch.js', content: upstreamFetchJs, contentType: 'application/javascript+module' },
    ],
  };
}
