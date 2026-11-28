import {
  ALLOWED_HTTP_METHODS,
  DEFAULT_PROXY_TIMEOUT_MS,
  MAX_PROXY_BODY_BYTES,
} from './proxy-config';
import { ProxyError } from './proxy-errors';
import { buildClientResponseHeaders, buildUpstreamHeaders } from './proxy-headers';
import type { ProxyRouteTarget } from './hostname-resolver';

export interface UpstreamFetchResult {
  response: Response;
  upstreamUrl: string;
  status: number;
  latencyMs: number;
}

/**
 * Forwards an incoming HTTP request cleanly to the resolved secondary Worker URL.
 * Preserves HTTP method, path, query parameters, body, response status, and safe headers.
 * Uses target URL for Host header derivation and sets redirect: 'manual'.
 */
export async function forwardToUpstream(
  request: Request,
  target: ProxyRouteTarget,
  incomingUrl: URL,
  correlationId: string,
  options?: {
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
  }
): Promise<UpstreamFetchResult> {
  const method = request.method.toUpperCase();
  if (!ALLOWED_HTTP_METHODS.has(method)) {
    throw new ProxyError('METHOD_NOT_ALLOWED', `HTTP method "${method}" is not permitted by Worker Proxy.`, 405);
  }

  const contentLengthHeader = request.headers.get('content-length');
  if (contentLengthHeader && Number(contentLengthHeader) > MAX_PROXY_BODY_BYTES) {
    throw new ProxyError('PAYLOAD_TOO_LARGE', 'Request payload exceeds the 10 MB proxy limit.', 413);
  }

  let bodyBuffer: ArrayBuffer | undefined;
  if (method !== 'GET' && method !== 'HEAD') {
    bodyBuffer = await request.arrayBuffer();
    if (bodyBuffer.byteLength > MAX_PROXY_BODY_BYTES) {
      throw new ProxyError('PAYLOAD_TOO_LARGE', 'Request payload exceeds the 10 MB proxy limit.', 413);
    }
  }

  // Construct upstream URL preserving full path & query string
  const upstreamBase = new URL(target.upstreamUrl);
  const basePath = upstreamBase.pathname === '/' ? '' : upstreamBase.pathname.replace(/\/+$/, '');
  const fullTargetUrl = `${upstreamBase.origin}${basePath}${incomingUrl.pathname}${incomingUrl.search}`;

  const outboundHeaders = buildUpstreamHeaders(
    request.headers,
    target.publicHostname,
    incomingUrl.protocol,
    correlationId,
    target.headerPolicy
  );

  const timeoutMs = options?.timeoutMs ?? DEFAULT_PROXY_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const fetchFn = options?.fetchImpl ?? fetch;
  const startedAt = Date.now();

  try {
    const upstreamResponse = await fetchFn(fullTargetUrl, {
      method,
      headers: outboundHeaders,
      body: bodyBuffer && bodyBuffer.byteLength > 0 ? bodyBuffer : undefined,
      redirect: 'manual',
      signal: controller.signal,
    });

    const latencyMs = Date.now() - startedAt;
    const responseHeaders = buildClientResponseHeaders(
      upstreamResponse.headers,
      correlationId,
      target.headerPolicy
    );

    const response = new Response(upstreamResponse.body, {
      status: upstreamResponse.status,
      statusText: upstreamResponse.statusText,
      headers: responseHeaders,
    });

    return {
      response,
      upstreamUrl: fullTargetUrl,
      status: upstreamResponse.status,
      latencyMs,
    };
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new ProxyError(
        'UPSTREAM_TIMEOUT',
        `Upstream Worker "${target.upstreamHostname}" timed out after ${timeoutMs}ms.`,
        504
      );
    }
    throw new ProxyError(
      'UPSTREAM_UNREACHABLE',
      `Failed to connect to upstream Worker "${target.upstreamHostname}".`,
      502
    );
  } finally {
    clearTimeout(timer);
  }
}
