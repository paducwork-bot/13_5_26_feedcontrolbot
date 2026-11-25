# Decisions

Architecture-affecting decisions are recorded here in ADR form. Read this file before changing project structure, cloud/runner responsibilities, database ownership, Telegram delivery flow, or Project OS layout.

## ADR-0006 - Separate Warehouse Records From Delivery Runtime

Implementation authorization updated 2026-11-25: the operator requested deletion
of confirmed missing links and implementation of the remaining account-pool flow.
Use D1 for canonical account/post metadata, immutable observations/assessments,
review decisions, leased intake jobs and pool projections. Keep media local.
Unknown platform identities stay in intake jobs; URLs are not account IDs.
Only the latest assessment may be approved; transactional projection caps each
Small Topic pool at 50, with a replenishment target of 30. Discovery policies
search by platform and language only to find candidates; a pool represents
one Small Topic; language and platform do not create separate pool variants.
Shared links require human review. Discovery auto-approval is policy-controlled
and requires sufficient fresh evidence; failures never imply inactivity.
Existing manual Links remain operational. Approval projects the primary topic
to the legacy single-destination route while all small topics stay in the catalog.
Previously authorized not-found link removal is extended to repeated explicit
not-found observations, with lifecycle evidence retained.

Proposed, 2026-11-24, for `project-os/specs/active/content-warehouse-v1.md`.

The account/video warehouse will preserve stable identities, append-only
observations, evidence, classifications, reviews, local asset manifests, and
Telegram delivery references. It will extend the existing control model without
turning the Worker into a media relay. The runner remains responsible for crawl
execution, local media, validation, direct Telegram upload, and run manifests;
the cloud remains responsible for control records and synchronization.

The catalog and review queue are not implemented by this ADR. The operator
confirmed design-only scope on 2026-11-24. Catalog database placement, durable
local storage, retention, restore objectives and video review gates are still
open in the [design spec](../specs/active/content-warehouse-v1.md).
Existing delivered-media cleanup is NOT warehouse retention. Schema/API work
requires accepted storage decisions and implementation authorization first.

## ADR-0007 - Bounded Agent Context and Document Ownership

Accepted, 2026-11-24, under the requested documentation standardization.
This refines ADR-0003 without changing application architecture.

AGENTS.md, current-state.md and the Project OS map form the bootstrap context,
with a combined ceiling of 260 lines. Other canonical files are loaded by task.
The [document map](../README.md) assigns each fact one owner. App READMEs link
to policy; current-state holds current truth rather than complete run history.

Earlier state is preserved under referral/history, outside bootstrap context.
Runtime reports remain outside Project OS. A read-only documentation checker
enforces local file links, bootstrap size limits and tracked artifact exclusions.
This reduces default reading cost but requires maintained routes and links.
No catalog schema, retention behavior, deployment or file deletion is introduced.

## ADR-0005 - Direct YouTube With Ordered Fallback

Accepted, 2026-11-22, following the requested downloader replacement.

The inactive YouTube module uses installed yt-dlp first and the benchmarked,
pinned youtube-dl revision as fallback. Media transfer uses extractor/CDN access,
FFmpeg muxing, isolated staging and mandatory validation. Optional subtitle
retrieval is separate from media success. The retired desktop and third-party
web downloader implementations are removed. No cloud relay, Telegram behavior
expansion or YouTube allowlist activation is introduced.

Extractor changes may break either backend. The runner requirements include
both implementations; the fallback must not silently resolve to the old PyPI
release. Account authentication remains a separate future integration.

## ADR-0004 - Direct TikTok And Douyin Provider

### Status

Accepted, 2026-11-22, following the requested full replacement of Savetik/Seekin.

### Decision

Use a runner-local provider with pinned upstream signing, transport and parser
components from Evil0ctal/Douyin_TikTok_Download_API commit
ed4ec42534b1194f8d8c18be7b4ba493334f5321. Vendor the required import closure under
`feedcrawler/_vendor/dtk`, namespace imports, retain Apache-2.0 license and
provenance, and omit eager package exports. No dependency on the ignored referral
checkout, upstream REST service, database, queue or Go downloader is introduced.

Chrome supplies a coherent session. Native signed web API calls resolve posts;
profile discovery can retry through the site's own SDK. Runner HTTP transfers
validate media before promotion and keep per-post deadlines. Only TikTok and
Douyin are active; other modules remain inactive. Telegram/D1 boundaries stay
unchanged. Remote Worker deployment is a separate action.

### Consequences

Platform signature/session changes require maintaining the pinned subset.
Douyin profile browsing may require login/verification even when video URLs
work as a guest. `ffprobe` becomes required. The provider rejects watermarked
fallbacks and unsupported album formats instead of silently sending partial
content. Failed posts retain retry eligibility.

## ADR-0001 - Reorganized Repository Into `/project-os` And `/app`

### Status

Accepted

### Date

2026-05-31

### Context

The repository had two application areas and needed clearer separation between project knowledge and application source code.

### Decision

Application code lives under `/app`.
Project knowledge lives under `/project-os`.
The existing split between `feedcontrol-cloud` and `feedcrawler-runner` is preserved under `/app`.

### Consequences

Future agents should treat `/app` as the implementation area and `/project-os` as the canonical knowledge area.

## ADR-0002 - Keep Telegram Media Upload In The Runner

### Status

Accepted

### Date

2026-05-31

### Context

Crawler output can include large media files. Sending those files through the Cloudflare Worker would add duplicate upload bandwidth and increase timeout, request-size, and runtime risk.

### Decision

The runner sends crawled media directly to Telegram. The cloud Worker does not relay media files.

### Consequences

Cloud remains the control plane for topics, links, history, and delivery status.
Runner owns crawling, local file output, direct Telegram upload, and sent/failed delivery metadata sync back to cloud.

## ADR-0003 - Consolidate Project OS For AI Agents

### Status

Accepted

### Date

2026-05-31

### Context

The previous Project OS used many small files grouped by human organizational categories. That created duplicate context and made future coding agents read too many files before acting.

### Decision

Project OS now uses a small set of canonical AI-first files:

- `current-state.md`
- `context.md`
- `architecture.md`
- `engineering.md`
- `setup.md`
- `safety.md`
- `decisions/`
- `specs/`

Root `AGENTS.md` is the primary agent entry point.

### Consequences

Future agents should update canonical files instead of recreating old numbered folders or one-off reports.
