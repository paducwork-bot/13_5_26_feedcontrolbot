"""Unit tests for Video Intelligence Engine Phase 2 (Adaptive Sampling/OCR, Engagement, Ranking)."""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from feedcrawler.intelligence.content_assessor import assess_warehouse_videos_v3
from feedcrawler.intelligence.engagement import (
    backfill_tiktok_published_at,
    build_cohort_priors,
    compute_video_age,
    decode_tiktok_snowflake_published_at,
    evaluate_video_engagement,
    score_warehouse_engagement,
)
from feedcrawler.intelligence.evidence import (
    EVIDENCE_VERSION_ADAPTIVE_OCR,
    collect_adaptive_evidence,
    deduplicate_ocr_frames,
    parse_scene_timestamps_from_ffmpeg_stderr,
    plan_timeline_timestamps,
)
from feedcrawler.intelligence.ranking import compute_selection_score
from feedcrawler.warehouse import (
    connect_db,
    ingest_post,
    verify_warehouse,
)


class AdaptiveEvidenceAndOCRTests(unittest.TestCase):
    def test_parse_scene_timestamps_enforces_spacing_and_bounds(self):
        stderr = (
            "[Parsed_showinfo_1] n:0 pts_time:0.50 pos:100\n"
            "[Parsed_showinfo_1] n:1 pts_time:0.90 pos:200\n"
            "[Parsed_showinfo_1] n:2 pts_time:3.25 pos:300\n"
            "[Parsed_showinfo_1] n:3 pts_time:7.80 pos:400\n"
            "[Parsed_showinfo_1] n:4 pts_time:40.00 pos:500\n"
        )
        ts = parse_scene_timestamps_from_ffmpeg_stderr(
            stderr, duration_sec=20.0, min_gap_sec=1.0, max_scenes=5
        )
        self.assertEqual(ts, [0.5, 3.25, 7.8])

    def test_plan_timeline_timestamps_combines_hook_scenes_and_uniform_fill(self):
        pts = plan_timeline_timestamps(30.0, target_count=6, scene_timestamps=[5.0, 14.5])
        self.assertEqual(len(pts), 6)
        times = [t for _, t in pts]
        self.assertEqual(times, sorted(times))
        self.assertIn(5.0, times)
        self.assertIn(14.5, times)

    def test_deduplicate_ocr_frames_merges_and_upgrades_text(self):
        merged = deduplicate_ocr_frames(
            [
                ("f01", ["5 mẹo học tiếng Anh", "x", "Học từ vựng mỗi ngày"]),
                ("f02", ["5 mẹo học tiếng Anh", "Học từ vựng mỗi ngày hiệu quả", "学习"]),
                ("f03", ["5 mẹo học tiếng Anh!", "Tóm tắt cuối bài"]),
            ]
        )
        lines = merged["deduped_lines"]
        self.assertEqual(len(lines), 4)
        self.assertEqual(lines[0], "5 mẹo học tiếng Anh")
        self.assertEqual(lines[1], "Học từ vựng mỗi ngày hiệu quả")
        self.assertEqual(lines[2], "学习")
        self.assertEqual(lines[3], "Tóm tắt cuối bài")

    def test_collect_adaptive_evidence_routes_profiles_and_writes_ocr(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            bundle = root / "videos" / "tiktok" / "t1"
            (bundle / "media").mkdir(parents=True)
            vfile = bundle / "media" / "video.mp4"
            vfile.write_bytes(b"fake-mp4")

            manifest = {
                "video_key": "tiktok:t1",
                "platform": "tiktok",
                "post_id": "t1",
                "bundle_relpath": "videos/tiktok/t1",
                "media_probe": {"duration_sec": 25.0},
                "assets": [{"role": "video", "relpath": "videos/tiktok/t1/media/video.mp4"}],
            }

            def fake_extract(_video_path, frames_dir, points):
                frames_dir.mkdir(parents=True, exist_ok=True)
                out = []
                for label, ts in points:
                    fp = frames_dir / f"{label}.jpg"
                    fp.write_bytes(b"fake-jpg")
                    out.append({"label": label, "time_seconds": ts, "path": fp})
                return out

            def fake_ocr_text_heavy(paths):
                return {
                    str(p): [f"Mẹo số {i + 1}: học tiếng Anh nhanh"] for i, p in enumerate(paths)
                }

            scene_calls = []

            def fake_scenes(_vpath, _dur):
                scene_calls.append(True)
                return [3.0, 6.5, 11.0, 16.0, 21.0]

            with patch(
                "feedcrawler.intelligence.evidence.extract_frames_at_points",
                side_effect=fake_extract,
            ):
                # 1) No transcript + dense OCR -> text_heavy (10 sampled, 6 vision, ocr.txt written)
                ev_text = collect_adaptive_evidence(
                    root,
                    bundle,
                    manifest,
                    script_text="",
                    extract_frames=True,
                    enable_ocr=True,
                    ocr_fn=fake_ocr_text_heavy,
                    scene_fn=fake_scenes,
                )
                self.assertEqual(ev_text["evidence_version"], EVIDENCE_VERSION_ADAPTIVE_OCR)
                self.assertEqual(ev_text["evidence_profile"], "text_heavy")
                self.assertEqual(ev_text["sampled_frame_count"], 10)
                self.assertEqual(len(ev_text["vision_frame_paths"]), 6)
                self.assertEqual(ev_text["scene_count"], 5)
                self.assertGreater(ev_text["ocr_chars"], 50)
                self.assertTrue((bundle / "transcripts" / "ocr.txt").is_file())

                # 2) No transcript + empty OCR -> motion_visual (8 sampled, 8 vision)
                ev_motion = collect_adaptive_evidence(
                    root,
                    bundle,
                    manifest,
                    script_text="",
                    extract_frames=True,
                    enable_ocr=True,
                    ocr_fn=lambda _paths: {},
                    scene_fn=fake_scenes,
                )
                self.assertEqual(ev_motion["evidence_profile"], "motion_visual")
                self.assertEqual(ev_motion["sampled_frame_count"], 8)
                self.assertEqual(len(ev_motion["vision_frame_paths"]), 8)

                # 3) Rich transcript + empty OCR -> speech_talking_head (5 sampled, skips scenes)
                prev_calls = len(scene_calls)
                ev_speech = collect_adaptive_evidence(
                    root,
                    bundle,
                    manifest,
                    script_text=(
                        "Đây là một đoạn lời thoại đầy đủ hơn bốn mươi ký tự "
                        "về cách sử dụng công cụ AI."
                    ),
                    extract_frames=True,
                    enable_ocr=True,
                    ocr_fn=lambda _paths: {},
                    scene_fn=fake_scenes,
                )
                self.assertEqual(ev_speech["evidence_profile"], "speech_talking_head")
                self.assertEqual(ev_speech["sampled_frame_count"], 5)
                self.assertEqual(len(scene_calls), prev_calls)

    def test_collect_adaptive_evidence_never_collides_probe_and_final_frames(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            bundle = root / "videos" / "youtube" / "vid900"
            (bundle / "media").mkdir(parents=True)
            (bundle / "media" / "video.mp4").write_bytes(b"fake-long-mp4")

            manifest = {
                "video_key": "youtube:vid900",
                "platform": "youtube",
                "post_id": "vid900",
                "bundle_relpath": "videos/youtube/vid900",
                "media_probe": {"duration_sec": 900.0},
                "assets": [{"role": "video", "relpath": "videos/youtube/vid900/media/video.mp4"}],
            }

            # Mirror real extract_frames_at_points skip-if-exists behavior with unique payloads
            def realistic_extract(_video_path, frames_dir, points):
                frames_dir.mkdir(parents=True, exist_ok=True)
                out = []
                for label, ts in points:
                    fp = frames_dir / f"{label}.jpg"
                    if not (fp.is_file() and fp.stat().st_size > 0):
                        fp.write_bytes(f"frame@{ts:.2f}".encode())
                    out.append({"label": label, "time_seconds": ts, "path": fp})
                return out

            ocr_calls: list[int] = []

            def fake_ocr(paths):
                ocr_calls.append(len(paths))
                return {str(p): [] for p in paths}

            with patch(
                "feedcrawler.intelligence.evidence.extract_frames_at_points",
                side_effect=realistic_extract,
            ):
                ev = collect_adaptive_evidence(
                    root,
                    bundle,
                    manifest,
                    script_text=(
                        "Đây là một bài giảng dài hơn bốn mươi ký tự để kích hoạt "
                        "chế độ speech_talking_head 5 frame."
                    ),
                    extract_frames=True,
                    enable_ocr=True,
                    ocr_fn=fake_ocr,
                )

            self.assertEqual(ev["evidence_profile"], "speech_talking_head")
            self.assertEqual(ev["sampled_frame_count"], 5)
            frames_dir = bundle / "assessments" / "frames_adaptive"
            # No leftover .probe-* temp dirs and exact 5 distinct files matching their timestamps
            self.assertEqual([d for d in frames_dir.iterdir() if d.is_dir()], [])
            payloads = []
            for rec in ev["all_frame_records"]:
                fp = root / rec["relpath"]
                content = fp.read_bytes().decode("utf-8")
                self.assertEqual(content, f"frame@{rec['time_seconds']:.2f}")
                payloads.append(content)
            self.assertEqual(len(payloads), len(set(payloads)))
            # Step 1 probed 3 timestamps (hook + 2 points); Step 3 reused matching timestamps
            self.assertEqual(ocr_calls[0], 3)
            self.assertLess(ocr_calls[1], 5)


class EngagementAndRankingTests(unittest.TestCase):
    def test_video_age_buckets_and_tiktok_snowflake_decode(self):
        h1, b1 = compute_video_age("2026-11-30T00:00:00Z", "2026-11-30T12:00:00Z")
        self.assertEqual(h1, 12.0)
        self.assertEqual(b1, "0_24h")

        h2, b2 = compute_video_age("2026-11-26T00:00:00Z", "2026-11-30T00:00:00Z")
        self.assertEqual(h2, 96.0)
        self.assertEqual(b2, "1_7d")

        h3, b3 = compute_video_age("2026-10-01T00:00:00Z", "2026-11-30T00:00:00Z")
        self.assertGreater(h3, 168.0)
        self.assertEqual(b3, "gt_7d")

        h4, b4 = compute_video_age(None, "2026-11-30T00:00:00Z")
        self.assertIsNone(h4)
        self.assertEqual(b4, "unknown")

        decoded = decode_tiktok_snowflake_published_at("7462730283964566791")
        self.assertEqual(decoded, "2025-01-22T13:24:55Z")
        self.assertIsNone(decode_tiktok_snowflake_published_at("abc123"))
        self.assertIsNone(decode_tiktok_snowflake_published_at("12345"))

    def test_views_is_denominator_only_and_bayesian_smoothing_prevents_small_sample_inflation(self):
        priors = build_cohort_priors([])  # uses defaults cleanly

        # Video A: 100k views, 5% like rate (5,000 likes)
        eng_a = evaluate_video_engagement(
            {
                "platform": "tiktok",
                "views": 100_000,
                "likes": 5_000,
                "saves": 1_500,
                "shares": 600,
                "comments": 200,
                "published_at": "2026-11-20T00:00:00Z",
                "metrics_updated_at": "2026-11-30T00:00:00Z",
            },
            priors,
        )
        # Video B: 10k views, 10% like rate + 2x higher save/share/comment rates
        eng_b = evaluate_video_engagement(
            {
                "platform": "tiktok",
                "views": 10_000,
                "likes": 1_000,
                "saves": 300,
                "shares": 120,
                "comments": 40,
                "published_at": "2026-11-20T00:00:00Z",
                "metrics_updated_at": "2026-11-30T00:00:00Z",
            },
            priors,
        )
        # Higher engagement rate beats raw view count!
        self.assertGreater(eng_b["engagement_score"], eng_a["engagement_score"])
        self.assertEqual(eng_a["engagement_confidence"], "high")
        self.assertEqual(eng_b["engagement_confidence"], "high")

        # Video C: tiny sample (30 views, 5 saves = 16.7% raw save rate)
        # must NOT beat a solid 10k-view high performer!
        eng_tiny = evaluate_video_engagement(
            {
                "platform": "tiktok",
                "views": 30,
                "likes": 6,
                "saves": 5,
                "shares": 2,
                "comments": 1,
                "published_at": "2026-11-29T12:00:00Z",
                "metrics_updated_at": "2026-11-30T00:00:00Z",
            },
            priors,
        )
        eng_solid = evaluate_video_engagement(
            {
                "platform": "tiktok",
                "views": 10_000,
                "likes": 1_500,
                "saves": 1_000,
                "shares": 300,
                "comments": 100,
                "published_at": "2026-11-29T12:00:00Z",
                "metrics_updated_at": "2026-11-30T00:00:00Z",
            },
            priors,
        )
        self.assertEqual(eng_tiny["engagement_confidence"], "low")
        self.assertLess(eng_tiny["engagement_score"], eng_solid["engagement_score"])

    def test_youtube_missing_saves_shares_not_penalized_and_missing_views_returns_none(self):
        priors = build_cohort_priors([])
        eng_yt = evaluate_video_engagement(
            {
                "platform": "youtube",
                "views": 5_000,
                "likes": 400,
                "saves": None,
                "shares": None,
                "comments": 20,
                "published_at": "2026-11-20T00:00:00Z",
                "metrics_updated_at": "2026-11-30T00:00:00Z",
            },
            priors,
        )
        self.assertEqual(eng_yt["metrics_coverage"], 1.0)
        self.assertEqual(eng_yt["engagement_confidence"], "high")
        self.assertIsNotNone(eng_yt["engagement_score"])
        self.assertGreater(eng_yt["engagement_score"], 65.0)

        eng_missing = evaluate_video_engagement(
            {"platform": "bilibili", "views": None, "likes": None},
            priors,
        )
        self.assertIsNone(eng_missing["engagement_score"])
        self.assertEqual(eng_missing["engagement_confidence"], "none")
        self.assertEqual(eng_missing["metrics_coverage"], 0.0)

    def test_douyin_viewless_engagement_uses_like_ratios_and_cohort_priors(self):
        # Build empirical Douyin viewless cohort priors (views is always None/0 on Douyin)
        cohort_rows = [
            {
                "platform": "douyin",
                "views": None,
                "likes": 10_000,
                "saves": 800,
                "comments": 120,
                "shares": 1_000,
                "published_at": "2026-11-10T00:00:00Z",
                "metrics_updated_at": "2026-12-01T00:00:00Z",
            }
            for _ in range(6)
        ]
        priors = build_cohort_priors(cohort_rows)
        self.assertIn(("douyin", "gt_7d", "save_to_like"), priors)
        self.assertIn(("douyin", "gt_7d", "comment_to_like"), priors)
        self.assertIn(("douyin", "gt_7d", "share_to_like"), priors)
        self.assertIn(("douyin", "gt_7d", "like_scale"), priors)
        self.assertAlmostEqual(priors[("douyin", "gt_7d", "save_to_like")], 0.08, places=4)
        self.assertAlmostEqual(priors[("douyin", "gt_7d", "like_scale")], 10_000.0, places=2)

        # High-value niche Douyin video (3K likes, 30% save/like, 3% comment/like, 15% share/like)
        eng_high_value = evaluate_video_engagement(
            {
                "platform": "douyin",
                "views": None,
                "likes": 3_000,
                "saves": 900,
                "comments": 90,
                "shares": 450,
                "published_at": "2026-11-10T00:00:00Z",
                "metrics_updated_at": "2026-12-01T00:00:00Z",
            },
            priors,
        )
        # Shallow high-like Douyin video (50K likes, 2% save/like, 0.2% comment/like, 2% share/like)
        eng_shallow = evaluate_video_engagement(
            {
                "platform": "douyin",
                "views": 0,
                "likes": 50_000,
                "saves": 1_000,
                "comments": 100,
                "shares": 1_000,
                "published_at": "2026-11-10T00:00:00Z",
                "metrics_updated_at": "2026-12-01T00:00:00Z",
            },
            priors,
        )
        self.assertEqual(eng_high_value["engagement_basis"], "likes_viewless")
        self.assertEqual(eng_high_value["metrics_coverage"], 1.0)
        self.assertEqual(eng_high_value["engagement_confidence"], "high")
        self.assertEqual(eng_shallow["engagement_basis"], "likes_viewless")
        self.assertGreater(eng_high_value["engagement_score"], eng_shallow["engagement_score"])
        self.assertGreater(eng_high_value["engagement_score"], 65.0)
        self.assertLess(eng_shallow["engagement_score"], 40.0)

        # Tiny sample Douyin video must not beat solid high-value video due to Bayesian smoothing
        eng_tiny = evaluate_video_engagement(
            {
                "platform": "douyin",
                "views": None,
                "likes": 15,
                "saves": 8,
                "comments": 3,
                "shares": 4,
                "published_at": "2026-11-10T00:00:00Z",
                "metrics_updated_at": "2026-12-01T00:00:00Z",
            },
            priors,
        )
        self.assertEqual(eng_tiny["engagement_confidence"], "low")
        self.assertLess(eng_tiny["engagement_score"], eng_high_value["engagement_score"])

        # Missing or zero likes returns None gracefully
        eng_zero = evaluate_video_engagement(
            {
                "platform": "douyin",
                "views": None,
                "likes": 0,
                "saves": 0,
                "comments": 0,
                "shares": 0,
            },
            priors,
        )
        self.assertIsNone(eng_zero["engagement_score"])
        self.assertEqual(eng_zero["engagement_confidence"], "none")
        self.assertEqual(eng_zero["engagement_basis"], "none")

        # If a Douyin row happens to have positive views, standard views basis is still used
        eng_with_views = evaluate_video_engagement(
            {
                "platform": "douyin",
                "views": 20_000,
                "likes": 2_000,
                "saves": 400,
                "comments": 80,
                "shares": 200,
                "published_at": "2026-11-10T00:00:00Z",
                "metrics_updated_at": "2026-12-01T00:00:00Z",
            },
            priors,
        )
        self.assertEqual(eng_with_views["engagement_basis"], "views")
        self.assertIsNotNone(eng_with_views["engagement_score"])

    def test_disharmony_ads_gate_requires_comments_present_like_channel_baseline(self):
        priors = build_cohort_priors([])
        # Explicit 0 comments + collapsed like/view on 50K views -> flagged & capped at 35
        eng_ads = evaluate_video_engagement(
            {
                "platform": "tiktok",
                "views": 50_000,
                "likes": 80,
                "saves": 500,
                "shares": 200,
                "comments": 0,
                "published_at": "2026-11-20T00:00:00Z",
                "metrics_updated_at": "2026-12-01T00:00:00Z",
            },
            priors,
        )
        self.assertIn("disharmony_ads_suspect", eng_ads["flags"])
        self.assertLessEqual(eng_ads["engagement_score"], 35.0)

        # Disabled/missing comments (None) must NOT trigger disharmony ads suspect
        eng_missing_comments = evaluate_video_engagement(
            {
                "platform": "tiktok",
                "views": 50_000,
                "likes": 80,
                "saves": 500,
                "shares": 200,
                "comments": None,
                "published_at": "2026-11-20T00:00:00Z",
                "metrics_updated_at": "2026-12-01T00:00:00Z",
            },
            priors,
        )
        self.assertNotIn("disharmony_ads_suspect", eng_missing_comments["flags"])

    def test_ranking_engine_blend_attenuation_and_zero_penalty_on_missing_metrics(self):
        # Missing engagement -> 100% content, no penalty
        r_none = compute_selection_score(82, None, "none")
        self.assertEqual(r_none["selection_score"], 82.0)
        self.assertEqual(r_none["score_basis"], "content_only")
        self.assertEqual(r_none["content_grade"], "B")

        # High confidence -> exact 85/15
        r_high = compute_selection_score(80, 100, "high")
        self.assertEqual(r_high["selection_score"], 83.0)
        self.assertEqual(r_high["score_basis"], "content_plus_engagement")
        self.assertEqual(r_high["effective_engagement_weight"], 0.15)
        self.assertEqual(r_high["content_grade"], "B")  # grade remains anchored to content_score!

        # Low confidence -> attenuated to 7.5% engagement weight
        r_low = compute_selection_score(80, 100, "low")
        self.assertEqual(r_low["effective_engagement_weight"], 0.075)
        self.assertEqual(r_low["selection_score"], 81.5)


class Phase2EndToEndWarehouseTests(unittest.TestCase):
    def test_backfill_published_at_score_engagement_and_v3_ocr_preserve_checksums(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            wh = base / "warehouse"

            probe = {
                "ok": True,
                "has_video": True,
                "has_audio": True,
                "video_codec": "h264",
                "audio_codec": "aac",
                "width": 720,
                "height": 1280,
                "duration_sec": 20.0,
                "subtitle_streams": [],
            }

            # 1) TikTok with 64-bit snowflake post_id, missing published_at, full metrics
            tk_dir = base / "tiktok" / "creator" / "7462730283964566791"
            tk_dir.mkdir(parents=True)
            tk_mp4 = tk_dir / "video.mp4"
            tk_mp4.write_bytes(b"tiktok-video-bytes")
            (tk_dir / "subtitle_01_vi.srt").write_text(
                "1\n00:00:00,000 --> 00:00:03,000\n"
                "Hướng dẫn dùng AI tự động hóa công việc hằng ngày.\n",
                encoding="utf-8",
            )
            (tk_dir / "metadata.txt").write_text(
                "Title: TikTok AI\nViews: 50000\nLikes: 6000\n"
                "Saves: 1500\nComments: 150\nShares: 500\n",
                encoding="utf-8",
            )
            (tk_dir / "crawl_status.json").write_text(
                json.dumps(
                    {
                        "platform": "tiktok",
                        "post_id": "7462730283964566791",
                        "updated_at": "2026-12-01T06:00:00Z",
                    }
                ),
                encoding="utf-8",
            )
            with patch("feedcrawler.warehouse.probe_media", return_value=probe):
                ingest_post(
                    warehouse_dir=wh,
                    data_dir=base,
                    history_id="tiktok:7462730283964566791",
                    media_files=[tk_mp4],
                    staging_dir=tk_dir,
                    extract_audio=False,
                )

            # 2) Bilibili with NO metrics
            bl_dir = base / "bilibili" / "up" / "BV1test"
            bl_dir.mkdir(parents=True)
            bl_mp4 = bl_dir / "video.mp4"
            bl_mp4.write_bytes(b"bili-video-bytes")
            (bl_dir / "subtitle_01_zh.srt").write_text(
                "1\n00:00:00,000 --> 00:00:03,000\n今天学习一个高效的英语表达技巧。\n",
                encoding="utf-8",
            )
            with patch("feedcrawler.warehouse.probe_media", return_value=probe):
                ingest_post(
                    warehouse_dir=wh,
                    data_dir=base,
                    history_id="bilibili:BV1test",
                    media_files=[bl_mp4],
                    staging_dir=bl_dir,
                    extract_audio=False,
                )

            # Step 1: Backfill TikTok published_at from snowflake ID
            bf = backfill_tiktok_published_at(warehouse_dir=wh)
            self.assertEqual(bf["backfilled"], 1)

            # Step 2: Classify with auto_v3 + OCR hook
            captured_ocr: dict[str, str] = {}

            def fake_extract(_vpath, frames_dir, points):
                frames_dir.mkdir(parents=True, exist_ok=True)
                out = []
                for label, ts in points:
                    fp = frames_dir / f"{label}.jpg"
                    fp.write_bytes(b"jpg-bytes")
                    out.append({"label": label, "time_seconds": ts, "path": fp})
                return out

            def fake_v3(manifest, _script, _frames, _taxonomy, ocr_text=""):
                captured_ocr[manifest["video_key"]] = ocr_text
                return {
                    "audio_type": "speech",
                    "content_format": "tutorial",
                    "topics": ["technology-ai-tools"],
                    "languages": ["vi"],
                    "instruction_language": "vi",
                    "dimensions": {
                        "content_clarity": 16,
                        "information_value": 16,
                        "structure_storytelling": 12,
                        "audio_quality": 12,
                        "visual_presentation": 12,
                        "production": 12,
                    },
                    "dimension_evidence": {"content_clarity": "Rõ ràng."},
                    "unassessable_dimensions": [],
                    "confidence": "high",
                    "reasoning_vi": "Tốt.",
                    "_meta": {"model": "test-v3", "used_vision": True},
                }

            with patch(
                "feedcrawler.intelligence.evidence.extract_frames_at_points",
                side_effect=fake_extract,
            ):
                res_v3 = assess_warehouse_videos_v3(
                    warehouse_dir=wh,
                    scope="ready",
                    concurrency=1,
                    extract_frames=True,
                    enable_ocr=True,
                    classify_fn=fake_v3,
                    ocr_fn=lambda paths: {str(p): ["AI Workflow Guide 2026"] for p in paths},
                    scene_fn=lambda _p, _d: [4.0, 10.0],
                )
            self.assertEqual(res_v3["classified"], 2)
            self.assertIn("AI Workflow Guide 2026", captured_ocr["tiktok:7462730283964566791"])

            # Step 3: Score engagement (0 LLM tokens)
            eng_stats = score_warehouse_engagement(warehouse_dir=wh)
            self.assertEqual(eng_stats["scored_with_engagement"], 1)
            self.assertEqual(eng_stats["content_only"], 1)

            with connect_db(wh) as conn:
                tk = dict(
                    conn.execute(
                        "SELECT * FROM v_video_catalog "
                        "WHERE video_key = 'tiktok:7462730283964566791'"
                    ).fetchone()
                )
                bl = dict(
                    conn.execute(
                        "SELECT * FROM v_video_catalog WHERE video_key = 'bilibili:BV1test'"
                    ).fetchone()
                )

            self.assertEqual(tk["published_at"], "2025-01-22T13:24:55Z")
            self.assertEqual(tk["content_score"], 80.0)
            self.assertEqual(tk["quality_grade"], "B")
            self.assertEqual(tk["engagement_confidence"], "high")
            self.assertEqual(tk["metrics_coverage"], 1.0)
            self.assertEqual(tk["score_basis"], "content_plus_engagement")
            self.assertIsNotNone(tk["engagement_score"])
            self.assertNotEqual(tk["selection_score"], tk["content_score"])

            # Bilibili missing metrics -> zero penalty, stays content_only
            self.assertEqual(bl["content_score"], 80.0)
            self.assertIsNone(bl["engagement_score"])
            self.assertEqual(bl["engagement_confidence"], "none")
            self.assertEqual(bl["selection_score"], 80.0)
            self.assertEqual(bl["score_basis"], "content_only")

            # Every asset (including ocr.txt & adaptive frames) passes sha256 checksum verification!
            self.assertTrue(verify_warehouse(warehouse_dir=wh)["ok"])

    def test_douyin_viewless_warehouse_rescore_persists_engagement_and_selection_score(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            wh = base / "warehouse"
            probe = {
                "ok": True,
                "has_video": True,
                "has_audio": True,
                "video_codec": "h264",
                "audio_codec": "aac",
                "width": 720,
                "height": 1280,
                "duration_sec": 30.0,
                "subtitle_streams": [],
            }
            dy_dir = base / "douyin" / "creator" / "7462730283964566888"
            dy_dir.mkdir(parents=True)
            dy_mp4 = dy_dir / "video.mp4"
            dy_mp4.write_bytes(b"douyin-video-bytes")
            (dy_dir / "subtitle_01_zh.srt").write_text(
                "1\n00:00:00,000 --> 00:00:03,000\n今天分享一个非常实用的人形机器人分析。\n",
                encoding="utf-8",
            )
            (dy_dir / "metadata.txt").write_text(
                "Title: Douyin AI\nPublished at: 2026-11-15T00:00:00Z\n"
                "Views: \nLikes: 10000\nSaves: 3000\nComments: 300\nShares: 1500\n",
                encoding="utf-8",
            )
            (dy_dir / "crawl_status.json").write_text(
                json.dumps(
                    {
                        "platform": "douyin",
                        "post_id": "7462730283964566888",
                        "updated_at": "2026-12-01T06:00:00Z",
                    }
                ),
                encoding="utf-8",
            )
            with patch("feedcrawler.warehouse.probe_media", return_value=probe):
                ingest_post(
                    warehouse_dir=wh,
                    data_dir=base,
                    history_id="douyin:7462730283964566888",
                    media_files=[dy_mp4],
                    staging_dir=dy_dir,
                    extract_audio=False,
                )

            def fake_v3(_manifest, _script, _frames, _taxonomy, ocr_text=""):
                del ocr_text
                return {
                    "audio_type": "speech",
                    "content_format": "talking_head",
                    "topics": ["technology-ai-news"],
                    "languages": ["zh"],
                    "dimensions": {
                        "content_clarity": 16,
                        "information_value": 16,
                        "structure_storytelling": 12,
                        "audio_quality": 12,
                        "visual_presentation": 12,
                        "production": 12,
                    },
                    "dimension_evidence": {"content_clarity": "Clear."},
                    "unassessable_dimensions": [],
                    "confidence": "high",
                    "reasoning": "Good.",
                    "_meta": {"model": "test-v3", "used_vision": False},
                }

            res_v3 = assess_warehouse_videos_v3(
                warehouse_dir=wh,
                scope="ready",
                concurrency=1,
                extract_frames=False,
                enable_ocr=False,
                classify_fn=fake_v3,
            )
            self.assertEqual(res_v3["classified"], 1)

            eng_stats = score_warehouse_engagement(warehouse_dir=wh)
            self.assertEqual(eng_stats["scored_with_engagement"], 1)
            self.assertEqual(eng_stats["by_basis"].get("likes_viewless"), 1)

            with connect_db(wh) as conn:
                dy = dict(
                    conn.execute(
                        "SELECT * FROM v_video_catalog "
                        "WHERE video_key = 'douyin:7462730283964566888'"
                    ).fetchone()
                )
            self.assertIsNone(dy["views"])
            self.assertIsNotNone(dy["engagement_score"])
            self.assertGreater(dy["engagement_score"], 65.0)
            self.assertEqual(dy["engagement_confidence"], "high")
            self.assertEqual(dy["metrics_coverage"], 1.0)
            self.assertEqual(dy["score_basis"], "content_plus_engagement")
            self.assertNotEqual(dy["selection_score"], dy["content_score"])
            self.assertTrue(verify_warehouse(warehouse_dir=wh)["ok"])

    def test_telegram_caption_model2_shows_selection_content_and_engagement(self):
        from feedcrawler.video_classifier import load_taxonomy
        from feedcrawler.warehouse_publisher import format_warehouse_caption

        topics, _ = load_taxonomy()
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            base_row = {
                "platform": "tiktok",
                "primary_topic": "technology-ai-tools",
                "labels_json": json.dumps(["technology-ai-tools"]),
                "audio_type": "speech",
                "instruction_language": "vi",
                "target_language": "en",
                "quality_grade": "A",
                "quality_score": 89.0,
                "content_score": 89.0,
                "engagement_score": 73.05,
                "selection_score": 86.61,
                "views": 468000,
                "likes": 57700,
                "saves": 12241,
                "published_at": "2026-11-30T08:00:00Z",
                "title": "Demo AI",
            }
            cap_full = format_warehouse_caption(base_row, {"assessments": []}, topics, root)
            self.assertIn("<b>[A · 87]</b> (Content 89 · Eng 73)", cap_full)

            row_content_only = dict(base_row, engagement_score=None, selection_score=89.0)
            cap_only = format_warehouse_caption(row_content_only, {"assessments": []}, topics, root)
            self.assertIn("<b>[A · 89]</b> (Content 89)", cap_only)
            self.assertNotIn("Eng ", cap_only)

            row_unscored = dict(
                base_row,
                quality_grade=None,
                quality_score=None,
                content_score=None,
                engagement_score=None,
                selection_score=None,
            )
            cap_unscored = format_warehouse_caption(row_unscored, {"assessments": []}, topics, root)
            self.assertIn("<b>[? · -]</b>", cap_unscored)
            self.assertNotIn("(Content", cap_unscored)


if __name__ == "__main__":
    unittest.main()
