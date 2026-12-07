# Current State

Updated: 2026-12-07. Scope: local source tree; deployment state is not inferred
from code. Keep this file at or below 80 lines.

## Current runtime

- Worker + D1 manage Telegram topics, monitored links, sent history, delivery
  status, account-pool reviews, and `/find_new` new-account recommendations.
  Internal APIs: targets, history, sync, `/api/catalog/*`, `/api/recommendations/*`.
  Webhook checks `X-Telegram-Bot-Api-Secret-Token` when `WEBHOOK_SECRET` is set.
- Active local source allowlist: TikTok, YouTube, Douyin and Bilibili. Facebook,
  Instagram and Threads remain inactive.
- Runner: sync targets/history, plan, crawl, upload directly to Telegram, retain
  checksum-verified bundles (`media`, `metadata`, subtitles, `audio.m4a`,
  `script.txt`) into `DATA_DIR/warehouse/` + `warehouse.sqlite3`, sync results,
  and clean delivered staging media (failed media is retained).
- Shared runner config, Chrome/CDP helpers, single-session TikTok/Douyin batch
  crawls (5-day rotation, chunked pauses, jitter, shared risk/WAF cooldown in
  `platform_guard.py`), 06:00 workflow (`run_daily.py`), 30s `--mode instant`
  poller, and local dashboard are implemented.
- Warehouse web feed (`app/rub-web`, no embeds): React 19 + Fastify 5 reading
  `warehouse.sqlite3` read-only (`206` Range videos, photo/live carousels, VTT,
  AI details) with TikTok-style recommender (`rub-reco-v1`, separate
  `rub_reco.sqlite3` per `user_id`, ❤️ Like + 🔖 Save + watch/replay/skip
  telemetry + live tail rerank); `127.0.0.1:3220` via LaunchAgent ->
  `https://rub.mexxai.com` (Cloudflare Tunnel `mac-m4`; media stays off Worker/D1).
- Local Control Center (`tools/dashboard_server.py`, `127.0.0.1:8787`, 3 tabs):
  Viewer Profiles (`rub-web`), Warehouse & Discovery Profile (coverage, Cloud
  Taste Profile, Supply-vs-Demand), and Runner Ops. Auto-enrichment (`warehouse
  enrich` + daily 40-video `lyrics-sync` cap) runs at 06:00 in `run_daily.py`.

## Product direction and current task

- Target: monitor accounts, collect/evaluate videos, and maintain a catalog with
  traceable metadata and retained media on this server and Telegram.
- Implemented core: local Video Warehouse (`warehouse.py`, `audio.m4a`,
  `mlx-whisper` ASR), music vocal/instrumental filter + verified lyrics sync
  (`music_lyrics.py`, `warehouse lyrics-sync`: Demucs + Silero VAD,
  metadata-first + `shazamio`, LRCLIB/NetEase/iTunes, hides instrumental subs
  in `rub-web`), `auto_v2`, and `auto_v3` (4 rubrics, OCR, 85/15 score).
- Account-pool rules: Level 2 deep manual intake (`account_deep_evidence.py`,
  `0007_account_deep_profile.sql`: full bio/profile facts, up to 4 sampled posts
  with subtitles/ASR + keyframes/OCR, multimodal LLM), runner upload of 3–4
  sample posts (`account_sample_sender.py`) before private-chat review cards,
  Small Topic pools (cap 50), interactive `/intake` / `/pools` (manual `/label`
  omitted from slash menu in favor of AI auto-labeling, fallback kept),
  duplicate checks (`--recheck`), and lightweight `not_found` lifecycle checks.
  Autonomous discovery stays dormant (`ENABLE_ACCOUNT_DISCOVERY=0`).
- New-account recommendations & scheduled discovery (`0008`–`0011`,
  `src/recommendations.ts`, `taste_profile.py`, `recommendations.py`): `/find_new`
  1-step confirmation (`request_id, draft_version` lock + clarification gate),
  `/discovery` panel (on/off, daily limit 3–20, prompt/taste-only, 12h–7d,
  platform toggles, Run now; auto-enqueued on idle `/claim`), `/profile` Taste
  Profile inspector + rebuild trigger, Method A exclusion, `➕ Duyệt` 1-click
  auto-approve, `👎 Bỏ` gentle de-ranking (`<= 1.2`), median-engagement scoring,
  and LLM query/rerank/off-topic judge (`Discovery_Policies` stays dormant).
- Development routing reset (2026-11-24): 26 Big Topics (711–736), 22 TikTok +
  1 YouTube account (`experiments/account-pools/data/20261124-routing-review/`).

## Important gaps

- Local warehouse is checksum-verified; remote Telegram replica reconciliation
  remains open. Historical labels remain provisional; Douyin subtitle access
  unverified.
- Dev D1 has `0004`–`0011` (`Discovery_Schedules` default 3 accounts/24h, range
  3–20); dev Worker at `https://feedcontrolbot.paduc210.workers.dev`
  (`27459d3c-acbe-4bd5-8b56-a6b50b5c0c0f`).

## Validation evidence

- 2026-12-07: `rub-web` `typecheck`/35 Vitest/`build` + live `127.0.0.1:3220`
  verified-lyrics & instrumental-hide checks; 252 runner tests + `ruff`; full
  `music_only` sweep (566 bundles, 0 checksum errors: 48 verified, 148
  instrumental hidden, 226 `pending_shazam` cached), `check_docs.py`.

## Next
1. Open `https://rub.mexxai.com` (swipe/❤️/🔖) and `http://127.0.0.1:8787` to manage Viewer vs Warehouse profiles.
2. Finish full warehouse ASR + `auto_v3` backfill and reconcile Telegram replicas.
