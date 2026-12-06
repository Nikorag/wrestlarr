import { j, now, parseJson } from '../core/db';
import { CLIENT_DEFINITIONS, createAdapter, type ClientConfig, type ClientType, type DownloadClientAdapter } from '../downloadclients';
import { ProwlarrClient } from '../indexers/prowlarr';
import { TorznabClient } from '../indexers/torznab';
import type { AppContext } from './context';
import { logActivity } from './activity';
import { badRequest, notFound } from './errors';

export const INDEXER_SECRETS = ['apiKey'];
export const CLIENT_SECRETS = ['password', 'apiKey'];
export const APP_SECRETS = ['apiKey', 'authPassword'];

/* ------------------------------------------------------------------ indexers (Prowlarr + Torznab/Newznab) */

export function presentIndexer(ctx: AppContext, r: any) {
  return { id: r.id, kind: r.kind, name: r.name, enabled: !!r.enabled, priority: r.priority, origin: r.origin, enableRss: !!r.enable_rss, enableAutomaticSearch: !!r.enable_automatic, enableInteractiveSearch: !!r.enable_interactive, config: ctx.secrets.mask(parseJson(r.config, {}), INDEXER_SECRETS), createdAt: r.created_at };
}
export const listIndexers = (ctx: AppContext) => ctx.db.all<any>('SELECT * FROM indexer_integrations ORDER BY id').map((r) => presentIndexer(ctx, r));
export function rawIndexer(ctx: AppContext, id: number) {
  const r = ctx.db.get<any>('SELECT * FROM indexer_integrations WHERE id = ?', id);
  if (!r) throw notFound('Indexer');
  return { ...r, cfg: ctx.secrets.open(parseJson<any>(r.config, {}), INDEXER_SECRETS) };
}
export function saveIndexer(ctx: AppContext, input: { id?: number; kind: 'prowlarr' | 'torznab' | 'newznab'; name: string; enabled?: boolean; priority?: number; config: Record<string, any>; origin?: string }) {
  if (!['prowlarr', 'torznab', 'newznab'].includes(input.kind)) throw badRequest('Unknown indexer kind');
  if (input.kind === 'prowlarr') {
    if (!/^https?:\/\//.test(input.config.url ?? '')) throw badRequest('Prowlarr URL must start with http:// or https://');
    const existing = ctx.db.get<any>("SELECT id FROM indexer_integrations WHERE kind='prowlarr'");
    if (existing && existing.id !== input.id) throw badRequest('Only one Prowlarr connection is supported; edit the existing one');
  }
  const prev = input.id ? parseJson<any>(ctx.db.get<any>('SELECT config FROM indexer_integrations WHERE id = ?', input.id)?.config, {}) : undefined;
  const config = j(ctx.secrets.seal(input.config, INDEXER_SECRETS, prev));
  if (input.id) {
    ctx.db.run('UPDATE indexer_integrations SET name=?, enabled=?, priority=?, config=? WHERE id=?', input.name, input.enabled === false ? 0 : 1, input.priority ?? 25, config, input.id);
    return presentIndexer(ctx, ctx.db.get('SELECT * FROM indexer_integrations WHERE id=?', input.id));
  }
  const r = ctx.db.run('INSERT INTO indexer_integrations (kind,name,enabled,priority,config,origin,created_at) VALUES (?,?,?,?,?,?,?)', input.kind, input.name, input.enabled === false ? 0 : 1, input.priority ?? 25, config, input.origin ?? 'manual', now());
  logActivity(ctx, { type: 'integration.added', message: `Indexer integration added: ${input.name} (${input.kind})` });
  return presentIndexer(ctx, ctx.db.get('SELECT * FROM indexer_integrations WHERE id=?', Number(r.lastInsertRowid)));
}
export function deleteIndexer(ctx: AppContext, id: number) {
  rawIndexer(ctx, id);
  ctx.db.run('DELETE FROM indexer_integrations WHERE id = ?', id);
  logActivity(ctx, { type: 'integration.removed', message: 'Indexer integration removed (releases and acquisition history kept)' });
}
export function prowlarrClient(ctx: AppContext): ProwlarrClient | null {
  const r = ctx.db.get<any>("SELECT * FROM indexer_integrations WHERE kind='prowlarr' AND enabled = 1");
  if (!r) return null;
  const cfg = ctx.secrets.open(parseJson<any>(r.config, {}), INDEXER_SECRETS);
  return new ProwlarrClient({ url: cfg.url, apiKey: cfg.apiKey, categories: cfg.categories }, ctx.fetch);
}
export function torznabClient(ctx: AppContext, row: any): TorznabClient {
  const cfg = ctx.secrets.open(parseJson<any>(row.config, {}), INDEXER_SECRETS);
  return new TorznabClient({ baseUrl: cfg.baseUrl, apiPath: cfg.apiPath, apiKey: cfg.apiKey, categories: cfg.categories, protocol: cfg.protocol ?? (row.kind === 'newznab' ? 'usenet' : 'torrent'), minimumSeeders: cfg.minimumSeeders }, row.name, row.id, ctx.fetch);
}
export async function testIndexer(ctx: AppContext, input: { id?: number; kind: string; config: Record<string, any>; name?: string }) {
  const prev = input.id ? parseJson<any>(ctx.db.get<any>('SELECT config FROM indexer_integrations WHERE id = ?', input.id)?.config, {}) : undefined;
  const cfg = ctx.secrets.open(ctx.secrets.seal(input.config, INDEXER_SECRETS, prev), INDEXER_SECRETS);
  try {
    if (input.kind === 'prowlarr') {
      const c = new ProwlarrClient({ url: cfg.url, apiKey: cfg.apiKey }, ctx.fetch);
      const s = await c.status(); const idx = await c.indexers();
      return { ok: true, message: `Connected to Prowlarr ${s.version}; ${idx.length} indexer(s) configured (${idx.filter((i) => i.enable).length} enabled)` };
    }
    await new TorznabClient({ baseUrl: cfg.baseUrl, apiPath: cfg.apiPath, apiKey: cfg.apiKey, protocol: input.kind === 'newznab' ? 'usenet' : 'torrent' }, input.name ?? 'test', null, ctx.fetch).caps();
    return { ok: true, message: 'Indexer capabilities retrieved' };
  } catch (e) { return { ok: false, message: (e as Error).message }; }
}

/* ------------------------------------------------------------------ download clients */

export function presentClient(ctx: AppContext, r: any) {
  return { id: r.id, name: r.name, type: r.type, protocol: r.protocol, enabled: !!r.enabled, priority: r.priority, category: r.category, removeCompleted: !!r.remove_completed, config: ctx.secrets.mask(parseJson(r.config, {}), CLIENT_SECRETS) };
}
export const listClients = (ctx: AppContext) => ctx.db.all<any>('SELECT * FROM download_clients ORDER BY priority, id').map((r) => presentClient(ctx, r));
export function rawClient(ctx: AppContext, id: number) {
  const r = ctx.db.get<any>('SELECT * FROM download_clients WHERE id = ?', id);
  if (!r) throw notFound('Download client');
  return { ...r, cfg: ctx.secrets.open(parseJson<any>(r.config, {}), CLIENT_SECRETS) as Record<string, any> };
}
export function adapterFor(ctx: AppContext, row: { type: string; category: string; cfg: Record<string, any> }): DownloadClientAdapter {
  const cfg: ClientConfig = { url: row.cfg.url, urlBase: row.cfg.urlBase, username: row.cfg.username, password: row.cfg.password, apiKey: row.cfg.apiKey, category: row.category };
  return createAdapter(row.type as ClientType, cfg, ctx.fetch);
}
export function saveClient(ctx: AppContext, input: { id?: number; name: string; type: string; enabled?: boolean; priority?: number; category?: string; removeCompleted?: boolean; config: Record<string, any> }) {
  const def = CLIENT_DEFINITIONS.find((d) => d.type === input.type);
  if (!def) throw badRequest(`Unsupported download client type ${input.type}`);
  if (!/^https?:\/\//.test(input.config.url ?? '')) throw badRequest('URL must start with http:// or https://');
  const prev = input.id ? parseJson<any>(ctx.db.get<any>('SELECT config FROM download_clients WHERE id = ?', input.id)?.config, {}) : undefined;
  const config = j(ctx.secrets.seal(input.config, CLIENT_SECRETS, prev));
  const category = (input.category ?? 'wrestlarr').trim() || 'wrestlarr';
  if (input.id) {
    ctx.db.run('UPDATE download_clients SET name=?, type=?, protocol=?, enabled=?, priority=?, category=?, remove_completed=?, config=? WHERE id=?', input.name, input.type, def.protocol, input.enabled === false ? 0 : 1, input.priority ?? 1, category, input.removeCompleted ? 1 : 0, config, input.id);
    return presentClient(ctx, ctx.db.get('SELECT * FROM download_clients WHERE id=?', input.id));
  }
  const r = ctx.db.run('INSERT INTO download_clients (name,type,protocol,enabled,priority,category,remove_completed,config,created_at) VALUES (?,?,?,?,?,?,?,?,?)', input.name, input.type, def.protocol, input.enabled === false ? 0 : 1, input.priority ?? 1, category, input.removeCompleted ? 1 : 0, config, now());
  logActivity(ctx, { type: 'integration.added', message: `Download client added: ${input.name} (${input.type})` });
  return presentClient(ctx, ctx.db.get('SELECT * FROM download_clients WHERE id=?', Number(r.lastInsertRowid)));
}
export function deleteClient(ctx: AppContext, id: number) {
  rawClient(ctx, id);
  const active = ctx.db.get<any>("SELECT COUNT(*) n FROM downloads WHERE client_id = ? AND state IN ('queued','downloading','paused','completed','importing')", id)!.n;
  if (active) throw badRequest(`${active} download(s) are still tracked on this client; wait for them to finish or cancel them first`);
  ctx.db.run('DELETE FROM download_clients WHERE id = ?', id);
}
export async function testClient(ctx: AppContext, input: { id?: number; type: string; category?: string; config: Record<string, any> }) {
  const prev = input.id ? parseJson<any>(ctx.db.get<any>('SELECT config FROM download_clients WHERE id = ?', input.id)?.config, {}) : undefined;
  const cfg = ctx.secrets.open(ctx.secrets.seal(input.config, CLIENT_SECRETS, prev), CLIENT_SECRETS);
  try { return await adapterFor(ctx, { type: input.type, category: input.category ?? 'wrestlarr', cfg }).test(); }
  catch (e) { return { ok: false, message: (e as Error).message }; }
}

/** Choose the client for a protocol: profile-preferred first, then lowest priority number. */
export function pickClient(ctx: AppContext, protocol: 'torrent' | 'usenet', preferredId?: number | null) {
  const rows = ctx.db.all<any>('SELECT * FROM download_clients WHERE enabled = 1 AND protocol = ? ORDER BY priority, id', protocol);
  if (!rows.length) return null;
  const hit = preferredId ? rows.find((r) => r.id === preferredId) : null;
  const r = hit ?? rows[0];
  return { ...r, cfg: ctx.secrets.open(parseJson<any>(r.config, {}), CLIENT_SECRETS) as Record<string, any> };
}

/* ------------------------------------------------------------------ external applications (Sonarr / Radarr) */

export function presentApp(ctx: AppContext, r: any) { return { id: r.id, kind: r.kind, name: r.name, enabled: !!r.enabled, config: ctx.secrets.mask(parseJson(r.config, {}), APP_SECRETS), createdAt: r.created_at }; }
export const listApps = (ctx: AppContext) => ctx.db.all<any>('SELECT * FROM external_applications ORDER BY id').map((r) => presentApp(ctx, r));
export function rawApp(ctx: AppContext, id: number) {
  const r = ctx.db.get<any>('SELECT * FROM external_applications WHERE id = ?', id);
  if (!r) throw notFound('External application');
  return { ...r, cfg: ctx.secrets.open(parseJson<any>(r.config, {}), APP_SECRETS) as Record<string, any> };
}
export function saveApp(ctx: AppContext, input: { id?: number; kind: 'sonarr' | 'radarr'; name: string; enabled?: boolean; config: Record<string, any> }) {
  if (!['sonarr', 'radarr'].includes(input.kind)) throw badRequest('kind must be sonarr or radarr');
  if (!/^https?:\/\//.test(input.config.url ?? '')) throw badRequest('URL must start with http:// or https://');
  const prev = input.id ? parseJson<any>(ctx.db.get<any>('SELECT config FROM external_applications WHERE id = ?', input.id)?.config, {}) : undefined;
  const config = j(ctx.secrets.seal(input.config, APP_SECRETS, prev));
  if (input.id) { ctx.db.run('UPDATE external_applications SET name=?, enabled=?, config=? WHERE id=?', input.name, input.enabled === false ? 0 : 1, config, input.id); return presentApp(ctx, ctx.db.get('SELECT * FROM external_applications WHERE id=?', input.id)); }
  const r = ctx.db.run('INSERT INTO external_applications (kind,name,enabled,config,created_at) VALUES (?,?,?,?,?)', input.kind, input.name, input.enabled === false ? 0 : 1, config, now());
  logActivity(ctx, { type: 'integration.added', message: `External application added: ${input.name} (${input.kind})` });
  return presentApp(ctx, ctx.db.get('SELECT * FROM external_applications WHERE id=?', Number(r.lastInsertRowid)));
}
/** Removing an integration keeps events, files, history and mappings (mappings become orphaned, not deleted). */
export function deleteApp(ctx: AppContext, id: number) {
  const app = rawApp(ctx, id);
  ctx.db.tx(() => {
    ctx.db.run("UPDATE external_media_mappings SET status = 'orphaned', application_id = NULL WHERE application_id = ?", id);
    ctx.db.run("UPDATE acquisitions SET state = 'cancelled', closed_at = ? WHERE state = 'handed-off' AND owner = ?", now(), app.kind);
    ctx.db.run('DELETE FROM external_applications WHERE id = ?', id);
  });
  logActivity(ctx, { type: 'integration.removed', message: `External application removed: ${app.name}. Events, files and history were kept; mappings are retained as orphaned.` });
}
