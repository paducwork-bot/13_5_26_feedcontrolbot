# Content Warehouse v1

Status: Partially implemented (local Video Warehouse + automated video classification/grading implemented 2026-11-30; video scoring v2/calibration, 5-pillar Account Quality Score, 14d/120h mature crawl cadence, and 30d/50-post median baseline + paid-boost ads gate implemented 2026-12-08; human per-video review callbacks & cloud projection remain Proposed). Updated: 2026-12-08.
Implemented locally: `app/feedcrawler-runner/feedcrawler/warehouse.py`, `feedcrawler/video_classifier.py`, `feedcrawler/channel_baseline.py`, and `feedcrawler/intelligence/{schemas,content_assessor,engagement,ranking,account_scoring,predownload_triage}.py` manage a single runner-local folder (`DATA_DIR/warehouse/` or `WAREHOUSE_DIR`) with `warehouse.sqlite3`, relative-only asset paths, per-post self-contained bundles (`videos/<platform>/<post_id>/`), checksum verification/restore, lossless `audio.m4a` extraction, normalized `script.txt` generation, local Apple Silicon `mlx-whisper` ASR, adaptive keyframes/OCR, multimodal LLM classification/grading (`auto_v3` with rubric auto-resolve + `value_score`), Bayesian engagement scoring (`engagement.v2`: `views`-based + disharmony ads gate for TikTok/YouTube/Bilibili and `likes_viewless` for Douyin, because Douyin's public web API always returns a constant `play_count=0` placeholder for non-owners), cross-rubric calibration (`ranking.v2`), 5-pillar Account Quality Score (`account_quality.v2`, zero LLM tokens, computed on every newly added channel during `account_pools.classify()` and persisted to `_catalog/jobs/*.json`, D1 `profile_stats` `aqs_*`, `_state/channel_baselines.json`, `/find_new`, and Control Center Tab 2), and the 3-tier evidence-based pre-download funnel (`CRAWLER_ACCOUNT_CADENCE_DAYS=14`, `CRAWLER_MIN_POST_AGE_HOURS=120`; Tier 1 multi-signal `Reach + SaveVol + Save/Like + Format-Aware Duration` with Tier-adaptive cutoffs, `Save-Depth Rescue`, `Anti-Clickbait`, `Paid-Boost Ads Gate`, and `Organic Viral Breakout >= 3x` protection; Tier 2 fail-open single-batch LLM caption triage before media download; Tier 3 weekly self-learning calibration into `_state/predownload_model.json` using `warehouse.sqlite3` + `rub_reco.sqlite3`, plus explicit-only `--apply` Grade-D low-value prune, and automatic post-backfill `enrich_warehouse_videos()`).
Remaining design scope: human per-video review callbacks, remote Telegram replica verification, and cloud catalog projection.

## Objective

Build a reusable account and video catalog with traceable source identity,
observations, evaluations, reviews, and retained media on this server plus
Telegram. Collection, classification, delivery, and storage are distinct states.

## Current behavior and gaps

| Current behavior | Required change before warehouse use |
| --- | --- |
| Links is a URL-to-topic routing table | Stable account identities and aliases |
| Post metadata is written as local sidecars | Queryable versioned observations/evidence |
| Sent_History skips delivered posts | Separate acquisition, retention and delivery state |
| Synced sent media is deleted | Retain verified local media before delivery/cleanup |
| Delivery_Status is latest per post | Preserve per-destination delivery attempts |
| delivery_results.json precedes sync/cleanup | Persist/reconcile each subsequent outcome |
| Account labels live in a metadata-only experiment | Versioned account labels, list membership and human decisions |
| Telegram IDs refer to messages | Verify copy availability and a restore procedure |

## Design boundary

- Cloud remains the control plane. Media never flows through Worker or into D1.
- Runner owns collection, validation, local asset retention and direct upload.
- Catalog storage placement is not yet selected. Compare extending D1 metadata
  with a server-local catalog before accepting a storage ADR.
- A server copy means durable retained content, not merely a file in crawl staging.
- Telegram is an additional delivery/access copy; transformed media must not be
  claimed byte-identical to the source.
- Topic/language constraints remain pilot proposals for accounts; video evaluation
  rules need a separate rubric. No automatic approval based on follower counts.
- Account labeling and video classification are separate workflows. Account labels
  describe the creator/channel and drive approved list membership. Video labels
  and quality grades describe one post/video and must never be copied from the
  account or inferred from account membership.
- When a video contains spoken audio, audio evidence is mandatory: obtain or
  generate a transcript, record its language/source/coverage, and inspect it
  before final classification or grading. Without a checked transcript, use
  `pending_audio_transcript` and do not treat caption or visual evidence as a
  final decision.

## Contract

Use [domain model](../../domain-model.md) as the only entity/field vocabulary.

1. Resolve accounts by platform-native ID; keep candidates unresolved otherwise.
2. Identify source posts separately from their video/photo/subtitle assets.
3. Preserve legacy history aliases when normalizing source IDs.
4. Append observations with observation time, source time, provenance and coverage.
5. Bind assessments to evidence and taxonomy/rubric/method versions.
6. Bind approvals to immutable assessment versions; handle callbacks idempotently.
7. Keep acquisition, review, local asset, upload, and cloud sync states independent.
8. Record checksum/size/variant/location for every retained media asset.
9. Keep source assets on this server even after successful Telegram upload.
10. Reconcile uncertain sends before retrying; do not assume exactly-once delivery.

## Intended operator flow

```mermaid
flowchart LR
    subgraph AccountTrack["Account Intake & Pools (Creator-level)"]
        A1["Shared URL / Candidate"] --> A2["Resolve Platform ID & Sample Posts"]
        A2 --> A3["Propose Account Labels"]
        A3 --> A4["Human Review"]
        A4 -->|"Approved"| A5["Small Topic Pools"]
    end

    subgraph VideoTrack["Video Warehouse & Grading (Post-level, Independent)"]
        B1["Discover & Validate Post"] --> B2["Retain Local Asset + Checksum"]
        B2 --> B3{"Spoken Audio?"}
        B3 -->|"Yes"| B4["Transcribe & Inspect Audio Gate"]
        B3 -->|"No"| B5["Classify & Grade Video (auto_v3 + engagement.v2)"]
        B4 --> B5
        B5 --> B6["Deliver via Routing Policy & Reconcile"]
    end

    A5 -.->|"Monitored supply (never copies labels)"| B1
```

Shared URL or candidate account -> resolve -> sample -> propose account labels -> review -> add approved account to lists.
Approval admits the account to curated pools; rejection leaves an auditable
decision without activating monitoring. Existing manually configured Links
continue to work until an explicit migration policy is accepted.

For monitored content: discover post -> acquire/validate -> detect audio ->
transcribe and inspect spoken audio when present -> retain evidence and asset ->
classify and evaluate that video independently -> deliver according to the
approved routing policy -> reconcile.
Whether every video requires approval before delivery remains a product choice;
account approval must not be silently treated as per-video approval.

## Design decisions still open

| Decision | Proposed starting point | Required before |
| --- | --- | --- |
| Catalog placement | Evaluate D1 metadata versus local SQLite with cloud projection | Schema implementation |
| Local archive root/capacity | Separate durable archive from staging/debug folders | Any retention change |
| Retention and disk pressure | No automatic deletion of retained originals; explicit quota behavior | Scheduled archival |
| Backup and restore objectives | Catalog backup plus periodic media/Telegram restore drill | Archive acceptance |
| Telegram fidelity | Track returned rendition separately; evaluate document upload if originals required | Replica guarantee |
| Evaluation rubric | Evidence-backed topics/languages; abstain on weak evidence | Review automation |
| Delivery gate | Decide account-level versus per-post review requirements | Routing integration |
| Existing data import | Read sources unchanged; preview mapping, conflicts and missing files | Catalog migration |

These are proposals, not accepted infrastructure choices. Record the selected
choices in ADR-0006 or a successor before implementing them.

## Implementation sequence after design acceptance

1. Resolve storage and retention decisions; define versioned schemas and migrations.
2. Implement identities/aliases, observations and evidence with offline invariants.
3. Add import preview, then explicit transactional catalog import. Preserve
   original manifests and provisional labels; never invent missing account IDs.
4. Add assessment review queue with admin authorization, stale-version handling,
   repeated-click safety, and audit history.
5. Add asset retention and replica reconciliation, including crash recovery.
6. Connect approved pools to planning after compatibility review of existing Links.
7. Validate restore, bounded disk usage, retries and rollout in development.

No automatic video classifier, OCR/ASR, new active platform, production rollout, or
automatic inactivity archival is required by this first design.

## Acceptance checks for future implementation

- Repeated URL forms and collection attempts resolve to the same account/post.
- Rename/alias handling preserves history without merging unrelated identities.
- Null counts, missing timestamps and access failures remain distinguishable.
- Every approved label has evidence, version, reviewer and decision timestamp.
- Repeated/conflicting callbacks cannot duplicate or overwrite accepted decisions.
- Multi-asset posts and multiple Telegram destinations remain individually traceable.
- Crash after upload but before sync yields an uncertain state and a reconciliation
  path, not an unconditional resend.
- A successfully delivered source file remains readable and checksum-valid locally.
- Missing/corrupt local files and missing Telegram messages are detected distinctly.
- Restore reconstructs usable media and its metadata relationships.
- Migration does not rewrite/deactivate existing Links or history without an
  explicit compatibility plan.

## Validation now

Design-only checks: cross-document terminology, current/proposed separation,
relative links, bounded onboarding documents, and comparison with runner
delivery/cleanup code. No live crawl, Telegram send, remote migration or deployment.

## Related

- [Architecture and decisions](../../decisions/README.md)
- [Operations](../../operations.md)
- [Intake experiment](../../../experiments/account-pools/account-intake-workflow-v1.md)
- [Taxonomy proposal](../../../experiments/account-pools/topic-taxonomy-v1.txt)
