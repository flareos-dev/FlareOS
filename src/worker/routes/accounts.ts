import { Hono, type Context } from 'hono';
import { z } from 'zod';
import {
  CLOUDFLARE_OAUTH_AUTH_URL,
  CloudflareApiClient,
  CloudflareApiException,
} from '../cloudflare-api';
import {
  decryptSecret,
  encryptSecret,
  generatePkcePair,
  generateSecureToken,
  generateUuid,
  redactSecrets,
  sha256Hex,
} from '../crypto';
import {
  authMiddleware,
  checkRateLimit,
  getClientIp,
  getEncryptionKey,
  recordAuditLog,
  requireRole,
} from '../security';
import {
  resolveAccountToken,
  sanitizeAccountForClient,
  type CloudflareAccountRow,
} from '../services/credentials';
import { syncAccountInventory } from '../services/inventory';
import type { AppVariables, WorkerEnv } from '../types';

const accountRoutes = new Hono<{ Bindings: WorkerEnv; Variables: AppVariables }>();

const connectTokenSchema = z.object({
  accountName: z.string().min(1).max(120).optional(),
  cfAccountId: z.string().regex(/^[a-f0-9]{32}$/i, 'Cloudflare Account ID must be a 32-character hex ID'),
  apiToken: z.string().min(20).max(512),
});

const oauthStartSchema = z.object({
  redirectUri: z.string().url().optional(),
});

const patchAccountSchema = z.object({
  accountName: z.string().min(1).max(120).optional(),
  apiToken: z.string().min(20).max(512).optional(),
});

function getOAuthRedirectUri(c: { env: WorkerEnv; req: { url: string } }, explicit?: string): string {
  if (explicit) return explicit;
  const appUrl = c.env.APP_URL || process.env.APP_URL;
  if (appUrl && !appUrl.includes('MY_APP_URL')) {
    return `${appUrl.replace(/\/+$/, '')}/api/accounts/oauth/callback`;
  }
  const url = new URL(c.req.url);
  return `${url.origin}/api/accounts/oauth/callback`;
}

accountRoutes.get('/api/accounts', authMiddleware(), async (c) => {
  const auth = c.get('auth');
  const search = (c.req.query('search') || '').trim();
  const status = (c.req.query('status') || '').trim();
  const authType = (c.req.query('authType') || '').trim();
  const sortBy = c.req.query('sortBy') || 'created_at';
  const sortOrder = c.req.query('sortOrder') === 'asc' ? 'ASC' : 'DESC';
  const page = Math.max(1, Number(c.req.query('page') || 1));
  const pageSize = Math.min(100, Math.max(1, Number(c.req.query('pageSize') || 25)));
  const offset = (page - 1) * pageSize;

  const allowedSortCols: Record<string, string> = {
    account_name: 'account_name',
    cf_account_id: 'cf_account_id',
    status: 'status',
    worker_count: 'worker_count',
    last_synced_at: 'last_synced_at',
    created_at: 'created_at',
  };
  const orderCol = allowedSortCols[sortBy] || 'created_at';

  const whereClauses = ['organization_id = ?'];
  const params: unknown[] = [auth.organizationId];

  if (search) {
    whereClauses.push('(account_name LIKE ? OR cf_account_id LIKE ?)');
    params.push(`%${search}%`, `%${search}%`);
  }
  if (status) {
    whereClauses.push('status = ?');
    params.push(status);
  }
  if (authType) {
    whereClauses.push('auth_type = ?');
    params.push(authType);
  }

  const whereSql = whereClauses.join(' AND ');

  const totalRow = await c.env.DB.prepare(
    `SELECT COUNT(*) AS total FROM cloudflare_accounts WHERE ${whereSql}`
  )
    .bind(...params)
    .first<{ total: number }>();

  const rows = await c.env.DB.prepare(
    `SELECT * FROM cloudflare_accounts
     WHERE ${whereSql}
     ORDER BY ${orderCol} ${sortOrder}
     LIMIT ? OFFSET ?`
  )
    .bind(...params, pageSize, offset)
    .all<CloudflareAccountRow>();

  return c.json({
    accounts: rows.results.map(sanitizeAccountForClient),
    pagination: {
      page,
      pageSize,
      total: totalRow?.total ?? 0,
      totalPages: Math.max(1, Math.ceil((totalRow?.total ?? 0) / pageSize)),
    },
  });
});

accountRoutes.post('/api/accounts/token', authMiddleware(), requireRole('developer'), async (c) => {
  const auth = c.get('auth');
  const ip = getClientIp(c);
  const rl = await checkRateLimit(c.env.APP_KV, `acct_connect:${auth.organizationId}`, 20, 60);
  if (!rl.allowed) {
    return c.json({ error: 'Rate limit exceeded for account connections' }, 429);
  }

  const body = await c.req.json().catch(() => null);
  const parsed = connectTokenSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Invalid Cloudflare account details', issues: parsed.error.flatten() }, 400);
  }

  const cfAccountId = parsed.data.cfAccountId.toLowerCase();
  const cf = new CloudflareApiClient({ fetchFn: c.env.fetchImpl });

  let verification;
  try {
    verification = await cf.verifyTokenAndAccount(parsed.data.apiToken, cfAccountId);
  } catch (err) {
    const message = redactSecrets(err instanceof Error ? err.message : 'Token verification failed');
    const status = err instanceof CloudflareApiException && err.status >= 400 && err.status < 500 ? err.status : 400;
    await recordAuditLog(c.env, {
      organizationId: auth.organizationId,
      actorUserId: auth.userId,
      action: 'account.connect_token',
      resourceType: 'cloudflare_account',
      resourceId: cfAccountId,
      status: 'failure',
      ipAddress: ip,
      details: { reason: message },
    });
    return c.json({ error: message }, status as 400 | 401 | 403);
  }

  const encKey = getEncryptionKey(c.env);
  const keyVersion = c.env.ENCRYPTION_KEY_VERSION || 'v1';
  const encrypted = await encryptSecret(parsed.data.apiToken, encKey, keyVersion);
  const now = new Date().toISOString();
  const accountName = parsed.data.accountName?.trim() || verification.account.name || cfAccountId;

  const existing = await c.env.DB.prepare(
    `SELECT id FROM cloudflare_accounts WHERE organization_id = ? AND cf_account_id = ?`
  )
    .bind(auth.organizationId, cfAccountId)
    .first<{ id: string }>();

  let accountId: string;
  if (existing) {
    accountId = existing.id;
    await c.env.DB.prepare(
      `UPDATE cloudflare_accounts SET
        account_name = ?,
        cf_account_type = ?,
        auth_type = 'api_token',
        status = 'connected',
        status_message = 'Verified via Cloudflare API',
        encrypted_api_token = ?,
        api_token_iv = ?,
        key_version = ?,
        permissions_json = ?,
        last_verified_at = ?,
        updated_at = ?
      WHERE id = ?`
    )
      .bind(
        accountName,
        verification.account.type ?? null,
        encrypted.ciphertext,
        encrypted.iv,
        encrypted.keyVersion,
        JSON.stringify(verification.permissions),
        now,
        now,
        accountId
      )
      .run();
  } else {
    accountId = generateUuid();
    await c.env.DB.prepare(
      `INSERT INTO cloudflare_accounts (
        id, organization_id, account_name, cf_account_id, cf_account_type,
        auth_type, status, status_message, encrypted_api_token, api_token_iv,
        key_version, permissions_json, last_verified_at, created_by, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 'api_token', 'connected', 'Verified via Cloudflare API', ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        accountId,
        auth.organizationId,
        accountName,
        cfAccountId,
        verification.account.type ?? null,
        encrypted.ciphertext,
        encrypted.iv,
        encrypted.keyVersion,
        JSON.stringify(verification.permissions),
        now,
        auth.userId,
        now,
        now
      )
      .run();
  }

  const row = await c.env.DB.prepare(`SELECT * FROM cloudflare_accounts WHERE id = ?`)
    .bind(accountId)
    .first<CloudflareAccountRow>();

  // Run initial inventory sync
  if (row) {
    await syncAccountInventory(c.env, row);
  }

  const updatedRow = await c.env.DB.prepare(`SELECT * FROM cloudflare_accounts WHERE id = ?`)
    .bind(accountId)
    .first<CloudflareAccountRow>();

  await recordAuditLog(c.env, {
    organizationId: auth.organizationId,
    actorUserId: auth.userId,
    action: 'account.connect_token',
    resourceType: 'cloudflare_account',
    resourceId: accountId,
    status: 'success',
    ipAddress: ip,
    details: { cfAccountId, permissions: verification.permissions },
  });

  return c.json({ account: updatedRow ? sanitizeAccountForClient(updatedRow) : null }, 201);
});

accountRoutes.get('/api/accounts/oauth/config', authMiddleware(), async (c) => {
  const clientId = c.env.CLOUDFLARE_OAUTH_CLIENT_ID || process.env.CLOUDFLARE_OAUTH_CLIENT_ID;
  const clientSecret = c.env.CLOUDFLARE_OAUTH_CLIENT_SECRET || process.env.CLOUDFLARE_OAUTH_CLIENT_SECRET;
  const scopes =
    c.env.CLOUDFLARE_OAUTH_SCOPES ||
    process.env.CLOUDFLARE_OAUTH_SCOPES ||
    'openid profile email offline_access workers-platform.read workers-platform.write account:read';

  return c.json({
    configured: Boolean(clientId && clientSecret),
    redirectUri: getOAuthRedirectUri(c),
    scopes,
  });
});

accountRoutes.post('/api/accounts/oauth/start', authMiddleware(), requireRole('developer'), async (c) => {
  const auth = c.get('auth');
  const clientId = c.env.CLOUDFLARE_OAUTH_CLIENT_ID || process.env.CLOUDFLARE_OAUTH_CLIENT_ID;
  const clientSecret = c.env.CLOUDFLARE_OAUTH_CLIENT_SECRET || process.env.CLOUDFLARE_OAUTH_CLIENT_SECRET;

  if (!clientId || !clientSecret) {
    return c.json(
      {
        error:
          'Cloudflare OAuth is not configured on this server. Set CLOUDFLARE_OAUTH_CLIENT_ID and CLOUDFLARE_OAUTH_CLIENT_SECRET in environment secrets after registering an OAuth client in your Cloudflare Dashboard.',
        configured: false,
        redirectUri: getOAuthRedirectUri(c),
      },
      400
    );
  }

  const body = await c.req.json().catch(() => ({}));
  const parsed = oauthStartSchema.safeParse(body);
  const redirectUri = getOAuthRedirectUri(c, parsed.success ? parsed.data.redirectUri : undefined);
  const scopes =
    c.env.CLOUDFLARE_OAUTH_SCOPES ||
    process.env.CLOUDFLARE_OAUTH_SCOPES ||
    'openid profile email offline_access workers-platform.read workers-platform.write account:read';

  const state = generateSecureToken(24);
  const stateHash = sha256Hex(state);
  const pkce = await generatePkcePair();
  const encKey = getEncryptionKey(c.env);
  const encVerifier = await encryptSecret(pkce.codeVerifier, encKey, c.env.ENCRYPTION_KEY_VERSION || 'v1');
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 10 * 60 * 1000).toISOString();

  await c.env.DB.prepare(
    `INSERT INTO oauth_states (
      id, organization_id, user_id, state_hash, code_verifier_encrypted,
      code_verifier_iv, redirect_uri, scopes, expires_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      generateUuid(),
      auth.organizationId,
      auth.userId,
      stateHash,
      encVerifier.ciphertext,
      encVerifier.iv,
      redirectUri,
      scopes,
      expiresAt,
      now.toISOString()
    )
    .run();

  const urlParams = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: scopes,
    state,
    code_challenge: pkce.codeChallenge,
    code_challenge_method: 'S256',
  });

  return c.json({
    url: `${CLOUDFLARE_OAUTH_AUTH_URL}?${urlParams.toString()}`,
    redirectUri,
    scopes,
  });
});

async function handleOAuthCallback(c: Context<{ Bindings: WorkerEnv; Variables: AppVariables }>) {
  const code = c.req.query('code');
  const state = c.req.query('state');
  const errorParam = c.req.query('error');
  const errorDesc = c.req.query('error_description');

  const renderPopupResult = (success: boolean, message: string, count = 0) => {
    const safeMsg = message.replace(/[<>&"']/g, (ch) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;' }[ch] || ch));
    const payload = JSON.stringify({
      type: success ? 'OAUTH_AUTH_SUCCESS' : 'OAUTH_AUTH_ERROR',
      message: safeMsg,
      accountsConnected: count,
    });
    return c.html(`<!doctype html>
<html>
  <head><title>Cloudflare OAuth</title></head>
  <body style="font-family: system-ui, sans-serif; padding: 32px; background: #0f172a; color: #f8fafc;">
    <h2 style="margin-top:0">${success ? 'Cloudflare Connected' : 'Authorization Failed'}</h2>
    <p>${safeMsg}</p>
    <script>
      if (window.opener) {
        window.opener.postMessage(${payload}, window.location.origin);
        setTimeout(() => window.close(), 700);
      }
    </script>
  </body>
</html>`);
  };

  if (errorParam) {
    return renderPopupResult(false, errorDesc || errorParam);
  }

  if (!code || !state) {
    return renderPopupResult(false, 'Missing OAuth code or state parameter.');
  }

  const stateHash = sha256Hex(state);
  const oauthState = await c.env.DB.prepare(
    `SELECT * FROM oauth_states WHERE state_hash = ?`
  )
    .bind(stateHash)
    .first<{
      id: string;
      organization_id: string;
      user_id: string;
      code_verifier_encrypted: string;
      code_verifier_iv: string;
      redirect_uri: string;
      scopes: string;
      expires_at: string;
      consumed_at: string | null;
    }>();

  if (!oauthState || oauthState.consumed_at || new Date(oauthState.expires_at).getTime() <= Date.now()) {
    return renderPopupResult(false, 'OAuth state is invalid, expired, or already used.');
  }

  // Mark state consumed immediately to prevent replay
  await c.env.DB.prepare(`UPDATE oauth_states SET consumed_at = ? WHERE id = ?`)
    .bind(new Date().toISOString(), oauthState.id)
    .run();

  const clientId = c.env.CLOUDFLARE_OAUTH_CLIENT_ID || process.env.CLOUDFLARE_OAUTH_CLIENT_ID;
  const clientSecret = c.env.CLOUDFLARE_OAUTH_CLIENT_SECRET || process.env.CLOUDFLARE_OAUTH_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    return renderPopupResult(false, 'OAuth client credentials are missing on the server.');
  }

  const encKey = getEncryptionKey(c.env);
  const codeVerifier = await decryptSecret(
    oauthState.code_verifier_encrypted,
    oauthState.code_verifier_iv,
    encKey
  );

  const cf = new CloudflareApiClient({ fetchFn: c.env.fetchImpl });

  try {
    const tokenRes = await cf.exchangeOAuthCode({
      clientId,
      clientSecret,
      code,
      redirectUri: oauthState.redirect_uri,
      codeVerifier,
    });

    const userInfo = await cf.getOAuthUserInfo(tokenRes.access_token).catch(() => ({} as { email?: string }));
    const { accounts } = await cf.listAccounts(tokenRes.access_token);

    if (accounts.length === 0) {
      return renderPopupResult(
        false,
        'OAuth succeeded, but no Cloudflare accounts were authorized by this grant. Ensure your user granted account access.'
      );
    }

    const keyVersion = c.env.ENCRYPTION_KEY_VERSION || 'v1';
    const encAccess = await encryptSecret(tokenRes.access_token, encKey, keyVersion);
    const encRefresh = tokenRes.refresh_token
      ? await encryptSecret(tokenRes.refresh_token, encKey, keyVersion)
      : null;

    const expiresAt = tokenRes.expires_in
      ? new Date(Date.now() + tokenRes.expires_in * 1000).toISOString()
      : null;

    const now = new Date().toISOString();
    let connectedCount = 0;

    for (const acct of accounts) {
      // Probe workers read access per account (OAuth grant may scope specific accounts)
      let hasWorkersRead = false;
      try {
        await cf.listWorkerScripts(tokenRes.access_token, acct.id);
        hasWorkersRead = true;
      } catch {
        hasWorkersRead = false;
      }

      const status = hasWorkersRead ? 'connected' : 'error';
      const statusMessage = hasWorkersRead
        ? 'Connected via Cloudflare OAuth'
        : 'Account visible in OAuth grant, but Workers Scripts access was not granted for this account.';

      const existing = await c.env.DB.prepare(
        `SELECT id FROM cloudflare_accounts WHERE organization_id = ? AND cf_account_id = ?`
      )
        .bind(oauthState.organization_id, acct.id)
        .first<{ id: string }>();

      const acctId = existing?.id || generateUuid();
      if (existing) {
        await c.env.DB.prepare(
          `UPDATE cloudflare_accounts SET
            account_name = ?,
            cf_account_type = ?,
            auth_type = 'oauth',
            status = ?,
            status_message = ?,
            encrypted_access_token = ?,
            access_token_iv = ?,
            encrypted_refresh_token = ?,
            refresh_token_iv = ?,
            key_version = ?,
            token_expires_at = ?,
            oauth_scopes = ?,
            oauth_subject_email = ?,
            last_verified_at = ?,
            updated_at = ?
          WHERE id = ?`
        )
          .bind(
            acct.name || acct.id,
            acct.type ?? null,
            status,
            statusMessage,
            encAccess.ciphertext,
            encAccess.iv,
            encRefresh?.ciphertext ?? null,
            encRefresh?.iv ?? null,
            keyVersion,
            expiresAt,
            tokenRes.scope || oauthState.scopes,
            userInfo.email ?? null,
            now,
            now,
            acctId
          )
          .run();
      } else {
        await c.env.DB.prepare(
          `INSERT INTO cloudflare_accounts (
            id, organization_id, account_name, cf_account_id, cf_account_type,
            auth_type, status, status_message,
            encrypted_access_token, access_token_iv,
            encrypted_refresh_token, refresh_token_iv,
            key_version, token_expires_at, oauth_scopes, oauth_subject_email,
            permissions_json, last_verified_at, created_by, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, 'oauth', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
          .bind(
            acctId,
            oauthState.organization_id,
            acct.name || acct.id,
            acct.id,
            acct.type ?? null,
            status,
            statusMessage,
            encAccess.ciphertext,
            encAccess.iv,
            encRefresh?.ciphertext ?? null,
            encRefresh?.iv ?? null,
            keyVersion,
            expiresAt,
            tokenRes.scope || oauthState.scopes,
            userInfo.email ?? null,
            JSON.stringify((tokenRes.scope || oauthState.scopes).split(/\s+/)),
            now,
            oauthState.user_id,
            now,
            now
          )
          .run();
      }

      if (hasWorkersRead) {
        connectedCount++;
      }
    }

    await recordAuditLog(c.env, {
      organizationId: oauthState.organization_id,
      actorUserId: oauthState.user_id,
      action: 'account.connect_oauth',
      resourceType: 'cloudflare_account',
      status: 'success',
      details: { accountsCount: accounts.length, connectedCount },
    });

    return renderPopupResult(
      true,
      `Authorized ${connectedCount} of ${accounts.length} Cloudflare account(s). You may close this window.`,
      connectedCount
    );
  } catch (err) {
    const msg = redactSecrets(err instanceof Error ? err.message : 'OAuth exchange failed');
    return renderPopupResult(false, msg);
  }
}

accountRoutes.get('/api/accounts/oauth/callback', handleOAuthCallback);
accountRoutes.get('/api/accounts/oauth/callback/', handleOAuthCallback);

accountRoutes.get('/api/accounts/:id', authMiddleware(), async (c) => {
  const auth = c.get('auth');
  const id = c.req.param('id');
  const row = await c.env.DB.prepare(
    `SELECT * FROM cloudflare_accounts WHERE id = ? AND organization_id = ?`
  )
    .bind(id, auth.organizationId)
    .first<CloudflareAccountRow>();

  if (!row) {
    return c.json({ error: 'Cloudflare account not found' }, 404);
  }
  return c.json({ account: sanitizeAccountForClient(row) });
});

accountRoutes.post('/api/accounts/:id/test', authMiddleware(), requireRole('developer'), async (c) => {
  const auth = c.get('auth');
  const id = c.req.param('id');
  const row = await c.env.DB.prepare(
    `SELECT * FROM cloudflare_accounts WHERE id = ? AND organization_id = ?`
  )
    .bind(id, auth.organizationId)
    .first<CloudflareAccountRow>();

  if (!row) {
    return c.json({ error: 'Cloudflare account not found' }, 404);
  }

  const cf = new CloudflareApiClient({ fetchFn: c.env.fetchImpl });
  const now = new Date().toISOString();

  try {
    const token = await resolveAccountToken(c.env, row);
    const verification = await cf.verifyTokenAndAccount(token, row.cf_account_id);
    await c.env.DB.prepare(
      `UPDATE cloudflare_accounts SET
        status = 'connected',
        status_message = 'Connection verified',
        permissions_json = ?,
        last_verified_at = ?,
        updated_at = ?
      WHERE id = ?`
    )
      .bind(JSON.stringify(verification.permissions), now, now, row.id)
      .run();

    const updated = await c.env.DB.prepare(`SELECT * FROM cloudflare_accounts WHERE id = ?`)
      .bind(row.id)
      .first<CloudflareAccountRow>();

    return c.json({
      success: true,
      permissions: verification.permissions,
      account: updated ? sanitizeAccountForClient(updated) : null,
    });
  } catch (err) {
    const msg = redactSecrets(err instanceof Error ? err.message : 'Verification failed');
    await c.env.DB.prepare(
      `UPDATE cloudflare_accounts SET status = 'error', status_message = ?, updated_at = ? WHERE id = ?`
    )
      .bind(msg, now, row.id)
      .run();

    return c.json({ success: false, error: msg }, 400);
  }
});

accountRoutes.post('/api/accounts/:id/sync', authMiddleware(), requireRole('developer'), async (c) => {
  const auth = c.get('auth');
  const id = c.req.param('id');
  const row = await c.env.DB.prepare(
    `SELECT * FROM cloudflare_accounts WHERE id = ? AND organization_id = ?`
  )
    .bind(id, auth.organizationId)
    .first<CloudflareAccountRow>();

  if (!row) {
    return c.json({ error: 'Cloudflare account not found' }, 404);
  }

  const result = await syncAccountInventory(c.env, row);
  await recordAuditLog(c.env, {
    organizationId: auth.organizationId,
    actorUserId: auth.userId,
    action: 'account.sync',
    resourceType: 'cloudflare_account',
    resourceId: row.id,
    status: result.success ? 'success' : 'failure',
    ipAddress: getClientIp(c),
    details: { scriptsCount: result.scriptsCount, error: result.error },
  });

  return c.json({ result }, result.success ? 200 : 502);
});

accountRoutes.patch('/api/accounts/:id', authMiddleware(), requireRole('developer'), async (c) => {
  const auth = c.get('auth');
  const id = c.req.param('id');
  const row = await c.env.DB.prepare(
    `SELECT * FROM cloudflare_accounts WHERE id = ? AND organization_id = ?`
  )
    .bind(id, auth.organizationId)
    .first<CloudflareAccountRow>();

  if (!row) {
    return c.json({ error: 'Cloudflare account not found' }, 404);
  }

  const body = await c.req.json().catch(() => null);
  const parsed = patchAccountSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Invalid update payload', issues: parsed.error.flatten() }, 400);
  }

  const now = new Date().toISOString();

  if (parsed.data.apiToken) {
    const cf = new CloudflareApiClient({ fetchFn: c.env.fetchImpl });
    const verification = await cf.verifyTokenAndAccount(parsed.data.apiToken, row.cf_account_id);
    const enc = await encryptSecret(
      parsed.data.apiToken,
      getEncryptionKey(c.env),
      c.env.ENCRYPTION_KEY_VERSION || 'v1'
    );

    await c.env.DB.prepare(
      `UPDATE cloudflare_accounts SET
        account_name = COALESCE(?, account_name),
        auth_type = 'api_token',
        status = 'connected',
        status_message = 'API token rotated and verified',
        encrypted_api_token = ?,
        api_token_iv = ?,
        key_version = ?,
        permissions_json = ?,
        last_verified_at = ?,
        updated_at = ?
      WHERE id = ?`
    )
      .bind(
        parsed.data.accountName?.trim() ?? null,
        enc.ciphertext,
        enc.iv,
        enc.keyVersion,
        JSON.stringify(verification.permissions),
        now,
        now,
        row.id
      )
      .run();
  } else if (parsed.data.accountName) {
    await c.env.DB.prepare(
      `UPDATE cloudflare_accounts SET account_name = ?, updated_at = ? WHERE id = ?`
    )
      .bind(parsed.data.accountName.trim(), now, row.id)
      .run();
  }

  const updated = await c.env.DB.prepare(`SELECT * FROM cloudflare_accounts WHERE id = ?`)
    .bind(row.id)
    .first<CloudflareAccountRow>();

  return c.json({ account: updated ? sanitizeAccountForClient(updated) : null });
});

accountRoutes.delete('/api/accounts/:id', authMiddleware(), requireRole('org_admin'), async (c) => {
  const auth = c.get('auth');
  const id = c.req.param('id');
  const row = await c.env.DB.prepare(
    `SELECT * FROM cloudflare_accounts WHERE id = ? AND organization_id = ?`
  )
    .bind(id, auth.organizationId)
    .first<CloudflareAccountRow>();

  if (!row) {
    return c.json({ error: 'Cloudflare account not found' }, 404);
  }

  // Attempt OAuth token revocation if OAuth-connected and client credentials exist
  if (row.auth_type === 'oauth' && row.encrypted_access_token && row.access_token_iv) {
    const clientId = c.env.CLOUDFLARE_OAUTH_CLIENT_ID || process.env.CLOUDFLARE_OAUTH_CLIENT_ID;
    const clientSecret = c.env.CLOUDFLARE_OAUTH_CLIENT_SECRET || process.env.CLOUDFLARE_OAUTH_CLIENT_SECRET;
    if (clientId && clientSecret) {
      try {
        const token = await decryptSecret(row.encrypted_access_token, row.access_token_iv, getEncryptionKey(c.env));
        const cf = new CloudflareApiClient({ fetchFn: c.env.fetchImpl });
        await cf.revokeOAuthToken({ clientId, clientSecret, token });
      } catch {
        // Non-fatal if remote token already expired
      }
    }
  }

  await c.env.DB.prepare(`DELETE FROM cloudflare_accounts WHERE id = ? AND organization_id = ?`)
    .bind(id, auth.organizationId)
    .run();

  await recordAuditLog(c.env, {
    organizationId: auth.organizationId,
    actorUserId: auth.userId,
    action: 'account.disconnected',
    resourceType: 'cloudflare_account',
    resourceId: id,
    status: 'success',
    ipAddress: getClientIp(c),
    details: { cfAccountId: row.cf_account_id, authType: row.auth_type },
  });

  return c.json({ success: true });
});

export { accountRoutes };
