# Current State

## Current Phase

AI-first Project OS consolidation is complete for the current repository structure.

## Current Focus

- Keep cloud as the control plane for Telegram admin commands, D1 routing data, sent history, and runner delivery status.
- Keep runner responsible for crawling, local file output, direct Telegram upload, and sent/failed delivery sync.
- Keep Project OS compact and canonical for coding agents.

## Completed

- Repository was reorganized into `app/` and `project-os/`.
- `app/feedcontrol-cloud` and `app/feedcrawler-runner` were preserved under `app/`.
- Cloud `/api/sync` accepts sent and failed delivery records.
- Cloud has `Delivery_Status` migration for runner delivery metadata.
- Runner sends media directly to Telegram and syncs delivery status back to cloud.
- Runner batch crawl can be debugged with `CRAWLER_MAX_PARALLEL` and writes per-run crawl reports under `DATA_DIR/_crawl_reports/`.
- Runner batch flow now writes stage manifests under `DATA_DIR/_runs/<run_id>/`:
  `cloud_sync.json`, `crawl_plan.json`, `crawl_results.json`, and `delivery_results.json`.
- Runner pipeline stages are split into `feedcrawler/sync_cloud.py`,
  `feedcrawler/manage_crawl.py`, and `feedcrawler/delivery.py`.
- `feedcrawler/delivery.py` owns Telegram upload, delivery manifests, cloud delivery sync,
  and delivered-media cleanup.
- Delivery cleanup deletes media paths from successfully sent items only; failed item media
  remains local for retry/debug.
- `crawl_target.py` is the single target crawl/debug CLI.
- TikTok crawling reuses one Chrome session per profile, scans the first five profile-grid posts, filters against history, and downloads fresh posts through Savetik into `DATA_DIR`.
- YouTube crawling scans the first five channel items, filters history, reuses one Chrome session for fresh items, and downloads media through `https://app.ytdown.to/en32/` into `DATA_DIR`.
- YouTube runner cleanup removed the legacy `yt-dlp` media-download path; `yt-dlp` remains only for channel scan and metadata lookup.
- Runner media/output defaults are centralized through `feedcrawler.config.runner_data_dir()` and point to `app/feedcrawler-runner/data`.
- Runner Chrome profile defaults are centralized through `feedcrawler.config.runner_chrome_profile_dir()` and point to repo-local `.chrome-profile-run`; crawler launchers auto-create the profile directory before opening Chrome, and `CHROME_PROFILE_MODE=original` persists login/session state by default.
- Runner CDP websocket handling is centralized in `feedcrawler/cdp.py` and shared by platform crawlers plus the Chrome debug tool.
- Shared Chrome process/profile helpers live in `feedcrawler/chrome.py`; Facebook, YouTube, TikTok, and Threads platform wrappers now delegate to it while keeping their existing entrypoint function names.
- Cloud admin link validation now covers the same six platforms as the runner: Facebook, YouTube, TikTok, Instagram, Threads, and Douyin.
- Runner layout/data contract and remaining cleanup are tracked in `project-os/specs/backlog/runner-cleanup.md`.
- Runner pipeline replan spec is completed under
  `project-os/specs/done/feedcrawler-pipeline-replan.md`.
- Removed app-local runner docs in favor of Project OS as the canonical knowledge location.
- Previous multi-file Project OS sections were consolidated into AI-first canonical files.
- Root `AGENTS.md` was added as the agent entry point.

## In Progress

Unknown / Not currently defined.

## Next

- Apply D1 migration `app/feedcontrol-cloud/migrations/0003_delivery_status.sql` in local and development-server databases when running cloud.
- Keep active implementation specs in `project-os/specs/active` when work requires multi-step changes.
- Update `current-state.md` after major behavior, architecture, or setup changes.

## Known Issues

- Full runner execution requires development credentials, a configured Chrome profile, Telegram access, Worker API access, and network access to external social platforms.
- Direct platform module entrypoints are legacy/debug paths; prefer `crawl_target.py` or
  `prefect_flow.py` so shared runner config is applied consistently.
- YouTube scan/metadata uses `yt-dlp`; media download uses the browser downloader flow and may break if YTDown changes its page structure.
- TikTok and Douyin flows depend on external downloader/browser behavior that can change.
- The default system `python3` may lack runner dependencies; use the configured development environment or install `app/feedcrawler-runner/requirements.txt` before live Telegram runs.

## Blockers

Unknown / Not currently defined.

## Last Updated

2026-07-21
