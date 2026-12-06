export type ClientType = 'qbittorrent' | 'sabnzbd' | 'nzbget' | 'transmission' | 'deluge';
export interface ClientConfig { url: string; username?: string; password?: string; apiKey?: string; category: string; urlBase?: string; timeoutMs?: number }
export type ItemState = 'queued' | 'downloading' | 'paused' | 'completed' | 'failed';
export interface ClientItem { id: string; name: string; state: ItemState; progress: number; size: number; speed: number; eta: number | null; savePath: string | null; error?: string; category?: string }
export interface AddRequest { title: string; downloadUrl?: string; magnetUrl?: string; infoHash?: string; file?: Uint8Array; category: string; paused?: boolean }
export interface DownloadClientAdapter {
  readonly type: ClientType;
  readonly protocol: 'torrent' | 'usenet';
  test(): Promise<{ ok: boolean; version?: string; message?: string }>;
  add(req: AddRequest): Promise<string>;
  list(): Promise<ClientItem[]>;
  pause(id: string): Promise<void>;
  resume(id: string): Promise<void>;
  remove(id: string, deleteData: boolean): Promise<void>;
}
export const SECRET_FIELDS = ['password', 'apiKey'];
export type FetchLike = typeof fetch;

export function baseUrl(cfg: ClientConfig): string {
  const b = cfg.url.replace(/\/+$/, '');
  const ub = (cfg.urlBase ?? '').replace(/^\/*/, '').replace(/\/+$/, '');
  return ub ? `${b}/${ub}` : b;
}
export function sig(cfg: ClientConfig): AbortSignal { return AbortSignal.timeout(cfg.timeoutMs ?? 15000); }
export function errMsg(e: unknown): string { return e instanceof Error ? e.message : String(e); }
