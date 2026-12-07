import { describe, it, expect } from 'vitest';
import { pickPoster } from '../src/metadata/tmdb';
import { fillMissingPosters } from '../src/services/posters';
import { addPromotion } from '../src/services/promotions';
import { setSetting } from '../src/services/settings';
import { createManualEvent, getEventRow } from '../src/services/events';
import { testCtx, MockProvider, WWE } from './helpers';

const m = (title: string, date: string, poster: string | null = '/p.jpg') => ({ title, release_date: date, poster_path: poster });

describe('pickPoster', () => {
  it('matches the right edition by title and year', () => {
    const r = [m('WWE Royal Rumble 2023', '2023-01-28', '/old.jpg'), m('WWE Royal Rumble 2024', '2024-01-27', '/new.jpg')];
    expect(pickPoster(r, 'WWE', 'Royal Rumble', '2024-01-27')).toBe('https://image.tmdb.org/t/p/w500/new.jpg');
  });
  it('rejects a different number or a far-off year', () => {
    expect(pickPoster([m('WWE WrestleMania 41', '2025-04-19')], 'WWE', 'WrestleMania 42', '2026-04-18')).toBeNull();
    expect(pickPoster([m('AEW Full Gear', '2019-11-09')], 'AEW', 'Full Gear', '2026-11-21')).toBeNull();
  });
  it('ignores results with no poster and weak title matches', () => {
    expect(pickPoster([m('AEW Full Gear', '2026-11-21', null)], 'AEW', 'Full Gear', '2026-11-21')).toBeNull();
    expect(pickPoster([m('Gear Fighters', '2026-01-01')], 'AEW', 'Full Gear', '2026-11-21')).toBeNull();
  });
});

describe('fillMissingPosters', () => {
  const setup = async (fetch: any) => {
    const ctx = testCtx({ fetch, metadata: [new MockProvider([WWE], [])] });
    const promo = await addPromotion(ctx, { provider: 'mock', externalId: 'wwe-1', discoverEvents: false, monitorFrom: null });
    return { ctx, promo };
  };
  it('does nothing without a key', async () => {
    let calls = 0;
    const { ctx, promo } = await setup((async () => { calls++; return new Response('{}'); }) as any);
    createManualEvent(ctx, { promotionId: promo.id, name: 'Royal Rumble', date: '2024-01-27' });
    expect((await fillMissingPosters(ctx)).checked).toBe(0); expect(calls).toBe(0);
  });
  it('sets a poster, never overrides one, and remembers misses', async () => {
    let calls = 0;
    const f = (async (u: any) => { calls++; expect(String(u)).toContain('api_key=KEY'); return new Response(JSON.stringify({ results: [m('WWE Royal Rumble 2024', '2024-01-27', '/rr.jpg')] }), { status: 200 }); }) as any;
    const { ctx, promo } = await setup(f);
    setSetting(ctx, 'metadata', { tmdbApiKey: 'KEY' } as any);
    const a = createManualEvent(ctx, { promotionId: promo.id, name: 'Royal Rumble', date: '2024-01-27' }) as any;
    const b = createManualEvent(ctx, { promotionId: promo.id, name: 'Unknown Show', date: '2024-02-01' }) as any;
    const c = createManualEvent(ctx, { promotionId: promo.id, name: 'Has Poster', date: '2024-03-01', posterUrl: 'http://x/own.jpg' }) as any;
    const r = await fillMissingPosters(ctx);
    expect(r.found).toBe(1);
    expect(getEventRow(ctx, a.id ?? a.eventId).poster_url).toBe('https://image.tmdb.org/t/p/w500/rr.jpg');
    expect(getEventRow(ctx, b.id ?? b.eventId).poster_url).toBeNull();
    expect(getEventRow(ctx, c.id ?? c.eventId).poster_url).toBe('http://x/own.jpg');
    const before = calls; await fillMissingPosters(ctx);
    expect(calls).toBe(before);   // the miss is not retried straight away
  });
  it('stops and retries later on a bad key', async () => {
    const { ctx, promo } = await setup((async () => new Response('{}', { status: 401 })) as any);
    setSetting(ctx, 'metadata', { tmdbApiKey: 'bad' } as any);
    const a = createManualEvent(ctx, { promotionId: promo.id, name: 'Royal Rumble', date: '2024-01-27' }) as any;
    const r = await fillMissingPosters(ctx);
    expect(r.error).toMatch(/rejected/);
    expect(getEventRow(ctx, a.id ?? a.eventId).poster_checked_at).toBeNull();
  });
});
