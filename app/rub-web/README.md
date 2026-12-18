# Rub Warehouse Web (`rub.onlydict.com`)

Rub streams the local Video Warehouse through a vertical HTML5 video feed. The server prepares shared `rub-reco-v3.0` catalog features at startup and scores the full candidate set for each viewer. The built HTML starts a single `/api/bootstrap` request and preloads FeedScreen while React downloads.

- **Playback.** In Auto, compatible Chromium and WebKit browsers use `hls.js` through MediaSource or ManagedMediaSource for AVC/AAC. Older Safari retains native HLS. When WebKit uses a managed blob source outside the iOS shell, the player also supplies a native HLS source for AirPlay. Manual quality also uses `hls.js` with native fallback. The player retains original MP4 playback, WebVTT subtitles, poster frames and assessment details.
- **Swiping.** Every known slide in the main and creator feeds has a scroll position, even if playback stalls. Distant slides use lightweight placeholders. The track length stays fixed during scroll snap. Memoized cards skip player and control renders when only the parent callbacks change. Only a missing page can queue a forward gesture, which expires after 500 ms.
- **Swipe preview.** A forward drag requests preparation at 10% of the slide height. From 20%, a ready `hls.js` player can play muted for up to 300 ms with Save-Data off. A small initial audio/video offset is corrected while paused. Reversing, hiding the page or holding the swipe too long cancels the preview and restores its position. The midpoint transfers playback, sound and watch tracking to the incoming slide. Native HLS and MP4 keep their existing activation behavior.
- **Preloading.** A forward drag can prepare the incoming player before it becomes active. In Auto, a settled feed can start preparing the next HLS video once the active player has 2 seconds of playback in reserve and reports `HAVE_ENOUGH_DATA`. When available, a 4G hint of at least 8 Mbps enables this path. Recent transfer measurements can trigger earlier preparation during forward swipes or on high-latency links. With a service worker and ManagedMediaSource, this early path warms bytes immediately and defers off-screen decoding by 125 ms after activation. A new drag can start decoding sooner. Save-Data disables speculative media downloads. With enough memory and bandwidth a second consecutive HLS video can be prepared after the first is playable.
- **Rapid swipes.** Two consecutive forward advances within 700 ms allow preparation during scrolling when the active clip can play and the link has capacity. During rapid Auto playback at 1× or slower, a 1.4-second target usually keeps the existing 2-second segment until the viewer settles. After 750 ms without another advance, the normal target resumes. Skipping a player before its first frame stops its pending load. The previous element stays mounted for a reverse swipe.
- **HLS startup.** For versioned warehouse videos, the worker can request the master, 540p playlist and first 540p segment together. Playback and preloading share those requests. Native `bytes=0-` requests can reuse complete cached HLS objects. Other ranges and conditional requests go to the server.
- **Network adaptation.** Auto starts at the lowest tier. Active transfers contribute first-byte delay, total duration and throughput, including time spent on an in-flight request before the player joined. Once an estimate exists, a request joined more than halfway through cannot override it. Measurements skip worker cache hits, samples under 32 KiB and durations under 40 ms. Estimates expire after 30 seconds or on a network change. On 3G or below 3 Mbps, Auto keeps the lowest tier. Slow links normally prepare one video. When startup consumes most of a swipe and measured capacity permits, two consecutive Auto HLS openings can overlap. Save-Data or 2G disables speculative media downloads. Manual quality stays selected.
- **Buffering.** Off-screen `hls.js` players pause after one segment (about 2 seconds) and normally resume on activation with an 8-second forward target. Native HLS uses the browser's metadata hint. Inactive MP4 elements use `preload="none"`. Browsers control actual native buffering.
- **Cache.** `public/rub-media-sw.js` v11 prioritizes 3 previous videos on the web or 10 in the [iOS shell](../rub-mobile/README.md), the active clip and up to 5 upcoming videos. Each preview gets one HLS segment or an MP4 range estimated from 2 seconds of average bitrate (256 KiB minimum, capped at file size and one 1–2 MiB chunk). Playback fills the RAM and disk LRU. When an explicit, versioned MP4 range starts in cache, the worker can stream the cached prefix and request only missing byte ranges. It checks the response range, length and strong ETag before joining network bytes. The main feed can deepen the active cache after 20 seconds or while hidden. `hls.js` retains a 90s desktop / 45s mobile back-buffer.
- **Returning to Rub on iOS.** The service worker lists missing segments or ranges while the feed is visible. Native transfers can continue after switching apps. On return the page imports one object at a time into the same cache. If WebKit discarded the page, the authenticated feed checks the last saved keys against the catalog and resumes only a matching video version within six hours. Authentication, catalog access, missing ranges and native HLS may still require a network connection.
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
- **Comments & AI Feedback (`GET` / `POST /api/v1/videos/:platform/:postId/comments`)**: TikTok-style right drawer on desktop and bottom sheet on mobile (accessible from the action rail on both the main feed and creator feed), supporting 1-level replies, likes, edit/delete, quick emojis, and silent playback timestamp capture (`videoTimeSec`). Stored per viewer in `rub_reco.sqlite3` (`video_comments`, `video_comment_likes`) without altering recommendation weights. Local AI agents can inspect enriched feedback via loopback-only `GET /api/internal/reco/comments?status=open` and update status or reply via `PATCH /api/internal/reco/comments/:commentId`.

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
