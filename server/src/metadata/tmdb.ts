import type { FetchLike } from '../services/context';
import { normalizeText, tokenize } from '../parser/normalize';

const TMDB_API = 'https://api.themoviedb.org/3';
const SKYHOOK_API = 'https://api.radarr.video/v1';
export const TMDB_IMAGE_BASE = 'https://image.tmdb.org/t/p/w500';
const USER_AGENT = 'Wrestlarr/1.0 (+https://github.com/Nikorag/wrestlarr)';

/** A movie-like search hit from any artwork source, normalised. */
export interface PosterCandidate { title?: string; originalTitle?: string; year?: number | null; poster?: string | null }

const STOP = new Set(['the', 'a', 'an', 'of', 'and', 'ppv', 'ple', 'live', 'wrestling', 'presents']);
const ids = (s: string) => tokenize(s).filter((t) => !STOP.has(t));

function f1(a: string[], b: string[]) {
  if (!a.length || !b.length) return 0;
  const sa = new Set(a), sb = new Set(b);
  const hit = [...sa].filter((t) => sb.has(t)).length;
  if (!hit) return 0;
  const p = hit / sa.size, r = hit / sb.size;
  return (2 * p * r) / (p + r);
}

/**
 * Pure: choose the best poster among search hits for an event, or null.
 * Wrestling PPVs are usually filed as movies titled like "WWE Royal Rumble 2024". We require a strong title
 * match (same event number) and a release year within a year of the event, so a different edition's
 * artwork is never used. The exact year beats an adjacent one.
 */
export function pickPoster(results: PosterCandidate[], promotion: string, eventName: string, eventDate?: string | null): string | null {
  const year = eventDate ? Number(eventDate.slice(0, 4)) : null;
  const want = ids(`${promotion} ${eventName}`);
  const wantNoPromo = ids(eventName);
  const nums = (t: string[]) => t.filter((x) => /^\d{1,3}$/.test(x));
  let best: { score: number; url: string } | null = null;
  for (const r of results) {
    if (!r.poster) continue;
    const titles = [r.title, r.originalTitle].filter(Boolean) as string[];
    if (!titles.length) continue;
    let score = 0;
    for (const t of titles) {
      const tt = ids(t);
      score = Math.max(score, f1(tt, want), f1(tt, wantNoPromo) * 0.95);
      const wn = nums(wantNoPromo), tn = nums(tt);
      if (wn.length && tn.length && !wn.some((n) => tn.includes(n))) score = 0;   // a numbered event must carry the same number
    }
    const ry = r.year ?? null;
    if (year && ry && Math.abs(ry - year) > 1) continue;
    if (year && !ry) score *= 0.8;
    if (year && ry && ry !== year) score *= 0.85;   // adjacent year only as a fallback (Dec/Jan events)
    if (score >= 0.7 && (!best || score > best.score)) best = { score, url: r.poster };
  }
  return best ? best.url : null;
}

export interface PosterSource { readonly id: string; search(query: string, year?: number): Promise<PosterCandidate[]> }

/** Radarr's hosted metadata proxy in front of TMDB: keyless. Unofficial use; failures just mean no artwork. */
export class SkyHookSource implements PosterSource {
  readonly id = 'skyhook';
  constructor(private fetchImpl: FetchLike) {}
  async search(query: string, year?: number): Promise<PosterCandidate[]> {
    const qs = new URLSearchParams({ q: query }); if (year) qs.set('year', String(year));
    const res = await this.fetchImpl(`${SKYHOOK_API}/search?${qs}`, { signal: AbortSignal.timeout(12000), headers: { accept: 'application/json', 'user-agent': USER_AGENT } });
    if (!res.ok) throw new Error(`SkyHook HTTP ${res.status}`);
    const body = (await res.json()) as any[];
    if (!Array.isArray(body)) throw new Error('SkyHook returned an unexpected response');
    return body.map((m) => {
      const url: string | undefined = (m.Images ?? []).find((i: any) => i?.CoverType === 'Poster')?.Url;
      return { title: m.Title, originalTitle: m.OriginalTitle, year: typeof m.Year === 'number' ? m.Year : null, poster: url ? url.replace('/t/p/original/', '/t/p/w500/') : null };
    });
  }
}

/** TMDB directly, with the user's own v3 key or v4 read-access token. */
export class TmdbSource implements PosterSource {
  readonly id = 'tmdb';
  constructor(private fetchImpl: FetchLike, private key: () => string) {}
  async search(query: string, year?: number): Promise<PosterCandidate[]> {
    const k = this.key().trim();
    const bearer = k.length > 60;   // v4 tokens are long JWTs sent as a bearer; v3 keys go in the query string
    const qs = new URLSearchParams({ query, include_adult: 'false', language: 'en-US' });
    if (year) qs.set('year', String(year));
    if (!bearer) qs.set('api_key', k);
    const res = await this.fetchImpl(`${TMDB_API}/search/movie?${qs}`, { signal: AbortSignal.timeout(12000), headers: { accept: 'application/json', ...(bearer ? { authorization: `Bearer ${k}` } : {}) } });
    if (res.status === 401) throw new Error('TMDB rejected the API key');
    if (!res.ok) throw new Error(`TMDB HTTP ${res.status}`);
    const body = (await res.json()) as { results?: any[] };
    return (body.results ?? []).map((r) => ({ title: r.title, originalTitle: r.original_title, year: r.release_date ? Number(String(r.release_date).slice(0, 4)) || null : null, poster: r.poster_path ? `${TMDB_IMAGE_BASE}${r.poster_path}` : null }));
  }
}

/** Tries each source in order; a source that errors is skipped. Throws only if nothing was found and every source failed. */
export class PosterFinder {
  constructor(private sources: PosterSource[]) {}
  get enabled() { return this.sources.length > 0; }
  async findPoster(promotion: string, eventName: string, eventDate?: string | null): Promise<string | null> {
    const year = eventDate ? Number(eventDate.slice(0, 4)) : undefined;
    const errors: string[] = [];
    for (const src of this.sources) {
      try {
        const seen = new Set<string>();
        for (const q of [`${promotion} ${eventName}`, eventName]) {
          const nq = normalizeText(q); if (seen.has(nq)) continue; seen.add(nq);
          const hit = pickPoster(await src.search(q), promotion, eventName, eventDate) ?? (year ? pickPoster(await src.search(q, year), promotion, eventName, eventDate) : null);
          if (hit) return hit;
        }
      } catch (e) { errors.push((e as Error).message); }
    }
    if (errors.length && errors.length === this.sources.length) throw new Error(errors.join('; '));
    return null;
  }
}
