# Account Pools v1

Status: Active implementation. Updated: 2026-11-25.

## Objective

Evaluate accounts from shared post links or keyword discovery, keep proposed
labels reviewable, and project approved accounts into bounded Small Topic pools
while preserving the legacy Telegram routing path.

## Current behavior

- The Worker accepts authenticated catalog intake, assessment, review,
  discovery and lifecycle requests.
- The runner claims jobs, collects bounded profile metadata, proposes English
  taxonomy IDs and sends Telegram review cards.
- Approval adds one membership per approved Small Topic. Each pool is capped at
  50 members; underfilled pools remain eligible for discovery.
- A discovery policy stores search keywords plus a requested language and
  platform. The runner executes it only while the related topic pool has fewer
  than 30 members.
- Content quality is `manual_review_required` at this stage. Discovery may
  shortlist candidates, but it does not infer quality from captions, views or
  consistency and does not admit candidates automatically by default.
- Two separated `not_found` checks remove the legacy Link, catalog route and
  memberships. Access errors never imply inactivity.

## Invariants

- An account has at most two language codes and three Small Topic IDs.
- Unknown labels and metrics remain unknown; weak evidence abstains.
- Only the latest assessment version may be approved.
- Shared-link candidates remain `pending_review` until a human decision.
- Pool membership is derived from Small Topic labels. Language and platform are
  account attributes used for filtering and discovery, not pool dimensions.
- Discovery candidates are deduplicated by canonical profile URL and stable
  platform account ID before assessment.
- A reviewer must inspect the complete candidate sample, including video/audio
  or visual evidence when text cannot represent the content, before approval.
- Media stays on the runner; D1 stores metadata and control records only.

## Implementation slices

1. D1 migration `0004_account_pool_reviews.sql`.
2. Worker catalog module, Telegram commands and authenticated APIs.
3. Runner account-pool cycle, discovery search and lifecycle checks.
4. Local archive retention before successful-delivery cleanup.
5. Development migration/deployment and launchd installation remain operational
   follow-up actions.

## Acceptance checks

- Repeated imports with the same request ID are idempotent.
- Conflicting review callbacks cannot overwrite the first decision.
- A 51st approval cannot overfill a pool or create a route without membership.
- Cross-account post attribution aborts the import.
- Access errors preserve Links; separated `not_found` checks remove them.
- Archive copies are checksum-verified and can be restored.

## Validation

- Cloud typecheck, format check, and 12 cloud account-pool tests (`npm test`) pass.
- 93 runner unit tests pass in `app/feedcrawler-runner/.venv`.
- Offline documentation check (`python3 tools/check_docs.py`) passes.

## Related documents

- [ADR-0006](../../decisions/README.md)
- [Account-pool experiment](../../../experiments/account-pools/README.md)
- [Operations](../../operations.md)
