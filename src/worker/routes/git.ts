import { Hono } from 'hono';
import { z } from 'zod';
import { authMiddleware, getClientIp, recordAuditLog, requireRole } from '../security';
import {
  createGitTrigger,
  executeGitTriggerDeployment,
  listGitDeliveries,
  listGitTriggers,
  processGithubWebhook,
  updateGitTrigger,
  type GitTriggerRow,
} from '../services/git-deploy';
import type { AppVariables, WorkerEnv } from '../types';

const gitRoutes = new Hono<{ Bindings: WorkerEnv; Variables: AppVariables }>();

const createTriggerSchema = z.object({
  projectId: z.string().uuid(),
  repoFullName: z
    .string()
    .min(3)
    .max(200)
    .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, 'Repository must be in owner/repo format'),
  branchPattern: z.string().min(1).max(160).default('main'),
  environmentName: z.string().min(1).max(60).default('production'),
  deployMode: z.enum(['create-new', 'update-existing']).default('update-existing'),
  targetAccountIds: z.array(z.string().uuid()).min(1).max(200),
  scriptNameOverride: z
    .string()
    .max(63)
    .regex(/^[a-z0-9-]+$/)
    .nullable()
    .optional(),
  webhookSecret: z.string().min(8).max(256).optional(),
});

const patchTriggerSchema = z.object({
  enabled: z.boolean().optional(),
  branchPattern: z.string().min(1).max(160).optional(),
  environmentName: z.string().min(1).max(60).optional(),
  deployMode: z.enum(['create-new', 'update-existing']).optional(),
  targetAccountIds: z.array(z.string().uuid()).min(1).max(200).optional(),
  scriptNameOverride: z
    .string()
    .max(63)
    .regex(/^[a-z0-9-]+$/)
    .nullable()
    .optional(),
  rotateSecret: z.boolean().optional(),
});

// Public GitHub Webhook Receiver (authenticated via webhook_token + HMAC-SHA256 X-Hub-Signature-256)
gitRoutes.post('/api/webhooks/git/:token', async (c) => {
  const webhookToken = c.req.param('token');
  const rawBody = await c.req.text();
  const signatureHeader = c.req.header('X-Hub-Signature-256') || c.req.header('x-hub-signature-256');
  const eventType = c.req.header('X-GitHub-Event') || c.req.header('x-github-event') || 'push';
  const deliveryId = c.req.header('X-GitHub-Delivery') || c.req.header('x-github-delivery');

  const result = await processGithubWebhook(c.env, {
    webhookToken,
    rawBody,
    signatureHeader,
    eventType,
    deliveryId,
  });

  return c.json(result.body, result.httpStatus as 200 | 202 | 400 | 401 | 404);
});

gitRoutes.get('/api/git/triggers', authMiddleware(), async (c) => {
  const auth = c.get('auth');
  const [triggers, deliveries] = await Promise.all([
    listGitTriggers(c.env, auth.organizationId),
    listGitDeliveries(c.env, auth.organizationId),
  ]);
  return c.json({ triggers, deliveries });
});

gitRoutes.post('/api/git/triggers', authMiddleware(), requireRole('developer'), async (c) => {
  const auth = c.get('auth');
  const body = await c.req.json().catch(() => null);
  const parsed = createTriggerSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Invalid Git trigger configuration', issues: parsed.error.flatten() }, 400);
  }

  try {
    const created = await createGitTrigger(c.env, {
      organizationId: auth.organizationId,
      userId: auth.userId,
      ...parsed.data,
    });

    await recordAuditLog(c.env, {
      organizationId: auth.organizationId,
      actorUserId: auth.userId,
      action: 'git_trigger.created',
      resourceType: 'project_git_trigger',
      resourceId: created.trigger?.id,
      status: 'success',
      ipAddress: getClientIp(c),
      details: { repo: parsed.data.repoFullName, branch: parsed.data.branchPattern },
    });

    return c.json(created, 201);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : 'Failed to create Git trigger' }, 400);
  }
});

gitRoutes.patch('/api/git/triggers/:id', authMiddleware(), requireRole('developer'), async (c) => {
  const auth = c.get('auth');
  const id = c.req.param('id') || '';
  const body = await c.req.json().catch(() => null);
  const parsed = patchTriggerSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Invalid trigger update payload', issues: parsed.error.flatten() }, 400);
  }

  try {
    const updated = await updateGitTrigger(c.env, {
      organizationId: auth.organizationId,
      triggerId: id,
      ...parsed.data,
    });

    await recordAuditLog(c.env, {
      organizationId: auth.organizationId,
      actorUserId: auth.userId,
      action: 'git_trigger.updated',
      resourceType: 'project_git_trigger',
      resourceId: id,
      status: 'success',
      ipAddress: getClientIp(c),
      details: { rotatedSecret: Boolean(parsed.data.rotateSecret), enabled: parsed.data.enabled },
    });

    return c.json(updated);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : 'Failed to update Git trigger' }, 400);
  }
});

gitRoutes.post('/api/git/triggers/:id/test', authMiddleware(), requireRole('developer'), async (c) => {
  const auth = c.get('auth');
  const id = c.req.param('id');
  const trigger = await c.env.DB.prepare(
    `SELECT * FROM project_git_triggers WHERE id = ? AND organization_id = ?`
  )
    .bind(id, auth.organizationId)
    .first<GitTriggerRow>();

  if (!trigger) {
    return c.json({ error: 'Git trigger not found' }, 404);
  }

  const branch = trigger.branch_pattern.split(',')[0]?.trim().replace(/\*/g, 'main') || 'main';
  const result = await executeGitTriggerDeployment(c.env, trigger, {
    deliveryId: `manual-${Date.now()}`,
    eventType: 'manual_test',
    branch,
    commitSha: 'manual-dispatch',
    commitMessage: 'Manual test trigger from FlareOS dashboard',
    pusher: auth.email,
    overrideUserId: auth.userId,
  });

  return c.json(result.body, result.httpStatus as 200 | 202 | 400 | 404);
});

gitRoutes.delete('/api/git/triggers/:id', authMiddleware(), requireRole('org_admin'), async (c) => {
  const auth = c.get('auth');
  const id = c.req.param('id') || '';
  const res = await c.env.DB.prepare(
    `DELETE FROM project_git_triggers WHERE id = ? AND organization_id = ?`
  )
    .bind(id, auth.organizationId)
    .run();

  if (!res.meta?.changes) {
    return c.json({ error: 'Git trigger not found' }, 404);
  }

  await recordAuditLog(c.env, {
    organizationId: auth.organizationId,
    actorUserId: auth.userId,
    action: 'git_trigger.deleted',
    resourceType: 'project_git_trigger',
    resourceId: id,
    status: 'success',
    ipAddress: getClientIp(c),
  });

  return c.json({ success: true });
});

export { gitRoutes };
