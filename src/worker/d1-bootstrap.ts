import type { D1DatabaseLike } from './types';

const REQUIRED_MIGRATIONS = [
  '0001_initial.sql',
  '0002_worker_proxy.sql',
  '0003_proxy_operations_and_metrics.sql',
  '0004_platform_extensions.sql',
] as const;

const bootstrapPromises = new WeakMap<object, Promise<void>>();

async function ensureColumnExists(
  db: D1DatabaseLike,
  tableName: string,
  columnName: string,
  columnDefinitionSql: string
): Promise<void> {
  const info = await db.prepare(`PRAGMA table_info(${tableName})`).all<{ name: string }>();
  const exists = info.results.some((col) => col.name === columnName);
  if (!exists) {
    await db.prepare(`ALTER TABLE ${tableName} ADD COLUMN ${columnDefinitionSql}`).run();
  }
}

async function runStatements(db: D1DatabaseLike, statements: string[]): Promise<void> {
  for (const sql of statements) {
    const trimmed = sql.trim();
    if (!trimmed) continue;
    await db.prepare(trimmed).run();
  }
}

const MIGRATION_0001_STATEMENTS: string[] = [
  `CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    full_name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    mfa_enabled INTEGER NOT NULL DEFAULT 0,
    mfa_secret_encrypted TEXT,
    mfa_secret_iv TEXT,
    email_verified INTEGER NOT NULL DEFAULT 0,
    last_login_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_users_email ON users(email)`,
  `CREATE TABLE IF NOT EXISTS organizations (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    slug TEXT NOT NULL UNIQUE,
    owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    sync_interval_minutes INTEGER NOT NULL DEFAULT 15,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_organizations_slug ON organizations(slug)`,
  `CREATE TABLE IF NOT EXISTS organization_members (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('super_admin', 'org_admin', 'developer', 'viewer')),
    invited_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(organization_id, user_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_org_members_org ON organization_members(organization_id)`,
  `CREATE INDEX IF NOT EXISTS idx_org_members_user ON organization_members(user_id)`,
  `CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    csrf_token TEXT NOT NULL,
    ip_address TEXT,
    user_agent TEXT,
    expires_at TEXT NOT NULL,
    revoked_at TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_token_hash ON sessions(token_hash)`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id)`,
  `CREATE TABLE IF NOT EXISTS password_resets (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    expires_at TEXT NOT NULL,
    used_at TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_password_resets_hash ON password_resets(token_hash)`,
  `CREATE TABLE IF NOT EXISTS cloudflare_accounts (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    account_name TEXT NOT NULL,
    cf_account_id TEXT NOT NULL,
    cf_account_type TEXT,
    auth_type TEXT NOT NULL CHECK (auth_type IN ('api_token', 'oauth')),
    status TEXT NOT NULL CHECK (status IN ('connected', 'disconnected', 'error', 'expired', 'pending')) DEFAULT 'pending',
    status_message TEXT,
    encrypted_api_token TEXT,
    api_token_iv TEXT,
    encrypted_access_token TEXT,
    access_token_iv TEXT,
    encrypted_refresh_token TEXT,
    refresh_token_iv TEXT,
    key_version TEXT NOT NULL DEFAULT 'v1',
    token_expires_at TEXT,
    oauth_scopes TEXT,
    oauth_subject_email TEXT,
    permissions_json TEXT,
    last_verified_at TEXT,
    last_synced_at TEXT,
    sync_status TEXT DEFAULT 'idle',
    sync_error TEXT,
    worker_count INTEGER NOT NULL DEFAULT 0,
    created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(organization_id, cf_account_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_cf_accounts_org ON cloudflare_accounts(organization_id)`,
  `CREATE INDEX IF NOT EXISTS idx_cf_accounts_status ON cloudflare_accounts(organization_id, status)`,
  `CREATE TABLE IF NOT EXISTS oauth_states (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    state_hash TEXT NOT NULL UNIQUE,
    code_verifier_encrypted TEXT NOT NULL,
    code_verifier_iv TEXT NOT NULL,
    redirect_uri TEXT NOT NULL,
    scopes TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    consumed_at TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_oauth_states_hash ON oauth_states(state_hash)`,
  `CREATE TABLE IF NOT EXISTS worker_projects (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    slug TEXT NOT NULL,
    description TEXT DEFAULT '',
    main_module TEXT NOT NULL DEFAULT 'src/index.ts',
    compatibility_date TEXT NOT NULL DEFAULT '2026-01-01',
    compatibility_flags_json TEXT NOT NULL DEFAULT '[]',
    observability_enabled INTEGER NOT NULL DEFAULT 1,
    current_revision_id TEXT,
    created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(organization_id, slug)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_worker_projects_org ON worker_projects(organization_id)`,
  `CREATE TABLE IF NOT EXISTS project_files (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    project_id TEXT NOT NULL REFERENCES worker_projects(id) ON DELETE CASCADE,
    file_path TEXT NOT NULL,
    content_type TEXT NOT NULL DEFAULT 'application/javascript+module',
    size_bytes INTEGER NOT NULL DEFAULT 0,
    checksum_sha256 TEXT NOT NULL,
    content_text TEXT,
    r2_key TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(project_id, file_path)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_project_files_project ON project_files(project_id)`,
  `CREATE TABLE IF NOT EXISTS project_revisions (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    project_id TEXT NOT NULL REFERENCES worker_projects(id) ON DELETE CASCADE,
    revision_number INTEGER NOT NULL,
    message TEXT DEFAULT '',
    main_module TEXT NOT NULL,
    compatibility_date TEXT NOT NULL,
    compatibility_flags_json TEXT NOT NULL DEFAULT '[]',
    manifest_json TEXT NOT NULL,
    r2_snapshot_key TEXT NOT NULL,
    checksum_sha256 TEXT NOT NULL,
    created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    UNIQUE(project_id, revision_number)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_project_revisions_project ON project_revisions(project_id)`,
  `CREATE TABLE IF NOT EXISTS worker_configurations (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    project_id TEXT NOT NULL REFERENCES worker_projects(id) ON DELETE CASCADE,
    environment_name TEXT NOT NULL DEFAULT 'production',
    cloudflare_account_id TEXT REFERENCES cloudflare_accounts(id) ON DELETE CASCADE,
    compatibility_date TEXT,
    compatibility_flags_json TEXT,
    observability_enabled INTEGER,
    routes_json TEXT NOT NULL DEFAULT '[]',
    custom_domains_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_worker_configs_project ON worker_configurations(project_id)`,
  `CREATE TABLE IF NOT EXISTS worker_bindings (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    project_id TEXT NOT NULL REFERENCES worker_projects(id) ON DELETE CASCADE,
    environment_name TEXT NOT NULL DEFAULT 'production',
    cloudflare_account_id TEXT REFERENCES cloudflare_accounts(id) ON DELETE CASCADE,
    binding_type TEXT NOT NULL CHECK (binding_type IN ('plain_text', 'secret_text', 'kv_namespace', 'r2_bucket', 'd1', 'durable_object_namespace', 'service', 'queue')),
    binding_name TEXT NOT NULL,
    plain_value TEXT,
    encrypted_value TEXT,
    value_iv TEXT,
    key_version TEXT DEFAULT 'v1',
    resource_id TEXT,
    metadata_json TEXT NOT NULL DEFAULT '{}',
    requires_remote_approval INTEGER NOT NULL DEFAULT 0,
    approved_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_worker_bindings_project ON worker_bindings(project_id)`,
  `CREATE TABLE IF NOT EXISTS account_worker_inventory (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    cloudflare_account_id TEXT NOT NULL REFERENCES cloudflare_accounts(id) ON DELETE CASCADE,
    script_name TEXT NOT NULL,
    etag TEXT,
    compatibility_date TEXT,
    compatibility_flags_json TEXT NOT NULL DEFAULT '[]',
    usage_model TEXT,
    latest_version_id TEXT,
    latest_deployment_id TEXT,
    bindings_summary_json TEXT NOT NULL DEFAULT '[]',
    handlers_json TEXT NOT NULL DEFAULT '[]',
    modified_on_cf TEXT,
    is_deleted_remote INTEGER NOT NULL DEFAULT 0,
    external_change_detected INTEGER NOT NULL DEFAULT 0,
    managed_project_id TEXT REFERENCES worker_projects(id) ON DELETE SET NULL,
    last_synced_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(cloudflare_account_id, script_name)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_inventory_org ON account_worker_inventory(organization_id)`,
  `CREATE INDEX IF NOT EXISTS idx_inventory_account ON account_worker_inventory(cloudflare_account_id)`,
  `CREATE TABLE IF NOT EXISTS deployment_batches (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    project_id TEXT NOT NULL REFERENCES worker_projects(id) ON DELETE CASCADE,
    revision_id TEXT NOT NULL REFERENCES project_revisions(id) ON DELETE RESTRICT,
    environment_name TEXT NOT NULL DEFAULT 'production',
    mode TEXT NOT NULL CHECK (mode IN ('create-new', 'update-existing')),
    status TEXT NOT NULL CHECK (status IN ('Draft', 'Queued', 'Validating', 'Running', 'Success', 'Partial', 'Failed', 'Cancelled')),
    is_rollback INTEGER NOT NULL DEFAULT 0,
    rollback_from_batch_id TEXT,
    total_jobs INTEGER NOT NULL DEFAULT 0,
    succeeded_jobs INTEGER NOT NULL DEFAULT 0,
    failed_jobs INTEGER NOT NULL DEFAULT 0,
    cancelled_jobs INTEGER NOT NULL DEFAULT 0,
    initiated_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    started_at TEXT,
    completed_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_deploy_batches_org ON deployment_batches(organization_id)`,
  `CREATE INDEX IF NOT EXISTS idx_deploy_batches_project ON deployment_batches(project_id)`,
  `CREATE TABLE IF NOT EXISTS deployments (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    batch_id TEXT NOT NULL REFERENCES deployment_batches(id) ON DELETE CASCADE,
    project_id TEXT NOT NULL REFERENCES worker_projects(id) ON DELETE CASCADE,
    revision_id TEXT NOT NULL REFERENCES project_revisions(id) ON DELETE RESTRICT,
    cloudflare_account_id TEXT NOT NULL REFERENCES cloudflare_accounts(id) ON DELETE CASCADE,
    target_script_name TEXT NOT NULL,
    environment_name TEXT NOT NULL DEFAULT 'production',
    mode TEXT NOT NULL CHECK (mode IN ('create-new', 'update-existing')),
    status TEXT NOT NULL CHECK (status IN ('Draft', 'Queued', 'Validating', 'Running', 'Success', 'Failed', 'Cancelled', 'Retrying')),
    idempotency_key TEXT NOT NULL UNIQUE,
    attempt_count INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL DEFAULT 3,
    cf_version_id TEXT,
    cf_deployment_id TEXT,
    error_code TEXT,
    error_message TEXT,
    duration_ms INTEGER,
    logs_json TEXT NOT NULL DEFAULT '[]',
    initiated_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    queued_at TEXT,
    started_at TEXT,
    completed_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_deployments_org ON deployments(organization_id)`,
  `CREATE INDEX IF NOT EXISTS idx_deployments_batch ON deployments(batch_id)`,
  `CREATE INDEX IF NOT EXISTS idx_deployments_account ON deployments(cloudflare_account_id)`,
  `CREATE INDEX IF NOT EXISTS idx_deployments_status ON deployments(organization_id, status)`,
  `CREATE TABLE IF NOT EXISTS deployment_attempts (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    deployment_id TEXT NOT NULL REFERENCES deployments(id) ON DELETE CASCADE,
    attempt_number INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('Running', 'Success', 'Failed', 'Retrying')),
    http_status INTEGER,
    cf_ray_id TEXT,
    error_message TEXT,
    duration_ms INTEGER,
    started_at TEXT NOT NULL,
    completed_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_deploy_attempts_deployment ON deployment_attempts(deployment_id)`,
  `CREATE TABLE IF NOT EXISTS deployment_versions (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    project_id TEXT NOT NULL REFERENCES worker_projects(id) ON DELETE CASCADE,
    revision_id TEXT NOT NULL REFERENCES project_revisions(id) ON DELETE RESTRICT,
    deployment_id TEXT NOT NULL REFERENCES deployments(id) ON DELETE CASCADE,
    cloudflare_account_id TEXT NOT NULL REFERENCES cloudflare_accounts(id) ON DELETE CASCADE,
    script_name TEXT NOT NULL,
    cf_version_id TEXT,
    cf_deployment_id TEXT,
    r2_snapshot_key TEXT NOT NULL,
    config_snapshot_json TEXT NOT NULL,
    is_active INTEGER NOT NULL DEFAULT 1,
    created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_deploy_versions_project ON deployment_versions(project_id)`,
  `CREATE INDEX IF NOT EXISTS idx_deploy_versions_account ON deployment_versions(cloudflare_account_id)`,
  `CREATE TABLE IF NOT EXISTS audit_logs (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    actor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    action TEXT NOT NULL,
    resource_type TEXT NOT NULL,
    resource_id TEXT,
    status TEXT NOT NULL CHECK (status IN ('success', 'failure', 'denied')),
    ip_address TEXT,
    details_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_audit_logs_org ON audit_logs(organization_id, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS notifications (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
    level TEXT NOT NULL CHECK (level IN ('info', 'warning', 'error', 'success')),
    title TEXT NOT NULL,
    message TEXT NOT NULL,
    read_at TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_notifications_org ON notifications(organization_id, created_at DESC)`,
];

const MIGRATION_0002_TABLES: string[] = [
  `CREATE TABLE IF NOT EXISTS worker_proxy_routes (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    primary_cloudflare_account_id TEXT NOT NULL REFERENCES cloudflare_accounts(id) ON DELETE CASCADE,
    zone_id TEXT NOT NULL,
    zone_name TEXT NOT NULL,
    cf_route_id TEXT NOT NULL,
    pattern TEXT NOT NULL,
    script_name TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('active', 'error', 'removed')) DEFAULT 'active',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(organization_id, zone_id, pattern)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_proxy_routes_org ON worker_proxy_routes(organization_id)`,
  `CREATE INDEX IF NOT EXISTS idx_proxy_routes_zone ON worker_proxy_routes(zone_id)`,
  `CREATE TABLE IF NOT EXISTS worker_proxy_mappings (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    primary_cloudflare_account_id TEXT NOT NULL REFERENCES cloudflare_accounts(id) ON DELETE CASCADE,
    primary_zone_id TEXT NOT NULL,
    primary_zone_name TEXT NOT NULL,
    proxy_worker_script_name TEXT NOT NULL,
    public_hostname TEXT NOT NULL,
    route_pattern TEXT NOT NULL,
    route_id TEXT,
    route_status TEXT NOT NULL CHECK (route_status IN ('active', 'pending', 'error', 'removed')) DEFAULT 'pending',
    secondary_cloudflare_account_id TEXT NOT NULL REFERENCES cloudflare_accounts(id) ON DELETE CASCADE,
    worker_project_id TEXT REFERENCES worker_projects(id) ON DELETE SET NULL,
    secondary_worker_script_name TEXT NOT NULL,
    upstream_worker_url TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('active', 'disabled', 'pending', 'error')) DEFAULT 'pending',
    health_status TEXT NOT NULL CHECK (health_status IN ('healthy', 'unhealthy', 'unknown')) DEFAULT 'unknown',
    health_check_path TEXT NOT NULL DEFAULT '/',
    last_health_check_at TEXT,
    last_health_latency_ms INTEGER,
    last_health_error TEXT,
    header_policy_json TEXT NOT NULL DEFAULT '{"forwardAuthorization":false,"forwardCookies":false,"addForwardedHost":true}',
    deployment_step_error TEXT,
    created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(organization_id, public_hostname)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_proxy_mappings_org ON worker_proxy_mappings(organization_id)`,
  `CREATE INDEX IF NOT EXISTS idx_proxy_mappings_status ON worker_proxy_mappings(organization_id, status)`,
  `CREATE INDEX IF NOT EXISTS idx_proxy_mappings_hostname ON worker_proxy_mappings(public_hostname)`,
  `CREATE INDEX IF NOT EXISTS idx_proxy_mappings_secondary ON worker_proxy_mappings(secondary_cloudflare_account_id)`,
  `CREATE TABLE IF NOT EXISTS worker_proxy_logs (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    mapping_id TEXT REFERENCES worker_proxy_mappings(id) ON DELETE SET NULL,
    correlation_id TEXT NOT NULL,
    public_hostname TEXT NOT NULL,
    http_method TEXT NOT NULL,
    request_path TEXT NOT NULL,
    upstream_hostname TEXT,
    response_status INTEGER NOT NULL,
    latency_ms INTEGER NOT NULL,
    error_category TEXT,
    error_message TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_proxy_logs_org_time ON worker_proxy_logs(organization_id, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_proxy_logs_hostname ON worker_proxy_logs(public_hostname, created_at DESC)`,
];

const MIGRATION_0003_TABLES: string[] = [
  `CREATE TABLE IF NOT EXISTS worker_proxy_operations (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    mapping_id TEXT NOT NULL REFERENCES worker_proxy_mappings(id) ON DELETE CASCADE,
    action TEXT NOT NULL CHECK (action IN ('create', 'update', 'retry', 'enable', 'disable', 'cleanup')),
    operation_status TEXT NOT NULL,
    steps_json TEXT NOT NULL DEFAULT '[]',
    created_resources_json TEXT NOT NULL DEFAULT '{}',
    error_message TEXT,
    initiated_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    started_at TEXT NOT NULL,
    completed_at TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_proxy_ops_mapping ON worker_proxy_operations(mapping_id, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_proxy_ops_org ON worker_proxy_operations(organization_id, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS worker_proxy_health_checks (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    mapping_id TEXT NOT NULL REFERENCES worker_proxy_mappings(id) ON DELETE CASCADE,
    health_status TEXT NOT NULL CHECK (health_status IN ('healthy', 'unhealthy', 'unknown', 'disabled')),
    http_status INTEGER,
    latency_ms INTEGER NOT NULL DEFAULT 0,
    error_message TEXT,
    checked_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_proxy_health_mapping ON worker_proxy_health_checks(mapping_id, checked_at DESC)`,
];

const MIGRATION_0004_TABLES: string[] = [
  `CREATE TABLE IF NOT EXISTS project_git_triggers (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    project_id TEXT NOT NULL REFERENCES worker_projects(id) ON DELETE CASCADE,
    provider TEXT NOT NULL DEFAULT 'github',
    repo_full_name TEXT NOT NULL,
    branch_pattern TEXT NOT NULL DEFAULT 'main',
    environment_name TEXT NOT NULL DEFAULT 'production',
    deploy_mode TEXT NOT NULL CHECK (deploy_mode IN ('create-new', 'update-existing')) DEFAULT 'update-existing',
    target_account_ids_json TEXT NOT NULL DEFAULT '[]',
    script_name_override TEXT,
    webhook_token TEXT NOT NULL UNIQUE,
    encrypted_webhook_secret TEXT NOT NULL,
    webhook_secret_iv TEXT NOT NULL,
    key_version TEXT NOT NULL DEFAULT 'v1',
    enabled INTEGER NOT NULL DEFAULT 1,
    last_triggered_at TEXT,
    last_commit_sha TEXT,
    last_batch_id TEXT,
    created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_git_triggers_org ON project_git_triggers(organization_id)`,
  `CREATE INDEX IF NOT EXISTS idx_git_triggers_project ON project_git_triggers(project_id)`,
  `CREATE INDEX IF NOT EXISTS idx_git_triggers_token ON project_git_triggers(webhook_token)`,
  `CREATE TABLE IF NOT EXISTS git_webhook_deliveries (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    trigger_id TEXT NOT NULL REFERENCES project_git_triggers(id) ON DELETE CASCADE,
    delivery_id TEXT,
    event_type TEXT NOT NULL,
    branch TEXT,
    commit_sha TEXT,
    commit_message TEXT,
    pusher TEXT,
    status TEXT NOT NULL CHECK (status IN ('triggered', 'ignored', 'rejected', 'failed')),
    batch_id TEXT,
    error_message TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_git_deliveries_trigger ON git_webhook_deliveries(trigger_id, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_git_deliveries_org ON git_webhook_deliveries(organization_id, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS worker_canary_rollouts (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    project_id TEXT REFERENCES worker_projects(id) ON DELETE SET NULL,
    cloudflare_account_id TEXT NOT NULL REFERENCES cloudflare_accounts(id) ON DELETE CASCADE,
    script_name TEXT NOT NULL,
    stable_version_id TEXT NOT NULL,
    canary_version_id TEXT NOT NULL,
    canary_percentage INTEGER NOT NULL DEFAULT 10,
    status TEXT NOT NULL CHECK (status IN ('active', 'promoted', 'rolled_back', 'failed')) DEFAULT 'active',
    auto_rollback_enabled INTEGER NOT NULL DEFAULT 1,
    error_threshold_percent REAL NOT NULL DEFAULT 5.0,
    linked_proxy_mapping_id TEXT REFERENCES worker_proxy_mappings(id) ON DELETE SET NULL,
    cf_deployment_id TEXT,
    last_evaluated_at TEXT,
    rollback_reason TEXT,
    created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_canary_org ON worker_canary_rollouts(organization_id, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_canary_account ON worker_canary_rollouts(cloudflare_account_id, script_name)`,
  `CREATE TABLE IF NOT EXISTS alert_webhooks (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    provider TEXT NOT NULL CHECK (provider IN ('slack', 'discord', 'webhook')),
    target_url TEXT NOT NULL,
    encrypted_signing_secret TEXT,
    signing_secret_iv TEXT,
    key_version TEXT NOT NULL DEFAULT 'v1',
    events_json TEXT NOT NULL DEFAULT '[]',
    enabled INTEGER NOT NULL DEFAULT 1,
    last_triggered_at TEXT,
    last_status_code INTEGER,
    last_error TEXT,
    created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_alert_webhooks_org ON alert_webhooks(organization_id)`,
  `CREATE TABLE IF NOT EXISTS alert_deliveries (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    webhook_id TEXT NOT NULL REFERENCES alert_webhooks(id) ON DELETE CASCADE,
    event_type TEXT NOT NULL,
    title TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('sent', 'failed')),
    http_status INTEGER,
    error_message TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_alert_deliveries_org ON alert_deliveries(organization_id, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS worker_tail_sessions (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    cloudflare_account_id TEXT NOT NULL REFERENCES cloudflare_accounts(id) ON DELETE CASCADE,
    script_name TEXT NOT NULL,
    cf_tail_id TEXT NOT NULL,
    tail_url TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('active', 'closed', 'expired')) DEFAULT 'active',
    created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_tail_sessions_org ON worker_tail_sessions(organization_id, created_at DESC)`,
];

async function performBootstrap(db: D1DatabaseLike): Promise<void> {
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS _wm_migrations (
        name TEXT PRIMARY KEY,
        applied_at TEXT NOT NULL
      )`
    )
    .run();

  const existing = await db.prepare(`SELECT name FROM _wm_migrations`).all<{ name: string }>();
  const applied = new Set(existing.results.map((r) => r.name));

  if (REQUIRED_MIGRATIONS.every((m) => applied.has(m))) {
    return;
  }

  const now = new Date().toISOString();

  if (!applied.has('0001_initial.sql')) {
    await runStatements(db, MIGRATION_0001_STATEMENTS);
    await db
      .prepare(`INSERT OR IGNORE INTO _wm_migrations (name, applied_at) VALUES (?, ?)`)
      .bind('0001_initial.sql', now)
      .run();
  }

  if (!applied.has('0002_worker_proxy.sql')) {
    await ensureColumnExists(db, 'cloudflare_accounts', 'workers_dev_subdomain', 'workers_dev_subdomain TEXT');
    await ensureColumnExists(db, 'account_worker_inventory', 'workers_dev_url', 'workers_dev_url TEXT');
    await ensureColumnExists(
      db,
      'account_worker_inventory',
      'workers_dev_enabled',
      'workers_dev_enabled INTEGER NOT NULL DEFAULT 0'
    );
    await ensureColumnExists(
      db,
      'account_worker_inventory',
      'proxy_status',
      "proxy_status TEXT NOT NULL DEFAULT 'unconfigured'"
    );
    await ensureColumnExists(db, 'deployments', 'workers_dev_url', 'workers_dev_url TEXT');
    await runStatements(db, MIGRATION_0002_TABLES);
    await db
      .prepare(`INSERT OR IGNORE INTO _wm_migrations (name, applied_at) VALUES (?, ?)`)
      .bind('0002_worker_proxy.sql', now)
      .run();
  }

  if (!applied.has('0003_proxy_operations_and_metrics.sql')) {
    await ensureColumnExists(
      db,
      'worker_proxy_mappings',
      'operation_status',
      "operation_status TEXT NOT NULL DEFAULT 'Active'"
    );
    await runStatements(db, MIGRATION_0003_TABLES);
    await db
      .prepare(`INSERT OR IGNORE INTO _wm_migrations (name, applied_at) VALUES (?, ?)`)
      .bind('0003_proxy_operations_and_metrics.sql', now)
      .run();
  }

  if (!applied.has('0004_platform_extensions.sql')) {
    await ensureColumnExists(
      db,
      'worker_proxy_mappings',
      'gateway_policy_json',
      "gateway_policy_json TEXT NOT NULL DEFAULT '{}'"
    );
    await ensureColumnExists(db, 'worker_proxy_mappings', 'jwt_secret_encrypted', 'jwt_secret_encrypted TEXT');
    await ensureColumnExists(db, 'worker_proxy_mappings', 'jwt_secret_iv', 'jwt_secret_iv TEXT');
    await runStatements(db, MIGRATION_0004_TABLES);
    await db
      .prepare(`INSERT OR IGNORE INTO _wm_migrations (name, applied_at) VALUES (?, ?)`)
      .bind('0004_platform_extensions.sql', now)
      .run();
  }
}

/**
 * Ensures an auto-provisioned Cloudflare D1 database has all FlareOS tables and
 * migrations applied on first isolate boot, even when deployed via one-click deploy.
 */
export async function ensureD1SchemaBootstrapped(db: D1DatabaseLike): Promise<void> {
  const cached = bootstrapPromises.get(db as object);
  if (cached) {
    return cached;
  }
  const promise = performBootstrap(db).catch((err) => {
    bootstrapPromises.delete(db as object);
    throw err;
  });
  bootstrapPromises.set(db as object, promise);
  return promise;
}
