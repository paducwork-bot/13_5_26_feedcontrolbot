"""Unit tests for strict weak-account (<50) & inactivity (>=60d) audit, sync, and purge."""

from __future__ import annotations

import json
import os
import tempfile
import unittest
from datetime import UTC, datetime, timedelta
from pathlib import Path
from unittest.mock import patch

from feedcrawler import warehouse, weak_accounts


def _sample_channel(
    *,
    handle: str,
    tier: str = "C",
    score: float = 55.0,
    confidence: str = "high",
    flags: list[str] | None = None,
    platform: str = "tiktok",
    mean_cs: float | None = 70.0,
    ab_rate: float | None = 0.6,
    dom_macro: float | None = 0.75,
    dom_format: float | None = 0.80,
    cs_std: float | None = 5.0,
    n_classified: int = 8,
    p4_coh: float = 72.0,
    p5_val: float = 68.0,
    p2_cons: float = 60.0,
    med_likes: int | None = 5_000,
    followers: int | None = 95_000,
) -> dict:
    return {
        "cid": f"{platform}|https://www.tiktok.com/@{handle}",
        "platform": platform,
        "handle": handle,
        "display_name": f"Channel {handle}",
        "profile_url": f"https://www.tiktok.com/@{handle}",
        "warehouse_videos": n_classified,
        "account_quality_score": score,
        "tier": tier,
        "confidence": confidence,
        "pillars": {
            "scale_vitality": 55.0,
            "consistency_stability": p2_cons,
            "correlation_depth": 65.0,
            "content_coherence": p4_coh,
            "content_value_integrity": p5_val,
        },
        "metrics": {
            "followers": followers,
            "med_likes": med_likes,
            "organic_posts_count": 10,
            "classified_videos_count": n_classified,
            "mean_calibrated_content_score": mean_cs,
            "ab_rate": ab_rate,
            "dom_macro_share": dom_macro,
            "dom_format_share": dom_format,
            "content_score_std": cs_std,
            "like_p25_p50": 0.45,
        },
        "flags": list(flags or []),
    }


def _seed_warehouse_video(
    root: Path,
    *,
    platform: str,
    post_id: str,
    profile_url: str,
    account_handle: str,
) -> Path:
    bundle_rel = f"videos/{platform}/{post_id}"
    bundle_dir = root / bundle_rel
    media_dir = bundle_dir / "media"
    media_dir.mkdir(parents=True, exist_ok=True)
    video_file = media_dir / "video.mp4"
    video_file.write_bytes(b"fake-mp4-bytes-" + post_id.encode("utf-8"))
    manifest_file = bundle_dir / "manifest.json"
    manifest_file.write_text(
        json.dumps({"video_key": f"{platform}:{post_id}", "profile_url": profile_url}),
        encoding="utf-8",
    )
    asset_rel = f"{bundle_rel}/media/video.mp4"
    sha = warehouse.checksum(video_file)
    size = video_file.stat().st_size
    now_iso = "2026-12-11T00:00:00+00:00"
    video_key = f"{platform}:{post_id}"

    with warehouse.connect_db(root) as conn:
        conn.execute(
            """
            INSERT INTO videos (
              video_key, platform, post_id, bundle_relpath, account_handle, profile_url,
              post_url, title, source_status, has_video, ingested_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'complete', 1, ?, ?)
            """,
            (
                video_key,
                platform,
                post_id,
                bundle_rel,
                account_handle,
                profile_url,
                f"{profile_url}/video/{post_id}",
                f"Video {post_id}",
                now_iso,
                now_iso,
            ),
        )
        conn.execute(
            """
            INSERT INTO assets (
              asset_id, video_key, role, relpath, sha256, size_bytes, media_type, verified_at
            ) VALUES (?, ?, 'video', ?, ?, ?, 'video/mp4', ?)
            """,
            (f"asset:{video_key}", video_key, asset_rel, sha, size, now_iso),
        )
    return bundle_dir


class WeakAccountsTests(unittest.TestCase):
    def test_strict_audit_protects_good_channels_and_flags_below_50_or_inactive(
        self,
    ):
        # 1. Good content with extreme viral/flop variance (P2=0, 1hit_spike) -> SAFE!
        viral_spike_good = _sample_channel(
            handle="viral_spike_good",
            tier="C",
            score=49.0,
            p2_cons=0.0,
            mean_cs=78.0,
            ab_rate=0.85,
            p5_val=82.0,
            flags=["1hit_spike", "high_variance"],
        )
        self.assertIsNone(weak_accounts.audit_weak_channel(viral_spike_good))

        # 2. High-value multi-topic/multi-format superstar -> SAFE!
        superstar_diverse = _sample_channel(
            handle="superstar_diverse",
            tier="A",
            score=76.0,
            mean_cs=84.0,
            ab_rate=1.0,
            dom_macro=0.31,
            dom_format=0.33,
            p4_coh=47.0,
            p5_val=85.0,
        )
        self.assertIsNone(weak_accounts.audit_weak_channel(superstar_diverse, mean_edit_score=82.0))

        # 3. High-value brand channel with hard_sell flag -> SAFE!
        brand_good = _sample_channel(
            handle="oppocoloros",
            mean_cs=78.1,
            ab_rate=0.91,
            flags=["hard_sell"],
        )
        self.assertIsNone(weak_accounts.audit_weak_channel(brand_good, mean_edit_score=84.0))

        # 4. Unclassified channel (mean_cs=None, low proxy P5) -> NOT flagged for poor content!
        unclassified = _sample_channel(
            handle="no_v3_yet",
            mean_cs=None,
            ab_rate=None,
            n_classified=0,
            p5_val=26.0,
        )
        self.assertIsNone(weak_accounts.audit_weak_channel(unclassified))

        # 5. Strong-content niche channel with low absolute likes (e.g. @swr3online) -> SAFE!
        niche_good_posts = [
            {"likes": 170, "views": 2_000, "published_at": "2026-11-01T00:00:00+00:00"}
            for _ in range(8)
        ] + [
            {"likes": 2_000, "views": 25_000, "published_at": "2026-11-02T00:00:00+00:00"}
            for _ in range(2)
        ]
        niche_flops = weak_accounts.compute_channel_flop_stats("tiktok", niche_good_posts)
        niche_good = _sample_channel(
            handle="swr3online",
            mean_cs=74.1,
            ab_rate=0.909,
            med_likes=174,
            p4_coh=62.0,
        )
        self.assertIsNone(
            weak_accounts.audit_weak_channel(
                niche_good, mean_edit_score=75.7, flop_stats=niche_flops
            )
        )

        # 6. High-engagement entertainment/text channel (55K likes, 10% flop) -> SAFE!
        high_eng_posts = [
            {"likes": 55_000, "views": 500_000, "published_at": "2026-11-01T00:00:00+00:00"}
            for _ in range(9)
        ] + [{"likes": 500, "views": 8_000, "published_at": "2026-11-02T00:00:00+00:00"}]
        high_eng_flops = weak_accounts.compute_channel_flop_stats("tiktok", high_eng_posts)
        high_eng = _sample_channel(
            handle="jason_td7",
            mean_cs=53.5,
            ab_rate=0.0,
            med_likes=55_600,
            dom_macro=0.77,
            dom_format=0.91,
            p4_coh=78.0,
        )
        self.assertIsNone(
            weak_accounts.audit_weak_channel(
                high_eng, mean_edit_score=48.0, flop_stats=high_eng_flops
            )
        )

        # 7. Borderline mediocre channel (>= 50 audit score) -> SAFE!
        mediocre_ch = _sample_channel(
            handle="mediocre_55",
            mean_cs=55.5,
            ab_rate=0.0,
            dom_macro=0.35,
            dom_format=0.40,
            p4_coh=58.0,
            med_likes=1_500,
        )
        self.assertIsNone(weak_accounts.audit_weak_channel(mediocre_ch, mean_edit_score=56.0))

        # 8. Genuinely poor content + weak editing (< 50 audit score) -> FLAGGED (purge videos)!
        poor_q = _sample_channel(
            handle="poor_quality_ch",
            mean_cs=44.5,
            ab_rate=0.0,
            p4_coh=52.0,
            p5_val=36.0,
            med_likes=1_500,
        )
        audit_poor = weak_accounts.audit_weak_channel(poor_q, mean_edit_score=43.0)
        self.assertIsNotNone(audit_poor)
        self.assertLess(audit_poor["audit_score"], 50.0)
        self.assertFalse(audit_poor["preserve_warehouse_videos"])
        self.assertIn("poor_content_quality", audit_poor["reasons"])
        self.assertIn("weak_edit_production", audit_poor["reasons"])

        # 9. Heavy flops on non-strong low-like channel (< 50 audit score) -> FLAGGED!
        flop_posts = [
            {"likes": 120, "views": 1_500, "published_at": "2026-11-01T00:00:00+00:00"}
            for _ in range(8)
        ] + [
            {"likes": 4_500, "views": 60_000, "published_at": "2026-11-02T00:00:00+00:00"}
            for _ in range(2)
        ]
        flop_stats = weak_accounts.compute_channel_flop_stats("tiktok", flop_posts)
        self.assertEqual(flop_stats["flop_ratio"], 0.8)
        flop_ch = _sample_channel(
            handle="flop_heavy", mean_cs=58.0, ab_rate=0.20, p4_coh=55.0, med_likes=120
        )
        audit_flop = weak_accounts.audit_weak_channel(
            flop_ch, mean_edit_score=50.0, flop_stats=flop_stats
        )
        self.assertIsNotNone(audit_flop)
        self.assertLess(audit_flop["audit_score"], 50.0)
        self.assertIn("excessive_flops", audit_flop["reasons"])

        # 10. Good-quality channel inactive >= 60 days -> FLAGGED (keep videos)!
        good_inactive = _sample_channel(
            handle="dormant_gem",
            tier="A",
            score=74.8,
            mean_cs=75.4,
            ab_rate=0.80,
            med_likes=21_000,
        )
        audit_inact = weak_accounts.audit_weak_channel(
            good_inactive,
            mean_edit_score=74.0,
            inactivity_stats={
                "latest_post_at": "2026-09-10T00:00:00Z",
                "observed_at": "2026-12-10T00:00:00Z",
                "days_since_last_post": 96.0,
                "source": "baseline_scan",
            },
        )
        self.assertIsNotNone(audit_inact)
        self.assertEqual(audit_inact["reasons"], ["inactive_channel"])
        self.assertTrue(audit_inact["preserve_warehouse_videos"])
        self.assertEqual(audit_inact["audit_score"], 74.8)

        # 11. Weak AND inactive -> FLAGGED with preserve_warehouse_videos=False (purge weak videos)!
        audit_both = weak_accounts.audit_weak_channel(
            poor_q,
            mean_edit_score=43.0,
            inactivity_stats={
                "latest_post_at": "2026-09-10T00:00:00Z",
                "observed_at": "2026-12-10T00:00:00Z",
                "days_since_last_post": 96.0,
                "source": "baseline_scan",
            },
        )
        self.assertIsNotNone(audit_both)
        self.assertFalse(audit_both["preserve_warehouse_videos"])
        self.assertIn("poor_content_quality", audit_both["reasons"])
        self.assertIn("inactive_channel", audit_both["reasons"])

    def test_verified_inactivity_checks_fresh_observations_and_0_video_baselines(self):
        now = datetime(2026, 12, 15, 12, 0, tzinfo=UTC)

        # Stale observation (>45d ago) must NOT trigger inactivity
        stale_obs = weak_accounts.compute_channel_inactivity(
            baseline={
                "latest_post_at": "2026-08-01T00:00:00Z",
                "latest_post_observed_at": "2026-10-01T00:00:00Z",
            },
            now=now,
        )
        self.assertIsNone(stale_obs)

        # Fresh baseline_scan confirms >=60d inactivity
        fresh_bl = weak_accounts.compute_channel_inactivity(
            baseline={
                "latest_post_at": "2026-10-01T00:00:00Z",
                "latest_post_observed_at": "2026-12-12T00:00:00Z",
            },
            now=now,
        )
        self.assertIsNotNone(fresh_bl)
        self.assertEqual(fresh_bl["source"], "baseline_scan")
        self.assertGreaterEqual(fresh_bl["days_since_last_post"], 75.0)

        # Newer warehouse video overrides older snapshot timestamp (safety guard)
        guarded = weak_accounts.compute_channel_inactivity(
            baseline={
                "latest_post_at": "2026-09-01T00:00:00Z",
                "latest_post_observed_at": "2026-12-10T00:00:00Z",
            },
            latest_warehouse_post_at=now - timedelta(days=10),
            now=now,
        )
        self.assertIsNotNone(guarded)
        self.assertLess(guarded["days_since_last_post"], 11.0)

        # Transitional zero-window baseline + old warehouse video works when scanned_count > 0
        zero_win = weak_accounts.compute_channel_inactivity(
            baseline={
                "updated_at": "2026-12-10T00:00:00Z",
                "scanned_count": 35,
                "too_fresh_count": 0,
                "mature_window_count": 0,
                "window_days": 30,
            },
            latest_warehouse_post_at=now - timedelta(days=200),
            now=now,
        )
        self.assertIsNotNone(zero_win)
        self.assertEqual(zero_win["source"], "baseline_zero_window_warehouse")
        self.assertGreaterEqual(zero_win["days_since_last_post"], 199.0)

        # select_weak_account_candidates catches 0-video inactive channels from baselines
        cands = weak_accounts.select_weak_account_candidates(
            {"ok": True, "scoring_version": "account_quality.v2", "channels": []},
            channel_baselines={
                "https://www.tiktok.com/@dormant_zero": {
                    "platform": "tiktok",
                    "profile_url": "https://www.tiktok.com/@dormant_zero",
                    "updated_at": "2026-12-12T00:00:00Z",
                    "latest_post_at": "2026-09-20T00:00:00Z",
                    "latest_post_observed_at": "2026-12-12T00:00:00Z",
                    "account_quality_score": 71.0,
                    "account_tier": "A",
                }
            },
            now=now,
        )
        self.assertEqual(len(cands), 1)
        self.assertEqual(cands[0]["profile_url"], "https://www.tiktok.com/@dormant_zero")
        self.assertEqual(cands[0]["flags"], ["inactive_channel"])
        self.assertTrue(cands[0]["evidence"]["preserve_warehouse_videos"])
        self.assertEqual(cands[0]["evidence"]["audit_version"], "weak_audit.v3")

    def test_sync_posts_candidates_and_respects_kill_switch_and_missing_warehouse(self):
        calls = []

        def fake_api(method, path, payload=None):
            calls.append((method, path, payload))
            return {"ok": True, "matched_active": 1, "queued": 1, "notified_count": 1}

        with patch.dict(os.environ, {"WEAK_ACCOUNT_REVIEW_ENABLED": "0"}, clear=False):
            res_disabled = weak_accounts.sync_weak_accounts_for_review(
                fake_api,
                evaluate_fn=lambda **kw: {"ok": True, "channels": []},
                reconcile_cleanup=False,
            )
            self.assertEqual(res_disabled["skipped"], "disabled")
            self.assertEqual(calls, [])

        with patch.dict(os.environ, {"WEAK_ACCOUNT_REVIEW_ENABLED": "1"}, clear=False):
            res_missing = weak_accounts.sync_weak_accounts_for_review(
                fake_api,
                evaluate_fn=lambda **kw: {"ok": False, "channels": []},
                reconcile_cleanup=False,
            )
            self.assertEqual(res_missing["skipped"], "warehouse_unavailable")
            self.assertEqual(calls, [])

            eval_data = {
                "ok": True,
                "scoring_version": "account_quality.v2",
                "channels": [
                    _sample_channel(
                        handle="weak_acc",
                        tier="D",
                        score=36.4,
                        mean_cs=42.0,
                        ab_rate=0.0,
                        p4_coh=50.0,
                        p5_val=37.0,
                    ),
                    _sample_channel(
                        handle="good_viral_acc",
                        tier="C",
                        score=49.0,
                        p2_cons=0.0,
                        mean_cs=80.0,
                        ab_rate=0.90,
                        flags=["1hit_spike", "high_variance"],
                    ),
                ],
            }
            res_ok = weak_accounts.sync_weak_accounts_for_review(
                fake_api,
                notify=True,
                force_notify=True,
                batch_size=5,
                evaluate_fn=lambda **kw: eval_data,
                reconcile_cleanup=False,
            )
            self.assertTrue(res_ok["ok"])
            self.assertEqual(res_ok["candidates_count"], 1)
            self.assertEqual(len(calls), 1)
            method, path, body = calls[0]
            self.assertEqual(method, "POST")
            self.assertEqual(path, "/api/catalog/weak-accounts/sync")
            self.assertEqual(len(body["candidates"]), 1)
            self.assertEqual(body["candidates"][0]["handle"], "weak_acc")
            self.assertEqual(body["candidates"][0]["flags"], ["poor_content_quality"])

    def test_purge_requires_profile_and_matching_manifest_before_removing_anything(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = warehouse.init_warehouse(data_dir=tmp)
            url = "https://www.tiktok.com/@ocean"
            dirs = [
                _seed_warehouse_video(
                    root, platform="tiktok", post_id=pid, profile_url=url, account_handle="ocean"
                )
                for pid in ("1", "2")
            ]
            purge = warehouse.purge_channel_videos_from_warehouse
            kwargs = dict(platform="tiktok", warehouse_dir=root)
            self.assertFalse(purge(profile_url=url + "/video/1", **kwargs)["ok"])
            manifest = dirs[1] / "manifest.json"
            manifest.write_text(json.dumps({"video_key": "tiktok:2", "profile_url": url + "2"}))
            with self.assertRaisesRegex(ValueError, "inconsistent_bundle_owner"):
                purge(profile_url=url, **kwargs)
            manifest.rename(dirs[1] / "invalid.json")
            with self.assertRaisesRegex(ValueError, "missing_bundle_identity"):
                purge(profile_url=url, **kwargs)
            self.assertTrue(all(d.is_dir() for d in dirs))

    def test_purge_never_matches_names_and_retries_after_partial_failure(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = warehouse.init_warehouse(data_dir=tmp)
            url = "https://www.youtube.com/channel/UCone"
            folders = [
                _seed_warehouse_video(
                    root,
                    platform="youtube",
                    post_id=pid,
                    account_handle="Ocean",
                    profile_url=url if pid != "other" else "https://www.youtube.com/channel/UCtwo",
                )
                for pid in ("a", "b", "other")
            ]
            kwargs = dict(platform="youtube", profile_url=url, handle="Ocean", warehouse_dir=root)
            purge = warehouse.purge_channel_videos_from_warehouse
            self.assertEqual(purge(**kwargs, dry_run=True)["deleted_videos"], 2)
            original = warehouse.shutil.rmtree

            def interrupted(path):
                if path == folders[1]:
                    raise PermissionError
                original(path)

            with patch.object(warehouse.shutil, "rmtree", side_effect=interrupted):
                with self.assertRaises(PermissionError):
                    purge(**kwargs)
            self.assertEqual(purge(**kwargs)["deleted_videos"], 2)
            self.assertTrue(folders[2].is_dir())

    def test_reconcile_archived_videos_purges_only_archived_channel_and_preserves_catalog_jobs(
        self,
    ):
        with tempfile.TemporaryDirectory() as tmp:
            data_dir = Path(tmp)
            root = warehouse.init_warehouse(data_dir=data_dir)

            # Seed 2 videos for archived channel + 1 video for active channel + channel job JSON
            arch_b1 = _seed_warehouse_video(
                root,
                platform="tiktok",
                post_id="arch_1",
                profile_url="https://www.tiktok.com/@weak_archived",
                account_handle="weak_archived",
            )
            arch_b2 = _seed_warehouse_video(
                root,
                platform="tiktok",
                post_id="arch_2",
                profile_url="https://www.tiktok.com/@weak_archived",
                account_handle="weak_archived",
            )
            keep_b1 = _seed_warehouse_video(
                root,
                platform="tiktok",
                post_id="keep_1",
                profile_url="https://www.tiktok.com/@good_active",
                account_handle="good_active",
            )
            jobs_dir = data_dir / "_catalog" / "jobs"
            jobs_dir.mkdir(parents=True, exist_ok=True)
            job_json = jobs_dir / "archived_channel_profile.json"
            job_json.write_text(
                json.dumps({"profile_url": "https://www.tiktok.com/@weak_archived"}),
                encoding="utf-8",
            )

            api_calls = []

            def fake_api(method, path, payload=None):
                api_calls.append((method, path, payload))
                if path.startswith("/api/catalog/weak-accounts/cleanup/pending"):
                    return {
                        "ok": True,
                        "items": [
                            {
                                "review_id": "rev_arch_001",
                                "platform": "tiktok",
                                "profile_url": "https://www.tiktok.com/@weak_archived",
                                "handle": "weak_archived",
                            }
                        ],
                    }
                if path == "/api/catalog/weak-accounts/cleanup/complete":
                    return {"ok": True, "warehouse_cleanup_status": "done"}
                raise AssertionError(f"Unexpected API call: {method} {path}")

            summary = weak_accounts.reconcile_archived_weak_account_videos(
                fake_api, data_dir=data_dir
            )
            self.assertTrue(summary["ok"])
            self.assertEqual(summary["processed"], 1)
            self.assertEqual(summary["deleted_videos"], 2)
            self.assertGreater(summary["freed_bytes"], 0)

            # Archived video bundles deleted; kept bundle and channel job metadata preserved
            self.assertFalse(arch_b1.exists())
            self.assertFalse(arch_b2.exists())
            self.assertTrue(keep_b1.exists())
            self.assertTrue(job_json.is_file())

            # Warehouse verify passes cleanly with only the kept channel remaining
            verify = warehouse.verify_warehouse(data_dir=data_dir)
            self.assertTrue(verify["ok"], verify["errors"])
            self.assertEqual(verify["checked_manifests"], 1)
            self.assertEqual(verify["checked_assets"], 1)

            # Complete callback reported accurate deleted_videos count
            complete_call = next(
                p
                for m, path, p in api_calls
                if path == "/api/catalog/weak-accounts/cleanup/complete"
            )
            self.assertEqual(complete_call["review_id"], "rev_arch_001")
            self.assertEqual(complete_call["status"], "done")
            self.assertEqual(complete_call["deleted_videos"], 2)


if __name__ == "__main__":
    unittest.main()
