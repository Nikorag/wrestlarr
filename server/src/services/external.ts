import { now, parseJson } from '../core/db';
import { ArrClient, ArrError } from '../external/arr-client';
import type { AppContext } from './context';
import { logActivity } from './activity';
import { nextSearchAt, openAcquisition, recordAttempt, resolveOwner } from './acquisition';
import { HttpError, badRequest, conflict } from './errors';
import { eventMatchView, getEventRow, nameSimilarity, refreshEventStatus, searchableAfter } from './events';
import { APP_SECRETS, rawApp } from './integrations';
import { applyPathMappings, importPath } from './library';
import { searchReleases } from './search';
import { getSetting } from './settings';
import { parseRelease } from '../parser/release-parser';
import { uuid } from '../core/db';

export function arrClient(ctx: AppContext, app: any): ArrClient {
  const cfg = app.cfg ?? ctx.secrets.open(parseJson<any>(app.config, {}), APP_SECRETS);
  return new ArrClient(app.kind, { url: cfg.url, apiKey: cfg.apiKey, authUsername: cfg.authUsername, authPassword: cfg.authPassword }, ctx.fetch);
}
const enabledApp = (ctx: AppContext, kind: 'sonarr' | 'radarr') => {
  const r = ctx.db.get<any>('SELECT * FROM external_applications WHERE kind = ? AND enabled = 1 ORDER BY id LIMIT 1', kind);
  return r ? { ...r, cfg: ctx.secrets.open(parseJson<any>(r.config, {}), APP_SECRETS) } : null;
};

export async function testApp(ctx: AppContext, input: { id?: number; kind: 'sonarr' | 'radarr'; config: Record<string, any> }) {
  const prev = input.id ? parseJson<any>(ctx.db.get<any>('SELECT config FROM external_applications WHERE id = ?', input.id)?.config, {}) : undefined;
  const cfg = ctx.secrets.open(ctx.secrets.seal(input.config, APP_SECRETS, prev), APP_SECRETS);
  try { const s = await new ArrClient(input.kind, cfg as any, ctx.fetch).status(); return { ok: true, message: `Connected to ${s.appName ?? input.kind} ${s.version}` }; }
  catch (e) { return { ok: false, message: (e as Error).message }; }
}

/** External library items (movies for Radarr, series for Sonarr) with similarity to the event, for linking in the UI. */
export async function suggestLinks(ctx: AppContext, eventId: string, appId: number, term?: string) {
  const app = rawApp(ctx, appId); const ev = getEventRow(ctx, eventId); const c = arrClient(ctx, app);
  const promo = eventMatchView(ctx, ev).promotionNames;
  const items = app.kind === 'radarr' ? (await c.movies()).map((m) => ({ externalType: 'movie', externalId: String(m.id), title: `${m.title}${m.year ? ` (${m.year})` : ''}`, hasFile: !!m.hasFile, path: m.path }))
    : (await c.allSeries()).map((s) => ({ externalType: 'series', externalId: String(s.id), title: s.title, hasFile: (s.statistics?.episodeFileCount ?? 0) > 0, path: s.path }));
  const q = term?.toLowerCase();
  return items.filter((i) => !q || i.title.toLowerCase().includes(q)).map((i) => ({ ...i, similarity: Math.round(nameSimilarity(ev.name, i.title, promo) * 100) / 100 })).sort((a, b) => b.similarity - a.similarity).slice(0, 50);
}

export function linkEvent(ctx: AppContext, eventId: string, appId: number, link: { externalType: string; externalId: string; title?: string; path?: string }) {
  const app = rawApp(ctx, appId); getEventRow(ctx, eventId);
  if (!['movie', 'series', 'episode'].includes(link.externalType)) throw badRequest('externalType must be movie, series or episode');
  if ((app.kind === 'radarr') !== (link.externalType === 'movie')) throw badRequest(`${app.kind} items are ${app.kind === 'radarr' ? 'movies' : 'series'}`);
  ctx.db.run(`INSERT INTO external_media_mappings (event_id,application_id,application_kind,external_type,external_id,external_title,external_path,status,last_synced_at) VALUES (?,?,?,?,?,?,?,'linked',?)
    ON CONFLICT(event_id, application_kind, external_type, external_id) DO UPDATE SET application_id=excluded.application_id, external_title=excluded.external_title, external_path=excluded.external_path, status='linked'`,
    eventId, appId, app.kind, link.externalType, String(link.externalId), link.title ?? null, link.path ?? null, now());
  logActivity(ctx, { type: 'external.linked', entityType: 'event', entityId: eventId, message: `Linked to ${app.name} ${link.externalType} ${link.title ?? link.externalId}` });
}
export function unlinkEvent(ctx: AppContext, mappingId: number) {
  const m = ctx.db.get<any>('SELECT * FROM external_media_mappings WHERE id = ?', mappingId);
  if (!m) return;
  if (m.status === 'handed-off' || m.status === 'downloading') throw conflict('This mapping has an acquisition in progress');
  ctx.db.run('DELETE FROM external_media_mappings WHERE id = ?', mappingId);
}

async function resolveEpisode(ctx: AppContext, app: any, ev: any, seriesId: string): Promise<{ episodeId: number } | null> {
  if (!ev.event_date) return null;
  const eps = await arrClient(ctx, app).episodes(seriesId);
  const target = Date.parse(ev.event_date);
  const hit = eps.map((e) => ({ e, d: Math.abs(Date.parse((e.airDateUtc ?? e.airDate ?? '').slice(0, 10)) - target) / 86400000 })).filter((x) => Number.isFinite(x.d) && x.d <= 1).sort((a, b) => a.d - b.d)[0];
  return hit ? { episodeId: hit.e.id } : null;
}

/** Hand an event to its owning external application. Never runs while any acquisition is open for the event. */
export async function handoffEvent(ctx: AppContext, eventId: string, opts: { appId?: number; owner?: 'sonarr' | 'radarr' } = {}) {
  const ev = getEventRow(ctx, eventId);
  const owner = opts.owner ?? (opts.appId ? rawApp(ctx, opts.appId).kind : resolveOwner(ctx, ev));
  if (owner !== 'sonarr' && owner !== 'radarr') throw badRequest('This event is owned by Wrestlarr (native); change the owner to hand it off');
  const open = openAcquisition(ctx, eventId);
  if (open) throw conflict(`An acquisition is already in progress for this event (${open.state}, owner ${open.owner})`);
  const app = opts.appId ? rawApp(ctx, opts.appId) : enabledApp(ctx, owner);
  if (!app) throw new HttpError(409, `No enabled ${owner} integration is configured`, 'no_integration');
  const fail = (code: 'no_download_client' | 'client_unavailable' | 'unmatched', message: string, action: string) => {
    recordAttempt(ctx, { eventId, owner, kind: 'handoff', status: 'failed', message, rejections: [{ code, message, action }] });
    void ctx.notifier?.notify('intervention.required', 'Manual action needed', `${ev.name}: ${message}`, { eventId });
    return new HttpError(409, message, 'handoff_failed', { action });
  };
  const client = arrClient(ctx, app);
  const mapping = ctx.db.get<any>("SELECT * FROM external_media_mappings WHERE event_id = ? AND application_kind = ? AND status != 'orphaned' ORDER BY (external_type='episode') DESC, id LIMIT 1", eventId, owner);
  if (!mapping) throw fail('unmatched', `Not linked to a ${owner === 'radarr' ? 'Radarr movie' : 'Sonarr series'} yet`, `Open the event → "Link to ${owner}" and choose the matching item.`);

  let externalId = mapping.external_id; let externalType = mapping.external_type;
  try {
    if (owner === 'sonarr' && externalType === 'series') {
      const ep = await resolveEpisode(ctx, app, ev, externalId);
      if (!ep) throw fail('unmatched', `No Sonarr episode within a day of ${ev.event_date ?? 'the event date'} in the linked series`, 'Refresh the series in Sonarr, or link the correct series.');
      ctx.db.run(`INSERT OR IGNORE INTO external_media_mappings (event_id,application_id,application_kind,external_type,external_id,external_title,status,last_synced_at) VALUES (?,?,?,?,?,?,'linked',?)`, eventId, app.id, owner, 'episode', String(ep.episodeId), mapping.external_title, now());
      externalId = String(ep.episodeId); externalType = 'episode';
    }
    const method = getSetting(ctx, 'acquisition').handoffMethod;
    let note = '';
    let releaseId: string | null = null;
    if (method === 'push') {
      const res = await searchReleases(ctx, eventId, { interactive: false });
      const best = res.results.find((r) => r.autoGrabbable);
      if (!best) throw fail('unmatched', `No acceptable release found to push to ${owner} (${res.results.length} candidate(s))`, 'Use manual search, or switch the hand-off method to "search" in Settings → Integrations.');
      const row = ctx.db.get<any>('SELECT * FROM releases WHERE id = ?', best.id);
      await client.pushRelease({ title: row.title, downloadUrl: row.download_url, magnetUrl: row.magnet_url, protocol: row.protocol, publishDate: row.publish_date, indexer: row.indexer });
      releaseId = best.id; note = `pushed release "${row.title}"`;
    } else {
      await client.command(owner === 'radarr' ? { name: 'MoviesSearch', movieIds: [Number(externalId)] } : { name: 'EpisodeSearch', episodeIds: [Number(externalId)] });
      note = `asked ${owner} to search`;
    }
    const acqId = uuid();
    try { ctx.db.run('INSERT INTO acquisitions (id,event_id,state,owner,release_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?)', acqId, eventId, 'handed-off', owner, releaseId, now(), now()); }
    catch (e) { if (/UNIQUE/i.test((e as Error).message)) throw conflict('An acquisition is already in progress for this event'); throw e; }
    ctx.db.run("UPDATE external_media_mappings SET status='handed-off', last_synced_at=? WHERE event_id=? AND application_kind=? AND external_id=?", now(), eventId, owner, externalId);
    recordAttempt(ctx, { acquisitionId: acqId, eventId, owner, kind: 'handoff', status: 'ok', releaseId, message: `${app.name}: ${note}` });
    logActivity(ctx, { type: 'external.handoff', entityType: 'event', entityId: eventId, message: `Handed ${ev.name} to ${app.name}: ${note}` });
    refreshEventStatus(ctx, eventId);
    return { acquisitionId: acqId, owner, application: app.name, note };
  } catch (e) {
    if (e instanceof HttpError) throw e;
    const msg = (e as Error).message;
    recordAttempt(ctx, { eventId, owner, kind: 'handoff', status: 'failed', message: msg, rejections: [{ code: 'client_unavailable', message: msg, action: `Check ${app.name} (Settings → Integrations → Test).` }] });
    logActivity(ctx, { type: 'external.failed', level: 'warn', entityType: 'event', entityId: eventId, message: `Hand-off to ${app.name} failed: ${msg}` });
    if (e instanceof ArrError && !e.status) void ctx.notifier?.notify('integration.unavailable', `${app.name} unavailable`, msg);
    throw new HttpError(502, msg, 'external_unavailable');
  }
}

/** Scheduler entry: hand over events whose owner is an external app and which are due for acquisition. */
export async function handoffDue(ctx: AppContext) {
  let handed = 0;
  for (const ev of ctx.db.all<any>("SELECT * FROM events WHERE acquisition_status IN ('missing','failed')")) {
    const owner = resolveOwner(ctx, ev);
    if (owner === 'native') continue;
    const due = nextSearchAt(ctx, ev);
    if (!due || due.getTime() > ctx.clock().getTime()) continue;
    if (!ctx.db.get("SELECT 1 FROM external_media_mappings WHERE event_id = ? AND application_kind = ? AND status != 'orphaned'", ev.id, owner)) {
      // not linked yet: record once per backoff window so the Wanted queue shows why
      // 'pending' attempts are informational: they don't count towards retry backoff, so linking later hands off immediately.
      const last = ctx.db.get<any>('SELECT status, message FROM acquisition_attempts WHERE event_id = ? ORDER BY id DESC LIMIT 1', ev.id);
      if (!(last?.status === 'pending' && last.message === `Waiting for a ${owner} link`))
        recordAttempt(ctx, { eventId: ev.id, owner, kind: 'handoff', status: 'pending', message: `Waiting for a ${owner} link`, rejections: [{ code: 'unmatched', message: `Not linked to a ${owner} item`, action: `Link the event to its ${owner} entry.` }] });
      continue;
    }
    try { await handoffEvent(ctx, ev.id, { owner }); handed++; } catch (e) { ctx.log.warn('handoff failed', { event: ev.name, error: (e as Error).message }); }
  }
  return { handed };
}

/** Poll external apps for the state of handed-off events and associate completed files with the original event. */
export async function syncExternal(ctx: AppContext) {
  const out = { checked: 0, completed: 0, timedOut: 0, unreachable: [] as string[] };
  const open = ctx.db.all<any>("SELECT * FROM acquisitions WHERE state = 'handed-off'");
  const settings = getSetting(ctx, 'acquisition');
  const down = new Set<string>();
  for (const a of open) {
    out.checked++;
    const app = enabledApp(ctx, a.owner);
    if (!app) continue;
    if (down.has(app.name)) continue;
    const client = arrClient(ctx, app);
    const mappings = ctx.db.all<any>("SELECT * FROM external_media_mappings WHERE event_id = ? AND application_kind = ? AND status IN ('handed-off','downloading','linked')", a.event_id, a.owner);
    const target = mappings.find((m) => m.external_type === 'episode') ?? mappings.find((m) => m.external_type === 'movie') ?? mappings[0];
    if (!target) continue;
    try {
      let file: { path: string; size?: number; resolution?: number } | null = null;
      if (a.owner === 'radarr') {
        const m = await client.movie(target.external_id);
        if (m.hasFile && m.movieFile?.path) file = { path: m.movieFile.path, size: m.movieFile.size, resolution: m.movieFile.quality?.quality?.resolution };
      } else {
        const e = await client.episode(target.external_id);
        if (e.hasFile && e.episodeFileId) { const f = await client.episodeFile(e.episodeFileId); file = { path: f.path, size: f.size, resolution: f.quality?.quality?.resolution }; }
      }
      if (file) {
        const local = applyPathMappings(file.path, (app.cfg as any).pathMappings);
        const mode = settings.importExternalFiles === 'import' ? undefined : ('existing' as const);
        try {
          const res = importPath(ctx, a.event_id, local, { mode, parsedHint: parseRelease(file.path.split('/').pop() ?? '') });
          ctx.db.run("UPDATE acquisitions SET state='imported', closed_at=?, updated_at=? WHERE id=?", now(), now(), a.id);
          ctx.db.run("UPDATE external_media_mappings SET status='imported', external_path=?, last_synced_at=? WHERE id=?", file.path, now(), target.id);
          recordAttempt(ctx, { acquisitionId: a.id, eventId: a.event_id, owner: a.owner, kind: 'import', status: 'ok', message: `${app.name} completed: ${file.path}` });
          logActivity(ctx, { type: 'external.completed', entityType: 'event', entityId: a.event_id, message: `${app.name} finished ${getEventRow(ctx, a.event_id).name}; file linked to the Wrestlarr event`, data: { files: res.imported, skipped: res.skipped } });
          void ctx.notifier?.notify('acquisition.completed', 'Event acquired', `${getEventRow(ctx, a.event_id).name} (via ${app.name})`, { eventId: a.event_id });
          out.completed++;
        } catch (e) {
          recordAttempt(ctx, { acquisitionId: a.id, eventId: a.event_id, owner: a.owner, kind: 'import', status: 'failed', message: (e as Error).message, rejections: [{ code: 'import_failed', message: (e as Error).message, action: `Add a path mapping for ${app.name} so Wrestlarr can see ${file.path}.` }] });
          ctx.db.run("UPDATE external_media_mappings SET status='error', last_synced_at=? WHERE id=?", now(), target.id);
          void ctx.notifier?.notify('import.failed', 'Could not link external file', `${getEventRow(ctx, a.event_id).name}: ${(e as Error).message}`, { eventId: a.event_id });
        }
        refreshEventStatus(ctx, a.event_id);
        continue;
      }
      const q = await client.queue();
      const inQueue = q.records.some((r) => String(a.owner === 'radarr' ? r.movieId : r.episodeId) === String(target.external_id));
      ctx.db.run('UPDATE external_media_mappings SET status=?, last_synced_at=? WHERE id=?', inQueue ? 'downloading' : 'handed-off', now(), target.id);
      if (Date.now() - Date.parse(a.created_at) > settings.handoffTimeoutDays * 86400000 && !inQueue) {
        ctx.db.run("UPDATE acquisitions SET state='failed', closed_at=?, updated_at=? WHERE id=?", now(), now(), a.id);
        recordAttempt(ctx, { acquisitionId: a.id, eventId: a.event_id, owner: a.owner, kind: 'handoff', status: 'failed', message: `${app.name} produced no file in ${settings.handoffTimeoutDays} days`, rejections: [{ code: 'no_results', message: `${app.name} found nothing within ${settings.handoffTimeoutDays} days`, action: 'Check the event in the external app, or switch ownership to Native.' }] });
        void ctx.notifier?.notify('intervention.required', 'External acquisition stalled', getEventRow(ctx, a.event_id).name, { eventId: a.event_id });
        refreshEventStatus(ctx, a.event_id); out.timedOut++;
      }
    } catch (e) {
      down.add(app.name); out.unreachable.push(app.name);
      logActivity(ctx, { type: 'external.unavailable', level: 'warn', message: `${app.name} unreachable during sync: ${(e as Error).message}` });
      void ctx.notifier?.notify('integration.unavailable', `${app.name} unavailable`, (e as Error).message);
    }
  }
  return out;
}
void searchableAfter;
