import type { AppContext } from '../services/context';
import { HANDLERS, schedule } from './handlers';
import { recoverStale, runOne, tickScheduler } from './queue';

/** In-process worker: ticks the scheduler and drains the persistent queue. Jobs survive restarts. */
export function startWorker(ctx: AppContext, opts: { concurrency?: number; pollMs?: number } = {}) {
  const concurrency = opts.concurrency ?? 2;
  let stopped = false; let active = 0;
  const recovered = recoverStale(ctx, 0);   // anything still 'running' at startup belongs to a dead process
  if (recovered) ctx.log.warn('recovered jobs from previous run', { recovered });
  const loop = async () => {
    if (stopped) return;
    try { tickScheduler(ctx, schedule(ctx)); } catch (e) { ctx.log.error('scheduler tick failed', { error: (e as Error).message }); }
    while (!stopped && active < concurrency) {
      active++;
      const p = runOne(ctx, HANDLERS).catch((e) => { ctx.log.error('worker error', { error: (e as Error).message }); return { ran: false }; }).finally(() => { active--; });
      const r = await Promise.race([p, new Promise<null>((res) => setTimeout(() => res(null), 50))]);
      if (r && !r.ran) break;
      if (!r) break;   // job still running; let the next tick start more
    }
  };
  const t = setInterval(loop, opts.pollMs ?? 2000);
  void loop();
  return { stop: async () => { stopped = true; clearInterval(t); const start = Date.now(); while (active > 0 && Date.now() - start < 10000) await new Promise((r) => setTimeout(r, 100)); } };
}
