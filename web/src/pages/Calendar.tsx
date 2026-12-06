import { useMemo } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { TYPE_LABEL, fmtDate, qs } from '../api';
import { Badge, Empty, ErrorBox, Loading, Page, Pill, STATUS_CLASS, Toolbar, ToolBtn, ToolSep, useApi } from '../components/ui';

const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const parse = (s: string) => new Date(s + 'T00:00:00');
const addDays = (d: Date, n: number) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
const DOW = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const startOfWeek = (d: Date) => addDays(d, -((d.getDay() + 6) % 7));

export default function Calendar() {
  const [sp, setSp] = useSearchParams(); const nav = useNavigate();
  const view = sp.get('view') ?? 'month'; const anchor = parse(sp.get('date') ?? iso(new Date()));
  const promotion = sp.get('promotion') ?? ''; const types = sp.get('types') ?? ''; const status = sp.get('status') ?? '';
  const set = (patch: Record<string, string>) => { const n = new URLSearchParams(sp); for (const [k, v] of Object.entries(patch)) v ? n.set(k, v) : n.delete(k); setSp(n, { replace: true }); };
  const first = view === 'week' ? startOfWeek(anchor) : view === 'list' ? anchor : startOfWeek(new Date(anchor.getFullYear(), anchor.getMonth(), 1));
  const last = view === 'week' ? addDays(first, 6) : view === 'list' ? addDays(anchor, 90) : addDays(first, 41);
  const promos = useApi<any[]>('/promotions');
  const ev = useApi<any[]>(`/calendar${qs({ start: iso(first), end: iso(last), promotionId: promotion, types, statuses: status })}`);
  const tbd = useApi<any[]>('/calendar/tbd');
  const byDay = useMemo(() => { const m = new Map<string, any[]>(); for (const e of ev.data ?? []) { const k = e.date; (m.get(k) ?? m.set(k, []).get(k)!).push(e); } return m; }, [ev.data]);
  const step = (dir: number) => { const d = view === 'month' ? new Date(anchor.getFullYear(), anchor.getMonth() + dir, 1) : addDays(anchor, dir * (view === 'week' ? 7 : 30)); set({ date: iso(d) }); };
  const today = iso(new Date());
  const title = view === 'week' ? `${fmtDate(iso(first))} – ${fmtDate(iso(last))}` : view === 'list' ? `From ${fmtDate(iso(anchor))}` : anchor.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
  const evLink = (e: any) => <Link key={e.id} to={`/events/${e.id}`} className={`cev ${STATUS_CLASS[e.acquisitionStatus] ?? ''} ${e.dateConfirmed ? '' : 'est'}`} title={`${e.name} — ${e.promotion?.name ?? ''} — ${e.acquisitionStatus}${e.dateConfirmed ? '' : ' (date not confirmed)'}`}>{e.time ? `${e.time} ` : ''}{e.name}</Link>;
  return <Page toolbar={<Toolbar>
    <ToolBtn icon="calendar" label="Today" onClick={() => set({ date: today })} /><ToolBtn icon="play" label="Next" onClick={() => step(1)} /><ToolBtn icon="refresh" label="Reload" onClick={() => { void ev.reload(); void tbd.reload(); }} /><ToolSep />
    <ToolBtn icon="grid" label="Month" active={view === 'month'} onClick={() => set({ view: 'month' })} /><ToolBtn icon="calendar" label="Week" active={view === 'week'} onClick={() => set({ view: 'week' })} /><ToolBtn icon="list" label="List" active={view === 'list'} onClick={() => set({ view: 'list' })} /></Toolbar>}>
    <div className="filters"><button className="btn" onClick={() => step(-1)}>‹</button><b style={{ minWidth: 190, textAlign: 'center' }}>{title}</b><button className="btn" onClick={() => step(1)}>›</button>
      <select value={promotion} onChange={(e) => set({ promotion: e.target.value })}><option value="">All promotions</option>{promos.data?.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select>
      <select value={types} onChange={(e) => set({ types: e.target.value })}><option value="">All types</option>{Object.entries(TYPE_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
      <select value={status} onChange={(e) => set({ status: e.target.value })}><option value="">All statuses</option>{['upcoming', 'missing', 'downloading', 'acquired', 'failed', 'handed-off'].map((s) => <option key={s}>{s}</option>)}</select></div>
    <div className="inline small muted" style={{ marginBottom: 8 }}>{[['green', 'acquired'], ['blue', 'downloading'], ['red', 'missing'], ['orange', 'failed'], ['purple', 'handed off'], ['', 'upcoming']].map(([c, l]) => <span key={l}><span className={`status-ic ${c === 'green' ? 'ok' : c === 'red' ? 'bad' : c === 'orange' ? 'warn' : ''}`} style={c === 'blue' ? { background: 'var(--blue)' } : c === 'purple' ? { background: 'var(--purple)' } : c === '' ? { background: '#777' } : undefined} /> {l} </span>)}<span>· dashed = date not confirmed</span></div>
    {ev.error ? <ErrorBox error={ev.error} /> : !ev.data ? <Loading /> :
      view === 'list' ? (ev.data.length === 0 ? <Empty>No events in this range.</Empty> : <div className="panel"><div className="table-wrap"><table className="t"><thead><tr><th>Date</th><th>Event</th><th>Promotion</th><th>Type</th><th>Status</th></tr></thead><tbody>{ev.data.map((e) => <tr key={e.id} className="click" onClick={() => nav(`/events/${e.id}`)}><td className="nowrap">{fmtDate(e.date)}{!e.dateConfirmed && <span className="muted"> ~</span>}</td><td><b>{e.name}</b></td><td>{e.promotion?.name}</td><td><Badge>{TYPE_LABEL[e.eventType]}</Badge></td><td><Pill status={e.acquisitionStatus} /></td></tr>)}</tbody></table></div></div>) :
      <div className="cal">{DOW.map((d) => <div className="dow" key={d}>{d}</div>)}{Array.from({ length: view === 'week' ? 7 : 42 }, (_, i) => { const d = addDays(first, i); const k = iso(d); const out = view === 'month' && d.getMonth() !== anchor.getMonth(); return <div key={k} className={`day ${out ? 'out' : ''} ${k === today ? 'today' : ''}`} style={view === 'week' ? { minHeight: 260 } : undefined}><div className="dnum">{d.getDate() === 1 || view === 'week' ? d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : d.getDate()}</div>{(byDay.get(k) ?? []).map(evLink)}</div>; })}</div>}
    {tbd.data && tbd.data.length > 0 && <div className="panel" style={{ marginTop: 16 }}><div className="panel-head"><h2>Date to be confirmed ({tbd.data.length})</h2></div><div className="panel-body">{tbd.data.map((e) => <div key={e.id} style={{ padding: '3px 0' }}><Link to={`/events/${e.id}`}>{e.name}</Link> <span className="muted small">{e.promotion?.name}</span> <Pill status={e.acquisitionStatus} /></div>)}</div></div>}
  </Page>;
}
