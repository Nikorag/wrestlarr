import { type AddRequest, type ClientConfig, type ClientItem, type DownloadClientAdapter, type FetchLike, type ItemState, baseUrl, errMsg, sig } from './types';

/** NZBGet via its JSON-RPC API (`/jsonrpc`, HTTP Basic auth; NZBGet's default user is "nzbget"). */
export class NzbgetAdapter implements DownloadClientAdapter {
  readonly type = 'nzbget' as const;
  readonly protocol = 'usenet' as const;
  constructor(private cfg: ClientConfig, private f: FetchLike = fetch) {}

  private async rpc(method: string, params: unknown[] = []): Promise<any> {
    const auth = Buffer.from(`${this.cfg.username ?? ''}:${this.cfg.password ?? ''}`).toString('base64');
    let r: Response;
    try {
      r = await this.f(`${baseUrl(this.cfg)}/jsonrpc`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Basic ${auth}` }, body: JSON.stringify({ method, params, id: 1 }), signal: sig(this.cfg) });
    } catch (e) { throw new Error(`NZBGet connection failed: ${errMsg(e)}`); }
    if (r.status === 401 || r.status === 403) throw new Error(`NZBGet authentication failed (HTTP ${r.status})`);
    if (!r.ok) throw new Error(`NZBGet request failed (HTTP ${r.status})`);
    let j: any;
    try { j = await r.json(); } catch { throw new Error('NZBGet returned a non-JSON response (check URL/base)'); }
    if (j?.error) throw new Error(`NZBGet error: ${j.error.message ?? JSON.stringify(j.error)}`);
    return j?.result;
  }

  async test() {
    try {
      const version = await this.rpc('version');
      await this.rpc('status'); // 'version' may be reachable without the same privileges; probe a real call
      return { ok: true, version: String(version) };
    } catch (e) { return { ok: false, message: errMsg(e) }; }
  }

  async add(req: AddRequest): Promise<string> {
    const content = req.file ? Buffer.from(req.file).toString('base64') : req.downloadUrl; // NZBGet fetches the content itself when given a URL
    if (!content) throw new Error('NZBGet add: no URL or NZB file supplied');
    const id = await this.rpc('append', [`${req.title}.nzb`, content, this.cfg.category, 0, false, !!req.paused, '', 0, 'SCORE', []]);
    if (typeof id !== 'number' || id <= 0) throw new Error('NZBGet refused the NZB (append returned ' + String(id) + '; check the NZB URL/file and NZBGet log)');
    return String(id);
  }

  async list(): Promise<ClientItem[]> {
    const [groups, history, status] = await Promise.all([this.rpc('listgroups', [0]), this.rpc('history', [false]), this.rpc('status')]);
    const rate = Number(status?.DownloadRate ?? 0);
    const out: ClientItem[] = [];
    for (const g of groups ?? []) {
      if (g.Category !== this.cfg.category) continue;
      const size = mb(g.FileSizeMB), left = mb(g.RemainingSizeMB);
      const st = String(g.Status);
      const state: ItemState = st === 'PAUSED' ? 'paused' : st === 'QUEUED' ? 'queued' : 'downloading'; // PP_* / UNPACKING / REPAIRING etc. are still in progress
      out.push({ id: String(g.NZBID), name: g.NZBName, state, progress: size ? Math.max(0, Math.min(1, (size - left) / size)) : 0, size, speed: state === 'downloading' ? rate : 0, eta: state === 'downloading' && rate > 0 && left > 0 ? Math.round(left / rate) : null, savePath: null, category: g.Category });
    }
    for (const h of history ?? []) {
      if (h.Category !== this.cfg.category) continue;
      const st = String(h.Status); // e.g. SUCCESS/ALL, WARNING/SCRIPT, FAILURE/HEALTH, DELETED/MANUAL
      const done = st.startsWith('SUCCESS') || st === 'WARNING/SCRIPT'; // a failed post-process script does not make the download itself bad
      out.push({ id: String(h.NZBID), name: h.Name, state: done ? 'completed' : 'failed', progress: done ? 1 : 0, size: mb(h.FileSizeMB), speed: 0, eta: null, savePath: done ? h.FinalDir || h.DestDir || null : null, error: done ? undefined : st, category: h.Category });
    }
    return out;
  }

  private async inQueue(id: string): Promise<boolean> { return ((await this.rpc('listgroups', [0])) ?? []).some((g: any) => String(g.NZBID) === id); }
  async pause(id: string) { await this.edit('GroupPause', id); }
  async resume(id: string) { await this.edit('GroupResume', id); }
  async remove(id: string, deleteData: boolean) {
    const queued = await this.inQueue(id);
    await this.edit(queued ? (deleteData ? 'GroupFinalDelete' : 'GroupDelete') : (deleteData ? 'HistoryFinalDelete' : 'HistoryDelete'), id);
  }
  private async edit(command: string, id: string) {
    const ok = await this.rpc('editqueue', [command, '', [Number(id)]]);
    if (ok === false) throw new Error(`NZBGet ${command} failed for ${id}`);
  }
}

const mb = (n: unknown) => Math.round(Number(n ?? 0) * 1048576);
