# Project Context

## Product Overview

FeedControl is a development-only automation system for routing crawled social media content into Telegram forum topics.

The system has two application parts:

- `feedcontrol-cloud`: Cloudflare Worker and D1 control plane for Telegram admin commands, topic/link mappings, sent-history records, and runner delivery status.
- `feedcrawler-runner`: local Python runner that fetches crawl targets and sent history from the Worker, crawls supported social platforms, stores output locally, sends media/content directly to Telegram topics, and syncs sent/failed delivery records back to D1.

The cloud side stores control data and delivery metadata only. The local runner owns downloaded media, debug artifacts, local logs, runtime output, and direct Telegram uploads.

## Goals

- Let a configured Telegram admin create and delete Telegram forum topics through bot commands.
- Let a configured Telegram admin add, delete, and list monitored social profile/channel links.
- Store topic, link, routing, admin-flow state, callback token, sent-history, and delivery-status data in Cloudflare D1.
- Let a local runner fetch targets and sent history from the Worker.
- Crawl the latest content from supported social platforms.
- Deduplicate already sent posts before sending them again.
- Send crawled content and media directly from the runner to the configured Telegram group topic.
- Sync sent/failed delivery status and successful sent post IDs back to the cloud control plane.
- Keep heavy crawl media and debug artifacts local to the runner.

## Non Goals

- Do not store crawled media, debug HTML, screenshots, or downloaded files in Cloudflare D1.
- Do not relay crawler media files through the Cloudflare Worker.
- Do not use this repository for non-development resources or live user/customer data.
- Do not provide a web frontend UI.
- Do not run Telegram bot polling in the local runner.
- Do not manage D1 schema from the runner.
- Do not create production deployment, rollback, or migration procedures in Project OS.

## MVP Scope

### Cloud Control Plane

- Cloudflare Worker entry point at `app/feedcontrol-cloud/src/index.ts`.
- Telegram webhook route at `POST /webhook`.
- Telegram admin commands: `/add_topic`, `/del_topic`, `/add_link`, `/del_link`, `/list_links`, and `/cancel`.
- Inline callback flows for confirming topic/link creation and deletion.
- D1 migrations for topics, links, sent history, admin state, callback tokens, and delivery status.
- Authenticated internal API routes for runner integration.

### Local Runner

- Batch entry point: `cd app/feedcrawler-runner && python3 prefect_flow.py`.
- Single URL/debug entry point: `python3 get_first_social_post.py --url <url> --no-telegram`.
- Platform modules for Facebook, YouTube, TikTok, Instagram, Threads, and Douyin.
- Scan, dedupe, crawl, Telegram send, sync, and cleanup flow.
- Unit tests for URL helpers, path helpers, ingestion/history logic, Telegram message building, delivery sync helpers, and Threads local-data dedupe.

### Out Of Scope

- Frontend UI.
- Production environment documentation.
- Centralized cloud media storage.
- Formal CI setup.

## Roadmap

Unknown / Not currently defined.

## Personas

- Telegram admin: manages topics and monitored links through the bot.
- Local runner operator: runs or schedules the Mac/Python crawler.
- Future coding agent: reads Project OS and safely modifies code without guessing.

## User Stories

- As the configured Telegram admin, I can create one or more Telegram forum topics so crawled content has routing destinations.
- As the configured Telegram admin, I can delete or close an existing Telegram forum topic so stale routes are removed.
- As the configured Telegram admin, I can add supported social links to a selected topic so the runner knows what to crawl and where to send results.
- As the configured Telegram admin, I can delete saved social links so they are no longer crawled.
- As the configured Telegram admin, I can list saved links and their topic mappings.
- As the local runner, I can fetch crawl targets from the Worker using an internal secret.
- As the local runner, I can fetch sent-history IDs so previously sent posts are skipped.
- As the local runner, I can crawl supported social platforms and write output under `DATA_DIR`.
- As the local runner, I can send successfully crawled content and media directly to the configured Telegram forum topic.
- As the local runner, I can sync successful and failed delivery records back to the Worker.

## Feature Overview

### Telegram Admin Commands

Admin commands are handled only when the message is from the configured `ADMIN_USER_ID` in private chat.

- `/add_topic`: prompts for topic names or accepts names as arguments, then confirms creation through inline buttons.
- `/del_topic [topic_name]`: deletes a topic by name or shows a paginated inline keyboard when no argument is supplied.
- `/add_link`: prompts for a topic, then accepts one or more links and confirms saving them.
- `/del_link [profile_link]`: deletes a link by URL or shows a paginated inline keyboard when no argument is supplied.
- `/list_links`: lists saved links and their topic names.
- `/cancel`: cancels the current admin flow.

### Runner API Flow

- `GET /api/targets`: returns profile URLs, topic names, thread IDs, and detected platform values.
- `GET /api/history`: returns sent history IDs.
- `POST /api/sync`: upserts sent and failed delivery records. Successful sends are also written to sent history for deduplication.

### Runner Batch Flow

1. Load environment values.
2. Fetch targets and history from the Worker.
3. Open each profile/channel and scan latest post URLs.
4. Filter already-sent posts by UID/history.
5. Crawl each new post and save output under `DATA_DIR/<platform>/<profile>/<post_id>/`.
6. Send new items directly to Telegram.
7. Sync successful and failed delivery status back to the Worker, including Telegram message IDs when available.
8. Clean local media files after sync.

## Acceptance Philosophy

- Cloud typecheck should pass before cloud changes are considered complete.
- Runner unit tests should pass before runner changes are considered complete.
- Cloud must reject unauthenticated internal API calls.
- Only successful Telegram sends should be written to `Sent_History`.
- Failed sends should be written to `Delivery_Status` but remain eligible for retry.
- No secret values should be committed or documented.
- Unknown details should be marked as `Unknown / Not currently defined`.

## Glossary

- FeedControl: overall system composed of the cloud control plane and local crawler runner.
- `feedcontrol-cloud`: Cloudflare Worker application that owns Telegram admin commands, D1 control data, and internal APIs.
- `feedcrawler-runner`: Python application that performs crawling, Telegram posting, delivery sync, and local cleanup.
- Target: social profile/channel URL plus Telegram routing data returned by `GET /api/targets`.
- Topic: Telegram forum topic stored in D1 with `topic_name` and `thread_id`.
- Link: monitored social profile/channel URL mapped to a topic.
- Sent history: D1 records of post IDs already sent successfully to Telegram.
- Delivery status: D1 records for latest sent/failed runner delivery result.
- `history_id`: normalized post identity, usually `<platform>:<post_id>`.
- `DATA_DIR`: local runner directory for crawled content, metadata, media, and debug artifacts.
- Callback token: short-lived D1 record used by Telegram inline button flows.
- Admin state: D1 record tracking the current multi-step Telegram admin flow.
