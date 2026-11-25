# Account pool evaluation: research before implementation

Research date: 2026-11-22. Scope: TikTok pilot, using the existing runner as a
read-only collector. No classifier, discovery scheduler, pool database, or
archive automation has been implemented. No third-party project was installed
or executed. Public GitHub source was read; maturity and live compatibility
were not benchmarked.

## Repository comparison

### 1. tigerless-labs/influencer-discovery

Repository: https://github.com/tigerless-labs/influencer-discovery

The closest discovery workflow found in this search. Its TikTok connector
searches keywords, groups video results by author, enriches profiles, and
preserves keyword-match evidence. It then exports candidates to Google Sheets.
TikTok access uses the external ScrapeCreators provider with a credit budget;
the standard-library implementation does not mean TikTok access is free.

Inspected source:
- https://github.com/tigerless-labs/influencer-discovery/blob/main/skills/influencer-discovery/scripts/influencer_discovery/channels/tiktok.py
- https://github.com/tigerless-labs/influencer-discovery/blob/main/skills/influencer-discovery/scripts/influencer_discovery/topic.py

Useful ideas: search posts to discover authors; deduplicate before enrichment;
retain evidence; bound cost and pagination; isolate per-record failures.
The query itself is not counted as evidence that an account matches a topic.

Limits: topic filtering is configurable keyword matching, not a validated
multilingual classifier. The inspected TikTok connector uses handle-based
deduplication and calls the topic matcher with its default subject in places.
FeedControl should use stable numeric TikTok IDs and explicit taxonomy topics.
The outreach/contact-extraction features are outside the pool use case.

### 2. alongot/creator-crm

Repository: https://github.com/alongot/creator-crm

A self-hosted CRM template: candidate queue, tags, human approval, activity
timeline, brand-fit scoring. Optional Claude scoring reads bio and up to eight
captions (200 characters each), returns score, reasoning, niche guess and flags.
Without an API key it falls back to keyword and follower heuristics.

Inspected source:
- https://github.com/alongot/creator-crm/blob/main/lib/ai-scoring.ts
- https://github.com/alongot/creator-crm/blob/main/lib/candidate-quality.ts
- https://github.com/alongot/creator-crm/blob/main/lib/apify-client.ts

Useful ideas: keep proposed labels separate from accepted labels; show reasons;
let the operator approve candidates; rotate discovery keyword groups.

Limits: inspected Apify discovery is Instagram-specific. This is not a ready
TikTok integration. Scoring targets brand outreach, not content-pool quality.
The rules treat missing followers as zero and can reject accounts based on
commercial bio phrases. The prompt requests dormancy/growth judgments without
receiving posting timestamps or follower history. Do not copy these rules:
missing data must stay unknown, and activity must be calculated from dates.

### 3. Srutip04/InfluencerDiscovery

Repository: https://github.com/Srutip04/InfluencerDiscovery

An architecture proposal and sample artifacts targeting 250M+ creators, not
evidence of an operating system at that scale. It separates profiles, platform
identities, statistics, embeddings and refresh jobs; combines OCR, LLM
enrichment and semantic retrieval; proposes adaptive refresh schedules.

Inspected source:
- https://github.com/Srutip04/InfluencerDiscovery/blob/master/design-doc/design_writeup.md
- https://github.com/Srutip04/InfluencerDiscovery/blob/master/schemas/creator_profile.sql
- https://github.com/Srutip04/InfluencerDiscovery/blob/master/schemas/platform_profiles.sql
- https://github.com/Srutip04/InfluencerDiscovery/blob/master/architecture/architecture_diagram.mmd

Useful ideas: separate observed data from derived classification; aggregate
content at account level; refresh active and stale accounts at different rates.
Its distributed queues, graph databases and vector infrastructure are not
justified for this five-account pilot or pools of 30-50 accounts.

### 4. MaartenGr/BERTopic

Repository: https://github.com/MaartenGr/BERTopic

Topic-modeling library using embeddings, clustering and c-TF-IDF. Its README
documents hierarchical, guided, supervised, zero-shot and multimodal modes.
Useful later to discover recurring themes in a larger corpus or identify gaps
in the taxonomy. It is not a TikTok collector or account-quality evaluator.

For a fixed catalog and five accounts, unconstrained clustering is not the first
choice. Prefer explicit labels and evidence-backed classification. Consider
embeddings for shortlisting labels only after measuring a simpler baseline.

### Collection-only references

- https://github.com/drawrowfly/tiktok-scraper: profile/hashtag/video metadata,
  JSON/CSV export and download history; live compatibility not tested here.
- https://github.com/MEOMcGill/pytok: search, profiles and posts through browser
  sessions. Its account pool means scraper login sessions, not topic-tagged
  creator pools. README specifies a noncommercial license.
- https://github.com/dermasmid/scrapetube: YouTube channel/playlist/search
  discovery, not TikTok classification.

These do not establish a reason to replace the existing FeedControl collector.
Search terms included influencer discovery, TikTok scraper and YouTube channel
scraper. GitHub search API rate-limited during research; HTML search and public
source pages supplied the remaining evidence. This is a scoped search, not an
exhaustive claim that no other matching project exists.

## Proposed evaluation workflow

1. Resolve the supplied URL to a stable account ID. Fetch bio and public counts.
2. Gather a bounded sample: propose 20 recent posts, or all available if fewer.
   Preserve response order and timestamps, deduplicate IDs, inspect pagination
   and pin flags when available. Sorting a partial sample cannot prove that the
   sample contains the globally latest posts. Record sampling coverage.
3. Classify each post using caption and hashtags first. Remove generic viral
   hashtags from topic evidence. If insufficient, inspect carousel text via
   OCR, subtitle text, or representative video/audio samples. Label the evidence
   type; caption language is not proof of spoken language.
4. Propose only existing small-topic IDs. Aggregate recurring post themes to
   the account, with a maximum of three topics and two languages. Use bio as
   supporting context. Do not fill unused slots or force a label when unknown.
5. Separate subject being taught from incidental examples: an IELTS exercise
   about economics is not automatically a finance account. An English product
   name is not evidence that an otherwise Vietnamese channel is bilingual.
6. Present proposed labels, supporting post links and unresolved evidence for
   human approval. Keep the visible account table compact; evidence belongs in
   the evaluation record, not additional mandatory user-facing columns.
7. Only after approval, include the account in its topic/language pool. A pool
   below 30 remains underfilled and triggers discovery; do not silently broaden
   its topic or admit weak candidates merely to reach the target.

## Activity and quality are different judgments

- Latest observed posting date: maximum valid post timestamp in the sample,
  not the first API result. Count photo albums as activity too.
- Check failure, CAPTCHA, login expiry, private visibility or an incomplete
  response must not be interpreted as inactivity.
- Proposed pilot thresholds, not adopted policy: review after 60 days without
  observed posts; consider archive after 90 days and two successful checks at
  least seven days apart with sufficient coverage. Manual overrides and later
  reactivation must be possible. Adjust by normal posting cadence.
- Topic fit: evidence of recurring relevant content, not follower size.
- Performance: later compare medians of comparable-age recent posts; separate
  pinned/old posts and fresh uploads. One snapshot cannot establish growth,
  fake followers, originality, accuracy, or future reliability.
- Content quality: assess usefulness and correctness separately. Metadata
  alone does not establish teaching quality or originality. Avoid a single
  uncalibrated quality score in this pilot.

## Decisions needed before a classifier implementation

- Resolve overlapping taxonomy labels, e.g. AI tools / AI tutorials /
  generative AI; psychology / psychology science; repeated religion and hobby
  labels. Define include/exclude examples without silently changing IDs.
- Treat unknown classification as pending, not as an additional topic tag.
- Languages describe substantive content (speech or readable teaching text),
  capped at two. If reliable evidence conflicts with the cap, request manual
  review rather than silently dropping another language.
- Build a manually reviewed reference set from the supplied five channels;
  distinguish account labels from post labels. Measure wrong assignments,
  missed labels, abstentions, evidence coverage, request count and elapsed time.
- Compare keyword-only with constrained LLM classification on the same frozen
  evidence. These five channels are an exploratory benchmark, insufficient
  to claim general accuracy across all 311 tags. Expand before automation.
- Start discovery from per-topic multilingual seed queries; candidates from
  search still undergo full profile evaluation. Automated archive comes after
  timestamp coverage and repeated checks have been validated.

## Pilot evidence

Local observations and the Vietnamese report are in
`data/20261122-tiktok-pilot/` (Git-ignored). The experiment inspected five posts
per channel, 25 distinct posts in total, using temporary collector scripts and
existing runner modules. No media, audio, OCR or ASR was inspected. Topic and
language proposals are provisional; there is no automated classifier accuracy
result yet.
