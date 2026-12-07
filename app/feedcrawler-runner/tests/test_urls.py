import unittest

from feedcrawler.urls import (
    classify_social_url,
    is_instagram_story_url,
    normalize_social_url,
    validate_supported_social_url,
)

DOUYIN_PROFILE_URL = (
    "https://www.douyin.com/user/"
    "MS4wLjABAAAAYkvPhj2j6GDt4y9nOuV5w5mrOCxJcCVnO-kPbj3N0ktYn6TlhN7NSwAH9dbUIwHA"
)


class UrlHelperTest(unittest.TestCase):
    def test_normalize_social_url_adds_scheme_and_cleans_path(self):
        self.assertEqual(
            normalize_social_url("Facebook.com//some/page///?x=1"),
            "https://facebook.com/some/page?x=1",
        )

    def test_classify_supported_platforms(self):
        cases = {
            "https://www.facebook.com/example": "facebook",
            "youtu.be/abc123": "youtube",
            "https://www.tiktok.com/@example": "tiktok",
            "instagram.com/stories/example/123": "instagram",
            "threads.net/@example/post/123": "threads",
            "https://www.douyin.com/video/123": "douyin",
            DOUYIN_PROFILE_URL: "douyin",
        }
        for url, platform in cases.items():
            with self.subTest(url=url):
                self.assertEqual(classify_social_url(url), platform)

    def test_validate_rejects_unsupported_url(self):
        with self.assertRaises(ValueError):
            validate_supported_social_url("https://example.com/not-supported")

    def test_validate_accepts_four_active_sources(self):
        self.assertEqual(
            validate_supported_social_url("https://www.tiktok.com/@example")[0],
            "tiktok",
        )
        self.assertEqual(validate_supported_social_url("https://v.douyin.com/demo")[0], "douyin")
        self.assertEqual(
            validate_supported_social_url("https://www.youtube.com/@demo")[0], "youtube"
        )
        self.assertEqual(
            validate_supported_social_url("https://space.bilibili.com/123")[0], "bilibili"
        )
        with self.assertRaises(ValueError):
            validate_supported_social_url("https://www.instagram.com/example")

    def test_instagram_story_detection(self):
        self.assertTrue(is_instagram_story_url("https://www.instagram.com/stories/example/123"))
        self.assertFalse(is_instagram_story_url("https://www.instagram.com/example/reel/123"))


if __name__ == "__main__":
    unittest.main()
