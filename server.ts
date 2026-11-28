import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { createServer as createViteServer } from 'vite';
import { LocalD1Database } from './src/runtime/d1-sqlite';
import { LocalKVNamespace } from './src/runtime/kv-local';
import { LocalQueue } from './src/runtime/queue-local';
import { LocalR2Bucket } from './src/runtime/r2-local';
import { createWorkerApp, handleQueueBatch, handleScheduledSync } from './src/worker/index';
import type { WorkerEnv } from './src/worker/types';

async function bootstrap() {
  const port = Number(process.env.PORT || 3000);
  const isProd = process.env.NODE_ENV === 'production';

  const dataDir = path.resolve(process.cwd(), '.data');
  const db = new LocalD1Database(path.join(dataDir, 'worker-manager.db'));
  db.applyMigrations(path.resolve(process.cwd(), 'migrations'));

  const bucket = new LocalR2Bucket(path.join(dataDir, 'r2'));
  const kv = new LocalKVNamespace();
  const queue = new LocalQueue();

  const env: WorkerEnv = {
    DB: db,
    SOURCE_BUCKET: bucket,
    APP_KV: kv,
    DEPLOY_QUEUE: queue,
    APP_URL: process.env.APP_URL,
    SESSION_SECRET: process.env.SESSION_SECRET,
    ENCRYPTION_KEY: process.env.ENCRYPTION_KEY,
    ENCRYPTION_KEY_VERSION: process.env.ENCRYPTION_KEY_VERSION || 'v1',
    CLOUDFLARE_OAUTH_CLIENT_ID: process.env.CLOUDFLARE_OAUTH_CLIENT_ID,
    CLOUDFLARE_OAUTH_CLIENT_SECRET: process.env.CLOUDFLARE_OAUTH_CLIENT_SECRET,
    CLOUDFLARE_OAUTH_SCOPES: process.env.CLOUDFLARE_OAUTH_SCOPES,
    DEPLOY_MAX_CONCURRENCY: process.env.DEPLOY_MAX_CONCURRENCY || '5',
    DEPLOY_MAX_RETRIES: process.env.DEPLOY_MAX_RETRIES || '3',
  };

  queue.setConsumer(async (messages) => {
    await handleQueueBatch(
      {
        messages: messages.map((body) => ({ body })),
      },
      env
    );
  });

  const workerApp = createWorkerApp();
  const expressApp = express();

  // Bridge /api/* requests directly to the Hono Cloudflare Worker app
  expressApp.use('/api', async (req, res, next) => {
    try {
      const protocol = req.headers['x-forwarded-proto'] || req.protocol || 'http';
      const host = req.headers['x-forwarded-host'] || req.headers.host || `localhost:${port}`;
      const fullUrl = `${protocol}://${host}${req.originalUrl}`;

      const headers = new Headers();
      for (const [key, val] of Object.entries(req.headers)) {
        if (val === undefined) continue;
        if (Array.isArray(val)) {
          for (const v of val) headers.append(key, v);
        } else {
          headers.set(key, val);
        }
      }

      let bodyBuffer: Buffer | undefined;
      if (!['GET', 'HEAD'].includes(req.method.toUpperCase())) {
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        if (chunks.length > 0) {
          bodyBuffer = Buffer.concat(chunks);
        }
      }

      const webRequest = new Request(fullUrl, {
        method: req.method,
        headers,
        body: bodyBuffer ? new Uint8Array(bodyBuffer) : undefined,
      });

      const webResponse = await workerApp.fetch(webRequest, env);
      res.status(webResponse.status);

      webResponse.headers.forEach((value, key) => {
        if (key.toLowerCase() === 'set-cookie') {
          res.append('Set-Cookie', value);
        } else {
          res.setHeader(key, value);
        }
      });

      const arrayBuf = await webResponse.arrayBuffer();
      res.send(Buffer.from(arrayBuf));
    } catch (err) {
      next(err);
    }
  });

  if (!isProd) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    expressApp.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    expressApp.use(express.static(distDir));
    expressApp.get('*', (_req, res) => {
      const indexFile = path.join(distDir, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(404).send('Production build not found. Run npm run build.');
      }
    });
  }

  const server = expressApp.listen(port, '0.0.0.0', () => {
    console.log(`Worker Manager running on http://0.0.0.0:${port} (${isProd ? 'production' : 'development'})`);
  });

  // Periodic background synchronization every 15 minutes
  const syncTimer = setInterval(() => {
    handleScheduledSync(env).catch((err) => {
      console.error('[Scheduled Sync Error]', err);
    });
  }, 15 * 60 * 1000);
  syncTimer.unref?.();

  process.on('SIGTERM', () => {
    clearInterval(syncTimer);
    queue.shutdown();
    server.close();
  });
}

bootstrap().catch((err) => {
  console.error('Failed to start Worker Manager server:', err);
  process.exit(1);
});
