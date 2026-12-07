-- When Wrestlarr last tried to find artwork for an event with no poster (so misses are not retried on every refresh).
ALTER TABLE events ADD COLUMN poster_checked_at TEXT;
