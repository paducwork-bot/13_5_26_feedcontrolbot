# FeedControl Cloud

Cloudflare Worker + D1 control plane for FeedControl.

For project intent, current state, domain vocabulary, and operating rules, read
the [Project OS map](../../project-os/README.md). This README is limited to cloud
commands, endpoints, and cloud-specific behavior.

This project does not store crawled video files, debug HTML, screenshots, or media artifacts. It stores only control data:

- Telegram topics
- monitored profile/channel URLs
- topic routing
- sent post IDs for deduplication
- runner delivery status, including Telegram message IDs and send errors
- account identities, observations, evidence, review decisions and derived pools

## Runtime Responsibilities

- Receive Telegram admin commands through `POST /webhook`.
- Create/delete Telegram forum topics.
- Store topic and URL mappings in Cloudflare D1.
- Expose authenticated internal APIs for the local runner.
- Store delivery status synced by the runner after the runner sends directly to Telegram.

The cloud project does not relay crawled media files. The runner uploads media directly to Telegram and then syncs delivery metadata back to the cloud API.

## Internal API

Every internal endpoint requires `x-api-secret: <INTERNAL_API_SECRET>` or `Authorization: Bearer <INTERNAL_API_SECRET>`.

- `GET /api/targets`: returns crawl targets with `profile_url`, `topic_name`, `thread_id`, and `platform`.
- `GET /api/history`: returns sent post IDs.
- `POST /api/sync`: accepts sent and failed delivery records from the runner. Successful records are written to `Sent_History`; all delivery records are written to `Delivery_Status`.
- `GET/POST /api/catalog/*`: authenticated manual account intake, assessment review,
  pool status and lifecycle checks.
- `GET/POST /api/recommendations/*`: authenticated `/find_new` recommendations, taste-profile sync, and `/discovery` schedule claims.

## Telegram Admin Commands

Commands are accepted only from `ADMIN_USER_ID` in private chat with the bot.

```text
/add_topic
/del_topic [topic_name]
/add_link
/del_link [profile_link]
/list_links
/find_new [description]
/discovery
/profile
/review_accounts
/pools
/intake [--recheck] [shared-link]
/pool_status
/cancel
```

`/add_topic`, `/add_link`, and `/intake` use interactive follow-up prompts with inline
confirmation buttons (and `/intake` previews fresh vs. recheckable duplicate links).
`/del_topic` and `/del_link` show a paginated inline keyboard when no argument is supplied;
after opening that flow, the admin can also send the topic name or link as plain text to
delete it immediately. `/profile` inspects the current Taste Profile built from local
Video Warehouse videos and saved/approved accounts (overview, video stats breakdown,
source accounts, and on-demand rebuild trigger). Manual `/label` is omitted from the
slash-command menu in favor of AI auto-labeling, while tapping **Label** on a review card
or typing `/label <review-id> <languages> <topic-ids>` remains supported as a fallback.

Account intake is currently manual: send a profile or video URL directly in private chat
(with a one-tap **Recheck** button on duplicate replies) or run `/intake` to preview and
confirm before queueing a Level 2 deep creator/audience/style check. Autonomous keyword
discovery (`/discover` and `/api/catalog/discovery*`) is retained dormant and paused by
default; set `ENABLE_ACCOUNT_DISCOVERY=1` on both Worker and runner only when explicitly
re-enabling it.

## Development Setup

```bash
npm install
npm run typecheck
```

This project does not use `.env`. For local `wrangler dev`, use `.dev.vars`.

```bash
test -f .dev.vars || cp .dev.vars.example .dev.vars
```

For the development server only, set the same values as Cloudflare secrets:

```bash
npx wrangler secret put BOT_TOKEN
npx wrangler secret put ADMIN_USER_ID
npx wrangler secret put GROUP_CHAT_ID
npx wrangler secret put INTERNAL_API_SECRET
```

Create the D1 database if needed, put the `database_id` in `wrangler.toml`, then run:

```bash
npm run d1:migrate:remote
```

Deploy to the development server only:

```bash
npm run deploy
```

Set the Telegram webhook (passing `secret_token` matching `WEBHOOK_SECRET`, and set `REQUIRE_WEBHOOK_SECRET=1` on deployed Workers):

```bash
curl -X POST "https://api.telegram.org/bot$BOT_TOKEN/setWebhook" \
  -H "content-type: application/json" \
  -d "{\"url\":\"https://<worker-domain>/webhook\",\"secret_token\":\"$WEBHOOK_SECRET\"}"
```

For topic permission failures, see the
[permission troubleshooting note](docs/TELEGRAM_PERMISSION_DEBUG.md).

## File Layout

```text
.
├── src/{index,auth,telegram,urls,account-pools,recommendations,recommendations-parser}.ts
├── src/taxonomy.json
├── migrations/0001_schema.sql .. 0011_discovery_limit_range.sql
├── tests/{account-pools,core-worker,recommendations}.test.mjs
├── wrangler.toml
├── package.json
└── tsconfig.json
```
