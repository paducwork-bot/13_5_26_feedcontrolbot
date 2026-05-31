import tempfile
import unittest
from argparse import Namespace
from contextlib import redirect_stdout
from io import StringIO
from pathlib import Path
from unittest.mock import patch

from feedcrawler.platforms import threads


class ThreadsDataDedupeTest(unittest.TestCase):
    def test_existing_threads_data_dirs_are_history_ids(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            post_dir = Path(temp_dir) / "threads" / "huyentrangtrf" / "DYrjEBAkowV"
            post_dir.mkdir(parents=True)
            (post_dir / "content.txt").write_text("caption\n", encoding="utf-8")
            (post_dir / "metadata.json").write_text(
                '{"post_url": "https://www.threads.com/@huyentrangtrf/post/DYrjEBAkowV"}',
                encoding="utf-8",
            )

            failed_dir = (
                Path(temp_dir)
                / "threads"
                / "huyentrangtrf"
                / "DUMMY__failed_threads_post_extract_20260101_010101"
            )
            failed_dir.mkdir(parents=True)
            (failed_dir / "content.txt").write_text("debug\n", encoding="utf-8")

            history_ids = threads.threads_existing_data_history_ids(
                temp_dir,
                "https://www.threads.com/@huyentrangtrf",
            )

        self.assertIn("DYrjEBAkowV", history_ids)
        self.assertIn("threads:DYrjEBAkowV", history_ids)
        self.assertIn(
            "https://www.threads.com/@huyentrangtrf/post/DYrjEBAkowV",
            history_ids,
        )
        self.assertNotIn("DUMMY", history_ids)

    def test_crawl_targets_only_crawls_missing_data_dir_from_first_five(self):
        profile_url = "https://www.threads.com/@huyentrangtrf"
        post_ids = ["one", "two", "three", "four", "five"]
        candidates = [
            {
                "url": f"{profile_url}/post/{post_id}",
                "post_id": post_id,
                "profile_url": profile_url,
                "kind": "post",
            }
            for post_id in post_ids
        ]

        with tempfile.TemporaryDirectory() as temp_dir:
            for post_id in post_ids[:4]:
                post_dir = Path(temp_dir) / "threads" / "huyentrangtrf" / post_id
                post_dir.mkdir(parents=True)
                (post_dir / "content.txt").write_text("already crawled\n", encoding="utf-8")

            crawled_post_ids = []

            def fake_crawl(_profile_url, candidate, output_dir=None, args=None):
                del output_dir, args
                crawled_post_ids.append(candidate["post_id"])
                return {"candidate": candidate, "output_dir": "", "exit_code": 0}

            args = Namespace(
                output_dir=temp_dir,
                debug_port=9225,
                profile_dir="",
                debug=False,
            )
            with patch.object(threads, "fetch_threads_metadata", return_value=candidates):
                with patch.object(threads, "crawl_threads_post_url", side_effect=fake_crawl):
                    with redirect_stdout(StringIO()):
                        results = threads.crawl_threads_targets(
                            profile_url,
                            history_ids=set(),
                            limit=5,
                            args=args,
                        )

        self.assertEqual(crawled_post_ids, ["five"])
        self.assertEqual(len(results), 1)


if __name__ == "__main__":
    unittest.main()
