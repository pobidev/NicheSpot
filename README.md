# NicheSpot

[![CI](https://github.com/pobidev/NicheSpot/actions/workflows/ci.yml/badge.svg)](https://github.com/pobidev/NicheSpot/actions/workflows/ci.yml)
[![Node.js 22+](https://img.shields.io/badge/node-22%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![React 18](https://img.shields.io/badge/react-18-61DAFB?logo=react&logoColor=black)](https://react.dev/)
[![SQLite WAL](https://img.shields.io/badge/sqlite-WAL-003B57?logo=sqlite&logoColor=white)](https://www.sqlite.org/)

Self-hosted social music album tracker built as a mobile-first Progressive Web App (PWA). Log listened and to-listen albums, rate releases with half-star precision, import listening history from Spotify / YouTube Music / Apple Music / Last.fm, scrobble live via a ListenBrainz-compatible API, discover albums with a multi-signal recommender, and receive Web Push notifications from friends.

---

## Architecture

```mermaid
flowchart TB
    subgraph Client["React 18 PWA (Vite + Tailwind CSS)"]
        UI["Mobile-first SPA\n(18 themes, offline SW cache, Web Push)"]
        Cache["In-memory TTL + in-flight dedup cache\n(client/src/api.js)"]
        Parsers["Client-side history parsers\n(Spotify, YT Music, Apple Music)"]
    end

    subgraph Server["Node.js 22 + Express REST API"]
        Auth["JWT Auth + Rate Limiter"]
        Routes["REST Routers\n(/auth, /albums, /friends, /profile, /push, /scrobble)"]
        Providers["Music Providers Service\n(Deezer, MusicBrainz, iTunes, Last.fm)"]
        Sync["History Sync Pipeline\n(normalization, jobTracker, providers, ListenBrainz batch)"]
        Rec["Recommender & Musical Affinity Engine"]
        Push["Web Push VAPID Service"]
    end

    subgraph Data["SQLite (better-sqlite3, WAL mode)"]
        DB[("Users, Friendships, Albums,\nUser Albums, Scrobble History,\nTracklist/Album Caches, Push Subs")]
    end

    UI --> Cache --> Routes
    Parsers --> Routes
    Routes --> Auth
    Routes --> Providers
    Routes --> Sync
    Routes --> Rec
    Routes --> Push
    Routes --> DB
    Sync --> DB
    Providers --> DB
```

---

## Key Features

- **Multi-provider album search & metadata enrichment:** Aggregates results from Deezer, MusicBrainz + Cover Art Archive, and iTunes Search with canonical title normalization, edition deduplication, and composite popularity scoring.
- **Social library & musical affinity:** Friend requests, friend profiles with fine-grained privacy controls (`show_favorites`, `show_stats`, `show_histogram`, `show_ratings`, `show_to_listen`, `show_recent_activity`), shared-taste musical affinity score, album recommendations, and live activity feed.
- **Listening history import & live scrobbling:**
  - Client-side parsers for Spotify Extended & Account Data JSON, YouTube Music Google Takeout (EN/ES), and Apple Music CSV exports.
  - Incremental Last.fm sync and optional ListenBrainz batch lookup acceleration.
  - Built-in ListenBrainz v1 compatible API (`/api/scrobble/1/*`) supporting Pano Scrobbler and Web Scrobbler (`playing_now`, `single`, `import`, read endpoints).
- **Personalized Discover engine:** Multi-signal recommendation ranking blending high-rated albums, favorites, friend taste, listening history seeds, and hidden-gem filtering.
- **PWA & Web Push:** Installable manifest, network-first service worker, 18 dark/light CSS-variable themes (FOUC-free pre-hydration), and automatic VAPID key generation persisted in SQLite.

---

## Project Structure

```text
NicheSpot/
├── client/
│   ├── public/                     # PWA manifest, service worker, icons
│   └── src/
│       ├── components/
│       │   ├── friends/            # FriendDetail view & recommendation picker
│       │   ├── profile/            # Avatar, Favorites, Theme & Privacy modals
│       │   └── ...                 # AlbumCard, AlbumDetail, BottomNav, StarRating
│       ├── context/                # AuthContext, ThemeContext (18 themes)
│       ├── hooks/                  # useCountUp
│       ├── pages/                  # Login, Search, Friends, Profile, Sync
│       └── utils/                  # historyParsers, image compression
├── server/
│   ├── src/
│   │   ├── middleware/             # JWT authentication & production secret guard
│   │   ├── routes/                 # auth, albums, friends, profile, push, scrobble
│   │   ├── services/               # musicProviders (Deezer/MB/iTunes/Last.fm)
│   │   ├── sync/                   # normalization, jobTracker, providers
│   │   ├── db.js                   # SQLite schema, WAL setup, affinity & cleanup
│   │   ├── historySync.js          # History ingestion & scrobble orchestration
│   │   ├── recommendations.js      # Personalized Discover engine
│   │   ├── search.js               # Canonicalization & ranking
│   │   └── push.js                 # VAPID management & Web Push delivery
│   └── test/                       # Node built-in test runner suites (node:test)
├── Dockerfile                      # Multi-stage non-root image with HEALTHCHECK
├── docker-compose.yml              # Self-hosted deployment stack
└── .github/workflows/              # CI (tests + build + Docker) & GHCR release
```

---

## API Overview

| Prefix | Highlights |
| --- | --- |
| `GET /api/health` | Liveness and SQLite connectivity probe |
| `/api/auth` | `POST /register`, `POST /login` (validated + rate-limited), `GET /me` |
| `/api/albums` | `/search`, `/discover`, `/feed`, `/tracklist`, `CRUD /user-albums`, `/recommend` |
| `/api/friends` | Friend list & musical affinity, requests, recommendations, notifications, user search |
| `/api/profile` | Profile & privacy settings, top-10 favorites, Last.fm sync, file import, scrobble token |
| `/api/push` | `GET /vapid-public-key`, `POST /subscribe`, `POST /unsubscribe`, `POST /test` |
| `/api/scrobble/1/*` | ListenBrainz-compatible `/validate-token`, `/submit-listens`, `/user/:username/{listens,listen-count,playing-now}` |

---

## Quickstart

### Local Development (Node.js 22+)

```bash
cp .env.example .env
# Edit .env and set a strong JWT_SECRET

npm run install:all

# Terminal 1: Express API on :3000 (auto-loads ../.env)
npm run dev:server

# Terminal 2: Vite dev server on :5173 (proxies /api -> :3000)
npm run dev:client
```

### Docker Compose (Production)

```bash
cp .env.example .env
# Set JWT_SECRET=$(openssl rand -hex 32) in .env

docker compose up -d --build
```

The production container runs as non-root user `node` (UID `1000`), serves the compiled React SPA alongside `/api/*`, persists SQLite in `/app/data/nichespot.db`, and exposes a Docker `HEALTHCHECK` against `/api/health`.

---

## Environment Variables

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `NODE_ENV` | No | `development` | Set `production` to serve `client/dist` and enforce strict `JWT_SECRET` |
| `PORT` | No | `3000` | HTTP listen port |
| `JWT_SECRET` | **Yes (prod)** | Dev fallback | Secret used to sign 30-day JWTs (fail-closed in production) |
| `DB_PATH` | No | `./data/nichespot.db` | SQLite database file path |
| `CORS_ORIGIN` | No | `*` | Comma-separated allowed CORS origins |
| `LASTFM_API_KEY` | No | — | Enables Last.fm history sync and listener count enrichment |
| `LISTENBRAINZ_TOKEN` | No | — | Free token enabling batched track-to-album resolution |
| `MUSICBRAINZ_USER_AGENT` | No | `NicheSpot/2.0 (...)` | Custom `User-Agent` header for MusicBrainz WS/2 API |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` | No | Auto-generated | Web Push VAPID keypair (auto-persisted in `app_settings`) |
| `VAPID_SUBJECT` | No | `mailto:noreply@nichespot.app` | Contact URI for Web Push services |

---

## Testing & Verification

```bash
# Run all backend unit and HTTP integration tests (isolated temporary SQLite DBs)
npm test

# Verify frontend production bundle
npm run build
```

*(Note: The application UI is authored in Spanish; API contracts, architecture, and repository documentation are maintained in English.)*
