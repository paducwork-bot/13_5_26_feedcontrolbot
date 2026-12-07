import asyncio
import json
import subprocess
import tempfile
import unittest
from argparse import Namespace
from pathlib import Path
from unittest import mock

from feedcrawler import manage_crawl
from feedcrawler.platforms import direct_api as api


class VideoTimeoutTests(unittest.IsolatedAsyncioTestCase):
    async def test_each_post_gets_fresh_budget_and_continues_after_timeout(self):
        for platform in ("tiktok", "douyin"):
            profile = api.ORIGINS[platform] + "user/demo"
            candidates = [
                {"url": profile + "/video/" + str(i), "post_id": str(i)} for i in range(1, 4)
            ]
            client = mock.MagicMock()
            client.open = mock.AsyncMock()
            client.close = mock.AsyncMock()
            client.discover = mock.AsyncMock(return_value=candidates)

            async def crawl(_client, _platform, _profile, candidate, _output, _dry):
                await asyncio.sleep(2 if candidate["post_id"] == "2" else 0.05)
                return ["video.mp4"]

            with (
                tempfile.TemporaryDirectory() as temp,
                mock.patch.object(api, "crawl_post", side_effect=crawl),
            ):
                results = await api.crawl_targets_async(
                    platform,
                    profile,
                    set(),
                    5,
                    Namespace(output_dir=temp, timeout_seconds=1),
                    client_factory=lambda *args, client=client: client,
                )
                self.assertEqual([r["exit_code"] for r in results], [0, 1, 0])
                debug = json.loads((Path(results[1]["output_dir"]) / "debug.json").read_text())
                self.assertEqual(debug["error"], "video_timeout")
                client.close.assert_awaited_once()

    async def test_history_skips_detail_and_dedupe_keeps_single_post(self):
        profile = "https://www.tiktok.com/@demo"
        candidates = [{"url": profile + "/video/" + str(i), "post_id": str(i)} for i in (1, 1, 2)]
        client = mock.MagicMock(
            open=mock.AsyncMock(),
            close=mock.AsyncMock(),
            discover=mock.AsyncMock(return_value=candidates),
        )
        with (
            tempfile.TemporaryDirectory() as temp,
            mock.patch.object(
                api, "crawl_post", new_callable=mock.AsyncMock, return_value=["v.mp4"]
            ) as crawl,
        ):
            results = await api.crawl_targets_async(
                "tiktok",
                profile,
                {"tiktok:1"},
                5,
                Namespace(output_dir=temp, timeout_seconds=1),
                client_factory=lambda *args: client,
            )
        self.assertEqual(len(results), 1)
        self.assertEqual(results[0]["candidate"]["post_id"], "2")
        crawl.assert_awaited_once()

    async def test_session_failure_always_closes_browser(self):
        client = mock.MagicMock(
            open=mock.AsyncMock(side_effect=api.CrawlError("session_failed")),
            close=mock.AsyncMock(),
        )
        with self.assertRaises(api.CrawlError):
            await api.crawl_targets_async(
                "douyin", "https://www.douyin.com/video/1", client_factory=lambda *a: client
            )
        client.close.assert_awaited_once()

    def test_runner_has_no_profile_deadline_and_keeps_partial_results(self):
        for platform in ("tiktok", "douyin"):
            with tempfile.TemporaryDirectory() as temp:
                root = Path(temp)
                (root / "reports").mkdir()
                output = root / "123"
                output.mkdir()
                (output / "video.mp4").write_bytes(b"complete")
                completed = subprocess.CompletedProcess(
                    [], 1, f"===== OUTPUT FOLDER =====\n{output}\n", ""
                )
                with mock.patch.object(
                    manage_crawl.subprocess, "run", return_value=completed
                ) as run:
                    result = manage_crawl.run_crawler_target(
                        {
                            "profile_url": api.ORIGINS[platform] + "user/demo",
                            "platform": platform,
                            "topic_name": "test",
                            "thread_id": 1,
                        },
                        set(),
                        0,
                        None,
                        root / "reports",
                        root,
                        1,
                        False,
                    )
                self.assertIsNone(run.call_args.kwargs["timeout"])
                self.assertEqual(len(result["items"]), 1)
                self.assertEqual(result["items"][0]["video_id"], platform + ":123")

    def test_failed_post_cannot_deliver_stale_or_pending_media(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            output = root / "123"
            (output / ".pending").mkdir(parents=True)
            (root / "reports").mkdir()
            (output / "stale.mp4").write_bytes(b"old")
            (output / ".pending/image-01.jpg").write_bytes(b"partial album")
            api.write_crawl_marker(
                output,
                "douyin",
                "https://www.douyin.com/user/demo",
                "123",
                status="failed_download",
            )
            completed = subprocess.CompletedProcess(
                [], 1, f"===== OUTPUT FOLDER =====\n{output}\n", ""
            )
            with mock.patch.object(manage_crawl.subprocess, "run", return_value=completed):
                result = manage_crawl.run_crawler_target(
                    {
                        "profile_url": "https://www.douyin.com/user/demo",
                        "platform": "douyin",
                        "topic_name": "test",
                        "thread_id": 1,
                    },
                    set(),
                    0,
                    None,
                    root / "reports",
                    root,
                    1,
                    False,
                )
            self.assertEqual(result["items"][0]["media_paths"], [])
            self.assertEqual(result["items"][0]["crawl_status"], "failed_download")

    def test_youtube_and_bilibili_hard_timeout_scales_with_scan_limit(self):
        cases = [
            ("youtube", "https://www.youtube.com/channel/UC1234567890"),
            ("bilibili", "https://space.bilibili.com/123456"),
        ]
        for platform, profile_url in cases:
            with tempfile.TemporaryDirectory() as temp:
                root = Path(temp)
                (root / "reports").mkdir()
                completed = subprocess.CompletedProcess([], 0, "===== NO NEW TARGETS =====\n", "")
                with (
                    mock.patch.object(manage_crawl, "default_scan_limit", return_value=10),
                    mock.patch.object(
                        manage_crawl.subprocess, "run", return_value=completed
                    ) as run,
                ):
                    manage_crawl.run_crawler_target(
                        {
                            "profile_url": profile_url,
                            "platform": platform,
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
                self.assertEqual(run.call_args.kwargs["timeout"], 1860)


if __name__ == "__main__":
    unittest.main()
