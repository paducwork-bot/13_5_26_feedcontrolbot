# Rub Warehouse Web (`rub.mexxai.com`)

Vertical snap-scroll video feed built on Hackvideo's UI design, streaming directly from the local FeedControl Video Warehouse (`app/feedcrawler-runner/data/warehouse/`) with native HTML5 `<video>` + **HLS Adaptive Bitrate (`hls.js` / Safari native HLS)** backed by an Apple Silicon VideoToolbox (`h264_videotoolbox` + `aac_at`) 2-tier (`540p` fast-start + `1080p` HD) on-demand/background transcoder strictly capped at **`40 GiB` LRU** (`RUB_ABR_CACHE_MAX_GB`, stored outside the read-only warehouse in `DATA_DIR/rub-web/abr-cache` without ever touching original files), plus an in-player quality toggle (`Tự động (ABR)` / `1080p` / `540p` / `Bản gốc 100%`), incremental non-blocking catalog caching, 64 MiB server head-block RAM cache + bufferbloat-free HTTP `206` byte-range streaming (`2–3 MiB` initial / `4–6 MiB` steady, `If-Range`, `?v=` immutable caching), single-RTT `/api/bootstrap`, Brotli/Gzip API compression, a lightweight sequential head-only Service Worker (`public/rub-media-sw.js` v7 — warms HLS `master.m3u8` + first `540p` 2s segment or MP4 first 3–5s of `active+2..+4` into 24 MiB RAM LRU one-by-one while leaving ongoing streams 100% native), WebVTT subtitles, poster frames, AI assessment details, and `rub-reco-v2`.

No third-party YouTube, TikTok, or Douyin embed iframes are used; media never flows through the Cloudflare Worker or D1.

## Quick start

```bash
cd app/rub-web
npm install
npm run typecheck
npm test
npm run build
npm start
```

Local address: `http://127.0.0.1:3220` (public Cloudflare Tunnel hostname: `https://rub.mexxai.com`).
Inspect viewer profiles and formula score breakdowns on the local FeedControl Control Center (`http://127.0.0.1:8787`).

## Access Protection & Multi-Account Passkeys

Configure `RUB_ACCESS_TOKEN` (primary `owner` account) plus optional `RUB_ACCOUNT_<USER_ID>=<passkey>|<Display Name>|<Description>` entries in git-ignored `app/rub-web/.env` (`chmod 600`) to protect non-loopback Cloudflare Tunnel traffic. Each unique passkey logs into an isolated viewer profile (`rub_reco.sqlite3`) via a 30-day HMAC-SHA256 signed `v2` `HttpOnly; SameSite=Lax; Secure` cookie (`POST /api/auth/login`), with `Cache-Control: private` media headers and legacy `v1` cookie compatibility for `owner`. Direct `127.0.0.1` callers (local dashboard) remain allowed without login; `/api/internal/reco/*` is strictly loopback-only; all mutating `/api/v1/*` and `/api/auth/*` POST routes enforce Same-Origin CSRF validation.

## Creator Accounts & Personal AI Profile

- **Creator Account screen (`GET /api/v1/creator`)**: TikTok/Douyin-style creator page with canonical creator merging across Douyin `sec_uid`, YouTube channel IDs, and TikTok handles, 3-column 3:4 portrait grid, format/sort filters, viewer affinity indicator, and in-place vertical player. Accessible by tapping `@creator` or swiping horizontally on videos (and after reaching the last slide on photo carousels).
- **Personal Profile & AI Insights (`GET` / `PUT /api/v1/profile/me`)**: Scoped strictly to the currently authenticated viewer, displaying account info, optional demographics (`birthDate`, `gender`, `timezone`, taste sliders) with exponentially decaying scientific cold-start priors (Method A: 0% astrology ranking weight + playful birth-date vs. real-behavior comparison card), live `rub-reco-v2` engine stage & cognitive fatigue/mood-shift/FlowLock pacing state, 4-bucket circadian rhythm profile, inferred behavioral traits, 2-hour session mood, 14-day long-term affinities, top 12 upcoming recommended videos with toggleable formula score breakdowns, recent interaction rewards, and passkey account switching.

## Architecture & policy

See canonical Project OS docs:

- [Architecture](../../project-os/architecture.md)
- [Engineering](../../project-os/engineering.md)
- [Safety](../../project-os/safety.md)
- [Rub-Web recommendation & dashboard spec](../../project-os/specs/active/rub-web-recommendation-v1.md)
- [Content Warehouse spec](../../project-os/specs/active/content-warehouse-v1.md)
