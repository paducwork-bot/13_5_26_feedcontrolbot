import json
import sqlite3
import tempfile
import unittest
from datetime import UTC, datetime, timedelta
from pathlib import Path
from unittest.mock import patch

from feedcrawler.account_sample_warehouse import (
    pending_samples_dir,
    reconcile_pending_review_samples,
    stage_review_samples,
)
from feedcrawler.warehouse import warehouse_db_path, warehouse_root


class AccountSampleWarehouseTests(unittest.TestCase):
    def _build_fixture(self, base: Path):
        src_dir = base / "src_media" / "p1"
        src_dir.mkdir(parents=True)
        video = src_dir / "01_clip.mp4"
        video.write_bytes(b"fake-video-bytes-for-warehouse")
        sub = src_dir / "subtitle_01_vi.vtt"
        sub.write_text(
            "WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nXin chào mọi người\n", encoding="utf-8"
        )

        post = {
            "post_id": "p1",
            "post_url": "https://www.tiktok.com/@demo/video/p1",
            "published_at": "2026-12-01T10:00:00Z",
            "caption": "Bài giảng tiếng Anh\nChi tiết trong video",
            "views": 50000,
            "likes": 2500,
            "collects": 800,
            "comments": 65,
            "shares": 40,
        }
        snapshot = {
            "platform": "tiktok",
            "account_id": "123",
            "profile_url": "https://www.tiktok.com/@demo",
            "handle": "demo",
            "display_name": "Demo Channel",
            "observed_at": "2026-12-03T10:00:00Z",
            "posts": [post],
            "sample_media_posts": [
                {"post_id": "p1", "reason": "top_views", "media_paths": [str(video)]},
                {"post_id": "p_empty", "reason": "newest", "media_paths": []},
            ],
        }
        assessment = {
            "platform": "tiktok",
            "account_id": "123",
            "profile_url": "https://www.tiktok.com/@demo",
            "handle": "demo",
            "display_name": "Demo Channel",
            "observed_at": "2026-12-03T10:00:00Z",
            "posts": [post],
        }
        return snapshot, assessment

    def test_stage_and_promote_approved_review_into_warehouse(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            data_dir = base / "data"
            snapshot, assessment = self._build_fixture(base)
            rid = "11111111-1111-1111-1111-111111111111"

            staged = stage_review_samples(rid, snapshot, assessment, data_dir=data_dir)
            self.assertIsNotNone(staged)
            self.assertTrue((staged / "review.json").is_file())
            self.assertTrue((staged / "p1" / "subtitle_01_vi.vtt").is_file())
            self.assertTrue((staged / "p1" / "metadata.txt").is_file())

            calls = []

            def fake_api(method, path, payload=None):
                calls.append((method, path, payload))
                return {
                    "statuses": {
                        rid: {
                            "status": "superseded",
                            "effective_status": "approved",
                            "account_key": "tiktok:123",
                        }
                    }
                }

            with patch(
                "feedcrawler.warehouse.probe_media",
                return_value={"ok": True, "has_video": True, "has_audio": False},
            ):
                result = reconcile_pending_review_samples(
                    fake_api,
                    data_dir=data_dir,
                    extract_audio=False,
                )

            self.assertEqual(
                result,
                {
                    "checked": 1,
                    "approved_reviews": 1,
                    "ingested_videos": 1,
                    "ingested_video_keys": ["tiktok:p1"],
                    "cleaned_reviews": 0,
                    "pending_reviews": 0,
                },
            )
            self.assertEqual(len(calls), 1)
            self.assertEqual(calls[0][1], "/api/catalog/reviews/statuses")
            self.assertFalse(staged.exists())

            root = warehouse_root(data_dir=data_dir)
            bundle = root / "videos" / "tiktok" / "p1"
            self.assertTrue((bundle / "manifest.json").is_file())
            self.assertTrue((bundle / "media" / "video.mp4").is_file())
            self.assertTrue((bundle / "transcripts" / "script.txt").is_file())
            self.assertIn(
                "Xin chào mọi người",
                (bundle / "transcripts" / "script.txt").read_text(encoding="utf-8"),
            )

            conn = sqlite3.connect(str(warehouse_db_path(root)))
            conn.row_factory = sqlite3.Row
            row = conn.execute("SELECT * FROM videos WHERE video_key = 'tiktok:p1'").fetchone()
            conn.close()
            self.assertIsNotNone(row)
            self.assertEqual(row["account_handle"], "demo")
            self.assertEqual(row["views"], 50000)
            self.assertEqual(row["likes"], 2500)
            self.assertEqual(row["saves"], 800)
            self.assertEqual(row["has_transcript"], 1)

    def test_rejected_and_expired_samples_are_cleaned_without_ingesting(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            data_dir = base / "data"
            snapshot, assessment = self._build_fixture(base)
            rid_rej = "22222222-2222-2222-2222-222222222222"
            rid_pend = "33333333-3333-3333-3333-333333333333"
            rid_exp = "44444444-4444-4444-4444-444444444444"

            p_rej = stage_review_samples(rid_rej, snapshot, assessment, data_dir=data_dir)
            p_pend = stage_review_samples(rid_pend, snapshot, assessment, data_dir=data_dir)
            p_exp = stage_review_samples(rid_exp, snapshot, assessment, data_dir=data_dir)

            # Backdate expired staging manifest by 20 days.
            meta_exp = json.loads((p_exp / "review.json").read_text(encoding="utf-8"))
            meta_exp["staged_at"] = (datetime.now(UTC) - timedelta(days=20)).isoformat()
            (p_exp / "review.json").write_text(json.dumps(meta_exp), encoding="utf-8")

            def fake_api(method, path, payload=None):
                return {
                    "statuses": {
                        rid_rej: {"status": "rejected", "effective_status": "rejected"},
                        rid_pend: {
                            "status": "pending_review",
                            "effective_status": "pending_review",
                        },
                        rid_exp: {"status": "pending_review", "effective_status": "pending_review"},
                    }
                }

            result = reconcile_pending_review_samples(fake_api, data_dir=data_dir)
            self.assertEqual(
                result,
                {
                    "checked": 3,
                    "approved_reviews": 0,
                    "ingested_videos": 0,
                    "ingested_video_keys": [],
                    "cleaned_reviews": 2,
                    "pending_reviews": 1,
                },
            )
            self.assertFalse(p_rej.exists())
            self.assertFalse(p_exp.exists())
            self.assertTrue(p_pend.exists())
            self.assertFalse((data_dir / "warehouse").exists())

    def test_empty_pending_dir_makes_zero_api_calls(self):
        with tempfile.TemporaryDirectory() as temp:
            api_called = False

            def fake_api(*args, **kwargs):
                nonlocal api_called
                api_called = True
                return {}

            result = reconcile_pending_review_samples(fake_api, data_dir=Path(temp))
            self.assertFalse(api_called)
            self.assertEqual(result["checked"], 0)
            self.assertFalse(pending_samples_dir(Path(temp)).exists())

    def test_album_sample_preserves_music_sidecar_to_warehouse(self):
        with tempfile.TemporaryDirectory() as temp:
            data_dir = Path(temp) / "data"
            sample_dir = Path(temp) / "tmp_samples" / "p_album"
            sample_dir.mkdir(parents=True)
            img1 = sample_dir / "01_image-01.jpeg"
            img2 = sample_dir / "02_image-02.jpeg"
            music = sample_dir / "music.mp3"
            img1.write_bytes(b"slide-1")
            img2.write_bytes(b"slide-2")
            music.write_bytes(b"sample-album-bgm")

            snapshot = {
                "platform": "douyin",
                "profile_url": "https://www.douyin.com/user/MS4wLjABAAAA_demo",
                "handle": "demo_dy",
                "posts": [
                    {
                        "post_id": "7000000000000000002",
                        "post_url": "https://www.douyin.com/note/7000000000000000002",
                        "caption": "Photo carousel sample",
                    }
                ],
                "sample_media_posts": [
                    {
                        "post_id": "7000000000000000002",
                        "reason": "newest",
                        "media_paths": [str(img1), str(img2)],
                    }
                ],
            }
            assessment = {
                "platform": "douyin",
                "profile_url": snapshot["profile_url"],
                "handle": "demo_dy",
                "posts": snapshot["posts"],
            }

            staged_root = stage_review_samples(
                "rev_album_01", snapshot, assessment, data_dir=data_dir
            )
            self.assertIsNotNone(staged_root)
            manifest = json.loads((staged_root / "review.json").read_text(encoding="utf-8"))
            # Audio sidecar is copied beside images, NOT added to media_relpaths.
            self.assertEqual(len(manifest["posts"][0]["media_relpaths"]), 2)
            self.assertTrue((staged_root / "7000000000000000002" / "music.mp3").is_file())

            def fake_api(method, path, body):
                return {"statuses": {"rev_album_01": {"effective_status": "approved"}}}

            summary = reconcile_pending_review_samples(
                fake_api, data_dir=data_dir, extract_audio=False
            )
            self.assertEqual(summary["approved_reviews"], 1)
            self.assertEqual(summary["ingested_videos"], 1)
            wh_audio = (
                data_dir
                / "warehouse"
                / "videos"
                / "douyin"
                / "7000000000000000002"
                / "audio"
                / "audio.mp3"
            )
            self.assertTrue(wh_audio.is_file())
            self.assertEqual(wh_audio.read_bytes(), b"sample-album-bgm")
