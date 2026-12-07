import type { FetchLike } from '../services/context';
import { normalizeText, tokenize } from '../parser/normalize';

const API = 'https://api.themoviedb.org/3';
export const TMDB_IMAGE_BASE = 'https://image.tmdb.org/t/p/w500';

interface TmdbMovie { title?: string; original_title?: string; release_date?: string; poster_path?: string | null; popularity?: number }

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
 * Pure: choose the best poster among TMDB movie results for an event, or null.
 * Wrestling PPVs are usually filed as movies titled like "WWE Royal Rumble 2024". We require a strong title
 * match (same event number, same promotion when the title names one) and a release year within a year of the
 * event, so a different edition's artwork is never used.
 */
export function pickPoster(results: TmdbMovie[], promotion: string, eventName: string, eventDate?: string | null): string | null {
  const year = eventDate ? Number(eventDate.slice(0, 4)) : null;
  const want = ids(`${promotion} ${eventName}`);
  const wantNoPromo = ids(eventName);
  const nums = (t: string[]) => t.filter((x) => /^\d{1,3}$/.test(x));
  let best: { score: number; path: string } | null = null;
  for (const r of results) {
    if (!r.poster_path) continue;
    const titles = [r.title, r.original_title].filter(Boolean) as string[];
    if (!titles.length) continue;
    let score = 0;
    for (const t of titles) {
      const tt = ids(t);
      score = Math.max(score, f1(tt, want), f1(tt, wantNoPromo) * 0.95);
      // a numbered event ("WrestleMania 42") must carry the same number
      const wn = nums(wantNoPromo), tn = nums(tt);
      if (wn.length && tn.length && !wn.some((n) => tn.includes(n))) score = 0;
    }
    const ry = r.release_date ? Number(r.release_date.slice(0, 4)) : null;
    if (year && ry && Math.abs(ry - year) > 1) continue;
    if (year && !ry) score *= 0.8;
    if (year && ry && ry !== year) score *= 0.85;   // adjacent year only as a fallback (Dec/Jan events); the exact year wins
    if (score >= 0.7 && (!best || score > best.score)) best = { score, path: r.poster_path };
  }
  return best ? `${TMDB_IMAGE_BASE}${best.path}` : null;
}

export class TmdbPosters {
  constructor(private fetchImpl: FetchLike, private key: () => string) {}
  get enabled() { return this.key().trim().length > 0; }

  private async search(query: string, year?: number): Promise<TmdbMovie[]> {
    const k = this.key().trim();
    // v4 "read access tokens" are long JWTs sent as a bearer; v3 keys go in the query string
    const bearer = k.length > 60;
    const qs = new URLSearchParams({ query, include_adult: 'false', language: 'en-US' });
    if (year) qs.set('year', String(year));
    if (!bearer) qs.set('api_key', k);
    const res = await this.fetchImpl(`${API}/search/movie?${qs}`, { signal: AbortSignal.timeout(12000), headers: { accept: 'application/json', ...(bearer ? { authorization: `Bearer ${k}` } : {}) } });
    if (res.status === 401) throw new Error('TMDB rejected the API key');
    if (!res.ok) throw new Error(`TMDB HTTP ${res.status}`);
    const body = (await res.json()) as { results?: TmdbMovie[] };
    return body.results ?? [];
  }

  /** Best-effort poster URL for an event; null if TMDB has nothing convincing. Throws only on auth/network problems. */
  async findPoster(promotion: string, eventName: string, eventDate?: string | null): Promise<string | null> {
    if (!this.enabled) return null;
    const year = eventDate ? Number(eventDate.slice(0, 4)) : undefined;
    const seen = new Set<string>();
    for (const q of [`${promotion} ${eventName}`, eventName]) {
      const nq = normalizeText(q); if (seen.has(nq)) continue; seen.add(nq);
      const hit = pickPoster(await this.search(q), promotion, eventName, eventDate) ?? (year ? pickPoster(await this.search(q, year), promotion, eventName, eventDate) : null);
      if (hit) return hit;
    }
    return null;
  }
}
