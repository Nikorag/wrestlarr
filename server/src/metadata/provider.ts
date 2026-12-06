import type { EventTypeCode, DatePrecision, EventStatus } from '../domain/types';

export interface PromotionResult {
  provider: string; externalId: string; name: string; aliases: string[];
  description?: string | null; country?: string | null; website?: string | null;
  logoUrl?: string | null; bannerUrl?: string | null; active?: boolean; promotionType?: string;
  programmes?: { name: string; aliases?: string[]; kind?: 'weekly' | 'series' | 'tournament' }[];
  /** other provider ids this entry is known by, e.g. { thesportsdb: '4444' } */
  linkedIds?: Record<string, string>;
}

export interface EventResult {
  provider: string; externalId: string; promotionExternalId?: string;
  name: string; aliases?: string[];
  date?: string | null; endDate?: string | null; time?: string | null; datePrecision?: DatePrecision;
  venue?: string | null; city?: string | null; country?: string | null;
  type?: EventTypeCode; status?: EventStatus;
  description?: string | null; posterUrl?: string | null;
  season?: string | null; episode?: number | null; programmeName?: string | null; seriesKey?: string | null;
  /** multi-part / multi-day: this record is one part of a parent event */
  parentName?: string | null; partNumber?: number | null; partName?: string | null;
  raw?: unknown;
}

export interface ListEventsOptions { seasons?: string[]; includeUpcoming?: boolean }

export interface MetadataProvider {
  readonly id: string;
  readonly label: string;
  searchPromotions(query: string): Promise<PromotionResult[]>;
  getPromotion?(externalId: string): Promise<PromotionResult | null>;
  /** externalIds: the promotion's known ids keyed by provider id */
  listEvents?(promotion: { name: string; externalIds: Record<string, string> }, opts?: ListEventsOptions): Promise<EventResult[]>;
  /** best-effort: find this provider's id for a promotion known by name only */
  resolvePromotionId?(name: string): Promise<string | null>;
}
