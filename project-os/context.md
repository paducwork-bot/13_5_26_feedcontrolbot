# Product Context

Updated: 2026-12-01. This file owns product intent, not API or command reference.

## Purpose

FeedControl follows selected social accounts, collects videos and related
content, evaluates their meaning and usefulness, and builds a reusable account
and video catalog. The desired outcome is searchable records with complete,
traceable metadata and retained media on this server and Telegram.

Operator clarification (2026-11-28): the warehouse is where videos are
downloaded, retained, evaluated, graded and classified. Per-video evaluation
and grading are required product capabilities, currently Planned. Account
labeling/list membership and Telegram delivery alone do not fulfill this scope. A video
quality rubric and grading scale still need definition; account topic
consistency is not a video quality grade.

Operator clarification (2026-12-01): autonomous account discovery is paused
(kept dormant behind `ENABLE_ACCOUNT_DISCOVERY=1`, default OFF) because
keyword-discovered accounts did not yet match the operator's mindset and style.
Account intake is currently manual: the operator sends video or profile links,
the runner performs a Level 2 deep check (full profile facts, full captions,
bounded 2–3 video sampling with subtitles/ASR + keyframes/OCR, and multimodal
LLM evaluation of creator persona, target audience, commercial intent, and
mindset/style), and the operator approves or rejects admission. Discovery can
be re-enabled later once evaluation quality and taste profiling mature.

## Current capability versus target

| Area | Current | Target |
| --- | --- | --- |
| Account monitoring | Profile links mapped to Telegram topics | Stable account identities, snapshots, activity and approved labels |
| Content collection | TikTok/YouTube/Douyin/Bilibili; local media and sidecars | Identified source posts with versioned observations and assets |
| Account information and lists | LLM/rule-proposed account labels from metadata, with human review and Small Topic list membership; no video classification | Stable account labels and curated lists kept separate from video records |
| Video evaluation | No per-video classification or quality grading; spoken audio is not transcribed by the current runtime | Evidence-backed per-video classification, audio transcript review, evaluation and grading |
| Catalog | D1 account reviews and sampled post observations; routing/delivery records and local files | Queryable account/post/asset/evidence relationships |
| Storage | Checksum-verified local archive before delivered staging cleanup | Verified local retention plus Telegram delivery references |
| Synchronization | Runner delivery status synced to D1 | Reconciliation of catalog, files and Telegram copies |

The target column is design-only. The existing pipeline does not wait for
classification approval, and sent history is not a video archive.

## Users and outcomes

- Admin: selects monitored accounts and destinations; later reviews proposed
  account/content labels before admitting them to curated pools.
- Operator: inspects runs, resolves access failures, reconciles delivery, and
  eventually verifies archive completeness and restores retained content.
- Coding agent: reads a bounded task route and can distinguish implemented,
  proposed, historical, and unverified behavior.

## Product requirements

- Preserve stable source identity even when handles or URLs change.
- Keep observed facts, derived assessments, and review decisions separate.
- Preserve original text and record source, observation time, and evidence.
- Evaluate account themes separately from individual video themes.
- Keep unknown data unknown; activity and popularity do not establish quality.
- Make repeated collection/review/sync safe to retry without duplicate records.
- Retain reusable media and enough metadata to locate both storage copies.
- Keep heavy work and media transfer on the runner; cloud owns control metadata.

## Boundaries

Development resources only. No media relay through Worker or media blobs in D1.
No production rollout, autonomous account discovery, autonomous approval, new
active platforms, or universal quality score is included in the current scope.
A local operator dashboard exists; a separate public frontend is not planned here.

## Canonical references

- [Current state](current-state.md): implemented behavior and deployment unknowns.
- [Domain model](domain-model.md): terminology and proposed data contract.
- [Architecture](architecture.md): current components, APIs and schema.
- [Operations](operations.md): current run/recovery procedures and future workflow.
- [Warehouse design](specs/active/content-warehouse-v1.md): acceptance and open choices.
- [Account-pool experiment](../experiments/account-pools/README.md): provisional evidence.
