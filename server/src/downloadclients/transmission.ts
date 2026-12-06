import { type AddRequest, type ClientConfig, type ClientItem, type DownloadClientAdapter, type FetchLike, baseUrl, errMsg, sig } from './types';
import { infoHashFromMagnet, infoHashFromTorrent } from './torrent-util';

export class TransmissionAdapter implements DownloadClientAdapter {
  readonly type = 'transmission' as const;
  readonly protocol = 'torrent' as const;
  private session = '';
  constructor(private cfg: ClientConfig, private f: FetchLike = fetch) {}

  private async rpc(method: string, args: Record<string, unknown> = {}, retry = true): Promise<any> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json', 'X-Transmission-Session-Id': this.session };
    if (this.cfg.username) headers.Authorization = 'Basic ' + Buffer.from(`${this.cfg.username}:${this.cfg.password ?? ''}`).toString('base64');
    let r: Response;
    try { r = await this.f(`${baseUrl(this.cfg)}/transmission/rpc`, { method: 'POST', headers, body: JSON.stringify({ method, arguments: args }), signal: sig(this.cfg) }); }
    catch (e) { throw new Error(`Transmission connection failed: ${errMsg(e)}`); }
    if (r.status === 409 && retry) { this.session = r.headers.get('x-transmission-session-id') ?? ''; await r.text(); return this.rpc(method, args, false); }
    if (r.status === 401) throw new Error('Transmission authentication failed (HTTP 401)');
    if (!r.ok) throw new Error(`Transmission request failed (HTTP ${r.status})`);
    const j: any = await r.json();
    if (j.result !== 'success') throw new Error(`Transmission error: ${j.result}`);
    return j.arguments ?? {};
  }

  async test() {
    try { const a = await this.rpc('session-get'); return { ok: true, version: String(a.version ?? '') }; }
    catch (e) { return { ok: false, message: errMsg(e) }; }
  }

  async add(req: AddRequest): Promise<string> {
    const args: Record<string, unknown> = { labels: [this.cfg.category], paused: !!req.paused };
    if (req.file) args.metainfo = Buffer.from(req.file).toString('base64');
    else if (req.magnetUrl) args.filename = req.magnetUrl;
    else if (req.downloadUrl) args.filename = req.downloadUrl;
    else throw new Error('Transmission add: no magnet, URL or file supplied');
    const a = await this.rpc('torrent-add', args);
    const t = a['torrent-added'] ?? a['torrent-duplicate'];
    const hash = t?.hashString ?? req.infoHash ?? (req.file ? infoHashFromTorrent(req.file) : req.magnetUrl ? infoHashFromMagnet(req.magnetUrl) : null);
    if (!hash) throw new Error('Transmission did not return a torrent hash');
    return String(hash).toLowerCase();
  }

  async list(): Promise<ClientItem[]> {
    const a = await this.rpc('torrent-get', { fields: ['hashString', 'name', 'status', 'percentDone', 'totalSize', 'rateDownload', 'eta', 'downloadDir', 'error', 'errorString', 'labels'] });
    return (a.torrents ?? []).filter((t: any) => (t.labels ?? []).includes(this.cfg.category)).map((t: any): ClientItem => {
      const failed = t.error > 0;
      const completed = t.percentDone >= 1;
      const state = failed ? 'failed' : completed ? 'completed' : t.status === 0 ? 'paused' : t.status === 3 ? 'queued' : 'downloading';
      return { id: String(t.hashString).toLowerCase(), name: t.name, state, progress: t.percentDone, size: t.totalSize, speed: t.rateDownload ?? 0, eta: t.eta >= 0 ? t.eta : null, savePath: t.downloadDir ? `${String(t.downloadDir).replace(/\/+$/, '')}/${t.name}` : null, error: failed ? t.errorString : undefined, category: this.cfg.category };
    });
  }
  async pause(id: string) { await this.rpc('torrent-stop', { ids: [id] }); }
  async resume(id: string) { await this.rpc('torrent-start', { ids: [id] }); }
  async remove(id: string, deleteData: boolean) { await this.rpc('torrent-remove', { ids: [id], 'delete-local-data': deleteData }); }
}
