import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { CONTENT_LABEL, CONTENT_TYPES, MASK, TYPE_LABEL, del, fmtBytes, get, post, put } from '../api';
import { Badge, Check, Chips, Confirm, Empty, ErrorBox, Field, Icon, Loading, Modal, Page, Pill, Section, Switch, Toolbar, ToolBtn, useAction, useApi, useToast } from '../components/ui';

type FieldDef = { name: string; label: string; type: 'text' | 'password' | 'number' | 'checkbox'; required?: boolean };

function FieldInputs({ fields, value, onChange }: { fields: FieldDef[]; value: Record<string, any>; onChange: (v: Record<string, any>) => void }) {
  return <>{fields.map((f) => f.type === 'checkbox'
    ? <Check key={f.name} checked={!!value[f.name]} onChange={(v) => onChange({ ...value, [f.name]: v })}>{f.label}</Check>
    : <Field key={f.name} label={`${f.label}${f.required ? ' *' : ''}`} help={f.type === 'password' && value[f.name] === MASK ? 'Saved. Leave as is to keep the current value.' : undefined}>
      <input type={f.type === 'password' ? 'password' : f.type === 'number' ? 'number' : 'text'} autoComplete="off" value={value[f.name] ?? ''} onChange={(e) => onChange({ ...value, [f.name]: f.type === 'number' ? Number(e.target.value) : e.target.value })} /></Field>)}</>;
}

function TestResult({ r }: { r: { ok: boolean; message?: string } | null }) {
  return r ? <div className={`alert ${r.ok ? 'info' : 'err'}`}>{r.ok ? '✓ ' : '✗ '}{r.message ?? (r.ok ? 'OK' : 'Failed')}</div> : null;
}

/* ------------------------------------------------------------------ media management */
export function MediaSettings() {
  const roots = useApi<any[]>('/rootfolders'); const naming = useApi<any>('/settings/naming'); const act = useAction(); const [add, setAdd] = useState(false);
  const [n, setN] = useState<any>(null); const [rm, setRm] = useState<any>(null); const [scan, setScan] = useState<any[] | null>(null); const [scanning, setScanning] = useState(false); const { push } = useToast();
  useEffect(() => { if (naming.data) setN(naming.data); }, [naming.data]);
  return <Page title="Media Management">
    <Section title="Root folders" actions={<button className="btn primary sm" onClick={() => setAdd(true)}>Add root folder</button>}>
      {roots.error ? <ErrorBox error={roots.error} /> : !roots.data ? <Loading /> : roots.data.length === 0 ? <Empty>No root folder. Add one so completed downloads can be imported.</Empty> :
        <div className="table-wrap"><table className="t"><thead><tr><th>Path</th><th>Free</th><th>Default</th><th>Enabled</th><th /></tr></thead><tbody>{roots.data.map((r) => <tr key={r.id}><td>{r.path} {!r.accessible && <Badge tone="red">not accessible</Badge>}</td><td>{fmtBytes(r.freeSpace)} / {fmtBytes(r.totalSpace)}</td>
          <td>{r.isDefault ? <Badge tone="gold">default</Badge> : <button className="btn sm" onClick={async () => { await act(() => put(`/rootfolders/${r.id}`, { isDefault: true })); void roots.reload(); }}>Make default</button>}</td><td><Switch checked={r.enabled} onChange={async (v) => { await act(() => put(`/rootfolders/${r.id}`, { enabled: v })); void roots.reload(); }} /></td><td><button className="btn sm danger" onClick={() => setRm(r)}><Icon n="trash" size={14} /></button></td></tr>)}</tbody></table></div>}
    </Section>
    <Section title="Importing & naming">{!n ? <Loading /> : <>
      <div className="row2"><Field label="Import mode" help="Hardlink keeps seeding intact and uses no extra space; falls back to copy across filesystems."><select value={n.importMode} onChange={(e) => setN({ ...n, importMode: e.target.value })}><option value="hardlink">Hardlink</option><option value="copy">Copy</option><option value="move">Move</option></select></Field><Field label="Minimum file size (MB)" help="Smaller video files (samples) are ignored."><input type="number" value={n.minFileSizeMB} onChange={(e) => setN({ ...n, minFileSizeMB: Number(e.target.value) })} /></Field></div>
      <Field label="Folder format" help="Tokens: {Promotion} {Series} {Year}. Relative to the root folder."><input value={n.folderFormat} onChange={(e) => setN({ ...n, folderFormat: e.target.value })} /></Field>
      <Field label="File format" help="Tokens: {Promotion} {Event Name} {Event Date} {Quality} {Part}"><input value={n.fileFormat} onChange={(e) => setN({ ...n, fileFormat: e.target.value })} /></Field>
      <Check checked={n.replaceIllegal} onChange={(v) => setN({ ...n, replaceIllegal: v })}>Replace illegal characters in names</Check>
      <Check checked={n.deleteSourceAfterImport} onChange={(v) => setN({ ...n, deleteSourceAfterImport: v })}>Delete source files after import (copy mode)</Check>
      <div style={{ marginTop: 10 }}><button className="btn primary" onClick={async () => { const r = await act(() => put('/settings/naming', n), 'Saved'); if (r) void naming.reload(); }}>Save</button></div></>}</Section>
    <Section title="Library maintenance" actions={<><button className="btn sm" onClick={async () => { const r = await act(() => post('/library/check')); if (r) push('ok', `${r.changed} file(s) changed status`); }}>Check for missing files</button> <button className="btn sm" disabled={scanning} onClick={async () => { setScanning(true); const r = await act(() => get('/library/unmapped')); setScanning(false); if (r) setScan(r); }}>{scanning ? 'Scanning…' : 'Scan for unmapped files'}</button></>}>
      {!scan ? <p className="muted small" style={{ margin: 0 }}>Find video files in your root folders that Wrestlarr doesn't know about yet and match them to events.</p> : scan.length === 0 ? <Empty>No unmapped files.</Empty> :
        <div className="table-wrap"><table className="t"><thead><tr><th>File</th><th>Size</th><th>Suggestions</th></tr></thead><tbody>{scan.map((f) => <tr key={f.path}><td style={{ wordBreak: 'break-all' }}>{f.path}</td><td>{fmtBytes(f.size)}</td><td>{f.suggestions.length === 0 ? <span className="muted">none</span> : f.suggestions.map((s: any) => <div key={s.eventId}><Link to={`/events/${s.eventId}`}>{s.name}</Link> <span className="muted small">{Math.round(s.confidence * 100)}%</span> <button className="btn sm" onClick={async () => { const r = await act(() => post(`/events/${s.eventId}/import`, { path: f.path, mode: 'existing' }), 'Imported in place'); if (r) setScan(scan.filter((x) => x.path !== f.path)); }}>Import</button></div>)}</td></tr>)}</tbody></table></div>}
    </Section>
    {add && <AddRoot onClose={() => setAdd(false)} onDone={() => { setAdd(false); void roots.reload(); }} />}
    {rm && <Confirm title="Remove root folder?" danger confirmLabel="Remove" onClose={() => setRm(null)} onConfirm={async () => { await act(() => del(`/rootfolders/${rm.id}`), 'Removed'); void roots.reload(); }}>Files on disk are not deleted. {rm.path}</Confirm>}
  </Page>;
}
function AddRoot({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [path, setPath] = useState(''); const [dir, setDir] = useState('/'); const b = useApi<any>(`/library/browse?path=${encodeURIComponent(dir)}`); const act = useAction();
  return <Modal title="Add root folder" onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={!path} onClick={async () => { const r = await act(() => post('/rootfolders', { path }), 'Root folder added'); if (r) onDone(); }}>Add</button></>}>
    <Field label="Path"><input value={path} onChange={(e) => setPath(e.target.value)} placeholder="/media/wrestling" /></Field>
    <div className="panel"><div className="panel-head"><span className="mono-t">{b.data?.path ?? dir}</span><button className="btn sm" disabled={!b.data?.parent} onClick={() => setDir(b.data.parent)}>Up</button></div><div style={{ maxHeight: 220, overflow: 'auto' }}>{b.error ? <div className="alert err">{b.error}</div> : b.data?.entries.filter((x: any) => x.type === 'dir').map((x: any) => <div key={x.path} className="finding info" style={{ padding: '5px 10px', cursor: 'pointer' }} onClick={() => { setDir(x.path); setPath(x.path); }}><Icon n="folder" size={15} /><div>{x.name}</div></div>)}</div></div>
    <small className="help">Click a folder to browse into it and select it.</small>
  </Modal>;
}

/* ------------------------------------------------------------------ profiles */
const RES = [480, 576, 720, 1080, 2160];
const lines = (v: string[]) => v;
export function ProfilesSettings() {
  const p = useApi<any[]>('/profiles'); const defs = useApi<Record<string, string>>('/profiles/defaults'); const act = useAction(); const [edit, setEdit] = useState<any>(null); const [rm, setRm] = useState<any>(null);
  return <Page title="Profiles" toolbar={<Toolbar><ToolBtn icon="add" label="Add profile" onClick={() => setEdit({ name: '', config: null })} /></Toolbar>}>
    <p className="muted">Profiles decide which releases are acceptable. Resolution order: event → promotion content type → promotion → global default for the content type.</p>
    {p.error ? <ErrorBox error={p.error} /> : !p.data ? <Loading /> : <div className="panel"><div className="table-wrap"><table className="t"><thead><tr><th>Name</th><th>Resolution (min / preferred / cutoff)</th><th>Seeders</th><th>Size</th><th>Protocols</th><th /></tr></thead><tbody>{p.data.map((x) => { const c = x.config; return <tr key={x.id}><td><b>{x.name}</b></td><td>{c.minResolution}p / {c.preferredResolution}p / {c.cutoffResolution}p</td><td>≥ {c.minSeeders}</td><td>{c.minSizeGB ?? 0}–{c.maxSizeGB ?? '∞'} GB</td><td>{c.protocols.map((q: string) => <Badge key={q}>{q}</Badge>)}</td><td className="nowrap"><button className="btn sm" onClick={() => setEdit(x)}><Icon n="edit" size={14} /></button> <button className="btn sm danger" onClick={() => setRm(x)}><Icon n="trash" size={14} /></button></td></tr>; })}</tbody></table></div></div>}
    {p.data && defs.data && <Section title="Global defaults per content type">
      <div className="row3">{CONTENT_TYPES.map((c) => <Field key={c} label={CONTENT_LABEL[c]}><select value={defs.data![c] ?? ''} onChange={async (e) => { if (e.target.value) { await act(() => put('/profiles/defaults', { [c]: e.target.value }), 'Default updated'); void defs.reload(); } }}><option value="">Built-in default</option>{p.data!.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></Field>)}</div></Section>}
    {edit && <ProfileModal profile={edit} onClose={() => setEdit(null)} onDone={() => { setEdit(null); void p.reload(); }} />}
    {rm && <Confirm title={`Delete ${rm.name}?`} danger confirmLabel="Delete" onClose={() => setRm(null)} onConfirm={async () => { await act(() => del(`/profiles/${rm.id}`), 'Deleted'); void p.reload(); }}>Profiles still in use cannot be deleted.</Confirm>}
  </Page>;
}
function ProfileModal({ profile, onClose, onDone }: { profile: any; onClose: () => void; onDone: () => void }) {
  const dflt = { minResolution: 720, preferredResolution: 1080, cutoffResolution: 1080, preferredCodecs: ['x265', 'x264'], preferredSources: ['WEB-DL', 'WEBRip', 'HDTV'], preferredGroups: [], blockedGroups: [], languages: ['english'], minSeeders: 1, maxSizeGB: null, minSizeGB: null, maxAgeDays: null, mustContain: [], mustNotContain: ['sample', 'trailer'], priority: 25, upgradesAllowed: true, preferredClientId: null, protocols: ['torrent', 'usenet'] };
  const [name, setName] = useState(profile.name); const [c, setC] = useState<any>(profile.config ?? dflt); const act = useAction();
  const num = (k: string) => (e: any) => setC({ ...c, [k]: e.target.value === '' ? null : Number(e.target.value) });
  const resSel = (k: string) => <select value={c[k]} onChange={(e) => setC({ ...c, [k]: Number(e.target.value) })}>{RES.map((r) => <option key={r} value={r}>{r}p</option>)}</select>;
  const save = async () => { const r = await act(() => profile.id ? put(`/profiles/${profile.id}`, { name, config: c }) : post('/profiles', { name, config: c }), 'Profile saved'); if (r) onDone(); };
  return <Modal title={profile.id ? 'Edit profile' : 'Add profile'} wide onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" onClick={save}>Save</button></>}>
    <Field label="Name"><input value={name} onChange={(e) => setName(e.target.value)} /></Field>
    <div className="row3"><Field label="Minimum resolution">{resSel('minResolution')}</Field><Field label="Preferred resolution">{resSel('preferredResolution')}</Field><Field label="Upgrade cutoff">{resSel('cutoffResolution')}</Field></div>
    <div className="row3"><Field label="Minimum seeders"><input type="number" value={c.minSeeders} onChange={num('minSeeders')} /></Field><Field label="Min size (GB)"><input type="number" step="0.1" value={c.minSizeGB ?? ''} onChange={num('minSizeGB')} /></Field><Field label="Max size (GB)"><input type="number" step="0.1" value={c.maxSizeGB ?? ''} onChange={num('maxSizeGB')} /></Field></div>
    <div className="row3"><Field label="Max age (days)"><input type="number" value={c.maxAgeDays ?? ''} onChange={num('maxAgeDays')} /></Field><Field label="Priority"><input type="number" value={c.priority} onChange={num('priority')} /></Field><Field label="Protocols"><div className="inline">{['torrent', 'usenet'].map((q) => <Check key={q} checked={c.protocols.includes(q)} onChange={(v) => setC({ ...c, protocols: v ? [...c.protocols, q] : c.protocols.filter((x: string) => x !== q) })}>{q}</Check>)}</div></Field></div>
    <Field label="Preferred codecs" help="In order of preference."><Chips value={lines(c.preferredCodecs)} onChange={(v) => setC({ ...c, preferredCodecs: v })} /></Field>
    <Field label="Preferred sources"><Chips value={c.preferredSources} onChange={(v) => setC({ ...c, preferredSources: v })} /></Field>
    <div className="row2"><Field label="Preferred groups"><Chips value={c.preferredGroups} onChange={(v) => setC({ ...c, preferredGroups: v })} /></Field><Field label="Blocked groups"><Chips value={c.blockedGroups} onChange={(v) => setC({ ...c, blockedGroups: v })} /></Field></div>
    <div className="row2"><Field label="Must contain" help="Plain words or /regex/i"><Chips value={c.mustContain} onChange={(v) => setC({ ...c, mustContain: v })} /></Field><Field label="Must not contain"><Chips value={c.mustNotContain} onChange={(v) => setC({ ...c, mustNotContain: v })} /></Field></div>
    <Field label="Languages"><Chips value={c.languages} onChange={(v) => setC({ ...c, languages: v })} /></Field>
    <Check checked={c.upgradesAllowed} onChange={(v) => setC({ ...c, upgradesAllowed: v })}>Allow quality upgrades until the cutoff is met</Check>
  </Modal>;
}

/* ------------------------------------------------------------------ generic integration list */
function useTest(path: string) { const act = useAction(); const [r, setR] = useState<any>(null); const [busy, setBusy] = useState(false); return { r, busy, clear: () => setR(null), run: async (body: any) => { setBusy(true); setR(null); const x = await act(() => post(path, body)); setBusy(false); if (x) setR(x); } }; }

export function IndexersSettings() {
  const list = useApi<any[]>('/indexers'); const pi = useApi<any[]>(list.data?.some((i) => i.kind === 'prowlarr' && i.enabled) ? '/prowlarr/indexers' : null);
  const [edit, setEdit] = useState<any>(null); const [rm, setRm] = useState<any>(null); const act = useAction();
  return <Page title="Indexers" toolbar={<Toolbar><ToolBtn icon="add" label="Add Prowlarr" onClick={() => setEdit({ kind: 'prowlarr', name: 'Prowlarr', enabled: true, config: { url: 'http://prowlarr:9696', apiKey: '' } })} /><ToolBtn icon="add" label="Add Torznab / Newznab" onClick={() => setEdit({ kind: 'torznab', name: '', enabled: true, config: { baseUrl: '', apiPath: '/api', apiKey: '' } })} /></Toolbar>}>
    <div className="alert info">Wrestlarr searches through <b>Prowlarr</b>. It does not store tracker credentials. To let Prowlarr sync indexers <i>to</i> Wrestlarr, add Wrestlarr in Prowlarr under Settings → Apps as an application of type <b>Radarr</b>, using Wrestlarr's URL and its API key (see Settings → General).</div>
    {list.error ? <ErrorBox error={list.error} /> : !list.data ? <Loading /> : list.data.length === 0 ? <Empty>No indexer connections yet.</Empty> : <div className="panel"><div className="table-wrap"><table className="t"><thead><tr><th>Name</th><th>Kind</th><th>URL</th><th>Origin</th><th>Enabled</th><th /></tr></thead><tbody>{list.data.map((i) => <tr key={i.id}><td><b>{i.name}</b></td><td><Badge>{i.kind}</Badge></td><td className="muted">{i.config.url ?? i.config.baseUrl}</td><td className="muted">{i.origin}</td><td><Switch checked={i.enabled} onChange={async (v) => { await act(() => put(`/indexers/${i.id}`, { kind: i.kind, name: i.name, enabled: v, priority: i.priority, config: i.config })); void list.reload(); }} /></td><td className="nowrap"><button className="btn sm" onClick={() => setEdit(i)}><Icon n="edit" size={14} /></button> <button className="btn sm danger" onClick={() => setRm(i)}><Icon n="trash" size={14} /></button></td></tr>)}</tbody></table></div></div>}
    {pi.data && <Section title={`Indexers in Prowlarr (${pi.data.length})`}><div className="table-wrap"><table className="t"><thead><tr><th>Name</th><th>Protocol</th><th>Enabled</th></tr></thead><tbody>{pi.data.map((x: any) => <tr key={x.id}><td>{x.name}</td><td>{x.protocol}</td><td>{x.enable ? <Pill status="acquired">enabled</Pill> : <Pill status="unmonitored">disabled</Pill>}</td></tr>)}</tbody></table></div></Section>}
    {pi.error && <div className="alert warn">Prowlarr: {pi.error}</div>}
    {edit && <IndexerModal item={edit} onClose={() => setEdit(null)} onDone={() => { setEdit(null); void list.reload(); }} />}
    {rm && <Confirm title={`Delete ${rm.name}?`} danger confirmLabel="Delete" onClose={() => setRm(null)} onConfirm={async () => { await act(() => del(`/indexers/${rm.id}`), 'Deleted'); void list.reload(); }}>This only removes the connection from Wrestlarr.</Confirm>}
  </Page>;
}
function IndexerModal({ item, onClose, onDone }: { item: any; onClose: () => void; onDone: () => void }) {
  const [f, setF] = useState(item); const act = useAction(); const t = useTest('/indexers/test'); const isP = f.kind === 'prowlarr'; const c = f.config;
  const fields: FieldDef[] = isP ? [{ name: 'url', label: 'Prowlarr URL', type: 'text', required: true }, { name: 'apiKey', label: 'API Key', type: 'password', required: true }] : [{ name: 'baseUrl', label: 'Base URL', type: 'text', required: true }, { name: 'apiPath', label: 'API path', type: 'text' }, { name: 'apiKey', label: 'API Key', type: 'password' }];
  const body = { id: item.id, kind: f.kind, name: f.name, config: c };
  return <Modal title={item.id ? `Edit ${item.name}` : `Add ${isP ? 'Prowlarr' : 'Torznab / Newznab'}`} onClose={onClose} footer={<><button className="btn" disabled={t.busy} onClick={() => t.run(body)}>{t.busy ? 'Testing…' : 'Test'}</button><button className="btn primary" onClick={async () => { const r = await act(() => item.id ? put(`/indexers/${item.id}`, { ...f }) : post('/indexers', f), 'Saved'); if (r) onDone(); }}>Save</button></>}>
    <TestResult r={t.r} />
    <Field label="Name"><input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
    {!isP && <Field label="Type"><select value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value })}><option value="torznab">Torznab (torrent)</option><option value="newznab">Newznab (usenet)</option></select></Field>}
    <FieldInputs fields={fields} value={c} onChange={(v) => setF({ ...f, config: v })} />
    <Field label="Priority"><input type="number" value={f.priority ?? 25} onChange={(e) => setF({ ...f, priority: Number(e.target.value) })} /></Field>
  </Modal>;
}

/* ------------------------------------------------------------------ download clients */
export function ClientsSettings() {
  const list = useApi<any[]>('/downloadclients'); const schema = useApi<any[]>('/downloadclients/schema'); const [edit, setEdit] = useState<any>(null); const [rm, setRm] = useState<any>(null); const act = useAction();
  return <Page title="Download Clients" toolbar={<Toolbar>{schema.data?.map((s) => <ToolBtn key={s.type} icon="add" label={s.label} onClick={() => setEdit({ type: s.type, name: s.label, enabled: true, priority: 1, category: 'wrestlarr', removeCompleted: false, config: { url: '' } })} />)}</Toolbar>}>
    {list.error ? <ErrorBox error={list.error} /> : !list.data ? <Loading /> : list.data.length === 0 ? <Empty>No download clients. Use the buttons above to add qBittorrent, SABnzbd, NZBGet, Transmission or Deluge.</Empty> : <div className="panel"><div className="table-wrap"><table className="t"><thead><tr><th>Name</th><th>Type</th><th>URL</th><th>Category</th><th>Priority</th><th>Enabled</th><th /></tr></thead><tbody>{list.data.map((c) => <tr key={c.id}><td><b>{c.name}</b></td><td><Badge>{c.type}</Badge> <Badge>{c.protocol}</Badge></td><td className="muted">{c.config.url}</td><td>{c.category}</td><td>{c.priority}</td><td><Switch checked={c.enabled} onChange={async (v) => { await act(() => put(`/downloadclients/${c.id}`, { ...c, enabled: v })); void list.reload(); }} /></td><td className="nowrap"><button className="btn sm" onClick={() => setEdit(c)}><Icon n="edit" size={14} /></button> <button className="btn sm danger" onClick={() => setRm(c)}><Icon n="trash" size={14} /></button></td></tr>)}</tbody></table></div></div>}
    {edit && schema.data && <ClientModal item={edit} schema={schema.data} onClose={() => setEdit(null)} onDone={() => { setEdit(null); void list.reload(); }} />}
    {rm && <Confirm title={`Delete ${rm.name}?`} danger confirmLabel="Delete" onClose={() => setRm(null)} onConfirm={async () => { await act(() => del(`/downloadclients/${rm.id}`), 'Deleted'); void list.reload(); }}>Existing downloads are not removed from the client.</Confirm>}
  </Page>;
}
function ClientModal({ item, schema, onClose, onDone }: { item: any; schema: any[]; onClose: () => void; onDone: () => void }) {
  const [f, setF] = useState(item); const act = useAction(); const t = useTest('/downloadclients/test'); const def = schema.find((s) => s.type === f.type)!;
  const fields = def.fields.filter((x: FieldDef) => x.name !== 'category');
  return <Modal title={item.id ? `Edit ${item.name}` : `Add ${def.label}`} onClose={onClose} footer={<><button className="btn" disabled={t.busy} onClick={() => t.run({ id: item.id, type: f.type, category: f.category, config: f.config })}>{t.busy ? 'Testing…' : 'Test'}</button><button className="btn primary" onClick={async () => { const r = await act(() => item.id ? put(`/downloadclients/${item.id}`, f) : post('/downloadclients', f), 'Saved'); if (r) onDone(); }}>Save</button></>}>
    <TestResult r={t.r} />
    <div className="row2"><Field label="Name"><input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field><Field label="Priority"><input type="number" value={f.priority} onChange={(e) => setF({ ...f, priority: Number(e.target.value) })} /></Field></div>
    <FieldInputs fields={fields} value={f.config} onChange={(v) => setF({ ...f, config: v })} />
    <Field label="Category" help="Wrestlarr only manages downloads in this category/label."><input value={f.category} onChange={(e) => setF({ ...f, category: e.target.value })} /></Field>
    <Check checked={f.removeCompleted} onChange={(v) => setF({ ...f, removeCompleted: v })}>Remove from client after import</Check>
    <Check checked={f.enabled} onChange={(v) => setF({ ...f, enabled: v })}>Enabled</Check>
  </Modal>;
}

/* ------------------------------------------------------------------ notifications */
export function NotificationsSettings() {
  const list = useApi<any[]>('/notifications'); const schema = useApi<any>('/notifications/schema'); const [edit, setEdit] = useState<any>(null); const [rm, setRm] = useState<any>(null); const act = useAction(); const { push } = useToast();
  return <Page title="Notifications" toolbar={<Toolbar>{schema.data?.providers.map((p: any) => <ToolBtn key={p.type} icon="add" label={p.label} onClick={() => setEdit({ type: p.type, name: p.label, enabled: true, triggers: ['acquisition.completed', 'acquisition.failed', 'intervention.required'], config: {} })} />)}</Toolbar>}>
    {list.error ? <ErrorBox error={list.error} /> : !list.data ? <Loading /> : list.data.length === 0 ? <Empty>No notification connections.</Empty> : <div className="panel"><div className="table-wrap"><table className="t"><thead><tr><th>Name</th><th>Type</th><th>Triggers</th><th>Enabled</th><th /></tr></thead><tbody>{list.data.map((n) => <tr key={n.id}><td><b>{n.name}</b></td><td><Badge>{n.type}</Badge></td><td>{n.triggers.length} event(s)</td><td><Switch checked={n.enabled} onChange={async (v) => { await act(() => put(`/notifications/${n.id}`, { ...n, enabled: v })); void list.reload(); }} /></td>
      <td className="nowrap"><button className="btn sm" onClick={async () => { const r = await act(() => post(`/notifications/${n.id}/test`)); if (r) push(r.ok ? 'ok' : 'err', r.ok ? 'Test notification sent' : `Failed: ${r.message}`); }}>Test</button> <button className="btn sm" onClick={() => setEdit(n)}><Icon n="edit" size={14} /></button> <button className="btn sm danger" onClick={() => setRm(n)}><Icon n="trash" size={14} /></button></td></tr>)}</tbody></table></div></div>}
    {edit && schema.data && <NotifModal item={edit} schema={schema.data} onClose={() => setEdit(null)} onDone={() => { setEdit(null); void list.reload(); }} />}
    {rm && <Confirm title={`Delete ${rm.name}?`} danger confirmLabel="Delete" onClose={() => setRm(null)} onConfirm={async () => { await act(() => del(`/notifications/${rm.id}`), 'Deleted'); void list.reload(); }}>{''}</Confirm>}
  </Page>;
}
function NotifModal({ item, schema, onClose, onDone }: { item: any; schema: any; onClose: () => void; onDone: () => void }) {
  const [f, setF] = useState(item); const act = useAction(); const p = schema.providers.find((x: any) => x.type === f.type);
  return <Modal title={item.id ? `Edit ${item.name}` : `Add ${p.label}`} onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" onClick={async () => { const r = await act(() => item.id ? put(`/notifications/${item.id}`, f) : post('/notifications', f), 'Saved'); if (r) onDone(); }}>Save</button></>}>
    <Field label="Name"><input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
    <FieldInputs fields={p.fields} value={f.config} onChange={(v) => setF({ ...f, config: v })} />
    <Field label="Notify on">{schema.kinds.map((k: string) => <Check key={k} checked={f.triggers.includes(k)} onChange={(v) => setF({ ...f, triggers: v ? [...f.triggers, k] : f.triggers.filter((x: string) => x !== k) })}>{k}</Check>)}</Field>
    <Check checked={f.enabled} onChange={(v) => setF({ ...f, enabled: v })}>Enabled</Check>
  </Modal>;
}

/* ------------------------------------------------------------------ integrations (sonarr / radarr) */
export function IntegrationsSettings() {
  const apps = useApi<any[]>('/externalapps'); const acq = useApi<any>('/settings/acquisition'); const [edit, setEdit] = useState<any>(null); const [rm, setRm] = useState<any>(null); const act = useAction(); const [a, setA] = useState<any>(null);
  useEffect(() => { if (acq.data) setA(acq.data); }, [acq.data]);
  const blank = (kind: string) => ({ kind, name: kind === 'sonarr' ? 'Sonarr' : 'Radarr', enabled: true, config: { url: '', apiKey: '' } });
  return <Page title="Integrations" toolbar={<Toolbar><ToolBtn icon="add" label="Add Sonarr" onClick={() => setEdit(blank('sonarr'))} /><ToolBtn icon="add" label="Add Radarr" onClick={() => setEdit(blank('radarr'))} /></Toolbar>}>
    <p className="muted">Sonarr and Radarr are optional. Wrestlarr works fully standalone; connect them only if you want weekly shows or specific events handled there.</p>
    {apps.error ? <ErrorBox error={apps.error} /> : !apps.data ? <Loading /> : apps.data.length === 0 ? <Empty>No external applications connected.</Empty> : <div className="panel"><div className="table-wrap"><table className="t"><thead><tr><th>Name</th><th>Kind</th><th>URL</th><th>Enabled</th><th /></tr></thead><tbody>{apps.data.map((x) => <tr key={x.id}><td><b>{x.name}</b></td><td><Badge tone="gold">{x.kind}</Badge></td><td className="muted">{x.config.url}</td><td><Switch checked={x.enabled} onChange={async (v) => { await act(() => put(`/externalapps/${x.id}`, { ...x, enabled: v })); void apps.reload(); }} /></td><td className="nowrap"><button className="btn sm" onClick={() => setEdit(x)}><Icon n="edit" size={14} /></button> <button className="btn sm danger" onClick={() => setRm(x)}><Icon n="trash" size={14} /></button></td></tr>)}</tbody></table></div></div>}
    <Section title="Acquisition ownership">{!a ? <Loading /> : <>
      <div className="row2"><Field label="Mode" help="Native: Wrestlarr handles everything. External: events are handed to Sonarr/Radarr. Hybrid: per-promotion / per-event owner."><select value={a.mode} onChange={(e) => setA({ ...a, mode: e.target.value })}><option value="native">Native</option><option value="hybrid">Hybrid</option><option value="external">External</option></select></Field>
        <Field label="Default owner"><select value={a.defaultOwner} onChange={(e) => setA({ ...a, defaultOwner: e.target.value })}><option value="native">Wrestlarr</option><option value="sonarr">Sonarr</option><option value="radarr">Radarr</option></select></Field></div>
      <div className="row3"><Field label="Weekly TV target"><select value={a.weeklyExternalTarget} onChange={(e) => setA({ ...a, weeklyExternalTarget: e.target.value })}><option>sonarr</option><option>radarr</option></select></Field><Field label="Standalone events target"><select value={a.standaloneExternalTarget} onChange={(e) => setA({ ...a, standaloneExternalTarget: e.target.value })}><option>radarr</option><option>sonarr</option></select></Field><Field label="Hand-off method"><select value={a.handoffMethod} onChange={(e) => setA({ ...a, handoffMethod: e.target.value })}><option value="search">Ask the app to search</option><option value="push">Push release found by Wrestlarr</option></select></Field></div>
      <div className="row2"><Field label="External files"><select value={a.importExternalFiles} onChange={(e) => setA({ ...a, importExternalFiles: e.target.value })}><option value="link">Link in place</option><option value="import">Import into Wrestlarr library</option></select></Field><Field label="Hand-off timeout (days)"><input type="number" value={a.handoffTimeoutDays} onChange={(e) => setA({ ...a, handoffTimeoutDays: Number(e.target.value) })} /></Field></div>
      <button className="btn primary" onClick={async () => { const r = await act(() => put('/settings/acquisition', a), 'Saved'); if (r) void acq.reload(); }}>Save</button></>}</Section>
    {edit && <AppModal item={edit} onClose={() => setEdit(null)} onDone={() => { setEdit(null); void apps.reload(); }} />}
    {rm && <Confirm title={`Remove ${rm.name}?`} danger confirmLabel="Remove" onClose={() => setRm(null)} onConfirm={async () => { await act(() => del(`/externalapps/${rm.id}`), 'Removed'); void apps.reload(); }}>Links to this application are removed; nothing is deleted in {rm.kind}.</Confirm>}
  </Page>;
}
function AppModal({ item, onClose, onDone }: { item: any; onClose: () => void; onDone: () => void }) {
  const [f, setF] = useState(item); const act = useAction(); const t = useTest('/externalapps/test');
  const fields: FieldDef[] = [{ name: 'url', label: 'URL', type: 'text', required: true }, { name: 'apiKey', label: 'API Key', type: 'password', required: true }, { name: 'authUsername', label: 'Basic auth username', type: 'text' }, { name: 'authPassword', label: 'Basic auth password', type: 'password' }];
  return <Modal title={item.id ? `Edit ${item.name}` : `Add ${item.kind}`} onClose={onClose} footer={<><button className="btn" disabled={t.busy} onClick={() => t.run({ id: item.id, kind: f.kind, config: f.config })}>{t.busy ? 'Testing…' : 'Test'}</button><button className="btn primary" onClick={async () => { const r = await act(() => item.id ? put(`/externalapps/${item.id}`, f) : post('/externalapps', f), 'Saved'); if (r) onDone(); }}>Save</button></>}>
    <TestResult r={t.r} /><Field label="Name"><input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
    <FieldInputs fields={fields} value={f.config} onChange={(v) => setF({ ...f, config: v })} /><Check checked={f.enabled} onChange={(v) => setF({ ...f, enabled: v })}>Enabled</Check>
  </Modal>;
}

/* ------------------------------------------------------------------ general */
export function GeneralSettings() {
  const search = useApi<any>('/settings/search'); const meta = useApi<any>('/settings/metadata'); const matching = useApi<any>('/settings/matching'); const act = useAction(); const { push } = useToast();
  const [s, setS] = useState<any>(null); const [m, setM] = useState<any>(null); const [mt, setMt] = useState<any>(null); const [key, setKey] = useState<string | null>(null); const [pw, setPw] = useState({ current: '', password: '', again: '' }); const [regen, setRegen] = useState(false);
  useEffect(() => { if (search.data) setS(search.data); }, [search.data]); useEffect(() => { if (meta.data) setM(meta.data); }, [meta.data]); useEffect(() => { if (matching.data) setMt(matching.data); }, [matching.data]);
  return <Page title="General">
    <Section title="API key">
      <p className="muted small" style={{ marginTop: 0 }}>Used by Prowlarr (as a “Radarr” application) and by scripts via the <code>X-Api-Key</code> header. Never share it.</p>
      <div className="inline"><input readOnly style={{ flex: 1, minWidth: 220, fontFamily: 'monospace' }} value={key ?? '••••••••••••••••••••••••••••••••'} />
        <button className="btn" onClick={async () => { if (key) setKey(null); else { const r = await act(() => get('/system/apikey')); if (r) setKey(r.apiKey ?? r.key); } }}>{key ? 'Hide' : 'Reveal'}</button>
        <button className="btn" disabled={!key} onClick={() => { void navigator.clipboard?.writeText(key!); push('ok', 'Copied'); }}>Copy</button><button className="btn danger" onClick={() => setRegen(true)}>Regenerate</button></div></Section>
    <Section title="Password"><div className="row3"><Field label="Current password"><input type="password" autoComplete="current-password" value={pw.current} onChange={(e) => setPw({ ...pw, current: e.target.value })} /></Field><Field label="New password (8+ characters)"><input type="password" autoComplete="new-password" value={pw.password} onChange={(e) => setPw({ ...pw, password: e.target.value })} /></Field><Field label="Repeat new password"><input type="password" autoComplete="new-password" value={pw.again} onChange={(e) => setPw({ ...pw, again: e.target.value })} /></Field></div>
      <button className="btn primary" disabled={!pw.current || pw.password.length < 8 || pw.password !== pw.again} onClick={async () => { const r = await act(() => post('/auth/password', { current: pw.current, password: pw.password }), 'Password changed; please sign in again'); if (r) setTimeout(() => location.reload(), 1200); }}>Change password</button></Section>
    <Section title="Automatic search">{!s ? <Loading /> : <><div className="row3"><Field label="Wait after event (hours)" help="Delay before the first search, giving releases time to appear."><input type="number" value={s.delayHoursAfterEvent} onChange={(e) => setS({ ...s, delayHoursAfterEvent: Number(e.target.value) })} /></Field><Field label="Max searches per run"><input type="number" value={s.maxAutoSearchesPerRun} onChange={(e) => setS({ ...s, maxAutoSearchesPerRun: Number(e.target.value) })} /></Field><Field label=" "><Check checked={s.rejectAmbiguous} onChange={(v) => setS({ ...s, rejectAmbiguous: v })}>Never auto-grab ambiguous matches</Check></Field></div>
      <Field label="Retry backoff (hours)" help="Interval before each subsequent search while an event stays missing."><Chips value={s.retryHours.map(String)} onChange={(v) => setS({ ...s, retryHours: v.map(Number).filter((x) => x > 0) })} /></Field>
      <button className="btn primary" onClick={async () => { const r = await act(() => put('/settings/search', s), 'Saved'); if (r) void search.reload(); }}>Save</button></>}</Section>
    <Section title="Metadata">{!m ? <Loading /> : <><div className="row2"><Field label="Refresh interval (hours)"><input type="number" value={m.refreshHours} onChange={(e) => setM({ ...m, refreshHours: Number(e.target.value) })} /></Field><Field label="TheSportsDB API key" help="The free public key is 123."><input value={m.theSportsDbKey} onChange={(e) => setM({ ...m, theSportsDbKey: e.target.value })} /></Field></div>
      <Field label="Artwork for events without a poster"><Check checked={m.skyHookPosters !== false} onChange={(v) => setM({ ...m, skyHookPosters: v })}>Look up posters via Radarr's SkyHook (no key needed)</Check></Field>
      <Field label="TMDB API key or read-access token (optional)" help="Fallback if SkyHook has nothing. Get a free key at themoviedb.org → Settings → API."><input value={m.tmdbApiKey ?? ''} placeholder="not set" onChange={(e) => setM({ ...m, tmdbApiKey: e.target.value })} /></Field>
      <Field label="Enabled providers">{['catalogue', 'thesportsdb', 'wikipedia'].map((p) => <Check key={p} checked={m.enabledProviders.includes(p)} onChange={(v) => setM({ ...m, enabledProviders: v ? [...m.enabledProviders, p] : m.enabledProviders.filter((x: string) => x !== p) })}>{p === 'catalogue' ? 'Built-in catalogue (offline)' : 'TheSportsDB'}</Check>)}</Field>
      <button className="btn primary" onClick={async () => { const r = await act(() => put('/settings/metadata', m), 'Saved (restart required to apply provider changes)'); if (r) void meta.reload(); }}>Save</button></>}</Section>
    <Section title="Release matching">{!mt ? <Loading /> : <><div className="row3"><Field label="Auto-match threshold" help="At or above this confidence a release is associated automatically."><input type="number" step="0.01" min="0" max="1" value={mt.autoThreshold} onChange={(e) => setMt({ ...mt, autoThreshold: Number(e.target.value) })} /></Field><Field label="Review threshold" help="Between review and auto: ambiguous, needs a human."><input type="number" step="0.01" min="0" max="1" value={mt.reviewThreshold} onChange={(e) => setMt({ ...mt, reviewThreshold: Number(e.target.value) })} /></Field><Field label="Max date drift (days)"><input type="number" value={mt.maxDateDriftDays} onChange={(e) => setMt({ ...mt, maxDateDriftDays: Number(e.target.value) })} /></Field></div>
      <button className="btn primary" onClick={async () => { const r = await act(() => put('/settings/matching', { autoThreshold: mt.autoThreshold, reviewThreshold: mt.reviewThreshold, maxDateDriftDays: mt.maxDateDriftDays }), 'Saved'); if (r) void matching.reload(); }}>Save</button></>}</Section>
    {regen && <Confirm title="Regenerate API key?" danger confirmLabel="Regenerate" onClose={() => setRegen(false)} onConfirm={async () => { const r = await act(() => post('/system/apikey/regenerate'), 'API key regenerated. Update Prowlarr and any scripts.'); if (r) setKey(r.apiKey ?? r.key); }}>Anything using the current key (Prowlarr, scripts) will stop working until updated.</Confirm>}
  </Page>;
}
void TYPE_LABEL;
