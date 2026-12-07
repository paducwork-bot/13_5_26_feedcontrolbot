from __future__ import annotations

import tempfile
import unittest
from datetime import UTC, datetime, timedelta
from pathlib import Path
from unittest.mock import patch

from feedcrawler import taste_profile, warehouse


def _insert_warehouse_video(
    root: Path,
    *,
    video_key: str,
    platform: str = "tiktok",
    post_id: str,
    profile_url: str,
    account_handle: str = "",
    primary_topic: str | None = None,
    content_format: str | None = "talking_head",
    audio_type: str = "speech",
    video_language: str | None = None,
    instruction_language: str | None = None,
    target_language: str | None = None,
    quality_grade: str | None = "A",
    duration_sec: float | None = 45.0,
    updated_at: str = "2026-12-01T00:00:00Z",
) -> None:
    with warehouse.connect_db(root) as conn:
        conn.execute(
            """
            INSERT INTO videos (
                video_key, platform, post_id, bundle_relpath, account_handle, profile_url,
                primary_topic, content_format, audio_type, video_language,
                instruction_language, target_language, quality_grade, duration_sec,
                ingested_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                video_key,
                platform,
                post_id,
                f"videos/{platform}/{post_id}",
                account_handle,
                profile_url,
                primary_topic,
                content_format,
                audio_type,
                video_language,
                instruction_language,
                target_language,
                quality_grade,
                duration_sec,
                "2026-12-01T00:00:00Z",
                updated_at,
            ),
        )


class TasteProfileTests(unittest.TestCase):
    def test_dedupes_account_key_balances_weight_and_ignores_music_only_language(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = warehouse.init_warehouse(warehouse_dir=Path(tmp) / "warehouse")
            # Account A: 10 English videos (high volume) + 2 music_only videos falsely tagged 'fr'
            for i in range(10):
                _insert_warehouse_video(
                    root,
                    video_key=f"tiktok:a{i}",
                    post_id=f"a{i}",
                    profile_url="https://www.tiktok.com/@ProlificEn",
                    account_handle="prolificen",
                    primary_topic="education-english-learning",
                    audio_type="speech",
                    video_language="en",
                )
            for i in range(2):
                _insert_warehouse_video(
                    root,
                    video_key=f"tiktok:am{i}",
                    post_id=f"am{i}",
                    profile_url="https://www.tiktok.com/@ProlificEn",
                    account_handle="prolificen",
                    primary_topic="education-english-learning",
                    audio_type="music_only",
                    video_language="fr",
                )

            # Account B: 1 German video (low volume)
            _insert_warehouse_video(
                root,
                video_key="tiktok:b1",
                post_id="b1",
                profile_url="https://www.tiktok.com/@smallde",
                account_handle="smallde",
                primary_topic="culture-history",
                audio_type="speech_with_music",
                video_language="de",
                instruction_language="de",
                target_language="en",
            )

            # Two source rows referencing Account A (mobile manual_link + canonical approved).
            sources = [
                {
                    "profile_url": "https://m.tiktok.com/@ProlificEn",
                    "account_key": None,
                    "source_type": "manual_link",
                    "platform": "tiktok",
                    "handle": "ProlificEn",
                    "latest_assessment": None,
                },
                {
                    "profile_url": "https://www.tiktok.com/@prolificen",
                    "account_key": "tiktok:100",
                    "source_type": "approved",
                    "platform": "tiktok",
                    "handle": "prolificen",
                    "latest_assessment": {
                        "creator_type": "individual",
                        "style_summary": "Clear lessons",
                    },
                },
                {
                    "profile_url": "https://www.tiktok.com/@smallde",
                    "account_key": "tiktok:200",
                    "source_type": "approved",
                    "platform": "tiktok",
                    "handle": "smallde",
                    "latest_assessment": None,
                },
            ]
            deduped = taste_profile.deduplicate_taste_sources(sources)
            self.assertEqual(len(deduped), 2)

            grouped = taste_profile.load_warehouse_videos_for_sources(deduped, warehouse_dir=root)
            stats = taste_profile.build_deterministic_taste_stats(deduped, grouped)

            # Equal weight 1.0 per account despite 12 vs 1 video ratio
            self.assertEqual(stats["source_account_count"], 2)
            self.assertEqual(stats["topics"]["education-english-learning"], 1.0)
            self.assertEqual(stats["topics"]["culture-history"], 1.0)
            self.assertEqual(stats["spoken_languages"]["en"], 1.0)
            self.assertEqual(stats["spoken_languages"]["de"], 1.0)
            # music_only video_language ('fr') MUST be excluded
            self.assertNotIn("fr", stats["spoken_languages"])
            self.assertEqual(stats["instruction_languages"]["de"], 1.0)
            self.assertEqual(stats["target_languages"]["en"], 1.0)

    def test_fingerprint_ignores_updated_at_and_music_only_but_detects_topic_change(
        self,
    ):
        with tempfile.TemporaryDirectory() as tmp:
            root = warehouse.init_warehouse(warehouse_dir=Path(tmp) / "warehouse")
            _insert_warehouse_video(
                root,
                video_key="tiktok:v1",
                post_id="v1",
                profile_url="https://www.tiktok.com/@demo",
                primary_topic="education-english-learning",
                audio_type="speech",
                video_language="en",
                updated_at="2026-12-01T00:00:00Z",
            )
            _insert_warehouse_video(
                root,
                video_key="tiktok:v2",
                post_id="v2",
                profile_url="https://www.tiktok.com/@demo",
                primary_topic="entertainment-comedy",
                audio_type="music_only",
                video_language="es",
                updated_at="2026-12-01T00:00:00Z",
            )

            sources = [{"profile_url": "https://www.tiktok.com/@demo", "account_key": "tiktok:1"}]
            deduped = taste_profile.deduplicate_taste_sources(sources)

            fp1 = taste_profile.compute_warehouse_fingerprint(
                taste_profile.load_warehouse_videos_for_sources(deduped, warehouse_dir=root)
            )

            # Mutating updated_at AND music_only video_language MUST NOT change fingerprint
            with warehouse.connect_db(root) as conn:
                conn.execute(
                    "UPDATE videos SET updated_at = '2026-12-04T12:00:00Z' "
                    "WHERE video_key = 'tiktok:v1'"
                )
                conn.execute(
                    "UPDATE videos SET video_language = 'ja', updated_at = '2026-12-04T12:00:00Z' "
                    "WHERE video_key = 'tiktok:v2'"
                )
            fp2 = taste_profile.compute_warehouse_fingerprint(
                taste_profile.load_warehouse_videos_for_sources(deduped, warehouse_dir=root)
            )
            self.assertEqual(fp1, fp2)

            # Mutating primary_topic MUST change fingerprint
            with warehouse.connect_db(root) as conn:
                conn.execute(
                    "UPDATE videos SET primary_topic = 'technology-ai-tutorials' "
                    "WHERE video_key = 'tiktok:v1'"
                )
            fp3 = taste_profile.compute_warehouse_fingerprint(
                taste_profile.load_warehouse_videos_for_sources(deduped, warehouse_dir=root)
            )
            self.assertNotEqual(fp2, fp3)

    def test_sync_skips_when_up_to_date_and_rebuilds_on_revision_or_ttl_without_llm(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = warehouse.init_warehouse(warehouse_dir=Path(tmp) / "warehouse")
            _insert_warehouse_video(
                root,
                video_key="tiktok:v1",
                post_id="v1",
                profile_url="https://www.tiktok.com/@demo",
                primary_topic="education-english-learning",
                audio_type="speech",
                video_language="en",
            )

            sources = [
                {
                    "profile_url": "https://www.tiktok.com/@demo",
                    "account_key": "tiktok:1",
                    "source_type": "approved",
                    "platform": "tiktok",
                    "latest_assessment": {
                        "topic_ids": ["education-english-learning"],
                        "language_codes": ["en"],
                    },
                }
            ]
            deduped = taste_profile.deduplicate_taste_sources(sources)
            fp = taste_profile.compute_warehouse_fingerprint(
                taste_profile.load_warehouse_videos_for_sources(deduped, warehouse_dir=root)
            )
            fresh_ts = datetime.now(UTC).isoformat()

            # 1. Up-to-date -> no commit call
            calls = []

            def fake_api_up_to_date(method, path, payload=None):
                calls.append((method, path, payload))
                return {
                    "user_id": "default",
                    "source_revision": 3,
                    "built_revision": 3,
                    "warehouse_fingerprint": fp,
                    "updated_at": fresh_ts,
                    "sources": sources,
                }

            res_skip = taste_profile.sync_taste_profile_if_needed(
                fake_api_up_to_date,
                warehouse_dir=root,
            )
            self.assertFalse(res_skip["rebuilt"])
            self.assertEqual(len(calls), 1)

            # 2. Stale TTL / older built_revision -> rebuilds & commits captured_source_revision.
            calls.clear()
            old_ts = (datetime.now(UTC) - timedelta(days=10)).isoformat()

            def fake_api_rebuild(method, path, payload=None):
                calls.append((method, path, payload))
                if method == "GET":
                    return {
                        "user_id": "default",
                        "source_revision": 4,
                        "built_revision": 3,
                        "warehouse_fingerprint": fp,
                        "updated_at": old_ts,
                        "sources": sources,
                    }
                return {"ok": True, "synced": True, "source_revision": 4, "built_revision": 4}

            with patch.dict("os.environ", {"LLM_API_KEY": "", "LLM_BASE_URL": ""}, clear=False):
                res_built = taste_profile.sync_taste_profile_if_needed(
                    fake_api_rebuild,
                    warehouse_dir=root,
                )
            self.assertTrue(res_built["rebuilt"])
            self.assertEqual(calls[-1][1], "/api/recommendations/taste-profile/commit")
            self.assertEqual(calls[-1][2]["captured_source_revision"], 4)
            self.assertEqual(calls[-1][2]["warehouse_fingerprint"], fp)
            self.assertEqual(calls[-1][2]["source_account_count"], 1)
            self.assertIn("education-english-learning", calls[-1][2]["profile_text"])

    def test_dismissed_candidates_build_gentle_negative_signals_without_overriding_positive_taste(
        self,
    ):
        with tempfile.TemporaryDirectory() as tmp:
            root = warehouse.init_warehouse(warehouse_dir=Path(tmp) / "warehouse")
            _insert_warehouse_video(
                root,
                video_key="tiktok:pos1",
                post_id="pos1",
                profile_url="https://www.tiktok.com/@fav_teacher",
                primary_topic="education-english-learning",
                audio_type="speech",
                video_language="en",
            )
            sources = [
                {
                    "profile_url": "https://www.tiktok.com/@fav_teacher",
                    "account_key": "tiktok:1",
                    "source_type": "approved",
                    "platform": "tiktok",
                    "latest_assessment": {
                        "topic_ids": ["education-english-learning"],
                        "creator_type": "individual",
                    },
                },
                {
                    "profile_url": "https://www.tiktok.com/@fav_teacher_2",
                    "account_key": "tiktok:2",
                    "source_type": "approved",
                    "platform": "tiktok",
                    "latest_assessment": {
                        "topic_ids": ["education-english-learning"],
                        "creator_type": "individual",
                    },
                },
            ]
            # Dismissed: 2 pets-animals/lifestyle_vlogger accounts (1 duplicated URL) +
            # 1 education-english-learning account (which is strongly positive in sources).
            dismissed = [
                {
                    "profile_url": "https://m.tiktok.com/@CatDiary",
                    "account_key": "tiktok:901",
                    "platform": "tiktok",
                    "topics": ["pets-animals"],
                    "creator_type": "lifestyle_vlogger",
                    "style_summary": "Rescue cat personal diary",
                },
                {
                    "profile_url": "https://www.tiktok.com/@catdiary",
                    "account_key": None,
                    "platform": "tiktok",
                    "topics": ["pets-animals"],
                    "creator_type": "lifestyle_vlogger",
                    "style_summary": "Rescue cat personal diary",
                },
                {
                    "profile_url": "https://www.tiktok.com/@AnotherVlog",
                    "account_key": "tiktok:902",
                    "platform": "tiktok",
                    "topics": ["pets-animals"],
                    "creator_type": "lifestyle_vlogger",
                    "style_summary": "Daily pet vlog",
                },
                {
                    "profile_url": "https://www.tiktok.com/@one_boring_teacher",
                    "account_key": "tiktok:903",
                    "platform": "tiktok",
                    "topics": ["education-english-learning"],
                    "creator_type": "individual",
                    "style_summary": "Slow lecture",
                },
            ]

            deduped = taste_profile.deduplicate_taste_sources(sources)
            grouped = taste_profile.load_warehouse_videos_for_sources(deduped, warehouse_dir=root)
            stats = taste_profile.build_deterministic_taste_stats(
                deduped, grouped, dismissed_candidates=dismissed
            )

            neg = stats["negative_signals"]
            self.assertEqual(neg["dismissed_account_count"], 3)
            self.assertEqual(neg["topics"]["pets-animals"], 2.0)
            self.assertEqual(neg["topics"]["education-english-learning"], 1.0)
            self.assertEqual(neg["creator_types"]["lifestyle_vlogger"], 2.0)

            summary, profile_text = taste_profile.build_deterministic_profile_summary(stats)
            # Net-negative topic & repeated net-negative creator type appear in soft_avoid_*
            self.assertIn("pets-animals", summary["soft_avoid_topics"])
            self.assertIn("lifestyle_vlogger", summary["soft_avoid_creator_types"])
            # Strongly positive topic/creator_type MUST NOT be put in soft_avoid_*
            self.assertNotIn("education-english-learning", summary["soft_avoid_topics"])
            self.assertNotIn("individual", summary["soft_avoid_creator_types"])
            self.assertIn("soft de-ranking only", profile_text)

    def test_sync_light_mode_and_local_throttle_avoid_heavy_d1_queries(self):
        with tempfile.TemporaryDirectory() as tmp:
            data_dir = Path(tmp)
            root = warehouse.init_warehouse(warehouse_dir=data_dir / "warehouse")
            _insert_warehouse_video(
                root,
                video_key="tiktok:v1",
                post_id="v1",
                profile_url="https://www.tiktok.com/@demo",
                primary_topic="education-english-learning",
                audio_type="speech",
                video_language="en",
            )
            sources = [
                {
                    "profile_url": "https://www.tiktok.com/@demo",
                    "account_key": "tiktok:1",
                    "source_type": "approved",
                    "platform": "tiktok",
                    "latest_assessment": {
                        "topic_ids": ["education-english-learning"],
                        "language_codes": ["en"],
                    },
                }
            ]
            deduped = taste_profile.deduplicate_taste_sources(sources)
            fp = taste_profile.compute_warehouse_fingerprint(
                taste_profile.load_warehouse_videos_for_sources(deduped, warehouse_dir=root)
            )
            fresh_ts = datetime.now(UTC).isoformat()
            calls = []
            remote_rev = {"source": 4, "built": 4}

            def fake_api(method, path, payload=None):
                calls.append((method, path))
                if "&light=1" in path:
                    return {
                        "user_id": "default",
                        "source_revision": remote_rev["source"],
                        "built_revision": remote_rev["built"],
                        "warehouse_fingerprint": fp,
                        "updated_at": fresh_ts,
                        "light": True,
                    }
                if path == "/api/recommendations/taste-profile/status?user_id=default":
                    return {
                        "user_id": "default",
                        "source_revision": remote_rev["source"],
                        "built_revision": remote_rev["built"],
                        "warehouse_fingerprint": fp,
                        "updated_at": fresh_ts,
                        "sources": sources,
                        "dismissed_candidates": [],
                    }
                if path == "/api/recommendations/taste-profile/commit":
                    remote_rev["built"] = remote_rev["source"]
                    return {"ok": True, "source_revision": 5, "built_revision": 5, "synced": True}
                raise AssertionError(f"Unexpected path: {path}")

            # 1st call (cold cache): light check -> full fetch -> caches state (no rebuild needed)
            r1 = taste_profile.sync_taste_profile_if_needed(
                fake_api, warehouse_dir=root, data_dir=data_dir, min_check_interval_seconds=900
            )
            self.assertFalse(r1["rebuilt"])
            self.assertEqual(len(calls), 2)

            # 2nd call within 900s interval -> 0 HTTP requests (throttled locally)
            calls.clear()
            r2 = taste_profile.sync_taste_profile_if_needed(
                fake_api, warehouse_dir=root, data_dir=data_dir, min_check_interval_seconds=900
            )
            self.assertFalse(r2["rebuilt"])
            self.assertEqual(r2["reason"], "throttled_local")
            self.assertEqual(calls, [])

            # 3rd call when interval expires (min_check_interval_seconds=0) -> ONLY 1 light call!
            r3 = taste_profile.sync_taste_profile_if_needed(
                fake_api, warehouse_dir=root, data_dir=data_dir, min_check_interval_seconds=0
            )
            self.assertFalse(r3["rebuilt"])
            self.assertEqual(r3["reason"], "up_to_date_light")
            self.assertEqual(
                calls,
                [("GET", "/api/recommendations/taste-profile/status?user_id=default&light=1")],
            )

            # 4th call after source_revision advances -> light detects drift -> full fetch -> commit
            calls.clear()
            remote_rev["source"] = 5
            r4 = taste_profile.sync_taste_profile_if_needed(
                fake_api, warehouse_dir=root, data_dir=data_dir, min_check_interval_seconds=0
            )
            self.assertTrue(r4["rebuilt"])
            self.assertEqual(
                calls,
                [
                    ("GET", "/api/recommendations/taste-profile/status?user_id=default&light=1"),
                    ("GET", "/api/recommendations/taste-profile/status?user_id=default"),
                    ("POST", "/api/recommendations/taste-profile/commit"),
                ],
            )


if __name__ == "__main__":
    unittest.main()
