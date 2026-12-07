import json
import tempfile
import unittest
from pathlib import Path

from feedcrawler import delivery, manage_crawl, sync_cloud


class PipelineReplanTest(unittest.TestCase):
    def test_cloud_snapshot_manifest_uses_run_dir_contract(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            run_dir = sync_cloud.run_dir_for("manual", temp_dir)
            snapshot = sync_cloud.normalize_snapshot(
                {
                    "run_id": "manual",
                    "targets": [{"profile_url": "https://www.tiktok.com/@demo"}],
                    "history": ["tiktok:one", "tiktok:one", "youtube:two"],
                }
            )

            path = sync_cloud.write_cloud_snapshot(snapshot, run_dir)
            loaded = sync_cloud.load_cloud_snapshot(path)

            self.assertEqual(path.name, "cloud_sync.json")
            self.assertEqual(path.parent, Path(temp_dir) / "_runs" / "manual")
            self.assertEqual(loaded["history_ids"], ["tiktok:one", "youtube:two"])

    def test_build_crawl_plan_groups_active_four_platform_targets(self):
        plan = manage_crawl.build_crawl_plan(
            {
                "run_id": "run-a",
                "history_ids": ["tiktok:sent"],
                "targets": [
                    {
                        "profile_url": "https://www.tiktok.com/@demo",
                        "topic_name": "topic-a",
                        "thread_id": 10,
                    },
                    {
                        "profile_url": "https://www.youtube.com/@demo/videos",
                        "topic_name": "topic-b",
                        "thread_id": 11,
                        "platform": "youtube",
                    },
                    {"profile_url": "https://example.com/nope"},
                    {
                        "profile_url": "https://www.douyin.com/user/demo",
                        "topic_name": "topic-c",
                        "thread_id": 12,
                    },
                ],
            }
        )

        self.assertEqual(plan["run_id"], "run-a")
        self.assertEqual(plan["history_count"], 1)
        self.assertEqual(plan["platforms"]["tiktok"][0]["thread_id"], 10)
        self.assertEqual(plan["platforms"]["youtube"][0]["topic_name"], "topic-b")
        self.assertEqual(plan["platforms"]["douyin"][0]["thread_id"], 12)
        self.assertEqual(len(plan["unsupported_targets"]), 1)

    def test_delivery_manifest_and_cleanup_keep_run_files_and_failed_media(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            data_dir = Path(temp_dir)
            sent_dir = data_dir / "tiktok" / "demo" / "post"
            failed_dir = data_dir / "tiktok" / "demo" / "failed"
            sent_dir.mkdir(parents=True)
            failed_dir.mkdir(parents=True)
            sent_media_path = sent_dir / "video.mp4"
            failed_media_path = failed_dir / "retry.mp4"
            sent_media_path.write_bytes(b"sent-media")
            failed_media_path.write_bytes(b"failed-media")
            run_dir = data_dir / "_runs" / "manual"
            result = {
                "run_id": "manual",
                "sent": [
                    {
                        "video_id": "tiktok:post",
                        "status": "sent",
                        "media_paths": [str(sent_media_path)],
                    }
                ],
                "failed": [
                    {
                        "video_id": "tiktok:failed",
                        "status": "failed",
                        "media_paths": [str(failed_media_path)],
                    }
                ],
            }

            manifest_path = delivery.write_delivery_results(result, run_dir)
            cleanup = delivery.cleanup_delivered_media(result, data_dir)

            payload = json.loads(manifest_path.read_text(encoding="utf-8"))

            self.assertEqual(payload["run_id"], "manual")
            self.assertEqual(cleanup["deleted_media_files"], 1)
            self.assertFalse(sent_media_path.exists())
            self.assertTrue(failed_media_path.exists())
            self.assertTrue(manifest_path.exists())

    def test_execute_crawl_plan_keeps_unsupported_records(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            run_dir = Path(temp_dir) / "_runs" / "manual"
            plan = {
                "run_id": "manual",
                "platforms": {},
                "unsupported_targets": [
                    {
                        "profile_url": "https://example.com/nope",
                        "error": "Unsupported or empty profile_url",
                    }
                ],
            }

            result = manage_crawl.execute_crawl_plan(plan, set(), run_dir, data_dir=temp_dir)

        self.assertEqual(result["items"], [])
        self.assertEqual(len(result["records"]), 1)
        self.assertTrue(result["records"][0]["unsupported"])


if __name__ == "__main__":
    unittest.main()
