import { j, parseJson } from '../core/db';
import type { AppContext } from '../services/context';

export interface JobRow { id: number; kind: string; payload: any; attempts: number; max_attempts: number }
export type JobHandler = (ctx: AppContext, payload: any, job: JobRow) => Promise<unknown>;

/** Backoff: 30s, 1m, 2m, 4m … capped at 1h. */
export const backoffMs = (attempt: number) => Math.min(3600_000, 30_000 * 2 ** Math.max(0, attempt - 1));

/**
 * Enqueue a persistent job. With an idempotency key at most one queued/running job exists per key,
 * so scheduled ticks and repeated triggers can never pile up duplicate work.
 */
export function enqueue(ctx: AppContext, kind: string, payload: object = {}, opts: { runAt?: Date; idempotencyKey?: string; maxAttempts?: number } = {}): { id: number | null; deduplicated: boolean } {
  const ts = ctx.clock().toISOString();
  try {
    const r = ctx.db.run('INSERT INTO background_jobs (kind,payload,status,run_at,max_attempts,idempotency_key,created_at) VALUES (?,?,?,?,?,?,?)',
      kind, j(payload), 'queued', (opts.runAt ?? ctx.clock()).toISOString(), opts.maxAttempts ?? 5, opts.idempotencyKey ?? null, ts);
    return { id: Number(r.lastInsertRowid), deduplicated: false };
  } catch (e) {
    if (/UNIQUE/i.test((e as Error).message)) return { id: null, deduplicated: true };
    throw e;
  }
}

/** Atomically claim the next runnable job. */
export function claim(ctx: AppContext): JobRow | null {
  return ctx.db.tx(() => {
    const row = ctx.db.get<any>("SELECT * FROM background_jobs WHERE status = 'queued' AND run_at <= ? ORDER BY run_at, id LIMIT 1", ctx.clock().toISOString());
    if (!row) return null;
    ctx.db.run("UPDATE background_jobs SET status='running', locked_at=?, attempts=attempts+1 WHERE id=?", ctx.clock().toISOString(), row.id);
    return { id: row.id, kind: row.kind, payload: parseJson(row.payload, {}), attempts: row.attempts + 1, max_attempts: row.max_attempts };
  });
}

/** Jobs left 'running' by a crashed process are returned to the queue. */
export function recoverStale(ctx: AppContext, olderThanMs = 15 * 60_000): number {
  const cutoff = new Date(ctx.clock().getTime() - olderThanMs).toISOString();
  return Number(ctx.db.run("UPDATE background_jobs SET status='queued', locked_at=NULL, last_error='recovered after crash' WHERE status='running' AND locked_at <= ?", cutoff).changes);
}

export async function runOne(ctx: AppContext, handlers: Record<string, JobHandler>): Promise<{ ran: boolean; status?: string }> {
  const job = claim(ctx);
  if (!job) return { ran: false };
  const handler = handlers[job.kind];
  try {
    if (!handler) throw new Error(`No handler for job kind ${job.kind}`);
    const result = await handler(ctx, job.payload, job);
    ctx.db.run("UPDATE background_jobs SET status='done', result=?, finished_at=?, locked_at=NULL, last_error=NULL WHERE id=?", j(result ?? null), ctx.clock().toISOString(), job.id);
    return { ran: true, status: 'done' };
  } catch (e) {
    const msg = (e as Error).message;
    if (job.attempts >= job.max_attempts) {
      ctx.db.run("UPDATE background_jobs SET status='dead', last_error=?, finished_at=?, locked_at=NULL WHERE id=?", msg, ctx.clock().toISOString(), job.id);
      ctx.log.error('job exhausted retries', { kind: job.kind, id: job.id, error: msg });
      return { ran: true, status: 'dead' };
    }
    const next = new Date(ctx.clock().getTime() + backoffMs(job.attempts));
    ctx.db.run("UPDATE background_jobs SET status='queued', last_error=?, run_at=?, locked_at=NULL WHERE id=?", msg, next.toISOString(), job.id);
    ctx.log.warn('job failed, will retry', { kind: job.kind, id: job.id, attempt: job.attempts, retryAt: next.toISOString(), error: msg });
    return { ran: true, status: 'retry' };
  }
}

export interface ScheduledTask { name: string; intervalSeconds: number; kind: string; payload?: object; perPromotion?: boolean }

/** Enqueue each due scheduled task (idempotent per task). */
export function tickScheduler(ctx: AppContext, tasks: ScheduledTask[]): number {
  let n = 0;
  const nowMs = ctx.clock().getTime();
  for (const t of tasks) {
    const row = ctx.db.get<any>('SELECT * FROM scheduled_tasks WHERE name = ?', t.name);
    if (!row) ctx.db.run('INSERT INTO scheduled_tasks (name, interval_seconds) VALUES (?,?)', t.name, t.intervalSeconds);
    else if (row.interval_seconds !== t.intervalSeconds) ctx.db.run('UPDATE scheduled_tasks SET interval_seconds=? WHERE name=?', t.intervalSeconds, t.name);
    const cur = row ?? { enabled: 1, last_enqueued_at: null };
    if (!cur.enabled) continue;
    if (cur.last_enqueued_at && nowMs - Date.parse(cur.last_enqueued_at) < t.intervalSeconds * 1000) continue;
    ctx.db.run('UPDATE scheduled_tasks SET last_enqueued_at = ? WHERE name = ?', ctx.clock().toISOString(), t.name);
    if (t.perPromotion) {
      for (const p of ctx.db.all<any>('SELECT id FROM promotions WHERE removed_at IS NULL AND monitored = 1')) { if (!enqueue(ctx, t.kind, { promotionId: p.id }, { idempotencyKey: `${t.kind}:${p.id}` }).deduplicated) n++; }
    } else if (!enqueue(ctx, t.kind, t.payload ?? {}, { idempotencyKey: t.kind }).deduplicated) n++;
  }
  return n;
}

export function jobStats(ctx: AppContext) {
  return {
    counts: Object.fromEntries(ctx.db.all<any>('SELECT status, COUNT(*) n FROM background_jobs GROUP BY status').map((r) => [r.status, r.n])),
    recent: ctx.db.all<any>('SELECT id, kind, status, attempts, max_attempts, last_error, run_at, finished_at FROM background_jobs ORDER BY id DESC LIMIT 50'),
    schedule: ctx.db.all<any>('SELECT * FROM scheduled_tasks ORDER BY name'),
  };
}
