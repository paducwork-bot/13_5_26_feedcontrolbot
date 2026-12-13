"""Unit tests for Video Intelligence Engine Phase 1 (auto_v3)."""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from feedcrawler.intelligence.content_assessor import (
    assess_warehouse_videos_v3,
    build_v3_prompts,
    compare_assessment_versions,
    sanitize_v3_assessment,
    set_active_assessment_version,
)
from feedcrawler.intelligence.schemas import (
    ALL_RUBRICS,
    ASSESSMENT_VERSION_V3,
    derive_legacy_music_subtype,
    score_dimensions_with_na,
    select_rubric,
)
from feedcrawler.video_classifier import classify_warehouse_videos, load_taxonomy
from feedcrawler.warehouse import (
    _build_parser,
    connect_db,
    ingest_post,
    transcribe_pending,
    verify_warehouse,
    warehouse_status,
)


class IntelligenceV3SchemaTests(unittest.TestCase):
    def test_all_rubrics_sum_to_100_with_contiguous_anchors(self):
        for rubric in ALL_RUBRICS:
            self.assertEqual(rubric.max_total, 100, f"{rubric.version} must sum to 100")
            for dim in rubric.dimensions:
                self.assertEqual(len(dim.anchors), 5, f"{rubric.version}.{dim.key} needs 5 bands")
                self.assertEqual(dim.anchors[0].min_score, 0)
                self.assertEqual(dim.anchors[-1].max_score, dim.max_score)
                for prev, curr in zip(dim.anchors, dim.anchors[1:], strict=False):
                    self.assertEqual(
                        prev.max_score + 1,
                        curr.min_score,
                        f"Gap/overlap in {rubric.version}.{dim.key}",
                    )

    def test_rubric_routing_separates_audio_type_and_content_format(self):
        self.assertEqual(select_rubric("speech", "talking_head").version, "speech-edu.v3")
        self.assertEqual(select_rubric("speech_with_music", "tutorial").version, "speech-edu.v3")
        self.assertEqual(select_rubric("music_only", "text_overlay").version, "text-info.v3")
        self.assertEqual(select_rubric("speech", "infographic").version, "text-info.v3")
        self.assertEqual(select_rubric("music_only", "performance").version, "perf-ent.v3")
        self.assertEqual(select_rubric("music_only", "visual_montage").version, "perf-ent.v3")
        self.assertEqual(select_rubric("music_only", "cinematic").version, "perf-ent.v3")
        self.assertEqual(select_rubric("silent", "slideshow").version, "silent-slide.v3")
        self.assertEqual(select_rubric("silent", "other").version, "silent-slide.v3")
        self.assertEqual(select_rubric("ambient_only", "other").version, "silent-slide.v3")

        self.assertEqual(
            derive_legacy_music_subtype("music_only", "text_overlay"), "text_overlay_music"
        )
        self.assertEqual(
            derive_legacy_music_subtype("music_only", "performance"), "music_performance"
        )
        self.assertEqual(
            derive_legacy_music_subtype("music_only", "visual_montage"), "visual_montage"
        )
        self.assertIsNone(derive_legacy_music_subtype("speech", "tutorial"))

    def test_na_dimension_exclusion_rescales_without_zero_penalty(self):
        rubric = select_rubric("speech", "tutorial")
        scored = score_dimensions_with_na(
            rubric,
            raw_dimensions={
                "content_clarity": 16,
                "information_value": 16,
                "structure_storytelling": 12,
                "audio_quality": None,
                "visual_presentation": 12,
                "production": 12,
            },
            raw_unassessable=["audio_quality"],
        )
        # 68 / 85 = 80.0 (instead of 68/100 if penalized as 0)
        self.assertEqual(scored["applicable_max"], 85)
        self.assertEqual(scored["raw_sum"], 68)
        self.assertEqual(scored["content_score"], 80)
        self.assertEqual(scored["grade"], "B")
        self.assertEqual(scored["unassessable_dimensions"], ["audio_quality"])
        self.assertNotIn("audio_quality", scored["dimensions"])

    def test_low_rubric_coverage_downgrades_confidence_and_adds_caution(self):
        topics, _ = load_taxonomy()
        manifest = {
            "video_key": "tiktok:cov1",
            "platform": "tiktok",
            "post_id": "cov1",
            "source_status": "complete",
            "audio_gate_status": "transcript_ready",
        }
        raw = {
            "audio_type": "speech",
            "content_format": "talking_head",
            "topics": ["technology-ai-tools"],
            "languages": ["vi"],
            "instruction_language": "vi",
            "dimensions": {
                "content_clarity": 18,
                "information_value": 18,
            },
            "dimension_evidence": {
                "content_clarity": "Lời nói mạch lạc.",
                "information_value": "Kiến thức cụ thể.",
            },
            "unassessable_dimensions": [
                "structure_storytelling",
                "audio_quality",
                "visual_presentation",
                "production",
            ],
            "confidence": "high",
            "cautions": [],
            "reasoning_vi": "Chỉ đánh giá được một phần nội dung.",
            "_meta": {"model": "test-model", "used_vision": False},
        }
        asmt = sanitize_v3_assessment(
            raw,
            manifest=manifest,
            taxonomy_topics=topics,
            frame_records=[],
            script_chars=300,
            has_video_media=True,
        )
        self.assertEqual(asmt["quality"]["rubric_coverage"], 0.4)
        self.assertEqual(asmt["quality"]["content_score"], 90)
        self.assertEqual(asmt["quality"]["confidence"], "medium")
        self.assertTrue(any("40%" in c for c in asmt["cautions"]))

    def test_v3_prompt_contains_all_rubrics_and_anchors(self):
        topics, _ = load_taxonomy()
        sys_prompt, user_prompt = build_v3_prompts(
            manifest={"video_key": "tiktok:1", "platform": "tiktok", "title": "Demo"},
            script_text="Xin chào các bạn.",
            taxonomy_topics=topics,
            has_images=True,
        )
        for rubric in ALL_RUBRICS:
            self.assertIn(f"[{rubric.version}]", sys_prompt)
        self.assertIn("content_format", sys_prompt)
        self.assertIn("unassessable_dimensions", sys_prompt)
        self.assertIn("dimension_evidence", sys_prompt)
        self.assertIn("entertainment/comedy/music/dance/pets/personal-vlog", sys_prompt)
        self.assertIn('DO score "audio_quality"', sys_prompt)
        self.assertIn("Xin chào các bạn.", user_prompt)

    def test_warehouse_cli_defaults_align_with_auto_v3_and_ranking_v2(self):
        parser = _build_parser()
        cl_args = parser.parse_args(["classify"])
        self.assertEqual(cl_args.version, "auto_v3")
        eng_args = parser.parse_args(["score-engagement"])
        self.assertAlmostEqual(eng_args.content_weight, 0.65)
        self.assertAlmostEqual(eng_args.value_weight, 0.15)
        self.assertAlmostEqual(eng_args.engagement_weight, 0.20)


class IntelligenceV3EndToEndTests(unittest.TestCase):
    def test_v3_preserves_v2_supports_shadow_compare_and_rollback(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            wh = base / "warehouse"

            probe_with_audio = {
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
            probe_silent = {
                "ok": True,
                "has_video": True,
                "has_audio": False,
                "video_codec": "h264",
                "audio_codec": None,
                "width": 720,
                "height": 1280,
                "duration_sec": 15.0,
                "subtitle_streams": [],
            }

            # 1) Speech tutorial video
            s1 = base / "tiktok" / "edu" / "101"
            s1.mkdir(parents=True)
            mp4_1 = s1 / "video.mp4"
            mp4_1.write_bytes(b"speech-video-bytes")
            (s1 / "subtitle_01_vi.srt").write_text(
                "1\n00:00:00,000 --> 00:00:04,000\nHôm nay học cách dùng công cụ AI hiệu quả.\n",
                encoding="utf-8",
            )
            with patch("feedcrawler.warehouse.probe_media", return_value=probe_with_audio):
                ingest_post(
                    warehouse_dir=wh,
                    data_dir=base,
                    history_id="tiktok:101",
                    media_files=[mp4_1],
                    staging_dir=s1,
                    extract_audio=False,
                )

            # 2) Music-only text overlay video (song lyric SRT must be stripped)
            s2 = base / "tiktok" / "tips" / "102"
            s2.mkdir(parents=True)
            mp4_2 = s2 / "video.mp4"
            mp4_2.write_bytes(b"music-text-overlay-bytes")
            (s2 / "subtitle_01_pt.srt").write_text(
                "1\n00:00:00,000 --> 00:00:03,000\nLa la la background pop song\n",
                encoding="utf-8",
            )
            with patch("feedcrawler.warehouse.probe_media", return_value=probe_with_audio):
                ingest_post(
                    warehouse_dir=wh,
                    data_dir=base,
                    history_id="tiktok:102",
                    media_files=[mp4_2],
                    staging_dir=s2,
                    extract_audio=False,
                )

            # 3) Silent video (no audio track)
            s3 = base / "tiktok" / "visual" / "103"
            s3.mkdir(parents=True)
            mp4_3 = s3 / "video.mp4"
            mp4_3.write_bytes(b"silent-slide-bytes")
            with patch("feedcrawler.warehouse.probe_media", return_value=probe_silent):
                ingest_post(
                    warehouse_dir=wh,
                    data_dir=base,
                    history_id="tiktok:103",
                    media_files=[mp4_3],
                    staging_dir=s3,
                    extract_audio=False,
                )

            # Step A: Run auto_v2 baseline
            def fake_v2(manifest, _script, _frames, _taxonomy):
                vk = manifest["video_key"]
                if vk == "tiktok:101":
                    return {
                        "audio_type": "speech",
                        "topics": ["technology-ai-tools"],
                        "languages": ["vi"],
                        "instruction_language": "vi",
                        "dimensions": {
                            "content_clarity": 16,
                            "usefulness": 16,
                            "structure": 12,
                            "audio_transcript": 12,
                            "visual_presentation": 12,
                            "production": 12,
                        },
                        "confidence": "high",
                        "reasoning_vi": "v2 speech",
                        "_meta": {"model": "m-v2", "used_vision": True},
                    }
                if vk == "tiktok:102":
                    return {
                        "audio_type": "music_only",
                        "music_subtype": "text_overlay_music",
                        "topics": ["education-english-learning"],
                        "languages": ["pt"],
                        "on_screen_languages": ["vi", "en"],
                        "dimensions": {
                            "visual_message": 16,
                            "visual_presentation": 16,
                            "production": 15,
                            "usefulness": 15,
                        },
                        "confidence": "medium",
                        "reasoning_vi": "v2 music text",
                        "_meta": {"model": "m-v2", "used_vision": True},
                    }
                return {
                    "audio_type": "silent",
                    "topics": ["lifestyle-minimalism"],
                    "on_screen_languages": ["en"],
                    "dimensions": {
                        "content_clarity": 14,
                        "usefulness": 14,
                        "structure": 10,
                        "audio_transcript": 0,  # v2 penalized silent video!
                        "visual_presentation": 12,
                        "production": 11,
                    },
                    "confidence": "medium",
                    "reasoning_vi": "v2 silent",
                    "_meta": {"model": "m-v2", "used_vision": True},
                }

            res_v2 = classify_warehouse_videos(
                warehouse_dir=wh,
                scope="media",
                version="auto_v2",
                concurrency=1,
                extract_frames=False,
                classify_fn=fake_v2,
            )
            self.assertEqual(res_v2["classified"], 3)

            # Step B: Run auto_v3 in SHADOW mode (activate=False)
            def fake_v3(manifest, _script, _frames, _taxonomy):
                vk = manifest["video_key"]
                if vk == "tiktok:101":
                    return {
                        "audio_type": "speech",
                        "content_format": "tutorial",
                        "topics": ["technology-ai-tools"],
                        "languages": ["vi"],
                        "instruction_language": "vi",
                        "dimensions": {
                            "content_clarity": 17,
                            "information_value": 18,
                            "structure_storytelling": 13,
                            "audio_quality": 13,
                            "visual_presentation": 12,
                            "production": 13,
                        },
                        "dimension_evidence": {
                            "content_clarity": "Giải thích từng bước rõ ràng.",
                            "information_value": "Có ví dụ áp dụng trực tiếp.",
                        },
                        "unassessable_dimensions": [],
                        "confidence": "high",
                        "reasoning_vi": "v3 tutorial",
                        "_meta": {"model": "m-v3", "used_vision": True},
                    }
                if vk == "tiktok:102":
                    return {
                        "audio_type": "music_only",
                        "content_format": "text_overlay",
                        "topics": ["education-english-learning"],
                        "languages": ["pt"],  # must be stripped!
                        "instruction_language": "pt",
                        "target_language": "en",
                        "on_screen_languages": ["vi", "en"],
                        "dimensions": {
                            "text_readability": 22,
                            "information_value": 21,
                            "hook_pacing": 16,
                            "visual_presentation": 12,
                            "production": 12,
                        },
                        "dimension_evidence": {
                            "text_readability": "Chữ lớn, tương phản cao.",
                            "information_value": "Tổng hợp mẹo từ vựng dễ nhớ.",
                        },
                        "unassessable_dimensions": [],
                        "confidence": "high",
                        "reasoning_vi": "v3 text overlay",
                        "_meta": {"model": "m-v3", "used_vision": True},
                    }
                return {
                    "audio_type": "silent",
                    "content_format": "slideshow",
                    "topics": ["lifestyle-minimalism"],
                    "on_screen_languages": ["en"],
                    "dimensions": {
                        "visual_quality": 21,
                        "info_or_emotional_value": 19,
                        "composition": 16,
                        "presentation": 12,
                        "overall_experience": 12,
                    },
                    "dimension_evidence": {
                        "visual_quality": "Ảnh sắc nét, màu dịu.",
                    },
                    "unassessable_dimensions": [],
                    "confidence": "high",
                    "reasoning_vi": "v3 silent slideshow",
                    "_meta": {"model": "m-v3", "used_vision": True},
                }

            res_shadow = classify_warehouse_videos(
                warehouse_dir=wh,
                scope="media",
                version="auto_v3",
                activate=False,
                concurrency=1,
                extract_frames=False,
                classify_fn=fake_v3,
            )
            self.assertEqual(res_shadow["classified"], 3)
            self.assertFalse(res_shadow["activate"])

            # Verify shadow mode did NOT switch active_assessment_version away from auto_v2
            with connect_db(wh) as conn:
                r103 = dict(
                    conn.execute(
                        "SELECT * FROM v_video_catalog WHERE video_key = 'tiktok:103'"
                    ).fetchone()
                )
            self.assertEqual(r103["active_assessment_version"], "auto_v2")
            self.assertEqual(r103["quality_score"], 61.0)

            # Both JSON files coexist cleanly
            self.assertTrue((wh / "videos/tiktok/103/assessments/auto_v2.json").is_file())
            self.assertTrue((wh / "videos/tiktok/103/assessments/auto_v3.json").is_file())

            # Step C: Activate auto_v3 via set_active_assessment_version
            sw_v3 = set_active_assessment_version(warehouse_dir=wh, version=ASSESSMENT_VERSION_V3)
            self.assertEqual(sw_v3["switched"], 3)
            self.assertEqual(sw_v3["missing_version"], 0)

            with connect_db(wh) as conn:
                rows = {
                    r["video_key"]: dict(r)
                    for r in conn.execute("SELECT * FROM v_video_catalog").fetchall()
                }
            # 101: speech + tutorial -> 86 (A)
            self.assertEqual(rows["tiktok:101"]["active_assessment_version"], "auto_v3")
            self.assertEqual(rows["tiktok:101"]["content_format"], "tutorial")
            self.assertEqual(rows["tiktok:101"]["content_score"], 86.0)
            self.assertEqual(rows["tiktok:101"]["quality_grade"], "A")
            self.assertEqual(rows["tiktok:101"]["score_basis"], "content_only")

            # 102: music_only + text_overlay -> 83 (B), background lyric language stripped
            self.assertEqual(rows["tiktok:102"]["content_format"], "text_overlay")
            self.assertEqual(rows["tiktok:102"]["music_subtype"], "text_overlay_music")
            self.assertEqual(rows["tiktok:102"]["content_score"], 83.0)
            asmt_102 = json.loads(
                (wh / "videos/tiktok/102/assessments/auto_v3.json").read_text(encoding="utf-8")
            )
            self.assertEqual(asmt_102["rubric_version"], "text-info.v3")
            self.assertEqual(asmt_102["classification"]["languages"], [])
            self.assertEqual(asmt_102["classification"]["target_language"], "en")
            self.assertIn("text_readability", asmt_102["quality"]["dimension_evidence"])

            # 103: silent + slideshow -> 80 (B), no audio_transcript penalty
            self.assertEqual(rows["tiktok:103"]["content_format"], "slideshow")
            self.assertEqual(rows["tiktok:103"]["content_score"], 80.0)
            self.assertEqual(rows["tiktok:103"]["quality_grade"], "B")

            # Step D: Compare auto_v2 vs auto_v3
            cmp_res = compare_assessment_versions(
                warehouse_dir=wh,
                from_version="auto_v2",
                to_version="auto_v3",
            )
            self.assertEqual(cmp_res["compared_count"], 3)
            # Deltas: +6 (80->86), +21 (62->83), +19 (61->80) -> avg +15.33
            self.assertEqual(cmp_res["grade_upgraded"], 3)
            self.assertEqual(cmp_res["grade_downgraded"], 0)
            self.assertIn("text_overlay", cmp_res["by_content_format"])
            self.assertIn("slideshow", cmp_res["by_content_format"])
            self.assertEqual(cmp_res["largest_shifts"][0]["video_key"], "tiktok:102")

            # Step E: Lossless rollback back to auto_v2
            rb = set_active_assessment_version(warehouse_dir=wh, version="auto_v2")
            self.assertEqual(rb["switched"], 3)
            with connect_db(wh) as conn:
                r102_rb = dict(
                    conn.execute(
                        "SELECT * FROM v_video_catalog WHERE video_key = 'tiktok:102'"
                    ).fetchone()
                )
            self.assertEqual(r102_rb["active_assessment_version"], "auto_v2")
            self.assertEqual(r102_rb["quality_score"], 62.0)

            # Warehouse status & sha256 verification stay 100% green
            st = warehouse_status(warehouse_dir=wh)
            self.assertEqual(st["by_assessment_version"].get("auto_v2"), 3)
            self.assertEqual(st["by_assessment_version"].get("auto_v3"), 3)
            self.assertTrue(verify_warehouse(warehouse_dir=wh)["ok"])

            # Re-running v3 without force is idempotent (0 selected)
            res_again = assess_warehouse_videos_v3(
                warehouse_dir=wh,
                scope="media",
                concurrency=1,
                extract_frames=False,
                classify_fn=fake_v3,
            )
            self.assertEqual(res_again["selected"], 0)

    def test_empty_asr_transitions_to_no_speech_detected_and_unblocks_v3(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            wh = base / "warehouse"
            probe_with_audio = {
                "ok": True,
                "has_video": True,
                "has_audio": True,
                "video_codec": "h264",
                "audio_codec": "aac",
                "width": 720,
                "height": 1280,
                "duration_sec": 15.0,
                "subtitle_streams": [],
            }
            s1 = base / "tiktok" / "inst" / "201"
            s1.mkdir(parents=True)
            mp4 = s1 / "video.mp4"
            mp4.write_bytes(b"instrumental-video-bytes")
            with patch("feedcrawler.warehouse.probe_media", return_value=probe_with_audio):
                ingest_post(
                    warehouse_dir=wh,
                    data_dir=base,
                    history_id="tiktok:201",
                    media_files=[mp4],
                    staging_dir=s1,
                    extract_audio=False,
                )

            with connect_db(wh) as conn:
                before = dict(
                    conn.execute("SELECT * FROM videos WHERE video_key = 'tiktok:201'").fetchone()
                )
            self.assertEqual(before["audio_gate_status"], "pending_audio_transcript")

            # Simulate Whisper finding zero speech on pure instrumental/ambient audio
            tr1 = transcribe_pending(
                warehouse_dir=wh,
                transcribe_fn=lambda _p, _m: {"text": "", "segments": [], "language": None},
            )
            self.assertEqual(tr1["transcribed"], 1)

            with connect_db(wh) as conn:
                after_tr = dict(
                    conn.execute("SELECT * FROM videos WHERE video_key = 'tiktok:201'").fetchone()
                )
            self.assertEqual(after_tr["audio_gate_status"], "no_speech_detected")
            self.assertEqual(after_tr["classification_status"], "ready_for_classification")

            # Second transcribe_pending run must NOT re-queue it (no infinite ASR loop)
            def _fail_if_called(_p, _m):
                raise AssertionError("should not run")

            tr2 = transcribe_pending(
                warehouse_dir=wh,
                transcribe_fn=_fail_if_called,
            )
            self.assertEqual(tr2["transcribed"], 0)

            # auto_v3 classification now selects and classifies it cleanly as classified_auto
            def fake_inst_v3(_manifest, _script, _frames, _tax, _ocr=""):
                return {
                    "audio_type": "music_only",
                    "content_format": "visual_montage",
                    "topics": ["creative-photography"],
                    "languages": [],
                    "dimensions": {
                        "visual_appeal": 20,
                        "hook_engagement_potential": 15,
                        "energy_expression": 15,
                        "editing_production": 16,
                        "replay_value": 12,
                    },
                    "dimension_evidence": {"visual_appeal": "Clean framing."},
                    "unassessable_dimensions": [],
                    "confidence": "high",
                    "reasoning": "Instrumental montage.",
                    "_meta": {"model": "test-v3", "used_vision": True},
                }

            res_v3 = assess_warehouse_videos_v3(
                warehouse_dir=wh,
                scope="ready",
                concurrency=1,
                extract_frames=False,
                classify_fn=fake_inst_v3,
            )
            self.assertEqual(res_v3["classified"], 1)
            with connect_db(wh) as conn:
                final_row = dict(
                    conn.execute("SELECT * FROM videos WHERE video_key = 'tiktok:201'").fetchone()
                )
            self.assertEqual(final_row["classification_status"], "classified_auto")
            self.assertEqual(final_row["content_score"], 78.0)
            self.assertTrue(verify_warehouse(warehouse_dir=wh)["ok"])


if __name__ == "__main__":
    unittest.main()
