import { Hono } from 'hono';
import { z } from 'zod';
import { CloudflareApiClient } from '../cloudflare-api';
import { generateUuid, redactSecrets } from '../crypto';
import { authMiddleware, getClientIp, recordAuditLog, requireRole } from '../security';
import {
  ALL_ALERT_EVENTS,
  createAlertWebhook,
  testAlertWebhook,
  type AlertEventType,
} from '../services/alerts';
import { resolveAccountToken, type CloudflareAccountRow } from '../services/credentials';
import type { AppVariables, WorkerEnv } from '../types';

const observabilityRoutes = new Hono<{ Bindings: WorkerEnv; Variables: AppVariables }>();

const createTailSchema = z.object({
  cloudflareAccountId: z.string().uuid(),
  scriptName: z.string().min(1).max(63).regex(/^[a-z0-9-]+$/),
});

const createAlertSchema = z.object({
  name: z.string().min(2).max(100),
  provider: z.enum(['slack', 'discord', 'webhook']),
  targetUrl: z.string().url().max(500),
  signingSecret: z.string().min(8).max(256).optional(),
  events: z
    .array(
      z.enum([
        'deployment.failed',
        'worker.drift_detected',
        'proxy.unhealthy',
        'canary.auto_rollback',
        'git.deploy_triggered',
        'account.token_expiring',
      ])
    )
    .default([]),
});

const patchAlertSchema = z.object({
  enabled: z.boolean().optional(),
  name: z.string().min(2).max(100).optional(),
  events: z
    .array(
      z.enum([
        'deployment.failed',
        'worker.drift_detected',
        'proxy.unhealthy',
        'canary.auto_rollback',
        'git.deploy_triggered',
        'account.token_expiring',
      ])
    )
    .optional(),
});

// --- Edge Analytics (Cloudflare GraphQL + FlareOS proxy & deployment telemetry) ---

observabilityRoutes.get('/api/observability/analytics', authMiddleware(), async (c) => {
  const auth = c.get('auth');
  let accountId = (c.req.query('accountId') || '').trim();
  const scriptName = (c.req.query('scriptName') || '').trim() || undefined;
  const hours = Math.min(168, Math.max(1, Number(c.req.query('hours') || 24)));

  if (!accountId) {
    const first = await c.env.DB.prepare(
      `SELECT id FROM cloudflare_accounts WHERE organization_id = ? AND status = 'connected' ORDER BY account_name ASC LIMIT 1`
    )
      .bind(auth.organizationId)
      .first<{ id: string }>();
    accountId = first?.id || '';
  }

  const until = new Date();
  const since = new Date(until.getTime() - hours * 60 * 60 * 1000);
  let buckets: Array<{
    datetimeHour: string;
    scriptName: string;
    status: string;
    requests: number;
    errors: number;
    subrequests: number;
    cpuTimeP50Us: number;
    cpuTimeP99Us: number;
    durationP50Us: number;
    durationP99Us: number;
  }> = [];
  let graphqlError: string | null = null;
  let accountInfo: { id: string; accountName: string; cfAccountId: string } | null = null;

  if (accountId) {
    const account = await c.env.DB.prepare(
      `SELECT * FROM cloudflare_accounts WHERE id = ? AND organization_id = ?`
    )
      .bind(accountId, auth.organizationId)
      .first<CloudflareAccountRow>();

    if (account) {
      accountInfo = {
        id: account.id,
        accountName: account.account_name,
        cfAccountId: account.cf_account_id,
      };
      try {
        const token = await resolveAccountToken(c.env, account);
        const cf = new CloudflareApiClient({ fetchFn: c.env.fetchImpl });
        const result = await cf.queryWorkerAnalytics(token, account.cf_account_id, {
          scriptName,
          sinceIso: since.toISOString(),
          untilIso: until.toISOString(),
        });
        buckets = result.buckets;
      } catch (err) {
        graphqlError = redactSecrets(err instanceof Error ? err.message : 'GraphQL analytics query failed');
      }
    }
  }

  const totalRequests = buckets.reduce((acc, b) => acc + b.requests, 0);
  const totalErrors = buckets.reduce((acc, b) => acc + b.errors, 0);
  const totalSubrequests = buckets.reduce((acc, b) => acc + b.subrequests, 0);
  const maxCpuP99Us = buckets.reduce((acc, b) => Math.max(acc, b.cpuTimeP99Us), 0);
  const maxDurationP99Us = buckets.reduce((acc, b) => Math.max(acc, b.durationP99Us), 0);

  const proxySummary = await c.env.DB.prepare(
    `SELECT
      COUNT(*) AS total_requests,
      SUM(CASE WHEN response_status < 500 THEN 1 ELSE 0 END) AS ok_requests,
      SUM(CASE WHEN response_status >= 500 THEN 1 ELSE 0 END) AS error_requests,
      AVG(latency_ms) AS avg_latency_ms
     FROM worker_proxy_logs
     WHERE organization_id = ? AND created_at >= ?`
  )
    .bind(auth.organizationId, since.toISOString())
    .first<Record<string, number>>();

  return c.json({
    account: accountInfo,
    scriptName: scriptName || null,
    hours,
    sinceIso: since.toISOString(),
    untilIso: until.toISOString(),
    summary: {
      requests: totalRequests,
      errors: totalErrors,
      errorRatePercent: totalRequests > 0 ? Number(((totalErrors / totalRequests) * 100).toFixed(2)) : 0,
      subrequests: totalSubrequests,
      cpuTimeP99Us: maxCpuP99Us,
      durationP99Us: maxDurationP99Us,
    },
    proxyTelemetry: {
      totalRequests: proxySummary?.total_requests ?? 0,
      okRequests: proxySummary?.ok_requests ?? 0,
      errorRequests: proxySummary?.error_requests ?? 0,
      avgLatencyMs: Math.round(proxySummary?.avg_latency_ms ?? 0),
    },
    buckets,
    graphqlError,
  });
});

// --- Cloudflare Workers Live Tail Sessions ---

observabilityRoutes.get('/api/observability/tails', authMiddleware(), async (c) => {
  const auth = c.get('auth');
  const nowIso = new Date().toISOString();

  await c.env.DB.prepare(
    `UPDATE worker_tail_sessions SET status = 'expired'
     WHERE organization_id = ? AND status = 'active' AND expires_at <= ?`
  )
    .bind(auth.organizationId, nowIso)
    .run();

  const rows = await c.env.DB.prepare(
    `SELECT ts.*, a.account_name, a.cf_account_id
     FROM worker_tail_sessions ts
     JOIN cloudflare_accounts a ON a.id = ts.cloudflare_account_id
     WHERE ts.organization_id = ?
     ORDER BY ts.created_at DESC
     LIMIT 30`
  )
    .bind(auth.organizationId)
    .all<Record<string, unknown>>();

  return c.json({ sessions: rows.results });
});

observabilityRoutes.post('/api/observability/tails', authMiddleware(), requireRole('developer'), async (c) => {
  const auth = c.get('auth');
  const body = await c.req.json().catch(() => null);
  const parsed = createTailSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Invalid tail session request', issues: parsed.error.flatten() }, 400);
  }

  const account = await c.env.DB.prepare(
    `SELECT * FROM cloudflare_accounts WHERE id = ? AND organization_id = ?`
  )
    .bind(parsed.data.cloudflareAccountId, auth.organizationId)
    .first<CloudflareAccountRow>();

  if (!account) {
    return c.json({ error: 'Cloudflare account not found' }, 404);
  }

  try {
    const token = await resolveAccountToken(c.env, account);
    const cf = new CloudflareApiClient({ fetchFn: c.env.fetchImpl });
    const tail = await cf.createWorkerTail(token, account.cf_account_id, parsed.data.scriptName);

    const id = generateUuid();
    const now = new Date().toISOString();
    await c.env.DB.prepare(
      `INSERT INTO worker_tail_sessions (
        id, organization_id, cloudflare_account_id, script_name,
        cf_tail_id, tail_url, expires_at, status, created_by, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`
    )
      .bind(
        id,
        auth.organizationId,
        account.id,
        parsed.data.scriptName,
        tail.id,
        tail.url,
        tail.expires_at,
        auth.userId,
        now
      )
      .run();

    await recordAuditLog(c.env, {
      organizationId: auth.organizationId,
      actorUserId: auth.userId,
      action: 'tail.session_created',
      resourceType: 'worker_tail_session',
      resourceId: id,
      status: 'success',
      ipAddress: getClientIp(c),
      details: { scriptName: parsed.data.scriptName, cfTailId: tail.id },
    });

    return c.json(
      {
        session: {
          id,
          cloudflare_account_id: account.id,
          account_name: account.account_name,
          script_name: parsed.data.scriptName,
          cf_tail_id: tail.id,
          tail_url: tail.url,
          expires_at: tail.expires_at,
          status: 'active',
          created_at: now,
        },
      },
      201
    );
  } catch (err) {
    return c.json({ error: redactSecrets(err instanceof Error ? err.message : 'Failed to start live tail session') }, 400);
  }
});

observabilityRoutes.delete('/api/observability/tails/:id', authMiddleware(), requireRole('developer'), async (c) => {
  const auth = c.get('auth');
  const id = c.req.param('id');

  const session = await c.env.DB.prepare(
    `SELECT ts.*, a.cf_account_id
     FROM worker_tail_sessions ts
     JOIN cloudflare_accounts a ON a.id = ts.cloudflare_account_id
     WHERE ts.id = ? AND ts.organization_id = ?`
  )
    .bind(id, auth.organizationId)
    .first<{
      id: string;
      cloudflare_account_id: string;
      script_name: string;
      cf_tail_id: string;
      cf_account_id: string;
    }>();

  if (!session) {
    return c.json({ error: 'Tail session not found' }, 404);
  }

  const account = await c.env.DB.prepare(`SELECT * FROM cloudflare_accounts WHERE id = ?`)
    .bind(session.cloudflare_account_id)
    .first<CloudflareAccountRow>();

  if (account) {
    try {
      const token = await resolveAccountToken(c.env, account);
      const cf = new CloudflareApiClient({ fetchFn: c.env.fetchImpl });
      await cf.deleteWorkerTail(token, account.cf_account_id, session.script_name, session.cf_tail_id);
    } catch {
      // Ignore if tail already expired on Cloudflare
    }
  }

  await c.env.DB.prepare(`UPDATE worker_tail_sessions SET status = 'closed' WHERE id = ?`)
    .bind(id)
    .run();

  return c.json({ success: true });
});

// --- Alert Webhooks & Delivery Logs ---

observabilityRoutes.get('/api/observability/alerts', authMiddleware(), async (c) => {
  const auth = c.get('auth');
  const [hooks, deliveries] = await Promise.all([
    c.env.DB.prepare(
      `SELECT id, organization_id, name, provider, target_url,
              CASE WHEN encrypted_signing_secret IS NOT NULL THEN 1 ELSE 0 END AS signing_secret_configured,
              events_json, enabled, last_triggered_at, last_status_code, last_error, created_at, updated_at
       FROM alert_webhooks
       WHERE organization_id = ?
       ORDER BY created_at DESC`
    )
      .bind(auth.organizationId)
      .all<Record<string, unknown>>(),
    c.env.DB.prepare(
      `SELECT d.*, w.name AS webhook_name, w.provider
       FROM alert_deliveries d
       JOIN alert_webhooks w ON w.id = d.webhook_id
       WHERE d.organization_id = ?
       ORDER BY d.created_at DESC
       LIMIT 40`
    )
      .bind(auth.organizationId)
      .all<Record<string, unknown>>(),
  ]);

  return c.json({
    availableEvents: ALL_ALERT_EVENTS,
    webhooks: hooks.results.map((h) => ({
      ...h,
      enabled: h.enabled === 1,
      signingSecretConfigured: h.signing_secret_configured === 1,
      events: JSON.parse(String(h.events_json || '[]')),
    })),
    deliveries: deliveries.results,
  });
});

observabilityRoutes.post('/api/observability/alerts', authMiddleware(), requireRole('org_admin'), async (c) => {
  const auth = c.get('auth');
  const body = await c.req.json().catch(() => null);
  const parsed = createAlertSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Invalid alert webhook payload', issues: parsed.error.flatten() }, 400);
  }

  try {
    const created = await createAlertWebhook(c.env, {
      organizationId: auth.organizationId,
      userId: auth.userId,
      name: parsed.data.name,
      provider: parsed.data.provider,
      targetUrl: parsed.data.targetUrl,
      signingSecret: parsed.data.signingSecret,
      events: parsed.data.events as AlertEventType[],
    });

    await recordAuditLog(c.env, {
      organizationId: auth.organizationId,
      actorUserId: auth.userId,
      action: 'alert_webhook.created',
      resourceType: 'alert_webhook',
      resourceId: created.id,
      status: 'success',
      ipAddress: getClientIp(c),
      details: { name: parsed.data.name, provider: parsed.data.provider },
    });

    return c.json(created, 201);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : 'Failed to create alert webhook' }, 400);
  }
});

observabilityRoutes.patch('/api/observability/alerts/:id', authMiddleware(), requireRole('org_admin'), async (c) => {
  const auth = c.get('auth');
  const id = c.req.param('id') || '';
  const body = await c.req.json().catch(() => null);
  const parsed = patchAlertSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Invalid alert webhook update' }, 400);
  }

  const res = await c.env.DB.prepare(
    `UPDATE alert_webhooks SET
      enabled = COALESCE(?, enabled),
      name = COALESCE(?, name),
      events_json = COALESCE(?, events_json),
      updated_at = ?
     WHERE id = ? AND organization_id = ?`
  )
    .bind(
      parsed.data.enabled === undefined ? null : parsed.data.enabled ? 1 : 0,
      parsed.data.name?.trim() ?? null,
      parsed.data.events ? JSON.stringify(parsed.data.events) : null,
      new Date().toISOString(),
      id,
      auth.organizationId
    )
    .run();

  if (!res.meta?.changes) {
    return c.json({ error: 'Alert webhook not found' }, 404);
  }
  return c.json({ success: true });
});

observabilityRoutes.post('/api/observability/alerts/:id/test', authMiddleware(), requireRole('org_admin'), async (c) => {
  const auth = c.get('auth');
  const id = c.req.param('id') || '';
  try {
    const result = await testAlertWebhook(c.env, auth.organizationId, id);
    return c.json(result);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : 'Failed to test alert webhook' }, 404);
  }
});

observabilityRoutes.delete('/api/observability/alerts/:id', authMiddleware(), requireRole('org_admin'), async (c) => {
  const auth = c.get('auth');
  const id = c.req.param('id') || '';
  const res = await c.env.DB.prepare(
    `DELETE FROM alert_webhooks WHERE id = ? AND organization_id = ?`
  )
    .bind(id, auth.organizationId)
    .run();

  if (!res.meta?.changes) {
    return c.json({ error: 'Alert webhook not found' }, 404);
  }
  return c.json({ success: true });
});

export { observabilityRoutes };
