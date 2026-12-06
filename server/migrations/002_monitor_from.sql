-- Per-promotion "monitor from" date: events dated before it are not monitored (NULL = all events).
-- Existing promotions keep NULL so their behaviour does not change.
ALTER TABLE promotions ADD COLUMN monitor_from TEXT;
