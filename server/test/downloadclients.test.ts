import { describe, it, expect, afterEach } from 'vitest';
import http from 'node:http';
import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { createAdapter, CLIENT_DEFINITIONS, infoHashFromMagnet, infoHashFromTorrent } from '../src/downloadclients';

interface Rec { method: string; url: string; headers: http.IncomingHttpHeaders; body: Buffer }
type Handler = (req: Rec, res: http.ServerResponse) => void;
const servers: http.Server[] = [];
async function mock(handler: Handler): Promise<{ url: string; reqs: Rec[] }> {
  const reqs: Rec[] = [];
  const s = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => { const r = { method: req.method!, url: req.url!, headers: req.headers, body: Buffer.concat(chunks) }; reqs.push(r); handler(r, res); });
  });
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  servers.push(s);
  return { url: `http://127.0.0.1:${(s.address() as AddressInfo).port}`, reqs };
}
afterEach(async () => { await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r)))); });
const json = (res: http.ServerResponse, o: unknown, status = 200, h: Record<string, string> = {}) => { res.writeHead(status, { 'Content-Type': 'application/json', ...h }); res.end(JSON.stringify(o)); };

// hand-built torrent: d4:infod6:lengthi5e4:name1:a12:piece lengthi16384e6:pieces20:<20 bytes>ee
const infoBytes = Buffer.concat([Buffer.from('d6:lengthi5e4:name1:a12:piece lengthi16384e6:pieces20:'), Buffer.alloc(20, 7), Buffer.from('e')]);
const torrent = Buffer.concat([Buffer.from('d8:announce9:http://t/4:info'), infoBytes, Buffer.from('e')]);
const torrentHash = crypto.createHash('sha1').update(infoBytes).digest('hex');
const HASH = 'a'.repeat(40);

describe('torrent-util', () => {
  it('extracts info hash from hex and base32 magnets', () => {
    expect(infoHashFromMagnet(`magnet:?xt=urn:btih:${HASH.toUpperCase()}&dn=x`)).toBe(HASH);
    expect(infoHashFromMagnet('magnet:?xt=urn:btih:' + 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA')).toBe('0'.repeat(40));
    expect(infoHashFromMagnet('magnet:?dn=nothing')).toBeNull();
  });
  it('hashes the bencoded info dictionary', () => {
    expect(infoHashFromTorrent(torrent)).toBe(torrentHash);
    expect(infoHashFromTorrent(Buffer.from('garbage'))).toBeNull();
    expect(infoHashFromTorrent(Buffer.from('d3:fooi1ee'))).toBeNull();
  });
});

describe('createAdapter / definitions', () => {
  it('creates all adapters with correct protocol', () => {
    const cfg = { url: 'http://x', category: 'c' };
    expect(createAdapter('qbittorrent', cfg).protocol).toBe('torrent');
    expect(createAdapter('sabnzbd', cfg).protocol).toBe('usenet');
    expect(createAdapter('nzbget', cfg).protocol).toBe('usenet');
    expect(createAdapter('transmission', cfg).type).toBe('transmission');
    expect(createAdapter('deluge', cfg).type).toBe('deluge');
    expect(() => createAdapter('nope' as any, cfg)).toThrow();
    expect(CLIENT_DEFINITIONS.map((d) => d.type).sort()).toEqual(['deluge', 'nzbget', 'qbittorrent', 'sabnzbd', 'transmission']);
    expect(CLIENT_DEFINITIONS.find((d) => d.type === 'sabnzbd')!.fields.some((f) => f.name === 'apiKey' && f.type === 'password')).toBe(true);
  });
  it('honours urlBase', async () => {
    const m = await mock((r, res) => { res.end('v5.0.0'); });
    const c = createAdapter('qbittorrent', { url: m.url + '/', urlBase: '/qb/', category: 'c', username: 'u', password: 'p' });
    // login will fail (non "Ok.") but request path shows urlBase
    await c.test();
    expect(m.reqs[0].url).toBe('/qb/api/v2/auth/login');
  });
});

describe('qBittorrent', () => {
  function qbServer(opts: { password?: string; torrents?: any[]; expireOnce?: boolean } = {}) {
    let expired = !!opts.expireOnce; const added: any[] = [];
    return mock((r, res) => {
      if (r.url === '/api/v2/auth/login') {
        const p = new URLSearchParams(r.body.toString());
        if (p.get('username') === 'admin' && p.get('password') === (opts.password ?? 'pw')) { res.writeHead(200, { 'Set-Cookie': 'SID=abc123; HttpOnly; path=/' }); return void res.end('Ok.'); }
        return void res.end('Fails.');
      }
      if (!r.headers.cookie?.includes('SID=abc123') || expired) { expired = false; return void (res.writeHead(403), res.end('Forbidden')); }
      if (r.url === '/api/v2/app/version') return void res.end('v4.6.2');
      if (r.url === '/api/v2/torrents/createCategory') return void (res.writeHead(409), res.end());
      if (r.url === '/api/v2/torrents/add') { added.push(r.body.toString('latin1')); return void res.end('Ok.'); }
      if (r.url.startsWith('/api/v2/torrents/info')) return json(res, [...(opts.torrents ?? []), ...added.map((_, i) => ({ hash: 'f'.repeat(39) + i, name: 'new', category: 'wrestlarr', state: 'downloading', progress: 0 }))]);
      if (r.url === '/api/v2/torrents/stop') return void (res.writeHead(404), res.end());
      return void res.end();
    });
  }
  const cfg = (url: string) => ({ url, username: 'admin', password: 'pw', category: 'wrestlarr' });

  it('tests ok and reports version; fails on bad credentials without leaking them', async () => {
    const m = await qbServer();
    expect(await createAdapter('qbittorrent', cfg(m.url)).test()).toMatchObject({ ok: true, version: 'v4.6.2' });
    const bad = await createAdapter('qbittorrent', { ...cfg(m.url), password: 'secret-wrong' }).test();
    expect(bad.ok).toBe(false);
    expect(bad.message).toMatch(/authentication failed/);
    expect(bad.message).not.toContain('secret-wrong');
  });
  it('reports connection failure', async () => {
    const r = await createAdapter('qbittorrent', { url: 'http://127.0.0.1:1', category: 'c', timeoutMs: 500 }).test();
    expect(r.ok).toBe(false); expect(r.message).toMatch(/connection failed/);
  });
  it('adds a magnet with category and returns the lowercase hash', async () => {
    const m = await qbServer();
    const id = await createAdapter('qbittorrent', cfg(m.url)).add({ title: 't', magnetUrl: `magnet:?xt=urn:btih:${HASH.toUpperCase()}`, category: 'wrestlarr' });
    expect(id).toBe(HASH);
    const add = m.reqs.find((r) => r.url === '/api/v2/torrents/add')!;
    expect(add.headers['content-type']).toMatch(/multipart\/form-data/);
    const body = add.body.toString();
    expect(body).toContain('name="category"'); expect(body).toContain('wrestlarr'); expect(body).toContain('magnet:?xt=urn:btih:');
    expect(m.reqs.some((r) => r.url === '/api/v2/torrents/createCategory')).toBe(true);
  });
  it('uploads a .torrent file and derives the info hash', async () => {
    const m = await qbServer();
    const id = await createAdapter('qbittorrent', cfg(m.url)).add({ title: 't', file: torrent, category: 'wrestlarr' });
    expect(id).toBe(torrentHash);
    const body = m.reqs.find((r) => r.url === '/api/v2/torrents/add')!.body.toString('latin1');
    expect(body).toContain('name="torrents"; filename="t.torrent"');
  });
  it('fetches downloadUrl .torrent itself (hash from bencode)', async () => {
    const m = await qbServer();
    const src = await mock((_r, res) => { res.writeHead(200); res.end(torrent); });
    const id = await createAdapter('qbittorrent', cfg(m.url)).add({ title: 't', downloadUrl: src.url + '/x.torrent', category: 'wrestlarr' });
    expect(id).toBe(torrentHash);
  });
  it('polls the list for the new hash when only an opaque URL is possible', async () => {
    const m = await qbServer();
    const src = await mock((_r, res) => { res.writeHead(500); res.end(); });
    const id = await createAdapter('qbittorrent', cfg(m.url)).add({ title: 't', downloadUrl: src.url + '/x', category: 'wrestlarr' });
    expect(id).toBe('f'.repeat(39) + '0');
  });
  it('lists only the configured category and maps states', async () => {
    const mk = (hash: string, state: string, category = 'wrestlarr') => ({ hash, name: hash, state, category, progress: 0.5, size: 100, dlspeed: 5, eta: 8640000, content_path: '/dl/' + hash });
    const m = await qbServer({ torrents: [mk('h1', 'downloading'), mk('h2', 'stalledUP'), mk('h3', 'pausedDL'), mk('h4', 'error'), mk('h5', 'queuedDL'), mk('h6', 'downloading', 'other')] });
    const items = await createAdapter('qbittorrent', cfg(m.url)).list();
    expect(items.map((i) => [i.id, i.state])).toEqual([['h1', 'downloading'], ['h2', 'completed'], ['h3', 'paused'], ['h4', 'failed'], ['h5', 'queued']]);
    expect(items[0]).toMatchObject({ savePath: '/dl/h1', eta: null, speed: 5 });
    expect(m.reqs.find((r) => r.url.startsWith('/api/v2/torrents/info'))!.url).toContain('category=wrestlarr');
  });
  it('re-logs in once on 403 session expiry', async () => {
    const m = await qbServer({ expireOnce: true, torrents: [] });
    expect(await createAdapter('qbittorrent', cfg(m.url)).list()).toEqual([]);
    expect(m.reqs.filter((r) => r.url === '/api/v2/auth/login').length).toBe(2);
  });
  it('pause falls back to v4 endpoint, resume and remove send hashes/deleteFiles', async () => {
    const m = await qbServer();
    const c = createAdapter('qbittorrent', cfg(m.url));
    await c.pause(HASH); await c.resume(HASH); await c.remove(HASH, true);
    const urls = m.reqs.map((r) => r.url);
    expect(urls).toContain('/api/v2/torrents/stop'); expect(urls).toContain('/api/v2/torrents/pause');
    expect(new URLSearchParams(m.reqs.find((r) => r.url === '/api/v2/torrents/delete')!.body.toString()).get('deleteFiles')).toBe('true');
  });
});

describe('SABnzbd', () => {
  function sab(apiKey = 'key') {
    return mock((r, res) => {
      const u = new URL(r.url, 'http://x'); const q = u.searchParams;
      if (q.get('apikey') !== apiKey && q.get('mode') !== 'version') return json(res, { status: false, error: 'API Key Incorrect' }, 200);
      switch (q.get('mode')) {
        case 'version': return json(res, { version: '4.3.1' });
        case 'addurl': return json(res, { status: true, nzo_ids: ['SABnzbd_nzo_abc'] });
        case 'addfile': return json(res, { status: true, nzo_ids: ['SABnzbd_nzo_file'] });
        case 'queue':
          if (q.get('name')) return json(res, { status: true });
          return json(res, { queue: { paused: false, kbpersec: '10.0', slots: [
            { nzo_id: 'q1', filename: 'WWE Raw', cat: 'wrestlarr', status: 'Downloading', mb: '100', mbleft: '25', timeleft: '0:01:30' },
            { nzo_id: 'q2', filename: 'x', cat: 'tv', status: 'Downloading', mb: '1', mbleft: '1' },
            { nzo_id: 'q3', filename: 'P', cat: 'wrestlarr', status: 'Paused', mb: '10', mbleft: '10' }] } });
        case 'history':
          if (q.get('name')) return json(res, { status: true });
          return json(res, { history: { slots: [
            { nzo_id: 'h1', name: 'Done', category: 'wrestlarr', status: 'Completed', storage: '/complete/Done', bytes: 1000 },
            { nzo_id: 'h2', name: 'Bad', category: 'wrestlarr', status: 'Failed', fail_message: 'Aborted, cannot be completed', bytes: 5 },
            { nzo_id: 'h3', name: 'Other', category: 'tv', status: 'Completed', storage: '/x', bytes: 1 }] } });
      }
      json(res, { status: false });
    });
  }
  const cfg = (url: string) => ({ url, apiKey: 'key', category: 'wrestlarr' });
  it('tests ok; wrong API key -> ok:false', async () => {
    const m = await sab();
    expect(await createAdapter('sabnzbd', cfg(m.url)).test()).toMatchObject({ ok: true, version: '4.3.1' });
    const bad = await createAdapter('sabnzbd', { ...cfg(m.url), apiKey: 'nope' }).test();
    expect(bad.ok).toBe(false); expect(bad.message).toMatch(/API Key Incorrect/);
  });
  it('adds by URL with category and by NZB file', async () => {
    const m = await sab(); const c = createAdapter('sabnzbd', cfg(m.url));
    expect(await c.add({ title: 'T', downloadUrl: 'http://p/x.nzb', category: 'wrestlarr' })).toBe('SABnzbd_nzo_abc');
    const q = new URL(m.reqs.at(-1)!.url, 'http://x').searchParams;
    expect(q.get('mode')).toBe('addurl'); expect(q.get('cat')).toBe('wrestlarr'); expect(q.get('name')).toBe('http://p/x.nzb'); expect(q.get('output')).toBe('json');
    expect(await c.add({ title: 'T', file: Buffer.from('<nzb/>'), category: 'wrestlarr' })).toBe('SABnzbd_nzo_file');
    const last = m.reqs.at(-1)!; expect(last.method).toBe('POST'); expect(last.body.toString()).toContain('<nzb/>');
  });
  it('merges queue and history filtered by category and maps states', async () => {
    const m = await sab(); const items = await createAdapter('sabnzbd', cfg(m.url)).list();
    expect(items.map((i) => [i.id, i.state])).toEqual([['q1', 'downloading'], ['q3', 'paused'], ['h1', 'completed'], ['h2', 'failed']]);
    expect(items[0]).toMatchObject({ eta: 90 }); expect(items[0].progress).toBeCloseTo(0.75);
    expect(items[2].savePath).toBe('/complete/Done'); expect(items[3].error).toMatch(/Aborted/);
  });
  it('pause/resume/remove use queue or history as appropriate', async () => {
    const m = await sab(); const c = createAdapter('sabnzbd', cfg(m.url));
    await c.pause('q1'); await c.resume('q1'); await c.remove('q1', true); await c.remove('h1', false);
    const qs = m.reqs.map((r) => new URL(r.url, 'http://x').searchParams).filter((p) => p.get('name'));
    expect(qs.map((p) => `${p.get('mode')}:${p.get('name')}:${p.get('value')}`)).toEqual(['queue:pause:q1', 'queue:resume:q1', 'queue:delete:q1', 'history:delete:h1']);
    expect(qs[2].get('del_files')).toBe('1');
  });
});

describe('NZBGet', () => {
  const auth = 'Basic ' + Buffer.from('nzbget:secret').toString('base64');
  function ng() {
    const calls: { method: string; params: any[] }[] = [];
    const m = mock((r, res) => {
      if (r.headers.authorization !== auth) { res.writeHead(401); return res.end(); }
      const b = JSON.parse(r.body.toString()); calls.push({ method: b.method, params: b.params });
      const ok = (result: unknown) => json(res, { version: '1.1', result });
      switch (b.method) {
        case 'version': return ok('24.5');
        case 'status': return ok({ DownloadRate: 1000, DownloadPaused: false });
        case 'append': return ok(b.params[1] === 'bad' ? 0 : 42);
        case 'listgroups': return ok([
          { NZBID: 1, NZBName: 'Q1', Status: 'DOWNLOADING', Category: 'wrestlarr', FileSizeMB: 100, RemainingSizeMB: 25 },
          { NZBID: 2, NZBName: 'Q2', Status: 'PAUSED', Category: 'wrestlarr', FileSizeMB: 10, RemainingSizeMB: 10 },
          { NZBID: 3, NZBName: 'Q3', Status: 'UNPACKING', Category: 'wrestlarr', FileSizeMB: 10, RemainingSizeMB: 0 },
          { NZBID: 4, NZBName: 'Other', Status: 'QUEUED', Category: 'tv', FileSizeMB: 10, RemainingSizeMB: 10 }]);
        case 'history': return ok([
          { NZBID: 10, Name: 'Done', Status: 'SUCCESS/ALL', Category: 'wrestlarr', FileSizeMB: 5, DestDir: '/inter/Done', FinalDir: '/complete/Done' },
          { NZBID: 11, Name: 'Bad', Status: 'FAILURE/HEALTH', Category: 'wrestlarr', FileSizeMB: 5, DestDir: '/inter/Bad' },
          { NZBID: 12, Name: 'ScriptWarn', Status: 'WARNING/SCRIPT', Category: 'wrestlarr', FileSizeMB: 5, DestDir: '/inter/S' },
          { NZBID: 13, Name: 'Other', Status: 'SUCCESS/ALL', Category: 'tv', FileSizeMB: 5 }]);
        case 'editqueue': return ok(true);
      }
      json(res, { version: '1.1', error: { code: 1, message: 'Invalid procedure' } });
    });
    return m.then((x) => ({ ...x, calls }));
  }
  const cfg = (url: string) => ({ url, username: 'nzbget', password: 'secret', category: 'wrestlarr' });
  it('tests ok with Basic auth; wrong password -> ok:false', async () => {
    const m = await ng();
    expect(await createAdapter('nzbget', cfg(m.url)).test()).toMatchObject({ ok: true, version: '24.5' });
    const bad = await createAdapter('nzbget', { ...cfg(m.url), password: 'nope' }).test();
    expect(bad.ok).toBe(false); expect(bad.message).toMatch(/authentication failed/);
  });
  it('adds by URL (NZBGet fetches it) and by NZB file (base64), with category', async () => {
    const m = await ng(); const c = createAdapter('nzbget', cfg(m.url));
    expect(await c.add({ title: 'T', downloadUrl: 'http://p/x.nzb', category: 'wrestlarr' })).toBe('42');
    expect(m.calls.at(-1)!.params.slice(0, 3)).toEqual(['T.nzb', 'http://p/x.nzb', 'wrestlarr']);
    await c.add({ title: 'T', file: Buffer.from('<nzb/>'), category: 'wrestlarr', paused: true });
    const p = m.calls.at(-1)!.params; expect(Buffer.from(p[1], 'base64').toString()).toBe('<nzb/>'); expect(p[5]).toBe(true);
    await expect(c.add({ title: 'T', downloadUrl: 'bad', category: 'wrestlarr' })).rejects.toThrow(/refused/);
    await expect(c.add({ title: 'T', category: 'wrestlarr' })).rejects.toThrow(/no URL or NZB/);
  });
  it('merges queue and history filtered by category and maps states', async () => {
    const m = await ng(); const items = await createAdapter('nzbget', cfg(m.url)).list();
    expect(items.map((i) => [i.id, i.state])).toEqual([['1', 'downloading'], ['2', 'paused'], ['3', 'downloading'], ['10', 'completed'], ['11', 'failed'], ['12', 'completed']]);
    expect(items[0].progress).toBeCloseTo(0.75); expect(items[0].eta).toBe(Math.round(25 * 1048576 / 1000));
    expect(items[3].savePath).toBe('/complete/Done'); expect(items[4].error).toBe('FAILURE/HEALTH'); expect(items[4].savePath).toBeNull();
  });
  it('pause/resume/remove pick queue or history commands', async () => {
    const m = await ng(); const c = createAdapter('nzbget', cfg(m.url));
    await c.pause('1'); await c.resume('1'); await c.remove('1', true); await c.remove('1', false); await c.remove('10', true); await c.remove('10', false);
    expect(m.calls.filter((x) => x.method === 'editqueue').map((x) => `${x.params[0]}:${x.params[2][0]}`)).toEqual(['GroupPause:1', 'GroupResume:1', 'GroupFinalDelete:1', 'GroupDelete:1', 'HistoryFinalDelete:10', 'HistoryDelete:10']);
  });
});

describe('Transmission', () => {
  function tr(opts: { user?: string } = {}) {
    const calls: any[] = [];
    const m = mock((r, res) => {
      if (opts.user && r.headers.authorization !== 'Basic ' + Buffer.from(`${opts.user}:pw`).toString('base64')) return void (res.writeHead(401), res.end());
      if (r.headers['x-transmission-session-id'] !== 'SESS') return void (res.writeHead(409, { 'X-Transmission-Session-Id': 'SESS' }), res.end('409'));
      const b = JSON.parse(r.body.toString()); calls.push(b);
      switch (b.method) {
        case 'session-get': return json(res, { result: 'success', arguments: { version: '4.0.5 (abc)' } });
        case 'torrent-add': return json(res, { result: 'success', arguments: { 'torrent-added': { hashString: HASH.toUpperCase(), id: 1 } } });
        case 'torrent-get': return json(res, { result: 'success', arguments: { torrents: [
          { hashString: 'A1', name: 'dl', status: 4, percentDone: 0.5, totalSize: 10, rateDownload: 3, eta: 20, downloadDir: '/d/', error: 0, labels: ['wrestlarr'] },
          { hashString: 'B2', name: 'seed', status: 6, percentDone: 1, totalSize: 10, rateDownload: 0, eta: -1, downloadDir: '/d', error: 0, labels: ['wrestlarr'] },
          { hashString: 'C3', name: 'err', status: 0, percentDone: 0.2, totalSize: 10, rateDownload: 0, eta: -1, downloadDir: '/d', error: 3, errorString: 'No data found', labels: ['wrestlarr'] },
          { hashString: 'D4', name: 'stop', status: 0, percentDone: 0.2, totalSize: 10, rateDownload: 0, eta: -1, downloadDir: '/d', error: 0, labels: ['wrestlarr'] },
          { hashString: 'E5', name: 'q', status: 3, percentDone: 0, totalSize: 10, rateDownload: 0, eta: -1, downloadDir: '/d', error: 0, labels: ['wrestlarr'] },
          { hashString: 'F6', name: 'other', status: 4, percentDone: 0.1, totalSize: 10, rateDownload: 0, eta: -1, downloadDir: '/d', error: 0, labels: ['tv'] }] } });
        default: return json(res, { result: 'success', arguments: {} });
      }
    });
    return Promise.all([m]).then(([x]) => ({ ...x, calls }));
  }
  const cfg = (url: string) => ({ url, category: 'wrestlarr', username: 'u', password: 'pw' });
  it('performs the 409 session-id handshake and sends basic auth', async () => {
    const m = await tr({ user: 'u' });
    expect(await createAdapter('transmission', cfg(m.url)).test()).toMatchObject({ ok: true, version: '4.0.5 (abc)' });
    expect(m.reqs.length).toBe(2); expect(m.reqs[1].headers['x-transmission-session-id']).toBe('SESS');
  });
  it('401 -> ok:false', async () => {
    const m = await tr({ user: 'someone-else' });
    const r = await createAdapter('transmission', cfg(m.url)).test();
    expect(r.ok).toBe(false); expect(r.message).toMatch(/401/);
  });
  it('adds a magnet with label, returns lowercase hash; metainfo for file', async () => {
    const m = await tr(); const c = createAdapter('transmission', cfg(m.url));
    expect(await c.add({ title: 't', magnetUrl: `magnet:?xt=urn:btih:${HASH}`, category: 'wrestlarr' })).toBe(HASH);
    expect(m.calls[0].arguments).toMatchObject({ filename: `magnet:?xt=urn:btih:${HASH}`, labels: ['wrestlarr'], paused: false });
    await c.add({ title: 't', file: torrent, category: 'wrestlarr', paused: true });
    expect(m.calls[1].arguments.metainfo).toBe(torrent.toString('base64')); expect(m.calls[1].arguments.paused).toBe(true);
  });
  it('lists by label and maps statuses', async () => {
    const m = await tr(); const items = await createAdapter('transmission', cfg(m.url)).list();
    expect(items.map((i) => [i.id, i.state])).toEqual([['a1', 'downloading'], ['b2', 'completed'], ['c3', 'failed'], ['d4', 'paused'], ['e5', 'queued']]);
    expect(items[0]).toMatchObject({ savePath: '/d/dl', eta: 20 }); expect(items[2].error).toBe('No data found'); expect(items[1].eta).toBeNull();
  });
  it('stop/start/remove RPCs', async () => {
    const m = await tr(); const c = createAdapter('transmission', cfg(m.url));
    await c.pause('a'); await c.resume('a'); await c.remove('a', true);
    expect(m.calls.map((x) => x.method)).toEqual(['torrent-stop', 'torrent-start', 'torrent-remove']);
    expect(m.calls[2].arguments).toMatchObject({ ids: ['a'], 'delete-local-data': true });
  });
});

describe('Deluge', () => {
  function dl(opts: { connected?: boolean; labels?: boolean } = {}) {
    const calls: any[] = []; let authed = false; let connected = opts.connected ?? true;
    return mock((r, res) => {
      const b = JSON.parse(r.body.toString()); calls.push(b); (r as any).rpc = b;
      const ok = (result: unknown, h: Record<string, string> = {}) => json(res, { id: b.id, result, error: null }, 200, h);
      if (b.method === 'auth.login') { authed = b.params[0] === 'deluge'; return ok(authed, authed ? { 'Set-Cookie': '_session_id=S1; Path=/' } : {}); }
      if (!authed || !r.headers.cookie?.includes('_session_id=S1')) return json(res, { id: b.id, result: null, error: { message: 'Not authenticated', code: 1 } });
      switch (b.method) {
        case 'web.connected': return ok(connected);
        case 'web.get_hosts': return ok([['hostid', '127.0.0.1', 58846, 'localclient']]);
        case 'web.connect': connected = true; return ok(null);
        case 'daemon.get_version': return ok('2.1.1');
        case 'core.add_torrent_magnet': return ok(HASH);
        case 'core.add_torrent_file': return ok(torrentHash);
        case 'core.add_torrent_url': return ok(HASH);
        case 'label.get_labels': return opts.labels === false ? json(res, { id: b.id, result: null, error: { message: 'Unknown method' } }) : ok([]);
        case 'core.get_torrents_status': return ok({
          [HASH]: { name: 'a', state: 'Downloading', progress: 50, total_size: 10, download_payload_rate: 7, eta: 12, save_path: '/dl', label: 'wrestlarr' },
          ['b'.repeat(40)]: { name: 'b', state: 'Seeding', progress: 100, total_size: 10, download_payload_rate: 0, eta: 0, save_path: '/dl/', label: 'wrestlarr' },
          ['c'.repeat(40)]: { name: 'c', state: 'Error', progress: 10, total_size: 10, download_payload_rate: 0, eta: 0, save_path: '/dl', label: 'wrestlarr', message: 'disk full' },
          ['d'.repeat(40)]: { name: 'd', state: 'Paused', progress: 10, total_size: 10, download_payload_rate: 0, eta: 0, save_path: '/dl', label: 'wrestlarr' },
          ['e'.repeat(40)]: { name: 'e', state: 'Downloading', progress: 10, total_size: 10, download_payload_rate: 0, eta: 0, save_path: '/dl', label: 'other' } });
        default: return ok(null);
      }
    }).then((m) => ({ ...m, calls }));
  }
  const cfg = (url: string) => ({ url, password: 'deluge', category: 'wrestlarr' });
  it('logs in, connects to the first host when daemon disconnected, reports version', async () => {
    const m = await dl({ connected: false });
    expect(await createAdapter('deluge', cfg(m.url)).test()).toMatchObject({ ok: true, version: '2.1.1' });
    expect(m.calls.map((c) => c.method).slice(0, 4)).toEqual(['auth.login', 'web.connected', 'web.get_hosts', 'web.connect']);
    expect(m.calls.find((c) => c.method === 'web.connect').params).toEqual(['hostid']);
  });
  it('wrong password -> ok:false', async () => {
    const m = await dl(); const r = await createAdapter('deluge', { ...cfg(m.url), password: 'x' }).test();
    expect(r.ok).toBe(false); expect(r.message).toMatch(/authentication failed/);
  });
  it('adds magnet / file and applies label', async () => {
    const m = await dl(); const c = createAdapter('deluge', cfg(m.url));
    expect(await c.add({ title: 't', magnetUrl: `magnet:?xt=urn:btih:${HASH}`, category: 'wrestlarr' })).toBe(HASH);
    expect(await c.add({ title: 't', file: torrent, category: 'wrestlarr' })).toBe(torrentHash);
    const methods = m.calls.map((x) => x.method);
    expect(methods).toContain('core.add_torrent_magnet'); expect(methods).toContain('core.add_torrent_file'); expect(methods).toContain('label.add');
    expect(m.calls.find((x) => x.method === 'label.set_torrent').params).toEqual([HASH, 'wrestlarr']);
    expect(m.calls.find((x) => x.method === 'core.add_torrent_file').params[1]).toBe(torrent.toString('base64'));
  });
  it('add still succeeds when the Label plugin is unavailable', async () => {
    const m = await dl({ labels: false });
    expect(await createAdapter('deluge', cfg(m.url)).add({ title: 't', downloadUrl: 'http://x/y.torrent', category: 'wrestlarr' })).toBe(HASH);
  });
  it('lists by label with state mapping', async () => {
    const m = await dl(); const items = await createAdapter('deluge', cfg(m.url)).list();
    expect(items.map((i) => i.state)).toEqual(['downloading', 'completed', 'failed', 'paused']);
    expect(items[0]).toMatchObject({ progress: 0.5, eta: 12, savePath: '/dl/a', speed: 7 }); expect(items[2].error).toBe('disk full');
    expect(items[1].savePath).toBe('/dl/b');
  });
  it('pause/resume/remove', async () => {
    const m = await dl(); const c = createAdapter('deluge', cfg(m.url));
    await c.pause(HASH); await c.resume(HASH); await c.remove(HASH, true);
    expect(m.calls.filter((x) => /pause|resume|remove/.test(x.method)).map((x) => [x.method, x.params])).toEqual([['core.pause_torrent', [[HASH]]], ['core.resume_torrent', [[HASH]]], ['core.remove_torrent', [HASH, true]]]);
  });
});
