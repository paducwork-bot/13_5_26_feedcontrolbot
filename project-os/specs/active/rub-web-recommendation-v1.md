# Rub-Web Recommendation Engine & Two-Profile Dashboard v1

Status: Active implementation.
Updated: 2026-12-06.

## Objective

Replace the static `recommended` sort in `app/rub-web` with a TikTok-style,
real-time behavioral recommendation engine (`rub-reco` v1) scoped cleanly by
`user_id` (auth-agnostic, portable to a future multi-user app), redesign the
local dashboard (`tools/dashboard_server.py`) around two separated profile
domains (**Viewer Profiles** for `rub-web` consumption vs **Warehouse &
Discovery Profile** for supply curation), and ensure every newly ingested
warehouse video is automatically enriched via ASR + `auto_v3` LLM assessment.

## Current implementation

See [adaptive language feed](adaptive-language-feed-v3.md) for v3.2 ranking, playback coverage and observed delivery metrics.

## Historical baseline before v1

- `app/rub-web` serves `warehouse.sqlite3` read-only at `127.0.0.1:3220`
  (`https://rub.mexxai.com`). Tab **Đề xuất** (`sort=recommended`) is a static
  order (`selection_score -> quality_score -> likes -> ingested_at`).
- `rub-web` stores bookmarked keys only in browser `localStorage`; there is no
  ❤️ Like action, no watch-time/replay/skip telemetry, and no adaptive feed
  re-ranking.
- `app/feedcrawler-runner/tools/dashboard_server.py` (`127.0.0.1:8787`) only
  displays runner `_runs`, Cloud summary, and Chrome profile open/close controls.
- Newly retained warehouse videos (`run_daily.py` and `account_sample_warehouse.py`)
  extract audio but do not automatically run local `mlx-whisper` ASR, `auto_v3`
  multimodal LLM classification/grading, or Bayesian engagement rescoring.

## Target behavior

```mermaid
flowchart LR
    subgraph Supply["Supply & Auto-Enrichment (Runner)"]
        Ingest["Ingest Video"] --> Enrich["Audio → mlx-whisper ASR → auto_v3 LLM → Bayesian Engagement"]
        Enrich --> WarehouseDB["warehouse.sqlite3 (Read-only for web)"]
    end

    subgraph ViewerLoop["Real-Time Viewer Loop (app/rub-web)"]
        UI["rub-web Feed (Watch / Like / Save)"] -->|"Telemetry events"| Reward["Reward R (-1.0..+2.0)"]
        Reward --> Affinity["Two-Speed Affinity (Session Mood + 14d EMA)"]
        Affinity --> RecoDB["rub_reco.sqlite3 (Scoped by user_id)"]
        RecoDB --> Ranker["4-Stage Ranker (70% Exploit / 20% Explore / 10% Fresh + Diversity)"]
        WarehouseDB -->|"Candidate pool (RO)"| Ranker
        Ranker -->|"Refresh slides active+2.."| UI
    end

    subgraph Ops["Local Dashboard (127.0.0.1:8787)"]
        Dash["Viewer Profiles · Warehouse & Discovery · Runner Ops"]
    end

    RecoDB -.->|"Inspect & test switch"| Dash
    WarehouseDB -.->|"Supply analytics"| Dash
```

1. **Separated profile architecture**:
   - **Viewer Profile (`rub_reco.sqlite3`)**: per-`user_id` behavioral state
     (watch history, likes, saves, two-speed feature affinities, active test
     profile selector). Default `owner` profile syncs across devices without
     requiring login; future multi-user apps pass authenticated `user_id`.
   - **Warehouse & Discovery Profile (`warehouse.sqlite3` + D1 Taste Profile)**:
     supply inventory analytics and creator discovery profile, never polluted
     automatically by viewer swipe behavior.
2. **4-stage TikTok-style recommendation engine (`app/rub-web/server/reco.ts`)**:
   - **Reward $R \in [-1.0, +2.0]$** from watch ratio (`watch_sec / max(duration_sec, 5)`),
     quick-skip penalty (`< 2s` and `< 15%`), completion (`>= 85%`), replay
     bonus, ❤️ Like (`+0.60`), 🔖 Save (`+0.80`), and details open (`+0.25`).
   - **Two-speed affinity**: Short-term Session Mood (fast decay over recent
     ~10 events / 30 min half-life) + Long-term EMA (14-day half-life) across
     `creator`, `primary_topic`, `big_topic`, `label`, `keyword`, `language`,
     `audio_type`, `duration_bucket`, and `platform`.
   - **Dynamic normalization & cold-start prior**: Missing `primary_topic` or
     `selection_score` never zeroes out unclassified videos; weights normalize
     over present feature axes and fall back to platform-normalized Bayesian
     log-engagement.
   - **Exploration + diversity + real-time queue adaptation**: Mixes ~70%
     exploit, ~20% explore (UCB/under-exposed), and ~10% fresh picks; enforces
     creator spacing (`>= 4` slides) and topic run limits (`<= 2` consecutive);
     `rub-web` sends watch/like/save telemetry and dynamically refreshes
     upcoming un-preloaded slides (`active + 2` onward) without interrupting
     active playback.
3. **Clean `rub-web` UI**:
   - Adds ❤️ Like button alongside existing 🔖 Save button (both persisted to
     `rub_reco.sqlite3` for the active `user_id` with optimistic UI updates).
   - No "Not Interested" button and no debug clutter on the public feed UI.
4. **Redesigned Local Dashboard (`127.0.0.1:8787`)**:
   - **Tab 1 — Viewer Profiles (`rub-web`)**: list/create/switch/reset test
     `user_id` profiles, inspect two-speed taste weights, Live Formula Inspector
     (top 15 upcoming videos with per-component score breakdown & slot tag), and
     recent watch/interaction event log.
   - **Tab 2 — Warehouse & Discovery Profile**: warehouse inventory breakdown
     (classified vs unclassified coverage, platforms, topics, grades, audio
     types, top creators), Cloud Discovery Taste Profile inspection (with
     graceful offline fallback), and Supply-vs-Demand comparison view.
   - **Tab 3 — Runner Operations**: Chrome profile open/close (preserving CDP
     safety & CSRF/loopback checks), `rub-web` health, Cloud summary, `_runs`.
5. **Automatic warehouse enrichment**:
   - Shared helper `enrich_warehouse_videos()` + CLI `warehouse enrich` running
     `extract_missing_audio` -> `transcribe_pending` -> `classify_warehouse_videos(version="auto_v3", scope="all", activate=True)`
     -> `score_warehouse_engagement` -> `backfill_tiktok_published_at`.
   - Hooked automatically into `run_daily.py` and approved-sample promotion in
     `account_pools.py` / `account_sample_warehouse.py` (configurable via env
     flag, default enabled).

## Scope and non-goals

- In scope: `app/rub-web` server & web feed, separate `rub_reco.sqlite3` state
  store, `app/feedcrawler-runner/tools/dashboard_server.py`, warehouse
  auto-enrichment hooks & backfill execution, tests and Project OS updates.
- Non-goals: user login/authentication system, remote Cloudflare Worker/D1
  schema migrations or deployments, vector embedding pipelines, or altering
  Telegram delivery selection policy.

## Invariants

- `warehouse.sqlite3` remains strictly read-only from `app/rub-web` and
  `dashboard_server.py`.
- All recommendation tables and APIs accept an explicit `user_id` boundary so
  auth integration requires zero schema or formula rewrites.
- `dashboard_server.py` stays loopback-only (`127.0.0.1` / `localhost`) with
  CSRF validation on all state-mutating POST actions and never exposes secrets
  or browser session tokens.
- Public `rub-web` endpoints never expose internal admin/reset/switch controls.
- Chrome profile safety rules (mock keychain, `--profile-directory=Default`,
  graceful CDP close) remain unchanged.

## Implementation slices

1. `app/rub-web/server/reco-store.ts` + `reco.ts`: SQLite state store, feature
   extraction (including lightweight caption/title keyword tokenizer), reward
   model, two-speed affinity updates, 4-stage scorer/diversifier, inspect API.
2. `app/rub-web/server/server.ts` + `shared/contracts.ts`: `/api/v1/feed`,
   `/api/v1/events`, `/api/v1/interactions/like`, `/api/v1/interactions/save`,
   `/api/v1/interactions/state`, plus loopback-guarded `/api/internal/reco/*`
   management endpoints for the local dashboard.
3. `app/rub-web/src/*`: ❤️ Like button, server-synced 🔖 Save state, slide watch
   telemetry tracker (`watchMs`, `maxProgress`, `replays`, `detailsOpened`), and
   non-disruptive live queue refresh (`active + 2` onward).
4. `app/feedcrawler-runner/tools/dashboard_server.py`: redesigned 3-tab HTML
   control center (Viewer Profiles + Warehouse & Discovery Profile + Runner Ops)
   with unit tests in `tests/test_dashboard_server.py`.
5. `app/feedcrawler-runner/feedcrawler/warehouse.py` + `run_daily.py` +
   `account_pools.py`: `enrich_warehouse_videos()` helper, CLI `enrich`
   command, automatic post-ingest enrichment hooks, and live warehouse backfill.

## Acceptance checks

- Watching/completing/liking/saving videos in `rub-web` updates `rub_reco.sqlite3`
  and visibly shifts subsequent recommended videos toward matching creators,
  topics, and keywords while suppressing recently watched items.
- Quick-skipping (`< 2s`, `< 15%`) records negative reward and cools down
  matching session affinity immediately.
- Creator spacing (`>= 4`) and topic diversity (`<= 2` consecutive) hold across
  generated recommendation pages when enough distinct candidates exist.
- Switching or resetting a test profile on `http://127.0.0.1:8787` cleanly
  isolates state without touching `warehouse.sqlite3`.
- Unit tests pass for `app/rub-web` (Vitest + typecheck + build),
  `app/feedcrawler-runner` (`unittest` + `ruff`), and `tools/check_docs.py`.

## Validation

- `app/rub-web`: `npm run typecheck`, **31/31** Vitest tests (`format`, `media`,
  `preload`, `server`, `reco`), and `npm run build` pass; restarted LaunchAgent
  `com.feedcontrolbot.rub-web` and verified `127.0.0.1:3220` live HTTP `200` on
  public/loopback endpoints and HTTP `403` when `CF-Connecting-IP` or public
  `Host: rub.mexxai.com` is sent to `/api/internal/reco/*`.
- `app/feedcrawler-runner`: **219/219** `unittest` tests and `ruff check .`
  pass; verified live redesigned 3-tab Control Center (`http://127.0.0.1:8787`)
  connected to `rub-web`, local `warehouse.sqlite3`, and Cloud Discovery API.
- Documentation checks: `python3 tools/check_docs.py` passed with `0 errors`
  (`project-os/current-state.md` 79/80 lines).
- Warehouse backfill: `mlx-whisper` ASR completed **212/212** original pending
  videos (`0` failures); `auto_v3` LLM completed **491** videos in batch (total
  **613** `auto_v3`, **688** classified, **1,312** total playable videos after
  new crawls) before upstream `https://api.mexxai.com/v1/chat/completions`
  returned `503 Service Unavailable`; `score-engagement` refreshed all scored
  entries.

## Related documents

- [Content Warehouse v1](content-warehouse-v1.md)
- [Domain model](../../domain-model.md)
- [Engineering](../../engineering.md)
- [Architecture](../../architecture.md)
