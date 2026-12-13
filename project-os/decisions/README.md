# Decisions

Architecture-affecting decisions are recorded here in ADR form. Read this file before changing project structure, cloud/runner responsibilities, database ownership, Telegram delivery flow, or Project OS layout.

## ADR-0011 - OnlyDict-Aligned Multi-Language Subtitle Pack & Mobile Learning Player (`rub-web` <-> `language-extension`)

Accepted, 2026-12-08.

To equip `app/rub-web` with bilingual subtitles, non-Latin reading guides (Pinyin, Romaji, Korean Romanization, Cyrillic/Thai/Arabic transliteration), OnlyDict-identical settings/controls, and a mobile-first UX while preparing for future convergence with sibling project `projects/learning/language-extension` (OnlyDict):

- **Canonical multi-language subtitle pack (`onlydict.subtitle_pack.v1`):** Runner module `feedcrawler/subtitle_translate.py` (`warehouse translate-subtitles` and Stage 6 of `enrich_warehouse_videos()`) parses and deduplicates rolling VTT/SRT cues once and writes per-bundle `transcripts/sub_pack.json` (canonical `cues[]` with `sourceTransliteration` plus extensible `translations[lang]` map) alongside standard `transcripts/sub_translated_<lang>.vtt` sidecars. Vietnamese (`vi`) is pre-generated first; adding future languages appends under `translations[lang]` via `SUBTITLE_TARGET_LANGS` without duplicating cue timelines.
- **Strict read-only Warehouse preservation:** `app/rub-web` reads `sub_pack.json` and source VTT/SRT files read-only via `GET /api/v1/media/:platform/:postId/subtitles/:index/timeline?targetLang=...`. Per-user subtitle preferences (`viewer_subtitle_settings`) and on-demand multi-language translation / token lookup caches (`subtitle_translation_cache`) live in `rub_reco.sqlite3` so `warehouse.sqlite3` stays strictly read-only.
- **1:1 contract parity with `language-extension`:** `app/rub-web/shared/subtitle-contracts.ts` mirrors OnlyDict's `UserSettings` video keys, `VIDEO_SUBTITLE_LANGUAGE_OPTIONS`, `SubtitleCue`, and `tokenizeSubtitle` heuristics so future monorepo/shared-package merging (`@workspace/shared`, local dictionary lookup, Better Auth `userId`, and OnlyDict Expo Mobile video player reuse) requires zero data migration.
- **Dedicated mobile touch design:** Portrait mobile (`<= 650px`) uses caption-safe subtitle positioning, a compact cue control pill (`« ↺ » ↕ 👁 Dừng câu`), a right-edge thumb rail (`CC`, `Sub`, `Cài đặt`), touch-to-reveal spoiler, a half-screen Subtitle List bottom sheet keeping the video playing above, and a native Settings bottom sheet with quick chips and live preview — serving as the reference mobile player blueprint for OnlyDict Mobile as well.

## ADR-0010 - Separated Viewer Profile (`rub-web`) vs Warehouse & Discovery Profile + Auto-Enrichment

Accepted, 2026-12-06.

To introduce TikTok-style personalized video recommendation on `app/rub-web` without distorting warehouse curation or blocking future multi-user authentication:

- **Strict two-profile separation:**
  - **Viewer Profile (`DATA_DIR/rub-web/rub_reco.sqlite3`)**: per-`user_id` behavioral state (watch duration, completion ratio, replays, quick-skip penalties, ❤️ likes, 🔖 saves, details views, short-term session mood, and 14-day decayed long-term feature affinities). Keeps `warehouse.sqlite3` strictly read-only and exposes an auth-agnostic `resolveUserId` hook so merging into an authenticated multi-user app requires no schema or formula changes.
  - **Warehouse & Discovery Profile (`warehouse.sqlite3` + D1 `User_Taste_Sources` / `User_Taste_Profiles`)**: supply-side inventory and creator discovery governance. Viewer swipe signals never auto-mutate Discovery taste sources; operators inspect Supply-vs-Demand side-by-side on the local dashboard instead.
- **Four-stage transparent formula (`rub-reco-v2`, upgraded 2026-12-10 from `rub-reco-v1`):** Combines watch/interaction reward $R \in [-1.0, +2.0]$, two-speed memory (Session Mood + 14-day Long-Term EMA), zero-cost video cognitive-load/arousal profiling (`reco-psychology.ts`), real-time session cognitive fatigue accumulation + automatic `relief` palate-cleanser injection, implicit `mood_pivot` when quick-skipping videos that match established long-term taste, `FlowLock` to respect deep-focus streaks, 4-bucket circadian `viewer_time_affinities` (`morning`/`afternoon`/`evening`/`late_night`), Method A scientific demographic cold-start priors from optional `birth_date` + `gender` decaying exponentially to `0%` (`0.22 * exp(-N/15)`, with birth-date zodiac/numerology strictly isolated to a 0%-weight UX comparison card), satiation penalties, dynamic waveform slot mixing (`exploit`/`relief`/`explore`/`fresh`), and sliding-window diversity (creator gap `>= 4`, max 2 consecutive same `primary_topic`).
- **Loopback-only admin boundary & tunnel access protection:** `rub-web` exposes `/api/internal/reco/*` strictly to direct loopback callers (rejecting any request carrying proxy/Cloudflare headers or non-loopback `Host`) for consumption by the 3-tab local Control Center (`tools/dashboard_server.py` + `tools/dashboard_views.py` at `127.0.0.1:8787`). Non-loopback Cloudflare Tunnel traffic to `rub.mexxai.com` is protected via `RUB_ACCESS_TOKEN` (HMAC-SHA256 signed `HttpOnly; SameSite=Lax; Secure` `rub_session` cookie via rate-limited `POST /api/auth/login`, `Cache-Control: private` on media, and Same-Origin CSRF checks on all mutating `/api/v1/*` and `/api/auth/*` POST routes).
- **Automatic post-ingest warehouse enrichment:** `feedcrawler.warehouse.enrich_warehouse_videos()` (`warehouse enrich`) runs missing audio extraction, local `mlx-whisper` ASR, `auto_v3` multimodal LLM assessment, and Bayesian engagement rescoring automatically after daily crawls (`run_daily.py`) and approved sample promotions (`account_pools.py`).

## ADR-0009 - Self-Hosted Warehouse Video Feed Web (`app/rub-web`, `rub.mexxai.com`)

Accepted, 2026-12-06.

To provide a TikTok/Reels-style vertical scrolling experience directly over the local Video Warehouse (adapted from `hackvideo`), we added `app/rub-web` while preserving ADR-0002 (media stays outside the Cloudflare Worker and D1):

- **Zero third-party embeds:** All YouTube IFrame API, TikTok embed, and Douyin embed providers plus PostgreSQL/Better Auth dependencies from `hackvideo` are removed. Every video plays natively through HTML5 `<video>` with strict `frame-src 'none'` CSP.
- **Direct live Warehouse index:** Fastify 5 reads `app/feedcrawler-runner/data/warehouse/warehouse.sqlite3` read-only via Node's built-in `node:sqlite`, refreshing automatically when `warehouse.sqlite3` or its WAL changes. No duplicate database or media copy is maintained.
- **Range media streaming & confinement:** `/api/v1/media/:platform/:postId/{video,poster,subtitles/:index}` verifies canonical path containment under `WAREHOUSE_DIR` asynchronously (`fs.promises.realpath` + cached root realpath), streams MP4 with HTTP `206 Partial Content` byte ranges (capping open-ended chunks at 2–4 MiB for responsive scrubbing over tunnels), serves extracted frames, and serves WebVTT (converting `.srt` on the fly when needed).
- **Local daemon + Cloudflare Tunnel exposure:** Runs on `127.0.0.1:3220` via LaunchAgent `com.feedcontrolbot.rub-web` and is exposed at `https://rub.mexxai.com` through existing Cloudflare Tunnel `mac-m4`.

## ADR-0008 - Telegram-First `/find_new` Recommendations & Durable Taste Profiles

Accepted, 2026-12-04.

New-account recommendations (`/find_new`, D1 migration `0008_recommendation_requests.sql`) are separated from dormant autonomous discovery (`ENABLE_ACCOUNT_DISCOVERY=0`) and manual `Intake_Jobs`:

- **Single confirmation at Worker:** The Worker has no LLM binding, so `/find_new` uses deterministic constraint parsing, locks confirmation via a clarification gate (`unresolved_fields_json`) and `(request_id, draft_version)` optimistic locking, and exposes private-chat-only `rec:*` callbacks plus authenticated `/api/recommendations/*` runner routes.
- **Method A (new external accounts only):** Claim payloads include all existing `Accounts` and `Links` as strict exclusions (enforced pre- and post-snapshot). Candidates can be promoted to manual `/intake` review via inline buttons.
- **Durable taste profiles without relaxing hard constraints:** `User_Taste_Sources` (backfilled and maintained atomically by SQLite triggers on `Links` insert and `Account_Reviews` approval, never deleted on lifecycle `Links` cleanup) feeds `User_Taste_Profiles` via `taste_profile.py` using account-balanced weights (1.0 per account), a stable `warehouse.sqlite3` fingerprint independent of `updated_at` and ignoring `video_language` on `music_only`/`silent` rows, and conditional `built_revision` commits. Taste signals guide query flavor and ranking only; they never relax or override confirmed hard constraints.
- **Preserved evidence & transparent verification:** Shared `search_platform_candidates()` preserves `matched_post_id`/`matched_post_url` into Level 2 snapshot inspection. Criteria lacking observed evidence (e.g., empty `region` on YouTube/Bilibili) are labeled `partial_unverified` (`unverified_fields`) and ranked strictly below `verified` candidates. Sample previews upload directly from the runner to Telegram; media stays outside the Worker and D1.
- **Scheduled `/discovery` on the `/find_new` engine (`0010_scheduled_discovery.sql`, `0011_discovery_limit_range.sql`):** Autonomous discovery runs on top of the `/find_new` recommendation pipeline via `Discovery_Schedules` and `Recommendation_Requests(max_results, request_source)` rather than waking legacy keyword-only `Discovery_Policies`. Controlled interactively via Telegram `/discovery` (on/off, daily count 3–20, 1-sentence prompt or pure taste profile, 12h–7d interval, platform toggles, immediate Run now) and triggered atomically on idle `POST /api/recommendations/claim` polls while manual `/find_new` requests keep priority. Runner ranking always favors high followers plus consistent median views and likes (penalizing 1-hit wonders), and every candidate still requires human approval (`➕ Duyệt` / `👎 Bỏ`).

## ADR-0006 - Separate Warehouse Records From Delivery Runtime

Level 2 deep account evaluation and dormant discovery flag accepted 2026-12-01:
the operator approved storing full observed channel facts (`Account_Snapshots`:
bio, bio_link, verified, content_count, following_count, region, commercial
flags, public demographics when declared, aggregate post stats), full post
captions/tags/duration/saves/music plus bounded transcripts and Apple Vision
OCR (`Post_Observations`), and structured creator persona, target audience
(gender + broad age groups + confidence), commercial intent, and mindset/style
summaries (`Account_Assessments`, D1 migration `0007_account_deep_profile.sql`).
Each manual check samples up to 3 videos (`ACCOUNT_DEEP_SAMPLE_VIDEOS=3`:
shared video, newest, highest-viewed) for subtitles/local `mlx-whisper` ASR and
up to 6 temporary keyframes passed to the multimodal LLM (with automatic
text-only fallback; temporary media/frames are never stored in D1 and are
cleaned up after assessment). Autonomous keyword discovery (`/discover`,
`/api/catalog/discovery*`, runner search) is retained dormant and CLOSED by
default (`ENABLE_ACCOUNT_DISCOVERY=0` on both Worker and runner; dev D1
`Discovery_Policies.enabled=0`) so it can be cleanly re-enabled later when
evaluation accuracy and taste alignment mature; periodic lifecycle checks use
lightweight metadata-only collection (`collect_light`).

Local Video Warehouse implementation accepted 2026-11-30: the operator approved
consolidating retained videos into a single runner-local folder
(`app/feedcrawler-runner/data/warehouse/`, overridable via `WAREHOUSE_DIR`) with
a local SQLite index (`warehouse.sqlite3`), relative-only asset paths, per-post
self-contained bundles (`videos/<platform>/<post_id>/{manifest.json, media/,
audio/, transcripts/, metadata/, assessments/}`), lossless `audio.m4a` extraction
via `ffmpeg`, normalized `script.txt` generation, local Apple Silicon ASR via
`mlx-whisper`, and verified sha256 migration from legacy `_archive/` and staging.
Media, audio, transcripts, and assessments remain local to the runner; D1 stays
the cloud control plane for accounts, pools, routing, and delivery sync.

Implementation authorization updated 2026-11-25: the operator requested deletion
of confirmed missing links and implementation of the remaining account-pool flow.
Use D1 for canonical account/post metadata, immutable observations/assessments,
review decisions, leased intake jobs and pool projections. Keep media local.
Unknown platform identities stay in intake jobs; URLs are not account IDs.
Only the latest assessment may be approved; transactional projection caps each
Small Topic pool at 50, with a replenishment target of 30. Discovery policies
search by platform and language only to find candidates; a pool represents
one Small Topic; language and platform do not create separate pool variants.
Shared links and discovery candidates require human review. Automatic pool
admission is disabled until a validated quality rubric exists; failures never
imply inactivity.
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
