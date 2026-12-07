import type { AppContext } from './context';
import { getSetting } from './settings';
import { PosterFinder, SkyHookSource, TmdbSource, type PosterSource } from '../metadata/tmdb';

const RECHECK_MS = 7 * 86400000;
const MAX_PER_RUN = 40;

/**
 * Fill in artwork for events that have none: first from Radarr's keyless SkyHook proxy (on by default), then from TMDB
 * directly if a TMDB key is set in Settings → Metadata.
 * Never overrides a poster that a provider or the user set; misses are remembered for a week.
 */
export async function fillMissingPosters(ctx: AppContext, promotionId?: string) {
  const out = { checked: 0, found: 0, error: null as string | null };
  const md = getSetting(ctx, 'metadata') as { tmdbApiKey?: string; skyHookPosters?: boolean };
  const key = md.tmdbApiKey ?? '';
  const sources: PosterSource[] = [];
  if (md.skyHookPosters !== false) sources.push(new SkyHookSource((...a) => ctx.fetch(...a)));
  if (key.trim()) sources.push(new TmdbSource((...a) => ctx.fetch(...a), () => key));
  if (!sources.length) return out;
  const tmdb = new PosterFinder(sources);
  const cutoff = new Date(ctx.clock().getTime() - RECHECK_MS).toISOString();
  const rows = ctx.db.all<any>(
    `SELECT e.id, e.name, e.event_date, e.locked_fields, p.name promotion FROM events e JOIN promotions p ON p.id = e.promotion_id
     WHERE (e.poster_url IS NULL OR e.poster_url = '') AND p.removed_at IS NULL AND (e.poster_checked_at IS NULL OR e.poster_checked_at < ?)
     ${promotionId ? 'AND e.promotion_id = ?' : ''} ORDER BY e.event_date DESC LIMIT ${MAX_PER_RUN}`, ...(promotionId ? [cutoff, promotionId] : [cutoff]));
  for (const r of rows) {
    if ((r.locked_fields ?? '').includes('poster_url')) continue;
    try {
      const url = await tmdb.findPoster(r.promotion, r.name, r.event_date);
      out.checked++;
      ctx.db.run('UPDATE events SET poster_checked_at = ?' + (url ? ', poster_url = ?' : '') + ' WHERE id = ?', ...(url ? [ctx.clock().toISOString(), url, r.id] : [ctx.clock().toISOString(), r.id]));
      if (url) out.found++;
    } catch (e) {
      out.error = (e as Error).message;       // auth/network: stop, and retry next time (don't mark as checked)
      ctx.log.warn('poster lookup failed', { error: out.error });
      break;
    }
  }
  return out;
}
