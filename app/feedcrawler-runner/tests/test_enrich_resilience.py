from __future__ import annotations

import asyncio
import base64
import json
import logging
import os
import shutil
import subprocess
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock

import httpx

import run_daily
from feedcrawler.delivery import (
    _needs_telegram_photo_transcode,
    convert_image_for_telegram,
    send_post_with_pyrogram,
)
from feedcrawler.intelligence.content_assessor import (
    _ACTIVE_LLM_GATE,
    _AdaptiveLLMGate,
    _downsample_frames,
    _extract_agy_response_text,
    _extract_http_error_detail,
    _parse_retry_after,
    _sanitized_agy_env,
    _TransientLLMError,
    assess_warehouse_videos_v3,
    call_agy_cli_assess_v3,
    default_llm_assess_v3,
)
from feedcrawler.warehouse import connect_db, ingest_post, init_warehouse


def _make_response(
    status_code: int,
    payload: dict | str,
    *,
    headers: dict[str, str] | None = None,
) -> httpx.Response:
    req = httpx.Request("POST", "https://api.example.test/v1/chat/completions")
    if isinstance(payload, dict):
        return httpx.Response(status_code, json=payload, headers=headers, request=req)
    return httpx.Response(status_code, text=payload, headers=headers, request=req)


def _ok_v3_payload() -> dict:
    return {
        "audio_type": "speech",
        "content_format": "talking_head",
        "topics": ["technology-ai-tools"],
        "format_tags": ["explainer"],
        "languages": ["en"],
        "instruction_language": "en",
        "target_language": None,
        "on_screen_languages": [],
        "summary": "Clear AI workflow demo.",
        "visual_observation": "Speaker explaining on screen.",
        "content_structure": {"hook": "H", "development": "D", "close": "C"},
        "dimensions": {
            "substance_depth": 16,
            "clarity_structure": 16,
            "actionable_value": 16,
            "delivery_craft": 15,
            "audio_quality": 15,
        },
        "dimension_evidence": {
            "substance_depth": "Good depth.",
            "clarity_structure": "Clear flow.",
            "actionable_value": "Actionable.",
            "delivery_craft": "Crisp visuals.",
            "audio_quality": "Clean voice.",
        },
        "unassessable_dimensions": [],
        "confidence": "high",
        "cautions": [],
        "reasoning": "Solid explainer.",
    }


def _ok_chat_response() -> httpx.Response:
    return _make_response(
        200,
        {"choices": [{"message": {"content": json.dumps(_ok_v3_payload())}}]},
    )


class AdaptiveLLMGateTest(unittest.TestCase):
    def test_shared_cooldown_no_double_escalation_and_half_open_probe(self):
        clock = [100.0]
        sleeps: list[float] = []

        def fake_monotonic() -> float:
            return clock[0]

        def fake_sleep(sec: float) -> None:
            sleeps.append(sec)
            clock[0] += sec

        gate = _AdaptiveLLMGate(
            min_interval_sec=0.5,
            base_cooldown_sec=10.0,
            max_cooldown_sec=60.0,
            sleep_fn=fake_sleep,
            monotonic_fn=fake_monotonic,
            jitter_fn=lambda _a, _b: 1.0,
        )

        # First congestion opens 10s cooldown
        d1 = gate.record_congestion()
        self.assertAlmostEqual(d1, 10.0, places=2)
        # Same-wave second failure does NOT double-escalate while cooldown is active
        d2 = gate.record_congestion()
        self.assertAlmostEqual(d2, 10.0, places=2)

        # Acquiring slot sleeps out the cooldown and enters half-open probe
        is_probe = gate.acquire_slot()
        self.assertTrue(is_probe)
        self.assertEqual(clock[0], 110.0)

        # Probe fails -> escalates to 20s
        d3 = gate.record_congestion(is_probe=True)
        self.assertAlmostEqual(d3, 20.0, places=2)

        # Next probe succeeds -> resets gate to healthy
        is_probe2 = gate.acquire_slot()
        self.assertTrue(is_probe2)
        self.assertEqual(clock[0], 130.0)
        gate.record_success(is_probe=True)

        # Subsequent call is normal (not probe)
        is_probe3 = gate.acquire_slot()
        self.assertFalse(is_probe3)

    def test_second_thread_waits_while_half_open_probe_is_in_flight(self):
        gate = _AdaptiveLLMGate(
            min_interval_sec=0.01,
            base_cooldown_sec=0.05,
            max_cooldown_sec=1.0,
            jitter_fn=lambda _a, _b: 1.0,
        )
        gate.record_congestion()
        probe_started = threading.Event()
        release_probe = threading.Event()
        second_acquired = threading.Event()
        results: list[tuple[str, bool]] = []

        def worker1():
            is_p = gate.acquire_slot()
            results.append(("w1", is_p))
            probe_started.set()
            release_probe.wait(timeout=2.0)
            gate.record_success(is_probe=is_p)

        def worker2():
            probe_started.wait(timeout=2.0)
            is_p = gate.acquire_slot()
            results.append(("w2", is_p))
            second_acquired.set()

        t1 = threading.Thread(target=worker1)
        t2 = threading.Thread(target=worker2)
        t1.start()
        t2.start()

        self.assertTrue(probe_started.wait(timeout=2.0))
        # While worker1 holds the probe, worker2 must not have acquired a slot yet
        self.assertFalse(second_acquired.wait(timeout=0.08))
        release_probe.set()
        t1.join(timeout=2.0)
        t2.join(timeout=2.0)
        self.assertTrue(second_acquired.is_set())
        self.assertEqual(results, [("w1", True), ("w2", False)])


class DefaultLLMAssessV3ResilienceTest(unittest.TestCase):
    def setUp(self):
        self.manifest = {
            "video_key": "douyin:12345",
            "platform": "douyin",
            "title": "Test clip",
            "source_status": "complete",
            "audio_gate_status": "transcript_ready",
            "media_probe": {"width": 720, "height": 1280, "duration_sec": 20.0},
        }
        self.taxonomy = {"technology-ai-tools": {"label": "AI tools"}}

    def _instant_gate(self) -> tuple[_AdaptiveLLMGate, list[float]]:
        clock = [0.0]
        sleeps: list[float] = []

        def _sleep(sec: float) -> None:
            sleeps.append(sec)
            clock[0] += sec

        gate = _AdaptiveLLMGate(
            min_interval_sec=0.0,
            base_cooldown_sec=5.0,
            max_cooldown_sec=60.0,
            sleep_fn=_sleep,
            monotonic_fn=lambda: clock[0],
            jitter_fn=lambda _a, _b: 1.0,
        )
        return gate, sleeps

    def test_retries_503_with_retry_after_and_cloudflare_520_524(self):
        gate, sleeps = self._instant_gate()
        responses = [
            _make_response(
                503,
                {"error": {"code": "overloaded", "message": "upstream busy"}},
                headers={"Retry-After": "12"},
            ),
            _make_response(520, "Cloudflare 520"),
            _make_response(524, "Cloudflare timeout"),
            _ok_chat_response(),
        ]
        env = {
            "LLM_BASE_URL": "https://api.example.test/v1",
            "LLM_API_KEY": "test-secret-key",
            "LLM_MODEL": "primary-model",
            "LLM_MAX_RETRIES": "6",
        }
        tok = _ACTIVE_LLM_GATE.set(gate)
        try:
            with (
                mock.patch.dict(os.environ, env, clear=False),
                mock.patch(
                    "feedcrawler.intelligence.content_assessor._post_chat_completions",
                    side_effect=responses,
                ) as mocked_post,
            ):
                parsed = default_llm_assess_v3(self.manifest, "Hello world", [], self.taxonomy)
        finally:
            _ACTIVE_LLM_GATE.reset(tok)

        self.assertEqual(mocked_post.call_count, 4)
        self.assertEqual(parsed["_meta"]["model"], "primary-model")
        self.assertGreaterEqual(sleeps[0], 12.0)

    def test_downsteps_vision_frames_on_write_timeout(self):
        gate, _ = self._instant_gate()
        seen_image_counts: list[int] = []

        def fake_post(url, *, headers, payload, timeout):
            user_content = payload["messages"][1]["content"]
            img_cnt = sum(
                1 for p in user_content if isinstance(p, dict) and p.get("type") == "image_url"
            )
            seen_image_counts.append(img_cnt)
            if len(seen_image_counts) == 1:
                raise httpx.WriteTimeout("write timed out")
            return _ok_chat_response()

        with tempfile.TemporaryDirectory() as tmp:
            frames = []
            for idx in range(8):
                fp = Path(tmp) / f"f{idx:02d}.jpg"
                fp.write_bytes(b"\xff\xd8\xff\xe0" + b"0" * 64)
                frames.append(fp)

            env = {
                "LLM_BASE_URL": "https://api.example.test/v1",
                "LLM_API_KEY": "test-secret-key",
                "LLM_MODEL": "primary-model",
                "LLM_VIDEO_DISABLE_VISION": "",
            }
            tok = _ACTIVE_LLM_GATE.set(gate)
            try:
                with (
                    mock.patch.dict(os.environ, env, clear=False),
                    mock.patch(
                        "feedcrawler.intelligence.content_assessor._post_chat_completions",
                        side_effect=fake_post,
                    ),
                ):
                    parsed = default_llm_assess_v3(self.manifest, "Hello", frames, self.taxonomy)
            finally:
                _ACTIVE_LLM_GATE.reset(tok)

        self.assertEqual(seen_image_counts, [8, 4])
        self.assertEqual(parsed["_meta"]["vision_frame_count"], 4)

    def test_falls_back_to_secondary_model_after_primary_exhausts_503(self):
        gate, _ = self._instant_gate()
        called_models: list[str] = []

        def fake_post(url, *, headers, payload, timeout):
            model = payload["model"]
            called_models.append(model)
            if model == "primary-model":
                return _make_response(503, {"error": {"message": "no channel"}})
            return _ok_chat_response()

        env = {
            "LLM_BASE_URL": "https://api.example.test/v1",
            "LLM_API_KEY": "test-secret-key",
            "LLM_MODEL": "primary-model",
            "LLM_VIDEO_FALLBACK_MODELS": "backup-model",
            "LLM_MAX_RETRIES": "2",
        }
        tok = _ACTIVE_LLM_GATE.set(gate)
        try:
            with (
                mock.patch.dict(os.environ, env, clear=False),
                mock.patch(
                    "feedcrawler.intelligence.content_assessor._post_chat_completions",
                    side_effect=fake_post,
                ),
            ):
                parsed = default_llm_assess_v3(self.manifest, "Hello", [], self.taxonomy)
        finally:
            _ACTIVE_LLM_GATE.reset(tok)

        self.assertEqual(called_models, ["primary-model", "primary-model", "backup-model"])
        self.assertEqual(parsed["_meta"]["model"], "backup-model")

    def test_non_retryable_401_fails_fast_with_sanitized_detail(self):
        gate, _ = self._instant_gate()
        resp_401 = _make_response(
            401, {"error": {"code": "invalid_api_key", "message": "Unauthorized"}}
        )
        env = {
            "LLM_BASE_URL": "https://api.example.test/v1",
            "LLM_API_KEY": "super-secret-do-not-leak",
            "LLM_MODEL": "primary-model",
            "LLM_MAX_RETRIES": "5",
        }
        tok = _ACTIVE_LLM_GATE.set(gate)
        try:
            with (
                mock.patch.dict(os.environ, env, clear=False),
                mock.patch(
                    "feedcrawler.intelligence.content_assessor._post_chat_completions",
                    return_value=resp_401,
                ) as mocked_post,
            ):
                with self.assertRaises(RuntimeError) as ctx:
                    default_llm_assess_v3(self.manifest, "Hello", [], self.taxonomy)
        finally:
            _ACTIVE_LLM_GATE.reset(tok)

        self.assertEqual(mocked_post.call_count, 1)
        self.assertIn("HTTP 401", str(ctx.exception))
        self.assertIn("invalid_api_key", str(ctx.exception))
        self.assertNotIn("super-secret-do-not-leak", str(ctx.exception))

    def test_batch_sequential_recovery_pass_recovers_transient_errors(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = init_warehouse(warehouse_dir=Path(tmp) / "wh")
            # Ingest 2 minimal posts with script.txt so they are transcript_ready
            for pid in ("1001", "1002"):
                stage = Path(tmp) / f"stage_{pid}"
                stage.mkdir()
                media = stage / "slide.jpg"
                media.write_bytes(b"\xff\xd8\xff\xe0" + b"x" * 32)
                ingest_post(
                    warehouse_dir=root,
                    platform="tiktok",
                    post_id=pid,
                    media_files=[media],
                    staging_dir=stage,
                    extract_audio=False,
                )
                bdir = root / "videos" / "tiktok" / pid
                (bdir / "transcripts").mkdir(parents=True, exist_ok=True)
                (bdir / "transcripts" / "script.txt").write_text(
                    "Helpful lesson.", encoding="utf-8"
                )
                with connect_db(root) as conn:
                    conn.execute(
                        "UPDATE videos SET audio_gate_status='transcript_ready', has_transcript=1 "
                        "WHERE video_key=?",
                        (f"tiktok:{pid}",),
                    )
                    conn.commit()
                mf_path = bdir / "manifest.json"
                mf = json.loads(mf_path.read_text(encoding="utf-8"))
                mf["audio_gate_status"] = "transcript_ready"
                mf_path.write_text(json.dumps(mf), encoding="utf-8")

            attempts: dict[str, int] = {}

            def flaky_classify(manifest, script_text, frames, taxonomy, ocr_text=""):
                vk = manifest["video_key"]
                attempts[vk] = attempts.get(vk, 0) + 1
                if vk == "tiktok:1002" and attempts[vk] == 1:
                    raise _TransientLLMError("HTTP 503 (overloaded)")
                return _ok_v3_payload()

            gate, _ = self._instant_gate()
            stats = assess_warehouse_videos_v3(
                warehouse_dir=root,
                scope="all",
                concurrency=2,
                extract_frames=False,
                enable_ocr=False,
                classify_fn=flaky_classify,
                recovery_passes=2,
                llm_gate=gate,
            )

        self.assertEqual(stats["selected"], 2)
        self.assertEqual(stats["classified"], 2)
        self.assertEqual(stats["recovered"], 1)
        self.assertEqual(stats["failed"], [])
        self.assertEqual(attempts, {"tiktok:1001": 1, "tiktok:1002": 2})

    def test_helper_parsers(self):
        self.assertEqual(_parse_retry_after("15"), 15.0)
        self.assertIsNone(_parse_retry_after("not-a-date"))
        self.assertEqual(len(_downsample_frames([Path(f"f{i}.jpg") for i in range(8)], 4)), 4)
        req = httpx.Request("POST", "https://api.example.test/v1/chat/completions")
        exc = httpx.HTTPStatusError(
            "503",
            request=req,
            response=httpx.Response(503, json={"error": {"message": "capacity full"}}, request=req),
        )
        self.assertIn("capacity full", _extract_http_error_detail(exc))


WEBP_1X1 = base64.b64decode("UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=")


class DeliveryWebPTranscodeTest(unittest.TestCase):
    def test_webp_converted_to_jpeg_in_temp_dir_preserving_original(self):
        ffmpeg = shutil.which("ffmpeg")
        if not ffmpeg:
            self.skipTest("ffmpeg unavailable")
        with tempfile.TemporaryDirectory() as tmp:
            src_webp = Path(tmp) / "image-01.webp"
            src_webp.write_bytes(WEBP_1X1)
            self.assertTrue(_needs_telegram_photo_transcode(src_webp))

            out_dir = Path(tmp) / "converted"
            converted = convert_image_for_telegram(src_webp, out_dir, index=0)
            self.assertEqual(converted.suffix.lower(), ".jpg")
            self.assertTrue(converted.is_file())
            self.assertTrue(converted.read_bytes().startswith(b"\xff\xd8\xff"))
            # Original WebP file stays intact for lossless Warehouse retention
            self.assertTrue(src_webp.is_file())
            self.assertTrue(src_webp.read_bytes().startswith(b"RIFF"))

            # Misnamed .jpg containing WebP bytes is also detected & converted
            misnamed = Path(tmp) / "fake.jpg"
            misnamed.write_bytes(WEBP_1X1)
            self.assertTrue(_needs_telegram_photo_transcode(misnamed))
            converted2 = convert_image_for_telegram(misnamed, out_dir, index=1)
            self.assertTrue(converted2.read_bytes().startswith(b"\xff\xd8\xff"))

            # Genuine JPEG is passed through unchanged without creating a copy
            self.assertFalse(_needs_telegram_photo_transcode(converted))
            passthrough = convert_image_for_telegram(converted, out_dir, index=2)
            self.assertEqual(passthrough, converted)

    def test_send_post_with_pyrogram_sends_converted_jpegs_without_mutating_item(self):
        ffmpeg = shutil.which("ffmpeg")
        if not ffmpeg:
            self.skipTest("ffmpeg unavailable")
        with tempfile.TemporaryDirectory() as tmp:
            webp_paths = []
            for idx in (1, 2):
                p = Path(tmp) / f"image-0{idx}.webp"
                p.write_bytes(WEBP_1X1)
                webp_paths.append(str(p))

            sent_batches: list[list[Path]] = []

            async def fake_send_group(client, chat_id, thread_id, paths, caption):
                sent_batches.append(list(paths))
                # Verify converted files exist and are valid JPEGs at upload time
                for p in paths:
                    self.assertEqual(p.suffix.lower(), ".jpg")
                    self.assertTrue(p.read_bytes().startswith(b"\xff\xd8\xff"))
                return [type("Msg", (), {"id": 901})(), type("Msg", (), {"id": 902})()]

            item = {
                "video_id": "douyin:77001",
                "thread_id": 42,
                "title": "Album test",
                "media_paths": list(webp_paths),
            }
            with (
                mock.patch.dict(os.environ, {"GROUP_CHAT_ID": "-100123456"}, clear=False),
                mock.patch(
                    "feedcrawler.delivery.pyrogram_send_media_group_with_retry",
                    side_effect=fake_send_group,
                ),
            ):
                ids = asyncio.run(send_post_with_pyrogram(object(), item))

            self.assertEqual(ids, [901, 902])
            self.assertEqual(len(sent_batches), 1)
            # Item media_paths still point to original .webp files for warehouse retention
            self.assertEqual(item["media_paths"], webp_paths)
            # Temporary converted files are cleaned up after sending
            for p in sent_batches[0]:
                self.assertFalse(p.exists())


class RunDailyOrchestrationTest(unittest.TestCase):
    def test_metrics_refresh_skips_redundant_rescore_when_enrich_enabled(self):
        logger = logging.getLogger("test.run_daily")
        with (
            mock.patch.dict(
                os.environ,
                {"DAILY_RUN_METRICS_REFRESH": "1", "DAILY_RUN_WAREHOUSE_ENRICH": "1"},
                clear=False,
            ),
            mock.patch.object(
                run_daily.metrics_refresh,
                "refresh_warehouse_metrics",
                return_value={"selected": 10, "updated": 8, "skipped_cooldown": 0, "failed": []},
            ) as mocked_refresh,
        ):
            run_daily.run_morning_metrics_refresh(logger)
        mocked_refresh.assert_called_once()
        self.assertFalse(mocked_refresh.call_args.kwargs["rescore"])

    def test_metrics_refresh_keeps_rescore_when_enrich_disabled(self):
        logger = logging.getLogger("test.run_daily")
        with (
            mock.patch.dict(
                os.environ,
                {"DAILY_RUN_METRICS_REFRESH": "1", "DAILY_RUN_WAREHOUSE_ENRICH": "0"},
                clear=False,
            ),
            mock.patch.object(
                run_daily.metrics_refresh,
                "refresh_warehouse_metrics",
                return_value={"selected": 10, "updated": 8, "skipped_cooldown": 0, "failed": []},
            ) as mocked_refresh,
        ):
            run_daily.run_morning_metrics_refresh(logger)
        mocked_refresh.assert_called_once()
        self.assertTrue(mocked_refresh.call_args.kwargs["rescore"])

    def test_notify_enrich_failures_alerts_only_when_failed_and_redacts_secrets(self):
        sent_requests = []

        class _FakeResp:
            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

        def fake_urlopen(req, timeout=15):
            sent_requests.append((req.full_url, json.loads(req.data.decode("utf-8"))))
            return _FakeResp()

        env = {"BOT_TOKEN": "123:secret", "ADMIN_USER_ID": "99999"}
        with mock.patch.dict(os.environ, env, clear=False):
            # Clean summary -> no alert
            ok_sent = run_daily.notify_enrich_failures(
                {
                    "transcribe": {"failed": []},
                    "classify": {"selected": 5, "classified": 5, "failed": []},
                },
                urlopen_fn=fake_urlopen,
            )
            self.assertFalse(ok_sent)
            self.assertEqual(sent_requests, [])

            # Failed summary -> sends concise admin alert
            fail_sent = run_daily.notify_enrich_failures(
                {
                    "transcribe": {"failed": []},
                    "classify": {
                        "selected": 5,
                        "classified": 4,
                        "recovered": 1,
                        "failed": [{"video_key": "tiktok:1", "error": "HTTP 503 (busy)"}],
                    },
                },
                urlopen_fn=fake_urlopen,
            )
            self.assertTrue(fail_sent)
            self.assertEqual(len(sent_requests), 1)
            _url, body = sent_requests[0]
            self.assertEqual(body["chat_id"], "99999")
            self.assertIn("1/5", body["text"])
            self.assertIn("HTTP 503", body["text"])


class AgyCliFailoverTest(unittest.TestCase):
    def setUp(self):
        self.manifest = {
            "video_key": "douyin:99001",
            "platform": "douyin",
            "title": "AGY fallback test",
            "source_status": "complete",
            "audio_gate_status": "transcript_ready",
            "media_probe": {"width": 720, "height": 1280, "duration_sec": 18.0},
        }
        self.taxonomy = {"technology-ai-tools": {"label": "AI tools"}}

    def _instant_gate(self) -> tuple[_AdaptiveLLMGate, list[float]]:
        clock = [100.0]

        def _sleep(sec: float) -> None:
            clock[0] += sec

        gate = _AdaptiveLLMGate(
            min_interval_sec=0.0,
            base_cooldown_sec=30.0,
            max_cooldown_sec=180.0,
            sleep_fn=_sleep,
            monotonic_fn=lambda: clock[0],
            jitter_fn=lambda _a, _b: 1.0,
        )
        return gate, clock

    def test_sanitized_agy_env_strips_runner_secrets(self):
        with mock.patch.dict(
            os.environ,
            {
                "LLM_API_KEY": "secret-llm-key",
                "BOT_TOKEN": "secret-bot-token",
                "INTERNAL_API_SECRET": "secret-internal",
                "HOME": "/tmp/fakehome",
            },
            clear=False,
        ):
            env = _sanitized_agy_env()
        self.assertNotIn("LLM_API_KEY", env)
        self.assertNotIn("BOT_TOKEN", env)
        self.assertNotIn("INTERNAL_API_SECRET", env)
        self.assertIn("/.local/bin", env["PATH"])

    def test_call_agy_cli_copies_frames_into_isolated_sandbox_and_parses_json(self):
        captured: dict = {}

        def fake_run(cmd, *, cwd, env, timeout):
            captured["cmd"] = cmd
            captured["cwd"] = cwd
            captured["env"] = env
            # Frames must exist inside the isolated temp cwd during execution
            captured["files"] = sorted(p.name for p in Path(cwd).iterdir())
            envelope = {
                "conversation_id": "conv-1",
                "status": "SUCCESS",
                "response": json.dumps(_ok_v3_payload()),
            }
            return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps(envelope), stderr="")

        with tempfile.TemporaryDirectory() as tmp:
            f1 = Path(tmp) / "f01.jpg"
            f2 = Path(tmp) / "f02.jpg"
            f1.write_bytes(b"\xff\xd8\xff\xe0" + b"a" * 32)
            f2.write_bytes(b"\xff\xd8\xff\xe0" + b"b" * 32)

            with (
                mock.patch.dict(
                    os.environ,
                    {
                        "LLM_API_KEY": "do-not-pass-to-agy",
                        "LLM_AGY_MODEL": "gemini-4-hydrogen-low",
                    },
                    clear=False,
                ),
                mock.patch(
                    "feedcrawler.intelligence.content_assessor.resolve_agy_cli_bin",
                    return_value="/usr/local/bin/agy",
                ),
                mock.patch(
                    "feedcrawler.intelligence.content_assessor._run_agy_cli_subprocess",
                    side_effect=fake_run,
                ),
            ):
                parsed = call_agy_cli_assess_v3(
                    self.manifest, "Sample script", [f1, f2], self.taxonomy
                )

        self.assertEqual(parsed["_meta"]["provider"], "agy_cli")
        self.assertEqual(parsed["_meta"]["model"], "agy:gemini-4-hydrogen-low")
        self.assertTrue(parsed["_meta"]["used_vision"])
        self.assertEqual(parsed["_meta"]["vision_frame_count"], 2)
        self.assertEqual(captured["files"], ["frame_01.jpg", "frame_02.jpg"])
        self.assertIn("--sandbox", captured["cmd"])
        self.assertIn("--disable-slash-commands", captured["cmd"])
        self.assertNotIn("LLM_API_KEY", captured["env"])
        # Isolated temp directory is cleaned up after call
        self.assertFalse(Path(captured["cwd"]).exists())

    def test_primary_503_fails_over_immediately_defers_during_cooldown_and_probes_back(self):
        gate, clock = self._instant_gate()
        http_calls: list[str] = []
        agy_calls: list[str] = []

        def fake_http(url, *, headers, payload, timeout):
            http_calls.append(payload["model"])
            # Call 1 fails 503 (triggers cooldown); Call 2 (half-open probe after cooldown) recovers
            if len(http_calls) == 1:
                return _make_response(503, {"error": {"message": "upstream overloaded"}})
            return _ok_chat_response()

        def fake_agy(manifest, script_text, frames, taxonomy, ocr_text="", *, use_images=True):
            agy_calls.append(str(manifest.get("video_key")))
            out = _ok_v3_payload()
            out["_meta"] = {"model": "agy:gemini-4-hydrogen-low", "provider": "agy_cli"}
            return out

        env = {
            "LLM_BASE_URL": "https://api.example.test/v1",
            "LLM_API_KEY": "test-key",
            "LLM_MODEL": "primary-model",
            "LLM_AGY_FALLBACK": "1",
        }
        tok = _ACTIVE_LLM_GATE.set(gate)
        try:
            with (
                mock.patch.dict(os.environ, env, clear=False),
                mock.patch(
                    "feedcrawler.intelligence.content_assessor.resolve_agy_cli_bin",
                    return_value="/usr/local/bin/agy",
                ),
                mock.patch(
                    "feedcrawler.intelligence.content_assessor._post_chat_completions",
                    side_effect=fake_http,
                ),
                mock.patch(
                    "feedcrawler.intelligence.content_assessor.call_agy_cli_assess_v3",
                    side_effect=fake_agy,
                ),
            ):
                # Video 1: primary 503 -> immediate failover to agy CLI, cooldown opens (30s)
                r1 = default_llm_assess_v3(self.manifest, "Hi 1", [], self.taxonomy)
                self.assertEqual(r1["_meta"]["provider"], "agy_cli")
                self.assertEqual(len(http_calls), 1)
                self.assertEqual(len(agy_calls), 1)

                # Video 2 (5s later, still inside 30s cooldown): skips HTTP completely, uses agy CLI
                clock[0] += 5.0
                r2 = default_llm_assess_v3(self.manifest, "Hi 2", [], self.taxonomy)
                self.assertEqual(r2["_meta"]["provider"], "agy_cli")
                self.assertEqual(len(http_calls), 1)
                self.assertEqual(len(agy_calls), 2)

                # Video 3 (35s later): cooldown expired -> half-open probe succeeds & switches back!
                clock[0] += 35.0
                r3 = default_llm_assess_v3(self.manifest, "Hi 3", [], self.taxonomy)
                self.assertEqual(r3["_meta"]["provider"], "http_llm")
                self.assertEqual(len(http_calls), 2)
                self.assertEqual(len(agy_calls), 2)
        finally:
            _ACTIVE_LLM_GATE.reset(tok)

    def test_extract_agy_response_text_handles_prefix_logs_and_error_status(self):
        raw = 'some warning line\n{"status":"SUCCESS","response":"{\\"ok\\":true}"}\n'
        self.assertEqual(_extract_agy_response_text(raw), '{"ok":true}')
        with self.assertRaises(_TransientLLMError):
            _extract_agy_response_text('{"status":"FAILED","error":"quota"}')


if __name__ == "__main__":
    unittest.main()
