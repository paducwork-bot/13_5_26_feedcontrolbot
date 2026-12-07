import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

from feedcrawler.account_sample_sender import (
    BOT_CONNECT_TIMEOUT,
    BOT_MEDIA_WRITE_TIMEOUT,
    BOT_POOL_TIMEOUT,
    BOT_READ_TIMEOUT,
    BOT_WRITE_TIMEOUT,
    TELEGRAM_CAPTION_LIMIT,
    build_sample_post_caption,
    send_account_sample_posts,
)
from feedcrawler.delivery import TimedOut


class _FakeBot:
    def __init__(self, token: str):
        self.token = token
        self.send_video = AsyncMock()
        self.send_photo = AsyncMock()
        self.send_media_group = AsyncMock()
        self.send_message = AsyncMock()

    async def __aenter__(self):
        return self

    async def __aexit__(self, exc_type, exc, tb):
        return False


class AccountSampleSenderTests(unittest.TestCase):
    def test_build_sample_post_caption_formats_escaped_html_and_respects_limit(self):
        account = {"display_name": "Channel <Test>", "handle": "test_channel"}
        post = {
            "post_id": "100",
            "post_url": "https://www.tiktok.com/@test_channel/video/100",
            "caption": "How to use <if> & loops " + ("very long " * 200),
            "views": 125000,
            "likes": 4200,
            "collects": 1350,
            "comments": 88,
            "duration_ms": 68000,
        }
        caption = build_sample_post_caption(
            account,
            post,
            index=1,
            total=4,
            reason="top_views",
            ai_note="Concise sample video opening with a practical example & clear walkthrough.",
        )
        self.assertLessEqual(len(caption), TELEGRAM_CAPTION_LIMIT)
        self.assertIn("Sample post 1/4 · Channel &lt;Test&gt; (@test_channel)", caption)
        self.assertIn("Criteria: Most viewed", caption)
        self.assertIn("AI Note:", caption)
        self.assertIn("Views: 125K · Likes: 4.2K · Saves: 1.4K · Comments: 88 · 1m08s", caption)
        self.assertIn('href="https://www.tiktok.com/@test_channel/video/100"', caption)

    def test_send_account_sample_posts_handles_video_album_photo_and_fallback(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            vid = base / "clip.mp4"
            vid.write_bytes(b"mp4-content")
            img1 = base / "1.jpg"
            img2 = base / "2.jpg"
            img3 = base / "3.jpg"
            img1.write_bytes(b"jpg-1")
            img2.write_bytes(b"jpg-2")
            img3.write_bytes(b"jpg-3")

            snapshot = {
                "display_name": "Demo Creator",
                "handle": "demo_creator",
                "posts": [
                    {
                        "post_id": "v1",
                        "post_url": "https://www.tiktok.com/@demo/video/v1",
                        "caption": "Video 1",
                        "views": 50000,
                    },
                    {
                        "post_id": "a2",
                        "post_url": "https://www.tiktok.com/@demo/video/a2",
                        "caption": "Album 2",
                        "views": 12000,
                    },
                    {
                        "post_id": "p3",
                        "post_url": "https://www.tiktok.com/@demo/video/p3",
                        "caption": "Photo 3",
                        "views": 9000,
                    },
                    {
                        "post_id": "t4",
                        "post_url": "https://www.tiktok.com/@demo/video/t4",
                        "caption": "Text only 4",
                        "views": 3000,
                    },
                ],
                "sample_media_posts": [
                    {"post_id": "v1", "reason": "top_views", "media_paths": [str(vid)]},
                    {"post_id": "a2", "reason": "newest", "media_paths": [str(img1), str(img2)]},
                    {"post_id": "p3", "reason": "top_saves", "media_paths": [str(img3)]},
                    {"post_id": "t4", "reason": "shared", "media_paths": []},
                ],
            }
            assessment = {
                "display_name": "Demo Creator",
                "handle": "demo_creator",
                "posts": snapshot["posts"],
            }
            fake_bot = _FakeBot("tok")

            with (
                patch.dict(
                    "os.environ",
                    {
                        "BOT_TOKEN": "tok",
                        "TELEGRAM_SEND_ENABLED": "true",
                        "ACCOUNT_SAMPLE_SEND_ENABLED": "true",
                    },
                ),
                patch("feedcrawler.account_sample_sender.Bot", return_value=fake_bot),
                patch(
                    "feedcrawler.account_sample_sender.InputMediaPhoto", side_effect=lambda **kw: kw
                ),
                patch(
                    "feedcrawler.account_sample_sender.video_metadata_for_path",
                    return_value={"duration": 45, "width": 720, "height": 1280},
                ),
            ):
                result = send_account_sample_posts(
                    snapshot,
                    assessment,
                    chat_id="9999",
                    sample_notes={"v1": "Fast-paced edit with a direct explanation."},
                )

            self.assertEqual(result, {"sent": 4, "failed": 0, "fallback_text": 1, "skipped": False})
            fake_bot.send_video.assert_awaited_once()
            self.assertEqual(fake_bot.send_video.await_args.kwargs["chat_id"], "9999")
            self.assertNotIn("message_thread_id", fake_bot.send_video.await_args.kwargs)
            self.assertIn("AI Note:", fake_bot.send_video.await_args.kwargs["caption"])
            fake_bot.send_media_group.assert_awaited_once()
            self.assertEqual(len(fake_bot.send_media_group.await_args.kwargs["media"]), 2)
            fake_bot.send_photo.assert_awaited_once()
            fake_bot.send_message.assert_awaited_once()

    def test_send_account_sample_posts_falls_back_to_text_if_video_upload_errors(self):
        with tempfile.TemporaryDirectory() as temp:
            vid = Path(temp) / "broken.mp4"
            vid.write_bytes(b"broken")
            snapshot = {
                "display_name": "Demo",
                "handle": "demo",
                "posts": [
                    {
                        "post_id": "v1",
                        "post_url": "https://www.tiktok.com/@demo/video/v1",
                        "caption": "Test",
                    }
                ],
                "sample_media_posts": [
                    {"post_id": "v1", "reason": "newest", "media_paths": [str(vid)]}
                ],
            }
            fake_bot = _FakeBot("tok")
            fake_bot.send_video.side_effect = RuntimeError("upload timeout")

            with (
                patch.dict("os.environ", {"BOT_TOKEN": "tok", "TELEGRAM_SEND_ENABLED": "true"}),
                patch("feedcrawler.account_sample_sender.Bot", return_value=fake_bot),
                patch("feedcrawler.account_sample_sender.video_metadata_for_path", return_value={}),
            ):
                result = send_account_sample_posts(snapshot, snapshot, chat_id="9999")

            self.assertEqual(result, {"sent": 1, "failed": 0, "fallback_text": 1, "skipped": False})
            fake_bot.send_message.assert_awaited_once()

    def test_send_account_sample_posts_respects_disable_flags(self):
        snapshot = {
            "posts": [
                {
                    "post_id": "1",
                    "post_url": "https://www.tiktok.com/@demo/video/1",
                    "caption": "Hi",
                }
            ],
            "sample_media_posts": [{"post_id": "1", "reason": "newest", "media_paths": []}],
        }
        with (
            patch.dict("os.environ", {"BOT_TOKEN": "tok", "ACCOUNT_SAMPLE_SEND_ENABLED": "false"}),
            patch("feedcrawler.account_sample_sender.Bot") as bot_cls,
        ):
            result = send_account_sample_posts(snapshot, snapshot, chat_id="9999")
        self.assertTrue(result["skipped"])
        bot_cls.assert_not_called()

        # Daily crawl TELEGRAM_SEND_ENABLED=false must NOT block account-survey sample previews.
        fake_bot = _FakeBot("tok")
        with (
            patch.dict(
                "os.environ",
                {
                    "BOT_TOKEN": "tok",
                    "TELEGRAM_SEND_ENABLED": "false",
                    "ACCOUNT_SAMPLE_SEND_ENABLED": "",
                },
            ),
            patch("feedcrawler.account_sample_sender.Bot", return_value=fake_bot),
        ):
            result2 = send_account_sample_posts(snapshot, snapshot, chat_id="9999")
        self.assertFalse(result2["skipped"])
        self.assertEqual(result2["sent"], 1)
        fake_bot.send_message.assert_awaited_once()

    def test_send_account_sample_posts_retries_bot_init_timeout_and_passes_httpx_timeouts(self):
        snapshot = {
            "display_name": "Retry Creator",
            "handle": "retry_creator",
            "posts": [
                {"post_id": "1", "post_url": "https://www.douyin.com/video/1", "caption": "Post 1"},
                {"post_id": "2", "post_url": "https://www.douyin.com/video/2", "caption": "Post 2"},
            ],
            "sample_media_posts": [
                {"post_id": "1", "reason": "newest", "media_paths": []},
                {"post_id": "2", "reason": "top_views", "media_paths": []},
            ],
        }

        class _FlakyInitBot(_FakeBot):
            attempts = 0

            def __init__(self, token: str, *, request=None):
                super().__init__(token)
                self.request = request

            async def __aenter__(self):
                _FlakyInitBot.attempts += 1
                if _FlakyInitBot.attempts == 1:
                    raise TimedOut("Timed out during get_me")
                return self

        created_bots: list[_FlakyInitBot] = []
        created_requests: list[dict] = []

        def _make_request(**kwargs):
            created_requests.append(kwargs)
            return kwargs

        def _make_bot(token: str, *, request=None):
            bot = _FlakyInitBot(token, request=request)
            created_bots.append(bot)
            return bot

        with (
            patch.dict("os.environ", {"BOT_TOKEN": "tok", "ACCOUNT_SAMPLE_SEND_ENABLED": "true"}),
            patch("feedcrawler.account_sample_sender.HTTPXRequest", side_effect=_make_request),
            patch("feedcrawler.account_sample_sender.Bot", side_effect=_make_bot),
            patch("feedcrawler.delivery.asyncio.sleep", new=AsyncMock()),
        ):
            result = send_account_sample_posts(snapshot, snapshot, chat_id="9999")

        self.assertEqual(result, {"sent": 2, "failed": 0, "fallback_text": 2, "skipped": False})
        self.assertEqual(_FlakyInitBot.attempts, 2)
        self.assertEqual(len(created_bots), 2)
        self.assertEqual(created_bots[-1].send_message.await_count, 2)
        self.assertEqual(
            created_requests[0],
            {
                "connect_timeout": BOT_CONNECT_TIMEOUT,
                "read_timeout": BOT_READ_TIMEOUT,
                "write_timeout": BOT_WRITE_TIMEOUT,
                "media_write_timeout": BOT_MEDIA_WRITE_TIMEOUT,
                "pool_timeout": BOT_POOL_TIMEOUT,
            },
        )

    def test_send_account_sample_posts_ignores_shutdown_error_after_delivery(self):
        snapshot = {
            "posts": [
                {"post_id": "1", "post_url": "https://www.douyin.com/video/1", "caption": "Hi"}
            ],
            "sample_media_posts": [{"post_id": "1", "reason": "newest", "media_paths": []}],
        }

        class _FlakyExitBot(_FakeBot):
            async def __aexit__(self, exc_type, exc, tb):
                raise TimedOut("shutdown timeout")

        fake_bot = _FlakyExitBot("tok")
        with (
            patch.dict("os.environ", {"BOT_TOKEN": "tok", "ACCOUNT_SAMPLE_SEND_ENABLED": "true"}),
            patch("feedcrawler.account_sample_sender.Bot", return_value=fake_bot),
        ):
            result = send_account_sample_posts(snapshot, snapshot, chat_id="9999")

        self.assertEqual(result, {"sent": 1, "failed": 0, "fallback_text": 1, "skipped": False})
        fake_bot.send_message.assert_awaited_once()
