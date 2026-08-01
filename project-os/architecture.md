# Architecture

## System Architecture

FeedControl is split into a cloud control plane and a local runner.

```txt
Telegram admin private chat
        |
        v
app/feedcontrol-cloud
Cloudflare Worker + D1
        |
        | GET /api/targets
        | GET /api/history
        v
app/feedcrawler-runner
Python Prefect runner
        |
        v
Social platform crawler modules + Chrome/CDP/downloader helpers
        |
        v
Local DATA_DIR
        |
        | direct Telegram upload
        v
Telegram group forum topics
```

Runner also calls `POST /api/sync` after Telegram delivery to record sent/failed status in the cloud database.

```txt
app/feedcrawler-runner
        |
        | POST /api/sync
        v
app/feedcontrol-cloud
Cloudflare Worker + D1
```

## Tech Stack

### Repository

- Structure: split application under `/app` plus Project OS under `/project-os`.
- Root package manager: none currently defined.
- Root CI: Unknown / Not currently defined.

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
- Orchestration: Prefect decorators, with fallback decorators if Prefect is not installed.
- Dependency file: `requirements.txt`.
- Tool config: `pyproject.toml` for Black and Ruff settings.
- Main dependencies: Prefect, OpenCV headless, Pyrogram, python-telegram-bot, TgCrypto.
- Test runner: Python `unittest`.
- External local tools: Chrome, optional `ffprobe`, optional `yt-dlp` according to existing docs.

### Frontend

No frontend framework is currently used.

## Folder Structure

```txt
root
├── README.md
├── AGENTS.md
├── app
│   ├── feedcontrol-cloud
│   │   ├── src/index.ts
│   │   ├── migrations
│   │   │   ├── 0001_schema.sql
│   │   │   ├── 0002_admin_interactions.sql
│   │   │   └── 0003_delivery_status.sql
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
│       ├── docs
│       ├── prefect_flow.py
│       ├── crawl_target.py
│       ├── requirements.txt
│       ├── pyproject.toml
│       └── README.md
└── project-os
    ├── current-state.md
    ├── context.md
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
- URL normalization and supported-platform detection for cloud-managed links.
- D1 persistence for topics, links, sent history, admin state, callback tokens, and runner delivery status.
- Internal API routes used by the runner.

Should not own:

- Downloaded media files.
- Media relay between the runner and Telegram.
- Local Chrome profile management.
- Platform crawling logic.
- Runner cleanup behavior.

### `app/feedcrawler-runner/prefect_flow.py`

Responsibilities:

- Batch orchestration over the explicit runner pipeline stages.
- Per-run manifest creation under `DATA_DIR/_runs/<run_id>/`.
- Calls delivery stage for direct Telegram message/media sending, cloud delivery sync, and
  runtime media cleanup.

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

## Database Overview

The cloud control plane uses Cloudflare D1.

### Tables

- `Topics(topic_name, thread_id)`: Telegram forum topics and message thread IDs.
- `Links(id, profile_url, topic_name)`: monitored social links and topic routing. `topic_name` references `Topics(topic_name)` with cascade delete.
- `Sent_History(video_id, profile_url, timestamp)`: successful Telegram sends only. Failed sends are not written here so they can be retried.
- `Delivery_Status(video_id, profile_url, topic_name, thread_id, platform, post_url, status, telegram_message_ids, error, updated_at)`: latest runner delivery status for each post.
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

The runner does not use a managed database. It stores crawl output on the local filesystem under `DATA_DIR`.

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
    "profile_url": "https://www.instagram.com/example",
    "topic_name": "topic-a",
    "thread_id": 123,
    "platform": "instagram"
  }
]
```

#### `GET /api/history`

Returns successful sent-history IDs:

```json
[
  "instagram:DRLhVupEkoF"
]
```

#### `POST /api/sync`

Upserts runner delivery status after direct Telegram sends. Successful sends are also written to sent history for deduplication.

```json
{
  "sent": [
    {
      "video_id": "instagram:DRLhVupEkoF",
      "profile_url": "https://www.instagram.com/example",
      "topic_name": "topic-a",
      "thread_id": 123,
      "platform": "instagram",
      "post_url": "https://www.instagram.com/p/DRLhVupEkoF",
      "telegram_message_ids": [1001, 1002]
    }
  ],
  "failed": [
    {
      "video_id": "instagram:FAILED",
      "profile_url": "https://www.instagram.com/example",
      "topic_name": "topic-a",
      "thread_id": 123,
      "platform": "instagram",
      "post_url": "https://www.instagram.com/p/FAILED",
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

Admin commands are accepted only when:

- The Telegram message or callback query comes from a private chat.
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

No general user authentication flow is currently implemented.

## Integration Map

- Telegram Bot API: admin commands, topic management, and optional runner media sending.
- Pyrogram/MTProto: optional runner media sending backend.
- Cloudflare Worker: control-plane HTTP runtime.
- Cloudflare D1: control-plane database.
- Chrome/CDP: social crawler browser automation.
- Social platforms: Facebook, YouTube, TikTok, Instagram, Threads, and Douyin modules.
- Local filesystem: runner `DATA_DIR`, logs, runtime browser/session data.

If this file becomes too large, future agents may extract `database.md` and `api.md`; do not create them unless the architecture content grows materially.
