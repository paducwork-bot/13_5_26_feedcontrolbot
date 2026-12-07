# Rub Warehouse Web (`rub.mexxai.com`)

Vertical snap-scroll video feed built on Hackvideo's UI design, streaming directly from the local FeedControl Video Warehouse (`app/feedcrawler-runner/data/warehouse/`) with native HTML5 `<video>`, HTTP `206` byte-range streaming, WebVTT subtitles, poster frames, AI assessment details, and a TikTok-style real-time recommendation engine (`rub-reco-v1`, stored separately in `DATA_DIR/rub-web/rub_reco.sqlite3` per `user_id`).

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

## Access Protection

Configure `RUB_ACCESS_TOKEN` in git-ignored `app/rub-web/.env` (`chmod 600`) to require login on non-loopback Cloudflare Tunnel traffic (30-day HMAC-SHA256 signed `HttpOnly; SameSite=Lax; Secure` cookie via rate-limited `POST /api/auth/login` and `Cache-Control: private` media headers). Direct `127.0.0.1` callers (local dashboard) remain allowed without login; `/api/internal/reco/*` is strictly loopback-only; all mutating `/api/v1/*` and `/api/auth/*` POST routes enforce Same-Origin CSRF validation.

## Architecture & policy

See canonical Project OS docs:

- [Architecture](../../project-os/architecture.md)
- [Engineering](../../project-os/engineering.md)
- [Safety](../../project-os/safety.md)
- [Rub-Web recommendation & dashboard spec](../../project-os/specs/active/rub-web-recommendation-v1.md)
- [Content Warehouse spec](../../project-os/specs/active/content-warehouse-v1.md)
