import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { redactSecrets } from './crypto';
import { accountRoutes } from './routes/accounts';
import { authRoutes } from './routes/auth';
import { canaryRoutes } from './routes/canary';
import { deploymentRoutes } from './routes/deployments';
import { gitRoutes } from './routes/git';
import { monitoringRoutes } from './routes/monitoring';
import { observabilityRoutes } from './routes/observability';
import { projectRoutes } from './routes/projects';
import { proxyRoutes } from './routes/proxy';
import { resourceRoutes } from './routes/resources';
import { workerRoutes } from './routes/workers';
import { processDeploymentJob } from './services/deployment-engine';
import { syncAllConnectedAccounts } from './services/inventory';
import { ensureAutoEncryptionKey } from './security';
import type { AppVariables, DeployQueueMessage, WorkerEnv } from './types';

export function createWorkerApp() {
  const app = new Hono<{ Bindings: WorkerEnv; Variables: AppVariables }>();

  // Strict CORS (allows same-origin, configured APP_URL, and Cloudflare/preview domains)
  app.use(
    '/api/*',
    cors({
      origin: (origin, c) => {
        if (!origin) return origin;
        try {
          if (origin === new URL(c.req.url).origin) {
            return origin;
          }
        } catch {
          // ignore malformed req url
        }
        const procAppUrl = typeof process !== 'undefined' ? process.env?.APP_URL : undefined;
        const appUrl = c.env?.APP_URL || procAppUrl;
        if (appUrl) {
          try {
            if (origin === new URL(appUrl).origin) return origin;
          } catch {
            // ignore malformed APP_URL
          }
        }
        try {
          const parsedOrigin = new URL(origin);
          if (parsedOrigin.hostname === 'localhost' || parsedOrigin.hostname === '127.0.0.1') {
            return origin;
          }
        } catch {
          return '';
        }
        return '';
      },
      allowMethods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
      allowHeaders: ['Content-Type', 'Authorization', 'X-CSRF-Token', 'X-Requested-With'],
      credentials: true,
      maxAge: 86400,
    })
  );

  // Ensure auto-provisioned KV key & security headers
  app.use('*', async (c, next) => {
    if (c.env?.APP_KV) {
      await ensureAutoEncryptionKey(c.env);
    }
    await next();
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Referrer-Policy', 'strict-origin-when-cross-origin');
    c.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  });

  app.get('/api/health', (c) => {
    return c.json({ ok: true, service: 'flareos', timestamp: new Date().toISOString() });
  });

  app.route('/', authRoutes);
  app.route('/', accountRoutes);
  app.route('/', workerRoutes);
  app.route('/', projectRoutes);
  app.route('/', deploymentRoutes);
  app.route('/', monitoringRoutes);
  app.route('/', proxyRoutes);
  app.route('/', resourceRoutes);
  app.route('/', gitRoutes);
  app.route('/', canaryRoutes);
  app.route('/', observabilityRoutes);

  app.onError((err, c) => {
    const safeMsg = redactSecrets(err.message || 'Internal server error');
    console.error('[FlareOS API Error]', safeMsg);
    return c.json({ error: safeMsg }, 500);
  });

  return app;
}

export async function handleQueueBatch(
  batch: { messages: Array<{ body: DeployQueueMessage; ack?: () => void; retry?: () => void }> },
  env: WorkerEnv
): Promise<void> {
  const maxConcurrency = Math.max(1, Math.min(20, Number(env.DEPLOY_MAX_CONCURRENCY || '5')));

  for (let i = 0; i < batch.messages.length; i += maxConcurrency) {
    const slice = batch.messages.slice(i, i + maxConcurrency);
    await Promise.all(
      slice.map(async (msg) => {
        try {
          if (msg.body?.type === 'deploy_worker') {
            await processDeploymentJob(env, msg.body);
          }
          msg.ack?.();
        } catch (err) {
          console.error('[Queue Consumer Error]', redactSecrets(err instanceof Error ? err.message : String(err)));
          msg.retry?.();
        }
      })
    );
  }
}

export async function handleScheduledSync(env: WorkerEnv): Promise<void> {
  await syncAllConnectedAccounts(env);
}
