import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { j, now, parseJson, uuid } from '../core/db';
import type { ParsedRelease } from '../domain/types';
import { matchRelease } from '../matching/matcher';
import { parseRelease } from '../parser/release-parser';
import type { AppContext } from './context';
import { logActivity } from './activity';
import { HttpError, badRequest, conflict, notFound } from './errors';
import { eventMatchView, getEventRow, refreshEventStatus } from './events';
import { getMatchSettings, getSetting } from './settings';

/* ------------------------------------------------------------------ root folders */

export function presentRoot(r: any) {
  let free: number | null = null, total: number | null = null, accessible = false;
  try { const s = fs.statfsSync(r.path); free = Number(s.bavail) * Number(s.bsize); total = Number(s.blocks) * Number(s.bsize); accessible = true; } catch { /* inaccessible */ }
  return { id: r.id, path: r.path, name: r.name, enabled: !!r.enabled, isDefault: !!r.is_default, accessible, freeSpace: free, totalSpace: total };
}
export const listRoots = (ctx: AppContext) => ctx.db.all<any>('SELECT * FROM root_folders ORDER BY is_default DESC, id').map(presentRoot);
export function addRoot(ctx: AppContext, p: string, name?: string) {
  const abs = path.resolve(p);
  try { fs.mkdirSync(abs, { recursive: true }); fs.accessSync(abs, fs.constants.W_OK | fs.constants.R_OK); }
  catch (e) { throw badRequest(`Folder ${abs} is not writable by Wrestlarr: ${(e as Error).message}`); }
  if (ctx.db.get('SELECT 1 FROM root_folders WHERE path = ?', abs)) throw conflict('Root folder already exists');
  const first = !ctx.db.get('SELECT 1 FROM root_folders');
  const r = ctx.db.run('INSERT INTO root_folders (path,name,enabled,is_default,created_at) VALUES (?,?,1,?,?)', abs, name ?? null, first ? 1 : 0, now());
  logActivity(ctx, { type: 'library.root_added', message: `Root folder added: ${abs}` });
  return presentRoot(ctx.db.get('SELECT * FROM root_folders WHERE id = ?', Number(r.lastInsertRowid)));
}
export function updateRoot(ctx: AppContext, id: number, patch: { name?: string; enabled?: boolean; isDefault?: boolean }) {
  if (!ctx.db.get('SELECT 1 FROM root_folders WHERE id = ?', id)) throw notFound('Root folder');
  ctx.db.tx(() => {
    if (patch.isDefault) ctx.db.run('UPDATE root_folders SET is_default = 0');
    ctx.db.run('UPDATE root_folders SET name = COALESCE(?, name), enabled = COALESCE(?, enabled), is_default = COALESCE(?, is_default) WHERE id = ?', patch.name ?? null, patch.enabled === undefined ? null : patch.enabled ? 1 : 0, patch.isDefault === undefined ? null : patch.isDefault ? 1 : 0, id);
  });
  return presentRoot(ctx.db.get('SELECT * FROM root_folders WHERE id = ?', id));
}
/** Removing a root folder never touches files: media records keep their absolute paths. */
export function removeRoot(ctx: AppContext, id: number) {
  const r = ctx.db.get<any>('SELECT * FROM root_folders WHERE id = ?', id);
  if (!r) throw notFound('Root folder');
  const n = ctx.db.get<any>('SELECT COUNT(*) n FROM media_files WHERE root_folder_id = ?', id)!.n;
  ctx.db.run('DELETE FROM root_folders WHERE id = ?', id);
  if (r.is_default) ctx.db.run('UPDATE root_folders SET is_default = 1 WHERE id = (SELECT id FROM root_folders WHERE enabled = 1 ORDER BY id LIMIT 1)');
  logActivity(ctx, { type: 'library.root_removed', message: `Root folder removed: ${r.path}. ${n} tracked file(s) were kept on disk and in the database.` });
  return { removed: true, retainedFiles: n };
}
export function defaultRoot(ctx: AppContext) {
  return ctx.db.get<any>('SELECT * FROM root_folders WHERE enabled = 1 ORDER BY is_default DESC, id LIMIT 1');
}

/* ------------------------------------------------------------------ naming */

const ILLEGAL = /[<>:"/\\|?*\u0000-\u001f]/g;
export const sanitize = (s: string) => s.replace(ILLEGAL, '').replace(/\s+/g, ' ').replace(/^[\s.]+|[\s.]+$/g, '');

export function seriesName(ev: any, programmeName: string | null): string {
  if (ev.event_type === 'weekly_tv') return programmeName ?? ev.series_key ?? ev.name;
  if (ev.event_type === 'house_show') return ev.series_key ?? 'House Shows';
  if (ev.series_key) return ev.series_key;
  return ev.name.replace(/\s+(?:\d{1,3}|[IVXLC]{2,}|(?:19|20)\d{2})$/, '').trim() || ev.name;
}

export interface NameCtx { ev: any; promotionName: string; programmeName: string | null; quality: { resolution?: number | null; source?: string | null; codec?: string | null; group?: string | null }; part?: number | null; totalParts?: number; ext: string; promotionFolder?: string | null }

export function renderName(format: string, n: NameCtx): string {
  const q = [n.quality.resolution ? `${n.quality.resolution}p` : null, n.quality.source].filter(Boolean).join(' ');
  const dateStr = n.ev.event_date ?? 'TBD';
  const tokens: Record<string, string> = {
    'Promotion': n.promotionFolder || n.promotionName, 'Event Name': n.ev.name, 'Event Date': dateStr, 'Year': dateStr.slice(0, 4), 'Series': seriesName(n.ev, n.programmeName),
    'Programme': n.programmeName ?? '', 'Quality': q || 'Unknown', 'Resolution': n.quality.resolution ? `${n.quality.resolution}p` : '', 'Source': n.quality.source ?? '', 'Codec': n.quality.codec ?? '',
    'Release Group': n.quality.group ?? '', 'Season': n.ev.season ?? '', 'Episode': n.ev.episode_number != null ? String(n.ev.episode_number).padStart(2, '0') : '',
    'Part': n.totalParts && n.totalParts > 1 && n.part ? ` - part${n.part}` : '', 'Event Type': n.ev.event_type,
  };
  return format.replace(/\{([^}]+)\}/g, (_, k: string) => tokens[k.trim()] ?? '').replace(/\[\s*\]/g, '').replace(/\(\s*\)/g, '').replace(/\s{2,}/g, ' ');
}

export function buildDestination(ctx: AppContext, root: string, n: NameCtx): { relative: string; absolute: string } {
  const naming = getSetting(ctx, 'naming');
  const folder = renderName(naming.folderFormat, n).split('/').map(sanitize).filter(Boolean).join('/');
  const file = sanitize(renderName(naming.fileFormat, n)) + n.ext;
  const relative = path.posix.join(folder, file);
  const absolute = path.resolve(root, ...relative.split('/'));
  if (!absolute.startsWith(path.resolve(root) + path.sep)) throw badRequest('Naming format escapes the root folder');
  return { relative, absolute };
}

/* ------------------------------------------------------------------ file discovery & hashing */

export function isVideo(ctx: AppContext, file: string) { return getSetting(ctx, 'naming').videoExtensions.includes(path.extname(file).toLowerCase()); }

export function walkVideos(ctx: AppContext, p: string, minBytes: number): { file: string; size: number }[] {
  const out: { file: string; size: number }[] = [];
  const visit = (cur: string, depth: number) => {
    let st: fs.Stats; try { st = fs.statSync(cur); } catch { return; }
    if (st.isFile()) { if (isVideo(ctx, cur) && st.size >= minBytes && !/(^|[\s._-])sample([\s._-]|$)/i.test(path.basename(cur))) out.push({ file: cur, size: st.size }); return; }
    if (!st.isDirectory() || depth > 6) return;
    for (const e of fs.readdirSync(cur).sort()) visit(path.join(cur, e), depth + 1);
  };
  visit(p, 0);
  return out;
}

/** Cheap content fingerprint: size + first and last MiB. Good enough to spot the same file under a different name. */
export function fingerprint(file: string): string {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size; const h = crypto.createHash('sha1'); h.update(String(size));
    const len = Math.min(1 << 20, size); const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, 0); h.update(buf);
    if (size > len) { fs.readSync(fd, buf, 0, len, Math.max(0, size - len)); h.update(buf); }
    return h.digest('hex');
  } finally { fs.closeSync(fd); }
}

export function applyPathMappings(p: string, mappings: { remote: string; local: string }[] | undefined): string {
  for (const m of mappings ?? []) {
    const r = m.remote.replace(/\/+$/, '');
    if (p === r || p.startsWith(r + '/')) return path.join(m.local, p.slice(r.length));
  }
  return p;
}

/* ------------------------------------------------------------------ import */

export type ImportMode = 'hardlink' | 'copy' | 'move' | 'existing';
export interface ImportOutcome { imported: { fileId: string; path: string; mode: ImportMode }[]; skipped: { source: string; reason: string }[]; replaced: string[] }

function place(src: string, dest: string, mode: ImportMode, ctx: AppContext): ImportMode {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (mode === 'existing') return 'existing';
  if (mode === 'hardlink') {
    try { fs.linkSync(src, dest); return 'hardlink'; }
    catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'EXDEV' || code === 'EPERM' || code === 'ENOTSUP' || code === 'EMLINK' || code === 'EACCES') {
        ctx.log.warn('hardlink not possible, copying instead', { code });
        fs.copyFileSync(src, dest, fs.constants.COPYFILE_EXCL); return 'copy';
      }
      throw e;
    }
  }
  if (mode === 'copy') { fs.copyFileSync(src, dest, fs.constants.COPYFILE_EXCL); return 'copy'; }
  try { fs.renameSync(src, dest); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'EXDEV') { fs.copyFileSync(src, dest, fs.constants.COPYFILE_EXCL); fs.unlinkSync(src); } else throw e; }
  return 'move';
}

export function importPath(ctx: AppContext, eventId: string, sourcePath: string, opts: { mode?: ImportMode; downloadId?: string | null; parsedHint?: ParsedRelease; part?: number; replaceExisting?: boolean } = {}): ImportOutcome {
  const ev = getEventRow(ctx, eventId);
  const naming = getSetting(ctx, 'naming');
  const mode: ImportMode = opts.mode ?? naming.importMode;
  const root = defaultRoot(ctx);
  if (!root && mode !== 'existing') throw new HttpError(409, 'No root folder is configured. Add one under Settings → Media Management.', 'no_root_folder');
  if (!fs.existsSync(sourcePath)) throw new HttpError(404, `Source path not found: ${sourcePath}. If your download client runs in another container, add a remote path mapping.`, 'source_missing');
  const files = walkVideos(ctx, sourcePath, mode === 'existing' ? 0 : naming.minFileSizeMB * 1024 * 1024);
  if (!files.length) throw new HttpError(422, `No video files (≥ ${naming.minFileSizeMB} MB) found in ${sourcePath}`, 'no_video_files');
  const promo = ctx.db.get<any>('SELECT * FROM promotions WHERE id = ?', ev.promotion_id);
  const programme = ev.programme_id ? ctx.db.get<any>('SELECT name FROM programmes WHERE id = ?', ev.programme_id)?.name ?? null : null;
  const existingParts = ctx.db.get<any>('SELECT MAX(part) m FROM media_files WHERE event_id = ? AND missing = 0', eventId)!.m ?? 0;
  const out: ImportOutcome = { imported: [], skipped: [], replaced: [] };
  const created: string[] = [];   // for rollback of partially placed files on failure

  try {
    files.forEach((f, i) => {
      const parsed = parseRelease(path.basename(f.file));
      const hint = opts.parsedHint;
      const quality = { resolution: parsed.resolution ?? hint?.resolution, source: parsed.source ?? hint?.source, codec: parsed.codec ?? hint?.codec, group: parsed.group ?? hint?.group };
      const hash = fingerprint(f.file);
      const dupe = ctx.db.get<any>('SELECT id, path FROM media_files WHERE hash = ? AND missing = 0', hash);
      if (dupe) {
        out.skipped.push({ source: f.file, reason: `Duplicate of ${dupe.path}` });
        ctx.db.run("INSERT INTO import_history (download_id,event_id,source_path,dest_path,mode,status,error,created_at) VALUES (?,?,?,?,?,'skipped-duplicate',?,?)", opts.downloadId ?? null, eventId, f.file, dupe.path, mode, 'identical file already in library', now());
        return;
      }
      // A replacement (upgrade) starts again at part 1; otherwise a single new file becomes the next part of the event.
      const base = opts.replaceExisting ? 0 : existingParts;
      const part = opts.part ?? parsed.part ?? (files.length > 1 ? i + 1 : base + 1);
      const totalParts = Math.max(files.length, part);
      let dest: { relative: string; absolute: string };
      if (mode === 'existing') dest = { relative: path.basename(f.file), absolute: f.file };
      else {
        dest = buildDestination(ctx, root.path, { ev, promotionName: promo.name, programmeName: programme, quality, part, totalParts, ext: path.extname(f.file), promotionFolder: promo.folder_name });
        if (fs.existsSync(dest.absolute)) { out.skipped.push({ source: f.file, reason: `Destination already exists: ${dest.absolute}` }); ctx.db.run("INSERT INTO import_history (download_id,event_id,source_path,dest_path,mode,status,error,created_at) VALUES (?,?,?,?,?,'skipped-duplicate',?,?)", opts.downloadId ?? null, eventId, f.file, dest.absolute, mode, 'destination exists', now()); return; }
      }
      const used = place(f.file, dest.absolute, mode, ctx);
      if (mode !== 'existing') created.push(dest.absolute);
      const id = uuid();
      const rootId = mode === 'existing' ? (ctx.db.get<any>('SELECT id FROM root_folders WHERE ? LIKE path || \'/%\' ORDER BY length(path) DESC', f.file)?.id ?? null) : root!.id;
      ctx.db.run('INSERT INTO media_files (id,event_id,part,root_folder_id,path,relative_path,size,quality,resolution,codec,source,release_group,hash,import_mode,download_id,imported_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        id, eventId, part, rootId, dest.absolute, dest.relative, f.size, j(quality), quality.resolution ?? null, quality.codec ?? null, quality.source ?? null, quality.group ?? null, hash, used, opts.downloadId ?? null, now());
      ctx.db.run("INSERT INTO import_history (download_id,event_id,source_path,dest_path,mode,status,created_at) VALUES (?,?,?,?,?,'imported',?)", opts.downloadId ?? null, eventId, f.file, dest.absolute, used, now());
      out.imported.push({ fileId: id, path: dest.absolute, mode: used });
    });
  } catch (e) {
    // roll back files placed by this attempt (never touches the source for hardlink/copy; a 'move' source is already gone only for completed files)
    for (const c of created) { try { fs.unlinkSync(c); } catch { /* ignore */ } }
    const ids = out.imported.map((x) => x.fileId);
    for (const id of ids) ctx.db.run('DELETE FROM media_files WHERE id = ?', id);
    ctx.db.run("INSERT INTO import_history (download_id,event_id,source_path,mode,status,error,created_at) VALUES (?,?,?,?,'failed',?,?)", opts.downloadId ?? null, eventId, sourcePath, mode, (e as Error).message, now());
    throw new HttpError(500, `Import failed: ${(e as Error).message}`, 'import_failed');
  }
  if (!out.imported.length && !out.skipped.length) throw new HttpError(422, 'Nothing imported', 'import_failed');
  return out;
}

/** After a successful upgrade import: drop the superseded lower-quality files for the same parts. */
export function retireReplacedFiles(ctx: AppContext, eventId: string, keepFileIds: string[]): string[] {
  const keep = ctx.db.all<any>(`SELECT * FROM media_files WHERE id IN (${keepFileIds.map(() => '?').join(',') || "''"})`, ...keepFileIds);
  const removed: string[] = [];
  for (const k of keep) {
    const old = ctx.db.all<any>('SELECT * FROM media_files WHERE event_id = ? AND part = ? AND id != ? AND missing = 0 AND COALESCE(resolution,0) < COALESCE(?,0)', eventId, k.part, k.id, k.resolution);
    for (const o of old) {
      try { if (o.import_mode !== 'existing' && fs.existsSync(o.path)) fs.unlinkSync(o.path); } catch (e) { ctx.log.warn('could not delete replaced file', { error: (e as Error).message }); }
      ctx.db.run('DELETE FROM media_files WHERE id = ?', o.id);
      removed.push(o.path);
    }
  }
  if (removed.length) logActivity(ctx, { type: 'library.replaced', entityType: 'event', entityId: eventId, message: `Replaced ${removed.length} lower-quality file(s) after upgrade`, data: { removed } });
  return removed;
}

export function manualImport(ctx: AppContext, input: { eventId: string; sourcePath: string; mode?: ImportMode; part?: number; replace?: boolean }) {
  const out = importPath(ctx, input.eventId, input.sourcePath, { mode: input.mode, part: input.part, replaceExisting: input.replace });
  retireReplacedFiles(ctx, input.eventId, out.imported.map((i) => i.fileId));
  logActivity(ctx, { type: 'import.completed', entityType: 'event', entityId: input.eventId, message: `Manually imported ${out.imported.length} file(s) for ${getEventRow(ctx, input.eventId).name}`, data: { mode: input.mode } });
  refreshEventStatus(ctx, input.eventId);
  return out;
}

/* ------------------------------------------------------------------ library scan / health */

export function scanLibrary(ctx: AppContext) {
  const known = new Set(ctx.db.all<any>('SELECT path FROM media_files').map((r) => r.path));
  const settings = getMatchSettings(ctx);
  const events = ctx.db.all<any>('SELECT e.* FROM events e JOIN promotions p ON p.id = e.promotion_id WHERE p.removed_at IS NULL LIMIT 3000');
  const views = events.map((e) => ({ v: eventMatchView(ctx, e), e }));
  const unmapped: any[] = [];
  for (const r of ctx.db.all<any>('SELECT * FROM root_folders WHERE enabled = 1')) {
    for (const f of walkVideos(ctx, r.path, 0)) {
      if (known.has(f.file)) continue;
      const parsed = parseRelease(path.basename(f.file));
      const top = matchRelease(parsed, views.map((x) => x.v), settings).slice(0, 3).filter((m) => m.confidence >= settings.reviewThreshold)
        .map((m) => ({ eventId: m.eventId, name: events.find((e) => e.id === m.eventId)!.name, confidence: m.confidence, decision: m.decision }));
      unmapped.push({ path: f.file, size: f.size, rootFolderId: r.id, parsed: { resolution: parsed.resolution, source: parsed.source, group: parsed.group, date: parsed.date }, suggestions: top });
    }
  }
  return unmapped;
}

export function checkMissingFiles(ctx: AppContext) {
  let changed = 0;
  const touched = new Set<string>();
  for (const f of ctx.db.all<any>('SELECT id, event_id, path, missing FROM media_files')) {
    const exists = fs.existsSync(f.path);
    if (exists === !f.missing) continue;
    ctx.db.run('UPDATE media_files SET missing = ? WHERE id = ?', exists ? 0 : 1, f.id); changed++; touched.add(f.event_id);
    if (!exists) logActivity(ctx, { type: 'library.file_missing', level: 'warn', entityType: 'event', entityId: f.event_id, message: `File missing from disk: ${f.path}` });
  }
  for (const id of touched) refreshEventStatus(ctx, id);
  return { changed };
}

export function browse(p: string) {
  const abs = path.resolve(p || '/');
  let entries: { name: string; path: string; type: 'dir' | 'file' }[] = [];
  try { entries = fs.readdirSync(abs, { withFileTypes: true }).filter((d) => !d.name.startsWith('.')).map((d) => ({ name: d.name, path: path.join(abs, d.name), type: d.isDirectory() ? 'dir' as const : 'file' as const })).sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1)); }
  catch (e) { throw badRequest(`Cannot read ${abs}: ${(e as Error).message}`); }
  return { path: abs, parent: path.dirname(abs) === abs ? null : path.dirname(abs), entries };
}
void parseJson;

/**
 * Churn: delete library files for PPV and weekly events older than `storage.churnDays` to reclaim space.
 * Affected events are marked 'not-wanted' so they are not searched and downloaded again.
 * Files Wrestlarr only tracks in place ('existing' import mode, e.g. Sonarr/Radarr-owned) are left alone.
 */
export function churnOldEvents(ctx: AppContext, opts: { dryRun?: boolean } = {}) {
  const days = getSetting(ctx, 'storage').churnDays;
  if (!days || days <= 0) return { enabled: false, events: 0, files: 0, bytes: 0 };
  const cutoff = new Date(ctx.clock().getTime() - days * 86400000).toISOString().slice(0, 10);
  const rows = ctx.db.all<any>(`SELECT m.*, e.name event_name FROM media_files m JOIN events e ON e.id = m.event_id JOIN event_types t ON t.code = e.event_type
    WHERE t.content_type IN ('ppv','weekly') AND COALESCE(e.event_end_date, e.event_date) IS NOT NULL AND COALESCE(e.event_end_date, e.event_date) < ?
      AND COALESCE(m.import_mode,'') != 'existing'`, cutoff);
  const events = new Set<string>(); let files = 0, bytes = 0;
  for (const f of rows) {
    if (opts.dryRun) { events.add(f.event_id); files++; bytes += f.size; continue; }
    try { if (fs.existsSync(f.path)) fs.unlinkSync(f.path); } catch (e) { ctx.log.warn('churn: could not delete file', { path: f.path, error: (e as Error).message }); continue; }
    ctx.db.run('DELETE FROM media_files WHERE id = ?', f.id);
    events.add(f.event_id); files++; bytes += f.size;
  }
  if (!opts.dryRun) for (const id of events) {
    const left = ctx.db.get<any>('SELECT COUNT(*) n FROM media_files WHERE event_id = ?', id)!.n;
    if (left) continue;
    ctx.db.run("UPDATE events SET acquisition_status = 'not-wanted', updated_at = ? WHERE id = ?", now(), id);
    logActivity(ctx, { type: 'library.churned', entityType: 'event', entityId: id, message: `Churned: deleted files older than ${days} days`, data: { days } });
  }
  if (files && !opts.dryRun) ctx.log.info('churn finished', { events: events.size, files, bytes });
  return { enabled: true, events: events.size, files, bytes };
}
