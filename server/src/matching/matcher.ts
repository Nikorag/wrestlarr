import type { ParsedRelease } from '../domain/types';
import { DEFAULT_ABBREVIATIONS } from '../knowledge/wrestling';
import { expandNameVariants } from '../parser/aliases';
import { identityTokens } from '../parser/release-parser';
import { normalizeText, tokenize } from '../parser/normalize';

export interface MatchEvent {
  id: string;
  name: string;
  aliases: string[];
  promotionNames: string[];           // promotion name + aliases
  programmeNames: string[];
  eventType: string;
  eventDate?: string | null;
  eventEndDate?: string | null;
  actualBroadcast?: string | null;
  season?: string | null;
  episode?: number | null;
}

export interface MatchSettings {
  weights: { promotion: number; name: number; date: number; episode: number; timing: number };
  autoThreshold: number;       // >= and unambiguous => auto-associate
  reviewThreshold: number;     // >= => ambiguous (needs human)
  margin: number;              // best must beat second by this much to be auto
  maxDateDriftDays: number;
  abbreviations: Record<string, string>;
}
export const DEFAULT_MATCH_SETTINGS: MatchSettings = {
  weights: { promotion: 0.2, name: 0.45, date: 0.25, episode: 0.1, timing: 0.05 },
  autoThreshold: 0.85, reviewThreshold: 0.6, margin: 0.1, maxDateDriftDays: 3, abbreviations: DEFAULT_ABBREVIATIONS,
};

export interface Signal { name: string; value: number | null; weight: number; note: string }
export type MatchDecision = 'auto' | 'ambiguous' | 'rejected';
export interface MatchResult { eventId: string; confidence: number; decision: MatchDecision; signals: Signal[]; vetoes: string[] }

const DAY = 86400000;
const dayDiff = (a: string, b: string) => Math.abs(Date.parse(a.slice(0, 10)) - Date.parse(b.slice(0, 10))) / DAY;

/** Expand glued abbreviations ("wm42") and bare abbreviations into full tokens. */
export function expandReleaseTokens(tokens: string[], abbr: Record<string, string>): string[] {
  const out: string[] = [];
  for (const t of tokens) {
    const g = t.match(/^([a-z]{2,4})(\d{1,3})$/);
    if (g && abbr[g[1]] && !['wwe', 'aew', 'njpw', 'tna', 'nxt'].includes(g[1])) { out.push(...tokenize(abbr[g[1]]), g[2]); continue; }
    if (['wm', 'rr', 'ss', 'svs', 'mitb', 'hiac', 'tlc', 'ec', 'wk'].includes(t) && abbr[t]) { out.push(...tokenize(abbr[t])); continue; }
    out.push(t);
  }
  return out;
}

function f1(a: string[], b: string[]): number {
  if (!a.length || !b.length) return 0;
  const sb = new Set(b), sa = new Set(a);
  const hit = a.filter((t) => sb.has(t)).length;
  if (!hit) return 0;
  const p = hit / sa.size, r = b.filter((t) => sa.has(t)).length / sb.size;
  return (2 * p * r) / (p + r);
}

export function matchOne(parsed: ParsedRelease, ev: MatchEvent, s: MatchSettings, publishDate?: string | null): MatchResult {
  const vetoes: string[] = [];
  const signals: Signal[] = [];
  const W = s.weights;

  const promoTokens = new Set(ev.promotionNames.flatMap(tokenize));
  const relTokens = expandReleaseTokens(parsed.tokens, s.abbreviations);
  const relIdent = identityTokens(relTokens, promoTokens);

  // ---- promotion
  let promoVal: number | null = null; let promoNote = 'release names no promotion';
  if (parsed.promotionHint) {
    const hit = ev.promotionNames.some((n) => { const nn = normalizeText(n); return nn === parsed.promotionHint || nn.split(' ').includes(parsed.promotionHint!) || (parsed.promotionHint!.length > 3 && nn.includes(parsed.promotionHint!)); });
    promoVal = hit ? 1 : 0;
    promoNote = hit ? `release promotion "${parsed.promotionHint}" matches` : `release promotion "${parsed.promotionHint}" conflicts with ${ev.promotionNames[0]}`;
    if (!hit) vetoes.push('promotion_mismatch');
  }
  signals.push({ name: 'promotion', value: promoVal, weight: W.promotion, note: promoNote });

  // ---- name (event name, aliases, abbreviations, programme names)
  const isWeekly = ev.eventType === 'weekly_tv' && ev.programmeNames.length > 0;
  const variants = new Set<string>();
  const nameSources = isWeekly ? ev.programmeNames : [ev.name, ...ev.aliases];
  for (const n of nameSources) for (const v of expandNameVariants(n, s.abbreviations)) variants.add(v);
  let bestName = 0; let bestVariant = '';
  for (const v of variants) {
    const vt = identityTokens(tokenize(v), promoTokens);
    if (!vt.length) continue;
    let sc = f1(relIdent, vt);
    const vNums = vt.filter((t) => /^\d{1,3}$/.test(t)).map(Number);
    const rNums = relIdent.filter((t) => /^\d{1,3}$/.test(t)).map(Number);
    if (vNums.length && rNums.length && !vNums.some((n) => rNums.includes(n))) { sc *= 0.15; if (!vetoes.includes('number_mismatch')) vetoes.push('number_mismatch'); }
    if (sc > bestName) { bestName = sc; bestVariant = v; }
  }
  // a non-numeric match that happened despite an earlier numeric veto from a worse variant must not leave a stale veto
  if (bestName >= 0.7) { const i = vetoes.indexOf('number_mismatch'); if (i >= 0 && !numberVetoApplies(parsed, ev, s, promoTokens, variants)) vetoes.splice(i, 1); }
  signals.push({ name: 'name', value: round(bestName), weight: W.name, note: bestVariant ? `best variant "${bestVariant}"` : 'no usable event name' });

  // ---- date
  let dateVal: number | null = null; let dateNote = 'release carries no date or year';
  const evDates = [ev.eventDate, ev.eventEndDate, ev.actualBroadcast].filter(Boolean) as string[];
  if (parsed.date && evDates.length) {
    const d = Math.min(...evDates.map((x) => dayDiff(x, parsed.date!)));
    dateVal = d === 0 ? 1 : d === 1 ? 0.9 : d === 2 ? 0.5 : d <= s.maxDateDriftDays ? 0.2 : 0;
    dateNote = `release date ${parsed.date} is ${d} day(s) from event`;
    if (d > s.maxDateDriftDays) vetoes.push('date_mismatch');
  } else if (parsed.date && !evDates.length) { dateVal = null; dateNote = 'event has no date yet'; }
  else if (parsed.year && ev.eventDate) {
    dateVal = parsed.year === +ev.eventDate.slice(0, 4) ? 0.8 : 0;
    dateNote = `release year ${parsed.year} ${dateVal ? 'matches' : 'differs from'} event year`;
    if (!dateVal) vetoes.push('year_mismatch');
  }
  signals.push({ name: 'date', value: dateVal, weight: W.date, note: dateNote });

  // ---- season / episode
  let epVal: number | null = null; let epNote = 'no season/episode information';
  if (parsed.season != null && parsed.episode != null && ev.season != null && ev.episode != null) {
    epVal = Number(ev.season) === parsed.season && ev.episode === parsed.episode ? 1 : 0;
    epNote = `S${parsed.season}E${parsed.episode} ${epVal ? 'matches' : 'does not match'} S${ev.season}E${ev.episode}`;
    if (!epVal) vetoes.push('episode_mismatch');
  }
  signals.push({ name: 'episode', value: epVal, weight: W.episode, note: epNote });

  // ---- timing (only informative when the title has no date/year)
  let timingVal: number | null = null; let timingNote = 'not used';
  if (!parsed.date && !parsed.year && publishDate && ev.eventDate) {
    const delta = (Date.parse(publishDate) - Date.parse(ev.eventDate)) / DAY;
    timingVal = delta < -1 ? 0 : delta <= 45 ? 0.8 : 0.3;
    timingNote = `published ${delta.toFixed(1)} day(s) relative to event`;
  }
  signals.push({ name: 'timing', value: timingVal, weight: W.timing, note: timingNote });

  // ---- combine (renormalise over present signals)
  const present = signals.filter((x) => x.value !== null);
  const wsum = present.reduce((a, x) => a + x.weight, 0);
  let confidence = wsum ? present.reduce((a, x) => a + x.weight * (x.value as number), 0) / wsum : 0;

  // Without a name there is no identity at all.
  if (bestName === 0) confidence = Math.min(confidence, 0.3);
  // Non-weekly events with no date/year/number to separate editions can never be auto-matched.
  const hasDisambiguator = dateVal !== null || epVal !== null || (relIdent.some((t) => /^\d{1,3}$/.test(t)) && bestName >= 0.7);
  if (!hasDisambiguator) { confidence = Math.min(confidence, 0.8); }
  if (isWeekly && dateVal === null && epVal === null) confidence = Math.min(confidence, 0.75);
  if (vetoes.length) confidence = Math.min(confidence, 0.35);

  confidence = round(confidence);
  const decision: MatchDecision = confidence >= s.autoThreshold ? 'auto' : confidence >= s.reviewThreshold ? 'ambiguous' : 'rejected';
  return { eventId: ev.id, confidence, decision, signals, vetoes };
}

function numberVetoApplies(parsed: ParsedRelease, ev: MatchEvent, s: MatchSettings, promo: Set<string>, variants: Set<string>) {
  const rel = identityTokens(expandReleaseTokens(parsed.tokens, s.abbreviations), promo).filter((t) => /^\d{1,3}$/.test(t)).map(Number);
  for (const v of variants) {
    const nums = identityTokens(tokenize(v), promo).filter((t) => /^\d{1,3}$/.test(t)).map(Number);
    if (nums.length && rel.length && nums.some((n) => rel.includes(n))) return false;
  }
  return true;
}

const round = (n: number) => Math.round(n * 1000) / 1000;

/**
 * Rank all candidate events for a release. The best result is only 'auto' if it also beats the
 * runner-up by `margin`; otherwise it is demoted to 'ambiguous' so a human decides.
 */
export function matchRelease(parsed: ParsedRelease, events: MatchEvent[], settings: MatchSettings = DEFAULT_MATCH_SETTINGS, publishDate?: string | null): MatchResult[] {
  const results = events.map((e) => matchOne(parsed, e, settings, publishDate)).sort((a, b) => b.confidence - a.confidence);
  if (results.length > 1 && results[0].decision === 'auto' && results[0].confidence - results[1].confidence < settings.margin && results[1].confidence >= settings.reviewThreshold) {
    results[0] = { ...results[0], decision: 'ambiguous', vetoes: [...results[0].vetoes, 'ambiguous_runner_up'] };
  }
  return results;
}
