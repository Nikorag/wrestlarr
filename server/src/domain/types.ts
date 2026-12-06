export type EventTypeCode = 'ppv' | 'weekly_tv' | 'house_show' | 'tournament' | 'special';
export type ContentType = 'ppv' | 'weekly' | 'house' | 'tournament' | 'special';
export const CONTENT_TYPES: ContentType[] = ['ppv', 'weekly', 'house', 'tournament', 'special'];
export const EVENT_TYPE_TO_CONTENT: Record<EventTypeCode, ContentType> = {
  ppv: 'ppv', weekly_tv: 'weekly', house_show: 'house', tournament: 'tournament', special: 'special',
};
export const CONTENT_TO_EVENT_TYPE: Record<ContentType, EventTypeCode> = {
  ppv: 'ppv', weekly: 'weekly_tv', house: 'house_show', tournament: 'tournament', special: 'special',
};

export type DatePrecision = 'exact' | 'month' | 'estimated' | 'tbd';
export type EventStatus = 'announced' | 'scheduled' | 'completed' | 'postponed' | 'cancelled';
export type AcquisitionStatus =
  | 'unmonitored' | 'upcoming' | 'missing' | 'searching' | 'downloading' | 'importing'
  | 'acquired' | 'failed' | 'handed-off' | 'ignored' | 'not-wanted' | 'cancelled';
export type AcquisitionOwner = 'native' | 'sonarr' | 'radarr' | 'manual';
export type Protocol = 'torrent' | 'usenet';

export interface Rejection { code: RejectionCode; message: string; detail?: Record<string, unknown>; action?: string }
export type RejectionCode =
  | 'no_results' | 'no_indexers' | 'quality' | 'min_seeders' | 'size_max' | 'size_min' | 'language'
  | 'restriction' | 'age' | 'already_exists' | 'not_an_upgrade' | 'unmatched' | 'ambiguous_match'
  | 'blocked_group' | 'no_download_client' | 'client_unavailable' | 'download_failed' | 'import_failed'
  | 'owner_conflict' | 'open_acquisition' | 'sample' | 'protocol_disabled';

export interface ParsedRelease {
  raw: string;
  cleanTitle: string;           // technical tokens stripped, normalised
  tokens: string[];             // normalised event-name tokens
  numbers: number[];            // numeric tokens (incl. roman -> arabic), excluding year/resolution/date parts
  resolution?: number;
  source?: string;
  codec?: string;
  group?: string;
  languages: string[];
  date?: string;                // YYYY-MM-DD
  year?: number;
  season?: number;
  episode?: number;
  part?: number;
  promotionHint?: string;       // first recognised promotion token string (normalised)
  isProper: boolean;
  isSample: boolean;
}

export interface ProfileConfig {
  minResolution: number;
  preferredResolution: number;
  cutoffResolution: number;
  preferredCodecs: string[];
  preferredSources: string[];
  preferredGroups: string[];
  blockedGroups: string[];
  languages: string[];
  minSeeders: number;
  maxSizeGB: number | null;
  minSizeGB: number | null;
  maxAgeDays: number | null;
  mustContain: string[];
  mustNotContain: string[];
  priority: number;
  upgradesAllowed: boolean;
  preferredClientId: number | null;
  protocols: Protocol[];
}

export const DEFAULT_PROFILE: ProfileConfig = {
  minResolution: 720, preferredResolution: 1080, cutoffResolution: 1080,
  preferredCodecs: ['x265', 'x264'], preferredSources: ['WEB-DL', 'WEBRip', 'HDTV'], preferredGroups: [], blockedGroups: [],
  languages: ['english'], minSeeders: 1, maxSizeGB: null, minSizeGB: null, maxAgeDays: null,
  mustContain: [], mustNotContain: ['sample', 'trailer'], priority: 25, upgradesAllowed: true,
  preferredClientId: null, protocols: ['torrent', 'usenet'],
};

export interface ReleaseCandidate {
  guid: string; title: string; indexer: string; indexerId?: number | null; source: 'prowlarr' | 'torznab' | 'manual';
  protocol: Protocol; size?: number | null; seeders?: number | null; leechers?: number | null;
  publishDate?: string | null; downloadUrl?: string | null; magnetUrl?: string | null; infoUrl?: string | null; infoHash?: string | null;
}

export interface QualityInfo { resolution?: number; source?: string; codec?: string; group?: string }

export interface NotificationKind {
  kind: 'promotion.discovered' | 'event.announced' | 'event.upcoming' | 'acquisition.completed' | 'acquisition.failed'
    | 'acquisition.no_results' | 'intervention.required' | 'import.completed' | 'import.failed' | 'integration.unavailable' | 'test';
}
