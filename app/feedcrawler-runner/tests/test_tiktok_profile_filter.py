import unittest

from feedcrawler.platforms import tiktok


class TikTokProfileFilterTests(unittest.TestCase):
    def test_profile_handle_from_url_uses_requested_handle(self):
        self.assertEqual(
            tiktok.profile_handle_from_url("https://www.tiktok.com/@ai.so.easy"),
            "@ai.so.easy",
        )

    def test_candidate_must_belong_to_requested_profile(self):
        profile_handle = tiktok.profile_handle_from_url("https://www.tiktok.com/@ai.so.easy")
        self.assertTrue(
            tiktok.candidate_belongs_to_profile(
                "https://www.tiktok.com/@ai.so.easy/video/7506885805466570002",
                profile_handle,
            )
        )
        self.assertFalse(
            tiktok.candidate_belongs_to_profile(
                "https://www.tiktok.com/@7169166061622871066/video/7541731666461543687",
                profile_handle,
            )
        )

    def test_normalize_profile_candidates_filters_foreign_profile_and_limits(self):
        candidates = tiktok.normalize_tiktok_profile_candidates(
            [
                "https://www.tiktok.com/@ai.so.easy/video/1",
                "https://www.tiktok.com/@other/video/2",
                "https://www.tiktok.com/@ai.so.easy/video/3?utm_source=x",
                "https://www.tiktok.com/@ai.so.easy/video/3",
                "https://www.tiktok.com/@ai.so.easy/video/4",
                "https://www.tiktok.com/@ai.so.easy/video/5",
            ],
            "https://www.tiktok.com/@ai.so.easy",
            limit=3,
        )

        self.assertEqual([item["post_id"] for item in candidates], ["1", "3", "4"])
        self.assertTrue(
            all(
                item["url"].startswith("https://www.tiktok.com/@ai.so.easy/video/")
                for item in candidates
            )
        )

    def test_savetik_media_choice_ignores_app_store_links(self):
        option = tiktok.choose_savetik_media_option(
            [
                {
                    "label": "(Download Savetik for android) download Savetik App",
                    "href": "https://play.google.com/store/apps/details?id=com.example",
                },
                {
                    "label": "DOWNLOAD VIDEO",
                    "href": "https://savetik.app/saveme.php?file=demo",
                },
            ]
        )

        self.assertEqual(option["label"], "DOWNLOAD VIDEO")

    def test_savetik_media_choice_returns_empty_when_only_app_link_exists(self):
        option = tiktok.choose_savetik_media_option(
            [
                {
                    "label": "(Download Savetik for android) download Savetik App",
                    "href": "https://play.google.com/store/apps/details?id=com.example",
                }
            ]
        )

        self.assertEqual(option, {})


if __name__ == "__main__":
    unittest.main()
