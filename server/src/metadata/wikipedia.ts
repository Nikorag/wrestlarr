import type { EventResult, ListEventsOptions, MetadataProvider, PromotionResult } from './provider';
import type { FetchLike } from '../services/context';
import type { DatePrecision } from '../domain/types';

const API = 'https://en.wikipedia.org/w/api.php';
const USER_AGENT = 'Wrestlarr/1.0 (+https://github.com/Nikorag/wrestlarr; self-hosted wrestling event tracker)';
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];

/**
 * Wikipedia metadata provider. A promotion's "wikipedia" external id is the title of its pay-per-view /
 * major-events list page (e.g. "List of All Elite Wrestling pay-per-view events"). Those pages are hand
 * curated tables, usually the most complete and correct source for PPV dates, venues and announcements.
 * It only produces events; it never creates promotions.
 */
export class WikipediaProvider implements MetadataProvider {
  readonly id = 'wikipedia';
  readonly label = 'Wikipedia (PPV lists)';
  private cache = new Map<string, { at: number; text: string }>();
  constructor(private fetchImpl: FetchLike, private now: () => number = Date.now) {}

  async searchPromotions(): Promise<PromotionResult[]> { return []; }

  private async wikitext(title: string): Promise<{ title: string; text: string }> {
    const hit = this.cache.get(title);
    if (hit && this.now() - hit.at < 5 * 60_000) return { title, text: hit.text };
    const qs = new URLSearchParams({ action: 'parse', page: title, prop: 'wikitext', redirects: '1', format: 'json', formatversion: '2' });
    const res = await this.fetchImpl(`${API}?${qs}`, { signal: AbortSignal.timeout(20000), headers: { accept: 'application/json', 'user-agent': USER_AGENT } });
    if (res.status === 429) throw new Error('Wikipedia rate limit reached; will retry later');
    if (!res.ok) throw new Error(`Wikipedia HTTP ${res.status}`);
    let j: any;
    try { j = await res.json(); } catch { throw new Error('Wikipedia returned a non-JSON response'); }
    if (j?.error) throw new Error(`Wikipedia page "${title}": ${j.error.info ?? j.error.code}`);
    const text = j?.parse?.wikitext;
    if (typeof text !== 'string') throw new Error(`Wikipedia page "${title}" has no wikitext`);
    this.cache.set(title, { at: this.now(), text });
    return { title: j.parse.title ?? title, text };
  }

  async listEvents(promotion: { name: string; externalIds: Record<string, string> }, opts: ListEventsOptions = {}): Promise<EventResult[]> {
    const page = promotion.externalIds[this.id];
    if (!page) return [];
    const year = new Date(this.now()).getUTCFullYear();
    const seasons = new Set(opts.seasons ?? [String(year), String(year + 1)]);
    const { title, text } = await this.wikitext(page);
    return parseEventTables(text)
      .filter((r) => r.year == null || seasons.has(String(r.year)))
      .map((r) => ({
        provider: this.id, externalId: r.link ? `${title}::${r.link}` : `${title}::${r.name}::${r.date ?? r.year}`,
        name: r.name, date: r.date, endDate: r.endDate, datePrecision: r.precision, city: r.location, venue: r.venue,
        type: 'ppv' as const, status: r.cancelled ? ('cancelled' as const) : ('scheduled' as const), season: r.year != null ? String(r.year) : null,
        raw: { page: title, link: r.link },
      }));
  }
}

export interface WikiRow { name: string; link: string | null; year: number | null; date: string | null; endDate: string | null; precision: DatePrecision; location: string | null; venue: string | null; cancelled: boolean }

/** Strip wiki markup from one cell, returning plain text plus the first wikilink target. */
export function cleanCell(raw: string): { text: string; link: string | null } {
  let s = raw.replace(/<!--[\s\S]*?-->/g, '').replace(/<ref[^>]*\/>/gi, '').replace(/<ref[^>]*>[\s\S]*?<\/ref>/gi, '');
  for (let i = 0; i < 6 && /\{\{[^{}]*\}\}/.test(s); i++) s = s.replace(/\{\{([^{}]*)\}\}/g, (_m, inner: string) => {
    const parts = inner.split('|'); const name = parts[0].trim().toLowerCase();
    if (name === 'dts' || name === 'start date' || name === 'date') { // {{dts|June 28}}, {{dts|2026|6|28}}, {{start date|2026|6|28}}
      const a = parts.slice(1).map((x) => x.trim()).filter((x) => x && !x.includes('='));
      return a.length === 3 && a.every((x) => /^\d+$/.test(x)) ? (/^\d{4}$/.test(a[0]) ? `${a[0]}-${a[1].padStart(2, '0')}-${a[2].padStart(2, '0')}` : a.join(' ')) : a.join(' ');
    }
    return name === 'center' || name === 'nowrap' || name === 'sortname' ? (parts[1] ?? '') : /^(unknown|tba|tbd)$/.test(name) ? (parts[1] ?? 'TBA') : '';
  });
  // drop "attr=value |" prefixes (e.g. `scope="row" |`) that precede the cell content
  s = s.replace(/^\s*(?:[a-z-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s|]+)\s*)+\|(?!\|)/i, '');
  let link = null as string | null;
  s = s.replace(/\[\[([^\]|]+)(?:\|([^\]]*))?\]\]/g, (_m, target: string, label?: string) => {
    if (link == null && !/^(file|image|category):/i.test(target)) link = target.split('#')[0].trim();
    return label ?? target;
  });
  s = s.replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, '').replace(/'{2,}/g, '').replace(/&nbsp;|&#160;/g, ' ').replace(/&ndash;/g, '–').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
  return { text: s, link };
}

/** "December 19", "January 3–4", "June 29 – July 1", "October 5, 2025", "5 October 2025", "TBA". */
export function parseWikiDate(text: string, fallbackYear: number | null): { date: string | null; endDate: string | null; precision: DatePrecision; year: number | null } {
  const t = text.toLowerCase().replace(/\s+/g, ' ');
  const yearIn = t.match(/\b(19|20)\d{2}\b/);
  const year = yearIn ? Number(yearIn[0]) : fallbackYear;
  const mon = `(${MONTHS.map((m) => m.slice(0, 3) + '[a-z]*').join('|')})`;
  const m1 = t.match(new RegExp(`${mon}\\.?\\s+(\\d{1,2})(?!\\d)(?:st|nd|rd|th)?(?:\\s*[–-]\\s*(?:${mon}\\.?\\s+)?(\\d{1,2})(?!\\d))?`));
  const m2 = t.match(new RegExp(`(?<!\\d)(\\d{1,2})(?:st|nd|rd|th)?\\s+${mon}`));
  const idx = (name: string) => MONTHS.findIndex((x) => x.startsWith(name.slice(0, 3)));
  const isoIn = t.match(/\b((?:19|20)\d{2})-(\d{2})-(\d{2})\b/);
  if (isoIn) return { date: isoIn[0], endDate: null, precision: 'exact', year: Number(isoIn[1]) };
  const iso = (y: number, mo: number, d: number) => `${y}-${String(mo + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  if (year != null && m1 && !(m2 && m2.index! <= m1.index!)) {
    const mo = idx(m1[1]), d = Number(m1[2]);
    let end: string | null = null;
    if (m1[4]) { const emo = m1[3] ? idx(m1[3]) : mo; end = iso(year, emo, Number(m1[4])); }
    return { date: iso(year, mo, d), endDate: end && end > iso(year, mo, d) ? end : null, precision: 'exact', year };
  }
  if (year != null && m2) return { date: iso(year, idx(m2[2]), Number(m2[1])), endDate: null, precision: 'exact', year };
  const monthOnly = year != null ? t.match(new RegExp(`\\b${mon}\\b`)) : null;
  if (year != null && monthOnly) return { date: iso(year, idx(monthOnly[1]), 1), endDate: null, precision: 'month', year };
  return { date: null, endDate: null, precision: 'tbd', year };
}

/** Parse every wikitable on a list page into event rows. Columns are located by their header text. */
export function parseEventTables(wikitext: string): WikiRow[] {
  const src = wikitext.replace(/<!--[\s\S]*?-->/g, '');
  const lines = src.split('\n');
  const out: WikiRow[] = [];
  let headingYear: number | null = null;
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const h = line.match(/^=+\s*(?:.*?\b)?((?:19|20)\d{2})\s*=+\s*$/);
    if (h) headingYear = Number(h[1]);
    else if (/^=+[^=].*=+\s*$/.test(line)) headingYear = null; // a non-year heading ends the year context
    if (!line.startsWith('{|')) { i++; continue; }
    // collect table lines up to the matching |}
    let depth = 0; const tbl: string[] = [];
    for (; i < lines.length; i++) {
      if (lines[i].startsWith('{|')) depth++;
      if (lines[i].startsWith('|}')) { depth--; if (depth === 0) { i++; break; } }
      tbl.push(lines[i]);
    }
    out.push(...parseTable(tbl, headingYear));
  }
  return out;
}

function parseTable(lines: string[], headingYear: number | null): WikiRow[] {
  const rows: string[][] = []; let cur = null as string[] | null; let last = -1;
  const startRow = () => { cur = []; rows.push(cur); last = -1; };
  for (const l of lines.slice(1)) {
    if (l.startsWith('|-')) { startRow(); continue; }
    if (/^[|!]/.test(l) && !l.startsWith('|+')) {
      if (!cur) startRow();
      const body = l.slice(1);
      const cells = body.split(/\|\||!!/); // inline multiple cells
      for (const c of cells) { cur!.push(c); last = cur!.length - 1; }
    } else if (cur && last >= 0) (cur as string[])[last] += '\n' + l;
  }
  const clean = rows.filter((r) => r.length);
  if (!clean.length) return [];
  const header = clean[0].map((c) => cleanCell(c).text.toLowerCase());
  const col = (re: RegExp) => header.findIndex((h) => re.test(h));
  const ci = { event: col(/^(event|show|name)\b/), date: col(/^date/), location: col(/^(location|city)/), venue: col(/^venue/) };
  if (ci.event < 0 || ci.date < 0) return [];
  const out: WikiRow[] = [];
  for (const r of clean.slice(1)) {
    if (r.length < 2) continue;
    const ev = cleanCell(r[ci.event] ?? ''); const dt = cleanCell(r[ci.date] ?? '');
    if (!ev.text || /^\(c\)/i.test(ev.text) || ev.text.length > 120 || /^(tba|tbd|tbc|untitled|unknown)\b/i.test(ev.text)) continue;
    const d = parseWikiDate(dt.text, headingYear);
    if (d.year == null) continue;
    const loc = ci.location >= 0 ? cleanCell(r[ci.location] ?? '').text : '', venue = ci.venue >= 0 ? cleanCell(r[ci.venue] ?? '').text : '';
    out.push({ name: ev.text, link: ev.link, year: d.year, date: d.date, endDate: d.endDate, precision: d.precision, location: loc && !/^(tba|tbd|unknown)$/i.test(loc) ? loc : null, venue: venue && !/^(tba|tbd|unknown)$/i.test(venue) ? venue : null, cancelled: /cancel/i.test(ev.text + ' ' + dt.text) });
  }
  return out;
}
