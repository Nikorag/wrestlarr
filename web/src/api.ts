declare global { interface Window { __WRESTLARR__?: { urlBase: string } } }
export const urlBase = window.__WRESTLARR__?.urlBase ?? '';
export const API = `${urlBase}/api/v1`;

export class ApiError extends Error { constructor(public status: number, message: string, public code?: string, public detail?: any) { super(message); } }
let onUnauthorized: () => void = () => {};
export const setUnauthorizedHandler = (f: () => void) => { onUnauthorized = f; };

export async function api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(API + path, { method, credentials: 'same-origin', headers: body !== undefined ? { 'content-type': 'application/json' } : undefined, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let data: any; try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  if (!res.ok) {
    if (res.status === 401 && !path.startsWith('/auth/')) onUnauthorized();
    throw new ApiError(res.status, data?.error ?? `HTTP ${res.status}`, data?.code, data?.detail);
  }
  return data as T;
}
export const get = <T = any>(p: string) => api<T>('GET', p);
export const post = <T = any>(p: string, b?: unknown) => api<T>('POST', p, b ?? {});
export const put = <T = any>(p: string, b?: unknown) => api<T>('PUT', p, b ?? {});
export const del = <T = any>(p: string) => api<T>('DELETE', p);
export const qs = (o: Record<string, any>) => { const p = new URLSearchParams(); for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== '' && v !== null) p.set(k, Array.isArray(v) ? v.join(',') : String(v)); const s = p.toString(); return s ? `?${s}` : ''; };

export const MASK = '********';
export const fmtBytes = (n?: number | null) => { if (n == null) return '—'; const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0; let v = n; while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; } return `${v.toFixed(v >= 100 || i === 0 ? 0 : 1)} ${u[i]}`; };
export const fmtDate = (d?: string | null) => d ? new Date(d.length === 10 ? d + 'T00:00:00' : d).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : 'TBC';
export const fmtDateTime = (d?: string | null) => d ? new Date(d).toLocaleString() : '—';
export const fmtEta = (s?: number | null) => { if (s == null || s < 0 || s > 8640000 - 1) return '—'; const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60); return h ? `${h}h ${m}m` : m ? `${m}m ${s % 60}s` : `${s}s`; };
export const ago = (d?: string | null) => { if (!d) return '—'; const s = (Date.now() - Date.parse(d)) / 1000; if (s < 60) return 'just now'; if (s < 3600) return `${Math.floor(s / 60)}m ago`; if (s < 86400) return `${Math.floor(s / 3600)}h ago`; return `${Math.floor(s / 86400)}d ago`; };
export const TYPE_LABEL: Record<string, string> = { ppv: 'PPV', weekly_tv: 'Weekly TV', house_show: 'House show', tournament: 'Tournament', special: 'Special' };
export const CONTENT_LABEL: Record<string, string> = { ppv: 'PPVs & major events', weekly: 'Weekly television', house: 'House shows (optional)', tournament: 'Tournaments', special: 'Special content' };
export const CONTENT_TYPES = ['ppv', 'weekly', 'house', 'tournament', 'special'] as const;
export const todayStr = () => new Date().toISOString().slice(0, 10);
