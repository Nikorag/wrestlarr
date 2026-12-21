import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { ApiError, get } from '../api';

/* ---------- toasts ---------- */
type Toast = { id: number; kind: 'ok' | 'err' | 'info'; text: string };
const ToastCtx = createContext<{ push: (kind: Toast['kind'], text: string) => void }>({ push: () => {} });
export const useToast = () => useContext(ToastCtx);
export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [items, setItems] = useState<Toast[]>([]);
  const push = useCallback((kind: Toast['kind'], text: string) => { const id = Date.now() + Math.random(); setItems((s) => [...s, { id, kind, text }]); setTimeout(() => setItems((s) => s.filter((t) => t.id !== id)), kind === 'err' ? 8000 : 4000); }, []);
  return <ToastCtx.Provider value={{ push }}>{children}<div className="toasts">{items.map((t) => <div key={t.id} className={`toast ${t.kind}`} onClick={() => setItems((s) => s.filter((x) => x.id !== t.id))}>{t.text}</div>)}</div></ToastCtx.Provider>;
}
/** Run an async action, toasting API errors. Returns undefined on failure. */
export function useAction() {
  const { push } = useToast();
  return useCallback(async <T,>(fn: () => Promise<T>, okMsg?: string): Promise<T | undefined> => {
    try { const r = await fn(); if (okMsg) push('ok', okMsg); return r; }
    catch (e) { push('err', e instanceof ApiError ? e.message : (e as Error).message); return undefined; }
  }, [push]);
}

/* ---------- data hook ---------- */
export function useApi<T>(path: string | null, opts: { poll?: number } = {}) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(!!path);
  const seq = useRef(0);
  const load = useCallback(async (silent = false) => {
    if (!path) return;
    const n = ++seq.current; if (!silent) setLoading(true);
    try { const d = await get<T>(path); if (n === seq.current) { setData(d); setError(null); } }
    catch (e) { if (n === seq.current) setError((e as Error).message); }
    finally { if (n === seq.current) setLoading(false); }
  }, [path]);
  useEffect(() => { setData(null); void load(); }, [load]);
  useEffect(() => { if (!opts.poll || !path) return; const t = setInterval(() => void load(true), opts.poll); return () => clearInterval(t); }, [load, opts.poll, path]);
  return { data, error, loading, reload: () => load(true), setData };
}

/* ---------- icons ---------- */
const P: Record<string, string> = {
  dashboard: 'M3 13h8V3H3zm0 8h8v-6H3zm10 0h8V11h-8zm0-18v6h8V3z', promo: 'M12 2l3 6 7 1-5 5 1 7-6-3-6 3 1-7-5-5 7-1z', add: 'M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6z', calendar: 'M19 4h-1V2h-2v2H8V2H6v2H5a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2V6a2 2 0 00-2-2zm0 16H5V9h14z',
  activity: 'M13 3a9 9 0 00-9 9H1l4 4 4-4H6a7 7 0 117 7v2a9 9 0 000-18zm-1 5v5l4 2 1-1.7-3-1.8V8z', wanted: 'M12 2a10 10 0 100 20 10 10 0 000-20zm1 15h-2v-2h2zm0-4h-2V7h2z', settings: 'M19.4 13a7.5 7.5 0 000-2l2-1.6-2-3.4-2.4 1a7 7 0 00-1.7-1L15 3h-4l-.4 3a7 7 0 00-1.7 1l-2.4-1-2 3.4 2 1.6a7.5 7.5 0 000 2l-2 1.6 2 3.4 2.4-1a7 7 0 001.7 1l.4 3h4l.4-3a7 7 0 001.7-1l2.4 1 2-3.4zM12 15a3 3 0 110-6 3 3 0 010 6z', system: 'M4 4h16v12H4zm-2 14h20v2H2z',
  refresh: 'M17.65 6.35A7.958 7.958 0 0012 4c-4.42 0-7.99 3.58-7.99 8s3.57 8 7.99 8c3.73 0 6.84-2.55 7.73-6h-2.08A5.99 5.99 0 0112 18c-3.31 0-6-2.69-6-6s2.69-6 6-6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z', search: 'M15.5 14h-.8l-.3-.3A6.5 6.5 0 109.5 16a6.5 6.5 0 004.2-1.6l.3.3v.8l5 5 1.5-1.5zm-6 0a4.5 4.5 0 110-9 4.5 4.5 0 010 9z', edit: 'M3 17.2V21h3.8l11-11.1-3.8-3.8zM20.7 7a1 1 0 000-1.4l-2.3-2.3a1 1 0 00-1.4 0l-1.8 1.8 3.8 3.8z', trash: 'M6 19a2 2 0 002 2h8a2 2 0 002-2V7H6zM19 4h-3.5l-1-1h-5l-1 1H5v2h14z',
  bookmark: 'M17 3H7a2 2 0 00-2 2v16l7-3 7 3V5a2 2 0 00-2-2z', pause: 'M6 19h4V5H6zm8-14v14h4V5z', play: 'M8 5v14l11-7z', x: 'M19 6.4L17.6 5 12 10.6 6.4 5 5 6.4 10.6 12 5 17.6 6.4 19 12 13.4 17.6 19 19 17.6 13.4 12z', check: 'M9 16.2L4.8 12l-1.4 1.4L9 19 21 7l-1.4-1.4z', warn: 'M1 21h22L12 2zm12-3h-2v-2h2zm0-4h-2v-4h2z', info: 'M12 2a10 10 0 100 20 10 10 0 000-20zm1 15h-2v-6h2zm0-8h-2V7h2z',
  menu: 'M3 18h18v-2H3zm0-5h18v-2H3zm0-7v2h18V6z', download: 'M19 9h-4V3H9v6H5l7 7zM5 18v2h14v-2z', link: 'M3.9 12a3.1 3.1 0 013.1-3.1h4V7H7a5 5 0 000 10h4v-1.9H7A3.1 3.1 0 013.9 12zM8 13h8v-2H8zm9-6h-4v1.9h4a3.1 3.1 0 010 6.2h-4V17h4a5 5 0 000-10z', folder: 'M10 4H4a2 2 0 00-2 2v12a2 2 0 002 2h16a2 2 0 002-2V8a2 2 0 00-2-2h-8z', logout: 'M17 7l-1.4 1.4L18.2 11H8v2h10.2l-2.6 2.6L17 17l5-5zM4 5h8V3H4a2 2 0 00-2 2v14a2 2 0 002 2h8v-2H4z', import: 'M9 3L5 6.99h3V14h2V6.99h3zm7 14.01V10h-2v7.01h-3L15 21l4-3.99z', ignore: 'M12 4.5C7 4.5 2.7 7.6 1 12c1.7 4.4 6 7.5 11 7.5s9.3-3.1 11-7.5c-1.7-4.4-6-7.5-11-7.5zm0 12.5a5 5 0 110-10 5 5 0 010 10z', list: 'M3 13h2v-2H3zm0 4h2v-2H3zm0-8h2V7H3zm4 4h14v-2H7zm0 4h14v-2H7zM7 7v2h14V7z', grid: 'M3 3h8v8H3zm10 0h8v8h-8zM3 13h8v8H3zm10 0h8v8h-8z',
};
export const Icon = ({ n, size = 18 }: { n: string; size?: number }) => <svg className="ico" width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden><path d={P[n] ?? P.info} /></svg>;

/* ---------- logo ---------- */
export function Logo({ size = 34 }: { size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 64 64" aria-label="Wrestlarr"><rect width="64" height="64" rx="12" fill="#111" /><path d="M6 20h52M6 32h52M6 44h52" stroke="#e5383b" strokeWidth="3" opacity=".55" /><path d="M32 6l21 8v21c0 11-9 17-21 21C20 52 11 46 11 35V14z" fill="#f5b700" stroke="#8a6a00" strokeWidth="2" /><circle cx="32" cy="32" r="14" fill="none" stroke="#b78900" strokeWidth="1.5" /><path d="M19 22l5.5 21 7.5-13 7.5 13L45 22" fill="none" stroke="#e5383b" strokeWidth="4.5" strokeLinejoin="round" strokeLinecap="round" /></svg>;
}

/* ---------- small components ---------- */
export const STATUS_CLASS: Record<string, string> = { acquired: 'green', downloading: 'blue', importing: 'blue', searching: 'blue', missing: 'red', upcoming: 'grey', unmonitored: 'dark', failed: 'orange', cancelled: 'cancelled', ignored: 'dark', 'not-wanted': 'dark' };
export const Pill = ({ status, children }: { status: string; children?: React.ReactNode }) => <span className={`pill ${STATUS_CLASS[status] ?? 'grey'}`}>{children ?? status}</span>;
export const Badge = ({ children, tone = '' }: { children: React.ReactNode; tone?: string }) => <span className={`badge ${tone}`}>{children}</span>;

function hash(s: string) { let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return Math.abs(h); }
/** 2:3 poster; real artwork when available, otherwise a generated monogram (never a fake URL). */
export function Poster({ name, url, sub, className = '' }: { name: string; url?: string | null; sub?: string; className?: string }) {
  const [bad, setBad] = useState(false);
  const h = hash(name); const hue = h % 360;
  const mono = name.split(/\s+/).filter(Boolean).slice(0, 3).map((w) => w[0]).join('').toUpperCase();
  return <div className={`poster ${className}`} style={!url || bad ? { background: `linear-gradient(160deg, hsl(${hue} 45% 28%), hsl(${(hue + 40) % 360} 50% 12%))` } : undefined}>
    {url && !bad ? <img src={url} alt={name} loading="lazy" onError={() => setBad(true)} /> : <><span className="mono">{mono}</span><i className="rope r1" /><i className="rope r2" /></>}
    {sub && <span className="poster-sub">{sub}</span>}
  </div>;
}
export const Progress = ({ value, tone = 'blue' }: { value: number; tone?: string }) => <div className="progress"><div className={`bar ${tone}`} style={{ width: `${Math.max(0, Math.min(100, value * 100))}%` }} /><span>{Math.round(value * 100)}%</span></div>;

export function Monitor({ on, onClick, title }: { on: boolean; onClick?: () => void; title?: string }) {
  return <button className={`bookmark ${on ? 'on' : ''}`} title={title ?? (on ? 'Monitored' : 'Unmonitored')} onClick={(e) => { e.stopPropagation(); onClick?.(); }}><Icon n="bookmark" size={20} /></button>;
}
export const Toolbar = ({ children }: { children: React.ReactNode }) => <div className="toolbar">{children}</div>;
export const ToolBtn = ({ icon, label, onClick, disabled, active, danger }: { icon: string; label: string; onClick?: () => void; disabled?: boolean; active?: boolean; danger?: boolean }) =>
  <button className={`tool ${active ? 'active' : ''} ${danger ? 'danger' : ''}`} onClick={onClick} disabled={disabled}><Icon n={icon} size={22} /><span>{label}</span></button>;
export const ToolSep = () => <span className="toolsep" />;
export const Page = ({ title, children, toolbar }: { title?: string; children: React.ReactNode; toolbar?: React.ReactNode }) => <>{toolbar}<div className="page">{title && <h1 className="page-title">{title}</h1>}{children}</div></>;
export const Empty = ({ children }: { children: React.ReactNode }) => <div className="empty">{children}</div>;
export const Loading = () => <div className="empty">Loading…</div>;
export const ErrorBox = ({ error }: { error: string }) => <div className="alert err">{error}</div>;
export const Section = ({ title, children, actions }: { title: string; children: React.ReactNode; actions?: React.ReactNode }) => <section className="panel"><div className="panel-head"><h2>{title}</h2><div>{actions}</div></div><div className="panel-body">{children}</div></section>;

/* ---------- modal ---------- */
export function Modal({ title, onClose, children, footer, wide }: { title: string; onClose: () => void; children: React.ReactNode; footer?: React.ReactNode; wide?: boolean }) {
  useEffect(() => { const h = (e: KeyboardEvent) => e.key === 'Escape' && onClose(); window.addEventListener('keydown', h); return () => window.removeEventListener('keydown', h); }, [onClose]);
  return <div className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
    <div className={`modal ${wide ? 'wide' : ''}`} role="dialog" aria-modal><div className="modal-head"><h3>{title}</h3><button className="icon-btn" onClick={onClose} aria-label="Close"><Icon n="x" /></button></div><div className="modal-body">{children}</div>{footer && <div className="modal-foot">{footer}</div>}</div></div>;
}
export function Confirm({ title, children, confirmLabel = 'Confirm', danger, onConfirm, onClose }: { title: string; children: React.ReactNode; confirmLabel?: string; danger?: boolean; onConfirm: () => void | Promise<void>; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  return <Modal title={title} onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className={`btn ${danger ? 'danger' : 'primary'}`} disabled={busy} onClick={async () => { setBusy(true); try { await onConfirm(); } finally { setBusy(false); onClose(); } }}>{confirmLabel}</button></>}>{children}</Modal>;
}

/* ---------- form bits ---------- */
export const Field = ({ label, help, children }: { label: string; help?: string; children: React.ReactNode }) => <label className="field"><span className="field-label">{label}</span>{children}{help && <small className="help">{help}</small>}</label>;
export const Check = ({ checked, onChange, children, disabled }: { checked: boolean; onChange: (v: boolean) => void; children: React.ReactNode; disabled?: boolean }) => <label className="check"><input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} /><span>{children}</span></label>;
export const Switch = ({ checked, onChange }: { checked: boolean; onChange: (v: boolean) => void }) => <button type="button" role="switch" aria-checked={checked} className={`switch ${checked ? 'on' : ''}`} onClick={() => onChange(!checked)}><i /></button>;

export function Chips({ value, onChange, placeholder }: { value: string[]; onChange: (v: string[]) => void; placeholder?: string }) {
  const [t, setT] = useState('');
  const add = () => { const v = t.trim(); if (v && !value.includes(v)) onChange([...value, v]); setT(''); };
  return <div className="chips-input">{value.map((v) => <span key={v} className="chip">{v}<button type="button" onClick={() => onChange(value.filter((x) => x !== v))}>×</button></span>)}
    <input value={t} placeholder={placeholder ?? 'Add…'} onChange={(e) => setT(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ',') { e.preventDefault(); add(); } else if (e.key === 'Backspace' && !t && value.length) onChange(value.slice(0, -1)); }} onBlur={add} /></div>;
}

export function Tabs({ tabs, value, onChange }: { tabs: [string, string][]; value: string; onChange: (v: string) => void }) {
  return <div className="tabs">{tabs.map(([k, l]) => <button key={k} className={k === value ? 'active' : ''} onClick={() => onChange(k)}>{l}</button>)}</div>;
}

export function usePersistentState<T>(key: string, init: T): [T, (v: T) => void] {
  const [v, setV] = useState<T>(() => { try { const s = localStorage.getItem('wrestlarr.' + key); return s ? JSON.parse(s) : init; } catch { return init; } });
  return [v, (n: T) => { setV(n); try { localStorage.setItem('wrestlarr.' + key, JSON.stringify(n)); } catch { /* ignore */ } }];
}
export function useSort<T>(rows: T[], init: { key: string; dir: 1 | -1 }, getters: Record<string, (r: T) => any>) {
  const [s, setS] = useState(init);
  const sorted = [...rows].sort((a, b) => { const x = getters[s.key]?.(a), y = getters[s.key]?.(b); if (x == null && y == null) return 0; if (x == null) return 1; if (y == null) return -1; return (x > y ? 1 : x < y ? -1 : 0) * s.dir; });
  const th = (key: string, label: string) => <th className="sortable" onClick={() => setS({ key, dir: s.key === key ? (-s.dir as 1 | -1) : 1 })}>{label}{s.key === key ? (s.dir === 1 ? ' ▲' : ' ▼') : ''}</th>;
  return { sorted, th };
}

/** Description text; on narrow screens it is clamped to a few lines with a Show more / less toggle. */
export function Desc({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  return <div className={`desc${open ? ' open' : ''}`}><span className="desc-text">{text}</span><button type="button" className="desc-toggle" onClick={() => setOpen(!open)}>{open ? 'Show less' : 'Show more'}</button></div>;
}
