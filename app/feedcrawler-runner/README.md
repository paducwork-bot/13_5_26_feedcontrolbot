# FeedCrawler Runner

Local Mac/Prefect worker for FeedControl.

The cloud project is only the control plane. This runner is responsible for heavy work and does not send media files through the cloud worker:

- fetch target URLs and sent history from Cloudflare Worker
- crawl Facebook, YouTube, TikTok, Instagram, and Douyin
- send crawled media directly to the configured Telegram forum topic
- sync sent/failed delivery status, Telegram message IDs, and sent post IDs back to Cloudflare D1
- clean local media files after a run

## Setup

```bash
python3 -m pip install -r requirements.txt
cp .env.example .env
```

Fill `.env` with the Worker URL, internal API secret, Telegram bot token, group ID, and Chrome profile path.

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
per run and per-target stdout/stderr logs.

## Run One URL Without Telegram

```bash
python3 get_first_social_post.py --url <profile_or_channel_link> --no-telegram
```

Example Douyin profile crawl through Seekin:

```bash
python3 get_first_social_post.py \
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

`DATA_DIR` is local-only runtime storage. Do not point Cloudflare or D1 at this directory. Cloud stores only IDs, routing metadata, and delivery status; this runner owns downloaded media, debug artifacts, and direct Telegram uploads.

## File Layout

```text
.
├── prefect_flow.py             # Prefect orchestration and Telegram media sending
├── get_first_social_post.py    # Thin social crawler entrypoint
├── feedcrawler/
│   ├── ingestion.py            # Scan/dedupe helpers shared by platform crawlers
│   ├── paths.py
│   ├── urls.py
│   └── platforms/
│       ├── facebook.py         # Facebook profile/page/group scan and targeted crawl
│       ├── instagram.py        # Instagram story/post/reel coordinator
│       ├── instagram_posts.py
│       ├── instagram_stories.py
│       ├── youtube.py          # YouTube Shorts/video scan and targeted crawl
│       ├── tiktok.py           # TikTok video scan and targeted crawl
│       ├── threads.py          # Placeholder module for future Threads integration
│       └── douyin.py           # Douyin scan and Seekin download integration
├── tools/debug_by_chrome.py    # Local Telegram/Web debug helper
├── docs/CRAWLER_REFACTOR_PLAN.md
├── requirements.txt
└── pyproject.toml
```
