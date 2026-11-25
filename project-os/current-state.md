# Current State

Updated: 2026-11-25. Scope: local source tree; deployment state is not inferred
from code. Keep this file at or below 80 lines.

## Current runtime

- Worker + D1 manage Telegram topics, monitored links, sent history, delivery
  status, and account-pool reviews. Internal APIs: targets, history, sync, and
  `/api/catalog/*`. Webhook checks `X-Telegram-Bot-Api-Secret-Token` when
  `WEBHOOK_SECRET` is configured.
- Active local source allowlist: TikTok, YouTube, Douyin and Bilibili. Facebook,
  Instagram and Threads remain inactive.
- Runner: sync targets/history, plan, crawl, upload directly to Telegram, copy
  sent media to a checksum-verified local archive, sync results, then clean up
  delivered staging media. Failed media is retained.
- Shared runner config, Chrome/CDP helpers, per-video timeout, validated media,
  optional subtitle sidecars, and PID-tracked stale-lock recovery are
  implemented.
- Local dashboard shows runs/delivery counts and controls the dedicated Chrome
  profile (with loopback Host/Origin + CSRF token checks). No separate frontend
  app exists.
- launchd schedules 06:00 local Mac time (`~/Library/Application Support/FeedControlBot/`).
  Live scheduler health has not been rechecked in this audit.

## Product direction and current task

- Target: monitor accounts, collect/evaluate videos, and maintain a catalog with
  traceable metadata and retained media on this server and Telegram.
- Current task: account-pool pilot hardening and routing cleanup. Catalog,
  review queue, discovery intake and lifecycle checks are implemented in source;
  warehouse details remain design-only in [content-warehouse-v1](specs/active/content-warehouse-v1.md).
- Account-pool rules: controlled taxonomy, bounded classifier, human review
  callbacks, one-pool-per-Small-Topic projection (cap 50, replenish <30), and
  consecutive-`not_found` lifecycle checks. Content quality stays
  `manual_review_required`.
- Development routing reset (2026-11-24): Telegram has 26 Big Topics (thread IDs
  711-736); 5 legacy topics, Facebook/Instagram links, and 5 confirmed
  `not_found` TikTok links were removed from development D1 (evidence retained).
  Current D1 set: 22 TikTok accounts, 1 YouTube channel; Douyin/Bilibili have no
  D1 links yet. Read-only review: `experiments/account-pools/data/20261124-routing-review/`.

## Important gaps

- Local archive is checksum-verified, but no restore drill or remote
  reconciliation has been run yet. Telegram references alone do not prove
  byte-identical backups.
- Migration `0004_account_pool_reviews.sql` is applied to development and Worker
  is deployed at `https://feedcontrolbot.paduc210.workers.dev`; local P0 fixes
  (webhook secret check, consecutive `not_found` check) still need redeploy and
  `WEBHOOK_SECRET` setup.
- Historical labels remain provisional and require fresh stable account IDs.
- Account-pool launchd plist exists but has not been installed or verified.
- Douyin sessions can expire; profile refusal is a failure, not zero new posts.
  Positive live Douyin subtitle access remains unverified.

## Validation evidence

- 2026-11-25: `tools/check_docs.py`, `git diff --check`, cloud `typecheck`,
  `format:check`, 13 cloud tests (`npm test`), 95 runner unit tests, and runner
  `compileall` all pass. GitHub Actions CI is defined in `.github/workflows/ci.yml`.
- 2026-11-25 TikTok discovery pilot (`học tiếng Anh`): found 20 profiles,
  completed 19 assessments, sent 19 review cards (0 admitted pending human
  approval); 1 crawl failed outside the queue.
- Prior run details: [historical state snapshot](../referral/history/current-state-before-20261124-audit.md).

## Next

1. Set `WEBHOOK_SECRET` (Wrangler + Telegram `setWebhook`) and deploy updated
   Worker to development when ready.
2. Review pending accounts in Telegram before pool admission; import fresh
   stable-ID assessments as `pending_review`.
3. Install and verify the account-pool launchd job, then run a read-only archive
   restore drill.
