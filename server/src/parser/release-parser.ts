import type { ParsedRelease } from '../domain/types';
import { LANGUAGE_TOKENS, PROMOTION_HINTS, STOPWORDS } from '../knowledge/wrestling';
import { normalizeText } from './normalize';

const RES_RE = /\b(2160p|4k|uhd|1080[pi]|720p|576p|480p|360p)\b/i;
const SOURCES: [RegExp, string][] = [
  [/\b(blu-?ray|bdrip|brrip|bdremux|remux)\b/i, 'BluRay'],
  [/\bweb[ .-]?dl\b/i, 'WEB-DL'],
  [/\b(webrip|web-rip)\b/i, 'WEBRip'],
  [/\bweb\b/i, 'WEB-DL'],
  [/\b(hdtv|pdtv|dsr|tvrip|sdtv)\b/i, 'HDTV'],
  [/\bdvd(rip|scr)?\b/i, 'DVD'],
  [/\b(hdrip)\b/i, 'WEBRip'],
];
const CODECS: [RegExp, string][] = [
  [/\b(x265|h[ .]?265|hevc)\b/i, 'x265'],
  [/\b(x264|h[ .]?264|avc)\b/i, 'x264'],
  [/\bav1\b/i, 'AV1'],
  [/\b(xvid|divx)\b/i, 'XviD'],
  [/\bvp9\b/i, 'VP9'],
];
const TECH_WORDS = /\b(2160p|4k|uhd|1080[pi]|720p|576p|480p|360p|blu-?ray|bdrip|brrip|remux|web[ .-]?dl|webrip|web|hdtv|pdtv|dsr|dvd(rip|scr)?|x26[45]|h[ .]?26[45]|hevc|avc|av1|xvid|divx|vp9|aac(2[ .]0)?|ac3|eac3|dd[p+]?5[ .]?1|dd[p+]?2[ .]?0|atmos|ddp|10bit|8bit|hdr10?|hdr|sdr|proper|repack|real|internal|readnfo|nfo|ppv|sample|multi|dubbed|subbed|subs?|nf|amzn|hulu|peacock|max|hmax|dsnp|atvp|sling|espn\+?|kayo|fite|tubi|youtube)\b/gi;

export function parseRelease(rawTitle: string): ParsedRelease {
  const raw = rawTitle.trim();
  let work = raw.replace(/[_]+/g, '.');
  // strip file extension and bracketed tags
  work = work.replace(/\.(mkv|mp4|avi|ts|m4v|nzb|torrent)$/i, '');
  work = work.replace(/\[[^\]]*\]/g, ' ');

  // release group: trailing -GROUP (scene) after the last technical token
  let group: string | undefined;
  const g = work.match(/-([A-Za-z0-9]{2,20})(?:\[[^\]]*\])?\s*$/);
  if (g && !/^(dl|rip|ray|web|hd|ppv)$/i.test(g[1])) { group = g[1]; work = work.slice(0, g.index); }

  const resM = work.match(RES_RE);
  let resolution: number | undefined;
  if (resM) {
    const t = resM[1].toLowerCase();
    resolution = t === '4k' || t === 'uhd' || t === '2160p' ? 2160 : parseInt(t, 10);
  }
  const source = SOURCES.find(([re]) => re.test(work))?.[1];
  const codec = CODECS.find(([re]) => re.test(work))?.[1];
  const isProper = /\b(proper|repack|real)\b/i.test(work);
  const isSample = /\bsample\b/i.test(work);

  const languages: string[] = [];
  for (const w of work.toLowerCase().split(/[^a-z]+/)) {
    const l = LANGUAGE_TOKENS[w];
    if (l && !languages.includes(l)) languages.push(l);
  }

  // dates: 2026.04.18 | 2026-04-18 | 18.04.2026 | 2026 04 18
  let date: string | undefined;
  let dateSpan: [number, number] | undefined;
  let m = work.match(/(?<!\d)(20\d{2}|19\d{2})[ ._-](0[1-9]|1[0-2])[ ._-](0[1-9]|[12]\d|3[01])(?!\d)/);
  if (m) { date = `${m[1]}-${m[2]}-${m[3]}`; dateSpan = [m.index!, m.index! + m[0].length]; }
  else {
    m = work.match(/(?<!\d)(0[1-9]|[12]\d|3[01])[ ._-](0[1-9]|1[0-2])[ ._-](20\d{2}|19\d{2})(?!\d)/);
    if (m) { date = `${m[3]}-${m[2]}-${m[1]}`; dateSpan = [m.index!, m.index! + m[0].length]; }
  }
  let season: number | undefined, episode: number | undefined;
  const se = work.match(/\bS(\d{1,3})[ .]?E(\d{1,4})\b/i);
  if (se) { season = +se[1]; episode = +se[2]; }
  let part: number | undefined;
  const pm = work.match(/\b(?:part|pt|night|day)[ .]?(\d)\b/i);
  if (pm) part = +pm[1];

  let year: number | undefined;
  const ym = work.match(/(?<!\d)(19[6-9]\d|20[0-4]\d)(?!\d)/g);
  if (date) year = +date.slice(0, 4);
  else if (ym) year = +ym[ym.length - 1];

  // Build the title with date, SxxEyy, tech words removed.
  let title = work;
  if (dateSpan) title = title.slice(0, dateSpan[0]) + ' ' + title.slice(dateSpan[1]);
  title = title.replace(/\bS\d{1,3}[ .]?E\d{1,4}\b/gi, ' ').replace(TECH_WORDS, ' ');
  if (year && !date) title = title.replace(new RegExp(`(?<!\\d)${year}(?!\\d)`, 'g'), ' ');
  const cleanTitle = normalizeText(title.replace(/\b(?:part|pt|night|day)[ .]?\d\b/gi, ' '));

  const tokens = cleanTitle.split(' ').filter(Boolean);
  const numbers = tokens.filter((t) => /^\d{1,3}$/.test(t)).map(Number);
  const promotionHint = detectPromotionHint(cleanTitle);

  return {
    raw, cleanTitle, tokens, numbers, resolution, source, codec, group, languages, date, year, season, episode, part,
    promotionHint, isProper, isSample,
  };
}

export function detectPromotionHint(normalized: string): string | undefined {
  for (const h of PROMOTION_HINTS) {
    const re = new RegExp(`(^|\\s)${h}(\\s|$)`);
    if (re.test(normalized)) return h;
  }
  return undefined;
}

/** Tokens that identify an event once stopwords are removed. */
export function identityTokens(tokens: string[], extraStop: Iterable<string> = []): string[] {
  const stop = new Set([...STOPWORDS, ...extraStop]);
  return tokens.filter((t) => !stop.has(t));
}
