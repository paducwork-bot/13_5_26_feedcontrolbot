# FeedCrawler Pipeline Replan

## Status

Done

## Date

2026-06-01

## Completed

2026-06-02

## Implementation Progress

Baseline implementation completed on 2026-06-02:

- Added `crawl_target.py` as the single target crawl/debug CLI.
- Added `feedcrawler/sync_cloud.py` for cloud sync helpers and `cloud_sync.json`.
- Added `feedcrawler/manage_crawl.py` for crawl planning, crawler dispatch, output parsing,
  and `crawl_results.json`.
- Added `feedcrawler/delivery.py` for Telegram message/sync record helpers,
  live Telegram upload, `delivery_results.json`, cloud delivery sync, and media cleanup
  helpers.
- Reduced `prefect_flow.py` to thin orchestration over stage tasks and stage manifests under
  `DATA_DIR/_runs/<run_id>/`.

Follow-up moved outside this completed spec:

- Decide retention policy for `DATA_DIR/_runs/<run_id>/` manifests.

## Context

FeedCrawler already has the correct system boundary:

- Cloudflare Worker is the control plane for Telegram admin commands, topic/link routing,
  sent history, and delivery status.
- The local runner owns crawling, local `DATA_DIR` output, direct Telegram upload, and
  sent/failed delivery sync back to cloud.

Before this replan, the runner behavior was functional, but `prefect_flow.py` combined too
many responsibilities:

- fetch cloud targets/history
- group and run crawler targets
- call the single target crawler as subprocesses
- parse stdout markers and local output folders
- build Telegram messages
- upload media to Telegram
- post delivery status back to cloud
- clean local media

This makes debugging harder because a failure can happen in cloud sync, planning, platform
crawl, output parsing, Telegram delivery, cloud sync, or cleanup while the operator sees one
large batch flow.

## Problem

The runner needs a clearer pipeline so each stage can be run, inspected, and tested
independently.

The desired flow is:

1. Sync with cloud before crawling.
2. Save the synced targets/history into a local, inspectable contract file and also allow
   passing it in memory.
3. Let a crawl manager receive the cloud sync data, split targets by platform, and dispatch
   platform crawlers with:
   - a list of profile/channel links to crawl
   - a list/set of already-sent history IDs to skip
4. Let platform crawlers save output under `DATA_DIR` using the existing folder contract.
5. Let a delivery stage upload crawled content/media to Telegram, then update cloud history
   and delivery status.

## Current Assessment

- `GET /api/targets`, `GET /api/history`, and `POST /api/sync` already support the desired
  runner pipeline. No cloud API change is required for this replan.
- `feedcrawler.ingestion` already provides shared history parsing, post ID extraction, and
  candidate filtering. This should remain the central dedupe helper.
- Platform modules already expose target-style functions such as `crawl_tiktok_targets`,
  `crawl_fb_targets`, `crawl_yt_targets`, `crawl_ig_targets`, `crawl_threads_targets`, and
  `crawl_douyin_targets`.
- `crawl_target.py` is now the single target compatibility/debug entrypoint.
- `prefect_flow.py` now writes crawl reports under `DATA_DIR/_crawl_reports/` and stage
  manifests under `DATA_DIR/_runs/<run_id>/`.
- `project-os/specs/backlog/runner-cleanup.md` covers shared helper cleanup. This spec is
  separate: it focuses on runner pipeline boundaries and stage-level debugability.

## Goals

- Make the runner pipeline easier to debug by separating cloud sync, crawl planning,
  platform crawling, Telegram delivery, and cloud delivery sync.
- Keep behavior compatible with the current cloud API and Telegram delivery model.
- Keep crawled media local and send it directly from runner to Telegram.
- Keep `Sent_History` limited to successful Telegram sends.
- Rename the one-link debug entrypoint to `crawl_target.py`.
- Preserve machine-readable stdout markers during the transition.
- Add local manifest files under `DATA_DIR/_runs/<run_id>/` so each run can be inspected
  after failure.
- Make each stage callable from tests or small debug commands without requiring the full
  live pipeline.

## Non Goals

- Do not change Cloudflare D1 schema for this replan.
- Do not route crawler media through the Worker.
- Do not rewrite all platform crawlers at once.
- Do not require live social platforms, Telegram, or Cloudflare for unit tests.
- Do not put runtime manifests, logs, reports, or crawl outputs in Project OS.

## Proposed Module Layout

```text
app/feedcrawler-runner/
├── prefect_flow.py                 # Thin Prefect orchestration wrapper
├── crawl_target.py                 # Single social target crawl/debug CLI
└── feedcrawler/
    ├── sync_cloud.py               # Cloud API fetch/sync helpers and cloud sync manifests
    ├── manage_crawl.py             # Build crawl plan and dispatch platform crawlers
    ├── delivery.py                 # Telegram upload and cloud delivery sync
    ├── ingestion.py                # Existing shared scan/history/dedupe helpers
    ├── paths.py                    # Existing DATA_DIR folder/marker helpers
    ├── config.py                   # Existing runner path config
    └── platforms/
        ├── facebook.py
        ├── tiktok.py
        ├── youtube.py
        ├── instagram.py
        ├── threads.py
        └── douyin.py
```

Naming notes:

- Use `sync_cloud.py`, not `sync-cloud.py`, because Python module files should not use
  hyphens.
- Use `manage_crawl.py`, not `manage-crawl.py`, for the same reason.
- Prefer `delivery.py` over `push.py` because the stage owns both Telegram delivery and
  delivery status sync. The name also matches the existing `Delivery_Status` table.
- Use `crawl_target.py` because the file crawls one profile/channel/story/post target,
  not only the first post.

## Run Manifest Location

`DATA_DIR` means the local runner data directory resolved by
`feedcrawler.config.runner_data_dir()`.

Default location:

```text
app/feedcrawler-runner/data
```

Therefore this pipeline path:

```text
DATA_DIR/_runs/<run_id>/cloud_sync.json
```

means this concrete default path:

```text
app/feedcrawler-runner/data/_runs/<run_id>/cloud_sync.json
```

If `DATA_DIR` is overridden in `.env` or the environment, the `_runs/<run_id>/` folder is
created inside that configured directory instead. Runtime manifests remain local runner
artifacts and must not be committed or copied into Project OS.

## Target Pipeline

```text
prefect_flow.py
    |
    v
feedcrawler.sync_cloud.fetch_cloud_snapshot()
    |
    | writes app/feedcrawler-runner/data/_runs/<run_id>/cloud_sync.json by default
    v
feedcrawler.manage_crawl.build_crawl_plan()
    |
    | writes app/feedcrawler-runner/data/_runs/<run_id>/crawl_plan.json by default
    v
feedcrawler.manage_crawl.execute_crawl_plan()
    |
    | dispatches feedcrawler/platforms/*.py
    | writes app/feedcrawler-runner/data/_runs/<run_id>/crawl_results.json by default
    v
feedcrawler.delivery.deliver_crawl_results()
    |
    | uploads media directly to Telegram
    | calls POST /api/sync
    | writes app/feedcrawler-runner/data/_runs/<run_id>/delivery_results.json by default
    v
optional cleanup of delivered local media
```

## Stage Contracts

### `cloud_sync.json`

Purpose: stable local snapshot of what cloud returned before the crawl starts.

```json
{
  "schema_version": 1,
  "run_id": "20260601_120000",
  "fetched_at": "2026-06-01T12:00:00+07:00",
  "targets": [
    {
      "profile_url": "https://www.tiktok.com/@example",
      "topic_name": "topic-a",
      "thread_id": 123,
      "platform": "tiktok"
    }
  ],
  "history_ids": ["tiktok:7645379920608185607"]
}
```

Rules:

- JSON is the canonical contract because it is machine-readable and easy to test.
- A small `cloud_sync.txt` summary may be written for humans, but code should read JSON.
- No secret values should be written into this manifest.

### `crawl_plan.json`

Purpose: normalized plan created from cloud sync data before any platform crawler runs.

```json
{
  "schema_version": 1,
  "run_id": "20260601_120000",
  "created_at": "2026-06-01T12:00:01+07:00",
  "history_count": 1,
  "platforms": {
    "tiktok": [
      {
        "profile_url": "https://www.tiktok.com/@example",
        "topic_name": "topic-a",
        "thread_id": 123,
        "platform": "tiktok"
      }
    ]
  },
  "unsupported_targets": []
}
```

Rules:

- Platform grouping happens in `manage_crawl.py`.
- Unsupported targets are recorded and skipped, not silently lost.
- Existing `history_ids` remain available to every platform dispatch call.

### `crawl_results.json`

Purpose: result of platform crawling and local output parsing.

```json
{
  "schema_version": 1,
  "run_id": "20260601_120000",
  "finished_at": "2026-06-01T12:03:00+07:00",
  "items": [
    {
      "video_id": "tiktok:7645379920608185607",
      "profile_url": "https://www.tiktok.com/@example",
      "topic_name": "topic-a",
      "thread_id": 123,
      "platform": "tiktok",
      "post_url": "https://www.tiktok.com/@example/video/7645379920608185607",
      "output_dir": "app/feedcrawler-runner/data/tiktok/example/7645379920608185607",
      "media_paths": [
        "app/feedcrawler-runner/data/tiktok/example/7645379920608185607/video.mp4"
      ],
      "content": "caption text"
    }
  ],
  "records": []
}
```

Rules:

- Platform modules still write `content.txt`, `metadata.txt`, media files, and
  `crawl_status.json` under `DATA_DIR/<platform>/<profile>/<post_id>/`.
- `manage_crawl.py` converts those folders into item records for delivery.
- Failed scans/crawls are recorded in `records` with enough context for debugging.
- Existing stdout markers should continue working until direct Python return objects fully
  replace subprocess parsing.

### `delivery_results.json`

Purpose: final delivery result after Telegram upload and cloud sync.

```json
{
  "schema_version": 1,
  "run_id": "20260601_120000",
  "finished_at": "2026-06-01T12:04:00+07:00",
  "sent": [
    {
      "video_id": "tiktok:7645379920608185607",
      "profile_url": "https://www.tiktok.com/@example",
      "topic_name": "topic-a",
      "thread_id": 123,
      "platform": "tiktok",
      "post_url": "https://www.tiktok.com/@example/video/7645379920608185607",
      "status": "sent",
      "telegram_message_ids": [1001]
    }
  ],
  "failed": []
}
```

Rules:

- The delivery stage sends media directly to Telegram.
- Baseline implementation keeps the live Telegram upload backend in `prefect_flow.py` while
  `delivery.py` owns delivery records, result manifests, cloud delivery sync, and cleanup
  helpers.
- Only successful sends become `Sent_History` records, through existing cloud behavior.
- Failed sends are written to `Delivery_Status` and remain eligible for retry.

## Proposed Public Functions

### `feedcrawler.sync_cloud`

- `fetch_cloud_snapshot() -> dict`
- `write_cloud_snapshot(snapshot: dict, run_dir: Path) -> Path`
- `load_cloud_snapshot(path: Path) -> dict`
- `sync_delivery_status(sent: list[dict], failed: list[dict]) -> dict`

### `feedcrawler.manage_crawl`

- `build_crawl_plan(snapshot: dict) -> dict`
- `write_crawl_plan(plan: dict, run_dir: Path) -> Path`
- `execute_crawl_plan(plan: dict, history_ids: set[str], run_dir: Path) -> dict`
- `load_crawled_items(crawl_results_path: Path) -> list[dict]`

### `feedcrawler.delivery`

- `build_telegram_message(item: dict) -> str`
- `deliver_crawl_results(crawl_results: dict) -> dict`
- `write_delivery_results(result: dict, run_dir: Path) -> Path`
- `cleanup_delivered_media(result: dict) -> dict`

## Debug Commands

Exact command names can change during implementation, but the target debugging shape is:

```bash
cd app/feedcrawler-runner

python3 -m feedcrawler.sync_cloud \
  --output data/_runs/manual/cloud_sync.json

python3 -m feedcrawler.manage_crawl \
  --sync-file data/_runs/manual/cloud_sync.json \
  --plan-only

python3 -m feedcrawler.manage_crawl \
  --sync-file data/_runs/manual/cloud_sync.json \
  --platform tiktok

python3 -m feedcrawler.delivery \
  --crawl-results data/_runs/manual/crawl_results.json \
  --dry-run
```

In these examples, `data/_runs/manual/...` is relative to `app/feedcrawler-runner`, so the
full default folder is `app/feedcrawler-runner/data/_runs/manual/`.

## Implementation Plan

### Phase 1 - Contracts and Cloud Sync Extraction

Status: Completed on 2026-06-02.

- Add `feedcrawler/sync_cloud.py`.
- Move cloud API request helpers out of `prefect_flow.py` without changing endpoint shape.
- Write `cloud_sync.json` under `DATA_DIR/_runs/<run_id>/`, which defaults to
  `app/feedcrawler-runner/data/_runs/<run_id>/cloud_sync.json`.
- Add unit tests for cloud snapshot shape and manifest load/write behavior.
- Keep `prefect_flow.py` behavior unchanged except calling the extracted helper.

### Phase 2 - Rename Single Target CLI

Status: Completed on 2026-06-02.

- Add `crawl_target.py` for the single target crawl/debug behavior.
- Update `prefect_flow.py` subprocess calls to use `crawl_target.py`.

### Phase 3 - Crawl Manager

Status: Completed on 2026-06-02.

- Add `feedcrawler/manage_crawl.py`.
- Build `crawl_plan.json` from cloud sync data.
- Group targets by platform and preserve topic/thread routing.
- Dispatch existing platform crawlers through the current compatibility path first.
- Write `crawl_results.json`.
- Add unit tests for platform grouping, unsupported target handling, and history handoff.

### Phase 4 - Delivery Extraction

Status: Completed on 2026-06-02.

- Add `feedcrawler/delivery.py`.
- Move Telegram message/media helpers and delivery sync helpers out of `prefect_flow.py`.
- Write `delivery_results.json`.
- Keep direct Telegram upload in the runner.
- Keep `POST /api/sync` payload compatible with current cloud code.
- Add unit tests for message building, delivery record generation, and cleanup selection.

### Phase 5 - Thin Prefect Flow and Docs

Status: Completed on 2026-06-02.

- Reduce `prefect_flow.py` to orchestration:
  1. configure logging
  2. create `run_id` and `run_dir`
  3. fetch/write cloud snapshot
  4. build/write crawl plan
  5. execute/write crawl results
  6. deliver/write delivery results
  7. cleanup delivered media
- Update runner README and Project OS architecture/current state.
- Keep `project-os/specs/backlog/runner-cleanup.md` focused on shared crawler helper cleanup.

## Acceptance Criteria

- `python3 -m unittest discover -s tests` passes from `app/feedcrawler-runner`.
- New one-link debug command works:

```bash
python3 crawl_target.py --url <profile_or_channel_link> --no-telegram
```

- Existing batch command still works:

```bash
python3 prefect_flow.py
```

- Each full run writes stage manifests under `DATA_DIR/_runs/<run_id>/`; with default
  config this is `app/feedcrawler-runner/data/_runs/<run_id>/`.
- A developer can rerun or inspect each stage without needing to rerun the previous stage.
- No crawler media, screenshots, debug HTML, or runtime manifests are written into
  Project OS.
- No cloud API, D1 schema, or Telegram delivery boundary changes are introduced.
- Failed Telegram sends are synced to `Delivery_Status` but not to `Sent_History`.
- Delivery cleanup deletes media from successfully sent records only; failed delivery media
  remains local for retry/debug.
- Platform crawlers receive history IDs before crawling and skip already-sent posts.

## Risks

- Platform modules still rely on module-level globals and `argparse`-style config. The first
  implementation should wrap this behavior instead of rewriting every platform module.
- Parallel crawling requires careful Chrome debug port allocation. Existing
  `CRAWLER_MAX_PARALLEL` behavior should be preserved.
- Stdout parsing is brittle. The first implementation should keep it for compatibility, then
  gradually replace it with direct return objects where platform modules already support them.
- Cleanup must not delete manifests or debug reports. It should target delivered media files
  only.

## Open Questions

- Should `DATA_DIR/_runs/<run_id>/` retain all manifests forever, or should a later cleanup
  policy keep only the latest N runs?
- Should `delivery.py` support a `--sync-only` mode for retrying cloud sync after Telegram
  succeeded but cloud sync failed?
- Should failed crawl records be synced to cloud, or remain local-only until Telegram delivery
  is attempted?
- Should platform modules eventually expose a uniform batch API such as
  `crawl_profiles(targets: list[dict], history_ids: set[str], run_dir: Path) -> dict`?

## Related Files

- `app/feedcrawler-runner/prefect_flow.py`
- `app/feedcrawler-runner/crawl_target.py`
- `app/feedcrawler-runner/feedcrawler/ingestion.py`
- `app/feedcrawler-runner/feedcrawler/paths.py`
- `app/feedcrawler-runner/feedcrawler/platforms/`
- `app/feedcontrol-cloud/src/index.ts`
- `project-os/specs/backlog/runner-cleanup.md`
