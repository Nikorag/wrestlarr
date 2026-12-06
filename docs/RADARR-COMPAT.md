# Radarr compatibility layer

Wrestlarr exposes a **Radarr-shaped subset of `/api/v3`** so that Prowlarr can register it under *Settings → Apps* as a Radarr application.

## What Prowlarr actually does with an app

Reading Prowlarr's `RadarrV3Proxy` / `RadarrIndexer` / `RadarrIndexerSync` code shows that an Application in Prowlarr is **indexer sync only**. Prowlarr:

1. checks `GET /api/v3/system/status` (reads `version`, and the `X-Application-Version` header),
2. fetches `GET /api/v3/indexer/schema`, `GET /api/v3/indexer`, `GET /api/v3/tag`,
3. pushes its indexers with `POST /api/v3/indexer/test` followed by `POST /api/v3/indexer`; later changes use `PUT /api/v3/indexer/{id}` and `DELETE /api/v3/indexer/{id}`.

Prowlarr never sends movies, grabs or searches to the app. So "Wrestlarr as a Radarr app" means "Prowlarr keeps Wrestlarr's indexer list in sync". Wrestlarr then searches those indexers directly through Torznab/Newznab. (Separately, if you add Prowlarr as an *indexer integration* inside Wrestlarr, searches go through Prowlarr's own `/api/v1/search`.)

## Support matrix

| Endpoint | Status | Notes |
|---|---|---|
| `GET /api/v3/system/status` | **Full** | Reports Radarr version `5.14.0.9383`; every `/api/v3` response carries `X-Application-Version`. |
| `GET /api/v3/health` | **Full** | Returns Wrestlarr health items in Radarr's shape. |
| `GET /api/v3/indexer/schema` | **Full** | Torznab and Newznab templates with the field names Prowlarr expects. |
| `GET/POST /api/v3/indexer`, `GET/PUT/DELETE /api/v3/indexer/{id}` | **Full** | Stored natively as Torznab/Newznab indexers with `origin = prowlarr-sync`. Prowlarr's `Equals` comparison is ported so an unchanged indexer is not re-synced forever. Secrets in `apiKey` fields are encrypted and masked on read. |
| `POST /api/v3/indexer/test` | **Partial** | Validates the payload and performs a real Torznab capabilities check against the URL. |
| `GET /api/v3/tag` | **Partial** | Always an empty list (Wrestlarr has no tags). Prowlarr accepts this. |
| `GET /api/v3/qualityprofile`, `GET /api/v3/rootfolder`, `GET /api/v3/downloadclient` | **Partial** | Probed by some Prowlarr versions; returns Wrestlarr's profiles / root folders / clients so the probe succeeds. They are not Radarr-faithful objects. |
| `/api/v3/movie`, `/command`, `/release`, `/queue`, `/history`, `/calendar` and everything else | **Unsupported** | Returns `501 Not Implemented` with an explanatory JSON body. Wrestlarr does **not** pretend to be a movie manager. |

Authentication: `/api/v3` accepts **only** the API key (`X-Api-Key` header, `?apikey=`, or Bearer). Session cookies are not accepted there.

## How it is tested

`server/test/compat.test.ts` replays the request sequence read from Prowlarr's source against the real HTTP server (schema → status → list → test → create → update → delete), checks the response shapes and headers, and checks that the unsupported endpoints return 501 and that auth is enforced.

**Caveat:** these tests encode what the Prowlarr source says; they were not produced by running Prowlarr. See "Live verification" below for the manual check against a real Prowlarr container, and treat anything not listed there as unverified.

## Registering in Prowlarr

*Settings → Apps → + → Radarr*
- Prowlarr Server: the URL Radarr/Wrestlarr can reach Prowlarr at
- Radarr Server: `http://wrestlarr:6767` (container name on the shared Docker network)
- API Key: Wrestlarr *Settings → General → API key*
- Sync level: *Full Sync* or *Add and Remove Only*

## Live verification (real Prowlarr)

Run on 2026-12-06 against `lscr.io/linuxserver/prowlarr:latest` (Docker, default bridge network) and the built Wrestlarr bundle:

| Step | Result |
|---|---|
| Add Wrestlarr as a *Radarr* application in Prowlarr (`POST /api/v1/applications`, Full Sync) | **Accepted (201)** – Prowlarr's connection test against `/api/v3/system/status` etc. passed. |
| Add a Torznab indexer in Prowlarr | **Synced into Wrestlarr within ~5 s**; stored as a native Torznab indexer (`origin = prowlarr-sync`), name suffixed ` (Prowlarr)`, URL pointing at Prowlarr's proxy endpoint, API key masked in the UI/API. |
| Trigger `ApplicationIndexerSync` twice | **No duplicates, same id** – the `Equals` port prevents perpetual re-sync. |
| Edit the indexer in Prowlarr (name, priority) | Wrestlarr's copy **updated in place** (same id). |
| Delete the indexer in Prowlarr | Removed from Wrestlarr. |
| Wrestlarr logs | No errors. |

Not exercised live: Sync level *Add and Remove Only* variants, Newznab indexers, Prowlarr behind a URL base / reverse proxy, and Prowlarr versions other than the one pulled.

### Gotchas found

- **Prowlarr validates the "Prowlarr Server" URL by connecting to it from inside the Prowlarr process/container.** `http://localhost:9696` is the default and fine for same-host installs; in Docker use a name that resolves *inside* the Prowlarr container (on the default bridge network the container IP worked and `http://prowlarr:9696` / `host.docker.internal` / `prowlarr.lan` were all rejected because they did not resolve there; a Compose service name on a user-defined network should resolve, but that was not tested). A bad value yields "Prowlarr URL is invalid".
- Prowlarr tests every indexer with a real search before saving it and refuses indexers that return no results, so indexers must be healthy in Prowlarr first.
- Recent Prowlarr versions add `authUsername`/`authPassword` fields (HTTP Basic towards the app). Wrestlarr does not use Basic auth; leave them blank.
