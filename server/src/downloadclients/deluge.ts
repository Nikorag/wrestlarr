import { type AddRequest, type ClientConfig, type ClientItem, type DownloadClientAdapter, type FetchLike, type ItemState, baseUrl, errMsg, sig } from './types';
import { infoHashFromMagnet, infoHashFromTorrent } from './torrent-util';

export class DelugeAdapter implements DownloadClientAdapter {
  readonly type = 'deluge' as const;
  readonly protocol = 'torrent' as const;
  private cookie: string | null = null;
  private seq = 1;
  constructor(private cfg: ClientConfig, private f: FetchLike = fetch) {}

  private async raw(method: string, params: unknown[]): Promise<any> {
    let r: Response;
    try { r = await this.f(`${baseUrl(this.cfg)}/json`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(this.cookie ? { Cookie: this.cookie } : {}) }, body: JSON.stringify({ method, params, id: this.seq++ }), signal: sig(this.cfg) }); }
    catch (e) { throw new Error(`Deluge connection failed: ${errMsg(e)}`); }
    if (!r.ok) throw new Error(`Deluge request failed (HTTP ${r.status})`);
    const sc = r.headers.get('set-cookie')?.match(/_session_id=[^;]+/)?.[0];
    if (sc) this.cookie = sc;
    const j: any = await r.json();
    if (j.error) throw new Error(`Deluge error: ${j.error.message ?? JSON.stringify(j.error)}`);
    return j.result;
  }

  private async connect(): Promise<void> {
    const ok = await this.raw('auth.login', [this.cfg.password ?? '']);
    if (!ok) { this.cookie = null; throw new Error('Deluge authentication failed (wrong Web UI password)'); }
    if (!(await this.raw('web.connected', []))) {
      const hosts: any[] = (await this.raw('web.get_hosts', [])) ?? [];
      if (!hosts.length) throw new Error('Deluge Web UI has no daemon host configured');
      await this.raw('web.connect', [hosts[0][0]]);
    }
  }
  private async call(method: string, params: unknown[], retry = true): Promise<any> {
    if (!this.cookie) await this.connect();
    try { return await this.raw(method, params); }
    catch (e) { if (retry && /not authenticated|Not authenticated|403/i.test(errMsg(e))) { this.cookie = null; return this.call(method, params, false); } throw e; }
  }

  async test() {
    try { this.cookie = null; await this.connect(); return { ok: true, version: String(await this.raw('daemon.get_version', []).catch(() => '') ?? '') || undefined }; }
    catch (e) { return { ok: false, message: errMsg(e) }; }
  }

  async add(req: AddRequest): Promise<string> {
    const opts: Record<string, unknown> = { add_paused: !!req.paused };
    let id: string | null = null;
    if (req.file) id = await this.call('core.add_torrent_file', [`${req.title}.torrent`, Buffer.from(req.file).toString('base64'), opts]);
    else if (req.magnetUrl) id = await this.call('core.add_torrent_magnet', [req.magnetUrl, opts]);
    else if (req.downloadUrl) id = await this.call('core.add_torrent_url', [req.downloadUrl, opts]);
    else throw new Error('Deluge add: no magnet, URL or file supplied');
    const hash = (id ?? req.infoHash ?? (req.file ? infoHashFromTorrent(req.file) : req.magnetUrl ? infoHashFromMagnet(req.magnetUrl) : null))?.toLowerCase();
    if (!hash) throw new Error('Deluge did not return a torrent id (duplicate or rejected)');
    // label plugin (best effort)
    try {
      const labels: string[] = (await this.call('label.get_labels', [])) ?? [];
      if (!labels.includes(this.cfg.category)) await this.call('label.add', [this.cfg.category]);
      await this.call('label.set_torrent', [hash, this.cfg.category]);
    } catch { /* Label plugin not enabled: list() then cannot filter by category */ }
    return hash;
  }

  async list(): Promise<ClientItem[]> {
    const fields = ['name', 'state', 'progress', 'total_size', 'download_payload_rate', 'eta', 'save_path', 'label', 'message', 'is_finished'];
    let filter: Record<string, unknown> = { label: this.cfg.category };
    let res: Record<string, any>;
    try { res = (await this.call('core.get_torrents_status', [filter, fields])) ?? {}; }
    catch { filter = {}; res = (await this.call('core.get_torrents_status', [filter, fields])) ?? {}; }
    return Object.entries(res).filter(([, t]) => t.label === undefined || t.label === this.cfg.category).map(([hash, t]): ClientItem => {
      const state: ItemState = t.state === 'Error' ? 'failed' : t.state === 'Paused' ? (t.progress >= 100 ? 'completed' : 'paused') : t.state === 'Queued' ? (t.progress >= 100 ? 'completed' : 'queued') : t.progress >= 100 || t.state === 'Seeding' ? 'completed' : 'downloading';
      return { id: hash.toLowerCase(), name: t.name, state, progress: (t.progress ?? 0) / 100, size: t.total_size ?? 0, speed: t.download_payload_rate ?? 0, eta: t.eta > 0 ? t.eta : null, savePath: t.save_path ? `${String(t.save_path).replace(/\/+$/, '')}/${t.name}` : null, error: state === 'failed' ? t.message : undefined, category: t.label };
    });
  }
  async pause(id: string) { await this.call('core.pause_torrent', [[id]]); }
  async resume(id: string) { await this.call('core.resume_torrent', [[id]]); }
  async remove(id: string, deleteData: boolean) { await this.call('core.remove_torrent', [id, deleteData]); }
}
