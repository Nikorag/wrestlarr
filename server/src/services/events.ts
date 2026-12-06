import { j, now, parseJson, uuid } from '../core/db';
import { CONTENT_TO_EVENT_TYPE, EVENT_TYPE_TO_CONTENT, type AcquisitionStatus, type ContentType, type EventTypeCode } from '../domain/types';
import { expandNameVariants } from '../parser/aliases';
import { identityTokens } from '../parser/release-parser';
import { normalizeText, slugify, tokenize } from '../parser/normalize';
import type { EventResult } from '../metadata/provider';
import type { AppContext } from './context';
import { logActivity } from './activity';
import { badRequest, notFound } from './errors';
import { getSetting } from './settings';

const DAY = 86400000;
export const dayDiff = (a: string, b: string) => Math.abs(Date.parse(a.slice(0, 10)) - Date.parse(b.slice(0, 10))) / DAY;

// ------------------------------------------------------------------ identity & dedupe

function ident(name: string, promoTokens: Set<string>): string[] { return identityTokens(tokenize(name), promoTokens); }

/** F1 over identity tokens; if both sides carry numbers and none agree the score collapses (WM 41 != WM 42). */
export function nameSimilarity(a: string, b: string, promoNames: string[] = []): number {
  const promo = new Set(promoNames.flatMap(tokenize));
  let best = 0;
  for (const va of expandNameVariants(a)) for (const vb of expandNameVariants(b)) {
    const ta = ident(va, promo), tb = ident(vb, promo);
    if (!ta.length || !tb.length) continue;
    const sb = new Set(tb), sa = new Set(ta);
    const hit = ta.filter((t) => sb.has(t)).length;
    if (!hit) continue;
    const p = hit / sa.size, r = tb.filter((t) => sa.has(t)).length / sb.size;
    let f = (2 * p * r) / (p + r);
    const na = ta.filter((t) => /^\d+$/.test(t)), nb = tb.filter((t) => /^\d+$/.test(t));
    if (na.length && nb.length && !na.some((n) => nb.includes(n))) f *= 0.15;
    best = Math.max(best, f);
  }
  return best;
}

export interface DedupeCandidate { name: string; aliases?: string[]; date?: string | null; venue?: string | null; type?: string | null; episode?: number | null }
export interface DedupeHit { eventId: string; score: number; reasons: string[] }

export function findDuplicate(ctx: AppContext, promotionId: string, cand: DedupeCandidate): DedupeHit | null {
  const promo = ctx.db.get<any>('SELECT name FROM promotions WHERE id = ?', promotionId);
  const promoNames = [promo?.name, ...ctx.db.all<any>('SELECT alias FROM promotion_aliases WHERE promotion_id = ?', promotionId).map((a) => a.alias)].filter(Boolean);
  const rows = cand.date
    ? ctx.db.all<any>(`SELECT * FROM events WHERE promotion_id = ? AND (event_date IS NULL OR (event_date BETWEEN date(?, '-10 day') AND date(?, '+10 day')))`, promotionId, cand.date, cand.date)
    : ctx.db.all<any>('SELECT * FROM events WHERE promotion_id = ?', promotionId);
  let best: DedupeHit | null = null;
  for (const e of rows) {
    const aliases = ctx.db.all<any>('SELECT alias FROM event_aliases WHERE event_id = ?', e.id).map((a) => a.alias);
    const names = [e.name, ...aliases];
    const candNames = [cand.name, ...(cand.aliases ?? [])];
    let ns = 0;
    for (const a of candNames) for (const b of names) ns = Math.max(ns, nameSimilarity(a, b, promoNames));
    const reasons: string[] = [`name similarity ${ns.toFixed(2)}`];
    let ds = 0.5;
    if (cand.date && e.event_date) {
      const d = dayDiff(cand.date, e.event_date);
      ds = d <= 1 ? 1 : d <= 3 ? 0.7 : d <= 7 ? 0.3 : 0; reasons.push(`dates ${d} day(s) apart`);
    } else if (!cand.date && !e.event_date) ds = 0.8;
    let vs = 0.5;
    if (cand.venue && e.venue) { vs = normalizeText(cand.venue) === normalizeText(e.venue) ? 1 : 0; reasons.push(vs ? 'same venue' : 'different venue'); }
    // weekly episodes with different episode numbers are never duplicates
    if (cand.type === 'weekly_tv' && e.event_type === 'weekly_tv' && cand.episode != null && e.episode_number != null && cand.episode !== e.episode_number) continue;
    const dup = (ns >= 0.8 && ds >= 0.5) || (ns >= 0.6 && ds === 1 && vs === 1);
    if (!dup) continue;
    const score = ns * 0.6 + ds * 0.3 + vs * 0.1;
    if (!best || score > best.score) best = { eventId: e.id, score, reasons };
  }
  return best;
}

// ------------------------------------------------------------------ upsert from providers

const TRACKED = ['name', 'event_date', 'event_end_date', 'event_time', 'date_precision', 'venue', 'city', 'country', 'status', 'description', 'poster_url', 'event_type', 'season', 'episode_number', 'series_key'] as const;

export function findEventByExternal(ctx: AppContext, provider: string, externalId: string) {
  return ctx.db.get<any>("SELECT e.* FROM external_ids x JOIN events e ON e.id = x.entity_id WHERE x.entity_type='event' AND x.provider=? AND x.external_id=?", provider, externalId);
}

export function upsertEventFromProvider(ctx: AppContext, promotionId: string, r: EventResult): { action: 'created' | 'updated' | 'unchanged' | 'merged'; eventId: string } {
  return ctx.db.tx(() => {
    const promo = ctx.db.get<any>('SELECT * FROM promotions WHERE id = ?', promotionId);
    // Multi-part / multi-day: fold parts into a parent event.
    let name = r.name, date = r.date ?? null, endDate = r.endDate ?? null;
    let part: { n: number; name?: string | null; date: string | null } | null = null;
    if (r.parentName && r.partNumber) { name = r.parentName; part = { n: r.partNumber, name: r.partName, date }; }

    const mapped = findEventByExternal(ctx, r.provider, r.externalId);
    let row = mapped;
    let merged = false;
    if (!row) {
      const dup = findDuplicate(ctx, promotionId, { name, aliases: r.aliases, date, venue: r.venue, type: r.type, episode: r.episode });
      if (dup) { row = ctx.db.get<any>('SELECT * FROM events WHERE id = ?', dup.eventId); merged = true; }
    }

    const type: EventTypeCode = r.type ?? 'special';
    const programmeId = r.programmeName ? ensureProgramme(ctx, promotionId, r.programmeName) : null;
    const incoming: Record<string, any> = {
      name, event_date: date, event_end_date: endDate, event_time: r.time ?? null, date_precision: r.datePrecision ?? (date ? 'exact' : 'tbd'),
      venue: r.venue ?? null, city: r.city ?? null, country: r.country ?? null, status: r.status ?? 'scheduled', description: r.description ?? null,
      poster_url: r.posterUrl ?? null, event_type: type, season: r.season ?? null, episode_number: r.episode ?? null, series_key: r.seriesKey ?? null,
    };

    if (!row) {
      const id = uuid(); const ts = now();
      ctx.db.run(`INSERT INTO events (id,promotion_id,programme_id,event_type,name,series_key,event_date,event_end_date,event_time,date_precision,venue,city,country,status,description,poster_url,season,episode_number,created_at,updated_at,metadata_refreshed_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, id, promotionId, programmeId, type, name, incoming.series_key, date, endDate, incoming.event_time, incoming.date_precision,
        incoming.venue, incoming.city, incoming.country, incoming.status, incoming.description, incoming.poster_url, incoming.season, incoming.episode_number, ts, ts, ts);
      linkExternal(ctx, id, r);
      for (const a of r.aliases ?? []) addEventAlias(ctx, id, a, 'provider');
      if (part) setPart(ctx, id, part);
      storeMetadata(ctx, id, r);
      logActivity(ctx, { type: 'event.discovered', entityType: 'event', entityId: id, message: `Event discovered: ${promo.name} – ${name}${date ? ` (${date})` : ' (date TBC)'}` });
      refreshEventStatus(ctx, id);
      void ctx.notifier?.notify('event.announced', 'New event announced', `${promo.name}: ${name}${date ? ` on ${date}` : ''}`, { eventId: id });
      return { action: 'created' as const, eventId: id };
    }

    // existing event: identity is preserved; refresh fields unless the user locked them
    const locked = new Set<string>(parseJson(row.locked_fields, []));
    const changes: Record<string, [any, any]> = {};
    const sets: string[] = []; const params: any[] = [];
    for (const f of TRACKED) {
      if (locked.has(f)) continue;
      let next = incoming[f];
      if (part && (f === 'event_date' || f === 'event_end_date')) continue; // computed from parts below
      if (part && f === 'name') next = row.name; // keep parent name
      if (part && (f === 'status' || f === 'venue' || f === 'city')) next = row[f] ?? next;
      if (next == null || next === '') continue;   // never blank out known data from a sparser provider response
      if (f === 'event_type' && mapped == null) continue;
      if (row[f] !== next) { changes[f] = [row[f], next]; sets.push(`${f} = ?`); params.push(next); }
    }
    if (programmeId && row.programme_id !== programmeId) { sets.push('programme_id = ?'); params.push(programmeId); }
    if (sets.length) ctx.db.run(`UPDATE events SET ${sets.join(', ')}, updated_at = ?, metadata_refreshed_at = ? WHERE id = ?`, ...params, now(), now(), row.id);
    else ctx.db.run('UPDATE events SET metadata_refreshed_at = ? WHERE id = ?', now(), row.id);
    // keep the old name resolvable for release matching (added after the update so it differs from the current name)
    if (changes.name && !part) addEventAlias(ctx, row.id, row.name, 'historic');
    if (merged && name !== row.name) addEventAlias(ctx, row.id, name, 'provider');
    linkExternal(ctx, row.id, r);
    for (const a of r.aliases ?? []) addEventAlias(ctx, row.id, a, 'provider');
    if (part) setPart(ctx, row.id, part);
    storeMetadata(ctx, row.id, r);
    if (Object.keys(changes).length) {
      const desc = Object.entries(changes).map(([k, [o, n]]) => `${k}: ${o ?? '∅'} → ${n}`).join('; ');
      logActivity(ctx, { type: 'metadata.updated', entityType: 'event', entityId: row.id, message: `Event updated: ${row.name}: ${desc}`, data: { changes } });
      if (changes.status && ['postponed', 'cancelled'].includes(changes.status[1])) logActivity(ctx, { type: 'event.status', level: 'warn', entityType: 'event', entityId: row.id, message: `${row.name} is now ${changes.status[1]}` });
    }
    refreshEventStatus(ctx, row.id);
    return { action: merged ? ('merged' as const) : Object.keys(changes).length ? ('updated' as const) : ('unchanged' as const), eventId: row.id };
  });
}

function setPart(ctx: AppContext, eventId: string, p: { n: number; name?: string | null; date: string | null }) {
  ctx.db.run('INSERT INTO event_parts (event_id, part_number, name, part_date) VALUES (?,?,?,?) ON CONFLICT(event_id, part_number) DO UPDATE SET name=excluded.name, part_date=excluded.part_date', eventId, p.n, p.name ?? null, p.date);
  const dates = ctx.db.all<any>('SELECT part_date FROM event_parts WHERE event_id = ? AND part_date IS NOT NULL ORDER BY part_date', eventId).map((x) => x.part_date as string);
  if (dates.length) {
    const ev = ctx.db.get<any>('SELECT locked_fields FROM events WHERE id = ?', eventId);
    const locked = new Set<string>(parseJson(ev.locked_fields, []));
    if (!locked.has('event_date')) ctx.db.run('UPDATE events SET event_date = ?, event_end_date = ? WHERE id = ?', dates[0], dates.length > 1 ? dates[dates.length - 1] : null, eventId);
  }
  // Day-of-week parts are numbered in date order.
  const parts = ctx.db.all<any>('SELECT id, part_date FROM event_parts WHERE event_id = ? ORDER BY part_date IS NULL, part_date', eventId);
  if (parts.every((x) => x.part_date)) parts.forEach((x, i) => ctx.db.run('UPDATE event_parts SET part_number = ? WHERE id = ?', 1000 + i, x.id));
  const renum = ctx.db.all<any>('SELECT id FROM event_parts WHERE event_id = ? ORDER BY part_number', eventId);
  renum.forEach((x, i) => ctx.db.run('UPDATE event_parts SET part_number = ? WHERE id = ?', i + 1, x.id));
}

function linkExternal(ctx: AppContext, eventId: string, r: EventResult) {
  ctx.db.run("INSERT OR REPLACE INTO external_ids (entity_type, entity_id, provider, external_id) VALUES ('event', ?, ?, ?)", eventId, r.provider, r.externalId);
}
function storeMetadata(ctx: AppContext, eventId: string, r: EventResult) {
  ctx.db.run('INSERT INTO event_metadata (event_id, provider, payload, fetched_at) VALUES (?,?,?,?) ON CONFLICT(event_id, provider) DO UPDATE SET payload=excluded.payload, fetched_at=excluded.fetched_at', eventId, r.provider, j(r.raw ?? r), now());
}
export function ensureProgramme(ctx: AppContext, promotionId: string, name: string): string {
  const norm = normalizeText(name);
  const rows = ctx.db.all<any>('SELECT * FROM programmes WHERE promotion_id = ?', promotionId);
  const hit = rows.find((p) => normalizeText(p.name) === norm || parseJson<string[]>(p.aliases, []).some((a) => normalizeText(a) === norm));
  if (hit) return hit.id;
  const id = uuid();
  ctx.db.run('INSERT INTO programmes (id,promotion_id,name,aliases,kind,created_at) VALUES (?,?,?,?,?,?)', id, promotionId, name, '[]', 'weekly', now());
  return id;
}
export function addEventAlias(ctx: AppContext, eventId: string, alias: string, kind = 'name') {
  const a = alias.trim();
  const ev = ctx.db.get<any>('SELECT name FROM events WHERE id = ?', eventId);
  if (!a || normalizeText(a) === normalizeText(ev?.name ?? '')) return;
  ctx.db.run('INSERT OR IGNORE INTO event_aliases (event_id, alias, kind) VALUES (?,?,?)', eventId, a, kind);
}

// ------------------------------------------------------------------ monitoring & status

export function isEventMonitored(ctx: AppContext, ev: any): boolean {
  if (ev.monitored === 0) return false;
  const promo = ctx.db.get<any>('SELECT * FROM promotions WHERE id = ?', ev.promotion_id);
  if (!promo || promo.removed_at || !promo.monitored) return false;
  if (ev.monitored === 1) return true;
  const ct: ContentType = EVENT_TYPE_TO_CONTENT[ev.event_type as EventTypeCode] ?? 'special';
  const cfg = ctx.db.get<any>('SELECT * FROM promotion_monitoring_configs WHERE promotion_id = ? AND content_type = ?', ev.promotion_id, ct);
  if (!cfg || !cfg.enabled) return false;
  if (promo.monitor_from && ev.event_date && ev.event_date < promo.monitor_from) return false; // before the promotion's "monitor from" date
  if (cfg.scope === 'all') return true;
  const sel = parseJson<string[]>(cfg.selected, []).map(String);
  return sel.includes(ev.id) || (!!ev.series_key && sel.includes(ev.series_key)) || (!!ev.programme_id && sel.includes(ev.programme_id));
}

export function searchableAfter(ctx: AppContext, ev: any): Date | null {
  if (!ev.event_date || ev.date_precision === 'tbd') return null;
  const end = ev.event_end_date ?? ev.event_date;
  const delay = getSetting(ctx, 'search').delayHoursAfterEvent;
  // Without an exact time assume end-of-day UTC; with a time, start + ~4h show length + delay.
  const base = ev.event_time && !ev.event_end_date ? Date.parse(`${ev.event_date}T${ev.event_time}:00Z`) + 4 * 3600000 : Date.parse(`${end}T23:59:59Z`);
  return new Date(base + delay * 3600000);
}

export function deriveStatus(ctx: AppContext, ev: any): AcquisitionStatus {
  if (ev.acquisition_status === 'ignored' || ev.acquisition_status === 'not-wanted') return ev.acquisition_status;
  const open = ctx.db.get<any>("SELECT * FROM acquisitions WHERE event_id = ? AND state IN ('searching','grabbed','downloading','importing','handed-off')", ev.id);
  const files = ctx.db.get<{ n: number }>('SELECT COUNT(*) n FROM media_files WHERE event_id = ? AND missing = 0', ev.id)!.n;
  if (open) {
    if (open.state === 'handed-off') return 'handed-off';
    if (open.state === 'importing') return 'importing';
    if (open.state === 'searching') return files ? 'acquired' : 'searching';
    return files ? 'acquired' : 'downloading';
  }
  if (files) return 'acquired';
  if (ev.status === 'cancelled') return 'cancelled';
  if (!isEventMonitored(ctx, ev)) return 'unmonitored';
  if (ev.status === 'postponed') return 'upcoming';
  const after = searchableAfter(ctx, ev);
  if (!after || after.getTime() > ctx.clock().getTime()) return 'upcoming';
  const lastFailed = ctx.db.get<any>("SELECT state FROM acquisitions WHERE event_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1", ev.id);
  if (lastFailed?.state === 'failed') return 'failed';
  return 'missing';
}

export function refreshEventStatus(ctx: AppContext, eventId: string) {
  const ev = ctx.db.get<any>('SELECT * FROM events WHERE id = ?', eventId);
  if (!ev) return;
  const next = deriveStatus(ctx, ev);
  if (next !== ev.acquisition_status) ctx.db.run('UPDATE events SET acquisition_status = ?, updated_at = ? WHERE id = ?', next, now(), eventId);
  return next;
}
export function refreshAllEventStatuses(ctx: AppContext, promotionId?: string) {
  const rows = promotionId ? ctx.db.all<any>('SELECT id FROM events WHERE promotion_id = ?', promotionId) : ctx.db.all<any>('SELECT id FROM events');
  for (const r of rows) refreshEventStatus(ctx, r.id);
}

// ------------------------------------------------------------------ presentation & queries

export function presentEvent(ctx: AppContext, e: any, opts: { detail?: boolean } = {}) {
  const promo = ctx.db.get<any>('SELECT id, name, logo_url, country FROM promotions WHERE id = ?', e.promotion_id);
  const base = {
    id: e.id, promotionId: e.promotion_id, promotion: promo ? { id: promo.id, name: promo.name, logoUrl: promo.logo_url } : null, programmeId: e.programme_id,
    programme: e.programme_id ? ctx.db.get<any>('SELECT name FROM programmes WHERE id = ?', e.programme_id)?.name ?? null : null,
    eventType: e.event_type, name: e.name, seriesKey: e.series_key, date: e.event_date, endDate: e.event_end_date, time: e.event_time, datePrecision: e.date_precision,
    dateConfirmed: e.date_precision === 'exact' && !!e.event_date, venue: e.venue, city: e.city, country: e.country, status: e.status, broadcastStatus: e.broadcast_status,
    expectedAvailability: e.expected_availability ?? searchableAfter(ctx, e)?.toISOString() ?? null, actualBroadcast: e.actual_broadcast, description: e.description, posterUrl: e.poster_url,
    season: e.season, episodeNumber: e.episode_number, monitored: isEventMonitored(ctx, e), monitoredOverride: e.monitored === null ? null : !!e.monitored,
    profileId: e.profile_id, acquisitionOwner: e.acquisition_owner, acquisitionStatus: e.acquisition_status, lockedFields: parseJson(e.locked_fields, []),
    createdAt: e.created_at, updatedAt: e.updated_at, lastSearchedAt: e.last_searched_at,
    fileCount: ctx.db.get<any>('SELECT COUNT(*) n FROM media_files WHERE event_id = ? AND missing = 0', e.id)!.n,
  };
  if (!opts.detail) return base;
  return {
    ...base,
    aliases: ctx.db.all<any>('SELECT alias, kind FROM event_aliases WHERE event_id = ? ORDER BY alias', e.id),
    parts: ctx.db.all<any>('SELECT part_number partNumber, name, part_date date FROM event_parts WHERE event_id = ? ORDER BY part_number', e.id),
    externalIds: ctx.db.all<any>("SELECT provider, external_id externalId FROM external_ids WHERE entity_type='event' AND entity_id = ?", e.id),
    externalMappings: ctx.db.all<any>('SELECT id, application_id applicationId, application_kind applicationKind, external_type externalType, external_id externalId, external_title externalTitle, status, last_synced_at lastSyncedAt FROM external_media_mappings WHERE event_id = ?', e.id),
    metadata: ctx.db.all<any>('SELECT provider, fetched_at fetchedAt FROM event_metadata WHERE event_id = ?', e.id),
  };
}

export interface EventQuery { promotionId?: string; from?: string; to?: string; types?: string[]; statuses?: string[]; monitored?: boolean; search?: string; limit?: number; offset?: number; order?: 'asc' | 'desc'; includeUndated?: boolean }

export function queryEvents(ctx: AppContext, q: EventQuery) {
  const where: string[] = []; const params: any[] = [];
  if (q.promotionId) { where.push('e.promotion_id = ?'); params.push(q.promotionId); }
  where.push('p.removed_at IS NULL');
  if (q.from) { where.push(q.includeUndated ? '(e.event_date >= ? OR e.event_date IS NULL OR e.event_end_date >= ?)' : '(e.event_date >= ? OR e.event_end_date >= ?)'); params.push(q.from); params.push(q.from); }
  if (q.to) { where.push('(e.event_date <= ? OR (e.event_date IS NULL AND ? = 1))'); params.push(q.to, q.includeUndated ? 1 : 0); }
  if (q.types?.length) { where.push(`e.event_type IN (${q.types.map(() => '?').join(',')})`); params.push(...q.types); }
  if (q.statuses?.length) { where.push(`e.acquisition_status IN (${q.statuses.map(() => '?').join(',')})`); params.push(...q.statuses); }
  if (q.search) { where.push('(e.name LIKE ? OR EXISTS (SELECT 1 FROM event_aliases a WHERE a.event_id = e.id AND a.alias LIKE ?))'); params.push(`%${q.search}%`, `%${q.search}%`); }
  const w = 'WHERE ' + where.join(' AND ');
  const total = ctx.db.get<any>(`SELECT COUNT(*) n FROM events e JOIN promotions p ON p.id = e.promotion_id ${w}`, ...params)!.n;
  const dir = q.order === 'desc' ? 'DESC' : 'ASC';
  const rows = ctx.db.all<any>(`SELECT e.* FROM events e JOIN promotions p ON p.id = e.promotion_id ${w} ORDER BY e.event_date IS NULL, e.event_date ${dir}, e.name LIMIT ? OFFSET ?`, ...params, q.limit ?? 100, q.offset ?? 0);
  const records = rows.filter((e) => q.monitored === undefined || isEventMonitored(ctx, e) === q.monitored).map((e) => presentEvent(ctx, e));
  return { total, records };
}

export function getEventRow(ctx: AppContext, id: string) { const e = ctx.db.get<any>('SELECT * FROM events WHERE id = ?', id); if (!e) throw notFound('Event'); return e; }

// ------------------------------------------------------------------ user edits

const EVENT_EDITABLE: Record<string, string> = { name: 'name', date: 'event_date', endDate: 'event_end_date', time: 'event_time', datePrecision: 'date_precision', venue: 'venue', city: 'city', country: 'country',
  status: 'status', description: 'description', posterUrl: 'poster_url', eventType: 'event_type', seriesKey: 'series_key', season: 'season', episodeNumber: 'episode_number', profileId: 'profile_id', acquisitionOwner: 'acquisition_owner', monitored: 'monitored', expectedAvailability: 'expected_availability', actualBroadcast: 'actual_broadcast', broadcastStatus: 'broadcast_status' };
const UNLOCKED_FIELDS = new Set(['profile_id', 'acquisition_owner', 'monitored']);

export function updateEvent(ctx: AppContext, id: string, patch: Record<string, any>) {
  const row = getEventRow(ctx, id);
  const locked = new Set<string>(parseJson(row.locked_fields, []));
  const sets: string[] = []; const params: any[] = []; const changes: Record<string, [any, any]> = {};
  for (const [k, col] of Object.entries(EVENT_EDITABLE)) {
    if (!(k in patch)) continue;
    let v = patch[k];
    if (v === '') v = null;
    if (k === 'monitored') v = v === null ? null : v ? 1 : 0;
    if (k === 'eventType' && !['ppv', 'weekly_tv', 'house_show', 'tournament', 'special'].includes(v)) throw badRequest(`Unknown event type ${v}`);
    if (k === 'date' && v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw badRequest('date must be YYYY-MM-DD');
    if (row[col] === v) continue;
    sets.push(`${col} = ?`); params.push(v); changes[k] = [row[col], v];
    if (!UNLOCKED_FIELDS.has(col)) locked.add(col);
    if (k === 'date' && v && row.date_precision !== 'exact' && !('datePrecision' in patch)) { sets.push("date_precision = 'exact'"); }
  }
  if (!sets.length) return presentEvent(ctx, row, { detail: true });
  ctx.db.run(`UPDATE events SET ${sets.join(', ')}, locked_fields = ?, updated_at = ? WHERE id = ?`, ...params, j([...locked]), now(), id);
  if (changes.name) addEventAlias(ctx, id, row.name, 'historic');
  if (Array.isArray(patch.aliases)) { ctx.db.run("DELETE FROM event_aliases WHERE event_id = ? AND kind IN ('name','abbreviation')", id); for (const a of patch.aliases) addEventAlias(ctx, id, a, 'name'); }
  logActivity(ctx, { type: 'event.edited', entityType: 'event', entityId: id, message: `Event edited manually: ${row.name}`, data: { changes } });
  refreshEventStatus(ctx, id);
  return presentEvent(ctx, getEventRow(ctx, id), { detail: true });
}

export function unlockEventField(ctx: AppContext, id: string, field: string) {
  const row = getEventRow(ctx, id);
  const locked = parseJson<string[]>(row.locked_fields, []).filter((f) => f !== field);
  ctx.db.run('UPDATE events SET locked_fields = ? WHERE id = ?', j(locked), id);
}

export function createManualEvent(ctx: AppContext, input: { promotionId: string; name: string; eventType?: EventTypeCode; contentType?: ContentType; date?: string | null; endDate?: string | null; time?: string | null; datePrecision?: string; venue?: string; city?: string; country?: string; description?: string; posterUrl?: string; programmeName?: string; aliases?: string[]; monitored?: boolean | null }) {
  const promo = ctx.db.get<any>('SELECT * FROM promotions WHERE id = ? AND removed_at IS NULL', input.promotionId);
  if (!promo) throw notFound('Promotion');
  if (!input.name?.trim()) throw badRequest('Name is required');
  const type = input.eventType ?? (input.contentType ? CONTENT_TO_EVENT_TYPE[input.contentType] : 'special');
  const dup = findDuplicate(ctx, input.promotionId, { name: input.name, aliases: input.aliases, date: input.date, venue: input.venue, type });
  if (dup) throw Object.assign(badRequest('This looks like an existing event', { duplicateOf: dup.eventId, reasons: dup.reasons }), { code: 'possible_duplicate' });
  const id = uuid(); const ts = now();
  const programmeId = input.programmeName ? ensureProgramme(ctx, input.promotionId, input.programmeName) : null;
  const precision = input.datePrecision ?? (input.date ? 'exact' : 'tbd');
  ctx.db.tx(() => {
    ctx.db.run(`INSERT INTO events (id,promotion_id,programme_id,event_type,name,event_date,event_end_date,event_time,date_precision,venue,city,country,status,description,poster_url,monitored,locked_fields,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, id, input.promotionId, programmeId, type, input.name.trim(), input.date ?? null, input.endDate ?? null, input.time ?? null, precision,
      input.venue ?? null, input.city ?? null, input.country ?? null, input.date ? 'scheduled' : 'announced', input.description ?? null, input.posterUrl ?? null,
      input.monitored === undefined || input.monitored === null ? null : input.monitored ? 1 : 0, j(['name', 'event_date', 'venue']), ts, ts);
    ctx.db.run("INSERT INTO external_ids (entity_type, entity_id, provider, external_id) VALUES ('event', ?, 'manual', ?)", id, id);
    for (const a of input.aliases ?? []) addEventAlias(ctx, id, a, 'name');
  });
  logActivity(ctx, { type: 'event.created', entityType: 'event', entityId: id, message: `Event created manually: ${promo.name} – ${input.name}` });
  refreshEventStatus(ctx, id);
  return presentEvent(ctx, getEventRow(ctx, id), { detail: true });
}

/** Merge a duplicate into the surviving event. Files, aliases, external ids, attempts and mappings all move; nothing is dropped. */
export function mergeEvents(ctx: AppContext, keepId: string, dropId: string) {
  if (keepId === dropId) throw badRequest('Cannot merge an event into itself');
  const keep = getEventRow(ctx, keepId), drop = getEventRow(ctx, dropId);
  ctx.db.tx(() => {
    for (const t of ['media_files', 'downloads', 'acquisitions', 'acquisition_attempts', 'activity_log']) {
      const col = t === 'activity_log' ? "entity_id = ? AND entity_type = 'event'" : 'event_id = ?';
      if (t === 'activity_log') ctx.db.run(`UPDATE ${t} SET entity_id = ? WHERE ${col}`, keepId, dropId);
      else ctx.db.run(`UPDATE ${t} SET event_id = ? WHERE ${col}`, keepId, dropId);
    }
    ctx.db.run("UPDATE external_ids SET entity_id = ? WHERE entity_type='event' AND entity_id = ?", keepId, dropId);
    ctx.db.run('UPDATE OR IGNORE external_media_mappings SET event_id = ? WHERE event_id = ?', keepId, dropId);
    ctx.db.run('UPDATE OR IGNORE event_aliases SET event_id = ? WHERE event_id = ?', keepId, dropId);
    ctx.db.run('UPDATE OR IGNORE event_parts SET event_id = ? WHERE event_id = ?', keepId, dropId);
    ctx.db.run('UPDATE OR IGNORE release_matches SET event_id = ? WHERE event_id = ?', keepId, dropId);
    addEventAlias(ctx, keepId, drop.name, 'historic');
    ctx.db.run('DELETE FROM events WHERE id = ?', dropId);
  });
  logActivity(ctx, { type: 'event.merged', entityType: 'event', entityId: keepId, message: `Merged "${drop.name}" into "${keep.name}"` });
  refreshEventStatus(ctx, keepId);
  return presentEvent(ctx, getEventRow(ctx, keepId), { detail: true });
}

export function eventMatchView(ctx: AppContext, e: any) {
  const promoRow = ctx.db.get<any>('SELECT name FROM promotions WHERE id = ?', e.promotion_id);
  const promoAliases = ctx.db.all<any>('SELECT alias FROM promotion_aliases WHERE promotion_id = ?', e.promotion_id).map((a) => a.alias);
  const programme = e.programme_id ? ctx.db.get<any>('SELECT name, aliases FROM programmes WHERE id = ?', e.programme_id) : null;
  return {
    id: e.id as string, name: e.name as string, aliases: ctx.db.all<any>('SELECT alias FROM event_aliases WHERE event_id = ?', e.id).map((a) => a.alias as string),
    promotionNames: [promoRow?.name, ...promoAliases].filter(Boolean) as string[],
    programmeNames: programme ? [programme.name, ...parseJson<string[]>(programme.aliases, [])] : [], eventType: e.event_type as string,
    eventDate: e.event_date as string | null, eventEndDate: e.event_end_date as string | null, actualBroadcast: e.actual_broadcast as string | null,
    season: e.season as string | null, episode: e.episode_number as number | null,
  };
}
void slugify;
