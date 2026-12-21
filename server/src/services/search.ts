import { j, now, parseJson, uuid } from '../core/db';
import type { ParsedRelease, ProfileConfig, Rejection, ReleaseCandidate } from '../domain/types';
import { matchRelease, type MatchResult } from '../matching/matcher';
import { suggestQueries } from '../parser/aliases';
import { parseRelease } from '../parser/release-parser';
import { evaluateRelease, isUpgrade } from '../quality/profile';
import type { AppContext } from './context';
import { eventMatchView, getEventRow } from './events';
import { prowlarrClient, torznabClient } from './integrations';
import { resolveProfile } from './profiles';
import { getMatchSettings, getSetting } from './settings';

export class SearchUnavailable extends Error { constructor(msg: string, public sources: SourceStatus[]) { super(msg); } }
export interface SourceStatus { source: string; query: string; count: number; error?: string; ms?: number }

/** Run fn over items with at most `limit` in flight, keeping result order. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length); let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i]); } }));
  return out;
}
const SEARCH_CONCURRENCY = 3;
// Browsers (Safari: "Load failed") drop a request that receives no bytes for ~60s, so an interactive search is capped well below that.
const INTERACTIVE_QUERY_TIMEOUT_MS = 20_000;
const INTERACTIVE_DEADLINE_MS = 45_000;

export interface ReleaseView {
  id: string; guid: string; title: string; indexer: string; indexerId: number | null; protocol: 'torrent' | 'usenet';
  size: number | null; seeders: number | null; leechers: number | null; publishDate: string | null; ageHours: number | null;
  infoUrl: string | null; downloadable: boolean;
  resolution: number | null; source: string | null; codec: string | null; group: string | null; languages: string[];
  quality: string; parsed: ParsedRelease; score: number;
  match: { eventId: string; confidence: number; decision: string; signals: MatchResult['signals']; vetoes: string[] };
  betterMatch: { eventId: string; eventName: string; confidence: number } | null;
  rejections: Rejection[]; acceptable: boolean; autoGrabbable: boolean;
}

export function suggestEventQueries(ctx: AppContext, eventId: string): string[] {
  const e = getEventRow(ctx, eventId);
  const v = eventMatchView(ctx, e);
  const promoName = v.promotionNames[0] ?? '';
  const settings = getMatchSettings(ctx);
  const q = suggestQueries({ name: e.name, promotionName: promoName, promotionAliases: v.promotionNames.slice(1), eventAliases: v.aliases, programmeName: v.programmeNames[0] ?? null, eventDate: e.event_date, season: e.season, episode: e.episode_number, abbreviations: settings.abbreviations });
  return q;
}

export function upsertRelease(ctx: AppContext, c: ReleaseCandidate, parsed: ParsedRelease): string {
  const existing = ctx.db.get<any>('SELECT id FROM releases WHERE guid = ? AND indexer = ?', c.guid, c.indexer);
  const id = existing?.id ?? uuid();
  if (existing) ctx.db.run('UPDATE releases SET seeders=?, leechers=?, size=COALESCE(?, size), download_url=COALESCE(?, download_url), magnet_url=COALESCE(?, magnet_url), info_hash=COALESCE(?, info_hash), parsed=? WHERE id=?', c.seeders ?? null, c.leechers ?? null, c.size ?? null, c.downloadUrl ?? null, c.magnetUrl ?? null, c.infoHash ?? null, j(parsed), id);
  else ctx.db.run('INSERT INTO releases (id,guid,indexer,indexer_id,source,title,protocol,size,seeders,leechers,publish_date,download_url,magnet_url,info_url,info_hash,parsed,first_seen_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    id, c.guid, c.indexer, c.indexerId ?? null, c.source, c.title, c.protocol, c.size ?? null, c.seeders ?? null, c.leechers ?? null, c.publishDate ?? null, c.downloadUrl ?? null, c.magnetUrl ?? null, c.infoUrl ?? null, c.infoHash ?? null, j(parsed), now());
  return id;
}

/** Collect raw candidates from the configured indexer sources. */
export async function fetchCandidates(ctx: AppContext, queries: string[], opts: { indexerIds?: number[]; interactive?: boolean; timeoutMs?: number; deadlineMs?: number } = {}): Promise<{ candidates: ReleaseCandidate[]; sources: SourceStatus[] }> {
  const sources: SourceStatus[] = [];
  const out = new Map<string, ReleaseCandidate>();
  const add = (c: ReleaseCandidate) => { const k = `${c.indexerId ?? c.indexer}|${c.guid}`; if (!out.has(k)) out.set(k, c); };
  // Interactive searches must answer in bounded time: queries run a few at a time, each with its own timeout, and slow ones
  // are reported (with their duration) instead of holding the whole search hostage. Automatic searches may wait longer.
  const timeoutMs = opts.timeoutMs ?? (opts.interactive ? INTERACTIVE_QUERY_TIMEOUT_MS : undefined);
  const started = Date.now();
  const deadlineMs = opts.deadlineMs ?? (opts.interactive ? INTERACTIVE_DEADLINE_MS : undefined);
  const prowlarr = prowlarrClient(ctx);
  let configured = 0;
  if (prowlarr) {
    configured++;
    const runs = await mapLimit(queries, SEARCH_CONCURRENCY, async (q) => {
      const t = Date.now();
      // each query gets its own timeout, shortened so that the whole search still ends by the deadline
      const remaining = deadlineMs == null ? Infinity : deadlineMs - (t - started);
      if (remaining < 2000) return { q, error: `Skipped: search time limit (${Math.round((deadlineMs ?? 0) / 1000)}s) reached`, ms: 0 };
      const budget = Math.min(timeoutMs ?? Infinity, remaining);
      try { const rs = await prowlarr.search({ query: q, indexerIds: opts.indexerIds, timeoutMs: Number.isFinite(budget) ? budget : undefined }); return { q, rs, ms: Date.now() - t }; }
      catch (e) { return { q, error: (e as Error).message, ms: Date.now() - t }; }
    });
    for (const r of runs) {
      if ('error' in r) { sources.push({ source: 'prowlarr', query: r.q, count: 0, error: r.error, ms: r.ms }); continue; }
      sources.push({ source: 'prowlarr', query: r.q, count: r.rs.length, ms: r.ms });
      for (const x of r.rs) add({ guid: x.guid, title: x.title, indexer: x.indexer, indexerId: x.indexerId, source: 'prowlarr', protocol: x.protocol === 'usenet' ? 'usenet' : 'torrent', size: x.size ?? null, seeders: x.seeders ?? null, leechers: x.leechers ?? null, publishDate: x.publishDate ?? null, downloadUrl: x.downloadUrl ?? null, magnetUrl: x.magnetUrl ?? null, infoUrl: x.infoUrl ?? null, infoHash: x.infoHash?.toLowerCase() ?? null });
    }
  } else {
    // No Prowlarr connection: use Torznab/Newznab indexers (including those Prowlarr synced to us).
    const rows = ctx.db.all<any>(`SELECT * FROM indexer_integrations WHERE enabled = 1 AND kind IN ('torznab','newznab') AND ${opts.interactive ? 'enable_interactive' : 'enable_automatic'} = 1 ORDER BY priority, id`)
      .filter((r) => !opts.indexerIds?.length || opts.indexerIds.includes(r.id));
    configured += rows.length;
    // indexers in parallel, each indexer's queries in sequence (be polite to a single tracker)
    const perIndexer = await mapLimit(rows, SEARCH_CONCURRENCY, async (row) => {
      const client = torznabClient(ctx, row); const res: { s: SourceStatus; rs: ReleaseCandidate[] }[] = [];
      for (const q of queries) {
        const t = Date.now();
        try { const rs = await client.search(q); res.push({ s: { source: row.name, query: q, count: rs.length, ms: Date.now() - t }, rs }); }
        catch (e) { res.push({ s: { source: row.name, query: q, count: 0, error: (e as Error).message, ms: Date.now() - t }, rs: [] }); }
      }
      return res;
    });
    for (const res of perIndexer) for (const r of res) { sources.push(r.s); r.rs.forEach(add); }
  }
  ctx.log.info('release search finished', { interactive: !!opts.interactive, queries: queries.length, results: out.size, ms: Date.now() - started, slow: sources.filter((s) => (s.ms ?? 0) > 10_000).map((s) => `${s.query} (${Math.round((s.ms ?? 0) / 1000)}s)`) });
  if (!configured) throw new SearchUnavailable('No indexers are configured. Add Prowlarr (Settings → Indexers) or a Torznab/Newznab indexer.', sources);
  if (sources.length && sources.every((s) => s.error)) throw new SearchUnavailable(`All indexer searches failed: ${sources[0].error}`, sources);
  return { candidates: [...out.values()], sources };
}

export function existingBestQuality(ctx: AppContext, eventId: string) {
  const f = ctx.db.all<any>('SELECT resolution, source FROM media_files WHERE event_id = ? AND missing = 0 ORDER BY resolution DESC', eventId)[0];
  return f ? { resolution: f.resolution ?? 0, source: f.source ?? undefined } : null;
}

export function failedReleaseIds(ctx: AppContext, eventId: string): Set<string> {
  // Only genuine download failures blocklist a release; client outages or user cancellations do not.
  return new Set(ctx.db.all<any>("SELECT release_id FROM acquisition_attempts WHERE event_id = ? AND status = 'failed' AND release_id IS NOT NULL AND rejections LIKE '%\"download_failed\"%'", eventId).map((r) => r.release_id));
}

export function candidateEventsFor(ctx: AppContext, target: any) {
  const rows = target.event_date
    ? ctx.db.all<any>(`SELECT * FROM events WHERE promotion_id = ? AND id != ? AND event_date BETWEEN date(?, '-60 day') AND date(?, '+60 day') LIMIT 80`, target.promotion_id, target.id, target.event_date, target.event_date)
    : ctx.db.all<any>('SELECT * FROM events WHERE promotion_id = ? AND id != ? LIMIT 80', target.promotion_id, target.id);
  return [target, ...rows];
}

export function buildViews(ctx: AppContext, target: any, profile: ProfileConfig, candidates: ReleaseCandidate[], opts: { upgrade?: boolean } = {}): ReleaseView[] {
  const settings = getMatchSettings(ctx);
  const events = candidateEventsFor(ctx, target);
  const matchEvents = events.map((e) => eventMatchView(ctx, e));
  const names = new Map(events.map((e) => [e.id, e.name as string]));
  const existing = existingBestQuality(ctx, target.id);
  const open = ctx.db.get<any>("SELECT id FROM acquisitions WHERE event_id = ? AND state IN ('searching','grabbed','downloading','importing')", target.id);
  const failed = failedReleaseIds(ctx, target.id);
  const nowMs = ctx.clock().getTime();
  const globalMax = getSetting(ctx, 'storage').maxSizeGB;
  const maxBytes = globalMax ? globalMax * 1024 ** 3 : null;
  const views: ReleaseView[] = [];
  for (const c of candidates) {
    const parsed = parseRelease(c.title);
    const releaseId = upsertRelease(ctx, c, parsed);
    const ranked = matchRelease(parsed, matchEvents, settings, c.publishDate);
    const forTarget = ranked.find((r) => r.eventId === target.id)!;
    const best = ranked[0];
    const better = best.eventId !== target.id && best.confidence > forTarget.confidence + 0.05 ? { eventId: best.eventId, eventName: names.get(best.eventId) ?? '', confidence: best.confidence } : null;
    // persist the decision so it can be inspected/overridden later
    const prev = ctx.db.get<any>('SELECT overridden_by FROM release_matches WHERE release_id = ? AND event_id = ?', releaseId, target.id);
    if (!prev?.overridden_by) ctx.db.run(`INSERT INTO release_matches (release_id,event_id,confidence,signals,decision,created_at) VALUES (?,?,?,?,?,?)
      ON CONFLICT(release_id,event_id) DO UPDATE SET confidence=excluded.confidence, signals=excluded.signals, decision=excluded.decision`, releaseId, target.id, forTarget.confidence, j({ signals: forTarget.signals, vetoes: forTarget.vetoes }), forTarget.decision, now());
    const ev = evaluateRelease(c, parsed, profile, nowMs);
    const rej = [...ev.rejections];
    if (maxBytes != null && c.size != null && c.size > maxBytes) rej.push(globalSizeRejection(c.size, globalMax!));
    const manual = prev?.overridden_by ? ctx.db.get<any>('SELECT decision FROM release_matches WHERE release_id = ? AND event_id = ?', releaseId, target.id) : null;
    const decision = manual?.decision === 'manual' ? 'auto' : forTarget.decision;
    if (decision === 'rejected') rej.push({ code: 'unmatched', message: `Release does not look like "${target.name}" (confidence ${(forTarget.confidence * 100).toFixed(0)}%${forTarget.vetoes.length ? `; ${forTarget.vetoes.join(', ')}` : ''})`, detail: { vetoes: forTarget.vetoes }, action: 'If this is the right release, use "Match manually" to override.' });
    else if (decision === 'ambiguous') rej.push({ code: 'ambiguous_match', message: `Match to "${target.name}" is uncertain (${(forTarget.confidence * 100).toFixed(0)}%)`, detail: { confidence: forTarget.confidence }, action: 'Review the matching signals; confirm manually if correct.' });
    if (better) rej.push({ code: 'unmatched', message: `Looks more like "${better.eventName}" (${(better.confidence * 100).toFixed(0)}%)`, detail: { betterEventId: better.eventId }, action: 'Open that event instead, or override the match.' });
    if (existing) {
      const up = isUpgrade(existing, { resolution: parsed.resolution, source: parsed.source }, profile);
      if (!up.upgrade) rej.push({ code: opts.upgrade || up.reason.startsWith('Candidate') ? 'not_an_upgrade' : 'already_exists', message: `Event already has a file: ${up.reason}`, action: 'Enable upgrades in the profile or raise the cutoff to allow better versions.' });
    }
    if (open) rej.push({ code: 'open_acquisition', message: 'An acquisition for this event is already in progress', action: 'Cancel the current acquisition first.' });
    if (failed.has(releaseId)) rej.push({ code: 'download_failed', message: 'This release previously failed for this event', action: 'Pick another release or retry manually.' });
    const acceptable = rej.length === 0;
    views.push({
      id: releaseId, guid: c.guid, title: c.title, indexer: c.indexer, indexerId: c.indexerId ?? null, protocol: c.protocol, size: c.size ?? null, seeders: c.seeders ?? null, leechers: c.leechers ?? null,
      publishDate: c.publishDate ?? null, ageHours: c.publishDate ? Math.round((nowMs - Date.parse(c.publishDate)) / 3600000) : null, infoUrl: c.infoUrl ?? null,
      downloadable: !!(c.downloadUrl || c.magnetUrl), resolution: parsed.resolution ?? null, source: parsed.source ?? null, codec: parsed.codec ?? null, group: parsed.group ?? null, languages: parsed.languages,
      quality: [parsed.resolution ? `${parsed.resolution}p` : null, parsed.source].filter(Boolean).join(' ') || 'Unknown', parsed, score: ev.score,
      match: { eventId: target.id, confidence: forTarget.confidence, decision, signals: forTarget.signals, vetoes: forTarget.vetoes }, betterMatch: better, rejections: rej, acceptable,
      autoGrabbable: acceptable && decision === 'auto',
    });
  }
  return views.sort((a, b) => Number(b.acceptable) - Number(a.acceptable) || b.score - a.score || (b.seeders ?? 0) - (a.seeders ?? 0));
}

export function globalSizeRejection(size: number, maxGB: number): Rejection {
  return { code: 'size_max', message: `${(size / 1024 ** 3).toFixed(2)} GB exceeds the global maximum size of ${maxGB} GB`, detail: { sizeGB: size / 1024 ** 3, maximumGB: maxGB }, action: 'Raise the global max size under Settings → Storage.' };
}

export async function searchReleases(ctx: AppContext, eventId: string, opts: { queries?: string[]; indexerIds?: number[]; interactive?: boolean; upgrade?: boolean } = {}) {
  const target = getEventRow(ctx, eventId);
  const profile = resolveProfile(ctx, target);
  const queries = (opts.queries?.length ? opts.queries : suggestEventQueries(ctx, eventId).slice(0, opts.interactive ? 6 : 5)).map((q) => q.trim()).filter(Boolean);
  const { candidates, sources } = await fetchCandidates(ctx, queries, { indexerIds: opts.indexerIds, interactive: opts.interactive });
  const results = buildViews(ctx, target, profile.config, candidates, { upgrade: opts.upgrade });
  ctx.db.run('UPDATE events SET last_searched_at = ? WHERE id = ?', now(), eventId);
  return { eventId, queries, profile: { id: profile.id, name: profile.name, source: profile.source }, sources, results };
}

export const releaseRow = (ctx: AppContext, id: string) => ctx.db.get<any>('SELECT * FROM releases WHERE id = ?', id);
void parseJson;
