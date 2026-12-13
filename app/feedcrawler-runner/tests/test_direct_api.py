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

    async def test_slow_mirror_fails_over_to_fast_host_and_skips_slow_redirects(self):
        requested_urls = []
        clock = [0.0]

        class TimedStream(httpx.AsyncByteStream):
            def __init__(self, chunks, step_sec):
                self.chunks = chunks
                self.step_sec = step_sec

            async def __aiter__(self):
                for chunk in self.chunks:
                    clock[0] += self.step_sec
                    yield chunk

        def respond(request):
            requested_urls.append(str(request.url))
            if request.url.host == "www.douyin.com":
                return httpx.Response(
                    302, headers={"location": "https://v5-hl-mly-ov.zjcdn.com/slow-redir"}
                )
            if request.url.host == "v5-hl-mly-ov.zjcdn.com":
                # 10 bytes over 7s -> way below 512 KB/s with 100MB remaining.
                return httpx.Response(
                    200,
                    headers={"content-type": "video/mp4", "content-length": "100000000"},
                    stream=TimedStream([b"0123456789", b"never-read"], step_sec=7.0),
                )
            return httpx.Response(
                200,
                headers={"content-type": "video/mp4", "content-length": "9"},
                stream=TimedStream([b"fastvideo"], step_sec=0.1),
            )

        plan_item = PlannedItem(
            name="video.mp4",
            kind="video",
            mirrors=(
                "https://v5-hl-mly-ov.zjcdn.com/slow1",
                "https://v5-hl-mly-ov.zjcdn.com/slow2",
                "https://www.douyin.com/redir",
                "https://v5-dy-ov-experiment.zjcdn.com/fast",
            ),
            accept=("video/",),
            max_bytes=200_000_000,
        )
        with (
            tempfile.TemporaryDirectory() as temp,
            mock.patch.object(api, "validate_media", new_callable=mock.AsyncMock),
            mock.patch.object(api.time, "monotonic", side_effect=lambda: clock[0]),
        ):
            dest = Path(temp) / "video.mp4"
            async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
                await api.transfer_file(client, "douyin", identity(), plan_item, dest)
            self.assertEqual(dest.read_bytes(), b"fastvideo")

        self.assertEqual(
            requested_urls,
            [
                "https://v5-hl-mly-ov.zjcdn.com/slow1",
                "https://www.douyin.com/redir",
                "https://v5-dy-ov-experiment.zjcdn.com/fast",
            ],
        )

    async def test_slow_mirror_falls_back_when_fast_host_errors(self):
        calls = []
        clock = [0.0]

        class TimedStream(httpx.AsyncByteStream):
            def __init__(self, chunks, step_sec):
                self.chunks = chunks
                self.step_sec = step_sec

            async def __aiter__(self):
                for chunk in self.chunks:
                    clock[0] += self.step_sec
                    yield chunk

        def respond(request):
            calls.append(request.url.host)
            if request.url.host == "v5-dy-ov-experiment.zjcdn.com":
                return httpx.Response(403, headers={"content-type": "text/plain"})
            return httpx.Response(
                200,
                headers={"content-type": "video/mp4", "content-length": "10"},
                stream=TimedStream([b"12345", b"67890"], step_sec=7.0),
            )

        plan_item = PlannedItem(
            name="video.mp4",
            kind="video",
            mirrors=(
                "https://v5-hl-mly-ov.zjcdn.com/slow",
                "https://v5-dy-ov-experiment.zjcdn.com/denied",
            ),
            accept=("video/",),
            max_bytes=100,
        )
        with (
            tempfile.TemporaryDirectory() as temp,
            mock.patch.object(api, "validate_media", new_callable=mock.AsyncMock),
            mock.patch.object(api.time, "monotonic", side_effect=lambda: clock[0]),
        ):
            dest = Path(temp) / "video.mp4"
            async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
                await api.transfer_file(client, "douyin", identity(), plan_item, dest)
            self.assertEqual(dest.read_bytes(), b"1234567890")

        self.assertEqual(
            calls,
            [
                "v5-hl-mly-ov.zjcdn.com",
                "v5-dy-ov-experiment.zjcdn.com",
                "v5-hl-mly-ov.zjcdn.com",
            ],
        )

    async def test_single_host_never_aborts_slow_mirror(self):
        calls = 0
        clock = [0.0]

        class TimedStream(httpx.AsyncByteStream):
            async def __aiter__(self):
                for chunk in (b"12345", b"67890"):
                    clock[0] += 8.0
                    yield chunk

        def respond(request):
            nonlocal calls
            calls += 1
            return httpx.Response(
                200,
                headers={"content-type": "video/mp4", "content-length": "10"},
                stream=TimedStream(),
            )

        plan_item = PlannedItem(
            name="video.mp4",
            kind="video",
            mirrors=("https://v5-hl-mly-ov.zjcdn.com/only",),
            accept=("video/",),
            max_bytes=100,
        )
        with (
            tempfile.TemporaryDirectory() as temp,
            mock.patch.object(api, "validate_media", new_callable=mock.AsyncMock),
            mock.patch.object(api.time, "monotonic", side_effect=lambda: clock[0]),
        ):
            dest = Path(temp) / "video.mp4"
            async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
                await api.transfer_file(client, "douyin", identity(), plan_item, dest)
            self.assertEqual(dest.read_bytes(), b"1234567890")
        self.assertEqual(calls, 1)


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

    def test_browser_wait_for_identity_polls_until_shortlink_and_tiktok_cookies_ready(self):
        session = api.BrowserSession("tiktok", "https://vt.tiktok.com/demo", None)
        not_ready = api.Identity(
            "tiktok",
            api.Fingerprint(browser_family=api.BrowserFamily.CHROME, device_id=None),
            {},
        )
        ready = api.Identity(
            "tiktok",
            api.Fingerprint(browser_family=api.BrowserFamily.CHROME, device_id="123456"),
            {"tt_chain_token": "tok"},
        )
        calls = 0

        def fake_read():
            nonlocal calls
            calls += 1
            if calls == 1:
                session.resolved_url = "https://vt.tiktok.com/demo"
                return not_ready
            if calls == 2:
                session.resolved_url = "https://www.tiktok.com/@demo/video/1"
                return not_ready
            session.resolved_url = "https://www.tiktok.com/@demo/video/1"
            return ready

        session.read_identity = fake_read
        with mock.patch.object(api.time, "sleep"):
            result = session._wait_for_identity(min_wait=0.0, max_wait=5.0)
        self.assertEqual(calls, 3)
        self.assertEqual(result.fingerprint.device_id, "123456")

    async def test_tiktok_open_reports_session_not_ready_without_name_error(self):
        client = api.DirectClient("tiktok", "https://vt.tiktok.com/demo", None)
        missing_token = api.Identity(
            "tiktok",
            api.Fingerprint(browser_family=api.BrowserFamily.CHROME, device_id=None),
            {},
        )
        client.browser.open = mock.Mock(return_value=missing_token)
        client.browser.resolved_url = "https://www.tiktok.com/@demo/video/1"
        client.transport.request = mock.AsyncMock(
            return_value=RawResponse(status=200, body=b"<html></html>")
        )
        try:
            with mock.patch.object(api.sys, "stderr") as fake_stderr:
                with self.assertRaisesRegex(
                    api.CrawlError, "tiktok_session_not_ready_open_profile_in_chrome"
                ):
                    await client.open()
            fake_stderr.write.assert_called_once()
            written = fake_stderr.write.call_args.args[0]
            self.assertIn("host=www.tiktok.com", written)
            self.assertIn("has_device_id=False", written)
            self.assertIn("has_tt_chain_token=False", written)
        finally:
            await client.close()

    def test_shortlink_wait_uses_extended_default_deadline(self):
        session = api.BrowserSession("tiktok", "https://vt.tiktok.com/demo", None)
        not_ready = api.Identity(
            "tiktok",
            api.Fingerprint(browser_family=api.BrowserFamily.CHROME, device_id=None),
            {},
        )
        ready = api.Identity(
            "tiktok",
            api.Fingerprint(browser_family=api.BrowserFamily.CHROME, device_id="123456"),
            {"tt_chain_token": "tok"},
        )
        clock = [0.0]

        def fake_sleep(dt):
            clock[0] += dt

        def fake_read():
            session.resolved_url = "https://www.tiktok.com/@demo/video/1"
            return ready if clock[0] >= 22.0 else not_ready

        session.read_identity = fake_read
        with (
            mock.patch.object(api.time, "monotonic", side_effect=lambda: clock[0]),
            mock.patch.object(api.time, "sleep", side_effect=fake_sleep),
        ):
            result = session._wait_for_identity(min_wait=0.0)
        self.assertEqual(result.fingerprint.device_id, "123456")
        self.assertGreaterEqual(clock[0], 22.0)

    async def test_album_download_fetches_music_sidecar_without_exposing_to_telegram(self):
        cases = [
            (
                "tiktok",
                {
                    "images": [
                        {"url": "https://p16-sign.tiktokcdn.com/slide1.jpeg"},
                        {"url": "https://p16-sign.tiktokcdn.com/slide2.jpeg"},
                    ],
                    "streams": [],
                },
                SimpleNamespace(play_url="https://sf16-ies-music-va.tiktokcdn.com/track.mp3"),
                None,
            ),
            (
                "douyin",
                {
                    "images": [{"url": "https://p3-pc-sign.douyinpic.com/slide1.jpeg"}],
                    "streams": [],
                },
                SimpleNamespace(play_url="https://sf11-cdn-tos.douyinstatic.com/bgm.m4a"),
                None,
            ),
            (
                "douyin",
                {
                    "images": [{"url": "https://p3-pc-sign.douyinpic.com/slide1.jpeg"}],
                    "streams": [],
                },
                None,
                {"video": {"play_addr": {"url_list": ["https://v9.douyinvod.com/bgm.mp3"]}}},
            ),
        ]
        for platform, media, music, raw in cases:
            client = api.DirectClient(platform, api.ORIGINS[platform], None)
            client.identity = identity()
            content = SimpleNamespace(
                media=SimpleNamespace(model_dump=lambda m=media, **kw: m),
                music=music,
                raw=raw,
            )
            transferred_kinds: list[tuple[str, str]] = []

            async def fake_transfer(http, plat, ident, plan_item, dest, records=transferred_kinds):
                records.append((plan_item.kind, dest.name))
                dest.write_bytes(b"payload-" + dest.name.encode())
                return dest

            try:
                with (
                    tempfile.TemporaryDirectory() as temp,
                    mock.patch.object(api, "transfer_file", side_effect=fake_transfer),
                ):
                    out = Path(temp)
                    names = await client.download(content, out)
                    expected_audio_name = (
                        "music.m4a"
                        if music and str(music.play_url).endswith(".m4a")
                        else "music.mp3"
                    )
                    self.assertTrue((out / expected_audio_name).is_file())
                    self.assertNotIn(expected_audio_name, names)
                    self.assertEqual(
                        client.last_album_audio_result,
                        {"status": "downloaded", "file": expected_audio_name},
                    )
                    self.assertIn(("audio", expected_audio_name), transferred_kinds)
                    # Telegram media discovery must only see images, never the audio file.
                    telegram_media = [p.name for p in manage_crawl.iter_post_media(out)]
                    self.assertEqual(sorted(telegram_media), sorted(names))
                    self.assertNotIn(expected_audio_name, telegram_media)
            finally:
                await client.close()

    async def test_album_music_failure_is_non_fatal_when_images_succeed(self):
        client = api.DirectClient("tiktok", api.ORIGINS["tiktok"], None)
        client.identity = identity()
        media = {
            "images": [{"url": "https://p16-sign.tiktokcdn.com/slide1.jpeg"}],
            "streams": [],
        }
        content = SimpleNamespace(
            media=SimpleNamespace(model_dump=lambda **kw: media),
            music=SimpleNamespace(play_url="https://sf16-ies-music-va.tiktokcdn.com/track.mp3"),
            raw=None,
        )

        async def fake_transfer(http, plat, ident, plan_item, dest):
            if plan_item.kind == "audio":
                raise api.CrawlError("cdn_http_403")
            dest.write_bytes(b"image-bytes")
            return dest

        try:
            with (
                tempfile.TemporaryDirectory() as temp,
                mock.patch.object(api, "transfer_file", side_effect=fake_transfer),
            ):
                out = Path(temp)
                names = await client.download(content, out)
                self.assertEqual(names, ["image-01.jpeg"])
                self.assertTrue((out / "image-01.jpeg").is_file())
                self.assertFalse((out / "music.mp3").exists())
                self.assertEqual(
                    client.last_album_audio_result,
                    {"status": "failed", "error": "cdn_http_403"},
                )
        finally:
            await client.close()

    async def test_validate_media_supports_audio_kind(self):
        class FakeProc:
            def __init__(self, returncode, stdout_bytes):
                self.returncode = returncode
                self._stdout = stdout_bytes

            async def communicate(self):
                return self._stdout, b""

            def kill(self):
                pass

            async def wait(self):
                return self.returncode

        with tempfile.TemporaryDirectory() as temp:
            audio = Path(temp) / "music.mp3"
            audio.write_bytes(b"fake-mp3")
            valid_json = json.dumps(
                {"streams": [{"codec_type": "audio", "duration": "18.5"}], "format": {}}
            ).encode()
            invalid_json = json.dumps({"streams": [], "format": {"duration": "0"}}).encode()

            with (
                mock.patch.object(api.shutil, "which", return_value="/usr/bin/ffprobe"),
                mock.patch.object(
                    api.asyncio,
                    "create_subprocess_exec",
                    new=mock.AsyncMock(return_value=FakeProc(0, valid_json)),
                ),
            ):
                await api.validate_media(audio, "audio")

            with (
                mock.patch.object(api.shutil, "which", return_value="/usr/bin/ffprobe"),
                mock.patch.object(
                    api.asyncio,
                    "create_subprocess_exec",
                    new=mock.AsyncMock(return_value=FakeProc(0, invalid_json)),
                ),
            ):
                with self.assertRaisesRegex(api.CrawlError, "invalid_media_file"):
                    await api.validate_media(audio, "audio")

    async def test_tiktok_live_photo_slide_extraction_and_download(self):
        client = api.DirectClient("tiktok", api.ORIGINS["tiktok"], None)
        client.identity = identity()
        media = {
            "images": [
                {"url": "https://p16-common-sign.tiktokcdn-us.com/slide1.jpeg"},
                {"url": "https://p16-common-sign.tiktokcdn-us.com/slide2.jpeg"},
            ],
            "streams": [],
        }
        raw = {
            "imagePost": {
                "images": [
                    {
                        "imageURL": {
                            "urlList": ["https://p16-common-sign.tiktokcdn-us.com/slide1.jpeg"]
                        },
                        "livePhoto": {
                            "playAddr": "https://v16-webapp-prime.us.tiktok.com/live1.mp4",
                        },
                    },
                    {
                        "imageURL": {
                            "urlList": ["https://p16-common-sign.tiktokcdn-us.com/slide2.jpeg"]
                        },
                    },
                ]
            },
            "music": {
                "playUrl": "https://sf16-ies-music-va.tiktokcdn.com/obj/bgm.mp3",
            },
        }
        content = SimpleNamespace(
            platform=api.Platform.TIKTOK,
            media=SimpleNamespace(model_dump=lambda **kw: media),
            music=SimpleNamespace(play_url="https://sf16-ies-music-va.tiktokcdn.com/obj/bgm.mp3"),
            raw=raw,
        )

        downloaded_items = []

        async def fake_transfer(http, platform, ident, plan_item, dest):
            downloaded_items.append((plan_item.name, plan_item.kind))
            dest.write_bytes(b"ok")
            return dest

        try:
            with (
                tempfile.TemporaryDirectory() as temp,
                mock.patch.object(api, "transfer_file", side_effect=fake_transfer),
            ):
                out_dir = Path(temp)
                names = await client.download(content, out_dir)
                self.assertEqual(names, ["image-01.jpeg", "image-01.mp4", "image-02.jpeg"])
                self.assertIn(("image-01.mp4", "live_video"), downloaded_items)
                self.assertIn(("music.mp3", "audio"), downloaded_items)
                self.assertTrue((out_dir / "music.mp3").is_file())
        finally:
            await client.close()

    async def test_video_download_retries_next_stream_when_top_stream_has_no_audio(self):
        client = api.DirectClient("douyin", api.ORIGINS["douyin"], None)
        client.identity = identity()
        media = {
            "video": {
                "url": "https://v9.douyinvod.com/mute_1080p.mp4",
                "urls": ["https://v9.douyinvod.com/mute_1080p.mp4"],
                "width": 1920,
                "height": 1080,
                "bitrate": 2_000_000,
                "watermark": False,
            },
            "streams": [
                {
                    "url": "https://v9.douyinvod.com/muxed_1080p.mp4",
                    "urls": ["https://v9.douyinvod.com/muxed_1080p.mp4"],
                    "width": 1920,
                    "height": 1080,
                    "bitrate": 1_500_000,
                    "watermark": False,
                },
            ],
            "images": [],
        }
        content = SimpleNamespace(
            platform=api.Platform.DOUYIN,
            media=SimpleNamespace(model_dump=lambda **kw: dict(media)),
            music=None,
            raw=None,
        )

        async def fake_transfer(http, platform, ident, plan_item, dest):
            first_url = plan_item.mirrors[0]
            if "mute_1080p" in first_url:
                dest.write_bytes(b"MUTE_STREAM_BYTES")
            else:
                dest.write_bytes(b"MUXED_AUDIO_BYTES")
            return dest

        def fake_probe(path: Path):
            data = path.read_bytes()
            has_audio = data == b"MUXED_AUDIO_BYTES"
            return {
                "width": 1920,
                "height": 1080,
                "short_side": 1080,
                "long_side": 1920,
                "video_codec": "h264",
                "video_bitrate_kbps": 1500,
                "audio_codec": "aac" if has_audio else None,
                "audio_bitrate_kbps": 128 if has_audio else None,
                "has_audio": has_audio,
                "duration_sec": 60.0,
                "size_bytes": len(data),
            }

        try:
            with (
                tempfile.TemporaryDirectory() as temp,
                mock.patch.object(api, "transfer_file", side_effect=fake_transfer),
                mock.patch.object(api, "probe_video_quality", side_effect=fake_probe),
            ):
                out_dir = Path(temp)
                names = await client.download(content, out_dir)
                self.assertEqual(names, ["video.mp4"])
                self.assertEqual((out_dir / "video.mp4").read_bytes(), b"MUXED_AUDIO_BYTES")
                self.assertTrue(client.last_video_quality["has_audio"])
                self.assertIn(
                    "video_only_no_audio",
                    client.last_video_quality.get("high_quality_errors") or [],
                )
        finally:
            await client.close()

    def test_resolve_short_url_follows_redirect_and_strips_tracking_params(self):
        fake_resp = mock.Mock(
            status_code=301,
            headers={
                "location": (
                    "https://www.tiktok.com/@ianboggs/video/7700090633104461069"
                    "?_r=1&_t=ZS-9C3cDTBj08m"
                )
            },
        )
        fake_client = mock.MagicMock()
        fake_client.__enter__.return_value = fake_client
        fake_client.get.return_value = fake_resp
        with mock.patch.object(api.httpx, "Client", return_value=fake_client):
            resolved = api._resolve_short_url("https://vt.tiktok.com/ZSsEcoEGS", "tiktok")
        self.assertEqual(resolved, "https://www.tiktok.com/@ianboggs/video/7700090633104461069")

    def test_resolve_short_url_falls_back_on_error(self):
        fake_client = mock.MagicMock()
        fake_client.__enter__.return_value = fake_client
        fake_client.get.side_effect = OSError("network_reset")
        with mock.patch.object(api.httpx, "Client", return_value=fake_client):
            resolved = api._resolve_short_url("https://vt.tiktok.com/ZSsEcoEGS", "tiktok")
        self.assertEqual(resolved, "https://vt.tiktok.com/ZSsEcoEGS")

    def test_browser_wait_for_identity_retries_navigate_on_chrome_error(self):
        session = api.BrowserSession("tiktok", "https://www.tiktok.com/@demo/video/1", None)
        session.cdp = mock.Mock()
        ready = api.Identity(
            "tiktok",
            api.Fingerprint(browser_family=api.BrowserFamily.CHROME, device_id="987654"),
            {"tt_chain_token": "tok"},
        )
        clock = [0.0]

        def fake_sleep(dt):
            clock[0] += dt

        def fake_read():
            if session.cdp.call.call_count == 0:
                session.resolved_url = "chrome-error://chromewebdata/"
                raise api.CrawlError("platform_page_redirected_away")
            session.resolved_url = "https://www.tiktok.com/@demo"
            return ready

        session.read_identity = fake_read
        with (
            mock.patch.object(api.time, "monotonic", side_effect=lambda: clock[0]),
            mock.patch.object(api.time, "sleep", side_effect=fake_sleep),
        ):
            result = session._wait_for_identity(min_wait=0.0, max_wait=15.0)
        self.assertEqual(result.fingerprint.device_id, "987654")
        session.cdp.call.assert_called_once_with(
            "Page.navigate", {"url": "https://www.tiktok.com/@demo"}
        )

    def test_browser_wait_for_identity_retries_transient_browser_evaluation_failed(self):
        session = api.BrowserSession("tiktok", "https://www.tiktok.com/@demo", None)
        ready = api.Identity(
            "tiktok",
            api.Fingerprint(browser_family=api.BrowserFamily.CHROME, device_id="111222"),
            {"tt_chain_token": "tok"},
        )
        calls = 0

        def fake_read():
            nonlocal calls
            calls += 1
            if calls == 1:
                raise api.CrawlError("browser_evaluation_failed")
            session.resolved_url = "https://www.tiktok.com/@demo"
            return ready

        session.read_identity = fake_read
        with mock.patch.object(api.time, "sleep"):
            result = session._wait_for_identity(min_wait=0.0, max_wait=5.0)
        self.assertEqual(calls, 2)
        self.assertEqual(result.fingerprint.device_id, "111222")


if __name__ == "__main__":
    unittest.main()
