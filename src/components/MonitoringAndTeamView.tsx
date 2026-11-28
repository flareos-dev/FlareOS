import React, { useCallback, useEffect, useState } from 'react';
import { Bell, Copy, Moon, Play, Plus, RefreshCw, Shield, Sun, Terminal, Trash2, UserPlus, X } from 'lucide-react';
import { apiFetch, formatDateTime } from '../lib/api';
import type {
  AlertDelivery,
  AlertWebhook,
  AuthUser,
  CloudflareAccount,
  OverviewMetrics,
  Role,
  TeamMember,
  WorkerAnalyticsResponse,
  WorkerTailSession,
} from '../types/api';
import { StatusIndicator } from './StatusIndicator';

interface MonitoringViewProps {
  metrics: OverviewMetrics | null;
  accounts?: CloudflareAccount[];
  userRole?: Role;
}

export function MonitoringView({ metrics, accounts = [], userRole = 'developer' }: MonitoringViewProps) {
  const connectedAccounts = accounts.filter((a) => a.status === 'connected');
  const [logTab, setLogTab] = useState<'deployments' | 'audit' | 'sync' | 'analytics' | 'alerts'>('deployments');
  const [activity, setActivity] = useState<{
    auditLogs: Array<Record<string, unknown>>;
    deploymentErrors: Array<Record<string, unknown>>;
    syncErrors: Array<Record<string, unknown>>;
    recentAttempts: Array<Record<string, unknown>>;
  } | null>(null);

  // Edge Analytics & Live Tail state
  const [analyticsAccountId, setAnalyticsAccountId] = useState(connectedAccounts[0]?.id || '');
  const [analyticsScriptName, setAnalyticsScriptName] = useState('');
  const [analyticsHours, setAnalyticsHours] = useState(24);
  const [analytics, setAnalytics] = useState<WorkerAnalyticsResponse | null>(null);
  const [tailSessions, setTailSessions] = useState<WorkerTailSession[]>([]);
  const [tailScriptInput, setTailScriptInput] = useState('');
  const [obsBusy, setObsBusy] = useState(false);
  const [obsFeedback, setObsFeedback] = useState<string | null>(null);

  // Alert Webhooks state
  const [webhooks, setWebhooks] = useState<AlertWebhook[]>([]);
  const [alertDeliveries, setAlertDeliveries] = useState<AlertDelivery[]>([]);
  const [availableEvents, setAvailableEvents] = useState<string[]>([]);
  const [newHookName, setNewHookName] = useState('');
  const [newHookProvider, setNewHookProvider] = useState<'slack' | 'discord' | 'webhook'>('slack');
  const [newHookUrl, setNewHookUrl] = useState('');
  const [newHookSecret, setNewHookSecret] = useState('');
  const [newHookEvents, setNewHookEvents] = useState<string[]>([
    'deployment.failed',
    'worker.drift_detected',
    'proxy.unhealthy',
    'canary.auto_rollback',
  ]);
  const [hookFeedback, setHookFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

  const isAdmin = userRole === 'org_admin' || userRole === 'super_admin';
  const canWrite = userRole !== 'viewer';

  useEffect(() => {
    if (!analyticsAccountId && connectedAccounts.length > 0) {
      setAnalyticsAccountId(connectedAccounts[0].id);
    }
  }, [connectedAccounts, analyticsAccountId]);

  const loadAnalyticsAndTails = useCallback(async () => {
    setObsBusy(true);
    setObsFeedback(null);
    try {
      const params = new URLSearchParams({ hours: String(analyticsHours) });
      if (analyticsAccountId) params.set('accountId', analyticsAccountId);
      if (analyticsScriptName.trim()) params.set('scriptName', analyticsScriptName.trim());
      const [anRes, tailRes] = await Promise.all([
        apiFetch<WorkerAnalyticsResponse>(`/api/observability/analytics?${params.toString()}`),
        apiFetch<{ sessions: WorkerTailSession[] }>('/api/observability/tails'),
      ]);
      setAnalytics(anRes);
      setTailSessions(tailRes.sessions);
    } catch (err) {
      setObsFeedback(err instanceof Error ? err.message : 'Failed to query edge analytics');
    } finally {
      setObsBusy(false);
    }
  }, [analyticsAccountId, analyticsScriptName, analyticsHours]);

  const loadAlerts = useCallback(async () => {
    try {
      const res = await apiFetch<{
        availableEvents: string[];
        webhooks: AlertWebhook[];
        deliveries: AlertDelivery[];
      }>('/api/observability/alerts');
      setAvailableEvents(res.availableEvents);
      setWebhooks(res.webhooks);
      setAlertDeliveries(res.deliveries);
    } catch {
      // Ignore
    }
  }, []);

  useEffect(() => {
    if (logTab === 'analytics') {
      loadAnalyticsAndTails();
    } else if (logTab === 'alerts') {
      loadAlerts();
    }
  }, [logTab, loadAnalyticsAndTails, loadAlerts]);

  const handleStartTail = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!analyticsAccountId || !tailScriptInput.trim()) return;
    setObsBusy(true);
    setObsFeedback(null);
    try {
      await apiFetch('/api/observability/tails', {
        method: 'POST',
        body: JSON.stringify({
          cloudflareAccountId: analyticsAccountId,
          scriptName: tailScriptInput.trim(),
        }),
      });
      setTailScriptInput('');
      await loadAnalyticsAndTails();
    } catch (err) {
      setObsFeedback(err instanceof Error ? err.message : 'Failed to create tail session');
    } finally {
      setObsBusy(false);
    }
  };

  const handleCloseTail = async (sessionId: string) => {
    await apiFetch(`/api/observability/tails/${sessionId}`, { method: 'DELETE' });
    await loadAnalyticsAndTails();
  };

  const handleCreateWebhook = async (e: React.FormEvent) => {
    e.preventDefault();
    setHookFeedback(null);
    try {
      await apiFetch('/api/observability/alerts', {
        method: 'POST',
        body: JSON.stringify({
          name: newHookName.trim(),
          provider: newHookProvider,
          targetUrl: newHookUrl.trim(),
          signingSecret: newHookSecret.trim() || undefined,
          events: newHookEvents,
        }),
      });
      setNewHookName('');
      setNewHookUrl('');
      setNewHookSecret('');
      setHookFeedback({ type: 'success', message: 'Alert webhook registered.' });
      await loadAlerts();
    } catch (err) {
      setHookFeedback({ type: 'error', message: err instanceof Error ? err.message : 'Failed to add webhook' });
    }
  };

  const handleTestWebhook = async (hookId: string) => {
    setHookFeedback(null);
    try {
      const res = await apiFetch<{ status: string; httpStatus: number | null; errorMessage: string | null }>(
        `/api/observability/alerts/${hookId}/test`,
        { method: 'POST' }
      );
      setHookFeedback({
        type: res.status === 'sent' ? 'success' : 'error',
        message:
          res.status === 'sent'
            ? `Test alert delivered (HTTP ${res.httpStatus}).`
            : res.errorMessage || 'Test delivery failed.',
      });
      await loadAlerts();
    } catch (err) {
      setHookFeedback({ type: 'error', message: err instanceof Error ? err.message : 'Test failed' });
    }
  };

  const handleToggleWebhook = async (hook: AlertWebhook) => {
    await apiFetch(`/api/observability/alerts/${hook.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ enabled: !hook.enabled }),
    });
    await loadAlerts();
  };

  const handleDeleteWebhook = async (hookId: string) => {
    await apiFetch(`/api/observability/alerts/${hookId}`, { method: 'DELETE' });
    await loadAlerts();
  };

  useEffect(() => {
    apiFetch<{
      auditLogs: Array<Record<string, unknown>>;
      deploymentErrors: Array<Record<string, unknown>>;
      syncErrors: Array<Record<string, unknown>>;
      recentAttempts: Array<Record<string, unknown>>;
    }>('/api/monitoring/activity')
      .then(setActivity)
      .catch(() => setActivity(null));
  }, []);

  const successRate =
    metrics && metrics.totalDeployments > 0
      ? Math.round((metrics.successfulDeployments / metrics.totalDeployments) * 100)
      : null;

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-semibold tracking-tight text-slate-900 dark:text-white">
          Monitoring & Logs
        </h1>
        <p className="text-sm text-slate-500 dark:text-slate-400">
          Separated application audit logs, queue deployment attempts, synchronization failures, and Worker runtime guidance.
        </p>
      </div>

      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-4">
          <div className="text-xs text-slate-500">Deployment Success Rate</div>
          <div className="mt-1.5 text-2xl font-mono font-semibold tabular-nums">
            {successRate !== null ? `${successRate}%` : '—'}
          </div>
        </div>
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-4">
          <div className="text-xs text-slate-500">Queue Retry Attempts</div>
          <div className="mt-1.5 text-2xl font-mono font-semibold tabular-nums">
            {metrics?.retryAttempts ?? 0}
          </div>
        </div>
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-4">
          <div className="text-xs text-slate-500">Sync Errors</div>
          <div className="mt-1.5 text-2xl font-mono font-semibold tabular-nums">
            {metrics?.syncErrorAccounts ?? 0}
          </div>
        </div>
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-4">
          <div className="text-xs text-slate-500">Average Duration</div>
          <div className="mt-1.5 text-2xl font-mono font-semibold tabular-nums">
            {metrics?.avgDurationMs ? `${metrics.avgDurationMs} ms` : '—'}
          </div>
        </div>
      </div>

      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
        <div className="px-5 pt-3 border-b border-slate-200 dark:border-slate-800 flex flex-wrap gap-6 text-xs font-medium">
          {[
            { id: 'deployments', label: 'Deployment & Queue Logs' },
            { id: 'audit', label: 'Application Audit Logs' },
            { id: 'sync', label: 'Account Sync Failures' },
            { id: 'analytics', label: 'Edge Analytics & Live Tail' },
            { id: 'alerts', label: 'Alerting Webhooks' },
          ].map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setLogTab(t.id as typeof logTab)}
              className={`pb-2.5 border-b-2 transition-colors ${
                logTab === t.id
                  ? 'border-orange-600 text-orange-600 dark:text-orange-400'
                  : 'border-transparent text-slate-500 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>

        <div className="p-5">
          {logTab === 'deployments' && (
            <div className="space-y-4">
              {(!activity || activity.recentAttempts.length === 0) ? (
                <p className="text-xs text-slate-500">No deployment queue attempts recorded yet.</p>
              ) : (
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500">
                      <th className="py-2 px-3">Started</th>
                      <th className="py-2 px-3">Account / Script</th>
                      <th className="py-2 px-3">Attempt</th>
                      <th className="py-2 px-3">HTTP / Ray ID</th>
                      <th className="py-2 px-3">Result</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                    {activity.recentAttempts.map((a) => (
                      <tr key={String(a.id)}>
                        <td className="py-2 px-3 font-mono text-slate-500">
                          {formatDateTime(String(a.started_at))}
                        </td>
                        <td className="py-2 px-3">
                          {String(a.account_name)} · <span className="font-mono">{String(a.target_script_name)}</span>
                        </td>
                        <td className="py-2 px-3 font-mono">#{String(a.attempt_number)}</td>
                        <td className="py-2 px-3 font-mono text-slate-500">
                          {String(a.http_status || '—')} · {String(a.cf_ray_id || '—')}
                        </td>
                        <td className="py-2 px-3">
                          <StatusIndicator status={String(a.status)} />
                          {Boolean(a.error_message) && (
                            <div className="text-[11px] text-red-500">{String(a.error_message)}</div>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          )}

          {logTab === 'audit' && (
            <div>
              {(!activity || activity.auditLogs.length === 0) ? (
                <p className="text-xs text-slate-500">No audit log events recorded yet.</p>
              ) : (
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500">
                      <th className="py-2 px-3">Timestamp</th>
                      <th className="py-2 px-3">Actor</th>
                      <th className="py-2 px-3">Action</th>
                      <th className="py-2 px-3">Resource</th>
                      <th className="py-2 px-3">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                    {activity.auditLogs.map((l) => (
                      <tr key={String(l.id)}>
                        <td className="py-2 px-3 font-mono text-slate-500">
                          {formatDateTime(String(l.created_at))}
                        </td>
                        <td className="py-2 px-3">{String(l.actor_email || 'System')}</td>
                        <td className="py-2 px-3 font-mono">{String(l.action)}</td>
                        <td className="py-2 px-3 font-mono text-slate-500">
                          {String(l.resource_type)} {l.resource_id ? `· ${String(l.resource_id).slice(0, 12)}` : ''}
                        </td>
                        <td className="py-2 px-3">
                          <StatusIndicator status={String(l.status)} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          )}

          {logTab === 'sync' && (
            <div>
              {(!activity || activity.syncErrors.length === 0) ? (
                <p className="text-xs text-slate-500">No active account synchronization failures.</p>
              ) : (
                <div className="space-y-2 text-xs">
                  {activity.syncErrors.map((s) => (
                    <div
                      key={String(s.id)}
                      className="p-3 rounded border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/30"
                    >
                      <div className="font-semibold text-red-800 dark:text-red-300">
                        {String(s.account_name)} ({String(s.cf_account_id)})
                      </div>
                      <div className="text-red-700 dark:text-red-400 mt-0.5">
                        {String(s.sync_error || s.status_message)}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {logTab === 'analytics' && (
            <div className="space-y-6 text-xs">
              <div className="flex flex-wrap items-end justify-between gap-3">
                <div className="flex flex-wrap items-center gap-3">
                  <div>
                    <label className="block text-slate-500 mb-1">Account</label>
                    <select
                      value={analyticsAccountId}
                      onChange={(e) => setAnalyticsAccountId(e.target.value)}
                      className="px-3 py-1.5 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
                    >
                      {connectedAccounts.length === 0 && <option value="">No connected accounts</option>}
                      {connectedAccounts.map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.accountName}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block text-slate-500 mb-1">Script Filter (Optional)</label>
                    <input
                      type="text"
                      value={analyticsScriptName}
                      onChange={(e) => setAnalyticsScriptName(e.target.value)}
                      placeholder="All scripts"
                      className="px-3 py-1.5 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 font-mono"
                    />
                  </div>
                  <div>
                    <label className="block text-slate-500 mb-1">Window</label>
                    <select
                      value={analyticsHours}
                      onChange={(e) => setAnalyticsHours(Number(e.target.value))}
                      className="px-3 py-1.5 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
                    >
                      <option value={6}>Last 6 hours</option>
                      <option value={24}>Last 24 hours</option>
                      <option value={72}>Last 72 hours</option>
                      <option value={168}>Last 7 days</option>
                    </select>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={loadAnalyticsAndTails}
                  disabled={obsBusy}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${obsBusy ? 'animate-spin' : ''}`} />
                  <span>Query GraphQL</span>
                </button>
              </div>

              {obsFeedback && (
                <div className="p-3 rounded border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/30 text-red-700 dark:text-red-300">
                  {obsFeedback}
                </div>
              )}

              {analytics?.graphqlError && (
                <div className="p-3 rounded border border-amber-200 dark:border-amber-900/60 bg-amber-50 dark:bg-amber-950/30 text-amber-800 dark:text-amber-300">
                  Cloudflare GraphQL notice: {analytics.graphqlError}
                </div>
              )}

              <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
                <div className="p-3 rounded border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950">
                  <div className="text-slate-500">Edge Requests</div>
                  <div className="mt-1 text-lg font-mono font-semibold tabular-nums">
                    {analytics?.summary.requests ?? 0}
                  </div>
                </div>
                <div className="p-3 rounded border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950">
                  <div className="text-slate-500">Edge Error Rate</div>
                  <div className="mt-1 text-lg font-mono font-semibold tabular-nums">
                    {analytics?.summary.errorRatePercent ?? 0}%
                  </div>
                </div>
                <div className="p-3 rounded border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950">
                  <div className="text-slate-500">CPU P99</div>
                  <div className="mt-1 text-lg font-mono font-semibold tabular-nums">
                    {analytics?.summary.cpuTimeP99Us ?? 0} us
                  </div>
                </div>
                <div className="p-3 rounded border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950">
                  <div className="text-slate-500">Proxy Gateway Req</div>
                  <div className="mt-1 text-lg font-mono font-semibold tabular-nums">
                    {analytics?.proxyTelemetry.totalRequests ?? 0}
                  </div>
                </div>
                <div className="p-3 rounded border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950">
                  <div className="text-slate-500">Proxy Avg Latency</div>
                  <div className="mt-1 text-lg font-mono font-semibold tabular-nums">
                    {analytics?.proxyTelemetry.avgLatencyMs ?? 0} ms
                  </div>
                </div>
              </div>

              {analytics && analytics.buckets.length > 0 && (
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500">
                      <th className="py-2 px-3">Hour</th>
                      <th className="py-2 px-3">Script</th>
                      <th className="py-2 px-3 text-right">Requests</th>
                      <th className="py-2 px-3 text-right">Errors</th>
                      <th className="py-2 px-3 text-right">CPU P50 / P99 (us)</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                    {analytics.buckets.slice(0, 24).map((b, i) => (
                      <tr key={i}>
                        <td className="py-2 px-3 font-mono text-slate-500">{formatDateTime(b.datetimeHour)}</td>
                        <td className="py-2 px-3 font-mono">{b.scriptName}</td>
                        <td className="py-2 px-3 text-right font-mono tabular-nums">{b.requests}</td>
                        <td className="py-2 px-3 text-right font-mono tabular-nums">{b.errors}</td>
                        <td className="py-2 px-3 text-right font-mono tabular-nums">
                          {b.cpuTimeP50Us} / {b.cpuTimeP99Us}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}

              {/* Live Tail Session Provisioning */}
              <div className="pt-4 border-t border-slate-200 dark:border-slate-800 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h3 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-1.5">
                      <Terminal className="w-4 h-4 text-orange-600" />
                      <span>Cloudflare Workers Live Tail Sessions</span>
                    </h3>
                    <p className="text-slate-500">
                      Provision ephemeral WebSocket tail URLs directly on target Cloudflare accounts or stream via Wrangler.
                    </p>
                  </div>
                  {canWrite && analyticsAccountId && (
                    <form onSubmit={handleStartTail} className="flex items-center gap-2">
                      <input
                        type="text"
                        required
                        value={tailScriptInput}
                        onChange={(e) => setTailScriptInput(e.target.value)}
                        placeholder="worker-script-name"
                        className="px-3 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 font-mono"
                      />
                      <button
                        type="submit"
                        disabled={obsBusy}
                        className="px-3 py-1.5 rounded bg-orange-600 text-white font-medium hover:bg-orange-500 disabled:opacity-50"
                      >
                        Start Tail Session
                      </button>
                    </form>
                  )}
                </div>

                {tailSessions.length === 0 ? (
                  <p className="text-slate-500">No live tail sessions created yet.</p>
                ) : (
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500">
                        <th className="py-2 px-3">Script · Account</th>
                        <th className="py-2 px-3">WebSocket Tail URL</th>
                        <th className="py-2 px-3">Status / Expiry</th>
                        <th className="py-2 px-3 text-right">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                      {tailSessions.map((ts) => (
                        <tr key={ts.id}>
                          <td className="py-2 px-3">
                            <span className="font-mono font-medium">{ts.script_name}</span> · {ts.account_name}
                          </td>
                          <td className="py-2 px-3 font-mono text-[11px] text-slate-500">
                            <div className="flex items-center gap-1.5">
                              <span className="truncate max-w-xs">{ts.tail_url}</span>
                              <button
                                type="button"
                                onClick={() => navigator.clipboard?.writeText(ts.tail_url)}
                                className="p-1 hover:text-orange-600"
                                title="Copy WebSocket URL"
                              >
                                <Copy className="w-3 h-3" />
                              </button>
                            </div>
                          </td>
                          <td className="py-2 px-3">
                            <StatusIndicator status={ts.status} />
                            <div className="text-[11px] font-mono text-slate-500">
                              expires {formatDateTime(ts.expires_at)}
                            </div>
                          </td>
                          <td className="py-2 px-3 text-right">
                            {ts.status === 'active' && canWrite && (
                              <button
                                type="button"
                                onClick={() => handleCloseTail(ts.id)}
                                className="px-2.5 py-1 rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
                              >
                                Close
                              </button>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            </div>
          )}

          {logTab === 'alerts' && (
            <div className="space-y-6 text-xs">
              {hookFeedback && (
                <div
                  className={`p-3 rounded border flex items-center justify-between ${
                    hookFeedback.type === 'success'
                      ? 'border-emerald-200 dark:border-emerald-900/60 bg-emerald-50 dark:bg-emerald-950/30 text-emerald-700 dark:text-emerald-300'
                      : 'border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/30 text-red-700 dark:text-red-300'
                  }`}
                >
                  <span>{hookFeedback.message}</span>
                  <button type="button" onClick={() => setHookFeedback(null)}>
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              )}

              {isAdmin && (
                <form
                  onSubmit={handleCreateWebhook}
                  className="p-4 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 space-y-3"
                >
                  <div className="font-semibold text-slate-900 dark:text-white flex items-center gap-1.5">
                    <Bell className="w-3.5 h-3.5 text-orange-600" />
                    <span>Add Alert Webhook (Slack, Discord, or HMAC-Signed JSON)</span>
                  </div>
                  <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
                    <input
                      type="text"
                      required
                      value={newHookName}
                      onChange={(e) => setNewHookName(e.target.value)}
                      placeholder="Ops Slack Channel"
                      className="px-3 py-2 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
                    />
                    <select
                      value={newHookProvider}
                      onChange={(e) => setNewHookProvider(e.target.value as 'slack' | 'discord' | 'webhook')}
                      className="px-3 py-2 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
                    >
                      <option value="slack">Slack Incoming Webhook</option>
                      <option value="discord">Discord Webhook</option>
                      <option value="webhook">Custom JSON Webhook</option>
                    </select>
                    <input
                      type="url"
                      required
                      value={newHookUrl}
                      onChange={(e) => setNewHookUrl(e.target.value)}
                      placeholder="https://hooks.slack.com/services/..."
                      className="px-3 py-2 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 font-mono"
                    />
                    <input
                      type="password"
                      value={newHookSecret}
                      onChange={(e) => setNewHookSecret(e.target.value)}
                      placeholder="Signing secret (optional)"
                      className="px-3 py-2 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 font-mono"
                    />
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex flex-wrap gap-3">
                      {(availableEvents.length > 0
                        ? availableEvents
                        : [
                            'deployment.failed',
                            'worker.drift_detected',
                            'proxy.unhealthy',
                            'canary.auto_rollback',
                            'git.deploy_triggered',
                            'account.token_expiring',
                          ]
                      ).map((ev) => {
                        const checked = newHookEvents.includes(ev);
                        return (
                          <label key={ev} className="inline-flex items-center gap-1.5 cursor-pointer font-mono">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={(e) =>
                                setNewHookEvents((prev) =>
                                  e.target.checked ? [...prev, ev] : prev.filter((x) => x !== ev)
                                )
                              }
                            />
                            <span>{ev}</span>
                          </label>
                        );
                      })}
                    </div>
                    <button
                      type="submit"
                      className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded bg-orange-600 text-white font-medium hover:bg-orange-500"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      <span>Add Webhook</span>
                    </button>
                  </div>
                </form>
              )}

              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500">
                    <th className="py-2 px-3">Channel</th>
                    <th className="py-2 px-3">Events</th>
                    <th className="py-2 px-3">Last Delivery</th>
                    <th className="py-2 px-3">Status</th>
                    <th className="py-2 px-3 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {webhooks.length === 0 && (
                    <tr>
                      <td colSpan={5} className="py-6 text-center text-slate-500">
                        No alert webhooks configured yet.
                      </td>
                    </tr>
                  )}
                  {webhooks.map((w) => (
                    <tr key={w.id}>
                      <td className="py-2.5 px-3">
                        <div className="font-medium text-slate-900 dark:text-white">
                          {w.name} · <span className="font-mono text-slate-500">{w.provider}</span>
                        </div>
                        <div className="font-mono text-[11px] text-slate-500 truncate max-w-xs">{w.target_url}</div>
                      </td>
                      <td className="py-2.5 px-3 font-mono text-[11px] text-slate-500">
                        {w.events.join(', ')}
                      </td>
                      <td className="py-2.5 px-3 font-mono text-[11px] text-slate-500">
                        {w.last_triggered_at
                          ? `${formatDateTime(w.last_triggered_at)} (HTTP ${w.last_status_code ?? '—'})`
                          : 'Never'}
                      </td>
                      <td className="py-2.5 px-3">
                        <StatusIndicator status={w.enabled ? 'active' : 'disabled'} />
                      </td>
                      <td className="py-2.5 px-3 text-right space-x-1.5">
                        {isAdmin && (
                          <>
                            <button
                              type="button"
                              onClick={() => handleTestWebhook(w.id)}
                              className="inline-flex items-center gap-1 px-2 py-1 rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
                            >
                              <Play className="w-3 h-3" />
                              <span>Test</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => handleToggleWebhook(w)}
                              className="px-2 py-1 rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
                            >
                              {w.enabled ? 'Pause' : 'Enable'}
                            </button>
                            <button
                              type="button"
                              onClick={() => handleDeleteWebhook(w.id)}
                              className="inline-flex items-center px-2 py-1 rounded text-red-600 hover:bg-red-50 dark:hover:bg-red-950/30"
                            >
                              <Trash2 className="w-3 h-3" />
                            </button>
                          </>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>

              {alertDeliveries.length > 0 && (
                <div className="pt-4 border-t border-slate-200 dark:border-slate-800">
                  <div className="font-semibold text-slate-900 dark:text-white mb-2">Recent Alert Deliveries</div>
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500">
                        <th className="py-2 px-3">Timestamp</th>
                        <th className="py-2 px-3">Webhook</th>
                        <th className="py-2 px-3">Event · Title</th>
                        <th className="py-2 px-3">Result</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                      {alertDeliveries.map((ad) => (
                        <tr key={ad.id}>
                          <td className="py-2 px-3 font-mono text-slate-500">{formatDateTime(ad.created_at)}</td>
                          <td className="py-2 px-3">
                            {ad.webhook_name} · <span className="font-mono text-slate-500">{ad.provider}</span>
                          </td>
                          <td className="py-2 px-3">
                            <span className="font-mono">{ad.event_type}</span> · {ad.title}
                          </td>
                          <td className="py-2 px-3">
                            <StatusIndicator status={ad.status === 'sent' ? 'success' : 'failed'} />
                            {ad.error_message && <div className="text-[11px] text-red-500">{ad.error_message}</div>}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

interface TeamViewProps {
  currentUser: AuthUser;
}

export function TeamView({ currentUser }: TeamViewProps) {
  const [members, setMembers] = useState<TeamMember[]>([]);
  const [email, setEmail] = useState('');
  const [fullName, setFullName] = useState('');
  const [password, setPassword] = useState('');
  const [role, setRole] = useState<Role>('developer');
  const [feedback, setFeedback] = useState<string | null>(null);

  const isAdmin = currentUser.role === 'org_admin' || currentUser.role === 'super_admin';

  const loadMembers = async () => {
    const res = await apiFetch<{ members: TeamMember[] }>('/api/team/members');
    setMembers(res.members);
  };

  useEffect(() => {
    loadMembers();
  }, []);

  const handleInvite = async (e: React.FormEvent) => {
    e.preventDefault();
    setFeedback(null);
    try {
      await apiFetch('/api/team/members', {
        method: 'POST',
        body: JSON.stringify({ email, fullName, password, role }),
      });
      setEmail('');
      setFullName('');
      setPassword('');
      setFeedback('Organization member added.');
      await loadMembers();
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : 'Failed to add member');
    }
  };

  const handleRoleChange = async (memberId: string, newRole: Role) => {
    try {
      await apiFetch(`/api/team/members/${memberId}`, {
        method: 'PATCH',
        body: JSON.stringify({ role: newRole }),
      });
      await loadMembers();
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : 'Failed to update role');
    }
  };

  const handleRemove = async (memberId: string) => {
    try {
      await apiFetch(`/api/team/members/${memberId}`, { method: 'DELETE' });
      await loadMembers();
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : 'Failed to remove member');
    }
  };

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-semibold tracking-tight text-slate-900 dark:text-white">
          Team & Members
        </h1>
        <p className="text-sm text-slate-500 dark:text-slate-400">
          Organization: {currentUser.organizationName} · Role-based access control enforced on every backend request.
        </p>
      </div>

      {feedback && (
        <div className="p-3 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs">
          {feedback}
        </div>
      )}

      {isAdmin && (
        <form
          onSubmit={handleInvite}
          className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-5 space-y-3 text-xs"
        >
          <div className="font-semibold flex items-center gap-2 text-slate-900 dark:text-white">
            <UserPlus className="w-4 h-4 text-orange-600" />
            <span>Add Organization Member</span>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
            <input
              type="text"
              required
              value={fullName}
              onChange={(e) => setFullName(e.target.value)}
              placeholder="Full Name"
              className="px-3 py-2 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
            />
            <input
              type="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="developer@company.com"
              className="px-3 py-2 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
            />
            <input
              type="password"
              required
              minLength={8}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="Initial Password (min 8)"
              className="px-3 py-2 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
            />
            <select
              value={role}
              onChange={(e) => setRole(e.target.value as Role)}
              className="px-3 py-2 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
            >
              <option value="developer">Developer</option>
              <option value="org_admin">Organization Admin</option>
              <option value="viewer">Viewer (Read-Only)</option>
              {currentUser.role === 'super_admin' && <option value="super_admin">Super Admin</option>}
            </select>
          </div>
          <button
            type="submit"
            className="px-4 py-2 rounded bg-orange-600 hover:bg-orange-700 text-white font-medium"
          >
            Add Member
          </button>
        </form>
      )}

      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
        <table className="w-full text-left border-collapse text-xs">
          <thead>
            <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500">
              <th className="py-2.5 px-4">Member</th>
              <th className="py-2.5 px-4">Role</th>
              <th className="py-2.5 px-4">MFA Status</th>
              <th className="py-2.5 px-4 text-right">Last Login</th>
              <th className="py-2.5 px-4 text-right">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
            {members.map((m) => (
              <tr key={m.id}>
                <td className="py-3 px-4">
                  <div className="font-medium text-slate-900 dark:text-white">{m.full_name}</div>
                  <div className="text-slate-500">{m.email}</div>
                </td>
                <td className="py-3 px-4">
                  {isAdmin && m.user_id !== currentUser.id ? (
                    <select
                      value={m.role}
                      onChange={(e) => handleRoleChange(m.id, e.target.value as Role)}
                      className="px-2 py-1 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 font-mono"
                    >
                      <option value="viewer">viewer</option>
                      <option value="developer">developer</option>
                      <option value="org_admin">org_admin</option>
                      {currentUser.role === 'super_admin' && <option value="super_admin">super_admin</option>}
                    </select>
                  ) : (
                    <span className="font-mono">{m.role}</span>
                  )}
                </td>
                <td className="py-3 px-4 text-slate-500">
                  {m.mfa_enabled === 1 ? 'Enforced' : 'Ready (Not enrolled)'}
                </td>
                <td className="py-3 px-4 text-right font-mono text-slate-500">
                  {formatDateTime(m.last_login_at)}
                </td>
                <td className="py-3 px-4 text-right">
                  {isAdmin && m.user_id !== currentUser.id && (
                    <button
                      type="button"
                      onClick={() => handleRemove(m.id)}
                      className="text-red-600 hover:underline inline-flex items-center gap-1"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      <span>Remove</span>
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

interface SettingsViewProps {
  currentUser: AuthUser;
  theme: 'light' | 'dark';
  onToggleTheme: () => void;
}

export function SettingsView({ currentUser, theme, onToggleTheme }: SettingsViewProps) {
  const [oauthConfig, setOauthConfig] = useState<{
    configured: boolean;
    redirectUri: string;
    scopes: string;
  } | null>(null);
  const [syncInterval, setSyncInterval] = useState(currentUser.syncIntervalMinutes || 15);
  const [orgName, setOrgName] = useState(currentUser.organizationName);
  const [savedMsg, setSavedMsg] = useState<string | null>(null);

  useEffect(() => {
    apiFetch<{ configured: boolean; redirectUri: string; scopes: string }>('/api/accounts/oauth/config')
      .then(setOauthConfig)
      .catch(() => null);
  }, []);

  const handleSaveOrg = async (e: React.FormEvent) => {
    e.preventDefault();
    await apiFetch('/api/organization', {
      method: 'PATCH',
      body: JSON.stringify({ name: orgName, syncIntervalMinutes: Number(syncInterval) }),
    });
    setSavedMsg('Organization settings saved.');
  };

  return (
    <div className="space-y-6 max-w-3xl">
      <div>
        <h1 className="text-xl font-semibold tracking-tight text-slate-900 dark:text-white">
          Settings
        </h1>
        <p className="text-sm text-slate-500 dark:text-slate-400">
          Appearance, organization synchronization preferences, OAuth configuration, and encryption posture.
        </p>
      </div>

      {/* Theme */}
      <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-5 flex items-center justify-between">
        <div>
          <h2 className="text-sm font-semibold text-slate-900 dark:text-white">Interface Theme</h2>
          <p className="text-xs text-slate-500">Switch between Light and Dark mode across the console.</p>
        </div>
        <button
          type="button"
          onClick={onToggleTheme}
          className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium rounded-md border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800"
        >
          {theme === 'dark' ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
          <span>{theme === 'dark' ? 'Switch to Light Mode' : 'Switch to Dark Mode'}</span>
        </button>
      </section>

      {/* Organization Settings */}
      <form
        onSubmit={handleSaveOrg}
        className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-5 space-y-4 text-xs"
      >
        <h2 className="text-sm font-semibold text-slate-900 dark:text-white">Organization Preferences</h2>
        {savedMsg && <div className="text-emerald-600">{savedMsg}</div>}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div>
            <label className="block font-medium mb-1">Organization Name</label>
            <input
              type="text"
              value={orgName}
              onChange={(e) => setOrgName(e.target.value)}
              className="w-full px-3 py-2 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
            />
          </div>
          <div>
            <label className="block font-medium mb-1">Scheduled Sync Interval (Minutes)</label>
            <input
              type="number"
              min={5}
              max={1440}
              value={syncInterval}
              onChange={(e) => setSyncInterval(Number(e.target.value))}
              className="w-full px-3 py-2 font-mono rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
            />
          </div>
        </div>
        <button
          type="submit"
          className="px-4 py-2 rounded bg-orange-600 hover:bg-orange-700 text-white font-medium"
        >
          Save Preferences
        </button>
      </form>

      {/* Cloudflare OAuth Configuration */}
      <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-5 space-y-3 text-xs">
        <div className="flex items-center gap-2 text-sm font-semibold text-slate-900 dark:text-white">
          <Shield className="w-4 h-4 text-orange-600" />
          <span>Cloudflare OAuth 2.0 & Security Configuration</span>
        </div>
        <div className="space-y-2 text-slate-600 dark:text-slate-400">
          <div>
            <span className="font-medium text-slate-800 dark:text-slate-200">Credential Vault: </span>
            <span>AES-256-GCM (Web Crypto) · Argon2id Password Hashing · CSRF & HTTP-Only Cookies</span>
          </div>
          {oauthConfig && (
            <>
              <div>
                <span className="font-medium text-slate-800 dark:text-slate-200">OAuth App Status: </span>
                <span className={oauthConfig.configured ? 'text-emerald-600 font-medium' : 'text-amber-600 font-medium'}>
                  {oauthConfig.configured
                    ? 'Configured and ready'
                    : 'Pending setup — add CLOUDFLARE_OAUTH_CLIENT_ID and CLOUDFLARE_OAUTH_CLIENT_SECRET'}
                </span>
              </div>
              <div>
                <div className="font-medium text-slate-800 dark:text-slate-200 mb-1">
                  Authorized Redirect URI
                </div>
                <div className="flex items-center gap-2">
                  <code className="flex-1 p-2 rounded bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 font-mono text-[11px] break-all">
                    {oauthConfig.redirectUri}
                  </code>
                  <button
                    type="button"
                    onClick={() => navigator.clipboard?.writeText(oauthConfig.redirectUri)}
                    className="p-2 rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
                    title="Copy redirect URI"
                  >
                    <Copy className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            </>
          )}
        </div>
      </section>
    </div>
  );
}
