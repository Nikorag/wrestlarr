import { parseJson } from '../core/db';
import { randomToken } from '../core/crypto';
import type { AppContext } from './context';
import { DEFAULT_MATCH_SETTINGS, type MatchSettings } from '../matching/matcher';

export interface NamingSettings {
  folderFormat: string;       // relative to root folder
  fileFormat: string;
  importMode: 'hardlink' | 'copy' | 'move';   // hardlink falls back to copy when cross-device
  replaceIllegal: boolean;
  deleteSourceAfterImport: boolean;
  videoExtensions: string[];
  minFileSizeMB: number;
}

export interface SearchSettings {
  delayHoursAfterEvent: number;     // wait before first automatic search
  retryHours: number[];             // backoff schedule for events still missing
  maxAutoSearchesPerRun: number;
  rejectAmbiguous: boolean;
}

export interface StorageSettings {
  maxSizeGB: number | null;   // global cap: releases larger than this are never downloaded (null = no cap)
  churnDays: number;          // delete PPV/weekly files whose event is older than this many days (0 = off)
}

export const DEFAULTS = {
  naming: {
    folderFormat: '{Promotion}/{Series}',
    fileFormat: '{Promotion} - {Event Name} - {Event Date} [{Quality}]{Part}',
    importMode: 'hardlink', replaceIllegal: true, deleteSourceAfterImport: false,
    videoExtensions: ['.mkv', '.mp4', '.avi', '.ts', '.m4v', '.mov', '.wmv'], minFileSizeMB: 50,
  } as NamingSettings,
  search: { delayHoursAfterEvent: 4, retryHours: [1, 3, 6, 12, 24, 48, 96, 168], maxAutoSearchesPerRun: 20, rejectAmbiguous: true } as SearchSettings,
  storage: { maxSizeGB: null, churnDays: 0 } as StorageSettings,
  matching: DEFAULT_MATCH_SETTINGS,
  metadata: { enabledProviders: ['catalogue', 'thesportsdb', 'wikipedia'], refreshHours: 12, theSportsDbKey: '123', tmdbApiKey: '', skyHookPosters: true },
  notifications: { upcomingDaysAhead: 2 },
};
export type SettingKey = keyof typeof DEFAULTS;

export function getSetting<K extends SettingKey>(ctx: AppContext, key: K): (typeof DEFAULTS)[K] {
  const row = ctx.db.get<{ value: string }>('SELECT value FROM settings WHERE key = ?', key);
  const stored = parseJson<Record<string, unknown>>(row?.value, {});
  return { ...(DEFAULTS[key] as object), ...stored } as (typeof DEFAULTS)[K];
}
export function setSetting<K extends SettingKey>(ctx: AppContext, key: K, value: Partial<(typeof DEFAULTS)[K]>) {
  const merged = { ...getSetting(ctx, key), ...value };
  ctx.db.run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, JSON.stringify(merged));
  return merged;
}
export const getMatchSettings = (ctx: AppContext): MatchSettings => {
  const s = getSetting(ctx, 'matching') as MatchSettings;
  return { ...DEFAULT_MATCH_SETTINGS, ...s, weights: { ...DEFAULT_MATCH_SETTINGS.weights, ...(s.weights ?? {}) }, abbreviations: { ...DEFAULT_MATCH_SETTINGS.abbreviations, ...(s.abbreviations ?? {}) } };
};

/** API key: pinned by env, else generated once and persisted. */
export function getApiKey(ctx: AppContext): string {
  if (ctx.config.apiKey) return ctx.config.apiKey;
  const row = ctx.db.get<{ value: string }>("SELECT value FROM settings WHERE key = 'apiKey'");
  if (row) return JSON.parse(row.value);
  const key = randomToken(24).replace(/[-_]/g, 'x').slice(0, 32);
  ctx.db.run("INSERT INTO settings (key, value) VALUES ('apiKey', ?)", JSON.stringify(key));
  return key;
}
export function regenerateApiKey(ctx: AppContext): string {
  const key = randomToken(24).replace(/[-_]/g, 'x').slice(0, 32);
  ctx.db.run("INSERT INTO settings (key, value) VALUES ('apiKey', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", JSON.stringify(key));
  return key;
}
