import type { EventResult, ListEventsOptions, MetadataProvider, PromotionResult } from './provider';
import type { FetchLike } from '../services/context';
import { detectPart, inferEventType, inferProgramme } from '../knowledge/classify';
import { normalizeText } from '../parser/normalize';

const BASE = 'https://www.thesportsdb.com/api/v1/json';

/**
 * TheSportsDB (https://www.thesportsdb.com) metadata provider. Uses the public test key by default;
 * a premium key can be configured. The free tier returns limited rows per request, which is why
 * discovery combines the season listing with "next events" and runs repeatedly.
 */
export class TheSportsDbProvider implements MetadataProvider {
  readonly id = 'thesportsdb';
  readonly label = 'TheSportsDB';
  constructor(private fetchImpl: FetchLike, private apiKey = () => '123') {}

  private async get<T = any>(path: string): Promise<T | null> {
    const res = await this.fetchImpl(`${BASE}/${this.apiKey()}/${path}`, { signal: AbortSignal.timeout(15000), headers: { accept: 'application/json' } });
    if (res.status === 429) throw new Error('TheSportsDB rate limit reached; will retry later');
    if (!res.ok) throw new Error(`TheSportsDB HTTP ${res.status}`);
    const text = await res.text();
    try { return JSON.parse(text) as T; } catch { throw new Error('TheSportsDB returned a non-JSON response'); }
  }

  async searchPromotions(query: string): Promise<PromotionResult[]> {
    // TheSportsDB has no free-text league search; resolve through event search (league is on each event).
    const id = await this.resolvePromotionId(query).catch(() => null);
    if (!id) return [];
    const p = await this.getPromotion(id).catch(() => null);
    return p ? [p] : [];
  }

  async getPromotion(externalId: string): Promise<PromotionResult | null> {
    const d = await this.get<{ leagues?: any[] }>(`lookupleague.php?id=${encodeURIComponent(externalId)}`);
    const l = d?.leagues?.[0];
    if (!l) return null;
    const aliases = String(l.strLeagueAlternate ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    return {
      provider: this.id, externalId: String(l.idLeague), name: l.strLeague, aliases,
      description: l.strDescriptionEN ?? null, country: l.strCountry ?? null,
      website: l.strWebsite ? (String(l.strWebsite).startsWith('http') ? l.strWebsite : `https://${l.strWebsite}`) : null,
      logoUrl: l.strBadge ?? l.strLogo ?? null, bannerUrl: l.strBanner ?? l.strFanart1 ?? null, active: true, promotionType: 'wrestling',
    };
  }

  async resolvePromotionId(name: string): Promise<string | null> {
    const d = await this.get<{ event?: any[] }>(`searchevents.php?e=${encodeURIComponent(name)}`);
    const want = normalizeText(name);
    const leagues = new Map<string, string>();
    for (const e of d?.event ?? []) if (e.strSport === 'Fighting' || /wrestl/i.test(e.strLeague ?? '')) leagues.set(String(e.idLeague), String(e.strLeague));
    for (const [id, n] of leagues) if (normalizeText(n) === want || want.startsWith(normalizeText(n))) return id;
    return null;
  }

  async listEvents(promotion: { name: string; externalIds: Record<string, string> }, opts: ListEventsOptions = {}): Promise<EventResult[]> {
    const leagueId = promotion.externalIds[this.id];
    if (!leagueId) return [];
    const year = new Date().getUTCFullYear();
    const seasons = opts.seasons ?? [String(year), String(year + 1)];
    const rows: any[] = [];
    const errors: string[] = [];
    for (const s of seasons) {
      try { const d = await this.get<{ events?: any[] }>(`eventsseason.php?id=${leagueId}&s=${s}`); rows.push(...(d?.events ?? [])); } catch (e) { errors.push((e as Error).message); }
    }
    if (opts.includeUpcoming !== false) {
      try { const d = await this.get<{ events?: any[] }>(`eventsnextleague.php?id=${leagueId}`); rows.push(...(d?.events ?? [])); } catch (e) { errors.push((e as Error).message); }
    }
    if (!rows.length && errors.length) throw new Error(errors[0]);
    const seen = new Set<string>();
    return rows.filter((r) => { const id = String(r.idEvent); if (seen.has(id)) return false; seen.add(id); return true; }).map((r) => this.mapEvent(r, promotion.name, leagueId));
  }

  mapEvent(r: any, _promoName: string, leagueId: string): EventResult {
    // Prefer the venue-local date/time: strTimestamp/dateEvent are UTC, which puts US evening shows on the next day.
    const ts: string | undefined = r.strTimestamp || undefined;
    const local = /^\d{4}-\d{2}-\d{2}$/.test(r.dateEventLocal ?? '');
    const date = (local ? r.dateEventLocal : ts?.slice(0, 10) || r.dateEvent || null) as string | null;
    const lt = local && r.strTimeLocal && r.strTimeLocal !== '00:00:00' ? String(r.strTimeLocal).slice(0, 5) : null;
    const time = lt ?? (local ? null : ts && ts.length >= 16 ? ts.slice(11, 16) : r.strTime && r.strTime !== '00:00:00' ? String(r.strTime).slice(0, 5) : null);
    const name = String(r.strEvent ?? '').trim();
    const part = detectPart(name);
    const type = inferEventType(part?.parent ?? name);
    const status = /postponed|ppd/i.test(r.strStatus ?? '') ? 'postponed' : /cancel|canc/i.test(r.strStatus ?? '') ? 'cancelled' : /^(ft|aot|aet|pen|match finished)/i.test(r.strStatus ?? '') ? 'completed' : 'scheduled';
    return {
      provider: this.id, externalId: String(r.idEvent), promotionExternalId: leagueId,
      name: part ? name : name, aliases: r.strEventAlternate ? String(r.strEventAlternate).split(',').map((s: string) => s.trim()).filter(Boolean) : [],
      date, time, datePrecision: date ? 'exact' : 'tbd', venue: r.strVenue || null, city: r.strCity || null, country: r.strCountry || null,
      type, status, description: r.strDescriptionEN || null, posterUrl: r.strPoster || r.strThumb || r.strBanner || null,
      season: r.strSeason ?? null, episode: null,
      programmeName: type === 'weekly_tv' ? inferProgramme(name) : null,
      parentName: part?.parent ?? null, partNumber: part?.part ?? null, partName: part?.partName ?? null,
      raw: r,
    };
  }
}
