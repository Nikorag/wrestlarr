import { Link, useNavigate } from 'react-router-dom';
import { ago, fmtBytes, fmtDate, fmtEta, TYPE_LABEL } from '../api';
import { Badge, ErrorBox, Icon, Loading, Page, Pill, Poster, Progress, Section, Toolbar, ToolBtn, useApi } from '../components/ui';

export const HealthList = ({ items }: { items: any[] }) => <>{items.map((h, i) => <div key={i} className={`finding ${h.type === 'error' ? 'error' : h.type === 'warning' ? 'warning' : 'info'}`}><Icon n={h.type === 'ok' ? 'check' : h.type === 'error' ? 'warn' : h.type === 'warning' ? 'warn' : 'info'} /><div><b>{h.source}</b><small style={{ color: h.type === 'ok' ? '#8ee4a5' : undefined }}>{h.message}</small></div></div>)}</>;

export default function Dashboard() {
  const d = useApi<any>('/dashboard', { poll: 10000 });
  const health = useApi<any[]>('/system/health');
  const nav = useNavigate();
  if (d.error) return <Page title="Dashboard"><ErrorBox error={d.error} /></Page>;
  if (!d.data) return <Loading />;
  const s = d.data.statistics;
  const problems = (health.data ?? []).filter((h) => h.type !== 'ok');
  const tiles: [string, string | number][] = [['Monitored promotions', s.monitoredPromotions], ['Upcoming events', s.upcomingEvents], ['Acquired', s.acquiredEvents], ['Missing', s.missingEvents], ['Active downloads', s.activeDownloads], ['Failed', s.failedAcquisitions], ['Library size', `${fmtBytes(s.librarySizeBytes)} · ${s.libraryFiles} files`], ['Free space', fmtBytes(s.freeSpaceBytes)]];
  return <Page title="Dashboard" toolbar={<Toolbar><ToolBtn icon="refresh" label="Refresh" onClick={() => { void d.reload(); void health.reload(); }} /></Toolbar>}>
    {problems.length > 0 && <div className="alert warn"><b>Health:</b> {problems.slice(0, 3).map((p) => `${p.source}: ${p.message}`).join(' · ')}{problems.length > 3 ? ` (+${problems.length - 3} more)` : ''} <Link to="/system/status">Details</Link></div>}
    <div className="tiles">{tiles.map(([l, v]) => <div className="tile" key={l}><b>{v}</b><span>{l}</span></div>)}</div>
    <Section title="Upcoming events">
      {d.data.upcoming.length === 0 ? <div className="empty">No upcoming events. <Link to="/add">Add a promotion</Link> to start discovering events.</div> :
        <div className="strip">{d.data.upcoming.map((e: any) => <div key={e.id} className="card" onClick={() => nav(`/events/${e.id}`)}><Poster name={e.name} url={e.posterUrl} sub={e.promotion?.name} /><div className="meta"><b title={e.name}>{e.name}</b><span className="muted">{e.dateConfirmed ? fmtDate(e.date) : `~ ${fmtDate(e.date)}`}</span><div>{<Badge>{TYPE_LABEL[e.eventType]}</Badge>}</div><Pill status={e.acquisitionStatus} /></div></div>)}</div>}
    </Section>
    <div className="cols">
      <div>
        <Section title="Active downloads" actions={<Link to="/activity/queue">Queue</Link>}>
          {d.data.downloads.length === 0 ? <div className="empty">Nothing downloading.</div> : <div className="table-wrap"><table className="t"><tbody>{d.data.downloads.map((x: any) => <tr key={x.id}><td className="trunc">{x.eventId ? <Link to={`/events/${x.eventId}`}>{x.eventName ?? x.title}</Link> : x.title}<div className="muted small">{x.clientName}</div></td><td><Progress value={x.progress} tone={x.state === 'import-failed' ? 'red' : 'blue'} /></td><td className="muted nowrap small">{x.state} · {fmtEta(x.eta)}</td></tr>)}</tbody></table></div>}
        </Section>
        <Section title="Recently acquired">
          {d.data.recentlyAcquired.length === 0 ? <div className="empty">Nothing acquired yet.</div> : <div className="table-wrap"><table className="t"><thead><tr><th>Event</th><th>Quality</th><th>Size</th><th>Acquired</th></tr></thead><tbody>{d.data.recentlyAcquired.map((r: any) => <tr key={r.fileId}><td><Link to={`/events/${r.eventId}`}>{r.name}</Link><div className="muted small">{r.promotion}</div></td><td>{r.quality || '—'}</td><td>{fmtBytes(r.size)}</td><td className="muted">{ago(r.importedAt)}</td></tr>)}</tbody></table></div>}
        </Section>
        <Section title="Activity" actions={<Link to="/activity/history">History</Link>}>
          {d.data.activity.map((a: any) => <div key={a.id} className={`finding ${a.level === 'error' ? 'error' : a.level === 'warn' ? 'warning' : 'info'}`}><Icon n={a.level === 'info' ? 'info' : 'warn'} /><div>{a.entity_type === 'event' && a.entity_id ? <Link to={`/events/${a.entity_id}`}>{a.message}</Link> : a.message}<small>{ago(a.ts)} · {a.type}</small></div></div>)}
        </Section>
      </div>
      <div>
        <Section title={`Wanted${d.data.wanted.attention ? ` · ${d.data.wanted.attention} need attention` : ''}`} actions={<Link to="/wanted/missing">All</Link>}>
          {d.data.wanted.records.length === 0 ? <div className="empty">Nothing wanted. 🎉</div> : d.data.wanted.records.map((w: any) => <div key={w.eventId} className="finding info"><Pill status={w.acquisitionStatus} /><div><Link to={`/events/${w.eventId}`}>{w.name}</Link>{w.needsAttention && <Badge tone="red">attention</Badge>}<small>{w.promotion} · {fmtDate(w.date)}{w.lastAttempt ? ` · ${w.lastAttempt.message ?? w.lastAttempt.status}` : ''}</small></div></div>)}
        </Section>
        {health.data && <Section title="Health"><HealthList items={health.data} /></Section>}
      </div>
    </div>
  </Page>;
}
