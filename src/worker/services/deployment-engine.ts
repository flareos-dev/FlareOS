import { CloudflareApiClient, CloudflareApiException, type WorkerMetadataPayload } from '../cloudflare-api';
import { decryptSecret, generateUuid, redactSecrets } from '../crypto';
import { getEncryptionKey, inferModuleContentType } from '../security';
import type { BatchStatus, DeployQueueMessage, DeploymentStatus, WorkerEnv } from '../types';
import { dispatchAlertEvent } from './alerts';
import { resolveAccountToken, type CloudflareAccountRow } from './credentials';
import { createProjectRevisionSnapshot, type SnapshotPackage } from './projects';

export interface DeploymentTargetInput {
  cloudflareAccountId: string;
  targetScriptName: string;
  mode?: 'create-new' | 'update-existing';
}

export interface LogEntry {
  timestamp: string;
  level: 'info' | 'warn' | 'error';
  message: string;
}

function appendLog(existingJson: string, level: LogEntry['level'], message: string): string {
  let list: LogEntry[] = [];
  try {
    list = JSON.parse(existingJson || '[]');
  } catch {
    list = [];
  }
  list.push({
    timestamp: new Date().toISOString(),
    level,
    message: redactSecrets(message),
  });
  return JSON.stringify(list);
}

/**
 * Dispatches a deployment job to Cloudflare Queues when bound, or runs it cleanly
 * via waitUntil / inline execution when deployed without Queues (e.g. Workers Free one-click deploy).
 */
async function dispatchDeploymentJob(
  env: WorkerEnv,
  msg: DeployQueueMessage,
  delaySeconds?: number
): Promise<void> {
  if (env.DEPLOY_QUEUE) {
    await env.DEPLOY_QUEUE.send(msg, delaySeconds ? { delaySeconds } : undefined);
    return;
  }

  const runJob = async () => {
    await processDeploymentJob(env, msg);
  };

  if (env.waitUntil) {
    env.waitUntil(runJob());
  } else {
    await runJob();
  }
}

/**
 * Creates a bulk deployment batch and dispatches independent jobs into DEPLOY_QUEUE (or inline fallback).
 */
export async function createDeploymentBatch(
  env: WorkerEnv,
  params: {
    organizationId: string;
    userId: string;
    projectId: string;
    environmentName: string;
    mode: 'create-new' | 'update-existing';
    targets: DeploymentTargetInput[];
    revisionId?: string;
    isRollback?: boolean;
    rollbackFromBatchId?: string;
    batchIdempotencyKey?: string;
    commitMessage?: string;
  }
): Promise<{ batchId: string; deploymentIds: string[]; revisionId: string }> {
  if (params.targets.length === 0) {
    throw new Error('At least one target Cloudflare account is required');
  }

  // Verify project belongs to organization
  const project = await env.DB.prepare(
    `SELECT * FROM worker_projects WHERE id = ? AND organization_id = ?`
  )
    .bind(params.projectId, params.organizationId)
    .first<{ id: string; name: string; slug: string; current_revision_id: string | null }>();

  if (!project) {
    throw new Error('Worker project not found');
  }

  // Verify all target accounts belong to the same organization and are connected
  const accountIds = Array.from(new Set(params.targets.map((t) => t.cloudflareAccountId)));
  const placeholders = accountIds.map(() => '?').join(',');
  const accountRows = await env.DB.prepare(
    `SELECT id, account_name, status FROM cloudflare_accounts
     WHERE organization_id = ? AND id IN (${placeholders})`
  )
    .bind(params.organizationId, ...accountIds)
    .all<{ id: string; account_name: string; status: string }>();

  if (accountRows.results.length !== accountIds.length) {
    throw new Error('One or more selected Cloudflare accounts were not found in your organization');
  }

  const disconnected = accountRows.results.filter((a) => a.status !== 'connected');
  if (disconnected.length > 0) {
    throw new Error(
      `Account(s) not connected: ${disconnected.map((d) => `${d.account_name} (${d.status})`).join(', ')}`
    );
  }

  // Create immutable snapshot unless an existing revisionId (e.g. rollback) was explicitly provided
  let revisionId = params.revisionId;
  if (revisionId) {
    const rev = await env.DB.prepare(
      `SELECT id FROM project_revisions WHERE id = ? AND project_id = ? AND organization_id = ?`
    )
      .bind(revisionId, params.projectId, params.organizationId)
      .first<{ id: string }>();
    if (!rev) {
      throw new Error('Specified project revision snapshot was not found');
    }
  } else {
    const snap = await createProjectRevisionSnapshot(env, {
      organizationId: params.organizationId,
      projectId: params.projectId,
      userId: params.userId,
      message: params.commitMessage || `Deploy ${params.environmentName} (${params.mode})`,
    });
    revisionId = snap.revisionId;
  }

  const batchId = generateUuid();
  const now = new Date().toISOString();
  const maxAttempts = Number(env.DEPLOY_MAX_RETRIES || '3') || 3;

  await env.DB.prepare(
    `INSERT INTO deployment_batches (
      id, organization_id, project_id, revision_id, environment_name,
      mode, status, is_rollback, rollback_from_batch_id,
      total_jobs, succeeded_jobs, failed_jobs, cancelled_jobs,
      initiated_by, started_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, 'Queued', ?, ?, ?, 0, 0, 0, ?, ?, ?, ?)`
  )
    .bind(
      batchId,
      params.organizationId,
      params.projectId,
      revisionId,
      params.environmentName,
      params.mode,
      params.isRollback ? 1 : 0,
      params.rollbackFromBatchId ?? null,
      params.targets.length,
      params.userId,
      now,
      now,
      now
    )
    .run();

  const deploymentIds: string[] = [];

  for (const target of params.targets) {
    const deploymentId = generateUuid();
    const jobMode = target.mode || params.mode;
    const idempotencyKey = params.batchIdempotencyKey
      ? `${params.batchIdempotencyKey}:${target.cloudflareAccountId}:${target.targetScriptName}`
      : `${batchId}:${target.cloudflareAccountId}:${target.targetScriptName}`;

    const initialLog = JSON.stringify([
      {
        timestamp: now,
        level: 'info',
        message: `Queued ${jobMode} deployment for script "${target.targetScriptName}" (env: ${params.environmentName}).`,
      },
    ]);

    await env.DB.prepare(
      `INSERT INTO deployments (
        id, organization_id, batch_id, project_id, revision_id,
        cloudflare_account_id, target_script_name, environment_name, mode,
        status, idempotency_key, attempt_count, max_attempts,
        logs_json, initiated_by, queued_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'Queued', ?, 0, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        deploymentId,
        params.organizationId,
        batchId,
        params.projectId,
        revisionId,
        target.cloudflareAccountId,
        target.targetScriptName,
        params.environmentName,
        jobMode,
        idempotencyKey,
        maxAttempts,
        initialLog,
        params.userId,
        now,
        now,
        now
      )
      .run();

    deploymentIds.push(deploymentId);
  }

  // Enqueue independent deployment jobs (uses Queues if bound, or inline/waitUntil fallback)
  for (const deploymentId of deploymentIds) {
    await dispatchDeploymentJob(env, {
      type: 'deploy_worker',
      deploymentId,
      organizationId: params.organizationId,
      attempt: 1,
    });
  }

  return { batchId, deploymentIds, revisionId };
}

/**
 * Recomputes the parent batch status from all child deployment jobs.
 */
export async function refreshBatchStatus(env: WorkerEnv, batchId: string): Promise<void> {
  const rows = await env.DB.prepare(
    `SELECT status FROM deployments WHERE batch_id = ?`
  )
    .bind(batchId)
    .all<{ status: DeploymentStatus }>();

  const total = rows.results.length;
  let succeeded = 0;
  let failed = 0;
  let cancelled = 0;
  let active = 0;

  for (const r of rows.results) {
    if (r.status === 'Success') succeeded++;
    else if (r.status === 'Failed') failed++;
    else if (r.status === 'Cancelled') cancelled++;
    else active++;
  }

  let status: BatchStatus = 'Running';
  if (active === 0) {
    if (succeeded === total) status = 'Success';
    else if (cancelled === total) status = 'Cancelled';
    else if (failed === total) status = 'Failed';
    else if (succeeded > 0) status = 'Partial';
    else status = 'Failed';
  }

  const now = new Date().toISOString();
  await env.DB.prepare(
    `UPDATE deployment_batches SET
      status = ?,
      succeeded_jobs = ?,
      failed_jobs = ?,
      cancelled_jobs = ?,
      completed_at = CASE WHEN ? = 0 THEN ? ELSE completed_at END,
      updated_at = ?
    WHERE id = ?`
  )
    .bind(status, succeeded, failed, cancelled, active, now, now, batchId)
    .run();
}

function isRetryableError(err: unknown): boolean {
  if (err instanceof CloudflareApiException) {
    if (err.status === 429 || err.status >= 500) return true;
    return false;
  }
  return true;
}

/**
 * Independent queue consumer handler for a single account deployment job.
 * A failure on Account A will never block or fail sibling jobs for Accounts B and C.
 */
export async function processDeploymentJob(
  env: WorkerEnv,
  message: DeployQueueMessage
): Promise<{ finalStatus: DeploymentStatus }> {
  const job = await env.DB.prepare(
    `SELECT * FROM deployments WHERE id = ? AND organization_id = ?`
  )
    .bind(message.deploymentId, message.organizationId)
    .first<{
      id: string;
      organization_id: string;
      batch_id: string;
      project_id: string;
      revision_id: string;
      cloudflare_account_id: string;
      target_script_name: string;
      environment_name: string;
      mode: 'create-new' | 'update-existing';
      status: DeploymentStatus;
      idempotency_key: string;
      attempt_count: number;
      max_attempts: number;
      logs_json: string;
      initiated_by: string | null;
    }>();

  if (!job) {
    return { finalStatus: 'Failed' };
  }

  // Idempotency guard: do not re-execute completed or cancelled jobs
  if (job.status === 'Success' || job.status === 'Cancelled') {
    return { finalStatus: job.status };
  }

  const startMs = Date.now();
  const attemptNumber = job.attempt_count + 1;
  const attemptId = generateUuid();
  let logsJson = appendLog(
    job.logs_json,
    'info',
    `Attempt #${attemptNumber}: Validating account credentials and source snapshot.`
  );

  await env.DB.prepare(
    `UPDATE deployments SET
      status = 'Validating',
      attempt_count = ?,
      started_at = COALESCE(started_at, ?),
      logs_json = ?,
      updated_at = ?
    WHERE id = ?`
  )
    .bind(attemptNumber, new Date().toISOString(), logsJson, new Date().toISOString(), job.id)
    .run();

  await env.DB.prepare(
    `INSERT INTO deployment_attempts (id, organization_id, deployment_id, attempt_number, status, started_at)
     VALUES (?, ?, ?, ?, 'Running', ?)`
  )
    .bind(attemptId, job.organization_id, job.id, attemptNumber, new Date().toISOString())
    .run();

  try {
    const account = await env.DB.prepare(
      `SELECT * FROM cloudflare_accounts WHERE id = ? AND organization_id = ?`
    )
      .bind(job.cloudflare_account_id, job.organization_id)
      .first<CloudflareAccountRow>();

    if (!account) {
      throw new CloudflareApiException('Target Cloudflare account no longer exists', 404);
    }
    if (account.status !== 'connected') {
      throw new CloudflareApiException(
        `Target Cloudflare account "${account.account_name}" is ${account.status}`,
        400
      );
    }

    const revision = await env.DB.prepare(
      `SELECT * FROM project_revisions WHERE id = ? AND organization_id = ?`
    )
      .bind(job.revision_id, job.organization_id)
      .first<{
        id: string;
        r2_snapshot_key: string;
        main_module: string;
        compatibility_date: string;
        compatibility_flags_json: string;
      }>();

    if (!revision) {
      throw new CloudflareApiException('Project revision snapshot not found', 404);
    }

    const snapshotObj = await env.SOURCE_BUCKET.get(revision.r2_snapshot_key);
    if (!snapshotObj) {
      throw new CloudflareApiException('Source package missing in R2 object storage', 500);
    }
    const snapshot = JSON.parse(await snapshotObj.text()) as SnapshotPackage;

    // Resolve credential strictly on backend
    const token = await resolveAccountToken(env, account);
    const cf = new CloudflareApiClient({ fetchFn: env.fetchImpl });

    // Check create-new vs update-existing mode against live Cloudflare account
    const exists = await cf.scriptExists(token, account.cf_account_id, job.target_script_name);
    if (job.mode === 'create-new' && exists) {
      throw new CloudflareApiException(
        `Worker "${job.target_script_name}" already exists on account "${account.account_name}". Switch mode to "update-existing" to overwrite.`,
        409
      );
    }

    // Load environment / account-specific overrides
    const envConfig = await env.DB.prepare(
      `SELECT * FROM worker_configurations
       WHERE project_id = ? AND organization_id = ? AND environment_name = ?
         AND (cloudflare_account_id = ? OR cloudflare_account_id IS NULL)
       ORDER BY CASE WHEN cloudflare_account_id IS NOT NULL THEN 0 ELSE 1 END
       LIMIT 1`
    )
      .bind(job.project_id, job.organization_id, job.environment_name, account.id)
      .first<{
        compatibility_date: string | null;
        compatibility_flags_json: string | null;
        observability_enabled: number | null;
      }>();

    const compatDate = envConfig?.compatibility_date || snapshot.compatibilityDate;
    const compatFlags: string[] = envConfig?.compatibility_flags_json
      ? JSON.parse(envConfig.compatibility_flags_json)
      : snapshot.compatibilityFlags;
    const obsEnabled =
      envConfig?.observability_enabled !== null && envConfig?.observability_enabled !== undefined
        ? envConfig.observability_enabled === 1
        : snapshot.observabilityEnabled;

    // Build Cloudflare bindings metadata (secrets are pushed separately via PUT /secrets)
    const applicableBindings = new Map<string, SnapshotPackage['bindingsSummary'][number]>();
    for (const b of snapshot.bindingsSummary) {
      if (b.environmentName !== job.environment_name) continue;
      if (b.cloudflareAccountId && b.cloudflareAccountId !== account.id) continue;
      // Account-specific overrides global binding with same name
      const prev = applicableBindings.get(b.bindingName);
      if (!prev || b.cloudflareAccountId) {
        applicableBindings.set(b.bindingName, b);
      }
    }

    const cfBindings: Array<Record<string, unknown>> = [];
    const secretBindings: Array<{ name: string; encryptedValue: string; valueIv: string }> = [];

    for (const b of applicableBindings.values()) {
      const meta = JSON.parse(b.metadataJson || '{}') as Record<string, unknown>;
      if (b.bindingType === 'plain_text') {
        cfBindings.push({ type: 'plain_text', name: b.bindingName, text: b.plainValue || '' });
      } else if (b.bindingType === 'secret_text') {
        if (b.encryptedValue && b.valueIv) {
          secretBindings.push({
            name: b.bindingName,
            encryptedValue: b.encryptedValue,
            valueIv: b.valueIv,
          });
        }
      } else if (b.bindingType === 'kv_namespace') {
        cfBindings.push({ type: 'kv_namespace', name: b.bindingName, namespace_id: b.resourceId || '' });
      } else if (b.bindingType === 'r2_bucket') {
        cfBindings.push({ type: 'r2_bucket', name: b.bindingName, bucket_name: b.resourceId || '' });
      } else if (b.bindingType === 'd1') {
        cfBindings.push({ type: 'd1', name: b.bindingName, id: b.resourceId || '' });
      } else if (b.bindingType === 'durable_object_namespace') {
        cfBindings.push({
          type: 'durable_object_namespace',
          name: b.bindingName,
          class_name: meta.class_name || b.resourceId || '',
          script_name: meta.script_name,
        });
      } else if (b.bindingType === 'service') {
        cfBindings.push({
          type: 'service',
          name: b.bindingName,
          service: b.resourceId || '',
          environment: meta.environment || 'production',
        });
      } else if (b.bindingType === 'queue') {
        cfBindings.push({
          type: 'queue',
          name: b.bindingName,
          queue_name: b.resourceId || '',
        });
      }
    }

    const metadata: WorkerMetadataPayload = {
      main_module: snapshot.mainModule,
      compatibility_date: compatDate,
      compatibility_flags: compatFlags,
      observability: { enabled: obsEnabled },
      bindings: cfBindings,
    };

    logsJson = appendLog(
      logsJson,
      'info',
      `Uploading ${snapshot.files.length} module(s) to Cloudflare account ${account.cf_account_id} (${account.account_name}) as "${job.target_script_name}".`
    );

    await env.DB.prepare(
      `UPDATE deployments SET status = 'Running', logs_json = ?, updated_at = ? WHERE id = ?`
    )
      .bind(logsJson, new Date().toISOString(), job.id)
      .run();

    const uploadResult = await cf.uploadWorkerModule(
      token,
      account.cf_account_id,
      job.target_script_name,
      metadata,
      snapshot.files.map((f) => ({
        filePath: f.filePath,
        content: f.contentText,
        contentType: f.contentType || inferModuleContentType(f.filePath),
      }))
    );

    // Push encrypted secrets separately after script exists
    const encKey = getEncryptionKey(env);
    for (const sec of secretBindings) {
      const plaintext = await decryptSecret(sec.encryptedValue, sec.valueIv, encKey);
      await cf.putWorkerSecret(token, account.cf_account_id, job.target_script_name, sec.name, plaintext);
      logsJson = appendLog(logsJson, 'info', `Applied encrypted secret binding "${sec.name}".`);
    }

    // Fetch resulting version, deployment IDs, and verified workers.dev URL from Cloudflare API
    const [versions, cfDeploys, accountSubdomain, scriptSubdomain] = await Promise.all([
      cf.getWorkerVersions(token, account.cf_account_id, job.target_script_name).catch(() => []),
      cf.getWorkerDeployments(token, account.cf_account_id, job.target_script_name).catch(() => []),
      cf.getAccountWorkersSubdomain(token, account.cf_account_id).catch(() => null),
      cf.getScriptSubdomain(token, account.cf_account_id, job.target_script_name).catch(() => ({ enabled: false })),
    ]);
    const cfVersionId = versions[0]?.id ?? uploadResult.etag ?? null;
    const cfDeploymentId = cfDeploys[0]?.id ?? null;

    const workersDevEnabled = Boolean(accountSubdomain && scriptSubdomain.enabled);
    const workersDevUrl = workersDevEnabled
      ? `https://${job.target_script_name}.${accountSubdomain}.workers.dev`
      : null;

    if (workersDevUrl) {
      try {
        const fetchFn = env.fetchImpl ?? fetch;
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 5000);
        const probeRes = await fetchFn(workersDevUrl, {
          method: 'HEAD',
          redirect: 'manual',
          signal: controller.signal,
        }).finally(() => clearTimeout(timeout));
        logsJson = appendLog(
          logsJson,
          'info',
          `Verified workers.dev URL ${workersDevUrl} (HTTP ${probeRes.status}).`
        );
      } catch (probeErr) {
        logsJson = appendLog(
          logsJson,
          'warn',
          `Workers.dev URL ${workersDevUrl} registered; initial reachability probe inconclusive (${probeErr instanceof Error ? probeErr.message : 'network error'}).`
        );
      }
    } else if (accountSubdomain) {
      logsJson = appendLog(
        logsJson,
        'info',
        `workers.dev route is currently disabled on "${job.target_script_name}". Enable it in Cloudflare or Worker Proxy before proxying via workers.dev.`
      );
    }

    if (accountSubdomain) {
      await env.DB.prepare(
        `UPDATE cloudflare_accounts SET workers_dev_subdomain = ?, updated_at = ? WHERE id = ?`
      )
        .bind(accountSubdomain, new Date().toISOString(), account.id)
        .run();
    }

    const durationMs = Date.now() - startMs;
    const completedAt = new Date().toISOString();

    logsJson = appendLog(
      logsJson,
      'info',
      `Cloudflare confirmed deployment in ${durationMs}ms${cfVersionId ? ` (version ${cfVersionId})` : ''}.`
    );

    await env.DB.prepare(
      `UPDATE deployments SET
        status = 'Success',
        cf_version_id = ?,
        cf_deployment_id = ?,
        workers_dev_url = ?,
        error_code = NULL,
        error_message = NULL,
        duration_ms = ?,
        logs_json = ?,
        completed_at = ?,
        updated_at = ?
      WHERE id = ?`
    )
      .bind(
        cfVersionId,
        cfDeploymentId,
        workersDevUrl,
        durationMs,
        logsJson,
        completedAt,
        completedAt,
        job.id
      )
      .run();

    await env.DB.prepare(
      `UPDATE deployment_attempts SET
        status = 'Success',
        http_status = ?,
        cf_ray_id = ?,
        duration_ms = ?,
        completed_at = ?
      WHERE id = ?`
    )
      .bind(uploadResult.status, uploadResult.rayId ?? null, durationMs, completedAt, attemptId)
      .run();

    // Mark previous active version rows for this script on this account inactive, and insert new active version
    await env.DB.prepare(
      `UPDATE deployment_versions SET is_active = 0
       WHERE cloudflare_account_id = ? AND script_name = ? AND organization_id = ?`
    )
      .bind(account.id, job.target_script_name, job.organization_id)
      .run();

    await env.DB.prepare(
      `INSERT INTO deployment_versions (
        id, organization_id, project_id, revision_id, deployment_id,
        cloudflare_account_id, script_name, cf_version_id, cf_deployment_id,
        r2_snapshot_key, config_snapshot_json, is_active, created_by, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
    )
      .bind(
        generateUuid(),
        job.organization_id,
        job.project_id,
        job.revision_id,
        job.id,
        account.id,
        job.target_script_name,
        cfVersionId,
        cfDeploymentId,
        revision.r2_snapshot_key,
        JSON.stringify({
          environmentName: job.environment_name,
          compatibilityDate: compatDate,
          compatibilityFlags: compatFlags,
          bindingsCount: cfBindings.length + secretBindings.length,
          workersDevUrl,
        }),
        job.initiated_by,
        completedAt
      )
      .run();

    // Update synchronized inventory entry so dashboard immediately reflects managed deployment
    const invExisting = await env.DB.prepare(
      `SELECT id FROM account_worker_inventory WHERE cloudflare_account_id = ? AND script_name = ?`
    )
      .bind(account.id, job.target_script_name)
      .first<{ id: string }>();

    if (invExisting) {
      await env.DB.prepare(
        `UPDATE account_worker_inventory SET
          etag = COALESCE(?, etag),
          compatibility_date = ?,
          compatibility_flags_json = ?,
          latest_version_id = COALESCE(?, latest_version_id),
          latest_deployment_id = COALESCE(?, latest_deployment_id),
          workers_dev_url = ?,
          workers_dev_enabled = ?,
          managed_project_id = ?,
          is_deleted_remote = 0,
          external_change_detected = 0,
          last_synced_at = ?,
          updated_at = ?
        WHERE id = ?`
      )
        .bind(
          uploadResult.etag ?? null,
          compatDate,
          JSON.stringify(compatFlags),
          cfVersionId,
          cfDeploymentId,
          workersDevUrl,
          workersDevEnabled ? 1 : 0,
          job.project_id,
          completedAt,
          completedAt,
          invExisting.id
        )
        .run();
    } else {
      await env.DB.prepare(
        `INSERT INTO account_worker_inventory (
          id, organization_id, cloudflare_account_id, script_name, etag,
          compatibility_date, compatibility_flags_json, latest_version_id,
          latest_deployment_id, bindings_summary_json, handlers_json,
          modified_on_cf, workers_dev_url, workers_dev_enabled,
          is_deleted_remote, external_change_detected,
          managed_project_id, last_synced_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', '["fetch"]', ?, ?, ?, 0, 0, ?, ?, ?, ?)`
      )
        .bind(
          generateUuid(),
          job.organization_id,
          account.id,
          job.target_script_name,
          uploadResult.etag ?? null,
          compatDate,
          JSON.stringify(compatFlags),
          cfVersionId,
          cfDeploymentId,
          completedAt,
          workersDevUrl,
          workersDevEnabled ? 1 : 0,
          job.project_id,
          completedAt,
          completedAt,
          completedAt
        )
        .run();
    }

    await refreshBatchStatus(env, job.batch_id);
    return { finalStatus: 'Success' };
  } catch (err) {
    const durationMs = Date.now() - startMs;
    const completedAt = new Date().toISOString();
    const errorMsg = redactSecrets(err instanceof Error ? err.message : 'Deployment failed');
    const httpStatus = err instanceof CloudflareApiException ? err.status : 500;
    const cfCode = err instanceof CloudflareApiException && err.cfCode ? String(err.cfCode) : String(httpStatus);
    const cfRayId = err instanceof CloudflareApiException ? err.rayId ?? null : null;

    const canRetry = isRetryableError(err) && attemptNumber < job.max_attempts;

    if (canRetry) {
      const backoffSec = Math.min(30, Math.pow(2, attemptNumber) + Math.floor(Math.random() * 2));
      logsJson = appendLog(
        logsJson,
        'warn',
        `Attempt #${attemptNumber} failed (${errorMsg}). Retrying in ${backoffSec}s...`
      );

      await env.DB.prepare(
        `UPDATE deployments SET
          status = 'Retrying',
          error_code = ?,
          error_message = ?,
          duration_ms = ?,
          logs_json = ?,
          updated_at = ?
        WHERE id = ?`
      )
        .bind(cfCode, errorMsg, durationMs, logsJson, completedAt, job.id)
        .run();

      await env.DB.prepare(
        `UPDATE deployment_attempts SET
          status = 'Retrying',
          http_status = ?,
          cf_ray_id = ?,
          error_message = ?,
          duration_ms = ?,
          completed_at = ?
        WHERE id = ?`
      )
        .bind(httpStatus, cfRayId, errorMsg, durationMs, completedAt, attemptId)
        .run();

      const nextMsg: DeployQueueMessage = {
        type: 'deploy_worker',
        deploymentId: job.id,
        organizationId: job.organization_id,
        attempt: attemptNumber + 1,
      };
      if (env.DEPLOY_QUEUE) {
        await env.DEPLOY_QUEUE.send(nextMsg, { delaySeconds: backoffSec });
      } else {
        await dispatchDeploymentJob(env, nextMsg);
      }

      await refreshBatchStatus(env, job.batch_id);
      return { finalStatus: 'Retrying' };
    }

    logsJson = appendLog(logsJson, 'error', `Deployment failed permanently: ${errorMsg}`);

    await env.DB.prepare(
      `UPDATE deployments SET
        status = 'Failed',
        error_code = ?,
        error_message = ?,
        duration_ms = ?,
        logs_json = ?,
        completed_at = ?,
        updated_at = ?
      WHERE id = ?`
    )
      .bind(cfCode, errorMsg, durationMs, logsJson, completedAt, completedAt, job.id)
      .run();

    await env.DB.prepare(
      `UPDATE deployment_attempts SET
        status = 'Failed',
        http_status = ?,
        cf_ray_id = ?,
        error_message = ?,
        duration_ms = ?,
        completed_at = ?
      WHERE id = ?`
    )
      .bind(httpStatus, cfRayId, errorMsg, durationMs, completedAt, attemptId)
      .run();

    await refreshBatchStatus(env, job.batch_id);
    await dispatchAlertEvent(env, {
      organizationId: job.organization_id,
      eventType: 'deployment.failed',
      severity: 'critical',
      title: `Deployment failed: ${job.target_script_name}`,
      summary: errorMsg,
      details: {
        deploymentId: job.id,
        scriptName: job.target_script_name,
        environment: job.environment_name,
        httpStatus,
        cfCode,
      },
    });
    return { finalStatus: 'Failed' };
  }
}

export async function retryDeploymentJob(
  env: WorkerEnv,
  organizationId: string,
  deploymentId: string
): Promise<void> {
  const job = await env.DB.prepare(
    `SELECT * FROM deployments WHERE id = ? AND organization_id = ?`
  )
    .bind(deploymentId, organizationId)
    .first<{ id: string; batch_id: string; status: DeploymentStatus; logs_json: string; max_attempts: number }>();

  if (!job) {
    throw new Error('Deployment job not found');
  }
  if (job.status !== 'Failed' && job.status !== 'Cancelled') {
    throw new Error(`Cannot retry deployment in "${job.status}" state`);
  }

  const now = new Date().toISOString();
  const logsJson = appendLog(job.logs_json, 'info', 'Manual retry triggered by operator.');

  await env.DB.prepare(
    `UPDATE deployments SET
      status = 'Queued',
      attempt_count = 0,
      error_code = NULL,
      error_message = NULL,
      completed_at = NULL,
      logs_json = ?,
      updated_at = ?
    WHERE id = ?`
  )
    .bind(logsJson, now, job.id)
    .run();

  await env.DB.prepare(
    `UPDATE deployment_batches SET status = 'Running', completed_at = NULL, updated_at = ? WHERE id = ?`
  )
    .bind(now, job.batch_id)
    .run();

  await dispatchDeploymentJob(env, {
    type: 'deploy_worker',
    deploymentId: job.id,
    organizationId,
    attempt: 1,
  });
}

export async function cancelDeploymentJob(
  env: WorkerEnv,
  organizationId: string,
  deploymentId: string
): Promise<void> {
  const job = await env.DB.prepare(
    `SELECT id, batch_id, status, logs_json FROM deployments WHERE id = ? AND organization_id = ?`
  )
    .bind(deploymentId, organizationId)
    .first<{ id: string; batch_id: string; status: DeploymentStatus; logs_json: string }>();

  if (!job) {
    throw new Error('Deployment job not found');
  }
  if (!['Draft', 'Queued', 'Retrying'].includes(job.status)) {
    throw new Error(`Cannot cancel deployment already in "${job.status}" state`);
  }

  const now = new Date().toISOString();
  const logsJson = appendLog(job.logs_json, 'warn', 'Deployment cancelled before execution.');

  await env.DB.prepare(
    `UPDATE deployments SET status = 'Cancelled', logs_json = ?, completed_at = ?, updated_at = ? WHERE id = ?`
  )
    .bind(logsJson, now, now, job.id)
    .run();

  await refreshBatchStatus(env, job.batch_id);
}
