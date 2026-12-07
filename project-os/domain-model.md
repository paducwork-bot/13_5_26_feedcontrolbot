# Domain Model

Status: Proposed design, 2026-11-24. No new database schema is implemented.
Current storage is described in [architecture](architecture.md); implementation
requires the [warehouse spec](specs/active/content-warehouse-v1.md).

## Vocabulary and identity

| Entity | Meaning | Proposed identity |
| --- | --- | --- |
| Account | One creator/channel on one platform | (platform, platform_account_id) after resolution |
| Account snapshot | Profile facts observed at a particular time | snapshot_id plus account reference |
| Post | Source publication: video, image album, text, or mixed media | (platform, platform_post_id) |
| Video | A video media item belonging to a post | asset_id plus post reference |
| Asset | One retained file or sidecar, including renditions | asset_id; checksum identifies bytes |
| Observation | Source facts captured at a particular time | observation_id plus subject reference |
| Evidence | Bounded source excerpt/reference supporting a claim | evidence_id plus subject/observation reference |
| Account assessment | Versioned derived judgment about an account's themes, language and activity | assessment_id plus version |
| Video assessment | Versioned derived judgment about one video/post's content and quality | video_assessment_id plus version |
| Review | Operator decision on one assessment version | review_id |
| Pool | List of approved accounts for one Small Topic | membership derived from approved topic tags |
| Run | One collection/delivery execution | run_id |
| Delivery | An attempt to send a post to a destination | attempt_id plus post/chat/thread references |
| Replica | Location/state of an asset copy | asset_id plus storage location |

A source post can contain several videos/photos. Do not call an album a video
or use its asset count as the number of posts. `Account` and `Video` are
different catalog subjects: an account is the creator/channel; a video is one
published media item owned by that account.

Existing runner post_id and history_id identify posts. The D1 columns named
video_id in Sent_History and Delivery_Status also store post history keys;
they are NOT asset IDs. Keep existing contracts compatible until migration.

## Account and post contract

- Platform-native IDs are strings and scoped by platform. Handles, display
  names, profile URLs, and folder names are mutable attributes, not primary keys.
- An unresolved intake candidate gets a local candidate ID and stays outside
  the canonical account catalog until platform identity is established.
- A post references its creator account. Preserve canonical URL and observed
  URL aliases rather than creating a new identity for each shared URL.
- Current history keys are generally platform:post_id; legacy raw IDs, URLs,
  and hash fallbacks also exist. Importers must preserve aliases, flag ambiguity,
  and never silently merge hashes into verified platform IDs.
- Local sanitized path components are storage names only.

## Observations and evidence

Snapshots are append-only after collection. Corrections create a new observation
with provenance rather than rewriting the original observation.

Minimum fields: subject reference, observed_at, source_ref, collector/version,
collection status, and coverage. Source published_at is distinct from observed_at.
Store normalized timestamps with an explicit timezone; preserve raw timestamps
when conversion is uncertain. New normalized fields use English snake_case,
null for unknown values, numeric counts, and unchanged source-language text.

Evidence records identify type (bio, caption, hashtag, metadata, subtitle,
spoken_audio, on_screen_text, manual_review), source reference, observation,
and the bounded excerpt/time segment actually inspected. Links alone are not
proof of a claim. Exclude cookies, tokens, signed CDN URLs, and raw secret-bearing
HTTP responses from catalog evidence.

A sample of the latest observed posts does not prove full profile coverage.
Record pagination/pinning limits and failed access. Metadata-only sampling does
not establish spoken language, accuracy, originality, or teaching quality.

## Account labels versus video classification

These are separate workflows and must never share a result implicitly:

- **Account labeling** records durable creator/channel themes, language and
  activity information from profile facts and a bounded sample of posts. After
  human approval, those labels place the account in one or more Small Topic
  lists/pools. This is metadata about the account, not classification of each
  video.
- **Video classification** assigns topics and content attributes to one source
  post/video using that video's own metadata, subtitles/transcript, audio and
  visual evidence when available. It does not change the account's labels.
- **Video quality grading** evaluates usefulness, accuracy, originality, audio,
  visual and production signals according to a separate versioned rubric. An
  account consistency score is not a video grade.

Audio is a required evidence gate for video review. If media inspection shows a
spoken-audio track, the workflow must obtain or generate a bounded transcript
and inspect that text before assigning a final video topic or quality grade.
Platform subtitles count as transcript evidence only when their source,
language and coverage are recorded. Audio with no checked transcript leaves the
video `pending_audio_transcript`; caption-only or visual-only classification is
not final.

An account can have many videos, and an account label does not prove
that every video has that topic or quality. Reviews must identify the exact
subject (`account_key` or `post_key`/`asset_id`) and assessment version.

## Assessments and reviews

Assess account themes separately from per-post content. Account and video
assessments each record evidence IDs, taxonomy/rubric version, method/model
version where relevant, proposed labels, uncertainty, and supersession of an
earlier assessment. They are separate records and may have different review
states.

Account proposal constraints inherited from the pilot: up to three small-topic
IDs and two content-language codes. Big topics and pool membership are derived.
These limits are not automatically imposed on video classification; video topic
cardinality and labels require a separate versioned contract. Taxonomy lives in
the experiment until a versioned contract is adopted. Do not silently rename
stable topic IDs.

Review states: pending_review, approved, rejected. Each decision records reviewer,
time, subject, and exact assessment version. Approval makes only that version
authoritative. New evidence produces a new pending review; old approvals remain
auditable. Repeated callbacks return the stored decision; conflicting/stale
callbacks must not overwrite it.

Account consistency, video topical fit, activity, popularity, and video content
quality are separate judgments. Pilot consistency scores are manual and
uncalibrated, not a general quality score or video grade. Missing evidence
allows abstention.

## Independent state dimensions

| Dimension | Proposed states | Rule |
| --- | --- | --- |
| Account identity | unresolved, verified, merged | Merges preserve aliases/history |
| Account monitoring | candidate, active, paused, archived | Archive is reversible |
| Collection attempt | pending, running, succeeded, failed | Access failure is not inactivity |
| Review | pending_review, approved, rejected | Decision binds one assessment version |
| Local asset | pending, validated, missing, corrupt | Validation and checksum required |
| Telegram upload | pending, sent, failed, uncertain | Uncertain sends require reconciliation |
| Cloud synchronization | pending, synced, failed | Independent of upload success |

These are design values, not current API enum values. Current markers include
crawled/failed_download/dry_run; delivery payloads use sent/failed. A successful
Telegram send followed by cloud failure must not become a failed upload.

## Storage and preservation

- Current: D1 stores topics/links/history/latest delivery; runner owns files and
  manifests. Successful synced media is deleted, so local output is staging.
- Target: this server retains validated original/selected source files and
  metadata, while Telegram provides a delivery copy and access references.
- Proposed asset metadata: checksum algorithm/value, byte size, media type,
  duration/dimensions, variant, local location, validation time, provenance.
- Telegram replica metadata: chat ID, thread ID, message IDs, returned file IDs
  when available, delivery attempt/time/status. Do not assume Telegram preserves
  byte identity; model transformed copies as distinct variants.
- Catalog metadata database placement, backup location, capacity and retention
  remain design choices. No new database/service is selected by this document.
- Run manifests explain execution; they are not the catalog or proof of backup.
  Debug artifacts are not durable content assets.
- No cleanup may be considered warehouse-safe until local retention and restore
  have been verified. See [operations](operations.md) for current behavior.
