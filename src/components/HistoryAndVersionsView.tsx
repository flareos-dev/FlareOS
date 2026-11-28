import { useEffect, useState } from 'react';
import { Download, History, RotateCcw } from 'lucide-react';
import { apiFetch, formatDateTime } from '../lib/api';
import type {
  DeploymentBatch,
  DeploymentJob,
  DeploymentVersion,
  ProjectRevision,
  Role,
  WorkerProject,
} from '../types/api';
import { StatusIndicator } from './StatusIndicator';

interface HistoryViewProps {
  batches: DeploymentBatch[];
  deployments: DeploymentJob[];
}

export function HistoryView({ batches, deployments }: HistoryViewProps) {
  const [statusFilter, setStatusFilter] = useState('');
  const [search, setSearch] = useState('');

  const filtered = deployments.filter((d) => {
    if (statusFilter && d.status !== statusFilter) return false;
    if (search) {
      const q = search.toLowerCase();
      return (
        d.target_script_name.toLowerCase().includes(q) ||
        (d.account_name || '').toLowerCase().includes(q) ||
        (d.project_name || '').toLowerCase().includes(q)
      );
    }
    return true;
  });

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-semibold tracking-tight text-slate-900 dark:text-white">
          Deployment History
        </h1>
        <p className="text-sm text-slate-500 dark:text-slate-400">
          Complete chronological record of bulk deployment batches, individual account executions, and errors.
        </p>
      </div>

      {/* Recent Batches */}
      <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 text-xs font-semibold text-slate-900 dark:text-white">
          Deployment Batches ({batches.length})
        </div>
        {batches.length === 0 ? (
          <div className="p-8 text-center text-xs text-slate-500">No deployment batches recorded yet.</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500">
                  <th className="py-2.5 px-4">Project</th>
                  <th className="py-2.5 px-4">Revision</th>
                  <th className="py-2.5 px-4">Mode</th>
                  <th className="py-2.5 px-4">Status</th>
                  <th className="py-2.5 px-4">Results (OK / Fail / Cancel)</th>
                  <th className="py-2.5 px-4">Initiated By</th>
                  <th className="py-2.5 px-4 text-right">Report</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
                {batches.map((b) => (
                  <tr key={b.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                    <td className="py-2.5 px-4 font-medium text-slate-900 dark:text-white">
                      {b.project_name}
                      {b.is_rollback === 1 && (
                        <span className="ml-1.5 text-[11px] font-mono text-amber-600">[Rollback]</span>
                      )}
                    </td>
                    <td className="py-2.5 px-4 font-mono">r{b.revision_number ?? '?'}</td>
                    <td className="py-2.5 px-4 font-mono text-slate-600 dark:text-slate-400">
                      {b.mode} · {b.environment_name}
                    </td>
                    <td className="py-2.5 px-4">
                      <StatusIndicator status={b.status} />
                    </td>
                    <td className="py-2.5 px-4 font-mono tabular-nums">
                      {b.succeeded_jobs} / {b.failed_jobs} / {b.cancelled_jobs} (of {b.total_jobs})
                    </td>
                    <td className="py-2.5 px-4 text-slate-600 dark:text-slate-300">
                      {b.initiated_by_name || '—'}
                    </td>
                    <td className="py-2.5 px-4 text-right">
                      <a
                        href={`/api/deployments/batches/${b.id}/export?format=csv`}
                        className="inline-flex items-center gap-1 text-orange-600 dark:text-orange-400 hover:underline"
                      >
                        <Download className="w-3 h-3" />
                        <span>CSV</span>
                      </a>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Job Timeline */}
      <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3">
          <span className="text-xs font-semibold text-slate-900 dark:text-white">
            Per-Account Execution Timeline
          </span>
          <div className="flex items-center gap-2 text-xs">
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Filter script or account..."
              className="px-3 py-1.5 rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950"
            />
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              className="px-2.5 py-1.5 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
            >
              <option value="">All States</option>
              <option value="Success">Success</option>
              <option value="Failed">Failed</option>
              <option value="Queued">Queued</option>
              <option value="Retrying">Retrying</option>
              <option value="Cancelled">Cancelled</option>
            </select>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500">
                <th className="py-2.5 px-4">Timestamp</th>
                <th className="py-2.5 px-4">Account</th>
                <th className="py-2.5 px-4">Script</th>
                <th className="py-2.5 px-4">CF Version ID</th>
                <th className="py-2.5 px-4">Status</th>
                <th className="py-2.5 px-4 text-right">Duration</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
              {filtered.map((j) => (
                <tr key={j.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                  <td className="py-2.5 px-4 font-mono tabular-nums text-slate-500">
                    {formatDateTime(j.created_at)}
                  </td>
                  <td className="py-2.5 px-4">{j.account_name}</td>
                  <td className="py-2.5 px-4 font-mono font-medium">{j.target_script_name}</td>
                  <td className="py-2.5 px-4 font-mono text-slate-500">{j.cf_version_id || '—'}</td>
                  <td className="py-2.5 px-4">
                    <StatusIndicator status={j.status} />
                  </td>
                  <td className="py-2.5 px-4 text-right font-mono tabular-nums">
                    {j.duration_ms ? `${j.duration_ms} ms` : '—'}
                  </td>
                </tr>
              ))}
              {filtered.length === 0 && (
                <tr>
                  <td colSpan={6} className="py-8 text-center text-slate-500">
                    No matching deployment records found.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}

interface VersionsViewProps {
  projects: WorkerProject[];
  userRole: Role;
  onRollbackStarted: () => Promise<void>;
}

export function VersionsView({ projects, userRole, onRollbackStarted }: VersionsViewProps) {
  const [projectId, setProjectId] = useState(projects[0]?.id || '');
  const [revisions, setRevisions] = useState<ProjectRevision[]>([]);
  const [versions, setVersions] = useState<DeploymentVersion[]>([]);
  const [selectedRevisionId, setSelectedRevisionId] = useState('');
  const [selectedTargets, setSelectedTargets] = useState<Set<string>>(new Set());
  const [rollingBack, setRollingBack] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!projectId && projects.length > 0) setProjectId(projects[0].id);
  }, [projects, projectId]);

  const loadVersions = async (id: string) => {
    if (!id) return;
    const res = await apiFetch<{ revisions: ProjectRevision[]; versions: DeploymentVersion[] }>(
      `/api/projects/${id}/versions`
    );
    setRevisions(res.revisions);
    setVersions(res.versions);
    if (res.revisions.length > 0 && !selectedRevisionId) {
      setSelectedRevisionId(res.revisions[0].id);
    }
  };

  useEffect(() => {
    if (projectId) {
      loadVersions(projectId);
    }
  }, [projectId]);

  // Unique active or historical account+script targets for this project
  const uniqueTargets = Array.from(
    new Map(versions.map((v) => [`${v.cloudflare_account_id}:${v.script_name}`, v])).values()
  );

  const toggleTarget = (key: string) => {
    setSelectedTargets((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const handleBulkRollback = async () => {
    if (!projectId || !selectedRevisionId || selectedTargets.size === 0) return;
    setRollingBack(true);
    setNotice(null);
    try {
      const targets = Array.from(selectedTargets).map((key) => {
        const [cloudflareAccountId, targetScriptName] = key.split(':');
        return { cloudflareAccountId, targetScriptName };
      });
      const res = await apiFetch<{ batchId: string; note: string }>(
        `/api/projects/${projectId}/rollback`,
        {
          method: 'POST',
          body: JSON.stringify({
            revisionId: selectedRevisionId,
            environmentName: 'production',
            targets,
          }),
        }
      );
      setNotice(`Rollback batch ${res.batchId} queued. ${res.note}`);
      await onRollbackStarted();
      await loadVersions(projectId);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Rollback failed');
    } finally {
      setRollingBack(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-slate-900 dark:text-white">
            Versions & Rollbacks
          </h1>
          <p className="text-sm text-slate-500 dark:text-slate-400">
            Immutable source and configuration snapshots preserved in R2. Rollbacks deploy preserved snapshots as new versions.
          </p>
        </div>

        <select
          value={projectId}
          onChange={(e) => {
            setProjectId(e.target.value);
            setSelectedRevisionId('');
            setSelectedTargets(new Set());
          }}
          className="px-3 py-2 text-xs rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900"
        >
          {projects.length === 0 && <option value="">No projects</option>}
          {projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      </div>

      {notice && (
        <div className="p-3.5 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs">
          {notice}
        </div>
      )}

      {userRole !== 'viewer' && revisions.length > 0 && uniqueTargets.length > 0 && (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-5 space-y-4 text-xs">
          <div className="font-semibold text-slate-900 dark:text-white flex items-center gap-2">
            <RotateCcw className="w-4 h-4 text-orange-600" />
            <span>Bulk Snapshot Rollback</span>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label className="block font-medium mb-1.5">1. Select R2 Snapshot Revision</label>
              <select
                value={selectedRevisionId}
                onChange={(e) => setSelectedRevisionId(e.target.value)}
                className="w-full px-3 py-2 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
              >
                {revisions.map((r) => (
                  <option key={r.id} value={r.id}>
                    Revision #{r.revision_number} — {r.message} ({formatDateTime(r.created_at)})
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block font-medium mb-1.5">2. Select Target Accounts to Roll Back</label>
              <div className="border border-slate-200 dark:border-slate-800 rounded p-2.5 space-y-1.5 max-h-36 overflow-y-auto">
                {uniqueTargets.map((t) => {
                  const key = `${t.cloudflare_account_id}:${t.script_name}`;
                  return (
                    <label key={key} className="flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={selectedTargets.has(key)}
                        onChange={() => toggleTarget(key)}
                      />
                      <span className="font-medium">{t.account_name}</span>
                      <span className="font-mono text-slate-500">({t.script_name})</span>
                    </label>
                  );
                })}
              </div>
            </div>
          </div>
          <button
            type="button"
            disabled={rollingBack || selectedTargets.size === 0}
            onClick={handleBulkRollback}
            className="px-4 py-2 rounded bg-orange-600 hover:bg-orange-700 text-white font-medium disabled:opacity-50"
          >
            {rollingBack ? 'Queuing Rollback...' : `Roll Back ${selectedTargets.size} Target(s)`}
          </button>
        </div>
      )}

      {/* R2 Revision Snapshots Table */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 text-xs font-semibold flex items-center gap-2">
          <History className="w-4 h-4 text-slate-500" />
          <span>Preserved R2 Source Snapshots ({revisions.length})</span>
        </div>
        {revisions.length === 0 ? (
          <div className="p-8 text-center text-xs text-slate-500">
            No R2 snapshots created for this project yet. Snapshots are created automatically on deploy.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500">
                  <th className="py-2.5 px-4">Revision</th>
                  <th className="py-2.5 px-4">Message</th>
                  <th className="py-2.5 px-4">Modules</th>
                  <th className="py-2.5 px-4">SHA-256 Checksum</th>
                  <th className="py-2.5 px-4 text-right">Created</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
                {revisions.map((r) => (
                  <tr key={r.id}>
                    <td className="py-2.5 px-4 font-mono font-semibold">r{r.revision_number}</td>
                    <td className="py-2.5 px-4">{r.message}</td>
                    <td className="py-2.5 px-4 font-mono">{r.manifest.length} file(s)</td>
                    <td className="py-2.5 px-4 font-mono text-slate-500">{r.checksum_sha256.slice(0, 16)}…</td>
                    <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-500">
                      {formatDateTime(r.created_at)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Deployed Versions per Account */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 text-xs font-semibold">
          Account Version History ({versions.length})
        </div>
        {versions.length === 0 ? (
          <div className="p-8 text-center text-xs text-slate-500">No live deployments recorded for this project yet.</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500">
                  <th className="py-2.5 px-4">Account</th>
                  <th className="py-2.5 px-4">Script</th>
                  <th className="py-2.5 px-4">Snapshot</th>
                  <th className="py-2.5 px-4">CF Version ID</th>
                  <th className="py-2.5 px-4">Active</th>
                  <th className="py-2.5 px-4 text-right">Deployed</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
                {versions.map((v) => (
                  <tr key={v.id}>
                    <td className="py-2.5 px-4 font-medium">{v.account_name}</td>
                    <td className="py-2.5 px-4 font-mono">{v.script_name}</td>
                    <td className="py-2.5 px-4 font-mono">r{v.revision_number}</td>
                    <td className="py-2.5 px-4 font-mono text-slate-500">{v.cf_version_id || '—'}</td>
                    <td className="py-2.5 px-4">
                      {v.is_active === 1 ? <StatusIndicator status="Connected" /> : 'Historical'}
                    </td>
                    <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-500">
                      {formatDateTime(v.created_at)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
