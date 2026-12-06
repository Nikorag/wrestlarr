import { useEffect, useState } from 'react';
import { Link, NavLink, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { get, post, setUnauthorizedHandler } from './api';
import { Field, Icon, Logo, useAction, useApi } from './components/ui';
import Dashboard from './pages/Dashboard';
import { PromotionsIndex, AddNew } from './pages/Promotions';
import PromotionDetail from './pages/PromotionDetail';
import EventDetail from './pages/EventDetail';
import CalendarPage from './pages/Calendar';
import { QueuePage, HistoryPage, WantedPage } from './pages/Activity';
import { MediaSettings, ProfilesSettings, IndexersSettings, ClientsSettings, NotificationsSettings, IntegrationsSettings, GeneralSettings } from './pages/Settings';
import { StatusPage, TasksPage, LogsPage } from './pages/System';

type AuthState = { initialized: boolean; authenticated: boolean; username: string | null };

function AuthScreen({ initialized, onDone }: { initialized: boolean; onDone: () => void }) {
  const [u, setU] = useState(''); const [p, setP] = useState(''); const [p2, setP2] = useState('');
  const [err, setErr] = useState('');
  const act = useAction();
  const submit = async (e: React.FormEvent) => {
    e.preventDefault(); setErr('');
    if (!initialized && p.length < 8) return setErr('Password must be at least 8 characters');
    if (!initialized && p !== p2) return setErr('Passwords do not match');
    const r = await act(() => post(initialized ? '/auth/login' : '/auth/setup', { username: u, password: p }));
    if (r) onDone();
  };
  return <form className="login" onSubmit={submit}>
    <div className="brand"><Logo size={40} /><span>Wrestl<b>arr</b></span></div>
    <h3 style={{ marginTop: 0, fontWeight: 400 }}>{initialized ? 'Sign in' : 'Welcome — create your administrator account'}</h3>
    {err && <div className="alert err">{err}</div>}
    <Field label="Username"><input value={u} autoFocus autoComplete="username" onChange={(e) => setU(e.target.value)} /></Field>
    <Field label="Password"><input type="password" value={p} autoComplete={initialized ? 'current-password' : 'new-password'} onChange={(e) => setP(e.target.value)} /></Field>
    {!initialized && <Field label="Confirm password" help="At least 8 characters."><input type="password" value={p2} autoComplete="new-password" onChange={(e) => setP2(e.target.value)} /></Field>}
    <button className="btn primary" style={{ width: '100%' }}>{initialized ? 'Sign in' : 'Create account'}</button>
  </form>;
}

const NAV: { label: string; icon: string; to?: string; end?: boolean; sub?: [string, string][] }[] = [
  { label: 'Dashboard', icon: 'dashboard', to: '/', end: true },
  { label: 'Promotions', icon: 'promo', to: '/promotions' },
  { label: 'Add New', icon: 'add', to: '/add' },
  { label: 'Calendar', icon: 'calendar', to: '/calendar' },
  { label: 'Activity', icon: 'activity', sub: [['/activity/queue', 'Queue'], ['/activity/history', 'History']] },
  { label: 'Wanted', icon: 'wanted', sub: [['/wanted/missing', 'Missing'], ['/wanted/attention', 'Failed / Attention']] },
  { label: 'Settings', icon: 'settings', sub: [['/settings/media', 'Media Management'], ['/settings/profiles', 'Profiles'], ['/settings/indexers', 'Indexers'], ['/settings/clients', 'Download Clients'], ['/settings/notifications', 'Notifications'], ['/settings/integrations', 'Integrations'], ['/settings/general', 'General']] },
  { label: 'System', icon: 'system', sub: [['/system/status', 'Status'], ['/system/tasks', 'Tasks'], ['/system/logs', 'Events / Logs']] },
];

function GlobalSearch() {
  const [t, setT] = useState(''); const [res, setRes] = useState<any>(null); const nav = useNavigate();
  useEffect(() => { if (t.trim().length < 2) { setRes(null); return; } const h = setTimeout(() => get(`/search?term=${encodeURIComponent(t)}`).then(setRes).catch(() => {}), 250); return () => clearTimeout(h); }, [t]);
  const go = (to: string) => { setT(''); setRes(null); nav(to); };
  return <div className="gsearch"><input placeholder="Search promotions & events" value={t} onChange={(e) => setT(e.target.value)} onBlur={() => setTimeout(() => setRes(null), 200)} />
    {res && <div className="results">{res.promotions.map((p: any) => <a key={p.id} href="#" onClick={(e) => { e.preventDefault(); go(`/promotions/${p.id}`); }}>{p.name}<small>Promotion</small></a>)}
      {res.events.map((e: any) => <a key={e.id} href="#" onClick={(ev) => { ev.preventDefault(); go(`/events/${e.id}`); }}>{e.name}<small>{e.promotion?.name} · {e.date ?? 'TBC'}</small></a>)}
      {!res.promotions.length && !res.events.length && <a href="#" onClick={(e) => e.preventDefault()}>No results in your library</a>}
      {!res.promotions.length && <a className="add-new" href="#" onClick={(e) => { e.preventDefault(); go(`/add?term=${encodeURIComponent(t.trim())}`); }}>Add “{t.trim()}” as a new promotion…<small>Search the promotion catalogue</small></a>}</div>}</div>;
}

function Shell({ auth, onLogout }: { auth: AuthState; onLogout: () => void }) {
  const [open, setOpen] = useState(false); const loc = useLocation();
  const [exp, setExp] = useState<Record<string, boolean>>({});
  const wanted = useApi<any>('/wanted?kind=attention&limit=1', { poll: 30000 });
  useEffect(() => setOpen(false), [loc.pathname]);
  return <div className="app">
    <aside className={`sidebar ${open ? 'open' : ''}`}>
      <Link to="/" className="brand" style={{ textDecoration: 'none' }}><Logo /><span>Wrestl<b>arr</b></span></Link>
      {NAV.map((n) => <div key={n.label} className="nav-group">
        {n.to ? <NavLink to={n.to} end={n.end} className={({ isActive }) => `nav-item ${isActive ? 'active' : ''}`}><Icon n={n.icon} />{n.label}</NavLink>
          : <button className={`nav-item ${loc.pathname.startsWith('/' + n.sub![0][0].split('/')[1]) ? 'active' : ''}`} onClick={() => setExp({ ...exp, [n.label]: !(exp[n.label] ?? loc.pathname.startsWith('/' + n.sub![0][0].split('/')[1])) })}><Icon n={n.icon} />{n.label}
            {n.label === 'Wanted' && wanted.data?.total > 0 && <span className="nav-badge">{wanted.data.total}</span>}<span className="caret">{(exp[n.label] ?? loc.pathname.startsWith('/' + n.sub![0][0].split('/')[1])) ? '▼' : '▶'}</span></button>}
        {n.sub && (exp[n.label] ?? loc.pathname.startsWith('/' + n.sub[0][0].split('/')[1])) && <div className="nav-sub">{n.sub.map(([to, l]) => <NavLink key={to} to={to} className={({ isActive }) => (isActive ? 'active' : '')}>{l}</NavLink>)}</div>}
      </div>)}
    </aside>
    <div className={`overlay ${open ? 'show' : ''}`} onClick={() => setOpen(false)} />
    <div className="main">
      <header className="header"><button className="icon-btn hamburger" onClick={() => setOpen(true)} aria-label="Menu"><Icon n="menu" size={24} /></button><GlobalSearch /><span className="grow" /><span className="muted small hide-m">{auth.username}</span><button className="icon-btn" title="Sign out" onClick={onLogout}><Icon n="logout" /></button></header>
      <Routes>
        <Route path="/" element={<Dashboard />} />
        <Route path="/promotions" element={<PromotionsIndex />} />
        <Route path="/promotions/:id" element={<PromotionDetail />} />
        <Route path="/add" element={<AddNew />} />
        <Route path="/events/:id" element={<EventDetail />} />
        <Route path="/calendar" element={<CalendarPage />} />
        <Route path="/activity/queue" element={<QueuePage />} />
        <Route path="/activity/history" element={<HistoryPage />} />
        <Route path="/wanted/:kind" element={<WantedPage />} />
        <Route path="/settings/media" element={<MediaSettings />} />
        <Route path="/settings/profiles" element={<ProfilesSettings />} />
        <Route path="/settings/indexers" element={<IndexersSettings />} />
        <Route path="/settings/clients" element={<ClientsSettings />} />
        <Route path="/settings/notifications" element={<NotificationsSettings />} />
        <Route path="/settings/integrations" element={<IntegrationsSettings />} />
        <Route path="/settings/general" element={<GeneralSettings />} />
        <Route path="/system/status" element={<StatusPage />} />
        <Route path="/system/tasks" element={<TasksPage />} />
        <Route path="/system/logs" element={<LogsPage />} />
        <Route path="*" element={<div className="page"><div className="empty">Page not found. <Link to="/">Dashboard</Link></div></div>} />
      </Routes>
    </div></div>;
}

export default function App() {
  const [auth, setAuth] = useState<AuthState | null>(null);
  const refresh = () => get<AuthState>('/auth/status').then(setAuth).catch(() => setAuth({ initialized: true, authenticated: false, username: null }));
  useEffect(() => { setUnauthorizedHandler(() => setAuth((a) => (a ? { ...a, authenticated: false } : a))); void refresh(); }, []);
  if (!auth) return <div className="empty">Loading…</div>;
  if (!auth.authenticated) return <AuthScreen initialized={auth.initialized} onDone={refresh} />;
  return <Shell auth={auth} onLogout={async () => { await post('/auth/logout'); void refresh(); }} />;
}
