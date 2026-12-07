// Wrestling domain knowledge used for parsing and query expansion.
// This is *matching vocabulary*, not a promotion catalogue; users can extend it via settings
// (`matching.abbreviations`, `matching.stopwords`).

/** Abbreviation -> expansion. "wm" is number-aware: `WM42` -> `WrestleMania 42`. */
export const DEFAULT_ABBREVIATIONS: Record<string, string> = {
  wm: 'wrestlemania', rr: 'royal rumble', ss: 'summerslam', svs: 'survivor series', mitb: 'money in the bank',
  nyr: "night of champions", noc: 'night of champions', hiac: 'hell in a cell', tlc: 'tables ladders and chairs',
  ec: 'elimination chamber', bb: 'backlash', ae: 'all elite', wk: 'wrestle kingdom', g1: 'g1 climax', njpw: 'new japan pro wrestling',
  aew: 'all elite wrestling', wwe: 'world wrestling entertainment', tna: 'total nonstop action', roh: 'ring of honor',
  nxt: 'nxt', ppv: 'pay per view', mlw: 'major league wrestling', nwa: 'national wrestling alliance', gcw: 'game changer wrestling',
  ddt: 'dramatic dream team', revpro: 'revolution pro wrestling', stardom: 'world wonder ring stardom',
};

/** Words that carry no event identity. */
export const STOPWORDS = new Set([
  'the', 'a', 'an', 'of', 'and', 'in', 'at', 'on', 'ppv', 'live', 'premium', 'event', 'presents', 'show', 'full',
  'wrestling', 'pay', 'per', 'view', 'ple', 'special', 'part', 'night', 'vs', 'v',
  // streaming platform / network tags: where it aired, not which event it is
  'myaew', 'peacock', 'netflix', 'espn', 'hbomax', 'wwenetwork', 'fite',
]);

/** Promotion tokens commonly found at the start of scene titles. */
export const PROMOTION_HINTS = [
  'wwe', 'aew', 'tna', 'impact', 'njpw', 'roh', 'ring of honor', 'cmll', 'aaa', 'stardom', 'noah', 'ddt', 'gcw', 'mlw', 'nwa',
  'revpro', 'progress', 'defy', 'nxt', 'wcw', 'ecw', 'wwf', 'ovw', 'pwg', 'chikara', 'cmpunk',
];

export const LANGUAGE_TOKENS: Record<string, string> = {
  english: 'english', eng: 'english', french: 'french', german: 'german', spanish: 'spanish', spa: 'spanish',
  italian: 'italian', japanese: 'japanese', jpn: 'japanese', portuguese: 'portuguese', russian: 'russian', multi: 'multi', dubbed: 'dubbed',
};

export const ROMAN_RE = /^(?=[MDCLXVI])M{0,3}(C[MD]|D?C{0,3})(X[CL]|L?X{0,3})(I[XV]|V?I{0,3})$/;
export function romanToInt(s: string): number {
  const map: Record<string, number> = { I: 1, V: 5, X: 10, L: 50, C: 100, D: 500, M: 1000 };
  let total = 0;
  for (let i = 0; i < s.length; i++) {
    const v = map[s[i]], n = map[s[i + 1]] ?? 0;
    total += v < n ? -v : v;
  }
  return total;
}
export function intToRoman(n: number): string {
  const t: [number, string][] = [[100, 'C'], [90, 'XC'], [50, 'L'], [40, 'XL'], [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I']];
  let out = '';
  for (const [v, s] of t) while (n >= v) { out += s; n -= v; }
  return out;
}
