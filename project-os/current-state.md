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
- Some `prefect_flow.py` constants are read before `.env` is loaded; export important values before running if needed.
- `feedcontrol-cloud` admin link validation currently covers Facebook, YouTube, TikTok, and Instagram, while the runner also has Threads and Douyin modules.
- YouTube download may depend on `yt-dlp`, which is referenced in docs but not listed in `requirements.txt`.
- TikTok and Douyin flows depend on external downloader/browser behavior that can change.
- The default system `python3` may lack runner dependencies; use the configured development environment or install `app/feedcrawler-runner/requirements.txt` before live Telegram runs.

## Blockers

Unknown / Not currently defined.

## Last Updated

2026-05-31
