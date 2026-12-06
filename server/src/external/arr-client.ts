import type { FetchLike } from '../services/context';

export interface ArrConfig { url: string; apiKey: string; authUsername?: string; authPassword?: string; timeoutMs?: number }
export class ArrError extends Error { constructor(msg: string, public status?: number, public body?: any) { super(msg); } }

/** Minimal Sonarr / Radarr v3 API client (Sonarr v4 and Radarr v5 keep the /api/v3 surface). */
export class ArrClient {
  constructor(readonly kind: 'sonarr' | 'radarr', private cfg: ArrConfig, private fetchImpl: FetchLike) {}
  private async req<T>(method: string, path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = { 'X-Api-Key': this.cfg.apiKey, accept: 'application/json' };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (this.cfg.authUsername) headers.authorization = 'Basic ' + Buffer.from(`${this.cfg.authUsername}:${this.cfg.authPassword ?? ''}`).toString('base64');
    let res: Response;
    try { res = await this.fetchImpl(this.cfg.url.replace(/\/+$/, '') + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(this.cfg.timeoutMs ?? 20000), redirect: 'manual' }); }
    catch (e) { throw new ArrError(`Cannot reach ${this.kind} at ${this.cfg.url}: ${(e as Error).message}`); }
    if (res.status === 401 || res.status === 403) throw new ArrError(`${this.kind} rejected the API key`, res.status);
    if (res.status >= 300 && res.status < 400) throw new ArrError(`${this.kind} redirected the request; check the URL and URL base`, res.status);
    const text = await res.text();
    let json: any = undefined; try { json = text ? JSON.parse(text) : undefined; } catch { /* non-json */ }
    if (!res.ok) throw new ArrError(`${this.kind} returned HTTP ${res.status}${json?.message ? `: ${json.message}` : Array.isArray(json) && json[0]?.errorMessage ? `: ${json[0].errorMessage}` : ''}`, res.status, json);
    return json as T;
  }
  status() { return this.req<{ version: string; appName?: string }>('GET', '/api/v3/system/status'); }
  health() { return this.req<any[]>('GET', '/api/v3/health'); }
  movies() { return this.req<any[]>('GET', '/api/v3/movie'); }
  movie(id: number | string) { return this.req<any>('GET', `/api/v3/movie/${id}`); }
  allSeries() { return this.req<any[]>('GET', '/api/v3/series'); }
  episodes(seriesId: number | string) { return this.req<any[]>('GET', `/api/v3/episode?seriesId=${seriesId}`); }
  episode(id: number | string) { return this.req<any>('GET', `/api/v3/episode/${id}`); }
  episodeFile(id: number | string) { return this.req<any>('GET', `/api/v3/episodefile/${id}`); }
  queue() { return this.req<{ records: any[] }>('GET', '/api/v3/queue?page=1&pageSize=500&includeMovie=false'); }
  command(body: Record<string, unknown>) { return this.req<any>('POST', '/api/v3/command', body); }
  /** Hand a specific release to the app (same endpoint autobrr uses). */
  pushRelease(r: { title: string; downloadUrl?: string; magnetUrl?: string; protocol: 'torrent' | 'usenet'; publishDate?: string | null; indexer?: string }) {
    return this.req<any>('POST', '/api/v3/release/push', { title: r.title, downloadUrl: r.downloadUrl ?? r.magnetUrl, protocol: r.protocol === 'usenet' ? 'Usenet' : 'Torrent', publishDate: r.publishDate ?? new Date().toISOString(), indexer: r.indexer ?? 'Wrestlarr' });
  }
}
