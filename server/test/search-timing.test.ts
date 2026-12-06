import { describe, it, expect } from 'vitest';
import { testCtx } from './helpers';
import { saveIndexer } from '../src/services/integrations';
import { fetchCandidates, SearchUnavailable } from '../src/services/search';

const rel = (n: number) => ({ guid: `g${n}`, title: `AEW.Full.Gear.2026.1080p.WEB.h264-G${n}`, indexer: 'I', indexerId: 1, protocol: 'torrent', size: 3e9, seeders: 5, downloadUrl: 'http://x/d' });
const setup = (fetchImpl: any) => {
  const ctx = testCtx({ fetch: fetchImpl });
  saveIndexer(ctx, { kind: 'prowlarr', name: 'Prowlarr', config: { url: 'http://prowlarr:9696', apiKey: 'k' } });
  return ctx;
};
const json = (o: unknown) => new Response(JSON.stringify(o), { status: 200 });
const delay = (ms: number, signal?: AbortSignal) => new Promise<void>((res, rej) => { const t = setTimeout(res, ms); signal?.addEventListener('abort', () => { clearTimeout(t); rej(signal.reason); }); });

describe('interactive search timing', () => {
  it('runs queries concurrently (not one after another) and merges de-duplicated results in query order', async () => {
    let inFlight = 0, maxInFlight = 0;
    const ctx = setup(async (url: any) => {
      inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
      await delay(150); inFlight--;
      const q = new URL(String(url)).searchParams.get('query')!;
      return json(q === 'q1' ? [rel(1), rel(2)] : [rel(2), rel(3)]);
    });
    const t = Date.now();
    const r = await fetchCandidates(ctx, ['q1', 'q2', 'q3', 'q4', 'q5', 'q6'], { interactive: true });
    const took = Date.now() - t;
    expect(maxInFlight).toBe(3);                 // bounded concurrency
    expect(took).toBeLessThan(6 * 150 * 0.7);    // sequential would be >= 900ms
    expect(r.candidates.map((c) => c.guid)).toEqual(['g1', 'g2', 'g3']);
    expect(r.sources.map((s) => s.query)).toEqual(['q1', 'q2', 'q3', 'q4', 'q5', 'q6']);
    expect(r.sources.every((s) => typeof s.ms === 'number')).toBe(true);
  });

  it('a hung query times out on its own and the other queries still return', async () => {
    const ctx = setup(async (url: any, init: any) => {
      const q = new URL(String(url)).searchParams.get('query')!;
      if (q === 'slow') { await delay(10_000, init?.signal); }
      return json([rel(1)]);
    });
    const t = Date.now();
    const r = await fetchCandidates(ctx, ['slow', 'fast'], { interactive: true, timeoutMs: 120 });
    expect(Date.now() - t).toBeLessThan(2000);
    expect(r.candidates).toHaveLength(1);
    expect(r.sources.find((s) => s.query === 'slow')!.error).toMatch(/Timed out after/);
    expect(r.sources.find((s) => s.query === 'fast')).toMatchObject({ count: 1 });
  });

  it('stops starting new queries once the overall deadline is near, so the whole search stays bounded', async () => {
    const seen: string[] = [];
    const ctx = setup(async (url: any, init: any) => { const q = new URL(String(url)).searchParams.get('query')!; seen.push(q); if (q === 'a') return json([rel(1)]); await delay(10_000, init?.signal); return json([]); });
    const t = Date.now();
    const r = await fetchCandidates(ctx, ['a', 'b', 'c', 'd', 'e', 'f'], { interactive: true, timeoutMs: 400, deadlineMs: 2300 });
    expect(Date.now() - t).toBeLessThan(2700); // never exceeds the deadline by more than scheduling noise
    expect(r.sources.filter((s) => /Skipped/.test(s.error ?? '')).length).toBeGreaterThan(0);
    expect(seen.length).toBeLessThan(6);
  }, 8000);

  it('reports unavailable only when every query failed', async () => {
    const ctx = setup(async (_u: any, init: any) => { await delay(10_000, init?.signal); return json([]); });
    await expect(fetchCandidates(ctx, ['a', 'b'], { interactive: true, timeoutMs: 80 })).rejects.toBeInstanceOf(SearchUnavailable);
  });
});
