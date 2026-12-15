import asyncio
import json
import os
import tempfile
import unittest
import urllib.parse
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from feedcrawler import media_quality as mq
from feedcrawler.platforms import direct_api


class MediaQualityRankingTests(unittest.TestCase):
    def test_tiktok_prefers_1080p_bitrate_info_over_540p_play_addr(self):
        content = SimpleNamespace(
            raw={
                "video": {
                    "width": 576,
                    "height": 1024,
                    "ratio": "540p",
                    "playAddr": "https://cdn.example/default_540.mp4",
                    "downloadAddr": "https://cdn.example/watermark_1080.mp4",
                    "bitrateInfo": [
                        {
                            "GearName": "lower_540_0",
                            "Bitrate": 450_000,
                            "CodecType": "h264",
                            "PlayAddr": {
                                "Width": 576,
                                "Height": 1024,
                                "DataSize": 1_500_000,
                                "UrlList": ["https://cdn.example/lower_540.mp4"],
                            },
                        },
                        {
                            "GearName": "adapt_lowest_1080_1",
                            "Bitrate": 1_200_000,
                            "CodecType": "h265_hvc1",
                            "PlayAddr": {
                                "Width": 1080,
                                "Height": 1920,
                                "DataSize": 4_200_000,
                                "UrlList": ["https://cdn.example/lowest_1080.mp4"],
                            },
                        },
                        {
                            "GearName": "normal_1080_0",
                            "Bitrate": 2_400_000,
                            "CodecType": "h265_hvc1",
                            "PlayAddr": {
                                "Width": 1080,
                                "Height": 1920,
                                "DataSize": 8_400_000,
                                "UrlList": [
                                    "https://cdn.example/normal_1080_a.mp4",
                                    "https://cdn.example/normal_1080_b.mp4",
                                ],
                            },
                        },
                        {
                            "GearName": "normal_720_0",
                            "Bitrate": 1_100_000,
                            "CodecType": "h264",
                            "PlayAddr": {
                                "Width": 720,
                                "Height": 1280,
                                "DataSize": 3_800_000,
                                "UrlList": ["https://cdn.example/normal_720.mp4"],
                            },
                        },
                    ],
                }
            }
        )
        media = {
            "video": {
                "url": "https://cdn.example/default_540.mp4",
                "urls": ["https://cdn.example/default_540.mp4"],
                "width": 576,
                "height": 1024,
                "watermark": False,
            }
        }

        ranked = mq.rank_direct_api_video_streams("tiktok", media, content, min_short_side=720)
        self.assertEqual(ranked["available_max_short_side"], 1080)
        preferred_urls = [entry["url"] for entry in ranked["preferred_streams"]]
        fallback_urls = [entry["url"] for entry in ranked["fallback_streams"]]

        self.assertEqual(
            preferred_urls[:3],
            [
                "https://cdn.example/normal_1080_a.mp4",
                "https://cdn.example/lowest_1080.mp4",
                "https://cdn.example/normal_720.mp4",
            ],
        )
        # Watermarked downloadAddr is NOT included in clean preferred streams
        self.assertNotIn("https://cdn.example/watermark_1080.mp4", preferred_urls)
        self.assertIn("https://cdn.example/default_540.mp4", fallback_urls)
        self.assertIn("https://cdn.example/lower_540.mp4", fallback_urls)

    def test_douyin_prefers_highest_bitrate_clean_stream_and_excludes_download_addr(self):
        content = SimpleNamespace(
            raw={
                "video": {
                    "width": 720,
                    "height": 1280,
                    "ratio": "720p",
                    "play_addr": {
                        "width": 720,
                        "height": 1280,
                        "url_list": ["https://dy.example/play_720.mp4"],
                    },
                    "download_addr": {
                        "width": 2160,
                        "height": 3840,
                        "url_list": ["https://dy.example/watermarked_4k.mp4"],
                    },
                    "bit_rate": [
                        {
                            "gear_name": "normal_720_0",
                            "bit_rate": 1_100_000,
                            "is_h265": 0,
                            "FPS": 30,
                            "play_addr": {
                                "width": 720,
                                "height": 1280,
                                "data_size": 3_000_000,
                                "url_list": ["https://dy.example/br_720.mp4"],
                            },
                        },
                        {
                            "gear_name": "normal_1080_0",
                            "bit_rate": 3_800_000,
                            "is_h265": 1,
                            "FPS": 60,
                            "play_addr": {
                                "width": 1080,
                                "height": 1920,
                                "data_size": 12_000_000,
                                "url_list": ["https://dy.example/br_1080_60.mp4"],
                            },
                        },
                        {
                            "gear_name": "normal_540_0",
                            "bit_rate": 600_000,
                            "is_h265": 0,
                            "play_addr": {
                                "width": 540,
                                "height": 960,
                                "data_size": 1_800_000,
                                "url_list": ["https://dy.example/br_540.mp4"],
                            },
                        },
                    ],
                }
            }
        )
        ranked = mq.rank_direct_api_video_streams("douyin", {}, content, min_short_side=720)
        self.assertEqual(ranked["available_max_short_side"], 1080)
        all_urls = [u for entry in ranked["ranked_streams"] for u in entry["urls"]]
        self.assertNotIn("https://dy.example/watermarked_4k.mp4", all_urls)
        self.assertEqual(ranked["preferred_streams"][0]["url"], "https://dy.example/br_1080_60.mp4")
        self.assertEqual(
            [s["url"] for s in ranked["fallback_streams"]], ["https://dy.example/br_540.mp4"]
        )

    def test_douyin_caps_preferred_streams_at_1440p_and_skips_4k(self):
        def _make_content(include_1440: bool):
            gears = [
                {
                    "gear_name": "origin_4k_0",
                    "bit_rate": 12_000_000,
                    "play_addr": {
                        "width": 2160,
                        "height": 3840,
                        "url_list": ["https://dy.example/br_4k.mp4"],
                    },
                },
                {
                    "gear_name": "normal_1080_0",
                    "bit_rate": 4_000_000,
                    "play_addr": {
                        "width": 1080,
                        "height": 1920,
                        "url_list": ["https://dy.example/br_1080.mp4"],
                    },
                },
                {
                    "gear_name": "normal_540_0",
                    "bit_rate": 800_000,
                    "play_addr": {
                        "width": 540,
                        "height": 960,
                        "url_list": ["https://dy.example/br_540.mp4"],
                    },
                },
            ]
            if include_1440:
                gears.append(
                    {
                        "gear_name": "normal_1440_0",
                        "bit_rate": 7_000_000,
                        "play_addr": {
                            "width": 1440,
                            "height": 2560,
                            "url_list": ["https://dy.example/br_1440.mp4"],
                        },
                    }
                )
            return SimpleNamespace(raw={"video": {"bit_rate": gears}})

        # With 4K + 1440p + 1080p + 540p -> prefers 1440p, then 1080p; 4K deferred to last fallback
        ranked = mq.rank_direct_api_video_streams("douyin", {}, _make_content(True))
        self.assertEqual(ranked["available_max_short_side"], 2160)
        self.assertEqual(ranked["target_max_short_side"], 1440)
        self.assertEqual(ranked["max_short_side_cap"], 1440)
        self.assertEqual(
            [s["url"] for s in ranked["preferred_streams"]],
            ["https://dy.example/br_1440.mp4", "https://dy.example/br_1080.mp4"],
        )
        self.assertEqual(
            [s["url"] for s in ranked["fallback_streams"]],
            ["https://dy.example/br_540.mp4", "https://dy.example/br_4k.mp4"],
        )

        # Without 1440p -> picks 1080p instead of jumping to 4K
        ranked_no_2k = mq.rank_direct_api_video_streams("douyin", {}, _make_content(False))
        self.assertEqual(ranked_no_2k["target_max_short_side"], 1080)
        self.assertEqual(
            [s["url"] for s in ranked_no_2k["preferred_streams"]],
            ["https://dy.example/br_1080.mp4"],
        )

        # Uncapped override (max_short_side=0) keeps 4K first
        ranked_uncapped = mq.rank_direct_api_video_streams(
            "douyin", {}, _make_content(True), max_short_side=0
        )
        self.assertIsNone(ranked_uncapped["max_short_side_cap"])
        self.assertEqual(
            ranked_uncapped["preferred_streams"][0]["url"], "https://dy.example/br_4k.mp4"
        )

    def test_build_low_quality_warning_diagnostics(self):
        q540 = {
            "width": 576,
            "height": 1024,
            "short_side": 576,
            "video_codec": "h264",
            "audio_codec": "aac",
            "audio_bitrate_kbps": 32,
        }
        msg_source_cap = mq.build_low_quality_warning(
            platform="tiktok",
            quality=q540,
            available_max_short_side=576,
        )
        self.assertIn("576×1024", msg_source_cap)
        self.assertIn("chỉ cung cấp tối đa 576p", msg_source_cap)

        msg_fallback = mq.build_low_quality_warning(
            platform="tiktok",
            quality=q540,
            available_max_short_side=1080,
            fallback_errors=["video_http_403"],
        )
        self.assertIn("Nguồn có bản 1080p", msg_fallback)
        self.assertIn("video_http_403", msg_fallback)

        msg_bili = mq.build_low_quality_warning(
            platform="bilibili",
            quality={"width": 640, "height": 360, "short_side": 360, "video_codec": "avc1"},
        )
        self.assertIn("BILIBILI_COOKIES_FILE", msg_bili)


class DirectClientQualityDownloadTests(unittest.TestCase):
    def _make_client(self, platform="tiktok"):
        args = SimpleNamespace(
            profile=None,
            debug_port=9222,
            chrome_bin="/bin/chrome",
            shared_browser=None,
            debug=False,
        )
        return direct_api.DirectClient(platform, "https://www.tiktok.com/@demo/video/1", args)

    def test_download_prefers_1080p_and_sets_no_warning(self):
        client = self._make_client("tiktok")
        content = SimpleNamespace(
            content_id="1",
            media=SimpleNamespace(
                model_dump=lambda mode="json": {
                    "video": {
                        "url": "https://v16m.tiktokcdn.com/540.mp4",
                        "urls": ["https://v16m.tiktokcdn.com/540.mp4"],
                        "watermark": False,
                    },
                    "streams": [],
                    "images": [],
                }
            ),
            raw={
                "video": {
                    "width": 576,
                    "height": 1024,
                    "playAddr": "https://v16m.tiktokcdn.com/540.mp4",
                    "bitrateInfo": [
                        {
                            "GearName": "normal_1080_0",
                            "Bitrate": 2_000_000,
                            "PlayAddr": {
                                "Width": 1080,
                                "Height": 1920,
                                "UrlList": ["https://v16m.tiktokcdn.com/1080.mp4"],
                            },
                        }
                    ],
                }
            },
        )
        tried: list[list[str]] = []

        async def fake_transfer(http, platform, identity, item, target, **_kwargs):
            tried.append(list(item.mirrors))
            target.write_bytes(b"valid-1080-video")
            return target

        probe_1080 = {
            "width": 1080,
            "height": 1920,
            "short_side": 1080,
            "long_side": 1920,
            "video_codec": "hevc",
            "video_bitrate_kbps": 2000,
            "audio_codec": "aac",
            "audio_bitrate_kbps": 128,
            "has_audio": True,
            "duration_sec": 12.0,
            "size_bytes": 16,
        }
        with (
            tempfile.TemporaryDirectory() as tmp,
            mock.patch.object(direct_api, "transfer_file", side_effect=fake_transfer),
            mock.patch.object(direct_api, "probe_video_quality", return_value=probe_1080),
        ):
            files = asyncio.run(client.download(content, Path(tmp)))

        self.assertEqual(files, ["video.mp4"])
        self.assertEqual(tried, [["https://v16m.tiktokcdn.com/1080.mp4"]])
        self.assertEqual(client.last_video_quality["short_side"], 1080)
        self.assertIsNone(client.last_low_quality_warning)

    def test_download_exhausts_720_plus_before_falling_back_to_540_with_warning(self):
        client = self._make_client("tiktok")
        content = SimpleNamespace(
            content_id="2",
            media=SimpleNamespace(
                model_dump=lambda mode="json": {
                    "video": {
                        "url": "https://v16m.tiktokcdn.com/540.mp4",
                        "urls": ["https://v16m.tiktokcdn.com/540.mp4"],
                        "watermark": False,
                    },
                    "streams": [],
                    "images": [],
                }
            ),
            raw={
                "video": {
                    "width": 576,
                    "height": 1024,
                    "playAddr": "https://v16m.tiktokcdn.com/540.mp4",
                    "bitrateInfo": [
                        {
                            "GearName": "normal_1080_0",
                            "Bitrate": 2_000_000,
                            "PlayAddr": {
                                "Width": 1080,
                                "Height": 1920,
                                "UrlList": ["https://v16m.tiktokcdn.com/1080.mp4"],
                            },
                        },
                        {
                            "GearName": "normal_720_0",
                            "Bitrate": 1_000_000,
                            "PlayAddr": {
                                "Width": 720,
                                "Height": 1280,
                                "UrlList": ["https://v16m.tiktokcdn.com/720.mp4"],
                            },
                        },
                    ],
                }
            },
        )
        tried_tiers: list[list[str]] = []

        async def fake_transfer(http, platform, identity, item, target, **_kwargs):
            urls = list(item.mirrors)
            tried_tiers.append(urls)
            if any("1080" in u or "720" in u for u in urls):
                raise direct_api.CrawlError("video_http_403")
            target.write_bytes(b"fallback-540-video")
            return target

        probe_540 = {
            "width": 576,
            "height": 1024,
            "short_side": 576,
            "long_side": 1024,
            "video_codec": "h264",
            "video_bitrate_kbps": 500,
            "audio_codec": "aac",
            "audio_bitrate_kbps": 32,
            "has_audio": True,
            "duration_sec": 12.0,
            "size_bytes": 18,
        }
        with (
            tempfile.TemporaryDirectory() as tmp,
            mock.patch.object(direct_api, "transfer_file", side_effect=fake_transfer),
            mock.patch.object(direct_api, "probe_video_quality", return_value=probe_540),
        ):
            files = asyncio.run(client.download(content, Path(tmp)))

        self.assertEqual(files, ["video.mp4"])
        # Each resolution tier is exhausted in descending order: 1080p -> 720p -> <720p fallback
        self.assertEqual(
            tried_tiers,
            [
                ["https://v16m.tiktokcdn.com/1080.mp4"],
                ["https://v16m.tiktokcdn.com/720.mp4"],
                ["https://v16m.tiktokcdn.com/540.mp4"],
            ],
        )
        self.assertEqual(client.last_video_quality["short_side"], 576)
        self.assertIsNotNone(client.last_low_quality_warning)
        self.assertIn("Nguồn có bản 1080p", client.last_low_quality_warning)
        self.assertIn("video_http_403", client.last_low_quality_warning)

    def test_download_warns_when_1080p_video_has_no_audio(self):
        client = self._make_client("douyin")
        content = SimpleNamespace(
            content_id="3",
            media=SimpleNamespace(
                model_dump=lambda mode="json": {
                    "video": {
                        "url": "https://v9.douyinvod.com/mute_1080.mp4",
                        "urls": ["https://v9.douyinvod.com/mute_1080.mp4"],
                        "width": 1920,
                        "height": 1080,
                        "watermark": False,
                    },
                    "streams": [],
                    "images": [],
                }
            ),
            raw=None,
        )

        async def fake_transfer(http, platform, identity, item, target, **_kwargs):
            target.write_bytes(b"mute-1080")
            return target

        probe_mute_1080 = {
            "width": 1920,
            "height": 1080,
            "short_side": 1080,
            "long_side": 1920,
            "video_codec": "h264",
            "video_bitrate_kbps": 2200,
            "audio_codec": None,
            "audio_bitrate_kbps": None,
            "has_audio": False,
            "duration_sec": 15.0,
            "size_bytes": 9,
        }
        with (
            tempfile.TemporaryDirectory() as tmp,
            mock.patch.object(direct_api, "transfer_file", side_effect=fake_transfer),
            mock.patch.object(direct_api, "probe_video_quality", return_value=probe_mute_1080),
        ):
            files = asyncio.run(client.download(content, Path(tmp)))

        self.assertEqual(files, ["video.mp4"])
        self.assertFalse(mq.is_below_min_quality(probe_mute_1080))
        self.assertTrue(mq.is_missing_audio(probe_mute_1080))
        self.assertTrue(mq.needs_quality_warning(probe_mute_1080))
        self.assertIsNotNone(client.last_low_quality_warning)
        self.assertIn("không có âm thanh", client.last_low_quality_warning)
        self.assertIn("không có track âm thanh", client.last_low_quality_warning)


class QualityAlertNotificationTests(unittest.TestCase):
    def test_notify_low_video_quality_priority_and_dedupe(self):
        sent_payloads: list[dict[str, str]] = []

        class _FakeResp:
            status = 200

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

        def fake_urlopen(request, timeout=15):
            parsed = dict(urllib.parse.parse_qsl(request.data.decode("utf-8")))
            sent_payloads.append(parsed)
            return _FakeResp()

        with tempfile.TemporaryDirectory() as tmp:
            env = {
                "BOT_TOKEN": "test-bot-token",
                "GROUP_CHAT_ID": "-100999",
                "ADMIN_USER_ID": "123456",
                "QUALITY_ALERT_CHAT_ID": "777888",
            }
            t0 = datetime(2026, 12, 6, 10, 0, tzinfo=UTC)
            with mock.patch.dict(os.environ, env, clear=False):
                # 1. Explicit chat_id overrides env vars
                ok1 = mq.notify_low_video_quality(
                    platform="tiktok",
                    post_id="999",
                    quality={"width": 540, "height": 960, "short_side": 540},
                    warning_text="Chỉ đạt 540x960 (540p < 720p).",
                    post_url="https://www.tiktok.com/@a/video/999",
                    profile_url="https://www.tiktok.com/@a",
                    context="daily crawl",
                    chat_id="555000",
                    data_dir=tmp,
                    now=t0,
                    urlopen_fn=fake_urlopen,
                )
                self.assertTrue(ok1)
                self.assertEqual(len(sent_payloads), 1)
                self.assertEqual(sent_payloads[0]["chat_id"], "555000")
                self.assertIn("540x960", sent_payloads[0]["text"])
                self.assertIn("tiktok:999", sent_payloads[0]["text"])

                # 2. Same post within 24h is deduped
                ok2 = mq.notify_low_video_quality(
                    platform="tiktok",
                    post_id="999",
                    quality={"width": 540, "height": 960, "short_side": 540},
                    warning_text="Chỉ đạt 540x960 (540p < 720p).",
                    data_dir=tmp,
                    now=t0 + timedelta(hours=1),
                    urlopen_fn=fake_urlopen,
                )
                self.assertFalse(ok2)
                self.assertEqual(len(sent_payloads), 1)

                # 3. After 24h window, QUALITY_ALERT_CHAT_ID is used when chat_id is None
                ok3 = mq.notify_low_video_quality(
                    platform="tiktok",
                    post_id="999",
                    quality={"width": 540, "height": 960, "short_side": 540},
                    warning_text="Chỉ đạt 540x960 (540p < 720p).",
                    data_dir=tmp,
                    now=t0 + timedelta(hours=25),
                    urlopen_fn=fake_urlopen,
                )
                self.assertTrue(ok3)
                self.assertEqual(len(sent_payloads), 2)
                self.assertEqual(sent_payloads[1]["chat_id"], "777888")

                # 4. State file persisted
                state_file = Path(tmp) / "_state" / "quality_alerts.json"
                self.assertTrue(state_file.is_file())
                state = json.loads(state_file.read_text(encoding="utf-8"))
                self.assertIn("tiktok:999", state)

    def test_notify_respects_disabled_flag_and_fallback_to_group_chat(self):
        calls = []

        class _FakeResp:
            status = 200

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

        def fake_urlopen(request, timeout=15):
            calls.append(dict(urllib.parse.parse_qsl(request.data.decode("utf-8"))))
            return _FakeResp()

        with tempfile.TemporaryDirectory() as tmp:
            clean_env = {
                "BOT_TOKEN": "tok",
                "GROUP_CHAT_ID": "-100123",
                "ADMIN_USER_ID": "",
                "QUALITY_ALERT_CHAT_ID": "",
                "QUALITY_ALERT_ENABLED": "false",
            }
            with mock.patch.dict(os.environ, clean_env, clear=False):
                self.assertFalse(
                    mq.notify_low_video_quality(
                        platform="youtube",
                        post_id="abc",
                        quality={"short_side": 360},
                        warning_text="360p",
                        data_dir=tmp,
                        urlopen_fn=fake_urlopen,
                    )
                )
                self.assertEqual(calls, [])

            clean_env["QUALITY_ALERT_ENABLED"] = "true"
            with mock.patch.dict(os.environ, clean_env, clear=False):
                ok = mq.notify_low_video_quality(
                    platform="youtube",
                    post_id="abc",
                    quality={"short_side": 360},
                    warning_text="360p",
                    thread_id=42,
                    data_dir=tmp,
                    urlopen_fn=fake_urlopen,
                )
                self.assertTrue(ok)
                self.assertEqual(calls[0]["chat_id"], "-100123")
                self.assertEqual(calls[0]["message_thread_id"], "42")


if __name__ == "__main__":
    unittest.main()
