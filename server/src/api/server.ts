import fs from 'node:fs';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import fstatic from '@fastify/static';
import { ZodError } from 'zod';
import type { AppContext } from '../services/context';
import { HttpError } from '../services/errors';
import { authenticate, hasUser, registerAuthRoutes } from './auth';
import { registerRoutes } from './routes';
import { registerRadarrCompat } from '../compat/radarr';

const OPEN = [/^\/ping$/, /^\/api\/v1\/auth\/(status|setup|login|logout)$/, /^\/api\/v1\/system\/ping$/];

export async function buildServer(ctx: AppContext): Promise<FastifyInstance> {
  const base = ctx.config.urlBase;
  const app = Fastify({
    logger: false, bodyLimit: 5 * 1024 * 1024, trustProxy: false,
    // URL base support (e.g. /wrestlarr): strip the prefix so every route works both behind a prefix-preserving proxy and directly.
    rewriteUrl: base ? (req) => { const u = req.url ?? '/'; return u === base || u.startsWith(base + '/') || u.startsWith(base + '?') ? (u.slice(base.length) || '/') : u; } : undefined,
  });
  await app.register(cookie);

  app.setErrorHandler((err: any, _req, reply) => {
    if (err instanceof HttpError) return reply.code(err.status).send({ error: err.message, code: err.code, detail: err.detail });
    if (err instanceof ZodError) return reply.code(400).send({ error: 'Validation failed', code: 'bad_request', detail: err.issues });
    if (err.statusCode && err.statusCode < 500) return reply.code(err.statusCode).send({ error: err.message, code: err.code ?? 'bad_request' });
    ctx.log.error('unhandled error', { error: err.message, stack: String(err.stack).split('\n').slice(0, 4).join(' | ') });
    return reply.code(500).send({ error: 'Internal server error', code: 'internal' });
  });

  // ---- authentication gate for the native API
  app.addHook('onRequest', async (req, reply) => {
    const url = req.url.split('?')[0];
    if (!url.startsWith('/api/v1/')) return;
    if (OPEN.some((r) => r.test(url))) return;
    if (!authenticate(ctx, req)) {
      return reply.code(401).send({ error: hasUser(ctx) ? 'Authentication required' : 'Setup required', code: hasUser(ctx) ? 'unauthorized' : 'setup_required' });
    }
  });

  app.get('/ping', async () => ({ status: 'OK' }));
  app.get('/api/v1/system/ping', async () => ({ status: 'OK' }));
  registerAuthRoutes(app, ctx);
  registerRoutes(app, ctx);
  registerRadarrCompat(app, ctx);

  app.get('/api/v1', async () => ({ name: 'Wrestlarr API', version: 'v1', docs: 'See docs/API.md', compatibility: '/api/v3 (Radarr-compatible indexer-sync surface for Prowlarr)' }));
  app.all('/api/*', async (_req, reply) => reply.code(404).send({ error: 'Not found', code: 'not_found' }));

  // ---- static UI with SPA fallback
  const web = ctx.config.webDir;
  if (fs.existsSync(path.join(web, 'index.html'))) {
    const indexHtml = fs.readFileSync(path.join(web, 'index.html'), 'utf8').replace('<!--WRESTLARR_CONFIG-->', `<base href="${ctx.config.urlBase}/"><script>window.__WRESTLARR__=${JSON.stringify({ urlBase: ctx.config.urlBase })}</script>`);
    await app.register(fstatic, { root: web, index: false, wildcard: false, maxAge: '1h', immutable: false });
    app.get('/', async (_r, reply) => reply.type('text/html').header('cache-control', 'no-cache').send(indexHtml));
    app.setNotFoundHandler((req, reply) => {
      if (req.method === 'GET' && !req.url.startsWith('/api/') && !/\.[a-z0-9]+$/i.test(req.url.split('?')[0])) return reply.type('text/html').header('cache-control', 'no-cache').send(indexHtml);
      return reply.code(404).send({ error: 'Not found', code: 'not_found' });
    });
  }
  return app;
}
