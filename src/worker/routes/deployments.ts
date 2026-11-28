import { Hono } from 'hono';
import { z } from 'zod';
import {
  authMiddleware,
  checkRateLimit,
  getClientIp,
  recordAuditLog,
  requireRole,
} from '../security';
import {
  cancelDeploymentJob,
  createDeploymentBatch,
  retryDeploymentJob,
} from '../services/deployment-engine';
import type { AppVariables, WorkerEnv } from '../types';

const deploymentRoutes = new Hono<{ Bindings: WorkerEnv; Variables: AppVariables }>();

const createDeploymentSchema = z.object({
  projectId: z.string().uuid(),
  environmentName: z.string().min(1).max(60).default('production'),
  mode: z.enum(['create-new', 'update-existing']),
  commitMessage: z.string().max(240).optional(),
  batchIdempotencyKey: z.string().max(120).optional(),
  targets: z
    .array(
      z.object({
        cloudflareAccountId: z.string().uuid(),
        targetScriptName: z
          .string()
          .min(1)
          .max(63)
          .regex(/^[a-z0-9-]+$/, 'Script name must be lowercase alphanumeric and hyphens'),
        mode: z.enum(['create-new', 'update-existing']).optional(),
      })
    )
    .min(1)
    .max(200),
});

const rollbackSchema = z.object({
  revisionId: z.string().uuid(),
  environmentName: z.string().min(1).max(60).default('production'),
  targets: z
    .array(
      z.object({
        cloudflareAccountId: z.string().uuid(),
        targetScriptName: z.string().min(1).max(63).regex(/^[a-z0-9-]+$/),
      })
    )
    .min(1),
});

deploymentRoutes.post('/api/deployments', authMiddleware(), requireRole('developer'), async (c) => {
  const auth = c.get('auth');
  const ip = getClientIp(c);
  const rl = await checkRateLimit(c.env.APP_KV, `deploy:${auth.organizationId}`, 30, 60);
  if (!rl.allowed) {
    return c.json({ error: 'Deployment rate limit exceeded. Wait briefly before launching another batch.' }, 429);
  }

  const body = await c.req.json().catch(() => null);
  const parsed = createDeploymentSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Invalid deployment configuration', issues: parsed.error.flatten() }, 400);
  }

  // Idempotency key check on batch level if provided
  if (parsed.data.batchIdempotencyKey) {
    const existingBatch = await c.env.DB.prepare(
      `SELECT d.batch_id FROM deployments d
       WHERE d.organization_id = ? AND d.idempotency_key LIKE ?
       LIMIT 1`
    )
      .bind(auth.organizationId, `${parsed.data.batchIdempotencyKey}:%`)
      .first<{ batch_id: string }>();

    if (existingBatch) {
      return c.json({ batchId: existingBatch.batch_id, idempotentReplay: true }, 200);
    }
  }

  try {
    const result = await createDeploymentBatch(c.env, {
      organizationId: auth.organizationId,
      userId: auth.userId,
      ...parsed.data,
    });

    await recordAuditLog(c.env, {
      organizationId: auth.organizationId,
      actorUserId: auth.userId,
      action: 'deployment.batch_created',
      resourceType: 'deployment_batch',
      resourceId: result.batchId,
      status: 'success',
      ipAddress: ip,
      details: {
        projectId: parsed.data.projectId,
        targetsCount: parsed.data.targets.length,
        mode: parsed.data.mode,
      },
    });

    return c.json(result, 202);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : 'Failed to create deployment batch' }, 400);
  }
});

deploymentRoutes.get('/api/deployments', authMiddleware(), async (c) => {
  const auth = c.get('auth');
  const status = (c.req.query('status') || '').trim();
  const projectId = (c.req.query('projectId') || '').trim();
  const accountId = (c.req.query('accountId') || '').trim();
  const batchId = (c.req.query('batchId') || '').trim();
  const page = Math.max(1, Number(c.req.query('page') || 1));
  const pageSize = Math.min(100, Math.max(1, Number(c.req.query('pageSize') || 30)));
  const offset = (page - 1) * pageSize;

  const where = ['d.organization_id = ?'];
  const params: unknown[] = [auth.organizationId];

  if (status) {
    where.push('d.status = ?');
    params.push(status);
  }
  if (projectId) {
    where.push('d.project_id = ?');
    params.push(projectId);
  }
  if (accountId) {
    where.push('d.cloudflare_account_id = ?');
    params.push(accountId);
  }
  if (batchId) {
    where.push('d.batch_id = ?');
    params.push(batchId);
  }

  const whereSql = where.join(' AND ');

  const totalRow = await c.env.DB.prepare(
    `SELECT COUNT(*) AS total FROM deployments d WHERE ${whereSql}`
  )
    .bind(...params)
    .first<{ total: number }>();

  const jobs = await c.env.DB.prepare(
    `SELECT
      d.*,
      a.account_name,
      a.cf_account_id,
      p.name AS project_name,
      u.full_name AS initiated_by_name,
      u.email AS initiated_by_email,
      r.revision_number
     FROM deployments d
     JOIN cloudflare_accounts a ON a.id = d.cloudflare_account_id
     JOIN worker_projects p ON p.id = d.project_id
     LEFT JOIN users u ON u.id = d.initiated_by
     LEFT JOIN project_revisions r ON r.id = d.revision_id
     WHERE ${whereSql}
     ORDER BY d.created_at DESC
     LIMIT ? OFFSET ?`
  )
    .bind(...params, pageSize, offset)
    .all<Record<string, unknown>>();

  const batches = await c.env.DB.prepare(
    `SELECT
      b.*,
      p.name AS project_name,
      u.full_name AS initiated_by_name,
      r.revision_number
     FROM deployment_batches b
     JOIN worker_projects p ON p.id = b.project_id
     LEFT JOIN users u ON u.id = b.initiated_by
     LEFT JOIN project_revisions r ON r.id = b.revision_id
     WHERE b.organization_id = ?
     ORDER BY b.created_at DESC
     LIMIT 25`
  )
    .bind(auth.organizationId)
    .all<Record<string, unknown>>();

  return c.json({
    deployments: jobs.results.map((j) => ({
      ...j,
      logs: JSON.parse(String(j.logs_json || '[]')),
    })),
    batches: batches.results,
    pagination: {
      page,
      pageSize,
      total: totalRow?.total ?? 0,
      totalPages: Math.max(1, Math.ceil((totalRow?.total ?? 0) / pageSize)),
    },
  });
});

deploymentRoutes.get('/api/deployments/batches/:batchId/export', authMiddleware(), async (c) => {
  const auth = c.get('auth');
  const batchId = c.req.param('batchId');
  const format = c.req.query('format') || 'json';

  const jobs = await c.env.DB.prepare(
    `SELECT
      d.id, d.target_script_name, d.environment_name, d.mode, d.status,
      d.attempt_count, d.cf_version_id, d.cf_deployment_id,
      d.error_code, d.error_message, d.duration_ms, d.completed_at,
      a.account_name, a.cf_account_id, p.name AS project_name
     FROM deployments d
     JOIN cloudflare_accounts a ON a.id = d.cloudflare_account_id
     JOIN worker_projects p ON p.id = d.project_id
     WHERE d.batch_id = ? AND d.organization_id = ?
     ORDER BY a.account_name ASC`
  )
    .bind(batchId, auth.organizationId)
    .all<Record<string, unknown>>();

  if (format === 'csv') {
    const header = [
      'deployment_id',
      'project_name',
      'account_name',
      'cf_account_id',
      'script_name',
      'environment',
      'mode',
      'status',
      'attempts',
      'cf_version_id',
      'duration_ms',
      'error_message',
      'completed_at',
    ];
    const escapeCsv = (val: unknown) => {
      const s = String(val ?? '');
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const lines = [
      header.join(','),
      ...jobs.results.map((r) =>
        [
          r.id,
          r.project_name,
          r.account_name,
          r.cf_account_id,
          r.target_script_name,
          r.environment_name,
          r.mode,
          r.status,
          r.attempt_count,
          r.cf_version_id,
          r.duration_ms,
          r.error_message,
          r.completed_at,
        ]
          .map(escapeCsv)
          .join(',')
      ),
    ];
    return new Response(lines.join('\n'), {
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="deployment-batch-${batchId}.csv"`,
      },
    });
  }

  return c.json({ batchId, exportedAt: new Date().toISOString(), jobs: jobs.results });
});

deploymentRoutes.get('/api/deployments/:id', authMiddleware(), async (c) => {
  const auth = c.get('auth');
  const id = c.req.param('id');

  const job = await c.env.DB.prepare(
    `SELECT d.*, a.account_name, a.cf_account_id, p.name AS project_name
     FROM deployments d
     JOIN cloudflare_accounts a ON a.id = d.cloudflare_account_id
     JOIN worker_projects p ON p.id = d.project_id
     WHERE d.id = ? AND d.organization_id = ?`
  )
    .bind(id, auth.organizationId)
    .first<Record<string, unknown>>();

  if (!job) {
    return c.json({ error: 'Deployment job not found' }, 404);
  }

  const attempts = await c.env.DB.prepare(
    `SELECT * FROM deployment_attempts WHERE deployment_id = ? ORDER BY attempt_number ASC`
  )
    .bind(id)
    .all<Record<string, unknown>>();

  return c.json({
    deployment: {
      ...job,
      logs: JSON.parse(String(job.logs_json || '[]')),
    },
    attempts: attempts.results,
  });
});

deploymentRoutes.post('/api/deployments/:id/retry', authMiddleware(), requireRole('developer'), async (c) => {
  const auth = c.get('auth');
  const id = c.req.param('id') || '';

  try {
    await retryDeploymentJob(c.env, auth.organizationId, id);
    await recordAuditLog(c.env, {
      organizationId: auth.organizationId,
      actorUserId: auth.userId,
      action: 'deployment.retried',
      resourceType: 'deployment',
      resourceId: id,
      status: 'success',
      ipAddress: getClientIp(c),
    });
    return c.json({ success: true });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : 'Retry failed' }, 400);
  }
});

deploymentRoutes.post('/api/deployments/:id/cancel', authMiddleware(), requireRole('developer'), async (c) => {
  const auth = c.get('auth');
  const id = c.req.param('id') || '';

  try {
    await cancelDeploymentJob(c.env, auth.organizationId, id);
    await recordAuditLog(c.env, {
      organizationId: auth.organizationId,
      actorUserId: auth.userId,
      action: 'deployment.cancelled',
      resourceType: 'deployment',
      resourceId: id,
      status: 'success',
      ipAddress: getClientIp(c),
    });
    return c.json({ success: true });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : 'Cancel failed' }, 400);
  }
});

deploymentRoutes.get('/api/deployments/:id/logs', authMiddleware(), async (c) => {
  const auth = c.get('auth');
  const id = c.req.param('id');

  const job = await c.env.DB.prepare(
    `SELECT id, status, logs_json FROM deployments WHERE id = ? AND organization_id = ?`
  )
    .bind(id, auth.organizationId)
    .first<{ id: string; status: string; logs_json: string }>();

  if (!job) {
    return c.json({ error: 'Deployment job not found' }, 404);
  }

  return c.json({
    deploymentId: job.id,
    status: job.status,
    logs: JSON.parse(job.logs_json || '[]'),
  });
});

deploymentRoutes.get('/api/projects/:id/versions', authMiddleware(), async (c) => {
  const auth = c.get('auth');
  const projectId = c.req.param('id');

  const revisions = await c.env.DB.prepare(
    `SELECT r.*, u.full_name AS created_by_name
     FROM project_revisions r
     LEFT JOIN users u ON u.id = r.created_by
     WHERE r.project_id = ? AND r.organization_id = ?
     ORDER BY r.revision_number DESC`
  )
    .bind(projectId, auth.organizationId)
    .all<Record<string, unknown>>();

  const versions = await c.env.DB.prepare(
    `SELECT
      v.*,
      a.account_name,
      a.cf_account_id,
      r.revision_number,
      u.full_name AS deployed_by_name
     FROM deployment_versions v
     JOIN cloudflare_accounts a ON a.id = v.cloudflare_account_id
     JOIN project_revisions r ON r.id = v.revision_id
     LEFT JOIN users u ON u.id = v.created_by
     WHERE v.project_id = ? AND v.organization_id = ?
     ORDER BY v.created_at DESC`
  )
    .bind(projectId, auth.organizationId)
    .all<Record<string, unknown>>();

  return c.json({
    revisions: revisions.results.map((r) => ({
      ...r,
      manifest: JSON.parse(String(r.manifest_json || '[]')),
    })),
    versions: versions.results.map((v) => ({
      ...v,
      configSnapshot: JSON.parse(String(v.config_snapshot_json || '{}')),
    })),
  });
});

deploymentRoutes.post('/api/projects/:id/rollback', authMiddleware(), requireRole('developer'), async (c) => {
  const auth = c.get('auth');
  const projectId = c.req.param('id') || '';
  const body = await c.req.json().catch(() => null);
  const parsed = rollbackSchema.safeParse(body);

  if (!parsed.success) {
    return c.json({ error: 'Invalid rollback request', issues: parsed.error.flatten() }, 400);
  }

  try {
    const result = await createDeploymentBatch(c.env, {
      organizationId: auth.organizationId,
      userId: auth.userId,
      projectId,
      environmentName: parsed.data.environmentName,
      mode: 'update-existing',
      revisionId: parsed.data.revisionId,
      isRollback: true,
      targets: parsed.data.targets.map((t) => ({
        cloudflareAccountId: t.cloudflareAccountId,
        targetScriptName: t.targetScriptName,
        mode: 'update-existing',
      })),
    });

    await recordAuditLog(c.env, {
      organizationId: auth.organizationId,
      actorUserId: auth.userId,
      action: 'project.rollback_initiated',
      resourceType: 'deployment_batch',
      resourceId: result.batchId,
      status: 'success',
      ipAddress: getClientIp(c),
      details: {
        projectId,
        revisionId: parsed.data.revisionId,
        targetsCount: parsed.data.targets.length,
      },
    });

    return c.json(
      {
        ...result,
        note: 'Rollback creates a new Cloudflare Worker deployment using the preserved R2 source and configuration snapshot.',
      },
      202
    );
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : 'Rollback failed' }, 400);
  }
});

export { deploymentRoutes };
