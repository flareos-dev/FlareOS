import React, { useCallback, useEffect, useState } from 'react';
import {
  Database,
  HardDrive,
  Layers,
  Link2,
  Plus,
  RefreshCw,
  Server,
  Trash2,
  X,
} from 'lucide-react';
import { apiFetch, formatDateTime } from '../lib/api';
import type {
  AccountResourceSummary,
  CloudflareAccount,
  Role,
  WorkerProject,
} from '../types/api';

interface ResourcesViewProps {
  accounts: CloudflareAccount[];
  projects: WorkerProject[];
  userRole: Role;
  onRefresh: () => Promise<void>;
}

type ResourceTab = 'd1' | 'r2' | 'kv' | 'queues';

interface BindTargetState {
  bindingType: 'd1' | 'r2_bucket' | 'kv_namespace' | 'queue';
  resourceId: string;
  resourceName: string;
  defaultBindingName: string;
}

export function ResourcesView({ accounts, projects, userRole, onRefresh }: ResourcesViewProps) {
  const connectedAccounts = accounts.filter((a) => a.status === 'connected');
  const [selectedAccountId, setSelectedAccountId] = useState(connectedAccounts[0]?.id || '');
  const [activeTab, setActiveTab] = useState<ResourceTab>('d1');
  const [resources, setResources] = useState<AccountResourceSummary | null>(null);
  const [loading, setLoading] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

  // Create form state
  const [createOpen, setCreateOpen] = useState(false);
  const [newName, setNewName] = useState('');
  const [newHint, setNewHint] = useState('');
  const [creating, setCreating] = useState(false);

  // Bind-to-project modal state
  const [bindTarget, setBindTarget] = useState<BindTargetState | null>(null);
  const [bindProjectId, setBindProjectId] = useState(projects[0]?.id || '');
  const [bindEnv, setBindEnv] = useState('production');
  const [bindVarName, setBindVarName] = useState('');
  const [bindingBusy, setBindingBusy] = useState(false);

  const canWrite = userRole !== 'viewer';
  const isAdmin = userRole === 'org_admin' || userRole === 'super_admin';

  useEffect(() => {
    if (!selectedAccountId && connectedAccounts.length > 0) {
      setSelectedAccountId(connectedAccounts[0].id);
    }
  }, [connectedAccounts, selectedAccountId]);

  useEffect(() => {
    if (!bindProjectId && projects.length > 0) {
      setBindProjectId(projects[0].id);
    }
  }, [projects, bindProjectId]);

  const loadResources = useCallback(async () => {
    if (!selectedAccountId) {
      setResources(null);
      return;
    }
    setLoading(true);
    try {
      const res = await apiFetch<AccountResourceSummary>(
        `/api/resources?accountId=${encodeURIComponent(selectedAccountId)}`
      );
      setResources(res);
    } catch (err) {
      setFeedback({ type: 'error', message: err instanceof Error ? err.message : 'Failed to load account resources' });
    } finally {
      setLoading(false);
    }
  }, [selectedAccountId]);

  useEffect(() => {
    loadResources();
  }, [loadResources]);

  const handleCreateResource = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedAccountId || !newName.trim()) return;
    setCreating(true);
    setFeedback(null);
    try {
      if (activeTab === 'd1') {
        await apiFetch(`/api/resources/${selectedAccountId}/d1`, {
          method: 'POST',
          body: JSON.stringify({ name: newName.trim(), primaryLocationHint: newHint.trim() || undefined }),
        });
      } else if (activeTab === 'r2') {
        await apiFetch(`/api/resources/${selectedAccountId}/r2`, {
          method: 'POST',
          body: JSON.stringify({ name: newName.trim().toLowerCase(), locationHint: newHint.trim() || undefined }),
        });
      } else if (activeTab === 'kv') {
        await apiFetch(`/api/resources/${selectedAccountId}/kv`, {
          method: 'POST',
          body: JSON.stringify({ title: newName.trim() }),
        });
      } else {
        await apiFetch(`/api/resources/${selectedAccountId}/queues`, {
          method: 'POST',
          body: JSON.stringify({ queueName: newName.trim().toLowerCase() }),
        });
      }
      setNewName('');
      setNewHint('');
      setCreateOpen(false);
      setFeedback({ type: 'success', message: `Provisioned ${activeTab.toUpperCase()} resource on Cloudflare.` });
      await loadResources();
    } catch (err) {
      setFeedback({ type: 'error', message: err instanceof Error ? err.message : 'Provisioning failed' });
    } finally {
      setCreating(false);
    }
  };

  const handleDeleteResource = async (type: ResourceTab, identifier: string, displayLabel: string) => {
    if (!selectedAccountId || !isAdmin) return;
    setFeedback(null);
    try {
      await apiFetch(`/api/resources/${selectedAccountId}/${type}/${encodeURIComponent(identifier)}`, {
        method: 'DELETE',
      });
      setFeedback({ type: 'success', message: `Deleted ${type.toUpperCase()} "${displayLabel}".` });
      await loadResources();
    } catch (err) {
      setFeedback({ type: 'error', message: err instanceof Error ? err.message : 'Delete failed' });
    }
  };

  const openBindModal = (target: BindTargetState) => {
    setBindTarget(target);
    setBindVarName(target.defaultBindingName);
    setBindProjectId(projects[0]?.id || '');
  };

  const handleBindToProject = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedAccountId || !bindTarget || !bindProjectId || !bindVarName.trim()) return;
    setBindingBusy(true);
    setFeedback(null);
    try {
      const res = await apiFetch<{ projectName: string }>(`/api/resources/${selectedAccountId}/bind`, {
        method: 'POST',
        body: JSON.stringify({
          projectId: bindProjectId,
          environmentName: bindEnv.trim() || 'production',
          bindingType: bindTarget.bindingType,
          bindingName: bindVarName.trim(),
          resourceId: bindTarget.resourceId,
          resourceName: bindTarget.resourceName,
        }),
      });
      setBindTarget(null);
      setFeedback({
        type: 'success',
        message: `Bound ${bindTarget.resourceName} as env.${bindVarName.trim()} on project "${res.projectName}".`,
      });
      await onRefresh();
    } catch (err) {
      setFeedback({ type: 'error', message: err instanceof Error ? err.message : 'Failed to bind resource' });
    } finally {
      setBindingBusy(false);
    }
  };

  const suggestIdentifier = (raw: string, fallback: string) => {
    const cleaned = raw
      .toUpperCase()
      .replace(/[^A-Z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '');
    if (!cleaned || /^[0-9]/.test(cleaned)) return fallback;
    return cleaned.slice(0, 32);
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-slate-900 dark:text-white">
            Cloudflare Resource Explorer
          </h1>
          <p className="text-sm text-slate-500 dark:text-slate-400">
            Inspect, provision, and bind D1 databases, R2 buckets, KV namespaces, and Queues across connected accounts.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <select
            value={selectedAccountId}
            onChange={(e) => setSelectedAccountId(e.target.value)}
            className="px-3 py-2 text-xs rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900"
          >
            {connectedAccounts.length === 0 && <option value="">No connected accounts</option>}
            {connectedAccounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.accountName} ({a.cfAccountId.slice(0, 8)})
              </option>
            ))}
          </select>

          <button
            type="button"
            onClick={loadResources}
            disabled={loading || !selectedAccountId}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>

          {canWrite && selectedAccountId && (
            <button
              type="button"
              onClick={() => setCreateOpen((v) => !v)}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-md bg-orange-600 text-white hover:bg-orange-500"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Provision {activeTab.toUpperCase()}</span>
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

      {/* KPI Strip */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
        {[
          { key: 'd1' as const, label: 'D1 Databases', count: resources?.d1.length ?? 0, icon: Database },
          { key: 'r2' as const, label: 'R2 Buckets', count: resources?.r2.length ?? 0, icon: HardDrive },
          { key: 'kv' as const, label: 'KV Namespaces', count: resources?.kv.length ?? 0, icon: Layers },
          { key: 'queues' as const, label: 'Cloudflare Queues', count: resources?.queues.length ?? 0, icon: Server },
        ].map((card) => {
          const Icon = card.icon;
          const active = activeTab === card.key;
          return (
            <button
              key={card.key}
              type="button"
              onClick={() => {
                setActiveTab(card.key);
                setCreateOpen(false);
              }}
              className={`text-left p-4 rounded-lg border transition-colors ${
                active
                  ? 'border-orange-500 bg-orange-50/50 dark:bg-orange-950/20'
                  : 'border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 hover:border-slate-300 dark:hover:border-slate-700'
              }`}
            >
              <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
                <span>{card.label}</span>
                <Icon className={`w-4 h-4 ${active ? 'text-orange-600 dark:text-orange-400' : ''}`} />
              </div>
              <div className="mt-2 text-2xl font-mono font-semibold tabular-nums text-slate-900 dark:text-white">
                {card.count}
              </div>
            </button>
          );
        })}
      </div>

      {/* Provision Drawer */}
      {createOpen && canWrite && selectedAccountId && (
        <form
          onSubmit={handleCreateResource}
          className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-5 space-y-4"
        >
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
              Create New {activeTab.toUpperCase()} Resource
            </h2>
            <button type="button" onClick={() => setCreateOpen(false)} className="text-slate-400 hover:text-slate-600">
              <X className="w-4 h-4" />
            </button>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4 text-xs">
            <div className="md:col-span-2">
              <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">
                {activeTab === 'kv' ? 'Namespace Title' : 'Resource Name'}
              </label>
              <input
                type="text"
                required
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder={
                  activeTab === 'd1'
                    ? 'flareos-app-db'
                    : activeTab === 'r2'
                    ? 'flareos-assets-bucket'
                    : activeTab === 'kv'
                    ? 'SESSION_CACHE_KV'
                    : 'worker-jobs-queue'
                }
                className="w-full px-3 py-2 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 font-mono"
              />
            </div>

            {(activeTab === 'd1' || activeTab === 'r2') && (
              <div>
                <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Location Hint (Optional)
                </label>
                <select
                  value={newHint}
                  onChange={(e) => setNewHint(e.target.value)}
                  className="w-full px-3 py-2 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                >
                  <option value="">Automatic</option>
                  <option value="wnam">wnam (Western North America)</option>
                  <option value="enam">enam (Eastern North America)</option>
                  <option value="weur">weur (Western Europe)</option>
                  <option value="eeur">eeur (Eastern Europe)</option>
                  <option value="apac">apac (Asia-Pacific)</option>
                </select>
              </div>
            )}
          </div>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setCreateOpen(false)}
              className="px-3 py-1.5 text-xs rounded border border-slate-200 dark:border-slate-700"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={creating}
              className="px-4 py-1.5 text-xs font-medium rounded bg-orange-600 text-white hover:bg-orange-500 disabled:opacity-50"
            >
              {creating ? 'Provisioning...' : 'Provision Resource'}
            </button>
          </div>
        </form>
      )}

      {/* Partial permission error notice */}
      {resources?.errors?.[activeTab] && (
        <div className="p-3 rounded-md border border-amber-200 dark:border-amber-900/60 bg-amber-50 dark:bg-amber-950/30 text-xs text-amber-800 dark:text-amber-300">
          {resources.errors[activeTab]}
        </div>
      )}

      {/* Resource Table */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
        {activeTab === 'd1' && (
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500 bg-slate-50 dark:bg-slate-950/40">
                <th className="py-2.5 px-4 font-medium">Database Name</th>
                <th className="py-2.5 px-4 font-medium">UUID</th>
                <th className="py-2.5 px-4 font-medium">Tables / Size</th>
                <th className="py-2.5 px-4 font-medium">Created</th>
                <th className="py-2.5 px-4 font-medium text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {(!resources || resources.d1.length === 0) && (
                <tr>
                  <td colSpan={5} className="py-8 text-center text-slate-500">
                    {loading ? 'Loading D1 databases...' : 'No D1 databases found in this account.'}
                  </td>
                </tr>
              )}
              {resources?.d1.map((db) => (
                <tr key={db.uuid} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                  <td className="py-3 px-4 font-medium text-slate-900 dark:text-white">{db.name}</td>
                  <td className="py-3 px-4 font-mono text-slate-500">{db.uuid}</td>
                  <td className="py-3 px-4 font-mono tabular-nums text-slate-500">
                    {db.num_tables ?? '—'} tables · {db.file_size ? `${Math.round(db.file_size / 1024)} KB` : '—'}
                  </td>
                  <td className="py-3 px-4 font-mono text-slate-500">
                    {db.created_at ? formatDateTime(db.created_at) : '—'}
                  </td>
                  <td className="py-3 px-4 text-right space-x-2">
                    {canWrite && projects.length > 0 && (
                      <button
                        type="button"
                        onClick={() =>
                          openBindModal({
                            bindingType: 'd1',
                            resourceId: db.uuid,
                            resourceName: db.name,
                            defaultBindingName: suggestIdentifier(db.name, 'DB'),
                          })
                        }
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
                      >
                        <Link2 className="w-3 h-3" />
                        <span>Bind</span>
                      </button>
                    )}
                    {isAdmin && (
                      <button
                        type="button"
                        onClick={() => handleDeleteResource('d1', db.uuid, db.name)}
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
        )}

        {activeTab === 'r2' && (
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500 bg-slate-50 dark:bg-slate-950/40">
                <th className="py-2.5 px-4 font-medium">Bucket Name</th>
                <th className="py-2.5 px-4 font-medium">Location</th>
                <th className="py-2.5 px-4 font-medium">Created</th>
                <th className="py-2.5 px-4 font-medium text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {(!resources || resources.r2.length === 0) && (
                <tr>
                  <td colSpan={4} className="py-8 text-center text-slate-500">
                    {loading ? 'Loading R2 buckets...' : 'No R2 buckets found in this account.'}
                  </td>
                </tr>
              )}
              {resources?.r2.map((b) => (
                <tr key={b.name} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                  <td className="py-3 px-4 font-mono font-medium text-slate-900 dark:text-white">{b.name}</td>
                  <td className="py-3 px-4 font-mono text-slate-500">{b.location || 'auto'}</td>
                  <td className="py-3 px-4 font-mono text-slate-500">
                    {b.creation_date ? formatDateTime(b.creation_date) : '—'}
                  </td>
                  <td className="py-3 px-4 text-right space-x-2">
                    {canWrite && projects.length > 0 && (
                      <button
                        type="button"
                        onClick={() =>
                          openBindModal({
                            bindingType: 'r2_bucket',
                            resourceId: b.name,
                            resourceName: b.name,
                            defaultBindingName: suggestIdentifier(b.name, 'BUCKET'),
                          })
                        }
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
                      >
                        <Link2 className="w-3 h-3" />
                        <span>Bind</span>
                      </button>
                    )}
                    {isAdmin && (
                      <button
                        type="button"
                        onClick={() => handleDeleteResource('r2', b.name, b.name)}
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
        )}

        {activeTab === 'kv' && (
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500 bg-slate-50 dark:bg-slate-950/40">
                <th className="py-2.5 px-4 font-medium">Namespace Title</th>
                <th className="py-2.5 px-4 font-medium">Namespace ID</th>
                <th className="py-2.5 px-4 font-medium text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {(!resources || resources.kv.length === 0) && (
                <tr>
                  <td colSpan={3} className="py-8 text-center text-slate-500">
                    {loading ? 'Loading KV namespaces...' : 'No KV namespaces found in this account.'}
                  </td>
                </tr>
              )}
              {resources?.kv.map((ns) => (
                <tr key={ns.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                  <td className="py-3 px-4 font-medium text-slate-900 dark:text-white">{ns.title}</td>
                  <td className="py-3 px-4 font-mono text-slate-500">{ns.id}</td>
                  <td className="py-3 px-4 text-right space-x-2">
                    {canWrite && projects.length > 0 && (
                      <button
                        type="button"
                        onClick={() =>
                          openBindModal({
                            bindingType: 'kv_namespace',
                            resourceId: ns.id,
                            resourceName: ns.title,
                            defaultBindingName: suggestIdentifier(ns.title, 'KV'),
                          })
                        }
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
                      >
                        <Link2 className="w-3 h-3" />
                        <span>Bind</span>
                      </button>
                    )}
                    {isAdmin && (
                      <button
                        type="button"
                        onClick={() => handleDeleteResource('kv', ns.id, ns.title)}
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
        )}

        {activeTab === 'queues' && (
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500 bg-slate-50 dark:bg-slate-950/40">
                <th className="py-2.5 px-4 font-medium">Queue Name</th>
                <th className="py-2.5 px-4 font-medium">Queue ID</th>
                <th className="py-2.5 px-4 font-medium">Producers / Consumers</th>
                <th className="py-2.5 px-4 font-medium text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {(!resources || resources.queues.length === 0) && (
                <tr>
                  <td colSpan={4} className="py-8 text-center text-slate-500">
                    {loading ? 'Loading queues...' : 'No Cloudflare Queues found in this account.'}
                  </td>
                </tr>
              )}
              {resources?.queues.map((q) => (
                <tr key={q.queue_id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                  <td className="py-3 px-4 font-mono font-medium text-slate-900 dark:text-white">{q.queue_name}</td>
                  <td className="py-3 px-4 font-mono text-slate-500">{q.queue_id}</td>
                  <td className="py-3 px-4 font-mono tabular-nums text-slate-500">
                    {q.producers_total_count ?? 0} producers · {q.consumers_total_count ?? 0} consumers
                  </td>
                  <td className="py-3 px-4 text-right space-x-2">
                    {canWrite && projects.length > 0 && (
                      <button
                        type="button"
                        onClick={() =>
                          openBindModal({
                            bindingType: 'queue',
                            resourceId: q.queue_name,
                            resourceName: q.queue_name,
                            defaultBindingName: suggestIdentifier(q.queue_name, 'QUEUE'),
                          })
                        }
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
                      >
                        <Link2 className="w-3 h-3" />
                        <span>Bind</span>
                      </button>
                    )}
                    {isAdmin && (
                      <button
                        type="button"
                        onClick={() => handleDeleteResource('queues', q.queue_id, q.queue_name)}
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
        )}
      </div>

      {/* Bind Resource to Project Modal */}
      {bindTarget && (
        <div className="fixed inset-0 z-50 bg-slate-950/70 flex items-center justify-center p-4">
          <form
            onSubmit={handleBindToProject}
            className="w-full max-w-md bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-5 space-y-4 text-xs"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-slate-900 dark:text-white">
                Bind Resource to Worker Project
              </h3>
              <button type="button" onClick={() => setBindTarget(null)}>
                <X className="w-4 h-4 text-slate-400" />
              </button>
            </div>
            <div className="p-3 rounded bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 font-mono">
              <div className="text-slate-500">Resource ({bindTarget.bindingType})</div>
              <div className="text-slate-900 dark:text-white mt-0.5">{bindTarget.resourceName}</div>
              <div className="text-[11px] text-slate-400 mt-0.5">{bindTarget.resourceId}</div>
            </div>
            <div>
              <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">
                Target Worker Project
              </label>
              <select
                required
                value={bindProjectId}
                onChange={(e) => setBindProjectId(e.target.value)}
                className="w-full px-3 py-2 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
              >
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Binding Identifier
                </label>
                <input
                  type="text"
                  required
                  value={bindVarName}
                  onChange={(e) => setBindVarName(e.target.value)}
                  placeholder="MY_DB"
                  className="w-full px-3 py-2 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 font-mono"
                />
              </div>
              <div>
                <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Environment
                </label>
                <input
                  type="text"
                  required
                  value={bindEnv}
                  onChange={(e) => setBindEnv(e.target.value)}
                  placeholder="production"
                  className="w-full px-3 py-2 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                />
              </div>
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setBindTarget(null)}
                className="px-3 py-1.5 rounded border border-slate-200 dark:border-slate-700"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={bindingBusy}
                className="px-4 py-1.5 rounded bg-orange-600 text-white font-medium hover:bg-orange-500 disabled:opacity-50"
              >
                {bindingBusy ? 'Binding...' : 'Save Binding'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
