# Runner Cleanup

## Status

Backlog

## Context

The runner crawler split has already happened. Platform logic lives under
`app/feedcrawler-runner/feedcrawler/platforms/`, while `crawl_target.py` is the single target
debug CLI.

Runner-specific knowledge should live in Project OS instead of an app-local docs directory.

## Current Runner Layout

```text
app/feedcrawler-runner/
├── prefect_flow.py             # Thin Prefect orchestration over runner stages
├── crawl_target.py             # Thin CLI wrapper for one profile/post crawl
├── feedcrawler/
│   ├── sync_cloud.py           # Cloud targets/history fetch and delivery sync helpers
│   ├── manage_crawl.py         # Crawl plan, dispatch, crawl result manifests
│   ├── delivery.py             # Telegram upload, delivery records, manifests, cleanup
│   ├── config.py               # Runner root and canonical DATA_DIR resolution
│   ├── ingestion.py            # Scan, normalize, post ID extraction, history dedupe
│   ├── paths.py                # Stable output folder naming and crawl markers
│   ├── urls.py                 # Social URL normalization, classification, validation
│   └── platforms/
│       ├── facebook.py
│       ├── instagram.py
│       ├── instagram_posts.py
│       ├── instagram_stories.py
│       ├── youtube.py
│       ├── tiktok.py
│       ├── threads.py
│       ├── douyin.py
│       └── douyin_captcha.py
├── tests/                      # Characterization and unit tests
├── tools/                      # Local debug utilities
├── data/                       # Only canonical runtime media/output directory
├── logs/                       # Local runner logs
└── archive/                    # Local archive/quarantine files
```

## Runtime Data Contract

`app/feedcrawler-runner/data` is the only default media/output directory for crawler runs.
All platform modules must resolve `DATA_DIR` through `feedcrawler.config.runner_data_dir()`.

Expected runtime layout:

```text
data/
├── _crawl_reports/
├── facebook/<profile>/<post_id>/
├── instagram/<profile>/<post_id>/
├── youtube/<channel>/<video_id>/
├── tiktok/<profile>/<video_id>/
├── threads/<profile>/<post_id>/
└── douyin/<profile>/<video_id>/
```

Rules:

- Do not create platform-specific sibling folders such as `data_tiktok`, `data_youtube`,
  `data_ins`, or `data_ins_stories`.
- Do not route crawled media through the cloud Worker.
- Keep `data/`, `logs/`, `.pyrogram/`, cache folders, and debug captures out of git.
- Prefer `post_output_dir()` and `failed_output_dir()` from `feedcrawler.paths` for new
  platform output.
- Keep `--output-dir` available for tests and one-off debugging, but the repo default and
  local `.env` should point to `app/feedcrawler-runner/data`.

## Remaining Cleanup

1. Finish migrating Instagram post/story Chrome process helpers to `feedcrawler/chrome.py`.
2. Extract shared DOM wait/evaluate helpers where platform behavior is identical enough.
3. Extract shared media download/file listing helpers into `feedcrawler/media.py`.
4. Migrate Instagram post/story direct writers to `post_output_dir()` everywhere.
5. Decide retention policy for `DATA_DIR/_runs/<run_id>/` manifests.
6. Keep characterization tests around scan/dedupe, output folder parsing, and Telegram
   media selection before touching shared runtime helpers.

Do not split all platform runtime helpers at once. Move one shared helper group at a time
and run focused tests after each step.
