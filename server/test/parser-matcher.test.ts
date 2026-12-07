import { describe, it, expect } from 'vitest';
import { parseRelease } from '../src/parser/release-parser';
import { normalizeText } from '../src/parser/normalize';
import { expandNameVariants, suggestQueries } from '../src/parser/aliases';
import { matchRelease, type MatchEvent } from '../src/matching/matcher';
import { evaluateRelease, isUpgrade, normalizeProfile } from '../src/quality/profile';
import type { ReleaseCandidate } from '../src/domain/types';

const wwe = ['WWE', 'World Wrestling Entertainment'];
const ev = (o: Partial<MatchEvent> & { id: string; name: string }): MatchEvent => ({
  aliases: [], promotionNames: wwe, programmeNames: [], eventType: 'ppv', ...o,
});

describe('normalisation', () => {
  it('converts capital roman numerals only', () => {
    expect(normalizeText('WWE WrestleMania XLII')).toBe('wwe wrestlemania 42');
    expect(normalizeText('Did you mix it')).toBe('did you mix it');
  });
});

describe('release parser', () => {
  it('parses a scene PPV title', () => {
    const p = parseRelease('WWE.WrestleMania.42.Night.1.2026.1080p.WEB.h264-HEEL');
    expect(p).toMatchObject({ resolution: 1080, source: 'WEB-DL', codec: 'x264', group: 'HEEL', year: 2026, part: 1, promotionHint: 'wwe' });
    expect(p.numbers).toContain(42);
  });
  it('parses weekly TV with date', () => {
    const p = parseRelease('AEW.Dynamite.2026.04.22.720p.WEB.h264-HuLK');
    expect(p).toMatchObject({ date: '2026-04-22', resolution: 720, group: 'HuLK', promotionHint: 'aew' });
    expect(p.cleanTitle).toBe('aew dynamite');
  });
  it('parses SxxEyy and roman numerals and HEVC', () => {
    const p = parseRelease('WWE Raw S34E16 1080p WEBRip x265-GRP');
    expect(p).toMatchObject({ season: 34, episode: 16, codec: 'x265', source: 'WEBRip' });
    expect(parseRelease('WWE.WrestleMania.XLII.2026.PPV.1080p.WEB.h264-HEEL').numbers).toContain(42);
  });
  it('detects language and samples', () => {
    expect(parseRelease('WWE.Raw.2026.04.20.FRENCH.720p.WEB-HEEL').languages).toContain('french');
    expect(parseRelease('WWE.Raw.sample.720p-X').isSample).toBe(true);
  });
});

describe('aliases and query suggestions', () => {
  it('expands WrestleMania 42 variants', () => {
    const v = expandNameVariants('WWE WrestleMania 42').map((s) => s.toLowerCase());
    expect(v).toContain('wwe wrestlemania xlii');
    const q = expandNameVariants('WrestleMania 42').map((s) => s.toLowerCase());
    expect(q).toEqual(expect.arrayContaining(['wrestlemania xlii', 'wm42', 'wm 42']));
  });
  it('suggests the documented queries', () => {
    const q = suggestQueries({ name: 'WrestleMania 42', promotionName: 'WWE', eventDate: '2026-04-18' }).map((s) => s.toLowerCase());
    expect(q).toEqual(expect.arrayContaining(['wwe wrestlemania 42', 'wrestlemania 42 2026', 'wwe wm42', 'wwe wrestlemania xlii']));
  });
  it('suggests date-based queries for weekly TV', () => {
    const q = suggestQueries({ name: 'RAW #1702', promotionName: 'WWE', programmeName: 'Raw', eventDate: '2026-01-05' });
    expect(q[0]).toBe('WWE Raw 2026-01-05');
  });
});

describe('release matching', () => {
  const wm42 = ev({ id: 'wm42', name: 'WrestleMania 42', eventDate: '2026-04-18' });
  const wm41 = ev({ id: 'wm41', name: 'WrestleMania 41', eventDate: '2025-04-19' });
  it('matches the right edition with high confidence', () => {
    const r = matchRelease(parseRelease('WWE.WrestleMania.42.2026.1080p.WEB.h264-HEEL'), [wm41, wm42]);
    expect(r[0]).toMatchObject({ eventId: 'wm42', decision: 'auto' });
    expect(r[1].decision).toBe('rejected');
  });
  it('matches abbreviations and roman numerals', () => {
    expect(matchRelease(parseRelease('WWE.WM42.1080p.WEB-HEEL'), [wm42], undefined, '2026-04-19T10:00:00Z')[0].decision).toBe('auto');
    expect(matchRelease(parseRelease('WWE.WrestleMania.XLII.PPV.1080p.WEB-HEEL'), [wm42], undefined, '2026-04-19T10:00:00Z')[0].decision).toBe('auto');
  });
  it('vetoes number mismatch (WrestleMania 41 release vs 42 event)', () => {
    const r = matchRelease(parseRelease('WWE.WrestleMania.41.2025.1080p.WEB-HEEL'), [wm42]);
    expect(r[0].decision).toBe('rejected');
    expect(r[0].vetoes).toContain('number_mismatch');
  });
  it('never auto-matches an unnumbered, undated title to a single edition', () => {
    const rr = ev({ id: 'rr26', name: 'Royal Rumble', eventDate: '2026-01-31' });
    const r = matchRelease(parseRelease('WWE.Royal.Rumble.PPV.1080p.WEB-HEEL'), [rr]);
    expect(r[0].decision).not.toBe('auto');
  });
  it('is ambiguous when two editions share a name and nothing separates them', () => {
    const a = ev({ id: 'a', name: 'Royal Rumble', eventDate: '2026-01-31' });
    const b = ev({ id: 'b', name: 'Royal Rumble', eventDate: '2025-02-01' });
    const r = matchRelease(parseRelease('WWE.Royal.Rumble.PPV.1080p.WEB-HEEL'), [a, b]);
    expect(r[0].decision).not.toBe('auto');
  });
  it('distinguishes weekly episodes by date', () => {
    const mk = (id: string, d: string) => ev({ id, name: `RAW ${id}`, eventType: 'weekly_tv', programmeNames: ['Raw'], eventDate: d });
    const events = [mk('e1', '2026-04-13'), mk('e2', '2026-04-20'), mk('e3', '2026-04-27')];
    const r = matchRelease(parseRelease('WWE.Raw.2026.04.20.720p.WEB.h264-HEEL'), events);
    expect(r[0]).toMatchObject({ eventId: 'e2', decision: 'auto' });
    expect(r[1].decision).toBe('rejected');
  });
  it('treats +1 day drift (UTC) as a match but a week as a veto', () => {
    const e = ev({ id: 'e', name: 'Raw', eventType: 'weekly_tv', programmeNames: ['Raw'], eventDate: '2026-04-20' });
    expect(matchRelease(parseRelease('WWE.Raw.2026.04.21.720p.WEB-HEEL'), [e])[0].decision).toBe('auto');
    expect(matchRelease(parseRelease('WWE.Raw.2026.04.27.720p.WEB-HEEL'), [e])[0].vetoes).toContain('date_mismatch');
  });
  it('rejects a release from another promotion', () => {
    const e = ev({ id: 'e', name: 'Dynamite', eventType: 'weekly_tv', programmeNames: ['Dynamite'], eventDate: '2026-04-22' });
    const r = matchRelease(parseRelease('AEW.Dynamite.2026.04.22.720p.WEB-HuLK'), [e]);
    expect(r[0].vetoes).toContain('promotion_mismatch');
    expect(r[0].decision).toBe('rejected');
  });
  it('uses event aliases', () => {
    const e = ev({ id: 'e', name: 'Wrestle Kingdom 20', aliases: ['WK20'], promotionNames: ['NJPW', 'New Japan Pro-Wrestling'], eventDate: '2026-01-04' });
    expect(matchRelease(parseRelease('NJPW.Wrestle.Kingdom.20.2026.01.04.1080p.WEB-X'), [e])[0].decision).toBe('auto');
  });
});

describe('quality profiles', () => {
  const rel = (o: Partial<ReleaseCandidate>): ReleaseCandidate => ({ guid: 'g', title: 'WWE.Raw.2026.04.20.1080p.WEB.h264-HEEL', indexer: 'i', source: 'prowlarr', protocol: 'torrent', size: 3e9, seeders: 10, publishDate: new Date().toISOString(), ...o });
  const run = (r: ReleaseCandidate, p = {}) => evaluateRelease(r, parseRelease(r.title), normalizeProfile(p));
  it('accepts a good release', () => expect(run(rel({})).rejections).toEqual([]));
  it('rejects low quality, seeders, size, language, restrictions', () => {
    expect(run(rel({ title: 'WWE.Raw.2026.04.20.480p.WEB-HEEL' })).rejections.map((r) => r.code)).toContain('quality');
    expect(run(rel({ seeders: 0 }), { minSeeders: 3 }).rejections.map((r) => r.code)).toContain('min_seeders');
    expect(run(rel({ size: 30e9 }), { maxSizeGB: 10 }).rejections.map((r) => r.code)).toContain('size_max');
    expect(run(rel({ title: 'WWE.Raw.2026.04.20.FRENCH.1080p.WEB-HEEL' })).rejections.map((r) => r.code)).toContain('language');
    expect(run(rel({}), { mustNotContain: ['/heel/i'] }).rejections.map((r) => r.code)).toContain('restriction');
  });
  it('does not apply seeder minimum to usenet', () => {
    expect(run(rel({ protocol: 'usenet', seeders: null }), { minSeeders: 5 }).rejections).toEqual([]);
  });
  it('scores preferred resolution/group higher', () => {
    const a = run(rel({ title: 'WWE.Raw.2026.04.20.1080p.WEB.h264-HEEL' }), { preferredGroups: ['HEEL'] });
    const b = run(rel({ title: 'WWE.Raw.2026.04.20.720p.WEB.h264-OTHER' }), { preferredGroups: ['HEEL'] });
    expect(a.score).toBeGreaterThan(b.score);
  });
  it('upgrades 720p -> 1080p but never downgrades', () => {
    const p = normalizeProfile({ cutoffResolution: 1080 });
    expect(isUpgrade({ resolution: 720 }, { resolution: 1080 }, p).upgrade).toBe(true);
    expect(isUpgrade({ resolution: 1080 }, { resolution: 720 }, p).upgrade).toBe(false);
    expect(isUpgrade({ resolution: 1080 }, { resolution: 2160 }, p).upgrade).toBe(false); // cutoff met
    expect(isUpgrade({ resolution: 720 }, { resolution: 1080 }, normalizeProfile({ upgradesAllowed: false })).upgrade).toBe(false);
  });
});

describe('platform tags', () => {
  it('does not penalise a streaming-platform tag like MyAEW', () => {
    const aew = ['AEW', 'All Elite Wrestling'];
    const e = ev({ id: 'fg', name: 'Full Gear', promotionNames: aew, eventDate: '2026-11-21' });
    const [m] = matchRelease(parseRelease('AEW Full Gear 2026 MyAEW 720p WEB H264-XWT [TJET]'), [e]);
    expect(m.signals.find((s) => s.name === 'name')!.value).toBe(1);
    expect(m.decision).toBe('auto');
    const other = ev({ id: 'x', name: 'Full Gear', promotionNames: aew, eventDate: '2025-11-22' });
    expect(matchRelease(parseRelease('AEW Full Gear 2026 MyAEW 720p WEB H264-XWT'), [other])[0].decision).toBe('rejected');
  });
});
