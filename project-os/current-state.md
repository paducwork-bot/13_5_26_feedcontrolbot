# Current State

Updated: 2026-12-07. Scope: local source tree; deployment state is not inferred
from code. Keep this file at or below 80 lines.

## Current runtime

- Worker + D1 (`src/{index,auth,telegram,urls,account-pools,recommendations,recommendations-parser}.ts`)
  manage Telegram topics, monitored links, paginated `/api/history`, chunked
  `/api/sync` (50/batch), account-pool reviews, `/find_new`, `/discovery`, and
  `/profile`. Webhook checks `WEBHOOK_SECRET` (optional fail-closed
  `REQUIRE_WEBHOOK_SECRET=1`).
- Active local source allowlist: TikTok, YouTube, Douyin, Bilibili. Facebook,
  Instagram, and Threads remain retained in-tree as inactive modules for future work.
- Runner: sync targets/history, plan, crawl, upload directly to Telegram, retain
  checksum-verified bundles in `DATA_DIR/warehouse/` + `warehouse.sqlite3` (cached
  schema init, 30s `busy_timeout`, read-only query mode), WAL-safe online SQLite
  backups (`DATA_DIR/backups/sqlite/`), and manifest replica reconciliation
  (`warehouse reconcile-replicas`).
- Shared runtime (`feedcrawler/runtime.py`): unified `.env` loader (unittest-safe),
  shared cross-process lock across `run_daily.py`, `run_account_pools.py`, and
  launchd wrappers (with stale missing-PID recovery & volume check), and redacted
  error summaries. Heavy ML deps live in `requirements-ml.txt` (CI uses lean
  `requirements.txt`).
- Warehouse web feed (`app/rub-web`, React 19 + Fastify 5, no embeds): reads
  `warehouse.sqlite3` read-only with async `fs.promises.realpath` HTTP `206`
  streaming, `rub-reco-v1` (`rub_reco.sqlite3`), `RUB_ACCESS_TOKEN` signed
  `HttpOnly` session auth (`rub_session`, `Cache-Control: private` media, loopback
  bypassed for local dashboard), and Same-Origin CSRF checks on all mutating POST
  routes; `127.0.0.1:3220` via LaunchAgent -> `https://rub.mexxai.com`.
- Local Control Center (`tools/dashboard_server.py` + `tools/dashboard_views.py`,
  `127.0.0.1:8787`, 3 tabs): Viewer Profiles, Warehouse & Discovery, Runner Ops.

## Product direction and current task

- Implemented core: local Video Warehouse (1,920 videos, 73.75 GB: 98.85% `auto_v3`
  classified, 93.75% transcribed with 116/120 missing being `silent`), music
  vocal/instrumental lyrics sync (`music_lyrics.py`), Level 2 deep account intake
  & Small Topic pools (cap 50), `/find_new` + scheduled `/discovery` (3–20/day),
  and protected self-hosted viewer feed (`app/rub-web`).
- Manifest replica reconciliation completed locally (2026-12-07): 971 `unverified`
  replicas upgraded to `verified_manifest` + 17 inserted (`still_unverified=0`;
  790 older/unpublished warehouse videos have no local delivery manifest yet).

## Important gaps

- Remote Telegram replica verification for the 790 warehouse videos without local
  delivery manifests remains open. Douyin subtitle access remains unverified.
- Dev D1 (`database_id` `9cf0a106-9ccb-405e-8ac5-0787953690f8` in `wrangler.toml`)
  has `0004`–`0011`; latest deployed dev Worker at
  `https://feedcontrolbot.paduc210.workers.dev` (deploy version
  `27459d3c-acbe-4bd5-8b56-a6b50b5c0c0f` predates today's local Worker edits).

## Validation evidence

- 2026-12-07: `feedcontrol-cloud` `typecheck`/`format:check`/42 tests; `rub-web`
  `typecheck`/36 Vitest/`build` + live `127.0.0.1:3220` auth/401 tunnel verification;
  `feedcrawler-runner` 258 unittest + `ruff check`/`format --check` + `compileall`
  + shell syntax; live SQLite hot backup + manifest replica reconcile; `check_docs.py`.

## Next

1. Inspect/customize `RUB_ACCESS_TOKEN` in `app/rub-web/.env` and log in once on `https://rub.mexxai.com`.
2. When ready to deploy dev Worker changes, set `REQUIRE_WEBHOOK_SECRET=1` + `WEBHOOK_SECRET` and run `npm run deploy`.
3. Reconcile or publish the remaining 790 local warehouse videos lacking Telegram replicas.
