import asyncio
import json
import tempfile
import unittest
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

import httpx

from feedcrawler import delivery, manage_crawl
from feedcrawler._vendor.dtk.media.plan import PlannedItem
from feedcrawler._vendor.dtk.transport.base import RawResponse
from feedcrawler.platforms import direct_api as api

FIXTURES = Path(__file__).parent / "fixtures/direct_api"


def fixture(platform, name="video_normal"):
    return json.loads((FIXTURES / platform / (name + ".json")).read_text())


def identity():
    return api.Identity(
        "test",
        api.Fingerprint(
            browser_family=api.BrowserFamily.CHROME,
            browser_major=130,
            user_agent=(
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                "AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36"
            ),
            platform="Win32",
            screen="1920x1080",
            language="en-US",
            timezone="UTC",
            device_id="1234567890123456789",
        ),
        {"tt_chain_token": "test-chain", "sessionid": "never-forward"},
    )


def item(*urls):
    return PlannedItem(
        name="video.mp4", kind="video", mirrors=urls, accept=("video/",), max_bytes=100
    )


class BytesStream(httpx.AsyncByteStream):
    def __init__(self, chunks, error=None):
        self.chunks, self.error = chunks, error

    async def __aiter__(self):
        for chunk in self.chunks:
            yield chunk
        if self.error:
            raise self.error


class TransferTests(unittest.IsolatedAsyncioTestCase):
    async def test_redirect_scopes_cookie_and_checks_media_before_promotion(self):
        requests = []

        def respond(request):
            requests.append(request)
            if request.url.host == "v16.tiktok.com":
                return httpx.Response(302, headers={"location": "https://v16.tiktokcdn.com/v"})
            return httpx.Response(
                200,
                headers={"content-type": "video/mp4", "content-length": "5"},
                stream=BytesStream([b"video"]),
            )

        with (
            tempfile.TemporaryDirectory() as temp,
            mock.patch.object(api, "validate_media", new_callable=mock.AsyncMock) as probe,
        ):
            dest = Path(temp) / "video.mp4"
            async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
                await api.transfer_file(
                    client, "tiktok", identity(), item("https://v16.tiktok.com/v"), dest
                )
            self.assertEqual(dest.read_bytes(), b"video")
            self.assertFalse(dest.with_suffix(".mp4.part").exists())
            probe.assert_awaited_once()
            self.assertEqual(requests[0].headers["cookie"], "tt_chain_token=test-chain")
            self.assertEqual(requests[1].headers.get("cookie"), "")

    async def test_rejects_external_redirect_before_request(self):
        def respond(request):
            return httpx.Response(302, headers={"location": "https://example.com/private"})

        with tempfile.TemporaryDirectory() as temp:
            async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
                with self.assertRaisesRegex(api.CrawlError, "untrusted_media_redirect"):
                    await api.transfer_file(
                        client,
                        "tiktok",
                        identity(),
                        item("https://v16.tiktok.com/v"),
                        Path(temp) / "video.mp4",
                    )

    async def test_falls_back_after_html_instead_of_accepting_200(self):
        def respond(request):
            if request.url.path == "/bad":
                return httpx.Response(
                    200, headers={"content-type": "text/html"}, stream=BytesStream([b"blocked"])
                )
            return httpx.Response(
                200, headers={"content-type": "video/mp4"}, stream=BytesStream([b"video"])
            )

        with (
            tempfile.TemporaryDirectory() as temp,
            mock.patch.object(api, "validate_media", new_callable=mock.AsyncMock),
        ):
            dest = Path(temp) / "video.mp4"
            async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
                await api.transfer_file(
                    client,
                    "tiktok",
                    identity(),
                    item("https://v16.tiktok.com/bad", "https://v16.tiktok.com/good"),
                    dest,
                )
            self.assertTrue(dest.exists())

    async def test_truncated_oversize_and_invalid_files_never_promoted(self):
        scenarios = [
            ("9", [b"short"], None),
            (None, [b"x" * 101], None),
            (None, [b"broken"], api.CrawlError("invalid_media_file")),
        ]
        for length, chunks, probe_error in scenarios:
            with (
                self.subTest(length=length, probe_error=probe_error),
                tempfile.TemporaryDirectory() as temp,
            ):
                headers = {"content-type": "video/mp4"}
                if length:
                    headers["content-length"] = length
                transport = httpx.MockTransport(
                    lambda request, headers=headers, chunks=chunks: httpx.Response(
                        200, headers=headers, stream=BytesStream(chunks)
                    )
                )
                dest = Path(temp) / "video.mp4"
                with mock.patch.object(
                    api, "validate_media", new_callable=mock.AsyncMock, side_effect=probe_error
                ):
                    async with httpx.AsyncClient(transport=transport) as client:
                        with self.assertRaises(api.CrawlError):
                            await api.transfer_file(
                                client, "tiktok", identity(), item("https://v16.tiktok.com/v"), dest
                            )
                self.assertFalse(dest.exists())
                self.assertEqual(manage_crawl.iter_post_media(Path(temp)), [])

    async def test_cancellation_is_not_retried(self):
        count = 0

        def respond(request):
            nonlocal count
            count += 1
            return httpx.Response(
                200,
                headers={"content-type": "video/mp4"},
                stream=BytesStream([b"partial"], asyncio.CancelledError()),
            )

        with tempfile.TemporaryDirectory() as temp:
            async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
                with self.assertRaises(asyncio.CancelledError):
                    await api.transfer_file(
                        client,
                        "tiktok",
                        identity(),
                        item("https://v16.tiktok.com/a", "https://v16.tiktok.com/b"),
                        Path(temp) / "v.mp4",
                    )
        self.assertEqual(count, 1)


class ClientTests(unittest.IsolatedAsyncioTestCase):
    async def test_refused_profile_uses_sdk_and_retains_browser_identity(self):
        client = api.DirectClient("douyin", api.ORIGINS["douyin"], None)
        client.identity = identity()
        client.transport.request = mock.AsyncMock(
            return_value=RawResponse(status=200, body=b'{"status_code":0}')
        )
        client.browser.fetch_profile_api = mock.Mock(
            return_value=fixture("douyin", "user_posts_page1")
        )
        refreshed = identity()
        client.browser.read_identity = mock.Mock(return_value=refreshed)
        try:
            with mock.patch.object(api.asyncio, "sleep", new_callable=mock.AsyncMock):
                result = await client.request(
                    client.endpoints.AUTHOR_POSTS,
                    browser_fallback=True,
                    sec_user_id="demo",
                    count=3,
                )
            self.assertIsInstance(result["aweme_list"], list)
            self.assertIs(client.identity, refreshed)
            client.browser.fetch_profile_api.assert_called_once()
        finally:
            await client.close()

    async def test_refused_profile_reports_login_instead_of_empty_success(self):
        client = api.DirectClient("douyin", api.ORIGINS["douyin"], None)
        client.identity = identity()
        client.transport.request = mock.AsyncMock(return_value=RawResponse(status=200))
        client.browser.fetch_profile_api = mock.Mock(return_value={"status_code": 0})
        client.browser.read_identity = mock.Mock(return_value=identity())
        try:
            with mock.patch.object(api.asyncio, "sleep", new_callable=mock.AsyncMock):
                with self.assertRaisesRegex(api.CrawlError, "requires_login_or_verification"):
                    await client.request(
                        client.endpoints.AUTHOR_POSTS,
                        browser_fallback=True,
                        sec_user_id="demo",
                        count=3,
                    )
        finally:
            await client.close()

    async def test_private_content_and_mismatched_ids_are_rejected(self):
        client = api.DirectClient("douyin", api.ORIGINS["douyin"], None)
        try:
            for data, requested, reason in [
                (fixture("douyin", "video_private"), "7000000000000000004", "private_or_deleted"),
                (fixture("douyin"), "999", "content_id_mismatch"),
            ]:
                client.request = mock.AsyncMock(return_value=data)
                with self.assertRaisesRegex(api.CrawlError, reason):
                    await client.content(requested)
        finally:
            await client.close()

    async def test_signed_requests_keep_query_and_rotated_tokens(self):
        for platform in ("tiktok", "douyin"):
            client = api.DirectClient(platform, api.ORIGINS[platform], None)
            client.identity = identity()
            try:
                client.transport.request = mock.AsyncMock(
                    return_value=RawResponse(
                        status=200,
                        body=json.dumps(fixture(platform)).encode(),
                        set_cookies={"msToken": "rotated-test-token"},
                    )
                )
                await client.request(
                    client.endpoints.CONTENT_DETAIL,
                    **({"item_id": "1"} if platform == "tiktok" else {"aweme_id": "1"}),
                )
                spec = client.transport.request.call_args.args[1]
                self.assertIn("X-Gnarly=" if platform == "tiktok" else "a_bogus=", spec.url)
                self.assertIsNone(spec.params)
                self.assertEqual(client.identity.cookies["msToken"], "rotated-test-token")
            finally:
                await client.close()

    async def test_empty_api_response_is_failure_not_no_new_posts(self):
        client = api.DirectClient("douyin", api.ORIGINS["douyin"], None)
        client.identity = identity()
        client.transport.request = mock.AsyncMock(return_value=RawResponse(status=200))
        try:
            with mock.patch.object(api.asyncio, "sleep", new_callable=mock.AsyncMock):
                with self.assertRaisesRegex(api.CrawlError, "api_refused"):
                    await client.request(client.endpoints.CONTENT_DETAIL, aweme_id="1")
            self.assertEqual(client.transport.request.await_count, 2)
        finally:
            await client.close()

    async def test_parser_metadata_keeps_metrics_and_never_signed_urls(self):
        for platform in ("douyin", "tiktok"):
            parser = api.dy_parser if platform == "douyin" else api.tt_parser
            content = parser.parse_content(fixture(platform), fetched_at=datetime.now(UTC))
            with tempfile.TemporaryDirectory() as temp:
                api.write_metadata(Path(temp), api.ORIGINS[platform], content)
                metadata = (Path(temp) / "metadata.txt").read_text()
                self.assertIn("Likes: ", metadata)
                self.assertIn("Download Provider: direct_api_cdn", metadata)
                self.assertNotIn("example-cdn", metadata)
                self.assertNotIn("tt_chain_token", metadata)

    async def test_partial_album_is_not_exposed_and_watermarked_fallback_removed(self):
        client = api.DirectClient("douyin", api.ORIGINS["douyin"], None)
        client.identity = identity()
        media = {
            "images": [
                {"url": "https://p3.douyinpic.com/a.jpg"},
                {"url": "https://p3.douyinpic.com/b.jpg"},
            ],
            "streams": [],
        }
        content = SimpleNamespace(media=SimpleNamespace(model_dump=lambda **kw: media))

        async def transfer(http, platform, ident, plan_item, dest):
            if dest.name.startswith("image-02"):
                raise api.CrawlError("second_image_failed")
            dest.write_bytes(b"image")
            return dest

        try:
            with (
                tempfile.TemporaryDirectory() as temp,
                mock.patch.object(api, "transfer_file", side_effect=transfer),
            ):
                with self.assertRaisesRegex(api.CrawlError, "second_image_failed"):
                    await client.download(content, Path(temp))
                self.assertEqual(manage_crawl.iter_post_media(Path(temp)), [])
            media = {
                "video": None,
                "images": [],
                "streams": [{"url": "https://v.douyinvod.com/wm", "watermark": True}],
            }
            content = SimpleNamespace(media=SimpleNamespace(model_dump=lambda **kw: media))
            with tempfile.TemporaryDirectory() as temp:
                with self.assertRaisesRegex(api.CrawlError, "no_downloadable_media"):
                    await client.download(content, Path(temp))
        finally:
            await client.close()

    def test_delivery_rejects_failed_douyin_even_with_stale_media(self):
        item = {
            "video_id": "douyin:1",
            "platform": "douyin",
            "media_paths": ["stale.mp4"],
            "crawl_status": "failed_download",
        }
        sendable, failed = delivery.split_sendable_items([item])
        self.assertEqual(sendable, [])
        self.assertEqual(failed[0]["status"], "failed")

    def test_error_redaction_does_not_persist_exception_urls(self):
        self.assertEqual(
            api.safe_error(RuntimeError("https://cdn.invalid?token=secret")), "RuntimeError"
        )


if __name__ == "__main__":
    unittest.main()
