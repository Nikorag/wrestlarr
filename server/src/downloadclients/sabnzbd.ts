import { type AddRequest, type ClientConfig, type ClientItem, type DownloadClientAdapter, type FetchLike, type ItemState, baseUrl, errMsg, sig } from './types';

export class SabnzbdAdapter implements DownloadClientAdapter {
  readonly type = 'sabnzbd' as const;
  readonly protocol = 'usenet' as const;
  constructor(private cfg: ClientConfig, private f: FetchLike = fetch) {}

  private async api(params: Record<string, string>, init?: RequestInit): Promise<any> {
    const qs = new URLSearchParams({ output: 'json', apikey: this.cfg.apiKey ?? '', ...params });
    if (this.cfg.username) { qs.set('ma_username', this.cfg.username); qs.set('ma_password', this.cfg.password ?? ''); }
    let r: Response;
    try { r = await this.f(`${baseUrl(this.cfg)}/api?${qs}`, { ...init, signal: sig(this.cfg) }); }
    catch (e) { throw new Error(`SABnzbd connection failed: ${errMsg(e)}`); }
    if (r.status === 401 || r.status === 403) throw new Error(`SABnzbd authentication failed (HTTP ${r.status})`);
    if (!r.ok) throw new Error(`SABnzbd request failed (HTTP ${r.status})`);
    let j: any;
    try { j = await r.json(); } catch { throw new Error('SABnzbd returned a non-JSON response (check URL/base)'); }
    if (j?.status === false || j?.error) throw new Error(`SABnzbd error: ${j.error ?? 'request failed'}`);
    return j;
  }

  async test() {
    try {
      const v = await this.api({ mode: 'version' });
      // 'version' does not require auth on some setups; probe an authenticated mode too
      await this.api({ mode: 'queue', limit: '1' });
      return { ok: true, version: v.version };
    } catch (e) { return { ok: false, message: errMsg(e) }; }
  }

  async add(req: AddRequest): Promise<string> {
    let j: any;
    if (req.file) {
      const fd = new FormData();
      fd.set('name', new Blob([Buffer.from(req.file)], { type: 'application/x-nzb' }), `${req.title}.nzb`);
      j = await this.api({ mode: 'addfile', cat: this.cfg.category, nzbname: req.title, ...(req.paused ? { priority: '-2' } : {}) }, { method: 'POST', body: fd });
    } else if (req.downloadUrl) {
      j = await this.api({ mode: 'addurl', name: req.downloadUrl, nzbname: req.title, cat: this.cfg.category, ...(req.paused ? { priority: '-2' } : {}) });
    } else throw new Error('SABnzbd add: no URL or NZB file supplied');
    const id = j.nzo_ids?.[0];
    if (!j.status || !id) throw new Error('SABnzbd did not return an nzo_id');
    return String(id);
  }

  async list(): Promise<ClientItem[]> {
    const [q, h] = await Promise.all([this.api({ mode: 'queue' }), this.api({ mode: 'history', limit: '200', category: this.cfg.category })]);
    const out: ClientItem[] = [];
    const paused = !!q.queue?.paused;
    for (const s of q.queue?.slots ?? []) {
      if (s.cat !== this.cfg.category) continue;
      const mb = parseFloat(s.mb ?? '0') * 1048576, left = parseFloat(s.mbleft ?? '0') * 1048576;
      const st = String(s.status);
      const state: ItemState = st === 'Paused' || paused ? 'paused' : st === 'Queued' ? 'queued' : st === 'Failed' ? 'failed' : 'downloading';
      out.push({ id: s.nzo_id, name: s.filename, state, progress: mb ? Math.max(0, Math.min(1, (mb - left) / mb)) : parseFloat(s.percentage ?? '0') / 100, size: Math.round(mb), speed: Math.round(parseFloat(q.queue?.kbpersec ?? '0') * 1024), eta: parseTimeleft(s.timeleft), savePath: null, category: s.cat });
    }
    for (const s of h.history?.slots ?? []) {
      if (s.category !== this.cfg.category) continue;
      const st = String(s.status);
      const done = st === 'Completed', failed = st === 'Failed';
      out.push({ id: s.nzo_id, name: s.name, state: done ? 'completed' : failed ? 'failed' : 'downloading', progress: done ? 1 : 0, size: Number(s.bytes ?? 0), speed: 0, eta: null, savePath: done ? s.storage ?? null : null, error: failed ? s.fail_message || 'Failed' : undefined, category: s.category });
    }
    return out;
  }

  private async inQueue(id: string): Promise<boolean> { const q = await this.api({ mode: 'queue' }); return (q.queue?.slots ?? []).some((s: any) => s.nzo_id === id); }
  async pause(id: string) { await this.api({ mode: 'queue', name: 'pause', value: id }); }
  async resume(id: string) { await this.api({ mode: 'queue', name: 'resume', value: id }); }
  async remove(id: string, deleteData: boolean) {
    if (await this.inQueue(id)) await this.api({ mode: 'queue', name: 'delete', value: id, del_files: deleteData ? '1' : '0' });
    else await this.api({ mode: 'history', name: 'delete', value: id, del_files: deleteData ? '1' : '0' });
  }
}

function parseTimeleft(t?: string): number | null {
  if (!t) return null;
  const p = t.split(':').map(Number);
  if (p.some(Number.isNaN)) return null;
  return p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : null;
}
