import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { testCtx, tmpDir, MockProvider, WWE, ev } from './helpers';
import type { AppContext } from '../src/services/context';
import { addPromotion } from '../src/services/promotions';
import { addRoot, churnOldEvents } from '../src/services/library';
import { ensureDefaultProfiles } from '../src/services/profiles';
import { getEventRow, queryEvents, refreshEventStatus } from '../src/services/events';
import { setSetting } from '../src/services/settings';
import { grabRelease } from '../src/services/acquisition';
import { uuid } from '../src/core/db';

let ctx: AppContext; let eventId: string; let lib: string;
beforeEach(async () => {
  ctx = testCtx({ metadata: [new MockProvider([WWE], [ev({ externalId: 'wm42', name: 'WrestleMania 42', date: '2026-04-18', time: '23:00' })])] });
  ensureDefaultProfiles(ctx);
  lib = tmpDir('lib-'); addRoot(ctx, lib);
  const promo = await addPromotion(ctx, { provider: 'mock', externalId: 'wwe-1', monitorFrom: null });
  eventId = queryEvents(ctx, { promotionId: promo.id }).records[0].id;
});

function addFile(mode = 'copy') {
  const p = path.join(lib, `${uuid()}.mkv`); fs.writeFileSync(p, 'x');
  ctx.db.run('INSERT INTO media_files (id,event_id,part,path,size,import_mode,imported_at) VALUES (?,?,?,?,?,?,?)', uuid(), eventId, 1, p, 1000, mode, new Date().toISOString());
  return p;
}

describe('max size', () => {
  it('refuses an automatic grab over the global max size but allows a manual override', async () => {
    setSetting(ctx, 'storage', { maxSizeGB: 5 });
    const id = uuid();
    ctx.db.run('INSERT INTO releases (id,guid,indexer,source,title,protocol,size,download_url,parsed,first_seen_at) VALUES (?,?,?,?,?,?,?,?,?,?)', id, 'g', 'x', 'prowlarr', 'WWE WrestleMania 42 1080p', 'torrent', 9 * 1024 ** 3, 'http://x/y.torrent', '{}', new Date().toISOString());
    await expect(grabRelease(ctx, eventId, id)).rejects.toMatchObject({ code: 'size_max' });
    // manual grab passes the size check (it then fails later for lack of a download client)
    await expect(grabRelease(ctx, eventId, id, { manual: true })).rejects.not.toMatchObject({ code: 'size_max' });
  });
});

describe('churn', () => {
  it('does nothing when off', () => { addFile(); expect(churnOldEvents(ctx).enabled).toBe(false); });
  it('deletes old PPV files, keeps the event from being re-searched', () => {
    const p = addFile();
    ctx.clock = () => new Date('2026-08-01T12:00:00Z');
    setSetting(ctx, 'storage', { churnDays: 30 });
    const r = churnOldEvents(ctx, { dryRun: true });
    expect(r.files).toBe(1); expect(fs.existsSync(p)).toBe(true);
    const done = churnOldEvents(ctx);
    expect(done.files).toBe(1); expect(fs.existsSync(p)).toBe(false);
    refreshEventStatus(ctx, eventId);
    expect(getEventRow(ctx, eventId).acquisition_status).toBe('not-wanted');
  });
  it('leaves recent events and externally-tracked files alone', () => {
    const p = addFile('existing');
    ctx.clock = () => new Date('2026-08-01T12:00:00Z');
    setSetting(ctx, 'storage', { churnDays: 30 });
    expect(churnOldEvents(ctx).files).toBe(0); expect(fs.existsSync(p)).toBe(true);
    setSetting(ctx, 'storage', { churnDays: 36500 });
    addFile(); expect(churnOldEvents(ctx).files).toBe(0);
  });
});
