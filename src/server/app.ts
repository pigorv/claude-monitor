import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { CONFIG } from '../shared/constants.js';
import * as logger from '../shared/logger.js';
import { corsMiddleware } from './middleware.js';
import { health } from './routes/health.js';
import { sessions } from './routes/sessions.js';
import { sessionExport } from './routes/session-export.js';
import { sessionClone } from './routes/session-clone.js';
import { sessionCacheTtl } from './routes/session-cache-ttl.js';
import { events } from './routes/events.js';
import { stats } from './routes/stats.js';
import { reimport } from './routes/reimport.js';
import { exportRoute } from './routes/export.js';
import { terminal } from './routes/terminal.js';
import { staticRoutes } from './static.js';

export interface AppOptions {
  frontendDir?: string;
  port?: number;
}

export function createApp(options?: AppOptions): Hono {
  const app = new Hono();

  // Global error handler — catch unexpected exceptions in routes
  app.onError((err, c) => {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('Unhandled route error', { path: c.req.path, method: c.req.method, error: message });
    return c.json({ error: 'Internal server error', message }, 500);
  });

  app.use('*', corsMiddleware);
  app.route('/', health(options?.port));
  // Register the per-session export before the sessions routes so the static
  // `/export` segment is matched and never shadowed by `/api/sessions/:id`.
  app.route('/', sessionExport);
  // Same reason as sessionExport: register the per-session clone before the
  // sessions routes so the static `/clone` segment isn't shadowed by
  // `/api/sessions/:id`.
  app.route('/', sessionClone);
  // Same reason again: keep the static `/cache-ttl` segment ahead of
  // `/api/sessions/:id`.
  app.route('/', sessionCacheTtl);
  app.route('/', sessions);
  app.route('/', events);
  app.route('/', stats);
  app.route('/', reimport);
  app.route('/', exportRoute);
  app.route('/', terminal);

  // Static file serving must be last (SPA fallback catches all non-API routes)
  if (options?.frontendDir) {
    app.route('/', staticRoutes(options.frontendDir));
  }

  return app;
}

export function startServer(port?: number, options?: AppOptions): Promise<ReturnType<typeof serve>> {
  const resolvedPort = port ?? CONFIG.defaultPort;
  const app = createApp({ ...options, port: resolvedPort });

  return new Promise((resolve, reject) => {
    const server = serve({
      fetch: app.fetch,
      port: resolvedPort,
      ...(CONFIG.host ? { hostname: CONFIG.host } : {}),
    }, () => {
      logger.info(`Server listening on http://localhost:${resolvedPort}`);
      resolve(server);
    });

    // Handle port conflicts and other startup errors
    server.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') {
        reject(new Error(
          `Port ${resolvedPort} is already in use. ` +
          `Either stop the other process or use --port <number> to pick a different port.`
        ));
      } else {
        reject(err);
      }
    });
  });
}
