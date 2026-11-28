import { generateUuid, redactSecrets } from '../worker/crypto';
import type { D1DatabaseLike } from '../worker/types';

export interface ProxyLogRecord {
  organizationId: string;
  mappingId?: string | null;
  correlationId: string;
  publicHostname: string;
  httpMethod: string;
  requestPath: string;
  upstreamHostname?: string | null;
  responseStatus: number;
  latencyMs: number;
  errorCategory?: string | null;
  errorMessage?: string | null;
}

const MAX_LOGS_PER_ORG = 5000;

/**
 * Persists metadata-only proxy logs to D1.
 * Never logs Authorization, Cookie, API tokens, request bodies, or response bodies.
 */
export async function recordProxyLog(
  db: D1DatabaseLike | undefined,
  entry: ProxyLogRecord
): Promise<void> {
  if (!db) return;
  if (!entry.organizationId || entry.organizationId === 'unknown' || entry.organizationId === 'standalone') {
    return;
  }

  const safePath = entry.requestPath.slice(0, 500);
  const safeErrorMsg = entry.errorMessage
    ? redactSecrets(entry.errorMessage).slice(0, 300)
    : null;

  try {
    await db
      .prepare(
        `INSERT INTO worker_proxy_logs (
          id, organization_id, mapping_id, correlation_id,
          public_hostname, http_method, request_path, upstream_hostname,
          response_status, latency_ms, error_category, error_message, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        generateUuid(),
        entry.organizationId,
        entry.mappingId ?? null,
        entry.correlationId,
        entry.publicHostname.slice(0, 253),
        entry.httpMethod.toUpperCase().slice(0, 12),
        safePath,
        entry.upstreamHostname ? entry.upstreamHostname.slice(0, 253) : null,
        entry.responseStatus,
        Math.max(0, Math.round(entry.latencyMs)),
        entry.errorCategory ?? null,
        safeErrorMsg,
        new Date().toISOString()
      )
      .run();

    // Enforce bounded log retention per organization
    await db
      .prepare(
        `DELETE FROM worker_proxy_logs
         WHERE organization_id = ?
           AND id NOT IN (
             SELECT id FROM worker_proxy_logs
             WHERE organization_id = ?
             ORDER BY created_at DESC
             LIMIT ?
           )`
      )
      .bind(entry.organizationId, entry.organizationId, MAX_LOGS_PER_ORG)
      .run()
      .catch(() => {});
  } catch {
    // Logging errors must never break live proxy responses
  }
}
