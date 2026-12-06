import { describe, it, expect } from 'vitest';
import { testCtx } from './helpers';
import { cleanCell, parseEventTables, parseWikiDate, WikipediaProvider } from '../src/metadata/wikipedia';
import { CatalogueProvider } from '../src/metadata/catalogue';
import { TheSportsDbProvider } from '../src/metadata/thesportsdb';
import { addPromotion, discoverEvents } from '../src/services/promotions';
import { queryEvents } from '../src/services/events';

// Shapes copied from the live "List of All Elite Wrestling pay-per-view events" and TNA pages (trimmed).
const AEW_WIKITEXT = `Intro text with {{cite web|x=1}} and a "table" mention.
==Past events==
===2025===
{| class="sortable wikitable plainrowheaders succession-box"
! scope="col" | Event
! scope="col" | Date
! scope="col" | Location
! scope="col" | Venue
! scope="col" | Attendance
! scope="col" | Main event
! scope="col" | Notes
|-
! scope="row" |[[Full Gear (2025)|Full Gear]]<ref name="a">{{cite web|url=https://x.test|title=T}}</ref>
|November 22
|[[Los Angeles, California]]
|[[Kia Forum]]
|10,000
|[[Someone]] vs. [[Someone Else]]
|
|-
! scope="row" colspan="7" |{{center|(c) – refers to the champion(s) heading into the match}}
|}
==Upcoming events==
===2026===
{| class="sortable wikitable plainrowheaders succession-box"
! scope="col" | Event
! scope="col" | Date
! scope="col" | Location
! scope="col" | Venue
! scope="col" | Main event
! scope="col" | Notes
|-
|[[Worlds End (2026)|Worlds End]]<ref>{{cite web|url=https://f.test|title=Set For December 19}}</ref>
|December 19
|[[Minneapolis, Minnesota]]
|[[Target Center]]
|{{Unknown|TBA}}
|
|-
|[[Some Show (2026)|Some Show]]
|TBA
|{{Unknown|TBA}}
|{{Unknown|TBA}}
|
|
|-
|TBA
|December 31
|X
|Y
|
|
|}
===2027===
{| class="wikitable"
! Event !! Date !! Location !! Venue
|-
|[[AEW Revolution (2027)|Revolution]] || April 10 || [[Inglewood, California]] || [[SoFi Stadium]]
|}`;

const TNA_WIKITEXT = `=== 2026 ====
{| class="sortable wikitable succession-box"
!scope="col" width="13%"|Date  !! scope="col" width="15%"|Event
!scope="col" width="12%"|Venue !! scope="col" width="12%"|Location
!scope="col"  width="6%"|{{abbr|ATN|Attendance}}
|-
|{{dts|June 28}} || [[Slammiversary (2026)|Slammiversary]]
|[[Agganis Arena]] || [[Boston, Massachusetts]] || 2,983
|-
|{{dts|2026|8|23}} || [[TNA Lockdown (2026)|Lockdown]]
|[[Credit Union 1 Arena]] || [[Chicago, Illinois]] || 0
|}`;

describe('wikitext cleaning and dates', () => {
  it('strips refs, templates, links and cell attributes; keeps the first link target', () => {
    expect(cleanCell('[[Worlds End (2026)|Worlds End]]<ref name="a">{{cite web|x=1}}</ref>')).toEqual({ text: 'Worlds End', link: 'Worlds End (2026)' });
    expect(cleanCell('scope="row" |[[Full Gear (2025)|Full Gear]]').text).toBe('Full Gear');
    expect(cleanCell("align=\"center\"|''italic'' &nbsp;text").text).toBe('italic text');
    expect(cleanCell('{{Unknown|TBA}}').text).toBe('TBA');
  });
  it('parses the date styles used on list pages', () => {
    expect(parseWikiDate('December 19', 2026)).toMatchObject({ date: '2026-12-19', precision: 'exact' });
    expect(parseWikiDate('January 3–4', 2027)).toMatchObject({ date: '2027-01-03', endDate: '2027-01-04' });
    expect(parseWikiDate('June 29 – July 1', 2026)).toMatchObject({ date: '2026-06-29', endDate: '2026-07-01' });
    expect(parseWikiDate('5 October 2025', null)).toMatchObject({ date: '2025-10-05' });
    expect(parseWikiDate('October 5, 2025', 2024)).toMatchObject({ date: '2025-10-05' });
    expect(parseWikiDate('2026-06-28', null)).toMatchObject({ date: '2026-06-28' });
    expect(parseWikiDate('April 2027', null)).toMatchObject({ date: '2027-04-01', precision: 'month' });
    expect(parseWikiDate('TBA', 2026)).toMatchObject({ date: null, precision: 'tbd' });
    expect(parseWikiDate('December 19', null).date).toBeNull(); // no year anywhere: unusable
  });
});

describe('parseEventTables', () => {
  const rows = parseEventTables(AEW_WIKITEXT);
  it('reads past and upcoming tables using the year headings and header columns', () => {
    const wl = rows.find((r) => r.name === 'Worlds End')!;
    expect(wl).toMatchObject({ date: '2026-12-19', link: 'Worlds End (2026)', location: 'Minneapolis, Minnesota', venue: 'Target Center', year: 2026, precision: 'exact' });
    expect(rows.find((r) => r.name === 'Full Gear')).toMatchObject({ date: '2025-11-22', venue: 'Kia Forum', location: 'Los Angeles, California' });
    expect(rows.find((r) => r.name === 'Revolution')).toMatchObject({ date: '2027-04-10', venue: 'SoFi Stadium' }); // inline `||` cells
  });
  it('keeps TBA-dated events as tbd, and skips footnote rows and unnamed events', () => {
    expect(rows.find((r) => r.name === 'Some Show')).toMatchObject({ date: null, precision: 'tbd', venue: null, location: null });
    expect(rows.some((r) => /champion/.test(r.name) || r.name === 'TBA')).toBe(false);
    expect(rows).toHaveLength(4);
  });
  it('handles {{dts}} dates and column orders that differ per table', () => {
    const t = parseEventTables(TNA_WIKITEXT);
    expect(t.map((r) => [r.name, r.date, r.venue, r.location])).toEqual([
      ['Slammiversary', '2026-06-28', 'Agganis Arena', 'Boston, Massachusetts'],
      ['Lockdown', '2026-08-23', 'Credit Union 1 Arena', 'Chicago, Illinois']]);
  });
});

describe('WikipediaProvider', () => {
  const mockFetch = (text: string, seen: { url?: string; ua?: string; n: number }) => (async (url: any, init?: any) => {
    seen.url = String(url); seen.ua = init?.headers?.['user-agent']; seen.n++;
    return new Response(JSON.stringify({ parse: { title: 'List of All Elite Wrestling pay-per-view events', wikitext: text } }), { status: 200 });
  }) as any;
  const now = () => new Date('2026-12-06T00:00:00Z').getTime();
  it('requests the page by title with an identifying user agent and returns this year and next as PPVs', async () => {
    const seen = { n: 0 } as any; const p = new WikipediaProvider(mockFetch(AEW_WIKITEXT, seen), now);
    const out = await p.listEvents({ name: 'AEW', externalIds: { wikipedia: 'List of All Elite Wrestling pay-per-view events' } });
    expect(new URL(seen.url).searchParams.get('page')).toBe('List of All Elite Wrestling pay-per-view events');
    expect(new URL(seen.url).searchParams.get('redirects')).toBe('1');
    expect(seen.ua).toMatch(/Wrestlarr/);
    expect(out.map((e) => e.name).sort()).toEqual(['Revolution', 'Some Show', 'Worlds End']); // 2025 filtered out
    expect(out.every((e) => e.type === 'ppv' && e.provider === 'wikipedia')).toBe(true);
    expect(out.find((e) => e.name === 'Worlds End')!.externalId).toBe('List of All Elite Wrestling pay-per-view events::Worlds End (2026)');
    await p.listEvents({ name: 'AEW', externalIds: { wikipedia: 'List of All Elite Wrestling pay-per-view events' } });
    expect(seen.n).toBe(1); // cached within the window
  });
  it('returns nothing without a page id, and surfaces API errors', async () => {
    const p = new WikipediaProvider((async () => new Response(JSON.stringify({ error: { code: 'missingtitle', info: 'The page you specified doesn\'t exist.' } }), { status: 200 })) as any, now);
    expect(await p.listEvents({ name: 'X', externalIds: {} })).toEqual([]);
    await expect(p.listEvents({ name: 'X', externalIds: { wikipedia: 'Nope' } })).rejects.toThrow(/doesn't exist/);
    const rl = new WikipediaProvider((async () => new Response('', { status: 429 })) as any, now);
    await expect(rl.listEvents({ name: 'X', externalIds: { wikipedia: 'A' } })).rejects.toThrow(/rate limit/);
  });
});

describe('AEW discovery across TheSportsDB and Wikipedia', () => {
  // TheSportsDB gives Worlds End as 2026-12-20 01:00 UTC (= 19 Dec evening local) and Wikipedia gives 19 December.
  const tsdbRow = { idEvent: '2620183', strEvent: 'Worlds End', dateEvent: '2026-12-20', dateEventLocal: '2026-12-19', strTime: '01:00:00', strTimeLocal: '18:00:00', strTimestamp: '2026-12-20T01:00:00', strVenue: 'Target Center', strCity: 'Minneapolis, MN', strStatus: '', strSeason: '2026', strLeague: 'AEW', idLeague: '4563' };
  const fetchRouter = (async (url: any) => {
    const u = String(url);
    if (u.includes('thesportsdb.com') && u.includes('eventsseason.php')) return new Response(JSON.stringify({ events: [{ ...tsdbRow, idEvent: '1', strEvent: 'Dynamite #333', dateEvent: '2026-02-19', dateEventLocal: '2026-02-19', strTimestamp: '2026-02-20T01:00:00', strTimeLocal: '20:00:00', strVenue: 'X', strCity: 'Y' }, tsdbRow] }), { status: 200 });
    if (u.includes('thesportsdb.com')) return new Response(JSON.stringify({ events: null }), { status: 200 });
    if (u.includes('wikipedia.org')) return new Response(JSON.stringify({ parse: { title: 'List of All Elite Wrestling pay-per-view events', wikitext: AEW_WIKITEXT } }), { status: 200 });
    throw new Error('unexpected fetch ' + u);
  }) as any;
  const setup = () => {
    const f = fetchRouter; const clock = () => new Date('2026-12-06T12:00:00Z');
    const ctx = testCtx({ clock, fetch: f, metadata: [new CatalogueProvider(), new TheSportsDbProvider(f), new WikipediaProvider(f, () => clock().getTime())] });
    return ctx;
  };
  it('a catalogue AEW promotion gets both provider ids and Worlds End is discovered once, dated 19 Dec', async () => {
    const ctx = setup();
    const promo = await addPromotion(ctx, { provider: 'catalogue', externalId: 'aew', discoverEvents: false });
    expect(promo.externalIds).toMatchObject({ thesportsdb: '4563', wikipedia: 'List of All Elite Wrestling pay-per-view events' });
    const s = await discoverEvents(ctx, promo.id);
    expect(s.errors).toEqual([]);
    const wl = queryEvents(ctx, { promotionId: promo.id, search: 'Worlds End' }).records;
    expect(wl).toHaveLength(1);
    expect(wl[0]).toMatchObject({ name: 'Worlds End', date: '2026-12-19', eventType: 'ppv', venue: 'Target Center' });
    const links = ctx.db.all<any>('SELECT provider FROM external_ids WHERE entity_type = ? AND entity_id = ?', 'event', wl[0].id).map((r) => r.provider).sort();
    expect(links).toEqual(['thesportsdb', 'wikipedia']);
    expect(queryEvents(ctx, { promotionId: promo.id }).records.map((e: any) => e.name)).toEqual(expect.arrayContaining(['Dynamite #333', 'Revolution', 'Some Show']));
    const again = await discoverEvents(ctx, promo.id);
    expect(again.created).toBe(0);
  });
  it('back-fills ids on a promotion that was added before the catalogue knew them', async () => {
    const ctx = setup();
    const promo = await addPromotion(ctx, { provider: 'catalogue', externalId: 'aew', discoverEvents: false });
    ctx.db.run("DELETE FROM external_ids WHERE entity_type='promotion' AND entity_id = ? AND provider <> 'catalogue'", promo.id);
    await discoverEvents(ctx, promo.id);
    const ids = ctx.db.all<any>("SELECT provider FROM external_ids WHERE entity_type='promotion' AND entity_id = ?", promo.id).map((r) => r.provider).sort();
    expect(ids).toEqual(['catalogue', 'thesportsdb', 'wikipedia']);
    expect(queryEvents(ctx, { promotionId: promo.id, search: 'Worlds End' }).records).toHaveLength(1);
  });
});
