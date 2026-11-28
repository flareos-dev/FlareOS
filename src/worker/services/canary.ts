import { CloudflareApiClient } from '../cloudflare-api';
import { generateUuid, redactSecrets } from '../crypto';
import { recordAuditLog } from '../security';
import type { WorkerEnv } from '../types';
import { dispatchAlertEvent } from './alerts';
import { resolveAccountToken, type CloudflareAccountRow } from './credentials';

export interface CanaryRolloutRow {
  id: string;
  organization_id: string;
  project_id: string | null;
  cloudflare_account_id: string;
  script_name: string;
  stable_version_id: string;
  canary_version_id: string;
  canary_percentage: number;
  status: 'active' | 'promoted' | 'rolled_back' | 'failed';
  auto_rollback_enabled: number;
  error_threshold_percent: number;
  linked_proxy_mapping_id: string | null;
  cf_deployment_id: string | null;
  last_evaluated_at: string | null;
  rollback_reason: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export async function listCanaryRollouts(env: WorkerEnv, organizationId: string) {
  const rows = await env.DB.prepare(
    `SELECT c.*,
      a.account_name,
      a.cf_account_id,
      p.name AS project_name,
      pm.public_hostname AS linked_proxy_hostname
     FROM worker_canary_rollouts c
     JOIN cloudflare_accounts a ON a.id = c.cloudflare_account_id
     LEFT JOIN worker_projects p ON p.id = c.project_id
     LEFT JOIN worker_proxy_mappings pm ON pm.id = c.linked_proxy_mapping_id
     WHERE c.organization_id = ?
     ORDER BY c.created_at DESC
     LIMIT 50`
  )
    .bind(organizationId)
    .all<Record<string, unknown>>();

  return rows.results;
}

export async function listScriptVersionsForCanary(
  env: WorkerEnv,
  organizationId: string,
  cloudflareAccountId: string,
  scriptName: string
) {
  const account = await env.DB.prepare(
    `SELECT * FROM cloudflare_accounts WHERE id = ? AND organization_id = ?`
  )
    .bind(cloudflareAccountId, organizationId)
    .first<CloudflareAccountRow>();

  if (!account) {
    throw new Error('Cloudflare account not found');
  }

  const token = await resolveAccountToken(env, account);
  const cf = new CloudflareApiClient({ fetchFn: env.fetchImpl });

  const [cfVersions, cfDeployments, localVersions] = await Promise.all([
    cf.getWorkerVersions(token, account.cf_account_id, scriptName).catch(() => []),
    cf.getWorkerDeployments(token, account.cf_account_id, scriptName).catch(() => []),
    env.DB.prepare(
      `SELECT dv.id, dv.cf_version_id, dv.cf_deployment_id, dv.created_at, pr.revision_number, pr.message
       FROM deployment_versions dv
       LEFT JOIN project_revisions pr ON pr.id = dv.revision_id
       WHERE dv.organization_id = ? AND dv.cloudflare_account_id = ? AND dv.script_name = ? AND dv.cf_version_id IS NOT NULL
       ORDER BY dv.created_at DESC
       LIMIT 20`
    )
      .bind(organizationId, cloudflareAccountId, scriptName)
      .all<Record<string, unknown>>(),
  ]);

  const seen = new Set<string>();
  const versions: Array<{
    versionId: string;
    number?: number;
    createdOn?: string;
    message?: string;
    source: 'cloudflare' | 'flareos';
  }> = [];

  for (const v of cfVersions) {
    if (v.id && !seen.has(v.id)) {
      seen.add(v.id);
      versions.push({
        versionId: v.id,
        number: v.number,
        createdOn: typeof v.metadata?.created_on === 'string' ? v.metadata.created_on : undefined,
        source: 'cloudflare',
      });
    }
  }

  for (const l of localVersions.results) {
    const vid = String(l.cf_version_id || '');
    if (vid && !seen.has(vid)) {
      seen.add(vid);
      versions.push({
        versionId: vid,
        number: l.revision_number ? Number(l.revision_number) : undefined,
        createdOn: String(l.created_at || ''),
        message: typeof l.message === 'string' ? l.message : undefined,
        source: 'flareos',
      });
    }
  }

  return { versions, activeDeployment: cfDeployments[0] || null };
}

export async function startCanaryRollout(
  env: WorkerEnv,
  params: {
    organizationId: string;
    userId: string;
    cloudflareAccountId: string;
    scriptName: string;
    projectId?: string | null;
    stableVersionId: string;
    canaryVersionId: string;
    canaryPercentage: number;
    autoRollbackEnabled: boolean;
    errorThresholdPercent: number;
    linkedProxyMappingId?: string | null;
  }
) {
  if (params.stableVersionId.trim() === params.canaryVersionId.trim()) {
    throw new Error('Stable and canary version IDs must be different');
  }
  if (params.canaryPercentage < 1 || params.canaryPercentage > 99) {
    throw new Error('Initial canary percentage must be between 1 and 99');
  }

  const account = await env.DB.prepare(
    `SELECT * FROM cloudflare_accounts WHERE id = ? AND organization_id = ?`
  )
    .bind(params.cloudflareAccountId, params.organizationId)
    .first<CloudflareAccountRow>();

  if (!account) {
    throw new Error('Target Cloudflare account not found');
  }

  const token = await resolveAccountToken(env, account);
  const cf = new CloudflareApiClient({ fetchFn: env.fetchImpl });

  const stablePercentage = 100 - params.canaryPercentage;
  const deployment = await cf.createPercentageWorkerDeployment(
    token,
    account.cf_account_id,
    params.scriptName.trim(),
    [
      { version_id: params.stableVersionId.trim(), percentage: stablePercentage },
      { version_id: params.canaryVersionId.trim(), percentage: params.canaryPercentage },
    ],
    `FlareOS Canary ${params.canaryPercentage}% -> ${params.canaryVersionId.slice(0, 8)}`
  );

  const id = generateUuid();
  const now = new Date().toISOString();

  await env.DB.prepare(
    `INSERT INTO worker_canary_rollouts (
      id, organization_id, project_id, cloudflare_account_id, script_name,
      stable_version_id, canary_version_id, canary_percentage, status,
      auto_rollback_enabled, error_threshold_percent, linked_proxy_mapping_id,
      cf_deployment_id, created_by, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      id,
      params.organizationId,
      params.projectId ?? null,
      params.cloudflareAccountId,
      params.scriptName.trim(),
      params.stableVersionId.trim(),
      params.canaryVersionId.trim(),
      params.canaryPercentage,
      params.autoRollbackEnabled ? 1 : 0,
      params.errorThresholdPercent,
      params.linkedProxyMappingId ?? null,
      deployment.id || null,
      params.userId,
      now,
      now
    )
    .run();

  await recordAuditLog(env, {
    organizationId: params.organizationId,
    actorUserId: params.userId,
    action: 'canary.started',
    resourceType: 'worker_canary_rollout',
    resourceId: id,
    status: 'success',
    details: {
      scriptName: params.scriptName,
      canaryPercentage: params.canaryPercentage,
      stableVersionId: params.stableVersionId,
      canaryVersionId: params.canaryVersionId,
    },
  });

  return { id, cfDeploymentId: deployment.id };
}

export async function updateCanaryRollout(
  env: WorkerEnv,
  params: {
    organizationId: string;
    userId: string;
    rolloutId: string;
    action: 'split' | 'promote' | 'rollback';
    canaryPercentage?: number;
    reason?: string;
  }
) {
  const rollout = await env.DB.prepare(
    `SELECT * FROM worker_canary_rollouts WHERE id = ? AND organization_id = ?`
  )
    .bind(params.rolloutId, params.organizationId)
    .first<CanaryRolloutRow>();

  if (!rollout) {
    throw new Error('Canary rollout not found');
  }
  if (rollout.status !== 'active') {
    throw new Error(`Canary rollout is already ${rollout.status}`);
  }

  const account = await env.DB.prepare(
    `SELECT * FROM cloudflare_accounts WHERE id = ? AND organization_id = ?`
  )
    .bind(rollout.cloudflare_account_id, params.organizationId)
    .first<CloudflareAccountRow>();

  if (!account) {
    throw new Error('Cloudflare account not found');
  }

  const token = await resolveAccountToken(env, account);
  const cf = new CloudflareApiClient({ fetchFn: env.fetchImpl });

  let nextPercentage = rollout.canary_percentage;
  let nextStatus: CanaryRolloutRow['status'] = 'active';
  let versions: Array<{ version_id: string; percentage: number }> = [];
  let message = '';
  let rollbackReason: string | null = rollout.rollback_reason;

  if (params.action === 'split') {
    const pct = Number(params.canaryPercentage);
    if (!Number.isFinite(pct) || pct < 1 || pct > 99) {
      throw new Error('Canary split percentage must be between 1 and 99');
    }
    nextPercentage = Math.round(pct);
    versions = [
      { version_id: rollout.stable_version_id, percentage: 100 - nextPercentage },
      { version_id: rollout.canary_version_id, percentage: nextPercentage },
    ];
    message = `FlareOS Canary traffic adjusted to ${nextPercentage}%`;
  } else if (params.action === 'promote') {
    nextPercentage = 100;
    nextStatus = 'promoted';
    versions = [{ version_id: rollout.canary_version_id, percentage: 100 }];
    message = `FlareOS Canary promoted 100% -> ${rollout.canary_version_id.slice(0, 8)}`;
  } else {
    nextPercentage = 0;
    nextStatus = 'rolled_back';
    rollbackReason = params.reason || 'Manual rollback triggered by operator';
    versions = [{ version_id: rollout.stable_version_id, percentage: 100 }];
    message = `FlareOS Canary rolled back 100% -> ${rollout.stable_version_id.slice(0, 8)}`;
  }

  const deployment = await cf.createPercentageWorkerDeployment(
    token,
    account.cf_account_id,
    rollout.script_name,
    versions,
    message
  );

  const now = new Date().toISOString();
  await env.DB.prepare(
    `UPDATE worker_canary_rollouts SET
      canary_percentage = ?,
      status = ?,
      cf_deployment_id = ?,
      rollback_reason = ?,
      updated_at = ?
     WHERE id = ?`
  )
    .bind(nextPercentage, nextStatus, deployment.id || rollout.cf_deployment_id, rollbackReason, now, rollout.id)
    .run();

  await recordAuditLog(env, {
    organizationId: params.organizationId,
    actorUserId: params.userId,
    action: `canary.${params.action}`,
    resourceType: 'worker_canary_rollout',
    resourceId: rollout.id,
    status: 'success',
    details: {
      scriptName: rollout.script_name,
      canaryPercentage: nextPercentage,
      reason: rollbackReason,
    },
  });

  return {
    id: rollout.id,
    status: nextStatus,
    canaryPercentage: nextPercentage,
    cfDeploymentId: deployment.id,
  };
}

export async function evaluateCanaryHealth(
  env: WorkerEnv,
  params: {
    organizationId: string;
    userId: string;
    rolloutId: string;
    simulatedErrorRate?: number;
  }
) {
  const rollout = await env.DB.prepare(
    `SELECT * FROM worker_canary_rollouts WHERE id = ? AND organization_id = ?`
  )
    .bind(params.rolloutId, params.organizationId)
    .first<CanaryRolloutRow>();

  if (!rollout) {
    throw new Error('Canary rollout not found');
  }

  const account = await env.DB.prepare(
    `SELECT * FROM cloudflare_accounts WHERE id = ? AND organization_id = ?`
  )
    .bind(rollout.cloudflare_account_id, params.organizationId)
    .first<CloudflareAccountRow>();

  if (!account) {
    throw new Error('Cloudflare account not found');
  }

  let totalRequests = 0;
  let errorCount = 0;
  let source = 'analytics';

  if (typeof params.simulatedErrorRate === 'number') {
    source = 'simulation';
    totalRequests = 100;
    errorCount = Math.round(Math.max(0, Math.min(100, params.simulatedErrorRate)));
  } else if (rollout.linked_proxy_mapping_id) {
    source = 'proxy_logs';
    const row = await env.DB.prepare(
      `SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN response_status >= 500 THEN 1 ELSE 0 END) AS errors
       FROM worker_proxy_logs
       WHERE organization_id = ? AND mapping_id = ? AND created_at >= ?`
    )
      .bind(params.organizationId, rollout.linked_proxy_mapping_id, rollout.created_at)
      .first<{ total: number; errors: number }>();
    totalRequests = row?.total ?? 0;
    errorCount = row?.errors ?? 0;
  } else {
    try {
      const token = await resolveAccountToken(env, account);
      const cf = new CloudflareApiClient({ fetchFn: env.fetchImpl });
      const until = new Date();
      const since = new Date(until.getTime() - 60 * 60 * 1000);
      const analytics = await cf.queryWorkerAnalytics(token, account.cf_account_id, {
        scriptName: rollout.script_name,
        sinceIso: since.toISOString(),
        untilIso: until.toISOString(),
      });
      for (const b of analytics.buckets) {
        totalRequests += b.requests;
        errorCount += b.errors;
      }
    } catch {
      totalRequests = 0;
      errorCount = 0;
    }
  }

  const errorRatePercent =
    totalRequests > 0 ? Number(((errorCount / totalRequests) * 100).toFixed(2)) : 0;
  const now = new Date().toISOString();

  await env.DB.prepare(`UPDATE worker_canary_rollouts SET last_evaluated_at = ?, updated_at = ? WHERE id = ?`)
    .bind(now, now, rollout.id)
    .run();

  const exceeded =
    rollout.status === 'active' &&
    rollout.auto_rollback_enabled === 1 &&
    totalRequests > 0 &&
    errorRatePercent >= rollout.error_threshold_percent;

  if (exceeded) {
    const reason = `Auto-rollback triggered: observed ${errorRatePercent}% error rate (${errorCount}/${totalRequests} via ${source}) exceeded threshold ${rollout.error_threshold_percent}%`;
    try {
      await updateCanaryRollout(env, {
        organizationId: params.organizationId,
        userId: params.userId,
        rolloutId: rollout.id,
        action: 'rollback',
        reason,
      });
    } catch (err) {
      throw new Error(redactSecrets(err instanceof Error ? err.message : 'Auto-rollback failed'));
    }

    await dispatchAlertEvent(env, {
      organizationId: params.organizationId,
      eventType: 'canary.auto_rollback',
      severity: 'critical',
      title: `Canary Auto-Rollback: ${rollout.script_name}`,
      summary: reason,
      details: {
        scriptName: rollout.script_name,
        accountName: account.account_name,
        errorRatePercent,
        thresholdPercent: rollout.error_threshold_percent,
        restoredVersion: rollout.stable_version_id,
      },
    });

    return {
      rolloutId: rollout.id,
      source,
      totalRequests,
      errorCount,
      errorRatePercent,
      thresholdPercent: rollout.error_threshold_percent,
      autoRolledBack: true,
      reason,
    };
  }

  return {
    rolloutId: rollout.id,
    source,
    totalRequests,
    errorCount,
    errorRatePercent,
    thresholdPercent: rollout.error_threshold_percent,
    autoRolledBack: false,
  };
}
