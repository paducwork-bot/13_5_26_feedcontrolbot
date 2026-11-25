# Historical state snapshot

Captured 2026-11-24 before the documentation audit. Historical claims are not
current operational truth. Relative paths in the preserved text refer to the
repository root or the former project-os location. Read
[Current state](../../project-os/current-state.md) for the live summary.

---

# Current State

## Current Phase

Development documentation and validation baseline are current for the existing repository
structure.

## Current Focus

- Active crawling and delivery support TikTok and Douyin through direct API/CDN.
- Keep cloud as the control plane for Telegram admin commands, D1 routing data, sent history, and runner delivery status.
- Keep runner responsible for crawling, local file output, direct Telegram upload, and sent/failed delivery sync.
- Keep Project OS compact and canonical for coding agents.
- Standardize the reading route through `project-os/README.md`; use
  `domain-model.md` and `operations.md` for the planned account/video warehouse
  without treating it as implemented runtime behavior.

## Completed

- Account-pool research is isolated under `experiments/account-pools/`.
  A metadata-only pilot read five TikTok profiles and 25 distinct posts;
  proposed labels remain pending content review. GitHub approaches and the
  proposed evaluation workflow are in that folder's `research-notes.md`.
  Local observations/reports are Git-ignored under its `data/` directory.
  The 2026-11-24 revision uses English normalized data fields and values,
  preserves original source text, and adds manual consistency judgments and
  recent-post metrics for the same five accounts. The catalog now has 315
  unique topic IDs including four personal-content topics. Labels remain
  provisional; media and spoken language have not been verified.
  No account classifier, discovery scheduler, or archive automation is active.
- Completed a YouTube download evaluation on three 127-156 second
  videos and three actual Shorts (39-93 seconds). youtube-dl and yt-dlp each
  passed 6/6 in two media passes. YouTube now uses yt-dlp directly with youtube-dl
  fallback, optional local caption sidecars, staged output, and media validation.
  YouTube remains inactive in the normal target allowlist. See
  `referral/youtube-download-comparison.md` and the completed comparison spec.
- Completed source research for inactive Facebook, Instagram, and Threads
  support. The comparison covers profile discovery, photos, videos, carousels,
  text/metadata, cookies versus API tokens, and current library maintenance.
  No runtime allowlist or crawler behavior changed. See
  `referral/facebook-instagram-threads-research.md`.
- TikTok/Douyin direct downloads now save optional timed subtitle sidecars after
  media succeeds, with a separate 20-second budget and a `subtitles.json`
  manifest. TikTok VTT/SRT downloads are live-verified; eight Douyin detail
  responses returned no tracks, so positive Douyin subtitle access remains
  unverified. Sidecars are local only and do not change Telegram delivery.
- Replaced TikTok Savetik and Douyin Seekin implementations with the shared
  runner-local `platforms/direct_api.py` provider. Cloud and runner source
  allowlists now accept TikTok and Douyin; the remote Worker has not been deployed
  as part of this change. Required upstream core is pinned/vendored with license
  and provenance. Media validation requires ffprobe; failed/partial output is
  excluded from delivery. See ADR-0004 and the direct-download spec.
- TikTok timeout is now per video (`CRAWLER_TIMEOUT_SECONDS`, default 180 seconds),
  with no overall profile deadline. A timed-out video is recorded and the next video
  receives a fresh budget. Runner preserves reported output on nonzero crawler exits;
  HTTP media downloads use `.part` files until complete.
- Recovery on 2026-10-18 completed both previously timed-out TikTok profiles
  (`uehli25`, `yabo1382twm`): 10 missing posts sent to Telegram, no delivery failures,
  and all 10 confirmed in cloud sent history. Manifests are under runner
  `data/_runs/20261018_114944_timeout_recovery/`.

- Repository was reorganized into `app/` and `project-os/`.
- `app/feedcontrol-cloud` and `app/feedcrawler-runner` were preserved under `app/`.
- Cloud control plane remains a single Hono Worker entry point at
  `app/feedcontrol-cloud/src/index.ts`.
- Cloud `/api/sync` accepts sent and failed delivery records.
- Cloud has `Delivery_Status` migration for runner delivery metadata.
- Runner sends media directly to Telegram and syncs delivery status back to cloud.
- Runner batch crawl can be debugged with `CRAWLER_MAX_PARALLEL` and writes per-run crawl reports under `DATA_DIR/_crawl_reports/`.
- Runner batch flow now writes stage manifests under `DATA_DIR/_runs/<run_id>/`:
  `cloud_sync.json`, `crawl_plan.json`, `crawl_results.json`, and `delivery_results.json`.
- Runner pipeline stages are split into `feedcrawler/sync_cloud.py`,
  `feedcrawler/manage_crawl.py`, and `feedcrawler/delivery.py`.
- Daily runner orchestration now lives in `app/feedcrawler-runner/run_daily.py` with plain
  Python functions and no external orchestration dependency.
- `feedcrawler/delivery.py` owns Telegram upload, delivery manifests, cloud delivery sync,
  and delivered-media cleanup.
- Delivery cleanup deletes media paths from successfully sent items only; failed item media
  remains local for retry/debug.
- `crawl_target.py` is the single target crawl/debug CLI.
- TikTok/Douyin reuse one Chrome session per target, scan profile APIs, filter
  history and download fresh media directly from platform CDNs into `DATA_DIR`.
- TikTok post detail extraction now writes engagement stats into `metadata.txt` when available:
  views, likes, comments, shares, and saves. A one-post debug run on
  `https://www.tiktok.com/@ai.so.easy/video/7677203884263230741` successfully captured
  those fields.
- TikTok video crawls that finish without a downloaded media file are marked
  `failed_download` and get a local `debug.json`; delivery preflight now refuses to send
  TikTok text-only posts and records them as failed instead of sent.
- The inactive YouTube module scans up to five channel items by default, filters
  history, and downloads media directly with yt-dlp, falling back to youtube-dl.
  It requests the best available rendition up to 1080p, validates media, and then
  attempts optional local caption sidecars without failing a valid video.
- Runner media/output defaults are centralized through `feedcrawler.config.runner_data_dir()` and point to `app/feedcrawler-runner/data`.
- Runner Chrome profile defaults are centralized through `feedcrawler.config.runner_chrome_profile_dir()` and point to runner-local `.chrome-feedcontrol-profile`; crawler launchers auto-create the profile directory before opening Chrome, and `CHROME_PROFILE_MODE=original` persists login/session state by default.
- A fresh FeedControl Chrome profile has been initialized locally under
  `app/feedcrawler-runner/.chrome-feedcontrol-profile` for persistent crawler login/session
  state. It was created from a clean structure only, not copied from another project.
- Runner CDP websocket handling is centralized in `feedcrawler/cdp.py` and shared by platform crawlers plus the Chrome debug tool.
- Shared Chrome process/profile helpers live in `feedcrawler/chrome.py`; Facebook, YouTube, TikTok, and Threads platform wrappers now delegate to it while keeping their existing entrypoint function names.
- Runner currently has tracked tests for config, URL helpers, path helpers, ingestion/history
  logic, pipeline replan helpers, Telegram message building, TikTok profile filtering,
  Threads local-data dedupe, and YouTube helpers.
- Cloud admin link validation and runner target planning activate TikTok and
  Douyin. Facebook, YouTube, Instagram and Threads remain inactive.
- Telegram message formatting now compacts blank content lines before sending captions.
- Local macOS `launchd` schedule is installed for the runner:
  `com.feedcontrolbot.runner` runs daily at 06:00 local Mac time through
  `/bin/zsh app/feedcrawler-runner/bin/run_daily_launchd.sh`. The job is launched through
  `/bin/zsh` because macOS blocked direct `posix_spawn` of the external-volume shell script
  with `Operation not permitted` on 2026-10-10.
- LaunchAgent execution is installed through
  `~/Library/Application Support/FeedControlBot/run_daily_launchd.sh`, while the wrapper
  uses the runner-local `.venv/bin/python` and writes launchd logs under
  `~/Library/Application Support/FeedControlBot/logs/` to avoid macOS external-volume
  background-write restrictions.
- A makeup run on 2026-10-10 wrote manifests under
  `app/feedcrawler-runner/data/_runs/20261010_204924`: crawl found 8 sendable TikTok items,
  manual delivery from that manifest sent 8 items, synced 8 records to cloud, and cleaned
  8 delivered media files.
- Local runner dashboard lives at `app/feedcrawler-runner/tools/dashboard_server.py`; it
  shows Telegram delivery counts from manifests, cloud target/history counts, recent runs,
  and FeedControl Chrome profile controls.
- Runner layout/data contract and remaining cleanup are tracked in `project-os/specs/backlog/runner-cleanup.md`.
- TikTok message/stat improvements are tracked in
  `project-os/specs/backlog/tiktok-message-metrics.md`; baseline extraction and Telegram
  message formatting are implemented, with broader real-post verification still useful.
- Runner pipeline replan spec is completed under
  `project-os/specs/done/feedcrawler-pipeline-replan.md`.
- Removed app-local runner docs in favor of Project OS as the canonical knowledge location.
- Previous multi-file Project OS sections were consolidated into AI-first canonical files.
- Root `AGENTS.md` was added as the agent entry point.

## Latest Validation

2026-11-22: direct YouTube replacement validated: 85 runner tests passed,
targeted Black/Ruff/compile checks and git diff checks passed. yt-dlp is primary; youtube-dl is pinned to tested upstream commit
`bc069d2bb40bcbc5bdfdf352ca15bf586c7792cb`. Each media attempt has isolated staging,
a 120-second transfer budget and mandatory ffprobe/full-decode validation.
Caption retrieval has a separate 30-second budget and preserves media success.
The normal source allowlist still contains only TikTok and Douyin.
Three live local runs passed mandatory full decoding: a 1920x1080 regular video
used automatic youtube-dl fallback after yt-dlp returned HTTP 403; a 1080x1920
Short used yt-dlp; the same Short used youtube-dl after an injected primary
failure. Both Short runs saved English VTT. yt-dlp reported Vietnamese HTTP 429;
valid media and English captions survived. Initial youtube-dl warnings were
suppressed; warning-level caption failures are now recorded (unit-verified)
rather than misreported as absent captions. These are three runs on two videos.
Evidence: runner `data/_validation/20261122_youtube_direct/results.json`.

Historical guest benchmark: youtube-dl and yt-dlp each passed 6/6 media trials
in two passes. Controlled regular/Shorts mean completion times were 2.15s/4.10s
and 7.44s/3.15s respectively. English captions were obtained; some subtitle
requests returned HTTP 429. Timings exclude caption retrieval and full decoding.
The old browser downloader failed 6/6 and has been removed. No universal speed
ranking is claimed. Evidence: runner `data/_benchmarks/20261122_youtube_compare/`.

2026-11-22: user-provided Douyin short link `https://v.douyin.com/19tosohaLNk/`
resolved to video `7710937464071933203`. Download passed full decoding:
1920x1080 H.264/AAC, 281.612 seconds, 62,319,744 bytes. Per-post processing took
70.591 seconds; browser plus full validation took 87.813 seconds. Both the runner
and a separate detail lookup returned no subtitle tracks. The MP4 has no subtitle
stream; an extracted frame confirms Chinese text burned into the picture.
No separate SRT/VTT was obtained and no OCR/ASR was performed. This brings the
Douyin discovery sample to eight videos with no returned tracks, not proof of
platform-wide absence. Evidence:
`app/feedcrawler-runner/data/_validation/20261122_douyin_user_link/report.md`.

2026-11-22: YouTube implementation replaced its browser/web downloader with
direct yt-dlp media transfer and youtube-dl fallback. YouTube remains inactive in
URL validation and target planning. See `architecture.md` and
`referral/youtube-download-comparison.md` for the current flow and experiment
notes.

2026-11-22: subtitle discovery checked three TikTok and seven Douyin videos.
Two TikTok videos yielded three real tracks: translated Vietnamese (15 cues),
automatic Simplified Chinese (12 cues), and automatic Vietnamese (25 cues).
The active provider downloaded VTT and SRT sidecars; ffprobe parsed all three
SRTs and full ffmpeg decode passed for both TikTok videos plus a Douyin regression
video. The Douyin samples returned no downloadable subtitle tracks. Runtime
evidence: `app/feedcrawler-runner/data/_validation/20261122_shortvideo_subtitles/`.

2026-11-22: after operator login and browser restart, saved-profile tests passed
for one TikTok video, one Douyin video, and three metadata lookups from each
platform's profile. The previously refused Douyin profile now works. Bilibili
confirmed a live non-VIP login: two videos downloaded at 1080x1920 and 1920x1080,
with 44-cue AI Chinese and 136-cue Simplified Chinese subtitle tracks saved as
JSON/SRT. Both final MP4 files passed full decoding; ffprobe parsed both SRTs.
Explicit 4K/high-bitrate requests were downgraded by the API to ordinary 1080p.
One CDN connection failed; verified HTTP range requests recovered the second
video at the same quality. Bilibili remains experimental, not active in the
runner. Evidence: `app/feedcrawler-runner/data/_validation/20261122_authenticated/`.

2026-11-22: isolated Bilibili API/CDN experiment downloaded and fully decoded
three public video samples without account login (first part only for the
multi-part sample). Two succeeded initially; the third hit a 180-second CDN
timeout on an 84.5 MB file, then passed with a 640x360 rendition. Two player
responses required login for subtitles and exposed no tracks; no real subtitle
file was downloaded in that guest experiment. Authenticated access was tested
subsequently and passed as described above.
Bilibili remains inactive in FeedControl. Harness: `referral/smoke_bilibili.py`;
runtime evidence: `app/feedcrawler-runner/data/_validation/20261122_bilibili/`.

2026-11-22: runner unittest suite passed (63 tests); targeted Ruff for the new
provider/tools/tests passed; cloud `npm run typecheck` and `npm run format:check`
passed. Replacement spec: `project-os/specs/done/direct-tiktok-douyin.md`.

2026-11-22: replacement provider live download checks passed for three Douyin
videos (3.421s, 4.417s, 3.575s per post) and one TikTok video (0.657s), excluding
browser setup. All four passed ffprobe and full ffmpeg decoding. TikTok profile
discovery plus three metadata lookups also passed. The tested Douyin profile was
denied in both a fresh guest session and a copy of the runner's saved profile,
including browser-SDK retry. Subsequent operator login resolved this profile
failure, as recorded above. Video URLs were independently verified. Artifacts:
`app/feedcrawler-runner/data/_validation/20261122_direct_api/`.

2026-11-22: isolated five-video TikTok comparison completed. Existing Savetik
flow produced 0/5 files (199.823 seconds total); upstream API/CDN component
prototype produced 5/5 files (3.989 seconds total, excluding session setup), all
passing ffprobe and full ffmpeg decoding. This is not a full upstream deployment
or a paired successful-download speedup measurement. FeedControl's active
provider was unchanged at that benchmark stage; it was replaced afterward as
described above. Historical harness: `referral/benchmark_tiktok.py`; runtime
report: `app/feedcrawler-runner/data/_benchmarks/20261122_tiktok_compare/run02/report.md`.

2026-10-18: runner `.venv/bin/python -m unittest discover -s tests` passed (52 tests),
including per-video timeout continuation, download timeout propagation, interrupted-file
safety, and preservation of partial crawler results.

Last run on 2026-10-09:

- `cd app/feedcontrol-cloud && npm run typecheck` passed.
- `cd app/feedcontrol-cloud && npm run format:check` passed.
- `cd app/feedcrawler-runner && python3 -m unittest discover -s tests` passed:
  48 tests.
- `plutil -lint app/feedcrawler-runner/launchd/com.feedcontrolbot.runner.plist` passed after
  changing LaunchAgent execution to `/bin/zsh`.
- `cd app/feedcrawler-runner && .venv/bin/python -m unittest discover -s tests` passed:
  48 tests.

## In Progress

- Proposed Content Warehouse v1 is documented in
  `project-os/specs/active/content-warehouse-v1.md`. No catalog schema, review
  queue, account pool projection, or server media archive is implemented yet.

## Next

- If YouTube activation is requested, validate the direct yt-dlp path and its
  youtube-dl fallback against the intended account/profile and media policy.
  Activation was not part of the benchmark.
- Monitor the saved TikTok/Douyin login sessions; the previously refused Douyin
  profile passed discovery and three metadata lookups after operator login.
- Deploy the updated Worker to the development server when requested, so its
  remote allowlist accepts Douyin as the local source does.
- Apply D1 migration `app/feedcontrol-cloud/migrations/0003_delivery_status.sql` in local and development-server databases when running cloud.
- Continue backlog cleanup in `project-os/specs/backlog/runner-cleanup.md`:
  Instagram Chrome helper migration, shared DOM/media helper extraction, Instagram output
  path migration, and `_runs/<run_id>/` retention policy.
- Verify TikTok engagement stats across more real posts and keep selectors updated if TikTok
  changes page data.
- Monitor the first scheduled `launchd` run and inspect
  `app/feedcrawler-runner/logs/feedcrawler-launchd.log`.
- Remove tracked runtime/test artifact `app/feedcrawler-runner/tests/__pycache__/test_youtube.cpython-314.pyc` in a cleanup change.
- Keep active implementation specs in `project-os/specs/active` when work requires multi-step changes.
- Update `current-state.md` after major behavior, architecture, or setup changes.

## Known Issues

- Full runner execution requires development credentials, a configured Chrome profile, Telegram access, Worker API access, and network access to external social platforms.
- Direct platform module entrypoints are legacy/debug paths; prefer `crawl_target.py` or
  `run_daily.py` so shared runner config is applied consistently.
- YouTube is inactive. Direct yt-dlp download is primary and youtube-dl is the
  fallback; install both dependencies before activating the target allowlist.
- TikTok/Douyin depend on platform signatures and browser sessions that can change.
- Douyin profile discovery was refused as a guest and passed after operator login
  in the saved runner profile. Keep that session valid; a failed profile API
  must not be interpreted as no new posts.
- The default system `python3` may lack runner dependencies; use the configured development environment or install `app/feedcrawler-runner/requirements.txt` before live Telegram runs.
- Runtime/secret files may exist locally for development (`.dev.vars`, `.env`, Pyrogram
  session, logs, archive database), but they are not tracked by Git and should not be read,
  printed, or committed.
- `.chrome-feedcontrol-profile/` contains browser login/session databases after Chrome
  initialization and must remain ignored.
- A compiled Python cache file is currently tracked under runner tests and should be removed
  from Git in a narrow cleanup.

## Blockers

Unknown / Not currently defined.

## Last Updated

2026-11-24
