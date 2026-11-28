import type { Context, Next } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { generateUuid, sha256Hex } from './crypto';
import type { AppVariables, AuthContext, KVNamespaceLike, Role, WorkerEnv } from './types';
import { hasMinRole } from './types';

export const SESSION_COOKIE_NAME = 'wm_session';
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 MB limit for Worker ZIP / source uploads

const ALLOWED_EXTENSIONS = new Set([
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.mts',
  '.jsx',
  '.tsx',
  '.json',
  '.txt',
  '.html',
  '.css',
  '.sql',
  '.wasm',
  '.toml',
]);

export function getEncryptionKey(env: WorkerEnv): string {
  const procKey = typeof process !== 'undefined' ? process.env?.ENCRYPTION_KEY : undefined;
  const key = env.ENCRYPTION_KEY || procKey;
  if (key && key.length >= 16) {
    return key;
  }
  if (!globalThis.__wmFallbackEncKey) {
    globalThis.__wmFallbackEncKey = sha256Hex(crypto.randomUUID() + Date.now().toString());
  }
  return globalThis.__wmFallbackEncKey;
}

/**
 * Ensures one-click Cloudflare deployments without a manually configured ENCRYPTION_KEY secret
 * still keep a durable, isolate-consistent encryption key inside auto-assigned APP_KV.
 */
export async function ensureAutoEncryptionKey(env: WorkerEnv): Promise<void> {
  const procKey = typeof process !== 'undefined' ? process.env?.ENCRYPTION_KEY : undefined;
  const configured = env.ENCRYPTION_KEY || procKey;
  if (configured && configured.length >= 16) {
    return;
  }
  if (globalThis.__wmAutoEncKeyLoaded && globalThis.__wmFallbackEncKey) {
    return;
  }
  try {
    const kvKey = 'system:auto_encryption_key';
    const existing = await env.APP_KV.get(kvKey);
    if (existing && existing.length >= 32) {
      globalThis.__wmFallbackEncKey = existing;
      globalThis.__wmAutoEncKeyLoaded = true;
      return;
    }
    const generated = sha256Hex(`${crypto.randomUUID()}:${crypto.randomUUID()}:${Date.now()}`);
    await env.APP_KV.put(kvKey, generated);
    globalThis.__wmFallbackEncKey = generated;
    globalThis.__wmAutoEncKeyLoaded = true;
  } catch {
    // Fall back to in-isolate key if KV is unavailable
    getEncryptionKey(env);
  }
}

declare global {
  // eslint-disable-next-line no-var
  var __wmFallbackEncKey: string | undefined;
  // eslint-disable-next-line no-var
  var __wmAutoEncKeyLoaded: boolean | undefined;
}

export function setSessionCookie(c: Context, rawToken: string, expiresAtIso: string): void {
  const expiresDate = new Date(expiresAtIso);
  setCookie(c, SESSION_COOKIE_NAME, rawToken, {
    httpOnly: true,
    secure: true,
    sameSite: 'None',
    partitioned: true,
    path: '/',
    expires: expiresDate,
  });
}

export function clearSessionCookie(c: Context): void {
  deleteCookie(c, SESSION_COOKIE_NAME, {
    path: '/',
    secure: true,
    sameSite: 'None',
    partitioned: true,
  });
}

export async function checkRateLimit(
  kv: KVNamespaceLike,
  key: string,
  limit: number,
  windowSeconds: number
): Promise<{ allowed: boolean; remaining: number }> {
  const bucket = Math.floor(Date.now() / 1000 / windowSeconds);
  const fullKey = `rl:${key}:${bucket}`;
  const currentRaw = await kv.get(fullKey);
  const current = currentRaw ? Number(currentRaw) : 0;
  if (current >= limit) {
    return { allowed: false, remaining: 0 };
  }
  await kv.put(fullKey, String(current + 1), { expirationTtl: windowSeconds + 5 });
  return { allowed: true, remaining: Math.max(0, limit - current - 1) };
}

export function getClientIp(c: Context): string {
  return (
    c.req.header('cf-connecting-ip') ||
    c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ||
    'unknown'
  );
}

export function authMiddleware() {
  return async (c: Context<{ Bindings: WorkerEnv; Variables: AppVariables }>, next: Next) => {
    const authHeader = c.req.header('Authorization');
    let rawToken: string | undefined;
    let usedCookie = false;

    if (authHeader && authHeader.startsWith('Bearer ')) {
      rawToken = authHeader.slice(7).trim();
    } else {
      rawToken = getCookie(c, SESSION_COOKIE_NAME);
      usedCookie = Boolean(rawToken);
    }

    if (!rawToken) {
      return c.json({ error: 'Authentication required' }, 401);
    }

    const tokenHash = sha256Hex(rawToken);
    const row = await c.env.DB.prepare(
      `SELECT
        s.id AS session_id,
        s.user_id,
        s.organization_id,
        s.csrf_token,
        s.expires_at,
        s.revoked_at,
        u.email,
        u.full_name,
        o.name AS org_name,
        o.slug AS org_slug,
        m.role
      FROM sessions s
      JOIN users u ON u.id = s.user_id
      JOIN organizations o ON o.id = s.organization_id
      JOIN organization_members m ON m.organization_id = s.organization_id AND m.user_id = s.user_id
      WHERE s.token_hash = ?`
    )
      .bind(tokenHash)
      .first<{
        session_id: string;
        user_id: string;
        organization_id: string;
        csrf_token: string;
        expires_at: string;
        revoked_at: string | null;
        email: string;
        full_name: string;
        org_name: string;
        org_slug: string;
        role: Role;
      }>();

    if (!row || row.revoked_at || new Date(row.expires_at).getTime() <= Date.now()) {
      return c.json({ error: 'Session expired or invalid' }, 401);
    }

    // CSRF protection for cookie-authenticated mutating requests
    const method = c.req.method.toUpperCase();
    if (usedCookie && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
      const csrfHeader = c.req.header('X-CSRF-Token');
      const originHeader = c.req.header('Origin');
      const hostHeader = c.req.header('X-Forwarded-Host') || c.req.header('Host');
      const hasValidCsrf = Boolean(csrfHeader && csrfHeader === row.csrf_token);
      let hasValidOrigin = false;

      if (originHeader && hostHeader) {
        try {
          const originHost = new URL(originHeader).host;
          hasValidOrigin = originHost === hostHeader;
        } catch {
          hasValidOrigin = false;
        }
      }

      if (!hasValidCsrf && !(hasValidOrigin && c.req.header('X-Requested-With') === 'WorkerManager')) {
        return c.json({ error: 'CSRF validation failed' }, 403);
      }
    }

    const auth: AuthContext = {
      userId: row.user_id,
      email: row.email,
      fullName: row.full_name,
      organizationId: row.organization_id,
      organizationName: row.org_name,
      organizationSlug: row.org_slug,
      role: row.role,
      sessionId: row.session_id,
      csrfToken: row.csrf_token,
    };

    c.set('auth', auth);
    await next();
  };
}

export function requireRole(minRole: Role) {
  return async (c: Context<{ Bindings: WorkerEnv; Variables: AppVariables }>, next: Next) => {
    const auth = c.get('auth');
    if (!auth || !hasMinRole(auth.role, minRole)) {
      await recordAuditLog(c.env, {
        organizationId: auth?.organizationId || 'unknown',
        actorUserId: auth?.userId,
        action: 'authorization.denied',
        resourceType: 'route',
        resourceId: c.req.path,
        status: 'denied',
        ipAddress: getClientIp(c),
        details: { requiredRole: minRole, actualRole: auth?.role || 'none' },
      });
      return c.json({ error: `Forbidden: requires ${minRole} role or higher` }, 403);
    }
    await next();
  };
}

/**
 * Validates and normalizes module file paths to block ZIP path traversal (Zip Slip),
 * absolute paths, Windows backslashes, null bytes, and unsupported executable binaries.
 */
export function sanitizeModulePath(rawPath: string): string {
  if (!rawPath || typeof rawPath !== 'string') {
    throw new Error('Invalid file path');
  }
  if (rawPath.includes('\0')) {
    throw new Error('File path contains null byte');
  }
  const normalized = rawPath.replace(/\\/g, '/').replace(/^\.\//, '').trim();
  if (!normalized || normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) {
    throw new Error(`Unsafe absolute path rejected: ${rawPath}`);
  }
  const segments = normalized.split('/').filter(Boolean);
  if (segments.length === 0) {
    throw new Error('Empty file path');
  }
  for (const seg of segments) {
    if (seg === '.' || seg === '..') {
      throw new Error(`Path traversal segment rejected: ${rawPath}`);
    }
    if (!/^[a-zA-Z0-9._-]+$/.test(seg)) {
      throw new Error(`Invalid characters in path segment: ${seg}`);
    }
  }
  const cleanPath = segments.join('/');
  const dotIdx = cleanPath.lastIndexOf('.');
  const ext = dotIdx >= 0 ? cleanPath.slice(dotIdx).toLowerCase() : '';
  if (!ALLOWED_EXTENSIONS.has(ext)) {
    throw new Error(`Unsupported file extension "${ext}" for ${cleanPath}`);
  }
  return cleanPath;
}

export function inferModuleContentType(filePath: string): string {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.ts') || lower.endsWith('.mts') || lower.endsWith('.jsx') || lower.endsWith('.tsx')) {
    return 'application/javascript+module';
  }
  if (lower.endsWith('.cjs')) {
    return 'application/javascript';
  }
  if (lower.endsWith('.json')) {
    return 'application/json';
  }
  if (lower.endsWith('.wasm')) {
    return 'application/wasm';
  }
  if (lower.endsWith('.html')) {
    return 'text/html';
  }
  return 'text/plain';
}

export async function recordAuditLog(
  env: WorkerEnv,
  entry: {
    organizationId: string;
    actorUserId?: string;
    action: string;
    resourceType: string;
    resourceId?: string;
    status: 'success' | 'failure' | 'denied';
    ipAddress?: string;
    details?: Record<string, unknown>;
  }
): Promise<void> {
  if (!entry.organizationId || entry.organizationId === 'unknown') return;
  try {
    const id = generateUuid();
    const now = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO audit_logs (id, organization_id, actor_user_id, action, resource_type, resource_id, status, ip_address, details_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        id,
        entry.organizationId,
        entry.actorUserId ?? null,
        entry.action,
        entry.resourceType,
        entry.resourceId ?? null,
        entry.status,
        entry.ipAddress ?? null,
        JSON.stringify(entry.details ?? {}),
        now
      )
      .run();
  } catch {
    // Audit logging must not break critical error handlers
  }
}
