import { Hono } from 'hono';
import { z } from 'zod';
import {
  generateSecureToken,
  generateUuid,
  hashPasswordArgon2id,
  sha256Hex,
  verifyPasswordArgon2id,
} from '../crypto';
import {
  authMiddleware,
  checkRateLimit,
  clearSessionCookie,
  getClientIp,
  recordAuditLog,
  requireRole,
  setSessionCookie,
} from '../security';
import type { AppVariables, Role, WorkerEnv } from '../types';

const authRoutes = new Hono<{ Bindings: WorkerEnv; Variables: AppVariables }>();

const registerSchema = z.object({
  email: z.string().email().max(255),
  fullName: z.string().min(2).max(120),
  password: z.string().min(8).max(128),
  organizationName: z.string().min(2).max(120),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

const forgotSchema = z.object({
  email: z.string().email(),
});

const resetSchema = z.object({
  token: z.string().min(16),
  newPassword: z.string().min(8).max(128),
});

function slugify(input: string): string {
  return (
    input
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'org'
  );
}

async function createSessionForUser(
  env: WorkerEnv,
  params: {
    userId: string;
    organizationId: string;
    ipAddress: string;
    userAgent: string;
  }
) {
  const rawToken = generateSecureToken(32);
  const tokenHash = sha256Hex(rawToken);
  const csrfToken = generateSecureToken(24);
  const sessionId = generateUuid();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString();

  await env.DB.prepare(
    `INSERT INTO sessions (id, user_id, organization_id, token_hash, csrf_token, ip_address, user_agent, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      sessionId,
      params.userId,
      params.organizationId,
      tokenHash,
      csrfToken,
      params.ipAddress,
      params.userAgent.slice(0, 255),
      expiresAt,
      now.toISOString()
    )
    .run();

  return { rawToken, csrfToken, expiresAt, sessionId };
}

authRoutes.post('/api/auth/register', async (c) => {
  const ip = getClientIp(c);
  const rl = await checkRateLimit(c.env.APP_KV, `register:${ip}`, 10, 300);
  if (!rl.allowed) {
    return c.json({ error: 'Too many registration attempts. Please try again later.' }, 429);
  }

  const body = await c.req.json().catch(() => null);
  const parsed = registerSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Validation failed', issues: parsed.error.flatten() }, 400);
  }

  const email = parsed.data.email.trim().toLowerCase();
  const existing = await c.env.DB.prepare(`SELECT id FROM users WHERE email = ?`)
    .bind(email)
    .first<{ id: string }>();

  if (existing) {
    return c.json({ error: 'An account with this email already exists' }, 409);
  }

  const userId = generateUuid();
  const orgId = generateUuid();
  const memberId = generateUuid();
  const now = new Date().toISOString();
  const passwordHash = hashPasswordArgon2id(parsed.data.password);
  const orgSlug = `${slugify(parsed.data.organizationName)}-${userId.slice(0, 6)}`;

  await c.env.DB.prepare(
    `INSERT INTO users (id, email, full_name, password_hash, last_login_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(userId, email, parsed.data.fullName.trim(), passwordHash, now, now, now)
    .run();

  await c.env.DB.prepare(
    `INSERT INTO organizations (id, name, slug, owner_user_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  )
    .bind(orgId, parsed.data.organizationName.trim(), orgSlug, userId, now, now)
    .run();

  await c.env.DB.prepare(
    `INSERT INTO organization_members (id, organization_id, user_id, role, created_at, updated_at)
     VALUES (?, ?, ?, 'super_admin', ?, ?)`
  )
    .bind(memberId, orgId, userId, now, now)
    .run();

  const session = await createSessionForUser(c.env, {
    userId,
    organizationId: orgId,
    ipAddress: ip,
    userAgent: c.req.header('User-Agent') || 'unknown',
  });

  setSessionCookie(c, session.rawToken, session.expiresAt);

  await recordAuditLog(c.env, {
    organizationId: orgId,
    actorUserId: userId,
    action: 'auth.register',
    resourceType: 'user',
    resourceId: userId,
    status: 'success',
    ipAddress: ip,
  });

  return c.json(
    {
      user: {
        id: userId,
        email,
        fullName: parsed.data.fullName.trim(),
        role: 'super_admin' as Role,
        organizationId: orgId,
        organizationName: parsed.data.organizationName.trim(),
        organizationSlug: orgSlug,
      },
      csrfToken: session.csrfToken,
      sessionToken: session.rawToken,
    },
    201
  );
});

authRoutes.post('/api/auth/login', async (c) => {
  const ip = getClientIp(c);
  const rl = await checkRateLimit(c.env.APP_KV, `login:${ip}`, 15, 300);
  if (!rl.allowed) {
    return c.json({ error: 'Too many login attempts. Please wait a few minutes.' }, 429);
  }

  const body = await c.req.json().catch(() => null);
  const parsed = loginSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Email and password are required' }, 400);
  }

  const email = parsed.data.email.trim().toLowerCase();
  const user = await c.env.DB.prepare(
    `SELECT u.id, u.email, u.full_name, u.password_hash,
            m.organization_id, m.role, o.name AS org_name, o.slug AS org_slug
     FROM users u
     JOIN organization_members m ON m.user_id = u.id
     JOIN organizations o ON o.id = m.organization_id
     WHERE u.email = ?
     ORDER BY m.created_at ASC
     LIMIT 1`
  )
    .bind(email)
    .first<{
      id: string;
      email: string;
      full_name: string;
      password_hash: string;
      organization_id: string;
      role: Role;
      org_name: string;
      org_slug: string;
    }>();

  if (!user || !verifyPasswordArgon2id(parsed.data.password, user.password_hash)) {
    if (user) {
      await recordAuditLog(c.env, {
        organizationId: user.organization_id,
        actorUserId: user.id,
        action: 'auth.login',
        resourceType: 'session',
        status: 'failure',
        ipAddress: ip,
      });
    }
    return c.json({ error: 'Invalid email or password' }, 401);
  }

  const now = new Date().toISOString();
  await c.env.DB.prepare(`UPDATE users SET last_login_at = ?, updated_at = ? WHERE id = ?`)
    .bind(now, now, user.id)
    .run();

  const session = await createSessionForUser(c.env, {
    userId: user.id,
    organizationId: user.organization_id,
    ipAddress: ip,
    userAgent: c.req.header('User-Agent') || 'unknown',
  });

  setSessionCookie(c, session.rawToken, session.expiresAt);

  await recordAuditLog(c.env, {
    organizationId: user.organization_id,
    actorUserId: user.id,
    action: 'auth.login',
    resourceType: 'session',
    resourceId: session.sessionId,
    status: 'success',
    ipAddress: ip,
  });

  return c.json({
    user: {
      id: user.id,
      email: user.email,
      fullName: user.full_name,
      role: user.role,
      organizationId: user.organization_id,
      organizationName: user.org_name,
      organizationSlug: user.org_slug,
    },
    csrfToken: session.csrfToken,
    sessionToken: session.rawToken,
  });
});

authRoutes.post('/api/auth/logout', authMiddleware(), async (c) => {
  const auth = c.get('auth');
  await c.env.DB.prepare(`UPDATE sessions SET revoked_at = ? WHERE id = ?`)
    .bind(new Date().toISOString(), auth.sessionId)
    .run();
  clearSessionCookie(c);
  await recordAuditLog(c.env, {
    organizationId: auth.organizationId,
    actorUserId: auth.userId,
    action: 'auth.logout',
    resourceType: 'session',
    resourceId: auth.sessionId,
    status: 'success',
    ipAddress: getClientIp(c),
  });
  return c.json({ success: true });
});

authRoutes.get('/api/auth/me', authMiddleware(), async (c) => {
  const auth = c.get('auth');
  const org = await c.env.DB.prepare(
    `SELECT sync_interval_minutes FROM organizations WHERE id = ?`
  )
    .bind(auth.organizationId)
    .first<{ sync_interval_minutes: number }>();

  return c.json({
    user: {
      id: auth.userId,
      email: auth.email,
      fullName: auth.fullName,
      role: auth.role,
      organizationId: auth.organizationId,
      organizationName: auth.organizationName,
      organizationSlug: auth.organizationSlug,
      syncIntervalMinutes: org?.sync_interval_minutes ?? 15,
    },
    csrfToken: auth.csrfToken,
  });
});

authRoutes.post('/api/auth/forgot-password', async (c) => {
  const ip = getClientIp(c);
  const rl = await checkRateLimit(c.env.APP_KV, `forgot:${ip}`, 5, 300);
  if (!rl.allowed) {
    return c.json({ error: 'Too many password reset requests' }, 429);
  }

  const body = await c.req.json().catch(() => null);
  const parsed = forgotSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Valid email is required' }, 400);
  }

  const email = parsed.data.email.trim().toLowerCase();
  const user = await c.env.DB.prepare(`SELECT id FROM users WHERE email = ?`)
    .bind(email)
    .first<{ id: string }>();

  if (user) {
    const rawResetToken = generateSecureToken(24);
    const tokenHash = sha256Hex(rawResetToken);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 30 * 60 * 1000).toISOString();

    await c.env.DB.prepare(
      `INSERT INTO password_resets (id, user_id, token_hash, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?)`
    )
      .bind(generateUuid(), user.id, tokenHash, expiresAt, now.toISOString())
      .run();

    // Store temporarily in KV only when no email provider is configured so an admin/CLI can verify reset flow
    await c.env.APP_KV.put(`pw_reset_notice:${user.id}`, 'requested', { expirationTtl: 1800 });
  }

  return c.json({
    success: true,
    message:
      'If an account matches that email, a password reset token has been generated. Configure an outbound email provider in production to deliver reset links.',
  });
});

authRoutes.post('/api/auth/reset-password', async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = resetSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Valid reset token and new password (min 8 chars) required' }, 400);
  }

  const tokenHash = sha256Hex(parsed.data.token);
  const reset = await c.env.DB.prepare(
    `SELECT id, user_id, expires_at, used_at FROM password_resets WHERE token_hash = ?`
  )
    .bind(tokenHash)
    .first<{ id: string; user_id: string; expires_at: string; used_at: string | null }>();

  if (!reset || reset.used_at || new Date(reset.expires_at).getTime() <= Date.now()) {
    return c.json({ error: 'Invalid or expired reset token' }, 400);
  }

  const now = new Date().toISOString();
  const newHash = hashPasswordArgon2id(parsed.data.newPassword);

  await c.env.DB.prepare(`UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?`)
    .bind(newHash, now, reset.user_id)
    .run();

  await c.env.DB.prepare(`UPDATE password_resets SET used_at = ? WHERE id = ?`)
    .bind(now, reset.id)
    .run();

  // Revoke all existing sessions for security
  await c.env.DB.prepare(`UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL`)
    .bind(now, reset.user_id)
    .run();

  return c.json({ success: true });
});

// Team & Organization Management
authRoutes.get('/api/team/members', authMiddleware(), async (c) => {
  const auth = c.get('auth');
  const rows = await c.env.DB.prepare(
    `SELECT m.id, m.user_id, m.role, m.created_at, u.email, u.full_name, u.last_login_at, u.mfa_enabled
     FROM organization_members m
     JOIN users u ON u.id = m.user_id
     WHERE m.organization_id = ?
     ORDER BY m.created_at ASC`
  )
    .bind(auth.organizationId)
    .all<{
      id: string;
      user_id: string;
      role: Role;
      created_at: string;
      email: string;
      full_name: string;
      last_login_at: string | null;
      mfa_enabled: number;
    }>();

  return c.json({ members: rows.results });
});

const addMemberSchema = z.object({
  email: z.string().email(),
  fullName: z.string().min(2).max(120),
  password: z.string().min(8).max(128),
  role: z.enum(['super_admin', 'org_admin', 'developer', 'viewer']),
});

authRoutes.post('/api/team/members', authMiddleware(), requireRole('org_admin'), async (c) => {
  const auth = c.get('auth');
  const body = await c.req.json().catch(() => null);
  const parsed = addMemberSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Invalid member input', issues: parsed.error.flatten() }, 400);
  }

  if (parsed.data.role === 'super_admin' && auth.role !== 'super_admin') {
    return c.json({ error: 'Only Super Admins can assign the super_admin role' }, 403);
  }

  const email = parsed.data.email.trim().toLowerCase();
  const now = new Date().toISOString();

  let user = await c.env.DB.prepare(`SELECT id FROM users WHERE email = ?`)
    .bind(email)
    .first<{ id: string }>();

  if (!user) {
    const newUserId = generateUuid();
    await c.env.DB.prepare(
      `INSERT INTO users (id, email, full_name, password_hash, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
      .bind(newUserId, email, parsed.data.fullName.trim(), hashPasswordArgon2id(parsed.data.password), now, now)
      .run();
    user = { id: newUserId };
  }

  const existingMember = await c.env.DB.prepare(
    `SELECT id FROM organization_members WHERE organization_id = ? AND user_id = ?`
  )
    .bind(auth.organizationId, user.id)
    .first<{ id: string }>();

  if (existingMember) {
    return c.json({ error: 'User is already a member of this organization' }, 409);
  }

  const memberId = generateUuid();
  await c.env.DB.prepare(
    `INSERT INTO organization_members (id, organization_id, user_id, role, invited_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(memberId, auth.organizationId, user.id, parsed.data.role, auth.userId, now, now)
    .run();

  await recordAuditLog(c.env, {
    organizationId: auth.organizationId,
    actorUserId: auth.userId,
    action: 'team.member_added',
    resourceType: 'organization_member',
    resourceId: memberId,
    status: 'success',
    ipAddress: getClientIp(c),
    details: { email, role: parsed.data.role },
  });

  return c.json({ id: memberId, userId: user.id, email, role: parsed.data.role }, 201);
});

authRoutes.patch('/api/team/members/:id', authMiddleware(), requireRole('org_admin'), async (c) => {
  const auth = c.get('auth');
  const memberId = c.req.param('id');
  const body = await c.req.json().catch(() => null);
  const parsed = z.object({ role: z.enum(['super_admin', 'org_admin', 'developer', 'viewer']) }).safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Invalid role' }, 400);
  }

  if (parsed.data.role === 'super_admin' && auth.role !== 'super_admin') {
    return c.json({ error: 'Only Super Admins can assign super_admin' }, 403);
  }

  const target = await c.env.DB.prepare(
    `SELECT id, user_id, role FROM organization_members WHERE id = ? AND organization_id = ?`
  )
    .bind(memberId, auth.organizationId)
    .first<{ id: string; user_id: string; role: Role }>();

  if (!target) {
    return c.json({ error: 'Member not found' }, 404);
  }

  if (target.user_id === auth.userId) {
    return c.json({ error: 'You cannot demote your own active session role' }, 400);
  }

  await c.env.DB.prepare(
    `UPDATE organization_members SET role = ?, updated_at = ? WHERE id = ? AND organization_id = ?`
  )
    .bind(parsed.data.role, new Date().toISOString(), memberId, auth.organizationId)
    .run();

  await recordAuditLog(c.env, {
    organizationId: auth.organizationId,
    actorUserId: auth.userId,
    action: 'team.role_updated',
    resourceType: 'organization_member',
    resourceId: memberId,
    status: 'success',
    ipAddress: getClientIp(c),
    details: { previousRole: target.role, newRole: parsed.data.role },
  });

  return c.json({ success: true });
});

authRoutes.delete('/api/team/members/:id', authMiddleware(), requireRole('org_admin'), async (c) => {
  const auth = c.get('auth');
  const memberId = c.req.param('id');

  const target = await c.env.DB.prepare(
    `SELECT id, user_id FROM organization_members WHERE id = ? AND organization_id = ?`
  )
    .bind(memberId, auth.organizationId)
    .first<{ id: string; user_id: string }>();

  if (!target) {
    return c.json({ error: 'Member not found' }, 404);
  }
  if (target.user_id === auth.userId) {
    return c.json({ error: 'Cannot remove yourself from your active organization' }, 400);
  }

  await c.env.DB.prepare(`DELETE FROM organization_members WHERE id = ? AND organization_id = ?`)
    .bind(memberId, auth.organizationId)
    .run();

  await recordAuditLog(c.env, {
    organizationId: auth.organizationId,
    actorUserId: auth.userId,
    action: 'team.member_removed',
    resourceType: 'organization_member',
    resourceId: memberId,
    status: 'success',
    ipAddress: getClientIp(c),
  });

  return c.json({ success: true });
});

authRoutes.patch('/api/organization', authMiddleware(), requireRole('org_admin'), async (c) => {
  const auth = c.get('auth');
  const body = await c.req.json().catch(() => null);
  const parsed = z
    .object({
      name: z.string().min(2).max(120).optional(),
      syncIntervalMinutes: z.number().int().min(5).max(1440).optional(),
    })
    .safeParse(body);

  if (!parsed.success) {
    return c.json({ error: 'Invalid organization settings' }, 400);
  }

  await c.env.DB.prepare(
    `UPDATE organizations SET
      name = COALESCE(?, name),
      sync_interval_minutes = COALESCE(?, sync_interval_minutes),
      updated_at = ?
    WHERE id = ?`
  )
    .bind(parsed.data.name ?? null, parsed.data.syncIntervalMinutes ?? null, new Date().toISOString(), auth.organizationId)
    .run();

  return c.json({ success: true });
});

export { authRoutes };
