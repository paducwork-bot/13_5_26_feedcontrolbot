import importlib.util
import json
import tempfile
import unittest
from pathlib import Path


def load_dashboard_module():
    path = Path(__file__).resolve().parents[1] / "tools" / "dashboard_server.py"
    spec = importlib.util.spec_from_file_location("dashboard_server", path)
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    return module


dashboard = load_dashboard_module()


class DashboardServerTest(unittest.TestCase):
    def test_collect_local_runs_counts_sent_failed_and_run_rows(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            data_dir = Path(temp_dir)
            run_dir = data_dir / "_runs" / "manual"
            run_dir.mkdir(parents=True)
            (run_dir / "cloud_sync.json").write_text(
                json.dumps({"targets": [{"platform": "tiktok"}], "history_ids": ["tiktok:old"]}),
                encoding="utf-8",
            )
            (run_dir / "crawl_results.json").write_text(
                json.dumps(
                    {
                        "items": [{"video_id": "tiktok:new"}],
                        "records": [
                            {"timed_out": True},
                            {"error": "No new targets after scan/dedupe"},
                        ],
                    }
                ),
                encoding="utf-8",
            )
            (run_dir / "delivery_results.json").write_text(
                json.dumps(
                    {
                        "sent": [{"video_id": "tiktok:new", "telegram_message_ids": [10]}],
                        "failed": [{"video_id": "tiktok:bad", "error": "upload failed"}],
                    }
                ),
                encoding="utf-8",
            )

            result = dashboard.collect_local_runs(data_dir)

        self.assertEqual(result["totals"]["runs"], 1)
        self.assertEqual(result["totals"]["sent_unique"], 1)
        self.assertEqual(result["totals"]["failed_unique"], 1)
        self.assertEqual(result["totals"]["timeout_records"], 1)
        self.assertEqual(result["totals"]["no_new_records"], 1)
        self.assertEqual(result["runs"][0]["targets"], 1)

    def test_dashboard_post_security_helpers_and_csrf_token(self):
        self.assertTrue(dashboard.is_loopback_host("127.0.0.1:8787"))
        self.assertTrue(dashboard.is_loopback_host("localhost:8787"))
        self.assertFalse(dashboard.is_loopback_host("evil.example:8787"))
        self.assertTrue(dashboard.is_valid_origin(""))
        self.assertTrue(dashboard.is_valid_origin("http://127.0.0.1:8787"))
        self.assertFalse(dashboard.is_valid_origin("https://evil.example"))
        self.assertTrue(
            dashboard.verify_csrf_form_token(
                f"csrf_token={dashboard.CSRF_TOKEN}".encode("utf-8"),
                dashboard.CSRF_TOKEN,
            )
        )
        self.assertFalse(dashboard.verify_csrf_form_token(b"csrf_token=wrong", dashboard.CSRF_TOKEN))
        rendered = dashboard.render_dashboard(
            {
                "generated_at": "2026-11-25T00:00:00+07:00",
                "data_dir": "/tmp/data",
                "local": {
                    "runs": [],
                    "sent_items": [],
                    "failed_items": [],
                    "totals": {"sent_unique": 0, "failed_unique": 0},
                },
                "cloud": {"ok": True, "targets": 0, "history": 0, "by_platform": {}, "error": ""},
                "profile": {
                    "path": "/tmp/profile",
                    "cookies": False,
                    "login_data": False,
                    "running": False,
                },
            }
        )
        self.assertIn(f'name="csrf_token" value="{dashboard.CSRF_TOKEN}"', rendered)


if __name__ == "__main__":
    unittest.main()
