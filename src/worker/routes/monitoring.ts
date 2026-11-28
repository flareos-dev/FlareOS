import { Hono } from 'hono';
import { authMiddleware } from '../security';
import type { AppVariables, WorkerEnv } from '../types';

const monitoringRoutes = new Hono<{ Bindings: WorkerEnv; Variables: AppVariables }>();

monitoringRoutes.get('/api/monitoring/overview', authMiddleware(), async (c) => {
  const auth = c.get('auth');
  const orgId = auth.organizationId;

  const accountStats = await c.env.DB.prepare(
    `SELECT
      COUNT(*) AS total_accounts,
      SUM(CASE WHEN status = 'connected' THEN 1 ELSE 0 END) AS connected_accounts,
      SUM(CASE WHEN status != 'connected' THEN 1 ELSE 0 END) AS disconnected_accounts,
      SUM(CASE WHEN sync_status = 'error' THEN 1 ELSE 0 END) AS sync_error_accounts
     FROM cloudflare_accounts
     WHERE organization_id = ?`
  )
    .bind(orgId)
    .first<Record<string, number>>();

  const workerStats = await c.env.DB.prepare(
    `SELECT COUNT(*) AS total_workers
     FROM account_worker_inventory
     WHERE organization_id = ? AND is_deleted_remote = 0`
  )
    .bind(orgId)
    .first<{ total_workers: number }>();

  const deployStats = await c.env.DB.prepare(
    `SELECT
      COUNT(*) AS total_deployments,
      SUM(CASE WHEN status = 'Success' THEN 1 ELSE 0 END) AS successful_deployments,
      SUM(CASE WHEN status = 'Failed' THEN 1 ELSE 0 END) AS failed_deployments,
      SUM(CASE WHEN status IN ('Queued', 'Validating', 'Running', 'Retrying') THEN 1 ELSE 0 END) AS running_deployments,
      AVG(CASE WHEN duration_ms IS NOT NULL THEN duration_ms ELSE NULL END) AS avg_duration_ms
     FROM deployments
     WHERE organization_id = ?`
  )
    .bind(orgId)
    .first<Record<string, number>>();

  const attemptStats = await c.env.DB.prepare(
    `SELECT
      COUNT(*) AS total_attempts,
      SUM(CASE WHEN status = 'Retrying' THEN 1 ELSE 0 END) AS retry_attempts,
      SUM(CASE WHEN status = 'Failed' THEN 1 ELSE 0 END) AS failed_attempts
     FROM deployment_attempts
     WHERE organization_id = ?`
  )
    .bind(orgId)
    .first<Record<string, number>>();

  const projectCount = await c.env.DB.prepare(
    `SELECT COUNT(*) AS total_projects FROM worker_projects WHERE organization_id = ?`
  )
    .bind(orgId)
    .first<{ total_projects: number }>();

  return c.json({
    metrics: {
      totalAccounts: accountStats?.total_accounts ?? 0,
      connectedAccounts: accountStats?.connected_accounts ?? 0,
      disconnectedAccounts: accountStats?.disconnected_accounts ?? 0,
      syncErrorAccounts: accountStats?.sync_error_accounts ?? 0,
      totalWorkers: workerStats?.total_workers ?? 0,
      totalProjects: projectCount?.total_projects ?? 0,
      totalDeployments: deployStats?.total_deployments ?? 0,
      successfulDeployments: deployStats?.successful_deployments ?? 0,
      failedDeployments: deployStats?.failed_deployments ?? 0,
      runningDeployments: deployStats?.running_deployments ?? 0,
      avgDurationMs: Math.round(deployStats?.avg_duration_ms ?? 0),
      retryAttempts: attemptStats?.retry_attempts ?? 0,
      failedAttempts: attemptStats?.failed_attempts ?? 0,
    },
  });
});

monitoringRoutes.get('/api/monitoring/activity', authMiddleware(), async (c) => {
  const auth = c.get('auth');
  const orgId = auth.organizationId;

  const auditLogs = await c.env.DB.prepare(
    `SELECT l.*, u.email AS actor_email, u.full_name AS actor_name
     FROM audit_logs l
     LEFT JOIN users u ON u.id = l.actor_user_id
     WHERE l.organization_id = ?
     ORDER BY l.created_at DESC
     LIMIT 50`
  )
    .bind(orgId)
    .all<Record<string, unknown>>();

  const deploymentErrors = await c.env.DB.prepare(
    `SELECT d.id, d.target_script_name, d.status, d.error_code, d.error_message,
            d.attempt_count, d.updated_at, a.account_name, a.cf_account_id
     FROM deployments d
     JOIN cloudflare_accounts a ON a.id = d.cloudflare_account_id
     WHERE d.organization_id = ? AND (d.status = 'Failed' OR d.status = 'Retrying')
     ORDER BY d.updated_at DESC
     LIMIT 30`
  )
    .bind(orgId)
    .all<Record<string, unknown>>();

  const syncErrors = await c.env.DB.prepare(
    `SELECT id, account_name, cf_account_id, status, sync_status, sync_error, status_message, updated_at
     FROM cloudflare_accounts
     WHERE organization_id = ? AND (sync_status = 'error' OR status IN ('error', 'expired'))
     ORDER BY updated_at DESC`
  )
    .bind(orgId)
    .all<Record<string, unknown>>();

  const recentAttempts = await c.env.DB.prepare(
    `SELECT da.*, d.target_script_name, a.account_name
     FROM deployment_attempts da
     JOIN deployments d ON d.id = da.deployment_id
     JOIN cloudflare_accounts a ON a.id = d.cloudflare_account_id
     WHERE da.organization_id = ?
     ORDER BY da.started_at DESC
     LIMIT 40`
  )
    .bind(orgId)
    .all<Record<string, unknown>>();

  return c.json({
    auditLogs: auditLogs.results.map((l) => ({
      ...l,
      details: JSON.parse(String(l.details_json || '{}')),
    })),
    deploymentErrors: deploymentErrors.results,
    syncErrors: syncErrors.results,
    recentAttempts: recentAttempts.results,
  });
});

export { monitoringRoutes };
