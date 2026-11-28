import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  Ban,
  CheckSquare,
  Download,
  GitMerge,
  Play,
  RefreshCw,
  RotateCcw,
  Square,
  Terminal,
  X,
} from 'lucide-react';
import { apiFetch, formatDateTime } from '../lib/api';
import type {
  CanaryRollout,
  CloudflareAccount,
  DeploymentBatch,
  DeploymentJob,
  ProxyMapping,
  Role,
  WorkerProject,
} from '../types/api';
import { StatusIndicator } from './StatusIndicator';

interface DeploymentsViewProps {
  projects: WorkerProject[];
  accounts: CloudflareAccount[];
  deployments: DeploymentJob[];
  batches: DeploymentBatch[];
  userRole: Role;
  preselectedProjectId?: string | null;
  onRefresh: () => Promise<void>;
}

export function DeploymentsView({
  projects,
  accounts,
  deployments,
  batches,
  userRole,
  preselectedProjectId,
  onRefresh,
}: DeploymentsViewProps) {
  const connectedAccounts = accounts.filter((a) => a.status === 'connected');
  const [projectId, setProjectId] = useState(preselectedProjectId || projects[0]?.id || '');
  const [environmentName, setEnvironmentName] = useState('production');
  const [mode, setMode] = useState<'create-new' | 'update-existing'>('update-existing');
  const [commitMessage, setCommitMessage] = useState('');
  const [selectedAccounts, setSelectedAccounts] = useState<Set<string>>(new Set());
  const [scriptOverrides, setScriptOverrides] = useState<Record<string, string>>({});
  const [launching, setLaunching] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

  const [section, setSection] = useState<'bulk' | 'canary'>('bulk');
  const [activeBatchFilter, setActiveBatchFilter] = useState<string>('');
  const [inspectJob, setInspectJob] = useState<DeploymentJob | null>(null);

  // Canary rollouts state
  const [canaries, setCanaries] = useState<CanaryRollout[]>([]);
  const [proxyMappings, setProxyMappings] = useState<ProxyMapping[]>([]);
  const [canaryAccountId, setCanaryAccountId] = useState(connectedAccounts[0]?.id || '');
  const [canaryScriptName, setCanaryScriptName] = useState(projects[0]?.slug || '');
  const [canaryVersions, setCanaryVersions] = useState<Array<{ versionId: string; number?: number; createdOn?: string; source: string }>>([]);
  const [stableVersionId, setStableVersionId] = useState('');
  const [canaryVersionId, setCanaryVersionId] = useState('');
  const [canaryPercentage, setCanaryPercentage] = useState(10);
  const [autoRollbackEnabled, setAutoRollbackEnabled] = useState(true);
  const [errorThresholdPercent, setErrorThresholdPercent] = useState(5);
  const [linkedProxyId, setLinkedProxyId] = useState('');
  const [canaryBusy, setCanaryBusy] = useState(false);
  const [splitDrafts, setSplitDrafts] = useState<Record<string, number>>({});

  const canDeploy = userRole !== 'viewer';

  const loadCanaryData = useCallback(async () => {
    try {
      const [cRes, pRes] = await Promise.all([
        apiFetch<{ rollouts: CanaryRollout[] }>('/api/canary/rollouts'),
        apiFetch<{ mappings: ProxyMapping[] }>('/api/proxy/mappings').catch(() => ({ mappings: [] })),
      ]);
      setCanaries(cRes.rollouts);
      setProxyMappings(pRes.mappings || []);
    } catch {
      // Ignore if canary table empty
    }
  }, []);

  useEffect(() => {
    if (section === 'canary') {
      loadCanaryData();
    }
  }, [section, loadCanaryData]);

  useEffect(() => {
    if (!canaryAccountId && connectedAccounts.length > 0) {
      setCanaryAccountId(connectedAccounts[0].id);
    }
  }, [connectedAccounts, canaryAccountId]);

  const handleLoadVersions = async () => {
    if (!canaryAccountId || !canaryScriptName.trim()) return;
    setCanaryBusy(true);
    setFeedback(null);
    try {
      const res = await apiFetch<{
        versions: Array<{ versionId: string; number?: number; createdOn?: string; source: string }>;
      }>(
        `/api/canary/versions?accountId=${encodeURIComponent(canaryAccountId)}&scriptName=${encodeURIComponent(
          canaryScriptName.trim()
        )}`
      );
      setCanaryVersions(res.versions);
      if (res.versions.length >= 2) {
        setCanaryVersionId(res.versions[0].versionId);
        setStableVersionId(res.versions[1].versionId);
      } else if (res.versions.length === 1) {
        setStableVersionId(res.versions[0].versionId);
      }
    } catch (err) {
      setFeedback({ type: 'error', message: err instanceof Error ? err.message : 'Failed to fetch versions' });
    } finally {
      setCanaryBusy(false);
    }
  };

  const handleStartCanary = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canaryAccountId || !canaryScriptName.trim() || !stableVersionId.trim() || !canaryVersionId.trim()) return;
    setCanaryBusy(true);
    setFeedback(null);
    try {
      await apiFetch('/api/canary/rollouts', {
        method: 'POST',
        body: JSON.stringify({
          cloudflareAccountId: canaryAccountId,
          scriptName: canaryScriptName.trim(),
          stableVersionId: stableVersionId.trim(),
          canaryVersionId: canaryVersionId.trim(),
          canaryPercentage,
          autoRollbackEnabled,
          errorThresholdPercent,
          linkedProxyMappingId: linkedProxyId || null,
        }),
      });
      setFeedback({
        type: 'success',
        message: `Canary rollout launched on ${canaryScriptName.trim()} (${100 - canaryPercentage}% stable / ${canaryPercentage}% canary).`,
      });
      await loadCanaryData();
    } catch (err) {
      setFeedback({ type: 'error', message: err instanceof Error ? err.message : 'Failed to start canary rollout' });
    } finally {
      setCanaryBusy(false);
    }
  };

  const handleCanaryAction = async (
    rolloutId: string,
    action: 'split' | 'promote' | 'rollback',
    pct?: number
  ) => {
    setCanaryBusy(true);
    setFeedback(null);
    try {
      await apiFetch(`/api/canary/rollouts/${rolloutId}`, {
        method: 'PATCH',
        body: JSON.stringify({
          action,
          canaryPercentage: pct,
        }),
      });
      setFeedback({
        type: 'success',
        message:
          action === 'promote'
            ? 'Canary promoted to 100% traffic.'
            : action === 'rollback'
            ? 'Canary rolled back 100% to stable version.'
            : `Updated canary traffic split to ${pct}%.`,
      });
      await loadCanaryData();
    } catch (err) {
      setFeedback({ type: 'error', message: err instanceof Error ? err.message : 'Canary action failed' });
    } finally {
      setCanaryBusy(false);
    }
  };

  const handleEvaluateCanary = async (rolloutId: string) => {
    setCanaryBusy(true);
    setFeedback(null);
    try {
      const res = await apiFetch<{
        errorRatePercent: number;
        totalRequests: number;
        autoRolledBack: boolean;
        reason?: string;
      }>(`/api/canary/rollouts/${rolloutId}/evaluate`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      setFeedback({
        type: res.autoRolledBack ? 'error' : 'success',
        message: res.autoRolledBack
          ? res.reason || 'Auto-rollback triggered.'
          : `Health check passed: ${res.errorRatePercent}% error rate across ${res.totalRequests} request(s).`,
      });
      await loadCanaryData();
    } catch (err) {
      setFeedback({ type: 'error', message: err instanceof Error ? err.message : 'Health evaluation failed' });
    } finally {
      setCanaryBusy(false);
    }
  };

  useEffect(() => {
    if (preselectedProjectId) setProjectId(preselectedProjectId);
    else if (!projectId && projects.length > 0) setProjectId(projects[0].id);
  }, [preselectedProjectId, projects]);

  const selectedProject = projects.find((p) => p.id === projectId);
  const defaultScriptName = selectedProject?.slug || 'worker-script';

  // Poll every 2.5s while any job is in an active state
  const hasActiveJobs = deployments.some((d) =>
    ['Draft', 'Queued', 'Validating', 'Running', 'Retrying'].includes(d.status)
  );
  useEffect(() => {
    if (!hasActiveJobs) return;
    const timer = setInterval(() => {
      onRefresh();
    }, 2500);
    return () => clearInterval(timer);
  }, [hasActiveJobs, onRefresh]);

  const toggleAccount = (id: string) => {
    setSelectedAccounts((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const selectAllConnected = () => {
    if (selectedAccounts.size === connectedAccounts.length) {
      setSelectedAccounts(new Set());
    } else {
      setSelectedAccounts(new Set(connectedAccounts.map((a) => a.id)));
    }
  };

  const handleLaunchBatch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!projectId || selectedAccounts.size === 0) return;

    setLaunching(true);
    setFeedback(null);

    try {
      // Validate project source first
      const val = await apiFetch<{ valid: boolean; errors: string[] }>(
        `/api/projects/${projectId}/validate`,
        { method: 'POST' }
      );
      if (!val.valid) {
        setFeedback({ type: 'error', message: `Source validation failed: ${val.errors.join(' ')}` });
        setLaunching(false);
        return;
      }

      const targets = Array.from(selectedAccounts).map((acctId) => ({
        cloudflareAccountId: acctId,
        targetScriptName: (scriptOverrides[acctId] || defaultScriptName).trim().toLowerCase(),
      }));

      const res = await apiFetch<{ batchId: string; deploymentIds: string[] }>('/api/deployments', {
        method: 'POST',
        body: JSON.stringify({
          projectId,
          environmentName: environmentName.trim() || 'production',
          mode,
          commitMessage: commitMessage.trim() || undefined,
          targets,
        }),
      });

      setActiveBatchFilter(res.batchId);
      setCommitMessage('');
      setFeedback({
        type: 'success',
        message: `Batch queued with ${res.deploymentIds.length} independent account deployment job(s).`,
      });
      await onRefresh();
    } catch (err) {
      setFeedback({ type: 'error', message: err instanceof Error ? err.message : 'Failed to launch deployment' });
    } finally {
      setLaunching(false);
    }
  };

  const handleRetry = async (jobId: string) => {
    await apiFetch(`/api/deployments/${jobId}/retry`, { method: 'POST' });
    await onRefresh();
  };

  const handleCancel = async (jobId: string) => {
    await apiFetch(`/api/deployments/${jobId}/cancel`, { method: 'POST' });
    await onRefresh();
  };

  const handleInspectLogs = async (job: DeploymentJob) => {
    const res = await apiFetch<{ deployment: DeploymentJob }>(`/api/deployments/${job.id}`);
    setInspectJob(res.deployment);
  };

  const visibleJobs = activeBatchFilter
    ? deployments.filter((d) => d.batch_id === activeBatchFilter)
    : deployments;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-slate-900 dark:text-white">
            {section === 'bulk' ? 'Bulk Deployment Engine' : 'Gradual Canary Rollouts'}
          </h1>
          <p className="text-sm text-slate-500 dark:text-slate-400">
            {section === 'bulk'
              ? 'Deploy one Worker project to 1 or 100+ Cloudflare accounts simultaneously with isolated per-account queues.'
              : 'Split live traffic percentages between stable and canary Worker versions with automated error-rate rollback.'}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <div className="inline-flex rounded-md border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-0.5 text-xs font-medium">
            <button
              type="button"
              onClick={() => setSection('bulk')}
              className={`px-3 py-1.5 rounded ${
                section === 'bulk'
                  ? 'bg-orange-600 text-white'
                  : 'text-slate-600 dark:text-slate-300 hover:text-slate-900'
              }`}
            >
              Bulk Deployments
            </button>
            <button
              type="button"
              onClick={() => setSection('canary')}
              className={`px-3 py-1.5 rounded ${
                section === 'canary'
                  ? 'bg-orange-600 text-white'
                  : 'text-slate-600 dark:text-slate-300 hover:text-slate-900'
              }`}
            >
              Canary Rollouts
            </button>
          </div>
          <button
            type="button"
            onClick={() => (section === 'bulk' ? onRefresh() : loadCanaryData())}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${hasActiveJobs ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {feedback && (
        <div
          className={`p-3.5 rounded-md border text-xs flex items-center justify-between ${
            feedback.type === 'success'
              ? 'border-emerald-200 dark:border-emerald-900/60 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-800 dark:text-emerald-300'
              : 'border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/40 text-red-800 dark:text-red-300'
          }`}
        >
          <span>{feedback.message}</span>
          <button type="button" onClick={() => setFeedback(null)}>
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {section === 'canary' ? (
        <div className="space-y-6">
          {canDeploy && (
            <form
              onSubmit={handleStartCanary}
              className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-5 space-y-4 text-xs"
            >
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2">
                  <GitMerge className="w-4 h-4 text-orange-600" />
                  <span>Launch Percentage Canary Rollout</span>
                </h2>
                <button
                  type="button"
                  onClick={handleLoadVersions}
                  disabled={canaryBusy || !canaryAccountId || !canaryScriptName.trim()}
                  className="px-3 py-1.5 rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50"
                >
                  Load Cloudflare Versions
                </button>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                <div>
                  <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Cloudflare Account
                  </label>
                  <select
                    required
                    value={canaryAccountId}
                    onChange={(e) => setCanaryAccountId(e.target.value)}
                    className="w-full px-3 py-2 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                  >
                    {connectedAccounts.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.accountName}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Worker Script Name
                  </label>
                  <input
                    type="text"
                    required
                    value={canaryScriptName}
                    onChange={(e) => setCanaryScriptName(e.target.value)}
                    placeholder="api-worker"
                    className="w-full px-3 py-2 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 font-mono"
                  />
                </div>

                <div>
                  <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Initial Canary Traffic ({canaryPercentage}%)
                  </label>
                  <input
                    type="range"
                    min={1}
                    max={99}
                    value={canaryPercentage}
                    onChange={(e) => setCanaryPercentage(Number(e.target.value))}
                    className="w-full accent-orange-600 mt-2"
                  />
                </div>

                <div>
                  <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Stable Version ID ({100 - canaryPercentage}%)
                  </label>
                  {canaryVersions.length > 0 ? (
                    <select
                      value={stableVersionId}
                      onChange={(e) => setStableVersionId(e.target.value)}
                      className="w-full px-3 py-2 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 font-mono"
                    >
                      {canaryVersions.map((v) => (
                        <option key={v.versionId} value={v.versionId}>
                          {v.versionId.slice(0, 12)} {v.number ? `(rev #${v.number})` : ''}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      type="text"
                      required
                      value={stableVersionId}
                      onChange={(e) => setStableVersionId(e.target.value)}
                      placeholder="UUID of stable Worker version"
                      className="w-full px-3 py-2 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 font-mono"
                    />
                  )}
                </div>

                <div>
                  <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Canary Version ID ({canaryPercentage}%)
                  </label>
                  {canaryVersions.length > 0 ? (
                    <select
                      value={canaryVersionId}
                      onChange={(e) => setCanaryVersionId(e.target.value)}
                      className="w-full px-3 py-2 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 font-mono"
                    >
                      {canaryVersions.map((v) => (
                        <option key={v.versionId} value={v.versionId}>
                          {v.versionId.slice(0, 12)} {v.number ? `(rev #${v.number})` : ''}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      type="text"
                      required
                      value={canaryVersionId}
                      onChange={(e) => setCanaryVersionId(e.target.value)}
                      placeholder="UUID of new canary version"
                      className="w-full px-3 py-2 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 font-mono"
                    />
                  )}
                </div>

                <div>
                  <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Linked Proxy Mapping (Optional)
                  </label>
                  <select
                    value={linkedProxyId}
                    onChange={(e) => setLinkedProxyId(e.target.value)}
                    className="w-full px-3 py-2 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                  >
                    <option value="">Use Cloudflare Edge Analytics</option>
                    {proxyMappings.map((pm) => (
                      <option key={pm.id} value={pm.id}>
                        {pm.public_hostname} ({pm.secondary_worker_script_name})
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-4 pt-2 border-t border-slate-200 dark:border-slate-800">
                <div className="flex flex-wrap items-center gap-4">
                  <label className="inline-flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={autoRollbackEnabled}
                      onChange={(e) => setAutoRollbackEnabled(e.target.checked)}
                    />
                    <span>Enable automated rollback when 5xx error rate exceeds</span>
                  </label>
                  <input
                    type="number"
                    min={0.5}
                    max={100}
                    step={0.5}
                    value={errorThresholdPercent}
                    onChange={(e) => setErrorThresholdPercent(Number(e.target.value))}
                    className="w-20 px-2 py-1 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 font-mono"
                  />
                  <span>%</span>
                </div>
                <button
                  type="submit"
                  disabled={canaryBusy || !stableVersionId || !canaryVersionId}
                  className="px-4 py-2 rounded-md bg-orange-600 text-white font-medium hover:bg-orange-500 disabled:opacity-50"
                >
                  {canaryBusy ? 'Applying Split...' : 'Start Canary Rollout'}
                </button>
              </div>
            </form>
          )}

          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
              <h3 className="text-sm font-semibold text-slate-900 dark:text-white">Active & Historical Canary Rollouts</h3>
              <span className="text-xs font-mono tabular-nums text-slate-500">{canaries.length} rollout(s)</span>
            </div>
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500">
                  <th className="py-2.5 px-4 font-medium">Account / Script</th>
                  <th className="py-2.5 px-4 font-medium">Versions (Stable → Canary)</th>
                  <th className="py-2.5 px-4 font-medium">Traffic Split</th>
                  <th className="py-2.5 px-4 font-medium">Status</th>
                  <th className="py-2.5 px-4 font-medium text-right">Controls</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {canaries.length === 0 && (
                  <tr>
                    <td colSpan={5} className="py-8 text-center text-slate-500">
                      No canary rollouts launched yet.
                    </td>
                  </tr>
                )}
                {canaries.map((c) => {
                  const draftPct = splitDrafts[c.id] ?? c.canary_percentage;
                  return (
                    <tr key={c.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                      <td className="py-3 px-4">
                        <div className="font-mono font-medium text-slate-900 dark:text-white">{c.script_name}</div>
                        <div className="text-[11px] text-slate-500">{c.account_name}</div>
                      </td>
                      <td className="py-3 px-4 font-mono text-[11px] text-slate-600 dark:text-slate-300">
                        <div>stable: {c.stable_version_id.slice(0, 12)}</div>
                        <div>canary: {c.canary_version_id.slice(0, 12)}</div>
                      </td>
                      <td className="py-3 px-4 font-mono tabular-nums">
                        <div>
                          {100 - c.canary_percentage}% stable · {c.canary_percentage}% canary
                        </div>
                        {c.status === 'active' && canDeploy && (
                          <div className="flex items-center gap-2 mt-1">
                            <input
                              type="range"
                              min={1}
                              max={99}
                              value={draftPct}
                              onChange={(e) =>
                                setSplitDrafts((prev) => ({ ...prev, [c.id]: Number(e.target.value) }))
                              }
                              className="w-24 accent-orange-600"
                            />
                            <button
                              type="button"
                              onClick={() => handleCanaryAction(c.id, 'split', draftPct)}
                              disabled={canaryBusy}
                              className="px-2 py-0.5 rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
                            >
                              Set {draftPct}%
                            </button>
                          </div>
                        )}
                      </td>
                      <td className="py-3 px-4">
                        <StatusIndicator status={c.status} />
                        {c.rollback_reason && (
                          <div className="text-[11px] text-red-500 mt-0.5 max-w-xs">{c.rollback_reason}</div>
                        )}
                      </td>
                      <td className="py-3 px-4 text-right space-x-1.5">
                        {c.status === 'active' && canDeploy && (
                          <>
                            <button
                              type="button"
                              onClick={() => handleEvaluateCanary(c.id)}
                              disabled={canaryBusy}
                              className="inline-flex items-center gap-1 px-2 py-1 rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
                              title="Evaluate error rate vs threshold"
                            >
                              <Activity className="w-3 h-3" />
                              <span>Check Health</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => handleCanaryAction(c.id, 'promote')}
                              disabled={canaryBusy}
                              className="inline-flex items-center gap-1 px-2 py-1 rounded bg-emerald-600 text-white hover:bg-emerald-500"
                            >
                              <span>Promote 100%</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => handleCanaryAction(c.id, 'rollback')}
                              disabled={canaryBusy}
                              className="inline-flex items-center gap-1 px-2 py-1 rounded border border-red-300 dark:border-red-900 text-red-600 hover:bg-red-50 dark:hover:bg-red-950/30"
                            >
                              <RotateCcw className="w-3 h-3" />
                              <span>Rollback</span>
                            </button>
                          </>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      ) : (
        <>
      {/* Deployment Launcher */}
      {canDeploy && (
        <form
          onSubmit={handleLaunchBatch}
          className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-5 space-y-5"
        >
          <div className="grid grid-cols-1 md:grid-cols-4 gap-4 text-xs">
            <div>
              <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                1. Worker Project
              </label>
              <select
                required
                value={projectId}
                onChange={(e) => setProjectId(e.target.value)}
                className="w-full px-3 py-2 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
              >
                {projects.length === 0 && <option value="">No projects available</option>}
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                2. Deployment Mode
              </label>
              <select
                value={mode}
                onChange={(e) => setMode(e.target.value as 'create-new' | 'update-existing')}
                className="w-full px-3 py-2 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
              >
                <option value="update-existing">Update Existing (or Create)</option>
                <option value="create-new">Create New Only (Fail if exists)</option>
              </select>
            </div>

            <div>
              <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                3. Environment Config
              </label>
              <input
                type="text"
                value={environmentName}
                onChange={(e) => setEnvironmentName(e.target.value)}
                placeholder="production"
                className="w-full px-3 py-2 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
              />
            </div>

            <div>
              <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                4. Release Note
              </label>
              <input
                type="text"
                value={commitMessage}
                onChange={(e) => setCommitMessage(e.target.value)}
                placeholder="Release v1.4 edge patch"
                className="w-full px-3 py-2 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
              />
            </div>
          </div>

          {/* Target Account Selection & Script Overrides */}
          <div className="space-y-2.5">
            <div className="flex items-center justify-between text-xs">
              <span className="font-medium text-slate-700 dark:text-slate-300">
                5. Target Cloudflare Accounts ({selectedAccounts.size} of {connectedAccounts.length} selected)
              </span>
              {connectedAccounts.length > 0 && (
                <button
                  type="button"
                  onClick={selectAllConnected}
                  className="text-orange-600 dark:text-orange-400 font-medium hover:underline"
                >
                  {selectedAccounts.size === connectedAccounts.length
                    ? 'Deselect All'
                    : 'Select All Connected Accounts'}
                </button>
              )}
            </div>

            {connectedAccounts.length === 0 ? (
              <div className="p-4 rounded-md border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 text-xs text-slate-500">
                No connected Cloudflare accounts available. Connect at least one account before deploying.
              </div>
            ) : (
              <div className="border border-slate-200 dark:border-slate-800 rounded-md divide-y divide-slate-100 dark:divide-slate-800 max-h-60 overflow-y-auto">
                {connectedAccounts.map((acct) => {
                  const checked = selectedAccounts.has(acct.id);
                  return (
                    <div
                      key={acct.id}
                      className="px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-3 text-xs hover:bg-slate-50 dark:hover:bg-slate-800/40"
                    >
                      <button
                        type="button"
                        onClick={() => toggleAccount(acct.id)}
                        className="flex items-center gap-2.5 text-left"
                      >
                        {checked ? (
                          <CheckSquare className="w-4 h-4 text-orange-600 shrink-0" />
                        ) : (
                          <Square className="w-4 h-4 text-slate-400 shrink-0" />
                        )}
                        <div>
                          <div className="font-medium text-slate-900 dark:text-white">
                            {acct.accountName}
                          </div>
                          <div className="font-mono text-[11px] text-slate-500">{acct.cfAccountId}</div>
                        </div>
                      </button>

                      <div className="flex items-center gap-2">
                        <span className="text-[11px] text-slate-500">Target Script:</span>
                        <input
                          type="text"
                          value={scriptOverrides[acct.id] ?? defaultScriptName}
                          onChange={(e) =>
                            setScriptOverrides((prev) => ({ ...prev, [acct.id]: e.target.value }))
                          }
                          pattern="[a-z0-9-]+"
                          className="w-48 px-2.5 py-1 font-mono text-xs rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <div className="flex items-center justify-end gap-3 pt-2">
            <button
              type="submit"
              disabled={launching || !projectId || selectedAccounts.size === 0}
              className="inline-flex items-center gap-2 px-5 py-2.5 text-xs font-medium rounded-md bg-orange-600 hover:bg-orange-700 text-white disabled:opacity-50 transition-colors"
            >
              <Play className="w-3.5 h-3.5" />
              <span>
                {launching
                  ? 'Validating & Queuing...'
                  : `Deploy to ${selectedAccounts.size} Account(s)`}
              </span>
            </button>
          </div>
        </form>
      )}

      {/* Batch Filter & Export Bar */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3 text-xs">
            <span className="font-semibold text-slate-900 dark:text-white">Deployment Jobs</span>
            <select
              value={activeBatchFilter}
              onChange={(e) => setActiveBatchFilter(e.target.value)}
              className="px-2.5 py-1.5 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
            >
              <option value="">All Recent Batches</option>
              {batches.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.project_name} ({b.succeeded_jobs}/{b.total_jobs} ok) · {b.status}
                </option>
              ))}
            </select>
          </div>

          {activeBatchFilter && (
            <div className="flex items-center gap-2 text-xs">
              <a
                href={`/api/deployments/batches/${activeBatchFilter}/export?format=csv`}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Export CSV</span>
              </a>
              <a
                href={`/api/deployments/batches/${activeBatchFilter}/export?format=json`}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Export JSON</span>
              </a>
            </div>
          )}
        </div>

        {visibleJobs.length === 0 ? (
          <div className="p-10 text-center text-xs text-slate-500">
            No deployment jobs yet. Select a project and target Cloudflare accounts above to start a batch.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400">
                  <th className="py-2.5 px-4">Target Account</th>
                  <th className="py-2.5 px-4">Script / Project</th>
                  <th className="py-2.5 px-4">Mode</th>
                  <th className="py-2.5 px-4">State</th>
                  <th className="py-2.5 px-4">Attempts</th>
                  <th className="py-2.5 px-4 text-right">Duration</th>
                  <th className="py-2.5 px-4 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
                {visibleJobs.map((job) => (
                  <tr key={job.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                    <td className="py-3 px-4">
                      <div className="font-medium text-slate-900 dark:text-white">{job.account_name}</div>
                      <div className="font-mono text-[11px] text-slate-400">{job.cf_account_id}</div>
                    </td>
                    <td className="py-3 px-4">
                      <div className="font-mono font-medium text-slate-900 dark:text-white">
                        {job.target_script_name}
                      </div>
                      <div className="text-slate-500">
                        {job.project_name} · {job.environment_name}
                      </div>
                    </td>
                    <td className="py-3 px-4 font-mono text-slate-600 dark:text-slate-400">{job.mode}</td>
                    <td className="py-3 px-4">
                      <StatusIndicator status={job.status} />
                      {job.error_message && (
                        <div className="text-[11px] text-red-600 dark:text-red-400 mt-0.5 max-w-xs truncate">
                          {job.error_message}
                        </div>
                      )}
                    </td>
                    <td className="py-3 px-4 font-mono tabular-nums text-slate-600 dark:text-slate-300">
                      {job.attempt_count}/{job.max_attempts}
                    </td>
                    <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-500">
                      {job.duration_ms ? `${job.duration_ms} ms` : '—'}
                    </td>
                    <td className="py-3 px-4">
                      <div className="flex items-center justify-end gap-1.5">
                        <button
                          type="button"
                          onClick={() => handleInspectLogs(job)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
                        >
                          <Terminal className="w-3 h-3" />
                          <span>Logs</span>
                        </button>
                        {canDeploy && (job.status === 'Failed' || job.status === 'Cancelled') && (
                          <button
                            type="button"
                            onClick={() => handleRetry(job.id)}
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-orange-200 dark:border-orange-900 text-orange-700 dark:text-orange-400 hover:bg-orange-50 dark:hover:bg-orange-950/40"
                          >
                            <RotateCcw className="w-3 h-3" />
                            <span>Retry</span>
                          </button>
                        )}
                        {canDeploy && ['Draft', 'Queued', 'Retrying'].includes(job.status) && (
                          <button
                            type="button"
                            onClick={() => handleCancel(job.id)}
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-slate-200 dark:border-slate-700 text-slate-600 hover:text-red-600"
                          >
                            <Ban className="w-3 h-3" />
                            <span>Cancel</span>
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Job Logs Modal */}
      {inspectJob && (
        <div className="fixed inset-0 z-50 bg-slate-950/60 flex items-center justify-center p-4">
          <div className="w-full max-w-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
              <div>
                <h3 className="text-sm font-semibold font-mono">{inspectJob.target_script_name}</h3>
                <p className="text-xs text-slate-500">
                  {inspectJob.account_name} · Version {inspectJob.cf_version_id || 'Pending'}
                </p>
              </div>
              <button type="button" onClick={() => setInspectJob(null)}>
                <X className="w-4 h-4 text-slate-400" />
              </button>
            </div>
            <div className="p-5 bg-slate-950 text-slate-100 font-mono text-xs space-y-2 max-h-96 overflow-y-auto">
              {(inspectJob.logs || []).map((entry, idx) => (
                <div key={idx} className="flex gap-3">
                  <span className="text-slate-500 shrink-0">{formatDateTime(entry.timestamp)}</span>
                  <span
                    className={
                      entry.level === 'error'
                        ? 'text-red-400'
                        : entry.level === 'warn'
                        ? 'text-amber-400'
                        : 'text-emerald-400'
                    }
                  >
                    [{entry.level}]
                  </span>
                  <span className="break-all">{entry.message}</span>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
        </>
      )}
    </div>
  );
}
