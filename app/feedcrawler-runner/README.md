# FeedCrawler Runner

Local Mac/Prefect worker for FeedControl.

The cloud project is only the control plane. This runner is responsible for heavy work and does not send media files through the cloud worker:

- fetch target URLs and sent history from Cloudflare Worker
- crawl Facebook, YouTube, TikTok, Instagram, Threads, and Douyin
- send crawled media directly to the configured Telegram forum topic
- sync sent/failed delivery status, Telegram message IDs, and sent post IDs back to Cloudflare D1
- clean local media files after a run

## Setup

```bash
python3 -m pip install -r requirements.txt
cp .env.example .env
```

Fill `.env` with the Worker URL, internal API secret, Telegram bot token, group ID, and Chrome profile path.
By default, crawler Chrome sessions use the repo-local `.chrome-profile-run` profile. The
runner creates that profile directory automatically and opens Chrome when a platform crawler
needs CDP/browser access. `CHROME_PROFILE_MODE=original` keeps cookies and login sessions in
`.chrome-profile-run`; set `CHROME_PROFILE_MODE=copy` only when a temporary copied profile is
preferred and new logins from that crawl do not need to persist.

`ADMIN_USER_ID` belongs to the cloud project only. The runner keeps only local crawl, Prefect, Cloud API, and Telegram media-sending config.

## Run Once

```bash
python3 prefect_flow.py
```

For a debug run that crawls up to three targets at the same time:

```bash
CRAWLER_MAX_PARALLEL=3 CRAWLER_DEBUG=1 python3 prefect_flow.py
```

Batch crawl reports are written under `DATA_DIR/_crawl_reports/`, including one JSON summary
per run and per-target stdout/stderr logs. By default, `DATA_DIR` resolves to
`app/feedcrawler-runner/data`.

Each batch run also writes stage manifests under `DATA_DIR/_runs/<run_id>/`:

- `cloud_sync.json`
- `crawl_plan.json`
- `crawl_results.json`
- `delivery_results.json`

## Run One URL Without Telegram

```bash
python3 crawl_target.py --url <profile_or_channel_link> --no-telegram
```

Example Douyin profile crawl through Seekin:

```bash
python3 crawl_target.py \
  --url "https://www.douyin.com/user/MS4wLjABAAAAYkvPhj2j6GDt4y9nOuV5w5mrOCxJcCVnO-kPbj3N0ktYn6TlhN7NSwAH9dbUIwHA" \
  --scan-limit 1 \
  --no-telegram
```

The entrypoint now runs a 2-step crawler pipeline:

1. scan up to 5 latest post/video URLs from the profile/channel
2. filter URLs already present in `CRAWLER_HISTORY_IDS` / `CRAWLER_CRAWLED_LINKS`, then crawl only the new targets

## Prefect Schedule

Use this schedule for the deployment:

```text
cron="0 6 * * *", timezone="Asia/Ho_Chi_Minh", worker pool="mac-m4-pool"
```

## Data Boundary

`DATA_DIR` is local-only runtime storage. The canonical project path is
`app/feedcrawler-runner/data`; platform crawlers should not create sibling folders such as
`data_tiktok`, `data_youtube`, `data_ins`, or `data_ins_stories`. Do not point Cloudflare
or D1 at this directory. Cloud stores only IDs, routing metadata, and delivery status; this
runner owns downloaded media, debug artifacts, and direct Telegram uploads.

Remaining runner cleanup is tracked in `project-os/specs/backlog/runner-cleanup.md`.

## File Layout

```text
.
├── prefect_flow.py             # Prefect orchestration over pipeline stages
├── crawl_target.py             # Single social target crawl/debug entrypoint
├── feedcrawler/
│   ├── sync_cloud.py           # Cloud targets/history fetch and delivery sync helpers
│   ├── manage_crawl.py         # Crawl plan, dispatch, crawl result manifests
│   ├── delivery.py             # Telegram upload, delivery records, manifests, cleanup
│   ├── ingestion.py            # Scan/dedupe helpers shared by platform crawlers
│   ├── config.py               # Runner root and canonical DATA_DIR resolution
│   ├── paths.py
│   ├── urls.py
│   └── platforms/
│       ├── facebook.py         # Facebook profile/page/group scan and targeted crawl
│       ├── instagram.py        # Instagram story/post/reel coordinator
│       ├── instagram_posts.py
│       ├── instagram_stories.py
│       ├── youtube.py          # YouTube Shorts/video scan and targeted crawl
│       ├── tiktok.py           # TikTok video scan and targeted crawl
│       ├── threads.py          # Threads scan and media download integration
│       └── douyin.py           # Douyin scan and Seekin download integration
├── tools/debug_by_chrome.py    # Local Telegram/Web debug helper
├── requirements.txt
└── pyproject.toml
```
