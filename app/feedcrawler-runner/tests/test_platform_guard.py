import json
import os
import subprocess
import tempfile
import unittest
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from feedcrawler import account_pools, manage_crawl, platform_guard, sync_cloud
from feedcrawler._vendor.dtk.transport.base import RawResponse
from feedcrawler.platforms import direct_api as api


class PlatformGuardUnitTests(unittest.TestCase):
    def test_detect_waf_challenge_html_ignores_hydrated_pages(self):
        waf_html = (
            '<!DOCTYPE html><html><head><script id="slardar-config">'
            '{"slardarClient":"SlardarWAF"}</script></head>'
            '<body>Please wait...<p id="wci" class="_wafchallengeid"></p></body></html>'
        )
        hydrated_html = (
            '<html><head><script id="slardar-config">{"slardarClient":"SlardarWAF"}</script>'
            '<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__">{}</script></head></html>'
        )
        self.assertTrue(platform_guard.detect_waf_challenge_html(waf_html))
        self.assertFalse(platform_guard.detect_waf_challenge_html(hydrated_html))
        self.assertFalse(platform_guard.detect_waf_challenge_html("<html></html>"))

    def test_sanitize_stderr_excerpt_redacts_urls_and_secrets(self):
        raw = (
            "DevTools listening on ws://127.0.0.1:9222/devtools/browser/abc\n"
            "Created TensorFlow Lite XNNPACK delegate for CPU.\n"
            "TikTok WAF challenge detected (host=www.tiktok.com, has_device_id=False)\n"
            "failed GET https://www.tiktok.com/@a?msToken=secret123 "
            "cookie=abc123 tt_chain_token=xyz\n"
        )
        excerpt = platform_guard.sanitize_stderr_excerpt(raw)
        self.assertIn("TikTok WAF challenge detected", excerpt)
        self.assertIn("[redacted-url]", excerpt)
        self.assertIn("cookie=[redacted]", excerpt)
        self.assertIn("tt_chain_token=[redacted]", excerpt)
        self.assertNotIn("secret123", excerpt)
        self.assertNotIn("abc123", excerpt)
        self.assertNotIn("xyz", excerpt)
        self.assertNotIn("DevTools listening", excerpt)

    def test_cooldown_trips_after_threshold_or_immediately_on_waf_and_clears_on_success(self):
        base_time = datetime(2026, 12, 5, 8, 0, 0, tzinfo=UTC)
        with tempfile.TemporaryDirectory() as temp:
            r1 = platform_guard.record_platform_risk_failure(
                "tiktok",
                "tiktok_profile_requires_login_or_verification",
                data_dir=temp,
                threshold=3,
                cooldown_seconds=3600,
                now=base_time,
            )
            self.assertFalse(r1["tripped"])
            self.assertFalse(platform_guard.is_platform_in_cooldown("tiktok", temp, now=base_time))

            r2 = platform_guard.record_platform_risk_failure(
                "tiktok",
                "tiktok_profile_requires_login_or_verification",
                data_dir=temp,
                threshold=3,
                cooldown_seconds=3600,
                now=base_time + timedelta(seconds=10),
            )
            self.assertFalse(r2["tripped"])

            r3 = platform_guard.record_platform_risk_failure(
                "tiktok",
                "tiktok_profile_requires_login_or_verification",
                data_dir=temp,
                threshold=3,
                cooldown_seconds=3600,
                now=base_time + timedelta(seconds=20),
            )
            self.assertTrue(r3["tripped"])
            self.assertTrue(r3["newly_tripped"])
            self.assertTrue(
                platform_guard.is_platform_in_cooldown(
                    "tiktok", temp, now=base_time + timedelta(minutes=30)
                )
            )
            self.assertFalse(
                platform_guard.is_platform_in_cooldown(
                    "tiktok", temp, now=base_time + timedelta(hours=2)
                )
            )

            cleared = platform_guard.record_platform_success(
                "tiktok", data_dir=temp, now=base_time + timedelta(minutes=1)
            )
            self.assertTrue(cleared)
            self.assertFalse(
                platform_guard.is_platform_in_cooldown(
                    "tiktok", temp, now=base_time + timedelta(minutes=2)
                )
            )

            waf = platform_guard.record_platform_risk_failure(
                "tiktok",
                "tiktok_waf_challenge_required",
                data_dir=temp,
                threshold=3,
                cooldown_seconds=3600,
                now=base_time + timedelta(minutes=5),
            )
            self.assertTrue(waf["tripped"])
            self.assertTrue(waf["newly_tripped"])

    def test_notify_platform_cooldown_deduplicates_per_window(self):
        base_time = datetime(2026, 12, 5, 8, 0, 0, tzinfo=UTC)
        sent = []

        class FakeResp:
            status = 200

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

        def fake_urlopen(req, timeout=15):
            sent.append(req.full_url)
            return FakeResp()

        with (
            tempfile.TemporaryDirectory() as temp,
            mock.patch.dict(
                os.environ, {"BOT_TOKEN": "test-bot", "ADMIN_USER_ID": "12345"}, clear=False
            ),
        ):
            guard = platform_guard.record_platform_risk_failure(
                "tiktok",
                "tiktok_waf_challenge_required",
                data_dir=temp,
                cooldown_seconds=3600,
                now=base_time,
            )
            ok1 = platform_guard.notify_platform_cooldown(
                "tiktok",
                guard["reason"],
                guard["cooldown_until"],
                data_dir=temp,
                now=base_time,
                urlopen_fn=fake_urlopen,
            )
            ok2 = platform_guard.notify_platform_cooldown(
                "tiktok",
                guard["reason"],
                guard["cooldown_until"],
                data_dir=temp,
                now=base_time + timedelta(minutes=5),
                urlopen_fn=fake_urlopen,
            )
            self.assertTrue(ok1)
            self.assertFalse(ok2)
            self.assertEqual(len(sent), 1)

    def test_shared_chrome_session_reuses_existing_without_closing(self):
        with (
            mock.patch.object(platform_guard, "use_runtime_chrome_profile", return_value=False),
            mock.patch.object(
                platform_guard,
                "find_running_chrome_devtools",
                return_value=(9222, "ws://127.0.0.1:9222/devtools/browser/1"),
            ),
            mock.patch.object(platform_guard, "open_chrome") as open_mock,
            mock.patch.object(platform_guard, "terminate_browser_process") as close_mock,
        ):
            with platform_guard.shared_chrome_session("tiktok") as info:
                self.assertEqual(info, {"port": 9222, "reused": True, "owned": False})
            open_mock.assert_not_called()
            close_mock.assert_not_called()

    def test_shared_chrome_session_opens_and_closes_once_when_not_running(self):
        fake_proc = SimpleNamespace(poll=lambda: None)
        with (
            mock.patch.object(platform_guard, "use_runtime_chrome_profile", return_value=False),
            mock.patch.object(platform_guard, "find_running_chrome_devtools", return_value=None),
            mock.patch.object(
                platform_guard, "open_chrome", return_value=(None, fake_proc)
            ) as open_mock,
            mock.patch.object(
                platform_guard,
                "devtools_version_info",
                return_value={"webSocketDebuggerUrl": "ws://127.0.0.1:9222/devtools/browser/2"},
            ),
            mock.patch.object(platform_guard, "terminate_browser_process") as close_mock,
            mock.patch.object(platform_guard, "cleanup_runtime_profile"),
        ):
            with platform_guard.shared_chrome_session("tiktok", debug_port=9227) as info:
                self.assertTrue(info["owned"])
                self.assertFalse(info["reused"])
            open_mock.assert_called_once()
            close_mock.assert_called_once_with(fake_proc, debug_port=info["port"])

    def test_shared_chrome_session_registers_lease_and_preserves_chrome_when_other_project_active(
        self,
    ):
        fake_proc = SimpleNamespace(poll=lambda: None)
        with tempfile.TemporaryDirectory() as state_dir:
            with (
                mock.patch.dict(os.environ, {"SF_CHROME_STATE_DIR": state_dir}),
                mock.patch.object(platform_guard, "use_runtime_chrome_profile", return_value=False),
                mock.patch.object(
                    platform_guard, "find_running_chrome_devtools", return_value=None
                ),
                mock.patch.object(platform_guard, "open_chrome", return_value=(None, fake_proc)),
                mock.patch.object(
                    platform_guard,
                    "devtools_version_info",
                    return_value={"webSocketDebuggerUrl": "ws://127.0.0.1:9222/devtools/browser/3"},
                ),
                mock.patch.object(
                    platform_guard, "_has_other_process_chrome_lease", return_value=True
                ),
                mock.patch.object(platform_guard, "terminate_browser_process") as close_mock,
                mock.patch.object(platform_guard, "cleanup_runtime_profile"),
            ):
                with platform_guard.shared_chrome_session("tiktok", debug_port=9222) as info:
                    self.assertTrue(info["owned"])
                    leases = list((Path(state_dir) / "leases").glob("*/lease-fc-*.json"))
                    self.assertEqual(len(leases), 1)
                self.assertEqual(list((Path(state_dir) / "leases").glob("*/lease-fc-*.json")), [])
                close_mock.assert_not_called()

    def test_crawl_cadence_5_day_rotation_buckets_and_next_day_retry(self):
        base = datetime(2026, 12, 10, 6, 0, 0, tzinfo=UTC)
        targets = [
            {
                "profile_url": f"https://www.tiktok.com/@creator_{idx}",
                "topic_name": "T",
                "thread_id": 1,
                "platform": "tiktok",
            }
            for idx in range(25)
        ]
        with tempfile.TemporaryDirectory() as temp:
            # Across 5 consecutive days, every unseen channel is selected exactly once.
            seen_urls: list[str] = []
            day0_due: list[dict] = []
            for offset in range(5):
                due, deferred = platform_guard.select_due_crawl_targets(
                    targets, data_dir=temp, cadence_days=5, now=base + timedelta(days=offset)
                )
                self.assertEqual(len(due) + len(deferred), 25)
                if offset == 0:
                    day0_due = due
                seen_urls.extend(t["profile_url"] for t in due)
            self.assertEqual(len(seen_urls), 25)
            self.assertEqual(len(set(seen_urls)), 25)
            self.assertTrue(len(day0_due) >= 2)

            # Record one OK and one failed/cooldown target on day 0.
            ok_url = day0_due[0]["profile_url"]
            retry_url = day0_due[1]["profile_url"]
            rec_summary = platform_guard.record_crawl_cadence_results(
                [
                    {"profile_url": ok_url, "returncode": 0, "skipped_cooldown": False},
                    {"profile_url": retry_url, "returncode": 1, "skipped_cooldown": True},
                ],
                data_dir=temp,
                cadence_days=5,
                now=base,
            )
            self.assertEqual(rec_summary, {"recorded_ok": 1, "recorded_retry": 1})

            # Day +1: OK channel is deferred; failed/cooldown channel retries immediately.
            due_d1, _ = platform_guard.select_due_crawl_targets(
                targets, data_dir=temp, cadence_days=5, now=base + timedelta(days=1)
            )
            due_d1_urls = {t["profile_url"] for t in due_d1}
            self.assertNotIn(ok_url, due_d1_urls)
            self.assertIn(retry_url, due_d1_urls)

            # Day +4: OK channel still deferred; Day +5 (within 6h grace): due again.
            due_d4, _ = platform_guard.select_due_crawl_targets(
                targets, data_dir=temp, cadence_days=5, now=base + timedelta(days=4)
            )
            self.assertNotIn(ok_url, {t["profile_url"] for t in due_d4})
            due_d5, _ = platform_guard.select_due_crawl_targets(
                targets,
                data_dir=temp,
                cadence_days=5,
                now=base + timedelta(days=4, hours=19),
            )
            self.assertIn(ok_url, {t["profile_url"] for t in due_d5})

            # build_crawl_plan attaches cadence stats when apply_cadence=True.
            plan = manage_crawl.build_crawl_plan(
                {"run_id": "r1", "history_ids": [], "targets": targets},
                data_dir=temp,
                apply_cadence=True,
                cadence_days=5,
                now=base + timedelta(days=1),
            )
            self.assertTrue(plan["cadence"]["enabled"])
            self.assertEqual(plan["cadence"]["cadence_days"], 5)
            self.assertEqual(plan["cadence"]["total_active"], 25)
            self.assertEqual(plan["cadence"]["due_count"] + plan["cadence"]["deferred_count"], 25)

        with mock.patch.dict(os.environ, {"CRAWLER_ACCOUNT_CADENCE_DAYS": "14"}, clear=False):
            os.environ.pop("CRAWLER_SCAN_LIMIT", None)
            self.assertEqual(platform_guard.default_scan_limit(), 50)
        with mock.patch.dict(os.environ, {"CRAWLER_ACCOUNT_CADENCE_DAYS": "5"}, clear=False):
            os.environ.pop("CRAWLER_SCAN_LIMIT", None)
            self.assertEqual(platform_guard.default_scan_limit(), 15)
        with mock.patch.dict(os.environ, {"CRAWLER_ACCOUNT_CADENCE_DAYS": "1"}, clear=False):
            os.environ.pop("CRAWLER_SCAN_LIMIT", None)
            self.assertEqual(platform_guard.default_scan_limit(), 10)
        with mock.patch.dict(
            os.environ,
            {"CRAWLER_ACCOUNT_CADENCE_DAYS": "5", "CRAWLER_SCAN_LIMIT": "7"},
            clear=False,
        ):
            self.assertEqual(platform_guard.default_scan_limit(), 7)


class DirectApiBatchAndWafTests(unittest.IsolatedAsyncioTestCase):
    async def test_tiktok_open_distinguishes_waf_challenge_from_missing_session(self):
        waf_body = (
            b'<!DOCTYPE html><html><head><script id="slardar-config">'
            b'{"slardarClient":"SlardarWAF"}</script></head>'
            b'<body>Please wait...<p id="wci" class="_wafchallengeid"></p></body></html>'
        )
        client = api.DirectClient("tiktok", "https://vt.tiktok.com/demo", None)
        has_cookie_no_wid = api.Identity(
            "tiktok",
            api.Fingerprint(browser_family=api.BrowserFamily.CHROME, device_id=None),
            {"tt_chain_token": "valid-cookie"},
        )
        client.browser.open = mock.Mock(return_value=has_cookie_no_wid)
        client.browser.resolved_url = "https://www.tiktok.com/@demo/video/1"
        client.browser.last_html_waf_detected = True
        client.transport.request = mock.AsyncMock(
            return_value=RawResponse(status=200, body=waf_body)
        )
        try:
            with mock.patch.object(api.sys, "stderr") as fake_stderr:
                with self.assertRaisesRegex(api.CrawlError, "tiktok_waf_challenge_required"):
                    await client.open()
            written = fake_stderr.write.call_args.args[0]
            self.assertIn("TikTok WAF challenge detected", written)
            self.assertIn("has_device_id=False", written)
            self.assertIn("has_tt_chain_token=True", written)
        finally:
            await client.close()

    def test_tab_already_on_target_avoids_redundant_navigate(self):
        self.assertTrue(
            api._tab_already_on_target(
                "https://www.tiktok.com/@demo/",
                "https://www.tiktok.com/@demo",
                "tiktok",
                single_platform_tab=True,
            )
        )
        self.assertTrue(
            api._tab_already_on_target(
                "https://www.tiktok.com/@demo/video/123?_r=1",
                "https://vt.tiktok.com/ZSstvTCDK",
                "tiktok",
                single_platform_tab=True,
            )
        )
        self.assertFalse(
            api._tab_already_on_target(
                "https://www.tiktok.com/@stale",
                "https://www.tiktok.com/@fresh",
                "tiktok",
                single_platform_tab=True,
            )
        )

    async def test_discover_in_batch_mode_reads_handle_from_target_url(self):
        client = api.DirectClient("tiktok", "https://www.tiktok.com/", None)
        client.browser.resolved_url = "https://www.tiktok.com/"
        client.request = mock.AsyncMock(
            side_effect=[
                {
                    "userInfo": {
                        "user": {
                            "id": "1",
                            "secUid": "sec1",
                            "uniqueId": "alpha",
                            "nickname": "A",
                        }
                    }
                },
                {"itemList": [], "hasMore": False, "cursor": "0"},
            ]
        )
        try:
            candidates = await client.discover("https://www.tiktok.com/@alpha", 5)
            self.assertEqual(candidates, [])
            first_call_kwargs = client.request.await_args_list[0].kwargs
            self.assertEqual(first_call_kwargs["unique_id"], "alpha")
        finally:
            await client.close()

    async def test_batch_crawl_reuses_single_client_paces_and_trips_circuit_breaker(self):
        opened = 0
        closed = 0
        discovered = []
        sleeps = []

        class FakeClient:
            def __init__(self, platform, url, args):
                self.platform = platform
                self.url = url
                self.browser = SimpleNamespace(resolved_url=url, cdp=None)

            async def open(self):
                nonlocal opened
                opened += 1

            async def close(self):
                nonlocal closed
                closed += 1

            async def discover(self, url, limit):
                discovered.append(url)
                if url.endswith("@ok"):
                    return []
                raise api.CrawlError("tiktok_profile_requires_login_or_verification")

        async def fake_sleep(seconds):
            sleeps.append(seconds)

        urls = [
            "https://www.tiktok.com/@ok",
            "https://www.tiktok.com/@fail1",
            "https://www.tiktok.com/@fail2",
            "https://www.tiktok.com/@never_called",
        ]
        result = await api.crawl_targets_batch_async(
            "tiktok",
            urls,
            history_ids=set(),
            limit=5,
            args=SimpleNamespace(
                output_dir=tempfile.gettempdir(), timeout_seconds=30, dry_run=True
            ),
            client_factory=FakeClient,
            delay_fn=lambda _: 4.0,
            sleep_fn=fake_sleep,
            risk_threshold=2,
            pause_on_risk_seconds=12.0,
        )
        self.assertEqual(opened, 1)
        self.assertEqual(closed, 1)
        self.assertTrue(result["tripped"])
        self.assertEqual(
            discovered,
            [
                "https://www.tiktok.com/@ok",
                "https://www.tiktok.com/@fail1",
                "https://www.tiktok.com/@fail2",
            ],
        )
        self.assertIn(4.0, sleeps)
        self.assertIn(12.0, sleeps)
        self.assertEqual(result["targets"][0]["returncode"], 0)
        self.assertFalse(result["targets"][0]["skipped_cooldown"])
        self.assertTrue(result["targets"][3]["skipped_cooldown"])

    async def test_batch_crawl_chunk_pause_and_auto_identity_refresh(self):
        sleeps = []
        refreshed_identities = []

        class FakeClient:
            def __init__(self, platform, url, args):
                self.platform = platform
                self.url = url
                self.identity = "initial"
                self.browser = SimpleNamespace(
                    resolved_url=url,
                    cdp=object(),
                    read_identity=self._read_identity,
                )

            def _read_identity(self):
                refreshed_identities.append("refreshed")
                return "refreshed_identity"

            async def open(self):
                pass

            async def close(self):
                pass

            async def discover(self, url, limit):
                if url.endswith("@risk_once"):
                    raise api.CrawlError("tiktok_profile_requires_login_or_verification")
                return []

        async def fake_sleep(seconds):
            sleeps.append(seconds)

        urls = [
            "https://www.tiktok.com/@a",
            "https://www.tiktok.com/@risk_once",
            "https://www.tiktok.com/@c",
            "https://www.tiktok.com/@d",
        ]
        result = await api.crawl_targets_batch_async(
            "tiktok",
            urls,
            history_ids=set(),
            limit=5,
            args=SimpleNamespace(
                output_dir=tempfile.gettempdir(), timeout_seconds=30, dry_run=True
            ),
            client_factory=FakeClient,
            delay_fn=lambda _: 2.0,
            sleep_fn=fake_sleep,
            risk_threshold=3,
            pause_on_risk_seconds=11.0,
            chunk_size=2,
            chunk_pause_fn=lambda: 25.0,
        )
        self.assertFalse(result["tripped"])
        self.assertEqual(len(refreshed_identities), 1)
        # idx=1: delay 2.0 -> risk_once fails -> risk_pause 11.0
        # idx=2: chunk pause 25.0 -> idx=3: delay 2.0
        self.assertEqual(sleeps, [2.0, 11.0, 25.0, 2.0])
        self.assertEqual([t["returncode"] for t in result["targets"]], [0, 1, 0, 0])

    async def test_direct_client_request_paces_consecutive_calls_with_human_delay(self):
        client = api.DirectClient("tiktok", "https://www.tiktok.com/", None)
        client.identity = api.Identity(
            "tiktok",
            api.Fingerprint(
                browser_family=api.BrowserFamily.CHROME,
                browser_major=130,
                user_agent=(
                    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
                    "AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36"
                ),
                platform="MacIntel",
                screen="1440x900",
                language="en-US",
                timezone="UTC",
                device_id="1234567890123456789",
            ),
            {"tt_chain_token": "tok"},
        )
        client.transport.request = mock.AsyncMock(
            return_value=RawResponse(
                status=200,
                body=b'{"itemInfo":{"itemStruct":{"id":"1"}}}',
            )
        )
        sleeps = []
        clock = [100.0]

        async def fake_sleep(dt):
            sleeps.append(round(dt, 3))
            clock[0] += dt

        try:
            with (
                mock.patch.object(api.time, "monotonic", side_effect=lambda: clock[0]),
                mock.patch.object(api.asyncio, "sleep", side_effect=fake_sleep),
                mock.patch.object(api, "request_delay_seconds", return_value=1.5),
            ):
                # First request runs immediately without waiting.
                await client.request(client.endpoints.CONTENT_DETAIL, item_id="1")
                self.assertEqual(sleeps, [])

                # Second request 0.2s later waits the remaining 1.3s.
                clock[0] += 0.2
                await client.request(client.endpoints.CONTENT_DETAIL, item_id="2")
                self.assertEqual(sleeps, [1.3])

                # Third request after 3.0s elapsed does not add extra sleep.
                clock[0] += 3.0
                await client.request(client.endpoints.CONTENT_DETAIL, item_id="3")
                self.assertEqual(sleeps, [1.3])
        finally:
            await client.close()

    def test_human_delay_helpers_stay_in_default_1_to_2s_band(self):
        import random

        rng = random.Random(42)
        for _ in range(20):
            req_d = platform_guard.request_delay_seconds("tiktok", rng=rng)
            maint_d = platform_guard.maintenance_delay_seconds(rng=rng)
            self.assertGreaterEqual(req_d, 1.0)
            self.assertLessEqual(req_d, 2.0)
            self.assertGreaterEqual(maint_d, 1.0)
            self.assertLessEqual(maint_d, 2.0)


class ManageCrawlAndAccountPoolsIntegrationTests(unittest.TestCase):
    def test_execute_crawl_plan_uses_shared_batch_and_skips_during_cooldown(self):
        with tempfile.TemporaryDirectory() as temp:
            run_dir = Path(temp) / "_runs" / "run1"
            plan = {
                "run_id": "run1",
                "platforms": {
                    "tiktok": [
                        {
                            "profile_url": "https://www.tiktok.com/@a",
                            "topic_name": "T",
                            "thread_id": 1,
                            "platform": "tiktok",
                        },
                        {
                            "profile_url": "https://www.tiktok.com/@b",
                            "topic_name": "T",
                            "thread_id": 1,
                            "platform": "tiktok",
                        },
                    ]
                },
                "unsupported_targets": [],
            }
            fake_batch = {
                "platform": "tiktok",
                "targets": [
                    {
                        "profile_url": "https://www.tiktok.com/@a",
                        "returncode": 1,
                        "error": "tiktok_waf_challenge_required",
                        "stdout": "Direct API crawl failed: tiktok_waf_challenge_required\n",
                        "results": [],
                        "duration_seconds": 3.0,
                        "skipped_cooldown": False,
                    },
                    {
                        "profile_url": "https://www.tiktok.com/@b",
                        "returncode": 1,
                        "error": "skipped_cooldown:tiktok_waf_challenge_required",
                        "stdout": "",
                        "results": [],
                        "duration_seconds": 0.0,
                        "skipped_cooldown": True,
                    },
                ],
                "tripped": True,
                "tripped_reason": "tiktok_waf_challenge_required",
                "consecutive_risk_failures": 1,
            }
            with (
                mock.patch.object(
                    manage_crawl.direct_api, "crawl_targets_batch", return_value=fake_batch
                ) as batch_mock,
                mock.patch.object(manage_crawl, "notify_platform_cooldown") as notify_mock,
            ):
                res1 = manage_crawl.execute_crawl_plan(plan, set(), run_dir, data_dir=temp)
                self.assertEqual(batch_mock.call_count, 1)
                self.assertEqual(notify_mock.call_count, 1)
                self.assertTrue(res1["records"][1]["skipped_cooldown"])
                self.assertTrue(platform_guard.is_platform_in_cooldown("tiktok", temp))

                # Second run during cooldown skips without calling crawl_targets_batch at all.
                res2 = manage_crawl.execute_crawl_plan(plan, set(), run_dir, data_dir=temp)
                self.assertEqual(batch_mock.call_count, 1)
                self.assertTrue(all(r["skipped_cooldown"] for r in res2["records"]))

    def test_account_pools_bounded_logs_sanitized_stderr_on_error(self):
        with tempfile.TemporaryDirectory() as temp:

            def fake_run(cmd, **kwargs):
                Path(cmd[-1]).write_text(
                    json.dumps({"error": "tiktok_waf_challenge_required"}), encoding="utf-8"
                )
                return subprocess.CompletedProcess(
                    cmd,
                    0,
                    stdout="",
                    stderr=b"TikTok WAF challenge detected (has_device_id=False) cookie=secret\n",
                )

            with (
                mock.patch.object(account_pools, "runner_data_dir", return_value=Path(temp)),
                mock.patch.object(account_pools.subprocess, "run", side_effect=fake_run),
                self.assertLogs(account_pools.LOGGER, level="WARNING") as logs,
            ):
                with self.assertRaises(account_pools.AccessFailure) as ctx:
                    account_pools.bounded("collect", "https://vt.tiktok.com/demo")
            self.assertEqual(ctx.exception.code, "tiktok_waf_challenge_required")
            joined = "\n".join(logs.output)
            self.assertIn("TikTok WAF challenge detected", joined)
            self.assertNotIn("cookie=secret", joined)

    def test_maintenance_skips_tiktok_in_cooldown_and_manual_success_clears_cooldown(self):
        with tempfile.TemporaryDirectory() as temp:
            platform_guard.record_platform_risk_failure(
                "tiktok",
                "tiktok_waf_challenge_required",
                data_dir=temp,
                cooldown_seconds=3600,
            )
            self.assertTrue(platform_guard.is_platform_in_cooldown("tiktok", temp))

            bounded_calls = []

            def fake_api(method, path, payload=None):
                if path == "/api/catalog/jobs/claim":
                    return None
                if path == "/api/catalog/checks/due":
                    return [
                        {"profile_url": "https://www.tiktok.com/@blocked"},
                        {"profile_url": "https://www.youtube.com/@ok"},
                    ]
                if path.startswith("/api/recommendations/taste-profile/status"):
                    return {"needs_rebuild": False}
                if path == "/api/recommendations/claim":
                    return None
                return {"action": "none", "ok": True}

            def fake_bounded(op, val):
                bounded_calls.append((op, val))
                return {"coverage": "bounded", "posts": [{"published_at": "2026-12-05T00:00:00Z"}]}

            with (
                mock.patch.object(account_pools, "runner_data_dir", return_value=Path(temp)),
                mock.patch.object(account_pools, "api_request", side_effect=fake_api),
                mock.patch.object(account_pools, "bounded", side_effect=fake_bounded),
            ):
                report = account_pools.run_cycle(max_jobs=1, maintenance=True)

            # TikTok check skipped during cooldown; YouTube check still ran.
            self.assertEqual(bounded_calls, [("collect_light", "https://www.youtube.com/@ok")])
            self.assertEqual(len(report["checks"]), 1)

            # Manual shared-link intake still attempts and clears cooldown on success.
            manual_calls = []

            def fake_api_manual(method, path, payload=None):
                manual_calls.append((method, path))
                if path == "/api/catalog/jobs/claim":
                    if sum(1 for _, p in manual_calls if p == "/api/catalog/jobs/claim") == 1:
                        return {
                            "job_id": "telegram:1:99:0",
                            "claim_token": "tok-99",
                            "source": "shared",
                            "source_url": "https://vt.tiktok.com/demo",
                        }
                    return None
                if path == "/api/catalog/assessments":
                    return {"review_id": "rev-99"}
                if path.startswith("/api/recommendations/taste-profile/status"):
                    return {"needs_rebuild": False}
                if path == "/api/recommendations/claim":
                    return None
                return {"ok": True}

            manual_snapshot = {
                "platform": "tiktok",
                "account_id": "12345",
                "profile_url": "https://www.tiktok.com/@demo",
                "handle": "demo",
                "display_name": "Demo",
                "followers": 10000,
                "total_likes": 50000,
                "posts": [
                    {
                        "post_id": "p1",
                        "post_url": "https://www.tiktok.com/@demo/video/p1",
                        "caption": "Học tiếng Anh giao tiếp",
                        "published_at": "2026-12-05T00:00:00Z",
                    }
                ],
                "observed_at": "2026-12-05T08:00:00Z",
                "coverage": "bounded",
            }
            with (
                mock.patch.dict(os.environ, {"LLM_API_KEY": "", "LLM_BASE_URL": ""}),
                mock.patch.object(account_pools, "runner_data_dir", return_value=Path(temp)),
                mock.patch.object(account_pools, "api_request", side_effect=fake_api_manual),
                mock.patch.object(account_pools, "bounded", return_value=manual_snapshot),
            ):
                manual_report = account_pools.run_cycle(max_jobs=1, maintenance=False)
            self.assertEqual(manual_report["jobs"][0]["status"], "completed")
            self.assertFalse(platform_guard.is_platform_in_cooldown("tiktok", temp))

    def test_report_crawl_accessibility_checks_reports_only_healthy_unique_targets(self):
        posted = []

        def fake_post(method, path, payload, timeout=30):
            posted.append((method, path, payload))
            return {"action": "none"}

        crawl_results = {
            "run_id": "20261205_060003",
            "records": [
                {"profile_url": "https://www.tiktok.com/@a", "returncode": 0, "unsupported": False},
                {"profile_url": "https://www.tiktok.com/@a", "returncode": 0, "unsupported": False},
                {"profile_url": "https://www.tiktok.com/@b", "returncode": 1, "unsupported": False},
                {
                    "profile_url": "https://www.tiktok.com/@c",
                    "returncode": 0,
                    "skipped_cooldown": True,
                },
                {"profile_url": "https://example.com/bad", "returncode": 0, "unsupported": True},
            ],
        }
        summary = sync_cloud.report_crawl_accessibility_checks(
            crawl_results, api_request_fn=fake_post
        )
        self.assertEqual(summary, {"reported": 1, "failed": 0, "skipped": 4})
        self.assertEqual(len(posted), 1)
        method, path, payload = posted[0]
        self.assertEqual((method, path), ("POST", "/api/catalog/checks"))
        self.assertEqual(payload["profile_url"], "https://www.tiktok.com/@a")
        self.assertEqual(payload["access_status"], "accessible")
        self.assertFalse(payload["complete"])
        self.assertIsNone(payload["latest_post_at"])

        # When data_dir has a fresh baseline latest_post_at (<=24h), forward it to Account_Checks
        with tempfile.TemporaryDirectory() as temp:
            from feedcrawler import channel_baseline

            fresh_now = datetime.now(UTC).isoformat(timespec="seconds").replace("+00:00", "Z")
            channel_baseline.save_channel_baseline(
                "https://www.tiktok.com/@a",
                {
                    "platform": "tiktok",
                    "evaluated_at": fresh_now,
                    "latest_post_at": "2026-10-01T00:00:00Z",
                    "baseline_available": True,
                    "baseline_median": 5000.0,
                },
                data_dir=temp,
            )
            posted_with_bl = []
            sync_cloud.report_crawl_accessibility_checks(
                crawl_results,
                api_request_fn=lambda m, p, body, timeout=30: (
                    posted_with_bl.append(body) or {"action": "none"}
                ),
                data_dir=temp,
            )
            self.assertEqual(len(posted_with_bl), 1)
            self.assertEqual(posted_with_bl[0]["latest_post_at"], "2026-10-01T00:00:00Z")
            self.assertFalse(posted_with_bl[0]["complete"])

    def test_morning_intake_passes_exclude_platforms_when_in_cooldown(self):
        with tempfile.TemporaryDirectory() as temp:
            platform_guard.record_platform_risk_failure(
                "tiktok",
                "tiktok_waf_challenge_required",
                data_dir=temp,
                cooldown_seconds=3600,
            )
            claim_payloads = []

            def fake_api(method, path, payload=None):
                if path == "/api/catalog/jobs/claim":
                    claim_payloads.append(dict(payload or {}))
                    return None
                if path.startswith("/api/recommendations/taste-profile/status"):
                    return {"needs_rebuild": False}
                return None

            with (
                mock.patch.object(account_pools, "runner_data_dir", return_value=Path(temp)),
                mock.patch.object(account_pools, "api_request", side_effect=fake_api),
            ):
                account_pools.run_cycle(
                    max_jobs=1,
                    maintenance=False,
                    respect_cooldown_for_intake=True,
                )
                account_pools.run_cycle(
                    max_jobs=1,
                    maintenance=False,
                    respect_cooldown_for_intake=False,
                )

            self.assertEqual(claim_payloads[0], {"exclude_platforms": ["tiktok"]})
            self.assertEqual(claim_payloads[1], {})


if __name__ == "__main__":
    unittest.main()
