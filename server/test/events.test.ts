import { describe, it, expect } from 'vitest';
import { testCtx, MockProvider, WWE, ev } from './helpers';
import { addPromotion, discoverEvents, getMonitoring, removePromotion, searchPromotions, setMonitoring, updatePromotion } from '../src/services/promotions';
import { createManualEvent, findDuplicate, mergeEvents, queryEvents, updateEvent, upsertEventFromProvider, isEventMonitored, getEventRow } from '../src/services/events';
import { CatalogueProvider } from '../src/metadata/catalogue';

const setup = async (events = [] as any[]) => {
  const p = new MockProvider([WWE], events);
  const ctx = testCtx({ metadata: [p] });
  const promo = await addPromotion(ctx, { provider: 'mock', externalId: 'wwe-1', discoverEvents: false, monitorFrom: null });
  return { ctx, p, promo };
};

describe('promotions', () => {
  it('searches the catalogue by name, partial name and alias', async () => {
    const ctx = testCtx({ metadata: [new CatalogueProvider()] });
    expect((await searchPromotions(ctx, 'WWE')).results[0].name).toBe('WWE');
    expect((await searchPromotions(ctx, 'new japan')).results[0].name).toBe('NJPW');
    expect((await searchPromotions(ctx, 'Impact')).results[0].name).toBe('TNA Wrestling');
    expect((await searchPromotions(ctx, 'ring of')).results.map((r) => r.name)).toContain('Ring of Honor');
  });
  it('adds from provider with sane monitoring defaults (house shows off)', async () => {
    const { promo } = await setup();
    const m = Object.fromEntries(promo.monitoring.map((x) => [x.contentType, x.enabled]));
    expect(m).toEqual({ ppv: true, weekly: false, house: false, tournament: true, special: true });
    expect(promo.aliases).toContain('World Wrestling Entertainment');
    expect(promo.programmes.map((p) => p.name)).toContain('Raw');
  });
  it('rejects duplicates and supports manual promotions', async () => {
    const { ctx } = await setup();
    await expect(addPromotion(ctx, { provider: 'mock', externalId: 'wwe-1' })).rejects.toMatchObject({ status: 409 });
    const m = await addPromotion(ctx, { manual: { name: 'Local Indy Fed', country: 'UK' }, monitoring: { weekly: true } });
    expect(m.externalIds.manual).toBeTruthy();
    expect(m.monitoring.find((x) => x.contentType === 'weekly')!.enabled).toBe(true);
  });
  it('edits metadata and locks edited fields against refresh', async () => {
    const { ctx, promo } = await setup();
    const u = updatePromotion(ctx, promo.id, { description: 'Mine', aliases: ['WWE', 'The E'] });
    expect(u.lockedFields).toContain('description');
    expect(u.aliases).toContain('The E');
  });
  it('removal is soft: events and files survive and re-adding restores', async () => {
    const { ctx, promo } = await setup([ev({ externalId: '1', name: 'Royal Rumble', date: '2026-01-31' })]);
    await discoverEvents(ctx, promo.id);
    const evId = queryEvents(ctx, { promotionId: promo.id }).records[0].id;
    ctx.db.run("INSERT INTO media_files (id,event_id,path,size,imported_at) VALUES ('f1',?, '/x/a.mkv', 100, '2026-01-01')", evId);
    const r = removePromotion(ctx, promo.id);
    expect(r).toMatchObject({ retainedEvents: 1, retainedFiles: 1 });
    expect(ctx.db.get<any>('SELECT COUNT(*) n FROM media_files')!.n).toBe(1);
    expect(ctx.db.get<any>('SELECT COUNT(*) n FROM events')!.n).toBe(1);
    const again = await addPromotion(ctx, { provider: 'mock', externalId: 'wwe-1', discoverEvents: false });
    expect(again.id).toBe(promo.id);
  });
});

describe('event monitoring', () => {
  it('derives monitoring per content type and keeps house shows independent of PPVs', async () => {
    const { ctx, promo } = await setup();
    const ppv = upsertEventFromProvider(ctx, promo.id, ev({ externalId: '1', name: 'Backlash', date: '2026-05-02' })).eventId;
    const house = upsertEventFromProvider(ctx, promo.id, ev({ externalId: '2', name: 'WWE Live Pittsburgh', type: 'house_show', date: '2026-05-03' })).eventId;
    expect(isEventMonitored(ctx, getEventRow(ctx, ppv))).toBe(true);
    expect(isEventMonitored(ctx, getEventRow(ctx, house))).toBe(false);
    setMonitoring(ctx, promo.id, [{ contentType: 'house', enabled: true, scope: 'selected', selected: [house] }]);
    expect(isEventMonitored(ctx, getEventRow(ctx, house))).toBe(true);
    const house2 = upsertEventFromProvider(ctx, promo.id, ev({ externalId: '3', name: 'WWE Live Cleveland', type: 'house_show', date: '2026-05-04' })).eventId;
    expect(isEventMonitored(ctx, getEventRow(ctx, house2))).toBe(false);          // selected scope: only chosen events
    setMonitoring(ctx, promo.id, [{ contentType: 'ppv', enabled: false }]);
    expect(isEventMonitored(ctx, getEventRow(ctx, ppv))).toBe(false);
    expect(isEventMonitored(ctx, getEventRow(ctx, house))).toBe(true);             // unaffected
    expect(getMonitoring(ctx, promo.id).find((m) => m.contentType === 'house')!.scope).toBe('selected');
  });
  it('per-event override beats promotion config; paused promotion disables all', async () => {
    const { ctx, promo } = await setup();
    const id = upsertEventFromProvider(ctx, promo.id, ev({ externalId: '1', name: 'Backlash', date: '2026-05-02' })).eventId;
    updateEvent(ctx, id, { monitored: false });
    expect(isEventMonitored(ctx, getEventRow(ctx, id))).toBe(false);
    updateEvent(ctx, id, { monitored: null });
    expect(isEventMonitored(ctx, getEventRow(ctx, id))).toBe(true);
    updatePromotion(ctx, promo.id, { monitored: false });
    expect(isEventMonitored(ctx, getEventRow(ctx, id))).toBe(false);
  });
});

describe('event identity and dedupe', () => {
  it('keeps one persistent id when provider renames, re-dates and moves an event', async () => {
    const { ctx, promo } = await setup();
    const a = upsertEventFromProvider(ctx, promo.id, ev({ externalId: 'x1', name: 'Summer Slam', date: '2026-08-01', venue: 'Old Arena' }));
    const b = upsertEventFromProvider(ctx, promo.id, ev({ externalId: 'x1', name: 'SummerSlam 2026', date: '2026-08-08', venue: 'New Stadium' }));
    expect(b.eventId).toBe(a.eventId);
    expect(b.action).toBe('updated');
    const e = getEventRow(ctx, a.eventId);
    expect(e).toMatchObject({ name: 'SummerSlam 2026', event_date: '2026-08-08', venue: 'New Stadium' });
    expect(ctx.db.all<any>('SELECT alias FROM event_aliases WHERE event_id = ?', a.eventId).map((x) => x.alias)).toContain('Summer Slam');
    expect(ctx.db.get<any>("SELECT COUNT(*) n FROM activity_log WHERE type='metadata.updated'")!.n).toBeGreaterThan(0);
    expect(upsertEventFromProvider(ctx, promo.id, ev({ externalId: 'x1', name: 'SummerSlam 2026', date: '2026-08-08', venue: 'New Stadium' })).action).toBe('unchanged');
  });
  it('merges a second provider\'s record into the same event instead of duplicating', async () => {
    const { ctx, promo } = await setup();
    const a = upsertEventFromProvider(ctx, promo.id, ev({ externalId: 'm1', name: 'WrestleMania 42', date: '2026-04-18' }));
    const b = upsertEventFromProvider(ctx, promo.id, { ...ev({ externalId: 'other-9', name: 'WrestleMania XLII', date: '2026-04-19' }), provider: 'other' });
    expect(b).toMatchObject({ action: 'merged', eventId: a.eventId });
    expect(ctx.db.get<any>('SELECT COUNT(*) n FROM events')!.n).toBe(1);
    expect(ctx.db.all<any>("SELECT provider FROM external_ids WHERE entity_type='event'").length).toBe(2);
  });
  it('does not merge different editions or different weekly episodes', async () => {
    const { ctx, promo } = await setup();
    upsertEventFromProvider(ctx, promo.id, ev({ externalId: '1', name: 'WrestleMania 41', date: '2025-04-19' }));
    upsertEventFromProvider(ctx, promo.id, ev({ externalId: '2', name: 'WrestleMania 42', date: '2026-04-18' }));
    upsertEventFromProvider(ctx, promo.id, ev({ externalId: '3', name: 'RAW #1702', type: 'weekly_tv', date: '2026-01-06', programmeName: 'Raw' }));
    upsertEventFromProvider(ctx, promo.id, ev({ externalId: '4', name: 'RAW #1703', type: 'weekly_tv', date: '2026-01-13', programmeName: 'Raw' }));
    expect(ctx.db.get<any>('SELECT COUNT(*) n FROM events')!.n).toBe(4);
  });
  it('detects duplicates for manual creation', async () => {
    const { ctx, promo } = await setup([ev({ externalId: '1', name: 'Royal Rumble', date: '2026-01-31', venue: 'Dome' })]);
    await discoverEvents(ctx, promo.id);
    expect(findDuplicate(ctx, promo.id, { name: 'WWE Royal Rumble', date: '2026-02-01' })).toBeTruthy();
    expect(() => createManualEvent(ctx, { promotionId: promo.id, name: 'Royal Rumble', date: '2026-01-31' })).toThrow(/existing event/);
    expect(createManualEvent(ctx, { promotionId: promo.id, name: 'Royal Rumble', date: '2027-01-30' }).id).toBeTruthy();
  });
  it('folds multi-day parts into one event with a date range', async () => {
    const { ctx, promo } = await setup();
    const a = upsertEventFromProvider(ctx, promo.id, ev({ externalId: 'p1', name: 'WrestleMania 42 Saturday', parentName: 'WrestleMania 42', partNumber: 1, partName: 'Saturday', date: '2026-04-18' }));
    const b = upsertEventFromProvider(ctx, promo.id, ev({ externalId: 'p2', name: 'WrestleMania 42 Sunday', parentName: 'WrestleMania 42', partNumber: 2, partName: 'Sunday', date: '2026-04-19' }));
    expect(b.eventId).toBe(a.eventId);
    const e = getEventRow(ctx, a.eventId);
    expect(e).toMatchObject({ name: 'WrestleMania 42', event_date: '2026-04-18', event_end_date: '2026-04-19' });
    expect(ctx.db.all<any>('SELECT * FROM event_parts WHERE event_id = ? ORDER BY part_number', a.eventId).map((x) => x.name)).toEqual(['Saturday', 'Sunday']);
  });
  it('user edits are locked against provider refresh', async () => {
    const { ctx, promo } = await setup();
    const a = upsertEventFromProvider(ctx, promo.id, ev({ externalId: 'x', name: 'Backlash', date: '2026-05-02', venue: 'A' }));
    updateEvent(ctx, a.eventId, { venue: 'My Correction' });
    upsertEventFromProvider(ctx, promo.id, ev({ externalId: 'x', name: 'Backlash', date: '2026-05-02', venue: 'B' }));
    expect(getEventRow(ctx, a.eventId).venue).toBe('My Correction');
  });
  it('sparse provider data never blanks known fields; supports TBD dates, postponement and cancellation without deleting', async () => {
    const { ctx, promo } = await setup();
    const a = upsertEventFromProvider(ctx, promo.id, ev({ externalId: 'x', name: 'Fall Brawl', date: null, datePrecision: 'estimated', status: 'announced' }));
    expect(getEventRow(ctx, a.eventId)).toMatchObject({ event_date: null, acquisition_status: 'upcoming' });
    upsertEventFromProvider(ctx, promo.id, ev({ externalId: 'x', name: 'Fall Brawl', date: '2026-09-01', venue: 'Arena X' }));
    upsertEventFromProvider(ctx, promo.id, ev({ externalId: 'x', name: 'Fall Brawl', date: null, venue: null }));
    expect(getEventRow(ctx, a.eventId)).toMatchObject({ event_date: '2026-09-01', venue: 'Arena X' });
    upsertEventFromProvider(ctx, promo.id, ev({ externalId: 'x', name: 'Fall Brawl', status: 'postponed' }));
    expect(getEventRow(ctx, a.eventId).status).toBe('postponed');
    upsertEventFromProvider(ctx, promo.id, ev({ externalId: 'x', name: 'Fall Brawl', status: 'cancelled' }));
    const e = getEventRow(ctx, a.eventId);
    expect(e).toMatchObject({ status: 'cancelled', acquisition_status: 'cancelled' });
  });
  it('past monitored events with no files become missing; future ones are upcoming', async () => {
    const { ctx, promo } = await setup();
    const past = upsertEventFromProvider(ctx, promo.id, ev({ externalId: '1', name: 'Royal Rumble', date: '2026-01-31' })).eventId;
    const future = upsertEventFromProvider(ctx, promo.id, ev({ externalId: '2', name: 'Money in the Bank', date: '2026-06-06' })).eventId;
    expect(getEventRow(ctx, past).acquisition_status).toBe('missing');
    expect(getEventRow(ctx, future).acquisition_status).toBe('upcoming');
  });
  it('merges events preserving files and aliases', async () => {
    const { ctx, promo } = await setup();
    const a = upsertEventFromProvider(ctx, promo.id, ev({ externalId: '1', name: 'Alpha Show', date: '2026-02-01' })).eventId;
    const b = upsertEventFromProvider(ctx, promo.id, ev({ externalId: '2', name: 'Totally Different', date: '2026-03-01' })).eventId;
    ctx.db.run("INSERT INTO media_files (id,event_id,path,size,imported_at) VALUES ('f',?, '/a', 1, 'x')", b);
    mergeEvents(ctx, a, b);
    expect(ctx.db.get<any>('SELECT event_id FROM media_files WHERE id=?', 'f')!.event_id).toBe(a);
    expect(ctx.db.get<any>('SELECT COUNT(*) n FROM events')!.n).toBe(1);
  });
});

describe('discovery', () => {
  it('is idempotent and tolerates provider outages', async () => {
    const { ctx, promo, p } = await setup([ev({ externalId: '1', name: 'Royal Rumble', date: '2026-01-31' })]);
    expect((await discoverEvents(ctx, promo.id)).created).toBe(1);
    expect((await discoverEvents(ctx, promo.id))).toMatchObject({ created: 0, unchanged: 1 });
    p.failEvents = true;
    const r = await discoverEvents(ctx, promo.id);
    expect(r.errors[0]).toMatch(/provider down/);
    expect(ctx.db.get<any>('SELECT COUNT(*) n FROM events')!.n).toBe(1);
  });
});

describe('monitor-from date', () => {
  const past = ev({ externalId: 'p', name: 'Backlash', date: '2026-03-01' });      // clock is 2026-04-20
  const soon = ev({ externalId: 's', name: 'Money in the Bank', date: '2026-05-30' });
  const tbd = ev({ externalId: 't', name: 'Mystery PLE', date: null, datePrecision: 'tbd' });
  const statuses = (ctx: any, promoId: string) => Object.fromEntries(queryEvents(ctx, { promotionId: promoId }).records.map((e: any) => [e.name, e.acquisitionStatus]));

  it('new promotions default to future events only (today), and "null" means everything', async () => {
    const ctx = testCtx({ metadata: [new MockProvider([WWE], [past, soon, tbd])] });
    const promo = await addPromotion(ctx, { provider: 'mock', externalId: 'wwe-1' });
    expect(promo.monitorFrom).toBe('2026-04-20');
    expect(statuses(ctx, promo.id)).toEqual({ 'Backlash': 'unmonitored', 'Money in the Bank': 'upcoming', 'Mystery PLE': 'upcoming' });
    const all = testCtx({ metadata: [new MockProvider([WWE], [past, soon])] });
    const p2 = await addPromotion(all, { provider: 'mock', externalId: 'wwe-1', monitorFrom: null });
    expect(p2.monitorFrom).toBeNull();
    expect(statuses(all, p2.id).Backlash).toBe('missing');
  });
  it('an event that was upcoming when the setting was made is still wanted after it airs', async () => {
    let now = new Date('2026-04-20T12:00:00Z');
    const ctx = testCtx({ clock: () => now, metadata: [new MockProvider([WWE], [soon])] });
    const promo = await addPromotion(ctx, { provider: 'mock', externalId: 'wwe-1' });
    now = new Date('2026-06-02T12:00:00Z'); // after the show
    expect(statuses(ctx, promo.id)['Money in the Bank']).toBe('upcoming');
    const { refreshAllEventStatuses } = await import('../src/services/events');
    refreshAllEventStatuses(ctx, promo.id);
    expect(statuses(ctx, promo.id)['Money in the Bank']).toBe('missing');
  });
  it('can be changed later (also to a custom date) and re-evaluates existing events; manual override still wins', async () => {
    const ctx = testCtx({ metadata: [new MockProvider([WWE], [past, soon])] });
    const promo = await addPromotion(ctx, { provider: 'mock', externalId: 'wwe-1', monitorFrom: null });
    expect(statuses(ctx, promo.id).Backlash).toBe('missing');
    expect(updatePromotion(ctx, promo.id, { monitorFrom: '2026-04-20' }).monitorFrom).toBe('2026-04-20');
    expect(statuses(ctx, promo.id).Backlash).toBe('unmonitored');
    updatePromotion(ctx, promo.id, { monitorFrom: '2026-01-01' });
    expect(statuses(ctx, promo.id).Backlash).toBe('missing');
    updatePromotion(ctx, promo.id, { monitorFrom: '2026-04-20' });
    const id = queryEvents(ctx, { promotionId: promo.id }).records.find((e: any) => e.name === 'Backlash')!.id;
    updateEvent(ctx, id, { monitored: true });
    expect(statuses(ctx, promo.id).Backlash).toBe('missing');
    expect(() => updatePromotion(ctx, promo.id, { monitorFrom: 'yesterday' })).toThrow(/YYYY-MM-DD/);
    expect(updatePromotion(ctx, promo.id, { monitorFrom: null }).monitorFrom).toBeNull();
  });
});
