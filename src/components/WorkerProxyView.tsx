import { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ExternalLink,
  Globe,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Shield,
  Trash2,
} from 'lucide-react';
import { apiFetch, formatRelativeTime } from '../lib/api';
import type {
  CloudflareAccount,
  DnsCheckResult,
  ProxyHeaderPolicy,
  ProxyHealthCheckRecord,
  ProxyHostnameMetric,
  ProxyLogEntry,
  ProxyMapping,
  ProxyOperationRecord,
  ProxyOverviewStats,
  ProxyRouteRecord,
  ProxyUpstreamMetric,
  ProxyZone,
  ProxyZoneRoute,
  Role,
} from '../types/api';
import { StatusIndicator } from './StatusIndicator';

interface WorkerProxyViewProps {
  accounts: CloudflareAccount[];
  userRole: Role;
}

type ProxySubTab = 'overview' | 'create' | 'mappings' | 'details' | 'logs';

interface SecondaryWorkerChoice {
  scriptName: string;
  workersDevEnabled: boolean;
  workersDevUrl: string | null;
  accountSubdomain: string | null;
}

function suggestWildcardPattern(hostname: string, zoneName: string): string {
  const host = hostname.trim().toLowerCase();
  const zone = zoneName.trim().toLowerCase();
  if (!host || !zone) return '';
  if (host === zone) return `${zone}/*`;
  const suffix = `.${zone}`;
  if (!host.endsWith(suffix)) return `${host}/*`;
  const sub = host.slice(0, -suffix.length);
  const parts = sub.split('.');
  if (parts.length >= 2) {
    return `*.${parts.slice(1).join('.')}.${zone}/*`;
  }
  return `*.${zone}/*`;
}

export function WorkerProxyView({ accounts, userRole }: WorkerProxyViewProps) {
  const [subTab, setSubTab] = useState<ProxySubTab>('overview');
  const [overview, setOverview] = useState<ProxyOverviewStats | null>(null);
  const [recentErrors, setRecentErrors] = useState<ProxyLogEntry[]>([]);
  const [recentOperations, setRecentOperations] = useState<ProxyOperationRecord[]>([]);
  const [mappings, setMappings] = useState<ProxyMapping[]>([]);
  const [routes, setRoutes] = useState<ProxyRouteRecord[]>([]);
  const [logs, setLogs] = useState<ProxyLogEntry[]>([]);
  const [metricsByHostname, setMetricsByHostname] = useState<ProxyHostnameMetric[]>([]);
  const [metricsByUpstream, setMetricsByUpstream] = useState<ProxyUpstreamMetric[]>([]);

  // Details view state
  const [selectedMapping, setSelectedMapping] = useState<ProxyMapping | null>(null);
  const [detailOperations, setDetailOperations] = useState<ProxyOperationRecord[]>([]);
  const [detailHealthChecks, setDetailHealthChecks] = useState<ProxyHealthCheckRecord[]>([]);
  const [detailMetrics, setDetailMetrics] = useState<{
    totalRequests: number;
    successfulRequests: number;
    failedRequests: number;
    avgLatencyMs: number;
  } | null>(null);
  const [loadingDetails, setLoadingDetails] = useState(false);

  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [infoMsg, setInfoMsg] = useState<string | null>(null);

  // Filters
  const [mappingSearch, setMappingSearch] = useState('');
  const [logHostFilter, setLogHostFilter] = useState('');
  const [logStatusFilter, setLogStatusFilter] = useState('');

  // Create Wizard State
  const connectedAccounts = accounts.filter((a) => a.status === 'connected');
  const [primaryAccountId, setPrimaryAccountId] = useState('');
  const [zones, setZones] = useState<ProxyZone[]>([]);
  const [zonesLoading, setZonesLoading] = useState(false);
  const [selectedZoneId, setSelectedZoneId] = useState('');
  const [zoneRoutes, setZoneRoutes] = useState<ProxyZoneRoute[]>([]);
  const [proxyScriptName, setProxyScriptName] = useState('flareos-proxy');

  const [secondaryAccountId, setSecondaryAccountId] = useState('');
  const [secondaryWorkers, setSecondaryWorkers] = useState<SecondaryWorkerChoice[]>([]);
  const [loadingSecWorkers, setLoadingSecWorkers] = useState(false);
  const [selectedScriptName, setSelectedScriptName] = useState('');
  const [urlInspectResult, setUrlInspectResult] = useState<{
    workersDevUrl: string | null;
    accountSubdomain: string | null;
    scriptSubdomainEnabled: boolean;
    setupRequired: string | null;
  } | null>(null);
  const [inspectingUrl, setInspectingUrl] = useState(false);
  const [enablingSubdomain, setEnablingSubdomain] = useState(false);
  const [useCustomOrigin, setUseCustomOrigin] = useState(false);
  const [customUpstreamUrl, setCustomUpstreamUrl] = useState('');

  const [publicHostname, setPublicHostname] = useState('');
  const [routePattern, setRoutePattern] = useState('');
  const [routePatternEdited, setRoutePatternEdited] = useState(false);
  const [healthCheckPath, setHealthCheckPath] = useState('/');
  const [headerPolicy, setHeaderPolicy] = useState<ProxyHeaderPolicy>({
    forwardAuthorization: false,
    forwardCookies: false,
    addForwardedHost: true,
  });
  const [gwRateLimit, setGwRateLimit] = useState('');
  const [gwRequireApiKey, setGwRequireApiKey] = useState(false);
  const [gwApiKey, setGwApiKey] = useState('');
  const [gwRequireJwt, setGwRequireJwt] = useState(false);
  const [gwJwtSecret, setGwJwtSecret] = useState('');
  const [gwCorsEnabled, setGwCorsEnabled] = useState(false);
  const [gwCorsOrigin, setGwCorsOrigin] = useState('*');
  const [gwIpAllowlist, setGwIpAllowlist] = useState('');
  const [allowTakeoverExistingRoute, setAllowTakeoverExistingRoute] = useState(false);
  const [autoCreateDnsRecord, setAutoCreateDnsRecord] = useState(false);
  const [dnsCheckResult, setDnsCheckResult] = useState<DnsCheckResult | null>(null);
  const [checkingDns, setCheckingDns] = useState(false);
  const [creatingDnsRecord, setCreatingDnsRecord] = useState(false);
  const [confirmRemoteChanges, setConfirmRemoteChanges] = useState(false);
  const [creating, setCreating] = useState(false);
  const [wizardSteps, setWizardSteps] = useState<ProxyOperationRecord['steps']>([]);

  // Action & Edit states
  const [testingId, setTestingId] = useState<string | null>(null);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [deletingRouteId, setDeletingRouteId] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<{
    healthy: boolean;
    status: number | null;
    latencyMs: number;
    correlationId?: string | null;
    bodyPreview?: string;
    error?: string | null;
  } | null>(null);

  const [editHostname, setEditHostname] = useState('');
  const [editSecondaryAccountId, setEditSecondaryAccountId] = useState('');
  const [editSecondaryWorkers, setEditSecondaryWorkers] = useState<SecondaryWorkerChoice[]>([]);
  const [editSecondaryScriptName, setEditSecondaryScriptName] = useState('');
  const [editUpstream, setEditUpstream] = useState('');
  const [editHealthPath, setEditHealthPath] = useState('/');
  const [editPolicy, setEditPolicy] = useState<ProxyHeaderPolicy>({
    forwardAuthorization: false,
    forwardCookies: false,
    addForwardedHost: true,
  });
  const [editGwRateLimit, setEditGwRateLimit] = useState('');
  const [editGwRequireApiKey, setEditGwRequireApiKey] = useState(false);
  const [editGwApiKey, setEditGwApiKey] = useState('');
  const [editGwRequireJwt, setEditGwRequireJwt] = useState(false);
  const [editGwJwtSecret, setEditGwJwtSecret] = useState('');
  const [editGwCorsEnabled, setEditGwCorsEnabled] = useState(false);
  const [editGwCorsOrigin, setEditGwCorsOrigin] = useState('*');
  const [editGwIpAllowlist, setEditGwIpAllowlist] = useState('');
  const [savingEdit, setSavingEdit] = useState(false);

  const loadMappingDetails = useCallback(async (mappingId: string) => {
    setLoadingDetails(true);
    try {
      const details = await apiFetch<{
        mapping: ProxyMapping;
        operations: ProxyOperationRecord[];
        healthChecks: ProxyHealthCheckRecord[];
        metrics: {
          totalRequests: number;
          successfulRequests: number;
          failedRequests: number;
          avgLatencyMs: number;
        };
      }>(`/api/proxy/mappings/${mappingId}`);
      setSelectedMapping(details.mapping);
      setDetailOperations(details.operations);
      setDetailHealthChecks(details.healthChecks);
      setDetailMetrics(details.metrics);
      setEditHostname(details.mapping.public_hostname);
      setEditSecondaryAccountId(details.mapping.secondary_cloudflare_account_id);
      setEditSecondaryScriptName(details.mapping.secondary_worker_script_name);
      setEditUpstream(details.mapping.upstream_worker_url);
      setEditHealthPath(details.mapping.health_check_path || '/');
      setEditPolicy(
        details.mapping.headerPolicy || {
          forwardAuthorization: false,
          forwardCookies: false,
          addForwardedHost: true,
        }
      );
      const gp = details.mapping.gatewayPolicy;
      setEditGwRateLimit(gp?.rateLimitPerMinute ? String(gp.rateLimitPerMinute) : '');
      setEditGwRequireApiKey(Boolean(gp?.requireApiKey));
      setEditGwApiKey('');
      setEditGwRequireJwt(Boolean(gp?.requireJwt));
      setEditGwJwtSecret('');
      setEditGwCorsEnabled(Boolean(gp?.corsEnabled));
      setEditGwCorsOrigin(gp?.corsAllowOrigin || '*');
      setEditGwIpAllowlist((gp?.ipAllowlist || []).join(', '));
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to load proxy mapping details');
    } finally {
      setLoadingDetails(false);
    }
  }, []);

  const loadProxyData = useCallback(async () => {
    setLoading(true);
    try {
      const [ovRes, mapRes, routeRes, logRes] = await Promise.all([
        apiFetch<{
          overview: ProxyOverviewStats;
          recentErrors: ProxyLogEntry[];
          recentOperations: ProxyOperationRecord[];
        }>('/api/proxy/overview'),
        apiFetch<{ mappings: ProxyMapping[] }>('/api/proxy/mappings'),
        apiFetch<{ routes: ProxyRouteRecord[] }>('/api/proxy/routes'),
        apiFetch<{
          logs: ProxyLogEntry[];
          metricsByHostname: ProxyHostnameMetric[];
          metricsByUpstream: ProxyUpstreamMetric[];
        }>('/api/proxy/logs?limit=100'),
      ]);
      setOverview(ovRes.overview);
      setRecentErrors(ovRes.recentErrors || []);
      setRecentOperations(ovRes.recentOperations || []);
      setMappings(mapRes.mappings || []);
      setRoutes(routeRes.routes || []);
      setLogs(logRes.logs || []);
      setMetricsByHostname(logRes.metricsByHostname || []);
      setMetricsByUpstream(logRes.metricsByUpstream || []);
      if (selectedMapping) {
        const stillExists = mapRes.mappings.some((m) => m.id === selectedMapping.id);
        if (stillExists) {
          await loadMappingDetails(selectedMapping.id);
        } else {
          setSelectedMapping(null);
        }
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to load proxy state');
    } finally {
      setLoading(false);
    }
  }, [selectedMapping?.id, loadMappingDetails]);

  useEffect(() => {
    loadProxyData();
  }, []);

  // Load Primary Zones when Primary Account changes
  useEffect(() => {
    if (!primaryAccountId) {
      setZones([]);
      setSelectedZoneId('');
      setZoneRoutes([]);
      setDnsCheckResult(null);
      return;
    }
    setZonesLoading(true);
    apiFetch<{ zones: ProxyZone[] }>(`/api/proxy/accounts/${primaryAccountId}/zones`)
      .then((res) => {
        setZones(res.zones);
        setSelectedZoneId(res.zones[0]?.id || '');
      })
      .catch((err) => {
        setErrorMsg(err instanceof Error ? err.message : 'Failed to fetch zones for Primary account');
        setZones([]);
      })
      .finally(() => setZonesLoading(false));
  }, [primaryAccountId]);

  // Load existing zone Worker routes when Primary Zone changes
  useEffect(() => {
    setDnsCheckResult(null);
    if (!primaryAccountId || !selectedZoneId) {
      setZoneRoutes([]);
      return;
    }
    apiFetch<{ workerRoutes: ProxyZoneRoute[] }>(
      `/api/proxy/accounts/${primaryAccountId}/zones/${selectedZoneId}/routes`
    )
      .then((res) => setZoneRoutes(res.workerRoutes))
      .catch(() => setZoneRoutes([]));
  }, [primaryAccountId, selectedZoneId]);

  // Load Secondary Workers from live endpoint when Secondary Account changes
  useEffect(() => {
    if (!secondaryAccountId) {
      setSecondaryWorkers([]);
      setSelectedScriptName('');
      setUrlInspectResult(null);
      return;
    }
    setLoadingSecWorkers(true);
    apiFetch<{ workers: SecondaryWorkerChoice[] }>(`/api/proxy/accounts/${secondaryAccountId}/workers`)
      .then((res) => {
        setSecondaryWorkers(res.workers);
        setSelectedScriptName(res.workers[0]?.scriptName || '');
      })
      .catch(() => setSecondaryWorkers([]))
      .finally(() => setLoadingSecWorkers(false));
  }, [secondaryAccountId]);

  // Load workers for edit form when secondary account changes inside Proxy Details
  useEffect(() => {
    if (!editSecondaryAccountId || subTab !== 'details') {
      setEditSecondaryWorkers([]);
      return;
    }
    apiFetch<{ workers: SecondaryWorkerChoice[] }>(`/api/proxy/accounts/${editSecondaryAccountId}/workers`)
      .then((res) => setEditSecondaryWorkers(res.workers))
      .catch(() => setEditSecondaryWorkers([]));
  }, [editSecondaryAccountId, subTab]);

  // Auto-inspect Secondary Worker's workers.dev URL
  const inspectWorkerUrl = async (accountId: string, scriptName: string) => {
    if (!accountId || !scriptName) {
      setUrlInspectResult(null);
      return;
    }
    setInspectingUrl(true);
    try {
      const info = await apiFetch<{
        workersDevUrl: string | null;
        accountSubdomain: string | null;
        scriptSubdomainEnabled: boolean;
        setupRequired: string | null;
      }>(`/api/proxy/accounts/${accountId}/workers/${encodeURIComponent(scriptName)}/url`);
      setUrlInspectResult(info);
    } catch {
      setUrlInspectResult(null);
    } finally {
      setInspectingUrl(false);
    }
  };

  useEffect(() => {
    if (secondaryAccountId && selectedScriptName) {
      inspectWorkerUrl(secondaryAccountId, selectedScriptName);
    } else {
      setUrlInspectResult(null);
    }
  }, [secondaryAccountId, selectedScriptName]);

  const selectedZone = zones.find((z) => z.id === selectedZoneId);
  useEffect(() => {
    if (!routePatternEdited && publicHostname && selectedZone?.name) {
      setRoutePattern(suggestWildcardPattern(publicHostname, selectedZone.name));
    }
  }, [publicHostname, selectedZone?.name, routePatternEdited]);

  const handleEnableSubdomain = async () => {
    if (!secondaryAccountId || !selectedScriptName) return;
    setEnablingSubdomain(true);
    setErrorMsg(null);
    try {
      const res = await apiFetch<{ workersDevUrl: string }>(
        `/api/proxy/accounts/${secondaryAccountId}/workers/${encodeURIComponent(selectedScriptName)}/enable-subdomain`,
        { method: 'POST', body: JSON.stringify({}) }
      );
      setInfoMsg(`Enabled workers.dev route: ${res.workersDevUrl}`);
      await inspectWorkerUrl(secondaryAccountId, selectedScriptName);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to enable workers.dev route');
    } finally {
      setEnablingSubdomain(false);
    }
  };

  const handleCheckDns = async () => {
    if (!primaryAccountId || !selectedZoneId || !publicHostname.trim()) return;
    setCheckingDns(true);
    setErrorMsg(null);
    try {
      const res = await apiFetch<DnsCheckResult>(
        `/api/proxy/accounts/${primaryAccountId}/zones/${selectedZoneId}/dns-check?hostname=${encodeURIComponent(
          publicHostname.trim().toLowerCase()
        )}`
      );
      setDnsCheckResult(res);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to inspect DNS records');
    } finally {
      setCheckingDns(false);
    }
  };

  const handleCreateProxiedDns = async () => {
    if (!primaryAccountId || !selectedZoneId || !publicHostname.trim()) return;
    setCreatingDnsRecord(true);
    setErrorMsg(null);
    try {
      const res = await apiFetch<{ created: boolean; record: { id: string; name: string; type: string } }>(
        `/api/proxy/accounts/${primaryAccountId}/zones/${selectedZoneId}/dns-records`,
        {
          method: 'POST',
          body: JSON.stringify({
            hostname: publicHostname.trim().toLowerCase(),
            type: 'A',
            content: '192.0.2.1',
          }),
        }
      );
      setInfoMsg(`Created proxied ${res.record.type} record for ${res.record.name} in Cloudflare DNS.`);
      await handleCheckDns();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to create proxied DNS record');
    } finally {
      setCreatingDnsRecord(false);
    }
  };

  const handleCreateMapping = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setInfoMsg(null);
    setCreating(true);
    setWizardSteps([]);
    try {
      const payload = {
        primaryCloudflareAccountId: primaryAccountId,
        primaryZoneId: selectedZoneId,
        proxyWorkerScriptName: proxyScriptName.trim() || 'flareos-proxy',
        publicHostname: publicHostname.trim().toLowerCase(),
        routePattern: routePattern.trim() || undefined,
        secondaryCloudflareAccountId: secondaryAccountId,
        secondaryWorkerScriptName: selectedScriptName,
        upstreamWorkerUrl: useCustomOrigin ? customUpstreamUrl.trim() : urlInspectResult?.workersDevUrl || undefined,
        allowCustomHttpsOrigin: useCustomOrigin,
        healthCheckPath: healthCheckPath.trim() || '/',
        headerPolicy,
        gatewayPolicy: {
          rateLimitPerMinute: gwRateLimit.trim() ? Number(gwRateLimit.trim()) : null,
          requireApiKey: gwRequireApiKey,
          apiKey: gwApiKey.trim() || undefined,
          requireJwt: gwRequireJwt,
          jwtSecret: gwJwtSecret.trim() || undefined,
          corsEnabled: gwCorsEnabled,
          corsAllowOrigin: gwCorsOrigin.trim() || '*',
          ipAllowlist: gwIpAllowlist
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
        },
        allowTakeoverExistingRoute,
        autoCreateDnsRecord,
        confirmRemoteChanges: true,
      };
      const created = await apiFetch<{
        mappingId: string;
        publicHostname: string;
        routePattern: string;
        upstreamWorkerUrl: string;
        steps?: ProxyOperationRecord['steps'];
      }>('/api/proxy/mappings', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      setWizardSteps(created.steps || []);
      setInfoMsg(
        `Proxy mapping active: ${created.publicHostname} -> ${created.upstreamWorkerUrl} (Route: ${created.routePattern}).`
      );
      setPublicHostname('');
      setRoutePattern('');
      setRoutePatternEdited(false);
      setConfirmRemoteChanges(false);
      setDnsCheckResult(null);
      await loadProxyData();
      await loadMappingDetails(created.mappingId);
      setSubTab('details');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to create proxy mapping');
    } finally {
      setCreating(false);
    }
  };

  const handleToggleMapping = async (m: ProxyMapping) => {
    const action = m.status === 'active' ? 'disable' : 'enable';
    setErrorMsg(null);
    try {
      await apiFetch(`/api/proxy/mappings/${m.id}/${action}`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      setInfoMsg(`Mapping ${m.public_hostname} is now ${action === 'enable' ? 'active' : 'disabled'}.`);
      await loadProxyData();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : `Failed to ${action} mapping`);
    }
  };

  const handleRetryMapping = async (m: ProxyMapping) => {
    setRetryingId(m.id);
    setErrorMsg(null);
    try {
      await apiFetch(`/api/proxy/mappings/${m.id}/retry`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      setInfoMsg(`Retried proxy provisioning for ${m.public_hostname}.`);
      await loadProxyData();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Retry failed');
    } finally {
      setRetryingId(null);
    }
  };

  const handleTestMapping = async (m: ProxyMapping, e2e = false) => {
    setTestingId(m.id);
    setTestResult(null);
    setErrorMsg(null);
    try {
      const res = await apiFetch<{
        healthy: boolean;
        status: number | null;
        latencyMs: number;
        correlationId?: string | null;
        bodyPreview?: string;
        error?: string | null;
      }>(`/api/proxy/mappings/${m.id}/test`, {
        method: 'POST',
        body: JSON.stringify({ path: m.health_check_path || '/', testE2EForward: e2e }),
      });
      setTestResult(res);
      await loadProxyData();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Proxy test failed');
    } finally {
      setTestingId(null);
    }
  };

  const handleDeleteMapping = async (m: ProxyMapping) => {
    setErrorMsg(null);
    setInfoMsg(null);
    const sharedCount = mappings.filter(
      (other) =>
        other.id !== m.id &&
        other.primary_zone_id === m.primary_zone_id &&
        other.route_pattern === m.route_pattern
    ).length;

    try {
      const res = await apiFetch<{ sharedRoutePreserved: boolean; routeDeleted: boolean }>(
        `/api/proxy/mappings/${m.id}?deleteUnusedRoute=${sharedCount === 0 ? 'true' : 'false'}`,
        { method: 'DELETE' }
      );
      setInfoMsg(
        res.sharedRoutePreserved
          ? `Deleted mapping "${m.public_hostname}". Shared wildcard route "${m.route_pattern}" was preserved for remaining mappings.`
          : `Deleted mapping "${m.public_hostname}"${res.routeDeleted ? ` and unused route "${m.route_pattern}"` : ''}.`
      );
      if (selectedMapping?.id === m.id) {
        setSelectedMapping(null);
      }
      await loadProxyData();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to delete mapping');
    }
  };

  const handleDeleteRoute = async (r: ProxyRouteRecord) => {
    setDeletingRouteId(r.id);
    setErrorMsg(null);
    setInfoMsg(null);
    try {
      await apiFetch(`/api/proxy/routes/${r.id}`, { method: 'DELETE' });
      setInfoMsg(`Deleted Worker Route "${r.pattern}" from zone "${r.zone_name}".`);
      await loadProxyData();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to delete Worker Route');
    } finally {
      setDeletingRouteId(null);
    }
  };

  const openDetails = async (m: ProxyMapping) => {
    setSelectedMapping(m);
    setTestResult(null);
    setSubTab('details');
    await loadMappingDetails(m.id);
  };

  const handleSaveEdit = async () => {
    if (!selectedMapping) return;
    setSavingEdit(true);
    setErrorMsg(null);
    try {
      const secChanged =
        editSecondaryAccountId !== selectedMapping.secondary_cloudflare_account_id ||
        editSecondaryScriptName !== selectedMapping.secondary_worker_script_name;
      const upstreamChanged = editUpstream.trim() !== selectedMapping.upstream_worker_url;
      await apiFetch(`/api/proxy/mappings/${selectedMapping.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          publicHostname: editHostname.trim().toLowerCase(),
          secondaryCloudflareAccountId: editSecondaryAccountId,
          secondaryWorkerScriptName: editSecondaryScriptName,
          upstreamWorkerUrl: secChanged && !upstreamChanged ? undefined : editUpstream.trim(),
          allowCustomHttpsOrigin: true,
          healthCheckPath: editHealthPath.trim() || '/',
          headerPolicy: editPolicy,
          gatewayPolicy: {
            rateLimitPerMinute: editGwRateLimit.trim() ? Number(editGwRateLimit.trim()) : null,
            requireApiKey: editGwRequireApiKey,
            apiKey: editGwApiKey.trim() || undefined,
            requireJwt: editGwRequireJwt,
            jwtSecret: editGwJwtSecret.trim() || undefined,
            corsEnabled: editGwCorsEnabled,
            corsAllowOrigin: editGwCorsOrigin.trim() || '*',
            ipAllowlist: editGwIpAllowlist
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean),
          },
        }),
      });
      setInfoMsg(`Updated proxy settings for ${editHostname.trim().toLowerCase()} and re-synced Primary Proxy Worker.`);
      await loadProxyData();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to save changes');
    } finally {
      setSavingEdit(false);
    }
  };

  const conflictingRoute = zoneRoutes.find(
    (r) =>
      r.pattern.toLowerCase() === routePattern.trim().toLowerCase() &&
      r.script &&
      r.script !== (proxyScriptName.trim() || 'flareos-proxy')
  );

  const reusableSharedRoute = zoneRoutes.find(
    (r) =>
      r.pattern.toLowerCase() === routePattern.trim().toLowerCase() &&
      r.script === (proxyScriptName.trim() || 'flareos-proxy')
  );

  const visibleMappings = mappings.filter((m) => {
    if (!mappingSearch) return true;
    const q = mappingSearch.toLowerCase();
    return (
      m.public_hostname.toLowerCase().includes(q) ||
      m.secondary_worker_script_name.toLowerCase().includes(q) ||
      m.primary_zone_name.toLowerCase().includes(q) ||
      m.secondary_account_name.toLowerCase().includes(q)
    );
  });

  const visibleLogs = logs.filter((l) => {
    if (logHostFilter && !l.public_hostname.toLowerCase().includes(logHostFilter.toLowerCase())) {
      return false;
    }
    if (logStatusFilter === 'errors' && l.response_status < 400 && !l.error_category) {
      return false;
    }
    if (logStatusFilter === 'ok' && (l.response_status >= 400 || Boolean(l.error_category))) {
      return false;
    }
    return true;
  });

  const primaryAccountSelected = connectedAccounts.find((a) => a.id === primaryAccountId);
  const secondaryAccountSelected = connectedAccounts.find((a) => a.id === secondaryAccountId);
  const resolvedPreviewUpstream = useCustomOrigin
    ? customUpstreamUrl.trim()
    : urlInspectResult?.workersDevUrl || '';

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-slate-900 dark:text-white">
            Worker Proxy Gateway
          </h1>
          <p className="text-sm text-slate-500 dark:text-slate-400">
            Expose Workers deployed in secondary Cloudflare accounts through custom hostnames and wildcard Worker Routes managed in a single Primary Account.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={loadProxyData}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-md border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>
          {userRole !== 'viewer' && (
            <button
              type="button"
              onClick={() => setSubTab('create')}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-md bg-orange-600 hover:bg-orange-700 text-white"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Create Proxy Mapping</span>
            </button>
          )}
        </div>
      </div>

      {/* Sub-navigation Tabs */}
      <div className="border-b border-slate-200 dark:border-slate-800 flex flex-wrap gap-6 text-xs font-medium">
        {(
          [
            { id: 'overview', label: 'Proxy Overview' },
            { id: 'mappings', label: `Proxy Mappings (${mappings.length})` },
            { id: 'create', label: 'Create Proxy' },
            { id: 'details', label: 'Proxy Details' },
            { id: 'logs', label: `Proxy Logs (${logs.length})` },
          ] as Array<{ id: ProxySubTab; label: string }>
        ).map((tab) => (
          <button
            key={tab.id}
            type="button"
            onClick={() => setSubTab(tab.id)}
            className={`pb-2.5 border-b-2 transition-colors whitespace-nowrap ${
              subTab === tab.id
                ? 'border-orange-600 text-orange-600 dark:text-orange-400'
                : 'border-transparent text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {errorMsg && (
        <div className="bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900/60 rounded-lg p-3.5 text-xs text-red-700 dark:text-red-300 flex items-start gap-2.5">
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
          <div className="flex-1">{errorMsg}</div>
        </div>
      )}

      {infoMsg && (
        <div className="bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-900/60 rounded-lg p-3.5 text-xs text-emerald-700 dark:text-emerald-300 flex items-start gap-2.5">
          <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
          <div className="flex-1">{infoMsg}</div>
        </div>
      )}

      {/* A. PROXY OVERVIEW */}
      {subTab === 'overview' && (
        <div className="space-y-6">
          <div className="grid grid-cols-2 lg:grid-cols-6 gap-4">
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-4">
              <div className="text-xs text-slate-500 dark:text-slate-400">Active Mappings</div>
              <div className="mt-1 text-2xl font-semibold font-mono tabular-nums text-slate-900 dark:text-white">
                {overview?.activeMappings ?? 0}
                <span className="text-xs font-normal text-slate-400 ml-1.5">
                  / {overview?.totalMappings ?? 0}
                </span>
              </div>
            </div>

            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-4">
              <div className="text-xs text-slate-500 dark:text-slate-400">Upstream Health</div>
              <div className="mt-1 text-2xl font-semibold font-mono tabular-nums text-emerald-600 dark:text-emerald-400">
                {overview?.healthyMappings ?? 0}
                <span className="text-xs font-normal text-red-500 ml-2">
                  {overview?.unhealthyMappings ?? 0} down
                </span>
              </div>
            </div>

            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-4">
              <div className="text-xs text-slate-500 dark:text-slate-400">Wildcard Routes</div>
              <div className="mt-1 text-2xl font-semibold font-mono tabular-nums text-slate-900 dark:text-white">
                {overview?.activeWildcardRoutes ?? 0}
              </div>
            </div>

            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-4">
              <div className="text-xs text-slate-500 dark:text-slate-400">Requests Logged</div>
              <div className="mt-1 text-2xl font-semibold font-mono tabular-nums text-slate-900 dark:text-white">
                {overview?.totalRequests ?? 0}
              </div>
              <div className="text-[11px] font-mono tabular-nums text-slate-400">
                {overview?.successfulRequests ?? 0} ok · {overview?.failedRequests ?? 0} err
              </div>
            </div>

            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-4">
              <div className="text-xs text-slate-500 dark:text-slate-400">Upstream Error Rate</div>
              <div className="mt-1 text-2xl font-semibold font-mono tabular-nums text-slate-900 dark:text-white">
                {overview?.upstreamErrorRate ?? 0}%
              </div>
            </div>

            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-4">
              <div className="text-xs text-slate-500 dark:text-slate-400">Avg Latency</div>
              <div className="mt-1 text-2xl font-semibold font-mono tabular-nums text-slate-900 dark:text-white">
                {overview?.avgLatencyMs ?? 0}ms
              </div>
              <div className="text-[11px] text-slate-400">
                {overview?.primaryAccountsCount ?? 0}P · {overview?.secondaryAccountsCount ?? 0}S accts
              </div>
            </div>
          </div>

          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-5 space-y-3">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
              Cloudflare Wildcard Routing & DNS Model
            </h2>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs text-slate-600 dark:text-slate-300">
              <div className="space-y-1.5">
                <div className="font-semibold text-slate-900 dark:text-white">
                  1. Wildcard Worker Routes (Supported)
                </div>
                <p>
                  FlareOS deploys the Primary Proxy Worker into Account A and binds wildcard Worker Routes such as{' '}
                  <code className="font-mono text-orange-600 dark:text-orange-400">*.sub.example.com/*</code>{' '}
                  in the Primary Zone. Multiple secondary Workers share one wildcard route cleanly.
                </p>
              </div>
              <div className="space-y-1.5">
                <div className="font-semibold text-slate-900 dark:text-white">
                  2. DNS Records & Custom Domains
                </div>
                <p>
                  Wildcard Worker Routes do not create DNS records automatically. Ensure proxied (orange-cloud) A, AAAA, or CNAME DNS records exist for your hostnames in Account A. Cloudflare Custom Domains do not support wildcards and require explicit per-hostname setup.
                </p>
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
              <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
                <h2 className="text-sm font-semibold text-slate-900 dark:text-white">Recent Proxy Operations</h2>
                <button
                  type="button"
                  onClick={() => setSubTab('mappings')}
                  className="text-xs text-orange-600 dark:text-orange-400 hover:underline"
                >
                  View mappings
                </button>
              </div>
              {recentOperations.length === 0 ? (
                <div className="p-6 text-xs text-slate-500">No proxy provisioning operations recorded yet.</div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead>
                      <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500">
                        <th className="py-2 px-4">Hostname</th>
                        <th className="py-2 px-4">Action</th>
                        <th className="py-2 px-4">State</th>
                        <th className="py-2 px-4 text-right">When</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                      {recentOperations.map((op) => (
                        <tr key={op.id}>
                          <td className="py-2 px-4 font-mono">{op.public_hostname || '—'}</td>
                          <td className="py-2 px-4 capitalize text-slate-600 dark:text-slate-300">{op.action}</td>
                          <td className="py-2 px-4">
                            <StatusIndicator status={op.operation_status} />
                          </td>
                          <td className="py-2 px-4 text-right font-mono tabular-nums text-slate-500">
                            {formatRelativeTime(op.started_at)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
              <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
                <h2 className="text-sm font-semibold text-slate-900 dark:text-white">Recent Proxy Errors</h2>
                <button
                  type="button"
                  onClick={() => setSubTab('logs')}
                  className="text-xs text-orange-600 dark:text-orange-400 hover:underline"
                >
                  View all logs
                </button>
              </div>
              {recentErrors.length === 0 ? (
                <div className="p-6 text-xs text-slate-500">No recent proxy routing errors recorded.</div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead>
                      <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500">
                        <th className="py-2 px-4">Timestamp</th>
                        <th className="py-2 px-4">Hostname</th>
                        <th className="py-2 px-4">Path</th>
                        <th className="py-2 px-4">Status</th>
                        <th className="py-2 px-4">Category</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                      {recentErrors.map((err) => (
                        <tr key={err.id}>
                          <td className="py-2 px-4 font-mono tabular-nums text-slate-500">
                            {formatRelativeTime(err.created_at)}
                          </td>
                          <td className="py-2 px-4 font-mono">{err.public_hostname}</td>
                          <td className="py-2 px-4 font-mono truncate max-w-[160px]">{err.request_path}</td>
                          <td className="py-2 px-4 font-mono text-red-600 dark:text-red-400">{err.response_status}</td>
                          <td className="py-2 px-4 font-mono text-slate-600 dark:text-slate-300">
                            {err.error_category || 'HTTP_ERROR'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* B. CREATE PROXY WIZARD */}
      {subTab === 'create' && (
        <form onSubmit={handleCreateMapping} className="space-y-6">
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            {/* Step 1: Primary Account & Zone */}
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-5 space-y-4">
              <div className="flex items-center gap-2 text-sm font-semibold text-slate-900 dark:text-white">
                <Globe className="w-4 h-4 text-orange-600" />
                <span>1. Primary Gateway Account & Zone (Account A)</span>
              </div>

              <div className="space-y-1">
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                  Primary Cloudflare Account
                </label>
                <select
                  required
                  value={primaryAccountId}
                  onChange={(e) => setPrimaryAccountId(e.target.value)}
                  className="w-full px-3 py-2 text-xs rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
                >
                  <option value="">Select Primary Account...</option>
                  {connectedAccounts.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.accountName} ({a.cfAccountId})
                    </option>
                  ))}
                </select>
              </div>

              <div className="space-y-1">
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                  Primary Zone
                </label>
                <select
                  required
                  disabled={!primaryAccountId || zonesLoading}
                  value={selectedZoneId}
                  onChange={(e) => setSelectedZoneId(e.target.value)}
                  className="w-full px-3 py-2 text-xs rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 disabled:opacity-50"
                >
                  <option value="">{zonesLoading ? 'Loading zones...' : 'Select Zone...'}</option>
                  {zones.map((z) => (
                    <option key={z.id} value={z.id}>
                      {z.name} ({z.status})
                    </option>
                  ))}
                </select>
              </div>

              <div className="space-y-1">
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                  Primary Proxy Worker Script Name
                </label>
                <input
                  type="text"
                  required
                  pattern="^[a-z0-9-]+$"
                  value={proxyScriptName}
                  onChange={(e) => setProxyScriptName(e.target.value.toLowerCase())}
                  className="w-full px-3 py-2 text-xs font-mono rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950"
                />
                <p className="text-[11px] text-slate-500">
                  Deployed in Account A and updated automatically with all hostname mappings.
                </p>
              </div>
            </div>

            {/* Step 2: Secondary Account & Worker */}
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-5 space-y-4">
              <div className="flex items-center gap-2 text-sm font-semibold text-slate-900 dark:text-white">
                <Activity className="w-4 h-4 text-orange-600" />
                <span>2. Secondary Target Account & Worker (Account B / C)</span>
              </div>

              <div className="space-y-1">
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                  Secondary Cloudflare Account
                </label>
                <select
                  required
                  value={secondaryAccountId}
                  onChange={(e) => setSecondaryAccountId(e.target.value)}
                  className="w-full px-3 py-2 text-xs rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
                >
                  <option value="">Select Secondary Account...</option>
                  {connectedAccounts.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.accountName} ({a.cfAccountId})
                    </option>
                  ))}
                </select>
              </div>

              <div className="space-y-1">
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                  Target Worker Script
                </label>
                <select
                  required
                  disabled={!secondaryAccountId || loadingSecWorkers}
                  value={selectedScriptName}
                  onChange={(e) => setSelectedScriptName(e.target.value)}
                  className="w-full px-3 py-2 text-xs font-mono rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 disabled:opacity-50"
                >
                  <option value="">{loadingSecWorkers ? 'Loading Cloudflare scripts...' : 'Select Worker script...'}</option>
                  {secondaryWorkers.map((w) => (
                    <option key={w.scriptName} value={w.scriptName}>
                      {w.scriptName} {w.workersDevUrl ? `(${w.workersDevUrl})` : '(workers.dev disabled)'}
                    </option>
                  ))}
                </select>
              </div>

              {/* Verified workers.dev URL box */}
              <div className="p-3 rounded-md border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 space-y-2 text-xs">
                <div className="flex items-center justify-between">
                  <span className="font-medium text-slate-700 dark:text-slate-300">
                    Verified Upstream URL
                  </span>
                  {inspectingUrl && <span className="text-[11px] text-slate-500">Checking Cloudflare API...</span>}
                </div>

                {urlInspectResult?.workersDevUrl ? (
                  <div className="font-mono text-emerald-700 dark:text-emerald-400 break-all">
                    {urlInspectResult.workersDevUrl}
                  </div>
                ) : (
                  <div className="space-y-2">
                    <div className="text-amber-700 dark:text-amber-400">
                      {urlInspectResult?.setupRequired || 'Select an account and Worker to retrieve its verified workers.dev URL.'}
                    </div>
                    {urlInspectResult?.accountSubdomain && !urlInspectResult?.scriptSubdomainEnabled && (
                      <button
                        type="button"
                        onClick={handleEnableSubdomain}
                        disabled={enablingSubdomain}
                        className="px-3 py-1.5 text-xs font-medium rounded bg-slate-900 dark:bg-slate-800 text-white hover:bg-slate-800"
                      >
                        {enablingSubdomain ? 'Enabling...' : 'Enable workers.dev Route on Worker'}
                      </button>
                    )}
                  </div>
                )}

                <label className="inline-flex items-center gap-2 pt-1 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={useCustomOrigin}
                    onChange={(e) => setUseCustomOrigin(e.target.checked)}
                    className="rounded border-slate-300"
                  />
                  <span className="text-[11px] text-slate-600 dark:text-slate-400">
                    Use explicit custom HTTPS origin instead of workers.dev
                  </span>
                </label>

                {useCustomOrigin && (
                  <input
                    type="url"
                    required
                    value={customUpstreamUrl}
                    onChange={(e) => setCustomUpstreamUrl(e.target.value)}
                    placeholder="https://origin-worker.custom-domain.com"
                    className="w-full px-3 py-1.5 text-xs font-mono rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900"
                  />
                )}
              </div>
            </div>
          </div>

          {/* Step 3: Public Hostname, Route & DNS Verification */}
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-5 space-y-4">
            <div className="flex items-center gap-2 text-sm font-semibold text-slate-900 dark:text-white">
              <Shield className="w-4 h-4 text-orange-600" />
              <span>3. Public Hostname, Wildcard Worker Route & DNS Readiness</span>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              <div className="space-y-1">
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                  Public Proxy Hostname
                </label>
                <div className="flex gap-2">
                  <input
                    type="text"
                    required
                    value={publicHostname}
                    onChange={(e) => {
                      setPublicHostname(e.target.value);
                      setDnsCheckResult(null);
                    }}
                    placeholder={selectedZone ? `api.sub.${selectedZone.name}` : 'api.sub.example.com'}
                    className="flex-1 px-3 py-2 text-xs font-mono rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950"
                  />
                  <button
                    type="button"
                    disabled={!primaryAccountId || !selectedZoneId || !publicHostname.trim() || checkingDns}
                    onClick={handleCheckDns}
                    className="px-2.5 py-2 text-xs font-medium rounded-md border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap"
                  >
                    {checkingDns ? 'Checking...' : 'Check DNS'}
                  </button>
                </div>
                <p className="text-[11px] text-slate-500">Must belong to {selectedZone?.name || 'selected zone'}.</p>
              </div>

              <div className="space-y-1">
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                  Wildcard Worker Route Pattern
                </label>
                <input
                  type="text"
                  required
                  value={routePattern}
                  onChange={(e) => {
                    setRoutePatternEdited(true);
                    setRoutePattern(e.target.value);
                  }}
                  placeholder={selectedZone ? `*.sub.${selectedZone.name}/*` : '*.sub.example.com/*'}
                  className="w-full px-3 py-2 text-xs font-mono rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950"
                />
                {reusableSharedRoute && (
                  <p className="text-[11px] text-emerald-600 dark:text-emerald-400">
                    Reuses existing shared route on "{reusableSharedRoute.script}".
                  </p>
                )}
                {conflictingRoute && (
                  <div className="text-[11px] text-amber-700 dark:text-amber-400 space-y-1">
                    <div>
                      Conflict: route currently points to "{conflictingRoute.script}".
                    </div>
                    <label className="inline-flex items-center gap-1.5 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={allowTakeoverExistingRoute}
                        onChange={(e) => setAllowTakeoverExistingRoute(e.target.checked)}
                      />
                      <span>Reassign route to {proxyScriptName}</span>
                    </label>
                  </div>
                )}
              </div>

              <div className="space-y-1">
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                  Upstream Health Check Path
                </label>
                <input
                  type="text"
                  value={healthCheckPath}
                  onChange={(e) => setHealthCheckPath(e.target.value)}
                  placeholder="/"
                  className="w-full px-3 py-2 text-xs font-mono rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950"
                />
              </div>
            </div>

            {dnsCheckResult && (
              <div className="p-3 rounded-md border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 text-xs space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium text-slate-900 dark:text-white">
                    DNS Inspection Result: {dnsCheckResult.hostname}
                  </span>
                  {dnsCheckResult.permissionGranted && !dnsCheckResult.hasProxiedRecord && userRole !== 'viewer' && (
                    <button
                      type="button"
                      onClick={handleCreateProxiedDns}
                      disabled={creatingDnsRecord}
                      className="px-2.5 py-1 text-xs font-medium rounded bg-slate-900 dark:bg-slate-800 text-white hover:bg-slate-800"
                    >
                      {creatingDnsRecord ? 'Creating A Record...' : 'Create Proxied DNS A Record (192.0.2.1)'}
                    </button>
                  )}
                </div>
                <p className={dnsCheckResult.hasProxiedRecord ? 'text-emerald-700 dark:text-emerald-400' : 'text-amber-700 dark:text-amber-400'}>
                  {dnsCheckResult.guidance}
                </p>
              </div>
            )}

            <div className="pt-2 border-t border-slate-200 dark:border-slate-800 flex flex-wrap gap-6 text-xs">
              <label className="inline-flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={headerPolicy.addForwardedHost}
                  onChange={(e) => setHeaderPolicy((p) => ({ ...p, addForwardedHost: e.target.checked }))}
                />
                <span>Inject sanitized X-Forwarded-Host & X-Forwarded-Proto</span>
              </label>

              <label className="inline-flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={headerPolicy.forwardAuthorization}
                  onChange={(e) => setHeaderPolicy((p) => ({ ...p, forwardAuthorization: e.target.checked }))}
                />
                <span>Forward Authorization header upstream (stripped by default)</span>
              </label>

              <label className="inline-flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={headerPolicy.forwardCookies}
                  onChange={(e) => setHeaderPolicy((p) => ({ ...p, forwardCookies: e.target.checked }))}
                />
                <span>Forward Cookies upstream (stripped by default)</span>
              </label>

              <label className="inline-flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={autoCreateDnsRecord}
                  onChange={(e) => setAutoCreateDnsRecord(e.target.checked)}
                />
                <span>Auto-create proxied DNS A record if missing (requires Zone:DNS:Edit)</span>
              </label>
            </div>

            {/* Edge Gateway Policy */}
            <div className="p-3.5 rounded-md border border-slate-200 dark:border-slate-800 space-y-3 text-xs">
              <div className="font-semibold text-slate-900 dark:text-white flex items-center gap-1.5">
                <Shield className="w-3.5 h-3.5 text-orange-600" />
                <span>Edge Gateway Policies (Enforced at Proxy Edge)</span>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                <div>
                  <label className="block font-medium text-slate-600 dark:text-slate-400 mb-1">
                    Rate Limit (req / min per IP)
                  </label>
                  <input
                    type="number"
                    min={1}
                    max={100000}
                    value={gwRateLimit}
                    onChange={(e) => setGwRateLimit(e.target.value)}
                    placeholder="Unlimited"
                    className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 font-mono"
                  />
                </div>
                <div>
                  <label className="block font-medium text-slate-600 dark:text-slate-400 mb-1">
                    IP Allowlist (comma-separated IPs/CIDRs)
                  </label>
                  <input
                    type="text"
                    value={gwIpAllowlist}
                    onChange={(e) => setGwIpAllowlist(e.target.value)}
                    placeholder="203.0.113.0/24, 198.51.100.4"
                    className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 font-mono"
                  />
                </div>
                <div>
                  <label className="block font-medium text-slate-600 dark:text-slate-400 mb-1">
                    CORS Allow-Origin
                  </label>
                  <div className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={gwCorsEnabled}
                      onChange={(e) => setGwCorsEnabled(e.target.checked)}
                    />
                    <input
                      type="text"
                      value={gwCorsOrigin}
                      onChange={(e) => setGwCorsOrigin(e.target.value)}
                      disabled={!gwCorsEnabled}
                      placeholder="*"
                      className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 font-mono disabled:opacity-50"
                    />
                  </div>
                </div>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <div className="space-y-1">
                  <label className="inline-flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={gwRequireApiKey}
                      onChange={(e) => setGwRequireApiKey(e.target.checked)}
                    />
                    <span>Require X-API-Key Header (stored as SHA-256 hash)</span>
                  </label>
                  {gwRequireApiKey && (
                    <input
                      type="password"
                      value={gwApiKey}
                      onChange={(e) => setGwApiKey(e.target.value)}
                      placeholder="Enter edge API key"
                      className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 font-mono"
                    />
                  )}
                </div>
                <div className="space-y-1">
                  <label className="inline-flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={gwRequireJwt}
                      onChange={(e) => setGwRequireJwt(e.target.checked)}
                    />
                    <span>Verify HS256 Bearer JWT (AES-256-GCM secret)</span>
                  </label>
                  {gwRequireJwt && (
                    <input
                      type="password"
                      value={gwJwtSecret}
                      onChange={(e) => setGwJwtSecret(e.target.value)}
                      placeholder="Enter HS256 JWT signing secret"
                      className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 font-mono"
                    />
                  )}
                </div>
              </div>
            </div>

            {/* Review Summary */}
            <div className="p-3.5 rounded-md border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 text-xs space-y-2">
              <div className="font-semibold text-slate-900 dark:text-white">Deployment Review Summary</div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-2 text-slate-600 dark:text-slate-300 font-mono">
                <div>Primary Account: {primaryAccountSelected?.accountName || '—'}</div>
                <div>Zone: {selectedZone?.name || '—'}</div>
                <div>Public Hostname: {publicHostname || '—'}</div>
                <div>Route Pattern: {routePattern || '—'}</div>
                <div>Secondary Account: {secondaryAccountSelected?.accountName || '—'}</div>
                <div>Upstream URL: {resolvedPreviewUpstream || '—'}</div>
              </div>
            </div>

            <div className="p-3.5 rounded-md border border-amber-200 dark:border-amber-900/50 bg-amber-50/60 dark:bg-amber-950/20 text-xs text-slate-700 dark:text-slate-300 space-y-2">
              <div className="font-medium text-slate-900 dark:text-white">
                DNS & Cloudflare Wildcard Route Requirements
              </div>
              <p>
                Cloudflare Worker Routes (<code className="font-mono">{routePattern || '*.sub.example.com/*'}</code>) match proxied traffic after DNS resolution. Wildcard Custom Domains are not supported by Cloudflare. Ensure a proxied DNS record exists in Account A before serving live production traffic.
              </p>
              <label className="inline-flex items-center gap-2 font-medium text-slate-900 dark:text-white cursor-pointer">
                <input
                  type="checkbox"
                  required
                  checked={confirmRemoteChanges}
                  onChange={(e) => setConfirmRemoteChanges(e.target.checked)}
                />
                <span>
                  I confirm deploying/updating "{proxyScriptName}" and Worker Route "{routePattern || '*'}" in Primary Account A.
                </span>
              </label>
            </div>

            {wizardSteps.length > 0 && (
              <div className="p-3.5 rounded-md border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 text-xs space-y-1.5">
                <div className="font-semibold text-slate-900 dark:text-white">Execution Steps</div>
                {wizardSteps.map((st, idx) => (
                  <div key={idx} className="flex items-center justify-between gap-2">
                    <span className="font-mono">{st.step}</span>
                    <span className="text-slate-600 dark:text-slate-300 flex-1">{st.message}</span>
                    <StatusIndicator status={st.status === 'completed' ? 'active' : st.status} />
                  </div>
                ))}
              </div>
            )}

            <div className="flex justify-end">
              <button
                type="submit"
                disabled={creating || userRole === 'viewer'}
                className="px-5 py-2.5 text-xs font-medium rounded-md bg-orange-600 hover:bg-orange-700 text-white disabled:opacity-50"
              >
                {creating ? 'Deploying Proxy & Configuring Route...' : 'Save, Deploy Proxy & Verify'}
              </button>
            </div>
          </div>
        </form>
      )}

      {/* C. PROXY MAPPINGS & SHARED ROUTES */}
      {subTab === 'mappings' && (
        <div className="space-y-6">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <input
              type="text"
              value={mappingSearch}
              onChange={(e) => setMappingSearch(e.target.value)}
              placeholder="Search hostname, script name, zone, or secondary account..."
              className="w-full max-w-md px-3 py-2 text-xs rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900"
            />
          </div>

          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
            {visibleMappings.length === 0 ? (
              <div className="p-10 text-center text-xs text-slate-500">
                No Worker Proxy mappings configured yet.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500">
                      <th className="py-2.5 px-4">Public Hostname</th>
                      <th className="py-2.5 px-4">Primary Zone & Route</th>
                      <th className="py-2.5 px-4">Secondary Worker & Upstream</th>
                      <th className="py-2.5 px-4">Mapping / Op State</th>
                      <th className="py-2.5 px-4">Health</th>
                      <th className="py-2.5 px-4 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                    {visibleMappings.map((m) => (
                      <tr key={m.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                        <td className="py-3 px-4">
                          <button
                            type="button"
                            onClick={() => openDetails(m)}
                            className="font-mono font-medium text-orange-600 dark:text-orange-400 hover:underline text-left"
                          >
                            {m.public_hostname}
                          </button>
                          <div className="text-[11px] text-slate-500">
                            Proxy: <span className="font-mono">{m.proxy_worker_script_name}</span>
                          </div>
                        </td>
                        <td className="py-3 px-4">
                          <div>{m.primary_account_name} · {m.primary_zone_name}</div>
                          <div className="font-mono text-[11px] text-slate-500">{m.route_pattern}</div>
                        </td>
                        <td className="py-3 px-4">
                          <div className="font-medium">
                            {m.secondary_account_name} · <span className="font-mono">{m.secondary_worker_script_name}</span>
                          </div>
                          <div className="font-mono text-[11px] text-slate-500 truncate max-w-[260px]">
                            {m.upstream_worker_url}
                          </div>
                        </td>
                        <td className="py-3 px-4 space-y-1">
                          <StatusIndicator status={m.status} />
                          {m.operation_status && (
                            <div className="text-[11px] text-slate-500">Op: {m.operation_status}</div>
                          )}
                        </td>
                        <td className="py-3 px-4">
                          <StatusIndicator status={m.health_status} />
                          <div className="text-[11px] font-mono tabular-nums text-slate-400">
                            {m.last_health_latency_ms !== null ? `${m.last_health_latency_ms}ms` : '—'}
                            {m.last_health_check_at ? ` · ${formatRelativeTime(m.last_health_check_at)}` : ''}
                          </div>
                        </td>
                        <td className="py-3 px-4 text-right space-x-1.5 whitespace-nowrap">
                          <button
                            type="button"
                            onClick={() => openDetails(m)}
                            className="px-2.5 py-1 rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
                          >
                            View / Edit
                          </button>
                          <button
                            type="button"
                            onClick={() => handleTestMapping(m, true)}
                            disabled={testingId === m.id}
                            className="px-2.5 py-1 rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
                          >
                            {testingId === m.id ? 'Testing...' : 'Test'}
                          </button>
                          {userRole !== 'viewer' && (
                            <>
                              {m.status === 'error' && (
                                <button
                                  type="button"
                                  onClick={() => handleRetryMapping(m)}
                                  disabled={retryingId === m.id}
                                  className="px-2.5 py-1 rounded border border-amber-300 dark:border-amber-800 text-amber-700 dark:text-amber-300 hover:bg-amber-50 dark:hover:bg-amber-950/30"
                                >
                                  {retryingId === m.id ? 'Retrying...' : 'Retry'}
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() => handleToggleMapping(m)}
                                className="px-2.5 py-1 rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
                              >
                                {m.status === 'active' ? 'Disable' : 'Enable'}
                              </button>
                              <button
                                type="button"
                                onClick={() => handleDeleteMapping(m)}
                                className="p-1.5 rounded border border-red-200 dark:border-red-900 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30 inline-flex items-center"
                                title="Delete mapping"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* Shared Wildcard Routes Registry */}
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
              <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                Managed Wildcard Worker Routes ({routes.length})
              </h2>
              <span className="text-[11px] text-slate-500">
                Shared routes cannot be deleted while active mappings depend on them.
              </span>
            </div>
            {routes.length === 0 ? (
              <div className="p-6 text-xs text-slate-500">No Cloudflare Worker Routes registered yet.</div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500">
                      <th className="py-2 px-4">Zone</th>
                      <th className="py-2 px-4">Route Pattern</th>
                      <th className="py-2 px-4">Target Proxy Worker</th>
                      <th className="py-2 px-4">CF Route ID</th>
                      <th className="py-2 px-4 text-right">Dependent Mappings</th>
                      <th className="py-2 px-4 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                    {routes.map((r) => (
                      <tr key={r.id}>
                        <td className="py-2 px-4">
                          {r.primary_account_name} · <span className="font-mono">{r.zone_name}</span>
                        </td>
                        <td className="py-2 px-4 font-mono">{r.pattern}</td>
                        <td className="py-2 px-4 font-mono">{r.script_name}</td>
                        <td className="py-2 px-4 font-mono text-slate-500">{r.cf_route_id}</td>
                        <td className="py-2 px-4 text-right font-mono tabular-nums">{r.dependent_mappings_count}</td>
                        <td className="py-2 px-4 text-right">
                          {(userRole === 'super_admin' || userRole === 'org_admin') && (
                            <button
                              type="button"
                              disabled={r.dependent_mappings_count > 0 || deletingRouteId === r.id}
                              onClick={() => handleDeleteRoute(r)}
                              title={
                                r.dependent_mappings_count > 0
                                  ? 'Delete dependent mappings before removing this shared route'
                                  : 'Delete unused Cloudflare route'
                              }
                              className="px-2.5 py-1 rounded border border-red-200 dark:border-red-900 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30 disabled:opacity-40"
                            >
                              {deletingRouteId === r.id ? 'Removing...' : 'Delete Route'}
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {/* D. PROXY DETAILS */}
      {subTab === 'details' && (
        <div className="space-y-6">
          {!selectedMapping ? (
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-8 text-center text-xs text-slate-500">
              Select a mapping from the Proxy Mappings tab to inspect its request flow, operation state, health history, and edit settings.
            </div>
          ) : (
            <div className="space-y-6">
              {/* Header & Request Flow Visualization */}
              <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-5 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="text-sm font-semibold font-mono text-slate-900 dark:text-white">
                      https://{selectedMapping.public_hostname}
                    </h2>
                    <p className="text-xs text-slate-500">
                      Route Pattern: <span className="font-mono">{selectedMapping.route_pattern}</span> · Route ID:{' '}
                      <span className="font-mono">{selectedMapping.route_id || 'Pending'}</span> · Route Status:{' '}
                      {selectedMapping.route_status}
                    </p>
                  </div>
                  <div className="flex items-center gap-3">
                    <StatusIndicator status={selectedMapping.status} />
                    {selectedMapping.operation_status && (
                      <StatusIndicator status={selectedMapping.operation_status} />
                    )}
                    <StatusIndicator status={selectedMapping.health_status} />
                    {selectedMapping.status === 'error' && userRole !== 'viewer' && (
                      <button
                        type="button"
                        onClick={() => handleRetryMapping(selectedMapping)}
                        disabled={retryingId === selectedMapping.id}
                        className="inline-flex items-center gap-1 px-2.5 py-1 text-xs rounded border border-amber-300 dark:border-amber-800 text-amber-700 dark:text-amber-300"
                      >
                        <RotateCcw className="w-3 h-3" />
                        <span>{retryingId === selectedMapping.id ? 'Retrying...' : 'Retry Setup'}</span>
                      </button>
                    )}
                  </div>
                </div>

                <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-xs">
                  <div className="p-3 rounded border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950">
                    <div className="text-slate-500">Primary Account & Zone</div>
                    <div className="font-medium mt-0.5">
                      {selectedMapping.primary_account_name} · {selectedMapping.primary_zone_name}
                    </div>
                  </div>
                  <div className="p-3 rounded border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950">
                    <div className="text-slate-500">Secondary Account & Worker</div>
                    <div className="font-medium mt-0.5">
                      {selectedMapping.secondary_account_name} · <span className="font-mono">{selectedMapping.secondary_worker_script_name}</span>
                    </div>
                  </div>
                  <div className="p-3 rounded border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950">
                    <div className="text-slate-500">Mapping Requests</div>
                    <div className="font-mono tabular-nums font-medium mt-0.5">
                      {detailMetrics?.totalRequests ?? 0} ({detailMetrics?.successfulRequests ?? 0} ok / {detailMetrics?.failedRequests ?? 0} err)
                    </div>
                  </div>
                  <div className="p-3 rounded border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950">
                    <div className="text-slate-500">Avg Latency / Last Check</div>
                    <div className="font-mono tabular-nums font-medium mt-0.5">
                      {detailMetrics?.avgLatencyMs ?? 0}ms ·{' '}
                      {selectedMapping.last_health_check_at ? formatRelativeTime(selectedMapping.last_health_check_at) : 'Never'}
                    </div>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2 text-xs p-3.5 rounded-md bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 font-mono">
                  <span>Client</span>
                  <ArrowRight className="w-3.5 h-3.5 text-slate-400" />
                  <span className="text-orange-600 dark:text-orange-400">{selectedMapping.public_hostname}</span>
                  <ArrowRight className="w-3.5 h-3.5 text-slate-400" />
                  <span>{selectedMapping.proxy_worker_script_name} ({selectedMapping.primary_account_name})</span>
                  <ArrowRight className="w-3.5 h-3.5 text-slate-400" />
                  <span className="text-emerald-700 dark:text-emerald-400 break-all">
                    {selectedMapping.upstream_worker_url}
                  </span>
                </div>

                {selectedMapping.deployment_step_error && (
                  <div className="p-3 rounded bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300">
                    Setup Error: {selectedMapping.deployment_step_error}
                  </div>
                )}
              </div>

              {/* Edit Mapping Form & Run E2E Test */}
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-5 space-y-4">
                  <h3 className="text-sm font-semibold text-slate-900 dark:text-white">
                    Edit Mapping, Target Worker & Header Policy
                  </h3>

                  <div className="space-y-1">
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                      Public Proxy Hostname (within {selectedMapping.route_pattern})
                    </label>
                    <input
                      type="text"
                      value={editHostname}
                      onChange={(e) => setEditHostname(e.target.value)}
                      className="w-full px-3 py-2 text-xs font-mono rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950"
                    />
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div className="space-y-1">
                      <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                        Secondary Account
                      </label>
                      <select
                        value={editSecondaryAccountId}
                        onChange={(e) => setEditSecondaryAccountId(e.target.value)}
                        className="w-full px-3 py-2 text-xs rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
                      >
                        {connectedAccounts.map((a) => (
                          <option key={a.id} value={a.id}>
                            {a.accountName}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div className="space-y-1">
                      <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                        Target Secondary Worker
                      </label>
                      {editSecondaryWorkers.length > 0 ? (
                        <select
                          value={editSecondaryScriptName}
                          onChange={(e) => {
                            const nextName = e.target.value;
                            setEditSecondaryScriptName(nextName);
                            const found = editSecondaryWorkers.find((w) => w.scriptName === nextName);
                            if (found?.workersDevUrl) {
                              setEditUpstream(found.workersDevUrl);
                            }
                          }}
                          className="w-full px-3 py-2 text-xs font-mono rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
                        >
                          {editSecondaryWorkers.map((w) => (
                            <option key={w.scriptName} value={w.scriptName}>
                              {w.scriptName}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <input
                          type="text"
                          value={editSecondaryScriptName}
                          onChange={(e) => setEditSecondaryScriptName(e.target.value)}
                          className="w-full px-3 py-2 text-xs font-mono rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950"
                        />
                      )}
                    </div>
                  </div>

                  <div className="space-y-1">
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                      Upstream Worker URL
                    </label>
                    <input
                      type="url"
                      value={editUpstream}
                      onChange={(e) => setEditUpstream(e.target.value)}
                      className="w-full px-3 py-2 text-xs font-mono rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950"
                    />
                  </div>

                  <div className="space-y-1">
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                      Health Check Path
                    </label>
                    <input
                      type="text"
                      value={editHealthPath}
                      onChange={(e) => setEditHealthPath(e.target.value)}
                      className="w-full px-3 py-2 text-xs font-mono rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950"
                    />
                  </div>

                  <div className="space-y-2 text-xs">
                    <label className="flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={editPolicy.addForwardedHost}
                        onChange={(e) => setEditPolicy((p) => ({ ...p, addForwardedHost: e.target.checked }))}
                      />
                      <span>Set sanitized X-Forwarded-Host & X-Forwarded-Proto</span>
                    </label>
                    <label className="flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={editPolicy.forwardAuthorization}
                        onChange={(e) => setEditPolicy((p) => ({ ...p, forwardAuthorization: e.target.checked }))}
                      />
                      <span>Forward Authorization header upstream</span>
                    </label>
                    <label className="flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={editPolicy.forwardCookies}
                        onChange={(e) => setEditPolicy((p) => ({ ...p, forwardCookies: e.target.checked }))}
                      />
                      <span>Forward Cookies upstream & Set-Cookie downstream</span>
                    </label>
                  </div>

                  <div className="pt-3 border-t border-slate-200 dark:border-slate-800 space-y-3 text-xs">
                    <div className="font-semibold text-slate-800 dark:text-slate-200">Edge Gateway Policy</div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div>
                        <label className="block text-slate-600 dark:text-slate-400 mb-1">Rate Limit (req/min)</label>
                        <input
                          type="number"
                          min={1}
                          value={editGwRateLimit}
                          onChange={(e) => setEditGwRateLimit(e.target.value)}
                          placeholder="Unlimited"
                          className="w-full px-2.5 py-1.5 rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 font-mono"
                        />
                      </div>
                      <div>
                        <label className="block text-slate-600 dark:text-slate-400 mb-1">IP Allowlist (CIDR/IP)</label>
                        <input
                          type="text"
                          value={editGwIpAllowlist}
                          onChange={(e) => setEditGwIpAllowlist(e.target.value)}
                          placeholder="Any IP"
                          className="w-full px-2.5 py-1.5 rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 font-mono"
                        />
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-3">
                      <label className="inline-flex items-center gap-1.5">
                        <input
                          type="checkbox"
                          checked={editGwCorsEnabled}
                          onChange={(e) => setEditGwCorsEnabled(e.target.checked)}
                        />
                        <span>CORS Origin</span>
                      </label>
                      {editGwCorsEnabled && (
                        <input
                          type="text"
                          value={editGwCorsOrigin}
                          onChange={(e) => setEditGwCorsOrigin(e.target.value)}
                          className="px-2 py-1 rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 font-mono"
                        />
                      )}
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div className="space-y-1">
                        <label className="inline-flex items-center gap-1.5">
                          <input
                            type="checkbox"
                            checked={editGwRequireApiKey}
                            onChange={(e) => setEditGwRequireApiKey(e.target.checked)}
                          />
                          <span>
                            Require API Key{' '}
                            {selectedMapping?.gatewayPolicy?.apiKeyConfigured
                              ? `(set ${selectedMapping.gatewayPolicy.apiKeyHint || ''})`
                              : ''}
                          </span>
                        </label>
                        {editGwRequireApiKey && (
                          <input
                            type="password"
                            value={editGwApiKey}
                            onChange={(e) => setEditGwApiKey(e.target.value)}
                            placeholder={
                              selectedMapping?.gatewayPolicy?.apiKeyConfigured
                                ? 'Leave blank to keep existing key'
                                : 'Enter new API key'
                            }
                            className="w-full px-2.5 py-1.5 rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 font-mono"
                          />
                        )}
                      </div>
                      <div className="space-y-1">
                        <label className="inline-flex items-center gap-1.5">
                          <input
                            type="checkbox"
                            checked={editGwRequireJwt}
                            onChange={(e) => setEditGwRequireJwt(e.target.checked)}
                          />
                          <span>
                            Verify HS256 JWT {selectedMapping?.gatewayPolicy?.jwtConfigured ? '(configured)' : ''}
                          </span>
                        </label>
                        {editGwRequireJwt && (
                          <input
                            type="password"
                            value={editGwJwtSecret}
                            onChange={(e) => setEditGwJwtSecret(e.target.value)}
                            placeholder={
                              selectedMapping?.gatewayPolicy?.jwtConfigured
                                ? 'Leave blank to keep existing secret'
                                : 'Enter HS256 secret'
                            }
                            className="w-full px-2.5 py-1.5 rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 font-mono"
                          />
                        )}
                      </div>
                    </div>
                  </div>

                  {userRole !== 'viewer' && (
                    <button
                      type="button"
                      onClick={handleSaveEdit}
                      disabled={savingEdit}
                      className="px-4 py-2 text-xs font-medium rounded-md bg-orange-600 hover:bg-orange-700 text-white disabled:opacity-50"
                    >
                      {savingEdit ? 'Saving & Re-syncing Proxy Worker...' : 'Save & Sync Proxy Worker'}
                    </button>
                  )}
                </div>

                <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-5 space-y-4">
                  <div className="flex items-center justify-between">
                    <h3 className="text-sm font-semibold text-slate-900 dark:text-white">
                      End-to-End Proxy Verification
                    </h3>
                    <button
                      type="button"
                      onClick={() => handleTestMapping(selectedMapping, true)}
                      disabled={testingId === selectedMapping.id}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800"
                    >
                      <Play className="w-3.5 h-3.5" />
                      <span>{testingId === selectedMapping.id ? 'Testing...' : 'Run Proxy Test'}</span>
                    </button>
                  </div>

                  <p className="text-xs text-slate-500">
                    Executes a simulated request through the Primary Proxy Router to{' '}
                    <code className="font-mono">{selectedMapping.upstream_worker_url}{selectedMapping.health_check_path}</code>{' '}
                    and records status, latency, and correlation ID.
                  </p>

                  {testResult && (
                    <div className="p-3.5 rounded-md border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 space-y-2 text-xs font-mono">
                      <div className="flex items-center justify-between">
                        <span>HTTP Status: {testResult.status ?? 'N/A'}</span>
                        <span>Latency: {testResult.latencyMs}ms</span>
                      </div>
                      {testResult.correlationId && (
                        <div className="text-[11px] text-slate-500">
                          Correlation ID: {testResult.correlationId}
                        </div>
                      )}
                      {testResult.error && (
                        <div className="text-red-600 dark:text-red-400">{testResult.error}</div>
                      )}
                      {testResult.bodyPreview && (
                        <pre className="p-2 rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 overflow-x-auto text-[11px] max-h-40">
                          {testResult.bodyPreview}
                        </pre>
                      )}
                    </div>
                  )}

                  <div className="pt-2 border-t border-slate-200 dark:border-slate-800 text-xs text-slate-500 space-y-1">
                    <div className="font-medium text-slate-700 dark:text-slate-300">DNS Checklist (Account A)</div>
                    <div>
                      Ensure a proxied DNS record (CNAME or A/AAAA placeholder like <code className="font-mono">192.0.2.1</code>) exists for{' '}
                      <code className="font-mono">{selectedMapping.public_hostname}</code> in zone{' '}
                      <code className="font-mono">{selectedMapping.primary_zone_name}</code> so Cloudflare routes edge traffic to the wildcard Worker Route.
                    </div>
                    <a
                      href={`https://${selectedMapping.public_hostname}`}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1 text-orange-600 dark:text-orange-400 hover:underline pt-1"
                    >
                      <span>Open https://{selectedMapping.public_hostname}</span>
                      <ExternalLink className="w-3 h-3" />
                    </a>
                  </div>
                </div>
              </div>

              {/* Operation History & Health Check History */}
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
                  <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
                    <h3 className="text-sm font-semibold text-slate-900 dark:text-white">
                      Operation History ({detailOperations.length})
                    </h3>
                    {loadingDetails && <span className="text-[11px] text-slate-400">Refreshing...</span>}
                  </div>
                  {detailOperations.length === 0 ? (
                    <div className="p-6 text-xs text-slate-500">No operations recorded yet.</div>
                  ) : (
                    <div className="divide-y divide-slate-100 dark:divide-slate-800">
                      {detailOperations.map((op) => (
                        <div key={op.id} className="p-4 space-y-2 text-xs">
                          <div className="flex items-center justify-between">
                            <span className="font-medium capitalize text-slate-900 dark:text-white">
                              {op.action} operation
                            </span>
                            <div className="flex items-center gap-2">
                              <StatusIndicator status={op.operation_status} />
                              <span className="font-mono text-slate-400">{formatRelativeTime(op.started_at)}</span>
                            </div>
                          </div>
                          {op.error_message && (
                            <div className="text-red-600 dark:text-red-400">{op.error_message}</div>
                          )}
                          {op.steps.length > 0 && (
                            <div className="space-y-1 pl-2 border-l border-slate-200 dark:border-slate-800">
                              {op.steps.map((st, idx) => (
                                <div key={idx} className="text-[11px] text-slate-600 dark:text-slate-300">
                                  <span className="font-mono font-medium mr-1.5">{st.step}:</span>
                                  <span>{st.message}</span>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
                  <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800">
                    <h3 className="text-sm font-semibold text-slate-900 dark:text-white">
                      Health Check History ({detailHealthChecks.length})
                    </h3>
                  </div>
                  {detailHealthChecks.length === 0 ? (
                    <div className="p-6 text-xs text-slate-500">No health checks recorded yet.</div>
                  ) : (
                    <div className="overflow-x-auto">
                      <table className="w-full text-left border-collapse text-xs">
                        <thead>
                          <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500">
                            <th className="py-2 px-4">Checked</th>
                            <th className="py-2 px-4">Status</th>
                            <th className="py-2 px-4">HTTP</th>
                            <th className="py-2 px-4 text-right">Latency</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                          {detailHealthChecks.map((hc) => (
                            <tr key={hc.id}>
                              <td className="py-2 px-4 font-mono tabular-nums text-slate-500">
                                {formatRelativeTime(hc.checked_at)}
                              </td>
                              <td className="py-2 px-4">
                                <StatusIndicator status={hc.health_status} />
                              </td>
                              <td className="py-2 px-4 font-mono tabular-nums">{hc.http_status ?? '—'}</td>
                              <td className="py-2 px-4 text-right font-mono tabular-nums text-slate-500">
                                {hc.latency_ms}ms
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {/* E. PROXY LOGS & AGGREGATED METRICS */}
      {subTab === 'logs' && (
        <div className="space-y-6">
          {(metricsByHostname.length > 0 || metricsByUpstream.length > 0) && (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
              <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
                <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 text-xs font-semibold text-slate-900 dark:text-white">
                  Request Metrics per Public Hostname
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead>
                      <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500">
                        <th className="py-2 px-4">Hostname</th>
                        <th className="py-2 px-4 text-right">Requests</th>
                        <th className="py-2 px-4 text-right">Errors</th>
                        <th className="py-2 px-4 text-right">Avg Latency</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                      {metricsByHostname.map((m) => (
                        <tr key={m.public_hostname}>
                          <td className="py-2 px-4 font-mono">{m.public_hostname}</td>
                          <td className="py-2 px-4 text-right font-mono tabular-nums">{m.totalRequests}</td>
                          <td className="py-2 px-4 text-right font-mono tabular-nums text-red-600 dark:text-red-400">
                            {m.failedRequests}
                          </td>
                          <td className="py-2 px-4 text-right font-mono tabular-nums text-slate-500">
                            {m.avgLatencyMs ?? 0}ms
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
                <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 text-xs font-semibold text-slate-900 dark:text-white">
                  Request Metrics per Secondary Upstream Worker
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead>
                      <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500">
                        <th className="py-2 px-4">Upstream Worker Hostname</th>
                        <th className="py-2 px-4 text-right">Requests</th>
                        <th className="py-2 px-4 text-right">Errors</th>
                        <th className="py-2 px-4 text-right">Avg Latency</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                      {metricsByUpstream.map((m) => (
                        <tr key={m.upstream_hostname}>
                          <td className="py-2 px-4 font-mono truncate max-w-[260px]">{m.upstream_hostname}</td>
                          <td className="py-2 px-4 text-right font-mono tabular-nums">{m.totalRequests}</td>
                          <td className="py-2 px-4 text-right font-mono tabular-nums text-red-600 dark:text-red-400">
                            {m.failedRequests}
                          </td>
                          <td className="py-2 px-4 text-right font-mono tabular-nums text-slate-500">
                            {m.avgLatencyMs ?? 0}ms
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-3">
            <input
              type="text"
              value={logHostFilter}
              onChange={(e) => setLogHostFilter(e.target.value)}
              placeholder="Filter by public hostname..."
              className="px-3 py-2 text-xs rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 w-64"
            />
            <select
              value={logStatusFilter}
              onChange={(e) => setLogStatusFilter(e.target.value)}
              className="px-3 py-2 text-xs rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900"
            >
              <option value="">All Statuses</option>
              <option value="ok">2xx / 3xx OK</option>
              <option value="errors">4xx / 5xx & Errors</option>
            </select>
          </div>

          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
            {visibleLogs.length === 0 ? (
              <div className="p-10 text-center text-xs text-slate-500">
                No proxy request logs recorded yet. Metadata logs appear automatically when requests are proxied or tested.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500">
                      <th className="py-2.5 px-4">Timestamp</th>
                      <th className="py-2.5 px-4">Request ID</th>
                      <th className="py-2.5 px-4">Public Hostname</th>
                      <th className="py-2.5 px-4">Method & Path</th>
                      <th className="py-2.5 px-4">Upstream Hostname</th>
                      <th className="py-2.5 px-4">Status</th>
                      <th className="py-2.5 px-4 text-right">Latency</th>
                      <th className="py-2.5 px-4">Error Category</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                    {visibleLogs.map((l) => (
                      <tr key={l.id}>
                        <td className="py-2.5 px-4 font-mono tabular-nums text-slate-500 whitespace-nowrap">
                          {formatRelativeTime(l.created_at)}
                        </td>
                        <td className="py-2.5 px-4 font-mono text-[11px] text-slate-500">
                          {l.correlation_id.slice(0, 12)}
                        </td>
                        <td className="py-2.5 px-4 font-mono">{l.public_hostname}</td>
                        <td className="py-2.5 px-4 font-mono">
                          <span className="font-semibold mr-1.5">{l.http_method}</span>
                          <span className="text-slate-600 dark:text-slate-300">{l.request_path}</span>
                        </td>
                        <td className="py-2.5 px-4 font-mono text-slate-500">
                          {l.upstream_hostname || '—'}
                        </td>
                        <td
                          className={`py-2.5 px-4 font-mono tabular-nums ${
                            l.response_status >= 400
                              ? 'text-red-600 dark:text-red-400'
                              : 'text-emerald-600 dark:text-emerald-400'
                          }`}
                        >
                          {l.response_status}
                        </td>
                        <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-500">
                          {l.latency_ms}ms
                        </td>
                        <td className="py-2.5 px-4 font-mono text-slate-600 dark:text-slate-300">
                          {l.error_category || '—'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
