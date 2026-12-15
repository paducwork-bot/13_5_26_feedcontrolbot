# Adaptive Language-Learning Feed & Linguistic Profiling (`rub-reco-v3` × OnlyDict)

Status: Local implementation through `S4`. The external receiver portion of `S2b` remains Proposed.

| Feature | Local evidence | Deployment and limits |
|---|---|---|
| Profiling and ranking | `test_script_profiler.py`, `reco-v3.test.ts` | Current deployment unverified |
| Profile sync | `onlydict-bridge.test.ts` | Skills, notes and explicit removals remain local |
| Cloze and outbox | `reco-cloze.test.ts`, `onlydict-bridge.test.ts` | OnlyDict receiver idempotency unverified. Uncertain retries disabled by default |
Updated: 2026-12-14.

## Objective

Progressively standardize `app/rub-web`'s personalized video feed (`rub-reco-v2.1` → `rub-reco-v3`) into an adaptive language-immersion system aligned with sibling project `projects/learning/language-extension` (**OnlyDict**):

1. Capture per-user **language proficiency & 4-skill focus profiles** (e.g., `en`: IELTS `6.5`, strong reading / weak writing; `zh`: HSK `4`, strong listening & speaking / weak reading / writing skipped) locally in `rub_reco.sqlite3` today, with an extensible contract designed for bidirectional OnlyDict sync in `S2`.
2. Profile local Video Warehouse scripts offline (**Stage 7**, `en` + `zh` first) into a read-only linguistic index (`warehouse_linguistics.sqlite3`) covering native per-language difficulty bands, active speech rate, lexical/pattern indices with `cue_indices`, and profiler confidence.
3. Validate learning match scoring (`levelFit` + duration-normalized `reviewOverlap` + skill alignment + Supply-vs-Demand matrix) in **Shadow Mode on Control Center `:8787`** (`S1`, zero live feed change) before enabling cross-repo SSO/Outbox (`S2`), Cloze-only in-feed micro-exercises (`S3`), and two-way psychological pacing + long-form immersion (`S4`).

## Current local behavior · rub-reco-v3.2

- The client continues the ten-slot plan after the locked video prefix on refresh and pagination. Exercises consume no video slots. A phase or mode change starts its intervention at index zero. Feed reload starts a new queue.
- `watch_ratio` measures coverage capped at 1. Web playback tracks distinct time intervals per active viewing segment. Older clients use elapsed playback and available progress. Only known durations with at least 92% coverage and no replay qualify for `clean_complete`. A pause contributes attention. Subtitle interaction, rewind and slowdown signal study intent.
- The local inspector reports first-watch outcomes by actual recommendation slot, mode and duration for the last 200 displayed cards. Repeated impressions are deduplicated by decision. The last 30 Cloze submissions are reported separately. The dashboard flags zero exploration over at least 50 displayed cards. A flag triggers review only.
- These counters measure observed delivery and engagement. Delayed recall, controlled experiments and [AI-assisted analysis](../backlog/rub-reco-ai-safety.md) remain Proposed. See [ADR-0014](../../decisions/README.md).

## Historical baseline before S1

- `app/rub-web` runs `rub-reco-v2.1` (`server/reco.ts`, `server/reco-psychology.ts`) on `rub_reco.sqlite3` with two-speed affinities, 4-bucket circadian rhythm, cognitive fatigue (`relief_needed`), `FlowLock`, and implicit `mood_pivot`, authenticated via `.env` passkeys (`server/auth.ts`).
- `app/feedcrawler-runner` maintains `warehouse.sqlite3` (3,105+ posts) and pre-built Stage 6 `transcripts/sub_pack.json` (`onlydict.subtitle_pack.v1`) packs with Silero VAD + `asr_filter.py` cleanup and Simplified Chinese enforcement (`zh_simplified.py`).
- `rub-web` reads OnlyDict local SQLite dictionaries read-only (`server/local-dictionary.ts`), has 1:1 subtitle settings parity (`shared/subtitle-contracts.ts`), but has no per-user language proficiency/skill profile, no offline script linguistic index, no in-feed exercise interleaving, and no `hedonicDrift → motivation_bridge` two-way psychology.

## Target behavior

### Architecture & Convergence Flow

```mermaid
flowchart LR
    subgraph Runner["Runner Offline Pipeline (S1)"]
        SubPack["Stage 6: sub_pack.json (clean ASR + Vi)"]
        Profiler["Stage 7: script_profiler.py (en/zh)"]
        LingDB["warehouse_linguistics.sqlite3 (RO)"]
        SubPack --> Profiler --> LingDB
    end

    subgraph RubWeb["app/rub-web (:3220)"]
        RecoDB["rub_reco.sqlite3 (Profiles, Skill Focus, Shadow/Outbox)"]
        LearnScorer["S1: reco-learning.ts (RO Inverted Index)"]
        AuthS2["S2a: Fail-Closed Dual-Auth + external_identity_links"]
        ExS3["S3: Cloze-Only Grader + Queue Pruner"]
        PsychS4["S4: rub-reco-v3 2-Way Psychology"]
        LingDB -->|"Read-only"| LearnScorer
        RecoDB --> LearnScorer
        AuthS2 --> RecoDB
        ExS3 --> RecoDB
        PsychS4 --> RecoDB
    end

    subgraph OnlyDict["language-extension / OnlyDict (:3100 · S2b receiver Proposed)"]
        PG["Better Auth + user_settings + vocabulary_items + rub_bridge_idempotency"]
    end

    LearnScorer -->|"Loopback Inspector"| Dash["Control Center (:8787)"]
    AuthS2 <-->|"Session Verify · Pull Snapshot · Cloze Outbox"| PG
```

### Approved UX & Product Decisions

- **Original execution order:** Complete `S0 + S1` inside `feedcontrolbot` first (zero change to live `:3220` feed ranking and zero edits to `language-extension`).
- **User Language Proficiency & 4-Skill Focus Profile (implemented in `S1`, synced with OnlyDict in `S2`):**
  - Users can configure one or more learning languages directly in `rub-web` Profile (`PersonalProfileView`) and override/test in Dashboard `:8787`:
    - `code` (`en`, `zh`, extensible to `ja`, `ko`, `de`, `es`, `fr`), `cert` (`IELTS`, `CEFR`, `TOEIC`, `HSK`, `JLPT`, `TOPIK`, `Goethe`, `custom`), `level` (e.g., `6.5`, `4`, `B2`), `isPreferred`.
    - 4-skill matrix `skills: { listening, speaking, reading, writing }`, each supporting status `"weak" | "average" | "strong" | "skip"` (where `"skip"` explicitly marks skills the learner does **not** want to study, e.g., skipping Chinese handwriting/writing) plus optional `goals` / `notes`.
  - **Cross-repo `S2` sync note (`language-extension` / OnlyDict):** OnlyDict's `user_settings.learning_language_profiles` currently stores `{ code, cert, level, isPreferred }`. When `S2` integrates with `language-extension`, extend `LearningLanguageProfile` in `@workspace/shared` backward-compatibly with optional `skills?: LanguageSkillMatrix` and `notes?: string` so skill strengths, weaknesses, and `"skip"` flags sync bidirectionally across Extension, Web, Mobile, and `rub-web`.
- **Long-form videos (`3–15+ min`, `S4`):** Combined **(C)** — selective inline insertion into vertical feed only during `focus_flow` / receptive balanced sessions with a concise learning badge, PLUS a dedicated *"Video dài luyện nghe"* tab/filter.
- **Cloze micro-exercises (`S3`):**
  - MVP cadence: **1 Contextual Video Cloze per 4–5 study videos** (plus golden-window trigger after subtitle lookup), `λ = 0.45` scoring weight (not a hard 45% quota, and **never** auto-escalated by calendar week; dynamically driven via Always-On Auto-Shift across `chill | balanced | focus`, automatically suppressed during chill/recovery).
  - For **long videos (`> 3 min`)**: Cloze only surfaces **after the viewer finishes or intentionally pauses**, never interrupting mid-flow.

### Five Hardened Technical Contracts

#### Contract 1 — External Identity Links & Fail-Closed Dual-Auth (`S2a` Active)

1. Preserve `user_id = "owner"` and all existing `rub_reco.sqlite3` history without hard migration. Add `external_identity_links(provider, subject_id, canonical_user_id, linked_at, PRIMARY KEY(provider, subject_id), UNIQUE(provider, canonical_user_id))`. Unlinked OnlyDict users receive an isolated internal `canonical_user_id` (`od_<24-hex>`).
2. Add `RUB_SSO_MODE = off | dual | sso_required`. When `RUB_SSO_MODE ∈ {dual, sso_required}`:
   - Force `authRequired = true` (never fall through to `accounts.length === 0 => method: "open"`).
   - Disable subjectless loopback bypass on all protected user `/api/v1/*` APIs (Control Center `:8787` keeps loopback `/api/internal/reco/*` or explicit `x-rub-token`).
   - Evaluate **all** supplied credentials (`x-rub-token`, `Bearer`, `rub_session`, OnlyDict SSO cookie) simultaneously before selecting a subject. If `>= 2` valid credentials resolve to **different `canonical_user_id`s**, return `409 AUTH_SUBJECT_CONFLICT` on both personalized `GET` and all mutating routes (exempt only `/api/auth/status`, `/api/auth/logout`, `/api/v1/auth/link-onlydict`). UI shows an explicit conflict banner letting the user choose/logout/link — never auto-select or auto-merge.
3. Auth-cache (`BoundedLRU <= 512`, `ttl <= min(60s, session.expiresAt - now)`) stores **only external identity** `(provider, subject_id, expiresAt)`; `canonical_user_id` is always resolved live from `external_identity_links`. `learner_sync_cache` never substitutes for session auth.
   - Mixed-outage matrix: confirmed invalid/expired SSO → `401` (or safe RUB fallback in `dual`); OnlyDict `:3000` outage + auth-cache miss → `503` for SSO-only **and** mixed RUB+SSO requests (cannot prove absence of subject conflict; UI in `dual` lets user clear SSO session to continue on RUB). Pure RUB credentials in `dual` continue working during `:3000` outage using read-only `learner_sync_cache`.
4. `POST /api/v1/auth/link-onlydict`:
   - Uses a **dedicated strict CSRF validator** (never `isSameOriginMutation`): mandatory `Origin` matching static configured allowlist (reject missing `Origin`, ignore `x-forwarded-host`, no loopback exemption) + session-bound CSRF token.
   - Performs **live verification of both sessions** at link time (never auth-cache; upstream failure returns `503` without linking). Never auto-links by email or first login.
   - Runs in one atomic SQLite transaction: rejects overwrite (`409 ALREADY_LINKED`) and rejects non-empty temporary `od_*` profiles (`409 PROFILE_NOT_EMPTY`; merging non-empty profiles is deferred to a separate flow).

#### Contract 2 — Two-Sided Idempotent Outbox & Atomic Server Grading (`S3` Active, `S2b` partial)

1. `POST /api/v1/exercises/attempt` grades strictly on the server via `viewer_exercise_instances` + `viewer_exercise_submissions` inside **one SQLite `BEGIN IMMEDIATE` transaction** in this exact order:
   1. Authenticate current `canonical_user_id` and verify ownership of `viewer_exercise_instances`.
   2. **Look up `submission_id` FIRST** (before expiry/version checks): matching `submission_id` + matching `payload_hash` returns the exact stored result (`200`) even if expired or version-bumped; conflicting payload or an instance consumed by another `submission_id` returns `409`.
   3. For new submissions only: check `exercise_version`, unexpired (`now <= expires_at`), and `used_at IS NULL` → grade server-side, set `used_at`, store submission result, and enqueue into `onlydict_sync_outbox` atomically.
   - A single correct MCQ sends a light SRS review signal; it **never** auto-promotes `unlearned`/`unsure` to `learned`.
2. `onlydict_sync_outbox` freezes `(event_id, onlydict_subject_id, canonical_user_id, kind, exercise_version, payload_json)` at creation time (retries never re-resolve links). Proposed OnlyDict receiver runs **one PostgreSQL transaction**: `INSERT INTO rub_bridge_idempotency(subject_id, event_id) ON CONFLICT DO NOTHING RETURNING 1`, updating SRS/streak only when inserted; duplicates return `200 { deduped: true }`.

#### Contract 3 — Honest Per-Language Linguistic Profiling & Duration-Normalized Overlap (`S1` Active)

1. Runner Stage 7 (`feedcrawler/script_profiler.py`) profiles **`en` and `zh`** first into read-only `warehouse_linguistics.sqlite3` + per-bundle `transcripts/linguistic_profile.json`, keyed incrementally by `(sub_pack_sha256, profiler_version)`.
2. Store native per-language scales without fabricating cross-language comprehension percentages: `(video_key, language, scale_id, band_code, difficulty_0_1, active_speech_sec, speech_rate_spm, cue_count, clean_cue_count, profiler_confidence, profiler_version, sub_pack_sha256, best_windows_json)`, plus `video_vocab_index` and `video_pattern_index` with `cue_indices_json`.
3. `reco-learning.ts` computes:
   - **`levelFit`** within the same language scale (`en_cefr` / `zh_hsk`) combining lexical band fit and speech-rate comfort, shrunk toward neutral `0.5` as `profiler_confidence` drops.
   - **`reviewOverlap`** with explicit duration normalization so long videos do not overwhelm short clips purely by word count:
     `reviewOverlap(v) = 1 - exp(-0.32 * S_rev(v) / max(1, sqrt(activeSpeechSec(v) / 45)))`.
   - **`skillAlignment`** hints derived from the user's 4-skill profile (`listening`, `speaking`, `reading`, `writing` with `weak | average | strong | skip`).

#### Contract 4 — Backwards-Compatible Feed, Cloze-First MVP & Pre-Fetch Queue Pruner (`S3` Active)

1. Preserve `items: WarehouseVideo[]` on `feedResponseSchema` (keeping ABR warmup and `rub-media-sw.js` intact); append optional `slides?: FeedSlideItem[]` only when `includeExercises: true`.
2. Ship **Contextual Video Cloze** first with strict quality gates (`asr_clean = 1`, `audio_type != "music_only"`, `profiler_confidence >= 0.75`, target appears once in a clean 4–16 word / 6–28 Hanzi cue, distractors absent from video script).
3. Client-side **Pre-Fetch Queue Cooldown Pruner** strips buffered `exercise` slides immediately upon skip or relief/aversion phase transition, and syncs skip cooldown (`1 skip -> 6 videos`, `2 consecutive skips -> 15 videos / 20 min`).

#### Contract 5 — Bounded Two-Way Psychology & Slot-Modulated Learning Weight (`S4` Active)

1. Separate 5 `VideoArchetype` roles (`pure_study`, `stealth_learning`, `motivation_bridge`, `pure_relief`, `micro_exercise`) from `RecoSlotType` (`exploit`, `relief`, `explore`, `fresh`).
2. Modulate learning weight per slot: `lambda_eff = lambda_mode_phase * m_slot` with **`m_relief = 0.0`**, `m_motivation = 0.25`, `m_stealth = 0.72`, `m_study = 1.0`, ensuring relief clips are never penalized by `langMatch`. Reuse `learnVsFun` and drive `learningMode: "chill" | "balanced" | "focus"` (`Thư giãn` · `Cân bằng` · `Tập trung`, legacy `"auto"` normalized to `"balanced"`) via **Always-On Auto-Shift** (`focusMomentum` + soft expiring user click-nudge, never hard-locking AI) to maximize sustainable time in `focus`; never auto-increase `lambda` by calendar week.
3. Add evidence-based two-way pacing & behavioral signal refinement (`rub-reco-v3.1`):
   - `hedonic_drift -> motivation_bridge -> stealth_learning -> pure_study` (with **8-slide cooldown** if `motivation_bridge` is skipped).
   - `study_aversion -> pure_relief (m_relief=0) -> stealth_learning` (1–2 short micro-breaks then engaging foreign-language bridge).
   - `confidence_boost` (`-0.8` target lexical band shift to `i-0.5..i`) with all **3 hard exits**: `<= 5` slides, immediate exit on skip, or `< 2` easy candidates.
   - `focus_flow` (explicit FlowLock or implicit `>= 2` engaged target-language study/stealth streak) with `0%` forced relief and progressive long-form (`>= 180s`) `i+1` immersion.
   - **Clean 1x Completion vs Context-Aware Replay**: clean 1x completion to final seconds is rewarded strongly (`clean_complete`), while passive 2x–3x loops on music/dance/pure-relief clips are capped (`passive_loop`, dampened creator/topic inflation) and distinguished from active study rewatches (`active_rewatch`).
   - **Two-Speed Quick-Skip Protection**: quick skips cool the active session and pivot mode immediately, while attenuating long-term affinity penalties (especially for established taste and swipe bursts) so timing/mood mismatch does not erase long-term taste unless rejection persists across sessions.
   - **3-Tier Personalized Relaxation**: combines learned personal relief taste (long-term + session), a universal minimal relief baseline (dance + transformation/`biến hình` + comedy/pets/music), and a soft gender-calibrated cold-start prior decaying strictly by `reliefExposureCount`.
4. Combined Long-Form Immersion UX (`Option C`): selective inline insertion of `>= 180s` videos during receptive `focus_flow` / `balanced` sessions + dedicated **"Luyện nghe dài"** tab (`durationTier=long`) + concise per-card `learningBadge`.

#### Scientific Psychology Foundations (`S4`)

Every threshold and state transition in `rub-reco-v3.0` (`server/reco-psychology.ts`, `server/reco.ts`) is grounded in peer-reviewed cognitive psychology and behavioral neuroscience:

- **Cognitive Load Theory (Sweller, 1988; 2011):** Working memory is strictly bounded; consecutive high-load study videos accumulate `cognitiveFatigue` (`reliefThreshold` modulated by `learningMode` and `learnVsFun`).
- **Attention Restoration Theory (Kaplan, 1995) & Micro-Breaks Meta-Analysis (Lee et al., 2015; Albulescu et al., 2022):** Short low-load micro-breaks (1–2 `pure_relief` clips `<= 45s`, `m_relief = 0`) restore directed attention without causing task-set switching loss, whereas long uninterrupted entertainment spirals derail study resumption.
- **Dopamine as Reward Prediction Error (Schultz, Dayan & Montague, 1997):** Passive doomscroll flattens tonic dopamine; engagement and consolidation spike on *positive RPE* delivered by surprising/humorous `stealth_learning` (EN stand-up comedy, ZH office skits, vlogs) and active Cloze recall.
- **Flow Theory (Csikszentmihalyi, 1990) & Comprehensible Input / Affective Filter (Krashen, 1982):** Optimal learning sits in the narrow challenge–skill channel (`i+1`):
  - Sustained engagement (`>= 2` target-language study/stealth clips) unlocks `focus_flow` (no forced relief interruption, gradual ramp into `>= 180s` deep listening immersion).
  - Excessive difficulty (`>= 2` wrong Cloze answers or above-level study skips) spikes Krashen's Affective Filter -> `confidence_boost` drops target band by `-0.8` (`i-0.5..i`) for `<= 5` slides to rebuild competence.
- **Desirable Difficulties & Testing Effect (Roediger & Karpicke, 2006; Bjork & Bjork, 2011):** Contextual Video Cloze (`S3`) immediately after comprehensible exposure reinforces long-term retention far beyond passive re-watching.
- **Hedonic Adaptation (Brickman & Campbell, 1971), Self-Determination Theory (Deci & Ryan, 2000), & Psychological Reactance (Brehm, 1966):** Consecutive entertainment clips (`>= 3` `pure_relief`) induce rapid hedonic diminishing returns. Rather than abruptly forcing a heavy lecture, `hedonic_drift` inserts 1 concise `motivation_bridge` clip to reactivate autonomous goal salience (*SDT Purpose*), followed by `stealth_learning -> pure_study`; if skipped, an **8-slide cooldown** suppresses nagging to preserve *SDT Autonomy* and prevent reactance.

## Scope and non-goals

- **Initial scope (`S0` + `S1`):**
  - `ADR-0012` + this active spec (`S0`).
  - `app/feedcrawler-runner/feedcrawler/script_profiler.py`, `warehouse profile-scripts` CLI, Stage 7 in `enrich_warehouse_videos()`, `warehouse_linguistics.sqlite3` backfill for `en` + `zh`, and unit tests.
  - Per-user `learningProfiles` (language, cert, level, 4-skill matrix `weak|average|strong|skip`, notes) in `app/rub-web` (`shared/contracts.ts`, `server/reco-store.ts`, `server/server.ts`, `PersonalProfileView`), read-only `server/reco-learning.ts` Shadow Scorer, loopback `/api/internal/reco/learning-shadow`, and Shadow Inspector + Supply-vs-Demand Matrix in Control Center `:8787`.
- **Non-goals for `S0` + `S1`:**
  - Changing live `:3220` feed ranking order (`rub-reco-v2.1` stays untouched on live feed until `S4`).
  - Editing `projects/learning/language-extension` (deferred to `S2`).
  - Writing to `warehouse.sqlite3` or `warehouse_linguistics.sqlite3` from `app/rub-web`.
  - Deploying Cloudflare Worker or modifying D1.

## Invariants

- `warehouse.sqlite3` and `warehouse_linguistics.sqlite3` remain strictly read-only from `app/rub-web` and `tools/dashboard_server.py`.
- All new `/api/internal/reco/*` endpoints remain strictly loopback-only (rejecting proxy headers and non-loopback `Host`).
- All mutating `/api/v1/*` routes enforce auth (non-loopback) and Same-Origin CSRF checks.
- Live `:3220` feed ranking (`sort=recommended`) remains unchanged during `S1` Shadow validation.
- Unit tests remain 100% offline with zero network/LLM dependencies.

## Implementation slices

- **`S0` (Active):** `ADR-0012` + `project-os/specs/active/adaptive-language-feed-v3.md` + `specs/README.md`.
- **`S1` (Active):**
  1. `app/feedcrawler-runner/feedcrawler/script_profiler.py` + `tests/test_script_profiler.py` (`en` + `zh` lexical/pattern/speech-rate profiler + incremental `warehouse_linguistics.sqlite3`).
  2. `app/feedcrawler-runner/feedcrawler/warehouse.py` (`profile-scripts` CLI + Stage 7 in `enrich_warehouse_videos()`) + warehouse backfill.
  3. `app/rub-web` per-user Language Proficiency & 4-Skill Focus Profile (`shared/contracts.ts`, `server/reco-store.ts`, `server/reco.ts`, `server/server.ts`, `src/components/personal-profile-view.tsx`) + `server/reco-learning.ts` (read-only Shadow Scorer & Supply-Demand Matrix) + `tests/reco-learning.test.ts`.
  4. `app/feedcrawler-runner/tools/dashboard_server.py` + `dashboard_views.py` (`:8787` Shadow Learning Inspector + Supply-vs-Demand Matrix + custom review-word simulator).
- **`S2a` (Implemented, 2026-12-13):** Fail-Closed Dual-Auth SSO `.mexxai.com` (`RUB_SSO_MODE=dual` -> live `onlydict.mexxai.com` / `127.0.0.1:3000`), `external_identity_links`, `learner_sync_cache`, `onlydict_sync_outbox` schema, dedicated strict CSRF `/api/v1/auth/link-onlydict`, bidirectional profile pull/push (`POST /api/v1/onlydict/sync`), non-destructive 4-skill preservation, auto-feeding synced SRS review terms into `:8787` Shadow Inspector, and `AuthGate` + `LearningProfilePanel` UI.
- **`S2b` (partial):** Authenticated bootstrap and profile sync can claim up to five due Cloze events for the linked viewer and subject. Each claim lasts 60 seconds. New requests include an idempotency key. Legacy events remain excluded. Keep `ONLYDICT_IDEMPOTENT_REVIEWS` unset unless the proposed OnlyDict receiver deduplicates by subject and event ID. Skill and note synchronization remains Proposed.
- **`S3` (Implemented, 2026-12-13):** Contextual Video Cloze micro-exercises (`server/reco-cloze.ts`, `src/components/cloze-exercise-card.tsx`, `src/lib/exercise-pruner.ts`):
  - Backwards-compatible `slides?: FeedSlideItem[]` appended alongside `items: WarehouseVideo[]` when `includeExercises=1` (MVP cadence: 1 Cloze / 4–5 short/medium study videos; long videos `>= 180s` never interrupted inline — surfaced via post-watch/pause `POST /api/v1/exercises/for-video` offer).
  - Strict Contract 4.2 quality gates (`cloze_eligible=1`, `profiler_confidence >= 0.75`, non-music audio, 4–16 words EN / 6–28 Hanzi ZH, single-occurrence target prioritizing OnlyDict SRS & lookup words, 3 cross-video document-frequency same-band distractors strictly absent from the video script).
  - Atomic server-only grading (`POST /api/v1/exercises/attempt`) inside one SQLite `BEGIN IMMEDIATE` transaction checking `submission_id` FIRST before expiry/version, enforcing skip cooldown (`1 skip -> 6 videos`, `2 consecutive skips -> 15 videos / 20 min`), and delivering non-promoting review/activity signals to OnlyDict via frozen `onlydict_sync_outbox`.
  - Client Pre-Fetch Queue Cooldown Pruner stripping buffered upcoming exercises immediately upon skip or rapid-skip aversion bursts.
- **`S4` (Implemented, 2026-12-13; refined to `rub-reco-v3.1`, 2026-12-14):** `rub-reco-v3.1` Always-On Auto-Shift across `chill | balanced | focus` (`Thư giãn` · `Cân bằng` · `Tập trung`, soft expiring user click-nudge, live `activeMode` sync on feed responses), scientific two-way psychological state machine + live slot-modulated `learningUtility` (`m_relief = 0.0`), clean 1x completion vs capped passive music/dance loops, two-speed quick-skip long-term taste protection, 3-tier personalized relaxation (universal dance/`biến hình` baseline + decaying gender-calibrated prior + personal relief taste), streamlined feed header (3-mode segment kept, redundant format select & Cloze header toggle removed with Cloze auto-managed per mode), and Long-Form Immersion UX (`Option C`: selective inline `>= 180s` weaving + dedicated **"Luyện nghe dài"** tab `durationTier=long` + subtle `learningBadge` pills).

## Acceptance checks

- `S0`: `python3 tools/check_docs.py` (0 errors) and `git diff --check`.
- `S1` Runner: `ruff check . ../../tools ../../referral`, `ruff format --check`, `unittest` including `test_script_profiler.py`; live backfill creates `warehouse_linguistics.sqlite3` covering `en`/`zh` videos with valid bands, speech rates, vocab lemmas, patterns, and incremental zero-work re-run.
- `S1` `rub-web`: `npm run typecheck`, `npm test` (including `tests/reco-learning.test.ts`), `npm run build`; users can save/reload `en` (e.g., `IELTS 6.5`, strong reading / weak writing) and `zh` (`HSK 4`, strong listening & speaking / weak reading / skip writing) in Profile UI; `/api/internal/reco/learning-shadow` returns scored `en`/`zh` candidates in `< 20ms` and rejects non-loopback requests (`403`); live `/api/v1/feed` order unchanged.
- `S1` Dashboard (`:8787`): displays Shadow Learning Inspector + Supply-vs-Demand Matrix without leaking secrets or mutating warehouse DBs.

## Validation

- **2026-12-13 (`S0` + `S1` complete on local working tree):**
  - **Docs:** `python3 tools/check_docs.py` (`0` errors) and `git diff --check` clean.
  - **Runner (`app/feedcrawler-runner`):**
    - `ruff format --check` + `ruff check` clean on all touched files; `python -m compileall -q feedcrawler tools tests` exit `0`.
    - `unittest`: **378/378 passed** (including 4 offline tests in `tests/test_script_profiler.py` and Shadow Inspector render test in `tests/test_dashboard_server.py`).
    - Live Stage 7 backfill (`warehouse profile-scripts`, `profiler_version = linguistics.v1.1`, `external_dict_loaded = true` reading sibling OnlyDict ECDICT/CC-CEDICT read-only): **2,852** videos indexed (`0` failed, `639` non-en/zh skipped) into `DATA_DIR/warehouse/warehouse_linguistics.sqlite3` (`PRAGMA quick_check = ok`, `warehouse.sqlite3` untouched):
      - `en` (1,479): `A1:28, A2:202, B1:691, B2:506, C1:50, C2:2` (`195` long `>=180s`, `962` Cloze-eligible; `B2` has `106` long / `413` Cloze-eligible).
      - `zh` (1,373): `HSK1:1, HSK2:48, HSK3:321, HSK4:839, HSK5:163, HSK6:1` (`678` long `>=180s`, `1,151` Cloze-eligible; `HSK4` has `429` long / `764` Cloze-eligible).
    - Incremental re-run verified (`skipped_unchanged` with `0` unnecessary rewrites).
  - **`app/rub-web`:**
    - `npm run typecheck`, `npm test` (**90/90 passed** across 9 test files including `tests/reco-learning.test.ts`), and `npm run build` all pass.
    - Live `com.feedcontrolbot.rub-web` (`127.0.0.1:3220`) hot-reloaded `warehouse_linguistics.sqlite3` (`linguistics.v1.1`, 2,852 indexed): warm `/api/internal/reco/learning-shadow` query latency `< 10ms` (`7.6ms` ZH), `CF-Connecting-IP` proxy header rejected with `HTTP 403`, `/api/v1/feed?sort=recommended` unchanged (`rub-reco-v2.1`, no `slides`), and `GET /api/v1/profile/me` exposes `profile.learningProfiles`.
  - **Control Center (`:8787`):** `dashboard_server.fetch_learning_shadow_state` + `dashboard_views._render_shadow_learning_section` verified live against `127.0.0.1:3220` (33.7 KB rendered HTML with Top 20 matches, EN/ZH Supply-vs-Demand matrix, and 4-skill editor).
- **2026-12-13 (`S2a` Fail-Closed Dual-Auth SSO & OnlyDict Learner Sync live with `onlydict.mexxai.com`):**
  - Added `server/onlydict-bridge.ts` (`BoundedLRU <= 512` external-identity-only cache, live `/api/auth/get-session` verification, strict `Origin` + session-bound HMAC CSRF validator for `/api/v1/auth/link-onlydict`, `/api/learning-profile` + `/api/learning` `vocabulary.list` pull, `/api/account/language-settings` push), `resolveDualAuthRequest` in `server/auth.ts`, SQLite tables `external_identity_links`, `learner_sync_cache`, `onlydict_sync_outbox` in `server/reco-store.ts`, `AuthGate` conflict/link UX, and `LearningProfilePanel` OnlyDict sync card.
  - **`app/rub-web`:** `npm run typecheck`, `npm test` (**94/94 passed** across 10 files including 4 new S2 contract tests in `tests/onlydict-bridge.test.ts`), and `npm run build` all pass.
  - **Live verification (`com.feedcontrolbot.rub-web` `RUB_SSO_MODE=dual` -> `http://127.0.0.1:3000` / `https://onlydict.mexxai.com`):** verified `/api/auth/status` (`ssoMode: "dual"`), loopback `/api/v1/profile/me` returns `401` (subjectless bypass disabled), invalid OnlyDict cookie verified live against `:3000` (`401`), `/api/internal/reco/learning-shadow` returns `200` on loopback (`14.3ms`, `onlydictSync.ssoMode: "dual"`) and `403` with `CF-Connecting-IP`, and Control Center `:8787/?tab=viewer` returns `200` with OnlyDict SSO badge.
- **2026-12-13 (`S3` Contextual Video Cloze + Atomic Grading + Queue Pruner + Seamless 2-Way Auto-Sync):**
  - Added automatic 2-way OnlyDict sync (90s stale auto-pull + tab visibility refresh, Basic-tier fallback push to preferred language, fire-and-forget `video_subtitle` lookup event push to OnlyDict `/api/lookup-events`).
  - Added `server/reco-cloze.ts`, `src/components/cloze-exercise-card.tsx`, `src/lib/exercise-pruner.ts`, `viewer_exercise_{instances,submissions,state}` tables + `gradeExerciseSubmissionAtomic`, `/api/v1/exercises/{attempt,for-video}`, `slides[]` interleaving, `Cloze: Bật/Tắt` header toggle, and long-video post-watch Cloze pill.
  - **`app/rub-web`:** `npm run typecheck`, **`98/98` tests pass** across 11 files (including `tests/reco-cloze.test.ts` covering quality gates, idempotency before expiry/version, non-promoting outbox delivery, skip cooldowns, and queue pruner), and `npm run build` all pass; live EN (`B2`) & ZH (`HSK4`) Cloze smoke-verified on real warehouse bundles with `com.feedcontrolbot.rub-web` restarted cleanly (`0` errors).
- **2026-12-13 (`S4` `rub-reco-v3.0` Scientific Two-Way Psychology, Live Learning Utility & Long-Form Immersion UX):**
  - Implemented 5-archetype classifier (`classifyVideoArchetype`), slot-modulated `lambda_eff = lambda_mode_phase * m_slot` (`m_relief = 0.0`), `LearningShadowStore.buildLiveLearningContext` wired into live `RecommendationEngine`, two-way phases (`hedonic_drift` + 8-slide skip cooldown, `study_aversion` -> short ART micro-break -> `stealth_learning`, `confidence_boost` with all 3 hard exits, implicit/explicit `focus_flow`), user-controlled `learningMode: "chill" | "auto" | "focus"`, dedicated `durationTier=long` (**"Luyện nghe dài"**) tab, selective inline long-form weaving, and subtle `learningBadge` pills.
  - **`app/rub-web`:** `npm run typecheck`, **`108/108` tests pass** across 12 test files (including 5 new `S4` contract/API tests in `tests/reco-v3.test.ts`), and `npm run build` all pass.
  - **Live verification (`com.feedcontrolbot.rub-web` `:3220` & Control Center `:8787`):** restarted cleanly (`0` bytes in `rub-web.err.log`); `/api/internal/reco/inspect?userId=owner` confirmed `rub-reco-v3.0` live two-way recovery (`study_aversion` -> `pure_relief` at `λ=0.00` -> `stealth_learning` -> `pure_study` with OnlyDict review overlap), and Control Center `:8787/?tab=viewer` returned `HTTP 200` rendering `rub-reco-v3.0`.
- **2026-12-14 (`rub-reco-v3.1` Always-On Auto-Shift, Behavioral Signal Calibration & Header Cleanup):**
  - Replaced manual `auto` slot with Always-On Auto-Shift across `chill | balanced | focus` (`Thư giãn · Cân bằng · Tập trung`, legacy `"auto"` normalized to `"balanced"`), added continuous `focusMomentum` + expiring soft user click-nudge, added clean 1x completion vs context-aware replay capping (`passive_loop` vs `active_rewatch`), added two-speed quick-skip protection in `reco-store.ts`, added 3-tier personalized relaxation (`detectReliefFlavor` + `scoreReliefCandidatePrior`), and cleaned feed header (kept interactive 3-mode segment with live AI sync, removed redundant header format dropdown and Cloze toggle).
  - **`app/rub-web`:** `npm run typecheck`, **`135/135` tests pass** across 15 test files (`tests/reco-v3.test.ts` 9/9, `tests/reco.test.ts` 12/12, `tests/startup.test.ts` 8/8), and `npm run build` all pass; `com.feedcontrolbot.rub-web` (`127.0.0.1:3220`) restarted cleanly and live-verified (`formulaVersion: "rub-reco-v3.1"`, legacy `"auto"` normalized to `"balanced"`).

## Related documents

- [Decisions](../../decisions/README.md) (`ADR-0010`, `ADR-0011`, `ADR-0012`)
- [Rub-Web Recommendation Spec](rub-web-recommendation-v1.md)
- [Subtitle Learning & OnlyDict Parity Spec](subtitle-learning-v1.md)
- [Architecture](../../architecture.md)
- [Engineering](../../engineering.md)
