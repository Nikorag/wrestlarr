import type { MetadataProvider, PromotionResult } from './provider';
import { normalizeText } from '../parser/normalize';

/**
 * Curated offline promotion catalogue. It is a *seed provider* behind the generic provider interface,
 * not a hardcoded universe: promotions can equally come from other providers or be created manually.
 * Only facts that are stable and well known are included (no invented artwork URLs or event dates).
 */
interface Entry { key: string; name: string; aliases: string[]; country: string; website?: string; type: string; active: boolean; description: string; programmes: { name: string; aliases?: string[]; kind?: 'weekly' | 'series' | 'tournament' }[]; tsdb?: string; wiki?: string }

export const CATALOGUE: Entry[] = [
  { key: 'wwe', name: 'WWE', aliases: ['World Wrestling Entertainment', 'WWF', 'World Wrestling Federation', 'WWE Raw', 'WWE SmackDown'], country: 'United States', website: 'https://www.wwe.com', type: 'major', active: true, tsdb: '4444', wiki: 'List of WWE pay-per-view and livestreaming supercards',
    description: 'American professional wrestling promotion, home of Raw, SmackDown, NXT and the WrestleMania season.',
    programmes: [{ name: 'Raw', aliases: ['Monday Night Raw', 'WWE Raw'] }, { name: 'SmackDown', aliases: ['Friday Night SmackDown', 'WWE SmackDown'] }, { name: 'NXT', aliases: ['WWE NXT'] }, { name: 'Main Event' }] },
  { key: 'aew', name: 'AEW', aliases: ['All Elite Wrestling'], country: 'United States', website: 'https://www.allelitewrestling.com', type: 'major', active: true, tsdb: '4563', wiki: 'List of All Elite Wrestling pay-per-view events',
    description: 'American promotion founded in 2019, producing Dynamite, Collision and a calendar of PPV events.',
    programmes: [{ name: 'Dynamite', aliases: ['AEW Dynamite'] }, { name: 'Collision', aliases: ['AEW Collision'] }, { name: 'Rampage', aliases: ['AEW Rampage'] }] },
  { key: 'tna', name: 'TNA Wrestling', aliases: ['TNA', 'Impact Wrestling', 'Total Nonstop Action Wrestling', 'Impact', 'IMPACT!'], country: 'United States', website: 'https://tnawrestling.com', type: 'major', active: true, tsdb: '4455', wiki: 'List of TNA pay-per-view and livestreaming events',
    description: 'American promotion formerly known as Impact Wrestling.', programmes: [{ name: 'Impact', aliases: ['TNA Impact', 'IMPACT!'] }] },
  { key: 'njpw', name: 'NJPW', aliases: ['New Japan Pro-Wrestling', 'New Japan Pro Wrestling', 'New Japan'], country: 'Japan', website: 'https://njpw1972.com', type: 'major', active: true,
    description: 'Japan\'s largest promotion: Wrestle Kingdom, the G1 Climax and the New Japan Cup.', programmes: [{ name: 'NJPW Strong', aliases: ['Strong'] }] },
  { key: 'roh', name: 'Ring of Honor', aliases: ['ROH'], country: 'United States', website: 'https://rohwrestling.com', type: 'major', active: true, wiki: 'List of Ring of Honor pay-per-view and livestreaming events', description: 'American promotion founded in 2002.', programmes: [{ name: 'ROH on HonorClub', aliases: ['ROH TV', 'Ring of Honor Wrestling'] }] },
  { key: 'cmll', name: 'CMLL', aliases: ['Consejo Mundial de Lucha Libre'], country: 'Mexico', website: 'https://cmll.com', type: 'major', active: true, description: 'Mexican lucha libre promotion, one of the oldest in the world.', programmes: [] },
  { key: 'aaa', name: 'AAA', aliases: ['Lucha Libre AAA Worldwide', 'Triple A', 'Asistencia Asesoría y Administración'], country: 'Mexico', website: 'https://luchalibreaaa.com', type: 'major', active: true, description: 'Mexican promotion known for Triplemania.', programmes: [] },
  { key: 'stardom', name: 'Stardom', aliases: ['World Wonder Ring Stardom', 'STARDOM'], country: 'Japan', website: 'https://wwr-stardom.com', type: 'women', active: true, description: 'Japanese women\'s professional wrestling promotion.', programmes: [] },
  { key: 'noah', name: 'NOAH', aliases: ['Pro Wrestling NOAH', 'Pro-Wrestling NOAH'], country: 'Japan', website: 'https://noah.co.jp', type: 'major', active: true, description: 'Japanese professional wrestling promotion founded in 2000.', programmes: [] },
  { key: 'ddt', name: 'DDT', aliases: ['DDT Pro-Wrestling', 'DDT Pro Wrestling', 'Dramatic Dream Team'], country: 'Japan', website: 'https://ddtpro.com', type: 'major', active: true, description: 'Japanese promotion known for its comedic and varied style.', programmes: [] },
  { key: 'gcw', name: 'GCW', aliases: ['Game Changer Wrestling'], country: 'United States', type: 'independent', active: true, description: 'American independent promotion.', programmes: [] },
  { key: 'mlw', name: 'MLW', aliases: ['Major League Wrestling'], country: 'United States', website: 'https://www.mlw.com', type: 'major', active: true, wiki: 'List of Major League Wrestling events', description: 'American promotion founded in 2002, relaunched 2017.', programmes: [{ name: 'Fusion', aliases: ['MLW Fusion'] }] },
  { key: 'nwa', name: 'NWA', aliases: ['National Wrestling Alliance'], country: 'United States', type: 'major', active: true, description: 'Historic wrestling sanctioning body and promotion.', programmes: [{ name: 'Powerrr', aliases: ['NWA Powerrr'] }] },
  { key: 'revpro', name: 'RevPro', aliases: ['Revolution Pro Wrestling', 'RPW', 'Rev Pro'], country: 'United Kingdom', website: 'https://revolutionprowrestling.com', type: 'independent', active: true, description: 'British promotion based in London.', programmes: [] },
  { key: 'progress', name: 'PROGRESS Wrestling', aliases: ['Progress', 'PROGRESS'], country: 'United Kingdom', type: 'independent', active: true, description: 'British independent promotion.', programmes: [] },
  { key: 'defy', name: 'DEFY Wrestling', aliases: ['DEFY'], country: 'United States', type: 'independent', active: true, description: 'Pacific Northwest independent promotion.', programmes: [] },
];

const linkedIdsOf = (e: Entry): Record<string, string> | undefined => {
  const ids: Record<string, string> = {};
  if (e.tsdb) ids.thesportsdb = e.tsdb;
  if (e.wiki) ids.wikipedia = e.wiki;
  return Object.keys(ids).length ? ids : undefined;
};
/** Other-provider ids the catalogue knows for a catalogue key (used to back-fill promotions added before an id existed). */
export const catalogueLinkedIds = (key: string): Record<string, string> => linkedIdsOf(CATALOGUE.find((e) => e.key === key) ?? ({} as Entry)) ?? {};

const toResult = (e: Entry): PromotionResult => ({
  provider: 'catalogue', externalId: e.key, name: e.name, aliases: e.aliases, description: e.description, country: e.country,
  website: e.website ?? null, active: e.active, promotionType: e.type, programmes: e.programmes.map((p) => ({ kind: 'weekly' as const, ...p })),
  linkedIds: linkedIdsOf(e),
});

export class CatalogueProvider implements MetadataProvider {
  readonly id = 'catalogue';
  readonly label = 'Built-in promotion catalogue';
  async searchPromotions(query: string): Promise<PromotionResult[]> {
    const q = normalizeText(query);
    if (!q) return CATALOGUE.map(toResult);
    const scored = CATALOGUE.map((e) => {
      const names = [e.name, ...e.aliases].map(normalizeText);
      let s = 0;
      for (const n of names) {
        if (n === q) s = Math.max(s, 100);
        else if (n.startsWith(q)) s = Math.max(s, 80);
        else if (n.split(' ').some((w) => w.startsWith(q))) s = Math.max(s, 60);
        else if (n.includes(q)) s = Math.max(s, 40);
      }
      return { e, s };
    }).filter((x) => x.s > 0).sort((a, b) => b.s - a.s);
    return scored.map((x) => toResult(x.e));
  }
  async getPromotion(externalId: string) { const e = CATALOGUE.find((c) => c.key === externalId); return e ? toResult(e) : null; }
}
