import importlib.util
import os
import signal
import subprocess
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from feedcrawler import chrome
from feedcrawler.platforms import direct_api as api


def _load_module(name: str, relative_path: str):
    path = Path(__file__).resolve().parents[1] / relative_path
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    return module


class ChromeLifecycleTest(unittest.TestCase):
    def test_build_chrome_args_always_uses_canonical_profile_and_mock_keychain(self):
        args = chrome.build_chrome_args(
            "/tmp/feedcontrol-profile",
            9222,
            "https://www.tiktok.com/",
            new_window=True,
        )
        self.assertIn("--user-data-dir=/tmp/feedcontrol-profile", args)
        self.assertIn("--profile-directory=Default", args)
        self.assertIn("--remote-debugging-address=127.0.0.1", args)
        self.assertIn("--remote-debugging-port=9222", args)
        self.assertIn("--use-mock-keychain", args)
        self.assertIn("--no-first-run", args)
        self.assertIn("--no-default-browser-check", args)
        self.assertIn("--new-window", args)
        self.assertEqual(args[-1], "https://www.tiktok.com/")

    def test_chrome_profile_processes_filters_out_helper_processes_and_prefix_collisions(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            profile_dir = (Path(temp_dir) / "profile").resolve()
            profile_dir.mkdir()
            chrome_bin = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
            helper_bin = (
                "/Applications/Google Chrome.app/Contents/Frameworks/"
                "Google Chrome Framework.framework/Helpers/Google Chrome Helper"
            )
            ps_output = "\n".join(
                [
                    "  PID COMMAND",
                    (
                        f"  101 {chrome_bin} --user-data-dir={profile_dir} "
                        "--remote-debugging-port=9222 --use-mock-keychain"
                    ),
                    (
                        f"  102 {helper_bin} --type=utility "
                        f"--utility-sub-type=network.mojom.NetworkService "
                        f"--user-data-dir={profile_dir}"
                    ),
                    f"  103 {helper_bin} --type=renderer --user-data-dir={profile_dir}",
                    (
                        f"  104 {chrome_bin} --user-data-dir={profile_dir}-other "
                        "--remote-debugging-port=9229"
                    ),
                ]
            )
            fake_completed = SimpleNamespace(stdout=ps_output)
            with mock.patch.object(chrome.subprocess, "run", return_value=fake_completed):
                mains = chrome.chrome_profile_processes(profile_dir, include_helpers=False)
                all_procs = chrome.chrome_profile_processes(profile_dir, include_helpers=True)

            self.assertEqual([p["pid"] for p in mains], [101])
            self.assertEqual(mains[0]["debug_port"], 9222)
            self.assertEqual([p["pid"] for p in all_procs], [101, 102, 103])

    def test_terminate_browser_process_uses_cdp_browser_close_before_sigterm(self):
        proc = mock.MagicMock()
        proc.poll.return_value = None
        proc.args = [
            chrome.DEFAULT_CHROME_BIN,
            "--remote-debugging-port=9227",
            "--user-data-dir=/tmp/profile",
        ]
        with mock.patch.object(
            chrome, "graceful_close_chrome_via_cdp", return_value=True
        ) as cdp_close:
            chrome.terminate_browser_process(proc)

        cdp_close.assert_called_once_with(9227)
        proc.wait.assert_called_once_with(timeout=chrome.DEFAULT_GRACEFUL_CLOSE_TIMEOUT)
        proc.terminate.assert_not_called()
        proc.kill.assert_not_called()

    def test_terminate_browser_process_falls_back_to_sigterm_then_sigkill_on_timeout(self):
        proc = mock.MagicMock()
        proc.poll.return_value = None
        proc.args = [chrome.DEFAULT_CHROME_BIN, "--remote-debugging-port=9227"]
        proc.wait.side_effect = [
            subprocess.TimeoutExpired(cmd="chrome", timeout=15),
            subprocess.TimeoutExpired(cmd="chrome", timeout=10),
            0,
        ]
        with mock.patch.object(chrome, "graceful_close_chrome_via_cdp", return_value=True):
            chrome.terminate_browser_process(proc)

        proc.terminate.assert_called_once()
        proc.kill.assert_called_once()

    def test_close_chrome_profile_uses_cdp_first_and_never_kills_helpers(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            profile_dir = Path(temp_dir)
            main_procs = [{"pid": 5001, "command": "Chrome", "debug_port": 9222}]
            with (
                mock.patch.object(chrome, "chrome_profile_processes", return_value=main_procs),
                mock.patch.object(
                    chrome, "graceful_close_chrome_via_cdp", return_value=True
                ) as cdp_close,
                mock.patch.object(chrome, "_wait_for_pids_exit", return_value=True),
                mock.patch.object(chrome, "clean_stale_chrome_locks") as clean_locks,
                mock.patch.object(chrome.os, "kill") as os_kill,
            ):
                result = chrome.close_chrome_profile(profile_dir)

            self.assertTrue(result["ok"])
            self.assertEqual(result["method"], "cdp")
            self.assertEqual(result["closed"], [5001])
            cdp_close.assert_called_once_with(9222)
            os_kill.assert_not_called()
            clean_locks.assert_called_once()

    def test_close_chrome_profile_fallback_sends_sigterm_only_to_main_pid(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            profile_dir = Path(temp_dir)
            main_procs = [{"pid": 6001, "command": "Chrome", "debug_port": 9222}]
            with (
                mock.patch.object(chrome, "chrome_profile_processes", return_value=main_procs),
                mock.patch.object(chrome, "graceful_close_chrome_via_cdp", return_value=False),
                mock.patch.object(chrome, "_terminate_macos_app", return_value=False),
                mock.patch.object(chrome, "_pid_is_alive", return_value=True),
                mock.patch.object(chrome, "_wait_for_pids_exit", return_value=True),
                mock.patch.object(chrome, "_wait_for_helper_processes_exit", return_value=True),
                mock.patch.object(chrome, "clean_stale_chrome_locks"),
                mock.patch.object(chrome.os, "kill") as os_kill,
            ):
                result = chrome.close_chrome_profile(profile_dir)

            self.assertEqual(result["method"], "sigterm")
            self.assertFalse(result["normalized_exit_type"])
            os_kill.assert_called_once_with(6001, signal.SIGTERM)

    def test_close_chrome_profile_uses_macos_appkit_before_sigterm_and_normalizes_sticky_crash(
        self,
    ):
        import json as _json

        with tempfile.TemporaryDirectory() as temp_dir:
            profile_dir = Path(temp_dir)
            (profile_dir / "Default").mkdir(parents=True)
            prefs = profile_dir / "Default/Preferences"
            prefs.write_text(
                _json.dumps({"profile": {"exit_type": "Crashed", "keep": 1}}), encoding="utf-8"
            )
            main_procs = [{"pid": 6002, "command": "Chrome", "debug_port": 9222}]

            with (
                mock.patch.object(chrome.sys, "platform", "darwin"),
                mock.patch.object(
                    chrome,
                    "chrome_profile_processes",
                    side_effect=[main_procs, [], [], []],
                ),
                mock.patch.object(chrome, "graceful_close_chrome_via_cdp", return_value=False),
                mock.patch.object(chrome, "_terminate_macos_app", return_value=True) as appkit_mock,
                mock.patch.object(chrome, "_pid_is_alive", return_value=True),
                mock.patch.object(chrome, "_wait_for_pids_exit", return_value=True),
                mock.patch.object(chrome, "clean_stale_chrome_locks"),
                mock.patch.object(chrome.os, "kill") as os_kill,
            ):
                result = chrome.close_chrome_profile(profile_dir)

            self.assertEqual(result["method"], "macos_app_terminate")
            self.assertTrue(result["normalized_exit_type"])
            appkit_mock.assert_called_once_with(6002)
            os_kill.assert_not_called()
            data = _json.loads(prefs.read_text(encoding="utf-8"))
            self.assertEqual(data["profile"]["exit_type"], "Normal")
            self.assertEqual(data["profile"]["keep"], 1)

    def test_terminate_browser_process_uses_macos_appkit_before_sigterm_and_normalizes_prefs(self):
        import json as _json

        with tempfile.TemporaryDirectory() as temp_dir:
            profile_dir = Path(temp_dir)
            (profile_dir / "Default").mkdir(parents=True)
            prefs = profile_dir / "Default/Preferences"
            prefs.write_text(_json.dumps({"profile": {"exit_type": "Crashed"}}), encoding="utf-8")
            proc = mock.MagicMock()
            proc.pid = 7007
            proc.poll.return_value = None
            proc.args = [
                chrome.DEFAULT_CHROME_BIN,
                f"--user-data-dir={profile_dir}",
                "--profile-directory=Default",
                "--remote-debugging-port=9227",
            ]
            with (
                mock.patch.object(chrome.sys, "platform", "darwin"),
                mock.patch.object(chrome, "graceful_close_chrome_via_cdp", return_value=False),
                mock.patch.object(chrome, "_terminate_macos_app", return_value=True) as appkit_mock,
                mock.patch.object(chrome, "chrome_profile_processes", return_value=[]),
            ):
                chrome.terminate_browser_process(proc, debug_port=9227)

            appkit_mock.assert_called_once_with(7007)
            proc.terminate.assert_not_called()
            proc.kill.assert_not_called()
            self.assertEqual(
                _json.loads(prefs.read_text(encoding="utf-8"))["profile"]["exit_type"], "Normal"
            )

    def test_clean_stale_chrome_locks_removes_dead_locks_only_when_not_running(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            profile_dir = Path(temp_dir)
            os.symlink("localhost-999999", profile_dir / "SingletonLock")
            os.symlink("/tmp/sock", profile_dir / "SingletonSocket")
            (profile_dir / "DevToolsActivePort").write_text(
                "9222\n/devtools/browser/x\n", encoding="utf-8"
            )

            with (
                mock.patch.object(chrome, "chrome_profile_processes", return_value=[]),
                mock.patch.object(chrome, "_pid_is_alive", return_value=False),
            ):
                removed = chrome.clean_stale_chrome_locks(profile_dir)

            self.assertIn("SingletonLock", removed)
            self.assertIn("SingletonSocket", removed)
            self.assertIn("DevToolsActivePort", removed)
            self.assertFalse((profile_dir / "SingletonLock").is_symlink())

    def test_direct_api_browser_session_attaches_to_running_chrome_without_killing_it(self):
        args = SimpleNamespace(profile_dir="/tmp/feedcontrol-profile", debug_port=9227)
        session = api.BrowserSession("tiktok", "https://www.tiktok.com/@demo", args)
        fake_cdp = mock.MagicMock()

        with (
            mock.patch.object(api, "use_runtime_chrome_profile", return_value=False),
            mock.patch.object(
                api,
                "find_running_chrome_devtools",
                return_value=(9222, "ws://127.0.0.1:9222/devtools/browser/abc"),
            ),
            mock.patch.object(
                api,
                "open_cdp_tab",
                return_value=("target-42", "ws://127.0.0.1:9222/devtools/page/target-42"),
            ) as open_tab,
            mock.patch.object(api, "CDPClient", return_value=fake_cdp),
            mock.patch.object(api, "open_chrome") as launch_chrome,
            mock.patch.object(api, "close_cdp_tab", return_value=True) as close_tab,
            mock.patch.object(api, "terminate_browser_process") as terminate_proc,
            mock.patch.object(session, "read_identity", return_value="fake-identity"),
            mock.patch.object(api.time, "monotonic", side_effect=[0.0, 10.0]),
        ):
            ident = session.open()
            self.assertEqual(ident, "fake-identity")
            self.assertTrue(session.attached_existing)
            launch_chrome.assert_not_called()
            open_tab.assert_called_once_with(9222, "https://www.tiktok.com/@demo", timeout=30.0)

            session.close()
            fake_cdp.close.assert_called_once()
            close_tab.assert_called_once_with(9222, "target-42")
            terminate_proc.assert_not_called()

    def test_debug_by_chrome_and_dashboard_use_canonical_chrome_args(self):
        debug_by = _load_module("debug_by_chrome_test", "tools/debug_by_chrome.py")
        with mock.patch.object(debug_by.subprocess, "Popen") as popen:
            debug_by.launch_chrome(Path("/tmp/runtime-profile"), "https://web.telegram.org/")
        cmd = popen.call_args.args[0]
        self.assertIn("--use-mock-keychain", cmd)
        self.assertIn("--profile-directory=Default", cmd)

        dashboard = _load_module("dashboard_server_test_chrome", "tools/dashboard_server.py")
        with tempfile.TemporaryDirectory() as temp_dir:
            profile_dir = Path(temp_dir)
            with (
                mock.patch.object(dashboard, "runner_chrome_profile_dir", return_value=profile_dir),
                mock.patch.object(dashboard, "chrome_profile_processes", return_value=[]),
                mock.patch.object(dashboard, "clean_stale_chrome_locks"),
                mock.patch.object(dashboard.subprocess, "Popen") as popen,
            ):
                dashboard.open_chrome_profile()
            dash_cmd = popen.call_args.args[0]
            self.assertIn("--use-mock-keychain", dash_cmd)
            self.assertIn("--profile-directory=Default", dash_cmd)
            self.assertIn("--new-window", dash_cmd)
            self.assertTrue(popen.call_args.kwargs.get("start_new_session"))

    def test_open_cdp_tab_reuses_window_when_idle_and_splits_when_other_task_running(self):
        fake_cdp = mock.MagicMock()
        fake_cdp.call.return_value = {"targetId": "target-win-1"}

        class _FakeResp:
            def __enter__(self):
                return self

            def __exit__(self, *exc):
                return False

            def read(self):
                return b'[{"id":"target-win-1","webSocketDebuggerUrl":"ws://127.0.0.1:9222/devtools/page/target-win-1"}]'

        with (
            mock.patch.object(
                chrome,
                "devtools_version_info",
                return_value={"webSocketDebuggerUrl": "ws://127.0.0.1:9222/devtools/browser/abc"},
            ),
            mock.patch.object(chrome, "CDPClient", return_value=fake_cdp),
            mock.patch.object(chrome.urllib.request, "urlopen", return_value=_FakeResp()),
        ):
            # Idle (no other running process lease) -> reuses existing window (no newWindow spam)
            with mock.patch.object(chrome, "_has_other_process_chrome_lease", return_value=False):
                tid, ws = chrome.open_cdp_tab(9222, "https://www.tiktok.com/@demo")
            self.assertEqual(tid, "target-win-1")
            self.assertEqual(ws, "ws://127.0.0.1:9222/devtools/page/target-win-1")
            fake_cdp.call.assert_called_with(
                "Target.createTarget",
                {"url": "https://www.tiktok.com/@demo"},
            )

            # Concurrent process active on same port -> splits into separate window (newWindow: True)
            fake_cdp.call.reset_mock()
            with mock.patch.object(chrome, "_has_other_process_chrome_lease", return_value=True):
                chrome.open_cdp_tab(9222, "https://www.tiktok.com/@demo")
            fake_cdp.call.assert_called_with(
                "Target.createTarget",
                {"url": "https://www.tiktok.com/@demo", "newWindow": True},
            )


if __name__ == "__main__":
    unittest.main()
