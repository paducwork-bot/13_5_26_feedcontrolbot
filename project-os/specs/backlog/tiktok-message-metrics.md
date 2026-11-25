# TikTok Message Metrics

## Status

Partially implemented

## Context

This backlog item concerns TikTok metrics. Active runtime sources are TikTok
and Douyin; this spec does not change that allowlist.
Telegram captions should stay compact and avoid large blank gaps between hashtag/content
lines.

## Current Behavior

- TikTok media is crawled by the local runner and sent directly to Telegram.
- Telegram message formatting compacts blank content lines before delivery.
- Source links are still included in the message.
- TikTok crawler writes engagement stats into `metadata.txt` when page data exposes them:
  views, likes, comments, shares, and saves.
- Delivery message formatting includes a compact `Stats` section when those metadata fields
  are present.
- A one-post debug run on
  `https://www.tiktok.com/@ai.so.easy/video/7677203884263230741` captured:
  views `271500`, likes `12700`, comments `405`, shares `2379`, saves `8095`.

## Desired Follow-Up

Keep verifying TikTok engagement stats across more real posts when the crawler can reliably
capture them:

- Likes / hearts.
- Comments.
- Views.
- Shares.

## Notes

- Do not guess metrics from unstable UI text without tests or a clear extraction contract.
- Metrics currently flow from crawler metadata through `manage_crawl.build_post_record()` into
  `delivery.build_telegram_message()`.
- Keep the message compact. Stats should fit on one concise line when present.
