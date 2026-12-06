-- Wrestlarr initial schema. All primary keys are Wrestlarr-owned identifiers (uuid text);
-- external system ids live in external_ids / external_media_mappings so identity survives
-- renames, re-dates and integration removal.

CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

-- Generic external identifier mapping for promotions, programmes and events.
CREATE TABLE external_ids (
  entity_type TEXT NOT NULL,          -- promotion | programme | event
  entity_id TEXT NOT NULL,
  provider TEXT NOT NULL,             -- thesportsdb | manual | ...
  external_id TEXT NOT NULL,
  PRIMARY KEY (entity_type, provider, external_id)
);
CREATE INDEX idx_external_ids_entity ON external_ids(entity_type, entity_id);

CREATE TABLE event_types (
  code TEXT PRIMARY KEY,              -- ppv | weekly_tv | house_show | tournament | special
  label TEXT NOT NULL,
  content_type TEXT NOT NULL          -- monitoring bucket
);

CREATE TABLE promotions (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT NOT NULL,
  description TEXT,
  country TEXT,
  website TEXT,
  promotion_type TEXT NOT NULL DEFAULT 'wrestling',
  active INTEGER NOT NULL DEFAULT 1,
  logo_url TEXT,
  banner_url TEXT,
  monitored INTEGER NOT NULL DEFAULT 1,       -- master pause switch
  acquisition_owner TEXT,                     -- null=inherit | native | sonarr | radarr
  profile_id TEXT,                            -- promotion-level profile override
  folder_name TEXT,                           -- naming token override
  locked_fields TEXT NOT NULL DEFAULT '[]',   -- user-edited fields not overwritten by refresh
  removed_at TEXT,                            -- soft removal: history & files are retained
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  metadata_refreshed_at TEXT
);
CREATE UNIQUE INDEX idx_promotions_slug ON promotions(slug) WHERE removed_at IS NULL;

CREATE TABLE promotion_aliases (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  promotion_id TEXT NOT NULL REFERENCES promotions(id) ON DELETE CASCADE,
  alias TEXT NOT NULL,
  UNIQUE (promotion_id, alias)
);

CREATE TABLE promotion_monitoring_configs (
  promotion_id TEXT NOT NULL REFERENCES promotions(id) ON DELETE CASCADE,
  content_type TEXT NOT NULL,                 -- ppv | weekly | house | tournament | special
  enabled INTEGER NOT NULL DEFAULT 0,
  scope TEXT NOT NULL DEFAULT 'all',          -- all | selected
  selected TEXT NOT NULL DEFAULT '[]',        -- series keys / programme ids when scope=selected
  profile_id TEXT,
  acquisition_owner TEXT,
  PRIMARY KEY (promotion_id, content_type)
);

CREATE TABLE programmes (
  id TEXT PRIMARY KEY,
  promotion_id TEXT NOT NULL REFERENCES promotions(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  aliases TEXT NOT NULL DEFAULT '[]',
  kind TEXT NOT NULL DEFAULT 'weekly',        -- weekly | series | tournament
  monitored INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX idx_programmes_unique ON programmes(promotion_id, name);

CREATE TABLE events (
  id TEXT PRIMARY KEY,
  promotion_id TEXT NOT NULL REFERENCES promotions(id),
  programme_id TEXT REFERENCES programmes(id) ON DELETE SET NULL,
  event_type TEXT NOT NULL REFERENCES event_types(code),
  name TEXT NOT NULL,
  series_key TEXT,                            -- e.g. tour / event series for house-show selection
  event_date TEXT,                            -- YYYY-MM-DD (null when unannounced)
  event_end_date TEXT,                        -- multi-day events
  event_time TEXT,                            -- HH:MM (UTC) when known
  date_precision TEXT NOT NULL DEFAULT 'exact', -- exact | month | estimated | tbd
  venue TEXT, city TEXT, country TEXT,
  status TEXT NOT NULL DEFAULT 'scheduled',   -- announced | scheduled | completed | postponed | cancelled
  broadcast_status TEXT NOT NULL DEFAULT 'upcoming', -- upcoming | live | aired | unknown
  expected_availability TEXT,
  actual_broadcast TEXT,
  description TEXT,
  poster_url TEXT,
  season TEXT, episode_number INTEGER,
  monitored INTEGER,                          -- null=derive from promotion config | 0 | 1
  profile_id TEXT,
  acquisition_owner TEXT,
  acquisition_status TEXT NOT NULL DEFAULT 'unmonitored', -- see AcquisitionStatus
  locked_fields TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  metadata_refreshed_at TEXT,
  last_searched_at TEXT
);
CREATE INDEX idx_events_promotion_date ON events(promotion_id, event_date);
CREATE INDEX idx_events_date ON events(event_date);
CREATE INDEX idx_events_status ON events(acquisition_status);

CREATE TABLE event_aliases (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  alias TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'name',          -- name | abbreviation | historic | provider
  UNIQUE (event_id, alias)
);

CREATE TABLE event_parts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  part_number INTEGER NOT NULL,
  name TEXT,
  part_date TEXT,
  UNIQUE (event_id, part_number)
);

CREATE TABLE event_metadata (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  payload TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  UNIQUE (event_id, provider)
);

CREATE TABLE acquisition_profiles (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  config TEXT NOT NULL,                       -- JSON, see ProfileConfig
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE download_clients (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  type TEXT NOT NULL,                         -- qbittorrent | sabnzbd | transmission | deluge
  protocol TEXT NOT NULL,                     -- torrent | usenet
  enabled INTEGER NOT NULL DEFAULT 1,
  priority INTEGER NOT NULL DEFAULT 1,
  category TEXT NOT NULL DEFAULT 'wrestlarr',
  config TEXT NOT NULL,                       -- JSON (secrets encrypted)
  remove_completed INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE indexer_integrations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,                         -- prowlarr | torznab | newznab
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  priority INTEGER NOT NULL DEFAULT 25,
  config TEXT NOT NULL,                       -- JSON (secrets encrypted)
  origin TEXT NOT NULL DEFAULT 'manual',      -- manual | prowlarr-sync
  enable_rss INTEGER NOT NULL DEFAULT 1,
  enable_automatic INTEGER NOT NULL DEFAULT 1,
  enable_interactive INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);

CREATE TABLE external_applications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,                         -- sonarr | radarr
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  config TEXT NOT NULL,                       -- JSON (url, apiKey encrypted, rootFolder, profile...)
  created_at TEXT NOT NULL
);

CREATE TABLE external_media_mappings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  application_id INTEGER,                     -- kept (nullable) when integration is removed
  application_kind TEXT NOT NULL,
  external_type TEXT NOT NULL,                -- series | movie | episode
  external_id TEXT NOT NULL,
  external_title TEXT,
  external_path TEXT,
  status TEXT NOT NULL DEFAULT 'linked',      -- linked | handed-off | downloading | imported | error | orphaned
  last_synced_at TEXT,
  UNIQUE (event_id, application_kind, external_type, external_id)
);

CREATE TABLE root_folders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  path TEXT NOT NULL UNIQUE,
  name TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  is_default INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE releases (
  id TEXT PRIMARY KEY,
  guid TEXT NOT NULL,
  indexer TEXT NOT NULL,
  indexer_id INTEGER,
  source TEXT NOT NULL,                       -- prowlarr | torznab | manual
  title TEXT NOT NULL,
  protocol TEXT NOT NULL,
  size INTEGER,
  seeders INTEGER, leechers INTEGER,
  publish_date TEXT,
  download_url TEXT, magnet_url TEXT, info_url TEXT, info_hash TEXT,
  parsed TEXT,                                -- JSON ParsedRelease
  first_seen_at TEXT NOT NULL,
  UNIQUE (guid, indexer)
);
CREATE INDEX idx_releases_hash ON releases(info_hash);

-- A release's candidate association with events is recorded here (matching decisions are inspectable/overridable).
CREATE TABLE release_matches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  release_id TEXT NOT NULL REFERENCES releases(id) ON DELETE CASCADE,
  event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  confidence REAL NOT NULL,
  signals TEXT NOT NULL,                      -- JSON signal breakdown
  decision TEXT NOT NULL,                     -- auto | ambiguous | rejected | manual
  overridden_by TEXT,                         -- user | null
  created_at TEXT NOT NULL,
  UNIQUE (release_id, event_id)
);

CREATE TABLE acquisitions (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL REFERENCES events(id),
  state TEXT NOT NULL,                        -- searching | grabbed | downloading | importing | imported | failed | cancelled | handed-off
  owner TEXT NOT NULL,                        -- native | sonarr | radarr | manual
  profile_id TEXT,
  release_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  closed_at TEXT
);
-- Duplicate-download prevention: at most one *open* acquisition per event, enforced by the database.
CREATE UNIQUE INDEX idx_acquisitions_one_open ON acquisitions(event_id)
  WHERE state IN ('searching','grabbed','downloading','importing','handed-off');

CREATE TABLE acquisition_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  acquisition_id TEXT REFERENCES acquisitions(id) ON DELETE CASCADE,   -- null for search attempts that never grabbed
  event_id TEXT NOT NULL,
  owner TEXT NOT NULL,
  kind TEXT NOT NULL,                         -- search | grab | handoff | import | upgrade
  release_id TEXT,
  download_id TEXT,
  status TEXT NOT NULL,                       -- ok | rejected | failed | no-results | pending
  rejections TEXT,                            -- JSON array of {code,message,detail}
  message TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_attempts_event ON acquisition_attempts(event_id, created_at);

CREATE TABLE downloads (
  id TEXT PRIMARY KEY,
  event_id TEXT REFERENCES events(id),
  acquisition_id TEXT,
  release_id TEXT,
  client_id INTEGER REFERENCES download_clients(id) ON DELETE SET NULL,
  client_name TEXT,
  client_item_id TEXT,                        -- torrent hash / nzo_id
  title TEXT NOT NULL,
  protocol TEXT NOT NULL,
  state TEXT NOT NULL,                        -- queued | downloading | paused | completed | failed | importing | imported | import-failed | removed
  progress REAL NOT NULL DEFAULT 0,
  size INTEGER, speed INTEGER, eta INTEGER,
  save_path TEXT,
  error TEXT,
  added_at TEXT NOT NULL,
  completed_at TEXT,
  imported_at TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_downloads_state ON downloads(state);
-- A client item may only be tracked once while it is live; finished/failed rows don't block a later re-grab.
CREATE UNIQUE INDEX idx_downloads_client_item ON downloads(client_id, client_item_id) WHERE client_item_id IS NOT NULL AND state NOT IN ('removed','failed','imported');

CREATE TABLE media_files (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL REFERENCES events(id),
  part INTEGER NOT NULL DEFAULT 1,
  root_folder_id INTEGER REFERENCES root_folders(id) ON DELETE SET NULL,
  path TEXT NOT NULL,
  relative_path TEXT,
  size INTEGER NOT NULL,
  quality TEXT,                               -- JSON
  resolution INTEGER, codec TEXT, source TEXT, release_group TEXT,
  hash TEXT,                                  -- partial content hash for duplicate detection
  import_mode TEXT,                           -- hardlink | copy | move | existing
  download_id TEXT,
  missing INTEGER NOT NULL DEFAULT 0,
  imported_at TEXT NOT NULL
);
CREATE INDEX idx_media_event ON media_files(event_id);
CREATE INDEX idx_media_hash ON media_files(hash);

CREATE TABLE import_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  download_id TEXT,
  event_id TEXT,
  source_path TEXT,
  dest_path TEXT,
  mode TEXT,
  status TEXT NOT NULL,                       -- imported | failed | skipped-duplicate
  error TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  type TEXT NOT NULL,                         -- webhook | discord | ntfy
  enabled INTEGER NOT NULL DEFAULT 1,
  triggers TEXT NOT NULL DEFAULT '[]',        -- list of notification event kinds
  config TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE activity_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  level TEXT NOT NULL DEFAULT 'info',
  type TEXT NOT NULL,                         -- event.discovered | metadata.updated | search | download.grabbed | import.completed | external.* ...
  entity_type TEXT,
  entity_id TEXT,
  message TEXT NOT NULL,
  data TEXT
);
CREATE INDEX idx_activity_ts ON activity_log(ts DESC);
CREATE INDEX idx_activity_entity ON activity_log(entity_type, entity_id);

CREATE TABLE background_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'queued',      -- queued | running | done | failed | dead
  run_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  last_error TEXT,
  locked_at TEXT,
  idempotency_key TEXT,
  result TEXT,
  created_at TEXT NOT NULL,
  finished_at TEXT
);
-- Idempotency: only one live job per key.
CREATE UNIQUE INDEX idx_jobs_idem ON background_jobs(idempotency_key)
  WHERE idempotency_key IS NOT NULL AND status IN ('queued','running');
CREATE INDEX idx_jobs_runnable ON background_jobs(status, run_at);

CREATE TABLE scheduled_tasks (
  name TEXT PRIMARY KEY,
  interval_seconds INTEGER NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  last_enqueued_at TEXT,
  last_success_at TEXT
);

INSERT INTO event_types (code, label, content_type) VALUES
  ('ppv', 'PPV / Premium Live Event', 'ppv'),
  ('weekly_tv', 'Weekly Television', 'weekly'),
  ('house_show', 'House Show', 'house'),
  ('tournament', 'Tournament', 'tournament'),
  ('special', 'Special Broadcast', 'special');
