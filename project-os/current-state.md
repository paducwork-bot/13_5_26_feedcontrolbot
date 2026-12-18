# Current State

Updated 2026-12-18. Local source only. Verify deployments separately. Limit 80 lines.

## Current runtime

- Worker + D1 (`src/{index,auth,telegram,urls,account-pools,recommendations,recommendations-parser,weak-accounts}.ts`)
  manage topics, monitored links, incremental history and summary, chunked
  `/api/sync` (50/batch), account-pool reviews, `/find_new`, `/discovery`
  (AI multilingual planner `zh,en,de,ko,ja,es` + low-weight `vi`, Wave-2 pivot,
  hard `P2 > 85/100` gate), `/weak_accounts` archive review, and `/profile`.
  Webhook checks `WEBHOOK_SECRET` (`REQUIRE_WEBHOOK_SECRET=1`).
- Active local source allowlist: TikTok, YouTube, Douyin, Bilibili. Facebook,
  Instagram, and Threads remain retained in-tree as inactive modules.
- Runner: sync, plan, crawl, direct Telegram upload, checksum-verified bundles
  in `DATA_DIR/warehouse/` + `warehouse.sqlite3` (30s `busy_timeout`, read-only
  queries, WAL-safe backups), manifest replica reconciliation, Silero VAD +
  `asr_filter.py` Whisper `word_timestamps` & hallucination gating
  (`warehouse clean-subtitles`, `warehouse tighten-subtitles`), Stage 6 subtitle
  packs (`subtitle_translate.py`), and Stage 7 `script_profiler.py` -> read-only
  `warehouse_linguistics.sqlite3` (`linguistics.v1.1`).
- Shared runtime (`feedcrawler/runtime.py`): unified `.env` loader, split
  cross-process locks (crawl/Chrome lock separate from morning ML lock) across
  `run_daily.py`, `run_account_pools.py`, and launchd wrappers; rotating logs.
- Warehouse web feed (`app/rub-web`, React 19 + Fastify 5, no embeds): read-only
  `warehouse.sqlite3` (incremental non-blocking cache, 50ms warm busy timeout) +
  40 GiB LRU HLS ABR cache (`server/abr.ts`, M4 `h264_videotoolbox` 540p/1080p/1440p,
  `v1` <=1080p & `v2` >=1280p, local `hls.js` Auto on compatible Chromium/WebKit, native HLS fallback + MP4) + 64 MiB head-cache + 2–6 MiB
  HTTP `206` (`If-Range`, `?v=` & HLS `:version` immutable), Brotli/Gzip APIs, early `/api/bootstrap`,
  [swipe handling](../app/rub-web/README.md) (scroll before decode, 500 ms pagination expiry, 20% muted preview, 50% activation, local Chrome/WebKit checks of latency-aware HLS preloading and range reuse),
  RAM + disk LRU (`rub-media-sw.js` v11, 3 recent on web, 10 on iOS, active and 5 previews of ~2s),
  [iOS background transfers and position recovery](../app/rub-mobile/README.md) (ADR-0015, 960 MiB disk cap plus 32 MiB staging),
  `rub-reco-v4.0` (ADR-0014: continuous 0–100 `focusScore`, ±3 hysteresis `27/33` & `67/73`, idempotent watch `eventId`,
  log-duration curve `15->38s..70+->10m+`, strict Focus single-language lock + micro-breaks, Mid-Video Quick Checkpoints,
  2-Slide Rapid Recall `cloze` + `pattern_cloze|listening_check|chunk_order`, feature-flag rollback to `v3.2`),
  multi-account `.env` passkey + Fail-Closed Dual-Auth OnlyDict SSO (`onlydict.com` `:3100`),
  Apple compliance (`DELETE /api/account`, AASA `4UPAH85MDG.com.onlydict.rub`, `/privacy`, `/terms`, `/support`),
  Creator Account, Personal AI Insights + 4-Skill Profiles, TikTok-style AI feedback comments, 3-layer subtitles (`:3220` -> `https://rub.onlydict.com`).
- Local Control Center (`tools/dashboard_server.py`, `127.0.0.1:8787`, 3 tabs,
  nonce CSP + Host check, observed feed KPIs, Shadow Inspector & Supply-vs-Demand Matrix).

## Product direction and current task

- Implemented core: local Video Warehouse (3,542 playable posts after flop prune; `auto_v3`,
  `engagement.v2` + `ranking.v2`; `_AdaptiveLLMGate` + `agy` CLI failover;
  WebP->JPEG Telegram delivery), 5-pillar Account Quality (`account_quality.v2`),
  30d/50 Median channel baseline + 4-platform flop floors + paid-boost gate + 1440p download cap (`CRAWLER_MAX_VIDEO_HEIGHT`), lyrics sync, pools, and
  OnlyDict subtitle learning (`subtitle-learning-v1.md`, ADR-0011).
- Vietnamese subtitle backfill (`onlydict.subtitle_pack.v1`): 2,869/2,869 active
  subtitled videos (`100%`, 218 `vi` + 2,651 non-`vi`, 361,237 cues) pre-built;
  `0` missing `vi` or non-Latin transliteration cues. Manifest reconciliation:
  971 upgraded + 17 inserted (790 older videos still lack delivery manifests).
- ADR-0013 covers atomic archive decisions, validated bundle cleanup, daily delivery
  receipts, versioned HLS and local language removals. OnlyDict retries after
  uncertain writes default to off until receiver deduplication is confirmed.

## Important gaps

- 237 short `music_only` (`has_vocals=1`) clips remain `pending_shazam` (optional
  `warehouse lyrics-sync --scope pending_shazam`); 41 empty speech SRTs are filtered.
- Remote Telegram replica verification for 790 older warehouse videos remains
  open; Douyin per-video public `views` unavailable (handled by `likes_viewless`).
- Dev D1 (`9cf0a106-9ccb-405e-8ac5-0787953690f8`) has `0004`–`0015` applied;
  deployed dev Worker Version `0233a5da-16d2-4d61-a621-3a49eff22a1b` (2026-12-17).

## Validation evidence
- 2026-12-18 (release) Rub-Web (252/252 tests, typecheck + build) live on `:3220`/`rub.onlydict.com` (`rub-media-sw.js` v11, AASA OK); iOS `1.0.0 (8)` local `npm run eas:ios` + TestFlight upload (`debcd1c9`, 7/7 + Swift + export). Worker `0233a5da` (2026-12-17, 55/55). Physical iPhone unverified.
- 2026-12-14 (`rub-reco-v4.0` Phase 0–3): Rub-Web (`161` tests, typecheck + build), Dashboard (`ruff` + `6` tests),
  read-only warehouse check (`100%` EN/ZH Focus purity, `3.6–10.1ms` mid-video checks, 2-slide Recall Pairs); Phase 4–5 Proposed.
- 2026-12-15 (`weak_audit.v3` + flop prune): Cloud Worker (`55/55` tests, deployed `59e2f96b`), Runner (`404/404` tests + `ruff`),
  live sync pruned `56` stale weak rows (`57 -> 5`), `prune-flops --apply` freed `15.35 GiB` (`911` flops across 4 platforms, `3,542` playable verified).
- 2026-12-14 (`rub.onlydict.com` & SSO): `:3220` PKCE `/api/auth/onlydict-exchange`, `DELETE /api/account`, AASA,
  `/privacy|/terms|/support`, `app/rub-mobile` (`com.onlydict.rub`, `3/3` tests + iOS export).
- 2026-12-15 (subtitle audit & backfill): `rub-web` (`169/169` tests, build, live `:3220` + `rub.onlydict.com`), Runner (`405/405` tests + `ruff`),
  `135/135` backfill (`fail=0`, backup `20261215T052642.992873Z`), `warehouse verify` (`4,469` manifests / `73,619` assets, `0` errors).

## Next

1. Verify `rub-reco-v4.0` Phase 1–3 live on `:3220` / `:8787` and approve Phase 4–5 (Deep Practice Studio / Exam IELTS) when ready.
2. Reconcile 790 older local videos lacking Telegram replicas; run optional `lyrics-sync --scope pending_shazam` (237 BGM clips) if desired.
