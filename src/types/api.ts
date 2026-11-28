export type Role = 'super_admin' | 'org_admin' | 'developer' | 'viewer';

export type DeploymentStatus =
  | 'Draft'
  | 'Queued'
  | 'Validating'
  | 'Running'
  | 'Success'
  | 'Failed'
  | 'Cancelled'
  | 'Retrying';

export interface AuthUser {
  id: string;
  email: string;
  fullName: string;
  role: Role;
  organizationId: string;
  organizationName: string;
  organizationSlug: string;
  syncIntervalMinutes?: number;
}

export interface CloudflareAccount {
  id: string;
  organizationId: string;
  accountName: string;
  cfAccountId: string;
  cfAccountType: string | null;
  authType: 'api_token' | 'oauth';
  status: 'connected' | 'disconnected' | 'error' | 'expired' | 'pending';
  statusMessage: string | null;
  keyVersion: string;
  tokenExpiresAt: string | null;
  oauthScopes: string | null;
  oauthSubjectEmail: string | null;
  permissions: string[];
  lastVerifiedAt: string | null;
  lastSyncedAt: string | null;
  syncStatus: string | null;
  syncError: string | null;
  workerCount: number;
  workersDevSubdomain?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface WorkerInventoryItem {
  id: string;
  organization_id: string;
  cloudflare_account_id: string;
  account_name: string;
  cf_account_id: string;
  account_status: string;
  script_name: string;
  etag: string | null;
  compatibility_date: string | null;
  compatibility_flags: string[];
  usage_model: string | null;
  latest_version_id: string | null;
  latest_deployment_id: string | null;
  bindings_summary: Array<{ name: string; type: string }>;
  handlers: string[];
  modified_on_cf: string | null;
  is_deleted_remote: number;
  external_change_detected: number;
  managed_project_id: string | null;
  managed_project_name: string | null;
  workers_dev_url?: string | null;
  workers_dev_enabled?: number;
  proxy_status?: string;
  last_synced_at: string;
}

export interface WorkerProject {
  id: string;
  organization_id: string;
  name: string;
  slug: string;
  description: string;
  main_module: string;
  compatibility_date: string;
  compatibilityFlags: string[];
  observabilityEnabled: boolean;
  current_revision_id: string | null;
  file_count?: number;
  revision_count?: number;
  active_target_count?: number;
  created_at: string;
  updated_at: string;
}

export interface ProjectFile {
  id: string;
  file_path: string;
  content_type: string;
  size_bytes: number;
  checksum_sha256: string;
  content_text: string | null;
  r2_key: string | null;
  updated_at: string;
}

export interface ProjectBinding {
  id: string;
  environment_name: string;
  cloudflare_account_id: string | null;
  binding_type:
    | 'plain_text'
    | 'secret_text'
    | 'kv_namespace'
    | 'r2_bucket'
    | 'd1'
    | 'durable_object_namespace'
    | 'service'
    | 'queue';
  binding_name: string;
  plain_value: string | null;
  isSecretConfigured: boolean;
  resource_id: string | null;
  metadata: Record<string, unknown>;
  requires_remote_approval: number;
  approved_at: string | null;
  updated_at: string;
}

export interface DeploymentLogEntry {
  timestamp: string;
  level: 'info' | 'warn' | 'error';
  message: string;
}

export interface DeploymentJob {
  id: string;
  batch_id: string;
  project_id: string;
  project_name?: string;
  revision_id: string;
  revision_number?: number;
  cloudflare_account_id: string;
  account_name?: string;
  cf_account_id?: string;
  target_script_name: string;
  environment_name: string;
  mode: 'create-new' | 'update-existing';
  status: DeploymentStatus;
  attempt_count: number;
  max_attempts: number;
  cf_version_id: string | null;
  cf_deployment_id: string | null;
  error_code: string | null;
  error_message: string | null;
  duration_ms: number | null;
  logs: DeploymentLogEntry[];
  initiated_by_name?: string;
  initiated_by_email?: string;
  queued_at: string | null;
  started_at: string | null;
  completed_at: string | null;
  created_at: string;
}

export interface DeploymentBatch {
  id: string;
  project_id: string;
  project_name: string;
  revision_id: string;
  revision_number?: number;
  environment_name: string;
  mode: 'create-new' | 'update-existing';
  status: string;
  is_rollback: number;
  total_jobs: number;
  succeeded_jobs: number;
  failed_jobs: number;
  cancelled_jobs: number;
  initiated_by_name?: string;
  started_at: string | null;
  completed_at: string | null;
  created_at: string;
}

export interface ProjectRevision {
  id: string;
  project_id: string;
  revision_number: number;
  message: string;
  main_module: string;
  compatibility_date: string;
  manifest: Array<{ filePath: string; sizeBytes: number; checksumSha256: string }>;
  r2_snapshot_key: string;
  checksum_sha256: string;
  created_by_name?: string;
  created_at: string;
}

export interface DeploymentVersion {
  id: string;
  project_id: string;
  revision_id: string;
  revision_number: number;
  deployment_id: string;
  cloudflare_account_id: string;
  account_name: string;
  cf_account_id: string;
  script_name: string;
  cf_version_id: string | null;
  cf_deployment_id: string | null;
  r2_snapshot_key: string;
  configSnapshot: Record<string, unknown>;
  is_active: number;
  deployed_by_name?: string;
  created_at: string;
}

export interface OverviewMetrics {
  totalAccounts: number;
  connectedAccounts: number;
  disconnectedAccounts: number;
  syncErrorAccounts: number;
  totalWorkers: number;
  totalProjects: number;
  totalDeployments: number;
  successfulDeployments: number;
  failedDeployments: number;
  runningDeployments: number;
  avgDurationMs: number;
  retryAttempts: number;
  failedAttempts: number;
}

export interface TeamMember {
  id: string;
  user_id: string;
  role: Role;
  created_at: string;
  email: string;
  full_name: string;
  last_login_at: string | null;
  mfa_enabled: number;
}

export interface ProxyHeaderPolicy {
  forwardAuthorization: boolean;
  forwardCookies: boolean;
  addForwardedHost: boolean;
}

export interface ProxyZone {
  id: string;
  name: string;
  status: string;
}

export interface ProxyZoneRoute {
  id: string;
  pattern: string;
  script: string | null;
  dependentMappingsCount: number;
}

export interface ProxyMapping {
  id: string;
  organization_id: string;
  primary_cloudflare_account_id: string;
  primary_account_name: string;
  primary_cf_account_id: string;
  primary_zone_id: string;
  primary_zone_name: string;
  proxy_worker_script_name: string;
  public_hostname: string;
  route_pattern: string;
  route_id: string | null;
  route_status: 'active' | 'pending' | 'error' | 'removed';
  secondary_cloudflare_account_id: string;
  secondary_account_name: string;
  secondary_cf_account_id: string;
  worker_project_id: string | null;
  project_name: string | null;
  secondary_worker_script_name: string;
  upstream_worker_url: string;
  status: 'active' | 'disabled' | 'pending' | 'error';
  operation_status?: string;
  health_status: 'healthy' | 'unhealthy' | 'unknown';
  health_check_path: string;
  last_health_check_at: string | null;
  last_health_latency_ms: number | null;
  last_health_error: string | null;
  headerPolicy: ProxyHeaderPolicy;
  gatewayPolicy?: ProxyGatewayPolicyView;
  deployment_step_error: string | null;
  created_at: string;
  updated_at: string;
}

export interface ProxyGatewayPolicyView {
  rateLimitPerMinute: number | null;
  requireApiKey: boolean;
  apiKeyConfigured: boolean;
  apiKeyHint: string | null;
  requireJwt: boolean;
  jwtConfigured: boolean;
  corsEnabled: boolean;
  corsAllowOrigin: string;
  ipAllowlist: string[];
}

export interface GitTrigger {
  id: string;
  organizationId: string;
  projectId: string;
  projectName: string | null;
  projectSlug: string | null;
  provider: string;
  repoFullName: string;
  branchPattern: string;
  environmentName: string;
  deployMode: 'create-new' | 'update-existing';
  targetAccountIds: string[];
  scriptNameOverride: string | null;
  webhookToken: string;
  webhookPath: string;
  secretConfigured: boolean;
  enabled: boolean;
  lastTriggeredAt: string | null;
  lastCommitSha: string | null;
  lastBatchId: string | null;
  deliveryCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface GitWebhookDelivery {
  id: string;
  trigger_id: string;
  repo_full_name: string;
  project_name: string;
  delivery_id: string | null;
  event_type: string;
  branch: string | null;
  commit_sha: string | null;
  commit_message: string | null;
  pusher: string | null;
  status: 'triggered' | 'ignored' | 'rejected' | 'failed';
  batch_id: string | null;
  error_message: string | null;
  created_at: string;
}

export interface CanaryRollout {
  id: string;
  organization_id: string;
  project_id: string | null;
  project_name: string | null;
  cloudflare_account_id: string;
  account_name: string;
  cf_account_id: string;
  script_name: string;
  stable_version_id: string;
  canary_version_id: string;
  canary_percentage: number;
  status: 'active' | 'promoted' | 'rolled_back' | 'failed';
  auto_rollback_enabled: number;
  error_threshold_percent: number;
  linked_proxy_mapping_id: string | null;
  linked_proxy_hostname: string | null;
  cf_deployment_id: string | null;
  last_evaluated_at: string | null;
  rollback_reason: string | null;
  created_at: string;
  updated_at: string;
}

export interface AccountResourceSummary {
  account: { id: string; accountName: string; cfAccountId: string } | null;
  d1: Array<{ uuid: string; name: string; version?: string; created_at?: string; num_tables?: number; file_size?: number }>;
  r2: Array<{ name: string; creation_date?: string; location?: string }>;
  kv: Array<{ id: string; title: string; supports_url_encoding?: boolean }>;
  queues: Array<{ queue_id: string; queue_name: string; created_on?: string; producers_total_count?: number; consumers_total_count?: number }>;
  errors: Record<string, string>;
}

export interface WorkerAnalyticsResponse {
  account: { id: string; accountName: string; cfAccountId: string } | null;
  scriptName: string | null;
  hours: number;
  sinceIso: string;
  untilIso: string;
  summary: {
    requests: number;
    errors: number;
    errorRatePercent: number;
    subrequests: number;
    cpuTimeP99Us: number;
    durationP99Us: number;
  };
  proxyTelemetry: {
    totalRequests: number;
    okRequests: number;
    errorRequests: number;
    avgLatencyMs: number;
  };
  buckets: Array<{
    datetimeHour: string;
    scriptName: string;
    status: string;
    requests: number;
    errors: number;
    subrequests: number;
    cpuTimeP50Us: number;
    cpuTimeP99Us: number;
    durationP50Us: number;
    durationP99Us: number;
  }>;
  graphqlError: string | null;
}

export interface WorkerTailSession {
  id: string;
  cloudflare_account_id: string;
  account_name: string;
  script_name: string;
  cf_tail_id: string;
  tail_url: string;
  expires_at: string;
  status: 'active' | 'closed' | 'expired';
  created_at: string;
}

export interface AlertWebhook {
  id: string;
  name: string;
  provider: 'slack' | 'discord' | 'webhook';
  target_url: string;
  signingSecretConfigured: boolean;
  events: string[];
  enabled: boolean;
  last_triggered_at: string | null;
  last_status_code: number | null;
  last_error: string | null;
  created_at: string;
}

export interface AlertDelivery {
  id: string;
  webhook_id: string;
  webhook_name: string;
  provider: 'slack' | 'discord' | 'webhook';
  event_type: string;
  title: string;
  status: 'sent' | 'failed';
  http_status: number | null;
  error_message: string | null;
  created_at: string;
}

export interface ProxyOverviewStats {
  totalMappings: number;
  activeMappings: number;
  disabledMappings: number;
  errorMappings: number;
  healthyMappings: number;
  unhealthyMappings: number;
  primaryAccountsCount: number;
  secondaryAccountsCount: number;
  activeWildcardRoutes: number;
  totalRequests?: number;
  successfulRequests?: number;
  failedRequests?: number;
  avgLatencyMs?: number;
  upstreamErrorRate?: number;
}

export interface ProxyOperationStepRecord {
  step: string;
  status: 'completed' | 'failed' | 'skipped' | 'running';
  message: string;
  timestamp: string;
}

export interface ProxyOperationRecord {
  id: string;
  mapping_id?: string;
  public_hostname?: string;
  secondary_worker_script_name?: string;
  action: string;
  operation_status: string;
  steps: ProxyOperationStepRecord[];
  createdResources?: Record<string, unknown>;
  error_message: string | null;
  started_at: string;
  completed_at: string | null;
  created_at?: string;
}

export interface ProxyHealthCheckRecord {
  id: string;
  health_status: 'healthy' | 'unhealthy' | 'unknown' | 'disabled';
  http_status: number | null;
  latency_ms: number;
  error_message: string | null;
  checked_at: string;
}

export interface ProxyRouteRecord {
  id: string;
  primary_cloudflare_account_id: string;
  primary_account_name: string;
  zone_id: string;
  zone_name: string;
  cf_route_id: string;
  pattern: string;
  script_name: string;
  status: string;
  dependent_mappings_count: number;
  created_at: string;
}

export interface ProxyHostnameMetric {
  public_hostname: string;
  totalRequests: number;
  successfulRequests: number;
  failedRequests: number;
  avgLatencyMs: number | null;
}

export interface ProxyUpstreamMetric {
  upstream_hostname: string;
  totalRequests: number;
  successfulRequests: number;
  failedRequests: number;
  avgLatencyMs: number | null;
}

export interface DnsCheckResult {
  inspected: boolean;
  permissionGranted: boolean;
  hostname: string;
  zoneName: string;
  hasProxiedRecord: boolean;
  records: Array<{ id: string; type: string; name: string; content: string; proxied: boolean }>;
  guidance: string;
}

export interface ProxyLogEntry {
  id: string;
  mapping_id: string | null;
  correlation_id: string;
  public_hostname: string;
  http_method: string;
  request_path: string;
  upstream_hostname: string | null;
  response_status: number;
  latency_ms: number;
  error_category: string | null;
  error_message: string | null;
  created_at: string;
}


