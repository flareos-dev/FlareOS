import JSZip from 'jszip';
import { afterEach, describe, expect, it } from 'vitest';
import { createTestEnv, registerTestUser } from './test-harness';

describe('Cloudflare Account Connections, OAuth State, Projects & ZIP Security', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  it('connects valid API token, rejects invalid token, and rejects insufficient permissions (9109)', async () => {
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const auth = new Headers(init?.headers).get('Authorization') || '';

      if (auth.includes('invalid-token')) {
        return new Response(JSON.stringify({ success: false, errors: [{ code: 10000, message: 'Authentication error' }], result: null }), {
          status: 401,
        });
      }

      if (url.endsWith('/user/tokens/verify')) {
        return new Response(JSON.stringify({ success: true, errors: [], result: { id: 'tok1', status: 'active' } }));
      }

      if (auth.includes('no-workers-perm') && url.includes('/workers/scripts')) {
        return new Response(
          JSON.stringify({ success: false, errors: [{ code: 9109, message: 'Unauthorized to access requested resource' }], result: null }),
          { status: 403 }
        );
      }

      if (url.match(/\/accounts\/[a-f0-9]{32}$/)) {
        return new Response(
          JSON.stringify({ success: true, errors: [], result: { id: 'a1'.repeat(16), name: 'Prod CF Account', type: 'standard' } })
        );
      }

      if (url.endsWith('/workers/scripts')) {
        return new Response(
          JSON.stringify({
            success: true,
            errors: [],
            result: [{ id: 'existing-api-worker', etag: 'etag-1', handlers: ['fetch'], modified_on: '2026-11-01T00:00:00Z' }],
          })
        );
      }

      if (url.includes('/settings') || url.includes('/versions') || url.includes('/deployments')) {
        return new Response(JSON.stringify({ success: true, errors: [], result: [] }));
      }

      return new Response(JSON.stringify({ success: false, errors: [{ message: 'Unhandled mock' }] }), { status: 404 });
    };

    const ctx = createTestEnv(mockFetch);
    cleanups.push(ctx.cleanup);
    const user = await registerTestUser(ctx.app, ctx.env);

    // 1. Invalid token fails
    const badRes = await ctx.app.fetch(
      new Request('https://test.worker-manager.local/api/accounts/token', {
        method: 'POST',
        headers: { Authorization: `Bearer ${user.sessionToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          accountName: 'Bad',
          cfAccountId: 'a1'.repeat(16),
          apiToken: 'invalid-token-123456789012345',
        }),
      }),
      ctx.env
    );
    expect(badRes.status).toBe(401);

    // 2. Insufficient permissions (9109) rejected
    const noPermRes = await ctx.app.fetch(
      new Request('https://test.worker-manager.local/api/accounts/token', {
        method: 'POST',
        headers: { Authorization: `Bearer ${user.sessionToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          accountName: 'NoPerm',
          cfAccountId: 'a1'.repeat(16),
          apiToken: 'no-workers-perm-1234567890123',
        }),
      }),
      ctx.env
    );
    expect(noPermRes.status).toBe(403);

    // 3. Valid token succeeds, encrypts token, never returns token, and syncs inventory
    const goodRes = await ctx.app.fetch(
      new Request('https://test.worker-manager.local/api/accounts/token', {
        method: 'POST',
        headers: { Authorization: `Bearer ${user.sessionToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          accountName: 'Prod CF Account',
          cfAccountId: 'a1'.repeat(16),
          apiToken: 'valid-cf-token-123456789012345',
        }),
      }),
      ctx.env
    );
    expect(goodRes.status).toBe(201);
    const bodyText = await goodRes.text();
    expect(bodyText).not.toContain('valid-cf-token');
    const parsed = JSON.parse(bodyText);
    expect(parsed.account.workerCount).toBe(1);
    expect(parsed.account.status).toBe('connected');
  });

  it('validates OAuth state, PKCE, and blocks state replay', async () => {
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/oauth2/token')) {
        return new Response(
          JSON.stringify({
            access_token: 'oauth_access_12345',
            refresh_token: 'oauth_refresh_67890',
            expires_in: 3600,
            scope: 'openid workers-platform.read workers-platform.write',
          })
        );
      }
      if (url.includes('/oauth2/userinfo')) {
        return new Response(JSON.stringify({ email: 'cf-owner@example.com' }));
      }
      if (url.includes('/accounts?')) {
        return new Response(
          JSON.stringify({ success: true, errors: [], result: [{ id: 'b2'.repeat(16), name: 'OAuth Account' }] })
        );
      }
      if (url.includes('/workers/scripts')) {
        return new Response(JSON.stringify({ success: true, errors: [], result: [] }));
      }
      return new Response('{}', { status: 404 });
    };

    const ctx = createTestEnv(mockFetch);
    cleanups.push(ctx.cleanup);
    const user = await registerTestUser(ctx.app, ctx.env);

    const startRes = await ctx.app.fetch(
      new Request('https://test.worker-manager.local/api/accounts/oauth/start', {
        method: 'POST',
        headers: { Authorization: `Bearer ${user.sessionToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      }),
      ctx.env
    );
    expect(startRes.status).toBe(200);
    const startJson = (await startRes.json()) as { url: string };
    const authUrl = new URL(startJson.url);
    const state = authUrl.searchParams.get('state')!;
    expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');

    // Invalid state rejected
    const badCb = await ctx.app.fetch(
      new Request(`https://test.worker-manager.local/api/accounts/oauth/callback?code=abc&state=tampered`),
      ctx.env
    );
    expect(await badCb.text()).toContain('invalid, expired');

    // Valid callback connects account
    const okCb = await ctx.app.fetch(
      new Request(`https://test.worker-manager.local/api/accounts/oauth/callback?code=validcode&state=${encodeURIComponent(state)}`),
      ctx.env
    );
    const okHtml = await okCb.text();
    expect(okHtml).toContain('OAUTH_AUTH_SUCCESS');

    // Replay of same state rejected
    const replayCb = await ctx.app.fetch(
      new Request(`https://test.worker-manager.local/api/accounts/oauth/callback?code=validcode&state=${encodeURIComponent(state)}`),
      ctx.env
    );
    expect(await replayCb.text()).toContain('invalid, expired, or already used');
  });

  it('rejects ZIP path traversal (Zip Slip) and validates multi-module source packages', async () => {
    const ctx = createTestEnv();
    cleanups.push(ctx.cleanup);
    const user = await registerTestUser(ctx.app, ctx.env);

    const projRes = await ctx.app.fetch(
      new Request('https://test.worker-manager.local/api/projects', {
        method: 'POST',
        headers: { Authorization: `Bearer ${user.sessionToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'zip-test-worker' }),
      }),
      ctx.env
    );
    const proj = (await projRes.json()) as { id: string };

    // Malicious ZIP with ../ traversal
    const badZip = new JSZip();
    badZip.file('../../etc/passwd', 'evil');
    const badBuf = await badZip.generateAsync({ type: 'uint8array' });
    const badForm = new FormData();
    badForm.append('archive', new Blob([badBuf as unknown as BlobPart], { type: 'application/zip' }), 'evil.zip');

    const badUpload = await ctx.app.fetch(
      new Request(`https://test.worker-manager.local/api/projects/${proj.id}/files`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${user.sessionToken}` },
        body: badForm,
      }),
      ctx.env
    );
    expect(badUpload.status).toBe(400);

    // Valid multi-module ZIP
    const goodZip = new JSZip();
    goodZip.file('src/index.ts', 'import { greet } from "./lib"; export default { fetch: () => new Response(greet()) };');
    goodZip.file('src/lib.ts', 'export const greet = () => "hello";');
    const goodBuf = await goodZip.generateAsync({ type: 'uint8array' });
    const goodForm = new FormData();
    goodForm.append('archive', new Blob([goodBuf as unknown as BlobPart], { type: 'application/zip' }), 'worker.zip');

    const goodUpload = await ctx.app.fetch(
      new Request(`https://test.worker-manager.local/api/projects/${proj.id}/files`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${user.sessionToken}` },
        body: goodForm,
      }),
      ctx.env
    );
    expect(goodUpload.status).toBe(201);
    const goodJson = (await goodUpload.json()) as { importedCount: number };
    expect(goodJson.importedCount).toBe(2);
  });
});
