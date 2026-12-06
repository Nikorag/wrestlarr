import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Env } from './mocks';
import { testCtx, MockProvider, WWE, ev } from './helpers';
import { buildServer } from '../src/api/server';
import { COMPAT_VERSION } from '../src/compat/radarr';
import { getApiKey } from '../src/services/settings';
import { ensureDefaultProfiles } from '../src/services/profiles';
import { saveClient } from '../src/services/integrations';
import { addPromotion } from '../src/services/promotions';
import { queryEvents } from '../src/services/events';
import { searchReleases } from '../src/services/search';
import { MASK } from '../src/core/crypto';
import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../src/services/context';

/**
 * Contract tests replaying what Prowlarr's Radarr application does
 * (src/NzbDrone.Core/Applications/Radarr/{Radarr,RadarrV3Proxy,RadarrIndexer}.cs, Prowlarr develop branch).
 */
let env: Env; let ctx: AppContext; let app: FastifyInstance; let key: string;
const H = () => ({ 'x-api-key': key });
const call = (method: any, url: string, payload?: any, headers: Record<string, string> = H()) => app.inject({ method, url, payload, headers });

/** Port of Prowlarr's RadarrIndexer.Equals(): decides whether Prowlarr re-syncs an indexer. */
function prowlarrEquals(local: any, remote: any): boolean {
  const fld = (x: any, n: string) => x.fields.find((f: any) => f.name === n);
  const val = (x: any, n: string) => fld(x, n)?.value;
  const num = (v: any) => (v == null ? null : Number(v));
  const baseUrl = val(local, 'baseUrl') === val(remote, 'baseUrl');
  const cats = JSON.stringify(val(local, 'categories')) === JSON.stringify(val(remote, 'categories'));
  const apiKey = val(local, 'apiKey') === val(remote, 'apiKey') || val(remote, 'apiKey') === '********';
  const apiPath = val(local, 'apiPath') != null && val(local, 'apiPath') === val(remote, 'apiPath');
  const seeders = num(val(local, 'minimumSeeders')) === num(val(remote, 'minimumSeeders'));
  const ratio = num(val(local, 'seedCriteria.seedRatio')) === num(val(remote, 'seedCriteria.seedRatio'));
  const time = num(val(local, 'seedCriteria.seedTime')) === num(val(remote, 'seedCriteria.seedTime'));
  const rej = (fld(local, 'rejectBlocklistedTorrentHashesWhileGrabbing') ? !!val(local, 'rejectBlocklistedTorrentHashesWhileGrabbing') : null) === (fld(remote, 'rejectBlocklistedTorrentHashesWhileGrabbing') ? !!val(remote, 'rejectBlocklistedTorrentHashesWhileGrabbing') : null);
  return remote.enableRss === local.enableRss && remote.enableAutomaticSearch === local.enableAutomaticSearch && remote.enableInteractiveSearch === local.enableInteractiveSearch
    && remote.name === local.name && remote.implementation === local.implementation && remote.priority === local.priority && remote.id === local.id && apiKey && apiPath && baseUrl && cats && seeders && ratio && time && rej;
}

/** Port of Radarr.BuildRadarrIndexer(): what Prowlarr sends. */
function buildLikeProwlarr(schemas: any[], opts: { id?: number; name: string; protocol: 'usenet' | 'torrent'; prowlarrUrl: string; indexerId: number; prowlarrKey: string; cats: number[]; minSeeders?: number; first?: boolean }) {
  const schema = schemas.find((s) => s.implementation === (opts.protocol === 'usenet' ? 'Newznab' : 'Torznab'));
  const sync = ['baseUrl', 'apiPath', 'apiKey', 'categories', 'minimumSeeders', 'seedCriteria.seedRatio', 'seedCriteria.seedTime', 'rejectBlocklistedTorrentHashesWhileGrabbing', ...(opts.first ? ['multiLanguages', 'removeYear', 'requiredFlags', 'additionalParameters'] : [])];
  const fields = schema.fields.filter((x: any) => sync.includes(x.name)).map((x: any) => ({ ...x }));
  const set = (n: string, v: unknown) => { const f = fields.find((x: any) => x.name === n); f.value = v; };   // throws if the schema lacked the field (Prowlarr would NRE)
  set('baseUrl', `${opts.prowlarrUrl}/${opts.indexerId}/`); set('apiPath', '/api'); set('apiKey', opts.prowlarrKey); set('categories', opts.cats);
  if (opts.protocol === 'torrent') { set('minimumSeeders', opts.minSeeders ?? 1); set('seedCriteria.seedRatio', null); set('seedCriteria.seedTime', null); if (fields.some((x: any) => x.name === 'rejectBlocklistedTorrentHashesWhileGrabbing')) set('rejectBlocklistedTorrentHashesWhileGrabbing', false); }
  return { id: opts.id ?? 0, name: `${opts.name} (Prowlarr)`, enableRss: true, enableAutomaticSearch: true, enableInteractiveSearch: true, priority: 25, implementation: schema.implementation, configContract: schema.configContract, fields, tags: [] as number[] };
}

beforeEach(async () => {
  env = await new Env().start();
  ctx = testCtx({ fetch: globalThis.fetch, metadata: [new MockProvider([WWE], [ev({ externalId: 'wm42', name: 'WrestleMania 42', date: '2026-04-18', time: '23:00' })])] });
  ensureDefaultProfiles(ctx);
  key = getApiKey(ctx);
  app = await buildServer(ctx);
});
afterEach(async () => { await app.close(); await env.stop(); });

describe('Prowlarr → Radarr-compatible application: connection test', () => {
  it('requires an API key and still reports the app version header (401 case)', async () => {
    const r = await call('POST', '/api/v3/indexer/test', {}, {});
    expect(r.statusCode).toBe(401);
    const bad = await call('POST', '/api/v3/indexer/test', {}, { 'x-api-key': 'wrong' });
    expect(bad.statusCode).toBe(401);
  });
  it('POST /indexer/test returns 200 and X-Application-Version >= 4.0.4 (what Prowlarr.TestConnection reads)', async () => {
    const schemas = (await call('GET', '/api/v3/indexer/schema')).json();
    // Prowlarr's Test() uses a Usenet "Test" indexer pointing at {ProwlarrUrl}/0/
    const body = buildLikeProwlarr(schemas, { name: 'Test', protocol: 'usenet', prowlarrUrl: `${env.url}/tz`, indexerId: 0, prowlarrKey: env.prowlarrKey, cats: [2000, 5000] });
    const r = await call('POST', '/api/v3/indexer/test', body);
    expect(r.statusCode).toBe(200);
    const v = String(r.headers['x-application-version']).split('.').map(Number);
    expect(v.length).toBe(4);
    expect(v[0] > 4 || (v[0] === 4 && (v[1] > 0 || v[2] > 0 || v[3] >= 4))).toBe(true);
    expect(r.headers['x-application-version']).toBe(COMPAT_VERSION);
  });
  it('maps an unreachable Prowlarr to 400 with a validation error array (Prowlarr shows "URL is invalid")', async () => {
    const schemas = (await call('GET', '/api/v3/indexer/schema')).json();
    const body = buildLikeProwlarr(schemas, { name: 'Test', protocol: 'usenet', prowlarrUrl: 'http://127.0.0.1:1', indexerId: 0, prowlarrKey: 'k', cats: [2000] });
    const r = await call('POST', '/api/v3/indexer/test', body);
    expect(r.statusCode).toBe(400);
    expect(r.json()[0]).toMatchObject({ propertyName: 'BaseUrl', severity: 'error' });
  });
  it('GET /system/status identifies as Radarr-compatible with version', async () => {
    const r = await call('GET', '/api/v3/system/status');
    expect(r.json()).toMatchObject({ appName: 'Radarr', version: COMPAT_VERSION, urlBase: '' });
  });
});

describe('Prowlarr → indexer sync lifecycle', () => {
  it('schema exposes Newznab & Torznab with every field Prowlarr syncs', async () => {
    const schemas = (await call('GET', '/api/v3/indexer/schema')).json();
    expect(schemas.map((s: any) => s.implementation).sort()).toEqual(['Newznab', 'Torznab']);
    const names = (impl: string) => schemas.find((s: any) => s.implementation === impl).fields.map((f: any) => f.name);
    for (const n of ['baseUrl', 'apiPath', 'apiKey', 'categories', 'minimumSeeders', 'seedCriteria.seedRatio', 'seedCriteria.seedTime', 'multiLanguages', 'removeYear', 'requiredFlags', 'additionalParameters']) expect(names('Torznab')).toContain(n);
    for (const n of ['baseUrl', 'apiPath', 'apiKey', 'categories', 'multiLanguages', 'removeYear', 'additionalParameters']) expect(names('Newznab')).toContain(n);
    expect(schemas.find((s: any) => s.implementation === 'Torznab').configContract).toBe('TorznabSettings');
  });

  it('full add → read-back (no perpetual re-sync) → update → delete', async () => {
    const schemas = (await call('GET', '/api/v3/indexer/schema')).json();
    const mk = (id = 0, extra = {}) => buildLikeProwlarr(schemas, { id, name: 'TestTracker', protocol: 'torrent', prowlarrUrl: `${env.url}/tz`, indexerId: 1, prowlarrKey: env.prowlarrKey, cats: [5000, 5060], minSeeders: 3, first: id === 0, ...extra });
    const add = await call('POST', '/api/v3/indexer', mk());
    expect(add.statusCode).toBe(201);
    const created = add.json();
    expect(created.id).toBeGreaterThan(0);
    expect(created.name).toBe('TestTracker (Prowlarr)');
    expect(created.implementation).toBe('Torznab');
    // Prowlarr then reads it back and compares with what it would send; equality means "no update needed"
    const back = (await call('GET', `/api/v3/indexer/${created.id}`)).json();
    expect(back.fields.find((f: any) => f.name === 'apiKey').value).toBe(MASK);      // secret never returned
    expect(prowlarrEquals(mk(created.id), back)).toBe(true);
    const list = (await call('GET', '/api/v3/indexer')).json();
    expect(list.map((i: any) => i.id)).toContain(created.id);
    // GetIndexerMappings logic: baseUrl startsWith ProwlarrUrl and encodes the indexer id
    const baseUrl = list[0].fields.find((f: any) => f.name === 'baseUrl').value as string;
    expect(baseUrl.startsWith(`${env.url}/tz`)).toBe(true);
    expect(baseUrl.match(/\/(?<indexer>\d+)\/?$/)!.groups!.indexer).toBe('1');
    // change on Prowlarr's side → not equal → PUT
    const changed = mk(created.id, { minSeeders: 7 });
    expect(prowlarrEquals(changed, back)).toBe(false);
    const put = await call('PUT', `/api/v3/indexer/${created.id}`, changed);
    expect(put.statusCode).toBe(200);
    const after = (await call('GET', `/api/v3/indexer/${created.id}`)).json();
    expect(after.fields.find((f: any) => f.name === 'minimumSeeders').value).toBe(7);
    expect(prowlarrEquals(changed, after)).toBe(true);
    // stored natively with encrypted key, origin recorded
    const row = ctx.db.get<any>('SELECT * FROM indexer_integrations WHERE id = ?', created.id)!;
    expect(row).toMatchObject({ kind: 'torznab', origin: 'prowlarr-sync' });
    expect(row.config).not.toContain(env.prowlarrKey);
    // delete
    expect((await call('DELETE', `/api/v3/indexer/${created.id}`)).statusCode).toBe(200);
    expect((await call('GET', `/api/v3/indexer/${created.id}`)).statusCode).toBe(404);   // Prowlarr.GetIndexer treats 404 as "gone"
    expect((await call('PUT', `/api/v3/indexer/${created.id}`, changed)).statusCode).toBe(404);
  });

  it('usenet indexers sync as Newznab', async () => {
    const schemas = (await call('GET', '/api/v3/indexer/schema')).json();
    const r = await call('POST', '/api/v3/indexer', buildLikeProwlarr(schemas, { name: 'TestNZB', protocol: 'usenet', prowlarrUrl: `${env.url}/tz`, indexerId: 2, prowlarrKey: env.prowlarrKey, cats: [5000], first: true }));
    expect(r.statusCode).toBe(201);
    expect(ctx.db.get<any>('SELECT kind FROM indexer_integrations')!.kind).toBe('newznab');
  });

  it('non-forced add of an unreachable indexer fails 400, the forceSave retry (Prowlarr behaviour) succeeds', async () => {
    const schemas = (await call('GET', '/api/v3/indexer/schema')).json();
    const body = buildLikeProwlarr(schemas, { name: 'Down', protocol: 'torrent', prowlarrUrl: 'http://127.0.0.1:1', indexerId: 9, prowlarrKey: 'k', cats: [5000], first: true });
    expect((await call('POST', '/api/v3/indexer', body)).statusCode).toBe(400);
    expect(ctx.db.get<any>('SELECT COUNT(*) n FROM indexer_integrations')!.n).toBe(0);
    expect((await call('POST', '/api/v3/indexer?forceSave=true', body)).statusCode).toBe(201);
  });

  it('rejects unsupported implementations and malformed bodies with validation errors', async () => {
    const r = await call('POST', '/api/v3/indexer?forceSave=true', { implementation: 'Cardigann', fields: [] });
    expect(r.statusCode).toBe(400);
    expect(r.json()[0].errorMessage).toMatch(/Unsupported/);
    expect((await call('POST', '/api/v3/indexer?forceSave=true', { implementation: 'Torznab', fields: [{ name: 'baseUrl', value: 'ftp://x' }] })).statusCode).toBe(400);
  });

  it('browser sessions cannot use the compat API (API key only)', async () => {
    const setup = await app.inject({ method: 'POST', url: '/api/v1/auth/setup', payload: { username: 'admin', password: 'correct horse' } });
    const cookie = String(setup.headers['set-cookie']).split(';')[0];
    expect((await app.inject({ method: 'GET', url: '/api/v3/indexer', headers: { cookie } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/api/v1/promotions', headers: { cookie } })).statusCode).toBe(200);
  });

  it('documented-unsupported Radarr endpoints return 501, not fake data', async () => {
    for (const [m, u] of [['GET', '/api/v3/movie'], ['GET', '/api/v3/movie/lookup?term=x'], ['POST', '/api/v3/command'], ['GET', '/api/v3/release'], ['POST', '/api/v3/release/push']] as const) {
      const r = await call(m, u, m === 'POST' ? {} : undefined);
      expect(r.statusCode, u).toBe(501);
      expect(r.json().code).toBe('not_implemented');
    }
    // read-only probes dashboards use
    expect((await call('GET', '/api/v3/health')).json()).toEqual([]);
    expect((await call('GET', '/api/v3/tag')).json()).toEqual([]);
    expect(Array.isArray((await call('GET', '/api/v3/qualityprofile')).json())).toBe(true);
    expect(Array.isArray((await call('GET', '/api/v3/rootfolder')).json())).toBe(true);
  });
});

describe('Scenario D: synced indexers are used for searching (no Prowlarr API connection needed)', () => {
  it('searches Torznab indexers that Prowlarr synced and returns parsed, matched releases', async () => {
    const schemas = (await call('GET', '/api/v3/indexer/schema')).json();
    await call('POST', '/api/v3/indexer', buildLikeProwlarr(schemas, { name: 'TestTracker', protocol: 'torrent', prowlarrUrl: `${env.url}/tz`, indexerId: 1, prowlarrKey: env.prowlarrKey, cats: [5000], first: true }));
    saveClient(ctx, { name: 'qBit', type: 'qbittorrent', config: { url: env.url, urlBase: '/qb', username: 'admin', password: 'adminadmin' } });
    const promo = await addPromotion(ctx, { provider: 'mock', externalId: 'wwe-1', monitorFrom: null });
    const eventId = queryEvents(ctx, { promotionId: promo.id }).records[0].id;
    env.prowlarrReleases = [{ guid: 'x1', title: 'WWE.WrestleMania.42.2026.1080p.WEB.h264-HEEL', seeders: 12 }, { guid: 'x2', title: 'WWE.WrestleMania.41.2025.1080p.WEB.h264-OLD' }];
    const res = await searchReleases(ctx, eventId, { interactive: true });
    expect(res.sources.every((s) => s.source === 'TestTracker (Prowlarr)' && !s.error)).toBe(true);
    const top = res.results[0];
    expect(top).toMatchObject({ title: 'WWE.WrestleMania.42.2026.1080p.WEB.h264-HEEL', acceptable: true, seeders: 12, resolution: 1080, group: 'HEEL', protocol: 'torrent' });
    expect(top.size).toBe(3e9);
    expect(res.results.find((r) => r.title.includes('OLD'))!.rejections.map((r) => r.code)).toContain('unmatched');
    // the HTTP search endpoint serves the same thing
    const http = await call('POST', `/api/v1/events/${eventId}/search`, { queries: ['WWE WM42'] });
    expect(http.statusCode).toBe(200);
    expect(http.json().queries).toEqual(['WWE WM42']);
  });
});
