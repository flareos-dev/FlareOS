import type { KVNamespaceLike } from '../worker/types';
import type { ProxyGatewayPolicy } from './proxy-config';
import { ProxyError } from './proxy-errors';

const encoder = new TextEncoder();

function constantTimeStringEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

async function sha256HexWebCrypto(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(input));
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

function decodeBase64UrlToUint8Array(str: string): Uint8Array {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
  const bin = atob(padded);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

function encodeBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function verifyHs256Jwt(token: string, secret: string): Promise<{ valid: boolean; reason?: string }> {
  const parts = token.split('.');
  if (parts.length !== 3) {
    return { valid: false, reason: 'Malformed JWT format.' };
  }
  const [headerB64, payloadB64, sigB64] = parts;
  try {
    const headerJson = JSON.parse(new TextDecoder().decode(decodeBase64UrlToUint8Array(headerB64))) as {
      alg?: string;
    };
    if (headerJson.alg !== 'HS256') {
      return { valid: false, reason: 'Unsupported JWT algorithm (expected HS256).' };
    }
    const key = await crypto.subtle.importKey(
      'raw',
      encoder.encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );
    const mac = await crypto.subtle.sign('HMAC', key, encoder.encode(`${headerB64}.${payloadB64}`));
    const expectedSig = encodeBase64Url(new Uint8Array(mac));
    if (!constantTimeStringEqual(expectedSig, sigB64)) {
      return { valid: false, reason: 'JWT signature mismatch.' };
    }
    const payload = JSON.parse(new TextDecoder().decode(decodeBase64UrlToUint8Array(payloadB64))) as {
      exp?: number;
    };
    if (typeof payload.exp === 'number' && payload.exp * 1000 < Date.now()) {
      return { valid: false, reason: 'JWT has expired.' };
    }
    return { valid: true };
  } catch {
    return { valid: false, reason: 'Invalid JWT payload or signature.' };
  }
}

export function extractClientIpFromRequest(request: Request): string {
  return (
    request.headers.get('cf-connecting-ip') ||
    request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
    '0.0.0.0'
  );
}

export interface GatewayEvaluationResult {
  preflightResponse?: Response;
  rateLimitRemaining?: number;
  corsOrigin?: string;
}

function parseIpv4(ip: string): number | null {
  const parts = ip.trim().split('.');
  if (parts.length !== 4) return null;
  let num = 0;
  for (const p of parts) {
    if (!/^\d+$/.test(p)) return null;
    const octet = Number(p);
    if (octet < 0 || octet > 255) return null;
    num = ((num << 8) | octet) >>> 0;
  }
  return num >>> 0;
}

function ipMatchesAllowlistEntry(clientIp: string, entry: string): boolean {
  const cleanEntry = entry.trim();
  const cleanClient = clientIp.trim();
  if (!cleanEntry) return false;
  if (cleanEntry === cleanClient) return true;
  const slashIdx = cleanEntry.indexOf('/');
  if (slashIdx === -1) return false;
  const baseIp = parseIpv4(cleanEntry.slice(0, slashIdx));
  const clientNum = parseIpv4(cleanClient);
  const prefix = Number(cleanEntry.slice(slashIdx + 1));
  if (baseIp === null || clientNum === null || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) {
    return false;
  }
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return (baseIp & mask) === (clientNum & mask);
}

/**
 * Evaluates Edge Gateway Policies before forwarding a request to an upstream secondary Worker:
 *   1. IP Allowlist (exact IP or IPv4 CIDR)
 *   2. CORS preflight handling
 *   3. API Key verification (SHA-256)
 *   4. HS256 JWT verification
 *   5. Per-hostname sliding-minute rate limit in KV
 */
export async function enforceGatewayPolicy(
  request: Request,
  publicHostname: string,
  policy: ProxyGatewayPolicy | undefined,
  kv: KVNamespaceLike | undefined,
  correlationId: string
): Promise<GatewayEvaluationResult> {
  if (!policy) {
    return {};
  }

  const corsOrigin = policy.corsEnabled ? (policy.corsAllowOrigin?.trim() || '*') : undefined;

  // 1. IP Allowlist check
  if (Array.isArray(policy.ipAllowlist) && policy.ipAllowlist.length > 0) {
    const clientIp = extractClientIpFromRequest(request);
    const allowed = policy.ipAllowlist.some((entry) => ipMatchesAllowlistEntry(clientIp, entry));
    if (!allowed) {
      throw new ProxyError(
        'IP_NOT_ALLOWED',
        `Client IP "${clientIp}" is not in the Edge Gateway allowlist for ${publicHostname}.`,
        403
      );
    }
  }

  // 2. CORS Preflight short-circuit
  if (policy.corsEnabled && request.method.toUpperCase() === 'OPTIONS') {
    const preflightResponse = new Response(null, {
      status: 204,
      headers: {
        'Access-Control-Allow-Origin': corsOrigin || '*',
        'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS, HEAD',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-API-Key, X-Correlation-ID',
        'Access-Control-Max-Age': '86400',
        'X-Correlation-ID': correlationId,
      },
    });
    return { preflightResponse, corsOrigin };
  }

  // 3. API Key check (accepts X-API-Key or Authorization: Bearer <key>)
  if (policy.requireApiKey && policy.apiKeyHashSha256) {
    const headerKey =
      request.headers.get('x-api-key')?.trim() ||
      (request.headers.get('authorization')?.startsWith('Bearer ')
        ? request.headers.get('authorization')!.slice(7).trim()
        : '');

    if (!headerKey) {
      throw new ProxyError('UNAUTHORIZED_API_KEY', 'Missing required API key (X-API-Key).', 401);
    }
    const digest = await sha256HexWebCrypto(headerKey);
    if (!constantTimeStringEqual(digest, policy.apiKeyHashSha256.toLowerCase())) {
      throw new ProxyError('UNAUTHORIZED_API_KEY', 'Invalid API key.', 401);
    }
  }

  // 4. HS256 JWT Verification
  if (policy.requireJwt && policy.jwtSecret) {
    const authHeader = request.headers.get('authorization') || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!token) {
      throw new ProxyError('UNAUTHORIZED_JWT', 'Missing Bearer JWT in Authorization header.', 401);
    }
    const jwtCheck = await verifyHs256Jwt(token, policy.jwtSecret);
    if (!jwtCheck.valid) {
      throw new ProxyError('UNAUTHORIZED_JWT', jwtCheck.reason || 'JWT verification failed.', 401);
    }
  }

  // 5. Per-hostname Rate Limiting via KV
  let rateLimitRemaining: number | undefined;
  if (policy.rateLimitPerMinute && policy.rateLimitPerMinute > 0 && kv) {
    const clientIp = extractClientIpFromRequest(request);
    const minuteBucket = Math.floor(Date.now() / 60000);
    const rlKey = `gw_rl:${publicHostname}:${clientIp}:${minuteBucket}`;
    const current = Number((await kv.get(rlKey).catch(() => null)) || '0');
    if (current >= policy.rateLimitPerMinute) {
      throw new ProxyError(
        'RATE_LIMIT_EXCEEDED',
        `Rate limit of ${policy.rateLimitPerMinute} req/min exceeded for ${publicHostname}.`,
        429
      );
    }
    await kv.put(rlKey, String(current + 1), { expirationTtl: 65 }).catch(() => {});
    rateLimitRemaining = Math.max(0, policy.rateLimitPerMinute - current - 1);
  }

  return { rateLimitRemaining, corsOrigin };
}

export function applyGatewayResponseHeaders(
  response: Response,
  evaluation: GatewayEvaluationResult
): Response {
  if (!evaluation.corsOrigin && evaluation.rateLimitRemaining === undefined) {
    return response;
  }
  const headers = new Headers(response.headers);
  if (evaluation.corsOrigin) {
    headers.set('Access-Control-Allow-Origin', evaluation.corsOrigin);
    headers.set('Vary', 'Origin');
  }
  if (evaluation.rateLimitRemaining !== undefined) {
    headers.set('X-RateLimit-Remaining', String(evaluation.rateLimitRemaining));
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
