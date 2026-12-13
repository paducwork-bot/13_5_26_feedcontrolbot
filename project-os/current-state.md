# Current State

Updated: 2026-12-12. Scope: local source tree; deployment state is not inferred
from code. Keep this file at or below 80 lines.

## Current runtime

- Worker + D1 (`src/{index,auth,telegram,urls,account-pools,recommendations,recommendations-parser,weak-accounts}.ts`)
  manage Telegram topics, monitored links, paginated `/api/history`, chunked
  `/api/sync` (50/batch), account-pool reviews, `/find_new`, `/discovery`
  (AI multilingual planner `zh,en,de,ko,ja,es` + low-weight `vi`, Wave-2 pivot,
  hard `P2 > 85/100` gate), `/weak_accounts` archive review, and `/profile`.
  Webhook checks `WEBHOOK_SECRET` (`REQUIRE_WEBHOOK_SECRET=1`).
- Active local source allowlist: TikTok, YouTube, Douyin, Bilibili. Facebook,
  Instagram, and Threads remain retained in-tree as inactive modules.
- Runner: sync, plan, crawl, direct Telegram upload, checksum-verified bundles
  in `DATA_DIR/warehouse/` + `warehouse.sqlite3` (30s `busy_timeout`, read-only
  queries, WAL-safe backups), manifest replica reconciliation, Silero VAD +
  `asr_filter.py` Whisper hallucination gating (`warehouse clean-subtitles`),
  and Stage 6 multi-language subtitle packs (`subtitle_translate.py`).
- Shared runtime (`feedcrawler/runtime.py`): unified `.env` loader, split
  cross-process locks (crawl/Chrome lock separate from morning ML lock) across
  `run_daily.py`, `run_account_pools.py`, and launchd wrappers; rotating logs.
- Warehouse web feed (`app/rub-web`, React 19 + Fastify 5, no embeds): read-only
  `warehouse.sqlite3` (incremental non-blocking cache, 50ms warm busy timeout) +
  40 GiB LRU HLS ABR cache (`server/abr.ts`, M4 `h264_videotoolbox` 540p/1080p,
  `hls.js` + `Bản gốc` toggle, originals untouched) + 64 MiB head-cache + 2–6 MiB
  HTTP `206` (`If-Range`, `?v=` immutable), Brotli/Gzip APIs, `/api/bootstrap`,
  sequential 4-slide head-warmup (`rub-media-sw.js` v7 24 MiB RAM LRU), auto-recovery,
  `rub-reco-v2`, multi-account `.env` passkey auth, Creator Account, Personal AI
  Insights, 3-layer subtitles; `127.0.0.1:3220` -> `https://rub.mexxai.com`.
- Local Control Center (`tools/dashboard_server.py`, `127.0.0.1:8787`, 3 tabs,
  nonce CSP + Host check + parallel TTL-cached collectors).

## Product direction and current task

- Implemented core: local Video Warehouse (3,105 posts; `auto_v3` 3,105/3,105,
  0 unclassified, 0 pending ASR; `engagement.v2` + `ranking.v2` 3,105/3,105
  scored: 3,095 `content_plus_engagement` + 10 `content_only`; `_AdaptiveLLMGate`
  + automatic `agy` CLI failover; WebP->JPEG Telegram delivery transcode),
  5-pillar Account Quality Score (`account_quality.v2`), silent manual-link
  auto-approve, 30d/50 Median channel baseline + paid-boost gate, lyrics sync,
  pools, and OnlyDict-aligned multi-language subtitle learning system
  (`subtitle-learning-v1.md`, ADR-0011).
- Vietnamese subtitle backfill (`onlydict.subtitle_pack.v1`): 2,660+ videos
  pre-built with Google -> HTTP LLM -> `agy` CLI 3-tier failover (all 9 German
  Terra X docs + 109/110 missing EN/DE/FR/VI & YouTube packs complete); 1 long
  EN YouTube (`youtube:RYn8d5hmKgw`) + 157 Douyin ZH videos remain queued.
- Manifest replica reconciliation (2026-12-07): 971 upgraded + 17 inserted
  (`still_unverified=0`; 790 older videos have no local delivery manifest yet).

## Important gaps

- 1 long EN YouTube (`youtube:RYn8d5hmKgw`, safety-filtered on `agy`) + 157
  Douyin ZH videos remain queued for `warehouse translate-subtitles` (meanwhile
  `rub-web` translates on-demand with Google -> HTTP LLM -> `agy` CLI + cache).
- Remote Telegram replica verification for 790 older warehouse videos remains
  open; Douyin per-video public `views` unavailable (handled by `likes_viewless`).
- Dev D1 (`9cf0a106-9ccb-405e-8ac5-0787953690f8`) has `0004`–`0015` applied;
  deployed dev Worker Version `a2cd3f3a-60d6-40ce-96c7-b2a592c884f1` (2026-12-11).

## Validation evidence

- 2026-12-12 (AI multilingual education Discovery + lease/lang fixes): added
  `feedcrawler/discovery_ai.py` (AI 2-track query + seed-channel planner, 21d
  anti-repeat history, Wave-2 pivot, `agy` CLI failover, `zh,en,de,ko,ja,es` +
  low-weight `vi`), `spoken_languages` parser on Worker, `DEFAULT_LEASE_SECONDS=720`,
  and ES/VI detector fix (cloud 50 tests, runner 373 tests; live run `77d2c58e`
  delivered 4 verified Tier A/B channels via Telegram; local Worker edit not yet
  redeployed).
- 2026-12-12 (`rub-web` 40 GiB HLS ABR + sequential preload + progressive subs):
  `AbrCacheManager` (`h264_videotoolbox`/`aac_at` 540p+1080p 2s HLS, 40 GiB LRU),
  lazy `hls.js`, `rub-media-sw-v7`, non-blocking SQLite, chunked `/timeline` +
  SSE `translate-stream` (85/85 tests pass, live on `127.0.0.1:3220`).

## Next

1. Re-run `warehouse translate-subtitles --target-lang vi --provider auto` (158 queued).
2. Reconcile or publish the 790 older local warehouse videos lacking Telegram replicas.
