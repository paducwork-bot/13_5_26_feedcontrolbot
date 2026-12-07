import unittest
from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

from feedcrawler.account_pools import AccessFailure, shortvideo_snapshot


class AccountMetadataTests(unittest.IsolatedAsyncioTestCase):
    def client(self, *, foreign=False, missing_date=False):
        author = SimpleNamespace(
            uid="1", sec_uid="sec-1", unique_id="demo", nickname="Demo", stats=None
        )
        enriched = SimpleNamespace(
            uid="2" if foreign else "1",
            sec_uid="sec-1",
            unique_id="demo",
            nickname="Demo profile",
            stats=SimpleNamespace(follower_count=123, total_digg=456),
        )
        post = SimpleNamespace(
            author=author,
            content_id="100",
            web_url="https://www.tiktok.com/@demo/video/100",
            created_at=None if missing_date else datetime(2026, 11, 28, tzinfo=UTC),
            title="Python backend",
            stats=None,
        )
        client = MagicMock()
        client.browser.resolved_url = post.web_url
        client.endpoints.AUTHOR_PROFILE = "profile"
        client.endpoints.AUTHOR_POSTS = "posts"
        client.open = AsyncMock()
        client.close = AsyncMock()
        client.content = AsyncMock(return_value=SimpleNamespace(author=author))
        client.request = AsyncMock(return_value={"hasMore": False})
        client.parser.parse_author.return_value = enriched
        client.parser.parse_author_posts.return_value = SimpleNamespace(items=[post, post])
        return client

    async def test_video_link_fetches_profile_metrics_and_deduplicates_posts(self):
        client = self.client()
        with (
            patch("feedcrawler.platforms.direct_api.DirectClient", return_value=client),
            patch("feedcrawler.platforms.direct_api.evaluate", return_value="Demo"),
        ):
            result = await shortvideo_snapshot(client.browser.resolved_url, "tiktok")
        self.assertEqual(result["followers"], 123)
        self.assertEqual(result["total_likes"], 456)
        self.assertEqual(len(result["posts"]), 1)
        self.assertEqual(result["coverage"], "complete_visible_profile")
        client.close.assert_awaited_once()

    async def test_profile_enrichment_rejects_conflicting_identity(self):
        client = self.client(foreign=True)
        with (
            patch("feedcrawler.platforms.direct_api.DirectClient", return_value=client),
            patch("feedcrawler.platforms.direct_api.evaluate", return_value="Demo"),
        ):
            with self.assertRaises(AccessFailure) as caught:
                await shortvideo_snapshot(client.browser.resolved_url, "tiktok")
        self.assertEqual(caught.exception.code, "account_identity_mismatch")
        client.close.assert_awaited_once()

    async def test_missing_dates_keep_coverage_incomplete(self):
        client = self.client(missing_date=True)
        with (
            patch("feedcrawler.platforms.direct_api.DirectClient", return_value=client),
            patch("feedcrawler.platforms.direct_api.evaluate", return_value="Demo"),
        ):
            result = await shortvideo_snapshot(client.browser.resolved_url, "tiktok")
        self.assertEqual(result["coverage"], "one_profile_page_not_complete")

    async def test_unavailable_profile_keeps_known_identity_and_unknown_metrics(self):
        from feedcrawler.platforms.direct_api import CrawlError

        client = self.client()
        client.request.side_effect = [CrawlError("profile_access_error"), {"hasMore": False}]
        with (
            patch("feedcrawler.platforms.direct_api.DirectClient", return_value=client),
            patch("feedcrawler.platforms.direct_api.evaluate", return_value="Demo"),
        ):
            result = await shortvideo_snapshot(client.browser.resolved_url, "tiktok")
        self.assertEqual(result["account_id"], "1")
        self.assertIsNone(result["followers"])
        self.assertIsNone(result["total_likes"])

    async def test_foreign_posts_prevent_complete_coverage(self):
        from copy import deepcopy

        client = self.client()
        page = client.parser.parse_author_posts.return_value
        foreign = deepcopy(page.items[0])
        foreign.author.uid = "other"
        foreign.content_id = "200"
        page.items.append(foreign)
        with (
            patch("feedcrawler.platforms.direct_api.DirectClient", return_value=client),
            patch("feedcrawler.platforms.direct_api.evaluate", return_value="Demo"),
        ):
            result = await shortvideo_snapshot(client.browser.resolved_url, "tiktok")
        self.assertEqual([p["post_id"] for p in result["posts"]], ["100"])
        self.assertEqual(result["coverage"], "one_profile_page_not_complete")
