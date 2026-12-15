import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from feedcrawler.account_pools import classify
from feedcrawler.archive import checksum, restore, retain_delivery, verify_archive
from feedcrawler.platforms.bilibili import crawl_bilibili_targets


class AccountPoolsTest(unittest.TestCase):
    def setUp(self):
        env = patch.dict(
            "os.environ",
            {
                "LLM_BASE_URL": "",
                "LLM_API_KEY": "",
                "LLM_MODEL": "",
                "LLM_ACCOUNT_MODEL": "",
                "LLM_VIDEO_MODEL": "",
                "LLM_TIMEOUT_SECONDS": "",
                "ENABLE_ACCOUNT_DISCOVERY": "",
                "ACCOUNT_DEEP_SAMPLE_VIDEOS": "3",
            },
        )
        env.start()
        self.addCleanup(env.stop)

    def snapshot(self, captions):
        return {
            "platform": "tiktok",
            "account_id": "1",
            "profile_url": "https://www.tiktok.com/@demo",
            "observed_at": "2026-11-25T00:00:00Z",
            "posts": [
                {
                    "post_id": str(i),
                    "post_url": f"https://www.tiktok.com/@demo/video/{i}",
                    "published_at": "2026-11-24T00:00:00Z",
                    "caption": value,
                }
                for i, value in enumerate(captions)
            ],
        }

    def test_unknown_posts_are_not_silently_dropped_from_consistency(self):
        data = self.snapshot(["Học tiếng Anh qua bài phát biểu"] * 5 + ["A generic caption"] * 5)
        with patch("feedcrawler.account_pools.detect_language", return_value="vi"):
            result = classify(data, "test")
        self.assertEqual(result["consistency_score"], 50)
        self.assertEqual(result["topics"], ["education-english-learning"])
        self.assertNotIn("consistency_level", result)

    def test_unknown_captions_abstain(self):
        result = classify(self.snapshot([""] * 10), "test")
        self.assertIsNone(result["consistency_score"])
        self.assertEqual(result["language"], [])
        self.assertEqual(result["topics"], [])

    def test_archive_preserves_bytes_restores_and_detects_corruption(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            source = base / "stage.mp4"
            source.write_bytes(b"content for archive test")
            result = {
                "sent": [
                    {
                        "video_id": "tiktok:1",
                        "media_paths": [str(source)],
                        "telegram_message_ids": [15],
                    }
                ]
            }
            with patch.dict("os.environ", {"MEDIA_ARCHIVE_DIR": str(base / "archive")}):
                records = retain_delivery(result, base)
                retain_delivery(result, base)
            self.assertEqual(len(list((base / "archive/records").glob("*.json"))), 1)
            self.assertEqual(checksum(records[0]["path"]), checksum(source))
            record = next((base / "archive/records").glob("*.json"))
            restore(record, base / "restored.mp4")
            self.assertEqual((base / "restored.mp4").read_bytes(), source.read_bytes())
            self.assertEqual(verify_archive(base / "archive"), [])
            Path(records[0]["path"]).write_bytes(b"corrupt")
            self.assertEqual(verify_archive(base / "archive")[0]["status"], "corrupt")

    def test_archive_failure_keeps_staging(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            source = base / "a.mp4"
            source.write_bytes(b"test")
            with (
                patch.dict("os.environ", {"MEDIA_ARCHIVE_DIR": str(base / "archive")}),
                patch("feedcrawler.archive.shutil.disk_usage") as disk,
            ):
                disk.return_value.free = 0
                with self.assertRaises(OSError):
                    retain_delivery({"sent": [{"media_paths": [str(source)]}]}, base)
            self.assertTrue(source.exists())

    def test_bilibili_failed_download_not_deliverable(self):
        from types import SimpleNamespace

        with (
            tempfile.TemporaryDirectory() as temp,
            patch(
                "feedcrawler.account_pools.extract",
                return_value={"id": "BV123abc", "title": "test"},
            ),
            patch(
                "feedcrawler.platforms.bilibili.download_youtube_media",
                side_effect=RuntimeError("download failure"),
            ),
        ):
            result = crawl_bilibili_targets(
                "https://www.bilibili.com/video/BV123abc",
                args=SimpleNamespace(output_dir=temp, dry_run=False),
            )
            marker = json.loads((Path(result[0]["output_dir"]) / "crawl_status.json").read_text())
            self.assertEqual(marker["status"], "failed_download")
            self.assertEqual(marker["media_files"], [])
            self.assertEqual(result[0]["exit_code"], 1)

    def test_run_account_pools_load_env_file_missing_is_noop(self):
        import run_account_pools

        with tempfile.TemporaryDirectory() as temp:
            run_account_pools.load_env_file(Path(temp) / "does-not-exist.env")

    def test_run_account_pools_lock_blocks_live_pid_and_recovers_stale_pid(self):
        import os

        import run_account_pools

        with tempfile.TemporaryDirectory() as temp:
            lock_dir = Path(temp) / "runner.lock"
            self.assertTrue(run_account_pools.acquire_lock(lock_dir))
            self.assertEqual(
                (lock_dir / "pid").read_text(encoding="utf-8").strip(), str(os.getpid())
            )
            self.assertFalse(run_account_pools.acquire_lock(lock_dir))

            (lock_dir / "pid").write_text("99999999\n", encoding="utf-8")
            with patch("run_account_pools.pid_is_alive", return_value=False):
                self.assertTrue(run_account_pools.acquire_lock(lock_dir))
            run_account_pools.release_lock(lock_dir)
            self.assertFalse(lock_dir.exists())

    def test_run_account_pools_lock_recovers_stale_lock_without_pid(self):
        import os

        import run_account_pools

        with tempfile.TemporaryDirectory() as temp:
            lock_dir = Path(temp) / "runner.lock"
            lock_dir.mkdir()
            self.assertFalse(run_account_pools.acquire_lock(lock_dir, stale_without_pid_seconds=60))
            old_time = 1000.0
            os.utime(lock_dir, (old_time, old_time))
            self.assertTrue(run_account_pools.acquire_lock(lock_dir, stale_without_pid_seconds=60))
            run_account_pools.release_lock(lock_dir)
            self.assertFalse(lock_dir.exists())

    def test_run_cycle_processes_jobs_and_notifies_before_maintenance(self):
        from feedcrawler import account_pools

        calls = []

        def fake_api(method, path, payload=None):
            calls.append((method, path))
            if path == "/api/catalog/jobs/claim":
                if sum(1 for _, p in calls if p == "/api/catalog/jobs/claim") == 1:
                    return {
                        "job_id": "telegram:1:10:0",
                        "claim_token": "tok-1",
                        "source": "shared",
                        "source_url": "https://vt.tiktok.com/demo",
                    }
                return None
            if path == "/api/catalog/assessments":
                return {"review_id": "rev-1"}
            if path == "/api/catalog/checks/due":
                return []
            return {"ok": True}

        with (
            tempfile.TemporaryDirectory() as temp,
            patch.object(account_pools, "runner_data_dir", return_value=Path(temp)),
            patch.object(account_pools, "api_request", side_effect=fake_api),
            patch.object(
                account_pools, "bounded", return_value=self.snapshot(["Học tiếng Anh"] * 5)
            ),
        ):
            report = account_pools.run_cycle(max_jobs=2, maintenance=True)

        self.assertEqual(len(report["jobs"]), 1)
        self.assertEqual(report["jobs"][0]["status"], "completed")
        self.assertEqual(
            calls,
            [
                ("POST", "/api/catalog/jobs/claim"),
                ("POST", "/api/catalog/assessments"),
                ("POST", "/api/catalog/jobs/telegram%3A1%3A10%3A0/finish"),
                ("POST", "/api/catalog/notify"),
                ("POST", "/api/catalog/jobs/claim"),
                ("GET", "/api/recommendations/taste-profile/status?user_id=default&light=1"),
                ("POST", "/api/recommendations/claim"),
                ("GET", "/api/catalog/checks/due"),
                ("POST", "/api/catalog/notify"),
            ],
        )

    def test_run_cycle_idle_poll_makes_single_claim_call(self):
        from feedcrawler import account_pools

        calls = []

        def fake_api(method, path, payload=None):
            calls.append((method, path))
            return None

        with (
            tempfile.TemporaryDirectory() as temp,
            patch.object(account_pools, "runner_data_dir", return_value=Path(temp)),
            patch.object(account_pools, "api_request", side_effect=fake_api),
        ):
            report = account_pools.run_cycle(max_jobs=3, maintenance=False)

        self.assertEqual(report, {"jobs": [], "checks": [], "discovery": []})
        self.assertEqual(
            calls,
            [
                ("POST", "/api/catalog/jobs/claim"),
                ("GET", "/api/recommendations/taste-profile/status?user_id=default&light=1"),
                ("POST", "/api/recommendations/claim"),
            ],
        )

    def test_discovery_is_paused_by_default_and_can_be_reenabled_with_flag(self):
        from feedcrawler import account_pools

        self.assertFalse(account_pools.discovery_enabled())
        self.assertTrue(hasattr(account_pools, "search"))
        self.assertTrue(hasattr(account_pools, "search_shortvideo"))
        with self.assertRaises(account_pools.AccessFailure) as ctx:
            account_pools.bounded("search", ["tiktok", "english"])
        self.assertEqual(ctx.exception.code, "discovery_disabled")

        calls = []
        bounded_ops = []

        def fake_api(method, path, payload=None):
            calls.append((method, path))
            if path == "/api/catalog/jobs/claim":
                return None
            if path == "/api/catalog/checks/due":
                return [{"profile_url": "https://www.tiktok.com/@demo"}]
            if path == "/api/catalog/checks":
                return {"action": "none"}
            if path == "/api/catalog/discovery":
                return [
                    {
                        "policy_id": "tiktok:vi:edu",
                        "platform": "tiktok",
                        "keywords": "english",
                        "topic_id": "education-english-learning",
                    }
                ]
            return {"ok": True}

        def fake_bounded(op, val):
            bounded_ops.append(op)
            if op == "search":
                return ["https://www.tiktok.com/@cand1"]
            return self.snapshot(["Học tiếng Anh"] * 5)

        with (
            tempfile.TemporaryDirectory() as temp,
            patch.object(account_pools, "runner_data_dir", return_value=Path(temp)),
            patch.object(account_pools, "api_request", side_effect=fake_api),
            patch.object(account_pools, "bounded", side_effect=fake_bounded),
        ):
            report = account_pools.run_cycle(max_jobs=2, maintenance=True)

        # Default paused mode: zero /discovery calls, lifecycle checks use fast collect_light.
        self.assertEqual(report["checks"], [{"action": "none"}])
        self.assertEqual(report["discovery"], [])
        self.assertEqual(bounded_ops, ["collect_light"])
        self.assertEqual(
            calls,
            [
                ("POST", "/api/catalog/jobs/claim"),
                ("GET", "/api/recommendations/taste-profile/status?user_id=default&light=1"),
                ("POST", "/api/recommendations/claim"),
                ("GET", "/api/catalog/checks/due"),
                ("POST", "/api/catalog/checks"),
                ("POST", "/api/catalog/notify"),
            ],
        )

        # Re-enabling ENABLE_ACCOUNT_DISCOVERY=1 activates dormant discovery loop cleanly.
        calls.clear()
        bounded_ops.clear()
        with (
            patch.dict("os.environ", {"ENABLE_ACCOUNT_DISCOVERY": "1"}),
            tempfile.TemporaryDirectory() as temp,
            patch.object(account_pools, "runner_data_dir", return_value=Path(temp)),
            patch.object(account_pools, "api_request", side_effect=fake_api),
            patch.object(account_pools, "bounded", side_effect=fake_bounded),
        ):
            self.assertTrue(account_pools.discovery_enabled())
            report_enabled = account_pools.run_cycle(max_jobs=1, maintenance=True)

        self.assertEqual(
            report_enabled["discovery"], [{"policy_id": "tiktok:vi:edu", "found": 1, "error": None}]
        )
        self.assertEqual(bounded_ops, ["search", "collect_light"])
        self.assertIn(("GET", "/api/catalog/discovery"), calls)
        self.assertIn(("POST", "/api/catalog/discovery/tiktok%3Avi%3Aedu"), calls)

    def test_classify_uses_llm_when_configured_and_validates_taxonomy(self):
        from unittest.mock import MagicMock

        data = {
            **self.snapshot(["Học lập trình Python và hệ thống backend"] * 3),
            "handle": "lap_trinh_vn",
            "display_name": "Học lập trình",
        }
        mock_response = MagicMock()
        mock_response.json.return_value = {
            "choices": [
                {
                    "message": {
                        "content": "```json\n"
                        + json.dumps(
                            {
                                "topics": [
                                    "technology-programming",
                                    "invalid-topic-id",
                                    "technology-data",
                                    "technology-programming",
                                ],
                                "language": ["VI", "en", "fr"],
                                "consistency_score": 92.4,
                                "post_topics": [
                                    "technology-programming",
                                    "bad-topic",
                                    "technology-programming",
                                ],
                                "creator_type": "individual",
                                "creator_gender": "male",
                                "creator_age_group": "young_adult",
                                "commercial_intent": "pure_content",
                                "audience_gender": "all",
                                "audience_age_groups": ["young_adult", "adult"],
                                "audience_confidence": "high",
                                "style_summary": "Giải thích thực tế, có sơ đồ hệ thống dễ hiểu.",
                                "audience_summary": "Dành cho sinh viên và kỹ sư phần mềm trẻ.",
                                "reasoning": (
                                    "Kênh chuyên chia sẻ kiến thức lập trình và thiết kế hệ thống."
                                ),
                            }
                        )
                        + "\n```"
                    }
                }
            ]
        }
        with (
            patch.dict(
                "os.environ",
                {
                    "LLM_BASE_URL": "https://llm.example/v1",
                    "LLM_API_KEY": "test-key",
                    "LLM_MODEL": "test-model",
                },
            ),
            patch("httpx.post", return_value=mock_response) as mocked_post,
        ):
            result = classify(data, "req-llm-1")

        mocked_post.assert_called_once()
        self.assertEqual(result["method_version"], "llm-classifier.v2")
        self.assertEqual(result["topics"], ["technology-programming", "technology-data"])
        self.assertEqual(result["language"], ["vi", "en"])
        self.assertEqual(result["consistency_score"], 92)
        self.assertEqual(result["posts"][0]["topic_id"], "technology-programming")
        self.assertIsNone(result["posts"][1]["topic_id"])
        self.assertEqual(result["creator_type"], "individual")
        self.assertEqual(result["creator_gender"], "male")
        self.assertEqual(result["audience_gender"], "all")
        self.assertEqual(result["audience_age_groups"], ["young_adult", "adult"])
        self.assertEqual(result["audience_confidence"], "high")
        self.assertIn("Giải thích thực tế", result["style_summary"])
        self.assertIn("LLM account-label assessment (test-model)", result["evidence_summary"])

    def test_classify_attaches_keyframes_and_falls_back_to_text_if_vision_rejected(self):
        from unittest.mock import MagicMock

        import httpx

        with tempfile.TemporaryDirectory() as temp:
            frame = Path(temp) / "1_f1.jpg"
            frame.write_bytes(b"\xff\xd8\xff\xe0dummyjpeg")
            data = {
                **self.snapshot(["Chia sẻ hôm nay"] * 2),
                "bio": "Tiếng Anh thực chiến cho người đi làm",
                "evidence_depth": "deep_video_sample",
                "inspected_video_count": 1,
                "sample_frame_paths": [str(frame)],
                "sample_frame_dir": temp,
            }
            data["posts"][0]["transcript_excerpt"] = "Hôm nay mình luyện phát âm tiếng Anh công sở."
            data["posts"][0]["transcript_source"] = "mlx_whisper"
            data["posts"][0]["ocr_excerpt"] = "5 mẫu câu họp tiếng Anh"
            data["posts"][0]["_sample_frames"] = ["1_f1.jpg"]

            req = httpx.Request("POST", "https://llm.example/v1/chat/completions")
            bad_vision = httpx.HTTPStatusError(
                "vision unsupported", request=req, response=httpx.Response(400, request=req)
            )
            ok_resp = MagicMock()
            ok_resp.json.return_value = {
                "choices": [
                    {
                        "message": {
                            "content": json.dumps(
                                {
                                    "topics": ["education-english-learning"],
                                    "language": ["vi", "en"],
                                    "consistency_score": 90,
                                    "post_topics": ["education-english-learning", None],
                                    "creator_type": "individual",
                                    "creator_gender": "female",
                                    "creator_age_group": "young_adult",
                                    "commercial_intent": "pure_content",
                                    "audience_gender": "all",
                                    "audience_age_groups": ["young_adult", "adult"],
                                    "audience_confidence": "high",
                                    "style_summary": "Trực quan, thực chiến công sở.",
                                    "audience_summary": (
                                        "Người đi làm 22-35 học tiếng Anh giao tiếp."
                                    ),
                                    "reasoning": (
                                        "Transcript và OCR xác nhận dạy tiếng Anh công sở."
                                    ),
                                }
                            )
                        }
                    }
                ]
            }
            with (
                patch.dict(
                    "os.environ",
                    {
                        "LLM_BASE_URL": "https://llm.example/v1",
                        "LLM_API_KEY": "test-key",
                        "LLM_MODEL": "test-model",
                    },
                ),
                patch("httpx.post", side_effect=[bad_vision, ok_resp]) as mocked_post,
            ):
                result = classify(data, "req-deep-vision-fallback")

        self.assertEqual(mocked_post.call_count, 2)
        first_user_content = mocked_post.call_args_list[0].kwargs["json"]["messages"][1]["content"]
        second_user_content = mocked_post.call_args_list[1].kwargs["json"]["messages"][1]["content"]
        self.assertIsInstance(first_user_content, list)
        self.assertTrue(any(part.get("type") == "image_url" for part in first_user_content))
        self.assertIsInstance(second_user_content, str)
        self.assertIn("Hôm nay mình luyện phát âm", second_user_content)
        self.assertIn("5 mẫu câu họp tiếng Anh", second_user_content)
        self.assertEqual(result["method_version"], "llm-deep-classifier.v2")
        self.assertEqual(result["evidence_depth"], "deep_video_sample")
        self.assertNotIn("sample_frame_paths", result)
        self.assertNotIn("sample_frame_dir", result)
        self.assertNotIn("_sample_frames", result["posts"][0])

    def test_classify_falls_back_to_rules_when_llm_fails(self):
        data = self.snapshot(["Học tiếng Anh mỗi ngày"] * 5)
        with (
            patch.dict(
                "os.environ",
                {
                    "LLM_BASE_URL": "https://llm.example/v1",
                    "LLM_API_KEY": "test-key",
                    "LLM_MODEL": "test-model",
                },
            ),
            patch("httpx.post", side_effect=RuntimeError("network down")),
            patch("feedcrawler.account_pools.detect_language", return_value="vi"),
        ):
            result = classify(data, "req-fallback-1")

        self.assertEqual(result["method_version"], "conservative-rules.v1")
        self.assertEqual(result["topics"], ["education-english-learning"])
        self.assertEqual(result["consistency_score"], 100)
        self.assertIn("LLM fallback: llm_internal_error", result["evidence_summary"])

    def test_llm_retries_timeout_and_rejects_invalid_response(self):
        from unittest.mock import MagicMock

        import httpx

        response = MagicMock()
        response.json.return_value = {"choices": [{"message": {"content": "{}"}}]}
        with (
            patch.dict(
                "os.environ",
                {
                    "LLM_BASE_URL": "https://llm.example/v1",
                    "LLM_API_KEY": "never-log-this-key",
                    "LLM_MODEL": "test-model",
                },
            ),
            patch(
                "httpx.post", side_effect=[httpx.ReadTimeout("never-log-this-key"), response]
            ) as post,
            patch("feedcrawler.account_pools.time.sleep"),
        ):
            result = classify(self.snapshot(["Python backend"] * 5), "retry")
        self.assertEqual(post.call_count, 2)
        self.assertEqual(post.call_args.kwargs["timeout"], 90)
        self.assertEqual(result["topics"], ["technology-programming"])
        self.assertIn("llm_invalid_response", result["evidence_summary"])
        self.assertNotIn("never-log-this-key", json.dumps(result))

    def test_ai_account_name_alone_is_insufficient(self):
        data = {**self.snapshot(["My breakfast"] * 5), "display_name": "AI News"}
        self.assertEqual(classify(data, "weak")["topics"], [])

    def test_ai_news_fallback_requires_caption_evidence(self):
        data = {
            **self.snapshot(["Anthropic chuyển Claude sang Rust"] * 5),
            "display_name": "AI News - Tin tức AI",
        }
        self.assertEqual(classify(data, "news")["topics"], ["technology-ai-news"])

    def test_http_auth_failure_is_not_retried_or_logged_verbatim(self):
        import httpx

        request = httpx.Request("POST", "https://llm.example/v1/chat/completions")
        response = httpx.Response(401, request=request, text="private provider error")
        error = httpx.HTTPStatusError("secret error text", request=request, response=response)
        with (
            patch.dict(
                "os.environ",
                {
                    "LLM_BASE_URL": "https://llm.example/v1",
                    "LLM_API_KEY": "test-key",
                    "LLM_MODEL": "test-model",
                },
            ),
            patch("httpx.post", side_effect=error) as post,
            self.assertLogs("feedcrawler.account_pools", level="WARNING") as logs,
        ):
            result = classify(self.snapshot(["Python backend"] * 5), "auth-error")
        post.assert_called_once()
        self.assertIn("llm_http_401", result["evidence_summary"])
        self.assertNotIn("secret error text", str(logs.output) + json.dumps(result))

    def test_invalid_timeout_falls_back_without_network_call(self):
        for timeout in ("NaN", "0", "121", "abc"):
            with (
                self.subTest(timeout=timeout),
                patch.dict(
                    "os.environ",
                    {
                        "LLM_BASE_URL": "https://llm.example/v1",
                        "LLM_API_KEY": "test-key",
                        "LLM_MODEL": "test-model",
                        "LLM_TIMEOUT_SECONDS": timeout,
                    },
                ),
                patch("httpx.post") as post,
            ):
                result = classify(self.snapshot(["Python backend"] * 5), "config-error")
                post.assert_not_called()
                self.assertIn("llm_invalid_timeout", result["evidence_summary"])

    def test_rules_use_account_name_and_hashtags_for_programming(self):
        data = {
            **self.snapshot(["#backend #coding #python"] * 5),
            "handle": "lap_trinh_vn",
            "display_name": "Học lập trình",
        }
        with patch.dict("os.environ", {"LLM_BASE_URL": "", "LLM_API_KEY": "", "LLM_MODEL": ""}):
            result = classify(data, "req-rules-programming")
        self.assertEqual(result["topics"], ["technology-programming"])

    def test_cached_assessment_is_preserved_for_idempotent_retry(self):
        from feedcrawler import account_pools

        calls = []
        snapshot = self.snapshot(["Học lập trình Python"] * 5)
        snapshot["display_name"] = "Học lập trình"

        def fake_api(method, path, payload=None):
            calls.append(path)
            if path == "/api/catalog/jobs/claim":
                return (
                    {
                        "job_id": "old-artifact-job",
                        "claim_token": "tok",
                        "source": "shared",
                        "source_url": "https://vt.tiktok.com/old",
                    }
                    if calls.count("/api/catalog/jobs/claim") == 1
                    else None
                )
            if path == "/api/catalog/assessments":
                self.assertEqual(payload["method_version"], "conservative-rules.v1")
                self.assertEqual(payload["posts"], snapshot["posts"])
                return {"review_id": "review-old"}
            return {"ok": True}

        with (
            tempfile.TemporaryDirectory() as temp,
            patch.object(account_pools, "runner_data_dir", return_value=Path(temp)),
            patch.object(account_pools, "api_request", side_effect=fake_api),
            patch.object(
                account_pools, "bounded", side_effect=AssertionError("must reuse artifact")
            ),
            patch.object(
                account_pools, "classify", side_effect=AssertionError("must preserve payload")
            ),
            patch.dict("os.environ", {"LLM_BASE_URL": "", "LLM_API_KEY": "", "LLM_MODEL": ""}),
        ):
            folder = Path(temp) / "_catalog/jobs"
            folder.mkdir(parents=True)
            import hashlib

            key = hashlib.sha256(b"old-artifact-job").hexdigest()
            (folder / f"{key}.json").write_text(
                json.dumps(
                    {
                        **snapshot,
                        "method_version": "conservative-rules.v1",
                        "posts": snapshot["posts"],
                    }
                )
            )
            report = account_pools.run_cycle(max_jobs=1, maintenance=False)

        self.assertEqual(report["jobs"][0]["status"], "completed")
        self.assertIn("/api/catalog/assessments", calls)

    def test_classify_extracts_optional_sample_post_notes_without_polluting_payload(self):
        from unittest.mock import MagicMock

        data = {
            **self.snapshot(["Bài lập trình Python", "Bài thiết kế hệ thống"]),
            "display_name": "Tech VN",
            "sample_media_posts": [
                {"post_id": "0", "reason": "newest", "media_paths": []},
                {"post_id": "1", "reason": "top_views", "media_paths": []},
            ],
        }
        data["posts"][0]["_sample_reason"] = "newest"
        data["posts"][1]["_sample_reason"] = "top_views"
        mock_response = MagicMock()
        mock_response.json.return_value = {
            "choices": [
                {
                    "message": {
                        "content": json.dumps(
                            {
                                "topics": ["technology-programming"],
                                "language": ["vi"],
                                "consistency_score": 95,
                                "post_topics": ["technology-programming", "technology-programming"],
                                "creator_type": "individual",
                                "creator_gender": "male",
                                "creator_age_group": "young_adult",
                                "commercial_intent": "pure_content",
                                "audience_gender": "all",
                                "audience_age_groups": ["young_adult"],
                                "audience_confidence": "high",
                                "style_summary": "Ngắn gọn, dễ hiểu.",
                                "audience_summary": "Dành cho dev trẻ.",
                                "sample_post_notes": {
                                    "0": "Video mới nhất thể hiện phong cách giải thích trực diện.",
                                    "1": "Bài nhiều view nhất nhờ ví dụ kiến trúc thực tế.",
                                },
                                "reasoning": "Nội dung lập trình nhất quán.",
                            }
                        )
                    }
                }
            ]
        }
        with (
            patch.dict(
                "os.environ",
                {
                    "LLM_BASE_URL": "https://llm.example/v1",
                    "LLM_API_KEY": "test-key",
                    "LLM_MODEL": "test-model",
                },
            ),
            patch("httpx.post", return_value=mock_response),
        ):
            result = classify(data, "req-notes-1")

        self.assertEqual(
            data.get("_sample_post_notes"),
            {
                "0": "Video mới nhất thể hiện phong cách giải thích trực diện.",
                "1": "Bài nhiều view nhất nhờ ví dụ kiến trúc thực tế.",
            },
        )
        self.assertNotIn("sample_post_notes", result)
        self.assertNotIn("sample_media_posts", result)
        self.assertNotIn("sample_media_dir", result)
        self.assertNotIn("_sample_reason", result["posts"][0])

    def test_run_cycle_sends_sample_posts_before_notify_and_cleans_media_dir(self):
        from feedcrawler import account_pools

        events = []
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            media_dir = base / "_catalog/sample_media/run-1"
            media_dir.mkdir(parents=True)
            vid = media_dir / "0.mp4"
            vid.write_bytes(b"fake-mp4")

            snap = {
                **self.snapshot(["Học tiếng Anh"] * 5),
                "sample_media_dir": str(media_dir),
                "sample_media_posts": [
                    {"post_id": "0", "reason": "newest", "media_paths": [str(vid)]},
                ],
                "_sample_post_notes": {"0": "Bài mẫu điển hình."},
            }

            def fake_api(method, path, payload=None):
                events.append(path)
                if path == "/api/catalog/jobs/claim":
                    if events.count("/api/catalog/jobs/claim") == 1:
                        return {
                            "job_id": "telegram:1:99:0",
                            "claim_token": "tok-99",
                            "source": "shared",
                            "source_url": "https://vt.tiktok.com/demo99",
                        }
                    return None
                if path == "/api/catalog/assessments":
                    return {"review_id": "rev-99", "review_chat_id": "77777"}
                return {"ok": True}

            def fake_send(snapshot_arg, assessment_arg, *, chat_id, sample_notes=None):
                events.append(f"send_samples:{chat_id}")
                self.assertTrue(vid.exists())
                return {"sent": 1, "failed": 0, "fallback_text": 0, "skipped": False}

            with (
                patch.object(account_pools, "runner_data_dir", return_value=base),
                patch.object(account_pools, "api_request", side_effect=fake_api),
                patch.object(account_pools, "bounded", return_value=snap),
                patch.object(account_pools, "send_account_sample_posts", side_effect=fake_send),
            ):
                report = account_pools.run_cycle(max_jobs=1, maintenance=False)

            self.assertEqual(report["jobs"][0]["status"], "completed")
            self.assertFalse(media_dir.exists())
            self.assertEqual(
                events,
                [
                    "/api/catalog/jobs/claim",
                    "/api/catalog/assessments",
                    "send_samples:77777",
                    "/api/catalog/jobs/telegram%3A1%3A99%3A0/finish",
                    "/api/catalog/notify",
                    "/api/recommendations/taste-profile/status?user_id=default&light=1",
                    "/api/recommendations/claim",
                ],
            )

    def test_classify_fails_over_to_agy_cli_on_primary_503_and_infers_language(self):
        import httpx

        from feedcrawler import account_pools

        request = httpx.Request("POST", "https://llm.example/v1/chat/completions")
        response = httpx.Response(503, request=request, text="Service Unavailable")
        http_503 = httpx.HTTPStatusError("503", request=request, response=response)

        agy_payload = {
            "topics": ["nature-outdoors"],
            "language": [],
            "consistency_score": 88,
            "post_topics": ["nature-outdoors", "nature-outdoors"],
            "creator_type": "individual",
            "creator_gender": "unknown",
            "creator_age_group": "unknown",
            "commercial_intent": "pure_content",
            "audience_gender": "all",
            "audience_age_groups": ["general"],
            "audience_confidence": "medium",
            "style_summary": "Scenic visual nature clips.",
            "audience_summary": "Broad nature and photography fans.",
            "reasoning": "Visual outdoor nature clips.",
        }
        data = {**self.snapshot(["🌙", "❄️", "🌍"]), "region": "US"}
        with (
            patch.dict(
                "os.environ",
                {
                    "LLM_BASE_URL": "https://llm.example/v1",
                    "LLM_API_KEY": "test-key",
                    "LLM_MODEL": "test-model",
                },
            ),
            patch.object(account_pools, "_PRIMARY_LLM_COOLDOWN_UNTIL", 0.0),
            patch(
                "feedcrawler.intelligence.content_assessor.agy_fallback_enabled", return_value=True
            ),
            patch("httpx.post", side_effect=http_503),
            patch("feedcrawler.account_pools.time.sleep"),
            patch.object(
                account_pools,
                "_call_agy_cli_classify_account",
                return_value=(agy_payload, "agy:gemini-4-hydrogen-low", False),
            ) as agy_mock,
        ):
            result = classify(data, "req-agy-failover")

        agy_mock.assert_called_once()
        self.assertEqual(result["topics"], ["nature-outdoors"])
        self.assertEqual(result["language"], ["en"])
        self.assertEqual(result["method_version"], "llm-classifier.v2")
        self.assertIn("agy:gemini-4-hydrogen-low", result["evidence_summary"])

    def test_shortvideo_snapshot_recovers_when_shared_video_raises_media_withheld(self):
        import asyncio
        from datetime import UTC, datetime
        from types import SimpleNamespace

        from feedcrawler import account_pools
        from feedcrawler._vendor.dtk.core.errors import MediaWithheld

        author = SimpleNamespace(
            uid="12345",
            sec_uid="sec-12345",
            unique_id="phucthichdihoc",
            nickname="Phuc",
            signature="Study tips",
            verified=False,
            avatar=None,
            stats=SimpleNamespace(
                follower_count=10000,
                total_digg=50000,
                content_count=20,
                following_count=10,
            ),
        )
        post_item = SimpleNamespace(
            content_id="7716520590621904136",
            author=author,
            description="Learning study habits",
            title="Learning study habits",
            created_at=datetime(2026, 12, 1, tzinfo=UTC),
            stats=SimpleNamespace(
                play_count=10000, digg_count=500, share_count=10, comment_count=5, collect_count=80
            ),
            kind=SimpleNamespace(value="video"),
            duration_ms=30000,
            tags=["study"],
            music=None,
            location=None,
            web_url="https://www.tiktok.com/@phucthichdihoc/video/7716520590621904136",
        )

        class FakeClient:
            def __init__(self, platform, url, args):
                self.browser = SimpleNamespace(
                    cdp=object(),
                    resolved_url="https://www.tiktok.com/@phucthichdihoc/video/7716520590621904136",
                )
                self.endpoints = SimpleNamespace(AUTHOR_PROFILE="profile", AUTHOR_POSTS="posts")
                self.parser = SimpleNamespace(parse_author=lambda payload: author)
                self.subtitle_tracks = []

            async def open(self):
                return None

            async def close(self):
                return None

            async def content(self, post_id):
                raise MediaWithheld("shop video withheld")

            async def request(self, endpoint, browser_fallback=False, **kwargs):
                return {"userInfo": {"user": {"uniqueId": "phucthichdihoc"}}}

            async def fetch_author_posts_window(self, sec_uid, **kwargs):
                return [post_item], True, False

        with (
            patch("feedcrawler.platforms.direct_api.DirectClient", FakeClient),
            patch("feedcrawler.platforms.direct_api.evaluate", return_value=""),
        ):
            snap = asyncio.run(
                account_pools.shortvideo_snapshot(
                    "https://vt.tiktok.com/ZSsodagHG", "tiktok", deep=False
                )
            )
        self.assertEqual(snap["profile_url"], "https://www.tiktok.com/@phucthichdihoc")
        self.assertEqual(snap["account_id"], "12345")
        self.assertEqual(len(snap["posts"]), 1)

    def test_busy_ml_skips_cleanup_and_enrichment_without_blocking_poll(self):
        from feedcrawler import account_pools

        with (
            tempfile.TemporaryDirectory() as tmp,
            patch.dict("os.environ", {"FEEDCONTROL_ML_LOCK_HELD": "0"}),
            patch.object(account_pools, "DEFAULT_ML_LOCK_PATH", Path(tmp) / "ml.lock") as lock,
        ):
            with account_pools.runner_lock(lock, env_held_var="FEEDCONTROL_ML_LOCK_HELD") as held:
                self.assertTrue(held)
                with patch("feedcrawler.warehouse.enrich_warehouse_videos") as enrich:
                    self.assertEqual(
                        account_pools._enrich_pool_videos(Path(tmp), ["youtube:a"]),
                        {"skipped": "ml_lock_busy"},
                    )
                    enrich.assert_not_called()
                self.assertEqual(
                    account_pools.run_pool_maintenance(self.fail), {"skipped": "ml_lock_busy"}
                )
            self.assertEqual(account_pools.run_pool_maintenance(dict, ok=True), {"ok": True})

    def test_run_cycle_scopes_promotion_enrich_to_ingested_video_keys(self):
        from feedcrawler import account_pools

        with tempfile.TemporaryDirectory() as tmp:
            data_dir = Path(tmp)
            enrich_calls: list[dict] = []

            def fake_enrich(**kwargs):
                enrich_calls.append(kwargs)
                return {"classify": {"classified": len(kwargs.get("video_keys") or [])}}

            promotion = {
                "checked": 1,
                "approved_reviews": 1,
                "ingested_videos": 2,
                "ingested_video_keys": ["tiktok:101", "tiktok:102"],
                "cleaned_reviews": 0,
                "pending_reviews": 0,
            }

            with (
                patch.object(account_pools, "runner_data_dir", return_value=data_dir),
                patch.object(account_pools, "api_request", return_value=None),
                patch.object(
                    account_pools, "reconcile_pending_review_samples", return_value=promotion
                ),
                patch.object(
                    account_pools, "sync_taste_profile_if_needed", return_value={"rebuilt": False}
                ),
                patch.object(account_pools, "process_recommendation_requests", return_value=[]),
                patch.object(account_pools, "DEFAULT_ML_LOCK_PATH", data_dir / "ml.lock"),
                patch("feedcrawler.warehouse.enrich_warehouse_videos", side_effect=fake_enrich),
            ):
                report_instant = account_pools.run_cycle(
                    max_jobs=0,
                    maintenance=False,
                    include_scheduled_discovery=False,
                )
                report_daily = account_pools.run_cycle(
                    max_jobs=0,
                    maintenance=False,
                    include_scheduled_discovery=False,
                    auto_enrich_backfill=False,
                )

        self.assertEqual(len(enrich_calls), 1)
        self.assertEqual(enrich_calls[0]["video_keys"], ["tiktok:101", "tiktok:102"])
        self.assertEqual(report_instant["warehouse_enrichment"]["classify"]["classified"], 2)
        self.assertNotIn("warehouse_enrichment", report_daily)
