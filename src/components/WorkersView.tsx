import { useEffect, useState } from 'react';
import { RefreshCw, Search } from 'lucide-react';
import { apiFetch, formatRelativeTime } from '../lib/api';
import type { CloudflareAccount, Role, WorkerInventoryItem } from '../types/api';
import { StatusIndicator } from './StatusIndicator';

interface WorkersViewProps {
  accounts: CloudflareAccount[];
  userRole: Role;
}

export function WorkersView({ accounts, userRole }: WorkersViewProps) {
  const [workers, setWorkers] = useState<WorkerInventoryItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [search, setSearch] = useState('');
  const [accountFilter, setAccountFilter] = useState('');
  const [includeDeleted, setIncludeDeleted] = useState(false);
  const [selectedWorker, setSelectedWorker] = useState<WorkerInventoryItem | null>(null);

  const loadWorkers = async () => {
    setLoading(true);
    try {
      const qs = new URLSearchParams();
      if (search) qs.set('search', search);
      if (accountFilter) qs.set('accountId', accountFilter);
      if (includeDeleted) qs.set('includeDeleted', 'true');
      const res = await apiFetch<{ workers: WorkerInventoryItem[] }>(`/api/workers?${qs.toString()}`);
      setWorkers(res.workers);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadWorkers();
  }, [accountFilter, includeDeleted]);

  const handleSync = async () => {
    setSyncing(true);
    try {
      await apiFetch('/api/workers/sync', {
        method: 'POST',
        body: JSON.stringify(accountFilter ? { accountIds: [accountFilter] } : {}),
      });
      await loadWorkers();
    } finally {
      setSyncing(false);
    }
  };

  const visible = workers.filter((w) => {
    if (!search) return true;
    const q = search.toLowerCase();
    return (
      w.script_name.toLowerCase().includes(q) ||
      w.account_name.toLowerCase().includes(q) ||
      (w.managed_project_name || '').toLowerCase().includes(q)
    );
  });

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-slate-900 dark:text-white">
            Worker Inventory
          </h1>
          <p className="text-sm text-slate-500 dark:text-slate-400">
            Synchronized Worker scripts across connected Cloudflare accounts, including remote change detection.
          </p>
        </div>

        {userRole !== 'viewer' && (
          <button
            type="button"
            onClick={handleSync}
            disabled={syncing || accounts.length === 0}
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium rounded-md bg-orange-600 hover:bg-orange-700 text-white disabled:opacity-50 whitespace-nowrap"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${syncing ? 'animate-spin' : ''}`} />
            <span>{syncing ? 'Syncing Inventory...' : 'Synchronize Now'}</span>
          </button>
        )}
      </div>

      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-4 flex flex-wrap items-center gap-3">
        <div className="relative flex-1 min-w-[220px]">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Filter by script name, account, or managed project..."
            className="w-full pl-9 pr-3 py-2 text-xs rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950"
          />
        </div>

        <select
          value={accountFilter}
          onChange={(e) => setAccountFilter(e.target.value)}
          className="px-3 py-2 text-xs rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
        >
          <option value="">All Accounts</option>
          {accounts.map((a) => (
            <option key={a.id} value={a.id}>
              {a.accountName}
            </option>
          ))}
        </select>

        <label className="inline-flex items-center gap-2 text-xs text-slate-600 dark:text-slate-300 cursor-pointer">
          <input
            type="checkbox"
            checked={includeDeleted}
            onChange={(e) => setIncludeDeleted(e.target.checked)}
            className="rounded border-slate-300"
          />
          <span>Show deleted remotely</span>
        </label>
      </div>

      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
        {loading ? (
          <div className="p-8 text-center text-xs text-slate-500">Loading Worker inventory...</div>
        ) : visible.length === 0 ? (
          <div className="p-12 text-center space-y-2">
            <p className="text-sm font-medium text-slate-900 dark:text-white">
              No synchronized Workers found
            </p>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Connect a Cloudflare account and trigger inventory sync or deploy a project to populate this table.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 text-xs font-medium text-slate-500 dark:text-slate-400">
                  <th className="py-2.5 px-4">Script Name</th>
                  <th className="py-2.5 px-4">Cloudflare Account</th>
                  <th className="py-2.5 px-4">workers.dev URL</th>
                  <th className="py-2.5 px-4">Compatibility</th>
                  <th className="py-2.5 px-4">State</th>
                  <th className="py-2.5 px-4 text-right">Last Synced</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80 text-xs">
                {visible.map((w) => (
                  <tr
                    key={w.id}
                    onClick={() => setSelectedWorker(w)}
                    className="hover:bg-slate-50 dark:hover:bg-slate-800/40 cursor-pointer"
                  >
                    <td className="py-3 px-4 font-mono font-medium text-slate-900 dark:text-white">
                      {w.script_name}
                    </td>
                    <td className="py-3 px-4 text-slate-700 dark:text-slate-300">
                      <div>{w.account_name}</div>
                      <div className="text-[11px] font-mono text-slate-400">{w.cf_account_id}</div>
                    </td>
                    <td className="py-3 px-4 text-slate-600 dark:text-slate-300">
                      {w.workers_dev_url ? (
                        <div className="font-mono text-[11px] text-emerald-700 dark:text-emerald-400 truncate max-w-[260px]">
                          {w.workers_dev_url}
                        </div>
                      ) : (
                        <span className="text-slate-400">workers.dev disabled</span>
                      )}
                      {w.managed_project_name && (
                        <div className="text-[11px] text-slate-500">Project: {w.managed_project_name}</div>
                      )}
                    </td>
                    <td className="py-3 px-4 font-mono text-slate-600 dark:text-slate-400">
                      {w.compatibility_date || '—'} · {w.bindings_summary.length} binding(s)
                    </td>
                    <td className="py-3 px-4">
                      {w.is_deleted_remote === 1 ? (
                        <StatusIndicator status="Deleted Remotely" />
                      ) : w.external_change_detected === 1 ? (
                        <StatusIndicator status="External Change" />
                      ) : (
                        <StatusIndicator status="Connected" />
                      )}
                    </td>
                    <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-500">
                      {formatRelativeTime(w.last_synced_at)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {selectedWorker && (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-5 space-y-4">
          <div className="flex items-center justify-between">
            <div>
              <h2 className="text-sm font-semibold font-mono text-slate-900 dark:text-white">
                {selectedWorker.script_name}
              </h2>
              <p className="text-xs text-slate-500">
                {selectedWorker.account_name} · Version {selectedWorker.latest_version_id || 'N/A'}
              </p>
            </div>
            <button
              type="button"
              onClick={() => setSelectedWorker(null)}
              className="text-xs text-slate-500 hover:text-slate-900 dark:hover:text-white"
            >
              Close
            </button>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4 text-xs">
            <div>
              <span className="text-slate-500">Handlers: </span>
              <span className="font-mono">{selectedWorker.handlers.join(', ') || 'fetch'}</span>
            </div>
            <div>
              <span className="text-slate-500">Compatibility Flags: </span>
              <span className="font-mono">{selectedWorker.compatibility_flags.join(', ') || 'None'}</span>
            </div>
            <div>
              <span className="text-slate-500">Bindings Detected: </span>
              <span className="font-mono">
                {selectedWorker.bindings_summary.map((b) => `${b.name} (${b.type})`).join(', ') || 'None'}
              </span>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
