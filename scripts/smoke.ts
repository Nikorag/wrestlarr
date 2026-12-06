/**
 * Local smoke test against a RUNNING Wrestlarr (default http://127.0.0.1:6767):
 *   npm run smoke            # or: WRESTLARR_URL=http://host:port npm run smoke
 * Creates the admin on a fresh instance (or logs in with SMOKE_USER/SMOKE_PASS) and exercises the main API paths
 * using a manual promotion/event, so it needs no external services. It leaves its test data in place.
 */
const BASE = (process.env.WRESTLARR_URL ?? 'http://127.0.0.1:6767').replace(/\/$/, '');
const USER = process.env.SMOKE_USER ?? 'smoke'; const PASS = process.env.SMOKE_PASS ?? 'smoke-test-password';
let cookie = ''; let failed = 0;
const ok = (c: boolean, msg: string) => { console.log(`${c ? '  ✓' : '  ✗'} ${msg}`); if (!c) failed++; };
async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const r = await fetch(BASE + path, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual' });
  const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
  const text = await r.text(); let json: any; try { json = JSON.parse(text); } catch { json = text; }
  return { status: r.status, json, headers: r.headers };
}
(async () => {
  console.log(`Smoke test → ${BASE}`);
  ok((await call('GET', '/ping')).status === 200, 'GET /ping');
  const st = (await call('GET', '/api/v1/auth/status')).json;
  if (!st.initialized) ok((await call('POST', '/api/v1/auth/setup', { username: USER, password: PASS })).status === 200, 'first-run setup');
  else ok((await call('POST', '/api/v1/auth/login', { username: USER, password: PASS })).status === 200, 'login');
  ok((await call('GET', '/api/v1/system/status')).json.appName === 'Wrestlarr', 'system status');
  const key = (await call('GET', '/api/v1/system/apikey')).json.apiKey; ok(typeof key === 'string' && key.length >= 24, 'API key available to session');
  ok((await call('GET', '/api/v1/promotions', undefined, { cookie: '' })).status === 401, 'unauthenticated request rejected');
  const lookup = (await call('GET', '/api/v1/promotions/lookup?term=wwe')).json;
  ok(lookup.results?.some((r: any) => r.name === 'WWE'), 'promotion search finds WWE in the catalogue');
  const p = await call('POST', '/api/v1/promotions', { manual: { name: `Smoke Wrestling ${Date.now()}`, country: 'UK' }, discoverEvents: false });
  ok(p.status === 201, 'manual promotion created');
  const ev = await call('POST', '/api/v1/events', { promotionId: p.json.id, name: 'Smoke Supershow', eventType: 'ppv', date: '2020-01-01' });
  ok(ev.status === 201 && ev.json.acquisitionStatus === 'missing', 'manual event is wanted');
  ok((await call('GET', '/api/v1/events/' + ev.json.id + '/queries')).json.queries?.length > 0, 'search query suggestions');
  ok((await call('GET', '/api/v1/wanted')).json.total >= 1, 'wanted queue lists it');
  const diag = (await call('GET', `/api/v1/events/${ev.json.id}/diagnose`)).json;
  ok(diag.findings?.some((f: any) => f.code === 'no_indexers'), 'diagnostics explain missing indexer');
  ok((await call('GET', '/api/v1/calendar?start=2019-12-01&end=2020-01-31')).json.length >= 1, 'calendar');
  ok(Array.isArray((await call('GET', '/api/v1/dashboard')).json.upcoming), 'dashboard');
  ok((await call('GET', '/api/v1/system/health')).status === 200, 'health');
  const compat = await call('GET', '/api/v3/system/status', undefined, { 'x-api-key': key, cookie: '' });
  ok(compat.status === 200 && compat.headers.get('x-application-version') !== null, 'Radarr-compatible status + X-Application-Version');
  ok((await call('GET', '/api/v3/indexer/schema', undefined, { 'x-api-key': key, cookie: '' })).json.length === 2, 'Radarr-compatible indexer schema');
  ok((await call('GET', '/api/v3/indexer', undefined, { cookie: '' })).status === 401, 'compat API requires the API key');
  console.log(failed ? `\n${failed} check(s) FAILED` : '\nAll smoke checks passed'); process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('Smoke test crashed:', e.message); process.exit(2); });
