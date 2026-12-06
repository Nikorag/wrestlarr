import { ROMAN_RE, romanToInt } from '../knowledge/wrestling';

export function stripDiacritics(s: string) { return s.normalize('NFKD').replace(/[̀-ͯ]/g, ''); }

/**
 * Normalise free text for comparison: diacritics folded, separators -> spaces, `&` -> and,
 * UPPERCASE roman numerals (len>=2, value 2..200) -> arabic, then lowercase.
 * Roman numerals are only converted when written in capitals, so words like "mix" or "did" are untouched.
 */
export function normalizeText(input: string): string {
  let s = stripDiacritics(input).replace(/&/g, ' and ').replace(/['’`]/g, '');
  s = s.replace(/[._\-:+/,()[\]{}!?"]+/g, ' ');
  s = s.split(/\s+/).filter(Boolean).map((tok) => {
    if (tok.length >= 2 && tok === tok.toUpperCase() && ROMAN_RE.test(tok)) {
      const v = romanToInt(tok);
      if (v >= 2 && v <= 200) return String(v);
    }
    return tok;
  }).join(' ');
  return s.toLowerCase().trim();
}

export function tokenize(input: string): string[] { return normalizeText(input).split(' ').filter(Boolean); }

export function slugify(input: string): string {
  return normalizeText(input).replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'item';
}
