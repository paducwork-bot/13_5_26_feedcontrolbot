# Setup

## Setup

### Cloud Control Plane

```bash
cd app/feedcontrol-cloud
npm install
test -f .dev.vars || cp .dev.vars.example .dev.vars
npm run typecheck
```

Fill `.dev.vars` with development-only values.

### Local Runner

Requires Python 3.12+, Chrome and `ffprobe` from FFmpeg. `ffmpeg` is also used for
optional subtitle-to-SRT conversion and by the explicit live smoke-test tool.
Missing ffmpeg fails only the optional subtitle phase after media succeeds.
The direct TikTok/Douyin provider adds
`pydantic`, `structlog`, `wreq` and `httpx`; install requirements into the runner
venv. Its vendored components were tested on local Python 3.14.4; the upstream
full application is not deployed and has its own Python-version constraints.

```bash
cd app/feedcrawler-runner
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
# Optional local Apple Silicon ASR / vocal separation / lyrics fingerprinting stack:
.venv/bin/python -m pip install -r requirements-ml.txt
test -f .env || cp .env.example .env
.venv/bin/python -m unittest discover -s tests
```

Fill `.env` with development-only values for the Worker URL, internal API secret, Telegram credentials, and Chrome profile paths.
The default runner Chrome profile is managed centrally by SoftwareFactory at
`/Volumes/WD_BLACK/Documents/SoftwareFactory/shared/chrome-profiles/feedcontrolbot/`
(resolved automatically via `feedcrawler.config.runner_chrome_profile_dir()` or `CHROME_PROFILE_DIR`).
Do not keep local Chrome profile folders inside this repository. The
runner creates it automatically and launches Chrome from platform crawlers when browser/CDP
access is needed. `CHROME_PROFILE_MODE=original` is the default and persists cookies/login
sessions in `shared/chrome-profiles/feedcontrolbot`. `CHROME_PROFILE_MODE=copy` launches from a
temporary copied profile and does not write new session changes back to the runner profile.

To open the dedicated profile manually for login or inspection (matching the runner's exact
`--profile-directory=Default` and `--use-mock-keychain` flags):

```bash
cd app/feedcrawler-runner
./bin/open-chrome-profile.sh
```

When this Chrome window is already open, TikTok/Douyin crawlers attach to its DevTools port
and close only their temporary tab without terminating the browser. When launched unattended,
the runner shuts Chrome down gracefully via CDP `Browser.close` so cookies flush cleanly.

## Development Environment

Run the Worker locally with Wrangler:

```bash
cd app/feedcontrol-cloud
npm run dev
```

Run a runner batch once:

```bash
cd app/feedcrawler-runner
.venv/bin/python run_daily.py
```

Run one URL without Telegram sending from the crawler entry point:

```bash
cd app/feedcrawler-runner
.venv/bin/python crawl_target.py --url 'https://www.tiktok.com/@example' --no-telegram
```

Run the local dashboard:

```bash
cd app/feedcrawler-runner
.venv/bin/python tools/dashboard_server.py
```

The dashboard serves local-only project status, Telegram delivery counts from runner
manifests, cloud target/history counts when credentials are available, and buttons to open or
close the FeedControl Chrome profile.

Runner daily schedule:

```txt
06:00 local Mac time
```

The current local scheduler uses macOS `launchd`.

LaunchAgent source file:

```bash
app/feedcrawler-runner/launchd/com.feedcontrolbot.runner.plist
```

Installed user LaunchAgent path:

```bash
~/Library/LaunchAgents/com.feedcontrolbot.runner.plist
```

The repository plist schedules 06:00 local Mac time and calls the installed
wrapper through /bin/zsh. These paths describe the source configuration;
verify the installed job separately:

```bash
~/Library/Application Support/FeedControlBot/run_daily_launchd.sh
```

The source wrapper `app/feedcrawler-runner/bin/run_daily_launchd.sh` checks the volume and starts the local Python runner with `DAILY_LOCK_WAIT_SECONDS` defaulting to 1800. Direct execution defaults to no wait. Python releases the crawl lock before taking the ML lock. Pool cleanup and immediate enrichment defer while ML is busy. The installed wrapper is a separate copy. Older wrappers holding `FEEDCONTROL_LOCK_HELD=1` keep the crawl lock across ML until updated.

Check scheduler status:

```bash
launchctl print gui/$(id -u)/com.feedcontrolbot.runner
```

Start an installed idle job manually (sends media and performs normal cleanup).
Avoid -k: it terminates an existing run and can interrupt delivery.

```bash
launchctl kickstart gui/$(id -u)/com.feedcontrolbot.runner
```

Disable the schedule:

```bash
launchctl bootout gui/$(id -u)/com.feedcontrolbot.runner
```

Logs:

```bash
~/Library/Application Support/FeedControlBot/logs/feedcrawler-launchd.log
~/Library/Application Support/FeedControlBot/logs/feedcrawler-launchd.stdout.log
~/Library/Application Support/FeedControlBot/logs/feedcrawler-launchd.stderr.log
```

Account-pool intake schedule (every 30 seconds, prioritizes queued jobs before hourly maintenance):

- Source plist: `app/feedcrawler-runner/launchd/com.feedcontrolbot.account-pools.plist`
- Installed plist: `~/Library/LaunchAgents/com.feedcontrolbot.account-pools.plist`
- Source wrapper: `app/feedcrawler-runner/bin/run_account_pools_launchd.sh`
- Installed wrapper: `~/Library/Application Support/FeedControlBot/run_account_pools_launchd.sh`
- Logs: `~/Library/Application Support/FeedControlBot/logs/account-pools.log` and `account-pools-error.log`
- Check status: `launchctl print gui/$(id -u)/com.feedcontrolbot.account-pools`

Self-hosted Warehouse Web (`app/rub-web`, `127.0.0.1:3220` -> `https://rub.onlydict.com`):

- Source plist: `app/rub-web/launchd/com.feedcontrolbot.rub-web.plist`
- Installed plist: `~/Library/LaunchAgents/com.feedcontrolbot.rub-web.plist`
- Local secret config: `app/rub-web/.env` (git-ignored, `chmod 600`) with `RUB_ACCESS_TOKEN` (primary `owner` account) and optional `RUB_ACCOUNT_<USER_ID>=<passkey>|<Display Name>|<Description>` entries for additional isolated viewer accounts on non-loopback Cloudflare Tunnel access.
- Build & restart: `cd app/rub-web && npm run build && launchctl kickstart -k gui/$(id -u)/com.feedcontrolbot.rub-web`

## Database Setup

The cloud control plane uses Cloudflare D1 through the `DB` binding in `app/feedcontrol-cloud/wrangler.toml`.

Apply local migrations for development:

```bash
cd app/feedcontrol-cloud
npm run d1:migrate:local
```

Apply migrations to the development server database only when intentionally working with the development server:

```bash
cd app/feedcontrol-cloud
npm run d1:migrate:remote
```

Do not use non-development D1 databases with this repository.

The runner does not use a managed database. It stores crawl output on the local filesystem under `DATA_DIR`.

An archived SQLite file exists under the runner archive folder. Its active runtime role is Unknown / Not currently defined.

## OAuth Setup

No OAuth setup is currently defined.

The project uses Telegram credentials and optional Pyrogram/MTProto credentials, but no OAuth flow is implemented in the application.

## Email Setup

No email setup is currently defined.

## Storage Setup

- Cloud: D1 stores control data and delivery metadata only.
- Runner: `DATA_DIR` holds staging output, metadata, sidecars, debug artifacts, the
  checksum-verified local Video Warehouse (`WAREHOUSE_DIR` or `DATA_DIR/warehouse/`,
  indexed by `warehouse.sqlite3`), the separated `rub-web` viewer profile DB
  (`DATA_DIR/rub-web/rub_reco.sqlite3`), and WAL-safe online SQLite hot backups
  (`DATA_DIR/backups/sqlite/`, rotated via `warehouse backup` and daily runs).
  With a custom warehouse, the default viewer DB is under its parent in `rub-web/rub_reco.sqlite3`.
  Set the same absolute `RUB_RECO_DB` in each process if overriding this path.
  A missing viewer DB is listed in the backup manifest. Partial snapshots rotate separately.
  Cloud sync can proceed during retention failures. Cleanup requires both retention and sync.
- Do not store runner media in Cloudflare D1.
- Do not route runner media through the Worker.

## Deployment Setup

The expected deployment target for this system is the development server only.

The cloud app includes Wrangler scripts that can deploy the Worker and apply D1 migrations. Use these only for development-server resources:

```bash
cd app/feedcontrol-cloud
npm run d1:migrate:remote
npm run deploy
```

The exact development server domain, webhook URL, and secret setup process are Unknown / Not currently defined in Project OS.

The runner is expected to run on a local Mac/Python runner according to existing docs. Detailed development deployment steps for are Unknown / Not currently defined.

Production deployment is intentionally not documented here.

## Development Secrets

Use development-only values. Do not include secret values in this repository.

### `app/feedcontrol-cloud/.dev.vars`

- `BOT_TOKEN`
- `ADMIN_USER_ID`
- `GROUP_CHAT_ID`
- `INTERNAL_API_SECRET`
- `WEBHOOK_SECRET` (recommended; enforces `X-Telegram-Bot-Api-Secret-Token` on `POST /webhook`)
- `REQUIRE_WEBHOOK_SECRET` (set to `1` on deployed Workers to fail closed when `WEBHOOK_SECRET` is unset)

### `app/rub-web/.env`

- `RUB_ACCESS_TOKEN` (protects non-loopback Cloudflare Tunnel access with signed `HttpOnly` session cookies; loopback `127.0.0.1` bypasses login for local dashboard)

### `app/feedcrawler-runner/.env`

- `CLOUDFLARE_API_URL`
- `INTERNAL_API_SECRET`
- `BOT_TOKEN`
- `GROUP_CHAT_ID`
- `CHROME_PROFILE_DIR`
- `CHROME_PROFILE_MODE`
- `CHROME_DEBUG_PORT`
- `CHROME_BIN`
- `DATA_DIR`
- `FEEDCONTROLBOT_LOG_PATH`
- `CRAWLER_TIMEOUT_SECONDS`
- `CRAWLER_MAX_MEDIA_BYTES` (default 268435456; per downloaded file)
- `CRAWLER_DEBUG`
- `TELEGRAM_UPLOAD_BACKEND`
- `TELEGRAM_API_ID`
- `TELEGRAM_API_HASH`
- `PYROGRAM_SESSION_NAME`
- `PYROGRAM_SESSION_DIR`
- `PYROGRAM_SESSION_STRING`
- `TELEGRAM_MAX_MEDIA_FILES`
- `TELEGRAM_ITEM_TIMEOUT_SECONDS`
- `LLM_BASE_URL` (optional OpenAI-compatible base URL for account-label proposals)
- `LLM_API_KEY` (optional API key for account-label proposals)
- `LLM_MODEL` (optional model ID for account-label proposals)
- `LLM_TIMEOUT_SECONDS` (optional per-request timeout, default `90`, range `1`-`120`;
  one retry for transport errors, timeouts, or HTTP 408/429/500/502/503/504)

Platform-specific optional names observed in docs/code:

- `FACEBOOK_CHROME_DEBUG_PORT`
- `YOUTUBE_CHROME_DEBUG_PORT`
- `TIKTOK_CHROME_DEBUG_PORT`
- `INSTAGRAM_CHROME_DEBUG_PORT`
- `INSTAGRAM_STORIES_CHROME_DEBUG_PORT`
- `INSTAGRAM_CHROME_PROFILE_MODE`
- `INSTAGRAM_CHROME_LAUNCHER`
- `INSTAGRAM_CHROME_NEW_WINDOW`
- `THREADS_CHROME_DEBUG_PORT`
- `DOUYIN_CHROME_DEBUG_PORT`
- `YOUTUBE_TAB`
- `INSTAGRAM_MODE`

## Notes

- TikTok and Douyin now use native API/CDN downloads. The old Seekin URL/wait/
  verification flags were removed. Profile requests denied by the platform
  report a login/verification error; sign into the runner's Chrome profile when
  needed. Individual public video URLs may work without a logged-in profile.
- Do not commit `.dev.vars`, `.env`, Pyrogram session files, local data, or logs.
- Full runner execution can require Chrome profile access, Telegram development credentials, Worker development endpoint access, and network access to social platforms.
- The SoftwareFactory-managed `shared/chrome-profiles/feedcontrolbot/` directory is local runtime state (and never stored inside this repo). Do not commit it, copy browser
  sessions from other projects into it, or print cookies/login data from it.
- The dashboard is local-only and must not display `.env` secret values or browser cookie
  contents.
- `run_daily.py` loads the runner `.env` before resolving runner paths and pipeline settings.
