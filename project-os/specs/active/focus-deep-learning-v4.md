# Focus Deep Learning & Continuous 0–100 Immersion (`rub-reco-v4.0`)

Status: Phase 0–3 implemented & validated locally; Phase 4–5 Proposed.
Updated: 2026-12-14.

## Objective

Upgrade `app/rub-web`'s recommendation and exercise engine from `rub-reco-v3.1` to `rub-reco-v4.0` so learners transition smoothly from relaxation into sustained, single-language deep learning:

1. Replace hard threshold jumps with a persistent, continuous **0–100 Focus Scale** (`focusScore`, `resolvedZone`, `softAnchor`) using exact ±3 hysteresis (`27/33`, `67/73`) and a single zone authority (`resolveFocusZone`).
2. Decouple **viewing depth (`focusScore`)** from **exercise intervention (`exerciseIntensity`)**, **difficulty adaptation (`effectiveBandShift`)**, and **fatigue recovery (`cognitiveFatigue`)**, so attentive viewers who skip exercises keep Focus and mistakes lower difficulty rather than kicking them out of Focus.
3. Shape video duration continuously along the 0–100 scale (`15 -> 30–45s`, `30 -> ~3m`, `50 -> 5–6m+`, `70+ -> 10m+` with graceful fallback) while lifting conflicting long/high-load streak penalties during Focus.
4. Enforce **strict single-language immersion (`focusLanguage`)** in Focus (`resolvedZone === "focus"`) end-to-end across backend ranking, fallback pools, micro-breaks (`20–90s` motivational/fun clips in the exact target language), exercises, and frontend queue/prefetch invalidation, while keeping soft 80–90% preference in upper Balanced (`50–69`).
5. Deliver a multi-stage exercise ladder guarded by independent feature flags:
   - **Phase 2:** Non-intrusive **Mid-Video Quick Check** overlays anchored to clean `bestWindows` cue boundaries.
   - **Phase 3:** **2-Slide Rapid Recall Pairs** (`exerciseGroupId`: Slide 1 `cloze_vocab`, Slide 2 rotating `pattern_cloze` / `listening_check` / `chunk_order`) with group-aware queue pruning and video-only HLS preload budgeting.
   - **Phase 4–5 (Proposed):** Deep Practice Studio (`Reading`, `Writing`, `Speaking` local-first on Mac M4) and external `OnlyDictExamBankAdapter`.

## Current behavior

- `rub-reco-v3.1` computes stateless `focusMomentum ∈ [0.05, 0.98]` over a 35-minute event window, maps it to `chill | balanced | focus` at `<= 0.34` / `>= 0.62`, applies hard floors (`0.78` / `0.46`) and phase overrides, and gives `preferredLanguage` only a `+0.04` nudge in `reco-learning.ts`.
- Duration pacing is binary (`<180s` vs `>=180s`), and Focus sessions still incur `recentlyShowedLong = -0.22` and `consecutiveHighLoad = -0.24` penalties.
- Exercises are single `cloze` slides inserted at most once per page (`1 / 4–5` videos) with no mid-video checkpoints, no 2-slide recall groups, and no surface-separated cooldowns.
- Baseline warehouse supply (read-only audit 2026-12-14):
  - `en` (1,525 profiled): `<1m: 744`, `1–3m: 584`, `3–5m: 64`, `5–10m: 72`, `>=10m: 61`, `cloze >= 2: 989`, short motivation `<=90s: 172`, short fun `<=90s: 300`.
  - `zh` (1,412 profiled): `<1m: 337`, `1–3m: 358`, `3–5m: 218`, `5–10m: 228`, `>=10m: 271`, `cloze >= 2: 1,189`, short motivation `<=90s: 5`, short fun `<=90s: 90`.

## Target behavior

### Focus State & Pure-Read Pipeline

```mermaid
flowchart LR
    Watch["POST /api/v1/events/watch (eventId)"] --> Tx["SQLite BEGIN IMMEDIATE"]
    Attempt["POST /api/v1/exercises/attempt (submissionId)"] --> Tx
    Anchor["POST /api/v1/profile/focus-anchor"] --> Tx
    Tx --> Pre["evaluateEffectiveFocus(dbState, nowMs)"]
    Pre --> Delta["Bounded delta [-12, +10] + resolveFocusZone (27/33, 67/73)"]
    Delta --> DB["viewer_focus_state (rub_reco.sqlite3)"]
    DB --> Read["GET /bootstrap, /feed, /feed/next, :8787 (Pure Read)"]
    Read --> Eval["evaluateEffectiveFocus(dbState, nowMs) -> focusScore, focusZone"]
    Eval --> Rank["Duration Curve + Single-Language Gate + Micro-Break"]
```

### Key Behavioral Contracts

1. **Persistent `viewer_focus_state` + Idempotent Watch Events:**
   - `viewer_focus_state(user_id, confirmed_score, resolved_zone, exercise_intensity, focus_language, soft_anchor_score, soft_anchor_started_at, soft_anchor_ttl_sec, soft_anchor_expires_at, mid_video_muted_until, updated_at)`.
   - `POST /api/v1/events/watch` accepts optional `eventId` (UUID); deduplicated by `UNIQUE(user_id, event_id)` inside the same SQLite `BEGIN IMMEDIATE` transaction so retries never double-count score, `watch_count`, cooldowns, or `updated_at`. Legacy clients omitting `eventId` remain accepted.
   - All reads (`/api/bootstrap`, `/api/v1/feed`, `/api/v1/feed/next`, `/api/internal/reco/*`) are strictly pure-read with respect to `viewer_focus_state`.
   - `DELETE /api/account` deletes `viewer_focus_state`, `viewer_watch_event_dedupe`, and `viewer_exercise_surface_state` atomically.
2. **Exact ±3 Hysteresis & Single Zone Authority:**
   - `chill -> balanced` at `>= 33`, `balanced -> chill` at `<= 27`.
   - `balanced -> focus` at `>= 73`, `focus -> balanced` at `<= 67`.
   - Every write evaluates `(preScore, preZone) = evaluateEffectiveFocus(dbState, nowMs)` BEFORE applying bounded behavior `delta ∈ [-12, +10]`, then computes `postZone = resolveFocusZone(postScore, preZone)`.
   - Remove hard `0.78` (`implicitDeepFlow`) and `0.46` (`hedonicDriftTriggered`) floors and disallow phase overrides of `resolvedZone`. `confidence_boost` shifts `effectiveBandShift = -0.8` without exiting Focus.
   - `softAnchor` applies linear decay `w(t) = max(0, 1 - elapsed / ttl)` from user selection (`chill -> 15`, `balanced -> 50`, `focus -> 80`, or custom `0–100`) and updates immediately on explicit mode/score selection.
3. **Continuous Log-Duration Curve (`scoreDurationCurve`):**
   - Piecewise log-duration target anchored at `15 -> 38s`, `30 -> 180s`, `50 -> 330s`, `60 -> 450s`, `70 -> 600s`, `85 -> 750s`, `100 -> 840s` (no penalty for longer `10–30m` videos in Focus).
   - Focus fallback ladder: `>=600s` -> `>=300s` -> `>=180s` when `< 3` unwatched single-language candidates exist.
   - Lift `recentlyShowedLong (-0.22)` and `consecutiveHighLoad (-0.24)` during Focus unless `cognitiveFatigue` triggers a micro-break.
4. **End-to-End Single-Language Lock (`focusLanguage`) & Micro-Break:**
   - `0–29` (`chill`): multi-language unrestricted.
   - `30–49`: soft preference (`~55–70%`) toward `focusLanguage`.
   - `50–69`: strong soft preference (`~80–90%`) toward `focusLanguage`.
   - `resolvedZone === "focus"`: hard filter `language === focusLanguage` (excluding `null`, other languages, and bilingual-mixed study clips) across primary slots, all fallback pools, exercises, and `focus_micro_break` (`20–90s`, relaxed up to `150s` for `zh`, clean subtitles required; skipped cleanly if fatigued relief isn't needed or supply is absent).
   - Frontend purges buffered upcoming slides violating the new language policy and invalidates stale prefetch/tail-rerank epochs whenever switching `focusLanguage` or entering Focus.
5. **Surface-Separated Exercises & Feature Flags:**
   - Independent feature flags (env-overridable, default enabled for shipped phases): `RUB_FOCUS_V4_ENABLED` (`focusV4Enabled`, default `1`), `RUB_MID_VIDEO_CHECK_ENABLED` (`midVideoCheckEnabled`, default `1`), `RUB_RECALL_PAIR_ENABLED` (`recallPairEnabled`, default `1`), `RUB_DEEP_PRACTICE_ENABLED` (`deepPracticeEnabled`, default `0` until Phase 4), `RUB_EXAM_BANK_ENABLED` (`examBankEnabled`, default `0` until Phase 5).
   - Surface types: `mid_video_check`, `post_video_recall`, `deep_practice` with independent cooldowns (`viewer_exercise_surface_state`) and `exerciseIntensity ∈ [0, 1]`.
   - **Phase 2 (`mid_video_check`):** `POST /api/v1/exercises/checkpoints` returns 1–3 checkpoints (`90–299s: <=1`, `300–599s: <=2`, `>=600s: <=2–3` spaced `>=180s`) anchored strictly at clean cue ends in `bestWindows` when `focusScore >= 55`. Overlay auto-pauses cleanly without polluting `pauseCount`/`pauseSec`, auto-resumes ~1.2s after answer, and mutes mid-video checks for the session after 2 consecutive skips.
   - **Phase 3 (`post_video_recall` 2-Slide Pair):** When `focusScore >= 65` and `exerciseIntensity` permits, emit a 2-slide group (`exerciseGroupId`, `stepIndex: 1|2`, `stepTotal: 2`) with distinct cues and target words: Slide 1 `cloze_vocab`, Slide 2 rotating `pattern_cloze` / `listening_check` / `chunk_order`. Group-aware `exercise-pruner.ts` protects Slide 2 during tail-rerank, prunes Slide 2 immediately if Slide 1 is skipped, and preserves video-only HLS preload budget.

## Scope and non-goals

- **Authorized now (Phase 0–3):** Spec + ADR-0014, `rub-reco-v4.0` Focus Core (state, hysteresis, duration curve, single-language lock, micro-breaks, Header + popover + language switcher, Dashboard `:8787`), Mid-Video Quick Check, and 2-Slide Rapid Recall.
- **Proposed / Deferred (Phase 4–5):** Deep Practice Studio (`Reading`, `Writing`, `Speaking` local-first on Mac M4), `OnlyDictExamBankAdapter` cross-repo integration, and `/discovery` supply campaign.
- **Non-goals:** Writing to `warehouse.sqlite3` or `warehouse_linguistics.sqlite3` from `rub-web`, editing sibling repo `language-extension`, enabling uncertain OnlyDict outbox retries without receiver idempotency, or deploying remote Cloudflare Worker/D1.

## Invariants

- `warehouse.sqlite3` and `warehouse_linguistics.sqlite3` stay strictly read-only from `app/rub-web` and `tools/dashboard_server.py`.
- All `/api/v1/*` mutations enforce auth + Same-Origin CSRF; `/api/internal/reco/*` stays loopback-only.
- Backward-compatible API responses: `items`, `activeMode`, `focusMomentum`, and legacy Cloze `kind: "cloze"` remain supported for v3.1 clients.
- Unit tests remain 100% offline with zero network/LLM dependencies.

## Implementation slices

- **Phase 0 (Done):** `ADR-0014` + this active spec + `specs/README.md`.
- **Phase 1 (Done — Focus Core):** Tasks 1.1–1.5 (`viewer_focus_state`, watch `eventId` dedupe, pure-read evaluation, ±3 hysteresis, log-duration curve, strict single-language lock across backend/frontend, language-pure micro-break, Header 3-mode + score + popover + `EN/ZH` switcher, Dashboard `:8787`, feature flags).
- **Phase 2 (Done — Mid-Video Quick Check):** Tasks 2.1–2.2 (`POST /api/v1/exercises/checkpoints`, surface-separated cooldowns, `MidVideoCheckOverlay`, pause-telemetry isolation, auto-resume, 2-skip session mute).
- **Phase 3 (Done — 2-Slide Rapid Recall):** Tasks 3.1–3.2 (`server/reco-exercises.ts`, `exerciseGroupId`, `cloze_vocab` + `pattern_cloze` / `listening_check` / `chunk_order`, multi-type card UI, group-aware `exercise-pruner.ts`, video-only preload budget).
- **Phase 4–5 (Proposed):** Deep Practice Studio (`Reading`, `Writing`, `Speaking` local-first) and `OnlyDictExamBankAdapter`.

## Acceptance checks

- `cd app/rub-web && npm run typecheck && npm test && npm run build` passes with full v4.0 test matrix (hysteresis boundaries `26/27/28`, `32/33/34`, `66/67/68`, `72/73/74`, decay-before-delta `82/focus -> 66/balanced +4 -> 70/balanced`, watch retry idempotency, pure-read GET stability, duration curve `15/30/50/75` + fallback, 100% EN/ZH single-language lock, mid-video checkpoint boundaries & cooldowns, 2-slide recall pairs & group pruner, video-only preload budget, `DELETE /api/account` cleanup, feature-flag rollback to v3.1).
- `cd app/feedcrawler-runner && .venv/bin/python -m unittest discover -s tests -p "test_dashboard_server.py"` passes.
- `python3 tools/check_docs.py` and `git diff --check` pass with 0 errors.
- Live verification against local `127.0.0.1:3220` and `127.0.0.1:8787`.

## Validation

- 2026-12-14 `cd app/rub-web && npm run typecheck && npm test && npm run build`: passed (`17/17` test files, `161/161` tests including all 9 Phase 1–3 tests in `tests/reco-v4.test.ts`, web + server production builds clean).
- 2026-12-14 `cd app/feedcrawler-runner && .venv/bin/ruff check tools/dashboard_views.py && .venv/bin/python -m unittest discover -s tests -p "test_dashboard_server.py"`: passed (`6/6`).
- 2026-12-14 Real read-only warehouse verification (`4,350+` posts, isolated temp `rub_reco.sqlite3`):
  - Chill `15`: avg `39s`, multi-language, auto exercises suppressed.
  - Balanced `55`: avg `277s`, soft EN preference, 1-slide `cloze`.
  - Focus `80` EN: avg `1124s`, `100%` EN, 2 mid-video checkpoints in `3.6 ms` (`>=180s` spacing), 2-slide Recall Pair (`cloze` + `listening_check` / `chunk_order`).
  - Focus `80` ZH: avg `1413s`, `100%` ZH, 2 mid-video checkpoints in `10.1 ms`, 2-slide Recall Pair (`cloze` + `pattern_cloze`).
- 2026-12-14 `python3 tools/check_docs.py` and `git diff --check`: passed (`0` errors).

## Related documents

- [Decisions](../../decisions/README.md) (`ADR-0010`, `ADR-0011`, `ADR-0012`, `ADR-0013`, `ADR-0014`)
- [Adaptive Language Feed v3](adaptive-language-feed-v3.md)
- [Subtitle Learning & OnlyDict Parity](subtitle-learning-v1.md)
- [Architecture](../../architecture.md)
- [Engineering](../../engineering.md)
