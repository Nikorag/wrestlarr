import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { CONTENT_LABEL, TYPE_LABEL, del, fmtDate, post, put } from '../api';
import { MonitorFromPicker } from './Promotions';
import { Badge, Chips, Confirm, Empty, ErrorBox, Field, Loading, Modal, Monitor, Page, Pill, Poster, Section, Switch, Tabs, Toolbar, ToolBtn, ToolSep, useAction, useApi, useSort, useToast } from '../components/ui';

export default function PromotionDetail() {
  const { id } = useParams(); const nav = useNavigate(); const act = useAction(); const { push } = useToast();
  const p = useApi<any>(`/promotions/${id}`);
  const events = useApi<any>(`/events?promotionId=${id}&limit=1000&order=desc&includeUndated=true`);
  const profiles = useApi<any[]>('/profiles');
  const [tab, setTab] = useState('events'); const [edit, setEdit] = useState(false); const [rm, setRm] = useState(false);
  const [filter, setFilter] = useState('all'); const [type, setType] = useState(''); const [busy, setBusy] = useState('');
  const rows: any[] = useMemo(() => (events.data?.records ?? []).filter((e: any) => (!type || e.eventType === type) && (filter === 'all' || (filter === 'missing' ? ['missing', 'failed'].includes(e.acquisitionStatus) : filter === 'acquired' ? e.acquisitionStatus === 'acquired' : filter === 'upcoming' ? !e.date || e.date >= new Date().toISOString().slice(0, 10) : true))), [events.data, filter, type]);
  const { sorted, th } = useSort(rows, { key: 'date', dir: -1 }, { date: (e: any) => e.date, name: (e: any) => e.name.toLowerCase(), type: (e: any) => e.eventType, status: (e: any) => e.acquisitionStatus });
  if (p.error) return <Page><ErrorBox error={p.error} /></Page>;
  if (!p.data) return <Loading />;
  const d = p.data;
  const reloadAll = () => { void p.reload(); void events.reload(); };
  const run = async (key: string, path: string, ok: (r: any) => string) => { setBusy(key); const r = await act(() => post(path), undefined); setBusy(''); if (r) { reloadAll(); push('ok', ok(r)); } };
  return <>
    <Toolbar>
      <ToolBtn icon="refresh" label="Refresh" disabled={!!busy} onClick={() => run('r', `/promotions/${id}/refresh`, () => 'Metadata refreshed')} />
      <ToolBtn icon="calendar" label="Discover events" disabled={!!busy} onClick={() => run('d', `/promotions/${id}/discover`, (r) => `Discovery done: ${r.created ?? 0} new, ${r.updated ?? 0} updated`)} />
      <ToolBtn icon="search" label="Search missing" disabled={!!busy} onClick={() => run('s', `/promotions/${id}/search-missing`, (r) => `Searched ${r.searched} event(s)`)} />
      <ToolSep /><ToolBtn icon="edit" label="Edit" onClick={() => setEdit(true)} />
      <ToolBtn icon="bookmark" label={d.monitored ? 'Pause' : 'Monitor'} onClick={async () => { await act(() => put(`/promotions/${id}`, { monitored: !d.monitored })); reloadAll(); }} />
      <ToolBtn icon="trash" label="Remove" danger onClick={() => setRm(true)} />
    </Toolbar>
    <div className="hero">
      <div className="poster"><Poster name={d.name} url={d.logoUrl} /></div>
      <div className="hero-info">
        <h1>{d.name} {!d.monitored && <Badge>paused</Badge>}</h1>
        <div className="facts">{d.country && <span>{d.country}</span>}{d.promotionType && <span>{d.promotionType}</span>}{d.website && <span><a href={d.website} target="_blank" rel="noreferrer noopener">{d.website.replace(/^https?:\/\//, '')}</a></span>}<span>{d.statistics.events} events</span><span>{d.statistics.acquired} acquired</span><span>{d.statistics.missing} missing</span><span>{d.statistics.upcoming} upcoming</span></div>
        <div>{d.aliases.slice(0, 10).map((a: string) => <Badge key={a}>{a}</Badge>)}</div>
        {d.description && <div className="desc">{d.description.slice(0, 600)}</div>}
      </div>
    </div>
    <div className="page">
      <Tabs tabs={[['events', `Events (${events.data?.total ?? '…'})`], ['monitoring', 'Monitoring'], ['programmes', `Programmes (${d.programmes.length})`]]} value={tab} onChange={setTab} />
      {tab === 'events' && <>
        <div className="filters"><select value={filter} onChange={(e) => setFilter(e.target.value)}><option value="all">All</option><option value="upcoming">Upcoming / undated</option><option value="missing">Missing / failed</option><option value="acquired">Acquired</option></select>
          <select value={type} onChange={(e) => setType(e.target.value)}><option value="">All types</option>{Object.entries(TYPE_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></div>
        {events.error ? <ErrorBox error={events.error} /> : !events.data ? <Loading /> : sorted.length === 0 ? <Empty>No events match. Try “Discover events”.</Empty> :
          <div className="panel"><div className="table-wrap"><table className="t"><thead><tr><th />{th('date', 'Date')}{th('name', 'Event')}{th('type', 'Type')}<th>Programme</th>{th('status', 'Status')}</tr></thead><tbody>
            {sorted.map((e: any) => <tr key={e.id} className="click" onClick={() => nav(`/events/${e.id}`)}><td><Monitor on={e.monitored} title={e.monitored ? 'Monitored – click to unmonitor' : 'Unmonitored – click to monitor'} onClick={async () => { await act(() => put(`/events/${e.id}`, { monitored: !e.monitored })); reloadAll(); }} /></td><td className="nowrap">{e.date ? fmtDate(e.date) : 'TBC'}{e.date && !e.dateConfirmed && <span className="muted"> ~</span>}</td><td><b>{e.name}</b></td><td><Badge>{TYPE_LABEL[e.eventType]}</Badge></td><td className="muted">{e.programme}</td><td><Pill status={e.acquisitionStatus} /></td></tr>)}</tbody></table></div></div>}
      </>}
      {tab === 'monitoring' && <MonitoringEditor promo={d} profiles={profiles.data ?? []} onSaved={reloadAll} />}
      {tab === 'programmes' && (d.programmes.length === 0 ? <Empty>No programmes known for this promotion.</Empty> : <div className="panel"><table className="t"><thead><tr><th>Monitored</th><th>Programme</th><th>Kind</th></tr></thead><tbody>{d.programmes.map((g: any) => <tr key={g.id}><td><Monitor on={g.monitored} onClick={async () => { await act(() => put(`/programmes/${g.id}`, { monitored: !g.monitored })); reloadAll(); }} /></td><td>{g.name}</td><td className="muted">{g.kind}</td></tr>)}</tbody></table></div>)}
    </div>
    {edit && <EditPromotion promo={d} profiles={profiles.data ?? []} onClose={() => setEdit(false)} onSaved={() => { setEdit(false); reloadAll(); }} />}
    {rm && <Confirm title={`Remove ${d.name}?`} danger confirmLabel="Remove" onClose={() => setRm(false)} onConfirm={async () => { const r = await act(() => del(`/promotions/${id}`), 'Promotion removed'); if (r) nav('/promotions'); }}>Events and files are kept; nothing is deleted from disk or from Sonarr/Radarr. Monitoring stops.</Confirm>}
  </>;
}

function MonitoringEditor({ promo, profiles, onSaved }: { promo: any; profiles: any[]; onSaved: () => void }) {
  const [cfg, setCfg] = useState<any[]>(promo.monitoring); const act = useAction();
  useEffect(() => setCfg(promo.monitoring), [promo.monitoring]);
  const set = (ct: string, patch: any) => setCfg(cfg.map((c) => c.contentType === ct ? { ...c, ...patch } : c));
  return <div className="panel"><div className="panel-body">
    <Field label="Monitor events"><MonitorFromPicker value={promo.monitorFrom ?? null} onChange={async (v) => { const r = await act(() => put(`/promotions/${promo.id}`, { monitorFrom: v }), 'Monitoring window saved'); if (r) onSaved(); }} /></Field>
    <p className="muted small" style={{ marginTop: 0 }}>Each content type is monitored independently. House shows never ride along with PPV monitoring.</p>
    <div className="table-wrap"><table className="t"><thead><tr><th>Monitor</th><th>Content</th><th>Scope</th><th>Profile</th><th>Acquisition owner</th></tr></thead><tbody>
      {cfg.map((c) => <tr key={c.contentType}><td><Switch checked={c.enabled} onChange={(v) => set(c.contentType, { enabled: v })} /></td><td><b>{CONTENT_LABEL[c.contentType]}</b></td>
        <td><select value={c.scope} onChange={(e) => set(c.contentType, { scope: e.target.value })}><option value="all">All</option><option value="selected">Selected programmes only</option></select>
          {c.scope === 'selected' && <Chips value={c.selected} onChange={(v) => set(c.contentType, { selected: v })} placeholder="programme name, Enter" />}</td>
        <td><select value={c.profileId ?? ''} onChange={(e) => set(c.contentType, { profileId: e.target.value || null })}><option value="">Default</option>{profiles.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></td>
        <td><select value={c.acquisitionOwner ?? ''} onChange={(e) => set(c.contentType, { acquisitionOwner: e.target.value || null })}><option value="">Global default</option><option value="native">Wrestlarr (native)</option><option value="sonarr">Sonarr</option><option value="radarr">Radarr</option></select></td></tr>)}
    </tbody></table></div>
    <div style={{ marginTop: 12 }}><button className="btn primary" onClick={async () => { const r = await act(() => put(`/promotions/${promo.id}/monitoring`, cfg.map(({ contentType, enabled, scope, selected, profileId, acquisitionOwner }) => ({ contentType, enabled, scope, selected, profileId, acquisitionOwner }))), 'Monitoring saved'); if (r) onSaved(); }}>Save monitoring</button></div>
  </div></div>;
}

function EditPromotion({ promo, profiles, onClose, onSaved }: { promo: any; profiles: any[]; onClose: () => void; onSaved: () => void }) {
  const [f, setF] = useState({ name: promo.name, description: promo.description ?? '', country: promo.country ?? '', website: promo.website ?? '', logoUrl: promo.logoUrl ?? '', profileId: promo.profileId ?? '', acquisitionOwner: promo.acquisitionOwner ?? '', aliases: promo.aliases as string[] });
  const act = useAction();
  return <Modal title={`Edit ${promo.name}`} onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" onClick={async () => { const r = await act(() => put(`/promotions/${promo.id}`, { ...f, profileId: f.profileId || null, acquisitionOwner: f.acquisitionOwner || null }), 'Saved'); if (r) onSaved(); }}>Save</button></>}>
    <Field label="Name"><input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
    <div className="row2"><Field label="Country"><input value={f.country} onChange={(e) => setF({ ...f, country: e.target.value })} /></Field><Field label="Website"><input value={f.website} onChange={(e) => setF({ ...f, website: e.target.value })} /></Field></div>
    <Field label="Logo URL"><input value={f.logoUrl} onChange={(e) => setF({ ...f, logoUrl: e.target.value })} /></Field>
    <Field label="Aliases" help="Used when matching release names, e.g. WWF, WWE, New Japan."><Chips value={f.aliases} onChange={(v) => setF({ ...f, aliases: v })} /></Field>
    <div className="row2"><Field label="Default profile"><select value={f.profileId} onChange={(e) => setF({ ...f, profileId: e.target.value })}><option value="">Default</option>{profiles.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></Field>
      <Field label="Acquisition owner"><select value={f.acquisitionOwner} onChange={(e) => setF({ ...f, acquisitionOwner: e.target.value })}><option value="">Global default</option><option value="native">Wrestlarr</option><option value="sonarr">Sonarr</option><option value="radarr">Radarr</option></select></Field></div>
    <Field label="Description"><textarea value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} /></Field>
  </Modal>;
}
void Link;
