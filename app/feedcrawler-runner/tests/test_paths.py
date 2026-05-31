import tempfile
import unittest
from pathlib import Path

from feedcrawler.paths import (
    failed_output_dir,
    post_output_dir,
    profile_key_from_url,
    write_crawl_marker,
)


DOUYIN_PROFILE_ID = "MS4wLjABAAAAYkvPhj2j6GDt4y9nOuV5w5mrOCxJcCVnO-kPbj3N0ktYn6TlhN7NSwAH9dbUIwHA"
DOUYIN_PROFILE_URL = f"https://www.douyin.com/user/{DOUYIN_PROFILE_ID}"


class PathHelperTest(unittest.TestCase):
    def test_profile_key_from_common_social_urls(self):
        cases = {
            "https://www.facebook.com/profile.php?id=12345": "12345",
            "https://www.facebook.com/example.user": "example.user",
            "https://www.youtube.com/@SomeChannel/videos": "SomeChannel",
            "https://www.tiktok.com/@demo.profile": "demo.profile",
            DOUYIN_PROFILE_URL: DOUYIN_PROFILE_ID,
            "https://www.instagram.com/stories/demo_user/123": "demo_user",
        }
        for url, expected in cases.items():
            with self.subTest(url=url):
                self.assertEqual(profile_key_from_url(url), expected)

    def test_post_output_dir_uses_social_profile_post_layout(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            output_dir = post_output_dir(
                temp_dir,
                "facebook",
                "https://www.facebook.com/example.user",
                "post123",
            )
            self.assertEqual(
                output_dir,
                Path(temp_dir) / "facebook" / "example.user" / "post123",
            )
            self.assertTrue(output_dir.exists())

    def test_failed_output_dir_keeps_post_id_when_available(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            output_dir = failed_output_dir(
                temp_dir,
                "youtube",
                "https://www.youtube.com/@SomeChannel",
                "download_failed",
                "abc123",
            )
            self.assertEqual(output_dir.parent.name, "SomeChannel")
            self.assertTrue(output_dir.name.startswith("abc123__failed_download_failed_"))

    def test_write_crawl_marker_records_history_id(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            marker_path = write_crawl_marker(
                temp_dir,
                "tiktok",
                "https://www.tiktok.com/@demo",
                "987",
            )
            payload = marker_path.read_text(encoding="utf-8")
            self.assertIn('"history_id": "tiktok:987"', payload)


if __name__ == "__main__":
    unittest.main()
