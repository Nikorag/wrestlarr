import type { EventTypeCode } from '../domain/types';
import { normalizeText } from '../parser/normalize';

const WEEKLY = ['raw', 'monday night raw', 'smackdown', 'friday night smackdown', 'nxt', 'main event', 'dynamite', 'collision', 'rampage', 'impact', 'ring of honor', 'roh', 'strong', 'evolve', 'nxt level up', 'superstars', 'saturday night main event', 'dark', 'battleground'];
const PPV = ['wrestlemania', 'royal rumble', 'summerslam', 'survivor series', 'money in the bank', 'elimination chamber', 'backlash', 'clash in paris', 'crown jewel', 'night of champions', 'hell in a cell', 'extreme rules', 'fastlane', 'bad blood', 'saturday nights main event', 'all in', 'all out', 'double or nothing', 'full gear', 'revolution', 'forbidden door', 'worlds end', 'wrestle kingdom', 'dominion', 'wrestle dynasty', 'wrestle grand slam', 'slammiversary', 'bound for glory', 'hard to kill', 'genesis', 'sacrifice', 'rebellion', 'lockdown', 'final resolution', 'victory road', 'destination x', 'against all odds', 'triplemania', 'rey de reyes', 'guerra de titanes', 'verano de escandalo', 'when worlds collide', 'grand slam', 'war games', 'wrestlepalooza', 'night of the champions', 'starrcast', 'supercard of honor', 'final battle', 'death before dishonor', 'best in the world', 'global wars', 'anniversary', 'pro wrestling noah destiny', 'great voyage', 'sumo hall', 'wrestlecon', 'new year dash', 'sakura genesis', 'king of pro wrestling', 'power struggle', 'declaration of power', 'battle autumn', 'dontaku', 'new beginning', 'resurgence'];
const TOURNAMENT = ['g1 climax', 'new japan cup', 'best of the super juniors', 'king of the ring', 'queen of the ring', 'world tag league', 'tournament', ' cup', 'battle royal series', 'a block', 'b block', 'championship series', 'super junior', 'world heavyweight tournament', 'nxt breakout', 'mae young classic', 'ten pounds of gold', 'continental classic', 'owen hart foundation', 'iwgp world heavyweight tournament', 'five star grand prix', 'tag league', 'tournament of champions', 'women of honor'];
const HOUSE = ['house show', 'live event', 'live in', 'tour ', ' tour', 'non-televised', 'non televised', 'road to', 'holiday tour', 'supershow', 'wwe live', 'dark match'];

export interface ClassifyHints { programmeNames?: string[]; knownPpvNames?: string[] }

export function inferEventType(name: string, hints: ClassifyHints = {}): EventTypeCode {
  const n = ' ' + normalizeText(name) + ' ';
  if (HOUSE.some((h) => n.includes(h))) return 'house_show';
  if (TOURNAMENT.some((t) => n.includes(t.startsWith(' ') ? t : ' ' + t))) return 'tournament';
  const progs = [...WEEKLY, ...(hints.programmeNames ?? []).map(normalizeText)];
  if (/#\s*\d+/.test(name) || /\bepisode\s*\d+/i.test(name) || progs.some((p) => n.startsWith(' ' + p + ' ') || n.startsWith(' ' + p + ' #'))) {
    if (!PPV.some((p) => n.includes(' ' + p + ' '))) return 'weekly_tv';
  }
  if (PPV.some((p) => n.includes(' ' + p + ' ')) || (hints.knownPpvNames ?? []).some((p) => n.includes(' ' + normalizeText(p) + ' '))) return 'ppv';
  return 'special';
}

/** "WrestleMania 42 Saturday" -> { parent: "WrestleMania 42", part: 1 } ; "... Night 2" -> part 2. */
export function detectPart(name: string): { parent: string; part: number; partName: string } | null {
  const night = name.match(/^(.*?)[\s,:-]+(?:night|day|part)\s*(\d)$/i);
  if (night) return { parent: night[1].trim(), part: +night[2], partName: `Night ${night[2]}` };
  const dow: Record<string, number> = { thursday: 1, friday: 1, saturday: 1, sunday: 2, monday: 3 };
  const m = name.match(/^(.*?)[\s,:-]+(thursday|friday|saturday|sunday|monday)$/i);
  if (m) {
    const w = m[2].toLowerCase();
    // Friday/Saturday-first events: Saturday=night 1 / Sunday=night 2 (Friday=1, Saturday=2 when a Friday exists is resolved by date order in the service)
    return { parent: m[1].trim(), part: dow[w], partName: m[2][0].toUpperCase() + m[2].slice(1).toLowerCase() };
  }
  return null;
}

/** Programme name for weekly events: "RAW #1702 Raw Is Stranger Things" -> "Raw". */
export function inferProgramme(name: string, knownProgrammes: string[] = []): string | null {
  const first = name.replace(/#.*$/, '').trim();
  for (const p of knownProgrammes) if (normalizeText(first).startsWith(normalizeText(p))) return p;
  const m = name.match(/^(.*?)\s*#\s*\d+/);
  if (m && m[1].trim()) return m[1].trim().replace(/\b(\w)(\w*)/g, (_, a, b) => (b === b.toUpperCase() && b.length > 0 && a === a.toUpperCase() ? a + b.toLowerCase() : a + b));
  return null;
}
