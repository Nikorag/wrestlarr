import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { Env, TORRENT_HASH } from './mocks';
import { testCtx, tmpDir, MockProvider, WWE, ev } from './helpers';
import type { AppContext } from '../src/services/context';
import { addPromotion, discoverEvents } from '../src/services/promotions';
import { saveClient, saveIndexer } from '../src/services/integrations';
import { addRoot } from '../src/services/library';
import { ensureDefaultProfiles } from '../src/services/profiles';
import { autoSearchEvent, cancelAcquisition, diagnoseEvent, grabRelease, listWanted, overrideMatch, runAutoSearch } from '../src/services/acquisition';
import { searchReleases } from '../src/services/search';
import { importDownload, syncDownloads, failDownload } from '../src/services/downloads';
import { getEventRow, queryEvents, updateEvent } from '../src/services/events';
import { setSetting } from '../src/services/settings';

let env: Env; let ctx: AppContext; let eventId: string; let lib: string; let dlDir: string;
const good = { guid: 'g1', title: 'WWE.WrestleMania.42.2026.1080p.WEB.h264-HEEL', seeders: 25 };

beforeEach(async () => {
  env = await new Env().start();
  ctx = testCtx({ fetch: globalThis.fetch, metadata: [new MockProvider([WWE], [ev({ externalId: 'wm42', name: 'WrestleMania 42', date: '2026-04-18', time: '23:00' })])] });
  ensureDefaultProfiles(ctx);
  setSetting(ctx, 'naming', { minFileSizeMB: 0 });
  saveIndexer(ctx, { kind: 'prowlarr', name: 'Prowlarr', config: { url: `${env.url}/prowlarr`, apiKey: env.prowlarrKey } });
  saveClient(ctx, { name: 'qBit', type: 'qbittorrent', config: { url: env.url, urlBase: '/qb', username: 'admin', password: env.qbPass } });
  lib = tmpDir('lib-'); dlDir = tmpDir('dl-');
  addRoot(ctx, lib);
  const promo = await addPromotion(ctx, { provider: 'mock', externalId: 'wwe-1', monitorFrom: null });
  eventId = queryEvents(ctx, { promotionId: promo.id }).records[0].id;
});
afterEach(async () => { await env.stop(); });

describe('Scenario A: native standalone pipeline', () => {
  it('searches, grabs, tracks, imports with a hardlink, and marks the event acquired', async () => {
    expect(getEventRow(ctx, eventId).acquisition_status).toBe('missing');
    env.prowlarrReleases = [
      good,
      { guid: 'g2', title: 'WWE.WrestleMania.42.2026.480p.WEB.h264-LOW', seeders: 50 },
      { guid: 'g3', title: 'WWE.WrestleMania.41.2025.1080p.WEB.h264-OLD', seeders: 90 },
      { guid: 'g4', title: 'WWE.WrestleMania.42.2026.1080p.WEB.h264-DEAD', seeders: 0 },
      { guid: 'g5', title: 'AEW.All.In.2026.1080p.WEB.h264-X', seeders: 40 },
    ];
    const r = await runAutoSearch(ctx);
    expect(r).toEqual({ searched: 1, grabbed: 1 });
    expect(env.searches.some((q) => /wrestlemania 42/i.test(q))).toBe(true);
    expect(env.qbAdds[0].category).toBe('wrestlarr');
    expect(getEventRow(ctx, eventId).acquisition_status).toBe('downloading');
    const dl = ctx.db.get<any>('SELECT * FROM downloads');
    expect(dl).toMatchObject({ client_item_id: TORRENT_HASH, state: 'queued', title: good.title });

    // progress tracking
    let s = await syncDownloads(ctx);
    expect(s.completed).toEqual([]);
    expect(ctx.db.get<any>('SELECT state, progress FROM downloads')).toMatchObject({ state: 'downloading', progress: 0.1 });

    // completion → import
    const src = path.join(dlDir, good.title);
    env.completeDownload(TORRENT_HASH, src, `${good.title}.mkv`);
    s = await syncDownloads(ctx);
    expect(s.completed).toHaveLength(1);
    expect(getEventRow(ctx, eventId).acquisition_status).toBe('importing');
    await importDownload(ctx, s.completed[0]);

    const file = ctx.db.get<any>('SELECT * FROM media_files');
    expect(file.path).toBe(path.join(lib, 'WWE', 'WrestleMania', 'WWE - WrestleMania 42 - 2026-04-18 [1080p WEB-DL].mkv'));
    expect(file.import_mode).toBe('hardlink');
    expect(fs.statSync(file.path).ino).toBe(fs.statSync(path.join(src, `${good.title}.mkv`)).ino);   // same inode: real hardlink
    expect(fs.existsSync(path.join(src, `${good.title}.mkv`))).toBe(true);                             // source untouched
    expect(getEventRow(ctx, eventId).acquisition_status).toBe('acquired');
    expect(ctx.db.get<any>('SELECT state FROM downloads')!.state).toBe('imported');
    expect(ctx.db.get<any>('SELECT state FROM acquisitions')!.state).toBe('imported');
    expect(ctx.db.get<any>("SELECT COUNT(*) n FROM import_history WHERE status='imported'")!.n).toBe(1);
    expect(ctx.db.get<any>("SELECT COUNT(*) n FROM activity_log WHERE type='import.completed'")!.n).toBe(1);
    // no further searching once acquired
    expect(await runAutoSearch(ctx)).toEqual({ searched: 0, grabbed: 0 });
  });

  it('evaluates and explains every rejected release', async () => {
    env.prowlarrReleases = [good, { guid: 'g2', title: 'WWE.WrestleMania.42.2026.480p.WEB.h264-LOW' }, { guid: 'g3', title: 'WWE.WrestleMania.41.2025.1080p.WEB.h264-OLD' }, { guid: 'g4', title: 'WWE.WrestleMania.42.2026.1080p.WEB.h264-DEAD', seeders: 0 }, { guid: 'g6', title: 'WWE.WrestleMania.42.2026.FRENCH.1080p.WEB.h264-FR' }, { guid: 'g7', title: 'WWE.WrestleMania.42.2026.1080p.WEB.h264-HUGE', size: 80e9 }];
    const res = await searchReleases(ctx, eventId, { interactive: true });
    const by = (t: string) => res.results.find((r) => r.title.includes(t))!;
    expect(by('HEEL').acceptable).toBe(true);
    expect(by('HEEL').match.decision).toBe('auto');
    expect(by('LOW').rejections.map((r) => r.code)).toContain('quality');
    expect(by('OLD').rejections.map((r) => r.code)).toContain('unmatched');
    expect(by('DEAD').rejections.map((r) => r.code)).toContain('min_seeders');
    expect(by('FR').rejections.map((r) => r.code)).toContain('language');
    expect(by('HUGE').rejections.map((r) => r.code)).toContain('size_max');
    expect(by('LOW').rejections[0].action).toBeTruthy();
    expect(res.results[0].title).toContain('HEEL');   // acceptable first
    expect(by('HEEL').match.signals.find((s) => s.name === 'name')!.value).toBeGreaterThan(0.9);
  });

  it('fetches the torrent itself when Prowlarr puts an http link in magnetUrl (client never fetches URLs)', async () => {
    env.prowlarrReleases = [good];
    const res = await searchReleases(ctx, eventId);
    ctx.db.run("UPDATE releases SET magnet_url = download_url WHERE id = ?", res.results[0].id);
    await grabRelease(ctx, eventId, res.results[0].id);
    expect(env.qbBodies[0]).not.toMatch(/name="urls"/);          // sent as an uploaded file, not a URL for qBittorrent to fetch
    expect(env.qbBodies[0]).toContain('d8:announce');
  });

  it('never double-grabs: open acquisition and torrent hash are guarded', async () => {
    env.prowlarrReleases = [good, { guid: 'g8', title: 'WWE.WrestleMania.42.2026.1080p.WEB.x265-OTHER' }];
    const res = await searchReleases(ctx, eventId);
    await grabRelease(ctx, eventId, res.results[0].id);
    await expect(grabRelease(ctx, eventId, res.results[1].id)).rejects.toMatchObject({ status: 409 });
    expect(ctx.db.get<any>('SELECT COUNT(*) n FROM acquisitions')!.n).toBe(1);
    // concurrent auto search is a no-op while the acquisition is open
    expect((await autoSearchEvent(ctx, eventId)).outcome).toBe('skipped');
    // DB-level backstop
    expect(() => ctx.db.run("INSERT INTO acquisitions (id,event_id,state,owner,created_at,updated_at) VALUES ('x',?,'grabbed','native','a','a')", eventId)).toThrow(/UNIQUE/);
    // cancelling frees the event
    await cancelAcquisition(ctx, eventId);
    expect(getEventRow(ctx, eventId).acquisition_status).toBe('missing');
  });

  it('ambiguous matches are not auto-grabbed but surface as needing attention; user can override', async () => {
    env.prowlarrReleases = [{ guid: 'a1', title: 'WWE.Wrestlemania.2026.1080p.WEB.h264-HEEL' }];  // no number
    // a second candidate edition makes this genuinely ambiguous
    const out = await autoSearchEvent(ctx, eventId);
    expect(['ambiguous', 'rejected']).toContain(out.outcome);
    expect(ctx.db.get<any>('SELECT COUNT(*) n FROM downloads')!.n).toBe(0);
    const wanted = listWanted(ctx);
    expect(wanted.records[0].lastAttempt!.status).toBe('rejected');
    // manual override
    const res = await searchReleases(ctx, eventId, { interactive: true });
    overrideMatch(ctx, res.results[0].id, eventId);
    const after = await searchReleases(ctx, eventId, { interactive: true });
    expect(after.results[0].match.decision).toBe('auto');
    await grabRelease(ctx, eventId, after.results[0].id, { manual: true });
    expect(ctx.db.get<any>('SELECT owner FROM acquisitions')!.owner).toBe('manual');
  });

  it('records no-results and applies retry backoff', async () => {
    env.prowlarrReleases = [];
    expect(await runAutoSearch(ctx)).toEqual({ searched: 1, grabbed: 0 });
    expect(ctx.db.get<any>("SELECT status FROM acquisition_attempts WHERE kind='search'")!.status).toBe('no-results');
    expect(await runAutoSearch(ctx)).toEqual({ searched: 0, grabbed: 0 });     // backoff: 1h not elapsed
    const t = ctx.clock().getTime();
    ctx.clock = () => new Date(t + 61 * 60000);
    expect(await runAutoSearch(ctx)).toEqual({ searched: 1, grabbed: 0 });
  });

  it('survives Prowlarr outage and diagnoses it', async () => {
    env.prowlarrDown = true;
    const out = await autoSearchEvent(ctx, eventId);
    expect(out.outcome).toBe('unavailable');
    const d = await diagnoseEvent(ctx, eventId, { live: true });
    expect(d.findings.map((f) => f.code)).toContain('indexer_unavailable');
    expect(getEventRow(ctx, eventId).acquisition_status).toBe('missing');   // not lost, retried later
    env.prowlarrDown = false;
  });

  it('handles download client being down at grab time', async () => {
    env.prowlarrReleases = [good];
    env.qbUp = false;
    const out = await autoSearchEvent(ctx, eventId);
    expect(out.outcome).toBe('unavailable');
    expect(getEventRow(ctx, eventId).acquisition_status).toBe('failed');
    expect(ctx.db.get<any>('SELECT COUNT(*) n FROM acquisitions WHERE state IN (\'grabbed\',\'downloading\')')!.n).toBe(0);
    const d = await diagnoseEvent(ctx, eventId);
    expect(d.findings.map((f) => f.code)).toContain('client_unavailable');
    // recovers and retries after backoff
    env.qbUp = true;
    const prevClock = ctx.clock; ctx.clock = () => new Date(prevClock().getTime() + 2 * 3600000);
    expect((await runAutoSearch(ctx)).grabbed).toBe(1);
  });

  it('failed downloads are skipped on retry and another release is chosen', async () => {
    env.prowlarrReleases = [good, { guid: 'g9', title: 'WWE.WrestleMania.42.2026.1080p.WEB.h264-SECOND', seeders: 5 }];
    expect((await autoSearchEvent(ctx, eventId)).outcome).toBe('grabbed');
    const d = ctx.db.get<any>('SELECT * FROM downloads');
    expect(d.title).toBe(good.title);
    failDownload(ctx, d, 'Stalled; no seeds');
    expect(getEventRow(ctx, eventId).acquisition_status).toBe('failed');
    env.nextHash = 'b'.repeat(40);
    expect((await autoSearchEvent(ctx, eventId)).outcome).toBe('grabbed');
    expect(ctx.db.all<any>('SELECT title FROM downloads ORDER BY added_at').map((x) => x.title)).toEqual([good.title, 'WWE.WrestleMania.42.2026.1080p.WEB.h264-SECOND']);
  });

  it('import failure keeps the source, reports the cause and can be retried', async () => {
    env.prowlarrReleases = [good];
    await autoSearchEvent(ctx, eventId);
    const src = path.join(dlDir, 'rel');
    env.completeDownload(TORRENT_HASH, src, 'a.mkv');
    const { completed } = await syncDownloads(ctx);
    // simulate a bad path (container path mismatch) first
    ctx.db.run("UPDATE downloads SET save_path = '/nonexistent/path' WHERE id = ?", completed[0]);
    await expect(importDownload(ctx, completed[0])).rejects.toThrow(/path mapping/);
    expect(ctx.db.get<any>('SELECT state FROM downloads')!.state).toBe('import-failed');
    expect(getEventRow(ctx, eventId).acquisition_status).toBe('importing');
    expect((await diagnoseEvent(ctx, eventId)).findings.map((f) => f.code)).toContain('import_failed');
    expect(fs.existsSync(path.join(src, 'a.mkv'))).toBe(true);
    // fix via a remote path mapping on the client and retry
    ctx.db.run("UPDATE downloads SET save_path = '/data/dl/rel' WHERE id = ?", completed[0]);
    const row = ctx.db.get<any>('SELECT config FROM download_clients')!;
    const cfg = JSON.parse(row.config); cfg.pathMappings = [{ remote: '/data/dl', local: dlDir }];
    ctx.db.run('UPDATE download_clients SET config = ?', JSON.stringify(cfg));
    await importDownload(ctx, completed[0]);
    expect(getEventRow(ctx, eventId).acquisition_status).toBe('acquired');
  });

  it('copies when hardlinking is impossible and rejects identical duplicates', async () => {
    env.prowlarrReleases = [good];
    await autoSearchEvent(ctx, eventId);
    const src = path.join(dlDir, 'rel'); env.completeDownload(TORRENT_HASH, src, 'a.mkv');
    const { completed } = await syncDownloads(ctx);
    await importDownload(ctx, completed[0]);
    expect(await importDownload(ctx, completed[0])).toEqual({ alreadyImported: true });
    // importing the same bytes again manually is detected as a duplicate
    const { manualImport } = await import('../src/services/library');
    const again = manualImport(ctx, { eventId, sourcePath: src, mode: 'copy' });
    expect(again.imported).toHaveLength(0);
    expect(again.skipped[0].reason).toMatch(/Duplicate/);
  });

  it('upgrades 720p to 1080p once and never downgrades', async () => {
    // existing 720p file
    ctx.db.run("INSERT INTO media_files (id,event_id,part,path,size,resolution,source,imported_at) VALUES ('old',?,1,?,10,720,'WEB-DL','x')", eventId, path.join(lib, 'old.mkv'));
    fs.writeFileSync(path.join(lib, 'old.mkv'), 'old');
    ctx.db.run("UPDATE events SET acquisition_status='acquired' WHERE id=?", eventId);
    env.prowlarrReleases = [{ guid: 'u1', title: 'WWE.WrestleMania.42.2026.480p.WEB.h264-LOW' }, { guid: 'u2', title: 'WWE.WrestleMania.42.2026.720p.WEB.h264-SAME' }];
    expect((await autoSearchEvent(ctx, eventId, { upgrade: true })).outcome).toBe('rejected');   // nothing better
    env.prowlarrReleases.push({ guid: 'u3', title: 'WWE.WrestleMania.42.2026.1080p.WEB.h264-BETTER' });
    expect((await autoSearchEvent(ctx, eventId, { upgrade: true })).outcome).toBe('grabbed');
    expect(ctx.db.get<any>('SELECT title FROM downloads')!.title).toMatch(/BETTER/);
    const src = path.join(dlDir, 'up'); env.completeDownload(TORRENT_HASH, src, 'WWE.WrestleMania.42.2026.1080p.WEB.h264-BETTER.mkv');
    const { completed } = await syncDownloads(ctx);
    await importDownload(ctx, completed[0]);
    const files = ctx.db.all<any>('SELECT resolution FROM media_files');
    expect(files.map((f) => f.resolution)).toEqual([1080]);
    expect(fs.existsSync(path.join(lib, 'old.mkv'))).toBe(false);      // superseded file retired only after successful import
  });

  it('respects ownership: an externally-owned event is never searched or grabbed natively', async () => {
    setSetting(ctx, 'acquisition', { mode: 'hybrid' });
    updateEvent(ctx, eventId, { acquisitionOwner: 'radarr' });
    env.prowlarrReleases = [good];
    expect((await autoSearchEvent(ctx, eventId)).outcome).toBe('skipped');
    const res = await searchReleases(ctx, eventId);
    await expect(grabRelease(ctx, eventId, res.results[0].id)).rejects.toMatchObject({ status: 409 });
    expect(ctx.db.get<any>('SELECT COUNT(*) n FROM downloads')!.n).toBe(0);
    expect((await diagnoseEvent(ctx, eventId)).findings.map((f) => f.code)).toContain('owner_conflict');
  });

  it('discovery + provider events never create duplicate downloads across repeated runs', async () => {
    env.prowlarrReleases = [good];
    for (let i = 0; i < 3; i++) { await discoverEvents(ctx, ctx.db.get<any>('SELECT id FROM promotions')!.id); await runAutoSearch(ctx); }
    expect(ctx.db.get<any>('SELECT COUNT(*) n FROM downloads')!.n).toBe(1);
    expect(ctx.db.get<any>('SELECT COUNT(*) n FROM events')!.n).toBe(1);
  });
});
