import { type AddRequest, type ClientConfig, type ClientItem, type DownloadClientAdapter, type FetchLike, type ItemState, baseUrl, errMsg, sig } from './types';
import { infoHashFromMagnet, infoHashFromTorrent } from './torrent-util';

export function mapQbitState(s: string): ItemState {
  if (['error', 'missingFiles'].includes(s)) return 'failed';
  if (['pausedDL', 'stoppedDL'].includes(s)) return 'paused';
  if (['uploading', 'stalledUP', 'pausedUP', 'stoppedUP', 'queuedUP', 'forcedUP', 'checkingUP'].includes(s)) return 'completed';
  if (['queuedDL'].includes(s)) return 'queued';
  return 'downloading'; // downloading, stalledDL, metaDL, forcedDL, checkingDL, checkingResumeData, allocating, moving
}

export class QBittorrentAdapter implements DownloadClientAdapter {
  readonly type = 'qbittorrent' as const;
  readonly protocol = 'torrent' as const;
  private cookie: string | null = null;
  constructor(private cfg: ClientConfig, private f: FetchLike = fetch) {}

  private async login(): Promise<void> {
    const body = new URLSearchParams({ username: this.cfg.username ?? '', password: this.cfg.password ?? '' });
    let r: Response;
    try {
      r = await this.f(`${baseUrl(this.cfg)}/api/v2/auth/login`, { method: 'POST', body, headers: { Referer: baseUrl(this.cfg) }, signal: sig(this.cfg) });
    } catch (e) { throw new Error(`qBittorrent connection failed: ${errMsg(e)}`); }
    const text = await r.text();
    if (r.status === 403) throw new Error('qBittorrent login failed: IP banned after too many attempts (HTTP 403)');
    if (!r.ok || text.trim() !== 'Ok.') throw new Error(`qBittorrent authentication failed (HTTP ${r.status})`);
    const sc = r.headers.get('set-cookie');
    const sid = sc?.match(/SID=[^;]+/)?.[0];
    this.cookie = sid ?? null;
  }

  private async req(path: string, init: RequestInit = {}, retry = true): Promise<Response> {
    if (!this.cookie) await this.login();
    let r: Response;
    try {
      r = await this.f(`${baseUrl(this.cfg)}${path}`, { ...init, headers: { ...(init.headers as object), Cookie: this.cookie ?? '', Referer: baseUrl(this.cfg) }, signal: sig(this.cfg) });
    } catch (e) { throw new Error(`qBittorrent connection failed: ${errMsg(e)}`); }
    if (r.status === 403 && retry) { this.cookie = null; await r.text(); return this.req(path, init, false); }
    if (!r.ok) throw new Error(`qBittorrent ${path} failed (HTTP ${r.status})`);
    return r;
  }
  private post(path: string, params: Record<string, string>) { return this.req(path, { method: 'POST', body: new URLSearchParams(params) }); }

  async test() {
    try {
      this.cookie = null;
      const r = await this.req('/api/v2/app/version');
      return { ok: true, version: (await r.text()).trim() };
    } catch (e) { return { ok: false, message: errMsg(e) }; }
  }

  private async ensureCategory(cat: string) {
    try { await this.req('/api/v2/torrents/createCategory', { method: 'POST', body: new URLSearchParams({ category: cat, savePath: '' }) }); } catch { /* 409 already exists */ }
  }

  async add(req: AddRequest): Promise<string> {
    await this.ensureCategory(req.category);
    const fd = new FormData();
    fd.set('category', req.category);
    fd.set('tags', 'wrestlarr');
    if (req.paused) { fd.set('paused', 'true'); fd.set('stopped', 'true'); }
    let hash: string | null = req.infoHash?.toLowerCase() ?? null;
    let torrentBytes = req.file;
    if (!torrentBytes && !req.magnetUrl && req.downloadUrl) {
      // fetch the .torrent ourselves so indexer URLs behind Prowlarr don't depend on client reachability
      try {
        const dl = await this.f(req.downloadUrl, { redirect: 'manual', signal: sig(this.cfg) });
        if (dl.ok) torrentBytes = new Uint8Array(await dl.arrayBuffer());
        else if (dl.status >= 300 && dl.status < 400 && dl.headers.get('location')?.startsWith('magnet:')) req = { ...req, magnetUrl: dl.headers.get('location')! };
      } catch { /* fall back to url */ }
    }
    if (torrentBytes) { fd.set('torrents', new Blob([Buffer.from(torrentBytes)], { type: 'application/x-bittorrent' }), `${req.title}.torrent`); hash ??= infoHashFromTorrent(torrentBytes); }
    else if (req.magnetUrl) { fd.set('urls', req.magnetUrl); hash ??= infoHashFromMagnet(req.magnetUrl); }
    else if (req.downloadUrl) fd.set('urls', req.downloadUrl);
    else throw new Error('qBittorrent add: no magnet, URL or file supplied');

    const before = hash ? null : new Set((await this.rawList()).map((t) => t.hash));
    const r = await this.req('/api/v2/torrents/add', { method: 'POST', body: fd });
    const txt = (await r.text()).trim();
    if (txt === 'Fails.') throw new Error('qBittorrent rejected the torrent (Fails.)');
    if (hash) return hash;
    for (let i = 0; i < 10; i++) {
      const now = await this.rawList();
      const fresh = now.find((t) => !before!.has(t.hash));
      if (fresh) return String(fresh.hash).toLowerCase();
      await new Promise((res) => setTimeout(res, 300));
    }
    throw new Error('qBittorrent accepted the torrent but it did not appear in the list');
  }

  private async rawList(): Promise<any[]> {
    const r = await this.req(`/api/v2/torrents/info?category=${encodeURIComponent(this.cfg.category)}`);
    return (await r.json()) as any[];
  }

  async list(): Promise<ClientItem[]> {
    return (await this.rawList()).filter((t) => t.category === this.cfg.category).map((t) => ({
      id: String(t.hash).toLowerCase(), name: t.name, state: mapQbitState(t.state), progress: t.progress ?? 0, size: t.size ?? t.total_size ?? 0,
      speed: t.dlspeed ?? 0, eta: t.eta != null && t.eta < 8640000 ? t.eta : null, savePath: t.content_path ?? t.save_path ?? null,
      error: t.state === 'error' || t.state === 'missingFiles' ? t.state : undefined, category: t.category,
    }));
  }

  private async tryBoth(a: string, b: string, hash: string) {
    try { await this.post(a, { hashes: hash }); } catch (e) { if (/HTTP 404/.test(errMsg(e))) await this.post(b, { hashes: hash }); else throw e; }
  }
  pause(id: string) { return this.tryBoth('/api/v2/torrents/stop', '/api/v2/torrents/pause', id); }
  resume(id: string) { return this.tryBoth('/api/v2/torrents/start', '/api/v2/torrents/resume', id); }
  async remove(id: string, deleteData: boolean) { await this.post('/api/v2/torrents/delete', { hashes: id, deleteFiles: String(deleteData) }); }
}
