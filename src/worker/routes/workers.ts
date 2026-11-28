import { Hono } from 'hono';
import { z } from 'zod';
import { authMiddleware, getClientIp, recordAuditLog, requireRole } from '../security';
import { type CloudflareAccountRow } from '../services/credentials';
import { syncAccountInventory, syncAllConnectedAccounts } from '../services/inventory';
import type { AppVariables, WorkerEnv } from '../types';

const workerRoutes = new Hono<{ Bindings: WorkerEnv; Variables: AppVariables }>();

workerRoutes.get('/api/workers', authMiddleware(), async (c) => {
  const auth = c.get('auth');
  const search = (c.req.query('search') || '').trim();
  const accountId = (c.req.query('accountId') || '').trim();
  const includeDeleted = c.req.query('includeDeleted') === 'true';
  const page = Math.max(1, Number(c.req.query('page') || 1));
  const pageSize = Math.min(100, Math.max(1, Number(c.req.query('pageSize') || 50)));
  const offset = (page - 1) * pageSize;

  const where = ['i.organization_id = ?'];
  const params: unknown[] = [auth.organizationId];

  if (!includeDeleted) {
    where.push('i.is_deleted_remote = 0');
  }
  if (accountId) {
    where.push('i.cloudflare_account_id = ?');
    params.push(accountId);
  }
  if (search) {
    where.push('(i.script_name LIKE ? OR a.account_name LIKE ?)');
    params.push(`%${search}%`, `%${search}%`);
  }

  const whereSql = where.join(' AND ');

  const totalRow = await c.env.DB.prepare(
    `SELECT COUNT(*) AS total
     FROM account_worker_inventory i
     JOIN cloudflare_accounts a ON a.id = i.cloudflare_account_id
     WHERE ${whereSql}`
  )
    .bind(...params)
    .first<{ total: number }>();

  const rows = await c.env.DB.prepare(
    `SELECT
      i.*,
      a.account_name,
      a.cf_account_id,
      a.status AS account_status,
      p.name AS managed_project_name
     FROM account_worker_inventory i
     JOIN cloudflare_accounts a ON a.id = i.cloudflare_account_id
     LEFT JOIN worker_projects p ON p.id = i.managed_project_id
     WHERE ${whereSql}
     ORDER BY i.last_synced_at DESC, i.script_name ASC
     LIMIT ? OFFSET ?`
  )
    .bind(...params, pageSize, offset)
    .all<Record<string, unknown>>();

  return c.json({
    workers: rows.results.map((r) => ({
      ...r,
      compatibility_flags: JSON.parse(String(r.compatibility_flags_json || '[]')),
      bindings_summary: JSON.parse(String(r.bindings_summary_json || '[]')),
      handlers: JSON.parse(String(r.handlers_json || '[]')),
    })),
    pagination: {
      page,
      pageSize,
      total: totalRow?.total ?? 0,
      totalPages: Math.max(1, Math.ceil((totalRow?.total ?? 0) / pageSize)),
    },
  });
});

workerRoutes.get('/api/workers/:id', authMiddleware(), async (c) => {
  const auth = c.get('auth');
  const id = c.req.param('id');

  const row = await c.env.DB.prepare(
    `SELECT
      i.*,
      a.account_name,
      a.cf_account_id,
      p.name AS managed_project_name
     FROM account_worker_inventory i
     JOIN cloudflare_accounts a ON a.id = i.cloudflare_account_id
     LEFT JOIN worker_projects p ON p.id = i.managed_project_id
     WHERE i.id = ? AND i.organization_id = ?`
  )
    .bind(id, auth.organizationId)
    .first<Record<string, unknown>>();

  if (!row) {
    return c.json({ error: 'Worker inventory record not found' }, 404);
  }

  return c.json({
    worker: {
      ...row,
      compatibility_flags: JSON.parse(String(row.compatibility_flags_json || '[]')),
      bindings_summary: JSON.parse(String(row.bindings_summary_json || '[]')),
      handlers: JSON.parse(String(row.handlers_json || '[]')),
    },
  });
});

workerRoutes.post('/api/workers/sync', authMiddleware(), requireRole('developer'), async (c) => {
  const auth = c.get('auth');
  const body = await c.req.json().catch(() => ({}));
  const parsed = z.object({ accountIds: z.array(z.string()).optional() }).safeParse(body);

  let results;
  if (parsed.success && parsed.data.accountIds && parsed.data.accountIds.length > 0) {
    results = [];
    for (const acctId of parsed.data.accountIds) {
      const acct = await c.env.DB.prepare(
        `SELECT * FROM cloudflare_accounts WHERE id = ? AND organization_id = ?`
      )
        .bind(acctId, auth.organizationId)
        .first<CloudflareAccountRow>();
      if (acct) {
        results.push(await syncAccountInventory(c.env, acct));
      }
    }
  } else {
    results = await syncAllConnectedAccounts(c.env, auth.organizationId);
  }

  await recordAuditLog(c.env, {
    organizationId: auth.organizationId,
    actorUserId: auth.userId,
    action: 'workers.sync_bulk',
    resourceType: 'worker_inventory',
    status: results.every((r) => r.success) ? 'success' : 'failure',
    ipAddress: getClientIp(c),
    details: { totalAccounts: results.length, failed: results.filter((r) => !r.success).length },
  });

  return c.json({ results });
});

export { workerRoutes };
