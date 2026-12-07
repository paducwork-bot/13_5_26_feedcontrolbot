import tempfile
import unittest
from pathlib import Path

from feedcrawler import account_sample_sender, delivery, manage_crawl


class TelegramMessageTest(unittest.TestCase):
    def test_strip_source_lines_keeps_content_clean(self):
        content, source = manage_crawl.strip_source_lines(
            "Caption line\n\nPost URL: https://example.com/post/1\nShared post: https://example.com/shared"
        )

        self.assertEqual(content, "Caption line")
        self.assertEqual(source["post_url"], "https://example.com/post/1")
        self.assertEqual(source["shared_post"], "https://example.com/shared")

    def test_build_post_record_reads_youtube_metadata(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            output_dir = Path(temp_dir)
            (output_dir / "metadata.txt").write_text(
                "\n".join(
                    [
                        "Title: Demo video",
                        "Video URL: https://www.youtube.com/watch?v=abc12345678",
                        "Channel: Demo Channel",
                        "Channel URL: https://www.youtube.com/@demo",
                        "",
                        "Download candidates:",
                    ]
                ),
                encoding="utf-8",
            )

            record = manage_crawl.build_post_record(
                output_dir,
                {"profile_url": "https://www.youtube.com/@demo/videos"},
                "youtube",
                "Creator description",
            )

        self.assertEqual(record["title"], "Demo video")
        self.assertEqual(record["content"], "Creator description")
        self.assertEqual(record["post_url"], "https://www.youtube.com/watch?v=abc12345678")
        self.assertEqual(record["profile_name"], "Demo Channel")

    def test_build_post_record_prefers_profile_name_metadata(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            output_dir = Path(temp_dir)
            (output_dir / "metadata.txt").write_text(
                "\n".join(
                    [
                        "Profile Name: Không Phải Tuấn",
                        "Profile URL: https://www.facebook.com/khongphaituan",
                        "Post URL: https://www.facebook.com/khongphaituan/posts/demo",
                        "",
                        "Download candidates:",
                    ]
                ),
                encoding="utf-8",
            )

            record = manage_crawl.build_post_record(
                output_dir,
                {"profile_url": "https://www.facebook.com/khongphaituan"},
                "facebook",
                "Post text",
            )

        self.assertEqual(record["profile_name"], "Không Phải Tuấn")

    def test_build_telegram_message_uses_content_and_source_sections(self):
        message = delivery.build_telegram_message(
            {
                "title": "Demo <Title>",
                "content": "Creator caption",
                "post_url": "https://www.youtube.com/watch?v=abc12345678",
                "profile_url": "https://www.youtube.com/@demo",
                "profile_name": "Demo Channel",
            }
        )

        self.assertIn("<b>Content</b>", message)
        self.assertIn("Demo &lt;Title&gt;\n\nCreator caption", message)
        self.assertIn("<b>Source</b>", message)
        self.assertIn("Post: https://www.youtube.com/watch?v=abc12345678", message)
        self.assertIn('<a href="https://www.youtube.com/@demo">Demo Channel</a>', message)

    def test_build_telegram_message_compacts_blank_content_lines(self):
        message = delivery.build_telegram_message(
            {
                "content": "#mandarin\n\n\n#chinatravel\n   \n#learnchinese",
                "post_url": "https://www.tiktok.com/@demo/video/123",
                "profile_url": "https://www.tiktok.com/@demo",
                "profile_name": "Demo",
            }
        )

        self.assertIn("<b>Content</b>\n#mandarin\n#chinatravel\n#learnchinese", message)
        self.assertNotIn("#mandarin\n\n#chinatravel", message)

    def test_build_telegram_message_includes_stats_when_present(self):
        message = delivery.build_telegram_message(
            {
                "content": "Caption",
                "views": "1.2M",
                "likes": "30K",
                "comments": "400",
                "shares": "50",
                "saves": "10",
            }
        )

        self.assertIn("<b>Stats</b>", message)
        self.assertIn("Views: 1.2M · Likes: 30K · Comments: 400 · Shares: 50 · Saves: 10", message)

    def test_iter_post_media_deduplicates_same_file_content(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            output_dir = Path(temp_dir)
            (output_dir / "a.mp4").write_bytes(b"same-video")
            (output_dir / "b.mp4").write_bytes(b"same-video")
            (output_dir / "c.jpg").write_bytes(b"image")
            (output_dir / "empty.mp4").write_bytes(b"")

            media = manage_crawl.iter_post_media(output_dir)

        self.assertEqual([path.name for path in media], ["a.mp4", "c.jpg"])

    def test_telegram_message_ids_from_result_supports_bot_and_pyrogram_shapes(self):
        bot_message = type("BotMessage", (), {"message_id": 123})()
        pyrogram_message = type("PyrogramMessage", (), {"id": 456})()

        self.assertEqual(delivery.telegram_message_ids_from_result(bot_message), [123])
        self.assertEqual(
            delivery.telegram_message_ids_from_result([bot_message, pyrogram_message]),
            [123, 456],
        )

    def test_build_sync_record_includes_delivery_status(self):
        record = delivery.build_sync_record(
            {
                "video_id": "instagram:abc",
                "profile_url": "https://www.instagram.com/example",
                "topic_name": "topic-a",
                "thread_id": 42,
                "platform": "instagram",
                "post_url": "https://www.instagram.com/p/abc",
            },
            "sent",
            [1001, 1002],
        )

        self.assertEqual(record["status"], "sent")
        self.assertEqual(record["telegram_message_ids"], [1001, 1002])
        self.assertEqual(record["thread_id"], 42)

    def test_cloud_sync_record_strips_local_delivery_fields(self):
        record = delivery.cloud_sync_record(
            {
                "video_id": "instagram:abc",
                "profile_url": "https://www.instagram.com/example",
                "status": "sent",
                "media_paths": ["/tmp/video.mp4"],
                "output_dir": "/tmp/output",
            }
        )

        self.assertEqual(record["video_id"], "instagram:abc")
        self.assertNotIn("media_paths", record)
        self.assertNotIn("output_dir", record)

    def test_deliver_crawl_results_marks_tiktok_missing_media_failed(self):
        seen_items = []

        def fake_sender(items):
            seen_items.extend(items)
            return {"sent": [], "failed": []}

        result = delivery.deliver_crawl_results(
            {
                "run_id": "manual",
                "items": [
                    {
                        "video_id": "tiktok:123",
                        "platform": "tiktok",
                        "profile_url": "https://www.tiktok.com/@demo",
                        "topic_name": "topic-a",
                        "thread_id": 42,
                        "post_url": "https://www.tiktok.com/@demo/video/123",
                        "media_paths": [],
                    }
                ],
            },
            sender=fake_sender,
        )

        self.assertEqual(seen_items, [])
        self.assertEqual(result["sent"], [])
        self.assertEqual(result["failed"][0]["video_id"], "tiktok:123")
        self.assertIn("Missing or incomplete TikTok/Douyin media", result["failed"][0]["error"])

    def test_deliver_crawl_results_marks_bilibili_missing_media_failed(self):
        result = delivery.deliver_crawl_results(
            {
                "run_id": "manual",
                "items": [
                    {
                        "video_id": "bilibili:BV123",
                        "platform": "bilibili",
                        "profile_url": "https://space.bilibili.com/123",
                        "topic_name": "topic-a",
                        "thread_id": 42,
                        "post_url": "https://www.bilibili.com/video/BV123",
                        "media_paths": [],
                    }
                ],
            },
            sender=lambda _items: {"sent": [], "failed": []},
        )
        self.assertIn("Missing or incomplete Bilibili media", result["failed"][0]["error"])

    def test_build_telegram_message_renders_low_quality_warning_when_present(self):
        with_warning = delivery.build_telegram_message(
            {
                "content": "Demo video",
                "post_url": "https://www.tiktok.com/@demo/video/1",
                "low_quality_warning": "Chỉ đạt 576x1024 (576p < 720p) · nguồn tối đa 576p.",
            }
        )
        self.assertIn("<b>⚠️ Chất lượng video (&lt; 720p)</b>", with_warning)
        self.assertIn("576x1024 (576p &lt; 720p)", with_warning)

        without_warning = delivery.build_telegram_message(
            {
                "content": "Demo HD video",
                "post_url": "https://www.tiktok.com/@demo/video/2",
            }
        )
        self.assertNotIn("Chất lượng video", without_warning)

    def test_sample_post_caption_includes_low_quality_warning(self):
        caption = account_sample_sender.build_sample_post_caption(
            {"display_name": "Creator", "handle": "demo"},
            {
                "post_url": "https://www.tiktok.com/@demo/video/1",
                "caption": "Hello",
                "_low_quality_warning": "Chỉ đạt 540x960 (540p < 720p).",
            },
            index=1,
            total=2,
            reason="newest",
        )
        self.assertIn("⚠️ Chất lượng (&lt; 720p):", caption)
        self.assertIn("540x960", caption)


if __name__ == "__main__":
    unittest.main()
