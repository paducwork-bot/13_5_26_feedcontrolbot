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
                    "matched_views": 300_000 + i * 100_000,
                    "matched_likes": 110_000 + i * 25_000,
                    "author_followers": 120_000 + i * 40_000,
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
                "followers": 120_000 + idx * 40_000,
                "total_likes": 5_000_000,
                "evidence_depth": "deep_video_sample",
                "inspected_video_count": 3,
                "posts": [
                    {
                        "post_id": f"p{idx}_1",
                        "caption": "Science and AI",
                        "views": 400_000 + idx * 50_000,
                        "likes": 110_000 + idx * 20_000,
                        "kind": "video",
                        "transcript_excerpt": "Today we learn how AI science works in detail.",
                    },
                    {
                        "post_id": f"p{idx}_2",
                        "caption": "AI research",
                        "views": 350_000 + idx * 50_000,
                        "likes": 85_000 + idx * 15_000,
                        "kind": "video",
                    },
                    {
                        "post_id": f"p{idx}_3",
                        "caption": "Future tech",
                        "views": 380_000 + idx * 50_000,
                        "likes": 95_000 + idx * 15_000,
                        "kind": "video",
                    },
                ],
            }

        def fake_classify(snapshot, req_id):
            return {
                "topics": ["technology-ai-tutorials"],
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
        self.assertGreaterEqual(cands[0]["evidence"]["max_post_likes"], 100_000)

    def test_discovery_policy_blocks_entertainment_low_likes_and_low_followers_across_platforms(
        self,
    ):
        finished_payloads = []

        def fake_api(method, path, payload=None):
            if path.endswith("/finish"):
                finished_payloads.append(payload)
            return {"ok": True}

        def fake_search(platform, keyword, limit):
            if platform == "tiktok":
                return [
                    {
                        "platform": "tiktok",
                        "profile_url": "https://www.tiktok.com/@dance_idol_vn",
                        "handle": "dance_idol_vn",
                        "display_name": "Dance & Song Cover Idol",
                        "matched_post_id": "d1",
                        "matched_caption": "Nhảy cover trend hot và hát live mỗi tối",
                        "matched_kind": "video",
                        "matched_views": 2_000_000,
                        "matched_likes": 320_000,
                        "author_followers": 850_000,
                    },
                    {
                        "platform": "tiktok",
                        "profile_url": "https://www.tiktok.com/@low_like_psych",
                        "handle": "low_like_psych",
                        "display_name": "Tâm Lý Học Cơ Bản",
                        "matched_post_id": "l1",
                        "matched_caption": "Giải thích tâm lý học hành vi và đạo đức",
                        "matched_kind": "video",
                        "matched_views": 180_000,
                        "matched_likes": 45_000,
                        "author_followers": 240_000,
                    },
                    {
                        "platform": "tiktok",
                        "profile_url": "https://www.tiktok.com/@small_chem_tt",
                        "handle": "small_chem_tt",
                        "display_name": "Chemistry Experiments",
                        "matched_post_id": "c1",
                        "matched_caption": "Thí nghiệm hóa học giải thích cơ chế phản ứng",
                        "matched_kind": "video",
                        "matched_views": 900_000,
                        "matched_likes": 150_000,
                        # Below TikTok 100K floor (close enough to enter deep check)
                        "author_followers": 90_000,
                    },
                    {
                        "platform": "tiktok",
                        "profile_url": "https://www.tiktok.com/@top_ethics_psych",
                        "handle": "top_ethics_psych",
                        "display_name": "Đạo Đức & Tâm Lý & Phật Giáo",
                        "matched_post_id": "k1",
                        "matched_caption": (
                            "Giải thích cơ chế tâm lý học, đạo đức và thiền định Phật giáo"
                        ),
                        "matched_kind": "video",
                        "matched_views": 3_100_000,
                        "matched_likes": 480_000,
                        "author_followers": 380_000,
                    },
                    {
                        "platform": "tiktok",
                        "profile_url": "https://www.tiktok.com/@spiky_knowledge_tt",
                        "handle": "spiky_knowledge_tt",
                        "display_name": "One-Hit Science",
                        "matched_post_id": "sp1",
                        "matched_caption": "Viral physics experiment mechanism explained",
                        "matched_kind": "video",
                        "matched_views": 2_100_000,
                        "matched_likes": 180_000,
                        "author_followers": 240_000,
                    },
                ]
            return [
                {
                    "platform": "youtube",
                    "profile_url": "https://www.youtube.com/channel/UCgeo100k",
                    "handle": "geo_mechanisms",
                    "display_name": "Geography & Mechanisms Explained",
                    "matched_post_id": "y1",
                    "matched_caption": "How geography and engineering mechanisms shape our world",
                    "matched_kind": "video",
                    "matched_views": 2_200_000,
                    "matched_likes": None,  # Flat ytsearch omits likes
                    "author_followers": None,
                },
                {
                    "platform": "youtube",
                    "profile_url": "https://www.youtube.com/channel/UCsmallYT",
                    "handle": "tiny_yt_tech",
                    "display_name": "Tiny Tech",
                    "matched_post_id": "y2",
                    "matched_caption": "Technology mechanism explained",
                    "matched_kind": "video",
                    "matched_views": 1_800_000,
                    "matched_likes": None,
                    "author_followers": None,
                },
            ]

        snapshots = {
            "https://www.tiktok.com/@dance_idol_vn": {
                "platform": "tiktok",
                "account_id": "ent1",
                "profile_url": "https://www.tiktok.com/@dance_idol_vn",
                "handle": "dance_idol_vn",
                "display_name": "Dance & Song Cover Idol",
                "bio": "Nhảy cover, vũ đạo và hát karaoke giải trí mỗi ngày",
                "followers": 850_000,
                "total_likes": 25_000_000,
                "evidence_depth": "deep_video_sample",
                "posts": [
                    {
                        "post_id": "d1",
                        "kind": "video",
                        "views": 2_000_000,
                        "likes": 320_000,
                        "caption": "Nhảy cover trend",
                    },
                    {
                        "post_id": "d2",
                        "kind": "video",
                        "views": 1_500_000,
                        "likes": 210_000,
                        "caption": "Hát live acoustic",
                    },
                ],
            },
            "https://www.tiktok.com/@low_like_psych": {
                "platform": "tiktok",
                "account_id": "low1",
                "profile_url": "https://www.tiktok.com/@low_like_psych",
                "handle": "low_like_psych",
                "display_name": "Tâm Lý Học Cơ Bản",
                "bio": "Chia sẻ kiến thức tâm lý học và đạo đức",
                "followers": 240_000,
                "total_likes": 1_200_000,
                "evidence_depth": "deep_video_sample",
                "posts": [
                    {
                        "post_id": "l1",
                        "kind": "video",
                        "views": 180_000,
                        "likes": 45_000,
                        "caption": "Tâm lý học hành vi",
                    },
                    {
                        "post_id": "l2",
                        "kind": "video",
                        "views": 150_000,
                        "likes": 38_000,
                        "caption": "Đạo đức và nhận thức",
                    },
                ],
            },
            "https://www.tiktok.com/@small_chem_tt": {
                "platform": "tiktok",
                "account_id": "sm1",
                "profile_url": "https://www.tiktok.com/@small_chem_tt",
                "handle": "small_chem_tt",
                "display_name": "Chemistry Experiments",
                "bio": "Thí nghiệm hóa học giải thích cơ chế phản ứng",
                "followers": 90_000,
                "total_likes": 800_000,
                "evidence_depth": "deep_video_sample",
                "posts": [
                    {
                        "post_id": "c1",
                        "kind": "video",
                        "views": 900_000,
                        "likes": 150_000,
                        "caption": "Thí nghiệm hóa học",
                    },
                ],
            },
            "https://www.tiktok.com/@top_ethics_psych": {
                "platform": "tiktok",
                "account_id": "top1",
                "profile_url": "https://www.tiktok.com/@top_ethics_psych",
                "handle": "top_ethics_psych",
                "display_name": "Đạo Đức & Tâm Lý & Phật Giáo",
                "bio": "Chia sẻ kiến thức đạo đức, tâm lý học, Phật giáo và tâm linh ứng dụng",
                "followers": 380_000,
                "total_likes": 18_000_000,
                "evidence_depth": "deep_video_sample",
                "posts": [
                    {
                        "post_id": "k1",
                        "kind": "video",
                        "views": 3_100_000,
                        "likes": 480_000,
                        "caption": "Tâm lý học và đạo đức",
                    },
                    {
                        "post_id": "k2",
                        "kind": "video",
                        "views": 1_900_000,
                        "likes": 220_000,
                        "caption": "Triết lý Phật giáo và thiền định",
                    },
                    {
                        "post_id": "k3",
                        "kind": "video",
                        "views": 1_200_000,
                        "likes": 135_000,
                        "caption": "Giải thích cơ chế cảm xúc",
                    },
                ],
            },
            "https://www.youtube.com/channel/UCgeo100k": {
                "platform": "youtube",
                "account_id": "UCgeo100k",
                "profile_url": "https://www.youtube.com/channel/UCgeo100k",
                "handle": "geo_mechanisms",
                "display_name": "Geography & Mechanisms Explained",
                "bio": "Geography, science experiments, and how complex mechanisms work",
                "followers": 65_000,  # >= 50K YouTube floor!
                "total_likes": None,
                "evidence_depth": "deep_video_sample",
                "posts": [
                    {
                        "post_id": "y1",
                        "kind": "video",
                        "views": 2_200_000,
                        "likes": 140_000,
                        "comments": 2_100,
                        "caption": "How ocean currents shape geography",
                    },
                    {
                        "post_id": "y1b",
                        "kind": "video",
                        "views": 1_900_000,
                        "likes": 118_000,
                        "comments": 1_800,
                        "caption": "Engineering mechanism explained",
                    },
                    {
                        "post_id": "y1c",
                        "kind": "video",
                        "views": 1_750_000,
                        "likes": 105_000,
                        "comments": 1_650,
                        "caption": "How tectonic plates shape continents",
                    },
                ],
            },
            "https://www.tiktok.com/@spiky_knowledge_tt": {
                "platform": "tiktok",
                "account_id": "tt_spiky",
                "profile_url": "https://www.tiktok.com/@spiky_knowledge_tt",
                "handle": "spiky_knowledge_tt",
                "display_name": "One-Hit Science",
                "bio": "Science experiments and mechanisms",
                "followers": 240_000,
                "total_likes": 420_000,
                "evidence_depth": "deep_video_sample",
                "posts": [
                    {
                        "post_id": "sp1",
                        "kind": "video",
                        "views": 2_100_000,
                        "likes": 180_000,
                        "comments": 1_200,
                        "caption": "Viral physics experiment explained",
                    },
                    {
                        "post_id": "sp2",
                        "kind": "video",
                        "views": 18_000,
                        "likes": 1_500,
                        "comments": 12,
                        "caption": "Mechanism follow-up 1",
                    },
                    {
                        "post_id": "sp3",
                        "kind": "video",
                        "views": 12_000,
                        "likes": 1_100,
                        "comments": 8,
                        "caption": "Mechanism follow-up 2",
                    },
                    {
                        "post_id": "sp4",
                        "kind": "video",
                        "views": 9_500,
                        "likes": 900,
                        "comments": 6,
                        "caption": "Mechanism follow-up 3",
                    },
                    {
                        "post_id": "sp5",
                        "kind": "video",
                        "views": 8_000,
                        "likes": 800,
                        "comments": 5,
                        "caption": "Mechanism follow-up 4",
                    },
                ],
            },
            "https://www.youtube.com/channel/UCsmallYT": {
                "platform": "youtube",
                "account_id": "UCsmallYT",
                "profile_url": "https://www.youtube.com/channel/UCsmallYT",
                "handle": "tiny_yt_tech",
                "display_name": "Tiny Tech",
                "bio": "Technology explainer",
                "followers": 32_000,  # < 50K YouTube floor!
                "total_likes": None,
                "evidence_depth": "deep_video_sample",
                "posts": [
                    {
                        "post_id": "y2",
                        "kind": "video",
                        "views": 1_800_000,
                        "likes": 120_000,
                        "caption": "How microchips work",
                    },
                ],
            },
        }

        classifications = {
            "dance_idol_vn": {
                "topics": ["entertainment-dance", "entertainment-music-performance"],
                "language": ["vi"],
                "creator_type": "individual",
                "consistency_score": 92,
                "style_summary": "Dance covers and singing performances",
            },
            "low_like_psych": {
                "topics": ["psychology-general", "values-ethics"],
                "language": ["vi"],
                "creator_type": "individual",
                "consistency_score": 88,
                "style_summary": "Psychology and ethics explainer",
            },
            "small_chem_tt": {
                "topics": ["science-chemistry"],
                "language": ["vi"],
                "creator_type": "individual",
                "consistency_score": 90,
                "style_summary": "Chemistry experiments",
            },
            "top_ethics_psych": {
                "topics": ["psychology-general", "values-ethics", "faith-religion"],
                "language": ["vi"],
                "creator_type": "individual",
                "consistency_score": 94,
                "style_summary": "Deep psychology, ethics, and Buddhist wisdom lessons",
            },
            "geo_mechanisms": {
                "topics": ["knowledge-explainers", "science-physics"],
                "language": ["en"],
                "creator_type": "individual",
                "consistency_score": 91,
                "style_summary": "Geography and mechanical engineering explainers",
            },
            "spiky_knowledge_tt": {
                "topics": ["science-physics", "knowledge-explainers"],
                "language": ["en"],
                "creator_type": "individual",
                "consistency_score": 89,
                "style_summary": "Science experiment explainers with 1 viral spike",
            },
            "tiny_yt_tech": {
                "topics": ["technology-hardware-reviews"],
                "language": ["en"],
                "creator_type": "individual",
                "consistency_score": 86,
                "style_summary": "Chip engineering explainers",
            },
        }

        req = {
            "request_id": "disc-quality-test",
            "claim_token": "tok-q",
            "chat_id": "100",
            "mode": "similar_only",  # Even legacy similar_only discovery gets strictly hardened!
            "request_source": "discovery",
            "max_results": 5,
            "raw_query": "",
            "parsed_constraints": {},
            "selected_platforms": ["tiktok", "youtube"],
            "taste_profile": {
                "built_revision": 3,
                "deterministic_stats": {
                    "topics": {
                        "entertainment-dance": 4.0,
                        "entertainment-music": 3.0,
                        "psychology-general": 2.0,
                    }
                },
                "profile_text": "Mixed history",
            },
            "exclusions": {"profile_urls": [], "account_keys": [], "handles": []},
        }

        with patch.dict("os.environ", {}, clear=False):
            result = recommendations.execute_recommendation_request(
                req,
                api_request_fn=fake_api,
                search_fn=fake_search,
                collect_fn=lambda url, pid, purl: snapshots[url],
                classify_fn=lambda snap, rid: classifications[snap["handle"]],
                sample_send_fn=lambda *a, **kw: {"sent": 0},
            )

        self.assertEqual(result["status"], "completed")
        self.assertEqual(result["returned_candidates"], 2)
        summary = finished_payloads[0]["result_summary"]
        self.assertEqual(summary["failed_entertainment_or_topic"], 1)
        self.assertEqual(summary["failed_peak_likes"], 1)
        self.assertEqual(summary["failed_followers"], 2)
        self.assertGreaterEqual(summary["failed_p2_consistency"], 1)

        cands = finished_payloads[0]["candidates"]
        handles = [c["handle"] for c in cands]
        self.assertEqual(handles, ["top_ethics_psych", "geo_mechanisms"])
        self.assertIn("đỉnh 480K tim (3 bài ≥100K)", cands[0]["fit_summary"])
        self.assertGreater(cands[0]["evidence"]["p2_consistency_stability"], 85.0)
        self.assertGreater(cands[1]["evidence"]["p2_consistency_stability"], 85.0)
        self.assertEqual(cands[0]["evidence"]["viral_100k_likes_count"], 3)
        self.assertEqual(cands[1]["evidence"]["max_post_likes"], 140_000)

    def test_discovery_sanitizes_entertainment_from_taste_profile_and_rotates_knowledge_pillars(
        self,
    ):
        polluted_taste = {
            "deterministic_stats": {
                "topics": {
                    "entertainment-dance": 8.0,
                    "entertainment-music-performance": 6.0,
                    "gaming-gameplay": 4.0,
                    "personal-vlog": 3.0,
                    "psychology-general": 2.5,
                    "science-chemistry": 1.5,
                },
                "style_summaries": [
                    "Energetic dance cover and karaoke clips",
                    "Calm deep psychology and Buddhist ethics talks",
                ],
            },
            "profile_summary": {
                "preferred_topics": [
                    "entertainment-dance",
                    "psychology-general",
                    "science-chemistry",
                ]
            },
        }
        constraints = {
            "knowledge_only": True,
            "exclude_traits": ["no_entertainment"],
        }
        sanitized = recommendations.sanitize_taste_profile_for_constraints(
            polluted_taste, constraints
        )
        self.assertEqual(
            set(sanitized["deterministic_stats"]["topics"].keys()),
            {"psychology-general", "science-chemistry"},
        )
        self.assertEqual(
            sanitized["profile_summary"]["preferred_topics"],
            ["psychology-general", "science-chemistry"],
        )
        self.assertEqual(len(sanitized["deterministic_stats"]["style_summaries"]), 1)

        tt_queries = recommendations._deterministic_queries_for_platform(
            "tiktok", "", constraints, "similar_only", polluted_taste, seed_key="2026-12-09"
        )
        dy_queries = recommendations._deterministic_queries_for_platform(
            "douyin", "", constraints, "similar_only", polluted_taste, seed_key="2026-12-09"
        )
        self.assertEqual(len(tt_queries), 4)
        self.assertEqual(len(dy_queries), 4)
        for q in [*tt_queries, *dy_queries]:
            self.assertFalse(recommendations._has_entertainment_noise(q), f"Unexpected noise: {q}")
            self.assertTrue(recommendations._has_knowledge_signal(q), f"Expected knowledge: {q}")

    def test_llm_judge_drops_entertainment_even_in_similar_only_when_knowledge_guard_active(self):
        constraints = {
            "knowledge_only": True,
            "exclude_traits": ["no_entertainment"],
            "min_peak_likes": 100_000,
        }
        evaluated = [
            {
                "search_candidate": {},
                "snapshot": {
                    "platform": "tiktok",
                    "account_id": "disguised_ent",
                    "profile_url": "https://www.tiktok.com/@disguised_ent",
                    "handle": "disguised_ent",
                    "display_name": "Fun Vibes",
                    "bio": "Daily fun clips",
                    "followers": 300_000,
                    "evidence_depth": "deep_video_sample",
                    "posts": [
                        {"post_id": "1", "kind": "video", "likes": 180_000, "caption": "Haha"}
                    ],
                },
                "assessment": {
                    "topics": ["knowledge-facts"],
                    "language": ["en"],
                    "consistency_score": 80,
                    "creator_type": "individual",
                    "style_summary": "Trending comedy and lip-sync clips",
                },
                "verification": {
                    "passed": True,
                    "verification_status": "verified",
                    "unverified_fields": [],
                    "verified_notes": [],
                },
            },
            {
                "search_candidate": {},
                "snapshot": {
                    "platform": "youtube",
                    "account_id": "real_know",
                    "profile_url": "https://www.youtube.com/channel/UCreal_know",
                    "handle": "real_know",
                    "display_name": "Mechanism Lab",
                    "bio": "How chemistry and machines work",
                    "followers": 210_000,
                    "evidence_depth": "deep_video_sample",
                    "posts": [
                        {
                            "post_id": "2",
                            "kind": "video",
                            "likes": 250_000,
                            "caption": "Chemistry reaction",
                        }
                    ],
                },
                "assessment": {
                    "topics": ["science-chemistry"],
                    "language": ["en"],
                    "consistency_score": 92,
                    "creator_type": "individual",
                    "style_summary": "Deep chemistry experiment explainers",
                },
                "verification": {
                    "passed": True,
                    "verification_status": "verified",
                    "unverified_fields": [],
                    "verified_notes": [],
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

        def fake_judge(url, headers=None, json=None, timeout=None):
            payload = __import__("json").loads(json["messages"][1]["content"])
            out = []
            for item in payload["candidates"]:
                if item["handle"] == "disguised_ent":
                    out.append(
                        {
                            "idx": item["idx"],
                            "topic_match": "off_topic",
                            "is_knowledge_channel": False,
                            "is_entertainment_or_performance": True,
                            "relevance_score": 1.5,
                            "vi_reason": "Kênh giải trí/hài, không phải chia sẻ kiến thức.",
                        }
                    )
                else:
                    out.append(
                        {
                            "idx": item["idx"],
                            "topic_match": "strong",
                            "is_knowledge_channel": True,
                            "is_entertainment_or_performance": False,
                            "relevance_score": 9.3,
                            "vi_reason": (
                                "Kênh thí nghiệm hóa học và giải thích cơ chế chất lượng cao."
                            ),
                        }
                    )
            return FakeResp(__import__("json").dumps({"judgments": out}))

        llm_env = {
            "LLM_BASE_URL": "https://llm.local/v1",
            "LLM_API_KEY": "test-key",
            "LLM_MODEL": "test-model",
        }
        with patch.dict("os.environ", llm_env, clear=False):
            ranked = recommendations.rank_verified_candidates(
                evaluated,
                constraints=constraints,
                raw_query="",
                taste_profile={},
                mode="similar_only",
                llm_post=fake_judge,
            )
        self.assertEqual([r["snapshot"]["handle"] for r in ranked], ["real_know"])

    def test_false_positive_guard_keeps_science_discussing_music_and_visual_chemistry_experiments(
        self,
    ):
        constraints = {
            "knowledge_only": True,
            "exclude_traits": ["no_entertainment"],
            "min_peak_likes": 100_000,
            "min_followers_by_platform": {"tiktok": 100_000, "youtube": 50_000},
        }
        # Visual chemistry experiment with OCR/captions (no spoken transcript) should PASS!
        chem_snap = {
            "platform": "tiktok",
            "handle": "visual_chem_lab",
            "display_name": "Visual Chemistry Lab",
            "bio": "Chemistry experiments & reaction mechanisms explained visually",
            "followers": 280_000,
            "evidence_depth": "deep_video_sample",
            "posts": [
                {
                    "post_id": "v1",
                    "kind": "video",
                    "likes": 195_000,
                    "caption": "Thí nghiệm hóa học: phản ứng phát sáng và giải thích cơ chế",
                    "ocr_excerpt": "Oxidation reaction mechanism explained step by step",
                }
            ],
        }
        chem_asmt = {
            "topics": ["science-chemistry", "knowledge-explainers"],
            "language": ["en"],
            "style_summary": "Visual chemistry lab experiments with clear text explanations",
        }
        ver_chem = recommendations.verify_candidate_constraints(
            constraints, chem_snap, chem_asmt, require_verified_quality_metrics=True
        )
        self.assertTrue(ver_chem["passed"], ver_chem["fail_reasons"])

        # Psychology channel analyzing entertainment/singing should NOT be falsely blocked!
        psych_snap = {
            "platform": "youtube",
            "handle": "psych_brain_vn",
            "display_name": "Tâm Lý Học & Não Bộ",
            "bio": "Tâm lý học giải thích tại sao con người thích ca hát và giải trí",
            "followers": 120_000,
            "evidence_depth": "deep_video_sample",
            "posts": [
                {
                    "post_id": "p1",
                    "kind": "video",
                    "likes": 115_000,
                    "caption": "Tâm lý học giải thích cơ chế dopamine khi nghe nhạc và giải trí",
                }
            ],
        }
        psych_asmt = {
            "topics": ["psychology-general", "science-psychology"],
            "language": ["vi"],
            "style_summary": "Deep psychology explanations of human behavior",
        }
        ver_psych = recommendations.verify_candidate_constraints(
            constraints, psych_snap, psych_asmt, require_verified_quality_metrics=True
        )
        self.assertTrue(ver_psych["passed"], ver_psych["fail_reasons"])

    def test_manual_find_new_remains_flexible_without_forced_discovery_floors(self):
        # Manual /find_new without discovery floors keeps smaller accounts eligible
        constraints, _, strict = recommendations.apply_discovery_quality_policy(
            {
                "request_source": "manual",
                "raw_query": "kênh học tiếng Đức cơ bản",
                "parsed_constraints": {"topic": "tiếng Đức", "exclude_traits": []},
            }
        )
        self.assertFalse(strict)
        self.assertIsNone(constraints.get("min_peak_likes"))
        self.assertIsNone(constraints.get("min_p2_consistency"))
        self.assertFalse(bool(constraints.get("knowledge_only")))

        # Discovery automatically enforces all quality defaults
        d_constraints, d_query, d_strict = recommendations.apply_discovery_quality_policy(
            {
                "request_source": "discovery",
                "raw_query": "",
                "parsed_constraints": {},
            }
        )
        self.assertTrue(d_strict)
        self.assertTrue(d_constraints["knowledge_only"])
        self.assertIn("no_entertainment", d_constraints["exclude_traits"])
        self.assertEqual(d_constraints["min_peak_likes"], 100_000)
        self.assertEqual(d_constraints["min_p2_consistency"], 85.0)
        self.assertEqual(d_constraints["min_followers_by_platform"]["tiktok"], 100_000)
        self.assertEqual(d_constraints["min_followers_by_platform"]["youtube"], 50_000)
        self.assertIn("đạo đức", d_query)

    def test_p2_consistency_gate_strictly_requires_above_85_and_handles_missing_evidence(self):
        constraints = {"min_p2_consistency": 85.0}
        steady_snap = {
            "platform": "tiktok",
            "handle": "steady_edu",
            "followers": 250_000,
            "posts": [
                {"post_id": f"s{i}", "kind": "video", "likes": lk, "comments": int(lk * 0.02)}
                for i, lk in enumerate([120_000, 110_000, 105_000, 98_000, 92_000], start=1)
            ],
        }
        spiky_snap = {
            "platform": "tiktok",
            "handle": "spiky_edu",
            "followers": 250_000,
            "posts": [
                {
                    "post_id": f"u{i}",
                    "kind": "video",
                    "likes": lk,
                    "comments": max(1, int(lk * 0.01)),
                }
                for i, lk in enumerate([200_000, 5_000, 2_000, 1_500, 1_000], start=1)
            ],
        }
        sparse_snap = {
            "platform": "tiktok",
            "handle": "sparse_edu",
            "followers": 250_000,
            "posts": [
                {"post_id": "x1", "kind": "video", "likes": 120_000, "comments": 1_500},
                {"post_id": "x2", "kind": "video", "likes": 115_000, "comments": 1_400},
            ],
        }
        asmt = {"topics": ["science-physics"], "language": ["en"], "consistency_score": 92}

        ver_steady = recommendations.verify_candidate_constraints(
            constraints, steady_snap, asmt, require_verified_quality_metrics=True
        )
        self.assertTrue(ver_steady["passed"], ver_steady["fail_reasons"])
        self.assertGreater(ver_steady["p2_consistency_stability"], 85.0)
        self.assertTrue(
            any("Đồng đều tương tác P2 đạt" in note for note in ver_steady["verified_notes"])
        )

        ver_spiky = recommendations.verify_candidate_constraints(
            constraints, spiky_snap, asmt, require_verified_quality_metrics=True
        )
        self.assertFalse(ver_spiky["passed"])
        self.assertTrue(
            any(r.startswith("p2_consistency_below_threshold:") for r in ver_spiky["fail_reasons"])
        )

        # Boundary test: exactly 85.0 must fail because rule is strictly > 85
        with patch(
            "feedcrawler.intelligence.account_scoring.score_account_snapshot",
            return_value={
                "account_quality_score": 76.0,
                "tier": "A",
                "pillars": {"consistency_stability": 85.0},
                "metrics": {"organic_posts_count": 5, "like_p25_p50": 0.65},
                "flags": [],
            },
        ):
            ver_boundary = recommendations.verify_candidate_constraints(
                constraints, steady_snap, asmt, require_verified_quality_metrics=True
            )
            self.assertFalse(ver_boundary["passed"])
            self.assertTrue(
                any(
                    r.startswith("p2_consistency_below_threshold:")
                    for r in ver_boundary["fail_reasons"]
                )
            )

        # Sparse (<3 posts): strict discovery hard-fails; manual /find_new marks unverified
        ver_sparse_strict = recommendations.verify_candidate_constraints(
            constraints, sparse_snap, asmt, require_verified_quality_metrics=True
        )
        self.assertFalse(ver_sparse_strict["passed"])
        self.assertTrue(
            any(
                r.startswith("p2_consistency_unverified:")
                for r in ver_sparse_strict["fail_reasons"]
            )
        )

        ver_sparse_manual = recommendations.verify_candidate_constraints(
            constraints, sparse_snap, asmt, require_verified_quality_metrics=False
        )
        self.assertTrue(ver_sparse_manual["passed"])
        self.assertEqual(ver_sparse_manual["verification_status"], "partial_unverified")
        self.assertIn("min_p2_consistency", ver_sparse_manual["unverified_fields"])

    def test_longvideo_snapshot_backfills_high_view_flat_entry_likes_beyond_recent_20(self):
        recent_entries = [
            {
                "id": f"vid{i}",
                "url": f"https://www.youtube.com/watch?v=vid{i}",
                "view_count": 40_000,
            }
            for i in range(1, 22)
        ]
        viral_short = {
            "id": "viral_short_22",
            "url": "https://www.youtube.com/shorts/viral_short_22",
            "view_count": 2_400_000,
        }

        def fake_extract(url, flat=True, limit=10):
            if url == "https://www.youtube.com/channel/UCviral22":
                return {
                    "channel_id": "UCviral22",
                    "channel": "Science Mechanisms",
                    "uploader_id": "@sci_mech",
                    "channel_follower_count": 180_000,
                    "description": "Science experiments and mechanisms",
                    "entries": recent_entries[:1],
                }
            if url.endswith("/videos"):
                return {"entries": recent_entries}
            if url.endswith("/shorts"):
                return {"entries": [viral_short]}
            if "viral_short_22" in url:
                return {
                    "id": "viral_short_22",
                    "channel_id": "UCviral22",
                    "title": "How jet engines work",
                    "description": "Mechanism explained",
                    "view_count": 2_400_000,
                    "like_count": 165_000,
                    "timestamp": 1720000000,
                    "duration": 58,
                }
            vid_id = url.rsplit("v=", 1)[-1]
            return {
                "id": vid_id,
                "channel_id": "UCviral22",
                "title": f"Episode {vid_id}",
                "description": "Explainer",
                "view_count": 40_000,
                "like_count": 2_500,
                "timestamp": 1730000000,
                "duration": 300,
            }

        with (
            tempfile.TemporaryDirectory() as tmp,
            patch.object(account_pools, "runner_data_dir", return_value=Path(tmp)),
            patch.object(account_pools, "extract", side_effect=fake_extract),
            patch.object(
                account_pools,
                "inspect_longvideo_samples",
                return_value={
                    "evidence_depth": "deep_video_sample",
                    "inspected_video_count": 1,
                    "sample_frame_paths": [],
                    "sample_media_posts": [],
                },
            ),
        ):
            snap = account_pools.longvideo_snapshot(
                "https://www.youtube.com/channel/UCviral22",
                "youtube",
                deep=True,
            )

        by_id = {p["post_id"]: p for p in snap["posts"]}
        self.assertIn("viral_short_22", by_id)
        self.assertEqual(by_id["viral_short_22"]["likes"], 165_000)

    def test_multilingual_language_slot_allocator_balances_six_primary_langs_and_caps_vi(self):
        from feedcrawler import discovery_ai

        constraints = {
            "knowledge_only": True,
            "spoken_languages": ["zh", "en", "de", "ko", "ja", "es", "vi"],
            "low_weight_languages": ["vi"],
        }
        # Douyin & Bilibili always allocate Simplified Chinese when zh is allowed
        self.assertEqual(
            discovery_ai.allocate_platform_language_slots(
                "douyin", constraints, num_slots=4, seed_key="2026-12-12"
            ),
            ["zh", "zh", "zh", "zh"],
        )
        self.assertEqual(
            discovery_ai.allocate_platform_language_slots(
                "bilibili", constraints, num_slots=4, seed_key="2026-12-12"
            ),
            ["zh", "zh", "zh", "zh"],
        )

        # YouTube & TikTok cover all 5 non-zh primary languages across 6 slots, and vi is rare (<=1)
        vi_total_across_seeds = 0
        for day in range(1, 13):
            yt_slots = discovery_ai.allocate_platform_language_slots(
                "youtube", constraints, num_slots=6, seed_key=f"2026-12-{day:02d}"
            )
            tt_slots = discovery_ai.allocate_platform_language_slots(
                "tiktok", constraints, num_slots=6, seed_key=f"2026-12-{day:02d}"
            )
            self.assertEqual(len(yt_slots), 6)
            self.assertEqual(len(tt_slots), 6)
            self.assertTrue({"en", "de", "ko", "ja", "es"}.issubset(set(yt_slots)))
            self.assertTrue({"en", "de", "ko", "ja", "es"}.issubset(set(tt_slots)))
            self.assertLessEqual(yt_slots.count("vi"), 1)
            self.assertLessEqual(tt_slots.count("vi"), 1)
            vi_total_across_seeds += yt_slots.count("vi") + tt_slots.count("vi")
        # Across 24 platform runs (144 slots), low-weight vi must stay a small fraction (<20%)
        self.assertLess(vi_total_across_seeds, 20)

    def test_multilingual_knowledge_pillars_and_patterns_cover_zh_en_de_ko_ja_es_vi(self):
        for pillar in recommendations.DISCOVERY_KNOWLEDGE_PILLARS:
            for lang in ("en", "de", "ko", "ja", "es", "vi"):
                queries = pillar["by_lang"].get(lang) or []
                self.assertGreaterEqual(len(queries), 2, f"Missing {lang} in {pillar['id']}")
                for q in queries:
                    self.assertTrue(
                        recommendations._has_knowledge_signal(q),
                        f"Expected knowledge signal for {lang}: {q}",
                    )
                    self.assertFalse(
                        recommendations._has_entertainment_noise(q),
                        f"Unexpected entertainment noise for {lang}: {q}",
                    )
            for q in pillar["cn"]:
                self.assertTrue(recommendations._has_knowledge_signal(q), q)
                self.assertFalse(recommendations._has_entertainment_noise(q), q)

        # Entertainment noise detected in DE/KO/JA/ES too
        for noisy in (
            "댄스 커버 아이돌",
            "踊ってみた ダンス",
            "baile comedia bromas",
            "tanzen lustig",
        ):
            self.assertTrue(recommendations._has_entertainment_noise(noisy), noisy)

    def test_multilingual_spoken_languages_verification_accepts_allowed_and_rejects_disallowed(
        self,
    ):
        constraints = {
            "knowledge_only": True,
            "spoken_languages": ["zh", "en", "de", "ko", "ja", "es", "vi"],
        }
        ko_snap = {
            "platform": "youtube",
            "handle": "sci_ko",
            "followers": 200_000,
            "posts": [
                {
                    "post_id": "1",
                    "kind": "video",
                    "likes": 150_000,
                    "transcript_excerpt": "오늘은 양자역학의 원리를 쉽게 설명해 드리겠습니다.",
                }
            ],
        }
        ko_asmt = {"topics": ["science-physics"], "language": ["ko"]}
        ver_ko = recommendations.verify_candidate_constraints(constraints, ko_snap, ko_asmt)
        self.assertTrue(ver_ko["passed"], ver_ko["fail_reasons"])
        self.assertTrue(any("ko" in note for note in ver_ko["verified_notes"]))

        ru_snap = {
            "platform": "youtube",
            "handle": "sci_ru",
            "followers": 200_000,
            "posts": [
                {
                    "post_id": "1",
                    "kind": "video",
                    "likes": 150_000,
                    "transcript_excerpt": "Сегодня мы разберем физику черных дыр и гравитацию.",
                }
            ],
        }
        ru_asmt = {"topics": ["science-physics"], "language": ["ru"]}
        ver_ru = recommendations.verify_candidate_constraints(constraints, ru_snap, ru_asmt)
        self.assertFalse(ver_ru["passed"])
        self.assertTrue(
            any(r.startswith("spoken_language_mismatch:") for r in ver_ru["fail_reasons"])
        )

    def test_ai_discovery_planner_generates_multilingual_seed_and_angle_queries_with_history(self):
        import json as _json

        from feedcrawler import discovery_ai

        captured_payload = {}

        class FakeResp:
            def __init__(self, content):
                self._content = content

            def raise_for_status(self):
                return None

            def json(self):
                return {"choices": [{"message": {"content": self._content}}]}

        def fake_llm(url, headers=None, json=None, timeout=None):
            captured_payload["body"] = _json.loads(json["messages"][1]["content"])
            captured_payload["temperature"] = json["temperature"]
            return FakeResp(
                _json.dumps(
                    {
                        "youtube": [
                            {
                                "query": "Veritasium physics explained",
                                "lang": "en",
                                "strategy": "seed_channel",
                            },
                            {
                                "query": "Breaking Lab Wissenschaft",
                                "lang": "de",
                                "strategy": "seed_channel",
                            },
                            {
                                "query": "안될과학 과학 원리",
                                "lang": "ko",
                                "strategy": "seed_channel",
                            },
                            {
                                "query": "GENKI LABO 科学実験",
                                "lang": "ja",
                                "strategy": "experiment_visual",
                            },
                            {
                                "query": "QuantumFracture ciencia",
                                "lang": "es",
                                "strategy": "seed_channel",
                            },
                            {
                                "query": "李永乐老师 物理科普",
                                "lang": "zh",
                                "strategy": "seed_channel",
                            },
                        ],
                        "douyin": [
                            {
                                "query": "毕导 科学实验",
                                "lang": "zh",
                                "strategy": "seed_channel",
                            },
                            {
                                "query": "机械原理 硬核科普",
                                "lang": "zh",
                                "strategy": "mechanism_question",
                            },
                        ],
                    },
                    ensure_ascii=False,
                )
            )

        with tempfile.TemporaryDirectory() as tmp:
            hist_path = Path(tmp) / "history.json"
            discovery_ai.record_discovery_queries(
                {"youtube": ["old repeated query"]},
                history_path=hist_path,
            )
            recent = discovery_ai.load_recent_discovery_queries(
                history_path=hist_path, platforms=["youtube", "douyin"]
            )
            self.assertEqual(recent, {"youtube": ["old repeated query"]})

            llm_env = {
                "LLM_BASE_URL": "https://llm.local/v1",
                "LLM_API_KEY": "test-key",
                "LLM_MODEL": "test-model",
            }
            with patch.dict("os.environ", llm_env, clear=False):
                queries = recommendations.expand_search_queries(
                    raw_query=recommendations.DEFAULT_DISCOVERY_RAW_QUERY,
                    constraints={
                        "knowledge_only": True,
                        "spoken_languages": ["zh", "en", "de", "ko", "ja", "es", "vi"],
                        "low_weight_languages": ["vi"],
                    },
                    mode="query_with_taste",
                    selected_platforms=["youtube", "douyin"],
                    taste_profile={},
                    llm_post=fake_llm,
                    seed_key="2026-12-12",
                    exclusions={"handles": [{"platform": "youtube", "handle": "existing_edu"}]},
                    recent_queries_by_platform=recent,
                    max_queries_per_platform=6,
                )

        self.assertGreaterEqual(captured_payload["temperature"], 0.5)
        self.assertEqual(
            captured_payload["body"]["avoid_recent_queries"], {"youtube": ["old repeated query"]}
        )
        self.assertEqual(
            captured_payload["body"]["already_monitored_handles"], {"youtube": ["existing_edu"]}
        )
        self.assertEqual(len(queries["youtube"]), 6)
        self.assertIn("QuantumFracture ciencia", queries["youtube"])
        self.assertIn("안될과학 과학 원리", queries["youtube"])
        self.assertIn("毕导 科学实验", queries["douyin"])

    def test_discovery_wave2_ai_pivot_rescues_empty_wave1_with_flagship_educational_channel(self):
        import json as _json

        finished_payloads = []
        llm_calls = []

        def fake_api(method, path, payload=None):
            if path.endswith("/finish"):
                finished_payloads.append(payload)
            return {"ok": True}

        class FakeResp:
            def __init__(self, content):
                self._content = content

            def raise_for_status(self):
                return None

            def json(self):
                return {"choices": [{"message": {"content": self._content}}]}

        def fake_llm(url, headers=None, json=None, timeout=None):
            sys_prompt = json["messages"][0]["content"]
            llm_calls.append(sys_prompt[:50])
            if "PRECISION WAVE-2 PIVOT" in sys_prompt:
                return FakeResp(
                    _json.dumps(
                        {
                            "youtube": [
                                {
                                    "query": "QuantumFracture fisica",
                                    "lang": "es",
                                    "strategy": "flagship_seed_channel",
                                }
                            ]
                        }
                    )
                )
            if "multilingual educational content discovery planner" in sys_prompt:
                return FakeResp(
                    _json.dumps(
                        {
                            "youtube": [
                                {
                                    "query": "small science channel",
                                    "lang": "en",
                                    "strategy": "deep_explainer",
                                }
                            ]
                        }
                    )
                )
            if "rerank raw social-media search candidates" in sys_prompt:
                body = _json.loads(json["messages"][1]["content"])
                return FakeResp(
                    _json.dumps(
                        {"rankings": [{"idx": c["idx"], "score": 9.0} for c in body["candidates"]]}
                    )
                )
            body = _json.loads(json["messages"][1]["content"])
            return FakeResp(
                _json.dumps(
                    {
                        "judgments": [
                            {
                                "idx": c["idx"],
                                "topic_match": "strong",
                                "is_knowledge_channel": True,
                                "is_entertainment_or_performance": False,
                                "relevance_score": 9.4,
                                "vi_reason": "Kênh vật lý tiếng Tây Ban Nha chất lượng cao.",
                            }
                            for c in body["candidates"]
                        ]
                    }
                )
            )

        def fake_search(platform, keyword, limit):
            if "QuantumFracture" in keyword:
                return [
                    {
                        "platform": "youtube",
                        "profile_url": "https://www.youtube.com/channel/UCquantum_es",
                        "handle": "QuantumFracture",
                        "display_name": "QuantumFracture",
                        "matched_caption": "Física cuántica explicada",
                        "matched_kind": "video",
                        "matched_likes": 220_000,
                        "author_followers": 4_000_000,
                    }
                ]
            return [
                {
                    "platform": "youtube",
                    "profile_url": "https://www.youtube.com/channel/UCspiky_small",
                    "handle": "spiky_small",
                    "display_name": "Small Science",
                    "matched_caption": "Science facts",
                    "matched_kind": "video",
                    "matched_likes": 12_000,
                    "author_followers": 60_000,
                }
            ]

        snapshots = {
            "https://www.youtube.com/channel/UCspiky_small": {
                "platform": "youtube",
                "account_id": "UCspiky_small",
                "profile_url": "https://www.youtube.com/channel/UCspiky_small",
                "handle": "spiky_small",
                "display_name": "Small Science",
                "bio": "Science facts",
                "followers": 60_000,
                "evidence_depth": "deep_video_sample",
                "posts": [
                    {"post_id": f"s{i}", "kind": "video", "likes": 10_000, "comments": 100}
                    for i in range(5)
                ],
            },
            "https://www.youtube.com/channel/UCquantum_es": {
                "platform": "youtube",
                "account_id": "UCquantum_es",
                "profile_url": "https://www.youtube.com/channel/UCquantum_es",
                "handle": "QuantumFracture",
                "display_name": "QuantumFracture",
                "bio": "Ciencia y física explicada con animaciones",
                "followers": 4_000_000,
                "evidence_depth": "deep_video_sample",
                "posts": [
                    {
                        "post_id": f"q{i}",
                        "kind": "video",
                        "likes": lk,
                        "comments": int(lk * 0.025),
                        "transcript_excerpt": "Hoy vamos a explicar la física cuántica para todos.",
                    }
                    for i, lk in enumerate([220_000, 195_000, 185_000, 175_000, 165_000], start=1)
                ],
            },
        }

        req = {
            "request_id": "disc-wave2-test",
            "claim_token": "tok-w2",
            "chat_id": "100",
            "mode": "query_with_taste",
            "request_source": "discovery",
            "max_results": 3,
            "raw_query": "",
            "parsed_constraints": {},
            "selected_platforms": ["youtube"],
            "taste_profile": {},
            "exclusions": {"profile_urls": [], "account_keys": [], "handles": []},
        }
        llm_env = {
            "LLM_BASE_URL": "https://llm.local/v1",
            "LLM_API_KEY": "test-key",
            "LLM_MODEL": "test-model",
        }
        with patch.dict("os.environ", llm_env, clear=False):
            result = recommendations.execute_recommendation_request(
                req,
                api_request_fn=fake_api,
                search_fn=fake_search,
                collect_fn=lambda url, pid, purl: snapshots[url],
                classify_fn=lambda snap, rid: {
                    "topics": ["science-physics"],
                    "language": ["es" if "quantum" in snap["account_id"] else "en"],
                    "creator_type": "individual",
                    "consistency_score": 95,
                    "style_summary": "Physics science explainer",
                },
                sample_send_fn=lambda *a, **kw: {"sent": 0},
                llm_post=fake_llm,
            )

        self.assertEqual(result["status"], "completed")
        self.assertEqual(result["returned_candidates"], 1)
        summary = finished_payloads[0]["result_summary"]
        self.assertTrue(summary["wave2_triggered"])
        self.assertEqual(
            finished_payloads[0]["candidates"][0]["handle"],
            "QuantumFracture",
        )

    def test_recommendation_llm_fails_over_to_agy_cli_when_http_llm_unavailable(self):
        from feedcrawler import discovery_ai

        with (
            patch.dict("os.environ", {"LLM_BASE_URL": "", "LLM_API_KEY": "", "LLM_MODEL": ""}),
            patch.object(
                discovery_ai,
                "_call_agy_cli_json",
                return_value={"youtube": ["Breaking Lab Wissenschaft"]},
            ) as mock_agy,
        ):
            parsed = discovery_ai.call_recommendation_llm(
                system_prompt="Return JSON",
                user_payload="{}",
            )
        self.assertEqual(parsed, {"youtube": ["Breaking Lab Wissenschaft"]})
        mock_agy.assert_called_once()

    def test_detect_text_language_distinguishes_spanish_accents_from_vietnamese(self):
        self.assertEqual(
            recommendations.detect_text_language(
                "Hoy vamos a explicar la física cuántica y la biología con explicación rápida"
            ),
            "es",
        )
        self.assertEqual(
            recommendations.detect_text_language(
                "Hôm nay chúng ta giải thích cơ chế vật lý lượng tử rất dễ hiểu"
            ),
            "vi",
        )
        self.assertEqual(
            recommendations.detect_text_language("오늘은 양자역학의 원리를 쉽게 설명합니다"),
            "ko",
        )
        self.assertEqual(
            recommendations.detect_text_language("今日は物理の仕組みをわかりやすく解説します"),
            "ja",
        )


if __name__ == "__main__":
    unittest.main()
