import React, { useCallback, useEffect, useState } from 'react';
import {
  CheckSquare,
  Copy,
  GitBranch,
  KeyRound,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import { apiFetch, formatDateTime } from '../lib/api';
import type {
  CloudflareAccount,
  GitTrigger,
  GitWebhookDelivery,
  Role,
  WorkerProject,
} from '../types/api';
import { StatusIndicator } from './StatusIndicator';

interface GitTriggersViewProps {
  projects: WorkerProject[];
  accounts: CloudflareAccount[];
  userRole: Role;
  onRefresh: () => Promise<void>;
}

export function GitTriggersView({ projects, accounts, userRole, onRefresh }: GitTriggersViewProps) {
  const connectedAccounts = accounts.filter((a) => a.status === 'connected');
  const [triggers, setTriggers] = useState<GitTrigger[]>([]);
  const [deliveries, setDeliveries] = useState<GitWebhookDelivery[]>([]);
  const [loading, setLoading] = useState(true);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);
  const [revealedSecret, setRevealedSecret] = useState<{
    repoFullName: string;
    webhookUrl: string;
    secret: string;
  } | null>(null);

  // Create form state
  const [showForm, setShowForm] = useState(false);
  const [projectId, setProjectId] = useState(projects[0]?.id || '');
  const [repoFullName, setRepoFullName] = useState('');
  const [branchPattern, setBranchPattern] = useState('main');
  const [environmentName, setEnvironmentName] = useState('production');
  const [deployMode, setDeployMode] = useState<'create-new' | 'update-existing'>('update-existing');
  const [scriptNameOverride, setScriptNameOverride] = useState('');
  const [selectedAccounts, setSelectedAccounts] = useState<Set<string>>(new Set());
  const [creating, setCreating] = useState(false);

  const canWrite = userRole !== 'viewer';
  const isAdmin = userRole === 'org_admin' || userRole === 'super_admin';

  useEffect(() => {
    if (!projectId && projects.length > 0) {
      setProjectId(projects[0].id);
    }
  }, [projects, projectId]);

  const loadTriggers = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiFetch<{ triggers: GitTrigger[]; deliveries: GitWebhookDelivery[] }>('/api/git/triggers');
      setTriggers(res.triggers);
      setDeliveries(res.deliveries);
    } catch (err) {
      setFeedback({ type: 'error', message: err instanceof Error ? err.message : 'Failed to load Git triggers' });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadTriggers();
  }, [loadTriggers]);

  const toggleAccount = (id: string) => {
    setSelectedAccounts((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const fullWebhookUrl = (path: string) => {
    if (typeof window === 'undefined') return path;
    return `${window.location.origin}${path}`;
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!projectId || selectedAccounts.size === 0) return;
    setCreating(true);
    setFeedback(null);
    try {
      const res = await apiFetch<{ trigger: GitTrigger | null; webhookSecret: string }>('/api/git/triggers', {
        method: 'POST',
        body: JSON.stringify({
          projectId,
          repoFullName: repoFullName.trim(),
          branchPattern: branchPattern.trim() || 'main',
          environmentName: environmentName.trim() || 'production',
          deployMode,
          targetAccountIds: Array.from(selectedAccounts),
          scriptNameOverride: scriptNameOverride.trim() || null,
        }),
      });
      if (res.trigger) {
        setRevealedSecret({
          repoFullName: res.trigger.repoFullName,
          webhookUrl: fullWebhookUrl(res.trigger.webhookPath),
          secret: res.webhookSecret,
        });
      }
      setRepoFullName('');
      setScriptNameOverride('');
      setShowForm(false);
      await loadTriggers();
    } catch (err) {
      setFeedback({ type: 'error', message: err instanceof Error ? err.message : 'Failed to create trigger' });
    } finally {
      setCreating(false);
    }
  };

  const handleToggleEnabled = async (trigger: GitTrigger) => {
    await apiFetch(`/api/git/triggers/${trigger.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ enabled: !trigger.enabled }),
    });
    await loadTriggers();
  };

  const handleRotateSecret = async (trigger: GitTrigger) => {
    const res = await apiFetch<{ trigger: GitTrigger | null; webhookSecret?: string }>(
      `/api/git/triggers/${trigger.id}`,
      {
        method: 'PATCH',
        body: JSON.stringify({ rotateSecret: true }),
      }
    );
    if (res.webhookSecret) {
      setRevealedSecret({
        repoFullName: trigger.repoFullName,
        webhookUrl: fullWebhookUrl(trigger.webhookPath),
        secret: res.webhookSecret,
      });
    }
    await loadTriggers();
  };

  const handleTestDispatch = async (trigger: GitTrigger) => {
    setFeedback(null);
    try {
      const res = await apiFetch<{ batchId?: string }>(`/api/git/triggers/${trigger.id}/test`, {
        method: 'POST',
      });
      setFeedback({
        type: 'success',
        message: `Test push dispatched deployment batch ${res.batchId ? res.batchId.slice(0, 8) : ''}.`,
      });
      await Promise.all([loadTriggers(), onRefresh()]);
    } catch (err) {
      setFeedback({ type: 'error', message: err instanceof Error ? err.message : 'Test dispatch failed' });
    }
  };

  const handleDelete = async (triggerId: string) => {
    await apiFetch(`/api/git/triggers/${triggerId}`, { method: 'DELETE' });
    await loadTriggers();
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-slate-900 dark:text-white">
            Git-to-Edge Auto-Deploy
          </h1>
          <p className="text-sm text-slate-500 dark:text-slate-400">
            Connect GitHub repositories with HMAC-SHA256 verified webhooks to automatically deploy multi-account batches on push.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={loadTriggers}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>
          {canWrite && (
            <button
              type="button"
              onClick={() => setShowForm((v) => !v)}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-md bg-orange-600 text-white hover:bg-orange-500"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>New Git Trigger</span>
            </button>
          )}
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

      {revealedSecret && (
        <div className="p-4 rounded-lg border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/30 space-y-2 text-xs">
          <div className="flex items-center justify-between">
            <span className="font-semibold text-amber-900 dark:text-amber-200">
              GitHub Webhook Credentials for {revealedSecret.repoFullName} (shown once)
            </span>
            <button type="button" onClick={() => setRevealedSecret(null)} className="text-amber-700 dark:text-amber-300">
              <X className="w-4 h-4" />
            </button>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3 font-mono">
            <div className="p-2.5 rounded bg-white dark:bg-slate-950 border border-amber-200 dark:border-amber-900/60 flex items-center justify-between gap-2">
              <span className="truncate">Payload URL: {revealedSecret.webhookUrl}</span>
              <button
                type="button"
                onClick={() => navigator.clipboard?.writeText(revealedSecret.webhookUrl)}
                className="shrink-0 p-1 hover:text-orange-600"
                title="Copy Payload URL"
              >
                <Copy className="w-3.5 h-3.5" />
              </button>
            </div>
            <div className="p-2.5 rounded bg-white dark:bg-slate-950 border border-amber-200 dark:border-amber-900/60 flex items-center justify-between gap-2">
              <span className="truncate">Secret: {revealedSecret.secret}</span>
              <button
                type="button"
                onClick={() => navigator.clipboard?.writeText(revealedSecret.secret)}
                className="shrink-0 p-1 hover:text-orange-600"
                title="Copy Secret"
              >
                <Copy className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
          <p className="text-[11px] text-amber-800 dark:text-amber-300">
            In GitHub → Repository Settings → Webhooks → Add webhook: set Content type to <code className="font-mono">application/json</code> and trigger on push events.
          </p>
        </div>
      )}

      {showForm && canWrite && (
        <form
          onSubmit={handleCreate}
          className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-5 space-y-4 text-xs"
        >
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-white">Create GitHub Webhook Trigger</h2>
            <button type="button" onClick={() => setShowForm(false)}>
              <X className="w-4 h-4 text-slate-400" />
            </button>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div>
              <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">Worker Project</label>
              <select
                required
                value={projectId}
                onChange={(e) => setProjectId(e.target.value)}
                className="w-full px-3 py-2 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
              >
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">
                GitHub Repository (owner/repo)
              </label>
              <input
                type="text"
                required
                value={repoFullName}
                onChange={(e) => setRepoFullName(e.target.value)}
                placeholder="acme-org/edge-api"
                className="w-full px-3 py-2 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 font-mono"
              />
            </div>
            <div>
              <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">
                Branch Pattern(s)
              </label>
              <input
                type="text"
                required
                value={branchPattern}
                onChange={(e) => setBranchPattern(e.target.value)}
                placeholder="main, release/*"
                className="w-full px-3 py-2 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 font-mono"
              />
            </div>
            <div>
              <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">Environment</label>
              <input
                type="text"
                value={environmentName}
                onChange={(e) => setEnvironmentName(e.target.value)}
                placeholder="production"
                className="w-full px-3 py-2 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
              />
            </div>
            <div>
              <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">Deploy Mode</label>
              <select
                value={deployMode}
                onChange={(e) => setDeployMode(e.target.value as 'create-new' | 'update-existing')}
                className="w-full px-3 py-2 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
              >
                <option value="update-existing">Update Existing (or Create)</option>
                <option value="create-new">Create New Only</option>
              </select>
            </div>
            <div>
              <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">
                Script Name Override (Optional)
              </label>
              <input
                type="text"
                value={scriptNameOverride}
                onChange={(e) => setScriptNameOverride(e.target.value)}
                placeholder="defaults to project slug"
                className="w-full px-3 py-2 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 font-mono"
              />
            </div>
          </div>

          <div>
            <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1.5">
              Target Cloudflare Accounts ({selectedAccounts.size} selected)
            </label>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
              {connectedAccounts.map((a) => {
                const checked = selectedAccounts.has(a.id);
                return (
                  <button
                    key={a.id}
                    type="button"
                    onClick={() => toggleAccount(a.id)}
                    className={`flex items-center gap-2 p-2.5 rounded border text-left ${
                      checked
                        ? 'border-orange-500 bg-orange-50 dark:bg-orange-950/30 text-slate-900 dark:text-white'
                        : 'border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-400'
                    }`}
                  >
                    {checked ? <CheckSquare className="w-3.5 h-3.5 text-orange-600" /> : <Square className="w-3.5 h-3.5" />}
                    <span className="truncate font-medium">{a.accountName}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setShowForm(false)}
              className="px-3 py-1.5 rounded border border-slate-200 dark:border-slate-700"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={creating || selectedAccounts.size === 0}
              className="px-4 py-1.5 rounded bg-orange-600 text-white font-medium hover:bg-orange-500 disabled:opacity-50"
            >
              {creating ? 'Creating...' : 'Create Webhook Trigger'}
            </button>
          </div>
        </form>
      )}

      {/* Configured Triggers */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
          <h2 className="text-sm font-semibold text-slate-900 dark:text-white">Configured Repository Triggers</h2>
          <span className="text-xs font-mono tabular-nums text-slate-500">{triggers.length} trigger(s)</span>
        </div>
        <table className="w-full text-left border-collapse text-xs">
          <thead>
            <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500">
              <th className="py-2.5 px-4 font-medium">Repository & Branch</th>
              <th className="py-2.5 px-4 font-medium">Project & Targets</th>
              <th className="py-2.5 px-4 font-medium">Webhook Endpoint</th>
              <th className="py-2.5 px-4 font-medium">Status</th>
              <th className="py-2.5 px-4 font-medium text-right">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
            {triggers.length === 0 && (
              <tr>
                <td colSpan={5} className="py-8 text-center text-slate-500">
                  No Git triggers configured yet. Create a trigger to enable automated Git-to-Edge deployments.
                </td>
              </tr>
            )}
            {triggers.map((t) => (
              <tr key={t.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                <td className="py-3 px-4">
                  <div className="font-mono font-medium text-slate-900 dark:text-white flex items-center gap-1.5">
                    <GitBranch className="w-3.5 h-3.5 text-orange-600" />
                    <span>{t.repoFullName}</span>
                  </div>
                  <div className="text-[11px] font-mono text-slate-500 mt-0.5">
                    branches: {t.branchPattern} · env: {t.environmentName}
                  </div>
                </td>
                <td className="py-3 px-4">
                  <div className="font-medium text-slate-900 dark:text-white">{t.projectName}</div>
                  <div className="text-[11px] font-mono text-slate-500">
                    {t.targetAccountIds.length} account(s) · {t.deliveryCount} deliveries
                  </div>
                </td>
                <td className="py-3 px-4 font-mono text-[11px] text-slate-500">
                  <div className="flex items-center gap-1.5">
                    <span className="truncate max-w-[220px]">{fullWebhookUrl(t.webhookPath)}</span>
                    <button
                      type="button"
                      onClick={() => navigator.clipboard?.writeText(fullWebhookUrl(t.webhookPath))}
                      className="p-1 hover:text-orange-600"
                      title="Copy Webhook URL"
                    >
                      <Copy className="w-3 h-3" />
                    </button>
                  </div>
                  {t.lastTriggeredAt && (
                    <div className="mt-0.5">
                      Last: {formatDateTime(t.lastTriggeredAt)} {t.lastCommitSha ? `· ${t.lastCommitSha.slice(0, 7)}` : ''}
                    </div>
                  )}
                </td>
                <td className="py-3 px-4">
                  <StatusIndicator status={t.enabled ? 'active' : 'disabled'} />
                </td>
                <td className="py-3 px-4 text-right space-x-1.5">
                  {canWrite && (
                    <>
                      <button
                        type="button"
                        onClick={() => handleTestDispatch(t)}
                        className="inline-flex items-center gap-1 px-2 py-1 rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
                        title="Simulate push & deploy"
                      >
                        <Play className="w-3 h-3" />
                        <span>Run</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => handleToggleEnabled(t)}
                        className="inline-flex items-center gap-1 px-2 py-1 rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
                        title={t.enabled ? 'Pause trigger' : 'Resume trigger'}
                      >
                        {t.enabled ? <Pause className="w-3 h-3" /> : <Play className="w-3 h-3" />}
                      </button>
                      <button
                        type="button"
                        onClick={() => handleRotateSecret(t)}
                        className="inline-flex items-center gap-1 px-2 py-1 rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
                        title="Rotate HMAC Secret"
                      >
                        <KeyRound className="w-3 h-3" />
                      </button>
                    </>
                  )}
                  {isAdmin && (
                    <button
                      type="button"
                      onClick={() => handleDelete(t.id)}
                      className="inline-flex items-center gap-1 px-2 py-1 rounded text-red-600 hover:bg-red-50 dark:hover:bg-red-950/30"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* Delivery History */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
          <h2 className="text-sm font-semibold text-slate-900 dark:text-white">Recent Webhook Deliveries</h2>
          <span className="text-xs font-mono tabular-nums text-slate-500">{deliveries.length} event(s)</span>
        </div>
        <table className="w-full text-left border-collapse text-xs">
          <thead>
            <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500">
              <th className="py-2.5 px-4 font-medium">Timestamp</th>
              <th className="py-2.5 px-4 font-medium">Repository · Branch</th>
              <th className="py-2.5 px-4 font-medium">Commit / Pusher</th>
              <th className="py-2.5 px-4 font-medium">Status</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
            {deliveries.length === 0 && (
              <tr>
                <td colSpan={4} className="py-8 text-center text-slate-500">
                  No GitHub webhook deliveries recorded yet.
                </td>
              </tr>
            )}
            {deliveries.map((d) => (
              <tr key={d.id}>
                <td className="py-2.5 px-4 font-mono text-slate-500">{formatDateTime(d.created_at)}</td>
                <td className="py-2.5 px-4 font-mono">
                  {d.repo_full_name} {d.branch ? `· ${d.branch}` : ''}
                </td>
                <td className="py-2.5 px-4">
                  <div className="truncate max-w-md text-slate-800 dark:text-slate-200">
                    {d.commit_message || d.event_type}
                  </div>
                  <div className="text-[11px] font-mono text-slate-500">
                    {d.commit_sha ? d.commit_sha.slice(0, 7) : '—'} {d.pusher ? `· ${d.pusher}` : ''}
                    {d.batch_id ? ` · batch ${d.batch_id.slice(0, 8)}` : ''}
                  </div>
                </td>
                <td className="py-2.5 px-4">
                  <StatusIndicator status={d.status} />
                  {d.error_message && <div className="text-[11px] text-red-500 mt-0.5">{d.error_message}</div>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
