import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { TYPE_LABEL, ago, del, fmtBytes, fmtDate, fmtDateTime, fmtEta, get, post, put } from '../api';
import { Badge, Check, Confirm, Empty, ErrorBox, Field, Icon, Loading, Modal, Monitor, Page, Pill, Poster, Progress, Section, Tabs, Toolbar, ToolBtn, ToolSep, Chips, useAction, useApi, useToast } from '../components/ui';

const ageStr = (h?: number | null) => h == null ? '—' : h < 48 ? `${Math.round(h)}h` : `${Math.round(h / 24)}d`;

export default function EventDetail() {
  const { id } = useParams(); const nav = useNavigate(); const act = useAction(); const { push } = useToast();
  const ev = useApi<any>(`/events/${id}`);
  const dls = useApi<any[]>(`/downloads?eventId=${id}`, { poll: 4000 });
  const profiles = useApi<any[]>('/profiles'); const apps = useApi<any[]>('/externalapps');
  const [tab, setTab] = useState('overview'); const [modal, setModal] = useState<'' | 'edit' | 'import' | 'link'>(''); const [busy, setBusy] = useState('');
  const [searchReq, setSearchReq] = useState(0);
  const status = ev.data?.acquisitionStatus;
  useEffect(() => { if (!['downloading', 'importing', 'searching'].includes(status)) return; const t = setInterval(() => void ev.reload(), 4000); return () => clearInterval(t); }, [status]); // eslint-disable-line
  if (ev.error) return <Page><ErrorBox error={ev.error} /></Page>;
  if (!ev.data) return <Loading />;
  const e = ev.data;
  const reload = () => { void ev.reload(); void dls.reload(); };
  const call = async (key: string, fn: () => Promise<any>, ok?: string | ((r: any) => string)) => { setBusy(key); const r = await act(fn); setBusy(''); if (r !== undefined) { reload(); if (ok) push('ok', typeof ok === 'string' ? ok : ok(r)); } return r; };
  const owned = e.acquisitionOwner ?? 'default';
  const active = (dls.data ?? []).filter((d) => ['queued', 'downloading', 'paused', 'completed', 'importing', 'import-failed'].includes(d.state));
  return <>
    <Toolbar>
      <ToolBtn icon="search" label="Automatic search" disabled={!!busy} onClick={() => call('auto', () => post(`/events/${id}/auto-search`), (r) => `Search finished: ${r.outcome}${r.detail ? ` (${r.detail})` : ''}`)} />
      <ToolBtn icon="list" label="Interactive search" onClick={() => { setTab('releases'); setSearchReq((n) => n + 1); }} />
      <ToolBtn icon="import" label="Manual import" onClick={() => setModal('import')} />
      <ToolBtn icon="link" label="Link / hand off" onClick={() => setModal('link')} />
      <ToolSep />
      <ToolBtn icon="bookmark" label={e.monitored ? 'Unmonitor' : 'Monitor'} active={e.monitored} onClick={() => call('mon', () => put(`/events/${id}`, { monitored: !e.monitored }))} />
      <ToolBtn icon="edit" label="Edit" onClick={() => setModal('edit')} />
      <ToolBtn icon="refresh" label="Refresh" disabled={!!busy} onClick={() => call('ref', () => post(`/events/${id}/refresh`), 'Metadata refreshed')} />
      <ToolSep />
      {['ignored', 'not-wanted'].includes(status)
        ? <ToolBtn icon="play" label="Restore" onClick={() => call('r', () => post(`/events/${id}/restore`), 'Restored')} />
        : <><ToolBtn icon="ignore" label="Ignore" onClick={() => call('i', () => post(`/events/${id}/ignore`), 'Marked ignored')} />
          {['downloading', 'importing', 'searching', 'handed-off'].includes(status) && <ToolBtn icon="x" label="Cancel" danger onClick={() => call('c', () => post(`/events/${id}/cancel`), 'Acquisition cancelled')} />}</>}
    </Toolbar>
    <div className="hero">
      <div className="poster"><Poster name={e.name} url={e.posterUrl} sub={e.promotion?.name} /></div>
      <div className="hero-info">
        <div className="muted small">{e.promotion && <Link to={`/promotions/${e.promotion.id}`}>{e.promotion.name}</Link>}{e.programme && <> · {e.programme}</>}</div>
        <h1>{e.name}</h1>
        <div className="inline"><Pill status={e.acquisitionStatus} /><Badge>{TYPE_LABEL[e.eventType]}</Badge>{e.status !== 'scheduled' && <Badge tone={e.status === 'cancelled' ? 'red' : 'gold'}>{e.status}</Badge>}{!e.monitored && <Badge>unmonitored</Badge>}<Badge>owner: {owned}</Badge></div>
        <div className="facts">
          <span><Icon n="calendar" size={14} /> {e.date ? fmtDate(e.date) : 'Date TBC'}{e.date && !e.dateConfirmed ? ` (${e.datePrecision})` : ''}{e.time ? ` · ${e.time}` : ''}</span>
          {(e.venue || e.city) && <span>{[e.venue, e.city, e.country].filter(Boolean).join(', ')}</span>}
          {e.expectedAvailability && !e.fileCount && <span title="Earliest automatic search">Searchable from {fmtDateTime(e.expectedAvailability)}</span>}
          {e.lastSearchedAt && <span>Last searched {ago(e.lastSearchedAt)}</span>}
          <span>{e.fileCount} file{e.fileCount === 1 ? '' : 's'}</span>
        </div>
        {e.description && <div className="desc">{e.description}</div>}
      </div>
    </div>
    <div className="page">
      {active.length > 0 && <Section title="Active download">{active.map((d) => <div key={d.id} style={{ marginBottom: 8 }}><div className="trunc small">{d.title}</div><div className="inline"><div style={{ flex: 1, minWidth: 140 }}><Progress value={d.progress} tone={d.state === 'import-failed' ? 'red' : 'blue'} /></div><span className="muted small">{d.state} · {d.clientName} · {fmtEta(d.eta)}</span>
        {d.state === 'import-failed' && <button className="btn sm" onClick={() => call('imp', () => post(`/downloads/${d.id}/import`), 'Import retried')}>Retry import</button>}
        {d.state === 'downloading' && <button className="btn sm" onClick={() => call('p', () => post(`/downloads/${d.id}/pause`))}>Pause</button>}{d.state === 'paused' && <button className="btn sm" onClick={() => call('p', () => post(`/downloads/${d.id}/resume`))}>Resume</button>}</div>{d.error && <div className="small" style={{ color: '#ff9b9d' }}>{d.error}</div>}</div>)}</Section>}
      <Tabs tabs={[['overview', 'Overview'], ['releases', 'Releases'], ['diagnostics', 'Diagnostics'], ['history', 'History']]} value={tab} onChange={setTab} />
      {tab === 'overview' && <Overview e={e} onChange={reload} />}
      {tab === 'releases' && <Releases eventId={e.id} searchReq={searchReq} onGrabbed={() => { reload(); setTab('overview'); }} />}
      {tab === 'diagnostics' && <Diagnostics eventId={e.id} />}
      {tab === 'history' && <HistoryTab eventId={e.id} />}
    </div>
    {modal === 'edit' && <EditEvent e={e} profiles={profiles.data ?? []} onClose={() => setModal('')} onSaved={() => { setModal(''); reload(); }} />}
    {modal === 'import' && <ImportModal e={e} onClose={() => setModal('')} onDone={() => { setModal(''); reload(); }} />}
    {modal === 'link' && <LinkModal e={e} apps={apps.data ?? []} onClose={() => setModal('')} onDone={reload} />}
    <span style={{ display: 'none' }}>{nav.length}</span>
  </>;
}

/* ------------------------------------------------------------------ overview */
function Overview({ e, onChange }: { e: any; onChange: () => void }) {
  const files = useApi<any[]>(`/events/${e.id}/files`); const act = useAction(); const [rm, setRm] = useState<any>(null);
  return <div className="cols">
    <div>
      <Section title="Files">
        {!files.data ? <Loading /> : files.data.length === 0 ? <Empty>No files in the library yet.</Empty> : <div className="table-wrap"><table className="t"><thead><tr><th>File</th><th>Quality</th><th>Size</th><th>Mode</th><th /></tr></thead><tbody>{files.data.map((f) => <tr key={f.id}><td style={{ maxWidth: 380, wordBreak: 'break-all' }}>{f.relativePath ?? f.path}{f.part ? <Badge>part {f.part}</Badge> : null}{f.missing && <Badge tone="red">missing on disk</Badge>}</td><td>{[f.resolution && `${f.resolution}p`, f.source, f.codec, f.releaseGroup].filter(Boolean).join(' · ') || '—'}</td><td>{fmtBytes(f.size)}</td><td className="muted">{f.importMode}</td><td><button className="btn sm danger" onClick={() => setRm(f)}>Remove</button></td></tr>)}</tbody></table></div>}
      </Section>
      {e.parts?.length > 0 && <Section title="Parts">{e.parts.map((p: any) => <div key={p.partNumber}>Part {p.partNumber}{p.name ? ` – ${p.name}` : ''}{p.date ? ` (${fmtDate(p.date)})` : ''}</div>)}</Section>}
      <Section title="Linked applications">
        {e.externalMappings.length === 0 ? <Empty>Not linked to Sonarr or Radarr.</Empty> : e.externalMappings.map((m: any) => <div key={m.id} className="inline" style={{ marginBottom: 6 }}><Badge tone="gold">{m.applicationKind}</Badge><span>{m.externalTitle ?? `${m.externalType} ${m.externalId}`}</span><Pill status={m.status === 'has-file' || m.status === 'synced' ? 'acquired' : m.status === 'error' ? 'failed' : 'handed-off'}>{m.status}</Pill><span className="muted small">synced {ago(m.lastSyncedAt)}</span><button className="btn sm" onClick={async () => { if (await act(() => del(`/links/${m.id}`), 'Unlinked')) onChange(); }}>Unlink</button></div>)}
      </Section>
    </div>
    <div>
      <Section title="Details"><dl className="kv">
        <dt>Type</dt><dd>{TYPE_LABEL[e.eventType]}</dd><dt>Status</dt><dd>{e.status}</dd><dt>Broadcast</dt><dd>{e.broadcastStatus ?? '—'}</dd>
        {e.endDate && <><dt>Ends</dt><dd>{fmtDate(e.endDate)}</dd></>}{e.seriesKey && <><dt>Series</dt><dd>{e.seriesKey}</dd></>}{e.season != null && <><dt>Season/Ep</dt><dd>{e.season}{e.episodeNumber != null ? ` / ${e.episodeNumber}` : ''}</dd></>}
        <dt>Aliases</dt><dd>{e.aliases.length ? e.aliases.map((a: any) => <Badge key={a.alias + a.kind}>{a.alias}</Badge>) : '—'}</dd>
        <dt>Sources</dt><dd>{e.externalIds.length ? e.externalIds.map((x: any) => <Badge key={x.provider}>{x.provider}</Badge>) : 'manual'}</dd>
        <dt>Updated</dt><dd>{ago(e.updatedAt)}</dd>
        {e.lockedFields.length > 0 && <><dt>Locked</dt><dd>{e.lockedFields.map((f: string) => <Badge key={f} tone="gold"><span title="Manually edited; metadata refresh will not overwrite. Click to unlock." style={{ cursor: 'pointer' }} onClick={async () => { if (await act(() => post(`/events/${e.id}/unlock`, { field: f }), 'Unlocked')) onChange(); }}>{f.replace(/_/g, ' ')} ✕</span></Badge>)}</dd></>}
      </dl></Section>
    </div>
    {rm && <Confirm title="Remove file?" danger confirmLabel="Remove" onClose={() => setRm(null)} onConfirm={async () => { const r = await act(() => del(`/mediafiles/${rm.id}?deleteFromDisk=${rm.__disk ? 'true' : 'false'}`), 'File removed'); if (r) { void files.reload(); onChange(); } }}>
      <p className="small" style={{ wordBreak: 'break-all' }}>{rm.path}</p><Check checked={!!rm.__disk} onChange={(v) => setRm({ ...rm, __disk: v })}>Also delete the file from disk</Check></Confirm>}
  </div>;
}

/* ------------------------------------------------------------------ releases */
function Releases({ eventId, searchReq, onGrabbed }: { eventId: string; searchReq: number; onGrabbed: () => void }) {
  const q = useApi<{ queries: string[] }>(`/events/${eventId}/queries`);
  const [queries, setQueries] = useState<string[] | null>(null); const [res, setRes] = useState<any>(null); const [busy, setBusy] = useState(false); const [err, setErr] = useState<any>(null);
  const [show, setShow] = useState<'all' | 'ok'>('all'); const [insp, setInsp] = useState<any>(null); const [custom, setCustom] = useState('');
  const act = useAction(); const { push } = useToast();
  const qs = queries ?? q.data?.queries ?? [];
  const run = async (list = qs) => { setBusy(true); setErr(null); try { setRes(await post(`/events/${eventId}/search`, { queries: list })); } catch (e: any) { setErr(e); setRes(e.detail?.sources ? { sources: e.detail.sources, results: [], queries: list } : null); } setBusy(false); };
  useEffect(() => { if (searchReq > 0 && q.data) void run(q.data.queries); }, [searchReq, q.data]); // eslint-disable-line
  const grab = async (r: any, force = false) => { const g = await act(() => post(`/events/${eventId}/grab`, { releaseId: r.id, forceMatch: force || undefined }), 'Sent to download client'); if (g) { setInsp(null); onGrabbed(); } void push; };
  const rows: any[] = (res?.results ?? []).filter((r: any) => show === 'all' || r.acceptable);
  return <>
    <Section title="Search queries" actions={<button className="btn primary sm" disabled={busy || !qs.length} onClick={() => run()}>{busy ? 'Searching…' : 'Search'}</button>}>
      <p className="muted small" style={{ marginTop: 0 }}>Every query is sent to all enabled indexers through Prowlarr. Add alternates such as roman numerals, abbreviations or the date.</p>
      <Chips value={qs} onChange={setQueries} placeholder="add a query, press Enter" />
      <div className="inline" style={{ marginTop: 8 }}><input style={{ flex: 1, minWidth: 180 }} placeholder="Custom search…" value={custom} onChange={(e) => setCustom(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && custom.trim()) { const l = [...qs, custom.trim()]; setQueries(l); setCustom(''); void run(l); } }} /></div>
    </Section>
    {busy && <div className="muted small" style={{ marginBottom: 8 }}>Searching your indexers… the search is limited to 45 seconds; queries run a few at a time.</div>}
    {res?.sources?.some((s: any) => s.error) && !err && <div className="alert err"><b>Some searches failed</b><ul style={{ margin: '6px 0 0' }}>{res.sources.filter((s: any) => s.error).map((s: any, i: number) => <li key={i}>“{s.query}”: {s.error}</li>)}</ul></div>}
    {err && <div className="alert err"><b>{err.message}</b>{err.detail?.sources && <ul style={{ margin: '6px 0 0' }}>{err.detail.sources.map((s: any, i: number) => <li key={i}>{s.source}: {s.error ?? `${s.count} results`}</li>)}</ul>}</div>}
    {res && <>
      <div className="muted small" style={{ marginBottom: 8 }}>Profile: <b>{res.profile?.name}</b> ({res.profile?.source}) · {res.sources?.map((s: any) => `${s.query}: ${s.error ? 'failed' : s.count}${s.ms != null ? ` (${(s.ms / 1000).toFixed(1)}s)` : ''}`).join(' · ')}</div>
      <div className="filters"><select value={show} onChange={(e) => setShow(e.target.value as any)}><option value="all">Show all ({res.results.length})</option><option value="ok">Acceptable only ({res.results.filter((r: any) => r.acceptable).length})</option></select></div>
      {rows.length === 0 ? <Empty>{res.results.length ? 'No acceptable releases. Switch to “Show all” to see why each was rejected.' : 'No releases found. The release may not be out yet, or try alternate queries.'}</Empty> :
        <div className="panel"><div className="table-wrap"><table className="t"><thead><tr><th>Release</th><th>Indexer</th><th>Age</th><th>Size</th><th>Peers</th><th>Quality</th><th>Match</th><th /></tr></thead><tbody>
          {rows.map((r: any) => <tr key={r.id} className={`release-row ${r.acceptable ? '' : 'rej-all'}`}>
            <td style={{ maxWidth: 420, wordBreak: 'break-all' }}><a href="#" onClick={(x) => { x.preventDefault(); setInsp(r); }}>{r.title}</a><div>{r.protocol === 'usenet' ? <Badge>usenet</Badge> : null}{r.autoGrabbable && <Badge tone="green">best</Badge>}{r.betterMatch && <Badge tone="gold">better match: {r.betterMatch.eventName}</Badge>}{r.rejections.map((x: any) => <Badge key={x.code} tone="red">{x.code.replace(/_/g, ' ')}</Badge>)}</div></td>
            <td className="nowrap">{r.indexer}</td><td className="nowrap">{ageStr(r.ageHours)}</td><td className="nowrap">{fmtBytes(r.size)}</td><td className="nowrap">{r.protocol === 'torrent' ? `${r.seeders ?? '?'} / ${r.leechers ?? '?'}` : '—'}</td><td className="nowrap">{r.quality || '—'}</td>
            <td><div className="conf"><Progress value={r.match.confidence} tone={r.match.decision === 'auto' ? 'green' : r.match.decision === 'ambiguous' ? 'orange' : 'red'} /></div><small className="muted">{r.match.decision}</small></td>
            <td className="nowrap"><button className="btn sm" title="Inspect" onClick={() => setInsp(r)}><Icon n="info" size={14} /></button> <button className={`btn sm ${r.acceptable ? 'primary' : ''}`} disabled={!r.downloadable} title={r.downloadable ? 'Download' : 'No download link'} onClick={() => r.acceptable ? grab(r) : setInsp(r)}><Icon n="download" size={14} /></button></td></tr>)}</tbody></table></div></div>}
    </>}
    {insp && <Inspector r={insp} onClose={() => setInsp(null)} onGrab={grab} />}
  </>;
}

function Inspector({ r, onClose, onGrab }: { r: any; onClose: () => void; onGrab: (r: any, force: boolean) => void }) {
  const p = r.parsed ?? {};
  return <Modal title="Release inspector" wide onClose={onClose} footer={<><button className="btn" onClick={onClose}>Close</button>{r.infoUrl && <a className="btn" href={r.infoUrl} target="_blank" rel="noreferrer noopener">Open info page</a>}<button className={`btn ${r.acceptable ? 'primary' : 'danger'}`} disabled={!r.downloadable} onClick={() => onGrab(r, !r.acceptable || r.match.decision !== 'auto')}>{r.acceptable ? 'Download' : 'Download anyway'}</button></>}>
    <p style={{ wordBreak: 'break-all', marginTop: 0 }}><code>{r.title}</code></p>
    <div className="row2">
      <div><h4>Parsed</h4><dl className="kv"><dt>Clean title</dt><dd>{p.cleanTitle}</dd><dt>Date</dt><dd>{p.date ?? '—'}</dd><dt>Year</dt><dd>{p.year ?? '—'}</dd><dt>Resolution</dt><dd>{p.resolution ?? '—'}</dd><dt>Source</dt><dd>{p.source ?? '—'}</dd><dt>Codec</dt><dd>{p.codec ?? '—'}</dd><dt>Group</dt><dd>{p.group ?? '—'}</dd><dt>Languages</dt><dd>{(p.languages ?? []).join(', ') || '—'}</dd><dt>Numbers</dt><dd>{(p.numbers ?? []).join(', ') || '—'}</dd><dt>Part</dt><dd>{p.part ?? '—'}</dd><dt>Flags</dt><dd>{[p.isProper && 'proper', p.isSample && 'sample'].filter(Boolean).join(', ') || '—'}</dd></dl></div>
      <div><h4>Release</h4><dl className="kv"><dt>Indexer</dt><dd>{r.indexer}</dd><dt>Protocol</dt><dd>{r.protocol}</dd><dt>Size</dt><dd>{fmtBytes(r.size)}</dd><dt>Seeders</dt><dd>{r.seeders ?? '—'}</dd><dt>Age</dt><dd>{ageStr(r.ageHours)}</dd><dt>Score</dt><dd>{r.score}</dd></dl></div>
    </div>
    <h4>Match — {Math.round(r.match.confidence * 100)}% ({r.match.decision})</h4>
    {r.match.signals.map((s: any) => <div className="sigrow" key={s.name}><b>{s.name}</b><Progress value={s.value} tone={s.value >= 0.8 ? 'green' : s.value >= 0.4 ? 'orange' : 'red'} /><span className="muted small">weight {s.weight} · {s.note}</span></div>)}
    {r.match.vetoes.length > 0 && r.match.vetoes.map((v: string) => <div key={v} className="rej">Veto: {v}</div>)}
    {r.betterMatch && <div className="rej warn">This release matches <b>{r.betterMatch.eventName}</b> better ({Math.round(r.betterMatch.confidence * 100)}%).</div>}
    <h4>Decision</h4>
    {r.rejections.length === 0 ? <div className="finding info"><Icon n="check" /><div>Passes the quality profile and matching rules.</div></div> : r.rejections.map((x: any, i: number) => <div key={i} className="rej"><b>{x.code.replace(/_/g, ' ')}</b>: {x.message}{x.action && <small>{x.action}</small>}</div>)}
  </Modal>;
}

/* ------------------------------------------------------------------ diagnostics + history */
function Diagnostics({ eventId }: { eventId: string }) {
  const [live, setLive] = useState(false); const d = useApi<any>(`/events/${eventId}/diagnose${live ? '?live=true' : ''}`);
  return <>
    <div className="inline" style={{ marginBottom: 10 }}><button className="btn" onClick={() => (live ? void d.reload() : setLive(true))}><Icon n="refresh" size={14} /> {live ? 'Re-run live checks' : 'Run live connectivity checks'}</button>{d.data?.nextSearchAt && <span className="muted small">Next automatic search: {fmtDateTime(d.data.nextSearchAt)}</span>}</div>
    {d.error ? <ErrorBox error={d.error} /> : !d.data ? <Loading /> : <>
      <Section title="Why isn't this acquired?">{d.data.findings.map((f: any, i: number) => <div key={i} className={`finding ${f.severity}`}><Icon n={f.severity === 'info' ? 'info' : 'warn'} /><div>{f.message}{f.action && <small>→ {f.action}</small>}</div></div>)}</Section>
      <div className="muted small" style={{ marginBottom: 10 }}>Owner: <b>{d.data.owner}</b> · Profile: <b>{d.data.profile.name}</b> ({d.data.profile.source})</div>
      <Section title="Recent attempts">{d.data.recentAttempts.length === 0 ? <Empty>No attempts yet.</Empty> : <Attempts list={d.data.recentAttempts} />}</Section></>}
  </>;
}
function Attempts({ list }: { list: any[] }) {
  return <ul className="timeline">{list.map((a) => <li key={a.id} className={a.status === 'failed' || a.status === 'rejected' ? 'bad' : a.status === 'grabbed' || a.status === 'success' || a.status === 'imported' ? 'ok' : 'warn'}><b>{a.kind}</b> · {a.status} <span className="muted small">· {ago(a.createdAt ?? a.created_at)}{a.owner ? ` · ${a.owner}` : ''}</span>{a.message && <div className="small">{a.message}</div>}{(a.rejections ?? []).map((x: any, i: number) => <div key={i} className="rej warn">{x.message}{x.action && <small>{x.action}</small>}</div>)}</li>)}</ul>;
}
function HistoryTab({ eventId }: { eventId: string }) {
  const h = useApi<any>(`/events/${eventId}/history`);
  if (h.error) return <ErrorBox error={h.error} />;
  if (!h.data) return <Loading />;
  return <div className="cols">
    <div><Section title="Acquisition attempts">{h.data.attempts.length ? <Attempts list={h.data.attempts} /> : <Empty>No attempts yet.</Empty>}</Section>
      <Section title="Downloads">{h.data.downloads.length === 0 ? <Empty>No downloads.</Empty> : <div className="table-wrap"><table className="t"><thead><tr><th>Release</th><th>Client</th><th>State</th><th>Added</th></tr></thead><tbody>{h.data.downloads.map((d: any) => <tr key={d.id}><td style={{ wordBreak: 'break-all' }}>{d.title}{d.error && <div className="small" style={{ color: '#ff9b9d' }}>{d.error}</div>}</td><td>{d.clientName}</td><td><Pill status={d.state === 'imported' ? 'acquired' : d.state === 'failed' || d.state === 'import-failed' ? 'failed' : 'downloading'}>{d.state}</Pill></td><td className="muted">{ago(d.addedAt)}</td></tr>)}</tbody></table></div>}</Section></div>
    <div><Section title="Activity">{h.data.activity.length === 0 ? <Empty>Nothing yet.</Empty> : h.data.activity.map((a: any) => <div key={a.id} className={`finding ${a.level === 'error' ? 'error' : a.level === 'warn' ? 'warning' : 'info'}`}><Icon n={a.level === 'info' ? 'info' : 'warn'} /><div>{a.message}<small>{fmtDateTime(a.ts)} · {a.type}</small></div></div>)}</Section></div>
  </div>;
}

/* ------------------------------------------------------------------ modals */
function EditEvent({ e, profiles, onClose, onSaved }: { e: any; profiles: any[]; onClose: () => void; onSaved: () => void }) {
  const [f, setF] = useState({ name: e.name, date: e.date ?? '', datePrecision: e.datePrecision ?? 'exact', time: e.time ?? '', venue: e.venue ?? '', city: e.city ?? '', country: e.country ?? '', eventType: e.eventType, status: e.status, posterUrl: e.posterUrl ?? '', description: e.description ?? '', profileId: e.profileId ?? '', acquisitionOwner: e.acquisitionOwner ?? '', aliases: e.aliases.filter((a: any) => a.kind !== 'historic').map((a: any) => a.alias) as string[] });
  const act = useAction(); const s = (k: string) => (ev: any) => setF({ ...f, [k]: ev.target.value });
  return <Modal title="Edit event" wide onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" onClick={async () => { const r = await act(() => put(`/events/${e.id}`, { ...f, profileId: f.profileId || null, acquisitionOwner: f.acquisitionOwner || null }), 'Event saved'); if (r) onSaved(); }}>Save</button></>}>
    <p className="muted small" style={{ marginTop: 0 }}>Fields you edit are locked so metadata refreshes won't overwrite them. Unlock them from the Details panel.</p>
    <Field label="Name"><input value={f.name} onChange={s('name')} /></Field>
    <div className="row3"><Field label="Date"><input type="date" value={f.date} onChange={s('date')} /></Field><Field label="Date precision"><select value={f.datePrecision} onChange={s('datePrecision')}><option value="exact">Exact</option><option value="month">Month only</option><option value="estimated">Estimated</option><option value="tbd">TBD</option></select></Field><Field label="Time"><input value={f.time} placeholder="HH:MM" onChange={s('time')} /></Field></div>
    <div className="row3"><Field label="Venue"><input value={f.venue} onChange={s('venue')} /></Field><Field label="City"><input value={f.city} onChange={s('city')} /></Field><Field label="Country"><input value={f.country} onChange={s('country')} /></Field></div>
    <div className="row3"><Field label="Type"><select value={f.eventType} onChange={s('eventType')}>{Object.entries(TYPE_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></Field>
      <Field label="Status"><select value={f.status} onChange={s('status')}>{['announced', 'scheduled', 'completed', 'postponed', 'cancelled'].map((x) => <option key={x}>{x}</option>)}</select></Field>
      <Field label="Acquisition owner"><select value={f.acquisitionOwner} onChange={s('acquisitionOwner')}><option value="">Inherit</option><option value="native">Wrestlarr</option><option value="sonarr">Sonarr</option><option value="radarr">Radarr</option></select></Field></div>
    <div className="row2"><Field label="Profile"><select value={f.profileId} onChange={s('profileId')}><option value="">Inherit</option>{profiles.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></Field><Field label="Poster URL"><input value={f.posterUrl} onChange={s('posterUrl')} /></Field></div>
    <Field label="Aliases" help="Alternate names used when matching releases (e.g. WM42, WrestleMania XLII)."><Chips value={f.aliases} onChange={(v) => setF({ ...f, aliases: v })} /></Field>
    <Field label="Description"><textarea value={f.description} onChange={s('description')} /></Field>
  </Modal>;
}

function ImportModal({ e, onClose, onDone }: { e: any; onClose: () => void; onDone: () => void }) {
  const [path, setPath] = useState(''); const [mode, setMode] = useState('hardlink'); const [replace, setReplace] = useState(false); const [part, setPart] = useState('');
  const [dir, setDir] = useState('/'); const b = useApi<any>(`/library/browse?path=${encodeURIComponent(dir)}`); const act = useAction(); const [busy, setBusy] = useState(false);
  return <Modal title={`Manual import – ${e.name}`} wide onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={!path || busy} onClick={async () => { setBusy(true); const r = await act(() => post(`/events/${e.id}/import`, { path, mode, replace, part: part ? Number(part) : undefined })); setBusy(false); if (r) { onDone(); } }}>Import</button></>}>
    <Field label="File or folder path (on the Wrestlarr host)"><input value={path} onChange={(x) => setPath(x.target.value)} placeholder="/downloads/WWE.WrestleMania.mkv" /></Field>
    <div className="row3"><Field label="Mode"><select value={mode} onChange={(x) => setMode(x.target.value)}><option value="hardlink">Hardlink (fallback copy)</option><option value="copy">Copy</option><option value="move">Move</option><option value="existing">Use in place</option></select></Field><Field label="Part (optional)"><input type="number" value={part} onChange={(x) => setPart(x.target.value)} /></Field><Field label=" "><Check checked={replace} onChange={setReplace}>Replace existing</Check></Field></div>
    <div className="panel"><div className="panel-head"><span className="mono-t">{b.data?.path ?? dir}</span><button className="btn sm" onClick={() => b.data?.parent && setDir(b.data.parent)} disabled={!b.data?.parent}>Up</button></div>
      <div style={{ maxHeight: 240, overflow: 'auto' }}>{b.error ? <div className="alert err">{b.error}</div> : b.data?.entries.map((x: any) => <div key={x.path} className="finding info" style={{ cursor: 'pointer', padding: '5px 10px', background: path === x.path ? '#3a3320' : undefined }} onClick={() => x.type === 'dir' ? setDir(x.path) : setPath(x.path)} onDoubleClick={() => x.type === 'dir' && setPath(x.path)}><Icon n={x.type === 'dir' ? 'folder' : 'list'} size={15} /><div>{x.name}{x.type === 'dir' && <small><a href="#" onClick={(ev) => { ev.preventDefault(); ev.stopPropagation(); setPath(x.path); }}>select this folder</a></small>}</div></div>)}</div></div>
  </Modal>;
}

function LinkModal({ e, apps, onClose, onDone }: { e: any; apps: any[]; onClose: () => void; onDone: () => void }) {
  const [appId, setAppId] = useState<number | ''>(apps[0]?.id ?? ''); const [term, setTerm] = useState(''); const [items, setItems] = useState<any[] | null>(null); const [busy, setBusy] = useState(false); const act = useAction();
  const find = async () => { if (appId === '') return; setBusy(true); const r = await act(() => get(`/events/${e.id}/links/suggest?appId=${appId}&term=${encodeURIComponent(term)}`)); setBusy(false); if (r) setItems(r); };
  useEffect(() => { if (appId !== '') void find(); }, [appId]); // eslint-disable-line
  return <Modal title="Link to Sonarr / Radarr" wide onClose={onClose} footer={<><button className="btn" onClick={onClose}>Close</button>{appId !== '' && <button className="btn" onClick={async () => { const r = await act(() => post(`/events/${e.id}/handoff`, { applicationId: appId })); if (r) { onDone(); onClose(); } }}>Hand off acquisition to this app</button>}</>}>
    {apps.length === 0 ? <Empty>No external applications configured. Add one under Settings → Integrations.</Empty> : <>
      <div className="inline" style={{ marginBottom: 10 }}><select value={appId} onChange={(x) => setAppId(Number(x.target.value))}>{apps.map((a) => <option key={a.id} value={a.id}>{a.name} ({a.kind})</option>)}</select><input style={{ flex: 1 }} placeholder="Filter library…" value={term} onChange={(x) => setTerm(x.target.value)} onKeyDown={(x) => x.key === 'Enter' && void find()} /><button className="btn" onClick={find} disabled={busy}>Search</button></div>
      {!items ? <Loading /> : items.length === 0 ? <Empty>No library items.</Empty> : <div className="table-wrap"><table className="t"><thead><tr><th>Title</th><th>Type</th><th>Has file</th><th>Match</th><th /></tr></thead><tbody>{items.map((i) => <tr key={`${i.externalType}${i.externalId}`}><td>{i.title}</td><td>{i.externalType}</td><td>{i.hasFile ? 'yes' : 'no'}</td><td>{Math.round(i.similarity * 100)}%</td><td><button className="btn sm primary" onClick={async () => { const r = await act(() => post(`/events/${e.id}/links`, { applicationId: appId, externalType: i.externalType, externalId: i.externalId, title: i.title, path: i.path }), 'Linked'); if (r) { onDone(); onClose(); } }}>Link</button></td></tr>)}</tbody></table></div>}</>}
  </Modal>;
}
void Monitor;
