# Wrestlarr REST API (v1)

Base: `/api/v1`. Auth: session cookie (UI) **or** API key via `X-Api-Key`, `?apikey=`, or `Authorization: Bearer`. Errors: `{ "error": { "code", "message" } }` with a matching HTTP status. Secrets are returned as `********`.

First run: `POST /auth/setup {username,password}`; afterwards `POST /auth/login`, `POST /auth/logout`, `POST /auth/password`, `GET /auth/status`. Login is rate limited (10 failures / 15 min / IP).

| Area | Endpoints |
|---|---|
| System | `GET /system/status`, `/system/health`, `/system/jobs`, `POST /system/jobs/:kind`, `GET /system/apikey`, `POST /system/apikey/regenerate`; `GET /ping` (unauthenticated) |
| Promotions | `GET/POST /promotions`, `GET /promotions/lookup?term=`, `GET/PUT/DELETE /promotions/:id`, `POST /promotions/:id/{discover,refresh,search-missing}`, `GET/PUT /promotions/:id/monitoring`, `PUT /programmes/:id` |
| Events | `GET/POST /events`, `GET/PUT /events/:id`, `POST /events/:id/{search,auto-search,grab,cancel,ignore,not-wanted,restore,retry,unlock,refresh,merge,match,import,handoff}`, `GET /events/:id/{queries,diagnose,files,history}`, `GET/POST /events/:id/links[/suggest]`, `DELETE /links/:id` |
| Views | `GET /calendar`, `/calendar/tbd`, `/dashboard`, `/wanted`, `/history`, `/search` |
| Acquisition | `GET /releases/:id`, `POST /releases/parse`, `GET/POST/PUT/DELETE /profiles`, `GET/PUT /profiles/defaults` |
| Indexers | `GET/POST/PUT/DELETE /indexers`, `POST /indexers/test`, `GET /prowlarr/{health,indexers}`, `POST /prowlarr/search` |
| Downloads | `GET/POST/PUT/DELETE /downloadclients`, `GET /downloadclients/schema`, `POST /downloadclients/test`, `GET /downloads`, `POST /downloads/:id/{pause,resume,import}`, `DELETE /downloads/:id` |
| Library | `GET/POST/PUT/DELETE /rootfolders`, `GET /library/{browse,files,unmapped}`, `POST /library/check`, `DELETE /mediafiles/:id` |
| External apps | `GET/POST/PUT/DELETE /externalapps`, `POST /externalapps/test` |
| Notifications | `GET/POST/PUT/DELETE /notifications`, `GET /notifications/schema`, `POST /notifications/:id/test` |
| Settings | `GET/PUT /settings/:key` |

`PUT /promotions/:id` accepts `monitorFrom` (`YYYY-MM-DD` or `null` for all events); `POST /promotions` takes the same field and defaults to today when omitted. Events dated before it are unmonitored (an explicit per-event `monitored: true` still wins).

The compat API under `/api/v3` is documented in [RADARR-COMPAT.md](RADARR-COMPAT.md). Versioning: breaking changes get a new `/api/v2` prefix; `v1` is additive only.
