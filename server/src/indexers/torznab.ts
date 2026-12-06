import type { FetchLike } from '../services/context';
import type { ReleaseCandidate } from '../domain/types';

export interface TorznabConfig { baseUrl: string; apiPath?: string; apiKey: string; categories?: number[]; protocol: 'torrent' | 'usenet'; minimumSeeders?: number; timeoutMs?: number }

const decode = (s: string) => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&').trim();
const tag = (block: string, name: string) => { const m = block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i')); return m ? decode(m[1]) : undefined; };
const attrs = (block: string) => {
  const out: Record<string, string> = {};
  for (const m of block.matchAll(/<(?:torznab|newznab):attr\s+name="([^"]+)"\s+value="([^"]*)"\s*\/?>/gi)) out[m[1].toLowerCase()] = decode(m[2]);
  return out;
};

/** Parse a Torznab/Newznab RSS document into release candidates. Exported for contract tests. */
export function parseTorznab(xml: string, indexerName: string, indexerId: number | null, protocol: 'torrent' | 'usenet'): ReleaseCandidate[] {
  const err = xml.match(/<error\s+code="(\d+)"\s+description="([^"]*)"/i);
  if (err) throw new Error(`Indexer error ${err[1]}: ${decode(err[2])}`);
  const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)].map((m) => m[1]);
  return items.map((it) => {
    const a = attrs(it);
    const enclosure = it.match(/<enclosure\s+([^>]*?)\/?>/i)?.[1] ?? '';
    const encUrl = decode(enclosure.match(/url="([^"]*)"/i)?.[1] ?? '');
    const encLen = Number(enclosure.match(/length="(\d+)"/i)?.[1] ?? 0);
    const link = tag(it, 'link');
    const title = tag(it, 'title') ?? '';
    const magnet = a.magneturl ?? (link?.startsWith('magnet:') ? link : encUrl.startsWith('magnet:') ? encUrl : undefined);
    const seeders = a.seeders != null ? Number(a.seeders) : null;
    const peers = a.peers != null ? Number(a.peers) : null;
    const pub = tag(it, 'pubDate');
    return {
      guid: tag(it, 'guid') ?? link ?? title, title, indexer: indexerName, indexerId, source: 'torznab' as const, protocol,
      size: Number(a.size ?? encLen) || null, seeders, leechers: peers != null && seeders != null ? Math.max(0, peers - seeders) : null,
      publishDate: pub ? new Date(pub).toISOString() : null, downloadUrl: encUrl && !encUrl.startsWith('magnet:') ? encUrl : link && !link.startsWith('magnet:') ? link : null,
      magnetUrl: magnet ?? null, infoUrl: tag(it, 'comments') ?? null, infoHash: a.infohash?.toLowerCase() ?? null,
    };
  });
}

export class TorznabClient {
  constructor(private cfg: TorznabConfig, private name: string, private id: number | null, private fetchImpl: FetchLike) {}
  private url(params: Record<string, string>) {
    const base = this.cfg.baseUrl.replace(/\/+$/, '');
    const path = (this.cfg.apiPath ?? '/api').replace(/^\/?/, '/');
    const u = new URL(base + path);
    for (const [k, v] of Object.entries({ apikey: this.cfg.apiKey, ...params })) u.searchParams.set(k, v);
    return u;
  }
  private async get(params: Record<string, string>) {
    let res: Response;
    try { res = await this.fetchImpl(this.url(params), { signal: AbortSignal.timeout(this.cfg.timeoutMs ?? 30000), headers: { accept: 'application/xml,text/xml' } }); }
    catch (e) { throw new Error(`Cannot reach indexer ${this.name}: ${(e as Error).message}`); }
    if (res.status === 401 || res.status === 403) throw new Error(`Indexer ${this.name} rejected the API key`);
    if (!res.ok) throw new Error(`Indexer ${this.name} returned HTTP ${res.status}`);
    return res.text();
  }
  async caps() { const x = await this.get({ t: 'caps' }); if (!/<caps/i.test(x)) throw new Error('Not a Torznab/Newznab caps response'); return x; }
  async search(query: string, limit = 100): Promise<ReleaseCandidate[]> {
    const params: Record<string, string> = { t: 'search', q: query, limit: String(limit), extended: '1' };
    if (this.cfg.categories?.length) params.cat = this.cfg.categories.join(',');
    return parseTorznab(await this.get(params), this.name, this.id, this.cfg.protocol);
  }
}
