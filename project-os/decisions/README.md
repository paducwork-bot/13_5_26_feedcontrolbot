# Decisions

Architecture-affecting decisions are recorded here in ADR form. Read this file before changing project structure, cloud/runner responsibilities, database ownership, Telegram delivery flow, or Project OS layout.

## ADR-0015 - Bounded iOS background video transfers

Accepted for local source, 2026-12-17.

WebKit can suspend the feed when the viewer switches apps. The service worker identifies missing versioned media while visible. The iOS shell hands that list to a background `URLSession` and imports completed objects into the existing playback cache on return. This preserves a single eviction policy for playback and limits temporary native storage to 32 MiB alongside a quota-aware 960 MiB disk cache.

The bridge accepts only the Rub feed origin and bounded media paths. Native code keeps HttpOnly credentials out of JavaScript and scopes staged files to the session. Only the foreground can rotate OnlyDict refresh tokens. iOS controls transfer timing and cache eviction. No changes to warehouse retention, D1 or Worker media handling.

## ADR-0014 - Continuous 0–100 Focus State, Single-Language Immersion & Surface-Separated Exercises (`rub-reco-v4.0`)

Accepted for local source (Phase 1–3 implementation; Phase 4–5 Proposed), 2026-12-14.

To evolve `app/rub-web` from `rub-reco-v3.1` into sustained, single-language deep learning without breaking playback stability or existing OnlyDict contracts:

- **Persistent decoupled Focus state (`viewer_focus_state`) with pure reads and idempotent writes:** Store per-user `(confirmed_score, resolved_zone, exercise_intensity, focus_language, soft_anchor_score, soft_anchor_started_at, soft_anchor_ttl_sec, soft_anchor_expires_at, mid_video_muted_until, updated_at)` in `rub_reco.sqlite3`. `focusScore` (0–100), `exerciseIntensity` (0–1), `effectiveBandShift`, and `cognitiveFatigue` operate independently so skipping exercises never drops Focus and errors lower difficulty instead of exiting Focus. All GET/bootstrap/feed/dashboard reads evaluate decayed effective focus without mutating `viewer_focus_state`. Every state-mutating write evaluates `(preScore, preZone)` inside one SQLite `BEGIN IMMEDIATE` transaction before applying bounded `delta ∈ [-12, +10]`, deduplicating watch events by `UNIQUE(user_id, event_id)` and exercises by `submission_id`.
- **Single zone authority with exact ±3 hysteresis:** Remove hard `0.78`/`0.46` floors and disallow phase overrides of `resolvedZone`. Only `resolveFocusZone(score, prevZone)` determines zone transitions (`chill -> balanced` at `>= 33`, `balanced -> chill` at `<= 27`, `balanced -> focus` at `>= 73`, `focus -> balanced` at `<= 67`). `softAnchor` decays linearly `w(t) = max(0, 1 - elapsed / ttl)`.
- **Log-duration progression curve & strict single-language immersion:** Score video duration continuously along 0–100 (`15 -> 30–45s`, `30 -> ~3m`, `50 -> 5–6m+`, `70+ -> 10m+` with graceful fallback `>=600s -> >=300s -> >=180s`), lifting `recentlyShowedLong` and `consecutiveHighLoad` penalties during Focus. When `resolvedZone === "focus"`, enforce 100% `focusLanguage` filtering across ranking, fallback pools, language-pure micro-breaks (`20–90s`, up to `150s` for `zh`), exercises, and frontend queue/prefetch invalidation; keep soft 80–90% preference in upper Balanced (`50–69`).
- **Surface-separated exercises & feature-flag rollback:** Separate `mid_video_check`, `post_video_recall`, and `deep_practice` surfaces and cooldowns (`viewer_exercise_surface_state`) while preserving backward-compatible `cloze` fields. Support 2-slide recall groups (`exerciseGroupId`: `cloze_vocab` + `pattern_cloze`/`listening_check`/`chunk_order`) with group-aware pruning and video-only HLS preload budgeting. Guard each vertical slice with independent feature flags (`focusV4Enabled`, `midVideoCheckEnabled`, `recallPairEnabled`, `deepPracticeEnabled`, `examBankEnabled`) so any feature rolls back cleanly without destructive schema drops.

## ADR-0014 - Observed recommendation delivery and playback coverage

Accepted for local development, 2026-12-14.

- Keep pending ranked decisions in process memory (8,192 entries, six-hour lookup limit). Bind opaque random IDs to viewer, session and video. Drop attribution on restart, expiry or mismatch. Continue recording ordinary watches. Continue the queue using the pinned video count if context is unavailable.
- Create `viewer_impressions` on local `rub_reco.sqlite3` startup. Persist assignment metadata only on active display or a matching watch, at most 5,000 per viewer. Link the first watch regardless of arrival order. Pruning a watch clears the link. Reset and account deletion clear impressions. No warehouse or remote schema changes.
- Keep the computed signal type, attention, quick-skip and study indicators with the event in `signals_json`. No historical reclassification or model-driven changes to ranking. Raw viewing data remains local to the recommender.

## ADR-0013 - Archive safety, delivery recovery and learner sync

Accepted for local source, 2026-12-14.

- Archive decisions and projection changes commit in a single D1 batch. The runner validates the platform, profile URL, bundle path and manifest before cleanup. It keeps the SQLite rows until file removal succeeds. Unknown owners require review.
- Daily delivery records each Telegram outcome under the run directory. Retention and cloud acknowledgements have separate checkpoints. Recovery never sends to Telegram. A timeout before the first durable receipt still needs independent verification.
- Rub-Web adds `viewer_profiles.removed_languages_json` on local startup. Explicit removals survive later OnlyDict pulls. Skills, notes and those removals stay local.
- OnlyDict Cloze events retain the original viewer and external subject. Automatic retries after an uncertain write stay off until the external receiver supports idempotency. The proposed receiver transaction is documented in the [adaptive feed spec](../specs/active/adaptive-language-feed-v3.md).

## ADR-0012 - Adaptive Language-Learning Feed, Offline Script Profiling & Hardened OnlyDict Convergence (`rub-reco-v3`)

Accepted (`S0`–`S1` implementation; `S2`–`S4` design contracts), 2026-12-13.

To evolve `app/rub-web` toward adaptive language acquisition aligned with sibling repository `projects/learning/language-extension` (**OnlyDict**) while keeping live feed stability and strict security/storage invariants:

- **Spec-first, single-repo shadow validation before cross-repo SSO (`S0 -> S1 -> S2 -> S3 -> S4`):** Runner Stage 7 (`feedcrawler/script_profiler.py`) profiles clean `sub_pack.json` transcripts (`en` + `zh` first) incrementally by `(sub_pack_sha256, profiler_version)` into a separate read-only sidecar SQLite index (`DATA_DIR/warehouse/warehouse_linguistics.sqlite3`), leaving `warehouse.sqlite3` untouched on hot paths and strictly read-only from `app/rub-web`. `app/rub-web/server/reco-learning.ts` validates native per-language level fit (shrunk by `profiler_confidence`), duration-normalized review overlap (`sqrt(activeSpeechSec / 45)`), and 4-skill alignment in **Shadow Mode** on local Control Center (`127.0.0.1:8787`) before touching live `:3220` ranking or editing `language-extension`.
- **Extensible per-user language proficiency & 4-skill focus profile:** `rub_reco.sqlite3` stores per-user `learning_profiles_json` (`code`, `cert`, `level`, `skills: { listening, speaking, reading, writing }` with `weak | average | strong | skip`, and optional `notes`) directly editable in `rub-web` Profile & Shadow Inspector today, using a contract intentionally shaped for backward-compatible extension and bidirectional sync with OnlyDict `user_settings.learning_language_profiles` in `S2`.
- **Hardened future convergence contracts (`S2`–`S4`, locked in `adaptive-language-feed-v3.md`):** Preserve `owner` via `external_identity_links` (no hard migration); fail-closed `RUB_SSO_MODE` (`off | dual | sso_required`) disabling subjectless loopback bypass and `accounts.length === 0` open fallback, evaluating all auth credentials simultaneously (`409 AUTH_SUBJECT_CONFLICT`), separating external-identity auth-cache from `learner_sync_cache`, and enforcing dedicated strict CSRF + live dual-session verification on `POST /api/v1/auth/link-onlydict`; enforce atomic single-use server-graded exercises (`submission_id` checked before expiry/version) with two-sided idempotent outbox (`onlydict_sync_outbox` + PostgreSQL `rub_bridge_idempotency`); ship Cloze-only MVP with a client pre-fetch queue cooldown pruner; and modulate learning weight per slot (`m_relief = 0`, no automatic calendar-week escalation) with hard exit bounds on `confidence_boost`.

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
