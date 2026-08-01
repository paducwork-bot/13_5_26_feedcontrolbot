# Setup

## Setup

### Cloud Control Plane

```bash
cd app/feedcontrol-cloud
npm install
cp .dev.vars.example .dev.vars
npm run typecheck
```

Fill `.dev.vars` with development-only values.

### Local Runner

```bash
cd app/feedcrawler-runner
python3 -m pip install -r requirements.txt
cp .env.example .env
python3 -m unittest discover -s tests
```

Fill `.env` with development-only values for the Worker URL, internal API secret, Telegram credentials, and Chrome profile paths.
The default runner Chrome profile is the repo-local `.chrome-profile-run` directory. The
runner creates it automatically and launches Chrome from platform crawlers when browser/CDP
access is needed. `CHROME_PROFILE_MODE=original` is the default and persists cookies/login
sessions in `.chrome-profile-run`. `CHROME_PROFILE_MODE=copy` launches from a temporary copied
profile and does not write new session changes back to the repo profile.

## Development Environment

Run the Worker locally with Wrangler:

```bash
cd app/feedcontrol-cloud
npm run dev
```

Run a runner batch once:

```bash
cd app/feedcrawler-runner
python3 prefect_flow.py
```

Run one URL without Telegram sending from the crawler entry point:

```bash
cd app/feedcrawler-runner
python3 crawl_target.py --url <profile_or_channel_link> --no-telegram
```

Existing runner documentation mentions this Prefect schedule:

```txt
cron="0 6 * * *", timezone="Asia/Ho_Chi_Minh", worker pool="mac-m4-pool"
```

Development scheduler setup details are otherwise Unknown / Not currently defined.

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
- Runner: local filesystem storage under `DATA_DIR` stores crawl output, media, metadata, and debug artifacts.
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

The runner is expected to run on a local Mac/Prefect worker according to existing docs. Detailed development deployment steps for Prefect are Unknown / Not currently defined.

Production deployment is intentionally not documented here.

## Development Secrets

Use development-only values. Do not include secret values in this repository.

### `app/feedcontrol-cloud/.dev.vars`

- `BOT_TOKEN`
- `ADMIN_USER_ID`
- `GROUP_CHAT_ID`
- `INTERNAL_API_SECRET`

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
- `CRAWLER_DEBUG`
- `TELEGRAM_UPLOAD_BACKEND`
- `TELEGRAM_API_ID`
- `TELEGRAM_API_HASH`
- `PYROGRAM_SESSION_NAME`
- `PYROGRAM_SESSION_DIR`
- `PYROGRAM_SESSION_STRING`
- `TELEGRAM_MAX_MEDIA_FILES`
- `TELEGRAM_ITEM_TIMEOUT_SECONDS`
- `PREFECT_API_URL`
- `PREFECT_API_KEY`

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
- `YOUTUBE_FORMAT`
- `YOUTUBE_COOKIES_FROM_BROWSER`
- `INSTAGRAM_MODE`
- `DOUYIN_SEEKIN_URL`
- `DOUYIN_WAIT_SEEKIN`
- `DOUYIN_VERIFY_TIMEOUT`
- `DOUYIN_PROFILE_RELOAD_ATTEMPTS`

## Notes

- Do not commit `.dev.vars`, `.env`, Pyrogram session files, local data, or logs.
- Full runner execution can require Chrome profile access, Telegram development credentials, Worker development endpoint access, and network access to social platforms.
- `.chrome-profile-run/` is local runtime state. Do not commit it, copy browser sessions from other projects into it, or print cookies/login data from it.
- `prefect_flow.py` loads the runner `.env` before resolving runner paths and pipeline settings.
