import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { hashPassword, randomToken, safeEqual, sha256, verifyPassword } from '../core/crypto';
import type { AppContext } from '../services/context';
import { getApiKey, regenerateApiKey } from '../services/settings';
import { HttpError } from '../services/errors';

export const SESSION_COOKIE = 'wrestlarr_session';
const SESSION_DAYS = 30;

declare module 'fastify' { interface FastifyRequest { auth?: 'session' | 'apikey' } }

export const hasUser = (ctx: AppContext) => !!ctx.db.get('SELECT 1 FROM users LIMIT 1');

export function apiKeyFrom(req: FastifyRequest): string | undefined {
  const h = req.headers['x-api-key'];
  if (typeof h === 'string') return h;
  const q = (req.query as any)?.apikey;
  if (typeof q === 'string') return q;
  const a = req.headers.authorization;
  if (a?.startsWith('Bearer ')) return a.slice(7);
  return undefined;
}

export function sessionUser(ctx: AppContext, req: FastifyRequest) {
  const token = (req.cookies as any)?.[SESSION_COOKIE];
  if (!token) return null;
  return ctx.db.get<any>("SELECT u.id, u.username FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?", sha256(token), ctx.clock().toISOString()) ?? null;
}

/** Authenticate a request: API key (X-Api-Key / ?apikey / Bearer) or session cookie. */
export function authenticate(ctx: AppContext, req: FastifyRequest, opts: { apiKeyOnly?: boolean } = {}): boolean {
  const k = apiKeyFrom(req);
  if (k && safeEqual(k, getApiKey(ctx))) { req.auth = 'apikey'; return true; }
  if (!opts.apiKeyOnly && sessionUser(ctx, req)) { req.auth = 'session'; return true; }
  return false;
}

const failures = new Map<string, { n: number; until: number }>();
function throttled(ip: string) { const f = failures.get(ip); return !!f && f.n >= 10 && f.until > Date.now(); }
function noteFailure(ip: string) { const f = failures.get(ip); if (!f || f.until < Date.now()) failures.set(ip, { n: 1, until: Date.now() + 15 * 60000 }); else f.n++; }

export function registerAuthRoutes(app: FastifyInstance, ctx: AppContext) {
  const issue = (reply: FastifyReply, userId: number) => {
    const token = randomToken(32);
    const exp = new Date(ctx.clock().getTime() + SESSION_DAYS * 86400000);
    ctx.db.run('INSERT INTO sessions (token_hash,user_id,created_at,expires_at) VALUES (?,?,?,?)', sha256(token), userId, ctx.clock().toISOString(), exp.toISOString());
    reply.setCookie(SESSION_COOKIE, token, { httpOnly: true, sameSite: 'strict', path: '/', expires: exp, secure: false });
  };
  app.get('/api/v1/auth/status', async (req) => ({ initialized: hasUser(ctx), authenticated: !!(authenticate(ctx, req)), username: sessionUser(ctx, req)?.username ?? null }));
  app.post('/api/v1/auth/setup', async (req, reply) => {
    if (hasUser(ctx)) throw new HttpError(409, 'Already initialised', 'already_initialised');
    const b = req.body as any;
    if (typeof b?.username !== 'string' || b.username.trim().length < 2) throw new HttpError(400, 'Username must be at least 2 characters');
    if (typeof b?.password !== 'string' || b.password.length < 8) throw new HttpError(400, 'Password must be at least 8 characters');
    const r = ctx.db.run('INSERT INTO users (username,password_hash,created_at) VALUES (?,?,?)', b.username.trim(), hashPassword(b.password), ctx.clock().toISOString());
    issue(reply, Number(r.lastInsertRowid));
    return { ok: true };
  });
  app.post('/api/v1/auth/login', async (req, reply) => {
    if (throttled(req.ip)) throw new HttpError(429, 'Too many failed logins; try again later', 'rate_limited');
    const b = req.body as any;
    const u = ctx.db.get<any>('SELECT * FROM users WHERE username = ?', String(b?.username ?? ''));
    // verify against a dummy hash when the user is unknown so timing doesn't reveal valid usernames
    const ok = u ? verifyPassword(String(b?.password ?? ''), u.password_hash) : (verifyPassword('x', hashPassword('dummy')), false);
    if (!ok) { noteFailure(req.ip); throw new HttpError(401, 'Invalid username or password', 'invalid_credentials'); }
    failures.delete(req.ip);
    issue(reply, u.id);
    return { ok: true };
  });
  app.post('/api/v1/auth/logout', async (req, reply) => {
    const t = (req.cookies as any)?.[SESSION_COOKIE];
    if (t) ctx.db.run('DELETE FROM sessions WHERE token_hash = ?', sha256(t));
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    return { ok: true };
  });
  app.post('/api/v1/auth/password', async (req) => {
    const u = sessionUser(ctx, req); if (!u) throw new HttpError(401, 'Sign in with a session to change the password');
    const b = req.body as any; const row = ctx.db.get<any>('SELECT * FROM users WHERE id = ?', u.id);
    if (!verifyPassword(String(b?.current ?? ''), row.password_hash)) throw new HttpError(403, 'Current password is incorrect');
    if (typeof b?.password !== 'string' || b.password.length < 8) throw new HttpError(400, 'Password must be at least 8 characters');
    ctx.db.run('UPDATE users SET password_hash = ? WHERE id = ?', hashPassword(b.password), u.id);
    ctx.db.run('DELETE FROM sessions WHERE user_id = ?', u.id);
    return { ok: true };
  });
  // The API key is only ever shown to an authenticated browser session (it is never embedded in the page).
  app.get('/api/v1/system/apikey', async (req) => { if (req.auth !== 'session') throw new HttpError(403, 'Only available in an interactive session'); return { apiKey: getApiKey(ctx) }; });
  app.post('/api/v1/system/apikey/regenerate', async (req) => { if (req.auth !== 'session') throw new HttpError(403, 'Only available in an interactive session'); return { apiKey: regenerateApiKey(ctx) }; });
}
