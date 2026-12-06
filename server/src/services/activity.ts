import { j, now, parseJson } from '../core/db';
import type { AppContext } from './context';

export interface ActivityInput { type: string; message: string; level?: 'info' | 'warn' | 'error'; entityType?: string; entityId?: string; data?: object }

/** Append-only audit trail. Nothing in Wrestlarr silently discards history; every automation decision lands here. */
export function logActivity(ctx: AppContext, a: ActivityInput) {
  ctx.db.run('INSERT INTO activity_log (ts, level, type, entity_type, entity_id, message, data) VALUES (?,?,?,?,?,?,?)',
    ctx.clock().toISOString(), a.level ?? 'info', a.type, a.entityType ?? null, a.entityId ?? null, a.message, a.data ? j(a.data) : null);
}

export function listActivity(ctx: AppContext, opts: { limit?: number; offset?: number; type?: string; entityType?: string; entityId?: string; level?: string } = {}) {
  const where: string[] = []; const params: any[] = [];
  if (opts.type) { where.push('type LIKE ?'); params.push(opts.type.endsWith('*') ? opts.type.slice(0, -1) + '%' : opts.type); }
  if (opts.entityType) { where.push('entity_type = ?'); params.push(opts.entityType); }
  if (opts.entityId) { where.push('entity_id = ?'); params.push(opts.entityId); }
  if (opts.level) { where.push('level = ?'); params.push(opts.level); }
  const w = where.length ? 'WHERE ' + where.join(' AND ') : '';
  const total = ctx.db.get<{ n: number }>(`SELECT COUNT(*) n FROM activity_log ${w}`, ...params)!.n;
  const rows = ctx.db.all(`SELECT * FROM activity_log ${w} ORDER BY id DESC LIMIT ? OFFSET ?`, ...params, opts.limit ?? 50, opts.offset ?? 0)
    .map((r) => ({ ...r, data: parseJson(r.data, null) }));
  return { total, records: rows };
}
void now;
