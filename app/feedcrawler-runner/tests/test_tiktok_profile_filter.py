import json
import unittest
from datetime import UTC, datetime
from pathlib import Path
from unittest import mock

from feedcrawler.platforms import direct_api as api

FIXTURES = Path(__file__).parent / "fixtures/direct_api"


class ProfileFilterTests(unittest.IsolatedAsyncioTestCase):
    async def test_profile_discovery_filters_foreign_authors_and_respects_limit(self):
        for platform in ("tiktok", "douyin"):
            parser = api.tt_parser if platform == "tiktok" else api.dy_parser
            payload = json.loads((FIXTURES / platform / "user_posts_page1.json").read_text())
            page = parser.parse_author_posts(payload, fetched_at=datetime.now(UTC))
            own = page.items[0].author
            url = (
                "https://www.tiktok.com/@" + own.unique_id
                if platform == "tiktok"
                else "https://www.douyin.com/user/" + own.sec_uid
            )
            client = api.DirectClient(platform, url, None)
            client.browser.resolved_url = url
            foreign = page.items[0].model_copy(
                update={"author": own.model_copy(update={"sec_uid": "someone_else"})}
            )
            page.items.insert(0, foreign)
            client.request = mock.AsyncMock(return_value=payload)
            try:
                with (
                    mock.patch.object(parser, "parse_author", return_value=own),
                    mock.patch.object(parser, "parse_author_posts", return_value=page),
                ):
                    found = await client.discover(url, 1)
                self.assertEqual(len(found), 1)
                self.assertEqual(found[0]["post_id"], page.items[1].content_id)
            finally:
                await client.close()

    async def test_direct_and_short_link_do_not_scan_profile(self):
        for platform, url, resolved in [
            ("tiktok", "https://vm.tiktok.com/test/", "https://www.tiktok.com/@demo/video/123"),
            ("douyin", "https://v.douyin.com/test/", "https://www.iesdouyin.com/share/video/456/"),
        ]:
            client = api.DirectClient(platform, url, None)
            client.browser.resolved_url = resolved
            client.request = mock.AsyncMock()
            try:
                candidates = await client.discover(url, 5)
                self.assertEqual(len(candidates), 1)
                self.assertEqual(candidates[0]["post_id"], api.post_id_from_url(resolved))
                client.request.assert_not_awaited()
            finally:
                await client.close()

    def test_photo_and_modal_ids(self):
        self.assertEqual(api.post_id_from_url("https://www.tiktok.com/@demo/photo/123"), "123")
        self.assertEqual(
            api.post_id_from_url("https://www.douyin.com/user/demo?modal_id=456"), "456"
        )


if __name__ == "__main__":
    unittest.main()
