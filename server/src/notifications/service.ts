import { j, now, parseJson } from '../core/db';
import { MASK } from '../core/crypto';
import type { AppContext } from '../services/context';
import { logActivity } from '../services/activity';
import type { NotificationKind } from '../domain/types';

export const NOTIFICATION_KINDS: NotificationKind['kind'][] = ['promotion.discovered', 'event.announced', 'event.upcoming', 'acquisition.completed', 'acquisition.failed', 'acquisition.no_results', 'intervention.required', 'import.completed', 'import.failed', 'integration.unavailable'];

export interface NotificationProvider {
  type: string; label: string; secretFields: string[];
  fields: { name: string; label: string; type: 'text' | 'password' | 'checkbox'; required?: boolean }[];
  send(ctx: AppContext, cfg: Record<string, any>, n: { kind: string; title: string; message: string; data?: object }): Promise<void>;
}

const post = async (ctx: AppContext, url: string, body: unknown, headers: Record<string, string> = {}) => {
  const r = await ctx.fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
};

export const PROVIDERS: Record<string, NotificationProvider> = {
  webhook: {
    type: 'webhook', label: 'Webhook', secretFields: ['secret'],
    fields: [{ name: 'url', label: 'URL', type: 'text', required: true }, { name: 'secret', label: 'Authorization header (optional)', type: 'password' }],
    send: (ctx, cfg, n) => post(ctx, cfg.url, { application: 'Wrestlarr', eventType: n.kind, title: n.title, message: n.message, data: n.data ?? {} }, cfg.secret ? { authorization: cfg.secret } : {}),
  },
  discord: {
    type: 'discord', label: 'Discord', secretFields: ['webhookUrl'],
    fields: [{ name: 'webhookUrl', label: 'Webhook URL', type: 'password', required: true }],
    send: (ctx, cfg, n) => post(ctx, cfg.webhookUrl, { username: 'Wrestlarr', embeds: [{ title: n.title, description: n.message, color: 0xe5a00d }] }),
  },
  ntfy: {
    type: 'ntfy', label: 'ntfy', secretFields: ['token'],
    fields: [{ name: 'url', label: 'Topic URL', type: 'text', required: true }, { name: 'token', label: 'Access token', type: 'password' }],
    send: async (ctx, cfg, n) => {
      const r = await ctx.fetch(cfg.url, { method: 'POST', headers: { title: n.title, ...(cfg.token ? { authorization: `Bearer ${cfg.token}` } : {}) }, body: n.message, signal: AbortSignal.timeout(10000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
    },
  },
};

const DEDUPE_MS = 10 * 60_000;
export function createNotifier(ctx: () => AppContext) {
  const recent = new Map<string, number>(); // identical alerts are sent at most once per DEDUPE_MS
  return {
    async notify(kind: NotificationKind['kind'], title: string, message: string, data?: object) {
      const c = ctx();
      if (kind !== 'test') {
        const key = `${kind}|${title}|${message}`, t = Date.now();
        if (t - (recent.get(key) ?? 0) < DEDUPE_MS) return;
        recent.set(key, t);
        if (recent.size > 500) for (const [k, v] of recent) if (t - v >= DEDUPE_MS) recent.delete(k);
      }
      const rows = c.db.all('SELECT * FROM notifications WHERE enabled = 1');
      for (const row of rows) {
        const triggers: string[] = parseJson(row.triggers, []);
        if (kind !== 'test' && !triggers.includes(kind)) continue;
        const p = PROVIDERS[row.type];
        if (!p) continue;
        try { await p.send(c, c.secrets.open(parseJson(row.config, {}), p.secretFields), { kind, title, message, data }); }
        catch (e) { c.log.warn('notification failed', { id: row.id, error: (e as Error).message }); logActivity(c, { type: 'notification.failed', level: 'warn', message: `Notification "${row.name}" failed: ${(e as Error).message}` }); }
      }
    },
  };
}

// ---- CRUD
export function listNotifications(ctx: AppContext) {
  return ctx.db.all('SELECT * FROM notifications ORDER BY id').map((r) => present(ctx, r));
}
function present(ctx: AppContext, r: any) {
  const p = PROVIDERS[r.type];
  return { id: r.id, name: r.name, type: r.type, enabled: !!r.enabled, triggers: parseJson(r.triggers, []), config: ctx.secrets.mask(parseJson(r.config, {}), p?.secretFields ?? []) };
}
export function saveNotification(ctx: AppContext, input: { id?: number; name: string; type: string; enabled?: boolean; triggers: string[]; config: Record<string, any> }) {
  const p = PROVIDERS[input.type];
  if (!p) throw Object.assign(new Error(`Unknown notification type ${input.type}`), { status: 400 });
  const prev = input.id ? parseJson<Record<string, any>>(ctx.db.get<any>('SELECT config FROM notifications WHERE id = ?', input.id)?.config, {}) : undefined;
  const config = j(ctx.secrets.seal(input.config, p.secretFields, prev));
  if (input.id) { ctx.db.run('UPDATE notifications SET name=?, type=?, enabled=?, triggers=?, config=? WHERE id=?', input.name, input.type, input.enabled === false ? 0 : 1, j(input.triggers), config, input.id); return present(ctx, ctx.db.get('SELECT * FROM notifications WHERE id=?', input.id)); }
  const r = ctx.db.run('INSERT INTO notifications (name,type,enabled,triggers,config,created_at) VALUES (?,?,?,?,?,?)', input.name, input.type, input.enabled === false ? 0 : 1, j(input.triggers), config, now());
  return present(ctx, ctx.db.get('SELECT * FROM notifications WHERE id=?', Number(r.lastInsertRowid)));
}
export function deleteNotification(ctx: AppContext, id: number) { ctx.db.run('DELETE FROM notifications WHERE id=?', id); }
export async function testNotification(ctx: AppContext, id: number) {
  const row = ctx.db.get<any>('SELECT * FROM notifications WHERE id=?', id);
  if (!row) throw Object.assign(new Error('Not found'), { status: 404 });
  const p = PROVIDERS[row.type];
  await p.send(ctx, ctx.secrets.open(parseJson(row.config, {}), p.secretFields), { kind: 'test', title: 'Wrestlarr test', message: 'This is a test notification from Wrestlarr.' });
}
void MASK;
