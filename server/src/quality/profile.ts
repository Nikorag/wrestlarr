import type { ParsedRelease, ProfileConfig, QualityInfo, ReleaseCandidate, Rejection } from '../domain/types';
import { DEFAULT_PROFILE } from '../domain/types';

const SOURCE_RANK: Record<string, number> = { BluRay: 5, 'WEB-DL': 4, WEBRip: 3, HDTV: 2, DVD: 1 };
const GB = 1024 ** 3;

export function normalizeProfile(partial: Partial<ProfileConfig> | undefined): ProfileConfig {
  return { ...DEFAULT_PROFILE, ...(partial ?? {}) };
}

function patternMatches(pattern: string, text: string): boolean {
  const m = pattern.match(/^\/(.+)\/([a-z]*)$/);
  if (m) { try { return new RegExp(m[1], m[2] || 'i').test(text); } catch { return false; } }
  return text.toLowerCase().includes(pattern.toLowerCase());
}

export interface Evaluation { rejections: Rejection[]; score: number }

export function evaluateRelease(rel: ReleaseCandidate, parsed: ParsedRelease, profile: ProfileConfig, now = Date.now()): Evaluation {
  const rej: Rejection[] = [];
  const res = parsed.resolution;

  if (parsed.isSample) rej.push({ code: 'sample', message: 'Release looks like a sample', action: 'Pick a different release.' });

  if (res !== undefined && res < profile.minResolution)
    rej.push({ code: 'quality', message: `Resolution ${res}p is below minimum ${profile.minResolution}p`, detail: { resolution: res, minimum: profile.minResolution }, action: 'Lower the minimum resolution in the profile, or wait for a better release.' });
  else if (res === undefined && profile.minResolution > 480)
    rej.push({ code: 'quality', message: 'Release does not state a resolution', detail: { minimum: profile.minResolution }, action: 'Inspect the release manually; unknown-resolution releases are rejected when a minimum is set.' });

  if (rel.protocol === 'torrent' && rel.seeders != null && rel.seeders < profile.minSeeders)
    rej.push({ code: 'min_seeders', message: `${rel.seeders} seeders is below minimum ${profile.minSeeders}`, detail: { seeders: rel.seeders, minimum: profile.minSeeders }, action: 'Lower "minimum seeders" or wait for more seeders.' });

  if (rel.size != null) {
    if (profile.maxSizeGB != null && rel.size > profile.maxSizeGB * GB)
      rej.push({ code: 'size_max', message: `${(rel.size / GB).toFixed(2)} GB exceeds maximum ${profile.maxSizeGB} GB`, detail: { sizeGB: rel.size / GB, maximumGB: profile.maxSizeGB }, action: 'Raise the profile maximum size if the release is correct (PPVs are often 4-10 GB at 1080p).' });
    if (profile.minSizeGB != null && rel.size < profile.minSizeGB * GB)
      rej.push({ code: 'size_min', message: `${(rel.size / GB).toFixed(2)} GB is below minimum ${profile.minSizeGB} GB`, detail: { sizeGB: rel.size / GB, minimumGB: profile.minSizeGB }, action: 'Likely incomplete or a sample; pick another release.' });
  }

  if (profile.languages.length) {
    const langs = parsed.languages.filter((l) => l !== 'multi' && l !== 'dubbed');
    const wanted = profile.languages.map((l) => l.toLowerCase());
    const ok = langs.length === 0 || langs.some((l) => wanted.includes(l)) || parsed.languages.includes('multi');
    if (!ok) rej.push({ code: 'language', message: `Release language (${langs.join(', ')}) not in profile (${wanted.join(', ')})`, detail: { languages: langs, wanted }, action: 'Add the language to the profile if acceptable.' });
  }

  const hay = rel.title;
  for (const p of profile.mustContain) if (!patternMatches(p, hay)) rej.push({ code: 'restriction', message: `Title does not contain required term "${p}"`, detail: { pattern: p }, action: 'Edit "must contain" in the profile.' });
  for (const p of profile.mustNotContain) if (patternMatches(p, hay)) rej.push({ code: 'restriction', message: `Title contains blocked term "${p}"`, detail: { pattern: p }, action: 'Edit "must not contain" in the profile.' });

  if (parsed.group && profile.blockedGroups.some((g) => g.toLowerCase() === parsed.group!.toLowerCase()))
    rej.push({ code: 'blocked_group', message: `Release group ${parsed.group} is blocked`, detail: { group: parsed.group }, action: 'Remove the group from the profile block list.' });

  if (profile.maxAgeDays != null && rel.publishDate) {
    const ageDays = (now - Date.parse(rel.publishDate)) / 86400000;
    if (ageDays > profile.maxAgeDays) rej.push({ code: 'age', message: `Release is ${Math.floor(ageDays)} days old (max ${profile.maxAgeDays})`, detail: { ageDays, maximum: profile.maxAgeDays }, action: 'Raise the maximum release age (usenet retention) or use a manual grab.' });
  }

  if (!profile.protocols.includes(rel.protocol))
    rej.push({ code: 'protocol_disabled', message: `Protocol ${rel.protocol} is disabled in this profile`, action: 'Enable the protocol in the profile.' });

  return { rejections: rej, score: scoreRelease(rel, parsed, profile) };
}

/** Higher is better. Resolution dominates, then source, codec, group, language, seeders. */
export function scoreRelease(rel: ReleaseCandidate, parsed: ParsedRelease, p: ProfileConfig): number {
  let s = 0;
  const res = parsed.resolution ?? 0;
  // closeness to preferred resolution: exact=1000; above preferred slightly lower than exact; below penalised per step
  if (res) s += res === p.preferredResolution ? 1000 : res > p.preferredResolution ? 900 - Math.min(300, (res - p.preferredResolution) / 10) : 900 - Math.min(800, (p.preferredResolution - res) * 0.6);
  const si = p.preferredSources.indexOf(parsed.source ?? '');
  s += si >= 0 ? 120 - si * 25 : (SOURCE_RANK[parsed.source ?? ''] ?? 0) * 5;
  const ci = p.preferredCodecs.indexOf(parsed.codec ?? '');
  s += ci >= 0 ? 80 - ci * 20 : 0;
  const gi = p.preferredGroups.findIndex((g) => g.toLowerCase() === parsed.group?.toLowerCase());
  s += gi >= 0 ? 150 - gi * 10 : 0;
  if (parsed.isProper) s += 15;
  if (rel.protocol === 'torrent') s += Math.min(60, Math.log2((rel.seeders ?? 0) + 1) * 8);
  s += (p.protocols.indexOf(rel.protocol) === 0 ? 10 : 0);
  return Math.round(s);
}

export function qualityRank(q: QualityInfo): [number, number] { return [q.resolution ?? 0, SOURCE_RANK[q.source ?? ''] ?? 0]; }

/**
 * Upgrade policy: a candidate is an upgrade only if the profile allows upgrades, the existing file is
 * below the cutoff resolution (or the candidate is strictly better in resolution below cutoff), and the
 * candidate is strictly better. Equal or worse quality is never a replacement.
 */
export function isUpgrade(current: QualityInfo, candidate: QualityInfo, p: ProfileConfig): { upgrade: boolean; reason: string } {
  if (!p.upgradesAllowed) return { upgrade: false, reason: 'Upgrades are disabled in this profile' };
  const [cr, cs] = qualityRank(current), [nr, ns] = qualityRank(candidate);
  if (cr >= p.cutoffResolution) return { upgrade: false, reason: `Existing file (${cr}p) already meets the ${p.cutoffResolution}p cutoff` };
  if (nr > cr) return { upgrade: true, reason: `${nr}p is better than existing ${cr}p` };
  if (nr === cr && ns > cs && cr < p.cutoffResolution) return { upgrade: true, reason: 'Same resolution from a better source' };
  return { upgrade: false, reason: nr < cr ? `Candidate ${nr}p is worse than existing ${cr}p` : 'Candidate is not better than the existing file' };
}
