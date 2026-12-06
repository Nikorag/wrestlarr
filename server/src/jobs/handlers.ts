import type { AppContext } from '../services/context';
import { logActivity } from '../services/activity';
import { runAutoSearch, runUpgradeSearch } from '../services/acquisition';
import { importDownload, syncDownloads } from '../services/downloads';
import { refreshAllEventStatuses } from '../services/events';
import { checkMissingFiles } from '../services/library';
import { discoverEvents, refreshPromotionMetadata } from '../services/promotions';
import { getSetting } from '../services/settings';
import { syncExternal, handoffDue } from '../services/external';
import { enqueue, type JobHandler, type ScheduledTask } from './queue';

export const HANDLERS: Record<string, JobHandler> = {
  'discover-events': async (ctx, p) => discoverEvents(ctx, p.promotionId),
  'refresh-promotion': async (ctx, p) => { await refreshPromotionMetadata(ctx, p.promotionId); return {}; },
  'auto-search': async (ctx) => runAutoSearch(ctx),
  'upgrade-search': async (ctx) => runUpgradeSearch(ctx),
  'sync-downloads': async (ctx) => {
    const r = await syncDownloads(ctx);
    for (const id of r.completed) enqueue(ctx, 'import-download', { downloadId: id }, { idempotencyKey: `import:${id}`, maxAttempts: 4 });
    return r;
  },
  'import-download': async (ctx, p) => importDownload(ctx, p.downloadId),
  'check-files': async (ctx) => checkMissingFiles(ctx),
  'refresh-statuses': async (ctx) => { refreshAllEventStatuses(ctx); return {}; },
  'sync-external': async (ctx) => ({ handoff: await handoffDue(ctx), sync: await syncExternal(ctx) }),
  'notify-upcoming': async (ctx) => notifyUpcoming(ctx),
  'cleanup': async (ctx) => {
    const a = ctx.db.run("DELETE FROM background_jobs WHERE status IN ('done','dead') AND finished_at < datetime('now','-14 day')");
    const b = ctx.db.run("DELETE FROM sessions WHERE expires_at < datetime('now')");
    return { jobs: Number(a.changes), sessions: Number(b.changes) };
  },
};

export function notifyUpcoming(ctx: AppContext) {
  const days = getSetting(ctx, 'notifications').upcomingDaysAhead;
  const rows = ctx.db.all<any>(`SELECT e.*, p.name pname FROM events e JOIN promotions p ON p.id = e.promotion_id WHERE p.removed_at IS NULL AND e.status IN ('scheduled','announced')
    AND e.event_date BETWEEN date('now') AND date('now', '+' || ? || ' day') AND e.acquisition_status = 'upcoming'`, days);
  let n = 0;
  for (const e of rows) {
    const key = `upcoming:${e.id}:${e.event_date}`;
    if (ctx.db.get('SELECT 1 FROM activity_log WHERE type = ? AND entity_id = ? AND data LIKE ?', 'event.upcoming', e.id, `%${key}%`)) continue;
    logActivity(ctx, { type: 'event.upcoming', entityType: 'event', entityId: e.id, message: `Upcoming: ${e.pname} – ${e.name} on ${e.event_date}`, data: { key } });
    void ctx.notifier?.notify('event.upcoming', 'Upcoming event', `${e.pname}: ${e.name} on ${e.event_date}`, { eventId: e.id });
    n++;
  }
  return { notified: n };
}

export function schedule(ctx: AppContext): ScheduledTask[] {
  const hrs = getSetting(ctx, 'metadata').refreshHours;
  return [
    { name: 'Event discovery', kind: 'discover-events', intervalSeconds: hrs * 3600, perPromotion: true },
    { name: 'Download monitor', kind: 'sync-downloads', intervalSeconds: 30 },
    { name: 'Automatic search', kind: 'auto-search', intervalSeconds: 15 * 60 },
    { name: 'Upgrade search', kind: 'upgrade-search', intervalSeconds: 24 * 3600 },
    { name: 'Status refresh', kind: 'refresh-statuses', intervalSeconds: 10 * 60 },
    { name: 'External sync', kind: 'sync-external', intervalSeconds: 2 * 60 },
    { name: 'File check', kind: 'check-files', intervalSeconds: 6 * 3600 },
    { name: 'Upcoming notices', kind: 'notify-upcoming', intervalSeconds: 3600 },
    { name: 'Cleanup', kind: 'cleanup', intervalSeconds: 24 * 3600 },
  ];
}
