"""Unit tests for the 3-tier data-driven pre-download funnel, learner, and safe prune."""

from __future__ import annotations

import json
import sqlite3
import tempfile
import unittest
from datetime import UTC, datetime, timedelta
from pathlib import Path

from feedcrawler import account_sample_warehouse, channel_baseline, warehouse
from feedcrawler.intelligence.engagement import build_cohort_priors, evaluate_video_engagement
from feedcrawler.intelligence.predownload_triage import (
    apply_flop_video_prune,
    apply_low_value_prune,
    evaluate_channel_viral_breakout,
    fit_predownload_model,
    plan_flop_video_prune,
    plan_low_value_prune,
    refresh_predownload_model_if_stale,
    triage_predownload_candidates,
)
from feedcrawler.intelligence.ranking import compute_selection_score
from feedcrawler.intelligence.schemas import select_rubric


def _iso(dt: datetime) -> str:
    return dt.astimezone(UTC).isoformat(timespec="seconds").replace("+00:00", "Z")


class Tier1MultiSignalAndViralTests(unittest.TestCase):
    def test_viral_breakout_always_kept_while_paid_boost_still_blocked(self):
        now = datetime(2026, 12, 9, 0, 0, tzinfo=UTC)
        posts = [
            # 5 baseline organic posts: views 10K..14K (median 12K), 8% likes, 20% save/like, 60s
            *[
                {
                    "post_id": f"org_{i}",
                    "url": f"https://www.tiktok.com/@edu/video/org_{i}",
                    "published_at": _iso(now - timedelta(days=6 + i * 2)),
                    "views": 10_000 + i * 1_000,
                    "likes": int((10_000 + i * 1_000) * 0.08),
                    "saves": int((10_000 + i * 1_000) * 0.08 * 0.20),
                    "comments": 20,
                    "duration_sec": 60,
                }
                for i in range(5)
            ],
            # Organic viral breakout: 5x median views (60K), healthy likes, short 11s & low saves
            # -> MUST BE KEPT even on a Tier-D education channel because organic viral has value!
            {
                "post_id": "viral_short",
                "url": "https://www.tiktok.com/@edu/video/viral_short",
                "published_at": _iso(now - timedelta(days=7)),
                "views": 60_000,
                "likes": 4_200,
                "saves": 120,
                "comments": 80,
                "duration_sec": 11,
            },
            # Paid-boost fake viral: 80K views, collapsed likes (80) & 0 comments -> STILL BLOCKED
            {
                "post_id": "ads_fake",
                "url": "https://www.tiktok.com/@edu/video/ads_fake",
                "published_at": _iso(now - timedelta(days=8)),
                "views": 80_000,
                "likes": 80,
                "saves": 5,
                "comments": 0,
                "duration_sec": 45,
            },
        ]
        rep = channel_baseline.evaluate_channel_posts(
            "tiktok",
            posts,
            now=now,
            min_likes_floor=0,
            channel_tier="D",
            channel_topics=["education-english-learning"],
            data_dir=tempfile.gettempdir(),
        )
        qual_by_id = {p["post_id"]: p for p in rep["qualifying_posts"]}
        self.assertIn("viral_short", qual_by_id)
        self.assertEqual(qual_by_id["viral_short"]["qualify_reason"], "viral_breakout")
        self.assertTrue(qual_by_id["viral_short"]["is_viral_breakout"])
        self.assertEqual(rep["viral_breakout_count"], 1)

        ads_ids = {p["post_id"] for p in rep["ads_suspect_posts"]}
        self.assertEqual(ads_ids, {"ads_fake"})
        self.assertNotIn("ads_fake", qual_by_id)

    def test_save_depth_rescue_clickbait_short_guard_and_tier_adaptive_cutoffs(self):
        now = datetime(2026, 12, 9, 0, 0, tzinfo=UTC)
        posts = [
            # 5 standard posts: views 10K, likes 800 (8%), saves 160 (20% of likes), 60s
            *[
                {
                    "post_id": f"std_{i}",
                    "url": f"https://www.tiktok.com/@prof/video/std_{i}",
                    "published_at": _iso(now - timedelta(days=7 + i * 2)),
                    "views": 10_000,
                    "likes": 800,
                    "saves": 160,
                    "comments": 25,
                    "duration_sec": 60,
                }
                for i in range(5)
            ],
            # Buried gem: low views (0.35x = 3500), high save/like (0.40 = 2.0x median), 120s
            {
                "post_id": "buried_gem",
                "url": "https://www.tiktok.com/@prof/video/buried_gem",
                "published_at": _iso(now - timedelta(days=8)),
                "views": 3_500,
                "likes": 280,
                "saves": 112,
                "comments": 15,
                "duration_sec": 120,
            },
            # Clickbait: high views (15K = 1.5x), collapsed like/view (3%) & save/like (8%)
            {
                "post_id": "clickbait_1",
                "url": "https://www.tiktok.com/@prof/video/clickbait_1",
                "published_at": _iso(now - timedelta(days=9)),
                "views": 15_000,
                "likes": 450,
                "saves": 36,
                "comments": 10,
                "duration_sec": 45,
            },
            # Short 10s fluff clip on an education channel (views 11K, ordinary saves)
            {
                "post_id": "short_fluff",
                "url": "https://www.tiktok.com/@prof/video/short_fluff",
                "published_at": _iso(now - timedelta(days=10)),
                "views": 11_000,
                "likes": 880,
                "saves": 140,
                "comments": 10,
                "duration_sec": 10,
            },
            # Mid-lower post (0.65x across the board) -> kept on Tier S, skipped on Tier C
            {
                "post_id": "mid_post",
                "url": "https://www.tiktok.com/@prof/video/mid_post",
                "published_at": _iso(now - timedelta(days=11)),
                "views": 6_500,
                "likes": 520,
                "saves": 104,
                "comments": 12,
                "duration_sec": 55,
            },
        ]

        with tempfile.TemporaryDirectory() as temp:
            rep_edu_s = channel_baseline.evaluate_channel_posts(
                "tiktok",
                posts,
                now=now,
                min_likes_floor=0,
                channel_tier="S",
                channel_topics=["education-english-learning"],
                data_dir=temp,
            )
            qual_s = {p["post_id"]: p for p in rep_edu_s["qualifying_posts"]}
            self.assertIn("buried_gem", qual_s)
            self.assertEqual(qual_s["buried_gem"]["qualify_reason"], "save_depth_rescue")
            self.assertIn("mid_post", qual_s)
            self.assertEqual({p["post_id"] for p in rep_edu_s["clickbait_posts"]}, {"clickbait_1"})
            self.assertEqual(
                {p["post_id"] for p in rep_edu_s["short_low_depth_posts"]}, {"short_fluff"}
            )

            # Same posts on a Music channel: short 10s clip is NOT penalized as short_low_depth!
            rep_music = channel_baseline.evaluate_channel_posts(
                "tiktok",
                posts,
                now=now,
                min_likes_floor=0,
                channel_tier="A",
                channel_topics=["music-pop"],
                data_dir=temp,
            )
            self.assertEqual(rep_music["short_low_depth_count"], 0)
            self.assertIn("short_fluff", {p["post_id"] for p in rep_music["qualifying_posts"]})

            # On Tier C channel, mid_post (0.65x) is rejected by tighter cutoff (1.15)
            rep_c = channel_baseline.evaluate_channel_posts(
                "tiktok",
                posts,
                now=now,
                min_likes_floor=0,
                channel_tier="C",
                channel_topics=["education-english-learning"],
                data_dir=temp,
            )
            self.assertNotIn("mid_post", {p["post_id"] for p in rep_c["qualifying_posts"]})

            # Verify learned weights from _state/predownload_model.json are auto-loaded
            model_path = channel_baseline.predownload_model_state_path(temp)
            model_path.parent.mkdir(parents=True, exist_ok=True)
            model_path.write_text(
                json.dumps(
                    {
                        "model_version": "predownload_model.test",
                        "weights_by_platform": {
                            "tiktok": {
                                "reach": 0.4,
                                "save_vol": 0.3,
                                "save_depth": 0.2,
                                "duration": 0.1,
                            }
                        },
                        "tier_cutoffs": {"S": 0.50, "A": 0.70, "B": 0.90, "C": 1.20, "D": 1.40},
                    }
                ),
                encoding="utf-8",
            )
            rep_loaded = channel_baseline.evaluate_channel_posts(
                "tiktok",
                posts,
                now=now,
                min_likes_floor=0,
                channel_tier="S",
                channel_topics=["education-english-learning"],
                data_dir=temp,
            )
            self.assertEqual(rep_loaded["learned_model_version"], "predownload_model.test")
            self.assertEqual(rep_loaded["effective_cutoff"], 0.50)


class Tier2CaptionTriageTests(unittest.TestCase):
    def test_caption_triage_drops_spam_protects_viral_and_fails_open(self):
        candidates = [
            {
                "post_id": "keep_edu",
                "caption": "5 mental models for system design interviews",
                "duration_sec": 120,
                "baseline_ratio": 1.2,
                "rel_save_to_like": 1.4,
                "is_viral_breakout": False,
            },
            {
                "post_id": "skip_promo",
                "caption": "FLASH SALE 70% OFF link in bio buy now!",
                "duration_sec": 30,
                "baseline_ratio": 1.1,
                "rel_save_to_like": 0.8,
                "is_viral_breakout": False,
            },
            {
                "post_id": "viral_hook",
                "caption": "Wait for the twist at the end!",
                "duration_sec": 14,
                "baseline_ratio": 8.5,
                "rel_save_to_like": 0.7,
                "is_viral_breakout": True,
            },
            {
                "post_id": "viral_spam",
                "caption": "50% coupon shop link bio promo only today",
                "duration_sec": 20,
                "baseline_ratio": 5.0,
                "rel_save_to_like": 0.6,
                "is_viral_breakout": True,
            },
        ]

        def fake_llm_post(_url, _payload, _timeout):
            return {
                "choices": [
                    {
                        "message": {
                            "content": json.dumps(
                                {
                                    "decisions": [
                                        {
                                            "post_id": "keep_edu",
                                            "action": "keep",
                                            "category": "quality",
                                            "reason": "Strong tutorial",
                                        },
                                        {
                                            "post_id": "skip_promo",
                                            "action": "skip",
                                            "category": "hard_sell_spam",
                                            "reason": "Pure sales promo",
                                        },
                                        {
                                            "post_id": "viral_hook",
                                            "action": "skip",
                                            "category": "empty_trend_noise",
                                            "reason": "Short hook clip",
                                        },
                                        {
                                            "post_id": "viral_spam",
                                            "action": "skip",
                                            "category": "hard_sell_spam",
                                            "reason": "Pure coupon spam",
                                        },
                                    ]
                                }
                            )
                        }
                    }
                ]
            }

        kept, skipped, meta = triage_predownload_candidates(
            "tiktok",
            candidates,
            channel_topics=["technology-programming"],
            channel_tier="A",
            llm_post_fn=fake_llm_post,
        )
        # viral_hook is PROTECTED from empty_trend_noise; skip_promo & viral_spam dropped
        self.assertEqual([c["post_id"] for c in kept], ["keep_edu", "viral_hook"])
        self.assertEqual([c["post_id"] for c in skipped], ["skip_promo", "viral_spam"])
        self.assertTrue(all(c["skip_reason"] == "caption_triage_skip" for c in skipped))
        self.assertEqual(meta["viral_protected"], 1)

        # Fail-open on LLM error: keeps ALL candidates
        def broken_llm(_url, _payload, _timeout):
            raise RuntimeError("llm down")

        kept_err, skipped_err, meta_err = triage_predownload_candidates(
            "tiktok", candidates, llm_post_fn=broken_llm
        )
        self.assertEqual(len(kept_err), len(candidates))
        self.assertEqual(len(skipped_err), 0)
        self.assertEqual(meta_err["status"], "fallback_error")

    def test_backfill_wires_tier2_caption_triage_before_download(self):
        now = datetime(2026, 12, 9, 0, 0, tzinfo=UTC)
        with tempfile.TemporaryDirectory() as temp:
            data_dir = Path(temp)
            snapshot = {
                "platform": "tiktok",
                "profile_url": "https://www.tiktok.com/@triage_demo",
                "handle": "triage_demo",
                "observed_at": _iso(now),
                "posts": [
                    {
                        "post_id": "p_keep",
                        "post_url": "https://www.tiktok.com/@triage_demo/video/p_keep",
                        "published_at": _iso(now - timedelta(days=8)),
                        "caption": "Deep Python architecture lesson",
                        "views": 120_000,
                        "likes": 12_000,
                        "saves": 2_200,
                        "comments": 300,
                        "duration_sec": 90,
                    },
                    {
                        "post_id": "p_spam",
                        "post_url": "https://www.tiktok.com/@triage_demo/video/p_spam",
                        "published_at": _iso(now - timedelta(days=9)),
                        "caption": "Flash sale buy my course now",
                        "views": 120_000,
                        "likes": 11_500,
                        "saves": 2_000,
                        "comments": 250,
                        "duration_sec": 60,
                    },
                ],
            }
            assessment = {
                "platform": "tiktok",
                "profile_url": "https://www.tiktok.com/@triage_demo",
                "handle": "triage_demo",
                "topics": ["technology-programming"],
                "observed_at": _iso(now),
                "account_quality": {"tier": "A", "account_quality_score": 74.0},
            }

            def fake_triage(_plat, items, **_kw):
                kept = [x for x in items if x["post_id"] != "p_spam"]
                dropped = [
                    {**x, "skip_reason": "caption_triage_skip"}
                    for x in items
                    if x["post_id"] == "p_spam"
                ]
                return kept, dropped, {"status": "ok", "skipped": len(dropped)}

            downloaded: list[str] = []

            def fake_dl(_plat, _purl, _h, posts, **_kw):
                downloaded.extend(p["post_id"] for p in posts)
                return len(posts), 0

            summary = account_sample_warehouse.backfill_channel_to_warehouse(
                snapshot,
                assessment,
                data_dir=data_dir,
                extract_audio=False,
                now=now,
                download_batch_fn=fake_dl,
                run_caption_triage=True,
                triage_fn=fake_triage,
            )
            self.assertEqual(downloaded, ["p_keep"])
            self.assertEqual(summary["skipped_caption_triage"], 1)
            saved = channel_baseline.load_channel_baselines(data_dir)[
                "https://www.tiktok.com/@triage_demo"
            ]
            self.assertEqual(saved["account_topics"], ["technology-programming"])
            self.assertEqual(saved["caption_triage_skipped_count"], 1)


class Tier3CalibrationAndSafePruneTests(unittest.TestCase):
    def _seed_synthetic_warehouse(self, data_dir: Path) -> tuple[Path, Path]:
        root = warehouse.init_warehouse(data_dir=data_dir)
        now = datetime(2026, 12, 9, 0, 0, tzinfo=UTC)

        with warehouse.connect_db(root) as conn:
            # 6 channels x 8 videos = 48 videos across tiktok & douyin
            for ch_idx in range(6):
                plat = "tiktok" if ch_idx < 3 else "douyin"
                handle = f"creator_{ch_idx}"
                purl = (
                    f"https://www.tiktok.com/@{handle}"
                    if plat == "tiktok"
                    else f"https://www.douyin.com/user/sec_{ch_idx}"
                )
                for v_idx in range(8):
                    pid = f"{ch_idx}_{v_idx}"
                    vkey = f"{plat}:{pid}"
                    rel = f"videos/{plat}/{pid}"
                    bdir = root / rel
                    (bdir / "media").mkdir(parents=True, exist_ok=True)
                    (bdir / "media" / "video.mp4").write_bytes(b"x" * 1024)
                    (bdir / "manifest.json").write_text(
                        json.dumps({"video_key": vkey, "source_status": "complete"}),
                        encoding="utf-8",
                    )
                    # Alternate high-value vs low-value videos + 1 viral + 1 Grade D
                    is_good = v_idx < 5
                    is_viral = v_idx == 5
                    is_grade_d = v_idx == 7
                    views = 60_000 if is_viral else (15_000 if is_good else 5_000)
                    likes = 5_000 if is_viral else (1_200 if is_good else 300)
                    saves = 350 if is_good else (200 if is_viral else 20)
                    comments = 40 if is_good else 5
                    dur = 90.0 if is_good else (12.0 if is_grade_d else 25.0)
                    cs = 82.0 if is_good else (50.0 if is_grade_d else 60.0)
                    grade = (
                        "A" if v_idx == 0 else ("B" if is_good else ("D" if is_grade_d else "C"))
                    )
                    eng = 78.0 if (is_viral or v_idx == 6) else 45.0
                    sel = round(0.75 * cs + 0.25 * eng, 2)
                    conn.execute(
                        """
                        INSERT INTO videos (
                            video_key, platform, post_id, bundle_relpath, account_handle,
                            profile_url, post_url, title, source_status, has_video,
                            has_audio_stream, has_extracted_audio, has_transcript,
                            duration_sec, classification_status, primary_topic, quality_grade,
                            quality_score, ingested_at, updated_at, views, likes, saves,
                            comments, shares, published_at, active_assessment_version,
                            content_score, engagement_score, selection_score
                        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                        """,
                        (
                            vkey,
                            plat,
                            pid,
                            rel,
                            handle,
                            purl,
                            f"{purl}/video/{pid}",
                            f"Title {pid}",
                            "complete",
                            1,
                            1,
                            0,
                            0,
                            dur,
                            "classified",
                            "education-english-learning",
                            grade,
                            cs,
                            _iso(now),
                            _iso(now),
                            None if plat == "douyin" else views,
                            likes,
                            saves,
                            comments,
                            20,
                            _iso(now - timedelta(days=10 + v_idx)),
                            "auto_v3",
                            cs,
                            eng,
                            sel,
                        ),
                    )
            conn.commit()

        # Seed rub_reco.sqlite3 with user like on one Grade-D video so prune protects it
        reco_path = data_dir / "rub-web" / "rub_reco.sqlite3"
        reco_path.parent.mkdir(parents=True, exist_ok=True)
        rconn = sqlite3.connect(reco_path)
        rconn.execute(
            """
            CREATE TABLE viewer_interactions (
                user_id TEXT, video_key TEXT, liked INTEGER, saved INTEGER,
                replay_count INTEGER, max_watch_ratio REAL, watch_count INTEGER, last_reward REAL
            )
            """
        )
        rconn.execute(
            "INSERT INTO viewer_interactions VALUES ('u1', 'tiktok:0_7', 1, 0, 0, 0.9, 1, 1.0)"
        )
        rconn.commit()
        rconn.close()
        return root, reco_path

    def test_fit_predownload_model_refresh_and_safe_prune_lifecycle(self):
        with tempfile.TemporaryDirectory() as temp:
            data_dir = Path(temp)
            root, reco_path = self._seed_synthetic_warehouse(data_dir)

            # 1. Calibration writes _state/predownload_model.json with normalized weights & OOF CV
            cal = fit_predownload_model(
                data_dir=data_dir,
                warehouse_dir=root,
                reco_db_path=reco_path,
                write_state=True,
            )
            self.assertTrue(cal["ok"])
            self.assertEqual(cal["rub_feedback_positive_count"], 1)
            self.assertAlmostEqual(
                sum(cal["weights_by_platform"]["_default"].values()), 1.0, places=3
            )
            self.assertEqual(cal["cv_comparison"]["learned_3tier_cv"]["viral_recall"], 1.0)
            self.assertTrue(channel_baseline.predownload_model_state_path(data_dir).is_file())

            # Fresh model is not retrained unnecessarily
            ref = refresh_predownload_model_if_stale(data_dir=data_dir, warehouse_dir=root)
            self.assertFalse(ref["refreshed"])

            # 2. Prune dry-run protects user-liked tiktok:0_7 (leaves 5 other Grade-D videos)
            plan = plan_low_value_prune(
                data_dir=data_dir, warehouse_dir=root, reco_db_path=reco_path
            )
            self.assertTrue(plan["ok"])
            self.assertTrue(plan["dry_run"])
            self.assertEqual(plan["protected_counts"]["user_engaged"], 1)
            cand_keys = {c["video_key"] for c in plan["candidates"]}
            self.assertNotIn("tiktok:0_7", cand_keys)
            self.assertEqual(len(cand_keys), 5)

            # Default apply_low_value_prune(apply=False) deletes NOTHING
            dry = apply_low_value_prune(
                data_dir=data_dir, warehouse_dir=root, reco_db_path=reco_path, apply=False
            )
            self.assertFalse(dry["applied"])
            self.assertTrue((root / "videos/tiktok/1_7/media/video.mp4").is_file())

            # Explicit apply=True removes media ONLY for unprotected Grade-D & keeps dedupe row
            applied = apply_low_value_prune(
                data_dir=data_dir, warehouse_dir=root, reco_db_path=reco_path, apply=True
            )
            self.assertTrue(applied["applied"])
            self.assertEqual(applied["pruned_count"], 5)
            self.assertFalse((root / "videos/tiktok/1_7/media/video.mp4").exists())
            self.assertTrue((root / "videos/tiktok/0_7/media/video.mp4").is_file())
            self.assertTrue((root / "videos/tiktok/1_7/manifest.json").is_file())
            # Deduplication still remembers pruned video_key so it will NEVER be re-downloaded!
            self.assertIn("tiktok:1_7", channel_baseline.load_warehouse_video_ids(data_dir))

    def test_prune_removes_adaptive_frames_audio_ads_suspect_and_keeps_verify_green(self):
        with tempfile.TemporaryDirectory() as temp:
            data_dir = Path(temp)
            root = warehouse.init_warehouse(data_dir=data_dir)
            now = datetime(2026, 12, 9, 0, 0, tzinfo=UTC)
            purl = "https://www.tiktok.com/@ads_ch"

            # Save channel baseline median = 10,000 views
            channel_baseline.save_channel_baseline(
                purl,
                {
                    "platform": "tiktok",
                    "evaluated_at": _iso(now),
                    "metric": "views",
                    "baseline_available": True,
                    "baseline_median": 10_000.0,
                },
                data_dir=data_dir,
            )

            # Seed one Grade-D paid-boost ads video (views=100K = 10x median, likes=100, comments=0)
            # with media, extracted audio, adaptive frames, AND assessment asset entries.
            rel = "videos/tiktok/ads_d1"
            bdir = root / rel
            (bdir / "media").mkdir(parents=True)
            (bdir / "audio").mkdir(parents=True)
            (bdir / "assessments" / "frames_adaptive").mkdir(parents=True)
            mp4 = bdir / "media" / "video.mp4"
            m4a = bdir / "audio" / "audio.m4a"
            frm = bdir / "assessments" / "frames_adaptive" / "f01_hook_t000100.jpg"
            asmt = bdir / "assessments" / "auto_v3.json"
            mp4.write_bytes(b"v" * 2048)
            m4a.write_bytes(b"a" * 1024)
            frm.write_bytes(b"f" * 512)
            asmt.write_text(json.dumps({"version": "auto_v3", "quality": {"grade": "D"}}))

            manifest = {
                "schema_version": 2,
                "video_key": "tiktok:ads_d1",
                "platform": "tiktok",
                "post_id": "ads_d1",
                "bundle_relpath": rel,
                "account_handle": "ads_ch",
                "profile_url": purl,
                "source_status": "complete",
                "active_assessment_version": "auto_v3",
                "ingested_at": _iso(now),
                "updated_at": _iso(now),
                "assets": [
                    {
                        "role": "video",
                        "relpath": f"{rel}/media/video.mp4",
                        "sha256": warehouse.checksum(mp4),
                        "size_bytes": mp4.stat().st_size,
                        "media_type": "video/mp4",
                        "verified_at": _iso(now),
                    },
                    {
                        "role": "audio",
                        "relpath": f"{rel}/audio/audio.m4a",
                        "sha256": warehouse.checksum(m4a),
                        "size_bytes": m4a.stat().st_size,
                        "media_type": "audio/mp4",
                        "verified_at": _iso(now),
                    },
                    {
                        "role": "frame",
                        "relpath": f"{rel}/assessments/frames_adaptive/f01_hook_t000100.jpg",
                        "sha256": warehouse.checksum(frm),
                        "size_bytes": frm.stat().st_size,
                        "media_type": "image/jpeg",
                        "verified_at": _iso(now),
                    },
                    {
                        "role": "assessment",
                        "relpath": f"{rel}/assessments/auto_v3.json",
                        "sha256": warehouse.checksum(asmt),
                        "size_bytes": asmt.stat().st_size,
                        "media_type": "application/json",
                        "verified_at": _iso(now),
                    },
                ],
                "assessments": [
                    {
                        "version": "auto_v3",
                        "status": "classified_auto",
                        "quality_grade": "D",
                        "quality_score": 45.0,
                        "content_score": 45.0,
                        "relpath": f"{rel}/assessments/auto_v3.json",
                    }
                ],
                "metrics": {"views": 100_000, "likes": 100, "comments": 0, "saves": 5},
                "engagement_score": 30.0,
            }
            (bdir / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
            with warehouse.connect_db(root) as conn:
                warehouse._sync_manifest_to_db(conn, root, manifest)

            # Paid-boost ads video MUST NOT be protected as viral_breakout
            plan = plan_low_value_prune(data_dir=data_dir, warehouse_dir=root)
            self.assertEqual(plan["candidate_count"], 1)
            self.assertEqual(plan["protected_counts"]["viral_breakout"], 0)

            applied = apply_low_value_prune(data_dir=data_dir, warehouse_dir=root, apply=True)
            self.assertTrue(applied["applied"])
            self.assertEqual(applied["pruned_count"], 1)
            self.assertFalse(mp4.exists())
            self.assertFalse(m4a.exists())
            self.assertFalse(frm.exists())
            self.assertTrue(asmt.is_file())
            # Warehouse checksum verification stays 100% green after pruning!
            ver = warehouse.verify_warehouse(warehouse_dir=root)
            self.assertTrue(ver["ok"], ver["errors"])
            self.assertEqual(ver["checked_assets"], 1)

    def test_per_channel_viral_proportional_rubric_routing_and_entertainment_engagement(self):
        # 1. Small channel (5K median, 10K followers): 20K views IS viral (4x median)
        small_bl = {"median_reach": 5_000.0, "metric": "views", "followers": 10_000}
        v_small = evaluate_channel_viral_breakout(
            {"platform": "tiktok", "views": 20_000, "likes": 1_800, "comments": 40},
            small_bl,
        )
        self.assertTrue(v_small["is_viral"])
        self.assertEqual(v_small["rel_median"], 4.0)

        # 2. Mega channel (2M median, 10M followers): 300K views is NOT viral; 10M views IS viral
        mega_bl = {"median_reach": 2_000_000.0, "metric": "views", "followers": 10_000_000}
        v_mega_flop = evaluate_channel_viral_breakout(
            {"platform": "tiktok", "views": 300_000, "likes": 25_000, "comments": 400},
            mega_bl,
        )
        self.assertFalse(v_mega_flop["is_viral"])
        v_mega_hit = evaluate_channel_viral_breakout(
            {"platform": "tiktok", "views": 10_000_000, "likes": 1_200_000, "comments": 15_000},
            mega_bl,
        )
        self.assertTrue(v_mega_hit["is_viral"])

        # 3. Sub-median flop on high-FYP small channel is NOT falsely viral via follower ratio
        fyp_bl = {"median_reach": 50_000.0, "metric": "views", "followers": 10_000}
        v_sub_med = evaluate_channel_viral_breakout(
            {"platform": "tiktok", "views": 30_000, "likes": 2_000, "comments": 30},
            fyp_bl,
        )
        self.assertFalse(v_sub_med["is_viral"])

        # 4. Paid-boost ads are NEVER viral even at 10x median
        v_ads = evaluate_channel_viral_breakout(
            {"platform": "tiktok", "views": 50_000, "likes": 80, "comments": 0},
            small_bl,
        )
        self.assertFalse(v_ads["is_viral"])
        self.assertEqual(v_ads["reason"], "ads_suspect")

        # 5. Comedy/vlog talking_head routes to perf-ent.v3, education stays speech-edu.v3
        self.assertEqual(
            select_rubric("speech", "talking_head", topics=["entertainment-comedy"]).version,
            "perf-ent.v3",
        )
        self.assertEqual(
            select_rubric("speech", "talking_head", topics=["education-english-learning"]).version,
            "speech-edu.v3",
        )

        # 6. Entertainment engagement + per-channel viral breakout boost + ranking shift
        priors = build_cohort_priors([])
        comedy_row = {
            "platform": "tiktok",
            "primary_topic": "entertainment-comedy",
            "content_format": "talking_head",
            "views": 10_000_000,
            "likes": 1_700_000,
            "saves": 40_000,
            "shares": 140_000,
            "comments": 25_000,
            "published_at": "2026-12-01T00:00:00Z",
            "metrics_updated_at": "2026-12-08T00:00:00Z",
        }
        eng_normal = evaluate_video_engagement(comedy_row, priors)
        eng_viral = evaluate_video_engagement(comedy_row, priors, channel_viral_info=v_mega_hit)
        self.assertIn("channel_viral_breakout", eng_viral["flags"])
        self.assertGreater(eng_viral["engagement_score"], eng_normal["engagement_score"] + 5.0)

        rk_normal = compute_selection_score(
            52.0,
            eng_viral["engagement_score"],
            "high",
            content_weight=0.65,
            engagement_weight=0.20,
            value_score=50.0,
            value_weight=0.15,
            is_channel_viral=False,
        )
        rk_viral = compute_selection_score(
            52.0,
            eng_viral["engagement_score"],
            "high",
            content_weight=0.65,
            engagement_weight=0.20,
            value_score=50.0,
            value_weight=0.15,
            is_channel_viral=True,
        )
        self.assertTrue(rk_viral["viral_boost_applied"])
        self.assertGreater(rk_viral["selection_score"], rk_normal["selection_score"] + 4.0)

    def test_flop_video_prune_protects_grade_a_high_nd_user_liked_fresh_and_youtube(self):
        now = datetime(2026, 12, 15, 12, 0, tzinfo=UTC)
        with tempfile.TemporaryDirectory() as temp:
            data_dir = Path(temp)
            root = warehouse.init_warehouse(data_dir=data_dir)
            reco_db = data_dir / "rub_reco.sqlite3"
            rconn = sqlite3.connect(reco_db)
            try:
                rconn.execute(
                    "CREATE TABLE viewer_interactions ("
                    "video_key TEXT, liked INTEGER, saved INTEGER, replay_count INTEGER, "
                    "max_watch_ratio REAL, watch_count INTEGER, last_reward REAL)"
                )
                rconn.execute(
                    "INSERT INTO viewer_interactions VALUES "
                    "('tiktok:user_liked_low', 1, 0, 0, 0.95, 1, 1.0)"
                )
                rconn.commit()
            finally:
                rconn.close()

            def seed(
                plat: str,
                pid: str,
                likes: int | None,
                grade: str,
                cs: float,
                age_days: int,
                *,
                views: int | None = None,
                duration_sec: float = 600.0,
            ):
                rel = f"videos/{plat}/{pid}"
                bdir = root / rel
                mdir = bdir / "media"
                mdir.mkdir(parents=True, exist_ok=True)
                vfile = mdir / "video.mp4"
                vfile.write_bytes(b"mp4-bytes-" + pid.encode("utf-8"))
                arel = f"{rel}/media/video.mp4"
                sha = warehouse.checksum(vfile)
                size = vfile.stat().st_size
                vkey = f"{plat}:{pid}"
                pub = _iso(now - timedelta(days=age_days))
                manifest = {
                    "video_key": vkey,
                    "platform": plat,
                    "post_id": pid,
                    "source_status": "complete",
                    "assets": [
                        {"role": "video", "relpath": arel, "sha256": sha, "size_bytes": size}
                    ],
                }
                (bdir / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
                with warehouse.connect_db(root) as conn:
                    conn.execute(
                        """
                        INSERT INTO videos (
                          video_key, platform, post_id, bundle_relpath, account_handle,
                          profile_url, post_url, title, source_status, has_video,
                          duration_sec, views, likes, quality_grade, content_score,
                          published_at, ingested_at, updated_at
                        ) VALUES (
                          ?, ?, ?, ?, 'demo', ?, ?, ?, 'complete', 1, ?, ?, ?, ?, ?, ?, ?, ?
                        )
                        """,
                        (
                            vkey,
                            plat,
                            pid,
                            rel,
                            f"https://www.{plat}.com/@demo",
                            f"https://www.{plat}.com/@demo/video/{pid}",
                            f"Title {pid}",
                            duration_sec,
                            views,
                            likes,
                            grade,
                            cs,
                            pub,
                            pub,
                            pub,
                        ),
                    )
                    conn.execute(
                        """
                        INSERT INTO assets (
                          asset_id, video_key, role, relpath, sha256, size_bytes,
                          media_type, verified_at
                        ) VALUES (?, ?, 'video', ?, ?, ?, 'video/mp4', ?)
                        """,
                        (f"a:{vkey}", vkey, arel, sha, size, pub),
                    )
                return bdir

            b_tt_flop = seed("tiktok", "tt_flop_b", 2_500, "B", 68.0, 10)
            b_dy_flop = seed("douyin", "dy_flop_c", 4_000, "C", 58.0, 12)
            b_yt_flop = seed(
                "youtube", "yt_low", 400, "B", 72.0, 15, views=16_000, duration_sec=800
            )
            b_yt_short_flop = seed(
                "youtube", "yt_short_low", 1_000, "B", 74.0, 15, views=30_000, duration_sec=35
            )
            b_bili_flop = seed(
                "bilibili", "bili_low", 700, "B", 70.0, 12, views=25_000, duration_sec=500
            )
            b_yt_ok = seed("youtube", "yt_ok", 700, "B", 72.0, 15, views=25_000, duration_sec=900)
            b_bili_ok = seed(
                "bilibili", "bili_ok", 1_200, "B", 72.0, 12, views=25_000, duration_sec=500
            )
            b_grade_a = seed("tiktok", "tt_grade_a", 1_500, "A", 75.0, 10)
            b_high_nd = seed("douyin", "dy_high_nd", 3_000, "B", 79.5, 10)
            b_liked = seed("tiktok", "user_liked_low", 900, "C", 55.0, 10)
            b_fresh = seed("tiktok", "tt_fresh", 400, "C", 55.0, 2)
            b_ok_10k = seed("tiktok", "tt_hit", 15_000, "C", 55.0, 10)

            plan = plan_flop_video_prune(data_dir=data_dir, reco_db_path=reco_db, now=now)
            self.assertTrue(plan["ok"])
            self.assertEqual(
                {c["video_key"] for c in plan["candidates"]},
                {
                    "tiktok:tt_flop_b",
                    "douyin:dy_flop_c",
                    "youtube:yt_low",
                    "youtube:yt_short_low",
                    "bilibili:bili_low",
                },
            )
            self.assertEqual(plan["protected_counts"]["high_quality_grade"], 1)
            self.assertEqual(plan["protected_counts"]["high_content_score"], 1)
            self.assertEqual(plan["protected_counts"]["user_engaged"], 1)
            self.assertEqual(plan["protected_counts"]["too_fresh"], 1)

            applied = apply_flop_video_prune(
                data_dir=data_dir, reco_db_path=reco_db, apply=True, now=now
            )
            self.assertTrue(applied["applied"])
            self.assertEqual(applied["pruned_count"], 5)
            for pruned_dir in (b_tt_flop, b_dy_flop, b_yt_flop, b_yt_short_flop, b_bili_flop):
                self.assertFalse((pruned_dir / "media").exists())
                self.assertTrue((pruned_dir / "manifest.json").is_file())
            for kept in (b_grade_a, b_high_nd, b_liked, b_fresh, b_ok_10k, b_yt_ok, b_bili_ok):
                self.assertTrue((kept / "media" / "video.mp4").is_file())

            # Warehouse verification stays 100% green AND pruned IDs stay in dedupe history
            verify = warehouse.verify_warehouse(data_dir=data_dir)
            self.assertTrue(verify["ok"], verify["errors"])
            seen_ids = channel_baseline.load_warehouse_video_ids(data_dir)
            self.assertIn("tiktok:tt_flop_b", seen_ids)
            self.assertIn("youtube:yt_low", seen_ids)
            self.assertIn("bilibili:bili_low", seen_ids)


if __name__ == "__main__":
    unittest.main()
