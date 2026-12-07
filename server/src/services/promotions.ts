import { j, now, parseJson, uuid } from '../core/db';
import { fillMissingPosters } from './posters';
import { CONTENT_TYPES, type ContentType } from '../domain/types';
import { normalizeText, slugify } from '../parser/normalize';
import type { AppContext } from './context';
import { logActivity } from './activity';
import { badRequest, conflict, notFound } from './errors';
import type { EventResult, PromotionResult } from '../metadata/provider';
import { catalogueLinkedIds } from '../metadata/catalogue';
import { refreshAllEventStatuses, upsertEventFromProvider } from './events';

export interface MonitoringConfig { contentType: ContentType; enabled: boolean; scope: 'all' | 'selected'; selected: string[]; profileId: string | null; acquisitionOwner: string | null }

/** House shows are always disabled by default; they never ride along with PPV monitoring. */
export const DEFAULT_MONITORING: Record<ContentType, boolean> = { ppv: true, weekly: false, house: false, tournament: true, special: true };

export function getPromotionRow(ctx: AppContext, id: string) {
  const r = ctx.db.get<any>('SELECT * FROM promotions WHERE id = ?', id);
  if (!r) throw notFound('Promotion');
  return r;
}

export function presentPromotion(ctx: AppContext, r: any) {
  const aliases = ctx.db.all<{ alias: string }>('SELECT alias FROM promotion_aliases WHERE promotion_id = ? ORDER BY alias', r.id).map((a) => a.alias);
  const externalIds = Object.fromEntries(ctx.db.all<any>("SELECT provider, external_id FROM external_ids WHERE entity_type='promotion' AND entity_id = ?", r.id).map((e) => [e.provider, e.external_id]));
  const monitoring = getMonitoring(ctx, r.id);
  const programmes = ctx.db.all<any>('SELECT * FROM programmes WHERE promotion_id = ? ORDER BY name', r.id).map((p) => ({ id: p.id, name: p.name, aliases: parseJson(p.aliases, []), kind: p.kind, monitored: !!p.monitored }));
  const stats = ctx.db.get<any>(`SELECT COUNT(*) total,
      SUM(CASE WHEN acquisition_status='acquired' THEN 1 ELSE 0 END) acquired,
      SUM(CASE WHEN acquisition_status IN ('missing','failed') THEN 1 ELSE 0 END) missing,
      SUM(CASE WHEN event_date >= date('now') OR event_date IS NULL THEN 1 ELSE 0 END) upcoming FROM events WHERE promotion_id = ? AND status != 'cancelled'`, r.id);
  return {
    id: r.id, name: r.name, slug: r.slug, description: r.description, country: r.country, website: r.website, promotionType: r.promotion_type,
    active: !!r.active, logoUrl: r.logo_url, bannerUrl: r.banner_url, monitored: !!r.monitored, monitorFrom: r.monitor_from ?? null, acquisitionOwner: r.acquisition_owner, profileId: r.profile_id,
    folderName: r.folder_name, aliases, externalIds, monitoring, programmes, lockedFields: parseJson(r.locked_fields, []), removedAt: r.removed_at,
    createdAt: r.created_at, updatedAt: r.updated_at, metadataRefreshedAt: r.metadata_refreshed_at,
    statistics: { events: stats?.total ?? 0, acquired: stats?.acquired ?? 0, missing: stats?.missing ?? 0, upcoming: stats?.upcoming ?? 0 },
  };
}

export function getMonitoring(ctx: AppContext, promotionId: string): MonitoringConfig[] {
  const rows = ctx.db.all<any>('SELECT * FROM promotion_monitoring_configs WHERE promotion_id = ?', promotionId);
  return CONTENT_TYPES.map((ct) => {
    const r = rows.find((x) => x.content_type === ct);
    return r ? { contentType: ct, enabled: !!r.enabled, scope: r.scope, selected: parseJson(r.selected, []), profileId: r.profile_id, acquisitionOwner: r.acquisition_owner }
      : { contentType: ct, enabled: false, scope: 'all' as const, selected: [], profileId: null, acquisitionOwner: null };
  });
}

export function setMonitoring(ctx: AppContext, promotionId: string, configs: Partial<MonitoringConfig>[]) {
  getPromotionRow(ctx, promotionId);
  ctx.db.tx(() => {
    for (const c of configs) {
      if (!c.contentType || !CONTENT_TYPES.includes(c.contentType)) throw badRequest(`Unknown content type ${c.contentType}`);
      const prev = getMonitoring(ctx, promotionId).find((x) => x.contentType === c.contentType)!;
      const m = { ...prev, ...c };
      if (m.scope === 'selected' && m.contentType !== 'house' && m.selected.length === 0 && m.enabled) { /* allowed: nothing selected yet */ }
      ctx.db.run(`INSERT INTO promotion_monitoring_configs (promotion_id, content_type, enabled, scope, selected, profile_id, acquisition_owner) VALUES (?,?,?,?,?,?,?)
        ON CONFLICT(promotion_id, content_type) DO UPDATE SET enabled=excluded.enabled, scope=excluded.scope, selected=excluded.selected, profile_id=excluded.profile_id, acquisition_owner=excluded.acquisition_owner`,
        promotionId, m.contentType, m.enabled ? 1 : 0, m.scope, j(m.selected), m.profileId ?? null, m.acquisitionOwner ?? null);
    }
  });
  logActivity(ctx, { type: 'promotion.monitoring', entityType: 'promotion', entityId: promotionId, message: `Monitoring updated: ${configs.map((c) => `${c.contentType}=${c.enabled ? 'on' : 'off'}`).join(', ')}` });
  refreshAllEventStatuses(ctx, promotionId);
}

// ---------------------------------------------------------------- search

export async function searchPromotions(ctx: AppContext, query: string) {
  const q = query.trim();
  const local = ctx.db.all<any>('SELECT * FROM promotions WHERE removed_at IS NULL').filter((p) => {
    if (!q) return true;
    const names = [p.name, ...ctx.db.all<any>('SELECT alias FROM promotion_aliases WHERE promotion_id = ?', p.id).map((a) => a.alias)].map(normalizeText);
    const nq = normalizeText(q);
    return names.some((n) => n.includes(nq) || nq.includes(n));
  }).map((p) => ({ source: 'library' as const, added: true, id: p.id, name: p.name, country: p.country, logoUrl: p.logo_url, description: p.description }));

  const results: any[] = [];
  const errors: { provider: string; error: string }[] = [];
  await Promise.all(ctx.metadata.map(async (prov) => {
    try { for (const r of await prov.searchPromotions(q)) results.push(r); }
    catch (e) { errors.push({ provider: prov.id, error: (e as Error).message }); ctx.log.warn('promotion search failed', { provider: prov.id, error: (e as Error).message }); }
  }));
  // merge provider hits that describe the same promotion (by name/alias overlap)
  const merged: (PromotionResult & { sources: string[] })[] = [];
  for (const r of results as PromotionResult[]) {
    const names = new Set([r.name, ...r.aliases].map(normalizeText));
    const hit = merged.find((m) => [m.name, ...m.aliases].map(normalizeText).some((n) => names.has(n)));
    if (hit) { hit.sources.push(r.provider); hit.linkedIds = { ...(hit.linkedIds ?? {}), ...(r.linkedIds ?? {}), [r.provider]: r.externalId }; hit.aliases = [...new Set([...hit.aliases, ...r.aliases])]; hit.description ??= r.description; hit.logoUrl ??= r.logoUrl; }
    else merged.push({ ...r, sources: [r.provider], linkedIds: { ...(r.linkedIds ?? {}), [r.provider]: r.externalId } });
  }
  const remote = merged.map((m) => {
    const existing = findExistingPromotion(ctx, m);
    return { source: 'provider' as const, added: !!existing, id: existing?.id ?? null, provider: m.provider, externalId: m.externalId, name: m.name, aliases: m.aliases, country: m.country, website: m.website,
      logoUrl: m.logoUrl, description: m.description, active: m.active, promotionType: m.promotionType, programmes: m.programmes ?? [], linkedIds: m.linkedIds, sources: m.sources };
  });
  return { library: local, results: remote, errors };
}

function findExistingPromotion(ctx: AppContext, p: { name: string; aliases?: string[]; provider?: string; externalId?: string; linkedIds?: Record<string, string> }) {
  const ids = { ...(p.linkedIds ?? {}), ...(p.provider && p.externalId ? { [p.provider]: p.externalId } : {}) };
  for (const [prov, ext] of Object.entries(ids)) {
    const hit = ctx.db.get<any>("SELECT p.* FROM external_ids e JOIN promotions p ON p.id = e.entity_id WHERE e.entity_type='promotion' AND e.provider=? AND e.external_id=? AND p.removed_at IS NULL", prov, ext);
    if (hit) return hit;
  }
  const name = normalizeText(p.name);
  return ctx.db.all<any>('SELECT * FROM promotions WHERE removed_at IS NULL').find((r) => normalizeText(r.name) === name
    || ctx.db.all<any>('SELECT alias FROM promotion_aliases WHERE promotion_id = ?', r.id).some((a) => normalizeText(a.alias) === name));
}

// ---------------------------------------------------------------- add / edit / remove

export interface AddPromotionInput {
  provider?: string; externalId?: string;
  manual?: { name: string; description?: string; country?: string; website?: string; promotionType?: string; aliases?: string[]; logoUrl?: string };
  monitoring?: Partial<Record<ContentType, boolean>>;
  profileId?: string | null;
  discoverEvents?: boolean;
  /** YYYY-MM-DD: events before this date are not monitored. undefined = today (future events only); null = all events. */
  monitorFrom?: string | null;
}

export async function addPromotion(ctx: AppContext, input: AddPromotionInput) {
  let result: PromotionResult | null = null;
  if (input.provider && input.externalId) {
    const prov = ctx.metadata.find((m) => m.id === input.provider);
    if (!prov) throw badRequest(`Unknown metadata provider ${input.provider}`);
    result = (await prov.getPromotion?.(input.externalId)) ?? (await prov.searchPromotions(input.externalId)).find((r) => r.externalId === input.externalId) ?? null;
    if (!result) throw notFound('Provider promotion');
    // enrich with other providers that know this promotion by name
    for (const other of ctx.metadata) {
      if (other.id === prov.id) continue;
      try {
        const m = (await other.searchPromotions(result.name)).find((r) => normalizeText(r.name) === normalizeText(result!.name) || r.aliases.map(normalizeText).includes(normalizeText(result!.name)));
        if (m) result.linkedIds = { ...(result.linkedIds ?? {}), [other.id]: m.externalId };
        if (m && !result.description) result.description = m.description;
        if (m && !result.logoUrl) result.logoUrl = m.logoUrl;
      } catch { /* optional enrichment */ }
    }
  } else if (input.manual) {
    if (!input.manual.name?.trim()) throw badRequest('Name is required');
    result = { provider: 'manual', externalId: uuid(), name: input.manual.name.trim(), aliases: input.manual.aliases ?? [], description: input.manual.description, country: input.manual.country, website: input.manual.website, logoUrl: input.manual.logoUrl, promotionType: input.manual.promotionType ?? 'independent', active: true };
  } else throw badRequest('Provide provider+externalId or manual details');

  const existing = findExistingPromotion(ctx, result);
  if (existing) throw conflict(`${existing.name} is already in your library`, { id: existing.id });

  // A previously removed promotion is restored (its events and files were never deleted).
  const removed = ctx.db.get<any>('SELECT * FROM promotions WHERE removed_at IS NOT NULL AND slug = ?', slugify(result.name));
  let id: string;
  const ts = now();
  ctx.db.tx(() => {
    if (removed) { id = removed.id; ctx.db.run('UPDATE promotions SET removed_at = NULL, monitored = 1, updated_at = ? WHERE id = ?', ts, id); }
    else {
      id = uuid();
      ctx.db.run(`INSERT INTO promotions (id,name,slug,description,country,website,promotion_type,active,logo_url,banner_url,monitored,profile_id,created_at,updated_at,metadata_refreshed_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,1,?,?,?,?)`, id, result!.name, slugify(result!.name), result!.description ?? null, result!.country ?? null, result!.website ?? null,
        result!.promotionType ?? 'wrestling', result!.active === false ? 0 : 1, result!.logoUrl ?? null, result!.bannerUrl ?? null, input.profileId ?? null, ts, ts, ts);
    }
    const monitorFrom = input.monitorFrom === undefined ? ctx.clock().toISOString().slice(0, 10) : input.monitorFrom;
    if (!removed) ctx.db.run('UPDATE promotions SET monitor_from = ? WHERE id = ?', monitorFrom, id!);
    for (const a of result!.aliases) addPromotionAlias(ctx, id!, a);
    for (const [prov, ext] of Object.entries({ ...(result!.linkedIds ?? {}), [result!.provider]: result!.externalId }))
      ctx.db.run("INSERT OR REPLACE INTO external_ids (entity_type, entity_id, provider, external_id) VALUES ('promotion',?,?,?)", id!, prov, ext);
    for (const p of result!.programmes ?? []) ctx.db.run('INSERT OR IGNORE INTO programmes (id,promotion_id,name,aliases,kind,created_at) VALUES (?,?,?,?,?,?)', uuid(), id!, p.name, j(p.aliases ?? []), p.kind ?? 'weekly', ts);
    const wanted = { ...DEFAULT_MONITORING, ...(input.monitoring ?? {}) };
    for (const ct of CONTENT_TYPES) ctx.db.run('INSERT OR REPLACE INTO promotion_monitoring_configs (promotion_id, content_type, enabled) VALUES (?,?,?)', id!, ct, wanted[ct] ? 1 : 0);
  });
  logActivity(ctx, { type: 'promotion.added', entityType: 'promotion', entityId: id!, message: `Promotion added: ${result.name}${removed ? ' (restored)' : ''}` });
  void ctx.notifier?.notify('promotion.discovered', 'Promotion added', result.name);
  if (input.discoverEvents !== false) {
    try { await discoverEvents(ctx, id!); } catch (e) { ctx.log.warn('initial event discovery failed', { error: (e as Error).message }); }
  }
  return presentPromotion(ctx, getPromotionRow(ctx, id!));
}

export function addPromotionAlias(ctx: AppContext, promotionId: string, alias: string) {
  const a = alias.trim();
  if (a) ctx.db.run('INSERT OR IGNORE INTO promotion_aliases (promotion_id, alias) VALUES (?,?)', promotionId, a);
}

const EDITABLE = { name: 'name', description: 'description', country: 'country', website: 'website', promotionType: 'promotion_type', active: 'active', logoUrl: 'logo_url', bannerUrl: 'banner_url', monitored: 'monitored', monitorFrom: 'monitor_from', acquisitionOwner: 'acquisition_owner', profileId: 'profile_id', folderName: 'folder_name' } as const;

export function updatePromotion(ctx: AppContext, id: string, patch: Record<string, any>) {
  const row = getPromotionRow(ctx, id);
  const locked = new Set<string>(parseJson(row.locked_fields, []));
  const sets: string[] = []; const params: any[] = [];
  for (const [k, col] of Object.entries(EDITABLE)) {
    if (!(k in patch)) continue;
    let v = patch[k];
    if (k === 'monitorFrom' && v != null && v !== '' && !/^\d{4}-\d{2}-\d{2}$/.test(String(v))) throw badRequest('monitorFrom must be a YYYY-MM-DD date or null');
    if (typeof v === 'boolean') v = v ? 1 : 0;
    sets.push(`${col} = ?`); params.push(v === '' ? null : v);
    if (['name', 'description', 'country', 'website', 'logoUrl', 'bannerUrl', 'promotionType'].includes(k)) locked.add(k);
  }
  if ('name' in patch) { sets.push('slug = ?'); params.push(slugify(patch.name)); }
  if (sets.length) ctx.db.run(`UPDATE promotions SET ${sets.join(', ')}, locked_fields = ?, updated_at = ? WHERE id = ?`, ...params, j([...locked]), now(), id);
  if (Array.isArray(patch.aliases)) { ctx.db.run('DELETE FROM promotion_aliases WHERE promotion_id = ?', id); for (const a of patch.aliases) addPromotionAlias(ctx, id, a); }
  logActivity(ctx, { type: 'promotion.updated', entityType: 'promotion', entityId: id, message: `Promotion updated: ${row.name}`, data: { fields: Object.keys(patch) } });
  if ('monitored' in patch || 'monitorFrom' in patch) refreshAllEventStatuses(ctx, id);
  return presentPromotion(ctx, getPromotionRow(ctx, id));
}

/** Soft removal: events, files, acquisition history and external-app items are all retained. */
export function removePromotion(ctx: AppContext, id: string) {
  const row = getPromotionRow(ctx, id);
  ctx.db.run('UPDATE promotions SET removed_at = ?, monitored = 0, updated_at = ? WHERE id = ?', now(), now(), id);
  refreshAllEventStatuses(ctx, id);
  const counts = ctx.db.get<any>('SELECT (SELECT COUNT(*) FROM events WHERE promotion_id=?) events, (SELECT COUNT(*) FROM media_files m JOIN events e ON e.id=m.event_id WHERE e.promotion_id=?) files', id, id);
  logActivity(ctx, { type: 'promotion.removed', entityType: 'promotion', entityId: id, message: `Promotion removed: ${row.name}. ${counts.events} events and ${counts.files} files were kept; nothing was deleted from disk or external apps.` });
  return { removed: true, retainedEvents: counts.events, retainedFiles: counts.files };
}

export function listPromotions(ctx: AppContext, opts: { includeRemoved?: boolean } = {}) {
  return ctx.db.all<any>(`SELECT * FROM promotions ${opts.includeRemoved ? '' : 'WHERE removed_at IS NULL'} ORDER BY name COLLATE NOCASE`).map((r) => presentPromotion(ctx, r));
}

// ---------------------------------------------------------------- metadata refresh & discovery

export function promotionExternalIds(ctx: AppContext, id: string): Record<string, string> {
  return Object.fromEntries(ctx.db.all<any>("SELECT provider, external_id FROM external_ids WHERE entity_type='promotion' AND entity_id=?", id).map((e) => [e.provider, e.external_id]));
}

export async function refreshPromotionMetadata(ctx: AppContext, id: string) {
  const row = getPromotionRow(ctx, id);
  const locked = new Set<string>(parseJson(row.locked_fields, []));
  const ids = promotionExternalIds(ctx, id);
  let changed: string[] = [];
  for (const prov of ctx.metadata) {
    const ext = ids[prov.id];
    if (!ext || !prov.getPromotion) continue;
    let r: PromotionResult | null = null;
    try { r = await prov.getPromotion(ext); } catch (e) { ctx.log.warn('promotion refresh failed', { provider: prov.id, error: (e as Error).message }); continue; }
    if (!r) continue;
    const map: [string, string, any][] = [['description', 'description', r.description], ['country', 'country', r.country], ['website', 'website', r.website], ['logoUrl', 'logo_url', r.logoUrl], ['bannerUrl', 'banner_url', r.bannerUrl]];
    for (const [k, col, v] of map) {
      if (locked.has(k) || v == null || v === row[col]) continue;
      ctx.db.run(`UPDATE promotions SET ${col} = ?, updated_at = ? WHERE id = ?`, v, now(), id); changed.push(k);
    }
    for (const a of r.aliases) addPromotionAlias(ctx, id, a);
  }
  ctx.db.run('UPDATE promotions SET metadata_refreshed_at = ? WHERE id = ?', now(), id);
  if (changed.length) logActivity(ctx, { type: 'metadata.updated', entityType: 'promotion', entityId: id, message: `Promotion metadata refreshed (${changed.join(', ')})` });
  return presentPromotion(ctx, getPromotionRow(ctx, id));
}

export async function discoverEvents(ctx: AppContext, promotionId: string) {
  const row = getPromotionRow(ctx, promotionId);
  let ids = promotionExternalIds(ctx, promotionId);
  // Promotions added before the catalogue knew an id for another provider get it back-filled (never overwriting).
  if (ids.catalogue) {
    const extra = Object.entries(catalogueLinkedIds(ids.catalogue)).filter(([prov]) => !ids[prov]);
    for (const [prov, ext] of extra) ctx.db.run("INSERT OR IGNORE INTO external_ids (entity_type, entity_id, provider, external_id) VALUES ('promotion',?,?,?)", promotionId, prov, ext);
    if (extra.length) ids = promotionExternalIds(ctx, promotionId);
  }
  const summary = { created: 0, updated: 0, unchanged: 0, merged: 0, errors: [] as string[] };
  const results: EventResult[] = [];
  for (const prov of ctx.metadata) {
    if (!prov.listEvents || !ids[prov.id]) continue;
    try { results.push(...(await prov.listEvents({ name: row.name, externalIds: ids }))); }
    catch (e) { summary.errors.push(`${prov.id}: ${(e as Error).message}`); ctx.log.warn('event discovery failed', { provider: prov.id, promotion: row.name, error: (e as Error).message }); }
  }
  // Process lower-priority sources first so curated Wikipedia data (dates, venues) wins when two sources describe one event;
  // within a source, by date so multi-part events are processed in order.
  const priority = (p: string) => (p === 'wikipedia' ? 1 : 0);
  results.sort((a, b) => priority(a.provider) - priority(b.provider) || (a.date ?? '9999').localeCompare(b.date ?? '9999'));
  for (const r of results) {
    const out = upsertEventFromProvider(ctx, row.id, r);
    summary[out.action]++;
  }
  try { await fillMissingPosters(ctx, promotionId); } catch (e) { ctx.log.warn('poster lookup failed', { error: (e as Error).message }); }
  ctx.db.run('UPDATE promotions SET metadata_refreshed_at = ? WHERE id = ?', now(), promotionId);
  if (summary.created || summary.updated || summary.merged) logActivity(ctx, { type: 'event.discovery', entityType: 'promotion', entityId: promotionId, message: `Event discovery for ${row.name}: ${summary.created} new, ${summary.updated} updated, ${summary.merged} merged` });
  return summary;
}
