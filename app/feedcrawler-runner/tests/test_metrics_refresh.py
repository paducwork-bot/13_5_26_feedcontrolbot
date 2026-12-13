import json
import sys
import tempfile
import unittest
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

import run_account_pools
import run_daily
from feedcrawler import account_pools, metrics_refresh, platform_guard, warehouse
from feedcrawler.platforms.direct_api import CrawlError


def _seed_warehouse_video(
    root: Path,
    *,
    platform: str,
    post_id: str,
    published_at: datetime,
    metrics_updated_at: datetime | None,
    existing_sources: list[str] | None = None,
    views: int = 1000,
    likes: int = 100,
) -> str:
    video_key = f"{platform}:{post_id}"
    bundle_dir = root / "videos" / platform / post_id
    bundle_dir.mkdir(parents=True, exist_ok=True)
    pub_iso = published_at.astimezone(UTC).isoformat(timespec="seconds").replace("+00:00", "Z")
    obs_iso = (
        metrics_updated_at.astimezone(UTC).isoformat(timespec="seconds").replace("+00:00", "Z")
        if metrics_updated_at is not None
        else pub_iso
    )
    snapshots = [
        {
            "observed_at": obs_iso,
            "views": views,
            "likes": likes,
            "saves": 10,
            "comments": 5,
            "shares": 2,
            "source": src,
        }
        for src in (existing_sources or ["crawl_metadata"])
    ]
    manifest = {
        "schema_version": 1,
        "video_key": video_key,
        "platform": platform,
        "post_id": post_id,
        "bundle_relpath": f"videos/{platform}/{post_id}",
        "post_url": (
            f"https://www.tiktok.com/@demo/video/{post_id}"
            if platform == "tiktok"
            else f"https://www.youtube.com/watch?v={post_id}"
        ),
        "profile_url": (
            "https://www.tiktok.com/@demo"
            if platform == "tiktok"
            else "https://www.youtube.com/@demo"
        ),
        "published_at": pub_iso,
        "metrics": dict(snapshots[-1]),
        "metrics_updated_at": obs_iso,
        "metrics_snapshots": snapshots,
        "source_status": "crawled",
        "ingested_at": pub_iso,
        "updated_at": obs_iso,
        "assets": {},
        "transcripts": [],
    }
    (bundle_dir / "manifest.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    with warehouse.connect_db(root) as conn:
        warehouse._sync_manifest_to_db(conn, root, manifest)
    return video_key


class MetricsRefreshTests(unittest.TestCase):
    def test_select_due_targets_respects_24h_7d_milestones_and_caps(self):
        now = datetime(2026, 12, 10, 6, 0, 0, tzinfo=UTC)
        with tempfile.TemporaryDirectory() as temp:
            root = warehouse.init_warehouse(data_dir=temp)
            # 5h old -> too fresh
            _seed_warehouse_video(
                root,
                platform="tiktok",
                post_id="fresh_5h",
                published_at=now - timedelta(hours=5),
                metrics_updated_at=now - timedelta(hours=4),
            )
            # 30h old, metrics taken at 1h -> due for 24h refresh
            _seed_warehouse_video(
                root,
                platform="tiktok",
                post_id="due_24h",
                published_at=now - timedelta(hours=30),
                metrics_updated_at=now - timedelta(hours=29),
            )
            # 36h old, already has 24h refresh -> skip
            _seed_warehouse_video(
                root,
                platform="tiktok",
                post_id="done_24h",
                published_at=now - timedelta(hours=36),
                metrics_updated_at=now - timedelta(hours=10),
                existing_sources=["crawl_metadata", metrics_refresh.MILESTONE_24H],
            )
            # 8d old, metrics only at 24h -> due for 7d refresh
            _seed_warehouse_video(
                root,
                platform="tiktok",
                post_id="due_7d",
                published_at=now - timedelta(days=8),
                metrics_updated_at=now - timedelta(days=7),
                existing_sources=["crawl_metadata", metrics_refresh.MILESTONE_24H],
            )
            # 10d old, already has 7d refresh -> skip
            _seed_warehouse_video(
                root,
                platform="tiktok",
                post_id="done_7d",
                published_at=now - timedelta(days=10),
                metrics_updated_at=now - timedelta(days=2),
                existing_sources=["crawl_metadata", metrics_refresh.MILESTONE_7D],
            )
            # 45d old -> beyond 30d window -> skip
            _seed_warehouse_video(
                root,
                platform="tiktok",
                post_id="old_45d",
                published_at=now - timedelta(days=45),
                metrics_updated_at=now - timedelta(days=45),
            )

            targets = metrics_refresh.select_due_metrics_refresh_targets(
                warehouse_dir=root, data_dir=temp, now=now, max_per_platform=10
            )
            self.assertEqual(
                [(t["post_id"], t["milestone"]) for t in targets],
                [
                    ("due_24h", metrics_refresh.MILESTONE_24H),
                    ("due_7d", metrics_refresh.MILESTONE_7D),
                ],
            )

            capped = metrics_refresh.select_due_metrics_refresh_targets(
                warehouse_dir=root, data_dir=temp, now=now, max_per_platform=1
            )
            self.assertEqual(len(capped), 1)
            self.assertEqual(capped[0]["post_id"], "due_24h")

    def test_select_due_targets_splits_24h_and_7d_quotas_with_spillover(self):
        now = datetime(2026, 12, 10, 6, 0, 0, tzinfo=UTC)
        with tempfile.TemporaryDirectory() as temp:
            root = warehouse.init_warehouse(data_dir=temp)
            for idx in range(5):
                _seed_warehouse_video(
                    root,
                    platform="tiktok",
                    post_id=f"p24_{idx}",
                    published_at=now - timedelta(hours=26 + idx),
                    metrics_updated_at=now - timedelta(hours=25 + idx),
                )
            for idx in range(3):
                _seed_warehouse_video(
                    root,
                    platform="tiktok",
                    post_id=f"p7d_{idx}",
                    published_at=now - timedelta(days=8 + idx),
                    metrics_updated_at=now - timedelta(days=7 + idx),
                    existing_sources=["crawl_metadata", metrics_refresh.MILESTONE_24H],
                )

            selected = metrics_refresh.select_due_metrics_refresh_targets(
                warehouse_dir=root, data_dir=temp, now=now, max_per_platform=5
            )
            milestones = [t["milestone"] for t in selected]
            self.assertEqual(len(selected), 5)
            # Default 40% reserved for 7d -> 2 weekly + 3 daily (no 7d starvation).
            self.assertEqual(milestones.count(metrics_refresh.MILESTONE_24H), 3)
            self.assertEqual(milestones.count(metrics_refresh.MILESTONE_7D), 2)

        # Spillover when 7d has fewer due items than its reserved share.
        with tempfile.TemporaryDirectory() as temp:
            root = warehouse.init_warehouse(data_dir=temp)
            for idx in range(5):
                _seed_warehouse_video(
                    root,
                    platform="tiktok",
                    post_id=f"spill24_{idx}",
                    published_at=now - timedelta(hours=26 + idx),
                    metrics_updated_at=now - timedelta(hours=25 + idx),
                )
            _seed_warehouse_video(
                root,
                platform="tiktok",
                post_id="spill7d_only",
                published_at=now - timedelta(days=8),
                metrics_updated_at=now - timedelta(days=7),
                existing_sources=["crawl_metadata", metrics_refresh.MILESTONE_24H],
            )
            selected = metrics_refresh.select_due_metrics_refresh_targets(
                warehouse_dir=root, data_dir=temp, now=now, max_per_platform=5
            )
            milestones = [t["milestone"] for t in selected]
            self.assertEqual(len(selected), 5)
            self.assertEqual(milestones.count(metrics_refresh.MILESTONE_24H), 4)
            self.assertEqual(milestones.count(metrics_refresh.MILESTONE_7D), 1)

    def test_refresh_updates_manifest_db_and_rescores_with_single_client(self):
        now = datetime(2026, 12, 10, 6, 0, 0, tzinfo=UTC)
        opened = 0
        closed = 0

        class FakeClient:
            def __init__(self, platform, url, args):
                self.platform = platform

            async def open(self):
                nonlocal opened
                opened += 1

            async def close(self):
                nonlocal closed
                closed += 1

            async def content(self, post_id):
                return SimpleNamespace(
                    stats=SimpleNamespace(
                        play_count=55000,
                        digg_count=4200,
                        collect_count=900,
                        comment_count=120,
                        share_count=310,
                    ),
                    created_at=now - timedelta(hours=30),
                )

        def fake_yt(url):
            return {
                "views": 18000,
                "likes": 950,
                "saves": None,
                "comments": 45,
                "shares": None,
                "published_at": (now - timedelta(days=8))
                .isoformat(timespec="seconds")
                .replace("+00:00", "Z"),
                "metrics_updated_at": now.isoformat(timespec="seconds").replace("+00:00", "Z"),
            }

        with tempfile.TemporaryDirectory() as temp:
            root = warehouse.init_warehouse(data_dir=temp)
            _seed_warehouse_video(
                root,
                platform="tiktok",
                post_id="tk1",
                published_at=now - timedelta(hours=30),
                metrics_updated_at=now - timedelta(hours=29),
                views=500,
                likes=20,
            )
            _seed_warehouse_video(
                root,
                platform="youtube",
                post_id="yt1",
                published_at=now - timedelta(days=8),
                metrics_updated_at=now - timedelta(days=8),
                views=200,
                likes=10,
            )

            res = metrics_refresh.refresh_warehouse_metrics(
                warehouse_dir=root,
                data_dir=temp,
                now=now,
                direct_client_factory=FakeClient,
                longvideo_fetch_fn=fake_yt,
                sleep_fn=lambda _: None,
            )
            self.assertEqual(opened, 1)
            self.assertEqual(closed, 1)
            self.assertEqual(res["updated"], 2)
            self.assertEqual(res["by_milestone"][metrics_refresh.MILESTONE_24H], 1)
            self.assertEqual(res["by_milestone"][metrics_refresh.MILESTONE_7D], 1)
            self.assertIsNotNone(res["rescore"])

            tk_manifest = json.loads((root / "videos/tiktok/tk1/manifest.json").read_text())
            self.assertEqual(tk_manifest["metrics"]["views"], 55000)
            self.assertEqual(tk_manifest["metrics"]["source"], metrics_refresh.MILESTONE_24H)
            self.assertEqual(len(tk_manifest["metrics_snapshots"]), 2)

            with warehouse.connect_db(root) as conn:
                row = conn.execute(
                    "SELECT views, likes, saves FROM videos WHERE video_key = 'tiktok:tk1'"
                ).fetchone()
            self.assertEqual((row["views"], row["likes"], row["saves"]), (55000, 4200, 900))

    def test_refresh_skips_tiktok_during_cooldown_and_trips_on_waf(self):
        now = datetime(2026, 12, 10, 6, 0, 0, tzinfo=UTC)
        with tempfile.TemporaryDirectory() as temp:
            root = warehouse.init_warehouse(data_dir=temp)
            _seed_warehouse_video(
                root,
                platform="tiktok",
                post_id="tk_waf_1",
                published_at=now - timedelta(hours=30),
                metrics_updated_at=now - timedelta(hours=29),
            )
            _seed_warehouse_video(
                root,
                platform="tiktok",
                post_id="tk_waf_2",
                published_at=now - timedelta(hours=31),
                metrics_updated_at=now - timedelta(hours=30),
            )

            class WafClient:
                def __init__(self, platform, url, args):
                    pass

                async def open(self):
                    raise CrawlError("tiktok_waf_challenge_required")

                async def close(self):
                    pass

            with mock.patch.object(metrics_refresh, "notify_platform_cooldown") as notify_mock:
                res1 = metrics_refresh.refresh_warehouse_metrics(
                    warehouse_dir=root,
                    data_dir=temp,
                    now=now,
                    direct_client_factory=WafClient,
                )
            self.assertEqual(res1["updated"], 0)
            self.assertEqual(res1["skipped_cooldown"], 1)
            self.assertEqual(notify_mock.call_count, 1)
            self.assertTrue(platform_guard.is_platform_in_cooldown("tiktok", temp))


class ScheduleConsolidationTests(unittest.TestCase):
    def test_run_account_pools_defaults_to_instant_mode_for_find_new_and_rec_auto_approve(self):
        captured = {}

        def fake_run_cycle(**kwargs):
            captured.update(kwargs)
            return {"jobs": [], "checks": [], "discovery": []}

        with (
            tempfile.TemporaryDirectory() as temp,
            mock.patch.object(sys, "argv", ["run_account_pools.py", "--max-jobs", "3"]),
            mock.patch.object(run_account_pools, "load_env_file"),
            mock.patch.object(run_account_pools, "acquire_lock", return_value=True),
            mock.patch.object(run_account_pools, "release_lock"),
            mock.patch.object(run_account_pools, "runner_data_dir", return_value=Path(temp)),
            mock.patch.object(account_pools, "run_cycle", side_effect=fake_run_cycle),
        ):
            rc = run_account_pools.main()
        self.assertEqual(rc, 0)
        self.assertEqual(captured["job_policy_id"], "rec_auto_approve")
        self.assertFalse(captured["include_scheduled_discovery"])
        self.assertFalse(captured["maintenance"])

    def test_account_pools_run_cycle_forwards_policy_and_include_scheduled_filters(self):
        payloads = []

        def fake_api(method, path, payload=None):
            payloads.append((method, path, payload))
            if path.startswith("/api/recommendations/taste-profile/status"):
                return {"needs_rebuild": False}
            return None

        with (
            tempfile.TemporaryDirectory() as temp,
            mock.patch.object(account_pools, "runner_data_dir", return_value=Path(temp)),
            mock.patch.object(account_pools, "api_request", side_effect=fake_api),
        ):
            account_pools.run_cycle(
                max_jobs=2,
                maintenance=False,
                job_policy_id="rec_auto_approve",
                include_scheduled_discovery=False,
            )

        self.assertIn(
            ("POST", "/api/catalog/jobs/claim", {"policy_id": "rec_auto_approve"}), payloads
        )
        rec_claim = next(p for m, path, p in payloads if path == "/api/recommendations/claim")
        self.assertIs(rec_claim["include_scheduled"], False)

    def test_daily_crawl_runs_all_morning_stages_in_order_under_one_shared_chrome(self):
        order = []
        chrome_events = []

        @contextmanager
        def fake_shared_chrome(platform="tiktok", **kwargs):
            chrome_events.append(("enter", platform))
            order.append("chrome_enter")
            try:
                yield {"port": 9222, "reused": False, "owned": True}
            finally:
                chrome_events.append(("exit", platform))
                order.append("chrome_exit")

        with (
            tempfile.TemporaryDirectory() as temp,
            mock.patch.dict(
                run_daily.os.environ,
                {"FEEDCONTROL_LOCK_HELD": "1", "FEEDCONTROL_ML_LOCK_HELD": "1"},
            ),
            mock.patch.object(run_daily, "DATA_DIR", Path(temp)),
            mock.patch.object(run_daily, "LOG_PATH", Path(temp) / "daily.log"),
            mock.patch.object(run_daily, "shared_chrome_session", side_effect=fake_shared_chrome),
            mock.patch.object(
                run_daily,
                "fetch_and_write_cloud_snapshot",
                side_effect=lambda rid, rdir, log: (
                    order.append("snapshot") or {"run_id": rid, "history_ids": [], "targets": []}
                ),
            ),
            mock.patch.object(
                run_daily,
                "build_and_write_crawl_plan",
                side_effect=lambda snap, rdir, log: order.append("plan") or {"platforms": {}},
            ),
            mock.patch.object(
                run_daily,
                "execute_and_write_crawl_results",
                side_effect=lambda plan, hist, rdir, log: (
                    order.append("crawl") or {"records": [], "items": []}
                ),
            ),
            mock.patch.object(
                run_daily,
                "deliver_and_write_results",
                side_effect=lambda cres, rdir, log: order.append("deliver") or {"sent": []},
            ),
            mock.patch.object(
                run_daily,
                "sync_and_cleanup",
                side_effect=lambda dres, log: order.append("sync") or {"sent_count": 0},
            ),
            mock.patch.object(
                run_daily,
                "report_healthy_crawl_checks",
                side_effect=lambda cres, rid, log: order.append("health_checks") or {"reported": 0},
            ),
            mock.patch.object(
                run_daily.account_pools,
                "run_cycle",
                side_effect=lambda **kw: (
                    order.append(
                        f"pools(policy={kw.get('job_policy_id')},"
                        f"sched={kw.get('include_scheduled_discovery')},"
                        f"maint={kw.get('maintenance')},"
                        f"respect_cd={kw.get('respect_cooldown_for_intake')})"
                    )
                    or {"jobs": [], "checks": [], "discovery": []}
                ),
            ),
            mock.patch.object(
                run_daily.metrics_refresh,
                "refresh_warehouse_metrics",
                side_effect=lambda **kw: order.append("metrics_refresh") or {"updated": 0},
            ),
        ):
            result = run_daily.daily_crawl()
            extras_files = list((Path(temp) / "_runs").glob("*/morning_extras.json"))
            self.assertEqual(len(extras_files), 1)
            extras = json.loads(extras_files[0].read_text(encoding="utf-8"))
            self.assertIn("urgent_find_new", extras)
            self.assertIn("account_pools", extras)
            self.assertIn("metrics_refresh", extras)

        self.assertEqual(result, {"sent_count": 0})
        self.assertEqual(chrome_events, [("enter", "tiktok"), ("exit", "tiktok")])
        self.assertEqual(
            order,
            [
                "chrome_enter",
                "snapshot",
                "plan",
                "crawl",
                "deliver",
                "sync",
                "health_checks",
                "pools(policy=rec_auto_approve,sched=False,maint=False,respect_cd=None)",
                "pools(policy=None,sched=True,maint=True,respect_cd=True)",
                "metrics_refresh",
                "chrome_exit",
            ],
        )


if __name__ == "__main__":
    unittest.main()
