import { now, parseJson } from '../core/db';
import type { ClientItem } from '../downloadclients';
import type { AppContext } from './context';
import { logActivity } from './activity';
import { recordAttempt } from './acquisition';
import { HttpError, notFound } from './errors';
import { getEventRow, refreshEventStatus } from './events';
import { adapterFor } from './integrations';
import { applyPathMappings, importPath, retireReplacedFiles } from './library';
import { parseRelease } from '../parser/release-parser';

const ACTIVE = ['queued', 'downloading', 'paused'];
const clientHealth = new Map<number, { ok: boolean; since: number }>();

export const presentDownload = (r: any) => ({
  id: r.id, eventId: r.event_id, releaseId: r.release_id, clientId: r.client_id, clientName: r.client_name, title: r.title, protocol: r.protocol, state: r.state, progress: r.progress, size: r.size, speed: r.speed, eta: r.eta,
  savePath: r.save_path, error: r.error, addedAt: r.added_at, completedAt: r.completed_at, importedAt: r.imported_at,
});

export function listDownloads(ctx: AppContext, opts: { active?: boolean; eventId?: string; limit?: number } = {}) {
  const w: string[] = []; const p: any[] = [];
  if (opts.active) w.push("state IN ('queued','downloading','paused','completed','importing','import-failed','failed')"), w.push("state != 'failed' OR added_at > datetime('now','-2 day')");
  if (opts.eventId) { w.push('event_id = ?'); p.push(opts.eventId); }
  const where = w.length ? 'WHERE ' + w.map((x) => `(${x})`).join(' AND ') : '';
  return ctx.db.all<any>(`SELECT d.*, e.name event_name, pr.name promotion_name FROM downloads d LEFT JOIN events e ON e.id = d.event_id LEFT JOIN promotions pr ON pr.id = e.promotion_id ${where} ORDER BY d.added_at DESC LIMIT ?`, ...p, opts.limit ?? 200)
    .map((r) => ({ ...presentDownload(r), eventName: r.event_name, promotionName: r.promotion_name }));
}

function setHealth(ctx: AppContext, c: any, ok: boolean, message?: string) {
  const prev = clientHealth.get(c.id);
  clientHealth.set(c.id, { ok, since: prev && prev.ok === ok ? prev.since : Date.now() });
  if (prev && prev.ok !== ok || (!prev && !ok)) {
    logActivity(ctx, { type: ok ? 'integration.recovered' : 'integration.unavailable', level: ok ? 'info' : 'warn', message: ok ? `${c.name} is reachable again` : `${c.name} is unreachable: ${message}` });
    if (!ok) void ctx.notifier?.notify('integration.unavailable', 'Download client unavailable', `${c.name}: ${message}`);
  }
}
export const downloadClientHealth = (id: number) => clientHealth.get(id) ?? null;

/** Reconcile tracked downloads with each client's queue. Returns ids that completed and need importing. */
export async function syncDownloads(ctx: AppContext): Promise<{ completed: string[]; failed: string[]; unreachable: string[] }> {
  const result = { completed: [] as string[], failed: [] as string[], unreachable: [] as string[] };
  const clients = ctx.db.all<any>('SELECT * FROM download_clients WHERE enabled = 1');
  for (const c of clients) {
    const tracked = ctx.db.all<any>(`SELECT * FROM downloads WHERE client_id = ? AND state IN ('queued','downloading','paused')`, c.id);
    if (!tracked.length) { continue; }
    let items: ClientItem[];
    try { items = await adapterFor(ctx, { type: c.type, category: c.category, cfg: ctx.secrets.open(parseJson<any>(c.config, {}), ['password', 'apiKey']) }).list(); setHealth(ctx, c, true); }
    catch (e) { setHealth(ctx, c, false, (e as Error).message); result.unreachable.push(c.name); continue; }
    const byId = new Map(items.map((i) => [i.id.toLowerCase(), i]));
    for (const d of tracked) {
      const item = d.client_item_id ? byId.get(String(d.client_item_id).toLowerCase()) : undefined;
      if (!item) {
        // Grace period for freshly-added items that haven't appeared in the client's list yet.
        if (Date.now() - Date.parse(d.added_at) < 5 * 60000) continue;
        ctx.db.run("UPDATE downloads SET state='removed', updated_at=? WHERE id=?", now(), d.id);
        closeAcquisition(ctx, d, 'cancelled', 'Download disappeared from the client queue (removed outside Wrestlarr)');
        logActivity(ctx, { type: 'download.removed', level: 'warn', entityType: 'event', entityId: d.event_id, message: `"${d.title}" is no longer in ${c.name}; marked as removed` });
        continue;
      }
      if (item.state === 'failed') { failDownload(ctx, d, item.error ?? 'Download failed in client'); result.failed.push(d.id); continue; }
      const state = item.state === 'completed' ? 'completed' : item.state;
      ctx.db.run('UPDATE downloads SET state=?, progress=?, size=COALESCE(?,size), speed=?, eta=?, save_path=?, updated_at=?, completed_at=CASE WHEN ?=\'completed\' AND completed_at IS NULL THEN ? ELSE completed_at END WHERE id=?',
        state, item.progress, item.size || null, item.speed, item.eta, item.savePath, now(), state, now(), d.id);
      if (state === 'completed') {
        ctx.db.run("UPDATE acquisitions SET state='importing', updated_at=? WHERE id=? AND state='downloading'", now(), d.acquisition_id);
        result.completed.push(d.id);
        if (d.event_id) refreshEventStatus(ctx, d.event_id);
      }
    }
  }
  return result;
}

function closeAcquisition(ctx: AppContext, d: any, state: 'failed' | 'cancelled' | 'imported', msg?: string) {
  if (!d.acquisition_id) return;
  ctx.db.run('UPDATE acquisitions SET state=?, closed_at=?, updated_at=? WHERE id=?', state, now(), now(), d.acquisition_id);
  if (state !== 'imported') recordAttempt(ctx, { acquisitionId: d.acquisition_id, eventId: d.event_id, owner: 'native', kind: 'grab', status: 'failed', releaseId: d.release_id, downloadId: d.id, message: msg });
  if (d.event_id) refreshEventStatus(ctx, d.event_id);
}

export function failDownload(ctx: AppContext, d: any, error: string) {
  ctx.db.run("UPDATE downloads SET state='failed', error=?, updated_at=? WHERE id=?", error, now(), d.id);
  const ev = d.event_id ? getEventRow(ctx, d.event_id) : null;
  if (d.acquisition_id) {
    ctx.db.run("UPDATE acquisitions SET state='failed', closed_at=?, updated_at=? WHERE id=?", now(), now(), d.acquisition_id);
    recordAttempt(ctx, { acquisitionId: d.acquisition_id, eventId: d.event_id, owner: 'native', kind: 'grab', status: 'failed', releaseId: d.release_id, downloadId: d.id, message: error, rejections: [{ code: 'download_failed', message: error, action: 'Wrestlarr will skip this release and try another on the next search.' }] });
  }
  logActivity(ctx, { type: 'download.failed', level: 'error', entityType: 'event', entityId: d.event_id, message: `Download failed: "${d.title}": ${error}` });
  void ctx.notifier?.notify('acquisition.failed', 'Download failed', `${ev?.name ?? d.title}: ${error}`, { eventId: d.event_id });
  if (d.event_id) refreshEventStatus(ctx, d.event_id);
}

/** Import a completed download. Idempotent; the source is never removed unless the import fully succeeded and settings allow it. */
export async function importDownload(ctx: AppContext, downloadId: string, opts: { force?: boolean } = {}) {
  const d = ctx.db.get<any>('SELECT * FROM downloads WHERE id = ?', downloadId);
  if (!d) throw notFound('Download');
  if (d.state === 'imported') return { alreadyImported: true };
  if (!['completed', 'import-failed', 'importing'].includes(d.state) && !opts.force) throw new HttpError(409, `Download is ${d.state}, not completed`, 'not_completed');
  if (!d.event_id) throw new HttpError(409, 'Download is not associated with an event; use manual import', 'no_event');
  const client = d.client_id ? ctx.db.get<any>('SELECT * FROM download_clients WHERE id = ?', d.client_id) : null;
  const ccfg = client ? ctx.secrets.open(parseJson<any>(client.config, {}), ['password', 'apiKey']) : {};
  ctx.db.run("UPDATE downloads SET state='importing', updated_at=? WHERE id=?", now(), downloadId);
  const local = applyPathMappings(d.save_path ?? '', ccfg.pathMappings);
  try {
    if (!d.save_path) throw new HttpError(422, 'Download client did not report a save path', 'source_missing');
    const rel = d.release_id ? ctx.db.get<any>('SELECT title FROM releases WHERE id = ?', d.release_id) : null;
    const isUpgrade = !!d.acquisition_id && !!ctx.db.get("SELECT 1 FROM acquisition_attempts WHERE acquisition_id = ? AND kind = 'upgrade'", d.acquisition_id);
    const out = importPath(ctx, d.event_id, local, { downloadId: d.id, parsedHint: parseRelease(rel?.title ?? d.title), replaceExisting: isUpgrade });
    const removed = retireReplacedFiles(ctx, d.event_id, out.imported.map((i) => i.fileId));
    ctx.db.run("UPDATE downloads SET state='imported', imported_at=?, error=NULL, updated_at=? WHERE id=?", now(), now(), downloadId);
    closeAcquisition(ctx, d, 'imported');
    const ev = getEventRow(ctx, d.event_id);
    logActivity(ctx, { type: 'import.completed', entityType: 'event', entityId: d.event_id, message: `Imported ${out.imported.length} file(s) for ${ev.name}${out.skipped.length ? ` (${out.skipped.length} skipped)` : ''}`, data: { files: out.imported, skipped: out.skipped, replaced: removed } });
    void ctx.notifier?.notify('import.completed', 'Event acquired', `${ev.name} was imported`, { eventId: d.event_id });
    void ctx.notifier?.notify('acquisition.completed', 'Event acquired', `${ev.name}`, { eventId: d.event_id });
    // Source cleanup only after success, and only when configured; torrents keep seeding by default.
    if (client && d.client_item_id && (client.remove_completed || false)) {
      try { await adapterFor(ctx, { type: client.type, category: client.category, cfg: ccfg }).remove(d.client_item_id, false); } catch (e) { ctx.log.warn('could not remove completed item from client', { error: (e as Error).message }); }
    }
    refreshEventStatus(ctx, d.event_id);
    return { imported: out.imported.length, skipped: out.skipped.length };
  } catch (e) {
    const msg = (e as Error).message;
    ctx.db.run("UPDATE downloads SET state='import-failed', error=?, updated_at=? WHERE id=?", msg, now(), downloadId);
    ctx.db.run("UPDATE acquisitions SET state='importing', updated_at=? WHERE id=?", now(), d.acquisition_id);
    recordAttempt(ctx, { acquisitionId: d.acquisition_id, eventId: d.event_id, owner: 'native', kind: 'import', status: 'failed', releaseId: d.release_id, downloadId: d.id, message: msg, rejections: [{ code: 'import_failed', message: msg, action: 'Check path mappings and permissions, then use "Retry import".' }] });
    logActivity(ctx, { type: 'import.failed', level: 'error', entityType: 'event', entityId: d.event_id, message: `Import failed for "${d.title}": ${msg}` });
    void ctx.notifier?.notify('import.failed', 'Import failed', `${d.title}: ${msg}`, { eventId: d.event_id });
    throw e;
  }
}

async function withAdapter<T>(ctx: AppContext, d: any, fn: (a: ReturnType<typeof adapterFor>, itemId: string) => Promise<T>): Promise<T> {
  const c = d.client_id ? ctx.db.get<any>('SELECT * FROM download_clients WHERE id = ?', d.client_id) : null;
  if (!c || !d.client_item_id) throw new HttpError(409, 'Download is not attached to a client');
  return fn(adapterFor(ctx, { type: c.type, category: c.category, cfg: ctx.secrets.open(parseJson<any>(c.config, {}), ['password', 'apiKey']) }), d.client_item_id);
}
const row = (ctx: AppContext, id: string) => { const d = ctx.db.get<any>('SELECT * FROM downloads WHERE id = ?', id); if (!d) throw notFound('Download'); return d; };
export async function pauseDownload(ctx: AppContext, id: string) { const d = row(ctx, id); await withAdapter(ctx, d, (a, i) => a.pause(i)); ctx.db.run("UPDATE downloads SET state='paused' WHERE id=?", id); }
export async function resumeDownload(ctx: AppContext, id: string) { const d = row(ctx, id); await withAdapter(ctx, d, (a, i) => a.resume(i)); ctx.db.run("UPDATE downloads SET state='downloading' WHERE id=?", id); }
export async function removeDownload(ctx: AppContext, id: string, opts: { deleteData?: boolean } = {}) {
  const d = row(ctx, id);
  try { await withAdapter(ctx, d, (a, i) => a.remove(i, !!opts.deleteData)); } catch (e) { if (!(e instanceof HttpError)) throw e; }
  ctx.db.run("UPDATE downloads SET state='removed', updated_at=? WHERE id=?", now(), id);
  if (ACTIVE.includes(d.state) || d.state === 'completed' || d.state === 'import-failed') closeAcquisition(ctx, d, 'cancelled', 'Removed by user');
  logActivity(ctx, { type: 'download.removed', entityType: 'event', entityId: d.event_id, message: `Download removed: ${d.title}` });
}
