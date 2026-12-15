import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from feedcrawler import delivery, manage_crawl
from feedcrawler.platforms import youtube as yt

URL = "https://www.youtube.com/watch?v=DHjqpvDnNGE"
BACKENDS = [("yt-dlp", ["yt-dlp"]), ("youtube-dl", ["youtube-dl"])]
VTT = "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHello\n"


def success(stdout=""):
    return subprocess.CompletedProcess([], 0, stdout, "")


class YouTubeCrawlerTest(unittest.TestCase):
    def setUp(self):
        # Unit tests stub tool discovery; live smoke checks exercise real binaries.
        patcher = mock.patch.object(yt.shutil, "which", side_effect=lambda name: f"/tools/{name}")
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_discovery_order_and_missing_primary(self):
        with (
            mock.patch.object(yt, "find_yt_dlp_command", return_value=["primary"]) as primary,
            mock.patch.object(yt, "find_youtube_dl_command", return_value=["fallback"]),
        ):
            self.assertEqual(
                yt.find_youtube_downloaders(),
                [("yt-dlp", ["primary"]), ("youtube-dl", ["fallback"])],
            )
            primary.return_value = []
            self.assertEqual(yt.find_youtube_downloaders(), [("youtube-dl", ["fallback"])])

    def test_module_discovery_precedes_executable(self):
        with mock.patch.object(yt.importlib.util, "find_spec", return_value=object()):
            self.assertEqual(yt.find_youtube_dl_command(), [sys.executable, "-m", "youtube_dl"])
        with (
            mock.patch.object(yt.importlib.util, "find_spec", return_value=None),
            mock.patch.object(yt.shutil, "which", return_value="/bin/youtube-dl"),
        ):
            self.assertEqual(yt.find_youtube_dl_command(), ["/bin/youtube-dl"])

    def test_media_and_subtitle_commands(self):
        for backend, command in BACKENDS:
            with self.subTest(backend=backend):
                args = yt._downloader_args(backend, command, URL, "/tmp", "video")
                fmt = args[args.index("--format") + 1]
                self.assertEqual(fmt, "bestvideo+bestaudio/best")
                self.assertNotIn("height<=1080", fmt)
                self.assertNotIn("vcodec^=avc1", fmt)
                self.assertNotIn("acodec^=mp4a", fmt)
                self.assertIn("--merge-output-format", args)
                self.assertEqual(args[args.index("--merge-output-format") + 1], "mp4")
                if backend == "yt-dlp":
                    self.assertIn("--format-sort", args)
                    self.assertEqual(
                        args[args.index("--format-sort") + 1],
                        "lang,res:1440,fps,hdr:12,vbr,abr,ext:mp4:m4a",
                    )
                else:
                    self.assertNotIn("--format-sort", args)

                shorts_args = yt._downloader_args(
                    backend,
                    command,
                    "https://www.youtube.com/shorts/k5Z7sFwFF7Q",
                    "/tmp",
                    "video",
                )
                self.assertEqual(
                    shorts_args[shorts_args.index("--format") + 1],
                    "bestvideo+bestaudio/best",
                )
                sub_args = yt._downloader_args(backend, command, URL, "/tmp", "video", True)
                self.assertIn("--skip-download", sub_args)
                self.assertNotIn("--format", sub_args)
                self.assertIn("en,vi", sub_args)
                self.assertNotIn("all,-live_chat", sub_args)
                self.assertIn(
                    "--write-auto-subs" if backend == "yt-dlp" else "--write-auto-sub",
                    sub_args,
                )

    def test_bilibili_cookies_file_is_forwarded_to_downloader(self):
        with tempfile.TemporaryDirectory() as tmp:
            cookie_file = Path(tmp) / "bili.txt"
            cookie_file.write_text("# Netscape HTTP Cookie File\n", encoding="utf-8")
            with mock.patch.dict("os.environ", {"BILIBILI_COOKIES_FILE": str(cookie_file)}):
                resolved = yt._resolve_cookies_file(platform="bilibili")
                self.assertEqual(resolved, str(cookie_file))
                args = yt._downloader_args(
                    "yt-dlp",
                    ["yt-dlp"],
                    "https://www.bilibili.com/video/BV123abc",
                    tmp,
                    "video",
                    cookies_file=resolved,
                )
        self.assertIn("--cookies", args)
        self.assertEqual(args[args.index("--cookies") + 1], str(cookie_file))

    def test_downloader_args_respects_max_video_height_override(self):
        with mock.patch.dict("os.environ", {"CRAWLER_MAX_VIDEO_HEIGHT": "1080"}):
            args_1080 = yt._downloader_args("yt-dlp", ["yt-dlp"], URL, "/tmp", "video")
        self.assertEqual(
            args_1080[args_1080.index("--format-sort") + 1],
            "lang,res:1080,fps,hdr:12,vbr,abr,ext:mp4:m4a",
        )
        with mock.patch.dict("os.environ", {"CRAWLER_MAX_VIDEO_HEIGHT": "0"}):
            args_uncapped = yt._downloader_args("yt-dlp", ["yt-dlp"], URL, "/tmp", "video")
        self.assertEqual(
            args_uncapped[args_uncapped.index("--format-sort") + 1],
            "lang,res,fps,hdr:12,vbr,abr,ext:mp4:m4a",
        )

    def test_download_youtube_media_probes_and_notifies_below_720p(self):
        def fake_run(args, **kwargs):
            stage = Path(args[args.index("--output") + 1]).parent
            if "--skip-download" not in args:
                (stage / "video.mp4").write_bytes(b"low-res-video")
            return success()

        probe_360 = {
            "width": 640,
            "height": 360,
            "short_side": 360,
            "long_side": 640,
            "video_codec": "avc1",
            "video_bitrate_kbps": 450,
            "audio_codec": "aac",
            "audio_bitrate_kbps": 96,
            "has_audio": True,
            "duration_sec": 30.0,
            "size_bytes": 13,
        }
        with (
            tempfile.TemporaryDirectory() as temp,
            mock.patch.object(yt, "find_youtube_downloaders", return_value=BACKENDS[:1]),
            mock.patch.object(yt, "run_command", side_effect=fake_run),
            mock.patch.object(yt, "is_valid_media_file", return_value=True),
            mock.patch.object(yt, "probe_video_quality", return_value=probe_360),
            mock.patch.object(yt, "notify_low_video_quality") as notify_mock,
        ):
            result = yt.download_youtube_media(
                "https://www.bilibili.com/video/BV123abc",
                temp,
                "Demo",
                "BV123abc",
                platform="bilibili",
                profile_url="https://space.bilibili.com/1",
            )
            self.assertEqual(result["quality"]["short_side"], 360)
            self.assertIn("BILIBILI_COOKIES_FILE", result["low_quality_warning"])
            notify_mock.assert_called_once()
            self.assertEqual(notify_mock.call_args.kwargs["platform"], "bilibili")
            self.assertEqual(notify_mock.call_args.kwargs["post_id"], "BV123abc")

    def test_is_valid_media_file_limits_ffmpeg_decode_to_30s(self):
        seen_cmds = []

        def fake_subproc(cmd, **kwargs):
            seen_cmds.append(cmd)
            if "ffprobe" in cmd[0]:
                stdout = json.dumps(
                    {
                        "streams": [
                            {"codec_type": "video", "width": 1920, "height": 1080},
                            {"codec_type": "audio"},
                        ],
                        "format": {"duration": "3600.0"},
                    }
                )
                return subprocess.CompletedProcess(cmd, 0, stdout, "")
            return subprocess.CompletedProcess(cmd, 0, "", "")

        with (
            tempfile.TemporaryDirectory() as temp,
            mock.patch.object(yt, "run_command", side_effect=fake_subproc),
        ):
            media = Path(temp) / "video.mp4"
            media.write_bytes(b"video-bytes")
            self.assertTrue(yt.is_valid_media_file(media))

        ffmpeg_cmd = next(cmd for cmd in seen_cmds if "ffmpeg" in cmd[0])
        self.assertIn("-t", ffmpeg_cmd)
        self.assertEqual(ffmpeg_cmd[ffmpeg_cmd.index("-t") + 1], "30")

    def test_primary_failure_uses_clean_fallback_staging(self):
        stages = []

        def command(args, **kwargs):
            stage = Path(args[args.index("--output") + 1]).parent
            if "--skip-download" in args:
                (stage / "video.en.vtt").write_text(VTT)
            else:
                stages.append(stage)
                self.assertEqual(list(stage.iterdir()), [])
                (stage / "video.mp4").write_bytes(b"video")
                if args[0] == "yt-dlp":
                    raise yt.CommandError(args, 1, stderr="HTTP 403 https://cdn.test/?sig=secret")
            return success()

        with (
            tempfile.TemporaryDirectory() as temp,
            mock.patch.object(yt, "find_youtube_downloaders", return_value=BACKENDS),
            mock.patch.object(yt, "run_command", side_effect=command),
            mock.patch.object(yt, "is_valid_media_file", return_value=True),
        ):
            result = yt.download_youtube_media(URL, temp, "Title", "id")
            self.assertEqual(result["backend"], "youtube-dl")
            self.assertEqual(len(stages), 2)
            self.assertNotEqual(stages[0], stages[1])
            self.assertFalse(any(stage.exists() for stage in stages))
            self.assertEqual(result["files"], [str(Path(temp) / "video.mp4")])
            self.assertEqual(result["subtitle_status"], "ok")
            self.assertNotIn("secret", str(result))

    def test_partial_or_invalid_output_never_succeeds(self):
        for name in ("video.mp4.part", "video.f137.mp4", "video.mp4"):
            with (
                self.subTest(name=name),
                tempfile.TemporaryDirectory() as temp,
                mock.patch.object(yt, "find_youtube_downloaders", return_value=BACKENDS),
                mock.patch.object(yt, "is_valid_media_file", return_value=False),
            ):

                def command(args, name=name, **kwargs):
                    stage = Path(args[args.index("--output") + 1]).parent
                    (stage / name).write_bytes(b"partial")
                    return success()

                with mock.patch.object(yt, "run_command", side_effect=command) as run:
                    with self.assertRaisesRegex(RuntimeError, "valid audio/video"):
                        yt.download_youtube_media(URL, temp, "", "id")
                    self.assertEqual(run.call_count, 2)
                self.assertEqual(list(Path(temp).iterdir()), [])

    def test_subtitle_error_keeps_valid_media_and_completed_track(self):
        def command(args, **kwargs):
            stage = Path(args[args.index("--output") + 1]).parent
            if "--skip-download" in args:
                (stage / "video.en.vtt").write_text(VTT)
                (stage / "video.vi.vtt").write_text("<html>blocked</html>")
                raise yt.CommandError(args, 1, stderr="429 https://cdn.test/?token=private")
            (stage / "video.mp4").write_bytes(b"media")
            return success()

        with (
            tempfile.TemporaryDirectory() as temp,
            mock.patch.object(yt, "find_youtube_downloaders", return_value=BACKENDS),
            mock.patch.object(yt, "run_command", side_effect=command) as run,
            mock.patch.object(yt, "is_valid_media_file", return_value=True),
        ):
            result = yt.download_youtube_media(URL, temp, "", "id")
            self.assertEqual(result["backend"], "yt-dlp")
            self.assertEqual(result["subtitle_status"], "partial")
            self.assertEqual(len(result["subtitle_files"]), 1)
            self.assertTrue(Path(result["files"][0]).exists())
            self.assertEqual(run.call_count, 2)
            self.assertNotIn("private", str(result))

    def test_subtitle_timeout_does_not_trigger_media_fallback(self):
        with (
            tempfile.TemporaryDirectory() as temp,
            mock.patch.object(yt, "find_youtube_downloaders", return_value=BACKENDS),
            mock.patch.object(yt, "_run_subtitle_download", side_effect=TimeoutError("timeout")),
        ):

            def media(*args):
                path = Path(args[3]) / "video.mp4"
                path.write_bytes(b"media")
                return str(path)

            with mock.patch.object(yt, "_run_backend_download", side_effect=media) as run:
                result = yt.download_youtube_media(URL, temp, "", "id")
                self.assertEqual(result["subtitle_status"], "failed")
                self.assertEqual(result["backend"], "yt-dlp")
                run.assert_called_once()

    def test_no_backends_returns_error(self):
        with (
            tempfile.TemporaryDirectory() as temp,
            mock.patch.object(yt, "find_youtube_downloaders", return_value=[]),
        ):
            with self.assertRaisesRegex(RuntimeError, "Khong tim thay"):
                yt.download_youtube_media(URL, temp, "", "id")

    def test_missing_ffprobe_fails_closed(self):
        with (
            tempfile.TemporaryDirectory() as temp,
            mock.patch.object(yt.shutil, "which", return_value=None),
        ):
            file = Path(temp) / "video.mp4"
            file.write_bytes(b"media")
            with self.assertRaisesRegex(RuntimeError, "ffprobe"):
                yt.is_valid_media_file(file)

    def test_probe_rejects_audio_only_duration_mismatch_and_decode_failure(self):
        with tempfile.TemporaryDirectory() as temp:
            file = Path(temp) / "video.mp4"
            file.write_bytes(b"media")
            for kinds, duration in [(["audio"], 10), (["audio", "video"], 1)]:
                probe = {
                    "streams": [{"codec_type": kind} for kind in kinds],
                    "format": {"duration": duration},
                }
                with mock.patch.object(yt, "run_command", return_value=success(json.dumps(probe))):
                    self.assertFalse(yt.is_valid_media_file(file, 10))
            probe["format"]["duration"] = 10
            with mock.patch.object(
                yt,
                "run_command",
                side_effect=[
                    success(json.dumps(probe)),
                    yt.CommandError([], 1, stderr="decode failed"),
                ],
            ):
                self.assertFalse(yt.is_valid_media_file(file, 10))

    def test_metadata_fallback_and_channel_playlist_flags(self):
        with (
            mock.patch.object(yt, "find_youtube_downloaders", return_value=BACKENDS),
            mock.patch.object(
                yt,
                "run_command",
                side_effect=[
                    yt.CommandError([], 1),
                    success(json.dumps({"id": "DHjqpvDnNGE", "title": "Title"})),
                ],
            ),
        ):
            self.assertEqual(yt._load_video_info(URL, {})["title"], "Title")
        command = yt._metadata_command("youtube-dl", ["youtube-dl"], URL, limit=5)
        self.assertNotIn("--no-playlist", command)
        self.assertIn("--flat-playlist", command)

    def test_failed_and_dry_run_crawl_markers(self):
        candidate = {"url": URL, "post_id": "DHjqpvDnNGE"}
        for dry_run, status, code in [
            (True, "dry_run", 0),
            (False, "failed_download", 1),
        ]:
            with (
                self.subTest(dry_run=dry_run),
                tempfile.TemporaryDirectory() as temp,
                mock.patch.object(yt, "_load_video_info", return_value={"title": "Title"}),
                mock.patch.object(yt, "history_has_post", return_value=False),
                mock.patch.object(
                    yt, "download_youtube_media", side_effect=RuntimeError("failed")
                ) as download,
                mock.patch.object(yt, "find_youtube_downloaders", return_value=BACKENDS),
                mock.patch.object(yt, "open_chrome") as chrome,
            ):
                result = yt.crawl_yt_video_url(
                    URL, candidate, temp, SimpleNamespace(dry_run=dry_run)
                )
                marker = json.loads((Path(result["output_dir"]) / "crawl_status.json").read_text())
                self.assertEqual(result["exit_code"], code)
                self.assertEqual(marker["status"], status)
                self.assertEqual(marker["media_files"], [])
                chrome.assert_not_called()
                self.assertEqual(download.call_count, 0 if dry_run else 1)

    def test_youtube_cannot_be_delivered_as_text_only(self):
        self.assertTrue(delivery.media_required_for_item({"platform": "youtube"}))

    def test_caption_warning_with_zero_exit_is_not_absence(self):
        process = subprocess.CompletedProcess(
            [],
            0,
            "",
            "WARNING: Unable to download subtitles: HTTP Error 429 https://cdn.test/token",
        )
        with (
            tempfile.TemporaryDirectory() as temp,
            mock.patch.object(yt, "run_command", return_value=process),
        ):
            files, error = yt._run_subtitle_download(
                "youtube-dl", ["youtube-dl"], URL, temp, "video", "en,vi"
            )
        self.assertEqual(files, [])
        self.assertIn("429", error)
        self.assertNotIn("cdn.test", error)

    def test_delivery_accepts_only_current_validated_media(self):
        for status in ("crawled", "failed_download", "dry_run", "downloading"):
            with self.subTest(status=status), tempfile.TemporaryDirectory() as temp:
                root = Path(temp)
                output = root / "post"
                output.mkdir()
                (root / "reports").mkdir()
                (output / "stale.mp4").write_bytes(b"stale")
                media = output / "video.mp4"
                media.write_bytes(b"validated")
                yt._write_youtube_status(
                    output, URL, "DHjqpvDnNGE", status, {"backend": "yt-dlp", "files": [str(media)]}
                )
                completed = subprocess.CompletedProcess(
                    [], 0, f"===== OUTPUT FOLDER =====\n{output}\n", ""
                )
                with mock.patch.object(manage_crawl.subprocess, "run", return_value=completed):
                    result = manage_crawl.run_crawler_target(
                        {
                            "profile_url": URL,
                            "platform": "youtube",
                            "topic_name": "test",
                            "thread_id": 1,
                        },
                        set(),
                        0,
                        None,
                        root / "reports",
                        root,
                        180,
                        False,
                    )
                items = result["items"]
                self.assertEqual(len(items), 1)
                self.assertEqual(
                    items[0]["media_paths"], [str(media)] if status == "crawled" else []
                )
                sendable, failed = delivery.split_sendable_items(items)
                self.assertEqual(len(sendable), int(status == "crawled"))
                self.assertEqual(len(failed), int(status != "crawled"))

    def test_fallback_borrows_one_tab_and_leaves_profile_running(self):
        with (
            mock.patch.object(yt, "find_youtube_downloaders", return_value=[]),
            mock.patch.object(yt, "find_running_chrome_devtools", return_value=(9123, "mock")),
            mock.patch.object(yt, "register_chrome_lease", return_value=None),
            mock.patch.object(yt, "open_cdp_tab", return_value=("new-tab", "mock")),
            mock.patch.object(yt, "CDPClient"),
            mock.patch.object(yt, "extract_first_video_with_chrome", return_value=None),
            mock.patch.object(yt, "close_cdp_tab") as close,
            mock.patch.object(yt, "open_chrome") as launch,
            mock.patch.object(yt, "terminate_browser_process") as terminate,
        ):
            self.assertEqual(yt.fetch_yt_metadata("https://www.youtube.com/@example"), [])
            launch.assert_not_called()
            terminate.assert_not_called()
            close.assert_called_once_with(9123, "new-tab")

    def test_command_timeout_is_redacted(self):
        with self.assertRaisesRegex(TimeoutError, "exceeded") as error:
            yt.run_command(
                [
                    sys.executable,
                    "-c",
                    "import time; time.sleep(10)",
                    "https://cdn.test/?secret=hidden",
                ],
                timeout=0.05,
            )
        self.assertNotIn("hidden", str(error.exception))


if __name__ == "__main__":
    unittest.main()
