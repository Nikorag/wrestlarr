import type { FetchLike } from '../services/context';

export interface ProwlarrConfig { url: string; apiKey: string; timeoutMs?: number; categories?: number[] }

export interface ProwlarrIndexer { id: number; name: string; protocol: 'torrent' | 'usenet'; enable: boolean; priority: number; implementationName?: string; supportsSearch?: boolean; supportsRss?: boolean; language?: string; privacy?: string; capabilities?: { categories?: { id: number; name: string }[] } }

/** Prowlarr's ReleaseResource (src/Prowlarr.Api.V1/Search/ReleaseResource.cs). */
export interface ProwlarrRelease {
  guid: string; age?: number; ageHours?: number; size?: number; files?: number; grabs?: number; indexerId: number; indexer: string; title: string; publishDate?: string;
  infoUrl?: string; downloadUrl?: string; magnetUrl?: string; infoHash?: string; seeders?: number; leechers?: number; protocol: 'torrent' | 'usenet'; categories?: { id: number; name: string }[];
  indexerFlags?: string[]; sortTitle?: string;
}

const fmtSecs = (ms: number) => `${(ms / 1000).toFixed(ms < 10000 ? 1 : 0)}s`;
export class ProwlarrError extends Error { constructor(msg: string, public status?: number) { super(msg); } }

export class ProwlarrClient {
  constructor(private cfg: ProwlarrConfig, private fetchImpl: FetchLike) {}
  private base() { return this.cfg.url.replace(/\/+$/, ''); }
  private async req<T>(path: string, init: RequestInit = {}, timeoutMs?: number): Promise<T> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.base()}${path}`, { ...init, headers: { 'X-Api-Key': this.cfg.apiKey, accept: 'application/json', ...(init.body ? { 'content-type': 'application/json' } : {}), ...(init.headers ?? {}) }, signal: AbortSignal.timeout(timeoutMs ?? this.cfg.timeoutMs ?? 60000), redirect: 'manual' });
    } catch (e) {
      if ((e as Error).name === 'TimeoutError') throw new ProwlarrError(`Timed out after ${fmtSecs(timeoutMs ?? this.cfg.timeoutMs ?? 60000)} waiting for Prowlarr (a slow indexer behind it?)`);
      throw new ProwlarrError(`Cannot reach Prowlarr at ${this.base()}: ${(e as Error).message}`);
    }
    if (res.status === 401 || res.status === 403) throw new ProwlarrError('Prowlarr rejected the API key', res.status);
    if (res.status >= 300 && res.status < 400) throw new ProwlarrError('Prowlarr redirected the request – check the URL (and URL base)', res.status);
    if (!res.ok) throw new ProwlarrError(`Prowlarr returned HTTP ${res.status}`, res.status);
    const text = await res.text();
    try { return JSON.parse(text) as T; } catch { throw new ProwlarrError('Prowlarr returned a non-JSON response – is the URL correct?'); }
  }
  async status() { return this.req<{ version: string; appName?: string; instanceName?: string }>('/api/v1/system/status'); }
  async health() { return this.req<{ source: string; type: 'ok' | 'notice' | 'warning' | 'error'; message: string }[]>('/api/v1/health'); }
  async indexers(): Promise<ProwlarrIndexer[]> { return this.req('/api/v1/indexer'); }
  async search(opts: { query: string; indexerIds?: number[]; categories?: number[]; type?: 'search' | 'tvsearch' | 'moviesearch'; limit?: number; offset?: number; timeoutMs?: number }): Promise<ProwlarrRelease[]> {
    const qs = new URLSearchParams({ query: opts.query, type: opts.type ?? 'search' });
    for (const id of opts.indexerIds ?? []) qs.append('indexerIds', String(id));
    // -2 means "all" in Prowlarr; omit categories entirely unless configured
    for (const c of opts.categories ?? this.cfg.categories ?? []) qs.append('categories', String(c));
    if (opts.limit) qs.set('limit', String(opts.limit));
    if (opts.offset) qs.set('offset', String(opts.offset));
    return this.req(`/api/v1/search?${qs}`, {}, opts.timeoutMs);
  }
  /** Ask Prowlarr to grab through *its own* configured download client. Wrestlarr normally uses its own clients instead. */
  async grab(guid: string, indexerId: number) { return this.req('/api/v1/search', { method: 'POST', body: JSON.stringify({ guid, indexerId }) }); }
}
