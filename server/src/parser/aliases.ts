import { DEFAULT_ABBREVIATIONS, intToRoman } from '../knowledge/wrestling';
import { normalizeText } from './normalize';

export interface QuerySource {
  name: string;
  promotionName: string;
  promotionAliases?: string[];
  eventAliases?: string[];
  programmeName?: string | null;
  eventDate?: string | null;
  season?: string | null;
  episode?: number | null;
  abbreviations?: Record<string, string>;
}

const ABBR_FOR_QUERY = ['wm', 'rr', 'ss', 'svs', 'mitb', 'hiac', 'tlc', 'ec', 'wk'];

/** Name variants an event may be released under (used for matching and as search suggestions). */
export function expandNameVariants(name: string, abbreviations: Record<string, string> = DEFAULT_ABBREVIATIONS): string[] {
  const out = new Set<string>();
  const base = name.trim();
  out.add(base);
  const norm = normalizeText(base);
  out.add(norm);

  // trailing number <-> roman: "WrestleMania 42" <-> "WrestleMania XLII"
  const m = norm.match(/^(.*?)(?:\s+)(\d{1,3})$/);
  if (m) {
    const n = +m[2];
    if (n >= 2 && n <= 200) out.add(`${m[1]} ${intToRoman(n)}`);
    // abbreviation: "wrestlemania 42" -> "wm42" / "wm 42"
    for (const abbr of ABBR_FOR_QUERY) {
      const exp = abbreviations[abbr];
      if (exp && m[1].trim() === exp) { out.add(`${abbr.toUpperCase()}${n}`); out.add(`${abbr.toUpperCase()} ${n}`); }
    }
  } else {
    for (const abbr of ABBR_FOR_QUERY) {
      const exp = abbreviations[abbr];
      if (exp && norm === exp) out.add(abbr.toUpperCase());
    }
  }
  // roman in source name -> arabic is handled by normalizeText (XLII -> 42)
  return [...out];
}

/** Suggested Prowlarr/indexer queries for an event, most specific first. */
export function suggestQueries(src: QuerySource, max = 12): string[] {
  const promoNorm = normalizeText(src.promotionName);
  const promoShort = shortPromo(src.promotionName);
  const year = src.eventDate?.slice(0, 4);
  const out: string[] = [];
  const push = (q: string) => { const t = q.replace(/\s+/g, ' ').trim(); if (t && !out.some((o) => o.toLowerCase() === t.toLowerCase())) out.push(t); };

  const names = [src.name, ...(src.eventAliases ?? [])];
  const isWeekly = !!src.programmeName;

  if (isWeekly) {
    const prog = src.programmeName!;
    const d = src.eventDate;
    if (d) {
      push(`${promoShort} ${prog} ${d}`);
      push(`${promoShort} ${prog} ${d.replace(/-/g, ' ')}`);
      push(`${prog} ${d.replace(/-/g, '.')}`);
    }
    if (src.season && src.episode) push(`${promoShort} ${prog} S${String(src.season).padStart(2, '0')}E${String(src.episode).padStart(2, '0')}`);
    push(`${promoShort} ${prog}`);
  }
  for (const n of names) {
    for (const v of expandNameVariants(n, src.abbreviations)) {
      const hasPromo = normalizeText(v).startsWith(promoNorm) || normalizeText(v).startsWith(normalizeText(promoShort));
      const pv = hasPromo ? v : `${promoShort} ${v}`;
      push(pv);
      if (year && !/\b(19|20)\d{2}\b/.test(v)) push(`${v} ${year}`);
      if (!hasPromo) push(v);
    }
  }
  return out.slice(0, max);
}

function shortPromo(name: string): string {
  const known: Record<string, string> = {
    'world wrestling entertainment': 'WWE', 'all elite wrestling': 'AEW', 'new japan pro wrestling': 'NJPW',
    'total nonstop action wrestling': 'TNA', 'tna wrestling': 'TNA', 'impact wrestling': 'TNA',
  };
  return known[normalizeText(name)] ?? name;
}
