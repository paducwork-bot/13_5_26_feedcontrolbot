# Rub Warehouse Web (`rub.onlydict.com`)

Rub streams the local Video Warehouse through a vertical HTML5 video feed. The server prepares shared `rub-reco-v3.0` catalog features at startup and scores the full candidate set for each viewer. The built HTML starts a single `/api/bootstrap` request and preloads FeedScreen while React downloads.

- **Playback.** Automatic quality uses native HLS when available. Other devices and manual quality selection use `hls.js` with native fallback. The player retains original MP4 playback, WebVTT subtitles, poster frames and assessment details.
- **Preloading.** In Auto, a settled feed can start the next HLS player with 3 seconds buffered at normal speed when the browser reports a 4G-equivalent link of at least 8 Mbps, enough data to play, and Save-Data off. The wider five-video queue keeps its existing buffer checks. `public/rub-media-sw.js` v10 uses RAM and the disk Cache API.
- **Delivery.** VideoToolbox generates 540p, 1080p, and 1440p (for `>=1280p` sources) HLS under `DATA_DIR/rub-web/abr-cache` (40 GiB LRU by default, configurable via `RUB_ABR_CACHE_MAX_GB`; orphaned/superseded `v1` entries are pruned on startup). Original files stay read-only. The server supports a 64 MiB head cache, HTTP 206 ranges with `If-Range`, versioned media and Brotli/Gzip APIs.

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

Local address: `http://127.0.0.1:3220` (public Cloudflare Tunnel hostname: `https://rub.onlydict.com`).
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


## Delivery and profile sync

HLS URLs include the first 12 characters of the media SHA-256 in the directory path. Relative segments inherit that version.
Rub-Web records local language removals in `viewer_profiles.removed_languages_json` on the next profile save. Skills, notes and removals are local to Rub-Web.
Keep `ONLYDICT_IDEMPOTENT_REVIEWS` unset until the connected OnlyDict receiver enforces event idempotency. Setting it to `1` allows retries of uncertain new-format writes during authenticated sync. Legacy events stay excluded.
