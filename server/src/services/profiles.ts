import { j, now, parseJson, uuid } from '../core/db';
import { EVENT_TYPE_TO_CONTENT, DEFAULT_PROFILE, type ContentType, type ProfileConfig } from '../domain/types';
import { normalizeProfile } from '../quality/profile';
import type { AppContext } from './context';
import { badRequest, conflict, notFound } from './errors';

const PRESETS: { name: string; config: Partial<ProfileConfig>; content: ContentType[] }[] = [
  { name: 'PPV – HD', content: ['ppv', 'special', 'tournament'], config: { minResolution: 720, preferredResolution: 1080, cutoffResolution: 1080, minSeeders: 2, maxSizeGB: 25, minSizeGB: 1 } },
  { name: 'Weekly TV – HD', content: ['weekly'], config: { minResolution: 720, preferredResolution: 720, cutoffResolution: 1080, minSeeders: 1, maxSizeGB: 8, minSizeGB: 0.3, maxAgeDays: null } },
  { name: 'House Shows – Any', content: ['house'], config: { minResolution: 480, preferredResolution: 720, cutoffResolution: 720, minSeeders: 1, maxSizeGB: 6, upgradesAllowed: false } },
];

export function ensureDefaultProfiles(ctx: AppContext) {
  const n = ctx.db.get<any>('SELECT COUNT(*) n FROM acquisition_profiles')!.n;
  if (n > 0) return;
  for (const p of PRESETS) createProfile(ctx, p.name, p.config);
  const map: Record<string, string> = {};
  for (const p of PRESETS) { const id = ctx.db.get<any>('SELECT id FROM acquisition_profiles WHERE name = ?', p.name)!.id; for (const c of p.content) map[c] = id; }
  ctx.db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('defaultProfiles', ?)", JSON.stringify(map));
}

export const presentProfile = (r: any) => ({ id: r.id, name: r.name, config: normalizeProfile(parseJson(r.config, {})), createdAt: r.created_at, updatedAt: r.updated_at });
export const listProfiles = (ctx: AppContext) => ctx.db.all<any>('SELECT * FROM acquisition_profiles ORDER BY name').map(presentProfile);
export function getProfile(ctx: AppContext, id: string) { const r = ctx.db.get<any>('SELECT * FROM acquisition_profiles WHERE id = ?', id); if (!r) throw notFound('Profile'); return presentProfile(r); }

function validate(cfg: Partial<ProfileConfig>) {
  const c = normalizeProfile(cfg);
  if (c.minResolution > c.preferredResolution) throw badRequest('Minimum resolution cannot exceed preferred resolution');
  if (c.maxSizeGB != null && c.minSizeGB != null && c.minSizeGB > c.maxSizeGB) throw badRequest('Minimum size cannot exceed maximum size');
  for (const p of [...c.mustContain, ...c.mustNotContain]) { const m = p.match(/^\/(.+)\/([a-z]*)$/); if (m) { try { new RegExp(m[1], m[2]); } catch { throw badRequest(`Invalid regular expression: ${p}`); } } }
  return c;
}

export function createProfile(ctx: AppContext, name: string, cfg: Partial<ProfileConfig> = {}) {
  if (!name?.trim()) throw badRequest('Name is required');
  const c = validate(cfg);
  if (ctx.db.get('SELECT 1 FROM acquisition_profiles WHERE name = ?', name)) throw conflict(`A profile named "${name}" already exists`);
  const id = uuid(); const ts = now();
  ctx.db.run('INSERT INTO acquisition_profiles (id,name,config,created_at,updated_at) VALUES (?,?,?,?,?)', id, name.trim(), j(c), ts, ts);
  return getProfile(ctx, id);
}
export function updateProfile(ctx: AppContext, id: string, patch: { name?: string; config?: Partial<ProfileConfig> }) {
  const cur = getProfile(ctx, id);
  const c = validate({ ...cur.config, ...(patch.config ?? {}) });
  ctx.db.run('UPDATE acquisition_profiles SET name = ?, config = ?, updated_at = ? WHERE id = ?', patch.name?.trim() || cur.name, j(c), now(), id);
  return getProfile(ctx, id);
}
export function deleteProfile(ctx: AppContext, id: string) {
  getProfile(ctx, id);
  const used = ctx.db.get<any>('SELECT (SELECT COUNT(*) FROM promotions WHERE profile_id=?) + (SELECT COUNT(*) FROM events WHERE profile_id=?) + (SELECT COUNT(*) FROM promotion_monitoring_configs WHERE profile_id=?) n', id, id, id)!.n;
  if (used) throw conflict(`Profile is in use by ${used} promotion/event setting(s)`);
  ctx.db.run('DELETE FROM acquisition_profiles WHERE id = ?', id);
}

/** Resolution order: event override → promotion content-type profile → promotion profile → global per-content default → built-in default. */
export function resolveProfile(ctx: AppContext, ev: any): { id: string | null; name: string; config: ProfileConfig; source: string } {
  const content = EVENT_TYPE_TO_CONTENT[ev.event_type as keyof typeof EVENT_TYPE_TO_CONTENT] ?? 'special';
  const tryId = (id: string | null | undefined, source: string) => {
    if (!id) return null;
    const r = ctx.db.get<any>('SELECT * FROM acquisition_profiles WHERE id = ?', id);
    return r ? { id: r.id as string, name: r.name as string, config: normalizeProfile(parseJson(r.config, {})), source } : null;
  };
  const cfg = ctx.db.get<any>('SELECT profile_id FROM promotion_monitoring_configs WHERE promotion_id = ? AND content_type = ?', ev.promotion_id, content);
  const promo = ctx.db.get<any>('SELECT profile_id FROM promotions WHERE id = ?', ev.promotion_id);
  const defaults = parseJson<Record<string, string>>(ctx.db.get<any>("SELECT value FROM settings WHERE key = 'defaultProfiles'")?.value, {});
  return tryId(ev.profile_id, 'event') ?? tryId(cfg?.profile_id, 'promotion content type') ?? tryId(promo?.profile_id, 'promotion') ?? tryId(defaults[content], 'global default')
    ?? { id: null, name: 'Built-in default', config: { ...DEFAULT_PROFILE }, source: 'built-in' };
}

export function setGlobalDefaults(ctx: AppContext, map: Partial<Record<ContentType, string>>) {
  const cur = parseJson<Record<string, string>>(ctx.db.get<any>("SELECT value FROM settings WHERE key = 'defaultProfiles'")?.value, {});
  for (const [k, v] of Object.entries(map)) { getProfile(ctx, v!); cur[k] = v!; }
  ctx.db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('defaultProfiles', ?)", JSON.stringify(cur));
  return cur;
}
export const getGlobalDefaults = (ctx: AppContext) => parseJson<Record<string, string>>(ctx.db.get<any>("SELECT value FROM settings WHERE key = 'defaultProfiles'")?.value, {});
