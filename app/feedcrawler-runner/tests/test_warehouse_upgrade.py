import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from feedcrawler import warehouse as wh
from feedcrawler import warehouse_upgrade as wu


def _generate_test_mp4(
    path: Path,
    *,
    width: int,
    height: int,
    duration: float = 2.0,
    with_audio: bool = True,
    audio_bitrate: str = "64k",
) -> None:
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        raise unittest.SkipTest("ffmpeg not installed")
    cmd = [
        ffmpeg,
        "-nostdin",
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-f",
        "lavfi",
        "-i",
        f"color=c=blue:s={width}x{height}:d={duration}:r=24",
    ]
    if with_audio:
        cmd.extend(["-f", "lavfi", "-i", f"sine=frequency=440:duration={duration}"])
    cmd.extend(["-c:v", "libx264", "-pix_fmt", "yuv420p"])
    if with_audio:
        cmd.extend(["-c:a", "aac", "-b:a", audio_bitrate, "-shortest"])
    else:
        cmd.append("-an")
    cmd.append(str(path))
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=30, check=False)
    if proc.returncode != 0:
        raise RuntimeError(f"ffmpeg failed: {proc.stderr}")


class QualityDecisionTests(unittest.TestCase):
    def test_should_replace_video_rules(self):
        q540 = {
            "short_side": 576,
            "long_side": 1024,
            "video_codec": "h264",
            "video_bitrate_kbps": 500,
            "audio_codec": "aac",
            "audio_bitrate_kbps": 32,
            "has_audio": True,
            "size_bytes": 1_000_000,
        }
        q1080 = {
            "short_side": 1080,
            "long_side": 1920,
            "video_codec": "hevc",
            "video_bitrate_kbps": 2000,
            "audio_codec": "aac",
            "audio_bitrate_kbps": 128,
            "has_audio": True,
            "size_bytes": 4_000_000,
        }
        q1080_silent = {
            **q1080,
            "has_audio": False,
            "audio_codec": None,
            "audio_bitrate_kbps": None,
        }
        q1080_opus = {**q1080, "audio_codec": "opus", "audio_bitrate_kbps": 160}

        # 576p -> 1080p upgrades
        ok, reason = wu.should_replace_video(q540, q1080)
        self.assertTrue(ok)
        self.assertIn("resolution_up", reason)

        # Never downgrade resolution
        ok, _ = wu.should_replace_video(q1080, q540)
        self.assertFalse(ok)

        # Never lose audio
        ok, reason = wu.should_replace_video(q540, q1080_silent)
        self.assertFalse(ok)
        self.assertEqual(reason, "candidate_missing_audio")

        # Restore missing audio at equal resolution
        ok, reason = wu.should_replace_video(q1080_silent, q1080)
        self.assertTrue(ok)
        self.assertEqual(reason, "restore_missing_audio")

        # Audio upgrade at equal resolution (128k AAC -> 160k Opus)
        ok, reason = wu.should_replace_video(q1080, q1080_opus)
        self.assertTrue(ok)
        self.assertIn("audio_up", reason)

        # Identical stream does not replace
        ok, reason = wu.should_replace_video(q1080, q1080)
        self.assertFalse(ok)
        self.assertEqual(reason, "already_max")

    def test_api_stream_can_improve_skips_when_already_max(self):
        cur_1080 = {
            "short_side": 1080,
            "long_side": 1920,
            "video_bitrate_kbps": 2500,
            "audio_bitrate_kbps": 128,
            "has_audio": True,
            "size_bytes": 10_000_000,
        }
        top_same = [{"short_side": 1080, "bitrate": 2_550_000, "size_bytes": 10_200_000}]
        can, _ = wu.api_stream_can_improve(cur_1080, top_same)
        self.assertFalse(can)

        top_4k = [{"short_side": 2160, "bitrate": 8_000_000, "size_bytes": 30_000_000}]
        can, reason = wu.api_stream_can_improve(cur_1080, top_4k)
        self.assertTrue(can)
        self.assertIn("api_higher_res", reason)

        # Low audio on TikTok 1080p triggers check when size differs
        cur_low_audio = {**cur_1080, "audio_bitrate_kbps": 32}
        top_diff = [{"short_side": 1080, "bitrate": 2_550_000, "size_bytes": 10_900_000}]
        can, reason = wu.api_stream_can_improve(cur_low_audio, top_diff)
        self.assertTrue(can)
        self.assertIn("audio", reason)


class ReplaceBundleVideoIntegrationTests(unittest.TestCase):
    def test_replace_bundle_video_swaps_atomically_deletes_old_and_preserves_integrity(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = wh.init_warehouse(warehouse_dir=Path(tmp) / "warehouse")
            staging = Path(tmp) / "staging"
            staging.mkdir()

            low_vid = staging / "low.mp4"
            hd_vid = staging / "hd.mp4"
            _generate_test_mp4(low_vid, width=576, height=1024, duration=2.0, audio_bitrate="32k")
            _generate_test_mp4(hd_vid, width=720, height=1280, duration=2.0, audio_bitrate="128k")

            (staging / "content.txt").write_text("Test caption\n", encoding="utf-8")
            (staging / "video.vi.vtt").write_text(
                "WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nXin chao\n", encoding="utf-8"
            )

            # Ingest initial low-quality video + an extra duplicate video_02.mp4
            manifest = wh.ingest_post(
                warehouse_dir=root,
                history_id="tiktok:12345",
                platform="tiktok",
                media_files=[low_vid],
                staging_dir=staging,
                profile_url="https://www.tiktok.com/@demo",
                post_url="https://www.tiktok.com/@demo/video/12345",
                telegram_message_ids=[777],
                extract_audio=True,
                move=False,
            )
            bundle_dir = wh.resolve_relpath(root, manifest["bundle_relpath"])
            # Simulate an extra stale duplicate video file inside media/
            stale_dup = bundle_dir / "media" / "video_02.mp4"
            shutil.copy2(low_vid, stale_dup)

            # Verify initial state is 576x1024
            self.assertEqual(manifest["media_probe"]["width"], 576)
            self.assertEqual(manifest["media_probe"]["height"], 1024)

            # Replace with HD 720x1280 + 128k audio
            updated = wh.replace_bundle_video(
                root,
                bundle_dir,
                hd_vid,
                delete_old_videos=True,
                extract_audio=True,
            )

            # Old duplicate file deleted; only canonical media/video.mp4 remains
            media_files = sorted(p.name for p in (bundle_dir / "media").iterdir())
            self.assertEqual(media_files, ["video.mp4"])
            self.assertFalse(stale_dup.exists())

            # Probe & SQLite updated to 720x1280; transcript & telegram replica preserved!
            self.assertEqual(updated["media_probe"]["width"], 720)
            self.assertEqual(updated["media_probe"]["height"], 1280)
            self.assertEqual(len(updated["transcripts"]), 1)
            self.assertEqual(len(updated["telegram_replicas"]), 1)

            # Full warehouse checksum verification MUST pass 100%!
            verify = wh.verify_warehouse(warehouse_dir=root)
            self.assertTrue(verify["ok"], msg=f"verify_warehouse errors: {verify['errors']}")

            with wh.connect_db(root) as conn:
                row = conn.execute(
                    "SELECT width, height, has_video, has_extracted_audio, has_transcript "
                    "FROM videos WHERE video_key='tiktok:12345'"
                ).fetchone()
                self.assertEqual((row["width"], row["height"]), (720, 1280))
                self.assertEqual(row["has_video"], 1)
                self.assertEqual(row["has_extracted_audio"], 1)
                self.assertEqual(row["has_transcript"], 1)
                vid_assets = conn.execute(
                    "SELECT relpath FROM assets WHERE video_key='tiktok:12345' AND role='video'"
                ).fetchall()
                self.assertEqual(
                    [r["relpath"] for r in vid_assets], ["videos/tiktok/12345/media/video.mp4"]
                )

            # Refuse replacement with silent video when current has audio
            silent_vid = staging / "silent.mp4"
            _generate_test_mp4(silent_vid, width=1080, height=1920, duration=2.0, with_audio=False)
            with self.assertRaisesRegex(ValueError, "upgrade_lost_audio"):
                wh.replace_bundle_video(root, bundle_dir, silent_vid)

    def test_consolidate_local_warehouse_promotes_best_video_and_deletes_old(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = wh.init_warehouse(warehouse_dir=Path(tmp) / "warehouse")
            staging = Path(tmp) / "staging"
            staging.mkdir()

            low_vid = staging / "low.mp4"
            hd_vid = staging / "hd.mp4"
            _generate_test_mp4(low_vid, width=576, height=1024, duration=2.0, audio_bitrate="32k")
            _generate_test_mp4(hd_vid, width=720, height=1280, duration=2.0, audio_bitrate="128k")

            wh.ingest_post(
                warehouse_dir=root,
                history_id="douyin:88888",
                platform="douyin",
                media_files=[low_vid],
                post_url="https://www.douyin.com/video/88888",
                extract_audio=True,
                move=False,
            )
            # Ingest a second higher-res video -> creates video_02.mp4 alongside video.mp4
            wh.ingest_post(
                warehouse_dir=root,
                history_id="douyin:88888",
                platform="douyin",
                media_files=[hd_vid],
                post_url="https://www.douyin.com/video/88888",
                extract_audio=True,
                move=False,
            )

            res = wu.consolidate_local_warehouse(root, dry_run=False)
            self.assertEqual(res["multi_video_consolidated"], 1)
            self.assertEqual(res["deleted_old_video_files"], 1)
            self.assertEqual(res["errors"], [])

            bundle_dir = root / "videos" / "douyin" / "88888"
            self.assertEqual([p.name for p in (bundle_dir / "media").iterdir()], ["video.mp4"])
            verify = wh.verify_warehouse(warehouse_dir=root)
            self.assertTrue(verify["ok"], msg=verify["errors"])

            with wh.connect_db(root) as conn:
                row = conn.execute(
                    "SELECT width, height FROM videos WHERE video_key='douyin:88888'"
                ).fetchone()
                self.assertEqual((row["width"], row["height"]), (720, 1280))

    def test_send_upgrade_telegram_summary_chunks_cleanly(self):
        sent = []

        class _Resp:
            status = 200

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

        def fake_open(req, timeout=15):
            sent.append(req.data.decode("utf-8"))
            return _Resp()

        report = {
            "min_short_side": 720,
            "total_videos": 100,
            "upgrade_status_counts": {"upgraded": 70, "already_max": 25},
            "by_platform_resolution": {"tiktok": {"1080p": 95, "<720p": 5}},
            "below_720_videos": [
                {
                    "video_key": f"tiktok:{i}",
                    "resolution": "576x1024",
                    "upgrade_status": "below_720_source_limit",
                    "reason": "API max 576p",
                    "post_url": f"https://www.tiktok.com/@a/video/{i}",
                }
                for i in range(5)
            ],
        }
        with mock.patch.dict("os.environ", {"BOT_TOKEN": "tok", "GROUP_CHAT_ID": "-1001"}):
            count = wu.send_upgrade_telegram_summary(report, urlopen_fn=fake_open)
        self.assertEqual(count, 1)
        self.assertEqual(len(sent), 1)
        self.assertIn("tiktok%3A0", sent[0])


if __name__ == "__main__":
    unittest.main()
