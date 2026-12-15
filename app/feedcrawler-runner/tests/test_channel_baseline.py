"""Unit tests for 30d/50-video median baseline, pagination, silent auto-approve & backfill."""

from __future__ import annotations

import tempfile
import unittest
from argparse import Namespace
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from feedcrawler import (
    account_pools,
    account_sample_warehouse,
    channel_baseline,
    manage_crawl,
    platform_guard,
    warehouse,
)
from feedcrawler.platforms import bilibili as crawl_bilibili
from feedcrawler.platforms import direct_api
from feedcrawler.platforms import youtube as crawl_youtube


def _iso(dt: datetime) -> str:
    return dt.astimezone(UTC).isoformat(timespec="seconds").replace("+00:00", "Z")


class ChannelBaselineUnitTests(unittest.TestCase):
    def test_tiktok_median_views_excludes_under_5d_and_filters_flops(self):
        now = datetime(2026, 12, 8, 12, 0, tzinfo=UTC)
        posts = [
            # 2 immature posts (< 5 days / 120h) -> deferred, NOT in median
            {
                "post_id": "fresh1",
                "url": "https://www.tiktok.com/@demo/video/fresh1",
                "published_at": _iso(now - timedelta(days=1)),
                "views": 100,
                "likes": 5,
            },
            {
                "post_id": "fresh2",
                "url": "https://www.tiktok.com/@demo/video/fresh2",
                "published_at": _iso(now - timedelta(days=4, hours=23)),
                "views": 200,
                "likes": 10,
            },
            # 7 mature posts in 5..30d window:
            # views = [2000, 5000, 8000, 10000, 12000, 20000, 1_000_000] -> median = 10000
            # threshold (80%) = 8000 -> keeps 8000, 10000, 12000, 20000, 1M; skips 2000 & 5000
            *[
                {
                    "post_id": f"m{idx}",
                    "url": f"https://www.tiktok.com/@demo/video/m{idx}",
                    "published_at": _iso(now - timedelta(days=6 + idx * 3)),
                    "views": views,
                    "likes": views // 10,
                }
                for idx, views in enumerate(
                    [2_000, 5_000, 8_000, 10_000, 12_000, 20_000, 1_000_000]
                )
            ],
            # 1 old post (> 30 days) -> outside window (since 7 >= 5 mature in window)
            {
                "post_id": "old1",
                "url": "https://www.tiktok.com/@demo/video/old1",
                "published_at": _iso(now - timedelta(days=45)),
                "views": 999_999,
                "likes": 50_000,
            },
        ]

        fresh, skipped, report = channel_baseline.select_channel_quality_candidates(
            "tiktok",
            posts,
            history_ids=set(),
            min_likes_floor=0,
            now=now,
        )
        self.assertEqual(report["metric"], "views")
        self.assertEqual(report["baseline_median"], 10_000.0)
        self.assertEqual(report["threshold"], 8_000.0)
        self.assertEqual(report["too_fresh_count"], 2)
        self.assertEqual(report["baseline_sample_count"], 7)
        self.assertFalse(report["used_low_freq_fallback"])

        kept_ids = {p["post_id"] for p in fresh}
        self.assertEqual(kept_ids, {"m2", "m3", "m4", "m5", "m6"})
        skipped_by_reason: dict[str, set[str]] = {}
        for item in skipped:
            skipped_by_reason.setdefault(item["skip_reason"], set()).add(item["post_id"])
        self.assertEqual(skipped_by_reason["too_fresh"], {"fresh1", "fresh2"})
        self.assertEqual(skipped_by_reason["below_baseline"], {"m0", "m1"})
        self.assertEqual(skipped_by_reason["outside_window"], {"old1"})

    def test_douyin_uses_likes_when_views_are_zero_or_missing(self):
        now = datetime(2026, 12, 8, 12, 0, tzinfo=UTC)
        posts = [
            {
                "post_id": f"dy{idx}",
                "url": f"https://www.douyin.com/video/dy{idx}",
                "published_at": _iso(now - timedelta(days=6 + idx * 2)),
                "views": 0,
                "likes": likes,
            }
            for idx, likes in enumerate([300, 700, 1_000, 1_200, 2_500])
        ]
        # Median likes = 1000, threshold (80%) = 800 -> keeps 1000, 1200, 2500
        fresh, skipped, report = channel_baseline.select_channel_quality_candidates(
            "douyin", posts, history_ids=set(), min_likes_floor=0, now=now
        )
        self.assertEqual(report["metric"], "likes")
        self.assertEqual(report["baseline_median"], 1_000.0)
        self.assertEqual(report["threshold"], 800.0)
        self.assertEqual({p["post_id"] for p in fresh}, {"dy2", "dy3", "dy4"})
        self.assertEqual(
            {p["post_id"] for p in skipped if p["skip_reason"] == "below_baseline"},
            {"dy0", "dy1"},
        )

    def test_baseline_computed_before_history_dedupe_prevents_median_collapse(self):
        now = datetime(2026, 12, 8, 12, 0, tzinfo=UTC)
        posts = [
            # 4 already-downloaded strong videos (50K..80K)
            *[
                {
                    "post_id": f"prev{i}",
                    "url": f"https://www.tiktok.com/@demo/video/prev{i}",
                    "published_at": _iso(now - timedelta(days=15 + i)),
                    "views": 50_000 + i * 10_000,
                }
                for i in range(4)
            ],
            # 1 old flop already skipped earlier (10K)
            {
                "post_id": "prev_flop",
                "url": "https://www.tiktok.com/@demo/video/prev_flop",
                "published_at": _iso(now - timedelta(days=20)),
                "views": 10_000,
            },
            # 2 newly matured videos: one good (55K), one flop (12K)
            {
                "post_id": "new_good",
                "url": "https://www.tiktok.com/@demo/video/new_good",
                "published_at": _iso(now - timedelta(days=6)),
                "views": 55_000,
            },
            {
                "post_id": "new_flop",
                "url": "https://www.tiktok.com/@demo/video/new_flop",
                "published_at": _iso(now - timedelta(days=7)),
                "views": 12_000,
            },
        ]
        # All 7 views: [10k, 12k, 50k, 55k, 60k, 70k, 80k] -> median = 55k, threshold = 44k
        history = {f"tiktok:prev{i}" for i in range(4)}
        fresh, skipped, report = channel_baseline.select_channel_quality_candidates(
            "tiktok", posts, history_ids=history, now=now
        )
        self.assertEqual(report["baseline_median"], 55_000.0)
        self.assertEqual([p["post_id"] for p in fresh], ["new_good"])
        self.assertEqual(
            {p["post_id"] for p in skipped if p["skip_reason"] == "below_baseline"},
            {"prev_flop", "new_flop"},
        )
        self.assertEqual(
            {p["post_id"] for p in skipped if p["skip_reason"] == "history"},
            {f"prev{i}" for i in range(4)},
        )

    def test_low_frequency_fallback_and_pinned_outlier_protection(self):
        now = datetime(2026, 12, 8, 12, 0, tzinfo=UTC)
        posts = [
            # Old pinned viral outlier (1 year ago, 5M views) should not poison fallback baseline
            {
                "post_id": "pinned",
                "url": "https://www.tiktok.com/@slow/video/pinned",
                "published_at": _iso(now - timedelta(days=365)),
                "views": 5_000_000,
            },
            # Only 2 mature videos in the 30-day window (< min_samples=5)
            {
                "post_id": "w1",
                "url": "https://www.tiktok.com/@slow/video/w1",
                "published_at": _iso(now - timedelta(days=10)),
                "views": 11_000,
            },
            {
                "post_id": "w2",
                "url": "https://www.tiktok.com/@slow/video/w2",
                "published_at": _iso(now - timedelta(days=25)),
                "views": 4_000,
            },
            # 6 older mature videos (35..85 days ago) around 10k views
            *[
                {
                    "post_id": f"o{i}",
                    "url": f"https://www.tiktok.com/@slow/video/o{i}",
                    "published_at": _iso(now - timedelta(days=35 + i * 8)),
                    "views": 10_000 + i * 500,
                }
                for i in range(6)
            ],
        ]
        # Ongoing tracking: fallback stabilizes median (~10.75k), downloads stay in 30d window
        fresh_track, _, report_track = channel_baseline.select_channel_quality_candidates(
            "tiktok", posts, history_ids=set(), now=now, include_fallback_in_eligible=False
        )
        self.assertTrue(report_track["used_low_freq_fallback"])
        self.assertLess(report_track["baseline_median"], 20_000.0)
        self.assertEqual([p["post_id"] for p in fresh_track], ["w1"])

        # Initial backfill: includes fallback mature pool so slow new channel populates Warehouse
        fresh_init, _, _ = channel_baseline.select_channel_quality_candidates(
            "tiktok", posts, history_ids=set(), now=now, include_fallback_in_eligible=True
        )
        self.assertIn("w1", {p["post_id"] for p in fresh_init})
        self.assertNotIn("w2", {p["post_id"] for p in fresh_init})
        self.assertGreaterEqual(len(fresh_init), 6)

    def test_max_50_videos_cap_and_single_post_bypass(self):
        now = datetime(2026, 12, 8, 12, 0, tzinfo=UTC)
        posts = [
            {
                "post_id": f"v{i}",
                "url": f"https://www.tiktok.com/@fast/video/v{i}",
                "published_at": _iso(now - timedelta(days=6, hours=i * 6)),
                "views": 10_000,
            }
            for i in range(65)
        ]
        report = channel_baseline.evaluate_channel_posts("tiktok", posts, now=now)
        self.assertEqual(report["scanned_count"], 50)
        self.assertEqual(report["qualifying_count"], 50)

        single = [
            {
                "post_id": "direct1",
                "url": "https://www.tiktok.com/@fast/video/direct1",
                "published_at": _iso(now - timedelta(hours=1)),
                "views": 1,
                "is_single_post": True,
            }
        ]
        fresh, skipped, rep = channel_baseline.select_channel_quality_candidates(
            "tiktok", single, history_ids=set(), now=now
        )
        self.assertTrue(rep["bypassed"])
        self.assertEqual(len(fresh), 1)
        self.assertEqual(len(skipped), 0)


class PaginationAndPlatformBaselineTests(unittest.IsolatedAsyncioTestCase):
    async def test_direct_client_paginates_to_50_videos_and_surfaces_stats(self):
        now = datetime(2026, 12, 8, 12, 0, tzinfo=UTC)

        def make_content(idx: int, days_ago: int):
            return SimpleNamespace(
                content_id=str(1000 + idx),
                web_url=f"https://www.douyin.com/video/{1000 + idx}",
                kind=SimpleNamespace(value="video"),
                created_at=now - timedelta(days=days_ago),
                author=SimpleNamespace(sec_uid="sec_demo", uid="u1"),
                stats=SimpleNamespace(
                    play_count=0,
                    digg_count=1000 + idx * 10,
                    collect_count=100,
                    comment_count=20,
                    share_count=15,
                ),
            )

        page1 = SimpleNamespace(
            items=[make_content(i, 6 + (i % 10)) for i in range(20)],
            has_more=True,
            cursor="cur_20",
        )
        page2 = SimpleNamespace(
            items=[make_content(20 + i, 10 + (i % 10)) for i in range(20)],
            has_more=True,
            cursor="cur_40",
        )
        page3 = SimpleNamespace(
            items=[make_content(40 + i, 15 + (i % 10)) for i in range(20)],
            has_more=True,
            cursor="cur_60",
        )

        client = direct_api.DirectClient("douyin", "https://www.douyin.com/user/sec_demo", None)
        client.browser.resolved_url = "https://www.douyin.com/user/sec_demo"
        client.request = mock.AsyncMock(side_effect=[{"p": 1}, {"p": 2}, {"p": 3}])
        try:
            with mock.patch.object(
                client.parser, "parse_author_posts", side_effect=[page1, page2, page3]
            ):
                candidates = await client.discover(
                    "https://www.douyin.com/user/sec_demo", limit=50, window_days=30
                )
            self.assertEqual(len(candidates), 50)
            self.assertEqual(client.request.await_count, 3)
            self.assertEqual(client.request.await_args_list[1].kwargs["cursor"], "cur_20")
            self.assertEqual(client.request.await_args_list[2].kwargs["cursor"], "cur_40")
            self.assertEqual(candidates[0]["likes"], 1000)
            self.assertEqual(candidates[0]["saves"], 100)
        finally:
            await client.close()

    def test_youtube_and_bilibili_apply_baseline_filter_and_approximate_date(self):
        cmd = crawl_youtube._metadata_command(
            "yt-dlp", ["yt-dlp"], "https://www.youtube.com/@demo/videos", limit=50
        )
        self.assertIn("--extractor-args", cmd)
        self.assertIn("youtubetab:approximate_date", cmd)

        now = datetime(2026, 12, 8, 12, 0, tzinfo=UTC)
        yt_entries = [
            {
                "id": "yt_fresh",
                "title": "Fresh",
                "timestamp": int((now - timedelta(days=2)).timestamp()),
                "view_count": 500,
            },
            {
                "id": "yt_flop",
                "title": "Flop",
                "timestamp": int((now - timedelta(days=10)).timestamp()),
                "view_count": 5_000,
            },
            {
                "id": "yt_mid",
                "title": "Mid",
                "timestamp": int((now - timedelta(days=12)).timestamp()),
                "view_count": 25_000,
            },
            {
                "id": "yt_hit",
                "title": "Hit",
                "timestamp": int((now - timedelta(days=15)).timestamp()),
                "view_count": 50_000,
            },
        ]
        yt_cands = [crawl_youtube._candidate_from_video_info(e) for e in yt_entries]
        crawled_ids: list[str] = []

        def fake_yt_crawl(_cdp, _profile, candidate, _out, args=None, skip_history=False):
            crawled_ids.append(candidate["post_id"])
            return {"candidate": candidate, "output_dir": "/tmp/x", "exit_code": 0}

        with (
            tempfile.TemporaryDirectory() as temp,
            mock.patch.object(crawl_youtube, "fetch_yt_metadata", return_value=yt_cands),
            mock.patch.object(
                crawl_youtube, "_crawl_yt_video_in_session", side_effect=fake_yt_crawl
            ),
            mock.patch.object(channel_baseline, "_utc_now", side_effect=lambda n=None: n or now),
        ):
            crawl_youtube.crawl_yt_targets(
                "https://www.youtube.com/@demo",
                history_ids=set(),
                limit=50,
                args=Namespace(output_dir=temp, youtube_tab="videos", dry_run=True),
            )
            self.assertEqual(set(crawled_ids), {"yt_mid", "yt_hit"})
            baselines = channel_baseline.load_channel_baselines(temp)
            self.assertEqual(baselines["https://www.youtube.com/@demo"]["metric"], "views")
            self.assertEqual(
                baselines["https://www.youtube.com/@demo"]["baseline_median"], 25_000.0
            )

        # Bilibili channel scan filters flops and fresh videos too
        bili_playlist = {
            "entries": [
                {
                    "id": "BV1fresh11111",
                    "title": "Fresh",
                    "timestamp": int((now - timedelta(days=1)).timestamp()),
                    "view_count": 200,
                },
                {
                    "id": "BV1flop222222",
                    "title": "Flop",
                    "timestamp": int((now - timedelta(days=10)).timestamp()),
                    "view_count": 2_000,
                },
                {
                    "id": "BV1good333333",
                    "title": "Good",
                    "timestamp": int((now - timedelta(days=12)).timestamp()),
                    "view_count": 20_000,
                },
                {
                    "id": "BV1hit4444444",
                    "title": "Hit",
                    "timestamp": int((now - timedelta(days=14)).timestamp()),
                    "view_count": 30_000,
                },
            ]
        }

        def fake_bili_extract(url, flat=True, limit=10):
            if flat:
                return bili_playlist
            vid = url.rsplit("/", 1)[-1]
            return {
                "id": vid,
                "title": f"Title {vid}",
                "description": "Desc",
                "view_count": 25_000,
                "like_count": 1_000,
                "timestamp": int((now - timedelta(days=12)).timestamp()),
            }

        with (
            tempfile.TemporaryDirectory() as temp,
            mock.patch.object(account_pools, "extract", side_effect=fake_bili_extract),
            mock.patch.object(channel_baseline, "_utc_now", side_effect=lambda n=None: n or now),
        ):
            res = crawl_bilibili.crawl_bilibili_targets(
                "https://space.bilibili.com/12345",
                history_ids=set(),
                limit=50,
                args=Namespace(output_dir=temp, dry_run=True),
            )
            self.assertEqual(len(res), 2)
            out_names = {Path(r["output_dir"]).name for r in res}
            self.assertEqual(out_names, {"BV1good333333", "BV1hit4444444"})


class SilentAutoApproveAndInitialBackfillTests(unittest.TestCase):
    def test_backfill_reuses_qualifying_samples_skips_flops_and_dedupes_future_crawls(self):
        now = datetime(2026, 12, 8, 12, 0, tzinfo=UTC)
        with tempfile.TemporaryDirectory() as temp:
            data_dir = Path(temp)
            sample_dir = data_dir / "tmp_samples"
            sample_dir.mkdir()
            sample_good = sample_dir / "p_good_sample.mp4"
            sample_good.write_bytes(b"fake mp4 good sample")
            sample_flop = sample_dir / "p_flop_sample.mp4"
            sample_flop.write_bytes(b"fake mp4 flop sample")
            sample_fresh = sample_dir / "p_fresh_sample.mp4"
            sample_fresh.write_bytes(b"fake mp4 fresh sample")

            snapshot = {
                "platform": "tiktok",
                "profile_url": "https://www.tiktok.com/@quality.creator",
                "handle": "quality.creator",
                "observed_at": _iso(now),
                "posts": [
                    {
                        "post_id": "p_fresh",
                        "post_url": "https://www.tiktok.com/@quality.creator/video/p_fresh",
                        "published_at": _iso(now - timedelta(days=2)),
                        "views": 500,
                        "likes": 20,
                        "caption": "Too fresh",
                    },
                    {
                        "post_id": "p_flop",
                        "post_url": "https://www.tiktok.com/@quality.creator/video/p_flop",
                        "published_at": _iso(now - timedelta(days=9)),
                        "views": 2_000,
                        "likes": 12_000,
                        "caption": "Deep flop",
                    },
                    {
                        "post_id": "p_good_sample",
                        "post_url": "https://www.tiktok.com/@quality.creator/video/p_good_sample",
                        "published_at": _iso(now - timedelta(days=11)),
                        "views": 10_000,
                        "likes": 12_000,
                        "caption": "Qualifying sample",
                    },
                    {
                        "post_id": "p_good_dl",
                        "post_url": "https://www.tiktok.com/@quality.creator/video/p_good_dl",
                        "published_at": _iso(now - timedelta(days=14)),
                        "views": 15_000,
                        "likes": 15_000,
                        "caption": "Qualifying download",
                    },
                ],
                "sample_media_posts": [
                    {"post_id": "p_fresh", "media_paths": [str(sample_fresh)]},
                    {"post_id": "p_flop", "media_paths": [str(sample_flop)]},
                    {"post_id": "p_good_sample", "media_paths": [str(sample_good)]},
                ],
            }
            assessment = {
                "platform": "tiktok",
                "profile_url": "https://www.tiktok.com/@quality.creator",
                "handle": "quality.creator",
                "observed_at": _iso(now),
            }

            downloaded_pids: list[str] = []

            def fake_download_batch(
                platform,
                profile_url,
                handle,
                posts,
                *,
                data_dir,
                warehouse_dir,
                extract_audio,
                observed_at,
            ):
                for post in posts:
                    pid = post["post_id"]
                    downloaded_pids.append(pid)
                    dl_dir = data_dir / f"dl_{pid}"
                    dl_dir.mkdir(parents=True, exist_ok=True)
                    vid = dl_dir / "video.mp4"
                    vid.write_bytes(b"downloaded mp4 bytes")
                    warehouse.ingest_post(
                        warehouse_dir=warehouse_dir,
                        data_dir=data_dir,
                        platform=platform,
                        post_id=pid,
                        media_files=[vid],
                        profile_url=profile_url,
                        post_url=post["post_url"],
                        account_handle=handle,
                        extract_audio=False,
                        move=True,
                    )
                return len(posts), 0

            summary = account_sample_warehouse.backfill_channel_to_warehouse(
                snapshot,
                assessment,
                data_dir=data_dir,
                extract_audio=False,
                now=now,
                download_batch_fn=fake_download_batch,
            )

            # Median of mature [2000, 10000, 15000] = 10000, threshold = 8000
            self.assertEqual(summary["baseline_median"], 10_000.0)
            self.assertEqual(summary["threshold"], 8_000.0)
            self.assertEqual(summary["ingested_from_samples"], 1)
            self.assertEqual(summary["downloaded_and_ingested"], 1)
            self.assertEqual(summary["ingested_total"], 2)
            self.assertEqual(summary["skipped_below_baseline"], 1)
            self.assertEqual(summary["deferred_too_fresh"], 1)
            # p_good_sample was reused without re-downloading; only p_good_dl was downloaded
            self.assertEqual(downloaded_pids, ["p_good_dl"])

            # Warehouse contains ONLY the 2 qualifying mature videos (never p_fresh or p_flop)
            wh_ids = channel_baseline.load_warehouse_video_ids(data_dir)
            self.assertIn("tiktok:p_good_sample", wh_ids)
            self.assertIn("tiktok:p_good_dl", wh_ids)
            self.assertNotIn("tiktok:p_fresh", wh_ids)
            self.assertNotIn("tiktok:p_flop", wh_ids)

            # Channel baseline & 14-day cadence were persisted
            saved_bl = channel_baseline.load_channel_baselines(data_dir)
            self.assertIn("https://www.tiktok.com/@quality.creator", saved_bl)
            self.assertTrue(
                saved_bl["https://www.tiktok.com/@quality.creator"]["initial_backfill_at"]
            )
            due, deferred = platform_guard.select_due_crawl_targets(
                [{"profile_url": "https://www.tiktok.com/@quality.creator"}],
                data_dir=data_dir,
                cadence_days=14,
                now=now + timedelta(days=7),
            )
            self.assertEqual(len(due), 0)
            self.assertEqual(len(deferred), 1)

            # Verify execute_crawl_plan merges local warehouse IDs into effective history
            captured_history: set[str] = set()

            def fake_batch(platform, indexed, history, *args, **kwargs):
                captured_history.update(history)
                return []

            with mock.patch.object(manage_crawl, "run_direct_api_batch", side_effect=fake_batch):
                manage_crawl.execute_crawl_plan(
                    {
                        "run_id": "r1",
                        "platforms": {
                            "tiktok": [
                                {
                                    "profile_url": "https://www.tiktok.com/@quality.creator",
                                    "topic_name": "Education",
                                    "thread_id": 1,
                                    "platform": "tiktok",
                                }
                            ]
                        },
                    },
                    history_ids={"tiktok:cloud_old"},
                    run_dir=data_dir / "_runs/r1",
                    data_dir=data_dir,
                )
            self.assertIn("tiktok:cloud_old", captured_history)
            self.assertIn("tiktok:p_good_sample", captured_history)
            self.assertIn("tiktok:p_good_dl", captured_history)

    def test_run_cycle_silent_auto_approve_skips_telegram_and_triggers_backfill(self):
        with tempfile.TemporaryDirectory() as temp:
            data_dir = Path(temp)
            calls: list[tuple[str, str, dict | None]] = []

            def fake_api(method, path, payload=None):
                calls.append((method, path, payload))
                if path == "/api/catalog/jobs/claim":
                    if sum(1 for _, p, _ in calls if p == "/api/catalog/jobs/claim") == 1:
                        return {
                            "job_id": "shared-auto-1",
                            "source": "shared",
                            "policy_id": None,
                            "source_url": "https://www.tiktok.com/@auto.ok",
                            "claim_token": "tok-1",
                        }
                    return None
                if path == "/api/catalog/assessments":
                    return {
                        "review_id": "rev-auto-1",
                        "review_chat_id": "999",
                        "shared_auto_approve": True,
                    }
                if path.endswith("/finish"):
                    return {"ok": True, "auto_approved": True, "status": "approved", "silent": True}
                if path == "/api/catalog/checks":
                    return {"action": "none"}
                return {}

            fake_snapshot = {
                "platform": "tiktok",
                "account_id": "123",
                "profile_url": "https://www.tiktok.com/@auto.ok",
                "handle": "auto.ok",
                "display_name": "Auto OK",
                "observed_at": "2026-12-08T00:00:00Z",
                "posts": [
                    {
                        "post_id": "v1",
                        "post_url": "https://www.tiktok.com/@auto.ok/video/v1",
                        "published_at": "2026-11-25T00:00:00Z",
                        "caption": "Learn English every day #english",
                        "views": 10_000,
                        "likes": 900,
                    }
                ],
                "sample_media_posts": [{"post_id": "v1", "media_paths": ["/tmp/fake.mp4"]}],
            }
            fake_assessment = {
                "request_id": "11111111-1111-1111-1111-111111111111",
                "platform": "tiktok",
                "account_id": "123",
                "profile_url": "https://www.tiktok.com/@auto.ok",
                "handle": "auto.ok",
                "display_name": "Auto OK",
                "language": ["en"],
                "topics": ["education-english-learning"],
                "observed_at": "2026-12-08T00:00:00Z",
                "latest_post_at": "2026-11-25T00:00:00Z",
                "posts": fake_snapshot["posts"],
            }

            with (
                mock.patch.object(account_pools, "runner_data_dir", return_value=data_dir),
                mock.patch.object(account_pools, "api_request", side_effect=fake_api),
                mock.patch.object(account_pools, "bounded", return_value=fake_snapshot),
                mock.patch.object(account_pools, "classify", return_value=fake_assessment),
                mock.patch.object(
                    account_pools,
                    "reconcile_pending_review_samples",
                    return_value={
                        "checked": 0,
                        "approved_reviews": 0,
                        "ingested_videos": 0,
                        "cleaned_reviews": 0,
                        "pending_reviews": 0,
                    },
                ),
                mock.patch.object(
                    account_pools, "sync_taste_profile_if_needed", return_value={"rebuilt": False}
                ),
                mock.patch.object(
                    account_pools, "process_recommendation_requests", return_value=[]
                ),
                mock.patch.object(account_pools, "send_account_sample_posts") as send_samples,
                mock.patch.object(account_pools, "stage_review_samples") as stage_samples,
                mock.patch.object(
                    account_pools,
                    "backfill_channel_to_warehouse",
                    return_value={"ingested_total": 3, "failed": 0},
                ) as backfill_mock,
            ):
                report = account_pools.run_cycle(max_jobs=1, maintenance=False)

            send_samples.assert_not_called()
            stage_samples.assert_not_called()
            backfill_mock.assert_called_once()
            self.assertEqual(report["jobs"][0]["warehouse_backfill"]["ingested_total"], 3)
            called_paths = [p for _, p, _ in calls]
            self.assertNotIn("/api/catalog/notify", called_paths)
            self.assertIn("/api/catalog/checks", called_paths)
            # /finish ran before backfill and after /assessments
            self.assertLess(
                called_paths.index("/api/catalog/assessments"),
                called_paths.index("/api/catalog/jobs/shared-auto-1/finish"),
            )

    def test_disharmony_ads_suspect_excluded_from_baseline_and_downloads(self):
        now = datetime(2026, 12, 8, 12, 0, tzinfo=UTC)
        posts = [
            # 5 organic mature posts: views = [4K..12K] -> organic median = 8000, threshold = 6400
            # keeps 8000, 10000, 12000; skips 4000, 6000 as below_baseline
            *[
                {
                    "post_id": f"org{i}",
                    "url": f"https://www.tiktok.com/@coach/video/org{i}",
                    "published_at": _iso(now - timedelta(days=6 + i * 2)),
                    "views": views,
                    "likes": int(views * 0.08),
                    "comments": max(5, int(views * 0.002)),
                }
                for i, views in enumerate([4_000, 6_000, 8_000, 10_000, 12_000])
            ],
            # 2 paid-boost / swipe-past ads posts: huge views, collapsed likes & 0 comments
            {
                "post_id": "ads1",
                "url": "https://www.tiktok.com/@coach/video/ads1",
                "published_at": _iso(now - timedelta(days=7)),
                "views": 75_000,
                "likes": 110,
                "comments": 0,
            },
            {
                "post_id": "ads2",
                "url": "https://www.tiktok.com/@coach/video/ads2",
                "published_at": _iso(now - timedelta(days=9)),
                "views": 50_000,
                "likes": 80,
                "comments": 0,
            },
        ]
        fresh, skipped, report = channel_baseline.select_channel_quality_candidates(
            "tiktok", posts, history_ids=set(), min_likes_floor=0, now=now
        )
        # Paid-boost ads did NOT inflate the organic median (8000, not 10000)
        self.assertEqual(report["baseline_median"], 8_000.0)
        self.assertEqual(report["threshold"], 6_400.0)
        self.assertEqual(report["ads_suspect_count"], 2)
        self.assertEqual({p["post_id"] for p in fresh}, {"org2", "org3", "org4"})
        ads_skipped = {
            p["post_id"] for p in skipped if p["skip_reason"] == "disharmony_ads_suspect"
        }
        self.assertEqual(ads_skipped, {"ads1", "ads2"})

        # Flat metadata omitting comments is never falsely flagged
        self.assertFalse(
            channel_baseline.is_disharmony_ads_suspect({"views": 75_000, "likes": 110})
        )

        # Persisting baseline + account_quality keeps AQS across later periodic baseline updates
        with tempfile.TemporaryDirectory() as temp:
            channel_baseline.save_channel_baseline(
                "https://www.tiktok.com/@coach",
                report,
                data_dir=temp,
                initial_backfill_at=_iso(now),
                account_quality={
                    "scoring_version": "account_quality.v2",
                    "account_quality_score": 52.5,
                    "tier": "C",
                    "confidence": "medium",
                    "pillars": {"scale_vitality": 40.0},
                    "flags": ["suspected_paid_boost"],
                },
            )
            channel_baseline.save_channel_baseline(
                "https://www.tiktok.com/@coach",
                report,
                data_dir=temp,
            )
            saved = channel_baseline.load_channel_baselines(temp)["https://www.tiktok.com/@coach"]
            self.assertEqual(saved["ads_suspect_count"], 2)
            self.assertEqual(saved["account_quality_score"], 52.5)
            self.assertEqual(saved["account_tier"], "C")
            self.assertEqual(saved["account_flags"], ["suspected_paid_boost"])

    def test_new_channel_intake_unifies_5_pillar_aqs_download_baseline_and_enrichment(self):
        import json

        from feedcrawler.account_deep_evidence import compute_post_stats_summary

        now = datetime(2026, 12, 8, 12, 0, tzinfo=UTC)
        posts = [
            # 1 fresh (<120h) post -> deferred
            {
                "post_id": "fresh_1",
                "post_url": "https://www.tiktok.com/@unified/video/fresh_1",
                "published_at": _iso(now - timedelta(days=2)),
                "caption": "Learn English vocabulary #english",
                "kind": "video",
                "views": 1_500,
                "likes": 120,
                "comments": 5,
                "collects": 25,
                "shares": 10,
            },
            # 1 deep flop -> below 80% baseline
            {
                "post_id": "flop_1",
                "post_url": "https://www.tiktok.com/@unified/video/flop_1",
                "published_at": _iso(now - timedelta(days=8)),
                "caption": "Learn English pronunciation #english",
                "kind": "video",
                "views": 30_000,
                "likes": 10_500,
                "comments": 80,
                "collects": 400,
                "shares": 120,
            },
            # 1 suspected paid-boost ads post -> disharmony_ads_suspect
            {
                "post_id": "ads_1",
                "post_url": "https://www.tiktok.com/@unified/video/ads_1",
                "published_at": _iso(now - timedelta(days=9)),
                "caption": "Learn English course discount #english",
                "kind": "video",
                "views": 800_000,
                "likes": 900,
                "comments": 0,
                "collects": 50,
                "shares": 20,
            },
            # 6 strong organic mature posts: views 100K..150K (median = 120K, threshold = 96K)
            *[
                {
                    "post_id": f"good_{i}",
                    "post_url": f"https://www.tiktok.com/@unified/video/good_{i}",
                    "published_at": _iso(now - timedelta(days=10 + i * 2)),
                    "caption": f"Learn English daily lesson {i} #english",
                    "kind": "video",
                    "views": 100_000 + i * 10_000,
                    "likes": 12_000 + i * 1_000,
                    "comments": 250 + i * 40,
                    "collects": 1_800 + i * 200,
                    "shares": 450 + i * 50,
                }
                for i in range(6)
            ],
        ]
        profile_stats = compute_post_stats_summary(posts)
        bl_eval = channel_baseline.evaluate_channel_posts(
            "tiktok", posts, now=now, include_fallback_in_eligible=True
        )
        profile_stats.update(channel_baseline.profile_stats_baseline_fields(bl_eval))

        snapshot = {
            "platform": "tiktok",
            "account_id": "987654",
            "profile_url": "https://www.tiktok.com/@unified",
            "handle": "unified",
            "display_name": "Unified Creator",
            "followers": 60_000,
            "total_likes": 450_000,
            "profile_stats": profile_stats,
            "evidence_depth": "deep_video_sample",
            "inspected_video_count": 4,
            "observed_at": _iso(now),
            "coverage": "complete_visible_profile",
            "posts": posts,
        }

        with mock.patch.dict(
            "os.environ", {"LLM_BASE_URL": "", "LLM_API_KEY": "", "LLM_MODEL": ""}
        ):
            classified = account_pools.classify(snapshot, "req-unified-1")

        # 5-pillar AQS attached locally AND D1-compatible profile_stats (<=25 keys, >=0 numbers)
        self.assertIn("account_quality", classified)
        self.assertEqual(classified["account_quality"]["scoring_version"], "account_quality.v2")
        self.assertIn("[5-Pillar AQS:", classified["evidence_summary"])
        self.assertLessEqual(len(classified["evidence_summary"]), 2000)

        pstats = classified["profile_stats"]
        self.assertLessEqual(len(pstats), 25)
        self.assertLessEqual(len(json.dumps(pstats)), 2000)
        for key, val in pstats.items():
            self.assertRegex(key, r"^[a-z0-9_]{1,40}$")
            if val is not None:
                self.assertIsInstance(val, (int, float))
                self.assertGreaterEqual(val, 0)
        self.assertIn("baseline_median_views", pstats)
        self.assertIn("aqs_score", pstats)
        self.assertIn("aqs_p1_scale", pstats)
        self.assertIn("aqs_p5_value", pstats)
        self.assertIn("aqs_flag_count", pstats)

        # End-to-end silent auto-approve: Cloud payload clean, backfill filters flop+ads+fresh,
        # persists combined baseline+AQS, and triggers enrich_warehouse_videos on ingested keys.
        with tempfile.TemporaryDirectory() as temp:
            data_dir = Path(temp)
            posted_assessment: dict = {}

            def fake_api(method, path, payload=None):
                if path == "/api/catalog/jobs/claim":
                    if not posted_assessment:
                        return {
                            "job_id": "shared-unified-1",
                            "source": "shared",
                            "policy_id": None,
                            "source_url": "https://www.tiktok.com/@unified",
                            "claim_token": "tok-u1",
                        }
                    return None
                if path == "/api/catalog/assessments":
                    posted_assessment.update(payload or {})
                    return {
                        "review_id": "rev-u1",
                        "review_chat_id": "999",
                        "shared_auto_approve": True,
                    }
                if path.endswith("/finish"):
                    return {"ok": True, "auto_approved": True, "status": "approved", "silent": True}
                if path == "/api/catalog/checks":
                    return {"action": "none"}
                return {}

            def fake_download_batch(
                platform,
                profile_url,
                handle,
                batch_posts,
                *,
                data_dir,
                warehouse_dir,
                extract_audio,
                observed_at,
            ):
                for post in batch_posts:
                    pid = post["post_id"]
                    dl_dir = data_dir / f"dl_{pid}"
                    dl_dir.mkdir(parents=True, exist_ok=True)
                    vid = dl_dir / "video.mp4"
                    vid.write_bytes(b"fake video bytes")
                    warehouse.ingest_post(
                        warehouse_dir=warehouse_dir,
                        data_dir=data_dir,
                        platform=platform,
                        post_id=pid,
                        media_files=[vid],
                        profile_url=profile_url,
                        post_url=post["post_url"],
                        account_handle=handle,
                        extract_audio=False,
                        move=True,
                    )
                return len(batch_posts), 0

            def real_backfill_with_fake_dl(snap, asmt, **kwargs):
                return account_sample_warehouse.backfill_channel_to_warehouse(
                    snap,
                    asmt,
                    extract_audio=False,
                    now=now,
                    download_batch_fn=fake_download_batch,
                    **kwargs,
                )

            with (
                mock.patch.dict(
                    "os.environ", {"LLM_BASE_URL": "", "LLM_API_KEY": "", "LLM_MODEL": ""}
                ),
                mock.patch.object(account_pools, "runner_data_dir", return_value=data_dir),
                mock.patch.object(account_pools, "api_request", side_effect=fake_api),
                mock.patch.object(account_pools, "bounded", return_value=snapshot),
                mock.patch.object(
                    account_pools,
                    "backfill_channel_to_warehouse",
                    side_effect=real_backfill_with_fake_dl,
                ),
                mock.patch.object(
                    account_pools,
                    "reconcile_pending_review_samples",
                    return_value={
                        "checked": 0,
                        "approved_reviews": 0,
                        "ingested_videos": 0,
                        "cleaned_reviews": 0,
                        "pending_reviews": 0,
                    },
                ),
                mock.patch.object(
                    account_pools, "sync_taste_profile_if_needed", return_value={"rebuilt": False}
                ),
                mock.patch.object(
                    account_pools, "process_recommendation_requests", return_value=[]
                ),
                mock.patch.object(
                    warehouse, "enrich_warehouse_videos", return_value={"classified": 6}
                ) as enrich_mock,
            ):
                report = account_pools.run_cycle(max_jobs=1, maintenance=False)

            # Cloud payload stays strictly schema-clean while carrying aqs_* & baseline_*
            self.assertNotIn("account_quality", posted_assessment)
            self.assertIn("aqs_score", posted_assessment["profile_stats"])
            self.assertIn("baseline_median_views", posted_assessment["profile_stats"])
            self.assertIn("[5-Pillar AQS:", posted_assessment["evidence_summary"])

            # Backfill skipped fresh_1, flop_1, ads_1 and ingested only the 6 good organic videos
            bf = report["jobs"][0]["warehouse_backfill"]
            self.assertEqual(bf["ingested_total"], 6)
            self.assertEqual(bf["skipped_below_baseline"], 1)
            self.assertEqual(bf["skipped_ads_suspect"], 1)
            self.assertEqual(bf["deferred_too_fresh"], 1)
            self.assertEqual(set(bf["ingested_video_keys"]), {f"tiktok:good_{i}" for i in range(6)})
            self.assertIn("account_quality", report["jobs"][0])

            # Enrichment was automatically triggered for the exact 6 newly ingested video_keys
            enrich_mock.assert_called_once()
            self.assertEqual(
                set(enrich_mock.call_args.kwargs["video_keys"]),
                {f"tiktok:good_{i}" for i in range(6)},
            )

            # _state/channel_baselines.json stores BOTH download baseline AND 5-pillar AQS
            saved_bl = channel_baseline.load_channel_baselines(data_dir)[
                "https://www.tiktok.com/@unified"
            ]
            self.assertEqual(saved_bl["ads_suspect_count"], 1)
            self.assertIsNotNone(saved_bl["account_quality_score"])
            self.assertIsNotNone(saved_bl["account_tier"])
            self.assertEqual(saved_bl["latest_post_at"], _iso(now - timedelta(days=2)))
            self.assertEqual(saved_bl["latest_post_observed_at"], _iso(now))

    def test_save_channel_baseline_records_latest_post_and_preserves_prior_median_when_all_fresh(
        self,
    ):
        now = datetime(2026, 12, 15, 12, 0, tzinfo=UTC)
        mature_posts = [
            {
                "post_id": f"m{i}",
                "url": f"https://www.tiktok.com/@freshguard/video/m{i}",
                "published_at": _iso(now - timedelta(days=10 + i)),
                "views": 10_000 + i * 1_000,
                "likes": 800,
                "comments": 20,
            }
            for i in range(5)
        ]
        only_fresh_posts = [
            {
                "post_id": "f1",
                "url": "https://www.tiktok.com/@freshguard/video/f1",
                "published_at": _iso(now - timedelta(hours=6)),
                "views": 500,
                "likes": 40,
                "comments": 2,
            }
        ]
        url = "https://www.tiktok.com/@freshguard"
        with tempfile.TemporaryDirectory() as temp:
            rep1 = channel_baseline.evaluate_channel_posts("tiktok", mature_posts, now=now)
            self.assertEqual(rep1["latest_post_at"], _iso(now - timedelta(days=10)))
            channel_baseline.save_channel_baseline(url, rep1, data_dir=temp)

            rep2 = channel_baseline.evaluate_channel_posts("tiktok", only_fresh_posts, now=now)
            self.assertFalse(rep2["baseline_available"])
            self.assertEqual(rep2["latest_post_at"], _iso(now - timedelta(hours=6)))
            channel_baseline.save_channel_baseline(url, rep2, data_dir=temp)

            saved = channel_baseline.load_channel_baselines(temp)[url]
            self.assertTrue(saved["baseline_available"])
            self.assertEqual(saved["baseline_median"], rep1["baseline_median"])
            self.assertEqual(saved["latest_post_at"], _iso(now - timedelta(hours=6)))
            self.assertEqual(saved["latest_post_observed_at"], _iso(now))

    def test_douyin_and_tiktok_default_10k_likes_floor_blocks_flops_while_youtube_untouched(self):
        now = datetime(2026, 12, 15, 12, 0, tzinfo=UTC)
        dy_posts = [
            {
                "post_id": f"dy_{i}",
                "url": f"https://www.douyin.com/video/dy_{i}",
                "published_at": _iso(now - timedelta(days=7 + i)),
                "likes": likes,
            }
            for i, likes in enumerate([3_000, 6_000, 9_500, 11_000, 25_000])
        ]
        # Douyin median=9500 (not distorted by floor), but default 10K floor blocks <10K posts
        fresh_dy, skipped_dy, rep_dy = channel_baseline.select_channel_quality_candidates(
            "douyin", dy_posts, history_ids=set(), now=now
        )
        self.assertEqual(rep_dy["min_likes_floor"], 10_000)
        self.assertEqual(rep_dy["baseline_median"], 9_500.0)
        self.assertEqual({p["post_id"] for p in fresh_dy}, {"dy_3", "dy_4"})
        self.assertEqual(
            {p["post_id"] for p in skipped_dy if p["skip_reason"] == "below_likes_floor"},
            {"dy_0", "dy_1", "dy_2"},
        )

        # TikTok also enforces default 10K likes floor; missing likes is NOT falsely skipped
        tt_posts = [
            {
                "post_id": "tt_low",
                "url": "https://www.tiktok.com/@ch/video/tt_low",
                "published_at": _iso(now - timedelta(days=8)),
                "views": 80_000,
                "likes": 4_500,
            },
            {
                "post_id": "tt_ok",
                "url": "https://www.tiktok.com/@ch/video/tt_ok",
                "published_at": _iso(now - timedelta(days=9)),
                "views": 90_000,
                "likes": 12_500,
            },
            {
                "post_id": "tt_null_likes",
                "url": "https://www.tiktok.com/@ch/video/tt_null_likes",
                "published_at": _iso(now - timedelta(days=10)),
                "views": 100_000,
            },
        ]
        fresh_tt, skipped_tt, rep_tt = channel_baseline.select_channel_quality_candidates(
            "tiktok", tt_posts, history_ids=set(), now=now
        )
        self.assertEqual(rep_tt["min_likes_floor"], 10_000)
        self.assertEqual({p["post_id"] for p in fresh_tt}, {"tt_ok", "tt_null_likes"})
        self.assertEqual(
            {p["post_id"] for p in skipped_tt if p["skip_reason"] == "below_likes_floor"},
            {"tt_low"},
        )

        # YouTube long (>90s): >=20K views & >=500 likes; Shorts (<=90s): >=50K views & >=2K likes
        yt_posts = [
            {
                "post_id": "yt_long_ok",
                "url": "https://www.youtube.com/watch?v=yt_long_ok",
                "published_at": _iso(now - timedelta(days=8)),
                "views": 25_000,
                "likes": 650,
                "duration_sec": 600,
            },
            {
                "post_id": "yt_long_low_views",
                "url": "https://www.youtube.com/watch?v=yt_long_low_views",
                "published_at": _iso(now - timedelta(days=9)),
                "views": 18_000,
                "likes": 700,
                "duration_sec": 600,
            },
            {
                "post_id": "yt_long_low_likes",
                "url": "https://www.youtube.com/watch?v=yt_long_low_likes",
                "published_at": _iso(now - timedelta(days=10)),
                "views": 26_000,
                "likes": 400,
                "duration_sec": 600,
            },
            {
                "post_id": "yt_short_flop",
                "url": "https://www.youtube.com/shorts/yt_short_flop",
                "published_at": _iso(now - timedelta(days=11)),
                "views": 35_000,
                "likes": 1_200,
                "duration_sec": 45,
            },
            {
                "post_id": "yt_short_ok",
                "url": "https://www.youtube.com/shorts/yt_short_ok",
                "published_at": _iso(now - timedelta(days=12)),
                "views": 70_000,
                "likes": 3_000,
                "duration_sec": 45,
            },
        ]
        fresh_yt, skipped_yt, rep_yt = channel_baseline.select_channel_quality_candidates(
            "youtube", yt_posts, history_ids=set(), now=now
        )
        self.assertEqual(rep_yt["min_views_floor"], 20_000)
        self.assertEqual(rep_yt["min_likes_floor"], 500)
        self.assertEqual({p["post_id"] for p in fresh_yt}, {"yt_long_ok", "yt_short_ok"})
        self.assertEqual(
            {p["post_id"] for p in skipped_yt if p["skip_reason"] == "below_views_floor"},
            {"yt_long_low_views", "yt_short_flop"},
        )
        self.assertEqual(
            {p["post_id"] for p in skipped_yt if p["skip_reason"] == "below_likes_floor"},
            {"yt_long_low_likes"},
        )

        # Bilibili: >=20K views & >=1K likes
        bili_posts = [
            {
                "post_id": "BV_ok",
                "url": "https://www.bilibili.com/video/BV_ok",
                "published_at": _iso(now - timedelta(days=8)),
                "views": 28_000,
                "likes": 1_200,
            },
            {
                "post_id": "BV_low_views",
                "url": "https://www.bilibili.com/video/BV_low_views",
                "published_at": _iso(now - timedelta(days=9)),
                "views": 15_000,
                "likes": 1_500,
            },
            {
                "post_id": "BV_low_likes",
                "url": "https://www.bilibili.com/video/BV_low_likes",
                "published_at": _iso(now - timedelta(days=10)),
                "views": 25_000,
                "likes": 800,
            },
        ]
        fresh_bi, skipped_bi, rep_bi = channel_baseline.select_channel_quality_candidates(
            "bilibili", bili_posts, history_ids=set(), now=now
        )
        self.assertEqual(rep_bi["min_views_floor"], 20_000)
        self.assertEqual(rep_bi["min_likes_floor"], 1_000)
        self.assertEqual({p["post_id"] for p in fresh_bi}, {"BV_ok"})
        self.assertEqual(
            {p["post_id"] for p in skipped_bi if p["skip_reason"] == "below_views_floor"},
            {"BV_low_views"},
        )
        self.assertEqual(
            {p["post_id"] for p in skipped_bi if p["skip_reason"] == "below_likes_floor"},
            {"BV_low_likes"},
        )


if __name__ == "__main__":
    unittest.main()
