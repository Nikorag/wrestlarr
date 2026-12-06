/**
 * Radarr-compatible API surface for Prowlarr.
 *
 * What Prowlarr actually does with a "Radarr" application (verified against Prowlarr's source:
 * src/NzbDrone.Core/Applications/Radarr/RadarrV3Proxy.cs and Radarr.cs) is *indexer synchronisation*:
 *   GET    /api/v3/indexer/schema       – learn the Newznab/Torznab field templates (must include the fields it syncs)
 *   POST   /api/v3/indexer/test         – connection test; reads the X-Application-Version response header (>= 4.0.4)
 *   GET    /api/v3/indexer[/{id}]       – read back synced indexers (404 for unknown id)
 *   POST   /api/v3/indexer[?forceSave]  – create (retries with forceSave=true after a 400)
 *   PUT    /api/v3/indexer/{id}[?forceSave]
 *   DELETE /api/v3/indexer/{id}
 * It never calls movie lookup/search, quality profiles, root folders, tags or commands on a Radarr application.
 * Those endpoints are therefore NOT faked: this layer exposes only what is needed and a few harmless read-only
 * probes that dashboards use. Everything else returns 501 with an explanatory body (see docs/RADARR-COMPAT.md).
 *
 * Isolation: this module translates between Radarr's indexer resource and Wrestlarr's native `indexer_integrations`
 * rows. It does not read or write events, promotions or acquisitions.
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import { j, now, parseJson } from '../core/db';
import { MASK } from '../core/crypto';
import { TorznabClient } from '../indexers/torznab';
import type { AppContext } from '../services/context';
import { authenticate } from '../api/auth';
import { listProfiles } from '../services/profiles';
import { listRoots } from '../services/library';
import { logActivity } from '../services/activity';

/** Version we present. Prowlarr requires >= 4.0.4 for v4-style versions and >= 3.1.1 for 3.x. */
export const COMPAT_VERSION = '5.14.0.9383';

interface Field { order?: number; name: string; label?: string; value?: unknown; type?: string; advanced?: boolean; helpText?: string; privacy?: string; selectOptions?: unknown; hidden?: string }

const f = (order: number, name: string, label: string, type: string, value: unknown, extra: Partial<Field> = {}): Field => ({ order, name, label, value, type, advanced: false, ...extra });

const TORZNAB_FIELDS = (): Field[] => [
  f(0, 'baseUrl', 'URL', 'textbox', ''), f(1, 'apiPath', 'API Path', 'textbox', '/api', { advanced: true }), f(2, 'apiKey', 'API Key', 'textbox', '', { privacy: 'apiKey' }),
  f(3, 'categories', 'Categories', 'select', [2000, 2010, 2030, 2040, 2045, 2050, 2060, 2070, 2080]), f(4, 'additionalParameters', 'Additional Parameters', 'textbox', '', { advanced: true }),
  f(5, 'minimumSeeders', 'Minimum Seeders', 'number', 1, { advanced: true }), f(6, 'seedCriteria.seedRatio', 'Seed Ratio', 'number', null, { advanced: true }),
  f(7, 'seedCriteria.seedTime', 'Seed Time', 'number', null, { advanced: true }), f(8, 'requiredFlags', 'Required Flags', 'select', [], { advanced: true }),
  f(9, 'multiLanguages', 'Multi Languages', 'select', [], { advanced: true }), f(10, 'removeYear', 'Remove Year', 'checkbox', false, { advanced: true }),
  f(11, 'rejectBlocklistedTorrentHashesWhileGrabbing', 'Reject Blocklisted Torrent Hashes While Grabbing', 'checkbox', false, { advanced: true }),
];
const NEWZNAB_FIELDS = (): Field[] => [
  f(0, 'baseUrl', 'URL', 'textbox', ''), f(1, 'apiPath', 'API Path', 'textbox', '/api', { advanced: true }), f(2, 'apiKey', 'API Key', 'textbox', '', { privacy: 'apiKey' }),
  f(3, 'categories', 'Categories', 'select', [2000, 2010, 2030, 2040, 2045, 2050, 2060, 2070, 2080]), f(4, 'additionalParameters', 'Additional Parameters', 'textbox', '', { advanced: true }),
  f(5, 'multiLanguages', 'Multi Languages', 'select', [], { advanced: true }), f(6, 'removeYear', 'Remove Year', 'checkbox', false, { advanced: true }),
];

const SCHEMA = () => [
  { id: 0, name: '', implementation: 'Newznab', implementationName: 'Newznab', configContract: 'NewznabSettings', infoLink: 'https://wiki.servarr.com/radarr/supported#newznab', enableRss: true, enableAutomaticSearch: true, enableInteractiveSearch: true, supportsRss: true, supportsSearch: true, protocol: 'usenet', priority: 25, downloadClientId: 0, tags: [], fields: NEWZNAB_FIELDS(), presets: [] },
  { id: 0, name: '', implementation: 'Torznab', implementationName: 'Torznab', configContract: 'TorznabSettings', infoLink: 'https://wiki.servarr.com/radarr/supported#torznab', enableRss: true, enableAutomaticSearch: true, enableInteractiveSearch: true, supportsRss: true, supportsSearch: true, protocol: 'torrent', priority: 25, downloadClientId: 0, tags: [], fields: TORZNAB_FIELDS(), presets: [] },
];

const getField = (fields: Field[] | undefined, name: string) => fields?.find((x) => x.name === name)?.value;

/** Radarr indexer resource → Wrestlarr native indexer config. */
export function toNative(res: any, existing?: any) {
  const kind = res.implementation === 'Newznab' ? 'newznab' : 'torznab';
  const keep = (name: string, prev: unknown) => { const v = getField(res.fields, name); return v === undefined || v === MASK ? prev : v; };
  const prev = existing ?? {};
  const config = {
    baseUrl: keep('baseUrl', prev.baseUrl), apiPath: keep('apiPath', prev.apiPath ?? '/api'), apiKey: keep('apiKey', prev.apiKey), categories: keep('categories', prev.categories ?? []),
    minimumSeeders: keep('minimumSeeders', prev.minimumSeeders), seedRatio: keep('seedCriteria.seedRatio', prev.seedRatio), seedTime: keep('seedCriteria.seedTime', prev.seedTime),
    additionalParameters: keep('additionalParameters', prev.additionalParameters), rejectBlocklisted: keep('rejectBlocklistedTorrentHashesWhileGrabbing', prev.rejectBlocklisted ?? false), protocol: kind === 'newznab' ? 'usenet' : 'torrent',
  };
  return { kind, config, name: String(res.name ?? ''), enableRss: !!res.enableRss, enableAutomatic: !!res.enableAutomaticSearch, enableInteractive: !!res.enableInteractiveSearch, priority: Number(res.priority ?? 25), tags: res.tags ?? [] };
}

/** Wrestlarr native indexer row → Radarr indexer resource (secrets masked, like Radarr). */
export function toResource(ctx: AppContext, row: any) {
  const cfg = parseJson<any>(row.config, {});
  const template = (row.kind === 'newznab' ? NEWZNAB_FIELDS() : TORZNAB_FIELDS()).map((fld) => {
    const map: Record<string, unknown> = { baseUrl: cfg.baseUrl, apiPath: cfg.apiPath ?? '/api', apiKey: cfg.apiKey ? MASK : '', categories: cfg.categories ?? [], minimumSeeders: cfg.minimumSeeders ?? null, 'seedCriteria.seedRatio': cfg.seedRatio ?? null, 'seedCriteria.seedTime': cfg.seedTime ?? null, additionalParameters: cfg.additionalParameters ?? '', rejectBlocklistedTorrentHashesWhileGrabbing: !!cfg.rejectBlocklisted };
    return fld.name in map ? { ...fld, value: map[fld.name] } : fld;
  });
  const sch = row.kind === 'newznab' ? SCHEMA()[0] : SCHEMA()[1];
  return { ...sch, id: row.id, name: row.name, enableRss: !!row.enable_rss, enableAutomaticSearch: !!row.enable_automatic, enableInteractiveSearch: !!row.enable_interactive, priority: row.priority, fields: template, tags: cfg.tags ?? [], added: row.created_at };
}

const validationError = (message: string, property = '') => [{ propertyName: property, errorMessage: message, severity: 'error', errorCode: 'ValidationError' }];

export function registerRadarrCompat(app: FastifyInstance, ctx: AppContext) {
  const P = '/api/v3';
  const unauthorized = (reply: FastifyReply) => reply.code(401).header('X-Application-Version', COMPAT_VERSION).send({ error: 'Unauthorized', message: 'API Key is invalid or missing' });

  // Every /api/v3 response advertises the application version (Prowlarr reads it on POST /indexer/test).
  app.addHook('onSend', async (req, reply, payload) => { if (req.url.startsWith(P + '/') || req.url === P) reply.header('X-Application-Version', COMPAT_VERSION); return payload; });
  // API key only (no browser sessions): this surface is for other applications.
  app.addHook('onRequest', async (req, reply) => {
    if (!req.url.startsWith(P + '/') && req.url !== P) return;
    if (!authenticate(ctx, req, { apiKeyOnly: true })) return unauthorized(reply);
  });

  app.get(`${P}/system/status`, async () => ({
    appName: 'Radarr', instanceName: 'Wrestlarr', version: COMPAT_VERSION, buildTime: '2025-01-01T00:00:00Z', isDebug: false, isProduction: true, isAdmin: false, isUserInteractive: false,
    startupPath: '/app', appData: '/config', osName: 'linux', osVersion: process.version, isNetCore: true, isLinux: true, isOsx: false, isWindows: false, isDocker: true, mode: 'console',
    branch: 'wrestlarr-compat', databaseType: 'sqLite', databaseVersion: '3', authentication: 'forms', migrationVersion: 1, urlBase: ctx.config.urlBase, runtimeVersion: process.versions.node, runtimeName: 'node',
    startTime: new Date().toISOString(), packageVersion: 'wrestlarr', packageAuthor: 'Wrestlarr', packageUpdateMechanism: 'docker',
    wrestlarr: { note: 'This is Wrestlarr presenting a Radarr-compatible indexer-sync API. See /api/v1/system/status for native status.' },
  }));
  app.get(`${P}/health`, async () => []);
  app.get(`${P}/tag`, async () => []);
  app.get(`${P}/downloadclient`, async () => []);
  app.get(`${P}/qualityprofile`, async () => listProfiles(ctx).map((p, i) => ({ id: i + 1, name: p.name, upgradeAllowed: p.config.upgradesAllowed, cutoff: 0, items: [] })));
  app.get(`${P}/rootfolder`, async () => listRoots(ctx).map((r) => ({ id: r.id, path: r.path, accessible: r.accessible, freeSpace: r.freeSpace ?? 0, unmappedFolders: [] })));

  // ---- indexer sync surface
  app.get(`${P}/indexer/schema`, async () => SCHEMA());
  app.get(`${P}/indexer`, async () => ctx.db.all<any>("SELECT * FROM indexer_integrations WHERE kind IN ('torznab','newznab') ORDER BY id").map((r) => toResource(ctx, r)));
  app.get(`${P}/indexer/:id`, async (req, reply) => {
    const row = ctx.db.get<any>("SELECT * FROM indexer_integrations WHERE id = ? AND kind IN ('torznab','newznab')", Number((req.params as any).id));
    if (!row) return reply.code(404).send({ message: 'NotFound' });
    return toResource(ctx, row);
  });

  const validate = (res: any): string | null => {
    if (!res || typeof res !== 'object') return 'Body must be an indexer resource';
    if (res.implementation !== 'Torznab' && res.implementation !== 'Newznab') return `Unsupported indexer implementation "${res?.implementation}"; Wrestlarr supports Newznab and Torznab`;
    if (!Array.isArray(res.fields)) return 'fields must be an array';
    if (!/^https?:\/\//.test(String(getField(res.fields, 'baseUrl') ?? ''))) return 'baseUrl must be an http(s) URL';
    return null;
  };

  /** Best-effort connectivity check of the indexer URL (what Radarr's own validation does). */
  const reachable = async (res: any, prevApiKey?: string) => {
    const n = toNative(res);
    const apiKey = n.config.apiKey === MASK ? prevApiKey : n.config.apiKey;
    try { await new TorznabClient({ baseUrl: n.config.baseUrl as string, apiPath: n.config.apiPath as string, apiKey: String(apiKey ?? ''), protocol: n.config.protocol as any, timeoutMs: 8000 }, n.name, null, ctx.fetch).caps(); return null; }
    catch (e) { return (e as Error).message; }
  };

  app.post(`${P}/indexer/test`, async (req, reply) => {
    const res = req.body as any;
    const bad = validate(res); if (bad) return reply.code(400).send(validationError(bad));
    const why = await reachable(res);
    if (why) return reply.code(400).send(validationError(`Unable to connect to indexer: ${why}`, 'BaseUrl'));
    return {};   // 200 + X-Application-Version header: this is what Prowlarr checks
  });

  app.post(`${P}/indexer`, async (req, reply) => {
    const res = req.body as any; const force = (req.query as any).forceSave === 'true';
    const bad = validate(res); if (bad) return reply.code(400).send(validationError(bad));
    if (!force) { const why = await reachable(res); if (why) return reply.code(400).send(validationError(`Unable to connect to indexer: ${why}`, 'BaseUrl')); }
    const n = toNative(res);
    const sealed = ctx.secrets.seal(n.config as any, ['apiKey']);
    const r = ctx.db.run("INSERT INTO indexer_integrations (kind,name,enabled,priority,config,origin,enable_rss,enable_automatic,enable_interactive,created_at) VALUES (?,?,1,?,?,'prowlarr-sync',?,?,?,?)", n.kind, n.name, n.priority, j({ ...sealed, tags: n.tags }), n.enableRss ? 1 : 0, n.enableAutomatic ? 1 : 0, n.enableInteractive ? 1 : 0, now());
    logActivity(ctx, { type: 'integration.synced', message: `Indexer synced from Prowlarr: ${n.name}` });
    reply.code(201); return toResource(ctx, ctx.db.get('SELECT * FROM indexer_integrations WHERE id = ?', Number(r.lastInsertRowid)));
  });

  app.put(`${P}/indexer/:id`, async (req, reply) => {
    const id = Number((req.params as any).id); const res = req.body as any; const force = (req.query as any).forceSave === 'true';
    const row = ctx.db.get<any>("SELECT * FROM indexer_integrations WHERE id = ? AND kind IN ('torznab','newznab')", id);
    if (!row) return reply.code(404).send({ message: 'NotFound' });
    const bad = validate(res); if (bad) return reply.code(400).send(validationError(bad));
    const prev = ctx.secrets.open(parseJson<any>(row.config, {}), ['apiKey']);
    if (!force) { const why = await reachable(res, prev.apiKey); if (why) return reply.code(400).send(validationError(`Unable to connect to indexer: ${why}`, 'BaseUrl')); }
    const n = toNative(res, prev);
    const sealed = ctx.secrets.seal(n.config as any, ['apiKey'], parseJson<any>(row.config, {}));
    ctx.db.run('UPDATE indexer_integrations SET kind=?, name=?, priority=?, config=?, enable_rss=?, enable_automatic=?, enable_interactive=? WHERE id=?', n.kind, n.name || row.name, n.priority, j({ ...sealed, tags: n.tags }), n.enableRss ? 1 : 0, n.enableAutomatic ? 1 : 0, n.enableInteractive ? 1 : 0, id);
    return toResource(ctx, ctx.db.get('SELECT * FROM indexer_integrations WHERE id = ?', id));
  });

  app.delete(`${P}/indexer/:id`, async (req, reply) => {
    const id = Number((req.params as any).id);
    const row = ctx.db.get<any>("SELECT * FROM indexer_integrations WHERE id = ? AND kind IN ('torznab','newznab')", id);
    if (!row) return reply.code(404).send({ message: 'NotFound' });
    ctx.db.run('DELETE FROM indexer_integrations WHERE id = ?', id);
    logActivity(ctx, { type: 'integration.synced', message: `Indexer removed by Prowlarr: ${row.name}` });
    return {};
  });

  // Everything else in the Radarr API is deliberately unsupported (movies, releases, commands, queue…).
  app.all(`${P}/*`, async (req, reply) => reply.code(501).send({ message: `Wrestlarr does not implement ${req.method} ${req.url.split('?')[0]}. Wrestlarr exposes a Radarr-compatible indexer-sync API only; see docs/RADARR-COMPAT.md.`, code: 'not_implemented' }));
}
