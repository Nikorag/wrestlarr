-- Sonarr / Radarr integration removed: Wrestlarr is self-contained.
DROP TABLE IF EXISTS external_media_mappings;
DROP TABLE IF EXISTS external_applications;
UPDATE acquisitions SET state = 'cancelled', closed_at = COALESCE(closed_at, datetime('now')) WHERE state = 'handed-off';
UPDATE events SET acquisition_status = 'missing' WHERE acquisition_status = 'handed-off';
UPDATE acquisitions SET owner = 'native' WHERE owner IN ('sonarr', 'radarr');
DELETE FROM settings WHERE key = 'acquisition';
ALTER TABLE promotions DROP COLUMN acquisition_owner;
ALTER TABLE promotion_monitoring_configs DROP COLUMN acquisition_owner;
ALTER TABLE events DROP COLUMN acquisition_owner;
