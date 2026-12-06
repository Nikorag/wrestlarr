import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { Env } from './mocks';
import { testCtx, tmpDir, MockProvider, WWE, ev } from './helpers';
import type { AppContext } from '../src/services/context';
import { addPromotion, setMonitoring } from '../src/services/promotions';
import { deleteApp, saveApp, saveClient, saveIndexer } from '../src/services/integrations';
import { addRoot } from '../src/services/library';
import { ensureDefaultProfiles } from '../src/services/profiles';
import { setSetting } from '../src/services/settings';
import { handoffDue, handoffEvent, linkEvent, suggestLinks, syncExternal } from '../src/services/external';
import { runAutoSearch, autoSearchEvent, diagnoseEvent } from '../src/services/acquisition';
import { getEventRow, queryEvents } from '../src/services/events';

interface Arr { url: string; reqs: { method: string; url: string; body: any; key: string | undefined }[]; state: any; stop(): Promise<unknown>; down: boolean }
async function mockArr(kind: 'radarr' | 'sonarr', state: any): Promise<Arr> {
  const a: Arr = { url: '', reqs: [], state, down: false, stop: () => new Promise((r) => srv.close(r)) };
  const srv = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
      if (a.down) { res.writeHead(503); return res.end(); }
      const body = b ? JSON.parse(b) : undefined; a.reqs.push({ method: req.method!, url: req.url!, body, key: req.headers['x-api-key'] as string });
      const j = (o: unknown, s = 200) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
      if (req.headers['x-api-key'] !== 'arr-key') { res.writeHead(401); return res.end(); }
      const u = req.url!.split('?')[0];
      if (u === '/api/v3/system/status') return j({ appName: kind === 'radarr' ? 'Radarr' : 'Sonarr', version: '5.0.0' });
      if (u === '/api/v3/movie') return j(state.movies);
      if (u.startsWith('/api/v3/movie/')) return j(state.movies.find((m: any) => String(m.id) === u.split('/').pop()));
      if (u === '/api/v3/series') return j(state.series);
      if (u === '/api/v3/episode') return j(state.episodes);
      if (u.startsWith('/api/v3/episodefile/')) return j(state.files[u.split('/').pop()!]);
      if (u.startsWith('/api/v3/episode/')) return j(state.episodes.find((e: any) => String(e.id) === u.split('/').pop()));
      if (u === '/api/v3/queue') return j({ records: state.queue ?? [] });
      if (u === '/api/v3/command' || u === '/api/v3/release/push') return j({ id: 1, status: 'queued' }, 201);
      j({}, 404);
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r)); a.url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  return a;
}

let ctx: AppContext; let radarr: Arr; let sonarr: Arr; let env: Env; let ppvId: string; let rawId: string; let promoId: string; let external: string; let lib: string;
beforeEach(async () => {
  env = await new Env().start();
  external = tmpDir('ext-'); lib = tmpDir('lib-');
  fs.writeFileSync(path.join(external, 'WM42.mkv'), crypto.randomBytes(2048));
  fs.writeFileSync(path.join(external, 'Raw.mkv'), crypto.randomBytes(2048));
  radarr = await mockArr('radarr', { movies: [{ id: 7, title: 'WWE WrestleMania 42', year: 2026, hasFile: false, path: '/movies/x' }, { id: 8, title: 'Some Other Film', year: 2001 }], queue: [] });
  sonarr = await mockArr('sonarr', { series: [{ id: 3, title: 'WWE Raw', path: '/tv/raw', statistics: { episodeFileCount: 0 } }], episodes: [{ id: 301, airDate: '2026-04-13', airDateUtc: '2026-04-14T01:00:00Z', hasFile: false, episodeFileId: 0 }, { id: 302, airDate: '2026-04-20', hasFile: false }], files: { '55': { path: '/tv/raw/Raw.mkv', size: 2048, quality: { quality: { resolution: 720 } } } }, queue: [] });
  ctx = testCtx({ fetch: globalThis.fetch, metadata: [new MockProvider([WWE], [ev({ externalId: 'wm42', name: 'WrestleMania 42', date: '2026-04-18' }), ev({ externalId: 'raw1', name: 'RAW #1702', type: 'weekly_tv', date: '2026-04-13', programmeName: 'Raw' })])] });
  ensureDefaultProfiles(ctx); setSetting(ctx, 'naming', { minFileSizeMB: 0 });
  addRoot(ctx, lib);
  saveApp(ctx, { kind: 'radarr', name: 'Radarr', config: { url: radarr.url, apiKey: 'arr-key', pathMappings: [{ remote: '/movies', local: external }] } });
  saveApp(ctx, { kind: 'sonarr', name: 'Sonarr', config: { url: sonarr.url, apiKey: 'arr-key', pathMappings: [{ remote: '/tv/raw', local: external }] } });
  // native pieces exist too so we can prove they stay idle
  saveIndexer(ctx, { kind: 'prowlarr', name: 'Prowlarr', config: { url: `${env.url}/prowlarr`, apiKey: env.prowlarrKey } });
  saveClient(ctx, { name: 'qBit', type: 'qbittorrent', config: { url: env.url, urlBase: '/qb', username: 'admin', password: env.qbPass } });
  env.prowlarrReleases = [{ guid: 'g1', title: 'WWE.WrestleMania.42.2026.1080p.WEB.h264-HEEL' }];
  const promo = await addPromotion(ctx, { provider: 'mock', externalId: 'wwe-1', monitorFrom: null }); promoId = promo.id;
  setMonitoring(ctx, promoId, [{ contentType: 'weekly', enabled: true }]);
  const evs = queryEvents(ctx, { promotionId: promoId }).records;
  ppvId = evs.find((e) => e.eventType === 'ppv')!.id; rawId = evs.find((e) => e.eventType === 'weekly_tv')!.id;
});
afterEach(async () => { await radarr.stop(); await sonarr.stop(); await env.stop(); });

const useHybrid = () => { setSetting(ctx, 'acquisition', { mode: 'hybrid' }); setMonitoring(ctx, promoId, [{ contentType: 'ppv', acquisitionOwner: 'radarr' }, { contentType: 'weekly', acquisitionOwner: 'sonarr' }]); };
const appId = (kind: string) => ctx.db.get<any>('SELECT id FROM external_applications WHERE kind = ?', kind)!.id;

describe('Scenario C: hybrid mode', () => {
  it('native mode ignores external owners entirely', async () => {
    setMonitoring(ctx, promoId, [{ contentType: 'ppv', acquisitionOwner: 'radarr' }]);
    expect((await autoSearchEvent(ctx, ppvId)).outcome).toBe('grabbed');   // mode=native → Wrestlarr owns it
  });

  it('suggests and links the right Radarr movie, then hands off without any native download', async () => {
    useHybrid();
    const s = await suggestLinks(ctx, ppvId, appId('radarr'));
    expect(s[0]).toMatchObject({ externalId: '7', title: 'WWE WrestleMania 42 (2026)' });
    expect(s[0].similarity).toBeGreaterThanOrEqual(0.8); expect(s[1].similarity).toBeLessThan(0.3);

    // not linked yet → recorded as needing attention, no handoff, no native grab
    expect(await handoffDue(ctx)).toEqual({ handed: 0 });
    expect(await runAutoSearch(ctx)).toEqual({ searched: 0, grabbed: 0 });
    expect(JSON.stringify((await diagnoseEvent(ctx, ppvId)).recentAttempts)).toMatch(/Not linked/);

    linkEvent(ctx, ppvId, appId('radarr'), { externalType: 'movie', externalId: '7', title: 'WWE WrestleMania 42' });
    expect((await handoffDue(ctx)).handed).toBe(1);
    const cmd = radarr.reqs.find((r) => r.url === '/api/v3/command')!;
    expect(cmd.body).toEqual({ name: 'MoviesSearch', movieIds: [7] }); expect(cmd.key).toBe('arr-key');
    expect(ctx.db.get<any>('SELECT state, owner FROM acquisitions')).toEqual({ state: 'handed-off', owner: 'radarr' });
    expect(getEventRow(ctx, ppvId).acquisition_status).toBe('handed-off');

    // duplicate prevention: native search, a second handoff and a manual native grab are all blocked while handed off
    expect((await autoSearchEvent(ctx, ppvId, { force: true })).outcome).toBe('skipped');
    await expect(handoffEvent(ctx, ppvId, { owner: 'radarr' })).rejects.toMatchObject({ status: 409 });
    expect(radarr.reqs.filter((r) => r.url === '/api/v3/command')).toHaveLength(1);
    expect(ctx.db.get<any>('SELECT COUNT(*) n FROM downloads')!.n).toBe(0);
    expect(env.qbAdds).toHaveLength(0);

    // Radarr downloads…
    radarr.state.queue = [{ movieId: 7, status: 'downloading' }];
    await syncExternal(ctx);
    expect(ctx.db.get<any>('SELECT status FROM external_media_mappings')!.status).toBe('downloading');
    // …and finishes: the file is associated with the original Wrestlarr event
    radarr.state.queue = [];
    Object.assign(radarr.state.movies[0], { hasFile: true, movieFile: { path: '/movies/WM42.mkv', size: 2048, quality: { quality: { resolution: 1080 } } } });
    const r = await syncExternal(ctx);
    expect(r.completed).toBe(1);
    const f = ctx.db.get<any>('SELECT * FROM media_files')!;
    expect(f).toMatchObject({ event_id: ppvId, path: path.join(external, 'WM42.mkv'), import_mode: 'existing' });
    expect(getEventRow(ctx, ppvId).acquisition_status).toBe('acquired');
    expect(ctx.db.get<any>('SELECT state FROM acquisitions')!.state).toBe('imported');
    expect(ctx.db.get<any>('SELECT status FROM external_media_mappings')!.status).toBe('imported');
    expect(fs.existsSync(path.join(external, 'WM42.mkv'))).toBe(true);            // never moved or deleted
    expect(ctx.db.get<any>('SELECT COUNT(*) n FROM downloads')!.n).toBe(0);
  });

  it('push method: Wrestlarr identifies the release and pushes it to Radarr', async () => {
    useHybrid(); setSetting(ctx, 'acquisition', { handoffMethod: 'push' });
    linkEvent(ctx, ppvId, appId('radarr'), { externalType: 'movie', externalId: '7' });
    await handoffEvent(ctx, ppvId);
    const push = radarr.reqs.find((r) => r.url === '/api/v3/release/push')!;
    expect(push.body).toMatchObject({ title: 'WWE.WrestleMania.42.2026.1080p.WEB.h264-HEEL', protocol: 'Torrent' });
    expect(push.body.downloadUrl).toContain('/dl/');
    expect(ctx.db.get<any>('SELECT release_id FROM acquisitions')!.release_id).toBeTruthy();
    expect(env.qbAdds).toHaveLength(0);
  });

  it('routes weekly TV to Sonarr by resolving the episode from the air date', async () => {
    useHybrid();
    linkEvent(ctx, rawId, appId('sonarr'), { externalType: 'series', externalId: '3', title: 'WWE Raw' });
    await handoffEvent(ctx, rawId);
    expect(sonarr.reqs.find((r) => r.url === '/api/v3/command')!.body).toEqual({ name: 'EpisodeSearch', episodeIds: [301] });   // 2026-04-13 ≈ airDateUtc 2026-04-14
    expect(radarr.reqs.some((r) => r.url === '/api/v3/command')).toBe(false);
    sonarr.state.episodes[0] = { ...sonarr.state.episodes[0], hasFile: true, episodeFileId: 55 };
    await syncExternal(ctx);
    expect(ctx.db.get<any>('SELECT path FROM media_files')!.path).toBe(path.join(external, 'Raw.mkv'));
    expect(getEventRow(ctx, rawId).acquisition_status).toBe('acquired');
  });

  it('can optionally import the external file into the Wrestlarr library (hardlink)', async () => {
    useHybrid(); setSetting(ctx, 'acquisition', { importExternalFiles: 'import' });
    linkEvent(ctx, ppvId, appId('radarr'), { externalType: 'movie', externalId: '7' });
    await handoffEvent(ctx, ppvId);
    Object.assign(radarr.state.movies[0], { hasFile: true, movieFile: { path: '/movies/WM42.mkv', size: 2048 } });
    await syncExternal(ctx);
    const f = ctx.db.get<any>('SELECT * FROM media_files')!;
    expect(f.path.startsWith(lib)).toBe(true); expect(f.import_mode).toBe('hardlink');
  });

  it('keeps state when the external app is down and reports it; recovers afterwards', async () => {
    useHybrid(); linkEvent(ctx, ppvId, appId('radarr'), { externalType: 'movie', externalId: '7' });
    await handoffEvent(ctx, ppvId);
    radarr.down = true;
    const r = await syncExternal(ctx);
    expect(r.unreachable).toEqual(['Radarr']);
    expect(ctx.db.get<any>('SELECT state FROM acquisitions')!.state).toBe('handed-off');
    expect(ctx.db.get<any>("SELECT COUNT(*) n FROM activity_log WHERE type='external.unavailable'")!.n).toBe(1);
    radarr.down = false;
    expect((await syncExternal(ctx)).unreachable).toEqual([]);
  });

  it('a failing hand-off (app down) creates no acquisition and can be retried', async () => {
    useHybrid(); linkEvent(ctx, ppvId, appId('radarr'), { externalType: 'movie', externalId: '7' });
    radarr.down = true;
    await expect(handoffEvent(ctx, ppvId)).rejects.toMatchObject({ status: 502 });
    expect(ctx.db.get<any>('SELECT COUNT(*) n FROM acquisitions')!.n).toBe(0);
    radarr.down = false;
    await expect(handoffEvent(ctx, ppvId)).resolves.toMatchObject({ owner: 'radarr' });
  });

  it('times out stalled hand-offs for manual intervention', async () => {
    useHybrid(); setSetting(ctx, 'acquisition', { handoffTimeoutDays: 1 });
    linkEvent(ctx, ppvId, appId('radarr'), { externalType: 'movie', externalId: '7' });
    await handoffEvent(ctx, ppvId);
    ctx.db.run("UPDATE acquisitions SET created_at = '2026-04-01T00:00:00Z'");
    const r = await syncExternal(ctx);
    expect(r.timedOut).toBe(1);
    expect(ctx.db.get<any>('SELECT state FROM acquisitions')!.state).toBe('failed');
  });

  it('removing an integration keeps events, files, history and mappings', async () => {
    useHybrid(); linkEvent(ctx, ppvId, appId('radarr'), { externalType: 'movie', externalId: '7' });
    await handoffEvent(ctx, ppvId);
    Object.assign(radarr.state.movies[0], { hasFile: true, movieFile: { path: '/movies/WM42.mkv', size: 2048 } });
    await syncExternal(ctx);
    const before = { events: ctx.db.get<any>('SELECT COUNT(*) n FROM events')!.n, files: ctx.db.get<any>('SELECT COUNT(*) n FROM media_files')!.n, attempts: ctx.db.get<any>('SELECT COUNT(*) n FROM acquisition_attempts')!.n };
    deleteApp(ctx, appId('radarr'));
    expect(ctx.db.get<any>('SELECT COUNT(*) n FROM events')!.n).toBe(before.events);
    expect(ctx.db.get<any>('SELECT COUNT(*) n FROM media_files')!.n).toBe(before.files);
    expect(ctx.db.get<any>('SELECT COUNT(*) n FROM acquisition_attempts')!.n).toBe(before.attempts);
    expect(ctx.db.get<any>('SELECT status, application_id FROM external_media_mappings')).toEqual({ status: 'orphaned', application_id: null });
    expect(getEventRow(ctx, ppvId).acquisition_status).toBe('acquired');
  });

  it('rejects mismatched link types', () => {
    expect(() => linkEvent(ctx, ppvId, appId('radarr'), { externalType: 'series', externalId: '1' })).toThrow(/movies/);
  });
});
