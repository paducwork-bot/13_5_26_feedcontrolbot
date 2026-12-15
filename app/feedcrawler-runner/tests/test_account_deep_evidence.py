import asyncio
import tempfile
import unittest
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from feedcrawler.account_deep_evidence import (
    _stage_sample_media,
    compute_post_stats_summary,
    extract_shortvideo_post_record,
    extract_shortvideo_profile_facts,
    extract_video_sample_evidence,
    inspect_longvideo_samples,
    inspect_shortvideo_samples,
    sanitize_deep_profile_fields,
    select_sample_posts,
    select_sample_posts_with_reasons,
)
from feedcrawler.platforms.direct_api import CrawlError


class AccountDeepEvidenceTests(unittest.TestCase):
    def test_extract_tiktok_and_douyin_profile_facts(self):
        tk_author = SimpleNamespace(
            signature="Tiếng Anh công sở cho người đi làm\nLink tài liệu bên dưới",
            verified=True,
            stats=SimpleNamespace(content_count=85, following_count=12),
            avatar=SimpleNamespace(url="https://cdn.example.com/avatar.jpg"),
            raw={
                "bioLink": {"link": "https://example.com/guide"},
                "region": "VN",
                "ttSeller": False,
                "commerceUserInfo": {"commerceUser": False},
            },
        )
        tk = extract_shortvideo_profile_facts(tk_author, "tiktok")
        self.assertEqual(tk["bio"], "Tiếng Anh công sở cho người đi làm\nLink tài liệu bên dưới")
        self.assertEqual(tk["bio_link"], "https://example.com/guide")
        self.assertTrue(tk["verified"])
        self.assertEqual(tk["content_count"], 85)
        self.assertEqual(tk["following_count"], 12)
        self.assertEqual(tk["region"], "VN")
        self.assertFalse(tk["is_commercial"])
        self.assertEqual(tk["avatar_url"], "https://cdn.example.com/avatar.jpg")

        dy_author = SimpleNamespace(
            signature="职场英语口语老师",
            verified=True,
            stats=SimpleNamespace(content_count=120, following_count=5),
            avatar=None,
            raw={
                "enterprise_verify_reason": "XX教育科技有限公司",
                "ip_location": "IP属地：北京",
                "gender": 2,
                "user_age": 29,
            },
        )
        dy = extract_shortvideo_profile_facts(dy_author, "douyin")
        self.assertEqual(dy["verify_reason"], "XX教育科技有限公司")
        self.assertTrue(dy["is_commercial"])
        self.assertEqual(dy["region"], "北京")
        self.assertEqual(dy["public_gender"], "female")
        self.assertEqual(dy["public_age"], 29)

    def test_extract_shortvideo_post_record_uses_full_description_not_truncated_title(self):
        post = SimpleNamespace(
            content_id="999",
            web_url="https://www.tiktok.com/@demo/video/999",
            created_at=datetime(2026, 11, 28, tzinfo=UTC),
            title="Phần 3",
            description=(
                "Phần 3\nCách dùng thì hiện tại hoàn thành khi họp tiếng Anh #hoctienganh #ielts"
            ),
            kind=SimpleNamespace(value="video"),
            duration_ms=68000,
            tags=["hoctienganh", "ielts", "hoctienganh"],
            music=SimpleNamespace(title="Original Sound - Demo", is_original=True),
            location="Ho Chi Minh City",
            stats=SimpleNamespace(
                play_count=50000,
                digg_count=2000,
                share_count=120,
                comment_count=80,
                collect_count=1250,
            ),
        )
        rec = extract_shortvideo_post_record(post, "https://www.tiktok.com/@demo")
        self.assertIn("hiện tại hoàn thành", rec["caption"])
        self.assertEqual(rec["tags"], ["hoctienganh", "ielts"])
        self.assertEqual(rec["duration_ms"], 68000)
        self.assertEqual(rec["collects"], 1250)
        self.assertEqual(rec["kind"], "video")
        self.assertTrue(rec["is_original_sound"])
        self.assertEqual(rec["location"], "Ho Chi Minh City")

    def test_compute_post_stats_summary_and_select_sample_posts(self):
        posts = [
            {
                "post_id": "1",
                "published_at": "2026-11-01T00:00:00+00:00",
                "views": 1000,
                "likes": 100,
                "collects": 20,
                "duration_ms": 60000,
                "kind": "video",
                "is_original_sound": True,
            },
            {
                "post_id": "2",
                "published_at": "2026-11-08T00:00:00+00:00",
                "views": 90000,
                "likes": 4000,
                "collects": 2700,
                "duration_ms": 90000,
                "kind": "video",
                "is_original_sound": True,
            },
            {
                "post_id": "3",
                "published_at": "2026-11-15T00:00:00+00:00",
                "views": 5000,
                "likes": 200,
                "collects": 100,
                "duration_ms": 30000,
                "kind": "image_album",
                "is_original_sound": False,
            },
            {
                "post_id": "4",
                "published_at": "2026-11-22T00:00:00+00:00",
                "views": 2000,
                "likes": 150,
                "collects": 40,
                "duration_ms": 120000,
                "kind": "video",
                "is_original_sound": True,
            },
        ]
        summary = compute_post_stats_summary(posts)
        self.assertEqual(summary["post_count"], 4)
        self.assertEqual(summary["video_count"], 3)
        self.assertEqual(summary["album_count"], 1)
        self.assertEqual(summary["median_duration_sec"], 75.0)
        self.assertEqual(summary["collect_per_view_pct"], 2.0)
        self.assertEqual(summary["original_sound_ratio"], 0.75)
        self.assertAlmostEqual(summary["posts_per_week"], 1.33, places=2)

        picked = select_sample_posts(posts, shared_post_id="1", max_samples=3)
        self.assertEqual([p["post_id"] for p in picked], ["1", "4", "2"])

        picked_four = select_sample_posts_with_reasons(posts, shared_post_id="1", max_samples=4)
        self.assertEqual(
            [(p["post_id"], r) for p, r in picked_four],
            [("1", "shared"), ("4", "newest"), ("2", "top_views"), ("3", "top_saves")],
        )

        # Without collects, the 4th slot uses likes/comments/shares as top_engagement.
        no_saves_posts = [
            {
                "post_id": "a",
                "published_at": "2026-11-01T00:00:00+00:00",
                "views": 1000,
                "likes": 50,
            },
            {
                "post_id": "b",
                "published_at": "2026-11-10T00:00:00+00:00",
                "views": 50000,
                "likes": 900,
            },
            {
                "post_id": "c",
                "published_at": "2026-11-15T00:00:00+00:00",
                "views": 8000,
                "likes": 1200,
            },
            {
                "post_id": "d",
                "published_at": "2026-11-22T00:00:00+00:00",
                "views": 2000,
                "likes": 100,
            },
        ]
        picked_eng = select_sample_posts_with_reasons(
            no_saves_posts, shared_post_id="a", max_samples=4
        )
        self.assertEqual(
            [(p["post_id"], r) for p, r in picked_eng],
            [("a", "shared"), ("d", "newest"), ("b", "top_views"), ("c", "top_engagement")],
        )

    def test_stage_sample_media_copies_video_or_image_album(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            src_dir = base / "src"
            src_dir.mkdir()
            stage_dir = base / "stage"
            vid = src_dir / "clip.mp4"
            vid.write_bytes(b"video-bytes")
            img1 = src_dir / "1.jpg"
            img2 = src_dir / "2.jpg"
            img1.write_bytes(b"jpg-1")
            img2.write_bytes(b"jpg-2")
            empty = src_dir / "empty.mp4"
            empty.write_bytes(b"")

            staged_vid = _stage_sample_media([empty, vid, img1], stage_dir, "post_1")
            self.assertEqual(len(staged_vid), 1)
            self.assertTrue(staged_vid[0].is_file())
            self.assertEqual(staged_vid[0].read_bytes(), b"video-bytes")

            staged_album = _stage_sample_media([img1, img2], stage_dir, "post_2")
            self.assertEqual(len(staged_album), 2)
            self.assertEqual([p.read_bytes() for p in staged_album], [b"jpg-1", b"jpg-2"])

    def test_extract_video_sample_evidence_prefers_platform_subtitle_or_runs_asr_and_ocr(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            video = base / "sample.mp4"
            video.write_bytes(b"fake-mp4")
            frame1 = base / "frames" / "p1_f1.jpg"
            frame1.parent.mkdir(parents=True)
            frame1.write_bytes(b"\xff\xd8\xffdummy")

            # Case 1: existing platform subtitle (>= 30 chars) skips ASR.
            with (
                patch(
                    "feedcrawler.intelligence.evidence.extract_frames_at_points",
                    return_value=[{"path": frame1}],
                ),
                patch(
                    "feedcrawler.intelligence.evidence.run_apple_vision_ocr",
                    return_value=[{"lines": ["Tiêu đề trên màn hình", "Tiêu đề trên màn hình"]}],
                ),
                patch("feedcrawler.account_deep_evidence._extract_bounded_audio_clip") as clip_mock,
            ):
                ev = extract_video_sample_evidence(
                    [video],
                    post_id="p1",
                    duration_sec=30.0,
                    frames_dir=frame1.parent,
                    existing_transcript="Đây là phụ đề gốc đầy đủ hơn ba mươi ký tự từ TikTok.",
                    existing_source="platform_subtitle",
                )
            clip_mock.assert_not_called()
            self.assertEqual(ev["transcript_source"], "platform_subtitle")
            self.assertEqual(ev["ocr_excerpt"], "Tiêu đề trên màn hình")
            self.assertEqual(len(ev["frame_paths"]), 1)

            # Case 2: missing subtitle triggers bounded audio clip + mlx_whisper ASR.
            audio_stub = base / "clip.m4a"
            audio_stub.write_bytes(b"fake-audio")
            with (
                patch(
                    "feedcrawler.intelligence.evidence.extract_frames_at_points",
                    return_value=[{"path": frame1}],
                ),
                patch("feedcrawler.intelligence.evidence.run_apple_vision_ocr", return_value=[]),
                patch(
                    "feedcrawler.account_deep_evidence._extract_bounded_audio_clip",
                    return_value=audio_stub,
                ),
                patch(
                    "feedcrawler.account_deep_evidence._transcribe_audio_local",
                    return_value="Nội dung nói từ mlx whisper",
                ),
            ):
                ev2 = extract_video_sample_evidence(
                    [video],
                    post_id="p2",
                    duration_sec=45.0,
                    frames_dir=frame1.parent,
                )
            self.assertEqual(ev2["transcript_source"], "mlx_whisper")
            self.assertEqual(ev2["transcript_excerpt"], "Nội dung nói từ mlx whisper")

    def test_sanitize_deep_profile_fields_coerces_unknown_safely(self):
        clean = sanitize_deep_profile_fields(
            {
                "creator_type": "INDIVIDUAL",
                "creator_gender": "invalid",
                "creator_age_group": "adult",
                "commercial_intent": "mixed_monetized",
                "audience_gender": "all",
                "audience_age_groups": ["young_adult", "adult", "mature", "bogus"],
                "audience_confidence": "HIGH",
                "style_summary": "  Thực tế và rõ ràng.  ",
                "audience_summary": "",
            }
        )
        self.assertEqual(clean["creator_type"], "individual")
        self.assertEqual(clean["creator_gender"], "unknown")
        self.assertEqual(clean["creator_age_group"], "adult")
        self.assertEqual(clean["commercial_intent"], "mixed_monetized")
        self.assertEqual(clean["audience_gender"], "all")
        self.assertEqual(clean["audience_age_groups"], ["young_adult", "adult"])
        self.assertEqual(clean["audience_confidence"], "high")
        self.assertEqual(clean["style_summary"], "Thực tế và rõ ràng.")
        self.assertIsNone(clean["audience_summary"])

    def test_inspect_shortvideo_samples_uses_profile_fallback_and_records_safe_errors(self):
        posts = [
            {
                "post_id": "p1",
                "post_url": "https://www.douyin.com/video/p1",
                "published_at": "2026-12-03T00:00:00+00:00",
                "likes": 500,
                "duration_ms": 30000,
            },
            {
                "post_id": "p2",
                "post_url": "https://www.douyin.com/video/p2",
                "published_at": "2026-12-02T00:00:00+00:00",
                "likes": 2000,
                "duration_ms": 40000,
            },
            {
                "post_id": "p3",
                "post_url": "https://www.douyin.com/video/p3",
                "published_at": "2026-12-01T00:00:00+00:00",
                "likes": 100,
                "duration_ms": 20000,
            },
        ]
        fallback_p1 = SimpleNamespace(content_id="p1", is_private=False, is_deleted=False)
        fallback_p3 = SimpleNamespace(content_id="p3", is_private=True, is_deleted=False)

        class _FakeClient:
            def __init__(self):
                self.download_subtitles = AsyncMock()

            async def content(self, pid):
                if pid in {"p1", "p3"}:
                    raise CrawlError("api_refused_or_invalid_http_200")
                return SimpleNamespace(content_id=pid, is_private=False, is_deleted=False)

            async def download(self, detail, out_dir: Path):
                if detail.content_id == "p2":
                    raise TimeoutError("slow cdn")
                clip = out_dir / "video.mp4"
                clip.write_bytes(b"valid-video-bytes")
                return ["video.mp4"]

        fake_client = _FakeClient()
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            frames_dir = base / "frames"
            media_dir = base / "media"
            fake_ev = {
                "frame_paths": [],
                "ocr_excerpt": None,
                "transcript_excerpt": "Sample spoken text",
                "transcript_source": "mlx_whisper",
            }
            with patch(
                "feedcrawler.account_deep_evidence.extract_video_sample_evidence",
                return_value=fake_ev,
            ):
                result = asyncio.run(
                    inspect_shortvideo_samples(
                        fake_client,
                        posts,
                        fallback_details={"p1": fallback_p1, "p3": fallback_p3},
                        max_samples=3,
                        frames_dir=frames_dir,
                        media_dir=media_dir,
                    )
                )

            # p1 used profile fallback (skipping stale download_subtitles) and staged video.
            by_pid = {item["post_id"]: item for item in result["sample_media_posts"]}
            self.assertEqual(len(by_pid["p1"]["media_paths"]), 1)
            self.assertNotIn("error", by_pid["p1"])
            self.assertEqual(by_pid["p2"]["media_paths"], [])
            self.assertEqual(by_pid["p2"]["error"], "TimeoutError")
            self.assertEqual(by_pid["p3"]["media_paths"], [])
            self.assertEqual(by_pid["p3"]["error"], "api_refused_or_invalid_http_200")
            # download_subtitles only called for p2 (whose content() succeeded), NOT p1 fallback.
            fake_client.download_subtitles.assert_awaited_once()
            self.assertEqual(result["inspected_video_count"], 1)

    def test_inspect_longvideo_samples_uses_uncapped_quality_and_alerts_below_720p(self):
        posts = [
            {
                "post_id": "short123",
                "post_url": "https://www.youtube.com/shorts/short123",
                "published_at": "2026-12-06T00:00:00+00:00",
                "views": 1000,
                "duration_ms": 30000,
            }
        ]
        captured_opts: list[dict] = []

        class _FakeYDL:
            def __init__(self, opts):
                self.opts = dict(opts)
                captured_opts.append(self.opts)

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def download(self, urls):
                if not self.opts.get("skip_download"):
                    out_dir = Path(self.opts["outtmpl"]).parent
                    (out_dir / "media_short123.mp4").write_bytes(b"short-video")

        probe_360 = {
            "width": 360,
            "height": 640,
            "short_side": 360,
            "long_side": 640,
            "video_codec": "av1",
            "video_bitrate_kbps": 300,
            "audio_codec": "opus",
            "audio_bitrate_kbps": 128,
            "has_audio": True,
            "duration_sec": 30.0,
            "size_bytes": 11,
        }
        fake_ev = {
            "frame_paths": [],
            "ocr_excerpt": None,
            "transcript_excerpt": "Spoken sample",
            "transcript_source": "mlx_whisper",
        }
        with (
            tempfile.TemporaryDirectory() as temp,
            patch.dict("sys.modules", {"yt_dlp": SimpleNamespace(YoutubeDL=_FakeYDL)}),
            patch("feedcrawler.account_deep_evidence.probe_video_quality", return_value=probe_360),
            patch(
                "feedcrawler.account_deep_evidence.extract_video_sample_evidence",
                return_value=fake_ev,
            ),
            patch("feedcrawler.account_deep_evidence.notify_low_video_quality") as notify_mock,
        ):
            base = Path(temp)
            result = inspect_longvideo_samples(
                posts,
                "youtube",
                max_samples=1,
                frames_dir=base / "frames",
                media_dir=base / "media",
                profile_url="https://www.youtube.com/channel/UC1",
                alert_chat_id="999000",
            )

        dl_opts = next(o for o in captured_opts if not o.get("skip_download"))
        self.assertEqual(dl_opts["format"], "bestvideo+bestaudio/best")
        self.assertEqual(dl_opts["merge_output_format"], "mp4")
        self.assertEqual(
            dl_opts["format_sort"],
            ["lang", "res:1440", "fps", "hdr:12", "vbr", "abr", "ext:mp4:m4a"],
        )
        self.assertNotIn("720", dl_opts["format"])
        entry = result["sample_media_posts"][0]
        self.assertEqual(entry["quality"]["short_side"], 360)
        self.assertIn("360×640", entry["low_quality_warning"])
        notify_mock.assert_called_once()
        self.assertEqual(notify_mock.call_args.kwargs["chat_id"], "999000")

    def test_stage_sample_media_preserves_live_photo_album_and_music(self):
        from feedcrawler.account_deep_evidence import _stage_sample_media
        from feedcrawler.account_sample_sender import _send_single_sample_post

        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            src_dir = base / "dl"
            src_dir.mkdir()
            img1 = src_dir / "image-01.webp"
            live1 = src_dir / "image-01.mp4"
            img2 = src_dir / "image-02.webp"
            live2 = src_dir / "image-02.mp4"
            music = src_dir / "music.mp3"
            for f in (img1, live1, img2, live2, music):
                f.write_bytes(b"payload-" + f.name.encode())

            staged_dir = base / "staged"
            staged = _stage_sample_media(
                [img1, live1, img2, live2],
                staged_dir,
                "7715016987085576121",
                subtitle_dir=src_dir,
            )
            staged_names = sorted(p.name for p in staged)
            self.assertEqual(
                staged_names,
                ["image-01.mp4", "image-01.webp", "image-02.mp4", "image-02.webp"],
            )
            self.assertTrue((staged_dir / "7715016987085576121" / "music.mp3").is_file())

            # Telegram preview must send album photos, NOT collapse to 1 silent live clip.
            fake_bot = SimpleNamespace(
                send_video=AsyncMock(),
                send_media_group=AsyncMock(),
                send_photo=AsyncMock(),
                send_message=AsyncMock(),
            )
            mode = asyncio.run(_send_single_sample_post(fake_bot, "999", staged, "caption"))
            self.assertEqual(mode, "album_bot_api")
            fake_bot.send_video.assert_not_awaited()
            fake_bot.send_media_group.assert_awaited_once()

    def test_stage_sample_media_keeps_subtitles_json_and_reads_original_track(self):
        import json as _json

        from feedcrawler.account_deep_evidence import _read_best_subtitle_text, _stage_sample_media

        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            src_dir = base / "dl"
            src_dir.mkdir()
            vid = src_dir / "video.mp4"
            vid.write_bytes(b"video-bytes")
            (src_dir / "subtitle_01_vi.vtt").write_text(
                "WEBVTT\n\n00:00:00.000 --> 00:00:02.000\n"
                "Bản dịch tiếng Việt dài hơn nhiều so với gốc.\n",
                encoding="utf-8",
            )
            (src_dir / "subtitle_02_en.vtt").write_text(
                "WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nOriginal English.\n",
                encoding="utf-8",
            )
            (src_dir / "subtitles.json").write_text(
                _json.dumps(
                    {
                        "status": "downloaded",
                        "tracks": [
                            {
                                "language": "vi",
                                "source": "translated",
                                "files": ["subtitle_01_vi.vtt"],
                            },
                            {
                                "language": "en",
                                "source": "automatic",
                                "files": ["subtitle_02_en.vtt"],
                            },
                        ],
                    }
                ),
                encoding="utf-8",
            )

            staged_dir = base / "staged"
            _stage_sample_media([vid], staged_dir, "7715501834642722081", subtitle_dir=src_dir)
            post_dir = staged_dir / "7715501834642722081"
            self.assertTrue((post_dir / "subtitles.json").is_file())
            self.assertTrue((post_dir / "subtitle_02_en.vtt").is_file())
            self.assertEqual(_read_best_subtitle_text(src_dir), "Original English.")
