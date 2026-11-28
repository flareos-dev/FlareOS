import { decryptSecret, encryptSecret, generateSecureToken, generateUuid, redactSecrets, verifyHmacSha256Hex } from '../crypto';
import { getEncryptionKey } from '../security';
import type { WorkerEnv } from '../types';
import { dispatchAlertEvent } from './alerts';
import { createDeploymentBatch } from './deployment-engine';

export interface GitTriggerRow {
  id: string;
  organization_id: string;
  project_id: string;
  provider: string;
  repo_full_name: string;
  branch_pattern: string;
  environment_name: string;
  deploy_mode: 'create-new' | 'update-existing';
  target_account_ids_json: string;
  script_name_override: string | null;
  webhook_token: string;
  encrypted_webhook_secret: string;
  webhook_secret_iv: string;
  key_version: string;
  enabled: number;
  last_triggered_at: string | null;
  last_commit_sha: string | null;
  last_batch_id: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export function sanitizeGitTrigger(row: GitTriggerRow & { project_name?: string; project_slug?: string; delivery_count?: number }) {
  let targetAccountIds: string[] = [];
  try {
    targetAccountIds = JSON.parse(row.target_account_ids_json || '[]');
  } catch {
    targetAccountIds = [];
  }
  return {
    id: row.id,
    organizationId: row.organization_id,
    projectId: row.project_id,
    projectName: row.project_name || null,
    projectSlug: row.project_slug || null,
    provider: row.provider,
    repoFullName: row.repo_full_name,
    branchPattern: row.branch_pattern,
    environmentName: row.environment_name,
    deployMode: row.deploy_mode,
    targetAccountIds,
    scriptNameOverride: row.script_name_override,
    webhookToken: row.webhook_token,
    webhookPath: `/api/webhooks/git/${row.webhook_token}`,
    secretConfigured: Boolean(row.encrypted_webhook_secret),
    enabled: row.enabled === 1,
    lastTriggeredAt: row.last_triggered_at,
    lastCommitSha: row.last_commit_sha,
    lastBatchId: row.last_batch_id,
    deliveryCount: Number(row.delivery_count ?? 0),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function matchesBranchPattern(branch: string, patternList: string): boolean {
  const cleanBranch = branch.trim();
  const patterns = patternList
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);

  if (patterns.length === 0) return true;

  for (const pat of patterns) {
    if (pat === '*' || pat === '**' || pat === cleanBranch) {
      return true;
    }
    const escaped = pat
      .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
      .replace(/\*\*/g, '.*')
      .replace(/\*/g, '[^/]*');
    const regex = new RegExp(`^${escaped}$`);
    if (regex.test(cleanBranch)) {
      return true;
    }
  }
  return false;
}

export async function listGitTriggers(env: WorkerEnv, organizationId: string) {
  const rows = await env.DB.prepare(
    `SELECT t.*, p.name AS project_name, p.slug AS project_slug,
      (SELECT COUNT(*) FROM git_webhook_deliveries d WHERE d.trigger_id = t.id) AS delivery_count
     FROM project_git_triggers t
     JOIN worker_projects p ON p.id = t.project_id
     WHERE t.organization_id = ?
     ORDER BY t.created_at DESC`
  )
    .bind(organizationId)
    .all<GitTriggerRow & { project_name: string; project_slug: string; delivery_count: number }>();

  return rows.results.map(sanitizeGitTrigger);
}

export async function listGitDeliveries(env: WorkerEnv, organizationId: string, triggerId?: string) {
  const where = triggerId
    ? `d.organization_id = ? AND d.trigger_id = ?`
    : `d.organization_id = ?`;
  const stmt = triggerId
    ? env.DB.prepare(
        `SELECT d.*, t.repo_full_name, p.name AS project_name
         FROM git_webhook_deliveries d
         JOIN project_git_triggers t ON t.id = d.trigger_id
         JOIN worker_projects p ON p.id = t.project_id
         WHERE ${where}
         ORDER BY d.created_at DESC
         LIMIT 50`
      ).bind(organizationId, triggerId)
    : env.DB.prepare(
        `SELECT d.*, t.repo_full_name, p.name AS project_name
         FROM git_webhook_deliveries d
         JOIN project_git_triggers t ON t.id = d.trigger_id
         JOIN worker_projects p ON p.id = t.project_id
         WHERE ${where}
         ORDER BY d.created_at DESC
         LIMIT 50`
      ).bind(organizationId);

  const rows = await stmt.all<Record<string, unknown>>();
  return rows.results;
}

export async function createGitTrigger(
  env: WorkerEnv,
  params: {
    organizationId: string;
    userId: string;
    projectId: string;
    repoFullName: string;
    branchPattern: string;
    environmentName: string;
    deployMode: 'create-new' | 'update-existing';
    targetAccountIds: string[];
    scriptNameOverride?: string | null;
    webhookSecret?: string;
  }
) {
  const project = await env.DB.prepare(
    `SELECT id, name, slug FROM worker_projects WHERE id = ? AND organization_id = ?`
  )
    .bind(params.projectId, params.organizationId)
    .first<{ id: string; name: string; slug: string }>();

  if (!project) {
    throw new Error('Worker project not found in your organization');
  }

  if (params.targetAccountIds.length === 0) {
    throw new Error('Select at least one target Cloudflare account');
  }

  const placeholders = params.targetAccountIds.map(() => '?').join(',');
  const accountRows = await env.DB.prepare(
    `SELECT id FROM cloudflare_accounts WHERE organization_id = ? AND id IN (${placeholders})`
  )
    .bind(params.organizationId, ...params.targetAccountIds)
    .all<{ id: string }>();

  if (accountRows.results.length !== new Set(params.targetAccountIds).size) {
    throw new Error('One or more selected target accounts were not found');
  }

  const rawSecret = (params.webhookSecret && params.webhookSecret.trim()) || generateSecureToken(24);
  const webhookToken = generateSecureToken(20);
  const keyVersion = env.ENCRYPTION_KEY_VERSION || 'v1';
  const encrypted = await encryptSecret(rawSecret, getEncryptionKey(env), keyVersion);

  const id = generateUuid();
  const now = new Date().toISOString();

  await env.DB.prepare(
    `INSERT INTO project_git_triggers (
      id, organization_id, project_id, provider, repo_full_name, branch_pattern,
      environment_name, deploy_mode, target_account_ids_json, script_name_override,
      webhook_token, encrypted_webhook_secret, webhook_secret_iv, key_version,
      enabled, created_by, created_at, updated_at
    ) VALUES (?, ?, ?, 'github', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`
  )
    .bind(
      id,
      params.organizationId,
      params.projectId,
      params.repoFullName.trim(),
      params.branchPattern.trim() || 'main',
      params.environmentName.trim() || 'production',
      params.deployMode,
      JSON.stringify(Array.from(new Set(params.targetAccountIds))),
      params.scriptNameOverride?.trim() || null,
      webhookToken,
      encrypted.ciphertext,
      encrypted.iv,
      keyVersion,
      params.userId,
      now,
      now
    )
    .run();

  const created = await env.DB.prepare(
    `SELECT t.*, p.name AS project_name, p.slug AS project_slug, 0 AS delivery_count
     FROM project_git_triggers t
     JOIN worker_projects p ON p.id = t.project_id
     WHERE t.id = ?`
  )
    .bind(id)
    .first<GitTriggerRow & { project_name: string; project_slug: string; delivery_count: number }>();

  return {
    trigger: created ? sanitizeGitTrigger(created) : null,
    webhookSecret: rawSecret,
  };
}

export async function updateGitTrigger(
  env: WorkerEnv,
  params: {
    organizationId: string;
    triggerId: string;
    enabled?: boolean;
    branchPattern?: string;
    environmentName?: string;
    deployMode?: 'create-new' | 'update-existing';
    targetAccountIds?: string[];
    scriptNameOverride?: string | null;
    rotateSecret?: boolean;
  }
) {
  const existing = await env.DB.prepare(
    `SELECT * FROM project_git_triggers WHERE id = ? AND organization_id = ?`
  )
    .bind(params.triggerId, params.organizationId)
    .first<GitTriggerRow>();

  if (!existing) {
    throw new Error('Git trigger not found');
  }

  let newSecretPlain: string | undefined;
  let encCipher = existing.encrypted_webhook_secret;
  let encIv = existing.webhook_secret_iv;

  if (params.rotateSecret) {
    newSecretPlain = generateSecureToken(24);
    const enc = await encryptSecret(newSecretPlain, getEncryptionKey(env), env.ENCRYPTION_KEY_VERSION || 'v1');
    encCipher = enc.ciphertext;
    encIv = enc.iv;
  }

  const now = new Date().toISOString();
  await env.DB.prepare(
    `UPDATE project_git_triggers SET
      enabled = COALESCE(?, enabled),
      branch_pattern = COALESCE(?, branch_pattern),
      environment_name = COALESCE(?, environment_name),
      deploy_mode = COALESCE(?, deploy_mode),
      target_account_ids_json = COALESCE(?, target_account_ids_json),
      script_name_override = ?,
      encrypted_webhook_secret = ?,
      webhook_secret_iv = ?,
      updated_at = ?
     WHERE id = ? AND organization_id = ?`
  )
    .bind(
      params.enabled === undefined ? null : params.enabled ? 1 : 0,
      params.branchPattern?.trim() ?? null,
      params.environmentName?.trim() ?? null,
      params.deployMode ?? null,
      params.targetAccountIds ? JSON.stringify(Array.from(new Set(params.targetAccountIds))) : null,
      params.scriptNameOverride === undefined ? existing.script_name_override : params.scriptNameOverride,
      encCipher,
      encIv,
      now,
      params.triggerId,
      params.organizationId
    )
    .run();

  const updated = await env.DB.prepare(
    `SELECT t.*, p.name AS project_name, p.slug AS project_slug,
      (SELECT COUNT(*) FROM git_webhook_deliveries d WHERE d.trigger_id = t.id) AS delivery_count
     FROM project_git_triggers t
     JOIN worker_projects p ON p.id = t.project_id
     WHERE t.id = ?`
  )
    .bind(params.triggerId)
    .first<GitTriggerRow & { project_name: string; project_slug: string; delivery_count: number }>();

  return {
    trigger: updated ? sanitizeGitTrigger(updated) : null,
    webhookSecret: newSecretPlain,
  };
}

async function resolveTriggerActorUserId(env: WorkerEnv, trigger: GitTriggerRow): Promise<string> {
  if (trigger.created_by) {
    const userExists = await env.DB.prepare(`SELECT id FROM users WHERE id = ?`)
      .bind(trigger.created_by)
      .first<{ id: string }>();
    if (userExists) return userExists.id;
  }
  const member = await env.DB.prepare(
    `SELECT user_id FROM organization_members WHERE organization_id = ? ORDER BY created_at ASC LIMIT 1`
  )
    .bind(trigger.organization_id)
    .first<{ user_id: string }>();
  if (!member) {
    throw new Error('No active organization member found to attribute automated deployment');
  }
  return member.user_id;
}

async function recordGitDelivery(
  env: WorkerEnv,
  params: {
    organizationId: string;
    triggerId: string;
    deliveryId?: string | null;
    eventType: string;
    branch?: string | null;
    commitSha?: string | null;
    commitMessage?: string | null;
    pusher?: string | null;
    status: 'triggered' | 'ignored' | 'rejected' | 'failed';
    batchId?: string | null;
    errorMessage?: string | null;
  }
) {
  await env.DB.prepare(
    `INSERT INTO git_webhook_deliveries (
      id, organization_id, trigger_id, delivery_id, event_type,
      branch, commit_sha, commit_message, pusher, status, batch_id, error_message, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      generateUuid(),
      params.organizationId,
      params.triggerId,
      params.deliveryId ?? null,
      params.eventType,
      params.branch ?? null,
      params.commitSha ?? null,
      params.commitMessage ?? null,
      params.pusher ?? null,
      params.status,
      params.batchId ?? null,
      params.errorMessage ?? null,
      new Date().toISOString()
    )
    .run();
}

export async function processGithubWebhook(
  env: WorkerEnv,
  params: {
    webhookToken: string;
    rawBody: string;
    signatureHeader?: string;
    eventType?: string;
    deliveryId?: string;
  }
): Promise<{
  httpStatus: number;
  body: Record<string, unknown>;
}> {
  const trigger = await env.DB.prepare(
    `SELECT * FROM project_git_triggers WHERE webhook_token = ?`
  )
    .bind(params.webhookToken)
    .first<GitTriggerRow>();

  if (!trigger) {
    return { httpStatus: 404, body: { error: 'Git webhook trigger not found' } };
  }

  const eventType = params.eventType || 'push';

  // Verify HMAC-SHA256 signature BEFORE parsing or accepting payload
  const secret = await decryptSecret(
    trigger.encrypted_webhook_secret,
    trigger.webhook_secret_iv,
    getEncryptionKey(env)
  );

  const signatureValid = Boolean(
    params.signatureHeader && (await verifyHmacSha256Hex(secret, params.rawBody, params.signatureHeader))
  );

  if (!signatureValid) {
    await recordGitDelivery(env, {
      organizationId: trigger.organization_id,
      triggerId: trigger.id,
      deliveryId: params.deliveryId,
      eventType,
      status: 'rejected',
      errorMessage: 'Invalid or missing X-Hub-Signature-256 header',
    });
    return { httpStatus: 401, body: { error: 'Invalid webhook signature' } };
  }

  let payload: Record<string, unknown> = {};
  try {
    payload = JSON.parse(params.rawBody || '{}');
  } catch {
    await recordGitDelivery(env, {
      organizationId: trigger.organization_id,
      triggerId: trigger.id,
      deliveryId: params.deliveryId,
      eventType,
      status: 'failed',
      errorMessage: 'Malformed JSON webhook payload',
    });
    return { httpStatus: 400, body: { error: 'Malformed JSON payload' } };
  }

  if (eventType === 'ping') {
    await recordGitDelivery(env, {
      organizationId: trigger.organization_id,
      triggerId: trigger.id,
      deliveryId: params.deliveryId,
      eventType: 'ping',
      status: 'ignored',
      commitMessage: typeof payload.zen === 'string' ? payload.zen : 'GitHub ping acknowledged',
    });
    return { httpStatus: 200, body: { ok: true, status: 'ignored', event: 'ping' } };
  }

  if (trigger.enabled !== 1) {
    await recordGitDelivery(env, {
      organizationId: trigger.organization_id,
      triggerId: trigger.id,
      deliveryId: params.deliveryId,
      eventType,
      status: 'ignored',
      errorMessage: 'Git trigger is paused',
    });
    return { httpStatus: 200, body: { ok: true, status: 'ignored', reason: 'Trigger disabled' } };
  }

  const ref = typeof payload.ref === 'string' ? payload.ref : '';
  const branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref || 'main';
  const commitSha = typeof payload.after === 'string' ? payload.after : null;
  const headCommit = (payload.head_commit && typeof payload.head_commit === 'object'
    ? payload.head_commit
    : {}) as Record<string, unknown>;
  const commitMessage = typeof headCommit.message === 'string' ? headCommit.message.slice(0, 200) : null;
  const pusherObj = (payload.pusher && typeof payload.pusher === 'object'
    ? payload.pusher
    : {}) as Record<string, unknown>;
  const pusher = typeof pusherObj.name === 'string' ? pusherObj.name : null;

  if (!matchesBranchPattern(branch, trigger.branch_pattern)) {
    await recordGitDelivery(env, {
      organizationId: trigger.organization_id,
      triggerId: trigger.id,
      deliveryId: params.deliveryId,
      eventType,
      branch,
      commitSha,
      commitMessage,
      pusher,
      status: 'ignored',
      errorMessage: `Branch "${branch}" did not match "${trigger.branch_pattern}"`,
    });
    return {
      httpStatus: 200,
      body: { ok: true, status: 'ignored', branch, pattern: trigger.branch_pattern },
    };
  }

  return executeGitTriggerDeployment(env, trigger, {
    deliveryId: params.deliveryId,
    eventType,
    branch,
    commitSha,
    commitMessage,
    pusher,
  });
}

export async function executeGitTriggerDeployment(
  env: WorkerEnv,
  trigger: GitTriggerRow,
  meta: {
    deliveryId?: string | null;
    eventType: string;
    branch: string;
    commitSha?: string | null;
    commitMessage?: string | null;
    pusher?: string | null;
    overrideUserId?: string;
  }
): Promise<{ httpStatus: number; body: Record<string, unknown> }> {
  let targetAccountIds: string[] = [];
  try {
    targetAccountIds = JSON.parse(trigger.target_account_ids_json || '[]');
  } catch {
    targetAccountIds = [];
  }

  if (targetAccountIds.length === 0) {
    await recordGitDelivery(env, {
      organizationId: trigger.organization_id,
      triggerId: trigger.id,
      deliveryId: meta.deliveryId,
      eventType: meta.eventType,
      branch: meta.branch,
      commitSha: meta.commitSha,
      commitMessage: meta.commitMessage,
      pusher: meta.pusher,
      status: 'failed',
      errorMessage: 'No target Cloudflare accounts configured on trigger',
    });
    return { httpStatus: 400, body: { error: 'No target Cloudflare accounts configured on trigger' } };
  }

  const project = await env.DB.prepare(
    `SELECT id, name, slug FROM worker_projects WHERE id = ? AND organization_id = ?`
  )
    .bind(trigger.project_id, trigger.organization_id)
    .first<{ id: string; name: string; slug: string }>();

  if (!project) {
    return { httpStatus: 404, body: { error: 'Linked worker project no longer exists' } };
  }

  const targetScriptName = trigger.script_name_override || project.slug;
  const actorUserId = meta.overrideUserId || (await resolveTriggerActorUserId(env, trigger));
  const shortSha = meta.commitSha ? meta.commitSha.slice(0, 7) : 'manual';

  try {
    const batch = await createDeploymentBatch(env, {
      organizationId: trigger.organization_id,
      userId: actorUserId,
      projectId: trigger.project_id,
      environmentName: trigger.environment_name,
      mode: trigger.deploy_mode,
      commitMessage: `[Git ${meta.branch}@${shortSha}] ${meta.commitMessage || trigger.repo_full_name}`,
      targets: targetAccountIds.map((accountId) => ({
        cloudflareAccountId: accountId,
        targetScriptName,
      })),
    });

    const now = new Date().toISOString();
    await env.DB.prepare(
      `UPDATE project_git_triggers SET
        last_triggered_at = ?,
        last_commit_sha = ?,
        last_batch_id = ?,
        updated_at = ?
       WHERE id = ?`
    )
      .bind(now, meta.commitSha ?? null, batch.batchId, now, trigger.id)
      .run();

    await recordGitDelivery(env, {
      organizationId: trigger.organization_id,
      triggerId: trigger.id,
      deliveryId: meta.deliveryId,
      eventType: meta.eventType,
      branch: meta.branch,
      commitSha: meta.commitSha,
      commitMessage: meta.commitMessage,
      pusher: meta.pusher,
      status: 'triggered',
      batchId: batch.batchId,
    });

    await dispatchAlertEvent(env, {
      organizationId: trigger.organization_id,
      eventType: 'git.deploy_triggered',
      severity: 'info',
      title: `Git Auto-Deploy: ${project.name}`,
      summary: `Push to ${trigger.repo_full_name} (${meta.branch}@${shortSha}) launched ${batch.deploymentIds.length} deployment job(s).`,
      details: {
        project: project.name,
        repo: trigger.repo_full_name,
        branch: meta.branch,
        batchId: batch.batchId,
      },
    });

    return {
      httpStatus: 202,
      body: {
        ok: true,
        status: 'triggered',
        batchId: batch.batchId,
        deploymentIds: batch.deploymentIds,
        revisionId: batch.revisionId,
      },
    };
  } catch (err) {
    const msg = redactSecrets(err instanceof Error ? err.message : 'Git auto-deploy failed');
    await recordGitDelivery(env, {
      organizationId: trigger.organization_id,
      triggerId: trigger.id,
      deliveryId: meta.deliveryId,
      eventType: meta.eventType,
      branch: meta.branch,
      commitSha: meta.commitSha,
      commitMessage: meta.commitMessage,
      pusher: meta.pusher,
      status: 'failed',
      errorMessage: msg,
    });
    return { httpStatus: 400, body: { error: msg } };
  }
}
