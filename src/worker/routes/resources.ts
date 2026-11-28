import { Hono } from 'hono';
import { z } from 'zod';
import { CloudflareApiClient } from '../cloudflare-api';
import { redactSecrets } from '../crypto';
import { authMiddleware, getClientIp, recordAuditLog, requireRole } from '../security';
import { resolveAccountToken, type CloudflareAccountRow } from '../services/credentials';
import { saveProjectBinding } from '../services/projects';
import type { AppVariables, WorkerEnv } from '../types';

const resourceRoutes = new Hono<{ Bindings: WorkerEnv; Variables: AppVariables }>();

const createD1Schema = z.object({
  name: z.string().min(2).max(64).regex(/^[a-zA-Z0-9_-]+$/),
  primaryLocationHint: z.string().max(16).optional(),
});

const createR2Schema = z.object({
  name: z.string().min(3).max(63).regex(/^[a-z0-9-]+$/),
  locationHint: z.string().max(16).optional(),
});

const createKvSchema = z.object({
  title: z.string().min(2).max(64),
});

const createQueueSchema = z.object({
  queueName: z.string().min(2).max(63).regex(/^[a-z0-9-]+$/),
});

const bindResourceSchema = z.object({
  projectId: z.string().uuid(),
  environmentName: z.string().min(1).max(60).default('production'),
  bindingType: z.enum(['d1', 'r2_bucket', 'kv_namespace', 'queue']),
  bindingName: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'Binding name must be a valid JS identifier'),
  resourceId: z.string().min(1).max(200),
  resourceName: z.string().max(200).optional(),
});

async function loadAccountAndClient(env: WorkerEnv, organizationId: string, accountId: string) {
  const account = await env.DB.prepare(
    `SELECT * FROM cloudflare_accounts WHERE id = ? AND organization_id = ?`
  )
    .bind(accountId, organizationId)
    .first<CloudflareAccountRow>();

  if (!account) {
    throw new Error('Cloudflare account not found');
  }
  if (account.status !== 'connected') {
    throw new Error(`Cloudflare account "${account.account_name}" is ${account.status}. Reconnect it first.`);
  }
  const token = await resolveAccountToken(env, account);
  const cf = new CloudflareApiClient({ fetchFn: env.fetchImpl });
  return { account, token, cf };
}

resourceRoutes.get('/api/resources', authMiddleware(), async (c) => {
  const auth = c.get('auth');
  let accountId = (c.req.query('accountId') || '').trim();

  if (!accountId) {
    const first = await c.env.DB.prepare(
      `SELECT id FROM cloudflare_accounts WHERE organization_id = ? AND status = 'connected' ORDER BY account_name ASC LIMIT 1`
    )
      .bind(auth.organizationId)
      .first<{ id: string }>();
    if (!first) {
      return c.json({
        account: null,
        d1: [],
        r2: [],
        kv: [],
        queues: [],
        errors: {},
      });
    }
    accountId = first.id;
  }

  try {
    const { account, token, cf } = await loadAccountAndClient(c.env, auth.organizationId, accountId);
    const errors: Record<string, string> = {};

    const [d1, r2, kv, queues] = await Promise.all([
      cf.listD1Databases(token, account.cf_account_id).catch((err) => {
        errors.d1 = redactSecrets(err instanceof Error ? err.message : 'Unable to list D1 databases');
        return [];
      }),
      cf.listR2Buckets(token, account.cf_account_id).catch((err) => {
        errors.r2 = redactSecrets(err instanceof Error ? err.message : 'Unable to list R2 buckets');
        return [];
      }),
      cf.listKvNamespaces(token, account.cf_account_id).catch((err) => {
        errors.kv = redactSecrets(err instanceof Error ? err.message : 'Unable to list KV namespaces');
        return [];
      }),
      cf.listQueues(token, account.cf_account_id).catch((err) => {
        errors.queues = redactSecrets(err instanceof Error ? err.message : 'Unable to list Queues');
        return [];
      }),
    ]);

    return c.json({
      account: {
        id: account.id,
        accountName: account.account_name,
        cfAccountId: account.cf_account_id,
      },
      d1,
      r2,
      kv,
      queues,
      errors,
    });
  } catch (err) {
    return c.json({ error: redactSecrets(err instanceof Error ? err.message : 'Failed to load account resources') }, 400);
  }
});

resourceRoutes.post('/api/resources/:accountId/d1', authMiddleware(), requireRole('developer'), async (c) => {
  const auth = c.get('auth');
  const accountId = c.req.param('accountId') || '';
  const body = await c.req.json().catch(() => null);
  const parsed = createD1Schema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Invalid D1 database name', issues: parsed.error.flatten() }, 400);
  }

  try {
    const { account, token, cf } = await loadAccountAndClient(c.env, auth.organizationId, accountId);
    const created = await cf.createD1Database(token, account.cf_account_id, parsed.data.name, parsed.data.primaryLocationHint);

    await recordAuditLog(c.env, {
      organizationId: auth.organizationId,
      actorUserId: auth.userId,
      action: 'resource.d1.created',
      resourceType: 'd1_database',
      resourceId: created.uuid,
      status: 'success',
      ipAddress: getClientIp(c),
      details: { accountId, name: created.name },
    });

    return c.json({ database: created }, 201);
  } catch (err) {
    return c.json({ error: redactSecrets(err instanceof Error ? err.message : 'Failed to create D1 database') }, 400);
  }
});

resourceRoutes.delete('/api/resources/:accountId/d1/:databaseId', authMiddleware(), requireRole('org_admin'), async (c) => {
  const auth = c.get('auth');
  const { accountId, databaseId } = c.req.param();
  try {
    const { account, token, cf } = await loadAccountAndClient(c.env, auth.organizationId, accountId);
    await cf.deleteD1Database(token, account.cf_account_id, databaseId);
    await recordAuditLog(c.env, {
      organizationId: auth.organizationId,
      actorUserId: auth.userId,
      action: 'resource.d1.deleted',
      resourceType: 'd1_database',
      resourceId: databaseId,
      status: 'success',
      ipAddress: getClientIp(c),
    });
    return c.json({ success: true });
  } catch (err) {
    return c.json({ error: redactSecrets(err instanceof Error ? err.message : 'Failed to delete D1 database') }, 400);
  }
});

resourceRoutes.post('/api/resources/:accountId/r2', authMiddleware(), requireRole('developer'), async (c) => {
  const auth = c.get('auth');
  const accountId = c.req.param('accountId') || '';
  const body = await c.req.json().catch(() => null);
  const parsed = createR2Schema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Invalid R2 bucket name (lowercase letters, digits, hyphens)', issues: parsed.error.flatten() }, 400);
  }

  try {
    const { account, token, cf } = await loadAccountAndClient(c.env, auth.organizationId, accountId);
    const created = await cf.createR2Bucket(token, account.cf_account_id, parsed.data.name, parsed.data.locationHint);
    await recordAuditLog(c.env, {
      organizationId: auth.organizationId,
      actorUserId: auth.userId,
      action: 'resource.r2.created',
      resourceType: 'r2_bucket',
      resourceId: created.name,
      status: 'success',
      ipAddress: getClientIp(c),
      details: { accountId, name: created.name },
    });
    return c.json({ bucket: created }, 201);
  } catch (err) {
    return c.json({ error: redactSecrets(err instanceof Error ? err.message : 'Failed to create R2 bucket') }, 400);
  }
});

resourceRoutes.delete('/api/resources/:accountId/r2/:bucketName', authMiddleware(), requireRole('org_admin'), async (c) => {
  const auth = c.get('auth');
  const { accountId, bucketName } = c.req.param();
  try {
    const { account, token, cf } = await loadAccountAndClient(c.env, auth.organizationId, accountId);
    await cf.deleteR2Bucket(token, account.cf_account_id, bucketName);
    await recordAuditLog(c.env, {
      organizationId: auth.organizationId,
      actorUserId: auth.userId,
      action: 'resource.r2.deleted',
      resourceType: 'r2_bucket',
      resourceId: bucketName,
      status: 'success',
      ipAddress: getClientIp(c),
    });
    return c.json({ success: true });
  } catch (err) {
    return c.json({ error: redactSecrets(err instanceof Error ? err.message : 'Failed to delete R2 bucket') }, 400);
  }
});

resourceRoutes.post('/api/resources/:accountId/kv', authMiddleware(), requireRole('developer'), async (c) => {
  const auth = c.get('auth');
  const accountId = c.req.param('accountId') || '';
  const body = await c.req.json().catch(() => null);
  const parsed = createKvSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Invalid KV namespace title', issues: parsed.error.flatten() }, 400);
  }

  try {
    const { account, token, cf } = await loadAccountAndClient(c.env, auth.organizationId, accountId);
    const created = await cf.createKvNamespace(token, account.cf_account_id, parsed.data.title);
    await recordAuditLog(c.env, {
      organizationId: auth.organizationId,
      actorUserId: auth.userId,
      action: 'resource.kv.created',
      resourceType: 'kv_namespace',
      resourceId: created.id,
      status: 'success',
      ipAddress: getClientIp(c),
      details: { accountId, title: created.title },
    });
    return c.json({ namespace: created }, 201);
  } catch (err) {
    return c.json({ error: redactSecrets(err instanceof Error ? err.message : 'Failed to create KV namespace') }, 400);
  }
});

resourceRoutes.delete('/api/resources/:accountId/kv/:namespaceId', authMiddleware(), requireRole('org_admin'), async (c) => {
  const auth = c.get('auth');
  const { accountId, namespaceId } = c.req.param();
  try {
    const { account, token, cf } = await loadAccountAndClient(c.env, auth.organizationId, accountId);
    await cf.deleteKvNamespace(token, account.cf_account_id, namespaceId);
    await recordAuditLog(c.env, {
      organizationId: auth.organizationId,
      actorUserId: auth.userId,
      action: 'resource.kv.deleted',
      resourceType: 'kv_namespace',
      resourceId: namespaceId,
      status: 'success',
      ipAddress: getClientIp(c),
    });
    return c.json({ success: true });
  } catch (err) {
    return c.json({ error: redactSecrets(err instanceof Error ? err.message : 'Failed to delete KV namespace') }, 400);
  }
});

resourceRoutes.post('/api/resources/:accountId/queues', authMiddleware(), requireRole('developer'), async (c) => {
  const auth = c.get('auth');
  const accountId = c.req.param('accountId') || '';
  const body = await c.req.json().catch(() => null);
  const parsed = createQueueSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Invalid queue name', issues: parsed.error.flatten() }, 400);
  }

  try {
    const { account, token, cf } = await loadAccountAndClient(c.env, auth.organizationId, accountId);
    const created = await cf.createQueue(token, account.cf_account_id, parsed.data.queueName);
    await recordAuditLog(c.env, {
      organizationId: auth.organizationId,
      actorUserId: auth.userId,
      action: 'resource.queue.created',
      resourceType: 'queue',
      resourceId: created.queue_id,
      status: 'success',
      ipAddress: getClientIp(c),
      details: { accountId, queueName: created.queue_name },
    });
    return c.json({ queue: created }, 201);
  } catch (err) {
    return c.json({ error: redactSecrets(err instanceof Error ? err.message : 'Failed to create queue') }, 400);
  }
});

resourceRoutes.delete('/api/resources/:accountId/queues/:queueId', authMiddleware(), requireRole('org_admin'), async (c) => {
  const auth = c.get('auth');
  const { accountId, queueId } = c.req.param();
  try {
    const { account, token, cf } = await loadAccountAndClient(c.env, auth.organizationId, accountId);
    await cf.deleteQueue(token, account.cf_account_id, queueId);
    await recordAuditLog(c.env, {
      organizationId: auth.organizationId,
      actorUserId: auth.userId,
      action: 'resource.queue.deleted',
      resourceType: 'queue',
      resourceId: queueId,
      status: 'success',
      ipAddress: getClientIp(c),
    });
    return c.json({ success: true });
  } catch (err) {
    return c.json({ error: redactSecrets(err instanceof Error ? err.message : 'Failed to delete queue') }, 400);
  }
});

resourceRoutes.post('/api/resources/:accountId/bind', authMiddleware(), requireRole('developer'), async (c) => {
  const auth = c.get('auth');
  const accountId = c.req.param('accountId');
  const body = await c.req.json().catch(() => null);
  const parsed = bindResourceSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Invalid binding payload', issues: parsed.error.flatten() }, 400);
  }

  const project = await c.env.DB.prepare(
    `SELECT id, name FROM worker_projects WHERE id = ? AND organization_id = ?`
  )
    .bind(parsed.data.projectId, auth.organizationId)
    .first<{ id: string; name: string }>();

  if (!project) {
    return c.json({ error: 'Worker project not found' }, 404);
  }

  const account = await c.env.DB.prepare(
    `SELECT id, account_name FROM cloudflare_accounts WHERE id = ? AND organization_id = ?`
  )
    .bind(accountId, auth.organizationId)
    .first<{ id: string; account_name: string }>();

  if (!account) {
    return c.json({ error: 'Cloudflare account not found' }, 404);
  }

  const saved = await saveProjectBinding(c.env, {
    organizationId: auth.organizationId,
    projectId: parsed.data.projectId,
    environmentName: parsed.data.environmentName,
    cloudflareAccountId: accountId,
    bindingType: parsed.data.bindingType,
    bindingName: parsed.data.bindingName,
    resourceId: parsed.data.resourceId,
    value: parsed.data.resourceName || parsed.data.resourceId,
    metadata: {
      resourceName: parsed.data.resourceName || parsed.data.resourceId,
      boundFromExplorer: true,
    },
    approved: true,
  });

  await recordAuditLog(c.env, {
    organizationId: auth.organizationId,
    actorUserId: auth.userId,
    action: 'resource.bound_to_project',
    resourceType: 'worker_binding',
    resourceId: saved.id,
    status: 'success',
    ipAddress: getClientIp(c),
    details: {
      projectId: project.id,
      bindingType: parsed.data.bindingType,
      bindingName: parsed.data.bindingName,
      resourceId: parsed.data.resourceId,
    },
  });

  return c.json({ id: saved.id, projectName: project.name, accountName: account.account_name }, 201);
});

export { resourceRoutes };
