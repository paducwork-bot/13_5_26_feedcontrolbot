# Account Pools v1

Status: Active implementation. Updated: 2026-12-15.

## Objective

Evaluate accounts from operator-shared video or profile links using full
channel metadata and bounded deep video inspection (Level 2), keep proposed
labels, creator persona, target audience, and style summaries reviewable, and
project approved accounts into bounded Small Topic pools while preserving the
legacy Telegram routing path. Autonomous keyword discovery is kept dormant and
paused by default (`ENABLE_ACCOUNT_DISCOVERY=0`) so it can be re-enabled later
once evaluation quality and taste profiling mature.

## Current behavior

- The Worker accepts authenticated manual catalog intake, assessment, review
  and lifecycle requests. Autonomous discovery (`/discover`,
  `/api/catalog/discovery*`) is retained in code but closed by default unless
  `ENABLE_ACCOUNT_DISCOVERY=1` is explicitly enabled on both Worker and runner.
- The runner claims manual `shared` jobs in the 06:00 morning batch, collects
  full profile metadata (`bio`, `bio_link`, `verified`, `content_count`,
  `following_count`, `region`, commercial flags, aggregate post stats) and up to
  50 recent posts covering the last 30 days (paginated on TikTok/Douyin via
  cursor; flat-playlist `approximate_date` on YouTube) with full `description`,
  hashtags, duration, saves (`collects`), and music metadata.
- For manual checks, the runner runs Level 2 deep inspection on up to 4 sampled
  videos (`ACCOUNT_DEEP_SAMPLE_VIDEOS=4`) using platform subtitles or bounded
  local `mlx-whisper` ASR plus up to 2 keyframes/video with Apple Vision OCR.
  By default (`SHARED_INTAKE_AUTO_APPROVE` enabled unless set `0`/`false`),
  `POST /api/catalog/jobs/:id/finish` silently auto-approves completed `shared`
  jobs (no sample preview upload and no review card sent to Telegram; Telegram
  is alerted with a fallback review card only when approval is blocked, e.g.
  pool capacity 50/50 or missing labels). Immediately after auto-approval, the
  runner computes the channel Median (P50) baseline over mature posts (>= 120h /
  5 days old, 30-day / max-50 window; `views` on TikTok/YouTube/Bilibili,
  `likes` on viewless Douyin; low-frequency fallback up to 15 mature posts when
  < 5 exist in 30d; Tier 1 multi-signal `Reach + SaveVol + Save/Like +
  Format-Aware Duration` with Tier-adaptive cutoffs, `Save-Depth Rescue`,
  `Anti-Clickbait`, Signal Disharmony paid-boost gate, platform absolute likes
  floor (`CHANNEL_BASELINE_MIN_LIKES_{DOUYIN,TIKTOK}=10000`, YouTube long-form
  `views >= 20000` & `likes >= 500`, YouTube Shorts `<= 90s` `views >= 50000` &
  `likes >= 2000`, Bilibili `views >= 20000` & `likes >= 1000`), and `Organic Viral
  Breakout >= 3x` protection; Tier 2 single-batch LLM caption triage before
  downloading media; Tier 3 calibrated weights from `_state/predownload_model.json`
  and `predownload_triage prune-flops` safe media cleanup protecting user-liked,
  Grade-A, and `content_score >= 78` videos),
  computes and persists the 5-pillar Account Quality Score (`account_quality.v2`
  on the full 50-post snapshot into `_catalog/jobs/*.json`, D1 `profile_stats`
  `aqs_*`, `evidence_summary`, and `_state/channel_baselines.json`), downloads
  all unseen qualifying mature posts (reusing already-downloaded qualifying
  samples) directly into the local Video Warehouse (no Telegram group flood),
  enriches backfilled videos with `ASR + auto_v3 + engagement.v2 + ranking.v2`,
  and records a 14-day crawl cadence anchor in `_state/crawl_cadence.json`.
  When `SHARED_INTAKE_AUTO_APPROVE=0`, the legacy human-review flow stages
  3–4 sample posts under `_catalog/pending_samples/<review_id>/`, uploads sample
  previews + review card to private chat, and promotes samples upon manual
  approval. Temporary frames/media are cleaned up after each job; periodic
  lifecycle checks use fast metadata-only `collect_light` on a 14-day cadence
  for healthy accounts (`1d` for `not_found`/`access_error`).
- The runner proposes English taxonomy IDs, creator profile (`creator_type`,
  `creator_gender`, `creator_age_group`, `commercial_intent`), target audience
  (`audience_gender`, 1–2 broad `audience_age_groups`, `audience_confidence`),
  and English `style_summary`/`audience_summary` via a multimodal
  OpenAI-compatible LLM (with automatic text-only fallback on vision rejection,
  one bounded transient retry, and conservative rule fallback).
- Approval adds one membership per approved Small Topic. Each pool is capped at
  50 members. Creator/audience metadata is filter/review context only and never
  blocks approval when `unknown`.
- Manual `shared` intake auto-approves silently by default (falling back to
  human review card on approval errors); autonomous discovery remains paused by
  default (`ENABLE_ACCOUNT_DISCOVERY=0`) with automatic discovery admission
  disabled (`manual_review_required`).
- Shared review cards display bio, evidence depth, topics, creator persona,
  target audience, style summary, compact stats/save rate, and keep Approve,
  Reject, and an inline **Label** button visible even when labels are missing.
  `/label` (interactive wizard with language toggles, Big Topic browser, and
  keyword search, or legacy `/label <id> <langs> <topics>`)
  preserves all Level 2 profile, creator, audience, style, and post evidence
  fields.
- Shared-link intake inspects open `Intake_Jobs`, `Links`, `Accounts`, and
  latest `Account_Reviews` before queueing (matching canonical profile URLs,
  host/case variants, handles, video URLs with handles, and completed short
  links). `/intake` without arguments starts a multi-step prompt-and-confirm
  flow (previewing fresh vs. recheckable links with inline Confirm/Recheck
  buttons); direct link messages skip duplicates with explicit status replies
  and a one-tap **Recheck** button (while keeping `/intake --recheck <url>`
  supported). While discovery is paused (`ENABLE_ACCOUNT_DISCOVERY=0`),
  historical discovery jobs and unreviewed discovery candidates are ignored by
  claiming, notifications, `/review_accounts`, and duplicate blocks.
- Video-link collection enriches missing account counters and bio from the same
  profile, deduplicates posts and marks samples with excluded foreign posts
  incomplete.
- Two separated `not_found` checks remove the legacy Link, catalog route and
  memberships. Access errors never imply inactivity.
- Weak or inactive monitored accounts detected by `feedcrawler/weak_accounts.py`
  (`weak_audit.v3`) sync via `POST /api/catalog/weak-accounts/sync`
  (`Weak_Account_Reviews`, migrations `0013_weak_account_reviews.sql` and
  `0015_weak_account_video_cleanup.sql`) and send grouped 5-account review cards
  to admin private chat (`/weak_accounts`, `weak:*` callbacks):
  - **Weak-quality path**: strict `audit_score < 50/100` across poor content
    quality, off-tone topics, erratic/weak editing (`auto_v3` dimensions), and
    excessive mature-post flops, with protections for strong-content niche
    channels (`mean_cs >= 68` with `ab_rate >= 40%` or `mean_cs >= 72`),
    high-engagement low-flop channels (`>= 10K` median likes, `<= 20%` flop),
    and normal viral-vs-flop (`1hit_spike`/`high_variance`/P2) variance, plus
    hard integrity red flags. Approving Archive atomically removes `Links`,
    `Catalog_Routes`, and `Pool_Memberships`, marks
    `Accounts.monitoring_status = 'archived'`, queues local warehouse video
    cleanup (`warehouse_cleanup_status = 'pending'`), excludes the channel from
    Discovery, and records `Account_Lifecycle_Events(action='archived_weak')`;
    the Runner (`reconcile_archived_weak_account_videos` /
    `purge_channel_videos_from_warehouse`) deletes the archived channel's local
    video bundles and `warehouse.sqlite3` rows while preserving channel metadata
    and assessments in D1 and `_catalog/jobs/*.json`.
  - **Verified inactivity path**: channels verified as `>= 60 days` without a
    new post from a recent live scan (`_state/channel_baselines.json`
    `latest_post_at` or `_catalog/jobs/*.json` observed within 45 days; daily
    crawls persist `latest_post_at` into baselines and `Account_Checks`).
    Inactive-only channels with healthy content carry
    `preserve_warehouse_videos = true`: approving Archive stops crawling &
    checks and records `Account_Lifecycle_Events(action='archived_inactive')`
    while keeping `warehouse_cleanup_status = 'none'` so their local warehouse
    videos stay intact. Choosing Keep snoozes the account for 30 days.

## Invariants

- An account has at most two language codes, three Small Topic IDs, and two
  broad `audience_age_groups`.
- Unknown labels, demographics, and metrics remain `unknown`/`null`; never
  fabricate creator or audience gender/age without evidence.
- Only the latest assessment version may be approved.
- Discovery candidates remain `pending_review` until a human decision; manual
  `shared` links auto-approve silently when valid and fall back to
  `pending_review` + Telegram alert on any approval guard failure.
- Pool membership is derived from Small Topic labels only. Language, platform,
  creator persona, and target audience are filtering/review attributes, not
  pool dimensions.
- While `ENABLE_ACCOUNT_DISCOVERY` is unset/0, no autonomous discovery jobs are
  scheduled, enqueued, claimed, or notified. To re-enable later: set
  `ENABLE_ACCOUNT_DISCOVERY=1` on Worker and runner and re-enable desired rows
  in `Discovery_Policies` (auto-approve remains disabled).
- Media and temporary sample frames stay on the runner; D1 stores structured
  metadata, transcripts/OCR excerpts, and control records only.

## Implementation slices

1. D1 migrations `0004`–`0006` (base catalog, review messages, capacity guard)
   and `0007_account_deep_profile.sql` (Level 2 profile, post evidence,
   creator, audience, and style columns).
2. Worker catalog module, Telegram review card, and dormant discovery flag.
3. Runner Level 2 deep evidence collector (`account_deep_evidence.py`),
   multimodal account evaluator (`account_pools.py`), and lightweight lifecycle
   checks.
4. Local archive retention before successful-delivery cleanup.
5. Development migration/deployment and launchd operation.

## Acceptance checks

- Repeated imports with the same request ID are idempotent.
- Conflicting review callbacks cannot overwrite the first decision.
- A 51st approval is blocked atomically; it cannot overfill a pool or create a
  route without membership.
- Cross-account post attribution aborts the import.
- Shared reviews expose both decisions; failed approval leaves evidence/actions
  intact and does not bypass label, identity, latest-version or capacity checks.
- LLM failures expose only safe error codes; transient failures retry once;
  cached submissions keep their original request ID and payload on retry.
- Access errors preserve Links; separated `not_found` checks remove them.
- Archive copies are checksum-verified and can be restored.

## Validation

- Cloud typecheck, format check, `wrangler deploy --dry-run`, and 19 cloud
  account-pool tests (`npm test`) pass (2026-12-01).
- 151 runner unit tests pass in `app/feedcrawler-runner/.venv` (2026-12-01).
- Dev D1 migration `0007_account_deep_profile.sql` applied,
  `Discovery_Policies` disabled (`enabled = 0`), and dev Worker deployed
  (`c8c67141-0d39-408d-8bca-733274a9b19c`, 2026-12-01).
- Offline documentation check (`python3 tools/check_docs.py`) and
  `git diff --check` pass.

## Related documents

- [ADR-0006](../../decisions/README.md)
- [Account-pool experiment](../../../experiments/account-pools/README.md)
- [Operations](../../operations.md)
