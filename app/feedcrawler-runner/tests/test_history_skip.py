import os
import unittest

import get_first_social_post as crawler


class HistorySkipTest(unittest.TestCase):
    def tearDown(self):
        os.environ.pop("CRAWLER_HISTORY_IDS", None)
        crawler._CRAWLER_HISTORY_IDS = None

    def test_history_has_platform_post_key(self):
        os.environ["CRAWLER_HISTORY_IDS"] = "facebook:123\nyoutube:abc"
        crawler._CRAWLER_HISTORY_IDS = None
        self.assertTrue(crawler.history_has_post("facebook", "123"))
        self.assertTrue(crawler.history_has_post("youtube", "abc"))
        self.assertFalse(crawler.history_has_post("tiktok", "123"))

    def test_history_accepts_legacy_bare_post_id(self):
        os.environ["CRAWLER_HISTORY_IDS"] = "123"
        crawler._CRAWLER_HISTORY_IDS = None
        self.assertTrue(crawler.history_has_post("facebook", "123"))


if __name__ == "__main__":
    unittest.main()
