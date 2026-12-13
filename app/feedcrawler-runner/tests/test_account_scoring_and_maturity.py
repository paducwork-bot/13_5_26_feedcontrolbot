"""Unit tests for video scoring v4 upgrades, 5-pillar account scoring, and 72h maturity crawl."""

from __future__ import annotations

import os
import tempfile
import unittest
from datetime import UTC, datetime, timedelta
from pathlib import Path
from unittest import mock

from feedcrawler import ingestion, platform_guard, recommendations
from feedcrawler.intelligence.account_scoring import (
    evaluate_channel_5_pillars,
    macro_cluster_for_topic,
    score_account_snapshot,
    split_organic_baseline,
)
from feedcrawler.intelligence.content_assessor import sanitize_v3_assessment
from feedcrawler.intelligence.engagement import build_cohort_priors, evaluate_video_engagement
from feedcrawler.intelligence.ranking import (
    build_rubric_calibration,
    calibrate_content_score,
    compute_selection_score,
)
from feedcrawler.intelligence.schemas import (
    RUBRIC_PERF_ENT,
    RUBRIC_SLIDE_SILENT,
    extract_value_dimension_score,
    resolve_rubric_for_dimensions,
    select_rubric,
)


def _tiktok_snowflake_for(dt: datetime) -> str:
    return str(int(dt.timestamp()) << 32)


class VideoScoringUpgradeTests(unittest.TestCase):
    def test_select_rubric_and_auto_resolve_prevent_zero_score_bugs(self):
        # Previously caused 30 zero-score videos due to prompt vs code priority mismatch
        self.assertEqual(select_rubric("silent", "visual_montage").version, "silent-slide.v3")
        self.assertEqual(select_rubric("music_only", "tutorial").version, "speech-edu.v3")

        # Sibling-rubric dimensions are auto-resolved instead of collapsing to 0 score
        raw_dims = {
            "visual_quality": 20,
            "info_or_emotional_value": 19,
            "composition": 16,
            "presentation": 12,
            "overall_experience": 12,
        }
        resolved = resolve_rubric_for_dimensions(RUBRIC_PERF_ENT, raw_dims)
        self.assertEqual(resolved.version, RUBRIC_SLIDE_SILENT.version)

        # sanitize_v3_assessment produces valid score & value_score (never 0) on music_only tutorial
        sanitized = sanitize_v3_assessment(
            {
                "audio_type": "music_only",
                "content_format": "tutorial",
                "topics": ["food-home-cooking"],
                "dimensions": {
                    "content_clarity": 16,
                    "information_value": 17,
                    "structure_storytelling": 12,
                    "visual_presentation": 12,
                    "production": 12,
                },
                "confidence": "high",
            },
            manifest={
                "video_key": "douyin:123456",
                "platform": "douyin",
                "post_id": "123456",
                "source_status": "complete",
                "audio_gate_status": "no_audio",
            },
            taxonomy_topics={"food-home-cooking": {"label": "Home Cooking", "big_topic": "food"}},
            frame_records=[],
            script_chars=0,
            has_video_media=True,
        )
        self.assertGreater(sanitized["quality"]["content_score"], 75)
        self.assertEqual(sanitized["quality"]["value_score"], 85.0)
        self.assertIn("audio_quality", sanitized["quality"]["unassessable_dimensions"])

    def test_extract_value_dimension_score_across_all_rubrics(self):
        self.assertEqual(
            extract_value_dimension_score("speech-edu.v3", {"information_value": 16}),
            80.0,
        )
        self.assertEqual(
            extract_value_dimension_score("text-info.v3", {"information_value": 20}),
            80.0,
        )
        self.assertEqual(
            extract_value_dimension_score("silent-slide.v3", {"info_or_emotional_value": 15}),
            60.0,
        )
        self.assertEqual(
            extract_value_dimension_score(
                "perf-ent.v3", {"replay_value": 12, "energy_expression": 16}
            ),
            80.0,
        )

    def test_rubric_calibration_aligns_biased_rubrics_and_ignores_zeros(self):
        entries = [
            *[{"rubric_version": "speech-edu.v3", "content_score": 76.0} for _ in range(12)],
            *[{"rubric_version": "perf-ent.v3", "content_score": 64.0} for _ in range(12)],
            {"rubric_version": "perf-ent.v3", "content_score": 0.0},
        ]
        cal = build_rubric_calibration(entries, min_cohort_size=10)
        self.assertAlmostEqual(cal["speech-edu.v3"]["median"], 76.0)
        self.assertAlmostEqual(cal["perf-ent.v3"]["median"], 64.0)
        # Median items from both rubrics align to 72.0 after calibration
        self.assertEqual(calibrate_content_score(76.0, "speech-edu.v3", cal), 72.0)
        self.assertEqual(calibrate_content_score(64.0, "perf-ent.v3", cal), 72.0)

        # Selection score blends calibrated + value + engagement while grade anchors to raw score
        rank = compute_selection_score(
            64.0,
            80.0,
            "high",
            content_weight=0.65,
            engagement_weight=0.20,
            calibrated_content_score=72.0,
            value_score=80.0,
            value_weight=0.15,
        )
        self.assertEqual(rank["content_grade"], "C")
        self.assertEqual(rank["selection_score"], 74.8)

    def test_disharmony_gate_caps_suspected_paid_boost_video(self):
        priors = build_cohort_priors([])
        eng_ads = evaluate_video_engagement(
            {
                "platform": "tiktok",
                "views": 73_500,
                "likes": 116,
                "comments": 0,
                "saves": 10,
                "shares": 2,
                "published_at": "2026-12-01T00:00:00Z",
                "metrics_updated_at": "2026-12-08T00:00:00Z",
            },
            priors,
        )
        self.assertIn("disharmony_ads_suspect", eng_ads["flags"])
        self.assertLessEqual(eng_ads["engagement_score"], 35.0)


class FivePillarAccountScoringTests(unittest.TestCase):
    def test_macro_cluster_and_split_organic_baseline(self):
        self.assertEqual(macro_cluster_for_topic("finance-investing"), "economy_business_tech")
        self.assertEqual(macro_cluster_for_topic("technology-ai-news"), "economy_business_tech")
        self.assertEqual(macro_cluster_for_topic("business-real-estate"), "economy_business_tech")

        now = datetime(2026, 12, 8, 12, 0, tzinfo=UTC)
        posts = [
            # 2 immature (<72h) posts should be excluded when >=4 mature remain
            {"likes": 40, "published_at": (now - timedelta(hours=10)).isoformat()},
            {"likes": 55, "published_at": (now - timedelta(hours=30)).isoformat()},
            # 1 old pinned outlier (>90d older than median & >10x likes)
            {"likes": 500_000, "published_at": (now - timedelta(days=360)).isoformat()},
            # 6 steady mature organic posts
            *[
                {
                    "likes": 10_000 + i * 500,
                    "published_at": (now - timedelta(days=10 + i)).isoformat(),
                }
                for i in range(6)
            ],
        ]
        split = split_organic_baseline(posts, fresh_hours=72.0, now=now)
        self.assertEqual(split["fresh_excluded_count"], 2)
        self.assertEqual(len(split["pinned_outliers"]), 1)
        self.assertEqual(len(split["organic_posts"]), 6)

        # Default fresh_hours resolves from platform_guard.post_min_age_hours() (120h / 5 days)
        posts_120h = [
            {"likes": 80, "published_at": (now - timedelta(hours=96)).isoformat()},
            *[
                {
                    "likes": 10_000 + i * 400,
                    "published_at": (now - timedelta(days=6 + i)).isoformat(),
                }
                for i in range(5)
            ],
        ]
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("CRAWLER_MIN_POST_AGE_HOURS", None)
            split_default = split_organic_baseline(posts_120h, now=now)
            self.assertEqual(split_default["fresh_excluded_count"], 1)
            self.assertEqual(len(split_default["organic_posts"]), 5)
        with mock.patch.dict(os.environ, {"CRAWLER_MIN_POST_AGE_HOURS": "72"}, clear=False):
            split_env = split_organic_baseline(posts_120h, now=now)
            self.assertEqual(split_env["fresh_excluded_count"], 0)
            self.assertEqual(len(split_env["organic_posts"]), 6)

    def test_gold_channel_beats_zombie_ads_channel_and_provisional_shrinks(self):
        now = datetime(2026, 12, 8, 12, 0, tzinfo=UTC)
        gold_posts = [
            {
                "likes": 200_000 + i * 25_000,
                "comments": 3_000 + i * 450,
                "saves": 32_000 + i * 4_000,
                "shares": 22_000 + i * 3_000,
                "published_at": (now - timedelta(days=5 + i * 3)).isoformat(),
            }
            for i in range(10)
        ]
        gold_videos = [
            {
                "primary_topic": tid,
                "labels_json": f'["{tid}"]',
                "content_format": "talking_head",
                "audio_type": "speech",
                "content_score": 80.0 + (i % 3),
                "value_score": 84.0,
                "quality_grade": "A" if i % 2 == 0 else "B",
            }
            for i, tid in enumerate(
                [
                    "business-business-strategy",
                    "finance-investing",
                    "technology-ai-news",
                    "news-economy",
                    "industry-finance",
                    "business-real-estate",
                    "finance-bonds",
                    "technology-ai-tools",
                    "finance-personal-finance",
                    "technology-data",
                ]
            )
        ]
        gold = evaluate_channel_5_pillars(
            platform="douyin",
            posts=gold_posts,
            followers=5_000_000,
            classified_videos=gold_videos,
            assessment={"commercial_intent": "pure_content"},
            now=now,
        )
        self.assertEqual(gold["tier"], "S")
        self.assertEqual(gold["confidence"], "high")
        self.assertGreaterEqual(gold["account_quality_score"], 78.0)
        self.assertNotIn("scattered_topics", gold["flags"])
        self.assertEqual(gold["metrics"]["dom_macro_share"], 1.0)

        # Zombie follower + dead comments + 2 suspected paid boost posts + 2 old pinned virals
        zombie_posts = [
            {
                "views": 1_800_000,
                "likes": 90_000,
                "comments": 300,
                "saves": 12_000,
                "published_at": (now - timedelta(days=300)).isoformat(),
            },
            {
                "views": 70_000,
                "likes": 90,
                "comments": 0,
                "saves": 8,
                "published_at": (now - timedelta(days=6)).isoformat(),
            },
            {
                "views": 55_000,
                "likes": 65,
                "comments": 0,
                "saves": 6,
                "published_at": (now - timedelta(days=7)).isoformat(),
            },
            *[
                {
                    "views": 1_200,
                    "likes": 70 + i * 5,
                    "comments": 0,
                    "saves": 10,
                    "published_at": (now - timedelta(days=8 + i)).isoformat(),
                }
                for i in range(7)
            ],
        ]
        zombie = evaluate_channel_5_pillars(
            platform="tiktok",
            posts=zombie_posts,
            followers=300_000,
            classified_videos=[
                {
                    "primary_topic": "education-english-learning",
                    "content_format": "talking_head",
                    "audio_type": "speech",
                    "content_score": 78.0,
                    "value_score": 78.0,
                    "quality_grade": "B",
                }
                for _ in range(8)
            ],
            now=now,
        )
        self.assertIn("zombie_follower", zombie["flags"])
        self.assertIn("dead_comments", zombie["flags"])
        self.assertIn("suspected_paid_boost", zombie["flags"])
        self.assertIn(zombie["tier"], {"C", "D"})
        self.assertLess(zombie["account_quality_score"], 55.0)

        # Provisional channel (<4 posts) uses shrinkage & tier P
        prov = score_account_snapshot(
            {
                "platform": "tiktok",
                "followers": 20_000,
                "posts": [
                    {"likes": 500, "comments": 10, "saves": 80, "shares": 20},
                    {"likes": 600, "comments": 12, "saves": 90, "shares": 25},
                ],
            }
        )
        self.assertEqual(prov["confidence"], "provisional")
        self.assertEqual(prov["tier"], "P")

    def test_verified_candidate_scoring_penalizes_zombie_channels(self):
        now = datetime(2026, 12, 8, 12, 0, tzinfo=UTC)
        asmt = {
            "topics": ["technology-ai-tools"],
            "language": ["en"],
            "consistency_score": 85,
            "creator_type": "individual",
            "style_summary": "Practical AI tutorials",
            "commercial_intent": "pure_content",
        }
        good_snap = {
            "platform": "tiktok",
            "followers": 100_000,
            "evidence_depth": "deep_video_sample",
            "posts": [
                {
                    "views": 120_000 + i * 10_000,
                    "likes": 10_000 + i * 1_000,
                    "comments": 200 + i * 25,
                    "collects": 2_500 + i * 300,
                    "published_at": (now - timedelta(days=5 + i)).isoformat(),
                }
                for i in range(8)
            ],
        }
        zombie_snap = {
            "platform": "tiktok",
            "followers": 300_000,
            "evidence_depth": "deep_video_sample",
            "posts": [
                {
                    "views": 65_000,
                    "likes": 80,
                    "comments": 0,
                    "collects": 8,
                    "published_at": (now - timedelta(days=5 + i)).isoformat(),
                }
                for i in range(8)
            ],
        }
        s_good, _ = recommendations.score_verified_candidate(
            constraints={"topic": "AI tools"},
            raw_query="AI tools",
            snapshot=good_snap,
            assessment=asmt,
            taste_profile={},
        )
        s_zombie, _ = recommendations.score_verified_candidate(
            constraints={"topic": "AI tools"},
            raw_query="AI tools",
            snapshot=zombie_snap,
            assessment=asmt,
            taste_profile={},
        )
        self.assertGreater(s_good, s_zombie + 2.0)


class CadenceAndPostMaturityTests(unittest.TestCase):
    def test_cadence_defaults_and_scan_limit_scaling(self):
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("CRAWLER_ACCOUNT_CADENCE_DAYS", None)
            os.environ.pop("CRAWLER_SCAN_LIMIT", None)
            os.environ.pop("CRAWLER_MIN_POST_AGE_HOURS", None)
            self.assertEqual(platform_guard.account_cadence_days(), 14)
            self.assertEqual(platform_guard.default_scan_limit(), 50)
            self.assertEqual(platform_guard.post_min_age_hours(), 120)

        with mock.patch.dict(os.environ, {"CRAWLER_ACCOUNT_CADENCE_DAYS": "7"}, clear=False):
            os.environ.pop("CRAWLER_SCAN_LIMIT", None)
            self.assertEqual(platform_guard.default_scan_limit(), 30)

        with mock.patch.dict(os.environ, {"CRAWLER_MIN_POST_AGE_HOURS": "0"}, clear=False):
            self.assertEqual(platform_guard.post_min_age_hours(), 0)

    def test_filter_new_candidates_defers_under_72h_without_consuming_limit(self):
        now = datetime(2026, 12, 8, 12, 0, tzinfo=UTC)
        fresh_tk_id = _tiktok_snowflake_for(now - timedelta(hours=18))
        mature_tk_id = _tiktok_snowflake_for(now - timedelta(days=5))
        candidates = [
            # Fresh via explicit published_at (24h old) -> deferred
            {
                "url": "https://www.tiktok.com/@demo/video/101",
                "post_id": "101",
                "published_at": (now - timedelta(hours=24)).isoformat(),
            },
            # Fresh inferred from TikTok snowflake post_id (18h old) -> deferred
            {
                "url": f"https://www.tiktok.com/@demo/video/{fresh_tk_id}",
                "post_id": fresh_tk_id,
            },
            # Mature (5 days old, snowflake) -> kept
            {
                "url": f"https://www.tiktok.com/@demo/video/{mature_tk_id}",
                "post_id": mature_tk_id,
            },
            # Mature (10 days old) -> kept (even with limit=2, fresh posts did not eat quota!)
            {
                "url": "https://www.tiktok.com/@demo/video/102",
                "post_id": "102",
                "published_at": (now - timedelta(days=10)).isoformat(),
            },
        ]
        to_crawl, skipped = ingestion.filter_new_candidates(
            "tiktok",
            candidates,
            history_ids=set(),
            limit=2,
            min_post_age_hours=72,
            now=now,
        )
        self.assertEqual(len(to_crawl), 2)
        self.assertEqual({c["post_id"] for c in to_crawl}, {mature_tk_id, "102"})
        self.assertEqual(len(skipped), 2)
        self.assertTrue(all(s["skip_reason"] == "too_fresh" for s in skipped))

        # Single-post direct URL is NEVER blocked by min_post_age_hours
        direct_fresh, direct_skipped = ingestion.filter_new_candidates(
            "tiktok",
            [
                {
                    "url": "https://www.tiktok.com/@demo/video/201",
                    "post_id": "201",
                    "published_at": (now - timedelta(hours=1)).isoformat(),
                    "is_single_post": True,
                }
            ],
            history_ids=set(),
            limit=1,
            min_post_age_hours=72,
            now=now,
        )
        self.assertEqual(len(direct_fresh), 1)
        self.assertEqual(len(direct_skipped), 0)

    def test_dashboard_renders_5_pillar_section_gracefully(self):
        import sys

        runner_root = Path(__file__).resolve().parents[1]
        if str(runner_root / "tools") not in sys.path:
            sys.path.insert(0, str(runner_root / "tools"))
        import dashboard_server
        import dashboard_views

        with tempfile.TemporaryDirectory() as temp:
            wh = dashboard_server.collect_warehouse_profile(Path(temp))
            self.assertIn("channel_scoring", wh)
            html = dashboard_views._render_warehouse_tab(
                {"warehouse": wh, "discovery": {"ok": False}, "supply_demand": []},
                csrf_token="tok",
            )
            self.assertIn("Đánh giá Kênh 5 Trụ cột", html)
            self.assertIn("Red-Flag Audit", html)


if __name__ == "__main__":
    unittest.main()
