# Product Context

Updated: 2026-12-11. This file owns product intent, not API or command reference.

## Purpose

FeedControl follows selected social accounts, collects videos and related
content, evaluates their meaning and usefulness, and builds a reusable account
and video catalog. The desired outcome is searchable records with complete,
traceable metadata and retained media on this server and Telegram.

Operator clarification (2026-11-28): the warehouse is where videos are
downloaded, retained, evaluated, graded and classified. Per-video evaluation
and grading (`auto_v3`, 4 rubrics, local `mlx-whisper` ASR, Apple Vision OCR,
and 65/15/20 content/engagement/recency scoring (`ranking.v2` / `engagement.v2`))
are now implemented in the local Video Warehouse (`warehouse.sqlite3`). Account
labeling/list membership remains separate from per-video grading.

Operator clarification (2026-12-01): autonomous account discovery is paused
(kept dormant behind `ENABLE_ACCOUNT_DISCOVERY=1`, default OFF) because
keyword-discovered accounts did not yet match the operator's mindset and style.
Account intake is currently manual: the operator sends video or profile links,
the runner performs a Level 2 deep check (full profile facts, full captions,
bounded 4-video sampling with subtitles/ASR + keyframes/OCR, and multimodal
LLM evaluation of creator persona, target audience, commercial intent, and
mindset/style), and the operator approves or rejects admission. Discovery can
be re-enabled later once evaluation quality and taste profiling mature.

## Current capability versus target

| Area | Current | Target |
| --- | --- | --- |
| Account monitoring | Profile links mapped to Telegram topics | Stable account identities, snapshots, activity and approved labels |
| Content collection | TikTok/YouTube/Douyin/Bilibili; local media and sidecars | Identified source posts with versioned observations and assets |
| Account information and lists | Level 2 deep account profiles + multimodal LLM/rule proposals, human review, Small Topic list membership, and `/find_new` + `/discovery` recommendations | Stable account labels and curated lists kept separate from video records |
| Video evaluation | Local `mlx-whisper` ASR, OCR, `auto_v3` multimodal classification & quality grading (100% of warehouse classified), plus music vocal/instrumental lyrics sync | Evidence-backed per-video classification, audio transcript review, evaluation and grading |
| Catalog | D1 account reviews/recommendations + local `warehouse.sqlite3` catalog and `app/rub-web` self-hosted viewer feed (`rub-reco-v2`) | Queryable account/post/asset/evidence relationships |
| Storage | Checksum-verified local Video Warehouse bundles (`warehouse.sqlite3`) + WAL-safe online SQLite backups + manifest-reconciled `telegram_replicas` | Verified local retention plus fully reconciled Telegram delivery references |
| Synchronization | Runner delivery status synced to D1 + local manifest replica reconciliation (`warehouse reconcile-replicas`) | Full reconciliation of catalog, local bundles, and remote Telegram copies |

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
No production multi-user rollout, autonomous pool auto-approval, or new active
platforms (Facebook/Instagram/Threads remain retained in-tree as inactive modules
for future development). Both the local operator Control Center (`127.0.0.1:8787`)
and the private self-hosted warehouse viewer (`app/rub-web`, protected by
access-token session auth on Cloudflare Tunnel) are supported.

## Canonical references

- [Current state](current-state.md): implemented behavior and deployment unknowns.
- [Domain model](domain-model.md): terminology and proposed data contract.
- [Architecture](architecture.md): current components, APIs and schema.
- [Operations](operations.md): current run/recovery procedures and future workflow.
- [Warehouse design](specs/active/content-warehouse-v1.md): acceptance and open choices.
- [Account-pool experiment](../experiments/account-pools/README.md): provisional evidence.
