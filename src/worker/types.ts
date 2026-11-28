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

export type BatchStatus =
  | 'Draft'
  | 'Queued'
  | 'Validating'
  | 'Running'
  | 'Success'
  | 'Partial'
  | 'Failed'
  | 'Cancelled';

export type AuthType = 'api_token' | 'oauth';
export type AccountStatus = 'connected' | 'disconnected' | 'error' | 'expired' | 'pending';

export type BindingType =
  | 'plain_text'
  | 'secret_text'
  | 'kv_namespace'
  | 'r2_bucket'
  | 'd1'
  | 'durable_object_namespace'
  | 'service'
  | 'queue';

export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[]; success: boolean; meta?: Record<string, unknown> }>;
  run(): Promise<{ success: boolean; meta?: { changes?: number; last_row_id?: number } }>;
}

export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
  batch<T = unknown>(statements: D1PreparedStatementLike[]): Promise<T[]>;
  exec(query: string): Promise<unknown>;
}

export interface R2ObjectBodyLike {
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface R2BucketLike {
  put(key: string, value: string | ArrayBuffer | Uint8Array, options?: { httpMetadata?: { contentType?: string } }): Promise<unknown>;
  get(key: string): Promise<R2ObjectBodyLike | null>;
  delete(key: string): Promise<void>;
  list(options?: { prefix?: string }): Promise<{ objects: Array<{ key: string; size: number; uploaded?: string }> }>;
}

export interface KVNamespaceLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface DeployQueueMessage {
  type: 'deploy_worker';
  deploymentId: string;
  organizationId: string;
  attempt: number;
}

export interface QueueLike<T = DeployQueueMessage> {
  send(message: T, options?: { delaySeconds?: number }): Promise<void>;
  sendBatch?(messages: Array<{ body: T; delaySeconds?: number }>): Promise<void>;
}

export interface WorkerEnv {
  DB: D1DatabaseLike;
  SOURCE_BUCKET: R2BucketLike;
  APP_KV: KVNamespaceLike;
  DEPLOY_QUEUE?: QueueLike<DeployQueueMessage>;
  waitUntil?: (promise: Promise<unknown>) => void;
  APP_URL?: string;
  SESSION_SECRET?: string;
  ENCRYPTION_KEY?: string;
  ENCRYPTION_KEY_VERSION?: string;
  CLOUDFLARE_OAUTH_CLIENT_ID?: string;
  CLOUDFLARE_OAUTH_CLIENT_SECRET?: string;
  CLOUDFLARE_OAUTH_SCOPES?: string;
  DEPLOY_MAX_CONCURRENCY?: string;
  DEPLOY_MAX_RETRIES?: string;
  fetchImpl?: typeof fetch;
}

export interface AuthContext {
  userId: string;
  email: string;
  fullName: string;
  organizationId: string;
  organizationName: string;
  organizationSlug: string;
  role: Role;
  sessionId: string;
  csrfToken: string;
}

export interface AppVariables {
  auth: AuthContext;
  requestId: string;
}

export const ROLE_HIERARCHY: Record<Role, number> = {
  viewer: 1,
  developer: 2,
  org_admin: 3,
  super_admin: 4,
};

export function hasMinRole(userRole: Role, requiredRole: Role): boolean {
  return ROLE_HIERARCHY[userRole] >= ROLE_HIERARCHY[requiredRole];
}
