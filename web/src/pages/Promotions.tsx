import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { CONTENT_LABEL, CONTENT_TYPES, get, post } from '../api';
import { Badge, Check, Empty, ErrorBox, Field, Icon, Loading, Modal, Monitor, Page, Poster, Progress, Toolbar, ToolBtn, ToolSep, useAction, useApi, usePersistentState, useSort } from '../components/ui';

export function PromotionsIndex() {
  const { data, error } = useApi<any[]>('/promotions');
  const nav = useNavigate();
  const [view, setView] = usePersistentState<'grid' | 'table'>('promoView', 'grid');
  const [filter, setFilter] = useState('all'); const [text, setText] = useState(''); const [sort, setSort] = useState('name');
  const rows = useMemo(() => (data ?? []).filter((p) => (filter === 'all' || (filter === 'monitored' ? p.monitored : !p.monitored) ) && (!text || p.name.toLowerCase().includes(text.toLowerCase()))).sort((a, b) => sort === 'name' ? a.name.localeCompare(b.name) : sort === 'missing' ? b.statistics.missing - a.statistics.missing : sort === 'upcoming' ? b.statistics.upcoming - a.statistics.upcoming : b.statistics.events - a.statistics.events), [data, filter, text, sort]);
  const { sorted, th } = useSort(rows, { key: 'name', dir: 1 }, { name: (p: any) => p.name.toLowerCase(), country: (p: any) => p.country, events: (p: any) => p.statistics.events, upcoming: (p: any) => p.statistics.upcoming, missing: (p: any) => p.statistics.missing });
  if (error) return <Page title="Promotions"><ErrorBox error={error} /></Page>;
  if (!data) return <Loading />;
  const prog = (p: any) => p.statistics.events ? p.statistics.acquired / p.statistics.events : 0;
  return <Page toolbar={<Toolbar><ToolBtn icon="add" label="Add New" onClick={() => nav('/add')} /><ToolSep /><ToolBtn icon="grid" label="Posters" active={view === 'grid'} onClick={() => setView('grid')} /><ToolBtn icon="list" label="Table" active={view === 'table'} onClick={() => setView('table')} /></Toolbar>}>
    <div className="filters"><input placeholder="Filter promotions…" value={text} onChange={(e) => setText(e.target.value)} /><select value={filter} onChange={(e) => setFilter(e.target.value)}><option value="all">All</option><option value="monitored">Monitored</option><option value="paused">Paused</option></select>
      {view === 'grid' && <select value={sort} onChange={(e) => setSort(e.target.value)}><option value="name">Sort: name</option><option value="missing">Sort: most missing</option><option value="upcoming">Sort: most upcoming</option><option value="events">Sort: most events</option></select>}</div>
    {rows.length === 0 ? <Empty>{data.length ? 'No promotions match.' : <>No promotions yet. <Link to="/add">Add your first promotion</Link>.</>}</Empty> :
      view === 'grid' ? <div className="grid">{rows.map((p) => <div key={p.id} className="card" onClick={() => nav(`/promotions/${p.id}`)}><Poster name={p.name} url={p.logoUrl} sub={p.country ?? undefined} /><div className="meta"><b>{p.name}</b><span className="muted">{p.statistics.acquired}/{p.statistics.events} acquired</span>{!p.monitored && <Badge>paused</Badge>}{p.statistics.missing > 0 && <Badge tone="red">{p.statistics.missing} missing</Badge>}</div><div className="bottomline"><div style={{ width: `${prog(p) * 100}%` }} /></div></div>)}</div>
        : <div className="panel"><div className="table-wrap"><table className="t"><thead><tr><th /> {th('name', 'Name')}{th('country', 'Country')}{th('events', 'Events')}{th('upcoming', 'Upcoming')}{th('missing', 'Missing')}<th>Monitoring</th><th>Progress</th></tr></thead><tbody>{sorted.map((p) => <tr key={p.id} className="click" onClick={() => nav(`/promotions/${p.id}`)}><td><Monitor on={p.monitored} /></td><td><b>{p.name}</b></td><td className="muted">{p.country}</td><td>{p.statistics.events}</td><td>{p.statistics.upcoming}</td><td>{p.statistics.missing}</td><td>{p.monitoring.filter((m: any) => m.enabled).map((m: any) => <Badge key={m.contentType} tone="gold">{m.contentType}</Badge>)}</td><td style={{ minWidth: 120 }}><Progress value={prog(p)} tone="green" /></td></tr>)}</tbody></table></div></div>}
  </Page>;
}

export function MonitoringPicker({ value, onChange }: { value: Record<string, boolean>; onChange: (v: Record<string, boolean>) => void }) {
  return <>{CONTENT_TYPES.map((c) => <Check key={c} checked={!!value[c]} onChange={(v) => onChange({ ...value, [c]: v })}>{CONTENT_LABEL[c]}</Check>)}</>;
}

/** "Monitor events from": All events (null) or from a date (default today = future events only). */
export function MonitorFromPicker({ value, onChange }: { value: string | null; onChange: (v: string | null) => void }) {
  const today = new Date().toISOString().slice(0, 10);
  const mode = value === null ? 'all' : value === today ? 'future' : 'date';
  return <>
    <select value={mode} onChange={(e) => onChange(e.target.value === 'all' ? null : e.target.value === 'future' ? today : (value ?? today))}>
      <option value="future">Future events only (from today)</option>
      <option value="date">Events from a date…</option>
      <option value="all">All events, including past ones</option>
    </select>
    {mode === 'date' && <input type="date" value={value ?? today} onChange={(e) => onChange(e.target.value || null)} style={{ marginLeft: 8 }} />}
    <small className="help" style={{ display: 'block' }}>Past events before this date are never searched or downloaded. Events that are upcoming now are still grabbed after they air. You can always search a past event manually.</small>
  </>;
}

function AddModal({ item, onClose }: { item: any; onClose: () => void }) {
  const [mon, setMon] = useState<Record<string, boolean>>({ ppv: true, weekly: false, house: false, tournament: true, special: true });
  const [profileId, setProfileId] = useState(''); const [monitorFrom, setMonitorFrom] = useState<string | null>(new Date().toISOString().slice(0, 10));
  const profiles = useApi<any[]>('/profiles'); const act = useAction(); const nav = useNavigate(); const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true);
    const body = item.manual ? { manual: item.manual, monitoring: mon, monitorFrom, profileId: profileId || null } : { provider: item.provider, externalId: item.externalId, monitoring: mon, monitorFrom, profileId: profileId || null };
    const p = await act(() => post('/promotions', body), 'Promotion added'); setBusy(false);
    if (p) nav(`/promotions/${p.id}`);
  };
  return <Modal title={`Add ${item.name ?? item.manual?.name}`} onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={busy} onClick={submit}>{busy ? 'Adding & discovering events…' : 'Add'}</button></>}>
    {item.description && <p className="muted small">{item.description}</p>}
    <Field label="Monitor"><MonitoringPicker value={mon} onChange={setMon} /></Field>
    <Field label="Monitor events"><MonitorFromPicker value={monitorFrom} onChange={setMonitorFrom} /></Field>
    <small className="help">House shows are off by default and never affect PPV monitoring. You can fine-tune this later.</small>
    <Field label="Acquisition profile (optional)"><select value={profileId} onChange={(e) => setProfileId(e.target.value)}><option value="">Use global defaults</option>{profiles.data?.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></Field>
  </Modal>;
}

export function AddNew() {
  const [term, setTerm] = useState(''); const [res, setRes] = useState<any>(null); const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState<any>(null); const [manual, setManual] = useState(false);
  const act = useAction(); const nav = useNavigate();
  const run = async (q: string) => { setBusy(true); const r = await act(() => get(`/promotions/lookup?term=${encodeURIComponent(q)}`)); setBusy(false); if (r) setRes(r); };
  const search = async (e?: React.FormEvent) => { e?.preventDefault(); await run(term); };
  const [qs] = useSearchParams(); const initial = qs.get('term');
  useEffect(() => { if (initial) { setTerm(initial); void run(initial); } }, [initial]); // eslint-disable-line react-hooks/exhaustive-deps
  const [m, setM] = useState({ name: '', country: '', website: '', description: '', aliases: '' });
  return <Page title="Add New Promotion">
    <form className="inline" onSubmit={search} style={{ marginBottom: 14 }}><input style={{ flex: 1, minWidth: 200 }} placeholder="Search by name, partial name or alias (e.g. WWE, New Japan, ROH)…" value={term} autoFocus onChange={(e) => setTerm(e.target.value)} /><button className="btn primary" disabled={busy}><Icon n="search" /> Search</button><button type="button" className="btn" onClick={() => setManual(true)}>Create manually</button></form>
    {res?.errors?.map((e: any) => <div key={e.provider} className="alert warn">{e.provider}: {e.error}</div>)}
    {res && res.results.length === 0 && <Empty>No promotions found for “{term}”. Try another name, or <a href="#" onClick={(e) => { e.preventDefault(); setManual(true); }}>create it manually</a>.</Empty>}
    {res?.results.map((r: any) => <div key={`${r.provider}:${r.externalId}`} className="panel"><div className="panel-body inline" style={{ alignItems: 'flex-start', flexWrap: 'nowrap' }}>
      <div style={{ width: 70, flex: 'none' }}><Poster name={r.name} url={r.logoUrl} /></div>
      <div style={{ flex: 1, minWidth: 0 }}><h3 style={{ margin: 0 }}>{r.name} {r.country && <span className="muted small">· {r.country}</span>}</h3><div className="muted small">{r.aliases.slice(0, 6).join(' · ')}</div><p className="small" style={{ margin: '6px 0' }}>{(r.description ?? '').slice(0, 220)}</p><div>{r.sources.map((s: string) => <Badge key={s}>{s}</Badge>)}{r.programmes.slice(0, 4).map((p: any) => <Badge key={p.name} tone="gold">{p.name}</Badge>)}</div></div>
      <div>{r.added ? <button className="btn" onClick={() => nav(`/promotions/${r.id}`)}>In library</button> : <button className="btn primary" onClick={() => setAdding(r)}>Add</button>}</div></div></div>)}
    {adding && <AddModal item={adding} onClose={() => setAdding(null)} />}
    {manual && <Modal title="Create promotion manually" onClose={() => setManual(false)} footer={<><button className="btn" onClick={() => setManual(false)}>Cancel</button><button className="btn primary" disabled={!m.name.trim()} onClick={() => { setManual(false); setAdding({ manual: { name: m.name, country: m.country || undefined, website: m.website || undefined, description: m.description || undefined, aliases: m.aliases.split(',').map((s) => s.trim()).filter(Boolean) }, name: m.name }); }}>Next</button></>}>
      <Field label="Name"><input value={m.name} onChange={(e) => setM({ ...m, name: e.target.value })} /></Field>
      <div className="row2"><Field label="Country"><input value={m.country} onChange={(e) => setM({ ...m, country: e.target.value })} /></Field><Field label="Website"><input value={m.website} onChange={(e) => setM({ ...m, website: e.target.value })} /></Field></div>
      <Field label="Aliases (comma separated)"><input value={m.aliases} onChange={(e) => setM({ ...m, aliases: e.target.value })} /></Field>
      <Field label="Description"><textarea value={m.description} onChange={(e) => setM({ ...m, description: e.target.value })} /></Field></Modal>}
  </Page>;
}
