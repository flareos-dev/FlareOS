import { ArrowRight, RefreshCw } from 'lucide-react';
import { formatRelativeTime } from '../lib/api';
import type { CloudflareAccount, DeploymentJob, OverviewMetrics } from '../types/api';
import { StatusIndicator } from './StatusIndicator';

interface OverviewViewProps {
  metrics: OverviewMetrics | null;
  accounts: CloudflareAccount[];
  deployments: DeploymentJob[];
  onNavigate: (tab: string) => void;
  onSyncAll: () => Promise<void>;
  syncing: boolean;
}

export function OverviewView({
  metrics,
  accounts,
  deployments,
  onNavigate,
  onSyncAll,
  syncing,
}: OverviewViewProps) {
  const kpis = [
    { label: 'Total Accounts', value: metrics?.totalAccounts ?? 0 },
    { label: 'Connected Accounts', value: metrics?.connectedAccounts ?? 0 },
    { label: 'Disconnected / Errors', value: metrics?.disconnectedAccounts ?? 0 },
    { label: 'Total Workers', value: metrics?.totalWorkers ?? 0 },
    { label: 'Successful Deployments', value: metrics?.successfulDeployments ?? 0 },
    { label: 'Failed Deployments', value: metrics?.failedDeployments ?? 0 },
    { label: 'Running / Queued', value: metrics?.runningDeployments ?? 0 },
    {
      label: 'Avg Deploy Duration',
      value: metrics?.avgDurationMs ? `${metrics.avgDurationMs} ms` : '—',
    },
  ];

  return (
    <div className="space-y-8">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-slate-900 dark:text-white">
            Platform Overview
          </h1>
          <p className="text-sm text-slate-500 dark:text-slate-400">
            Live account connectivity, synchronized Worker inventory, and deployment pipeline activity.
          </p>
        </div>
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={onSyncAll}
            disabled={syncing || accounts.length === 0}
            className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${syncing ? 'animate-spin' : ''}`} />
            <span>{syncing ? 'Synchronizing...' : 'Sync All Accounts'}</span>
          </button>
          <button
            type="button"
            onClick={() => onNavigate('deployments')}
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium rounded-md bg-orange-600 hover:bg-orange-700 text-white transition-colors whitespace-nowrap shrink-0"
          >
            <span>New Bulk Deployment</span>
            <ArrowRight className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* 8 Overview Metrics Grid */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
        {kpis.map((item) => (
          <div
            key={item.label}
            className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-4"
          >
            <p className="text-xs text-slate-500 dark:text-slate-400">{item.label}</p>
            <p className="mt-2 text-2xl font-semibold font-mono tabular-nums text-slate-900 dark:text-white">
              {item.value}
            </p>
          </div>
        ))}
      </div>

      {/* Connected Accounts Summary Table */}
      <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-4">
          <div>
            <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
              Cloudflare Accounts
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              {accounts.length} configured account(s) across API Token and OAuth connections
            </p>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('accounts')}
            className="text-xs font-medium text-orange-600 dark:text-orange-400 hover:underline whitespace-nowrap"
          >
            Manage Accounts
          </button>
        </div>

        {accounts.length === 0 ? (
          <div className="p-10 text-center space-y-3">
            <p className="text-sm font-medium text-slate-900 dark:text-white">
              No Cloudflare accounts connected yet
            </p>
            <p className="text-xs text-slate-500 dark:text-slate-400 max-w-md mx-auto">
              Connect your first Cloudflare account using an API Token or Cloudflare OAuth to synchronize
              existing Workers and enable multi-account deployments.
            </p>
            <button
              type="button"
              onClick={() => onNavigate('accounts')}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium rounded-md bg-orange-600 hover:bg-orange-700 text-white transition-colors"
            >
              Connect Cloudflare Account
            </button>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 text-xs font-medium text-slate-500 dark:text-slate-400">
                  <th className="py-2.5 px-4">Account Name</th>
                  <th className="py-2.5 px-4">Account ID</th>
                  <th className="py-2.5 px-4">Auth Type</th>
                  <th className="py-2.5 px-4">Status</th>
                  <th className="py-2.5 px-4">Last Sync</th>
                  <th className="py-2.5 px-4 text-right">Workers</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80 text-xs">
                {accounts.slice(0, 8).map((acct) => (
                  <tr
                    key={acct.id}
                    className="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors"
                  >
                    <td className="py-2.5 px-4 font-medium text-slate-900 dark:text-white">
                      {acct.accountName}
                    </td>
                    <td className="py-2.5 px-4 font-mono tabular-nums text-slate-500 dark:text-slate-400">
                      {acct.cfAccountId}
                    </td>
                    <td className="py-2.5 px-4 text-slate-600 dark:text-slate-300">
                      {acct.authType === 'api_token' ? 'API Token' : 'OAuth 2.0'}
                    </td>
                    <td className="py-2.5 px-4">
                      <StatusIndicator status={acct.status} />
                    </td>
                    <td className="py-2.5 px-4 font-mono tabular-nums text-slate-500 dark:text-slate-400">
                      {formatRelativeTime(acct.lastSyncedAt)}
                    </td>
                    <td className="py-2.5 px-4 text-right font-mono tabular-nums font-medium text-slate-900 dark:text-white">
                      {acct.workerCount}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Recent Deployment Activity */}
      <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-4">
          <div>
            <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
              Recent Deployment Activity
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Latest per-account deployment executions and queue states
            </p>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('history')}
            className="text-xs font-medium text-orange-600 dark:text-orange-400 hover:underline whitespace-nowrap"
          >
            View History
          </button>
        </div>

        {deployments.length === 0 ? (
          <div className="p-8 text-center text-xs text-slate-500 dark:text-slate-400">
            No deployments have been executed yet. Create a Worker project and launch a deployment batch to see activity here.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 text-xs font-medium text-slate-500 dark:text-slate-400">
                  <th className="py-2.5 px-4">Project / Script</th>
                  <th className="py-2.5 px-4">Target Account</th>
                  <th className="py-2.5 px-4">Mode</th>
                  <th className="py-2.5 px-4">Status</th>
                  <th className="py-2.5 px-4 text-right">Duration</th>
                  <th className="py-2.5 px-4 text-right">Queued</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80 text-xs">
                {deployments.slice(0, 8).map((job) => (
                  <tr key={job.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                    <td className="py-2.5 px-4">
                      <div className="font-medium text-slate-900 dark:text-white">
                        {job.target_script_name}
                      </div>
                      <div className="text-slate-500 dark:text-slate-400">
                        {job.project_name} · {job.environment_name}
                      </div>
                    </td>
                    <td className="py-2.5 px-4 text-slate-700 dark:text-slate-300">
                      {job.account_name}
                    </td>
                    <td className="py-2.5 px-4 font-mono text-slate-600 dark:text-slate-400">
                      {job.mode}
                    </td>
                    <td className="py-2.5 px-4">
                      <StatusIndicator status={job.status} />
                    </td>
                    <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-600 dark:text-slate-400">
                      {job.duration_ms ? `${job.duration_ms} ms` : '—'}
                    </td>
                    <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-500 dark:text-slate-400">
                      {formatRelativeTime(job.created_at)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
