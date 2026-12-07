import unittest

from feedcrawler.ingestion import extract_social_post_id, filter_new_candidates


class IngestionPipelineTest(unittest.TestCase):
    def test_extract_social_post_ids(self):
        cases = [
            ("facebook", "https://www.facebook.com/groups/demo/posts/123", "123"),
            ("instagram", "https://www.instagram.com/reel/ABC123/", "ABC123"),
            ("youtube", "https://www.youtube.com/shorts/NgDFMAvC5XI", "NgDFMAvC5XI"),
            (
                "tiktok",
                "https://www.tiktok.com/@demo/video/7638071675300498705",
                "7638071675300498705",
            ),
        ]
        for platform, url, expected in cases:
            with self.subTest(url=url):
                self.assertEqual(extract_social_post_id(platform, url), expected)

    def test_filter_new_candidates_keeps_only_uncrawled_latest_links(self):
        candidates = [
            {"url": "https://youtu.be/one"},
            {"url": "https://youtu.be/two"},
            {"url": "https://youtu.be/three"},
            {"url": "https://youtu.be/four"},
            {"url": "https://youtu.be/five"},
        ]

        fresh, skipped = filter_new_candidates(
            "youtube",
            candidates,
            {"youtube:one", "youtube:two", "three"},
            limit=5,
        )

        self.assertEqual([item["post_id"] for item in skipped], ["one", "two", "three"])
        self.assertEqual([item["post_id"] for item in fresh], ["four", "five"])


if __name__ == "__main__":
    unittest.main()
