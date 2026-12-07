import { j, now, parseJson, uuid } from '../core/db';
import type { AcquisitionOwner, Rejection } from '../domain/types';
import { infoHashFromMagnet, infoHashFromTorrent } from '../downloadclients';
import type { AppContext } from './context';
import { logActivity } from './activity';
import { HttpError, conflict, notFound } from './errors';
import { getEventRow, isEventMonitored, refreshEventStatus, searchableAfter } from './events';
import { adapterFor, listClients, pickClient, prowlarrClient } from './integrations';
import { resolveProfile } from './profiles';
import { SearchUnavailable, existingBestQuality, releaseRow, searchReleases, type ReleaseView } from './search';
import { getSetting } from './settings';
import { isUpgrade } from '../quality/profile';
import { parseRelease } from '../parser/release-parser';

const OPEN_STATES = ['searching', 'grabbed', 'downloading', 'importing', 'handed-off'];

/** Who is responsible for acquiring this event? event → promotion content-type → promotion → global. */
export function resolveOwner(ctx: AppContext, ev: any): 'native' | 'sonarr' | 'radarr' {
  const content = ({ ppv: 'ppv', weekly_tv: 'weekly', house_show: 'house', tournament: 'tournament', special: 'special' } as any)[ev.event_type] ?? 'special';
  const cfg = ctx.db.get<any>('SELECT acquisition_owner FROM promotion_monitoring_configs WHERE promotion_id = ? AND content_type = ?', ev.promotion_id, content);
  const promo = ctx.db.get<any>('SELECT acquisition_owner FROM promotions WHERE id = ?', ev.promotion_id);
  const acq = getSetting(ctx, 'acquisition');
  const pick = ev.acquisition_owner ?? cfg?.acquisition_owner ?? promo?.acquisition_owner ?? null;
  const owner = (pick ?? (acq.mode === 'external' ? acq.defaultOwner : 'native')) as string;
  if (acq.mode === 'native') return 'native';             // native mode: external integrations never own acquisition
  return (['native', 'sonarr', 'radarr'].includes(owner) ? owner : 'native') as 'native' | 'sonarr' | 'radarr';
}

export function openAcquisition(ctx: AppContext, eventId: string) {
  return ctx.db.get<any>(`SELECT * FROM acquisitions WHERE event_id = ? AND state IN (${OPEN_STATES.map(() => '?').join(',')})`, eventId, ...OPEN_STATES);
}

export function recordAttempt(ctx: AppContext, a: { acquisitionId?: string | null; eventId: string; owner: AcquisitionOwner; kind: string; status: string; releaseId?: string | null; downloadId?: string | null; rejections?: Rejection[] | object[]; message?: string }) {
  ctx.db.run('INSERT INTO acquisition_attempts (acquisition_id,event_id,owner,kind,release_id,download_id,status,rejections,message,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
    a.acquisitionId ?? null, a.eventId, a.owner, a.kind, a.releaseId ?? null, a.downloadId ?? null, a.status, a.rejections ? j(a.rejections) : null, a.message ?? null, ctx.clock().toISOString());
}

async function fetchPayload(ctx: AppContext, url: string): Promise<{ file?: Uint8Array; magnet?: string }> {
  const res = await ctx.fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(30000) });
  if (res.status >= 300 && res.status < 400) {
    const loc = res.headers.get('location') ?? '';
    if (loc.startsWith('magnet:')) return { magnet: loc };
    if (loc) return fetchPayload(ctx, new URL(loc, url).toString());
  }
  if (!res.ok) throw new Error(`Release download link returned HTTP ${res.status}`);
  const buf = new Uint8Array(await res.arrayBuffer());
  if (buf.length === 0) throw new Error('Release download link returned an empty file');
  if (buf[0] === 0x3c) throw new Error('Release download link returned HTML instead of a torrent/NZB file (login or rate-limit page?)');
  return { file: buf };
}

export interface GrabOptions { clientId?: number; manual?: boolean; forceMatch?: boolean; upgrade?: boolean; reason?: string }

/**
 * Send one release to a download client and bind it to an event.
 * Guarantees: at most one open acquisition per event (DB-enforced), no second download of the same
 * torrent hash, and no native grab while an external application owns an open acquisition.
 */
export async function grabRelease(ctx: AppContext, eventId: string, releaseId: string, opts: GrabOptions = {}) {
  const ev = getEventRow(ctx, eventId);
  const rel = releaseRow(ctx, releaseId);
  if (!rel) throw notFound('Release');
  if (!rel.download_url && !rel.magnet_url) throw new HttpError(422, 'This release has no download link', 'not_downloadable');
  const profile = resolveProfile(ctx, ev);
  const owner = resolveOwner(ctx, ev);
  const acqOwner: AcquisitionOwner = opts.manual ? 'manual' : 'native';

  if (!opts.manual && owner !== 'native') throw conflict(`${owner} is responsible for this event; Wrestlarr will not download it natively`, { owner });
  const open = openAcquisition(ctx, eventId);
  if (open) throw conflict(`An acquisition is already in progress for this event (${open.state}, owner ${open.owner})`, { acquisitionId: open.id, owner: open.owner });

  const client = pickClient(ctx, rel.protocol, opts.clientId ? opts.clientId : profile.config.preferredClientId);
  if (opts.clientId && client && client.id !== opts.clientId) throw new HttpError(409, 'The chosen download client is not available for this protocol', 'no_download_client');
  if (!client) {
    recordAttempt(ctx, { eventId, owner: acqOwner, kind: 'grab', status: 'failed', releaseId, message: `No enabled ${rel.protocol} download client`, rejections: [{ code: 'no_download_client', message: `No enabled ${rel.protocol} download client is configured`, action: 'Add a download client under Settings → Download Clients.' }] });
    throw new HttpError(409, `No enabled ${rel.protocol} download client is configured`, 'no_download_client');
  }
  const existingHash = rel.info_hash ? ctx.db.get<any>("SELECT d.id, d.event_id FROM downloads d WHERE d.client_item_id = ? AND d.state NOT IN ('removed','failed')", rel.info_hash) : null;
  if (existingHash) throw conflict('This release is already being downloaded', { downloadId: existingHash.id });

  const acquisitionId = uuid();
  try {
    ctx.db.run('INSERT INTO acquisitions (id,event_id,state,owner,profile_id,release_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)', acquisitionId, eventId, 'grabbed', acqOwner, profile.id, releaseId, now(), now());
  } catch (e) {
    if (/UNIQUE/i.test((e as Error).message)) throw conflict('An acquisition is already in progress for this event');
    throw e;
  }

  const adapter = adapterFor(ctx, client);
  let itemId: string;
  try {
    const req: any = { title: rel.title, category: client.category, infoHash: rel.info_hash ?? undefined };
    // Prowlarr sometimes puts an http(s) proxy link in magnetUrl. Only a real magnet: URI may be handed to the client as-is;
    // anything else is fetched here, so the client never has to reach (or be allowed through a VPN to) the indexer/Prowlarr itself.
    if (rel.magnet_url?.startsWith('magnet:')) req.magnetUrl = rel.magnet_url;
    else {
      const p = await fetchPayload(ctx, rel.download_url || rel.magnet_url);
      if (p.magnet) req.magnetUrl = p.magnet;
      else {
        req.file = p.file;
        if (rel.protocol === 'torrent' && p.file) { try { req.infoHash = infoHashFromTorrent(p.file); } catch { /* adapter derives */ } }
      }
    }
    if (req.magnetUrl && !req.infoHash) { try { req.infoHash = infoHashFromMagnet(req.magnetUrl); } catch { /* ignore */ } }
    itemId = await adapter.add(req);
  } catch (e) {
    const msg = (e as Error).message;
    ctx.db.run("UPDATE acquisitions SET state='failed', closed_at=?, updated_at=? WHERE id=?", now(), now(), acquisitionId);
    recordAttempt(ctx, { acquisitionId, eventId, owner: acqOwner, kind: 'grab', status: 'failed', releaseId, message: msg, rejections: [{ code: 'client_unavailable', message: msg, action: `Check that ${client.name} is running and reachable (Settings → Download Clients → Test).` }] });
    logActivity(ctx, { type: 'download.failed', level: 'error', entityType: 'event', entityId: eventId, message: `Could not send "${rel.title}" to ${client.name}: ${msg}` });
    refreshEventStatus(ctx, eventId);
    void ctx.notifier?.notify('acquisition.failed', 'Download could not be started', `${ev.name}: ${msg}`, { eventId });
    throw new HttpError(502, `Download client error: ${msg}`, 'client_unavailable');
  }

  const downloadId = uuid();
  ctx.db.tx(() => {
    ctx.db.run('INSERT INTO downloads (id,event_id,acquisition_id,release_id,client_id,client_name,client_item_id,title,protocol,state,progress,size,added_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      downloadId, eventId, acquisitionId, releaseId, client.id, client.name, itemId, rel.title, rel.protocol, 'queued', 0, rel.size ?? null, now(), now());
    ctx.db.run("UPDATE acquisitions SET state='downloading', updated_at=? WHERE id=?", now(), acquisitionId);
    if (opts.manual || opts.forceMatch) ctx.db.run(`INSERT INTO release_matches (release_id,event_id,confidence,signals,decision,overridden_by,created_at) VALUES (?,?,1,'{}','manual','user',?)
      ON CONFLICT(release_id,event_id) DO UPDATE SET decision='manual', overridden_by='user', confidence=MAX(confidence, 1)`, releaseId, eventId, now());
    recordAttempt(ctx, { acquisitionId, eventId, owner: acqOwner, kind: opts.upgrade ? 'upgrade' : 'grab', status: 'ok', releaseId, downloadId, message: `Sent to ${client.name}${opts.reason ? ` (${opts.reason})` : ''}` });
  });
  logActivity(ctx, { type: 'download.grabbed', entityType: 'event', entityId: eventId, message: `Grabbed "${rel.title}" from ${rel.indexer} → ${client.name}${opts.manual ? ' (manual)' : ''}`, data: { releaseId, downloadId, clientId: client.id } });
  refreshEventStatus(ctx, eventId);
  return { acquisitionId, downloadId, clientId: client.id, clientName: client.name, clientItemId: itemId };
}

/** Human override of a release↔event association. */
export function overrideMatch(ctx: AppContext, releaseId: string, eventId: string) {
  getEventRow(ctx, eventId);
  if (!releaseRow(ctx, releaseId)) throw notFound('Release');
  ctx.db.run(`INSERT INTO release_matches (release_id,event_id,confidence,signals,decision,overridden_by,created_at) VALUES (?,?,1,'{}','manual','user',?)
    ON CONFLICT(release_id,event_id) DO UPDATE SET decision='manual', overridden_by='user'`, releaseId, eventId, now());
  logActivity(ctx, { type: 'release.matched', entityType: 'event', entityId: eventId, message: `Release manually matched to event: ${releaseRow(ctx, releaseId).title}` });
}

function aggregate(views: ReleaseView[]): Rejection[] {
  const byCode = new Map<string, { count: number; first: Rejection }>();
  for (const v of views) for (const r of v.rejections) { const cur = byCode.get(r.code); if (cur) cur.count++; else byCode.set(r.code, { count: 1, first: r }); }
  return [...byCode.entries()].sort((a, b) => b[1].count - a[1].count).map(([code, x]) => ({ code: code as Rejection['code'], message: `${x.count} release(s): ${x.first.message}`, detail: { count: x.count, ...(x.first.detail ?? {}) }, action: x.first.action }));
}

export type AutoSearchOutcome = { outcome: 'grabbed' | 'no-results' | 'rejected' | 'ambiguous' | 'unavailable' | 'skipped'; detail?: string; downloadId?: string };

export async function autoSearchEvent(ctx: AppContext, eventId: string, opts: { upgrade?: boolean; force?: boolean } = {}): Promise<AutoSearchOutcome> {
  const ev = getEventRow(ctx, eventId);
  if (!opts.force && !isEventMonitored(ctx, ev)) return { outcome: 'skipped', detail: 'not monitored' };
  if (ev.acquisition_status === 'ignored' || ev.acquisition_status === 'not-wanted' || ev.status === 'cancelled') return { outcome: 'skipped', detail: ev.acquisition_status };
  const owner = resolveOwner(ctx, ev);
  if (owner !== 'native') return { outcome: 'skipped', detail: `handled by ${owner}` };
  if (openAcquisition(ctx, eventId)) return { outcome: 'skipped', detail: 'acquisition in progress' };
  const after = searchableAfter(ctx, ev);
  if (!opts.force && (!after || after.getTime() > ctx.clock().getTime())) return { outcome: 'skipped', detail: 'not yet released' };

  const profile = resolveProfile(ctx, ev);
  let res;
  try { res = await searchReleases(ctx, eventId, { upgrade: opts.upgrade }); }
  catch (e) {
    const msg = (e as Error).message;
    const noIdx = e instanceof SearchUnavailable && /No indexers are configured/.test(msg);
    recordAttempt(ctx, { eventId, owner: 'native', kind: 'search', status: 'failed', message: msg, rejections: [{ code: noIdx ? 'no_indexers' : 'no_results', message: msg, action: noIdx ? 'Configure Prowlarr or an indexer.' : 'Check that Prowlarr is reachable (Settings → Indexers → Test).' }] });
    logActivity(ctx, { type: 'search.failed', level: 'warn', entityType: 'event', entityId: eventId, message: `Search failed for ${ev.name}: ${msg}` });
    if (!noIdx) void ctx.notifier?.notify('integration.unavailable', 'Indexer search unavailable', msg);
    return { outcome: 'unavailable', detail: msg };
  }

  const existing = existingBestQuality(ctx, eventId);
  let usable = res.results.filter((r) => r.autoGrabbable);
  if (opts.upgrade && existing) usable = usable.filter((r) => isUpgrade(existing, { resolution: r.resolution ?? undefined, source: r.source ?? undefined }, profile.config).upgrade);
  logActivity(ctx, { type: 'search', entityType: 'event', entityId: eventId, message: `Searched ${res.queries.length} quer${res.queries.length === 1 ? 'y' : 'ies'} for ${ev.name}: ${res.results.length} result(s), ${usable.length} acceptable`, data: { queries: res.queries, sources: res.sources } });

  if (!res.results.length) {
    recordAttempt(ctx, { eventId, owner: 'native', kind: 'search', status: 'no-results', message: 'No results from any indexer', rejections: [{ code: 'no_results', message: `No results for ${res.queries.join(' | ')}`, action: 'The release may not exist yet. Try manual search with different terms.' }] });
    const n = ctx.db.get<any>("SELECT COUNT(*) n FROM acquisition_attempts WHERE event_id = ? AND kind='search' AND status='no-results'", eventId)!.n;
    if (n === 1 || n % 6 === 0) void ctx.notifier?.notify('acquisition.no_results', 'No releases found', `${ev.name}: no releases found yet (${n} search${n > 1 ? 'es' : ''})`, { eventId });
    return { outcome: 'no-results' };
  }
  if (!usable.length) {
    const ambiguous = res.results.filter((r) => r.match.decision === 'ambiguous' && r.rejections.every((x) => x.code === 'ambiguous_match'));
    const agg = aggregate(res.results);
    recordAttempt(ctx, { eventId, owner: 'native', kind: 'search', status: 'rejected', message: `${res.results.length} result(s), none acceptable`, rejections: agg });
    if (ambiguous.length) {
      void ctx.notifier?.notify('intervention.required', 'Manual match needed', `${ev.name}: ${ambiguous.length} candidate release(s) need confirmation`, { eventId });
      return { outcome: 'ambiguous', detail: `${ambiguous.length} ambiguous candidate(s)` };
    }
    return { outcome: 'rejected', detail: agg[0]?.message };
  }
  const best = usable[0];
  try {
    const g = await grabRelease(ctx, eventId, best.id, { upgrade: opts.upgrade, reason: opts.upgrade ? 'quality upgrade' : 'automatic' });
    return { outcome: 'grabbed', downloadId: g.downloadId };
  } catch (e) {
    if (e instanceof HttpError && e.status === 409 && e.code !== 'no_download_client') return { outcome: 'skipped', detail: e.message };
    return { outcome: 'unavailable', detail: (e as Error).message };
  }
}

/** Next automatic search time for an event, applying the configured backoff schedule. */
export function nextSearchAt(ctx: AppContext, ev: any): Date | null {
  const first = searchableAfter(ctx, ev);
  if (!first) return null;
  const s = getSetting(ctx, 'search');
  const row = ctx.db.get<any>("SELECT COUNT(*) n, MAX(created_at) last FROM acquisition_attempts WHERE event_id = ? AND kind IN ('search','handoff') AND status != 'pending'", ev.id)!;
  if (!row.n) return first;
  const hours = s.retryHours[Math.min(row.n - 1, s.retryHours.length - 1)];
  return new Date(Math.max(first.getTime(), Date.parse(row.last) + hours * 3600000));
}

export async function runAutoSearch(ctx: AppContext): Promise<{ searched: number; grabbed: number }> {
  const max = getSetting(ctx, 'search').maxAutoSearchesPerRun;
  const due = ctx.db.all<any>("SELECT * FROM events WHERE acquisition_status IN ('missing','failed') ORDER BY event_date DESC").filter((e) => {
    if (resolveOwner(ctx, e) !== 'native') return false;     // externally-owned events are handled by handoffDue()
    const n = nextSearchAt(ctx, e); return n && n.getTime() <= ctx.clock().getTime();
  }).slice(0, max);
  let grabbed = 0;
  for (const e of due) { const r = await autoSearchEvent(ctx, e.id); if (r.outcome === 'grabbed') grabbed++; }
  return { searched: due.length, grabbed };
}

/** Weekly: look for better versions of events that were acquired below the profile cutoff. */
export async function runUpgradeSearch(ctx: AppContext): Promise<{ searched: number; grabbed: number }> {
  const events = ctx.db.all<any>("SELECT * FROM events WHERE acquisition_status = 'acquired'").filter((e) => {
    const p = resolveProfile(ctx, e).config; const q = existingBestQuality(ctx, e.id);
    return p.upgradesAllowed && q && q.resolution < p.cutoffResolution && isEventMonitored(ctx, e);
  }).slice(0, 10);
  let grabbed = 0;
  for (const e of events) { const r = await autoSearchEvent(ctx, e.id, { upgrade: true }); if (r.outcome === 'grabbed') grabbed++; }
  return { searched: events.length, grabbed };
}

export async function cancelAcquisition(ctx: AppContext, eventId: string, opts: { removeFromClient?: boolean } = {}) {
  const open = openAcquisition(ctx, eventId);
  if (!open) throw conflict('No acquisition in progress');
  const dls = ctx.db.all<any>("SELECT * FROM downloads WHERE acquisition_id = ? AND state NOT IN ('imported','removed')", open.id);
  for (const d of dls) {
    if (opts.removeFromClient !== false && d.client_id && d.client_item_id) {
      try { const c = ctx.db.get<any>('SELECT * FROM download_clients WHERE id = ?', d.client_id); if (c) await adapterFor(ctx, { type: c.type, category: c.category, cfg: ctx.secrets.open(parseJson<any>(c.config, {}), ['password', 'apiKey']) }).remove(d.client_item_id, false); }
      catch (e) { ctx.log.warn('could not remove cancelled download from client', { error: (e as Error).message }); }
    }
    ctx.db.run("UPDATE downloads SET state='removed', updated_at=? WHERE id=?", now(), d.id);
  }
  ctx.db.run("UPDATE acquisitions SET state='cancelled', closed_at=?, updated_at=? WHERE id=?", now(), now(), open.id);
  recordAttempt(ctx, { acquisitionId: open.id, eventId, owner: open.owner, kind: 'grab', status: 'failed', message: 'Cancelled by user' });
  logActivity(ctx, { type: 'acquisition.cancelled', entityType: 'event', entityId: eventId, message: `Acquisition cancelled for ${getEventRow(ctx, eventId).name}` });
  refreshEventStatus(ctx, eventId);
}

// ------------------------------------------------------------------ wanted & diagnostics

export function listWanted(ctx: AppContext, opts: { kind?: 'missing' | 'failed' | 'attention'; limit?: number; offset?: number } = {}) {
  const statuses = opts.kind === 'failed' ? ['failed'] : opts.kind === 'missing' ? ['missing'] : ['missing', 'failed'];
  const rows = ctx.db.all<any>(`SELECT e.*, p.name promotion_name FROM events e JOIN promotions p ON p.id = e.promotion_id WHERE p.removed_at IS NULL AND e.acquisition_status IN (${statuses.map(() => '?').join(',')}) ORDER BY e.event_date DESC`, ...statuses);
  const items = rows.map((e) => {
    const last = ctx.db.get<any>('SELECT kind,status,message,rejections,created_at FROM acquisition_attempts WHERE event_id = ? ORDER BY id DESC LIMIT 1', e.id);
    const searches = ctx.db.get<any>("SELECT COUNT(*) n FROM acquisition_attempts WHERE event_id = ? AND kind='search'", e.id)!.n;
    const rej = parseJson<Rejection[]>(last?.rejections, []);
    const needsAttention = !!last && (rej.some((r) => ['ambiguous_match', 'import_failed', 'no_download_client', 'client_unavailable', 'no_indexers', 'download_failed'].includes(r.code)) || e.acquisition_status === 'failed');
    return { eventId: e.id, name: e.name, promotionId: e.promotion_id, promotion: e.promotion_name, eventType: e.event_type, date: e.event_date, posterUrl: e.poster_url, acquisitionStatus: e.acquisition_status, searchCount: searches,
      lastSearchedAt: e.last_searched_at, nextSearchAt: nextSearchAt(ctx, e)?.toISOString() ?? null, needsAttention, lastAttempt: last ? { kind: last.kind, status: last.status, message: last.message, rejections: rej, createdAt: last.created_at } : null };
  }).filter((x) => opts.kind !== 'attention' || x.needsAttention);
  return { total: items.length, records: items.slice(opts.offset ?? 0, (opts.offset ?? 0) + (opts.limit ?? 100)) };
}

export interface Finding { severity: 'info' | 'warning' | 'error'; code: string; message: string; action?: string }

/** Explain why an event has not been acquired, combining live configuration checks with the recorded attempt history. */
export async function diagnoseEvent(ctx: AppContext, eventId: string, opts: { live?: boolean } = {}) {
  const ev = getEventRow(ctx, eventId);
  const f: Finding[] = [];
  const owner = resolveOwner(ctx, ev);
  const profile = resolveProfile(ctx, ev);
  const files = ctx.db.get<any>('SELECT COUNT(*) n FROM media_files WHERE event_id = ? AND missing = 0', eventId)!.n;
  if (files) f.push({ severity: 'info', code: 'acquired', message: `Event already has ${files} file(s)` });
  if (ev.acquisition_status === 'ignored' || ev.acquisition_status === 'not-wanted') f.push({ severity: 'info', code: ev.acquisition_status, message: `Event is marked ${ev.acquisition_status}`, action: 'Change the event status to monitor it again.' });
  if (ev.status === 'cancelled') f.push({ severity: 'info', code: 'cancelled', message: 'Event was cancelled' });
  if (ev.status === 'postponed') f.push({ severity: 'warning', code: 'postponed', message: 'Event was postponed; searching resumes once it has a new date' });
  if (!isEventMonitored(ctx, ev)) f.push({ severity: 'warning', code: 'unmonitored', message: 'Event is not monitored', action: 'Enable monitoring for this content type on the promotion, or monitor the event individually.' });
  const after = searchableAfter(ctx, ev);
  if (!after) f.push({ severity: 'info', code: 'no_date', message: 'Event has no confirmed date yet; automatic search starts after the date is known' });
  else if (after.getTime() > ctx.clock().getTime()) f.push({ severity: 'info', code: 'not_yet', message: `Too early to search; first automatic search is due ${after.toISOString()}` });
  if (owner !== 'native') f.push({ severity: 'info', code: 'owner_conflict', message: `Acquisition for this event is owned by ${owner}; Wrestlarr will not search or download it natively`, action: 'Change the acquisition owner on the event or promotion to Native if you want Wrestlarr to handle it.' });

  const indexers = ctx.db.all<any>('SELECT * FROM indexer_integrations WHERE enabled = 1');
  if (!indexers.length) f.push({ severity: 'error', code: 'no_indexers', message: 'No indexers are configured', action: 'Add Prowlarr under Settings → Indexers.' });
  const clients = listClients(ctx).filter((c) => c.enabled);
  if (!clients.length) f.push({ severity: 'error', code: 'no_download_client', message: 'No download client is configured', action: 'Add qBittorrent, SABnzbd, Transmission or Deluge under Settings → Download Clients.' });
  for (const p of profile.config.protocols) if (clients.length && !clients.some((c) => c.protocol === p)) f.push({ severity: 'warning', code: 'protocol_disabled', message: `No ${p} download client; ${p} releases cannot be grabbed`, action: `Add a ${p} client or disable ${p} in the profile.` });

  if (opts.live) {
    const pc = prowlarrClient(ctx);
    if (pc) { try { await pc.status(); } catch (e) { f.push({ severity: 'error', code: 'indexer_unavailable', message: (e as Error).message, action: 'Check the Prowlarr URL, API key and that Prowlarr is running.' }); } }
    for (const c of clients) { try { const r = await adapterFor(ctx, { type: c.type, category: c.category, cfg: ctx.secrets.open(c.config as any, ['password', 'apiKey']) }).test(); if (!r.ok) f.push({ severity: 'error', code: 'client_unavailable', message: `${c.name}: ${r.message}`, action: 'Open Settings → Download Clients and test the connection.' }); } catch (e) { f.push({ severity: 'error', code: 'client_unavailable', message: `${c.name}: ${(e as Error).message}` }); } }
  }

  const attempts = ctx.db.all<any>('SELECT * FROM acquisition_attempts WHERE event_id = ? ORDER BY id DESC LIMIT 5', eventId);
  const lastSearch = attempts.find((a) => a.kind === 'search');
  if (lastSearch) {
    const rej = parseJson<Rejection[]>(lastSearch.rejections, []);
    if (lastSearch.status === 'no-results') f.push({ severity: 'warning', code: 'no_results', message: `The last search (${lastSearch.created_at}) returned no results`, action: 'Release may not be out yet. Use "Search in Prowlarr" to try alternative names (WM42, roman numerals, dates).' });
    for (const r of rej) if (lastSearch.status !== 'no-results') f.push({ severity: ['ambiguous_match', 'no_indexers', 'client_unavailable'].includes(r.code) ? 'error' : 'warning', code: r.code, message: r.message, action: r.action });
  }
  const lastFail = attempts.find((a) => a.status === 'failed' && a.kind !== 'search');
  if (lastFail) for (const r of parseJson<Rejection[]>(lastFail.rejections, [])) f.push({ severity: 'error', code: r.code, message: r.message, action: r.action });
  const open = openAcquisition(ctx, eventId);
  if (open) f.push({ severity: 'info', code: 'open_acquisition', message: `Acquisition in progress (${open.state}, owner ${open.owner})` });
  const dl = ctx.db.get<any>('SELECT state, error FROM downloads WHERE event_id = ? ORDER BY added_at DESC LIMIT 1', eventId);
  if (dl?.state === 'import-failed') f.push({ severity: 'error', code: 'import_failed', message: `Last import failed: ${dl.error}`, action: 'Check remote path mappings and folder permissions, then retry the import.' });
  if (dl?.state === 'failed') f.push({ severity: 'error', code: 'download_failed', message: `Last download failed: ${dl.error ?? 'unknown error'}`, action: 'Retry acquisition; the failed release is skipped automatically.' });
  if (!f.length) f.push({ severity: 'info', code: 'nothing_wrong', message: 'No problems detected. Automatic search will run on its schedule.' });
  return { eventId, status: ev.acquisition_status, owner, profile: { id: profile.id, name: profile.name, source: profile.source }, nextSearchAt: nextSearchAt(ctx, ev)?.toISOString() ?? null, findings: f, recentAttempts: attempts.map((a) => ({ id: a.id, kind: a.kind, status: a.status, owner: a.owner, message: a.message, rejections: parseJson(a.rejections, []), createdAt: a.created_at })) };
}
void parseRelease;
