# Architecture

## System Architecture

FeedControl is split into a cloud control plane and a local runner.

The planned account/video warehouse extends this boundary with catalog records,
evidence, review decisions, and asset references. It does not change the current
media path: crawl media stays local to the runner and uploads directly to
Telegram. See `domain-model.md`, `operations.md`, and
`specs/active/content-warehouse-v1.md` for the proposed model and its explicit
implementation status.

```mermaid
flowchart LR
    Admin["Telegram Admin Private Chat"] -->|"Admin commands & reviews"| Cloud

    subgraph ControlPlane["Cloud Control Plane"]
        Cloud["app/feedcontrol-cloud (Cloudflare Worker + D1)"]
    end

    subgraph LocalRunner["Local Runner Host"]
        Runner["app/feedcrawler-runner (Python + Chrome/CDP/yt-dlp)"]
        DataDir["Local DATA_DIR + warehouse.sqlite3"]
        RubWeb["app/rub-web (127.0.0.1:3220)"]
        Dashboard["Operator Dashboard (127.0.0.1:8787)"]
    end

    Topics["Telegram Group Forum Topics"]

    Cloud -->|"GET /api/targets, GET /api/history"| Runner
    Runner -->|"Crawl & retain local media"| DataDir
    DataDir -->|"Direct Telegram upload"| Topics
    Runner -->|"POST /api/sync (sent/failed)"| Cloud
    DataDir -->|"Read-only SQLite + media stream"| RubWeb
    DataDir -->|"Read-only status & telemetry"| Dashboard
```

Runner calls `POST /api/sync` after Telegram delivery to record sent/failed status in the cloud database; media stays local to the runner and never passes through Cloudflare Workers or D1.

## Tech Stack

### Repository

- Structure: split application under `/app` plus Project OS under `/project-os`.
- Root package manager: none currently defined.
- Root CI: GitHub Actions workflow in `.github/workflows/ci.yml` (docs check, cloud typecheck/format/tests, `rub-web` typecheck/tests/build, runner ruff/compile/tests/shell syntax).

### `app/feedcontrol-cloud`

- Runtime: Cloudflare Workers.
- Language: TypeScript.
- Framework: Hono.
- Database: Cloudflare D1.
- Package manager: npm with `package-lock.json`.
- Tooling: Wrangler, TypeScript, Prettier.
- Config files: `wrangler.toml`, `tsconfig.json`, `.prettierrc`, `.editorconfig`.

### `app/feedcrawler-runner`

- Runtime: Python 3.
- Orchestration: plain Python functions.
- Dependency files: `requirements.txt` (core/CI) and `requirements-ml.txt` (optional local ASR/vocal-separation/lyrics ML packages).
- Tool config: `pyproject.toml` for Black and Ruff settings.
- Main dependencies: OpenCV headless, Pyrogram, python-telegram-bot, TgCrypto.
- Test runner: Python `unittest`.
- External local tools: Chrome and required `ffprobe` for direct-provider media
  validation; `ffmpeg` for subtitle conversion and lossless warehouse audio extraction;
  optional `mlx-whisper` on Apple Silicon macOS for local ASR transcript generation;
  local `demucs` + `silero-vad` + `rapidfuzz` with free `shazamio`/`syncedlyrics`/LRCLIB
  in `feedcrawler/music_lyrics.py` for vocal/instrumental music filtering and verified
  lyrics alignment; `sqlite3` (stdlib) for the local `warehouse.sqlite3` index. The YouTube module
  uses `yt-dlp` with `youtube-dl` fallback for direct downloads.

### Frontend & Warehouse Web (`app/rub-web`)

- `rub-reco-v3.2` adds server-issued `decisionId` to ranked videos. `POST /api/v1/feed/next` accepts `previousDecisionId` and `planOffset`. `POST /api/v1/events/impression` records the active visible card. `POST /api/v1/events/watch` accepts optional decision and coverage data. The loopback-only inspector exposes aggregate `inspect.delivery` to Control Center. See [ADR-0014](decisions/README.md).

- Operator dashboard: the runner serves a local HTML Control Center from `tools/dashboard_server.py` + `tools/dashboard_views.py` (`127.0.0.1:8787`).
- Warehouse video feed (`app/rub-web`, adapted from Hackvideo): React 19 + Vite + Fastify 5 + Node built-in `node:sqlite`, serving the built SPA and `/api/v1/*` on `127.0.0.1:3220` (target Cloudflare Tunnel hostname `https://rub.onlydict.com`).
- [Rub iOS](../app/rub-mobile/README.md) uses an app-bound WKWebView and a local Expo module ([ADR-0015](decisions/README.md)). The visible page prepares missing HLS segments and explicit MP4 ranges for the active clip and up to five previews. Background `URLSession` transfers stage at most 32 MiB. Media GETs with `X-Rub-Background: 1` retain normal authentication checks and cannot consume an OnlyDict refresh token. The foreground imports staged objects into the quota-limited service worker disk LRU (up to 960 MiB). Local storage holds the viewer ID, up to eleven video keys, the active version, position and timestamp. Recovery requires the same viewer, a catalog lookup and a matching version within six hours.
- Per-viewer TikTok-style comments (`video_comments` and `video_comment_likes` in `rub_reco.sqlite3`, keeping `warehouse.sqlite3` read-only): `GET`/`POST /api/v1/videos/:platform/:postId/comments`, `PATCH`/`DELETE /api/v1/comments/:commentId`, and `POST /api/v1/comments/:commentId/like` (strictly scoped by `user_id`, 1-level reply threading, optional `videoTimeSec` capture, CSRF-protected, without mutating recommendation affinities; preserved on reco reset and removed by `DELETE /api/account`). Loopback-only `GET /api/internal/reco/comments` and `PATCH /api/internal/reco/comments/:commentId` let local AI/tools inspect comments enriched with video metadata, mark `aiStatus`, and post `authorRole: "ai"` replies.
- Reads `app/feedcrawler-runner/data/warehouse/warehouse.sqlite3` and Stage 7 `warehouse_linguistics.sqlite3` read-only and streams local `.mp4`, poster frames, WebVTT subtitles (auto-converting `.srt` and enforcing Simplified Chinese for Chinese tracks), and OnlyDict-aligned multi-language subtitle packs (`transcripts/sub_pack.json` via gzipped `/api/v1/media/:platform/:postId/subtitles/:index/timeline` with cached translation/gloss hydration, plus cached on-demand `/api/v1/subtitles/{translate,align,lookup}` with word-to-subtitle contextual alignment, read-only OnlyDict local dictionary SQLite fallback, and per-user synced `/api/v1/settings/subtitles` in `rub_reco.sqlite3`) with cached async path containment checks (`fs.promises.realpath`), non-blocking `WarehouseStore.getVideo()` media lookups, adaptive HTTP `206` byte-range streaming (1.5–4 MiB initial / 4–6 MiB steady chunks with 256 KiB read buffers), multi-account passkey auth (`RUB_ACCESS_TOKEN` + `RUB_ACCOUNT_<USER_ID>` -> `v2` signed `HttpOnly` `rub_session` cookie scoped per `user_id`, loopback bypassed for local dashboard), Creator Account screen (`/api/v1/creator` + horizontal swipe gesture), Personal AI Insights, Demographics & Language Proficiency / 4-Skill Focus Profiles (`GET`/`PUT /api/v1/profile/me`, `rub-reco-v3.2` live slot-modulated learning utility with `m_relief = 0`, 5-archetype two-way psychology [`hedonic_drift`, `study_aversion`, `confidence_boost`, `focus_flow`, `relief_needed`, `mood_pivot`], `learningMode: chill|balanced|focus`, dedicated `durationTier=long` listening tab, Contextual Video Cloze `slides[]`, 4-bucket circadian `viewer_time_affinities`, and decaying age-cohort/gender cold-start priors), read-only `server/reco-learning.ts` Shadow Scorer (`GET /api/internal/reco/learning-shadow` inspected on Control Center `:8787`), and Same-Origin CSRF checks on all mutating routes. No YouTube/TikTok/Douyin embeds; media stays outside the Worker and D1.

## Folder Structure

```txt
root
├── README.md
├── AGENTS.md
├── app
│   ├── feedcontrol-cloud
│   │   ├── src/{index,auth,telegram,urls,account-pools,recommendations,recommendations-parser,weak-accounts}.ts
│   │   ├── migrations
│   │   │   ├── 0001_schema.sql
│   │   │   ├── 0002_admin_interactions.sql
│   │   │   ├── 0003_delivery_status.sql
│   │   │   ├── 0004_account_pool_reviews.sql
│   │   │   ├── 0005_account_review_messages.sql
│   │   │   ├── 0006_pool_capacity_guard.sql
│   │   │   ├── 0007_account_deep_profile.sql
│   │   │   ├── 0008_recommendation_requests.sql
│   │   │   ├── 0009_recommendation_candidate_feedback.sql
│   │   │   ├── 0010_scheduled_discovery.sql
│   │   │   ├── 0011_discovery_limit_range.sql
│   │   │   ├── 0012_d1_read_optimization_indexes.sql
│   │   │   ├── 0013_weak_account_reviews.sql
│   │   │   ├── 0014_performance_indexes.sql
│   │   │   └── 0015_weak_account_video_cleanup.sql
│   │   ├── docs
│   │   ├── package.json
│   │   ├── package-lock.json
│   │   ├── tsconfig.json
│   │   ├── wrangler.toml
│   │   └── README.md
│   └── feedcrawler-runner
│       ├── feedcrawler
│       │   ├── ingestion.py
│       │   ├── sync_cloud.py
│       │   ├── manage_crawl.py
│       │   ├── delivery.py
│       │   ├── paths.py
│       │   ├── urls.py
│       │   └── platforms
│       ├── tests
│       ├── tools
│       ├── bin
│       ├── launchd
│       ├── run_daily.py
│       ├── crawl_target.py
│       ├── requirements.txt
│       ├── pyproject.toml
│       └── README.md
│   └── rub-web
│       ├── shared/{contracts,subtitle-contracts}.ts
│       ├── server/{index,server,auth,onlydict-bridge,warehouse,media,subtitles,reco,reco-store,reco-learning,reco-cloze,taxonomy}.ts
│       ├── src/{screens,components,lib,providers,styles}
│       ├── tests/{format,media,onlydict-bridge,preload,reco,reco-cloze,reco-learning,reco-v3,server,subtitles}.test.ts
│       ├── launchd/com.feedcontrolbot.rub-web.plist
│       ├── package.json
│       └── README.md
└── project-os
    ├── README.md
    ├── current-state.md
    ├── context.md
    ├── domain-model.md
    ├── operations.md
    ├── architecture.md
    ├── engineering.md
    ├── setup.md
    ├── safety.md
    ├── decisions
    │   ├── README.md
    │   └── 0001-template.md
    └── specs
        ├── active
        ├── backlog
        └── done
```

Runtime artifact folders may exist under app folders, but they are ignored by root `.gitignore` where appropriate.

## Module Boundaries

### `app/feedcontrol-cloud`

Responsibilities:

- Telegram webhook handling.
- Admin command and callback flow handling.
- Telegram topic creation/deletion through Bot API.
- URL normalization and platform detection for cloud-managed links.
- Active source enforcement: TikTok, YouTube, Douyin and Bilibili links are accepted for new active
  monitoring and returned by `/api/targets`; other existing platform rows are ignored by the
  runner target API rather than deleted automatically.
- D1 persistence for topics, links, sent history, admin state, callback tokens, and runner delivery status.
- Internal API routes used by the runner.

Should not own:

- Downloaded media files.
- Media relay between the runner and Telegram.
- Local Chrome profile management.
- Platform crawling logic.
- Runner cleanup behavior.

### Direct YouTube Flow (Active)

`ACTIVE_SOCIAL_PLATFORMS` contains TikTok, YouTube, Douyin and Bilibili. The
YouTube module is part of normal target planning and delivery.

1. Channel discovery tries yt-dlp, then youtube-dl, then the retained Chrome
   first-item scan. Direct video URLs skip channel discovery. Metadata lookup
   follows the same two-extractor order without a browser.
2. Media download tries yt-dlp, then youtube-dl on absence, process failure or
   invalid output. The installed fallback is pinned to upstream commit
   `bc069d2bb40bcbc5bdfdf352ca15bf586c7792cb`; no referral checkout is imported.
3. Each backend gets a fresh temporary directory and a 120-second transfer budget.
   Selection is H.264/AAC MP4 up to 1080p; portrait Shorts use width. FFmpeg muxes
   separate streams. Mandatory ffprobe verifies audio/video and duration when
   known, then full decoding checks the file before atomic promotion.
4. The successful backend separately requests manual/automatic captions for English,
   Vietnamese and the original language when known, with a 30-second budget.
   Completed timed VTT/SRT sidecars up to 2 MiB are retained even if a later track
   fails. `subtitles.json` lists current files and a redacted failure if any.
5. `content.txt`, `metadata.txt` and `crawl_status.json` preserve the runner output
   contract. The marker names validated media and the backend; failed/dry-run output
   is excluded from delivery. Subtitle files stay local. Signed URLs and raw
   extractor JSON are not persisted in diagnostics.

Runtime dependencies: yt-dlp with its default extras (including EJS), pinned
upstream youtube-dl, FFmpeg/ffprobe and an available JS runtime (Node is enabled
when installed). Media downloads use no third-party downloader or Chrome session.
YouTube account cookies are not imported automatically by this path.
See `referral/youtube-download-comparison.md` for the guest benchmark.

### `app/feedcrawler-runner/run_daily.py`

Responsibilities:

- Batch orchestration over the explicit runner pipeline stages.
- Per-run manifest creation under `DATA_DIR/_runs/<run_id>/`.
- Calls delivery stage for direct Telegram message/media sending, cloud delivery sync, and
  runtime media cleanup.

### `app/feedcrawler-runner/run_account_pools.py`

Responsibilities:

- Claim bounded manual `shared` account-intake jobs, collect Level 2 channel
  facts and up to 3 sampled videos (subtitles/ASR + keyframes/OCR), run
  multimodal evaluation (`account_deep_evidence.py` + `account_pools.py`), and
  write assessments as `pending_review`.
- Run lightweight periodic account lifecycle checks (`collect_light`) for
  monitored accounts; dormant keyword discovery runs only when
  `ENABLE_ACCOUNT_DISCOVERY=1`.
- Send Telegram review cards to admin private chat; only approved assessments project into pools.
- Remove confirmed `not_found` routes after separated checks while retaining
  lifecycle evidence.

### `app/feedcrawler-runner/crawl_target.py`

Responsibilities:

- Load local crawler environment.
- Validate target URLs.
- Dispatch to platform crawler modules.
- Print machine-readable output markers.

### `app/feedcrawler-runner/feedcrawler`

Responsibilities:

- Cloud target/history sync helpers in `sync_cloud.py`.
- Crawl plan creation, platform dispatch, output parsing, and crawl result manifests in
  `manage_crawl.py`.
- Telegram upload, delivery records, delivery result manifests, delivery sync, and cleanup
  helpers in `delivery.py`.
- URL helpers.
- Path/output helpers.
- Candidate ingestion and dedupe helpers.
- Platform-specific scan and crawl logic.
- TikTok/Douyin wrappers delegate to `platforms/direct_api.py`: Chrome session
  bootstrap, native signed metadata/profile APIs, browser-SDK profile fallback,
  allowlisted CDN transfer, per-post timeout and atomic output promotion.
- Required upstream components are pinned under `feedcrawler/_vendor/dtk`, with
  Apache-2.0 license and source hashes. No runtime dependency on `referral`, no
  upstream server/database/queue. See ADR-0004.
- Incomplete/dry-run direct-provider output is excluded from Telegram delivery;
  completed media filenames are recorded in the crawl marker.
- Optional TikTok/Douyin subtitle tracks are extracted outside the vendored
  parser by `platforms/subtitles.py`. After media succeeds, a separate bounded
  phase saves validated sidecars and a `subtitles.json` manifest. Sidecars are
  local artifacts, excluded from `media_files` and Telegram delivery; subtitle
  failure does not invalidate the video. No transcript generation is performed.

## Database Overview

The cloud control plane uses Cloudflare D1.

### Tables

- `Topics(topic_name, thread_id)`: Telegram forum topics and message thread IDs.
- `Links(id, profile_url, topic_name)`: monitored social links and topic routing. `topic_name` references `Topics(topic_name)` with cascade delete.
- `Sent_History(video_id, profile_url, timestamp)`: successful Telegram sends only. Failed sends are not written here so they can be retried.
- `Delivery_Status(video_id, profile_url, topic_name, thread_id, platform, post_url, status, telegram_message_ids, error, updated_at)`: latest runner delivery status for each post.
- `Accounts`, `Account_Snapshots`, `Account_Assessments`, `Account_Evidence`,
  `Account_Reviews`, `Pools`, `Pool_Memberships`, `Catalog_Routes`, `Intake_Jobs`,
  `Account_Checks` and `Account_Lifecycle_Events`: account catalog, Level 2
  profile/creator/audience/style evaluations, review, pool, manual intake and
  lifecycle records (`Discovery_Policies` remains in schema, dormant unless
  `ENABLE_ACCOUNT_DISCOVERY=1`).
- `User_Taste_Sources`, `User_Taste_Profiles`, `Recommendation_Requests`, and
  `Recommendation_Candidates`: durable user taste history (preserved across
  lifecycle link cleanup via SQLite triggers), account-balanced taste profile
  summaries (with gentle bounded negative signals from dismissed candidates),
  version-locked `/find_new` request drafts/leases, and verified or
  `partial_unverified` new-account recommendation candidates with per-candidate
  `user_action` (`pending`, `enqueued`, `dismissed`) feedback.
- `Weak_Account_Reviews`: Telegram archive-review queue for weak monitored
  accounts (4-axis audit: poor content quality, off-tone topics, erratic/weak
  editing, excessive mature-post flops — excluding normal viral/flop variance)
  with 30-day keep snooze, atomic archive projection (`archived_weak`), and
  runner local video cleanup tracking (`warehouse_cleanup_status`,
  `deleted_videos_count`).
- `Admin_State(user_id, action, payload, updated_at)`: in-progress Telegram admin flows.
- `Callback_Tokens(token, action, payload, created_at)`: callback button tokens for Telegram inline flows.

### Indexes

- `idx_links_topic_name` on `Links(topic_name)`.
- `idx_sent_history_profile_url` on `Sent_History(profile_url)`.
- `idx_callback_tokens_created_at` on `Callback_Tokens(created_at)`.
- `idx_delivery_status_status` on `Delivery_Status(status)`.
- `idx_delivery_status_profile_url` on `Delivery_Status(profile_url)`.

### Migrations

- `app/feedcontrol-cloud/migrations/0001_schema.sql`
- `app/feedcontrol-cloud/migrations/0002_admin_interactions.sql`
- `app/feedcontrol-cloud/migrations/0003_delivery_status.sql`
- `app/feedcontrol-cloud/migrations/0004_account_pool_reviews.sql`
- `app/feedcontrol-cloud/migrations/0005_account_review_messages.sql`
- `app/feedcontrol-cloud/migrations/0006_pool_capacity_guard.sql`
- `app/feedcontrol-cloud/migrations/0007_account_deep_profile.sql`
- `app/feedcontrol-cloud/migrations/0008_recommendation_requests.sql`
- `app/feedcontrol-cloud/migrations/0009_recommendation_candidate_feedback.sql`
- `app/feedcontrol-cloud/migrations/0010_scheduled_discovery.sql`
- `app/feedcontrol-cloud/migrations/0011_discovery_limit_range.sql`
- `app/feedcontrol-cloud/migrations/0012_d1_read_optimization_indexes.sql`
- `app/feedcontrol-cloud/migrations/0013_weak_account_reviews.sql`
- `app/feedcontrol-cloud/migrations/0014_performance_indexes.sql`
- `app/feedcontrol-cloud/migrations/0015_weak_account_video_cleanup.sql`

The runner does not use a managed cloud database. It stores staging crawl output under `DATA_DIR`, manages retained videos centrally in a single local Video Warehouse folder (`DATA_DIR/warehouse/` or `WAREHOUSE_DIR`) indexed by `warehouse.sqlite3` (with cached one-time schema init, 30s `busy_timeout`, read-only query mode, WAL-safe online SQLite backups under `DATA_DIR/backups/sqlite/`, and manifest replica reconciliation via `warehouse reconcile-replicas`), plus a standalone Stage 7 read-only linguistic index (`warehouse_linguistics.sqlite3` generated by `feedcrawler/script_profiler.py` / `warehouse profile-scripts` without mutating `warehouse.sqlite3` or bundle manifests).

The daily runner records Telegram receipts, local retention and cloud batch acknowledgements separately in each run directory. A later daily run resumes outstanding local and cloud work before fetching history. Local replica evidence survives manifest refresh. It does not establish that a remote message still exists.

Archive review matches unique normalized profile URLs and preserves case-sensitive native IDs. D1 commits archive decisions, link removal and cleanup eligibility together. The runner validates the entire local selection before deletion. A failed deletion leaves SQLite rows available for retry. File removal itself cannot be rolled back.

Rub-Web uses `/hls/<sha12>/master.m3u8` so relative playlists and segments share the media version. Legacy HLS paths remain available. The server rejects stale versioned paths.

## API Overview

### `POST /webhook`

Purpose: receive Telegram bot updates.

Behavior:

- Handles private-chat messages from `ADMIN_USER_ID`.
- Handles callback queries from `ADMIN_USER_ID`.
- Ignores non-admin updates.
- Returns `{ "ok": true }`.
- Sends admin command errors back to the admin as Telegram messages when caught.

### Internal Runner API

All internal API routes require `x-api-secret: <INTERNAL_API_SECRET>` or `Authorization: Bearer <INTERNAL_API_SECRET>`.

#### `GET /api/targets`

Returns active crawl targets:

```json
[
  {
    "profile_url": "https://www.tiktok.com/@example",
    "topic_name": "topic-a",
    "thread_id": 123,
    "platform": "tiktok"
  }
]
```

#### `GET /api/history`

Returns successful sent-history IDs (supports optional `?limit=<1..50000>&offset=<n>&since=<iso>` pagination/windowing; omitting parameters returns all rows for backwards compatibility):

```json
[
  "tiktok:7645379920608185607"
]
```

The inclusive `since` filter accepts ISO timestamps and SQLite UTC timestamps. Rows sort by descending timestamp and ascending video ID.

#### `GET /api/history/summary`

Returns authenticated `{ count, latest }` metadata. The dashboard needs only the count. The runner caches IDs by API origin, merges the inclusive delta and refreshes the full list after six incremental updates or a count mismatch. Older Workers returning 404 use a full fetch.

#### `POST /api/sync`

Upserts runner delivery status after direct Telegram sends (chunking D1 batches into 50 statements per batch). Successful sends are also written to sent history for deduplication. The runner sends at most 500 records per request and verifies each acknowledged count. A later failure cannot overwrite a successful delivery.

The authenticated `/api/catalog/*` routes handle manual account intake, assessment
review, pool counts, lifecycle checks, and `/api/catalog/weak-accounts/{sync,summary,cleanup/pending,cleanup/complete}`
weak-account archive reviews (`/weak_accounts` + `weak:*` private-chat callbacks).
The authenticated `/api/recommendations/*` routes handle background taste-profile
status/commit (`taste-profile/status`, `taste-profile/commit`), atomic
recommendation request leasing (`claim`, `:id/heartbeat`), and candidate persistence
plus Telegram summary notification (`:id/finish`).

```json
{
  "sent": [
    {
  "video_id": "tiktok:7645379920608185607",
  "profile_url": "https://www.tiktok.com/@example",
      "topic_name": "topic-a",
      "thread_id": 123,
      "platform": "tiktok",
      "post_url": "https://www.tiktok.com/@example/video/7645379920608185607",
      "telegram_message_ids": [1001, 1002]
    }
  ],
  "failed": [
    {
      "video_id": "tiktok:FAILED",
      "profile_url": "https://www.tiktok.com/@example",
      "topic_name": "topic-a",
      "thread_id": 123,
      "platform": "tiktok",
      "post_url": "https://www.tiktok.com/@example/video/FAILED",
      "error": "Telegram send failed"
    }
  ]
}
```

Response:

```json
{
  "ok": true,
  "sent_synced": 1,
  "failed_synced": 1
}
```

## Authentication Flow

### Telegram Admin Auth

When `WEBHOOK_SECRET` is configured, `POST /webhook` verifies the
`X-Telegram-Bot-Api-Secret-Token` header using constant-time comparison and
returns `401` on mismatch. Set `REQUIRE_WEBHOOK_SECRET=1` on deployed Workers
to fail closed if `WEBHOOK_SECRET` is omitted.

Admin commands are accepted only when:

- The Telegram message comes from a private chat (or, for review callbacks, the
  configured review group `GROUP_CHAT_ID`).
- The sender ID matches the configured `ADMIN_USER_ID`.

Non-admin updates still receive a successful webhook HTTP response, but admin actions are not executed.

### Internal API Auth

Runner-facing API routes require:

```txt
x-api-secret: <INTERNAL_API_SECRET>
Authorization: Bearer <INTERNAL_API_SECRET>
```

If the expected secret is missing or does not match, the Worker returns an unauthorized JSON error with status `401`.

### Runner Telegram Auth

The runner sends Telegram messages using development-only Telegram credentials from environment variables. It supports Bot API sending and Pyrogram/MTProto sending depending on `TELEGRAM_UPLOAD_BACKEND` and Pyrogram variables.

### Self-Hosted Warehouse Web Auth (`app/rub-web`)

When `RUB_ACCESS_TOKEN` is set in `app/rub-web/.env`, non-loopback `/api/v1/*` requests require a signed `HttpOnly; SameSite=Lax; Secure` cookie (`rub_session`, 30-day TTL via rate-limited `POST /api/auth/login`) or `X-Rub-Token` / `Authorization: Bearer` header, and media responses use `Cache-Control: private, max-age=86400`. When `RUB_SSO_MODE=dual` (or `sso_required`), `app/rub-web` also verifies cross-subdomain `.onlydict.com` Better Auth cookies against OnlyDict (`ONLYDICT_API_BASE_URL`, default `http://127.0.0.1:3100`, `https://onlydict.com`), disables subjectless loopback bypass on `/api/v1/*`, evaluates all supplied credentials simultaneously (`409 AUTH_SUBJECT_CONFLICT` on mismatch; `503` fail-closed on upstream outage), and links accounts explicitly via `POST /api/v1/auth/link-onlydict` (dedicated strict `Origin` + session-bound CSRF + live dual-session check + atomic `external_identity_links` transaction). In-app account deletion (`DELETE /api/account`, alias `DELETE /api/v1/account`) requires an authenticated subject + Same-Origin CSRF + `{ confirm: "DELETE" }`, atomically deletes user data & external links, and clears `rub_session`. Public Apple compliance endpoints serve `/.well-known/apple-app-site-association`, `/privacy`, `/terms`, and `/support`. `/api/internal/reco/*` remains strictly loopback-only. All other mutating `/api/v1/*` and `/api/auth/*` routes enforce Same-Origin CSRF checks.

## Integration Map

- Telegram Bot API: admin commands, topic management, and optional runner media sending.
- Pyrogram/MTProto: optional runner media sending backend.
- Cloudflare Worker: control-plane HTTP runtime.
- Cloudflare D1: control-plane database.
- Chrome/CDP: social crawler browser automation.
- Social platforms: TikTok, YouTube, Douyin, and Bilibili (active); Facebook, Instagram, and Threads (inactive modules).
- Local filesystem: runner `DATA_DIR`, logs, runtime browser/session data.

If this file becomes too large, future agents may extract `database.md` and `api.md`; do not create them unless the architecture content grows materially.
