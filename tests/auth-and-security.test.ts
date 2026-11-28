import { afterEach, describe, expect, it } from 'vitest';
import { decryptSecret, encryptSecret, hashPasswordArgon2id, redactSecrets, verifyPasswordArgon2id } from '../src/worker/crypto';
import { createTestEnv, registerTestUser } from './test-harness';

describe('Authentication, RBAC, CSRF, and Credential Security', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  it('hashes and verifies passwords with Argon2id', () => {
    const hash = hashPasswordArgon2id('MyStrongPassword!2026');
    expect(hash.startsWith('$argon2id$')).toBe(true);
    expect(verifyPasswordArgon2id('MyStrongPassword!2026', hash)).toBe(true);
    expect(verifyPasswordArgon2id('WrongPassword', hash)).toBe(false);
  });

  it('encrypts and decrypts secrets via AES-256-GCM and redacts tokens in logs', async () => {
    const key = 'master-secret-key-for-aes-256-gcm-test';
    const enc = await encryptSecret('cfat_super_secret_token_1234567890', key, 'v1');
    expect(enc.ciphertext).not.toContain('cfat_super_secret_token');
    const dec = await decryptSecret(enc.ciphertext, enc.iv, key);
    expect(dec).toBe('cfat_super_secret_token_1234567890');

    const redacted = redactSecrets('Failed with header Authorization: Bearer cfat_abc1234567890xyz');
    expect(redacted).not.toContain('cfat_abc1234567890xyz');
    expect(redacted).toContain('[REDACTED]');
  });

  it('registers, logs in, rejects invalid login, and revokes session on logout', async () => {
    const ctx = createTestEnv();
    cleanups.push(ctx.cleanup);

    const reg = await registerTestUser(ctx.app, ctx.env, { email: 'alice@example.com' });
    expect(reg.res.status).toBe(201);
    expect(reg.user.role).toBe('super_admin');

    // Verify /api/auth/me works with Bearer token
    const meRes = await ctx.app.fetch(
      new Request('https://test.worker-manager.local/api/auth/me', {
        headers: { Authorization: `Bearer ${reg.sessionToken}` },
      }),
      ctx.env
    );
    expect(meRes.status).toBe(200);

    // Bad password rejected
    const badLogin = await ctx.app.fetch(
      new Request('https://test.worker-manager.local/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'alice@example.com', password: 'wrong' }),
      }),
      ctx.env
    );
    expect(badLogin.status).toBe(401);

    // Logout revokes session
    await ctx.app.fetch(
      new Request('https://test.worker-manager.local/api/auth/logout', {
        method: 'POST',
        headers: { Authorization: `Bearer ${reg.sessionToken}` },
      }),
      ctx.env
    );

    const meAfterLogout = await ctx.app.fetch(
      new Request('https://test.worker-manager.local/api/auth/me', {
        headers: { Authorization: `Bearer ${reg.sessionToken}` },
      }),
      ctx.env
    );
    expect(meAfterLogout.status).toBe(401);
  });

  it('enforces CSRF protection on cookie-authenticated mutations', async () => {
    const ctx = createTestEnv();
    cleanups.push(ctx.cleanup);

    const reg = await registerTestUser(ctx.app, ctx.env);
    const cookieHeader = `wm_session=${reg.sessionToken}`;

    // Cookie POST without X-CSRF-Token or matching Origin + X-Requested-With -> 403
    const blocked = await ctx.app.fetch(
      new Request('https://test.worker-manager.local/api/projects', {
        method: 'POST',
        headers: {
          Cookie: cookieHeader,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ name: 'csrf-test-project' }),
      }),
      ctx.env
    );
    expect(blocked.status).toBe(403);

    // Cookie POST with valid X-CSRF-Token -> 201
    const allowed = await ctx.app.fetch(
      new Request('https://test.worker-manager.local/api/projects', {
        method: 'POST',
        headers: {
          Cookie: cookieHeader,
          'X-CSRF-Token': reg.csrfToken,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ name: 'csrf-valid-project' }),
      }),
      ctx.env
    );
    expect(allowed.status).toBe(201);
  });

  it('enforces strict organization isolation and RBAC roles', async () => {
    const ctx = createTestEnv();
    cleanups.push(ctx.cleanup);

    const orgA = await registerTestUser(ctx.app, ctx.env, { email: 'orga@example.com', organizationName: 'OrgA' });
    const orgB = await registerTestUser(ctx.app, ctx.env, { email: 'orgb@example.com', organizationName: 'OrgB' });

    // Org A creates a project with a secret binding
    const projRes = await ctx.app.fetch(
      new Request('https://test.worker-manager.local/api/projects', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${orgA.sessionToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ name: 'org-a-worker' }),
      }),
      ctx.env
    );
    const proj = (await projRes.json()) as { id: string };

    await ctx.app.fetch(
      new Request(`https://test.worker-manager.local/api/projects/${proj.id}/bindings`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${orgA.sessionToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          environmentName: 'production',
          bindingType: 'secret_text',
          bindingName: 'DB_PASSWORD',
          value: 'top-secret-password-999',
        }),
      }),
      ctx.env
    );

    // Verify Org A cannot read secret plaintext back
    const getProjA = await ctx.app.fetch(
      new Request(`https://test.worker-manager.local/api/projects/${proj.id}`, {
        headers: { Authorization: `Bearer ${orgA.sessionToken}` },
      }),
      ctx.env
    );
    const bodyA = await getProjA.text();
    expect(bodyA).not.toContain('top-secret-password-999');

    // Verify Org B cannot access Org A project
    const getProjB = await ctx.app.fetch(
      new Request(`https://test.worker-manager.local/api/projects/${proj.id}`, {
        headers: { Authorization: `Bearer ${orgB.sessionToken}` },
      }),
      ctx.env
    );
    expect(getProjB.status).toBe(404);

    // Add viewer user in Org A and verify viewer cannot create projects
    await ctx.app.fetch(
      new Request('https://test.worker-manager.local/api/team/members', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${orgA.sessionToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          email: 'viewer@orga.com',
          fullName: 'Viewer User',
          password: 'ViewerPassword123!',
          role: 'viewer',
        }),
      }),
      ctx.env
    );

    const viewerLogin = await ctx.app.fetch(
      new Request('https://test.worker-manager.local/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'viewer@orga.com', password: 'ViewerPassword123!' }),
      }),
      ctx.env
    );
    const viewerData = (await viewerLogin.json()) as { sessionToken: string };

    const viewerCreate = await ctx.app.fetch(
      new Request('https://test.worker-manager.local/api/projects', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${viewerData.sessionToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ name: 'viewer-blocked' }),
      }),
      ctx.env
    );
    expect(viewerCreate.status).toBe(403);
  });
});
