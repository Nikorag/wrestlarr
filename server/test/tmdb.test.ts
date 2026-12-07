import { describe, it, expect } from 'vitest';
import { pickPoster, PosterFinder, SkyHookSource, type PosterCandidate } from '../src/metadata/tmdb';
import { fillMissingPosters } from '../src/services/posters';
import { addPromotion } from '../src/services/promotions';
import { setSetting } from '../src/services/settings';
import { createManualEvent, getEventRow } from '../src/services/events';
import { testCtx, MockProvider, WWE } from './helpers';

const m = (title: string, year: number, poster: string | null = 'http://img/p.jpg'): PosterCandidate => ({ title, year, poster });

describe('pickPoster', () => {
  it('matches the right edition by title and year', () => {
    const r = [m('WWE Royal Rumble 2023', 2023, 'http://img/old.jpg'), m('WWE Royal Rumble 2024', 2024, 'http://img/new.jpg')];
    expect(pickPoster(r, 'WWE', 'Royal Rumble', '2024-01-27')).toBe('http://img/new.jpg');
  });
  it('rejects a different number or a far-off year', () => {
    expect(pickPoster([m('WWE WrestleMania 41', 2025)], 'WWE', 'WrestleMania 42', '2026-04-18')).toBeNull();
    expect(pickPoster([m('AEW Full Gear', 2019)], 'AEW', 'Full Gear', '2026-11-21')).toBeNull();
  });
  it('ignores results with no poster and weak title matches', () => {
    expect(pickPoster([m('AEW Full Gear', 2026, null)], 'AEW', 'Full Gear', '2026-11-21')).toBeNull();
    expect(pickPoster([m('Gear Fighters', 2026)], 'AEW', 'Full Gear', '2026-11-21')).toBeNull();
  });
});

describe('SkyHookSource', () => {
  it('maps Radarr SkyHook results and rewrites poster size', async () => {
    let url = '';
    const f = (async (u: any) => { url = String(u); return new Response(JSON.stringify([{ Title: 'AEW Worlds End 2026', OriginalTitle: 'AEW Worlds End 2026', Year: 2026, Images: [{ CoverType: 'Fanart', Url: 'https://image.tmdb.org/t/p/original/f.jpg' }, { CoverType: 'Poster', Url: 'https://image.tmdb.org/t/p/original/p.jpg' }] }])); }) as any;
    const out = await new SkyHookSource(f).search('AEW Worlds End 2026', 2026);
    expect(url).toContain('api.radarr.video/v1/search?q=AEW+Worlds+End+2026&year=2026');
    expect(out[0]).toMatchObject({ title: 'AEW Worlds End 2026', year: 2026, poster: 'https://image.tmdb.org/t/p/w500/p.jpg' });
  });
});

describe('PosterFinder', () => {
  const ok: any = { id: 'a', search: async () => [m('AEW Full Gear 2026', 2026, 'http://img/ok.jpg')] };
  const bad: any = { id: 'b', search: async () => { throw new Error('down'); } };
  it('falls through a failing source to the next', async () => {
    expect(await new PosterFinder([bad, ok]).findPoster('AEW', 'Full Gear 2026', '2026-11-21')).toBe('http://img/ok.jpg');
  });
  it('throws only when every source failed', async () => {
    await expect(new PosterFinder([bad]).findPoster('AEW', 'Full Gear', '2026-11-21')).rejects.toThrow('down');
    expect(await new PosterFinder([{ id: 'e', search: async () => [] }, bad]).findPoster('AEW', 'Full Gear', '2026-11-21')).toBeNull();
  });
});

describe('fillMissingPosters', () => {
  const rr = (u: any) => String(u).includes('radarr.video')
    ? new Response(JSON.stringify([{ Title: 'WWE Royal Rumble 2024', Year: 2024, Images: [{ CoverType: 'Poster', Url: 'https://image.tmdb.org/t/p/original/rr.jpg' }] }]))
    : new Response(JSON.stringify({ results: [] }));
  const setup = async (fetch: any, md: any = { skyHookPosters: true }) => {
    const ctx = testCtx({ fetch, metadata: [new MockProvider([WWE], [])] });
    const promo = await addPromotion(ctx, { provider: 'mock', externalId: 'wwe-1', discoverEvents: false, monitorFrom: null });
    setSetting(ctx, 'metadata', md);
    return { ctx, promo };
  };
  it('does nothing when every source is off', async () => {
    let calls = 0;
    const { ctx, promo } = await setup((async () => { calls++; return new Response('{}'); }) as any, { skyHookPosters: false, tmdbApiKey: '' });
    createManualEvent(ctx, { promotionId: promo.id, name: 'Royal Rumble', date: '2024-01-27' });
    expect((await fillMissingPosters(ctx)).checked).toBe(0); expect(calls).toBe(0);
  });
  it('sets a poster keylessly, never overrides one, and remembers misses', async () => {
    let calls = 0;
    const { ctx, promo } = await setup((async (u: any) => { calls++; return rr(u); }) as any);
    const a = createManualEvent(ctx, { promotionId: promo.id, name: 'Royal Rumble', date: '2024-01-27' }) as any;
    const b = createManualEvent(ctx, { promotionId: promo.id, name: 'Unknown Show', date: '2024-02-01' }) as any;
    const c = createManualEvent(ctx, { promotionId: promo.id, name: 'Has Poster', date: '2024-03-01', posterUrl: 'http://x/own.jpg' }) as any;
    expect((await fillMissingPosters(ctx)).found).toBe(1);
    expect(getEventRow(ctx, a.id ?? a.eventId).poster_url).toBe('https://image.tmdb.org/t/p/w500/rr.jpg');
    expect(getEventRow(ctx, b.id ?? b.eventId).poster_url).toBeNull();
    expect(getEventRow(ctx, c.id ?? c.eventId).poster_url).toBe('http://x/own.jpg');
    const before = calls; await fillMissingPosters(ctx);
    expect(calls).toBe(before);
  });
  it('uses the TMDB key as a fallback and retries later when all sources fail', async () => {
    const { ctx, promo } = await setup((async (u: any) => String(u).includes('radarr.video') ? new Response('{}', { status: 500 }) : new Response('{}', { status: 401 })) as any, { skyHookPosters: true, tmdbApiKey: 'bad' });
    const a = createManualEvent(ctx, { promotionId: promo.id, name: 'Royal Rumble', date: '2024-01-27' }) as any;
    const r = await fillMissingPosters(ctx);
    expect(r.error).toMatch(/SkyHook HTTP 500.*rejected/);
    expect(getEventRow(ctx, a.id ?? a.eventId).poster_checked_at).toBeNull();
  });
});
