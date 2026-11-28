import { ensureD1SchemaBootstrapped } from './d1-bootstrap';
import { createWorkerApp, handleQueueBatch, handleScheduledSync } from './index';
import type { DeployQueueMessage, WorkerEnv } from './types';

interface CloudflareExecutionEnv extends WorkerEnv {
  ASSETS?: { fetch: (req: Request) => Promise<Response> };
}

interface CloudflareExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException?(): void;
}

const app = createWorkerApp();

export default {
  async fetch(
    request: Request,
    env: CloudflareExecutionEnv,
    ctx?: CloudflareExecutionContext
  ): Promise<Response> {
    const url = new URL(request.url);
    const isBackendRoute = url.pathname.startsWith('/api/') || url.pathname.startsWith('/_proxy-gateway/');

    if (isBackendRoute || !env.ASSETS) {
      await ensureD1SchemaBootstrapped(env.DB);
      const boundEnv: CloudflareExecutionEnv = ctx
        ? { ...env, waitUntil: (p) => ctx.waitUntil(p) }
        : env;
      return app.fetch(request, boundEnv);
    }

    return env.ASSETS.fetch(request);
  },

  async queue(
    batch: { messages: Array<{ body: DeployQueueMessage; ack: () => void; retry: () => void }> },
    env: CloudflareExecutionEnv
  ): Promise<void> {
    await ensureD1SchemaBootstrapped(env.DB);
    await handleQueueBatch(batch, env);
  },

  async scheduled(_controller: unknown, env: CloudflareExecutionEnv): Promise<void> {
    await ensureD1SchemaBootstrapped(env.DB);
    await handleScheduledSync(env);
  },
};
