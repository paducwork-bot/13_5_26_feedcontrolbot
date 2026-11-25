# Account Pools Experiment

This folder is an isolated planning and prototyping area for the account-pool
direction. It is not part of the active FeedControl runtime yet.

## Current scope

- Maintain a controlled Big Topic / Small Topic catalog.
- Keep `language` separate from topics, with at most two languages per account.
- Assign at most three Small Topic tags to an account.
- Build one pool per Small Topic. Language and platform remain account
  attributes used for filtering and reporting, not separate pool dimensions.
- Track account activity so inactive accounts can later move to `archived`.
- Keep account and video metadata separate before integration with cloud or runner.

## Files

- `topic-taxonomy-v1.txt`: initial controlled topic catalog and pool rules.
- `research-notes.md`: repository comparison and proposed evaluation workflow.
- `account-intake-workflow-v1.md`: design-only Telegram review flow from a
  shared video link, with future keyword discovery.
- `data/20261122-tiktok-pilot/report.md`: local five-account pilot report
  (ignored by Git); `observations.json` contains sanitized supporting metadata.
- `data/20261124-tiktok-evaluation/evaluation.json`: normalized English
  account-evaluation dataset with consistency and recent-performance metrics.
- `evaluation-20261124.md`: Vietnamese review of the revised labels and
  evaluation procedure.

## Pilot status

2026-11-24: revised five-account evaluation is available in the local English
dataset. It selects five posts per account by timestamp from up to 20 returned
candidates and records account counts, recent-post medians, activity status,
and manual consistency judgments. One response page does not establish full
sampling coverage. Media and spoken language remain unverified.

2026-11-22: profile access and metadata collection succeeded for five supplied
TikTok accounts and 25 distinct posts, including image albums. This is a manual
metadata-only evaluation, not an implemented or benchmarked classifier. The
first five returned posts are not necessarily the latest five; old posts can
precede recent posts. Language and topic proposals need content verification
where captions are insufficient. The current 315-topic catalog remains provisional.

## Data language convention

- Use English `snake_case` field names and English status/assessment values.
- Store topics as stable English taxonomy IDs, with at most three per account.
- Store languages as ISO 639-1 codes such as `vi`, `en`, and `zh`, with at most
  two per account. These describe content language, not the schema language.
- Preserve source captions, hashtags, bios, display names, and identifiers in
  their original form. Do not translate source evidence in place.
- Keep counts numeric, missing values `null`, and timestamps in ISO 8601 with
  an explicit timezone. Missing counts must not become zero.
- Vietnamese documentation and display labels may accompany the English data;
  they are not machine values. Historical raw observations remain source records.

## Planned experiments

1. Define the account table and video table.
2. Add a small sample dataset for manual classification.
3. Test keyword-to-topic suggestions.
4. Test pool size, duplicate detection, and inactive-account rules.
5. Decide the integration boundary with `feedcontrol-cloud` and
   `feedcrawler-runner`.

## Integration boundary

Nothing in this folder should change the active crawler or cloud behavior until
the experiment produces an accepted specification and an architecture decision.
