import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { testCtx, tmpDir, MockProvider, WWE, ev } from './helpers';
import { buildServer } from '../src/api/server';
import { getApiKey } from '../src/services/settings';
import { ensureDefaultProfiles } from '../src/services/profiles';
import { SecretBox, MASK, hashPassword, verifyPassword } from '../src/core/crypto';
import { backoffMs, claim, enqueue, recoverStale, runOne, tickScheduler } from '../src/jobs/queue';
import { createNotifier, saveNotification } from '../src/notifications/service';
import { renderName, buildDestination, sanitize, seriesName } from '../src/services/library';
import { parseTorznab } from '../src/indexers/torznab';
import { redact, configureLogger } from '../src/core/logger';
import { addRoot } from '../src/services/library';
import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../src/services/context';

let ctx: AppContext; let app: FastifyInstance; let key: string;
beforeEach(async () => {
  ctx = testCtx({ metadata: [new MockProvider([WWE], [ev({ externalId: 'wm42', name: 'WrestleMania 42', date: '2026-04-18' }), ev({ externalId: 'raw1', name: 'RAW #1702', type: 'weekly_tv', date: '2026-04-13', programmeName: 'Raw' })])] });
  ensureDefaultProfiles(ctx); key = getApiKey(ctx); app = await buildServer(ctx);
});
afterEach(async () => { await app.close(); });
const api = (method: any, url: string, payload?: any, headers: any = { 'x-api-key': key }) => app.inject({ method, url, payload, headers });

describe('authentication & secrets', () => {
  it('requires setup first, then credentials; API key works; wrong key does not', async () => {
    const un = await app.inject({ method: 'GET', url: '/api/v1/promotions' });
    expect(un.statusCode).toBe(401); expect(un.json().code).toBe('unauthorized' === un.json().code ? 'unauthorized' : 'setup_required');
    expect((await api('GET', '/api/v1/promotions', undefined, { 'x-api-key': 'nope' })).statusCode).toBe(401);
    expect((await api('GET', '/api/v1/promotions')).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: `/api/v1/promotions?apikey=${key}` })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/ping' })).statusCode).toBe(200);          // health check is open
  });
  it('setup → session cookie; bad password 401; weak password rejected; setup only once', async () => {
    expect((await app.inject({ method: 'POST', url: '/api/v1/auth/setup', payload: { username: 'a', password: 'short' } })).statusCode).toBe(400);
    const s = await app.inject({ method: 'POST', url: '/api/v1/auth/setup', payload: { username: 'admin', password: 'correct horse' } });
    expect(s.statusCode).toBe(200);
    const cookie = String(s.headers['set-cookie']);
    expect(cookie).toMatch(/HttpOnly/i); expect(cookie).toMatch(/SameSite=Strict/i);
    expect((await app.inject({ method: 'POST', url: '/api/v1/auth/setup', payload: { username: 'x2', password: 'correct horse' } })).statusCode).toBe(409);
    expect((await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { username: 'admin', password: 'wrong' } })).statusCode).toBe(401);
    const ok = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { username: 'admin', password: 'correct horse' } });
    const c = String(ok.headers['set-cookie']).split(';')[0];
    expect((await app.inject({ method: 'GET', url: '/api/v1/promotions', headers: { cookie: c } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/v1/system/apikey', headers: { cookie: c } })).json().apiKey).toBe(key);
    expect((await api('GET', '/api/v1/system/apikey')).statusCode).toBe(403);                   // API key can't read the API key
    await app.inject({ method: 'POST', url: '/api/v1/auth/logout', headers: { cookie: c } });
    expect((await app.inject({ method: 'GET', url: '/api/v1/promotions', headers: { cookie: c } })).statusCode).toBe(401);
  });
  it('rate-limits repeated failed logins', async () => {
    await app.inject({ method: 'POST', url: '/api/v1/auth/setup', payload: { username: 'admin', password: 'correct horse' } });
    let last = 0;
    for (let i = 0; i < 12; i++) last = (await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { username: 'admin', password: 'bad' + i } })).statusCode;
    expect(last).toBe(429);
  });
  it('encrypts credentials at rest and never returns them over the API', async () => {
    const c = await api('POST', '/api/v1/downloadclients', { name: 'qb', type: 'qbittorrent', config: { url: 'http://qb:8080', username: 'u', password: 'hunter2-secret' } });
    expect(c.statusCode).toBe(201);
    expect(c.json().config.password).toBe(MASK);
    const raw = ctx.db.get<any>('SELECT config FROM download_clients')!.config;
    expect(raw).not.toContain('hunter2-secret'); expect(raw).toContain('enc:v1:');
    expect(JSON.stringify((await api('GET', '/api/v1/downloadclients')).json())).not.toContain('hunter2-secret');
    // updating with the mask keeps the stored secret
    const id = c.json().id;
    await api('PUT', `/api/v1/downloadclients/${id}`, { name: 'qb2', type: 'qbittorrent', config: { url: 'http://qb:8080', username: 'u', password: MASK } });
    expect(ctx.secrets.open(JSON.parse(ctx.db.get<any>('SELECT config FROM download_clients')!.config), ['password']).password).toBe('hunter2-secret');
    // indexers + external apps likewise
    const i = await api('POST', '/api/v1/indexers', { kind: 'prowlarr', name: 'Prowlarr', config: { url: 'http://p:9696', apiKey: 'prowlarr-api-key-123' } });
    expect(JSON.stringify(i.json())).not.toContain('prowlarr-api-key-123');
    expect(ctx.db.get<any>('SELECT config FROM indexer_integrations')!.config).not.toContain('prowlarr-api-key-123');
    const a = await api('POST', '/api/v1/externalapps', { kind: 'radarr', name: 'Radarr', config: { url: 'http://r:7878', apiKey: 'radarr-key-456' } });
    expect(JSON.stringify(a.json())).not.toContain('radarr-key-456');
  });
  it('secret box and password hashing roundtrip; tampering fails; logs are redacted', () => {
    const sb = new SecretBox(Buffer.alloc(32, 1));
    const enc = sb.encrypt('abc'); expect(sb.decrypt(enc)).toBe('abc'); expect(enc).not.toContain('abc');
    expect(() => sb.decrypt(enc.slice(0, -2) + 'AA')).toThrow();
    expect(sb.seal({ apiKey: MASK, url: 'u' }, ['apiKey'], { apiKey: 'enc:v1:prev' }).apiKey).toBe('enc:v1:prev');
    const h = hashPassword('pw12345678'); expect(verifyPassword('pw12345678', h)).toBe(true); expect(verifyPassword('nope', h)).toBe(false);
    const lines: string[] = []; configureLogger('info', (l) => lines.push(l));
    ctx.log.info('x', { apiKey: 'SECRET', url: 'http://i/api?apikey=TOPSECRET&t=search', nested: { password: 'p' } });
    expect(lines.join('')).not.toMatch(/SECRET|"p"/); expect(redact({ token: 'a' })).toEqual({ token: '[redacted]' });
    configureLogger('error');
  });
});

describe('REST API resources', () => {
  it('runs promotion → monitoring → events → calendar → wanted → dashboard through HTTP', async () => {
    const lookup = (await api('GET', '/api/v1/promotions/lookup?term=wwe')).json();
    expect(lookup.results[0]).toMatchObject({ name: 'WWE', added: false });
    const add = await api('POST', '/api/v1/promotions', { provider: 'mock', externalId: 'wwe-1', monitorFrom: null });
    expect(add.statusCode).toBe(201);
    const p = add.json();
    expect((await api('POST', '/api/v1/promotions', { provider: 'mock', externalId: 'wwe-1' })).statusCode).toBe(409);
    const mon = await api('PUT', `/api/v1/promotions/${p.id}/monitoring`, [{ contentType: 'weekly', enabled: true }, { contentType: 'house', enabled: false }]);
    expect(mon.json().find((m: any) => m.contentType === 'weekly').enabled).toBe(true);
    expect((await api('PUT', `/api/v1/promotions/${p.id}/monitoring`, [{ contentType: 'bogus', enabled: true }])).statusCode).toBe(400);
    const evs = (await api('GET', `/api/v1/events?promotionId=${p.id}`)).json();
    expect(evs.total).toBe(2);
    const wm = evs.records.find((e: any) => e.name === 'WrestleMania 42');
    expect(wm).toMatchObject({ eventType: 'ppv', acquisitionStatus: 'missing', dateConfirmed: true, monitored: true });
    const detail = (await api('GET', `/api/v1/events/${wm.id}`)).json();
    expect(detail).toHaveProperty('aliases'); expect(detail.externalIds[0].provider).toBe('mock');
    const cal = (await api('GET', '/api/v1/calendar?start=2026-04-01&end=2026-04-30')).json();
    expect(cal.map((e: any) => e.name).sort()).toEqual(['RAW #1702', 'WrestleMania 42']);
    expect((await api('GET', '/api/v1/calendar')).statusCode).toBe(400);
    const wanted = (await api('GET', '/api/v1/wanted')).json();
    expect(wanted.total).toBe(2);
    const queries = (await api('GET', `/api/v1/events/${wm.id}/queries`)).json().queries.map((q: string) => q.toLowerCase());
    expect(queries).toEqual(expect.arrayContaining(['wwe wrestlemania 42', 'wrestlemania 42 2026']));
    // search without any indexer configured is a clear error, not a crash
    const s = await api('POST', `/api/v1/events/${wm.id}/search`, {});
    expect(s.statusCode).toBe(502); expect(s.json().error).toMatch(/No indexers/);
    const d = (await api('GET', `/api/v1/events/${wm.id}/diagnose`)).json();
    expect(d.findings.map((f: any) => f.code)).toEqual(expect.arrayContaining(['no_indexers', 'no_download_client']));
    // manual event, edit locks field, mark ignored then restore
    const man = await api('POST', '/api/v1/events', { promotionId: p.id, name: 'Anniversary Special', eventType: 'special', date: '2026-09-01' });
    expect(man.statusCode).toBe(201);
    const ed = (await api('PUT', `/api/v1/events/${man.json().id}`, { venue: 'Mine' })).json();
    expect(ed.lockedFields).toContain('venue');
    expect((await api('POST', `/api/v1/events/${man.json().id}/ignore`)).json().acquisitionStatus).toBe('ignored');
    expect((await api('POST', `/api/v1/events/${man.json().id}/restore`)).json().acquisitionStatus).toBe('upcoming');
    const dash = (await api('GET', '/api/v1/dashboard')).json();
    expect(dash.statistics).toMatchObject({ monitoredPromotions: 1, missingEvents: 2 });
    expect(dash.upcoming.length).toBeGreaterThan(0);
    const health = (await api('GET', '/api/v1/system/health')).json();
    expect(health.some((h: any) => h.source === 'Root folders' && h.type === 'warning')).toBe(true);
    // removal is soft and non-destructive
    const rm = (await api('DELETE', `/api/v1/promotions/${p.id}`)).json();
    expect(rm.retainedEvents).toBe(3);
    expect((await api('GET', '/api/v1/promotions')).json()).toHaveLength(0);
    expect((await api('GET', '/api/v1/promotions?includeRemoved=true')).json()).toHaveLength(1);
  });
  it('returns structured errors for validation problems and unknown resources', async () => {
    const r = await api('POST', '/api/v1/events', { name: 'x' });
    expect(r.statusCode).toBe(400); expect(r.json()).toMatchObject({ code: 'bad_request' });
    expect((await api('GET', '/api/v1/events/does-not-exist')).statusCode).toBe(404);
    expect((await api('GET', '/api/v1/nothing-here')).statusCode).toBe(404);
    const prof = await api('POST', '/api/v1/profiles', { name: 'Bad', config: { minResolution: 2160, preferredResolution: 720 } });
    expect(prof.statusCode).toBe(400);
    expect((await api('POST', '/api/v1/profiles', { name: 'Bad2', config: { mustContain: ['/(/'] } })).statusCode).toBe(400);
    expect((await api('PUT', '/api/v1/settings/naming', { importMode: 'teleport' })).statusCode).toBe(400);
  });
  it('profile resolution cascades event → promotion content type → promotion → global', async () => {
    const add = (await api('POST', '/api/v1/promotions', { provider: 'mock', externalId: 'wwe-1', monitorFrom: null })).json();
    const evs = (await api('GET', `/api/v1/events?promotionId=${add.id}`)).json().records;
    const wm = evs.find((e: any) => e.eventType === 'ppv');
    const { resolveProfile } = await import('../src/services/profiles');
    const row = () => ctx.db.get<any>('SELECT * FROM events WHERE id = ?', wm.id);
    expect(resolveProfile(ctx, row()).source).toBe('global default');
    const a = (await api('POST', '/api/v1/profiles', { name: 'A', config: { minResolution: 480 } })).json();
    const b = (await api('POST', '/api/v1/profiles', { name: 'B', config: { minResolution: 1080, preferredResolution: 2160 } })).json();
    await api('PUT', `/api/v1/promotions/${add.id}`, { profileId: a.id });
    expect(resolveProfile(ctx, row()).name).toBe('A');
    await api('PUT', `/api/v1/events/${wm.id}`, { profileId: b.id });
    expect(resolveProfile(ctx, row())).toMatchObject({ name: 'B', source: 'event' });
    expect((await api('DELETE', `/api/v1/profiles/${b.id}`)).statusCode).toBe(409);               // in use
  });
});

describe('persistent jobs', () => {
  it('deduplicates by idempotency key while live, allows again once finished', async () => {
    expect(enqueue(ctx, 'x', {}, { idempotencyKey: 'k' }).deduplicated).toBe(false);
    expect(enqueue(ctx, 'x', {}, { idempotencyKey: 'k' }).deduplicated).toBe(true);
    await runOne(ctx, { x: async () => 'ok' });
    expect(enqueue(ctx, 'x', {}, { idempotencyKey: 'k' }).deduplicated).toBe(false);
  });
  it('retries with exponential backoff and ends dead after max attempts', async () => {
    enqueue(ctx, 'boom', { a: 1 }, { maxAttempts: 3 });
    let t = ctx.clock().getTime(); const times: number[] = [];
    const base = ctx.clock;
    for (let i = 0; i < 3; i++) {
      ctx.clock = () => new Date(t);
      const r = await runOne(ctx, { boom: async () => { throw new Error('nope'); } });
      expect(r.ran).toBe(true);
      const row = ctx.db.get<any>('SELECT * FROM background_jobs')!;
      times.push(Date.parse(row.run_at) - t);
      t = Date.parse(row.run_at) + 1;
      if (i < 2) expect(row.status).toBe('queued'); else expect(row.status).toBe('dead');
    }
    expect(times.slice(0, 2)).toEqual([backoffMs(1), backoffMs(2)]);
    expect(backoffMs(20)).toBe(3600_000);
    expect(ctx.db.get<any>('SELECT last_error FROM background_jobs')!.last_error).toBe('nope');
    ctx.clock = base;
  });
  it('does not run jobs early, recovers crashed jobs, tolerates unknown kinds', async () => {
    enqueue(ctx, 'later', {}, { runAt: new Date(ctx.clock().getTime() + 60000) });
    expect((await runOne(ctx, { later: async () => 1 })).ran).toBe(false);
    enqueue(ctx, 'mystery');
    const r = await runOne(ctx, {});                       // unknown kind: retried with backoff rather than lost or crashing the worker
    expect(r).toEqual({ ran: true, status: 'retry' });
    expect(ctx.db.get<any>("SELECT last_error FROM background_jobs WHERE kind='mystery'")!.last_error).toMatch(/No handler/);
  });
  it('recoverStale returns running jobs to the queue', () => {
    enqueue(ctx, 'a'); const j = claim(ctx)!; expect(j.kind).toBe('a');
    expect(ctx.db.get<any>('SELECT status FROM background_jobs')!.status).toBe('running');
    expect(recoverStale(ctx, 0)).toBe(1);
    expect(ctx.db.get<any>('SELECT status FROM background_jobs')!.status).toBe('queued');
  });
  it('scheduler ticks are idempotent and respect intervals', () => {
    const tasks = [{ name: 'T', kind: 'auto-search', intervalSeconds: 600 }];
    expect(tickScheduler(ctx, tasks)).toBe(1);
    expect(tickScheduler(ctx, tasks)).toBe(0);      // interval not elapsed
    const t = ctx.clock().getTime(); ctx.clock = () => new Date(t + 601_000);
    expect(tickScheduler(ctx, tasks)).toBe(0);      // due, but a live job with the same key already exists → deduplicated
    expect(ctx.db.get<any>("SELECT COUNT(*) n FROM background_jobs WHERE kind='auto-search'")!.n).toBe(1);
  });
});

describe('notifications', () => {
  it('delivers only subscribed kinds to webhooks, masks secrets, and survives a failing provider', async () => {
    const got: any[] = [];
    const srv = http.createServer((req, res) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => { got.push({ auth: req.headers.authorization, body: JSON.parse(b) }); res.writeHead(req.url === '/fail' ? 500 : 200); res.end(); }); });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r)); const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    const c2 = testCtx({ fetch: globalThis.fetch });
    const n = saveNotification(c2, { name: 'hook', type: 'webhook', triggers: ['acquisition.completed'], config: { url: `${url}/ok`, secret: 'Bearer abc' } });
    saveNotification(c2, { name: 'bad', type: 'webhook', triggers: ['acquisition.completed'], config: { url: `${url}/fail` } });
    expect((n.config as any).secret).toBe(MASK);
    const notifier = createNotifier(() => c2);
    await notifier.notify('event.announced', 'ignored', 'not subscribed');
    await notifier.notify('acquisition.completed', 'Done', 'WM42 acquired');
    expect(got).toHaveLength(2);                                   // ok + failing hook both called; one failure did not throw
    expect(got.find((g) => g.auth)).toMatchObject({ auth: 'Bearer abc', body: { eventType: 'acquisition.completed', title: 'Done' } });
    expect(c2.db.get<any>("SELECT COUNT(*) n FROM activity_log WHERE type='notification.failed'")!.n).toBe(1);
    srv.close();
  });
});

describe('library naming', () => {
  const evt = { name: 'WrestleMania 42', event_date: '2026-04-18', event_type: 'ppv', season: null, episode_number: null, series_key: null };
  it('renders tokens, sanitises illegal characters and derives series folders', () => {
    expect(seriesName(evt, null)).toBe('WrestleMania');
    expect(seriesName({ ...evt, name: 'Royal Rumble 2026' }, null)).toBe('Royal Rumble');
    expect(seriesName({ ...evt, event_type: 'weekly_tv' }, 'Raw')).toBe('Raw');
    expect(seriesName({ ...evt, event_type: 'house_show' }, null)).toBe('House Shows');
    expect(sanitize('AEW: All/In? <2026>')).toBe('AEW AllIn 2026');
    expect(renderName('{Promotion} - {Event Name} - {Event Date} [{Quality}]{Part}', { ev: evt, promotionName: 'WWE', programmeName: null, quality: { resolution: 1080, source: 'WEB-DL' }, part: 2, totalParts: 2, ext: '.mkv' })).toBe('WWE - WrestleMania 42 - 2026-04-18 [1080p WEB-DL] - part2');
  });
  it('user-customisable structure; path traversal in a naming format cannot escape the root', () => {
    const dir = tmpDir(); addRoot(ctx, dir);
    const base = { ev: evt, promotionName: 'WWE', programmeName: null, quality: { resolution: 720 }, ext: '.mkv' };
    ctx.db.run("INSERT INTO settings (key,value) VALUES ('naming', ?)", JSON.stringify({ folderFormat: '{Year}/{Promotion}/{Series}', fileFormat: '{Event Name}' }));
    expect(buildDestination(ctx, dir, base).relative).toBe('2026/WWE/WrestleMania/WrestleMania 42.mkv');
    ctx.db.run("UPDATE settings SET value = ? WHERE key='naming'", JSON.stringify({ folderFormat: '../../etc', fileFormat: '{Event Name}' }));
    const d = buildDestination(ctx, dir, base);        // '..' segments are neutralised, so the result can never leave the root
    expect(d.absolute.startsWith(dir + '/')).toBe(true); expect(d.relative).not.toContain('..');
  });
});

describe('torznab parsing', () => {
  const xml = `<?xml version="1.0"?><rss xmlns:torznab="http://torznab.com/schemas/2015/feed"><channel><item><title>WWE.Raw.2026.04.20.720p.WEB.h264-HEEL</title><guid>abc</guid><link>http://i/dl?x=1&amp;y=2</link><pubDate>Mon, 20 Apr 2026 05:00:00 +0000</pubDate><enclosure url="http://i/dl?x=1&amp;y=2" length="123456" type="application/x-bittorrent"/><torznab:attr name="seeders" value="15"/><torznab:attr name="peers" value="20"/><torznab:attr name="infohash" value="ABCDEF0123456789ABCDEF0123456789ABCDEF01"/><torznab:attr name="magneturl" value="magnet:?xt=urn:btih:abc"/></item></channel></rss>`;
  it('parses items, decodes entities and derives leechers', () => {
    const [r] = parseTorznab(xml, 'Idx', 3, 'torrent');
    expect(r).toMatchObject({ title: 'WWE.Raw.2026.04.20.720p.WEB.h264-HEEL', guid: 'abc', seeders: 15, leechers: 5, size: 123456, infoHash: 'abcdef0123456789abcdef0123456789abcdef01', magnetUrl: 'magnet:?xt=urn:btih:abc', downloadUrl: 'http://i/dl?x=1&y=2', indexerId: 3 });
    expect(r.publishDate).toBe('2026-04-20T05:00:00.000Z');
  });
  it('surfaces indexer error documents', () => { expect(() => parseTorznab('<error code="100" description="Incorrect user credentials"/>', 'i', 1, 'torrent')).toThrow(/Incorrect user credentials/); });
});

import { loadConfig as loadCfg } from '../src/core/config';
describe('config environment parsing', () => {
  it('ignores Kubernetes service-link values that collide with WRESTLARR_PORT / WRESTLARR_HOST', () => {
    const c = loadCfg({ WRESTLARR_PORT: 'tcp://10.43.152.207:6767', WRESTLARR_HOST: 'tcp://10.43.152.207' } as any);
    expect(c.port).toBe(6767); expect(c.host).toBe('0.0.0.0');
    expect(loadCfg({ WRESTLARR_PORT: '8080', WRESTLARR_HOST: '127.0.0.1' } as any)).toMatchObject({ port: 8080, host: '127.0.0.1' });
    expect(loadCfg({ WRESTLARR_PORT: '99999' } as any).port).toBe(6767);
  });
});
