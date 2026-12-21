# Wrestlarr

**A self-hosted professional-wrestling media manager in the style of Sonarr and Radarr, but fully self-contained.**

Wrestling doesn't fit a movie or TV model: a PPV is not a movie, and a weekly show is not a normal episodic series. Wrestlarr treats **promotions** and **events** as first-class things. It tracks what is coming, finds releases through your indexers, hands them to your download client, and imports them into a library you control.

![Dashboard](docs/screenshots/dashboard.png)

> **Status: early / beta.** The core pipeline (monitor → search → match → grab → import) is covered by 120 automated tests that use mock indexers and mock download clients. Prowlarr's indexer sync was verified live against a real Prowlarr container. The qBittorrent, SABnzbd, Transmission and Deluge adapters and the Sonarr/Radarr hand-off have **not** been verified against the real applications yet. See [What is and isn't verified](#what-is-and-isnt-verified).

## Contents
- [Features](#features)
- [Screenshots](#screenshots)
- [Quick start (Docker)](#quick-start-docker)
- [First-run setup](#first-run-setup)
- [How it works](#how-it-works)
- [Prowlarr integration](#prowlarr-integration)
- [Storage: max size and churn](#storage-max-size-and-churn)
- [Docker, volumes and permissions](#docker-volumes-and-permissions)
- [Configuration](#configuration)
- [Reverse proxy](#reverse-proxy)
- [Security](#security)
- [Development](#development)
- [Project layout](#project-layout)
- [What is and isn't verified](#what-is-and-isnt-verified)
- [Documentation](#documentation)

## Features

**Promotions and events**
- Promotions are the central entity (WWE, AEW, TNA, NJPW and more ship in a built-in catalogue; anything else can be added manually) with aliases and programmes (Raw, Dynamite, …).
- Events are first-class records with their own identity. Renames, re-dates and venue changes don't create duplicates; duplicate detection uses aliases, promotion, edition numbers and date proximity.
- Per-promotion, per-content-type monitoring: **PPV/PLE, weekly, house shows (off by default), tournaments, specials**.
- **Monitor from**: each promotion has a monitoring window. New promotions default to *future events only* (from the day you add them), so past events aren't searched. Choose *from a date* or *all events* on the promotion's Monitoring tab. Events that were upcoming when you set it are still grabbed after they air; a manual search always works.
- Provisional ("TBD" / approximate) dates are tracked and shown distinctly on the calendar.
- Pluggable metadata providers: the built-in promotion catalogue, [TheSportsDB](https://www.thesportsdb.com) (weekly shows, artwork) and **Wikipedia's PPV list pages** (the most complete source for PPV/PLE dates and venues; ships for WWE, AEW, TNA, ROH and MLW). Events found by more than one source are merged into one record, and Wikipedia's date wins. Manual events are always possible and are never overwritten by providers (locked fields). Events still without artwork are filled from Radarr's hosted **SkyHook** metadata proxy (keyless, on by default, unofficial use of Servarr's service) and, optionally, **TMDB** directly with your own key (Settings → Metadata). Only a strong title match within a year of the event is used, and misses are retried weekly.

**Finding and matching releases**
- Wrestling-aware release-name parser: abbreviations, roman numerals, editions and years, parts, dates, resolution/source/codec.
- Confidence-based matcher with explicit vetoes (wrong edition number, wrong date, wrong promotion, wrong year). High-confidence matches auto-grab; borderline ones go to review; you can always override manually.
- Quality profiles with cutoffs, scoring, required/ignored terms and upgrade handling. Profiles resolve per event → promotion content type → promotion → global default.
- **Rejection diagnostics**: for any event, see exactly why nothing was grabbed (no indexer, outside the monitoring window, wrong quality, blocklisted, low confidence, …).

**Acquisition**
- Native acquisition engine: search, grab, retry with exponential backoff, blocklist on genuine download failures, one open acquisition per event enforced in the database, so you can't get the same event twice.
- Search through Prowlarr, or directly through Torznab/Newznab indexers.
- Native download clients: **qBittorrent, SABnzbd, NZBGet, Transmission, Deluge**. Wrestlarr integrates with them; it is not a torrent or Usenet client.

**Library**
- Root folders, configurable naming, **hardlink / copy / move** import, duplicate detection, library scan and manual import.
- A source download is **never** removed before its import has succeeded.

**Integrations**
- **Prowlarr**: search, diagnostics, and a Radarr-compatible API so Prowlarr can sync its indexers into Wrestlarr.
- **Self-contained**: Wrestlarr does its own searching, grabbing and importing; it doesn't need Sonarr or Radarr.
- **Storage controls**: a global max release size, and *churn* to delete old PPVs and episodes to save space.
- Notifications: webhook, Discord, ntfy.

**Product**
- Sonarr/Radarr-style dark UI, responsive down to phone width: dashboard, calendar (month/week/list), promotion and event pages, activity queue/history, wanted, settings, system.
- Versioned REST API, persistent background jobs with retries and idempotency, structured JSON logs.

## Screenshots

| Event | Calendar |
|---|---|
| ![Event](docs/screenshots/event.png) | ![Calendar](docs/screenshots/calendar.png) |

![Promotion](docs/screenshots/promotion.png)

## Quick start (Docker)

Pre-built multi-arch images (amd64/arm64) are published to the GitHub Container Registry on every push to `main`:

```bash
docker pull ghcr.io/nikorag/wrestlarr:latest
```

### docker compose (recommended)

```yaml
services:
  wrestlarr:
    image: ghcr.io/nikorag/wrestlarr:latest
    container_name: wrestlarr
    user: "1000:1000"            # your PUID:PGID
    environment:
      TZ: Europe/London
    ports:
      - "6767:6767"
    volumes:
      - ./config:/config         # database + secret.key: back this up
      - /srv/media:/data         # one parent folder holding downloads AND library
    restart: unless-stopped
```

```bash
docker compose up -d
```

Open <http://localhost:6767>.

### Build it yourself

```bash
git clone https://github.com/Nikorag/wrestlarr.git
cd wrestlarr
cp .env.example .env            # set PUID / PGID / TZ / DATA_DIR
docker compose up -d --build
```

The bundled `docker-compose.yml` is hardened (read-only root filesystem, all capabilities dropped, `no-new-privileges`, non-root user) and has a health check on `/ping`. `deploy/docker-compose.full-stack.yml` is an optional example that runs Prowlarr and qBittorrent alongside Wrestlarr.

### Kubernetes

If your Service is named `wrestlarr`, Kubernetes injects `WRESTLARR_PORT=tcp://…` into the pod. Wrestlarr ignores non-numeric values for `WRESTLARR_PORT`/`WRESTLARR_HOST`, so this is harmless, but you can also set `enableServiceLinks: false`.

### Without Docker

Requires **Node 22+** (uses the built-in `node:sqlite`).

```bash
npm ci
npm run build
npm start                       # http://localhost:6767
```

## First-run setup

1. **Create the admin account** on first visit. Until you do, nothing else is accessible.
2. **Settings → Media**: add a **root folder** (where finished events are imported). Without one, completed downloads can't be imported (the dashboard will tell you).
3. **Settings → Indexers**: add Prowlarr, or Torznab/Newznab indexers directly.
4. **Settings → Download Clients**: add qBittorrent / SABnzbd / NZBGet / Transmission / Deluge and use *Test*.
5. **Settings → Profiles**: review the default quality profiles per content type.
6. **Promotions → Add New**: search the catalogue (or add one manually). Choose which content types to monitor.
7. Open an event and use **Automatic search**, **Interactive search** or the **Diagnostics** tab.

The dashboard health panel lists what is still missing from this list.

## How it works

```
metadata ─► events ─► (monitored & due?) ─► search indexers ─► parse + match + quality
                                                                       │
 library ◄─ import (hardlink/copy/move) ◄─ download client ◄─ grab ◄───┘
```

- **Discovery** creates/updates events from the metadata providers on a schedule. Events carry a confidence-bearing date precision (exact / month / unknown).
- **Searching** starts after an event's date plus a configurable delay. Each candidate release is parsed, matched to the event, and evaluated against the quality profile. Every decision, including rejections, is stored so it can be explained.
- **Grabbing** sends the release to the first enabled download client for its protocol and creates an *acquisition*. Only one open acquisition per event can exist.
- **Importing** runs when the client reports completion. Files are placed per your naming settings; the source is cleaned up only after success. Failed or stalled downloads are retried or blocklisted according to the failure reason. A client outage never blocklists a release.
- **Upgrades** are considered when a better-scoring release appears and the profile allows it; the old file is replaced, not duplicated.

Background jobs (search, sync, import, refresh) run on a persistent queue with idempotency keys, exponential backoff and stale-lock recovery, so a crash or restart doesn't lose or duplicate work.

## Prowlarr integration

Two independent ways to use Prowlarr:

1. **As the search source**: *Settings → Indexers → Add → Prowlarr*. Wrestlarr queries Prowlarr's search API and shows indexer diagnostics.
2. **Prowlarr syncs indexers into Wrestlarr**: in Prowlarr, *Settings → Apps → + → **Radarr***:
   - *Radarr Server*: Wrestlarr's URL as Prowlarr can reach it (e.g. `http://wrestlarr:6767`)
   - *API Key*: Wrestlarr *Settings → General*
   - *Prowlarr Server*: a URL that resolves **from inside Prowlarr's container**

   Prowlarr then pushes its indexers into Wrestlarr as native Torznab/Newznab indexers.

Prowlarr only uses "Radarr" apps for **indexer sync**, so that is what Wrestlarr's compatibility layer implements; unsupported Radarr endpoints return `501`. The full support matrix, test method and live-verification results are in [docs/RADARR-COMPAT.md](docs/RADARR-COMPAT.md).

## Storage: max size and churn

Under **Settings → Media Management → Storage**:

- **Max release size (GB)**: releases larger than this are never auto-grabbed. You can still grab one by hand from interactive search.
- **Churn after (days)**: PPV and weekly-show files whose event is older than this are deleted to reclaim space (0 = off). Churned events are marked *not wanted* so they are not downloaded again. A preview shows what would be removed.

## Releases

- **Release**: push a tag like `v0.2.0`. CI tests it, builds a multi-arch image (`linux/amd64`, `linux/arm64`) and pushes it to `ghcr.io/<owner>/wrestlarr` as `0.2.0`, `0.2` and `latest`, then creates or updates the GitHub release with generated notes. Tags with a suffix (e.g. `v0.2.0-rc1`) are marked as pre-releases and don't move `latest`.
- **Nightly**: every morning (05:00 UTC) a `nightly-YYYYMMDD` tag is created on `main` if it has changed since the last one. It's tested, published as `:nightly` and `:nightly-YYYYMMDD`, and listed as a pre-release. The 14 most recent nightlies are kept. Run it on demand from the Actions tab.
- Pushes and pull requests to `main` only run the tests.

## Docker, volumes and permissions

| Mount | Purpose |
|---|---|
| `/config` | SQLite database (`wrestlarr.db`) and `secret.key`. **Back this up.** Without the key, saved credentials cannot be decrypted. |
| `/data` | Your media. Mount **one parent folder** containing both your download client's download directory and your wrestling library, at the **same path** in every container. |

- **Hardlinks** only work within a single filesystem. If your download folder and library are on different mounts, Wrestlarr falls back to copying and records that in the import history.
- If your download client reports paths different from what Wrestlarr sees, set a remote path mapping on the download client definition.
- The container runs as the user in `user:` (`PUID:PGID`), so file ownership matches your other apps. Ensure `/config` and `/data` are writable by that user.
- Inside Docker networks, address other services by container/service name (`http://qbittorrent:8080`).

## Configuration

Environment variables (all optional):

| Variable | Default | Purpose |
|---|---|---|
| `WRESTLARR_PORT` | `6767` | Listen port |
| `WRESTLARR_HOST` | `0.0.0.0` | Listen address |
| `WRESTLARR_CONFIG_DIR` | `/config` in Docker, `./config` otherwise | Database and key location |
| `WRESTLARR_DB_PATH` | `<config>/wrestlarr.db` | Database file |
| `WRESTLARR_SECRET_KEY` | generated `secret.key` | Secret-encryption key (overrides the file) |
| `WRESTLARR__API_KEY` | generated | Pin the API key |
| `WRESTLARR_URL_BASE` | `/` | Serve under a sub-path (e.g. `/wrestlarr`) |
| `WRESTLARR_LOG_LEVEL` | `info` | `debug` / `info` / `warn` / `error` (JSON lines on stdout) |
| `WRESTLARR_DISABLE_SCHEDULER` | unset | `1` disables scheduled tasks (testing) |
| `TZ` | `UTC` | Container timezone |

Everything else (promotions, profiles, clients, notifications, naming) is configured in the UI.

## Reverse proxy

Wrestlarr serves plain HTTP. For access outside your LAN, put it behind a TLS-terminating proxy. To serve under a sub-path, set `WRESTLARR_URL_BASE=/wrestlarr` and proxy that path to the container without stripping it. Example (nginx):

```nginx
location /wrestlarr/ {
    proxy_pass http://wrestlarr:6767;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
}
```

## Security

- Credentials and API keys for indexers, clients, external apps and notifications are **encrypted at rest** (AES-256-GCM) and **never returned** by the API: they appear as `********`, and sending the masked value back keeps the stored secret.
- Passwords are hashed with scrypt. Sessions are `httpOnly`, `SameSite=Strict` cookies. Login failures are rate-limited (10 per 15 minutes per IP).
- The REST API also accepts an API key (`X-Api-Key`, `?apikey=`, or Bearer). The Radarr-compatible `/api/v3` accepts **only** the API key.
- Removing a promotion or integration never deletes files, events, history or external items.
- Not yet audited: this project has not had an independent security review. If you expose it to the internet, use TLS and a strong password.

Please report vulnerabilities privately through GitHub's *Security → Report a vulnerability* rather than a public issue.

## Development

```bash
npm ci
npm run dev:server     # API with reload on :6767
npm run dev:web        # Vite dev server for the UI
npm test               # vitest: parser, matcher, events, pipeline, clients, compat, API, external
npm run typecheck
npm run build          # server bundle (esbuild) + web (Vite) into dist/
npm run smoke          # smoke test against a running instance (WRESTLARR_URL=...)
```

Stack: TypeScript, Node 22, Fastify 5, SQLite (`node:sqlite`, WAL), zod, React 18 + Vite, vitest, esbuild.

CI: [`.github/workflows/docker.yml`](.github/workflows/docker.yml) runs typecheck and tests, then builds and pushes the multi-arch image to `ghcr.io/nikorag/wrestlarr` (`latest` and `sha-…` on `main`; `x.y.z` and `x.y` on `vX.Y.Z` tags).

## Project layout

| Path | Contents |
|---|---|
| `server/src/core` | config, logging, encryption, SQLite wrapper |
| `server/src/parser`, `knowledge`, `matching`, `quality` | release parsing, wrestling vocabulary, matching, quality profiles |
| `server/src/metadata` | metadata providers and built-in catalogue |
| `server/src/services` | business logic (promotions, events, search, acquisition, downloads, library, external) |
| `server/src/indexers`, `downloadclients`, `external` | outbound adapters |
| `server/src/jobs` | persistent queue, handlers, scheduler |
| `server/src/api`, `compat` | REST API and Radarr-compat layer |
| `server/migrations` | SQL migrations, applied automatically at start |
| `web/` | React UI |
| `deploy/` | optional full-stack compose example |
| `docs/` | architecture, API and compatibility docs |

## What is and isn't verified

| Area | State |
|---|---|
| Parser, matcher, events, pipeline, quality, jobs, auth, API | Covered by automated tests (120) |
| End-to-end acquire → import | Tested against mock indexers/clients over real HTTP |
| Prowlarr as a Radarr app (indexer sync, update, delete) | **Verified live** against a real Prowlarr container |
| qBittorrent, SABnzbd, NZBGet, Transmission, Deluge | Mock-tested only. Not yet run against real clients (Deluge category filtering needs its Label plugin) |
| UI | Rendered and checked in headless Chromium (desktop and phone width); not exhaustively tested by hand |
| Metadata | Wikipedia PPV discovery verified live for AEW (Worlds End 19 Dec 2026 found, merged with TheSportsDB). The TheSportsDB free key returns only ~15 events per season, so Wikipedia is the PPV source. Other promotions' Wikipedia pages parse in testing but vary in layout |

Bug reports with real-world release names that mis-match are especially welcome.

## Documentation

- [Architecture, design decisions and technical risks](docs/ARCHITECTURE.md)
- [REST API](docs/API.md)
- [Radarr compatibility layer](docs/RADARR-COMPAT.md)

## License

[MIT](LICENSE)
