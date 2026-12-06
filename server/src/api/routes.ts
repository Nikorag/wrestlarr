import fs from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { parseJson, now } from '../core/db';
import { CLIENT_DEFINITIONS } from '../downloadclients';
import { PROVIDERS as NOTIFIERS, NOTIFICATION_KINDS, deleteNotification, listNotifications, saveNotification, testNotification } from '../notifications/service';
import { jobStats, enqueue } from '../jobs/queue';
import { HANDLERS } from '../jobs/handlers';
import { parseRelease } from '../parser/release-parser';
import { listActivity } from '../services/activity';
import * as acq from '../services/acquisition';
import type { AppContext } from '../services/context';
import * as dl from '../services/downloads';
import { HttpError, badRequest, notFound } from '../services/errors';
import * as ev from '../services/events';
import * as ext from '../services/external';
import * as integ from '../services/integrations';
import * as lib from '../services/library';
import * as prof from '../services/profiles';
import * as promo from '../services/promotions';
import * as search from '../services/search';
import { DEFAULTS, getSetting, setSetting, type SettingKey } from '../services/settings';
import { ProwlarrError } from '../indexers/prowlarr';

const idNum = (v: string) => { const n = Number(v); if (!Number.isInteger(n)) throw badRequest('Invalid id'); return n; };
const csv = (v: unknown) => (typeof v === 'string' && v ? v.split(',') : undefined);
const parse = <T extends z.ZodTypeAny>(schema: T, body: unknown): z.infer<T> => { const r = schema.safeParse(body ?? {}); if (!r.success) throw badRequest(r.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '), r.error.issues); return r.data; };

export function registerRoutes(app: FastifyInstance, ctx: AppContext) {
  const A = '/api/v1';

  /* ---------------------------------------------------------------- system */
  app.get(`${A}/system/status`, async () => ({
    appName: 'Wrestlarr', version: process.env.WRESTLARR_VERSION ?? '0.1.0', apiVersion: 'v1', runtime: `node ${process.version}`, database: 'sqlite', startTime: startedAt, urlBase: ctx.config.urlBase,
    mode: getSetting(ctx, 'acquisition').mode,
  }));
  app.get(`${A}/system/health`, async () => systemHealth(ctx));
  app.get(`${A}/system/jobs`, async () => jobStats(ctx));
  app.post(`${A}/system/jobs/:kind`, async (req) => {
    const kind = (req.params as any).kind; if (!HANDLERS[kind]) throw notFound('Job kind');
    return enqueue(ctx, kind, (req.body as any) ?? {}, { idempotencyKey: kind + ':manual' });
  });
  app.get(`${A}/history`, async (req) => { const q = req.query as any; return listActivity(ctx, { limit: Number(q.limit ?? 50), offset: Number(q.offset ?? 0), type: q.type, entityType: q.entityType, entityId: q.entityId, level: q.level }); });

  /* ---------------------------------------------------------------- settings */
  app.get(`${A}/settings/:key`, async (req) => { const k = (req.params as any).key as SettingKey; if (!(k in DEFAULTS)) throw notFound('Setting'); return getSetting(ctx, k); });
  app.put(`${A}/settings/:key`, async (req) => {
    const k = (req.params as any).key as SettingKey; if (!(k in DEFAULTS)) throw notFound('Setting');
    const body = (req.body ?? {}) as Record<string, any>;
    if (k === 'naming') parse(z.object({ importMode: z.enum(['hardlink', 'copy', 'move']).optional(), folderFormat: z.string().min(1).optional(), fileFormat: z.string().min(1).optional(), minFileSizeMB: z.number().min(0).optional() }).passthrough(), body);
    if (k === 'acquisition') parse(z.object({ mode: z.enum(['native', 'external', 'hybrid']).optional(), defaultOwner: z.enum(['native', 'sonarr', 'radarr']).optional() }).passthrough(), body);
    const r = setSetting(ctx, k, body as any);
    if (k === 'acquisition') ev.refreshAllEventStatuses(ctx);
    return r;
  });

  /* ---------------------------------------------------------------- promotions */
  app.get(`${A}/promotions`, async (req) => promo.listPromotions(ctx, { includeRemoved: (req.query as any).includeRemoved === 'true' }));
  app.get(`${A}/promotions/lookup`, async (req) => promo.searchPromotions(ctx, String((req.query as any).term ?? '')));
  app.post(`${A}/promotions`, async (req, reply) => {
    const b = parse(z.object({ provider: z.string().optional(), externalId: z.string().optional(), manual: z.object({ name: z.string(), description: z.string().optional(), country: z.string().optional(), website: z.string().optional(), promotionType: z.string().optional(), aliases: z.array(z.string()).optional(), logoUrl: z.string().optional() }).optional(), monitoring: z.record(z.boolean()).optional(), profileId: z.string().nullable().optional(), discoverEvents: z.boolean().optional(), monitorFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional() }), req.body);
    const p = await promo.addPromotion(ctx, b as any); reply.code(201); return p;
  });
  app.get(`${A}/promotions/:id`, async (req) => promo.presentPromotion(ctx, promo.getPromotionRow(ctx, (req.params as any).id)));
  app.put(`${A}/promotions/:id`, async (req) => promo.updatePromotion(ctx, (req.params as any).id, (req.body ?? {}) as any));
  app.delete(`${A}/promotions/:id`, async (req) => promo.removePromotion(ctx, (req.params as any).id));
  app.get(`${A}/promotions/:id/monitoring`, async (req) => promo.getMonitoring(ctx, (req.params as any).id));
  app.put(`${A}/promotions/:id/monitoring`, async (req) => { const id = (req.params as any).id; promo.setMonitoring(ctx, id, parse(z.array(z.object({ contentType: z.enum(['ppv', 'weekly', 'house', 'tournament', 'special']), enabled: z.boolean().optional(), scope: z.enum(['all', 'selected']).optional(), selected: z.array(z.string()).optional(), profileId: z.string().nullable().optional(), acquisitionOwner: z.enum(['native', 'sonarr', 'radarr']).nullable().optional() })), req.body) as any); return promo.getMonitoring(ctx, id); });
  app.post(`${A}/promotions/:id/refresh`, async (req) => promo.refreshPromotionMetadata(ctx, (req.params as any).id));
  app.post(`${A}/promotions/:id/discover`, async (req) => promo.discoverEvents(ctx, (req.params as any).id));
  app.post(`${A}/promotions/:id/search-missing`, async (req) => {
    const id = (req.params as any).id; promo.getPromotionRow(ctx, id);
    const missing = ctx.db.all<any>("SELECT id FROM events WHERE promotion_id = ? AND acquisition_status IN ('missing','failed')", id);
    const results: Record<string, number> = {};
    for (const e of missing) { const r = await acq.autoSearchEvent(ctx, e.id, { force: true }); results[r.outcome] = (results[r.outcome] ?? 0) + 1; }
    return { searched: missing.length, results };
  });
  app.put(`${A}/programmes/:id`, async (req) => {
    const id = (req.params as any).id; const b = (req.body ?? {}) as any;
    if (!ctx.db.get('SELECT 1 FROM programmes WHERE id = ?', id)) throw notFound('Programme');
    ctx.db.run('UPDATE programmes SET monitored = COALESCE(?, monitored), name = COALESCE(?, name) WHERE id = ?', b.monitored === undefined ? null : b.monitored ? 1 : 0, b.name ?? null, id);
    return ctx.db.get('SELECT * FROM programmes WHERE id = ?', id);
  });

  /* ---------------------------------------------------------------- events */
  app.get(`${A}/events`, async (req) => { const q = req.query as any; return ev.queryEvents(ctx, { promotionId: q.promotionId, from: q.from, to: q.to, types: csv(q.types), statuses: csv(q.statuses), monitored: q.monitored === undefined ? undefined : q.monitored === 'true', search: q.search, limit: q.limit ? Number(q.limit) : 100, offset: q.offset ? Number(q.offset) : 0, order: q.order === 'desc' ? 'desc' : 'asc', includeUndated: q.includeUndated === 'true' }); });
  app.post(`${A}/events`, async (req, reply) => { const e = ev.createManualEvent(ctx, parse(z.object({ promotionId: z.string(), name: z.string().min(1) }).passthrough(), req.body) as any); reply.code(201); return e; });
  app.get(`${A}/events/:id`, async (req) => ev.presentEvent(ctx, ev.getEventRow(ctx, (req.params as any).id), { detail: true }));
  app.put(`${A}/events/:id`, async (req) => ev.updateEvent(ctx, (req.params as any).id, (req.body ?? {}) as any));
  app.post(`${A}/events/:id/unlock`, async (req) => { ev.unlockEventField(ctx, (req.params as any).id, String((req.body as any)?.field)); return { ok: true }; });
  app.post(`${A}/events/:id/merge`, async (req) => ev.mergeEvents(ctx, (req.params as any).id, String((req.body as any)?.dropEventId)));
  app.post(`${A}/events/:id/refresh`, async (req) => { const e = ev.getEventRow(ctx, (req.params as any).id); const s = await promo.discoverEvents(ctx, e.promotion_id); return { summary: s, event: ev.presentEvent(ctx, ev.getEventRow(ctx, e.id), { detail: true }) }; });
  app.get(`${A}/events/:id/queries`, async (req) => ({ queries: search.suggestEventQueries(ctx, (req.params as any).id) }));
  app.post(`${A}/events/:id/search`, async (req) => {
    const b = parse(z.object({ queries: z.array(z.string()).optional(), indexerIds: z.array(z.number()).optional() }), req.body);
    try { return await search.searchReleases(ctx, (req.params as any).id, { ...b, interactive: true }); }
    catch (e) { if (e instanceof search.SearchUnavailable) throw new HttpError(502, e.message, 'search_unavailable', { sources: e.sources }); throw e; }
  });
  app.post(`${A}/events/:id/auto-search`, async (req) => acq.autoSearchEvent(ctx, (req.params as any).id, { force: true }));
  app.post(`${A}/events/:id/retry`, async (req) => acq.autoSearchEvent(ctx, (req.params as any).id, { force: true }));
  app.post(`${A}/events/:id/grab`, async (req, reply) => { const b = parse(z.object({ releaseId: z.string(), clientId: z.number().optional(), forceMatch: z.boolean().optional() }), req.body); const r = await acq.grabRelease(ctx, (req.params as any).id, b.releaseId, { manual: true, clientId: b.clientId, forceMatch: b.forceMatch }); reply.code(201); return r; });
  app.post(`${A}/events/:id/match`, async (req) => { acq.overrideMatch(ctx, String((req.body as any)?.releaseId), (req.params as any).id); return { ok: true }; });
  app.post(`${A}/events/:id/cancel`, async (req) => { await acq.cancelAcquisition(ctx, (req.params as any).id); return { ok: true }; });
  app.get(`${A}/events/:id/diagnose`, async (req) => acq.diagnoseEvent(ctx, (req.params as any).id, { live: (req.query as any).live === 'true' }));
  app.get(`${A}/events/:id/history`, async (req) => { const id = (req.params as any).id; ev.getEventRow(ctx, id); return { attempts: ctx.db.all<any>('SELECT * FROM acquisition_attempts WHERE event_id = ? ORDER BY id DESC', id).map((a) => ({ ...a, rejections: parseJson(a.rejections, []) })), activity: listActivity(ctx, { entityType: 'event', entityId: id, limit: 100 }).records, downloads: dl.listDownloads(ctx, { eventId: id }), imports: ctx.db.all('SELECT * FROM import_history WHERE event_id = ? ORDER BY id DESC', id) }; });
  app.get(`${A}/events/:id/files`, async (req) => ctx.db.all<any>('SELECT * FROM media_files WHERE event_id = ? ORDER BY part', (req.params as any).id).map(presentFile));
  app.post(`${A}/events/:id/import`, async (req) => { const b = parse(z.object({ path: z.string().min(1), mode: z.enum(['hardlink', 'copy', 'move', 'existing']).optional(), part: z.number().int().optional(), replace: z.boolean().optional() }), req.body); return lib.manualImport(ctx, { eventId: (req.params as any).id, sourcePath: b.path, mode: b.mode, part: b.part, replace: b.replace }); });
  const setStatus = (status: string) => async (req: any) => { const id = req.params.id; const e = ev.getEventRow(ctx, id); ctx.db.run('UPDATE events SET acquisition_status = ?, updated_at = ? WHERE id = ?', status, now(), id); ctx.db.run("INSERT INTO activity_log (ts,level,type,entity_type,entity_id,message) VALUES (?,?,?,?,?,?)", now(), 'info', 'event.marked', 'event', id, `${e.name} marked ${status}`); return ev.presentEvent(ctx, ev.getEventRow(ctx, id), { detail: true }); };
  app.post(`${A}/events/:id/ignore`, setStatus('ignored'));
  app.post(`${A}/events/:id/not-wanted`, setStatus('not-wanted'));
  app.post(`${A}/events/:id/restore`, async (req) => { const id = (req.params as any).id; ctx.db.run("UPDATE events SET acquisition_status = 'missing' WHERE id = ? AND acquisition_status IN ('ignored','not-wanted')", id); ev.refreshEventStatus(ctx, id); return ev.presentEvent(ctx, ev.getEventRow(ctx, id), { detail: true }); });
  app.get(`${A}/events/:id/links/suggest`, async (req) => { const q = req.query as any; return ext.suggestLinks(ctx, (req.params as any).id, idNum(q.appId), q.term); });
  app.post(`${A}/events/:id/links`, async (req, reply) => { const b = parse(z.object({ applicationId: z.number(), externalType: z.string(), externalId: z.union([z.string(), z.number()]).transform(String), title: z.string().optional(), path: z.string().optional() }), req.body); ext.linkEvent(ctx, (req.params as any).id, b.applicationId, b); reply.code(201); return { ok: true }; });
  app.delete(`${A}/links/:id`, async (req) => { ext.unlinkEvent(ctx, idNum((req.params as any).id)); return { ok: true }; });
  app.post(`${A}/events/:id/handoff`, async (req) => ext.handoffEvent(ctx, (req.params as any).id, { appId: (req.body as any)?.applicationId }));

  /* ---------------------------------------------------------------- calendar / wanted / dashboard */
  app.get(`${A}/calendar`, async (req) => { const q = req.query as any; if (!q.start || !q.end) throw badRequest('start and end are required (YYYY-MM-DD)'); return ev.queryEvents(ctx, { from: q.start, to: q.end, promotionId: q.promotionId, types: csv(q.types), statuses: csv(q.statuses), limit: 1000, includeUndated: false }).records; });
  app.get(`${A}/calendar/tbd`, async () => ev.queryEvents(ctx, { limit: 200 }).records.filter((e) => !e.date && e.status !== 'cancelled'));
  app.get(`${A}/wanted`, async (req) => { const q = req.query as any; return acq.listWanted(ctx, { kind: q.kind, limit: Number(q.limit ?? 100), offset: Number(q.offset ?? 0) }); });
  app.get(`${A}/dashboard`, async () => dashboard(ctx));
  app.get(`${A}/search`, async (req) => {
    const term = String((req.query as any).term ?? '').trim(); if (!term) return { promotions: [], events: [] };
    return { promotions: promo.listPromotions(ctx).filter((p) => [p.name, ...p.aliases].some((n) => n.toLowerCase().includes(term.toLowerCase()))).slice(0, 8), events: ev.queryEvents(ctx, { search: term, limit: 12, order: 'desc' }).records };
  });

  /* ---------------------------------------------------------------- releases */
  app.get(`${A}/releases/:id`, async (req) => {
    const r = search.releaseRow(ctx, (req.params as any).id); if (!r) throw notFound('Release');
    return { ...r, parsed: parseRelease(r.title), matches: ctx.db.all<any>('SELECT m.*, e.name event_name FROM release_matches m JOIN events e ON e.id = m.event_id WHERE release_id = ? ORDER BY confidence DESC', r.id).map((m) => ({ ...m, signals: parseJson(m.signals, {}) })) };
  });
  app.post(`${A}/releases/parse`, async (req) => { const t = String((req.body as any)?.title ?? ''); if (!t) throw badRequest('title is required'); return parseRelease(t); });

  /* ---------------------------------------------------------------- profiles */
  app.get(`${A}/profiles`, async () => prof.listProfiles(ctx));
  app.post(`${A}/profiles`, async (req, reply) => { const b = req.body as any; const p = prof.createProfile(ctx, b?.name, b?.config); reply.code(201); return p; });
  app.get(`${A}/profiles/defaults`, async () => prof.getGlobalDefaults(ctx));
  app.put(`${A}/profiles/defaults`, async (req) => prof.setGlobalDefaults(ctx, (req.body ?? {}) as any));
  app.get(`${A}/profiles/:id`, async (req) => prof.getProfile(ctx, (req.params as any).id));
  app.put(`${A}/profiles/:id`, async (req) => prof.updateProfile(ctx, (req.params as any).id, (req.body ?? {}) as any));
  app.delete(`${A}/profiles/:id`, async (req) => { prof.deleteProfile(ctx, (req.params as any).id); return { ok: true }; });

  /* ---------------------------------------------------------------- downloads & clients */
  app.get(`${A}/downloads`, async (req) => dl.listDownloads(ctx, { active: (req.query as any).active === 'true', eventId: (req.query as any).eventId }));
  app.post(`${A}/downloads/:id/pause`, async (req) => { await dl.pauseDownload(ctx, (req.params as any).id); return { ok: true }; });
  app.post(`${A}/downloads/:id/resume`, async (req) => { await dl.resumeDownload(ctx, (req.params as any).id); return { ok: true }; });
  app.post(`${A}/downloads/:id/import`, async (req) => dl.importDownload(ctx, (req.params as any).id, { force: true }));
  app.delete(`${A}/downloads/:id`, async (req) => { await dl.removeDownload(ctx, (req.params as any).id, { deleteData: (req.query as any).deleteData === 'true' }); return { ok: true }; });
  app.get(`${A}/downloadclients/schema`, async () => CLIENT_DEFINITIONS);
  app.get(`${A}/downloadclients`, async () => integ.listClients(ctx));
  app.post(`${A}/downloadclients`, async (req, reply) => { const c = integ.saveClient(ctx, req.body as any); reply.code(201); return c; });
  app.post(`${A}/downloadclients/test`, async (req) => integ.testClient(ctx, req.body as any));
  app.put(`${A}/downloadclients/:id`, async (req) => integ.saveClient(ctx, { ...(req.body as any), id: idNum((req.params as any).id) }));
  app.delete(`${A}/downloadclients/:id`, async (req) => { integ.deleteClient(ctx, idNum((req.params as any).id)); return { ok: true }; });

  /* ---------------------------------------------------------------- indexers / prowlarr */
  app.get(`${A}/indexers`, async () => integ.listIndexers(ctx));
  app.post(`${A}/indexers`, async (req, reply) => { const i = integ.saveIndexer(ctx, req.body as any); reply.code(201); return i; });
  app.post(`${A}/indexers/test`, async (req) => integ.testIndexer(ctx, req.body as any));
  app.put(`${A}/indexers/:id`, async (req) => integ.saveIndexer(ctx, { ...(req.body as any), id: idNum((req.params as any).id) }));
  app.delete(`${A}/indexers/:id`, async (req) => { integ.deleteIndexer(ctx, idNum((req.params as any).id)); return { ok: true }; });
  app.get(`${A}/prowlarr/indexers`, async () => { const c = integ.prowlarrClient(ctx); if (!c) throw new HttpError(409, 'Prowlarr is not configured', 'not_configured'); try { return await c.indexers(); } catch (e) { throw new HttpError(502, (e as Error).message, 'prowlarr_unavailable'); } });
  app.get(`${A}/prowlarr/health`, async () => { const c = integ.prowlarrClient(ctx); if (!c) throw new HttpError(409, 'Prowlarr is not configured', 'not_configured'); try { return { status: await c.status(), health: await c.health() }; } catch (e) { throw new HttpError(502, (e as Error).message, 'prowlarr_unavailable'); } });
  app.post(`${A}/prowlarr/search`, async (req) => {   // free-form search, not tied to an event
    const b = parse(z.object({ query: z.string().min(1), indexerIds: z.array(z.number()).optional() }), req.body);
    const c = integ.prowlarrClient(ctx); if (!c) throw new HttpError(409, 'Prowlarr is not configured', 'not_configured');
    try { return (await c.search({ query: b.query, indexerIds: b.indexerIds })).map((r) => ({ ...r, parsed: parseRelease(r.title) })); } catch (e) { throw new HttpError(e instanceof ProwlarrError ? 502 : 500, (e as Error).message, 'prowlarr_unavailable'); }
  });

  /* ---------------------------------------------------------------- external apps */
  app.get(`${A}/externalapps`, async () => integ.listApps(ctx));
  app.post(`${A}/externalapps`, async (req, reply) => { const a = integ.saveApp(ctx, req.body as any); reply.code(201); return a; });
  app.post(`${A}/externalapps/test`, async (req) => ext.testApp(ctx, req.body as any));
  app.put(`${A}/externalapps/:id`, async (req) => integ.saveApp(ctx, { ...(req.body as any), id: idNum((req.params as any).id) }));
  app.delete(`${A}/externalapps/:id`, async (req) => { integ.deleteApp(ctx, idNum((req.params as any).id)); return { ok: true }; });

  /* ---------------------------------------------------------------- library */
  app.get(`${A}/rootfolders`, async () => lib.listRoots(ctx));
  app.post(`${A}/rootfolders`, async (req, reply) => { const b = parse(z.object({ path: z.string().min(1), name: z.string().optional() }), req.body); const r = lib.addRoot(ctx, b.path, b.name); reply.code(201); return r; });
  app.put(`${A}/rootfolders/:id`, async (req) => lib.updateRoot(ctx, idNum((req.params as any).id), (req.body ?? {}) as any));
  app.delete(`${A}/rootfolders/:id`, async (req) => lib.removeRoot(ctx, idNum((req.params as any).id)));
  app.get(`${A}/library/files`, async (req) => { const q = req.query as any; return ctx.db.all<any>(`SELECT m.*, e.name event_name, e.event_date, p.name promotion_name, p.id promotion_id FROM media_files m JOIN events e ON e.id = m.event_id JOIN promotions p ON p.id = e.promotion_id ${q.promotionId ? 'WHERE p.id = ?' : ''} ORDER BY m.imported_at DESC LIMIT ?`, ...(q.promotionId ? [q.promotionId] : []), Number(q.limit ?? 200)).map((f) => ({ ...presentFile(f), eventName: f.event_name, eventDate: f.event_date, promotionName: f.promotion_name, promotionId: f.promotion_id })); });
  app.get(`${A}/library/unmapped`, async () => lib.scanLibrary(ctx));
  app.get(`${A}/library/browse`, async (req) => lib.browse(String((req.query as any).path ?? '/')));
  app.post(`${A}/library/check`, async () => lib.checkMissingFiles(ctx));
  app.delete(`${A}/mediafiles/:id`, async (req) => {
    const id = (req.params as any).id; const f = ctx.db.get<any>('SELECT * FROM media_files WHERE id = ?', id); if (!f) throw notFound('File');
    if ((req.query as any).deleteFromDisk === 'true') { try { fs.unlinkSync(f.path); } catch { /* already gone */ } }
    ctx.db.run('DELETE FROM media_files WHERE id = ?', id); ev.refreshEventStatus(ctx, f.event_id); return { ok: true };
  });

  /* ---------------------------------------------------------------- notifications */
  app.get(`${A}/notifications/schema`, async () => ({ kinds: NOTIFICATION_KINDS, providers: Object.values(NOTIFIERS).map((p) => ({ type: p.type, label: p.label, fields: p.fields })) }));
  app.get(`${A}/notifications`, async () => listNotifications(ctx));
  app.post(`${A}/notifications`, async (req, reply) => { const n = saveNotification(ctx, req.body as any); reply.code(201); return n; });
  app.put(`${A}/notifications/:id`, async (req) => saveNotification(ctx, { ...(req.body as any), id: idNum((req.params as any).id) }));
  app.delete(`${A}/notifications/:id`, async (req) => { deleteNotification(ctx, idNum((req.params as any).id)); return { ok: true }; });
  app.post(`${A}/notifications/:id/test`, async (req) => { try { await testNotification(ctx, idNum((req.params as any).id)); return { ok: true }; } catch (e) { return { ok: false, message: (e as Error).message }; } });
}

const startedAt = new Date().toISOString();

function presentFile(f: any) { return { id: f.id, eventId: f.event_id, part: f.part, path: f.path, relativePath: f.relative_path, size: f.size, resolution: f.resolution, codec: f.codec, source: f.source, releaseGroup: f.release_group, importMode: f.import_mode, missing: !!f.missing, importedAt: f.imported_at }; }

export async function systemHealth(ctx: AppContext) {
  const out: { source: string; type: 'ok' | 'notice' | 'warning' | 'error'; message: string }[] = [];
  try { ctx.db.get('SELECT 1'); out.push({ source: 'Database', type: 'ok', message: 'Database is healthy' }); } catch (e) { out.push({ source: 'Database', type: 'error', message: (e as Error).message }); }
  const roots = lib.listRoots(ctx);
  if (!roots.length) out.push({ source: 'Root folders', type: 'warning', message: 'No root folder configured; completed downloads cannot be imported' });
  for (const r of roots) { if (!r.accessible) out.push({ source: 'Root folders', type: 'error', message: `${r.path} is not accessible` }); else if (r.freeSpace != null && r.freeSpace < 5 * 1024 ** 3) out.push({ source: 'Root folders', type: 'warning', message: `${r.path} has less than 5 GB free` }); }
  const checks: Promise<void>[] = [];
  const pc = integ.prowlarrClient(ctx);
  if (!pc && !ctx.db.get("SELECT 1 FROM indexer_integrations WHERE enabled = 1")) out.push({ source: 'Indexers', type: 'warning', message: 'No indexers configured; add Prowlarr to enable searching' });
  if (pc) checks.push(pc.status().then(async (s) => { const h = await pc.health().catch(() => []); out.push({ source: 'Prowlarr', type: 'ok', message: `Prowlarr ${s.version} reachable` }); for (const x of h.filter((i) => i.type === 'error' || i.type === 'warning').slice(0, 5)) out.push({ source: 'Prowlarr', type: x.type, message: x.message }); }).catch((e) => { out.push({ source: 'Prowlarr', type: 'error', message: (e as Error).message }); void ctx.notifier?.notify('integration.unavailable', 'Prowlarr unavailable', (e as Error).message); }));
  const clients = integ.listClients(ctx).filter((c) => c.enabled);
  if (!clients.length) out.push({ source: 'Download clients', type: 'warning', message: 'No download client configured' });
  for (const c of clients) checks.push((async () => { const raw = integ.rawClient(ctx, c.id); const r = await integ.adapterFor(ctx, { type: raw.type, category: raw.category, cfg: raw.cfg }).test().catch((e) => ({ ok: false, message: (e as Error).message })); out.push({ source: c.name, type: r.ok ? 'ok' : 'error', message: r.ok ? `Connected${(r as any).version ? ` (${(r as any).version})` : ''}` : (r as any).message }); })());
  for (const a of integ.listApps(ctx).filter((x) => x.enabled)) checks.push(ext.testApp(ctx, { id: a.id, kind: a.kind as any, config: a.config }).then((r) => { out.push({ source: a.name, type: r.ok ? 'ok' : 'error', message: r.message }); }));
  await Promise.all(checks);
  const stuck = ctx.db.get<any>("SELECT COUNT(*) n FROM downloads WHERE state = 'import-failed'")!.n;
  if (stuck) out.push({ source: 'Import', type: 'error', message: `${stuck} download(s) failed to import` });
  const dead = ctx.db.get<any>("SELECT COUNT(*) n FROM background_jobs WHERE status = 'dead' AND finished_at > datetime('now','-1 day')")!.n;
  if (dead) out.push({ source: 'Jobs', type: 'warning', message: `${dead} background job(s) exhausted their retries in the last 24h` });
  return out;
}

export function dashboard(ctx: AppContext) {
  const today = ctx.clock().toISOString().slice(0, 10);
  const num = (sql: string, ...p: any[]) => ctx.db.get<any>(sql, ...p)!.n as number;
  const roots = lib.listRoots(ctx);
  const upcoming = ev.queryEvents(ctx, { from: today, limit: 12, includeUndated: true, statuses: undefined }).records.filter((e) => e.status !== 'cancelled').slice(0, 12);
  const wanted = acq.listWanted(ctx, { limit: 8 });
  return {
    upcoming, wanted: { total: wanted.total, records: wanted.records, attention: wanted.records.filter((r) => r.needsAttention).length },
    recentlyAcquired: ctx.db.all<any>('SELECT m.id, m.size, m.resolution, m.source, m.imported_at, e.id event_id, e.name, e.event_date, e.poster_url, p.name promotion FROM media_files m JOIN events e ON e.id = m.event_id JOIN promotions p ON p.id = e.promotion_id ORDER BY m.imported_at DESC LIMIT 8')
      .map((r) => ({ fileId: r.id, eventId: r.event_id, name: r.name, promotion: r.promotion, date: r.event_date, posterUrl: r.poster_url, size: r.size, quality: [r.resolution ? `${r.resolution}p` : null, r.source].filter(Boolean).join(' '), importedAt: r.imported_at })),
    activity: listActivity(ctx, { limit: 15 }).records,
    downloads: dl.listDownloads(ctx, { active: true, limit: 10 }).filter((d) => ['queued', 'downloading', 'paused', 'completed', 'importing', 'import-failed'].includes(d.state)),
    statistics: {
      monitoredPromotions: num('SELECT COUNT(*) n FROM promotions WHERE removed_at IS NULL AND monitored = 1'),
      upcomingEvents: num("SELECT COUNT(*) n FROM events e JOIN promotions p ON p.id=e.promotion_id WHERE p.removed_at IS NULL AND e.status != 'cancelled' AND (e.event_date >= ? OR e.event_date IS NULL)", today),
      acquiredEvents: num("SELECT COUNT(*) n FROM events WHERE acquisition_status = 'acquired'"),
      missingEvents: num("SELECT COUNT(*) n FROM events WHERE acquisition_status = 'missing'"),
      activeDownloads: num("SELECT COUNT(*) n FROM downloads WHERE state IN ('queued','downloading','paused')"),
      failedAcquisitions: num("SELECT COUNT(*) n FROM events WHERE acquisition_status = 'failed'"),
      librarySizeBytes: num('SELECT COALESCE(SUM(size),0) n FROM media_files WHERE missing = 0'),
      libraryFiles: num('SELECT COUNT(*) n FROM media_files WHERE missing = 0'),
      freeSpaceBytes: roots.reduce((a, r) => a + (r.freeSpace ?? 0), 0),
    },
  };
}
