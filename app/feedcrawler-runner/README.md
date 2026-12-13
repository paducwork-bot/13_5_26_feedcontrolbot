# FeedCrawler Runner

Local Mac/Python runner for FeedControl.

For project intent, current state, domain vocabulary, and operating rules, read
the [Project OS map](../../project-os/README.md). This README is limited to runner
setup, commands, output layout, and platform-specific behavior.

The cloud project is only the control plane. This runner is responsible for heavy work and does not send media files through the cloud worker:

- fetch target URLs and sent history from Cloudflare Worker
- crawl TikTok, YouTube, Douyin and Bilibili through supported local download paths
- send crawled media directly to the configured Telegram forum topic
- sync sent/failed delivery status, Telegram message IDs, and sent post IDs back to Cloudflare D1
- clean local media files after a run

## Setup

```bash
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
test -f .env || cp .env.example .env
```

Fill `.env` with the Worker URL, internal API secret, Telegram bot token, group ID, and Chrome profile path.
Use Python 3.12+ and install `ffprobe` (FFmpeg) for required media validation.
Install `ffmpeg` as well for optional subtitle conversion to SRT.
The direct provider uses `pydantic`, `structlog`, `wreq`, and `httpx` plus a pinned,
namespaced Apache-2.0 upstream subset in `feedcrawler/_vendor/dtk`. It needs no
Savetik, Seekin, external API server, Redis, or PostgreSQL.
Inactive Facebook, Instagram and Threads modules remain in the repository.
By default, crawler Chrome sessions use the SoftwareFactory-managed profile at
`shared/chrome-profiles/feedcontrolbot` (resolved automatically via `runner_chrome_profile_dir()`
or overridden via `CHROME_PROFILE_DIR`). Do not store Chrome profiles inside this project. The
runner creates that profile directory automatically and opens Chrome when a platform crawler
needs CDP/browser access. `CHROME_PROFILE_MODE=original` keeps cookies and login sessions in
`shared/chrome-profiles/feedcontrolbot`; set `CHROME_PROFILE_MODE=copy` only when a temporary copied
profile is preferred and new logins from that crawl do not need to persist.

`ADMIN_USER_ID` belongs to the cloud project only. The runner keeps only local crawl, Cloud API, and Telegram media-sending config.

## Run Once

This sends to Telegram, retains a verified bundle (media, metadata, subtitles, extracted audio) into the local Video Warehouse (`DATA_DIR/warehouse/` by default, or `WAREHOUSE_DIR`), syncs delivery metadata, then cleans delivered staging media. Use [operations](../../project-os/operations.md) for recovery and reconciliation.

```bash
.venv/bin/python run_daily.py
```

## Unified Local Video Warehouse

All retained videos, lossless extracted audio (`audio/audio.m4a`), subtitles/ASR scripts (`transcripts/script.txt`), crawl metadata, and versioned assessments (`auto_v2.json` with bilingual `languages`/`instruction_language`/`target_language` and separated `audio_type = 'music_only'` + `music-rubric.v1`) live under one root folder (`DATA_DIR/warehouse/` by default, configurable via `WAREHOUSE_DIR`) with a local SQLite index (`warehouse.sqlite3`, including `v_speech_videos` and `v_music_only_videos` views) and relative paths only.

```bash
.venv/bin/python -m feedcrawler.warehouse status
.venv/bin/python -m feedcrawler.warehouse migrate --move
.venv/bin/python -m feedcrawler.warehouse extract-audio
.venv/bin/python -m feedcrawler.warehouse transcribe
.venv/bin/python -m feedcrawler.warehouse lyrics-sync --scope music
.venv/bin/python -m feedcrawler.warehouse repair-audio --dry-run
.venv/bin/python -m feedcrawler.warehouse classify --scope all --concurrency 4
.venv/bin/python -m feedcrawler.warehouse backfill-metrics
.venv/bin/python -m feedcrawler.warehouse publish-telegram --dry-run
.venv/bin/python -m feedcrawler.warehouse verify
.venv/bin/python -m feedcrawler.warehouse restore tiktok:<post_id> /tmp/restored
```

On Apple Silicon macOS, `mlx-whisper` (listed in `requirements.txt`) provides local offline ASR for videos with spoken audio that lack platform subtitles. `warehouse lyrics-sync` uses local `demucs` + `silero-vad` to separate vocal songs from instrumental tracks (marking instrumental videos so `app/rub-web` hides ASR hallucinations), looks up songs metadata-first with free `shazamio` fallback, fetches synced lyrics (`LRCLIB`/`syncedlyrics`/Shazam), and writes checksum-verified `lyrics_verified_<lang>.srt` + `song_match.json` without overwriting `asr_mlx_whisper.srt`.

For a debug run that crawls up to three targets at the same time:

```bash
CRAWLER_MAX_PARALLEL=3 CRAWLER_DEBUG=1 .venv/bin/python run_daily.py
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
.venv/bin/python crawl_target.py --url <profile_or_channel_link> --no-telegram
```

Example Douyin profile crawl through the direct API provider:

```bash
python3 crawl_target.py \
  --url "https://www.douyin.com/user/MS4wLjABAAAAYkvPhj2j6GDt4y9nOuV5w5mrOCxJcCVnO-kPbj3N0ktYn6TlhN7NSwAH9dbUIwHA" \
  --scan-limit 1 \
  --no-telegram
```

The entrypoint now runs a 2-step crawler pipeline:

1. scan up to 5 latest post/video URLs from the profile/channel
2. filter URLs already present in `CRAWLER_HISTORY_IDS` / `CRAWLER_CRAWLED_LINKS`, then crawl only the new targets

Chrome initializes the platform session; native signatures fetch metadata and
media downloads go directly to allowlisted CDNs. Profile discovery can retry
through the platform's own browser SDK. Douyin profiles can require login or
verification even when individual video URLs download successfully. Open the
FeedControl profile in Chrome to sign in when that occurs; a refused profile
is reported as a failure, never as an empty successful scan.

`CRAWLER_TIMEOUT_SECONDS` applies separately to each post, including all album
media. `CRAWLER_MAX_MEDIA_BYTES` defaults to 256 MiB per file. Media is validated
before promotion from `.part`; incomplete posts cannot be delivered. Douyin's
watermarked stream is excluded. GIF/HEIC output is currently rejected rather
than silently omitted from delivery. Cookies and signed CDN URLs are not written
to post metadata. `--dry-run` fetches metadata without downloading or delivery.

After media succeeds, TikTok/Douyin detail responses are checked for timed subtitle
tracks. Available tracks are saved as `subtitle_<index>_<language>.vtt` (or timed
JSON/SRT according to the API), plus a playable `.srt`, beside the video.
`subtitles.json` and the crawl marker list the current run's valid files, language,
source and failures; old unlisted sidecars are not current results. There is a
separate 20-second total subtitle budget, at most 12 tracks and 2 MiB per track.
Subtitle failure does not fail downloaded media. Sidecars remain local and are
not included in Telegram media uploads or deleted by delivered-media cleanup.
Descriptions and burned-in text are not converted into subtitles. Real TikTok
VTT tracks passed validation; eight tested Douyin videos returned no tracks, so
the supported Douyin field shapes remain unverified on a positive live sample.
The user-provided Douyin video `7710937464071933203` downloaded at 1080p and has
Chinese text burned into its frames, but no returned subtitle file or embedded
subtitle stream. No OCR or speech transcription is performed.

YouTube is active in the target allowlist. Its module downloads directly
with `yt-dlp[default]>=2026.10.26`, falling back to installed `youtube-dl` pinned
in `requirements.txt` to upstream commit `bc069d2bb40bcbc5bdfdf352ca15bf586c7792cb`.
The pin is the tested source revision, not the old PyPI release. Install the runner
requirements and system FFmpeg/ffprobe; Node is used for yt-dlp JS challenges when
available. No referral checkout or browser is needed for media downloads.

Media selection prefers the best H.264/AAC MP4 within 1080p (Shorts use width).
Each backend transfers into a fresh staging directory with a 120-second budget.
Only a merged video with audio that passes ffprobe, duration comparison when known,
and full FFmpeg decoding is promoted. Failed and dry-run outputs are excluded from
delivery. Channel discovery tries the two extractors, then retains Chrome as a
last resort for reading the first channel item.

Captions are optional local VTT/SRT sidecars, requested separately with a 30-second
budget for English, Vietnamese and the original language if metadata exposes it.
Manual and automatic captions are supported. Only valid completed tracks up to
2 MiB are retained; `subtitles.json` lists current results. Caption failure does
not fail a downloaded video. Sidecars are not embedded or sent to Telegram.
See `project-os/architecture.md` and `referral/youtube-download-comparison.md`.

## Account-pool maintenance

The account-pool runner evaluates queued manual shared links (video or profile
URLs) using Level 2 deep inspection (full profile facts, full captions, and up
to 3 sampled videos via subtitles/`mlx-whisper` ASR + keyframes/Apple Vision OCR
and multimodal LLM), sends review cards to admin private chat, and performs
lightweight periodic lifecycle checks. Autonomous keyword discovery is kept
dormant behind `ENABLE_ACCOUNT_DISCOVERY=1` (default `0` / paused), and
candidates are never approved automatically. A confirmed account `not_found`
result requires two separated observations before its legacy Link, catalog route
and pool memberships are removed; access errors remain retryable.

```bash
.venv/bin/python run_account_pools.py --max-jobs 3
```

The source launchd plist is
`launchd/com.feedcontrolbot.account-pools.plist`; installation and live health
must be verified on the development Mac before relying on it.

Explicit live smoke tests: `tools/smoke_direct_downloads.py --urls <json-array-file>
--output <fresh-data-directory>`. This tool uses a fresh Chrome profile, does not
load `.env`, and never sends Telegram. Pass `--profile-dir <path>` to use an
explicitly authorized saved profile instead. Results include full FFmpeg decoding.

## Daily Schedule

The local Mac schedule is managed by `launchd` and runs once per day at 06:00.

## Local Dashboard

```bash
python3 tools/dashboard_server.py
```

The dashboard opens on a local-only URL such as `http://127.0.0.1:8787`. It reads runner
manifests, shows sent Telegram video counts, cloud target/history counts, recent runs, and
profile status. It also includes buttons to open or close only the FeedControl Chrome profile.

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
├── run_daily.py                # Daily orchestration over pipeline stages
├── crawl_target.py             # Single social target crawl/debug entrypoint
├── feedcrawler/
│   ├── sync_cloud.py           # Cloud targets/history fetch and delivery sync helpers
│   ├── manage_crawl.py         # Crawl plan, dispatch, crawl result manifests
│   ├── delivery.py             # Telegram upload, delivery records, manifests, cleanup
│   ├── warehouse.py            # Unified local Video Warehouse (SQLite index, bundles, audio, ASR)
│   ├── music_lyrics.py         # Local vocal/instrumental filter, song match & verified lyrics sync
│   ├── video_classifier.py     # Keyframe extraction + LLM taxonomy classification & rubric grading
│   ├── warehouse_publisher.py  # Minimalist Telegram Big-Topic publisher for warehouse bundles
│   ├── archive.py              # Relative-path content-addressed archive helper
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
│       ├── douyin.py           # Douyin direct-provider entrypoint
│       └── direct_api.py       # Shared session, API, CDN and output handling
├── tools/debug_by_chrome.py    # Local Telegram/Web debug helper
├── requirements.txt
└── pyproject.toml
```
