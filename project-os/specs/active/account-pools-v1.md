# Account Pools v1

Status: Active implementation. Updated: 2026-12-03.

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
- The runner claims manual `shared` jobs, collects full profile metadata
  (`bio`, `bio_link`, `verified`, `content_count`, `following_count`, `region`,
  commercial flags, aggregate post stats) and up to 20 posts with full
  `description`, hashtags, duration, saves (`collects`), and music metadata.
- For manual checks, the runner runs Level 2 deep inspection on up to 4 sampled
  videos (`ACCOUNT_DEEP_SAMPLE_VIDEOS=4`: shared post first, newest,
  highest-viewed, and highest-saved/engaged) using platform subtitles or bounded
  local `mlx-whisper` ASR plus up to 2 keyframes/video with Apple Vision OCR.
  After assessment import succeeds, the runner uploads those 3–4 sampled posts
  (real video/photo/album files with selection criteria, optional AI English
  highlight note, caption, stats, and source link; text fallback on missing or
  failed media) directly to admin private chat (`review_chat_id` returned by
  `/api/catalog/assessments` or `ADMIN_USER_ID`, controllable via
  `ACCOUNT_SAMPLE_SEND_ENABLED`) immediately before triggering `/api/catalog/notify`
  so the review card lands right beneath them. Sampled media, metadata, and
  subtitles are staged locally under `_catalog/pending_samples/<review_id>/`; on
  subsequent runner polls, `POST /api/catalog/reviews/statuses` resolves
  approved reviews (including `/label`-superseded chains) and automatically
  promotes those 3–4 sample posts into the local Video Warehouse
  (`warehouse.ingest_post`) before deleting staging, while rejected or expired
  (>14d) staging bundles are deleted without touching the Warehouse. Temporary
  frames are cleaned up after each job; periodic lifecycle checks use fast
  metadata-only `collect_light`.
- The runner proposes English taxonomy IDs, creator profile (`creator_type`,
  `creator_gender`, `creator_age_group`, `commercial_intent`), target audience
  (`audience_gender`, 1–2 broad `audience_age_groups`, `audience_confidence`),
  and English `style_summary`/`audience_summary` via a multimodal
  OpenAI-compatible LLM (with automatic text-only fallback on vision rejection,
  one bounded transient retry, and conservative rule fallback).
- Approval adds one membership per approved Small Topic. Each pool is capped at
  50 members. Creator/audience metadata is filter/review context only and never
  blocks approval when `unknown`.
- Content quality is `manual_review_required` at this stage. Every candidate is
  sent to the admin human review queue; automatic pool admission is disabled.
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

## Invariants

- An account has at most two language codes, three Small Topic IDs, and two
  broad `audience_age_groups`.
- Unknown labels, demographics, and metrics remain `unknown`/`null`; never
  fabricate creator or audience gender/age without evidence.
- Only the latest assessment version may be approved.
- Candidates remain `pending_review` until a human decision.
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
