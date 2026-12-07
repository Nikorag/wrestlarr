import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

// A hand-built single-file torrent served as the "indexer download" so info-hashes are real.
const infoBytes = Buffer.concat([Buffer.from('d6:lengthi5e4:name1:a12:piece lengthi16384e6:pieces20:'), Buffer.alloc(20, 9), Buffer.from('e')]);
export const TORRENT = Buffer.concat([Buffer.from('d8:announce9:http://t/4:info'), infoBytes, Buffer.from('e')]);
export const TORRENT_HASH = crypto.createHash('sha1').update(infoBytes).digest('hex');
export const torrentFor = (n: number) => {
  const info = Buffer.concat([Buffer.from(`d6:lengthi${n}e4:name1:a12:piece lengthi16384e6:pieces20:`), Buffer.alloc(20, n), Buffer.from('e')]);
  return { bytes: Buffer.concat([Buffer.from('d8:announce9:http://t/4:info'), info, Buffer.from('e')]), hash: crypto.createHash('sha1').update(info).digest('hex') };
};

export interface ProwlarrRel { guid: string; title: string; indexerId?: number; indexer?: string; size?: number; seeders?: number; leechers?: number; publishDate?: string; protocol?: string; torrentN?: number; magnetUrl?: string }

export class Env {
  server!: http.Server; url = '';
  prowlarrKey = 'prowlarr-key';
  prowlarrReleases: ProwlarrRel[] = [];
  prowlarrDown = false;
  searches: string[] = [];
  qbUp = true; qbPass = 'adminadmin';
  qbItems = new Map<string, { hash: string; name: string; state: string; progress: number; size: number; content_path: string; category: string }>();
  qbAdds: { category: string }[] = [];
  qbBodies: string[] = [];
  nextHash = TORRENT_HASH;

  async start() {
    this.server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => this.route(req, res, Buffer.concat(chunks)));
    });
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }
  stop() { return new Promise((r) => this.server.close(r)); }
  json(res: http.ServerResponse, o: unknown, status = 200) { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); }

  route(req: http.IncomingMessage, res: http.ServerResponse, body: Buffer) {
    const u = new URL(req.url!, this.url);
    // ---- Prowlarr
    if (u.pathname.startsWith('/prowlarr/')) {
      if (this.prowlarrDown) { res.writeHead(503); return res.end(); }
      if (req.headers['x-api-key'] !== this.prowlarrKey) { res.writeHead(401); return res.end(); }
      const p = u.pathname.slice('/prowlarr'.length);
      if (p === '/api/v1/system/status') return this.json(res, { version: '1.30.2.4939', appName: 'Prowlarr' });
      if (p === '/api/v1/indexer') return this.json(res, [{ id: 1, name: 'TestTracker', protocol: 'torrent', enable: true, priority: 25 }, { id: 2, name: 'TestNZB', protocol: 'usenet', enable: true, priority: 25 }]);
      if (p === '/api/v1/search') {
        const q = u.searchParams.get('query') ?? ''; this.searches.push(q);
        const ids = u.searchParams.getAll('indexerIds').map(Number);
        const out = this.prowlarrReleases.filter((r) => !ids.length || ids.includes(r.indexerId ?? 1)).map((r, i) => ({
          guid: r.guid, title: r.title, indexerId: r.indexerId ?? 1, indexer: r.indexer ?? 'TestTracker', size: r.size ?? 3e9, seeders: r.seeders ?? 10, leechers: r.leechers ?? 1,
          publishDate: r.publishDate ?? '2026-04-19T10:00:00Z', protocol: r.protocol ?? 'torrent', infoUrl: `${this.url}/info/${i}`,
          downloadUrl: r.magnetUrl ? undefined : `${this.url}/dl/${r.torrentN ?? 0}.torrent`, magnetUrl: r.magnetUrl, categories: [{ id: 5060, name: 'TV/Sport' }],
        }));
        return this.json(res, out);
      }
    }
    // ---- Torznab endpoint as served by Prowlarr per indexer: /tz/<indexerId>/api
    const tz = u.pathname.match(/^\/tz\/(\d+)\/api$/);
    if (tz) {
      if (u.searchParams.get('apikey') !== this.prowlarrKey) { res.writeHead(401, { 'content-type': 'application/xml' }); return res.end('<error code="100" description="Incorrect user credentials"/>'); }
      const t = u.searchParams.get('t');
      res.writeHead(200, { 'content-type': 'application/xml' });
      if (t === 'caps') return res.end('<?xml version="1.0"?><caps><server title="Prowlarr"/><searching><search available="yes"/></searching><categories><category id="5000" name="TV"/></categories></caps>');
      this.searches.push(u.searchParams.get('q') ?? '');
      const items = this.prowlarrReleases.map((r, i) => `<item><title>${r.title}</title><guid>${r.guid}</guid><link>${this.url}/dl/${r.torrentN ?? 0}.torrent</link><pubDate>Sun, 19 Apr 2026 10:00:00 +0000</pubDate><enclosure url="${this.url}/dl/${r.torrentN ?? 0}.torrent" length="${r.size ?? 3e9}" type="application/x-bittorrent"/><torznab:attr name="seeders" value="${r.seeders ?? 10}"/><torznab:attr name="peers" value="${(r.seeders ?? 10) + 1}"/><torznab:attr name="size" value="${r.size ?? 3e9}"/></item>`).join('');
      return res.end(`<?xml version="1.0"?><rss version="2.0" xmlns:torznab="http://torznab.com/schemas/2015/feed"><channel><title>Prowlarr</title>${items}</channel></rss>`);
    }
    // ---- torrent file host
    const dl = u.pathname.match(/^\/dl\/(\d+)\.torrent$/);
    if (dl) { const n = Number(dl[1]); const t = n ? torrentFor(n + 100).bytes : TORRENT; res.writeHead(200, { 'content-type': 'application/x-bittorrent' }); return res.end(t); }
    // ---- qBittorrent (urlBase /qb)
    if (u.pathname.startsWith('/qb/')) {
      if (!this.qbUp) { res.writeHead(503); return res.end(); }
      const p = u.pathname.slice('/qb'.length);
      if (p === '/api/v2/auth/login') { const ok = body.toString().includes(`password=${this.qbPass}`); res.writeHead(200, ok ? { 'set-cookie': 'SID=abc; path=/' } : {}); return res.end(ok ? 'Ok.' : 'Fails.'); }
      if (!(req.headers.cookie ?? '').includes('SID=abc')) { res.writeHead(403); return res.end(); }
      if (p === '/api/v2/app/version') { res.writeHead(200); return res.end('v4.6.2'); }
      if (p === '/api/v2/torrents/createCategory') { res.writeHead(200); return res.end(); }
      if (p === '/api/v2/torrents/categories') return this.json(res, {});
      if (p === '/api/v2/torrents/add') {
        const cat = body.toString('latin1').match(/name="category"\r\n\r\n([^\r]*)/)?.[1] ?? '';
        this.qbAdds.push({ category: cat }); this.qbBodies.push(body.toString('latin1'));
        const h = body.includes(Buffer.from('d8:announce')) ? this.nextHash : (body.toString('latin1').match(/btih:([0-9a-fA-F]{40})/)?.[1]?.toLowerCase() ?? this.nextHash);
        this.qbItems.set(h, { hash: h, name: 'item', state: 'downloading', progress: 0.1, size: 3e9, content_path: '', category: cat || 'wrestlarr' });
        res.writeHead(200); return res.end('Ok.');
      }
      if (p === '/api/v2/torrents/info') { const cat = u.searchParams.get('category'); return this.json(res, [...this.qbItems.values()].filter((i) => !cat || i.category === cat).map((i) => ({ ...i, dlspeed: 1000, eta: 100 }))); }
      if (p.startsWith('/api/v2/torrents/')) { res.writeHead(200); return res.end(); }
    }
    res.writeHead(404); res.end('not found');
  }

  /** Make a "downloaded" release folder with a video file and mark the qBit item complete. */
  completeDownload(hash: string, dir: string, fileName: string, bytes = 4096) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, fileName), crypto.randomBytes(bytes));
    const it = this.qbItems.get(hash)!; it.state = 'uploading'; it.progress = 1; it.content_path = dir;
  }
}
