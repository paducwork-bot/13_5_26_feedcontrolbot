from __future__ import annotations

import json
import shutil
import tempfile
import unittest
from datetime import UTC
from pathlib import Path
from unittest.mock import patch

from feedcrawler.archive import restore, retain_delivery, verify_archive
from feedcrawler.video_classifier import (
    classify_warehouse_videos,
    grade_from_score,
    sample_script_excerpt,
)
from feedcrawler.warehouse import (
    backfill_metrics,
    connect_db,
    ingest_post,
    migrate_legacy_data,
    restore_video,
    retain_delivery_to_warehouse,
    subtitle_to_script_text,
    transcribe_pending,
    verify_warehouse,
    warehouse_status,
)


class WarehouseTests(unittest.TestCase):
    def test_subtitle_to_script_text_strips_vtt_headers_and_duplicates(self):
        vtt = (
            "WEBVTT\nKind: captions\nLanguage: en\n\n"
            "00:00:00.000 --> 00:00:02.000\nHello <c>world</c>\n\n"
            "00:00:02.000 --> 00:00:04.000\nHello world\nHow are you?\n"
        )
        self.assertEqual(subtitle_to_script_text(vtt), "Hello world\nHow are you?")

    def test_ingest_move_root_verify_corrupt_and_restore(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            staging = base / "tiktok" / "demo_acc" / "123456"
            staging.mkdir(parents=True)
            video = staging / "video.mp4"
            video.write_bytes(b"fake-mp4-bytes-for-unit-test")
            (staging / "content.txt").write_text("Demo caption #ai\n", encoding="utf-8")
            (staging / "metadata.txt").write_text(
                "Title: Demo Video\nAuthor: demo_acc\nVideo URL: https://www.tiktok.com/@demo_acc/video/123456\n",
                encoding="utf-8",
            )
            (staging / "subtitle_01_vi.srt").write_text(
                "1\n00:00:00,000 --> 00:00:02,000\nXin chào Anh Đức\n",
                encoding="utf-8",
            )

            wh = base / "warehouse"
            manifest = ingest_post(
                warehouse_dir=wh,
                data_dir=base,
                history_id="tiktok:123456",
                media_files=[video],
                staging_dir=staging,
                telegram_message_ids=[901],
                extract_audio=False,
            )
            self.assertEqual(manifest["video_key"], "tiktok:123456")
            self.assertEqual(manifest["title"], "Demo Video")
            script_path = wh / "videos" / "tiktok" / "123456" / "transcripts" / "script.txt"
            self.assertTrue(script_path.is_file())
            self.assertEqual(script_path.read_text(encoding="utf-8").strip(), "Xin chào Anh Đức")

            # Verify portability: move entire warehouse folder to a new directory!
            moved_wh = base / "moved_warehouse_location"
            shutil.move(str(wh), str(moved_wh))
            report = verify_warehouse(warehouse_dir=moved_wh)
            self.assertTrue(report["ok"], report)
            self.assertGreaterEqual(report["checked_assets"], 5)

            # Restore succeeds after directory move
            restored = restore_video("tiktok:123456", base / "restored_out", warehouse_dir=moved_wh)
            self.assertEqual(len(restored), 1)
            self.assertEqual(restored[0].read_bytes(), video.read_bytes())

            # Detect corruption
            target_video = moved_wh / "videos" / "tiktok" / "123456" / "media" / "video.mp4"
            target_video.write_bytes(b"tampered")
            corrupt_report = verify_warehouse(warehouse_dir=moved_wh)
            self.assertFalse(corrupt_report["ok"])
            self.assertEqual(corrupt_report["errors"][0]["status"], "corrupt")

    def test_migrate_repairs_stale_archive_path_and_moves_verified(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            arch = base / "_archive"
            rec_dir = arch / "records"
            rec_dir.mkdir(parents=True)

            payload = b"archived-video-bytes-123"
            sha = checksum_bytes(payload)
            blob = arch / sha[:2] / f"{sha}.mp4"
            blob.parent.mkdir(parents=True)
            blob.write_bytes(payload)

            # Simulate stale moved-repo absolute path!
            (rec_dir / "legacy.json").write_text(
                json.dumps(
                    {
                        "sha256": sha,
                        "size_bytes": len(payload),
                        "path": "/nonexistent/old/repo/_archive/" + sha[:2] + f"/{sha}.mp4",
                        "history_id": "youtube:abc123",
                        "profile_url": "https://www.youtube.com/@demo",
                        "telegram_message_ids": [788, 789],
                        "telegram_fidelity": "unverified",
                    }
                ),
                encoding="utf-8",
            )

            staging = base / "youtube" / "demo" / "abc123"
            staging.mkdir(parents=True)
            (staging / "video.en.vtt").write_text(
                "WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nTest subtitle\n",
                encoding="utf-8",
            )
            (staging / "metadata.txt").write_text("Title: Legacy YouTube\n", encoding="utf-8")

            wh = base / "warehouse"
            stats = migrate_legacy_data(
                data_dir=base, warehouse_dir=wh, move=True, extract_audio=False
            )
            self.assertEqual(stats["archive_records_migrated"], 1)
            self.assertEqual(stats["archive_stale_paths_repaired"], 1)
            self.assertEqual(stats["errors"], [])
            # Legacy blob and record removed after verified move
            self.assertFalse(blob.exists())
            self.assertFalse((rec_dir / "legacy.json").exists())
            # Warehouse has media, subtitle, script, metadata and passes verify
            self.assertTrue(verify_warehouse(warehouse_dir=wh)["ok"])
            st = warehouse_status(warehouse_dir=wh)
            self.assertEqual(st["total_posts"], 1)
            self.assertEqual(st["with_transcript"], 1)
            self.assertEqual(st["with_telegram_replica"], 1)

    def test_transcribe_pending_updates_audio_gate_and_script(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            wh = base / "warehouse"
            video = base / "clip.mp4"
            video.write_bytes(b"dummy-video")
            fake_probe = {
                "ok": True,
                "has_video": True,
                "has_audio": True,
                "video_codec": "h264",
                "audio_codec": "aac",
                "width": 720,
                "height": 1280,
                "duration_sec": 12.5,
                "subtitle_streams": [],
            }
            with patch("feedcrawler.warehouse.probe_media", return_value=fake_probe):
                ingest_post(
                    warehouse_dir=wh,
                    data_dir=base,
                    history_id="tiktok:999",
                    media_files=[video],
                    extract_audio=False,
                )

            st_before = warehouse_status(warehouse_dir=wh)
            self.assertEqual(st_before["by_audio_gate"].get("pending_audio_transcript"), 1)

            def fake_asr(_audio_path: Path, _model: str) -> dict:
                return {
                    "language": "vi",
                    "text": "Đây là bản ghi âm thử nghiệm.",
                    "segments": [
                        {"start": 0.0, "end": 2.5, "text": "Đây là bản ghi âm thử nghiệm."}
                    ],
                }

            tr_res = transcribe_pending(warehouse_dir=wh, transcribe_fn=fake_asr)
            self.assertEqual(tr_res["transcribed"], 1)
            self.assertEqual(tr_res["failed"], [])

            st_after = warehouse_status(warehouse_dir=wh)
            self.assertEqual(st_after["by_audio_gate"].get("transcript_ready"), 1)
            self.assertEqual(st_after["by_classification"].get("ready_for_classification"), 1)
            self.assertEqual(st_after["with_transcript"], 1)
            self.assertTrue(verify_warehouse(warehouse_dir=wh)["ok"])

    def test_retain_delivery_to_warehouse_and_legacy_archive_relpath(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            post_dir = base / "tiktok" / "creator" / "555"
            post_dir.mkdir(parents=True)
            mp4 = post_dir / "video.mp4"
            mp4.write_bytes(b"delivery-media-bytes")
            (post_dir / "subtitle_01_en.srt").write_text(
                "1\n00:00:00,000 --> 00:00:01,000\nDelivered line\n", encoding="utf-8"
            )
            result = {
                "sent": [
                    {
                        "video_id": "tiktok:555",
                        "platform": "tiktok",
                        "profile_url": "https://www.tiktok.com/@creator",
                        "media_paths": [str(mp4)],
                        "telegram_message_ids": [42],
                    }
                ]
            }
            wh = base / "warehouse"
            retained = retain_delivery_to_warehouse(
                result, data_dir=base, warehouse_dir=wh, extract_audio=False
            )
            self.assertEqual(len(retained), 1)
            self.assertTrue(
                (wh / "videos" / "tiktok" / "555" / "transcripts" / "script.txt").is_file()
            )
            self.assertTrue(verify_warehouse(warehouse_dir=wh)["ok"])

            # Verify archive.py relative-path portability when moved
            arch1 = base / "arch1"
            with patch.dict("os.environ", {"MEDIA_ARCHIVE_DIR": str(arch1)}):
                retain_delivery(result, base)
            arch2 = base / "arch2"
            shutil.move(str(arch1), str(arch2))
            self.assertEqual(verify_archive(arch2), [])
            rec = next((arch2 / "records").glob("*.json"))
            restore(rec, base / "restored_legacy.mp4")
            self.assertEqual((base / "restored_legacy.mp4").read_bytes(), mp4.read_bytes())

    def test_video_classifier_validates_taxonomy_blocks_audio_gate_and_persists(self):
        self.assertEqual(grade_from_score(90), "A")
        self.assertEqual(grade_from_score(75), "B")
        self.assertEqual(grade_from_score(60), "C")
        self.assertEqual(grade_from_score(40), "D")
        long_text = "A" * 5000 + "B" * 5000 + "C" * 5000
        excerpt = sample_script_excerpt(long_text, max_chars=900)
        self.assertIn("middle excerpt", excerpt)
        self.assertLessEqual(len(excerpt), 920)

        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            wh = base / "warehouse"
            staging = base / "tiktok" / "demo" / "777"
            staging.mkdir(parents=True)
            mp4 = staging / "video.mp4"
            mp4.write_bytes(b"fake-video-bytes")
            (staging / "subtitle_01_vi.srt").write_text(
                "1\n00:00:00,000 --> 00:00:03,000\nHướng dẫn dùng công cụ AI tạo video tự động\n",
                encoding="utf-8",
            )
            fake_probe = {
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
            with patch("feedcrawler.warehouse.probe_media", return_value=fake_probe):
                ingest_post(
                    warehouse_dir=wh,
                    data_dir=base,
                    history_id="tiktok:777",
                    media_files=[mp4],
                    staging_dir=staging,
                    extract_audio=False,
                )

            def fake_llm(_manifest, _script, _frames, _taxonomy):
                return {
                    "audio_type": "speech",
                    "music_subtype": None,
                    "topics": [
                        "technology-ai-tools",
                        "invalid-made-up-topic",
                        "technology-automation",
                    ],
                    "format_tags": ["tutorial", "product_demo"],
                    "languages": ["vi", "en"],
                    "instruction_language": "vi",
                    "target_language": "en",
                    "on_screen_languages": ["vi", "en"],
                    "summary_vi": "Video hướng dẫn dùng công cụ AI tự động hóa.",
                    "visual_observation": "Presenter showing AI UI.",
                    "content_structure": {
                        "hook": "Hứa hẹn tự động hóa",
                        "development": "Demo",
                        "close": "CTA",
                    },
                    "dimensions": {
                        "content_clarity": 18,
                        "usefulness": 17,
                        "structure": 12,
                        "audio_transcript": 13,
                        "visual_presentation": 12,
                        "production": 13,
                    },
                    "confidence": "high",
                    "cautions": [],
                    "reasoning_vi": "Nội dung rõ ràng, thực tế.",
                    "_meta": {"model": "test-model", "used_vision": False},
                }

            res = classify_warehouse_videos(
                warehouse_dir=wh,
                scope="ready",
                concurrency=1,
                extract_frames=False,
                classify_fn=fake_llm,
            )
            self.assertEqual(res["classified"], 1)
            self.assertEqual(res["failed"], [])

            st = warehouse_status(warehouse_dir=wh)
            self.assertEqual(st["by_classification"].get("classified_auto"), 1)
            self.assertEqual(st["by_grade"].get("A"), 1)
            self.assertEqual(st["top_topics"].get("technology-ai-tools"), 1)
            self.assertEqual(st["speech_videos_count"], 1)
            self.assertEqual(st["music_only_videos_count"], 0)
            self.assertEqual(st["by_language_pair"].get("vi->en"), 1)
            # Invalid topic was filtered out
            asmt_file = wh / "videos" / "tiktok" / "777" / "assessments" / "auto_v2.json"
            asmt = json.loads(asmt_file.read_text(encoding="utf-8"))
            self.assertEqual(
                asmt["classification"]["labels"], ["technology-ai-tools", "technology-automation"]
            )
            self.assertEqual(asmt["classification"]["languages"], ["vi", "en"])
            self.assertEqual(asmt["classification"]["instruction_language"], "vi")
            self.assertEqual(asmt["classification"]["target_language"], "en")
            self.assertEqual(asmt["quality"]["score"], 85)
            self.assertEqual(asmt["quality"]["grade"], "A")
            # Re-running without --force is idempotent (0 selected)
            res2 = classify_warehouse_videos(
                warehouse_dir=wh,
                scope="ready",
                concurrency=1,
                extract_frames=False,
                classify_fn=fake_llm,
            )
            self.assertEqual(res2["selected"], 0)
            self.assertTrue(verify_warehouse(warehouse_dir=wh)["ok"])

            # Verify music_only separation drops background lyric language & uses music-rubric.v1
            staging_music = base / "tiktok" / "dancer" / "888"
            staging_music.mkdir(parents=True)
            mp4_m = staging_music / "video.mp4"
            mp4_m.write_bytes(b"fake-dance-video-bytes")
            (staging_music / "subtitle_01_pt.srt").write_text(
                "1\n00:00:00,000 --> 00:00:03,000\nBum bum bum Portuguese lyrics\n",
                encoding="utf-8",
            )
            with patch("feedcrawler.warehouse.probe_media", return_value=fake_probe):
                ingest_post(
                    warehouse_dir=wh,
                    data_dir=base,
                    history_id="tiktok:888",
                    media_files=[mp4_m],
                    staging_dir=staging_music,
                    extract_audio=False,
                )

            def fake_music_llm(_manifest, _script, _frames, _taxonomy):
                return {
                    "audio_type": "music_only",
                    "music_subtype": "music_performance",
                    "topics": ["entertainment-dance"],
                    "format_tags": ["dance_performance"],
                    "languages": ["pt"],  # Must be stripped for music_only!
                    "instruction_language": "pt",
                    "target_language": None,
                    "on_screen_languages": [],
                    "summary_vi": "Clip nhảy trên nền nhạc Funk Brazil.",
                    "visual_observation": "Two people dancing at night.",
                    "content_structure": {"hook": "Dance", "development": "Dance", "close": "Pose"},
                    "dimensions": {
                        "visual_message": 18,
                        "visual_presentation": 20,
                        "production": 19,
                        "usefulness": 15,
                    },
                    "confidence": "high",
                    "cautions": [],
                    "reasoning_vi": "Clip nhảy giải trí thuần nhạc.",
                    "_meta": {"model": "test-model", "used_vision": True},
                }

            res_m = classify_warehouse_videos(
                warehouse_dir=wh,
                video_keys=["tiktok:888"],
                concurrency=1,
                extract_frames=False,
                classify_fn=fake_music_llm,
            )
            self.assertEqual(res_m["classified"], 1)
            st_after = warehouse_status(warehouse_dir=wh)
            self.assertEqual(st_after["music_only_videos_count"], 1)
            self.assertEqual(st_after["by_music_subtype"].get("music_performance"), 1)
            asmt_m = json.loads(
                (wh / "videos" / "tiktok" / "888" / "assessments" / "auto_v2.json").read_text(
                    encoding="utf-8"
                )
            )
            self.assertEqual(asmt_m["audio_type"], "music_only")
            self.assertEqual(asmt_m["classification"]["languages"], [])
            self.assertIsNone(asmt_m["classification"]["video_language"])
            self.assertEqual(asmt_m["quality"]["rubric_version"], "music-rubric.v1")
            self.assertEqual(asmt_m["quality"]["score"], 72)
            self.assertEqual(asmt_m["quality"]["grade"], "B")
            self.assertTrue(verify_warehouse(warehouse_dir=wh)["ok"])

    def test_metrics_snapshots_catalog_view_and_crawler_writers(self):
        from datetime import datetime
        from types import SimpleNamespace

        from feedcrawler.platforms.direct_api import write_metadata
        from feedcrawler.platforms.youtube import build_metadata, write_metadata_file

        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            wh = base / "warehouse"

            # 1. Verify direct_api.write_metadata includes Published at + stats
            tk_dir = base / "tiktok" / "creator" / "111"
            tk_dir.mkdir(parents=True)
            (tk_dir / "video.mp4").write_bytes(b"tk-bytes")
            content = SimpleNamespace(
                title="Test TikTok",
                description="Test desc",
                content_id="111",
                web_url="https://www.tiktok.com/@creator/video/111",
                created_at=datetime(2026, 11, 30, 8, 0, 0, tzinfo=UTC),
                author=SimpleNamespace(nickname="Creator"),
                stats=SimpleNamespace(
                    play_count=1000,
                    digg_count=150,
                    comment_count=12,
                    share_count=30,
                    collect_count=45,
                ),
            )
            write_metadata(tk_dir, "https://www.tiktok.com/@creator", content)
            (tk_dir / "crawl_status.json").write_text(
                json.dumps(
                    {"platform": "tiktok", "post_id": "111", "updated_at": "2026-12-01T06:00:00"}
                ),
                encoding="utf-8",
            )
            ingest_post(
                warehouse_dir=wh,
                data_dir=base,
                history_id="tiktok:111",
                media_files=[tk_dir / "video.mp4"],
                staging_dir=tk_dir,
                extract_audio=False,
            )

            # 2. Verify youtube metadata writers include Views/Likes/Comments/Published at
            yt_dir = base / "youtube" / "chan" / "abc123"
            yt_dir.mkdir(parents=True)
            (yt_dir / "video.mp4").write_bytes(b"yt-bytes")
            yt_meta = build_metadata(
                "https://www.youtube.com/@chan",
                "https://www.youtube.com/@chan/videos",
                {
                    "id": "abc123",
                    "title": "Test YT",
                    "channel": "Chan",
                    "upload_date": "20261128",
                    "view_count": 2000,
                    "like_count": 200,
                    "comment_count": 15,
                },
                "https://www.youtube.com/watch?v=abc123",
            )
            write_metadata_file(str(yt_dir), yt_meta)
            ingest_post(
                warehouse_dir=wh,
                data_dir=base,
                history_id="youtube:abc123",
                media_files=[yt_dir / "video.mp4"],
                staging_dir=yt_dir,
                extract_audio=False,
            )

            # 3. Verify v_video_catalog & video_metrics_snapshots & backfill_metrics idempotency
            with connect_db(wh) as conn:
                tk_row = dict(
                    conn.execute(
                        "SELECT * FROM v_video_catalog WHERE video_key = 'tiktok:111'"
                    ).fetchone()
                )
                yt_row = dict(
                    conn.execute(
                        "SELECT * FROM v_video_catalog WHERE video_key = 'youtube:abc123'"
                    ).fetchone()
                )
                snap_count = conn.execute(
                    "SELECT COUNT(*) FROM video_metrics_snapshots"
                ).fetchone()[0]

            self.assertEqual(tk_row["views"], 1000)
            self.assertEqual(tk_row["likes"], 150)
            self.assertEqual(tk_row["saves"], 45)
            self.assertEqual(tk_row["comments"], 12)
            self.assertEqual(tk_row["shares"], 30)
            self.assertEqual(tk_row["save_rate_pct"], 4.5)
            self.assertEqual(tk_row["like_rate_pct"], 15.0)
            self.assertEqual(tk_row["published_at"], "2026-11-30T08:00:00Z")
            self.assertEqual(tk_row["metrics_updated_at"], "2026-12-01T06:00:00")

            self.assertEqual(yt_row["views"], 2000)
            self.assertEqual(yt_row["likes"], 200)
            self.assertEqual(yt_row["comments"], 15)
            self.assertEqual(yt_row["published_at"], "2026-11-28")
            self.assertEqual(snap_count, 2)

            bf = backfill_metrics(warehouse_dir=wh)
            self.assertEqual(bf["bundles_with_metrics"], 2)
            self.assertEqual(warehouse_status(warehouse_dir=wh)["with_metrics"], 2)
            self.assertTrue(verify_warehouse(warehouse_dir=wh)["ok"])

    def test_warehouse_publisher_caption_and_topic_routing(self):
        from feedcrawler.video_classifier import load_taxonomy
        from feedcrawler.warehouse_publisher import (
            format_compact_number,
            format_warehouse_caption,
            resolve_big_topic_and_thread,
        )

        topics, _ = load_taxonomy()
        self.assertEqual(format_compact_number(3400000), "3.4M")
        self.assertEqual(format_compact_number(12000), "12K")
        self.assertEqual(format_compact_number(215), "215")

        big, tid = resolve_big_topic_and_thread("education-english-learning", topics)
        self.assertEqual(big, "Education and languages")
        self.assertEqual(tid, 711)

        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            row = {
                "platform": "tiktok",
                "primary_topic": "education-english-learning",
                "labels_json": json.dumps(
                    ["education-english-learning", "education-pronunciation"]
                ),
                "audio_type": "speech",
                "instruction_language": "vi",
                "target_language": "en",
                "quality_grade": "A",
                "quality_score": 89,
                "views": 3400000,
                "likes": 168100,
                "saves": 39257,
                "comments": 215,
                "shares": 20200,
                "duration_sec": 72,
                "post_url": "https://www.tiktok.com/@demo/video/1",
                "account_handle": "demo",
                "profile_url": "https://www.tiktok.com/@demo",
                "published_at": "2026-11-30T08:00:00Z",
                "title": "Demo title",
            }
            caption = format_warehouse_caption(row, {"assessments": []}, topics, root)
            self.assertIn("<b>[A · 89]</b>", caption)
            self.assertIn("<code>vi→en</code>", caption)
            self.assertIn("#education_english_learning", caption)
            self.assertIn("👁 3.4M", caption)
            self.assertIn("🔖 39.3K", caption)
            self.assertIn("📅 2026-11-30", caption)
            self.assertLessEqual(len(caption), 1000)

            music_row = dict(
                row,
                audio_type="music_only",
                music_subtype="music_performance",
                on_screen_languages_json="[]",
            )
            music_caption = format_warehouse_caption(music_row, {"assessments": []}, topics, root)
            self.assertIn("🎵 dance/music", music_caption)

    def test_album_music_sidecar_retained_verified_restored_and_staging_cleaned(self):
        from feedcrawler.delivery import cleanup_delivered_media

        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            staging = base / "tiktok" / "demo_acc" / "7100000000000000002"
            staging.mkdir(parents=True)
            img1 = staging / "image-01.jpeg"
            img2 = staging / "image-02.jpeg"
            music = staging / "music.mp3"
            img1.write_bytes(b"fake-jpg-1")
            img2.write_bytes(b"fake-jpg-2")
            music.write_bytes(b"fake-mp3-audio-bytes")
            (staging / "metadata.txt").write_text(
                "Title: Photo Carousel\nAuthor: demo_acc\n"
                "Media Kind: photo_carousel\n"
                "Video URL: https://www.tiktok.com/@demo_acc/photo/7100000000000000002\n",
                encoding="utf-8",
            )
            (staging / "content.txt").write_text("Swipe photos with bgm\n", encoding="utf-8")

            delivery_result = {
                "sent": [
                    {
                        "video_id": "tiktok:7100000000000000002",
                        "platform": "tiktok",
                        "profile_url": "https://www.tiktok.com/@demo_acc",
                        "post_url": "https://www.tiktok.com/@demo_acc/photo/7100000000000000002",
                        "telegram_message_ids": [501, 502],
                        "media_paths": [str(img1), str(img2)],
                        "output_dir": str(staging),
                    }
                ],
                "failed": [],
            }

            def fake_probe(path: Path):
                if path.suffix.lower() == ".mp3":
                    return {
                        "ok": True,
                        "has_video": False,
                        "has_audio": True,
                        "video_codec": None,
                        "audio_codec": "mp3",
                        "width": None,
                        "height": None,
                        "duration_sec": 21.4,
                        "subtitle_streams": [],
                    }
                return {
                    "ok": True,
                    "has_video": False,
                    "has_audio": False,
                    "video_codec": "mjpeg",
                    "audio_codec": None,
                    "width": 1080,
                    "height": 1440,
                    "duration_sec": None,
                    "subtitle_streams": [],
                }

            wh = base / "warehouse"
            with patch("feedcrawler.warehouse.probe_media", side_effect=fake_probe):
                retained = retain_delivery_to_warehouse(
                    delivery_result, data_dir=base, warehouse_dir=wh
                )
                # Idempotent re-ingest must not duplicate the audio asset.
                retain_delivery_to_warehouse(delivery_result, data_dir=base, warehouse_dir=wh)

            self.assertEqual(len(retained), 1)
            audio_target = wh / "videos" / "tiktok" / "7100000000000000002" / "audio" / "audio.mp3"
            self.assertTrue(audio_target.is_file())
            self.assertEqual(audio_target.read_bytes(), b"fake-mp3-audio-bytes")

            with connect_db(wh) as conn:
                row = conn.execute(
                    "SELECT has_video, has_audio_stream, has_extracted_audio, audio_codec, "
                    "duration_sec, width, height FROM videos WHERE video_key = ?",
                    ("tiktok:7100000000000000002",),
                ).fetchone()
                audio_rows = conn.execute(
                    "SELECT role, media_type, relpath FROM assets "
                    "WHERE video_key = ? AND role = 'audio'",
                    ("tiktok:7100000000000000002",),
                ).fetchall()
            self.assertEqual(row["has_video"], 0)
            self.assertEqual(row["has_audio_stream"], 1)
            self.assertEqual(row["has_extracted_audio"], 1)
            self.assertEqual(row["audio_codec"], "mp3")
            self.assertAlmostEqual(row["duration_sec"], 21.4, places=1)
            self.assertEqual(row["width"], 1080)
            self.assertEqual(row["height"], 1440)
            self.assertEqual(len(audio_rows), 1)
            self.assertEqual(audio_rows[0]["media_type"], "audio/mpeg")

            self.assertTrue(verify_warehouse(warehouse_dir=wh)["ok"])

            restored = restore_video(
                "tiktok:7100000000000000002", base / "restored_album", warehouse_dir=wh
            )
            self.assertEqual(
                sorted(p.name for p in restored), ["audio.mp3", "image_01.jpeg", "image_02.jpeg"]
            )

            # Cleanup deletes staging images and staging music.mp3, never touching warehouse!
            cleanup = cleanup_delivered_media(delivery_result, data_dir=base)
            self.assertEqual(cleanup["deleted_media_files"], 3)
            self.assertFalse(img1.exists())
            self.assertFalse(img2.exists())
            self.assertFalse(music.exists())
            self.assertTrue(audio_target.is_file())
            self.assertTrue(verify_warehouse(warehouse_dir=wh)["ok"])

    def test_mixed_live_photo_carousel_preserves_slide_pairing_and_restores_all(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            staging = base / "tiktok" / "live_creator" / "7200000000000000009"
            staging.mkdir(parents=True)
            img1 = staging / "image-01.jpeg"
            live1 = staging / "image-01.mp4"
            img2 = staging / "image-02.jpeg"
            img3 = staging / "image-03.jpeg"
            live3 = staging / "image-03.mp4"
            music = staging / "music.mp3"
            img1.write_bytes(b"still-1")
            live1.write_bytes(b"motion-1")
            img2.write_bytes(b"still-2")
            img3.write_bytes(b"still-3")
            live3.write_bytes(b"motion-3")
            music.write_bytes(b"bgm-bytes")
            (staging / "metadata.txt").write_text(
                "Title: Mixed Live Album\nAuthor: live_creator\n"
                "Video URL: https://www.tiktok.com/@live_creator/photo/7200000000000000009\n",
                encoding="utf-8",
            )

            fake_probe = {
                "ok": True,
                "has_video": False,
                "has_audio": False,
                "video_codec": "mjpeg",
                "audio_codec": None,
                "width": 1080,
                "height": 1920,
                "duration_sec": None,
                "subtitle_streams": [],
            }
            wh = base / "warehouse"
            with patch("feedcrawler.warehouse.probe_media", return_value=fake_probe):
                manifest = ingest_post(
                    warehouse_dir=wh,
                    data_dir=base,
                    history_id="tiktok:7200000000000000009",
                    media_files=[img1, live1, img2, img3, live3],
                    staging_dir=staging,
                    extract_audio=False,
                )

            assets = manifest["assets"]
            live_assets = sorted(a["relpath"] for a in assets if a["role"] == "live_video")
            image_assets = sorted(a["relpath"] for a in assets if a["role"] == "image")
            video_assets = [a for a in assets if a["role"] == "video"]
            self.assertEqual(video_assets, [])
            self.assertEqual(
                [Path(p).name for p in image_assets],
                ["image_01.jpeg", "image_02.jpeg", "image_03.jpeg"],
            )
            # Slide 1 & 3 retain exact 01/03 indices even though Slide 2 is still-only
            self.assertEqual(
                [Path(p).name for p in live_assets],
                ["image_01.mp4", "image_03.mp4"],
            )
            self.assertTrue(verify_warehouse(warehouse_dir=wh)["ok"])

            restored = restore_video(
                "tiktok:7200000000000000009", base / "restored_live", warehouse_dir=wh
            )
            restored_names = sorted(p.name for p in restored)
            for expected_name in (
                "image_01.jpeg",
                "image_01.mp4",
                "image_02.jpeg",
                "image_03.jpeg",
                "image_03.mp4",
            ):
                self.assertIn(expected_name, restored_names)

    def test_ingest_and_repair_translated_subtitles_prefer_original_track(self) -> None:
        from feedcrawler.warehouse import repair_translated_subtitles

        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            wh = base / "warehouse"
            fake_probe = {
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

            # Case 1: Fresh ingest WITH metadata/subtitles.json where translated vi is longer & 01
            staging1 = base / "staging1"
            staging1.mkdir()
            vid1 = staging1 / "video.mp4"
            vid1.write_bytes(b"fake-video-1")
            (staging1 / "subtitle_01_vi.vtt").write_text(
                "WEBVTT\n\n00:00:00.000 --> 00:00:01.000\n"
                "Đây là bản dịch tiếng Việt dài hơn rất nhiều, \n\n"
                "00:00:01.000 --> 00:00:02.000\nso với câu gốc tiếng Anh.\n",
                encoding="utf-8",
            )
            (staging1 / "subtitle_02_en.vtt").write_text(
                "WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nOriginal English line.\n",
                encoding="utf-8",
            )
            (staging1 / "subtitles.json").write_text(
                json.dumps(
                    {
                        "status": "downloaded",
                        "track_count": 2,
                        "tracks": [
                            {
                                "language": "vi",
                                "source": "translated",
                                "status": "downloaded",
                                "files": ["subtitle_01_vi.vtt"],
                            },
                            {
                                "language": "en",
                                "source": "automatic",
                                "status": "downloaded",
                                "files": ["subtitle_02_en.vtt"],
                            },
                        ],
                    }
                ),
                encoding="utf-8",
            )

            with patch("feedcrawler.warehouse.probe_media", return_value=fake_probe):
                m1 = ingest_post(
                    warehouse_dir=wh,
                    data_dir=base,
                    history_id="tiktok:7900000000000000001",
                    media_files=[vid1],
                    staging_dir=staging1,
                    extract_audio=False,
                )

            tr_by_name = {Path(t["relpath"]).name: t for t in m1["transcripts"]}
            self.assertEqual(tr_by_name["subtitle_01_vi.vtt"]["source"], "platform_translated")
            self.assertEqual(tr_by_name["subtitle_02_en.vtt"]["source"], "platform_automatic")
            self.assertIsNone(tr_by_name["subtitle_01_vi.vtt"]["script_relpath"])
            self.assertIsNotNone(tr_by_name["subtitle_02_en.vtt"]["script_relpath"])
            script1 = (wh / m1["bundle_relpath"] / "transcripts" / "script.txt").read_text(
                encoding="utf-8"
            )
            self.assertEqual(script1.strip(), "Original English line.")

            # Case 2: Legacy bundle WITHOUT subtitles.json, poisoned script & video_language='vi'
            staging2 = base / "staging2"
            staging2.mkdir()
            vid2 = staging2 / "video.mp4"
            vid2.write_bytes(b"fake-video-2")
            (staging2 / "subtitle_01_vi.vtt").write_text(
                "WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nSự thật là, \n\n"
                "00:00:01.000 --> 00:00:02.000\nbạn càng biết rõ ai đó.\n",
                encoding="utf-8",
            )
            (staging2 / "subtitle_02_en.vtt").write_text(
                "WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nThe truth is you know someone.\n",
                encoding="utf-8",
            )
            with patch("feedcrawler.warehouse.probe_media", return_value=fake_probe):
                m2 = ingest_post(
                    warehouse_dir=wh,
                    data_dir=base,
                    history_id="tiktok:7900000000000000002",
                    media_files=[vid2],
                    staging_dir=staging2,
                    extract_audio=False,
                )

            # Simulate legacy poisoned manifest + assessment before repair
            b2 = wh / m2["bundle_relpath"]
            asmt_rel = f"{m2['bundle_relpath']}/assessments/auto_v3.json"
            asmt_path = wh / asmt_rel
            asmt_path.parent.mkdir(parents=True, exist_ok=True)
            asmt_doc = {
                "schema_version": 3,
                "version": "auto_v3",
                "audio_type": "speech",
                "classification": {
                    "status": "classified_auto",
                    "video_language": "vi",
                    "languages": ["vi"],
                    "instruction_language": "vi",
                    "target_language": None,
                    "on_screen_languages": ["en"],
                },
            }
            asmt_bytes = (json.dumps(asmt_doc, indent=2) + "\n").encode("utf-8")
            asmt_path.write_bytes(asmt_bytes)
            mf2 = json.loads((b2 / "manifest.json").read_text(encoding="utf-8"))
            for t in mf2["transcripts"]:
                t["source"] = "platform_automatic"
                if Path(t["relpath"]).name == "subtitle_01_vi.vtt":
                    t["script_relpath"] = f"{m2['bundle_relpath']}/transcripts/script.txt"
                else:
                    t["script_relpath"] = None
            mf2["video_language"] = "vi"
            mf2["languages"] = ["vi"]
            mf2["active_assessment_version"] = "auto_v3"
            mf2["assessments"] = [
                {
                    "version": "auto_v3",
                    "status": "classified_auto",
                    "audio_type": "speech",
                    "video_language": "vi",
                    "languages": ["vi"],
                    "instruction_language": "vi",
                    "target_language": None,
                    "on_screen_languages": ["en"],
                    "relpath": asmt_rel,
                }
            ]
            mf2["assets"].append(
                {
                    "role": "assessment",
                    "relpath": asmt_rel,
                    "sha256": checksum_bytes(asmt_bytes),
                    "size_bytes": len(asmt_bytes),
                    "media_type": "application/json",
                    "verified_at": "2026-12-08T00:00:00Z",
                }
            )
            (b2 / "manifest.json").write_text(json.dumps(mf2, indent=2) + "\n", encoding="utf-8")

            report = repair_translated_subtitles(
                warehouse_dir=wh, video_keys=["tiktok:7900000000000000002"]
            )
            self.assertEqual(report["repaired_videos"], 1)
            self.assertEqual(report["fixed_languages"], 1)
            self.assertEqual(report["rebuilt_scripts"], 1)
            self.assertTrue(verify_warehouse(warehouse_dir=wh)["ok"])

            with connect_db(wh) as conn:
                vrow = conn.execute(
                    "SELECT video_language, languages_json FROM videos WHERE video_key = ?",
                    ("tiktok:7900000000000000002",),
                ).fetchone()
                trows = {
                    Path(r["relpath"]).name: dict(r)
                    for r in conn.execute(
                        """
                        SELECT relpath, source, script_relpath
                        FROM transcripts
                        WHERE video_key = ?
                        """,
                        ("tiktok:7900000000000000002",),
                    ).fetchall()
                }
            self.assertEqual(vrow["video_language"], "en")
            self.assertEqual(json.loads(vrow["languages_json"]), ["en"])
            self.assertEqual(trows["subtitle_01_vi.vtt"]["source"], "platform_translated")
            self.assertIsNone(trows["subtitle_01_vi.vtt"]["script_relpath"])
            self.assertEqual(trows["subtitle_02_en.vtt"]["source"], "platform_automatic")
            self.assertIsNotNone(trows["subtitle_02_en.vtt"]["script_relpath"])
            self.assertEqual(
                (b2 / "transcripts" / "script.txt").read_text(encoding="utf-8").strip(),
                "The truth is you know someone.",
            )


def checksum_bytes(data: bytes) -> str:
    import hashlib

    return hashlib.sha256(data).hexdigest()


if __name__ == "__main__":
    unittest.main()
