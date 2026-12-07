from __future__ import annotations

import asyncio
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from feedcrawler import account_pools, recommendations


class RecommendationRunnerTests(unittest.TestCase):
    def test_discovery_flag_still_blocks_search_while_search_platform_candidates_runs(self):
        with patch.dict("os.environ", {"ENABLE_ACCOUNT_DISCOVERY": "0"}, clear=False):
            self.assertFalse(account_pools.discovery_enabled())
            with self.assertRaises(account_pools.AccessFailure) as ctx1:
                account_pools.search("youtube", "german english")
            self.assertEqual(ctx1.exception.code, "discovery_disabled")
            with self.assertRaises(account_pools.AccessFailure) as ctx2:
                account_pools.bounded("search", ["youtube", "german english"])
            self.assertEqual(ctx2.exception.code, "discovery_disabled")

            fake_extract = {
                "entries": [
                    {
                        "id": "vid123",
                        "channel_id": "UCnew123",
                        "channel": "Deutsch Englisch Kanal",
                        "uploader_id": "@deutsch_en",
                        "title": "Englisch lernen auf Deutsch",
                        "description": "Anfänger Lektion",
                        "url": "https://www.youtube.com/watch?v=vid123",
                        "view_count": 42000,
                        "like_count": 1500,
                        "channel_follower_count": 120000,
                    }
                ]
            }
            with patch.object(account_pools, "extract", return_value=fake_extract):
                cands = account_pools.search_platform_candidates(
                    "youtube", "Englisch lernen", limit=10
                )

            self.assertEqual(len(cands), 1)
            self.assertEqual(cands[0]["platform"], "youtube")
            self.assertEqual(cands[0]["profile_url"], "https://www.youtube.com/channel/UCnew123")
            self.assertEqual(cands[0]["matched_post_id"], "vid123")
            self.assertEqual(cands[0]["matched_post_url"], "https://www.youtube.com/watch?v=vid123")
            self.assertEqual(cands[0]["matched_kind"], "video")
            self.assertEqual(cands[0]["matched_views"], 42000)
            self.assertEqual(cands[0]["matched_likes"], 1500)
            self.assertEqual(cands[0]["author_followers"], 120000)

    def test_matched_post_not_in_recent_20_is_fetched_and_pinned_to_level2_samples(self):
        # Test longvideo_snapshot with matched_post_id outside recent /videos & /shorts list
        def fake_extract(url, flat=True, limit=10):
            if url == "https://www.youtube.com/channel/UC999":
                return {
                    "channel_id": "UC999",
                    "channel": "Channel 999",
                    "uploader_id": "@c999",
                    "description": "Bio",
                    "entries": [
                        {"id": "recent1", "url": "https://www.youtube.com/watch?v=recent1"}
                    ],
                }
            if url.endswith("/videos"):
                return {
                    "entries": [{"id": "recent1", "url": "https://www.youtube.com/watch?v=recent1"}]
                }
            if url.endswith("/shorts"):
                return {"entries": []}
            if "recent1" in url:
                return {
                    "id": "recent1",
                    "channel_id": "UC999",
                    "title": "Recent video",
                    "description": "",
                    "timestamp": 1730000000,
                    "duration": 60,
                }
            if "old_matched_99" in url:
                return {
                    "id": "old_matched_99",
                    "channel_id": "UC999",
                    "title": "Englisch auf Deutsch",
                    "description": "Matched post",
                    "timestamp": 1700000000,
                    "duration": 120,
                }
            return {"entries": []}

        captured_shared_id = {}

        def fake_inspect(
            posts,
            platform,
            *,
            shared_post_id=None,
            frames_dir=None,
            media_dir=None,
            profile_url="",
            **_kwargs,
        ):
            captured_shared_id["id"] = shared_post_id
            captured_shared_id["post_ids"] = [p["post_id"] for p in posts]
            captured_shared_id["profile_url"] = profile_url
            return {
                "evidence_depth": "deep_video_sample",
                "inspected_video_count": 1,
                "sample_frame_paths": [],
                "sample_media_posts": [],
            }

        with (
            tempfile.TemporaryDirectory() as tmp,
            patch.object(account_pools, "runner_data_dir", return_value=Path(tmp)),
            patch.object(account_pools, "extract", side_effect=fake_extract),
            patch.object(account_pools, "inspect_longvideo_samples", side_effect=fake_inspect),
        ):
            snap = account_pools.longvideo_snapshot(
                "https://www.youtube.com/channel/UC999",
                "youtube",
                deep=True,
                matched_post_id="old_matched_99",
                matched_post_url="https://www.youtube.com/watch?v=old_matched_99",
            )

        self.assertEqual(captured_shared_id["id"], "old_matched_99")
        self.assertIn("old_matched_99", captured_shared_id["post_ids"])
        self.assertIn("old_matched_99", [p["post_id"] for p in snap["posts"]])

    def test_shortvideo_snapshot_fetches_and_pins_matched_post_outside_recent_page(self):
        author = SimpleNamespace(
            uid="555",
            sec_uid="sec555",
            unique_id="de_teacher",
            nickname="DE Teacher",
            signature="Englisch auf Deutsch",
            verified=False,
            avatar=None,
            raw={},
            stats=SimpleNamespace(
                follower_count=1200, total_digg=5000, content_count=40, following_count=10
            ),
        )
        recent_post = SimpleNamespace(
            content_id="recent_1",
            author=author,
            description="Recent post",
            title="",
            tags=[],
            kind=SimpleNamespace(value="video"),
            duration_ms=30000,
            music=None,
            stats=SimpleNamespace(
                play_count=100, digg_count=10, comment_count=1, share_count=1, collect_count=2
            ),
            created_at=None,
            raw={},
        )
        matched_post = SimpleNamespace(
            content_id="matched_999",
            author=author,
            description="Englisch lernen auf Deutsch",
            title="",
            tags=["englisch"],
            kind=SimpleNamespace(value="video"),
            duration_ms=45000,
            music=None,
            stats=SimpleNamespace(
                play_count=500, digg_count=50, comment_count=5, share_count=3, collect_count=20
            ),
            created_at=None,
            raw={},
        )

        class FakeClient:
            def __init__(self, platform, url, args):
                self.browser = SimpleNamespace(
                    cdp=None, resolved_url="https://www.tiktok.com/@de_teacher"
                )
                self.endpoints = SimpleNamespace(AUTHOR_PROFILE="prof", AUTHOR_POSTS="posts")
                self.subtitle_tracks = None
                self.parser = SimpleNamespace(
                    parse_author=lambda payload: author,
                    parse_author_posts=lambda payload, fetched_at=None: SimpleNamespace(
                        items=[recent_post]
                    ),
                )

            async def open(self):
                return None

            async def close(self):
                return None

            async def request(self, endpoint, browser_fallback=True, **kwargs):
                return {"hasMore": False}

            async def content(self, post_id):
                if post_id == "matched_999":
                    return matched_post
                raise RuntimeError("unexpected post_id")

        captured = {}

        async def fake_inspect_sv(client, posts, *, shared_post_id=None, **kwargs):
            captured["shared_post_id"] = shared_post_id
            captured["post_ids"] = [p["post_id"] for p in posts]
            return {
                "evidence_depth": "deep_video_sample",
                "inspected_video_count": 1,
                "sample_frame_paths": [],
                "sample_media_posts": [],
            }

        with (
            tempfile.TemporaryDirectory() as tmp,
            patch.object(account_pools, "runner_data_dir", return_value=Path(tmp)),
            patch("feedcrawler.platforms.direct_api.DirectClient", FakeClient),
            patch("feedcrawler.platforms.direct_api.evaluate", return_value=""),
            patch.object(account_pools, "inspect_shortvideo_samples", side_effect=fake_inspect_sv),
        ):
            snap = asyncio.run(
                account_pools.shortvideo_snapshot(
                    "https://www.tiktok.com/@de_teacher",
                    "tiktok",
                    deep=True,
                    matched_post_id="matched_999",
                )
            )

        self.assertEqual(captured["shared_post_id"], "matched_999")
        self.assertIn("matched_999", captured["post_ids"])
        self.assertIn("matched_999", [p["post_id"] for p in snap["posts"]])

    def test_missing_region_unverified_ranks_below_verified_and_taste_keeps_hard_constraints(
        self,
    ):
        constraints = {
            "topic": "học tiếng Anh",
            "spoken_language": "de",
            "instruction_language": "de",
            "target_language": "en",
            "location": "Đức",
            "location_scope": "creator_location",
            "format": "video",
            "exclude_traits": ["no_slideshow"],
            "style_notes": None,
        }
        # Strong English taste profile MUST NOT rescue an English creator when spoken_language='de'.
        english_taste = {
            "built_revision": 5,
            "profile_text": "Strongly prefers English creators teaching English",
            "deterministic_stats": {
                "topics": {"education-english-learning": 5.0},
                "spoken_languages": {"en": 5.0},
                "creator_types": {"individual": 5.0},
            },
        }

        # Candidate 1: Speaks English (contradicts spoken_language='de') -> MUST HARD FAIL
        snap_en_fail = {
            "platform": "tiktok",
            "account_id": "1",
            "profile_url": "https://www.tiktok.com/@english_only",
            "region": "DE",
            "bio": "Learn English fast",
            "evidence_depth": "deep_video_sample",
            "posts": [
                {
                    "post_id": "p1",
                    "kind": "video",
                    "caption": "Learn English today",
                    "transcript_excerpt": (
                        "Hello everyone, today you will learn how to speak English with "
                        "confidence and improve your grammar."
                    ),
                }
            ],
        }
        asmt_en_fail = {
            "topics": ["education-english-learning"],
            "language": ["en"],
            "consistency_score": 98,
            "creator_type": "individual",
        }
        ver_fail = recommendations.verify_candidate_constraints(
            constraints, snap_en_fail, asmt_en_fail
        )
        self.assertFalse(ver_fail["passed"])
        self.assertTrue(any("spoken_language_mismatch" in r for r in ver_fail["fail_reasons"]))

        # Candidate 2: Speaks German teaching English, but YouTube region is None -> unverified.
        snap_yt_unverified = {
            "platform": "youtube",
            "account_id": "UC_unverified",
            "profile_url": "https://www.youtube.com/channel/UC_unverified",
            "region": None,
            "bio": "Englisch lernen leicht gemacht",
            "evidence_depth": "deep_video_sample",
            "posts": [
                {
                    "post_id": "y1",
                    "kind": "video",
                    "caption": "Englisch für Anfänger",
                    "transcript_excerpt": (
                        "Hallo zusammen, heute lernen wir wie man auf Englisch richtig spricht "
                        "und welche Wörter man für den Alltag braucht."
                    ),
                }
            ],
        }
        asmt_yt_unverified = {
            "topics": ["education-english-learning"],
            "language": ["de", "en"],
            "consistency_score": 100,
            "creator_type": "individual",
        }
        ver_unverified = recommendations.verify_candidate_constraints(
            constraints, snap_yt_unverified, asmt_yt_unverified
        )
        self.assertTrue(ver_unverified["passed"])
        self.assertEqual(ver_unverified["verification_status"], "partial_unverified")
        self.assertIn("location", ver_unverified["unverified_fields"])

        # Candidate 3: Speaks German teaching English + region='DE' confirmed -> verified (#1).
        snap_tt_verified = {
            "platform": "tiktok",
            "account_id": "2",
            "profile_url": "https://www.tiktok.com/@berlin_englisch",
            "region": "DE",
            "bio": "Englischlehrer aus Berlin",
            "evidence_depth": "deep_video_sample",
            "posts": [
                {
                    "post_id": "t1",
                    "kind": "video",
                    "caption": "Englisch Vokabeln erklärt",
                    "transcript_excerpt": (
                        "Heute erkläre ich euch auf Deutsch wie ihr diese englischen Sätze "
                        "im Alltag verwenden könnt."
                    ),
                }
            ],
        }
        asmt_tt_verified = {
            "topics": ["education-english-learning"],
            "language": ["de", "en"],
            # Lower consistency score, yet MUST rank above partial_unverified.
            "consistency_score": 70,
            "creator_type": "individual",
        }
        ver_verified = recommendations.verify_candidate_constraints(
            constraints, snap_tt_verified, asmt_tt_verified
        )
        self.assertTrue(ver_verified["passed"])
        self.assertEqual(ver_verified["verification_status"], "verified")
        self.assertEqual(ver_verified["unverified_fields"], [])

        with patch.dict("os.environ", {"LLM_API_KEY": "", "LLM_BASE_URL": ""}, clear=False):
            ranked = recommendations.rank_verified_candidates(
                [
                    {
                        "search_candidate": {},
                        "snapshot": snap_en_fail,
                        "assessment": asmt_en_fail,
                        "verification": ver_fail,
                    },
                    {
                        "search_candidate": {},
                        "snapshot": snap_yt_unverified,
                        "assessment": asmt_yt_unverified,
                        "verification": ver_unverified,
                    },
                    {
                        "search_candidate": {},
                        "snapshot": snap_tt_verified,
                        "assessment": asmt_tt_verified,
                        "verification": ver_verified,
                    },
                ],
                constraints=constraints,
                raw_query="Dạy tiếng Anh bằng tiếng Đức ở Đức",
                taste_profile=english_taste,
            )
        self.assertEqual(len(ranked), 2)
        self.assertEqual(
            ranked[0]["snapshot"]["profile_url"], "https://www.tiktok.com/@berlin_englisch"
        )
        self.assertEqual(ranked[0]["verification"]["verification_status"], "verified")
        self.assertEqual(
            ranked[1]["snapshot"]["profile_url"], "https://www.youtube.com/channel/UC_unverified"
        )
        self.assertEqual(ranked[1]["verification"]["verification_status"], "partial_unverified")

    def test_execute_request_enforces_method_a_exclusion_budget_cap_and_cleans_temp_dirs(self):
        with tempfile.TemporaryDirectory() as tmp:
            temp_root = Path(tmp)
            api_calls = []

            def fake_api(method, path, payload=None):
                api_calls.append((method, path, payload))
                return {"ok": True}

            # 1 existing URL + 1 existing account_key variant + 8 new candidates -> cap 6.
            search_results = [
                {
                    "platform": "tiktok",
                    "profile_url": "https://m.tiktok.com/@AlreadySaved",
                    "platform_account_id": "ex1",
                    "handle": "AlreadySaved",
                    "display_name": "Existing",
                    "matched_post_id": "p0",
                    "matched_post_url": "https://www.tiktok.com/@AlreadySaved/video/p0",
                    "matched_caption": "Englisch lernen",
                    "matched_kind": "video",
                }
            ]
            for i in range(1, 9):
                search_results.append(
                    {
                        "platform": "tiktok",
                        "profile_url": f"https://www.tiktok.com/@new_creator_{i}",
                        "platform_account_id": f"new_{i}",
                        "handle": f"new_creator_{i}",
                        "display_name": f"New Creator {i}",
                        "matched_post_id": f"mp_{i}",
                        "matched_post_url": f"https://www.tiktok.com/@new_creator_{i}/video/mp_{i}",
                        "matched_caption": "Englisch lernen auf Deutsch",
                        "matched_kind": "video",
                    }
                )

            collected_urls = []
            created_dirs = []

            def fake_collect(url, matched_post_id, matched_post_url):
                collected_urls.append((url, matched_post_id))
                idx = len(collected_urls)
                fdir = temp_root / f"frames_{idx}"
                mdir = temp_root / f"media_{idx}"
                fdir.mkdir()
                mdir.mkdir()
                (mdir / "sample.mp4").write_bytes(b"fake")
                created_dirs.extend([fdir, mdir])
                # Candidate #1 resolves to an existing account_key -> post-collect Method A drop.
                aid = "existing_key_id" if idx == 1 else f"new_aid_{idx}"
                return {
                    "platform": "tiktok",
                    "account_id": aid,
                    "profile_url": url,
                    "handle": url.split("@")[-1],
                    "display_name": f"Creator {idx}",
                    "region": "DE",
                    "evidence_depth": "deep_video_sample",
                    "inspected_video_count": 1,
                    "sample_frame_dir": str(fdir),
                    "sample_media_dir": str(mdir),
                    "sample_media_posts": [
                        {
                            "post_id": matched_post_id,
                            "reason": "shared",
                            "media_paths": [str(mdir / "sample.mp4")],
                        }
                    ],
                    "posts": [
                        {
                            "post_id": matched_post_id,
                            "kind": "video",
                            "caption": "Englisch lernen",
                            "transcript_excerpt": (
                                "Heute lernen wir zusammen auf Deutsch wie man Englisch spricht."
                            ),
                        }
                    ],
                }

            def fake_classify(snapshot, req_id):
                return {
                    "topics": ["education-english-learning"],
                    "language": ["de", "en"],
                    "consistency_score": 85,
                    "creator_type": "individual",
                    "commercial_intent": "pure_content",
                    "style_summary": "Practical German explanations for English learners.",
                    "posts": snapshot["posts"],
                }

            sent_samples = []

            def fake_sample_send(snapshot, assessment, *, chat_id, sample_notes=None):
                sent_samples.append((chat_id, snapshot["profile_url"]))
                return {"sent": 1, "failed": 0, "skipped": False}

            req = {
                "request_id": "req-1",
                "claim_token": "tok-1",
                "chat_id": "1",
                "mode": "query_with_taste",
                "raw_query": "Dạy tiếng Anh bằng tiếng Đức",
                "parsed_constraints": {
                    "topic": "học tiếng Anh",
                    "spoken_language": "de",
                    "instruction_language": "de",
                    "target_language": "en",
                    "location": None,
                    "location_scope": None,
                    "format": "video",
                    "exclude_traits": ["no_slideshow"],
                    "style_notes": None,
                },
                "selected_platforms": ["tiktok"],
                "taste_profile": {
                    "built_revision": 2,
                    "deterministic_stats": {"topics": {"education-english-learning": 1.0}},
                    "profile_text": "English learning",
                },
                "exclusions": {
                    "profile_urls": ["https://www.tiktok.com/@alreadysaved"],
                    "account_keys": ["tiktok:existing_key_id"],
                    "handles": [],
                },
            }

            with patch.dict("os.environ", {"LLM_API_KEY": "", "LLM_BASE_URL": ""}, clear=False):
                res = recommendations.execute_recommendation_request(
                    req,
                    api_request_fn=fake_api,
                    search_fn=lambda p, k, lim: search_results,
                    collect_fn=fake_collect,
                    classify_fn=fake_classify,
                    sample_send_fn=fake_sample_send,
                )

            self.assertEqual(res["status"], "completed")
            # Budget cap: at most MAX_DEEP_CANDIDATES (6) deeply inspected
            self.assertEqual(len(collected_urls), recommendations.MAX_DEEP_CANDIDATES)
            # Existing URL excluded pre-collect; existing_key_id excluded post-collect -> 5.
            self.assertEqual(res["returned_candidates"], 5)
            self.assertEqual(len(sent_samples), 5)
            self.assertTrue(
                all(url != "https://m.tiktok.com/@AlreadySaved" for url, _ in collected_urls)
            )

            # Every temporary sample frame/media directory MUST be cleaned up
            self.assertTrue(len(created_dirs) > 0)
            for d in created_dirs:
                self.assertFalse(d.exists())

            # Heartbeat & finish calls sent
            finish_calls = [c for c in api_calls if c[1].endswith("/finish")]
            hb_calls = [c for c in api_calls if c[1].endswith("/heartbeat")]
            self.assertEqual(len(finish_calls), 1)
            self.assertGreaterEqual(len(hb_calls), 1)
            self.assertEqual(len(finish_calls[0][2]["candidates"]), 5)
            self.assertIsInstance(
                finish_calls[0][2]["candidates"][0]["evidence"].get("assessment_payload"),
                dict,
            )

    def test_gentle_negative_penalty_softly_deranks_similar_dismissed_without_hard_filtering(self):
        constraints = {
            "topic": "tiếng Đức giao tiếp",
            "spoken_language": "en",
            "instruction_language": "en",
            "target_language": "de",
            "location": None,
            "location_scope": None,
            "format": "video",
            "exclude_traits": [],
            "style_notes": None,
        }
        taste_profile = {
            "built_revision": 4,
            "deterministic_stats": {
                "topics": {"education-english-learning": 5.0},
                "creator_types": {"individual": 4.0},
                "negative_signals": {
                    "dismissed_account_count": 3,
                    "topics": {
                        "pets-animals": 2.0,
                        # Dismissed once, but strongly positive (5.0 > 1.0) -> MUST NOT penalize
                        "education-english-learning": 1.0,
                    },
                    "creator_types": {
                        "lifestyle_vlogger": 2.0,
                        "individual": 1.0,
                    },
                },
            },
            "profile_summary": {
                "soft_avoid_keywords": ["rescue cats", "talking head"],
            },
        }

        # Candidate A: clean verified candidate
        snap_clean = {
            "platform": "tiktok",
            "account_id": "a1",
            "profile_url": "https://www.tiktok.com/@clean_german",
            "bio": "Daily German lessons",
            "evidence_depth": "deep_video_sample",
            "posts": [{"post_id": "1", "kind": "video", "caption": "German lesson"}],
        }
        asmt_clean = {
            "topics": ["education-english-learning"],
            "language": ["en"],
            "consistency_score": 80,
            "creator_type": "individual",
            "style_summary": "Structured German pronunciation lessons",
        }

        # Candidate B: verified match on dismissed pets-animals + lifestyle_vlogger + keyword
        snap_similar_dismissed = {
            "platform": "tiktok",
            "account_id": "b1",
            "profile_url": "https://www.tiktok.com/@cat_german",
            "bio": "Stories about rescue cats while learning German",
            "evidence_depth": "deep_video_sample",
            "posts": [{"post_id": "2", "kind": "video", "caption": "German lesson"}],
        }
        asmt_similar_dismissed = {
            "topics": ["pets-animals"],
            "language": ["en"],
            "consistency_score": 80,
            "creator_type": "lifestyle_vlogger",
            "style_summary": "Personal rescue cats diary",
        }

        # Candidate C: partial_unverified clean candidate (must rank below verified Candidate B)
        snap_unverified = {
            "platform": "tiktok",
            "account_id": "c1",
            "profile_url": "https://www.tiktok.com/@unverified_german",
            "bio": "Daily German lessons",
            "evidence_depth": "deep_video_sample",
            "posts": [{"post_id": "3", "kind": "video", "caption": "German lesson"}],
        }

        # Positive topic 'education-english-learning' gets 0 penalty even though dismissed once
        pen_clean = recommendations.compute_gentle_negative_penalty(
            constraints=constraints,
            raw_query="Học tiếng Đức",
            snapshot=snap_clean,
            assessment=asmt_clean,
            taste_profile=taste_profile,
        )
        self.assertEqual(pen_clean, 0.0)

        # Similar dismissed candidate gets a gentle bounded penalty (> 0 and <= 1.2)
        pen_similar = recommendations.compute_gentle_negative_penalty(
            constraints=constraints,
            raw_query="Học tiếng Đức",
            snapshot=snap_similar_dismissed,
            assessment=asmt_similar_dismissed,
            taste_profile=taste_profile,
        )
        self.assertGreater(pen_similar, 0.0)
        self.assertLessEqual(pen_similar, recommendations.MAX_SOFT_NEGATIVE_PENALTY)

        # If user explicitly asks for "rescue cats" / "pets" in current query, penalty drops!
        pen_explicit = recommendations.compute_gentle_negative_penalty(
            constraints={**constraints, "topic": "pets rescue cats"},
            raw_query="Tìm kênh pets rescue cats",
            snapshot=snap_similar_dismissed,
            assessment=asmt_similar_dismissed,
            taste_profile=taste_profile,
        )
        self.assertLess(pen_explicit, pen_similar)

        # Ranking check: clean verified > similar-dismissed verified > clean partial_unverified
        # (similar-dismissed is softly de-ranked, NEVER dropped or demoted below partial_unverified)
        with patch.dict("os.environ", {"LLM_API_KEY": "", "LLM_BASE_URL": ""}, clear=False):
            ranked = recommendations.rank_verified_candidates(
                [
                    {
                        "search_candidate": {},
                        "snapshot": snap_similar_dismissed,
                        "assessment": asmt_similar_dismissed,
                        "verification": {
                            "passed": True,
                            "verification_status": "verified",
                            "unverified_fields": [],
                            "verified_notes": [],
                        },
                    },
                    {
                        "search_candidate": {},
                        "snapshot": snap_clean,
                        "assessment": asmt_clean,
                        "verification": {
                            "passed": True,
                            "verification_status": "verified",
                            "unverified_fields": [],
                            "verified_notes": [],
                        },
                    },
                    {
                        "search_candidate": {},
                        "snapshot": snap_unverified,
                        "assessment": asmt_clean,
                        "verification": {
                            "passed": True,
                            "verification_status": "partial_unverified",
                            "unverified_fields": ["location"],
                            "verified_notes": [],
                        },
                    },
                ],
                constraints=constraints,
                raw_query="Học tiếng Đức",
                taste_profile=taste_profile,
            )
        self.assertEqual(len(ranked), 3)
        self.assertEqual(
            [r["snapshot"]["profile_url"] for r in ranked],
            [
                "https://www.tiktok.com/@clean_german",
                "https://www.tiktok.com/@cat_german",
                "https://www.tiktok.com/@unverified_german",
            ],
        )

    def test_llm_prelim_rerank_cross_lingual_and_high_reach_scoring(self):
        raw_query = (
            "tôi muốn tìm video về AI hoặc triết học, khoa học bằng tiếng Đức, "
            "chọn kênh chất lượng view với follow nhiều"
        )
        constraints = {
            "topic": raw_query,
            "spoken_language": "de",
            "format": "video",
            "exclude_traits": [],
            "style_notes": None,
        }
        self.assertTrue(recommendations.wants_high_reach(raw_query, constraints))
        self.assertFalse(
            recommendations.wants_high_reach(
                "tìm kênh học tiếng Đức cơ bản", {"topic": "tiếng Đức"}
            )
        )

        raw_candidates = [
            {
                "platform": "tiktok",
                "profile_url": "https://www.tiktok.com/@low_reach_noise",
                "handle": "low_reach_noise",
                "display_name": "Random Clip",
                "matched_post_id": "p1",
                "matched_caption": "AI video",
                "matched_kind": "video",
                "matched_views": 120,
                "author_followers": 90,
            },
            {
                "platform": "tiktok",
                "profile_url": "https://www.tiktok.com/@philosophie_de",
                "handle": "philosophie_de",
                "display_name": "Philosophie & Wissenschaft",
                "matched_post_id": "p2",
                "matched_caption": "Kant und moderne Wissenschaft einfach erklärt auf Deutsch",
                "matched_kind": "video",
                "matched_views": 350000,
                "author_followers": 240000,
            },
        ]

        class FakeResp:
            def __init__(self, content):
                self._content = content

            def raise_for_status(self):
                return None

            def json(self):
                return {"choices": [{"message": {"content": self._content}}]}

        def fake_llm_post(url, headers=None, json=None, timeout=None):
            # Score the German philosophy/science channel high and random clip low.
            payload = __import__("json").loads(json["messages"][1]["content"])
            rankings = []
            for item in payload["candidates"]:
                if item["handle"] == "philosophie_de":
                    rankings.append({"idx": item["idx"], "score": 9.5})
                else:
                    rankings.append({"idx": item["idx"], "score": 2.0})
            return FakeResp(__import__("json").dumps({"rankings": rankings}))

        llm_env = {
            "LLM_BASE_URL": "https://llm.local/v1",
            "LLM_API_KEY": "test-key",
            "LLM_MODEL": "test-model",
        }
        with patch.dict("os.environ", llm_env, clear=False):
            picked = recommendations.select_candidates_for_deep_eval(
                raw_candidates,
                raw_query=raw_query,
                constraints=constraints,
                taste_profile={},
                limit=2,
                llm_post=fake_llm_post,
            )
        self.assertEqual(picked[0]["handle"], "philosophie_de")

        # Fallback when LLM errors still preserves reach-aware deterministic selection
        def failing_llm(*args, **kwargs):
            raise RuntimeError("llm_down")

        with patch.dict("os.environ", llm_env, clear=False):
            picked_fb = recommendations.select_candidates_for_deep_eval(
                raw_candidates,
                raw_query=raw_query,
                constraints=constraints,
                taste_profile={},
                limit=2,
                llm_post=failing_llm,
            )
        self.assertEqual(picked_fb[0]["handle"], "philosophie_de")

    def test_llm_relevance_judge_drops_off_topic_and_adds_vi_reason_and_reach_summary(self):
        raw_query = "AI, triết học, khoa học bằng tiếng Đức, view với follow nhiều"
        constraints = {
            "topic": raw_query,
            "spoken_language": "de",
            "format": "video",
            "exclude_traits": [],
            "style_notes": None,
        }
        evaluated = [
            {
                "search_candidate": {},
                "snapshot": {
                    "platform": "tiktok",
                    "account_id": "cat1",
                    "profile_url": "https://www.tiktok.com/@cat_diary_de",
                    "handle": "cat_diary_de",
                    "display_name": "Cat Diary",
                    "bio": "Meine Katzen im Alltag",
                    "followers": 50000,
                    "evidence_depth": "deep_video_sample",
                    "posts": [
                        {"post_id": "1", "kind": "video", "views": 10000, "caption": "Katze"}
                    ],
                },
                "assessment": {
                    "topics": ["pets-animals"],
                    "language": ["de"],
                    "consistency_score": 90,
                    "creator_type": "individual",
                    "style_summary": "Personal rescue cat clips",
                },
                "verification": {
                    "passed": True,
                    "verification_status": "verified",
                    "unverified_fields": [],
                    "verified_notes": ["Ngôn ngữ nói khớp de"],
                },
            },
            {
                "search_candidate": {},
                "snapshot": {
                    "platform": "youtube",
                    "account_id": "UCsci",
                    "profile_url": "https://www.youtube.com/channel/UCsci",
                    "handle": "wissenschaft_ki",
                    "display_name": "Wissenschaft & KI",
                    "bio": "KI, Philosophie und Wissenschaft verständlich erklärt",
                    "followers": 250000,
                    "evidence_depth": "deep_video_sample",
                    "posts": [
                        {
                            "post_id": "2",
                            "kind": "video",
                            "views": 80000,
                            "caption": "Wie KI unser Denken verändert",
                        }
                    ],
                },
                "assessment": {
                    "topics": ["technology-ai-tutorials"],
                    "language": ["de"],
                    "consistency_score": 88,
                    "creator_type": "individual",
                    "style_summary": "Deep German explainers on AI and philosophy",
                },
                "verification": {
                    "passed": True,
                    "verification_status": "verified",
                    "unverified_fields": [],
                    "verified_notes": ["Ngôn ngữ nói khớp de"],
                },
            },
        ]

        class FakeResp:
            def __init__(self, content):
                self._content = content

            def raise_for_status(self):
                return None

            def json(self):
                return {"choices": [{"message": {"content": self._content}}]}

        def fake_judge_post(url, headers=None, json=None, timeout=None):
            payload = __import__("json").loads(json["messages"][1]["content"])
            judgments = []
            for item in payload["candidates"]:
                if item["handle"] == "cat_diary_de":
                    judgments.append(
                        {
                            "idx": item["idx"],
                            "topic_match": "off_topic",
                            "relevance_score": 1.0,
                            "vi_reason": "Kênh kể chuyện mèo, lệch chủ đề AI/triết học/khoa học.",
                        }
                    )
                else:
                    judgments.append(
                        {
                            "idx": item["idx"],
                            "topic_match": "strong",
                            "relevance_score": 9.2,
                            "vi_reason": "Giải thích sâu về AI và triết học bằng tiếng Đức.",
                        }
                    )
            return FakeResp(__import__("json").dumps({"judgments": judgments}))

        llm_env = {
            "LLM_BASE_URL": "https://llm.local/v1",
            "LLM_API_KEY": "test-key",
            "LLM_MODEL": "test-model",
        }
        with patch.dict("os.environ", llm_env, clear=False):
            ranked = recommendations.rank_verified_candidates(
                evaluated,
                constraints=constraints,
                raw_query=raw_query,
                taste_profile={},
                mode="query_with_taste",
                llm_post=fake_judge_post,
            )

        # Off-topic cat channel dropped; German AI & philosophy channel kept with VI reason + reach
        self.assertEqual(len(ranked), 1)
        self.assertEqual(ranked[0]["snapshot"]["handle"], "wissenschaft_ki")
        summary = recommendations._build_fit_summary(ranked[0])
        self.assertIn("Giải thích sâu về AI và triết học bằng tiếng Đức.", summary)
        self.assertIn("250K follow", summary)
        self.assertIn("~80K view/bài", summary)

        # In similar_only mode, off_topic MUST NOT drop candidates
        with patch.dict("os.environ", llm_env, clear=False):
            ranked_sim = recommendations.rank_verified_candidates(
                evaluated,
                constraints=constraints,
                raw_query="",
                taste_profile={},
                mode="similar_only",
                llm_post=fake_judge_post,
            )
        self.assertEqual(len(ranked_sim), 2)

    def test_steady_views_likes_and_high_followers_beat_one_hit_wonder_and_small_channel(self):
        constraints = {
            "topic": "AI",
            "spoken_language": "en",
            "format": "video",
            "exclude_traits": [],
        }
        # Even without reach keywords in raw_query, steady high-follower channels should win.
        raw_query = "AI explainer channels in English"

        steady_high = {
            "platform": "tiktok",
            "account_id": "steady_1",
            "profile_url": "https://www.tiktok.com/@steady_ai",
            "handle": "steady_ai",
            "display_name": "Steady AI",
            "bio": "Daily AI explainers",
            "followers": 240_000,
            "total_likes": 4_500_000,
            "evidence_depth": "deep_video_sample",
            "posts": [
                {"caption": "AI agents", "views": 48_000, "likes": 3_600, "kind": "video"},
                {"caption": "LLM reasoning", "views": 54_000, "likes": 4_100, "kind": "video"},
                {"caption": "Prompt engineering", "views": 46_000, "likes": 3_400, "kind": "video"},
                {"caption": "Multimodal models", "views": 52_000, "likes": 3_900, "kind": "video"},
                {"caption": "AI benchmarks", "views": 50_000, "likes": 3_800, "kind": "video"},
            ],
        }
        one_hit_wonder = {
            "platform": "tiktok",
            "account_id": "spike_1",
            "profile_url": "https://www.tiktok.com/@spike_ai",
            "handle": "spike_ai",
            "display_name": "Spike AI",
            "bio": "Daily AI explainers",
            "followers": 4_000,
            "total_likes": 12_000,
            "evidence_depth": "deep_video_sample",
            "posts": [
                # Same ~50K mean views as steady_high, but 1 viral clip + 4 dead clips!
                {"caption": "AI agents", "views": 249_000, "likes": 8_000, "kind": "video"},
                {"caption": "LLM reasoning", "views": 300, "likes": 12, "kind": "video"},
                {"caption": "Prompt engineering", "views": 250, "likes": 10, "kind": "video"},
                {"caption": "Multimodal models", "views": 250, "likes": 9, "kind": "video"},
                {"caption": "AI benchmarks", "views": 200, "likes": 8, "kind": "video"},
            ],
        }
        small_channel = {
            "platform": "tiktok",
            "account_id": "small_1",
            "profile_url": "https://www.tiktok.com/@small_ai",
            "handle": "small_ai",
            "display_name": "Small AI",
            "bio": "Daily AI explainers",
            "followers": 800,
            "total_likes": 1_500,
            "evidence_depth": "deep_video_sample",
            "posts": [
                {"caption": "AI agents explained", "views": 450, "likes": 18, "kind": "video"},
                {"caption": "LLM reasoning", "views": 520, "likes": 22, "kind": "video"},
                {"caption": "Prompt engineering", "views": 480, "likes": 19, "kind": "video"},
                {"caption": "Multimodal models", "views": 500, "likes": 20, "kind": "video"},
            ],
        }
        asmt = {
            "topics": ["tech-ai"],
            "language": ["en"],
            "creator_type": "individual_educator",
            "consistency_score": 85,
            "style_summary": "Clear AI breakdown",
        }

        steady_metrics = recommendations.compute_channel_engagement_metrics(steady_high)
        spike_metrics = recommendations.compute_channel_engagement_metrics(one_hit_wonder)
        self.assertTrue(steady_metrics["steady_views"])
        self.assertTrue(steady_metrics["steady_likes"])
        self.assertEqual(steady_metrics["median_post_views"], 50_000)
        self.assertEqual(steady_metrics["median_post_likes"], 3_800)
        self.assertFalse(spike_metrics["steady_views"])
        self.assertEqual(spike_metrics["median_post_views"], 250)

        steady_score, _ = recommendations.score_verified_candidate(
            constraints=constraints,
            raw_query=raw_query,
            snapshot=steady_high,
            assessment=asmt,
            taste_profile={},
        )
        spike_score, _ = recommendations.score_verified_candidate(
            constraints=constraints,
            raw_query=raw_query,
            snapshot=one_hit_wonder,
            assessment=asmt,
            taste_profile={},
        )
        small_score, _ = recommendations.score_verified_candidate(
            constraints=constraints,
            raw_query=raw_query,
            snapshot=small_channel,
            assessment=asmt,
            taste_profile={},
        )

        # Steady high-follower channel decisively beats both 1-hit wonder and small channel
        self.assertGreater(steady_score, spike_score + 1.5)
        self.assertGreater(steady_score, small_score + 1.5)

        summary = recommendations._build_fit_summary(
            {
                "verification": {"verified_notes": [], "unverified_fields": []},
                "assessment": asmt,
                "taste_reasons": [],
                **steady_metrics,
            }
        )
        self.assertIn("240K follow", summary)
        self.assertIn("~50K view/bài đều", summary)
        self.assertIn("~3.8K like/bài đều", summary)

    def test_execute_recommendation_request_respects_max_results(self):
        finished_payloads = []

        def fake_api(method, path, payload=None):
            if path.endswith("/finish"):
                finished_payloads.append(payload)
            return {"ok": True}

        def fake_search(platform, keyword, limit):
            return [
                {
                    "platform": "tiktok",
                    "profile_url": f"https://www.tiktok.com/@creator_{i}",
                    "handle": f"creator_{i}",
                    "display_name": f"Creator {i}",
                    "matched_post_id": f"p{i}",
                    "matched_post_url": f"https://www.tiktok.com/@creator_{i}/video/p{i}",
                    "matched_caption": "Science and AI explained clearly",
                    "matched_kind": "video",
                    "matched_views": 30_000 + i * 10_000,
                    "matched_likes": 2_000 + i * 500,
                    "author_followers": 50_000 + i * 20_000,
                }
                for i in range(1, 5)
            ]

        def fake_collect(url, matched_post_id, matched_post_url):
            idx = int(url.rsplit("_", 1)[1])
            return {
                "platform": "tiktok",
                "account_id": f"acc_{idx}",
                "profile_url": url,
                "handle": f"creator_{idx}",
                "display_name": f"Creator {idx}",
                "bio": "Science and AI explained",
                "followers": 50_000 + idx * 20_000,
                "total_likes": 500_000,
                "evidence_depth": "deep_video_sample",
                "inspected_video_count": 3,
                "posts": [
                    {
                        "post_id": f"p{idx}_1",
                        "caption": "Science and AI",
                        "views": 25_000 + idx * 5_000,
                        "likes": 1_800 + idx * 300,
                        "kind": "video",
                        "transcript_excerpt": "Today we learn how AI science works in detail.",
                    },
                    {
                        "post_id": f"p{idx}_2",
                        "caption": "AI research",
                        "views": 24_000 + idx * 5_000,
                        "likes": 1_700 + idx * 300,
                        "kind": "video",
                    },
                    {
                        "post_id": f"p{idx}_3",
                        "caption": "Future tech",
                        "views": 26_000 + idx * 5_000,
                        "likes": 1_900 + idx * 300,
                        "kind": "video",
                    },
                ],
            }

        def fake_classify(snapshot, req_id):
            return {
                "topics": ["tech-ai"],
                "language": ["en"],
                "creator_type": "individual_educator",
                "consistency_score": 85,
                "style_summary": "Steady science explainer",
            }

        req = {
            "request_id": "disc-req-2",
            "claim_token": "tok-disc",
            "chat_id": "100",
            "mode": "query_with_taste",
            "request_source": "discovery",
            "max_results": 2,
            "raw_query": "AI science explainers",
            "parsed_constraints": {"topic": "AI science", "format": "video", "exclude_traits": []},
            "selected_platforms": ["tiktok"],
            "taste_profile": {"built_revision": 1, "deterministic_stats": {}, "profile_text": ""},
            "exclusions": {"profile_urls": [], "account_keys": [], "handles": []},
        }

        with patch.dict("os.environ", {}, clear=False):
            result = recommendations.execute_recommendation_request(
                req,
                api_request_fn=fake_api,
                search_fn=fake_search,
                collect_fn=fake_collect,
                classify_fn=fake_classify,
                sample_send_fn=lambda *a, **kw: {"sent": 0},
            )

        self.assertEqual(result["status"], "completed")
        self.assertEqual(result["returned_candidates"], 2)
        self.assertEqual(len(finished_payloads), 1)
        cands = finished_payloads[0]["candidates"]
        self.assertEqual(len(cands), 2)
        # Highest followers + steady views/likes creator_4 & creator_3 should be ranked #1 and #2
        self.assertEqual(cands[0]["handle"], "creator_4")
        self.assertEqual(cands[1]["handle"], "creator_3")
        self.assertIsNotNone(cands[0]["evidence"]["median_post_likes"])
        self.assertIsNotNone(cands[0]["evidence"]["view_consistency"])


if __name__ == "__main__":
    unittest.main()
