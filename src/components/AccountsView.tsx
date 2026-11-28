import React, { useEffect, useState } from 'react';
import {
  CheckSquare,
  ExternalLink,
  KeyRound,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import { apiFetch, formatDateTime, formatRelativeTime } from '../lib/api';
import type { CloudflareAccount, Role } from '../types/api';
import { StatusIndicator } from './StatusIndicator';

interface AccountsViewProps {
  accounts: CloudflareAccount[];
  userRole: Role;
  onRefresh: () => Promise<void>;
}

export function AccountsView({ accounts, userRole, onRefresh }: AccountsViewProps) {
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [authFilter, setAuthFilter] = useState('');
  const [sortBy, setSortBy] = useState<'account_name' | 'worker_count' | 'last_synced_at' | 'status'>('account_name');
  const [sortOrder, setSortOrder] = useState<'asc' | 'desc'>('asc');
  const [page, setPage] = useState(1);
  const pageSize = 15;

  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [wizardOpen, setWizardOpen] = useState(false);
  const [wizardTab, setWizardTab] = useState<'api_token' | 'oauth'>('api_token');
  const [rotateAccount, setRotateAccount] = useState<CloudflareAccount | null>(null);

  // Token Wizard state
  const [accountName, setAccountName] = useState('');
  const [cfAccountId, setCfAccountId] = useState('');
  const [apiToken, setApiToken] = useState('');
  const [wizardLoading, setWizardLoading] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

  // OAuth config state
  const [oauthConfig, setOauthConfig] = useState<{
    configured: boolean;
    redirectUri: string;
    scopes: string;
  } | null>(null);

  const [busyAccountId, setBusyAccountId] = useState<string | null>(null);
  const [bulkSyncing, setBulkSyncing] = useState(false);

  const canModify = userRole !== 'viewer';
  const canDelete = userRole === 'org_admin' || userRole === 'super_admin';

  useEffect(() => {
    apiFetch<{ configured: boolean; redirectUri: string; scopes: string }>('/api/accounts/oauth/config')
      .then(setOauthConfig)
      .catch(() => setOauthConfig(null));
  }, []);

  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) {
        return;
      }
      if (event.data?.type === 'OAUTH_AUTH_SUCCESS') {
        setFeedback({ type: 'success', message: event.data.message || 'Cloudflare OAuth connected.' });
        setWizardOpen(false);
        onRefresh();
      } else if (event.data?.type === 'OAUTH_AUTH_ERROR') {
        setFeedback({ type: 'error', message: event.data.message || 'Cloudflare OAuth failed.' });
      }
    };
    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, [onRefresh]);

  const filtered = accounts
    .filter((a) => {
      if (statusFilter && a.status !== statusFilter) return false;
      if (authFilter && a.authType !== authFilter) return false;
      if (search) {
        const q = search.toLowerCase();
        return (
          a.accountName.toLowerCase().includes(q) ||
          a.cfAccountId.toLowerCase().includes(q)
        );
      }
      return true;
    })
    .sort((a, b) => {
      let cmp = 0;
      if (sortBy === 'account_name') cmp = a.accountName.localeCompare(b.accountName);
      else if (sortBy === 'worker_count') cmp = a.workerCount - b.workerCount;
      else if (sortBy === 'status') cmp = a.status.localeCompare(b.status);
      else if (sortBy === 'last_synced_at') {
        cmp = (a.lastSyncedAt || '').localeCompare(b.lastSyncedAt || '');
      }
      return sortOrder === 'asc' ? cmp : -cmp;
    });

  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const paged = filtered.slice((page - 1) * pageSize, page * pageSize);

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleSelectAllPage = () => {
    const pageIds = paged.map((a) => a.id);
    const allSelected = pageIds.length > 0 && pageIds.every((id) => selectedIds.has(id));
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (allSelected) {
        pageIds.forEach((id) => next.delete(id));
      } else {
        pageIds.forEach((id) => next.add(id));
      }
      return next;
    });
  };

  const handleConnectToken = async (e: React.FormEvent) => {
    e.preventDefault();
    setWizardLoading(true);
    setFeedback(null);
    try {
      await apiFetch('/api/accounts/token', {
        method: 'POST',
        body: JSON.stringify({ accountName, cfAccountId: cfAccountId.trim(), apiToken: apiToken.trim() }),
      });
      setAccountName('');
      setCfAccountId('');
      setApiToken('');
      setWizardOpen(false);
      setFeedback({ type: 'success', message: 'Cloudflare account verified, encrypted, and synchronized.' });
      await onRefresh();
    } catch (err) {
      setFeedback({ type: 'error', message: err instanceof Error ? err.message : 'Failed to connect account' });
    } finally {
      setWizardLoading(false);
    }
  };

  const handleStartOAuth = async () => {
    setWizardLoading(true);
    setFeedback(null);
    try {
      const redirectUri = `${window.location.origin}/api/accounts/oauth/callback`;
      const res = await apiFetch<{ url: string }>('/api/accounts/oauth/start', {
        method: 'POST',
        body: JSON.stringify({ redirectUri }),
      });
      const popup = window.open(res.url, 'cloudflare_oauth', 'width=640,height=740');
      if (!popup) {
        setFeedback({ type: 'error', message: 'Popup was blocked by browser. Allow popups to authorize Cloudflare OAuth.' });
      }
    } catch (err) {
      setFeedback({ type: 'error', message: err instanceof Error ? err.message : 'Unable to start OAuth flow' });
    } finally {
      setWizardLoading(false);
    }
  };

  const handleTest = async (id: string) => {
    setBusyAccountId(id);
    setFeedback(null);
    try {
      const res = await apiFetch<{ success: boolean; permissions?: string[]; error?: string }>(
        `/api/accounts/${id}/test`,
        { method: 'POST' }
      );
      setFeedback({
        type: 'success',
        message: `Connection verified. Active permissions: ${(res.permissions || []).join(', ')}`,
      });
      await onRefresh();
    } catch (err) {
      setFeedback({ type: 'error', message: err instanceof Error ? err.message : 'Test failed' });
      await onRefresh();
    } finally {
      setBusyAccountId(null);
    }
  };

  const handleSync = async (id: string) => {
    setBusyAccountId(id);
    setFeedback(null);
    try {
      const res = await apiFetch<{ result: { scriptsCount: number; accountName: string } }>(
        `/api/accounts/${id}/sync`,
        { method: 'POST' }
      );
      setFeedback({
        type: 'success',
        message: `Synchronized ${res.result.scriptsCount} Worker(s) from ${res.result.accountName}.`,
      });
      await onRefresh();
    } catch (err) {
      setFeedback({ type: 'error', message: err instanceof Error ? err.message : 'Sync failed' });
      await onRefresh();
    } finally {
      setBusyAccountId(null);
    }
  };

  const handleBulkSync = async () => {
    if (selectedIds.size === 0) return;
    setBulkSyncing(true);
    setFeedback(null);
    try {
      const res = await apiFetch<{ results: Array<{ success: boolean; accountName: string; error?: string }> }>(
        '/api/workers/sync',
        {
          method: 'POST',
          body: JSON.stringify({ accountIds: Array.from(selectedIds) }),
        }
      );
      const ok = res.results.filter((r) => r.success).length;
      const fail = res.results.length - ok;
      setFeedback({
        type: fail === 0 ? 'success' : 'error',
        message: `Bulk sync finished: ${ok} succeeded, ${fail} failed.`,
      });
      await onRefresh();
    } catch (err) {
      setFeedback({ type: 'error', message: err instanceof Error ? err.message : 'Bulk sync failed' });
    } finally {
      setBulkSyncing(false);
    }
  };

  const handleDisconnect = async (acct: CloudflareAccount) => {
    setBusyAccountId(acct.id);
    setFeedback(null);
    try {
      await apiFetch(`/api/accounts/${acct.id}`, { method: 'DELETE' });
      setFeedback({ type: 'success', message: `Disconnected account "${acct.accountName}".` });
      setSelectedIds((prev) => {
        const next = new Set(prev);
        next.delete(acct.id);
        return next;
      });
      await onRefresh();
    } catch (err) {
      setFeedback({ type: 'error', message: err instanceof Error ? err.message : 'Disconnect failed' });
    } finally {
      setBusyAccountId(null);
    }
  };

  const handleRotateSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!rotateAccount) return;
    setWizardLoading(true);
    setFeedback(null);
    try {
      await apiFetch(`/api/accounts/${rotateAccount.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          accountName: accountName.trim() || undefined,
          apiToken: apiToken.trim() || undefined,
        }),
      });
      setRotateAccount(null);
      setAccountName('');
      setApiToken('');
      setFeedback({ type: 'success', message: 'Account details and credentials updated.' });
      await onRefresh();
    } catch (err) {
      setFeedback({ type: 'error', message: err instanceof Error ? err.message : 'Update failed' });
    } finally {
      setWizardLoading(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-slate-900 dark:text-white">
            Cloudflare Accounts
          </h1>
          <p className="text-sm text-slate-500 dark:text-slate-400">
            Connect and monitor 1 to 100+ independent Cloudflare accounts via API Tokens or OAuth 2.0.
          </p>
        </div>

        <div className="flex items-center gap-3">
          {selectedIds.size > 0 && canModify && (
            <button
              type="button"
              onClick={handleBulkSync}
              disabled={bulkSyncing}
              className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 whitespace-nowrap"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${bulkSyncing ? 'animate-spin' : ''}`} />
              <span>Sync Selected ({selectedIds.size})</span>
            </button>
          )}
          {canModify && (
            <button
              type="button"
              onClick={() => {
                setWizardOpen(true);
                setFeedback(null);
              }}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium rounded-md bg-orange-600 hover:bg-orange-700 text-white transition-colors whitespace-nowrap"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Connect Account</span>
            </button>
          )}
        </div>
      </div>

      {feedback && (
        <div
          className={`p-3.5 rounded-md border text-xs flex items-center justify-between gap-3 ${
            feedback.type === 'success'
              ? 'border-emerald-200 dark:border-emerald-900/60 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-800 dark:text-emerald-300'
              : 'border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/40 text-red-800 dark:text-red-300'
          }`}
        >
          <span>{feedback.message}</span>
          <button type="button" onClick={() => setFeedback(null)} className="p-1 hover:opacity-75">
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Search & Filters Toolbar */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-4 flex flex-wrap items-center gap-3">
        <div className="relative flex-1 min-w-[220px]">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
              setPage(1);
            }}
            placeholder="Search by account name or 32-char Account ID..."
            className="w-full pl-9 pr-3 py-2 text-xs rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-orange-500"
          />
        </div>

        <select
          value={statusFilter}
          onChange={(e) => {
            setStatusFilter(e.target.value);
            setPage(1);
          }}
          className="px-3 py-2 text-xs rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-700 dark:text-slate-200"
        >
          <option value="">All Statuses</option>
          <option value="connected">Connected</option>
          <option value="error">Error</option>
          <option value="expired">Expired</option>
          <option value="disconnected">Disconnected</option>
        </select>

        <select
          value={authFilter}
          onChange={(e) => {
            setAuthFilter(e.target.value);
            setPage(1);
          }}
          className="px-3 py-2 text-xs rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-700 dark:text-slate-200"
        >
          <option value="">All Auth Types</option>
          <option value="api_token">API Token</option>
          <option value="oauth">OAuth 2.0</option>
        </select>

        <select
          value={`${sortBy}:${sortOrder}`}
          onChange={(e) => {
            const [col, ord] = e.target.value.split(':') as [typeof sortBy, 'asc' | 'desc'];
            setSortBy(col);
            setSortOrder(ord);
          }}
          className="px-3 py-2 text-xs rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-700 dark:text-slate-200"
        >
          <option value="account_name:asc">Name (A–Z)</option>
          <option value="account_name:desc">Name (Z–A)</option>
          <option value="worker_count:desc">Workers (High–Low)</option>
          <option value="last_synced_at:desc">Recently Synced</option>
          <option value="status:asc">Status</option>
        </select>
      </div>

      {/* Accounts Table */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
        {paged.length === 0 ? (
          <div className="p-12 text-center space-y-2">
            <p className="text-sm font-medium text-slate-900 dark:text-white">
              {accounts.length === 0 ? 'No Cloudflare accounts connected' : 'No accounts match your filters'}
            </p>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              {accounts.length === 0
                ? 'Click "Connect Account" to validate an API Token or authorize via Cloudflare OAuth.'
                : 'Clear search or filter criteria to see all connected accounts.'}
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 text-xs font-medium text-slate-500 dark:text-slate-400">
                  <th className="py-2.5 px-4 w-10">
                    <button type="button" onClick={toggleSelectAllPage} aria-label="Select all on page">
                      {paged.every((a) => selectedIds.has(a.id)) ? (
                        <CheckSquare className="w-4 h-4 text-orange-600" />
                      ) : (
                        <Square className="w-4 h-4 text-slate-400" />
                      )}
                    </button>
                  </th>
                  <th className="py-2.5 px-4">Account Name</th>
                  <th className="py-2.5 px-4">Account ID</th>
                  <th className="py-2.5 px-4">Authentication</th>
                  <th className="py-2.5 px-4">Status</th>
                  <th className="py-2.5 px-4">Last Synchronization</th>
                  <th className="py-2.5 px-4 text-right">Workers</th>
                  <th className="py-2.5 px-4 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80 text-xs">
                {paged.map((acct) => (
                  <tr key={acct.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                    <td className="py-3 px-4">
                      <button type="button" onClick={() => toggleSelect(acct.id)} aria-label={`Select ${acct.accountName}`}>
                        {selectedIds.has(acct.id) ? (
                          <CheckSquare className="w-4 h-4 text-orange-600" />
                        ) : (
                          <Square className="w-4 h-4 text-slate-400" />
                        )}
                      </button>
                    </td>
                    <td className="py-3 px-4">
                      <div className="font-medium text-slate-900 dark:text-white">{acct.accountName}</div>
                      {acct.statusMessage && (
                        <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate max-w-[240px]">
                          {acct.statusMessage}
                        </div>
                      )}
                    </td>
                    <td className="py-3 px-4 font-mono tabular-nums text-slate-600 dark:text-slate-300">
                      {acct.cfAccountId}
                    </td>
                    <td className="py-3 px-4 text-slate-600 dark:text-slate-300">
                      <div>{acct.authType === 'api_token' ? 'API Token' : 'Cloudflare OAuth'}</div>
                      <div className="text-[11px] text-slate-400 font-mono">
                        AES-256-GCM · {acct.keyVersion}
                      </div>
                    </td>
                    <td className="py-3 px-4">
                      <StatusIndicator status={acct.status} />
                    </td>
                    <td className="py-3 px-4 font-mono tabular-nums text-slate-500 dark:text-slate-400">
                      <div>{formatRelativeTime(acct.lastSyncedAt)}</div>
                      {acct.lastSyncedAt && (
                        <div className="text-[11px]">{formatDateTime(acct.lastSyncedAt)}</div>
                      )}
                    </td>
                    <td className="py-3 px-4 text-right font-mono tabular-nums font-medium text-slate-900 dark:text-white">
                      {acct.workerCount}
                    </td>
                    <td className="py-3 px-4">
                      <div className="flex items-center justify-end gap-1.5">
                        {canModify && (
                          <>
                            <button
                              type="button"
                              onClick={() => handleTest(acct.id)}
                              disabled={busyAccountId === acct.id}
                              title="Verify credentials & permissions"
                              className="px-2.5 py-1.5 rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 whitespace-nowrap"
                            >
                              Test
                            </button>
                            <button
                              type="button"
                              onClick={() => handleSync(acct.id)}
                              disabled={busyAccountId === acct.id}
                              title="Synchronize Worker inventory"
                              className="px-2.5 py-1.5 rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 whitespace-nowrap"
                            >
                              Sync
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setRotateAccount(acct);
                                setAccountName(acct.accountName);
                                setApiToken('');
                              }}
                              title="Edit name or rotate API token"
                              className="p-1.5 rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300"
                            >
                              <KeyRound className="w-3.5 h-3.5" />
                            </button>
                          </>
                        )}
                        {canDelete && (
                          <button
                            type="button"
                            onClick={() => handleDisconnect(acct)}
                            disabled={busyAccountId === acct.id}
                            title="Disconnect account"
                            className="p-1.5 rounded border border-slate-200 dark:border-slate-700 hover:bg-red-50 dark:hover:bg-red-950/40 text-red-600 dark:text-red-400"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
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

        {totalPages > 1 && (
          <div className="px-4 py-3 border-t border-slate-200 dark:border-slate-800 flex items-center justify-between text-xs text-slate-500">
            <span>
              Page {page} of {totalPages} ({filtered.length} accounts)
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={page <= 1}
                onClick={() => setPage((p) => p - 1)}
                className="px-3 py-1 rounded border border-slate-200 dark:border-slate-700 disabled:opacity-40"
              >
                Previous
              </button>
              <button
                type="button"
                disabled={page >= totalPages}
                onClick={() => setPage((p) => p + 1)}
                className="px-3 py-1 rounded border border-slate-200 dark:border-slate-700 disabled:opacity-40"
              >
                Next
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Connect Account Wizard Modal */}
      {wizardOpen && (
        <div className="fixed inset-0 z-50 bg-slate-950/60 flex items-center justify-center p-4">
          <div className="w-full max-w-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
            <div className="px-6 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
              <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                Connect Cloudflare Account
              </h2>
              <button type="button" onClick={() => setWizardOpen(false)} className="text-slate-400 hover:text-slate-700 dark:hover:text-white">
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-6 space-y-5">
              <div className="flex items-center gap-1 p-1 bg-slate-100 dark:bg-slate-800 rounded-md">
                <button
                  type="button"
                  onClick={() => setWizardTab('api_token')}
                  className={`flex-1 py-2 px-3 text-xs font-medium rounded transition-colors ${
                    wizardTab === 'api_token'
                      ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white shadow-sm'
                      : 'text-slate-600 dark:text-slate-400'
                  }`}
                >
                  API Token Wizard
                </button>
                <button
                  type="button"
                  onClick={() => setWizardTab('oauth')}
                  className={`flex-1 py-2 px-3 text-xs font-medium rounded transition-colors ${
                    wizardTab === 'oauth'
                      ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white shadow-sm'
                      : 'text-slate-600 dark:text-slate-400'
                  }`}
                >
                  Cloudflare OAuth 2.0
                </button>
              </div>

              {wizardTab === 'api_token' ? (
                <form onSubmit={handleConnectToken} className="space-y-4">
                  <div className="p-3 rounded-md bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs text-slate-600 dark:text-slate-400 space-y-1">
                    <div className="flex items-center gap-1.5 font-medium text-slate-800 dark:text-slate-200">
                      <ShieldCheck className="w-3.5 h-3.5 text-orange-600" />
                      <span>Required Cloudflare API Token Permissions</span>
                    </div>
                    <p>
                      Create a scoped token in Cloudflare Dashboard with{' '}
                      <span className="font-mono text-slate-800 dark:text-slate-200">Account Settings:Read</span> and{' '}
                      <span className="font-mono text-slate-800 dark:text-slate-200">Workers Scripts:Edit</span>.
                    </p>
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                      Display Name
                    </label>
                    <input
                      type="text"
                      value={accountName}
                      onChange={(e) => setAccountName(e.target.value)}
                      placeholder="Production EU Account"
                      className="w-full px-3 py-2 text-xs rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                      Cloudflare Account ID (32-character hex)
                    </label>
                    <input
                      type="text"
                      required
                      pattern="[a-fA-F0-9]{32}"
                      value={cfAccountId}
                      onChange={(e) => setCfAccountId(e.target.value)}
                      placeholder="e.g. 01a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6"
                      className="w-full px-3 py-2 text-xs font-mono rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                      API Token (encrypted at rest via AES-256-GCM)
                    </label>
                    <input
                      type="password"
                      required
                      value={apiToken}
                      onChange={(e) => setApiToken(e.target.value)}
                      placeholder="Paste Cloudflare API Token"
                      className="w-full px-3 py-2 text-xs font-mono rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                    />
                  </div>

                  <div className="flex justify-end gap-2 pt-2">
                    <button
                      type="button"
                      onClick={() => setWizardOpen(false)}
                      className="px-4 py-2 text-xs font-medium rounded-md border border-slate-200 dark:border-slate-700"
                    >
                      Cancel
                    </button>
                    <button
                      type="submit"
                      disabled={wizardLoading}
                      className="px-4 py-2 text-xs font-medium rounded-md bg-orange-600 hover:bg-orange-700 text-white disabled:opacity-50"
                    >
                      {wizardLoading ? 'Verifying with Cloudflare...' : 'Verify & Connect'}
                    </button>
                  </div>
                </form>
              ) : (
                <div className="space-y-4 text-xs">
                  <p className="text-slate-600 dark:text-slate-400 leading-relaxed">
                    Authorize FlareOS via Cloudflare OAuth 2.0 (Authorization Code + PKCE). Only accounts explicitly
                    granted during consent will be connected.
                  </p>

                  {oauthConfig && (
                    <div className="p-3 rounded-md bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 space-y-2">
                      <div>
                        <span className="text-slate-500">Server OAuth Status: </span>
                        <span className={oauthConfig.configured ? 'text-emerald-600 font-medium' : 'text-amber-600 font-medium'}>
                          {oauthConfig.configured ? 'Configured' : 'Client credentials missing (CLOUDFLARE_OAUTH_CLIENT_ID / SECRET)'}
                        </span>
                      </div>
                      <div>
                        <div className="text-slate-500 mb-0.5">Callback URL to register in Cloudflare OAuth App:</div>
                        <code className="block p-2 rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 font-mono text-[11px] break-all">
                          {oauthConfig.redirectUri}
                        </code>
                      </div>
                      <div>
                        <div className="text-slate-500 mb-0.5">Requested Scopes:</div>
                        <code className="block font-mono text-[11px] text-slate-700 dark:text-slate-300 break-all">
                          {oauthConfig.scopes}
                        </code>
                      </div>
                    </div>
                  )}

                  <div className="flex justify-end gap-2 pt-2">
                    <button
                      type="button"
                      onClick={() => setWizardOpen(false)}
                      className="px-4 py-2 text-xs font-medium rounded-md border border-slate-200 dark:border-slate-700"
                    >
                      Close
                    </button>
                    <button
                      type="button"
                      onClick={handleStartOAuth}
                      disabled={wizardLoading || !oauthConfig?.configured}
                      className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium rounded-md bg-orange-600 hover:bg-orange-700 text-white disabled:opacity-50"
                    >
                      <ExternalLink className="w-3.5 h-3.5" />
                      <span>Authorize with Cloudflare</span>
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Rotate Token / Rename Modal */}
      {rotateAccount && (
        <div className="fixed inset-0 z-50 bg-slate-950/60 flex items-center justify-center p-4">
          <div className="w-full max-w-md bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
            <div className="px-6 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
              <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                Update Account / Rotate Token
              </h2>
              <button type="button" onClick={() => setRotateAccount(null)} className="text-slate-400">
                <X className="w-4 h-4" />
              </button>
            </div>
            <form onSubmit={handleRotateSave} className="p-6 space-y-4">
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Account Name
                </label>
                <input
                  type="text"
                  required
                  value={accountName}
                  onChange={(e) => setAccountName(e.target.value)}
                  className="w-full px-3 py-2 text-xs rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  New API Token (leave blank to keep existing encrypted token)
                </label>
                <input
                  type="password"
                  value={apiToken}
                  onChange={(e) => setApiToken(e.target.value)}
                  placeholder="Enter replacement API token"
                  className="w-full px-3 py-2 text-xs font-mono rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                />
              </div>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setRotateAccount(null)}
                  className="px-4 py-2 text-xs font-medium rounded-md border border-slate-200 dark:border-slate-700"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={wizardLoading}
                  className="px-4 py-2 text-xs font-medium rounded-md bg-orange-600 hover:bg-orange-700 text-white"
                >
                  {wizardLoading ? 'Saving...' : 'Save Changes'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
