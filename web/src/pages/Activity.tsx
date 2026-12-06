import { useState } from 'react';
import { Link } from 'react-router-dom';
import { TYPE_LABEL, ago, del, fmtBytes, fmtDate, fmtDateTime, fmtEta, post, qs } from '../api';
import { Badge, Confirm, Empty, ErrorBox, Icon, Loading, Page, Pill, Progress, Tabs, Toolbar, ToolBtn, useAction, useApi, useToast } from '../components/ui';
import { useNavigate, useParams } from 'react-router-dom';

const dlTone = (s: string) => s === 'import-failed' || s === 'failed' ? 'red' : s === 'paused' ? 'orange' : s === 'completed' || s === 'imported' ? 'green' : 'blue';

export function QueuePage() {
  const q = useApi<any[]>('/downloads?active=true', { poll: 3000 }); const act = useAction(); const [rm, setRm] = useState<any>(null); const [dd, setDd] = useState(false);
  const go = async (fn: () => Promise<any>, ok?: string) => { const r = await act(fn, ok); if (r !== undefined) void q.reload(); };
  return <Page title="Queue" toolbar={<Toolbar><ToolBtn icon="refresh" label="Refresh" onClick={() => void q.reload()} /></Toolbar>}>
    {q.error ? <ErrorBox error={q.error} /> : !q.data ? <Loading /> : q.data.length === 0 ? <Empty>The queue is empty.</Empty> :
      <div className="panel"><div className="table-wrap"><table className="t"><thead><tr><th>Event</th><th>Release</th><th>Client</th><th>State</th><th style={{ minWidth: 140 }}>Progress</th><th>Size</th><th>Speed</th><th>ETA</th><th /></tr></thead><tbody>
        {q.data.map((d) => <tr key={d.id}><td>{d.eventId ? <Link to={`/events/${d.eventId}`}>{d.eventName}</Link> : <span className="muted">unlinked</span>}<div className="muted small">{d.promotionName}</div></td>
          <td style={{ maxWidth: 300, wordBreak: 'break-all' }} title={d.error ?? ''}>{d.title}{d.error && <div className="small" style={{ color: '#ff9b9d' }}>{d.error}</div>}</td><td>{d.clientName}</td><td><Pill status={d.state === 'import-failed' || d.state === 'failed' ? 'failed' : d.state === 'imported' ? 'acquired' : 'downloading'}>{d.state}</Pill></td>
          <td><Progress value={d.progress} tone={dlTone(d.state)} /></td><td className="nowrap">{fmtBytes(d.size)}</td><td className="nowrap">{d.speed ? `${fmtBytes(d.speed)}/s` : '—'}</td><td className="nowrap">{fmtEta(d.eta)}</td>
          <td className="nowrap">{d.state === 'downloading' && <button className="btn sm" title="Pause" onClick={() => go(() => post(`/downloads/${d.id}/pause`))}><Icon n="pause" size={14} /></button>}{d.state === 'paused' && <button className="btn sm" title="Resume" onClick={() => go(() => post(`/downloads/${d.id}/resume`))}><Icon n="play" size={14} /></button>}
            {['completed', 'import-failed'].includes(d.state) && <button className="btn sm" title="Import now" onClick={() => go(() => post(`/downloads/${d.id}/import`), 'Import started')}><Icon n="import" size={14} /></button>} <button className="btn sm danger" title="Remove" onClick={() => { setDd(false); setRm(d); }}><Icon n="trash" size={14} /></button></td></tr>)}</tbody></table></div></div>}
    {rm && <Confirm title="Remove download?" danger confirmLabel="Remove" onClose={() => setRm(null)} onConfirm={() => go(() => del(`/downloads/${rm.id}?deleteData=${dd}`), 'Removed')}><p className="small" style={{ wordBreak: 'break-all' }}>{rm.title}</p><label className="check"><input type="checkbox" checked={dd} onChange={(e) => setDd(e.target.checked)} /> Also delete downloaded data</label></Confirm>}
  </Page>;
}

export function HistoryPage() {
  const [page, setPage] = useState(0); const [type, setType] = useState(''); const [level, setLevel] = useState(''); const size = 50;
  const h = useApi<any>(`/history${qs({ limit: size, offset: page * size, type: type ? `${type}*` : '', level })}`, { poll: 15000 });
  return <Page title="History">
    <div className="filters"><select value={type} onChange={(e) => { setType(e.target.value); setPage(0); }}><option value="">All types</option>{['acquisition', 'event', 'import', 'promotion', 'integration', 'library', 'notification'].map((t) => <option key={t}>{t}</option>)}</select>
      <select value={level} onChange={(e) => { setLevel(e.target.value); setPage(0); }}><option value="">All levels</option><option value="info">Info</option><option value="warn">Warnings</option><option value="error">Errors</option></select></div>
    {h.error ? <ErrorBox error={h.error} /> : !h.data ? <Loading /> : h.data.records.length === 0 ? <Empty>No activity recorded.</Empty> : <>
      <div className="panel"><div className="table-wrap"><table className="t"><thead><tr><th>Time</th><th>Level</th><th>Type</th><th>Message</th></tr></thead><tbody>{h.data.records.map((a: any) => <tr key={a.id}><td className="nowrap muted" title={fmtDateTime(a.ts)}>{ago(a.ts)}</td><td><Badge tone={a.level === 'error' ? 'red' : a.level === 'warn' ? 'gold' : ''}>{a.level}</Badge></td><td className="muted nowrap">{a.type}</td><td>{a.entity_type === 'event' && a.entity_id ? <Link to={`/events/${a.entity_id}`}>{a.message}</Link> : a.entity_type === 'promotion' && a.entity_id ? <Link to={`/promotions/${a.entity_id}`}>{a.message}</Link> : a.message}</td></tr>)}</tbody></table></div></div>
      <div className="pagination"><button className="btn" disabled={page === 0} onClick={() => setPage(page - 1)}>Previous</button><span className="muted">{page * size + 1}–{Math.min((page + 1) * size, h.data.total)} of {h.data.total}</span><button className="btn" disabled={(page + 1) * size >= h.data.total} onClick={() => setPage(page + 1)}>Next</button></div></>}
  </Page>;
}

export function WantedPage() {
  const { kind = 'missing' } = useParams(); const nav = useNavigate(); const { push } = useToast(); const act = useAction();
  const w = useApi<any>(`/wanted?kind=${kind}&limit=500`, { poll: 20000 }); const [sel, setSel] = useState<Set<string>>(new Set()); const [busy, setBusy] = useState(false);
  const rows: any[] = w.data?.records ?? [];
  const toggle = (id: string) => { const n = new Set(sel); n.has(id) ? n.delete(id) : n.add(id); setSel(n); };
  const searchSel = async () => { setBusy(true); let ok = 0, fail = 0; for (const id of sel) { const r = await act(() => post(`/events/${id}/auto-search`)); if (r?.outcome === 'grabbed') ok++; else fail++; } setBusy(false); push(ok ? 'ok' : 'info', `${ok} grabbed, ${fail} not grabbed`); setSel(new Set()); void w.reload(); };
  return <Page title="Wanted" toolbar={<Toolbar><ToolBtn icon="search" label={`Search selected${sel.size ? ` (${sel.size})` : ''}`} disabled={!sel.size || busy} onClick={searchSel} /><ToolBtn icon="check" label="Select all" onClick={() => setSel(new Set(rows.map((r) => r.eventId)))} /><ToolBtn icon="refresh" label="Refresh" onClick={() => void w.reload()} /></Toolbar>}>
    <Tabs tabs={[['missing', 'Missing'], ['failed', 'Failed'], ['attention', 'Needs attention']]} value={kind} onChange={(k) => { setSel(new Set()); nav(`/wanted/${k}`); }} />
    {w.error ? <ErrorBox error={w.error} /> : !w.data ? <Loading /> : rows.length === 0 ? <Empty>Nothing here.</Empty> :
      <div className="panel"><div className="table-wrap"><table className="t"><thead><tr><th /><th>Event</th><th>Promotion</th><th>Date</th><th>Type</th><th>Searches</th><th>Last result</th><th>Next search</th><th>Status</th></tr></thead><tbody>
        {rows.map((r) => <tr key={r.eventId}><td><input type="checkbox" checked={sel.has(r.eventId)} onChange={() => toggle(r.eventId)} /></td><td><Link to={`/events/${r.eventId}`}>{r.name}</Link>{r.needsAttention && <Badge tone="red">attention</Badge>}</td><td>{r.promotion}</td><td className="nowrap">{fmtDate(r.date)}</td><td><Badge>{TYPE_LABEL[r.eventType]}</Badge></td><td>{r.searchCount}</td>
          <td className="small" style={{ maxWidth: 280 }}>{r.lastAttempt ? <>{r.lastAttempt.message ?? r.lastAttempt.status}<div className="muted">{ago(r.lastAttempt.createdAt)}</div></> : <span className="muted">never searched</span>}</td><td className="muted nowrap">{r.nextSearchAt ? fmtDateTime(r.nextSearchAt) : '—'}</td><td><Pill status={r.acquisitionStatus} /></td></tr>)}</tbody></table></div></div>}
    {w.data && <p className="muted small">{w.data.total} event(s)</p>}
  </Page>;
}
void fmtBytes;
