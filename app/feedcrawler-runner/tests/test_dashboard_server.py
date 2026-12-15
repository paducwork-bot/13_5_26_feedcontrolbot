import importlib.util
import json
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest import mock


def load_dashboard_module():
    path = Path(__file__).resolve().parents[1] / "tools" / "dashboard_server.py"
    spec = importlib.util.spec_from_file_location("dashboard_server", path)
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    return module


dashboard = load_dashboard_module()


class DashboardServerTest(unittest.TestCase):
    def test_delivery_metrics_use_observed_watch_denominator_and_warn_on_missing_explore(self):
        from tools.dashboard_views import _render_delivery_metrics

        self.assertEqual(_render_delivery_metrics({}), "")
        data = {
            "total": {"shown": 50, "watched": 40, "skips": 10},
            "cloze": {"submitted": 6, "skipped": 2},
        }
        html = _render_delivery_metrics(data)
        self.assertIn("25.0%", html)
        self.assertIn("Không có lượt khám phá", html)
        self.assertIn("4 đã làm · 2 bỏ qua", html)
        data["slots"] = {"explore": {"shown": 1}}
        self.assertNotIn("Không có lượt khám phá", _render_delivery_metrics(data))

    def test_viewer_html_skips_unused_work_and_cache_stays_bounded(self):
        with (
            mock.patch.object(dashboard, "collect_local_runs") as runs,
            mock.patch.object(dashboard, "collect_warehouse_profile") as warehouse,
            mock.patch.object(dashboard, "fetch_discovery_profile") as discovery,
            mock.patch.object(dashboard, "fetch_viewer_profile_state", return_value={}),
            mock.patch.object(dashboard, "fetch_cloud_summary", return_value={"ok": True}),
            mock.patch.object(dashboard, "chrome_profile_summary", return_value={"running": False}),
            mock.patch.object(dashboard, "fetch_learning_shadow_state", return_value={}),
        ):
            state = dashboard.dashboard_state(active_tab="viewer", full_state=False)
            self.assertIn("html", dashboard.render_dashboard(state))
            runs.assert_not_called()
            warehouse.assert_not_called()
            discovery.assert_not_called()
        with mock.patch.object(dashboard, "_TTL_CACHE", {}):
            for i in range(50):
                dashboard._cache_set(str(i), i)
            self.assertEqual(len(dashboard._TTL_CACHE), 32)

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
                f"csrf_token={dashboard.CSRF_TOKEN}".encode(),
                dashboard.CSRF_TOKEN,
            )
        )
        self.assertFalse(
            dashboard.verify_csrf_form_token(b"csrf_token=wrong", dashboard.CSRF_TOKEN)
        )
        base_state = {
            "generated_at": "2026-12-06T00:00:00+07:00",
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
        for tab in ("viewer", "warehouse", "ops"):
            rendered = dashboard.render_dashboard({**base_state, "active_tab": tab})
            self.assertIn(f'name="csrf_token" value="{dashboard.CSRF_TOKEN}"', rendered)

    def test_collect_warehouse_profile_and_supply_vs_demand(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            data_dir = Path(temp_dir)
            wh_dir = data_dir / "warehouse"
            wh_dir.mkdir(parents=True)
            db_path = wh_dir / "warehouse.sqlite3"
            conn = sqlite3.connect(db_path)
            conn.executescript(
                """
                CREATE TABLE videos (
                  video_key TEXT PRIMARY KEY,
                  platform TEXT,
                  account_handle TEXT,
                  has_video INTEGER,
                  has_transcript INTEGER,
                  duration_sec REAL,
                  audio_gate_status TEXT,
                  classification_status TEXT,
                  primary_topic TEXT,
                  labels_json TEXT,
                  video_language TEXT,
                  quality_grade TEXT,
                  quality_score REAL,
                  selection_score REAL,
                  audio_type TEXT,
                  content_format TEXT,
                  active_assessment_version TEXT,
                  views INTEGER,
                  likes INTEGER,
                  saves INTEGER,
                  comments INTEGER,
                  shares INTEGER,
                  published_at TEXT
                );
                INSERT INTO videos VALUES (
                  'tiktok:1', 'tiktok', 'dev_a', 1, 1, 45.0, 'transcript_ready',
                  'classified_auto', 'technology-ai-tools', '["technology-ai-tools"]', 'en',
                  'A', 88.0, 86.0, 'speech', 'explainer', 'auto_v3',
                  10000, 900, 100, 20, 15, '2026-12-06T00:00:00Z'
                );
                INSERT INTO videos VALUES (
                  'douyin:2', 'douyin', 'chef_b', 1, 0, 30.0, 'pending_audio_transcript',
                  'pending_audio_transcript', NULL, NULL, NULL,
                  NULL, NULL, NULL, 'unknown', NULL, NULL,
                  NULL, 500, 40, 10, 5, '2026-12-06T00:00:00Z'
                );
                INSERT INTO videos VALUES (
                  'youtube:3', 'youtube', 'yt_c', 1, 1, 90.0, 'transcript_ready',
                  'classified_auto', 'finance-personal', '["finance-personal"]', 'vi',
                  'B', 75.0, 74.0, 'speech', 'talking_head', 'auto_v3',
                  4000, 200, NULL, 12, NULL, '2026-12-06T00:00:00Z'
                );
                """
            )
            conn.commit()
            conn.close()

            wh = dashboard.collect_warehouse_profile(data_dir)
            self.assertTrue(wh["ok"])
            self.assertEqual(wh["total_videos"], 3)
            self.assertEqual(wh["classified_count"], 2)
            self.assertEqual(wh["unclassified_count"], 1)
            self.assertEqual(wh["pending_audio_count"], 1)
            self.assertEqual(wh["auto_v3_count"], 2)
            self.assertTrue(any("Douyin" in item for item in wh["platform_limits"]))
            self.assertTrue(any("YouTube" in item for item in wh["platform_limits"]))

            sd = dashboard.build_supply_vs_demand(
                wh,
                {
                    "inspect": {
                        "longTermAffinities": {
                            "primary_topic": [
                                {
                                    "value": "technology-ai-tools",
                                    "score": 0.65,
                                    "exposures": 5,
                                    "positives": 4,
                                    "negatives": 0,
                                }
                            ]
                        }
                    }
                },
            )
            ai_row = next(r for r in sd if r["topic_id"] == "technology-ai-tools")
            self.assertEqual(ai_row["signal"], "Nên săn thêm kênh")

    def test_dashboard_url_sanitization_csp_nonce_and_newest_run_wins(self):
        self.assertEqual(
            dashboard.safe_http_url("javascript:alert(1)", "https://rub.mexxai.com"),
            "https://rub.mexxai.com",
        )
        self.assertEqual(
            dashboard.safe_http_url("https://rub.mexxai.com/feed"),
            "https://rub.mexxai.com/feed",
        )
        self.assertIn('class="badge neutral"', dashboard.render_badge("ok", 'good" onclick="x'))

        base_state = {
            "generated_at": "2026-12-11T00:00:00+07:00",
            "data_dir": "/tmp/data",
            "active_tab": "viewer",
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
            "viewer": {
                "online": True,
                "activeUserId": "owner",
                "selectedUserId": "owner",
                "profiles": [
                    {
                        "userId": "owner",
                        "displayName": "Owner",
                        "isActiveDefault": True,
                        "totalWatchSec": 60,
                    }
                ],
                "inspect": {},
            },
            "learning_shadow": {
                "available": True,
                "profilerVersion": "linguistics.v1",
                "totalIndexed": 2,
                "activeLanguage": "en",
                "durationFilter": "all",
                "learningProfiles": [
                    {
                        "code": "en",
                        "cert": "IELTS",
                        "level": "6.5",
                        "isPreferred": True,
                        "skills": {
                            "listening": "average",
                            "speaking": "average",
                            "reading": "strong",
                            "writing": "weak",
                        },
                        "notes": "Focus writing",
                    }
                ],
                "topMatches": [
                    {
                        "rank": 1,
                        "videoKey": "youtube:demo",
                        "title": "Demo B2 Explainer",
                        "creator": "creator",
                        "platform": "youtube",
                        "durationSec": 240,
                        "durationTier": "long",
                        "language": "en",
                        "bandCode": "B2",
                        "speechRateSpm": 152,
                        "speechRateUnit": "WPM",
                        "profilerConfidence": 0.92,
                        "clozeEligible": True,
                        "archetypeHint": "pure_study",
                        "learningUtility": 0.84,
                        "levelFit": 0.91,
                        "reviewOverlap": 0.62,
                        "skillFit": 0.75,
                        "matchedTerms": [{"term": "algorithm", "count": 3}],
                        "matchedPatterns": [],
                        "skillHintsVi": ["Giàu từ nối"],
                    }
                ],
                "supplyMatrix": [],
                "supplyGapsVi": [],
                "latencyMs": 3.2,
            },
        }
        rendered = dashboard.render_dashboard(base_state, csp_nonce="nonce-abc123")
        self.assertNotIn("onsubmit=", rendered)
        self.assertIn("data-confirm=", rendered)
        self.assertIn('<script nonce="nonce-abc123">', rendered)
        self.assertIn("Shadow Learning Inspector", rendered)
        self.assertIn("Demo B2 Explainer", rendered)

        with tempfile.TemporaryDirectory() as temp_dir:
            data_dir = Path(temp_dir)
            older = data_dir / "_runs" / "2026-12-10_060000"
            newer = data_dir / "_runs" / "2026-12-11_060000"
            older.mkdir(parents=True)
            newer.mkdir(parents=True)
            (older / "delivery_results.json").write_text(
                json.dumps({"sent": [{"video_id": "tiktok:1", "title": "older"}]}),
                encoding="utf-8",
            )
            (newer / "delivery_results.json").write_text(
                json.dumps({"sent": [{"video_id": "tiktok:1", "title": "newer"}]}),
                encoding="utf-8",
            )
            result = dashboard.collect_local_runs(data_dir)
            self.assertEqual(len(result["sent_items"]), 1)
            self.assertEqual(result["sent_items"][0]["run_id"], "2026-12-11_060000")
            self.assertEqual(result["sent_items"][0]["title"], "newer")


if __name__ == "__main__":
    unittest.main()
