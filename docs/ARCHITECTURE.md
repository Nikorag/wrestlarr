# Wrestlarr architecture

Single Node 22 process (Fastify) + SQLite + a React SPA served by the same process. Background work runs in-process off a persistent job queue.

```
 React SPA ──► /api/v1 (session cookie or API key) ─┐
 Prowlarr  ──► /api/v3 (Radarr-compat, API key)  ───┤
                                                    ▼
                      services/*  (promotions, events, search, acquisition,
                                   downloads, library, external, notifications)
                           │            │              │
        metadata providers │   indexers │   clients    │  SQLite (node:sqlite, WAL)
        (TheSportsDB,      │ (Prowlarr, │ (qBit, SAB,  │  + jobs/worker/scheduler
         catalogue)        │  Torznab)  │  Trans, Del) │
```

## Layout

| Path | Responsibility |
|---|---|
| `server/src/core` | config, logger, AES-256-GCM `SecretBox`, scrypt hashing, `Db` wrapper (nested transactions) |
| `server/src/domain` | shared types |
| `server/src/knowledge`, `parser` | wrestling vocabulary, event-type/part/programme inference, release-name parser, alias expansion, search-query suggestion |
| `server/src/matching` | weighted release→event matching with vetoes, thresholds and margin |
| `server/src/quality` | quality profiles: accept/reject, scoring, upgrade decisions |
| `server/src/metadata` | provider interface, built-in catalogue (16 promotions), TheSportsDB provider (weekly shows, artwork; free key is capped at ~15 events/season), Wikipedia provider (parses each promotion's PPV list page; wikitext tables located by header names; id = page title) |
| `server/src/services` | all business logic; routes stay thin |
| `server/src/indexers`, `downloadclients`, `external` | outbound adapters (Prowlarr/Torznab, four download clients, Sonarr/Radarr) |
| `server/src/jobs` | queue (idempotency keys, backoff, dead-lettering, stale-lock recovery), handlers, worker, scheduler |
| `server/src/api`, `compat` | REST API, auth, Radarr-compat layer |
| `server/migrations` | ordered SQL migrations (applied at start, recorded in `schema_migrations`) |

## Key decisions

- **Events are first-class.** No movie/episode model internally. Events have a Wrestlarr UUID; provider ids, external ids and Sonarr/Radarr mappings live in side tables, so renames, re-dates and venue changes never change identity. Duplicate detection (`findDuplicate`) uses aliases, promotion, edition numbers and date proximity.
- **SQLite, not Postgres.** Single-user self-hosted app; one file, WAL, trivially backed up, no extra container. Trade-off: one writer, single instance only. All SQL goes through `Db`, so a Postgres port is a contained change.
- **Soft removal.** Removing a promotion sets `removed_at`; events, files, history stay. Removing an external integration deletes only the integration row and mapping links; owned events become native.
- **One open acquisition per event** is enforced by a partial unique index, not only by code. This is the backstop against duplicate downloads across native/external/hybrid.
- **Ownership.** Each event is owned by native or an external app. In *native* mode external owners are ignored; in *external* mode Wrestlarr only hands off and syncs; in *hybrid* it hands off only when external is the better fit and tracks status.
- **Never delete before import succeeds.** Import copies/hardlinks/moves into the library, verifies, records history, and only then lets the client remove/seed. Failures leave the download in place.
- **Secrets** are sealed (`enc:v1:`) with a key from env or `secret.key` (0600). API responses mask them (`********`); a masked value on PUT keeps the stored secret. Nothing secret reaches the frontend except the API key shown to the authenticated session.
- **Matching is explainable.** Every candidate stores signals, vetoes and a confidence; below the auto threshold (0.85) a release goes to review (≥0.6) or is rejected, and the diagnostics endpoint says why.

## Technical risks

| Risk | Mitigation / status |
|---|---|
| Release naming is chaotic (editions, parts, re-uploads, "WWE Raw 2026 12 01") | Parser + veto-based matcher, manual override, test corpus. Real-world coverage will need tuning from user feedback. |
| Metadata coverage (free TheSportsDB tier is limited, dates are provisional) | Pluggable providers; Wikipedia supplies PPV lists; duplicates across sources merge by name/date/venue; provider priority makes Wikipedia's date win; TheSportsDB local (not UTC) dates are used. Manual events, provisional dates shown distinctly, no invented data. Wikipedia table layouts can change; the parser is covered by fixtures of the live page shapes. |
| Download client API drift | Adapters are tested against mocked HTTP only, **not real clients** (see README). |
| Sonarr/Radarr handoff semantics | `release/push` and command behaviour verified from docs/source, not against live apps. |
| Prowlarr compat | Verified live against one Prowlarr version (see RADARR-COMPAT.md). |
| Path mapping / hardlinks across containers | Documented; import falls back hardlink→copy and reports it. |
| SQLite single-writer | Single instance only; jobs are lock-based so a crash recovers. |
| SSRF from user-supplied integration URLs | Authenticated admin only; URLs are not fetched from unauthenticated input. No allow-list. |
