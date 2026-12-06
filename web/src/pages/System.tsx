import { useState } from 'react';
import { ago, fmtBytes, fmtDateTime, post, qs } from '../api';
import { Badge, ErrorBox, Icon, Loading, Page, Pill, Section, Toolbar, ToolBtn, useAction, useApi, useToast } from '../components/ui';
import { HealthList } from './Dashboard';

export function StatusPage() {
  const st = useApi<any>('/system/status'); const health = useApi<any[]>('/system/health', { poll: 30000 }); const roots = useApi<any[]>('/rootfolders');
  return <Page title="Status" toolbar={<Toolbar><ToolBtn icon="refresh" label="Re-check" onClick={() => { void health.reload(); void roots.reload(); }} /></Toolbar>}>
    <Section title="Health">{health.error ? <ErrorBox error={health.error} /> : !health.data ? <Loading /> : <HealthList items={health.data} />}</Section>
    <div className="cols">
      <Section title="About">{st.error ? <ErrorBox error={st.error} /> : !st.data ? <Loading /> : <dl className="kv"><dt>Application</dt><dd>{st.data.appName} {st.data.version}</dd><dt>API</dt><dd>{st.data.apiVersion}</dd><dt>Runtime</dt><dd>{st.data.runtime}</dd><dt>Database</dt><dd>{st.data.database}</dd><dt>Mode</dt><dd>{st.data.mode}</dd><dt>URL base</dt><dd>{st.data.urlBase || '/'}</dd><dt>Started</dt><dd>{fmtDateTime(st.data.startTime)}</dd></dl>}</Section>
      <Section title="Disk space">{!roots.data ? <Loading /> : roots.data.length === 0 ? <span className="muted">No root folders.</span> : roots.data.map((r) => <div key={r.id} style={{ marginBottom: 8 }}><div className="small">{r.path} {!r.accessible && <Badge tone="red">not accessible</Badge>}</div><div className="muted small">{fmtBytes(r.freeSpace)} free of {fmtBytes(r.totalSpace)}</div></div>)}</Section>
    </div>
  </Page>;
}

const KIND: Record<string, string> = { 'Download monitor': 'sync-downloads', 'Automatic search': 'auto-search', 'Upgrade search': 'upgrade-search', 'Status refresh': 'refresh-statuses', 'External sync': 'sync-external', 'File check': 'check-files', 'Upcoming notices': 'notify-upcoming', Cleanup: 'cleanup' };
const jobTone = (s: string) => s === 'succeeded' || s === 'done' ? 'acquired' : s === 'dead' || s === 'failed' ? 'failed' : s === 'running' ? 'downloading' : 'upcoming';

export function TasksPage() {
  const j = useApi<any>('/system/jobs', { poll: 5000 }); const act = useAction(); const { push } = useToast();
  const run = async (kind: string) => { const r = await act(() => post(`/system/jobs/${kind}`)); if (r !== undefined) { push('ok', 'Queued'); void j.reload(); } };
  return <Page title="Tasks" toolbar={<Toolbar><ToolBtn icon="refresh" label="Refresh" onClick={() => void j.reload()} /></Toolbar>}>
    {j.error ? <ErrorBox error={j.error} /> : !j.data ? <Loading /> : <>
      <div className="inline" style={{ marginBottom: 12 }}>{Object.entries(j.data.counts).map(([k, v]) => <Badge key={k} tone={k === 'dead' ? 'red' : ''}>{k}: {v as number}</Badge>)}</div>
      <Section title="Scheduled tasks"><div className="table-wrap"><table className="t"><thead><tr><th>Name</th><th>Interval</th><th>Last queued</th><th>Last success</th><th /></tr></thead><tbody>{j.data.schedule.map((t: any) => <tr key={t.name}><td><b>{t.name}</b></td><td>{t.interval_seconds >= 3600 ? `${+(t.interval_seconds / 3600).toFixed(1)} h` : t.interval_seconds >= 60 ? `${Math.round(t.interval_seconds / 60)} min` : `${t.interval_seconds} s`}</td><td className="muted">{ago(t.last_enqueued_at)}</td><td className="muted">{ago(t.last_success_at)}</td><td>{KIND[t.name] && <button className="btn sm" onClick={() => run(KIND[t.name])}><Icon n="play" size={13} /> Run now</button>}</td></tr>)}</tbody></table></div></Section>
      <Section title="Recent jobs"><div className="table-wrap"><table className="t"><thead><tr><th>#</th><th>Job</th><th>Status</th><th>Attempts</th><th>Finished</th><th>Error</th></tr></thead><tbody>{j.data.recent.map((r: any) => <tr key={r.id}><td className="muted">{r.id}</td><td>{r.kind}</td><td><Pill status={jobTone(r.status)}>{r.status}</Pill></td><td>{r.attempts}/{r.max_attempts}</td><td className="muted">{ago(r.finished_at ?? r.run_at)}</td><td className="small" style={{ color: '#ff9b9d', maxWidth: 360 }}>{r.last_error}</td></tr>)}</tbody></table></div></Section></>}
  </Page>;
}

/** The server exposes its audit trail (activity log) over the API, not raw process logs; this page shows that trail. */
export function LogsPage() {
  const [level, setLevel] = useState('warn'); const [page, setPage] = useState(0); const size = 100;
  const h = useApi<any>(`/history${qs({ limit: size, offset: page * size, level })}`, { poll: 10000 });
  return <Page title="Logs">
    <p className="muted small">Showing the activity log. Process logs (JSON lines) are written to the container's stdout — use <code>docker logs</code>.</p>
    <div className="filters"><select value={level} onChange={(e) => { setLevel(e.target.value); setPage(0); }}><option value="">All levels</option><option value="warn">Warnings</option><option value="error">Errors</option><option value="info">Info</option></select></div>
    {h.error ? <ErrorBox error={h.error} /> : !h.data ? <Loading /> : <><div className="panel"><div className="table-wrap"><table className="t"><thead><tr><th>Time</th><th>Level</th><th>Type</th><th>Message</th></tr></thead><tbody>{h.data.records.map((a: any) => <tr key={a.id}><td className="nowrap muted">{fmtDateTime(a.ts)}</td><td><Badge tone={a.level === 'error' ? 'red' : a.level === 'warn' ? 'gold' : ''}>{a.level}</Badge></td><td className="muted nowrap">{a.type}</td><td style={{ wordBreak: 'break-word' }}>{a.message}</td></tr>)}</tbody></table></div></div>
      <div className="pagination"><button className="btn" disabled={!page} onClick={() => setPage(page - 1)}>Previous</button><span className="muted">{h.data.total} entries</span><button className="btn" disabled={(page + 1) * size >= h.data.total} onClick={() => setPage(page + 1)}>Next</button></div></>}
  </Page>;
}
