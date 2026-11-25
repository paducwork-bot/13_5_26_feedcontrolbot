"""Tiktok crawling through signed web APIs and direct CDN downloads."""

from __future__ import annotations

from feedcrawler.platforms.direct_api import crawl_targets


def crawl_tiktok_targets(profile_url=None, history_ids=None, limit=5, args=None, no_telegram=True):
    return crawl_targets("tiktok", profile_url, history_ids, limit, args)
