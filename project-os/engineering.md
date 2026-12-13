# Engineering

## Coding Standards

### TypeScript

- Use TypeScript strict settings.
- Use ES module syntax.
- Follow Prettier config: double quotes, semicolons, trailing commas where applicable, print width 100.
- Keep Hono route definitions in `app/feedcontrol-cloud/src/index.ts`, domain modules in `account-pools.ts` / `recommendations.ts` / `recommendations-parser.ts` / `weak-accounts.ts`, and shared Worker utilities in `auth.ts`, `telegram.ts`, and `urls.ts`.

### Python

- Use Python 3 style with `from __future__ import annotations` in main modules where already present.
- Keep standard library imports before optional dependency imports.
- Use type hints where helpful.
- Follow Black and Ruff settings in `app/feedcrawler-runner/pyproject.toml`: Python 3.12 target, line length 100.
- Use Python `unittest` for current tests.

### Documentation

- Keep docs factual and scoped to current behavior.
- Do not include secret values.
- Mark missing details as `Unknown / Not currently defined`.
- Prefer canonical Project OS files over duplicate local summaries.

## Backend Rules

### Cloud Worker

- Keep D1 schema changes in `app/feedcontrol-cloud/migrations`.
- Keep internal API auth checks on runner-facing endpoints.
- Do not accept Telegram admin commands outside private chat from `ADMIN_USER_ID`.
- Keep URL normalization deterministic before storing links.
- When changing API response shapes, update runner code and Project OS docs together.
- Do not store crawler media, screenshots, or debug HTML in D1.
- Do store runner delivery metadata in D1 when the runner syncs sent/failed status.
- Keep `Sent_History` limited to successful sends so failed Telegram deliveries can be retried.

### Python Runner

- Keep `run_daily.py` responsible for high-level orchestration over runner stages.
- Keep cloud target/history fetch and delivery status API helpers in `feedcrawler/sync_cloud.py`.
- Keep crawl planning, platform dispatch, output parsing, and crawl result manifests in
  `feedcrawler/manage_crawl.py`.
- Keep Telegram upload, delivery message/record helpers, delivery result manifests,
  delivery sync, and cleanup helpers in `feedcrawler/delivery.py`.
- Keep platform-specific crawling in `feedcrawler/platforms`.
- Keep shared URL/path/dedupe helpers in `feedcrawler/urls.py`, `feedcrawler/paths.py`, and `feedcrawler/ingestion.py`.
- Preserve machine-readable stdout markers used by `run_daily.py`, including `===== OUTPUT FOLDER =====` and `===== NO NEW TARGETS =====`.
- Send media directly from the runner to Telegram; do not route media files through the Worker.
- Sync both successful and failed Telegram delivery records back to cloud.
- Delete local media only for successfully sent delivery records; keep failed delivery media
  available for retry and debugging.
- Do not require live external services for unit tests.
- Do not include secrets or local credential values in tests or docs.
- TikTok/Douyin use the direct API provider. Keep cookies/signatures in memory,
  validate CDN files with ffprobe, and exclude incomplete/dry-run crawl markers
  from delivery. Vendor refreshes use `tools/vendor_dtk_core.py` against the pinned
  clean checkout; retain its license and provenance. Do not hand-format vendor code.

## Frontend Rules

- Local Control Center (`tools/dashboard_server.py` + `tools/dashboard_views.py`): preserve loopback-only binding, CSRF token checks, and keep `.env` secrets and browser cookies out of its UI.
- Self-hosted Warehouse Feed (`app/rub-web`, React 19 + Vite + Fastify 5): zero third-party embed iframes (`frame-src 'none'`), keep `warehouse.sqlite3` strictly read-only, protect non-loopback access via `RUB_ACCESS_TOKEN` signed `HttpOnly` cookie (`server/auth.ts`), enforce Same-Origin CSRF checks on all mutating `/api/v1/*` and `/api/auth/*` POST routes, and keep `/api/internal/reco/*` strictly loopback-only.

## Database Rules

- D1 is the cloud control database for topics, links, sent history, admin state, callback tokens, and delivery status.
- Store schema changes as SQL migrations in `app/feedcontrol-cloud/migrations`.
- Preserve foreign key behavior between `Links.topic_name` and `Topics.topic_name`.
- Keep `profile_url` unique in `Links`.
- Keep `video_id` unique in `Sent_History`.
- Keep `video_id` unique in `Delivery_Status`.
- Write only successful Telegram deliveries to `Sent_History`.
- Write sent and failed Telegram deliveries to `Delivery_Status`.
- Do not store downloaded media, screenshots, debug HTML, or local crawler artifacts in D1.
- Runner output belongs under `DATA_DIR`.
- Do not make the Worker depend on files under runner `DATA_DIR`.

## Testing Rules

Cloud validation:

```bash
cd app/feedcontrol-cloud
npm run typecheck
npm run format:check
npm test
```

Rub-Web validation:

```bash
cd app/rub-web
npm run typecheck
npm test
npm run build
```

Runner validation:

```bash
cd app/feedcrawler-runner
.venv/bin/ruff check . ../../tools ../../referral
.venv/bin/ruff format --check . ../../tools ../../referral
.venv/bin/python -m unittest discover -s tests
```

Heavy optional ML/audio dependencies (`mlx-whisper`, `demucs`, `silero-vad`,
`shazamio`, `syncedlyrics`) live in `app/feedcrawler-runner/requirements-ml.txt`
so CI (`requirements.txt`) stays lightweight and fast on Linux runners. Unit tests
must never load local `.env` secrets into `os.environ`.

Current runner coverage focuses on:

- URL classification and normalization.
- Path helper behavior.
- History parsing and skip logic.
- Ingestion and candidate dedupe.
- Telegram message building.
- Delivery sync helper behavior.
- Media dedupe.
- Threads local data dedupe.

For documentation-only changes, run `python3 tools/check_docs.py` and
`git diff --check` from repository root. Do not run live crawls or sends to
validate prose. The [document map](README.md) owns reading budgets and file routing.

Do not run live crawler or Telegram sends unless development credentials and external-service access are intentionally available.

## Anti Patterns

- Do not change public behavior while only claiming to reorganize files.
- Do not add new product features during repository reorganization.
- Do not add dependencies without documenting them in Project OS and the relevant app README.
- Do not move files without updating paths, commands, and docs.
- Do not place secrets in documentation, tests, logs, examples, or committed config.
- Do not mix unrelated feature changes with refactors or documentation updates.
- Do not store crawler media or debug artifacts in Cloudflare D1.
- Do not route crawler media through the Worker.
- Do not make unit tests depend on live social platforms, Telegram, or Cloudflare.
- Do not create production deployment, rollback, or migration docs in this repository.
- Do not rewrite platform crawlers unless a narrow behavior-preserving path fix requires it.

## Definition of Done

- Relevant implementation is complete and scoped to the request.
- Available validation commands pass, or failures are documented clearly.
- Any API/schema/path changes are reflected in Project OS.
- No real secret values are added.
- Runtime outputs are not added to Project OS.
- `project-os/current-state.md` is updated for major completed work.
- Architecture-impacting changes are reflected in `project-os/decisions/README.md`.

## Documentation Update Rules

- Update `context.md` for product scope, goals, features, personas, and glossary changes.
- Update `architecture.md` for system, API, database, auth, module, or integration changes.
- Update `engineering.md` for coding, testing, and process rules.
- Update `setup.md` for setup, environment, database, secret, or development deployment changes.
- Update `safety.md` for safety, secret, data, deployment, or destructive-operation rules.
- Update `current-state.md` after major work is completed.
- Prefer editing canonical files instead of creating new one-off documentation.
- Start agent orientation with AGENTS.md, current-state.md and the document map;
  then load the task route and relevant spec.
- Keep current behavior, proposed design, and historical evidence visibly
  separate. Use `Proposed`, `Planned`, or `Unknown / Not currently defined` for
  work that is not implemented.
- Use `domain-model.md` for stable account/video/evidence vocabulary and
  `operations.md` for operator procedures. Do not duplicate their definitions in
  app-specific READMEs.
