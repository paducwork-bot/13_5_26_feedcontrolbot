from __future__ import annotations

import json
import os
import re
import shutil
import signal
import socket
import subprocess
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

from feedcrawler.cdp import CDPClient
from feedcrawler.config import ensure_chrome_profile_dir, use_runtime_chrome_profile

DEFAULT_CHROME_BIN = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
DEFAULT_RUNTIME_TEMP_DIR = os.environ.get("CHROME_RUNTIME_TEMP_DIR") or tempfile.gettempdir()
DEFAULT_PROFILE_DIRECTORY = "Default"
DEFAULT_GRACEFUL_CLOSE_TIMEOUT = 15.0
DEFAULT_TERMINATE_TIMEOUT = 10.0
PROFILE_COPY_IGNORED_NAMES = {
    "BrowserMetrics",
    "Cache",
    "Code Cache",
    "Crashpad",
    "DevToolsActivePort",
    "GPUCache",
    "GrShaderCache",
    "RunningChromeVersion",
    "ShaderCache",
    "SingletonCookie",
    "SingletonLock",
    "SingletonSocket",
    "lockfile",
}
_DEBUG_PORT_PATTERN = re.compile(r"--remote-debugging-port=(\d+)")
_SINGLETON_LOCK_FILES = (
    "SingletonLock",
    "SingletonSocket",
    "SingletonCookie",
    "RunningChromeVersion",
    "DevToolsActivePort",
)


def build_chrome_args(
    user_data_dir: str | os.PathLike[str],
    debug_port: int,
    target_url: str | None = None,
    *,
    profile_directory: str = DEFAULT_PROFILE_DIRECTORY,
    new_window: bool = False,
    use_mock_keychain: bool = True,
) -> list[str]:
    args = [
        f"--user-data-dir={os.path.abspath(os.fspath(user_data_dir))}",
        f"--profile-directory={profile_directory}",
        "--remote-debugging-address=127.0.0.1",
        f"--remote-debugging-port={int(debug_port)}",
    ]
    if use_mock_keychain:
        args.append("--use-mock-keychain")
    args.extend(
        [
            "--no-first-run",
            "--no-default-browser-check",
        ]
    )
    if new_window:
        args.append("--new-window")
    if target_url:
        args.append(target_url)
    return args


def _extract_debug_port_from_text(text: str) -> int | None:
    match = _DEBUG_PORT_PATTERN.search(text or "")
    if not match:
        return None
    try:
        port = int(match.group(1))
    except ValueError:
        return None
    return port if port > 0 else None


def _extract_debug_port_from_args(args: object) -> int | None:
    if isinstance(args, (list, tuple)):
        for part in args:
            port = _extract_debug_port_from_text(str(part))
            if port is not None:
                return port
        return None
    if isinstance(args, str):
        return _extract_debug_port_from_text(args)
    return None


def _command_matches_profile_dir(command: str, profile_path: str) -> bool:
    needle = f"--user-data-dir={profile_path}"
    start = 0
    while True:
        index = command.find(needle, start)
        if index == -1:
            return False
        end = index + len(needle)
        if end == len(command) or command[end].isspace():
            return True
        start = end


def _is_helper_process_command(command: str) -> bool:
    return "--type=" in (command or "")


def chrome_profile_processes(
    profile_dir: str | os.PathLike[str],
    *,
    include_helpers: bool = False,
) -> list[dict]:
    profile_path = str(Path(profile_dir).expanduser().resolve())
    try:
        completed = subprocess.run(
            ["/bin/ps", "-axo", "pid,command"],
            text=True,
            capture_output=True,
            check=True,
            timeout=5,
        )
    except (OSError, subprocess.SubprocessError):
        return []

    processes: list[dict] = []
    for raw_line in completed.stdout.splitlines()[1:]:
        line = raw_line.strip()
        if not line:
            continue
        pid_text, _, command = line.partition(" ")
        command = command.strip()
        if not _command_matches_profile_dir(command, profile_path):
            continue
        if not include_helpers and _is_helper_process_command(command):
            continue
        try:
            pid = int(pid_text)
        except ValueError:
            continue
        processes.append(
            {
                "pid": pid,
                "command": command[:500],
                "debug_port": _extract_debug_port_from_text(command),
            }
        )
    return processes


def devtools_version_info(debug_port: int, timeout: float = 2.0) -> dict | None:
    url = f"http://127.0.0.1:{int(debug_port)}/json/version"
    try:
        with urllib.request.urlopen(url, timeout=timeout) as response:
            payload = json.loads(response.read().decode("utf-8"))
        return payload if isinstance(payload, dict) else None
    except (OSError, ValueError, urllib.error.URLError):
        return None


def _devtools_active_port(profile_dir: str | os.PathLike[str]) -> int | None:
    active_port_file = Path(profile_dir).expanduser() / "DevToolsActivePort"
    try:
        first_line = active_port_file.read_text(encoding="utf-8").splitlines()[0].strip()
        port = int(first_line)
        return port if port > 0 else None
    except (OSError, IndexError, ValueError):
        return None


def find_running_chrome_devtools(
    profile_dir: str | os.PathLike[str],
    fallback_ports: list[int] | tuple[int, ...] = (),
) -> tuple[int, str] | None:
    main_processes = chrome_profile_processes(profile_dir, include_helpers=False)
    if not main_processes:
        return None

    candidates: list[int] = []
    for proc in main_processes:
        port = proc.get("debug_port")
        if isinstance(port, int) and port > 0 and port not in candidates:
            candidates.append(port)
    active_port = _devtools_active_port(profile_dir)
    if active_port and active_port not in candidates:
        candidates.append(active_port)
    for port in fallback_ports:
        if isinstance(port, int) and port > 0 and port not in candidates:
            candidates.append(port)

    for port in candidates:
        info = devtools_version_info(port, timeout=1.5)
        ws_url = str((info or {}).get("webSocketDebuggerUrl") or "")
        if ws_url:
            return port, ws_url
    return None


def open_cdp_tab(debug_port: int, target_url: str, timeout: float = 15.0) -> tuple[str, str]:
    info = devtools_version_info(debug_port, timeout=min(timeout, 3.0))
    browser_ws = str((info or {}).get("webSocketDebuggerUrl") or "")
    target_id = ""
    if browser_ws:
        cdp = CDPClient(browser_ws, timeout=int(max(5, timeout)))
        try:
            created = cdp.call("Target.createTarget", {"url": target_url}) or {}
            target_id = str(created.get("targetId") or "")
        finally:
            cdp.close()

    if not target_id:
        encoded = urllib.parse.quote(target_url, safe="")
        endpoint = f"http://127.0.0.1:{int(debug_port)}/json/new?{encoded}"
        request = urllib.request.Request(endpoint, method="PUT")
        with urllib.request.urlopen(request, timeout=5) as response:
            created = json.loads(response.read().decode("utf-8"))
        target_id = str(created.get("id") or "")
        ws_url = str(created.get("webSocketDebuggerUrl") or "")
        if target_id and ws_url:
            return target_id, ws_url

    if not target_id:
        raise RuntimeError(f"Could not create Chrome CDP tab on port {debug_port}")

    deadline = time.monotonic() + timeout
    list_url = f"http://127.0.0.1:{int(debug_port)}/json/list"
    while time.monotonic() < deadline:
        try:
            with urllib.request.urlopen(list_url, timeout=2) as response:
                tabs = json.load(response)
            for tab in tabs:
                if tab.get("id") == target_id and tab.get("webSocketDebuggerUrl"):
                    return target_id, str(tab["webSocketDebuggerUrl"])
        except (OSError, ValueError, urllib.error.URLError):
            pass
        time.sleep(0.25)
    raise TimeoutError(f"Timed out waiting for CDP tab {target_id} on port {debug_port}")


def close_cdp_tab(debug_port: int, target_id: str, timeout: float = 5.0) -> bool:
    if not target_id:
        return False
    info = devtools_version_info(debug_port, timeout=min(timeout, 2.0))
    browser_ws = str((info or {}).get("webSocketDebuggerUrl") or "")
    if browser_ws:
        try:
            cdp = CDPClient(browser_ws, timeout=int(max(2, timeout)))
            try:
                cdp.call("Target.closeTarget", {"targetId": target_id})
                return True
            finally:
                cdp.close()
        except Exception:
            pass
    try:
        encoded = urllib.parse.quote(target_id, safe="")
        endpoint = f"http://127.0.0.1:{int(debug_port)}/json/close/{encoded}"
        with urllib.request.urlopen(endpoint, timeout=2):
            return True
    except Exception:
        return False


def graceful_close_chrome_via_cdp(debug_port: int, timeout: float = 5.0) -> bool:
    info = devtools_version_info(debug_port, timeout=min(timeout, 2.0))
    browser_ws = str((info or {}).get("webSocketDebuggerUrl") or "")
    if not browser_ws:
        return False
    cdp = None
    try:
        cdp = CDPClient(browser_ws, timeout=int(max(2, timeout)))
        try:
            cdp.call("Browser.close")
        except Exception:
            # Chrome frequently closes the DevTools socket as Browser.close begins shutdown.
            pass
        return True
    except Exception:
        return False
    finally:
        if cdp is not None:
            try:
                cdp.close()
            except Exception:
                pass


def _pid_is_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def _wait_for_pids_exit(pids: list[int], timeout: float) -> bool:
    deadline = time.monotonic() + max(0.0, timeout)
    while time.monotonic() < deadline:
        if not any(_pid_is_alive(pid) for pid in pids):
            return True
        time.sleep(0.2)
    return not any(_pid_is_alive(pid) for pid in pids)


def clean_stale_chrome_locks(profile_dir: str | os.PathLike[str]) -> list[str]:
    profile_path = Path(profile_dir).expanduser().resolve()
    if not profile_path.exists():
        return []
    if chrome_profile_processes(profile_path, include_helpers=False):
        return []

    lock_path = profile_path / "SingletonLock"
    if lock_path.is_symlink():
        try:
            target = os.readlink(lock_path)
            host_part, _, pid_text = target.rpartition("-")
            lock_pid = int(pid_text)
        except (OSError, ValueError):
            host_part = ""
            lock_pid = 0
        if (
            lock_pid > 0
            and (not host_part or host_part == socket.gethostname())
            and _pid_is_alive(lock_pid)
        ):
            return []

    removed: list[str] = []
    for name in _SINGLETON_LOCK_FILES:
        candidate = profile_path / name
        if candidate.is_symlink() or candidate.exists():
            try:
                candidate.unlink()
                removed.append(name)
            except OSError:
                pass
    return removed


def terminate_browser_process(
    browser_process,
    debug_port: int | None = None,
    graceful_timeout: float = DEFAULT_GRACEFUL_CLOSE_TIMEOUT,
) -> None:
    if browser_process is None:
        return
    try:
        if browser_process.poll() is not None:
            return
    except Exception:
        pass

    port = debug_port or _extract_debug_port_from_args(getattr(browser_process, "args", None))
    if port is not None and graceful_close_chrome_via_cdp(port):
        try:
            browser_process.wait(timeout=graceful_timeout)
            return
        except subprocess.TimeoutExpired:
            pass
        except Exception as error:
            print(f"Failed waiting for Chrome to close via CDP: {error}")

    try:
        browser_process.terminate()
        browser_process.wait(timeout=DEFAULT_TERMINATE_TIMEOUT)
    except subprocess.TimeoutExpired:
        browser_process.kill()
        browser_process.wait(timeout=5)
    except Exception as error:
        print(f"Failed to close Chrome runtime process: {error}")


def close_chrome_profile(
    profile_dir: str | os.PathLike[str],
    fallback_ports: list[int] | tuple[int, ...] = (),
    graceful_timeout: float = DEFAULT_GRACEFUL_CLOSE_TIMEOUT,
) -> dict:
    profile_path = Path(profile_dir).expanduser().resolve()
    main_processes = chrome_profile_processes(profile_path, include_helpers=False)
    if not main_processes:
        clean_stale_chrome_locks(profile_path)
        return {
            "ok": True,
            "message": "Chrome profile is already closed.",
            "closed": [],
            "method": "none",
        }

    main_pids = [int(proc["pid"]) for proc in main_processes]
    ports: list[int] = []
    for proc in main_processes:
        port = proc.get("debug_port")
        if isinstance(port, int) and port > 0 and port not in ports:
            ports.append(port)
    active_port = _devtools_active_port(profile_path)
    if active_port and active_port not in ports:
        ports.append(active_port)
    for port in fallback_ports:
        if isinstance(port, int) and port > 0 and port not in ports:
            ports.append(port)

    cdp_sent = False
    for port in ports:
        if graceful_close_chrome_via_cdp(port):
            cdp_sent = True

    if cdp_sent and _wait_for_pids_exit(main_pids, graceful_timeout):
        clean_stale_chrome_locks(profile_path)
        return {
            "ok": True,
            "message": f"Gracefully closed {len(main_pids)} Chrome process(es) via CDP.",
            "closed": main_pids,
            "method": "cdp",
        }

    remaining = [pid for pid in main_pids if _pid_is_alive(pid)]
    for pid in remaining:
        try:
            os.kill(pid, signal.SIGTERM)
        except OSError:
            pass

    if _wait_for_pids_exit(remaining, DEFAULT_TERMINATE_TIMEOUT):
        clean_stale_chrome_locks(profile_path)
        return {
            "ok": True,
            "message": f"Closed {len(main_pids)} Chrome main process(es) via SIGTERM.",
            "closed": main_pids,
            "method": "sigterm",
        }

    still_alive = [pid for pid in remaining if _pid_is_alive(pid)]
    for pid in still_alive:
        try:
            os.kill(pid, signal.SIGKILL)
        except OSError:
            pass
    _wait_for_pids_exit(still_alive, 5.0)
    clean_stale_chrome_locks(profile_path)
    return {
        "ok": True,
        "message": f"Closed {len(main_pids)} Chrome process(es) (forced {len(still_alive)}).",
        "closed": main_pids,
        "method": "sigkill",
    }


def cleanup_runtime_profile(
    runtime_profile: str | os.PathLike[str] | None,
    runtime_temp_dir: str,
) -> None:
    if not runtime_profile:
        return
    abs_profile = os.path.abspath(runtime_profile)
    temp_root = os.path.abspath(runtime_temp_dir)
    if not abs_profile.startswith(temp_root + os.sep):
        print(f"Skipping cleanup for profile outside temp directory: {abs_profile}")
        return
    try:
        shutil.rmtree(abs_profile)
        print(f"Removed temporary Chrome runtime profile: {abs_profile}")
    except FileNotFoundError:
        pass
    except Exception as error:
        print(f"Failed to remove temporary Chrome runtime profile {abs_profile}: {error}")


def copy_profile_to_temp(
    profile_dir: str | os.PathLike[str],
    runtime_temp_dir: str,
    prefix: str = "chrome_profile_runtime_",
    message: str = "Copying Chrome profile to temporary directory to avoid profile locks...",
) -> str:
    source_profile = ensure_chrome_profile_dir(profile_dir)
    os.makedirs(runtime_temp_dir, exist_ok=True)
    runtime_profile = tempfile.mkdtemp(prefix=prefix, dir=runtime_temp_dir)

    def ignore(_directory, names):
        return [
            name
            for name in names
            if name in PROFILE_COPY_IGNORED_NAMES or name.startswith("Singleton")
        ]

    print(message)
    shutil.copytree(source_profile, runtime_profile, dirs_exist_ok=True, ignore=ignore)
    return runtime_profile


def open_chrome(
    target_url: str,
    debug_port: int,
    profile_dir: str | os.PathLike[str],
    chrome_bin: str = DEFAULT_CHROME_BIN,
    runtime_temp_dir: str = DEFAULT_RUNTIME_TEMP_DIR,
    runtime_profile_prefix: str = "chrome_profile_runtime_",
    *,
    new_window: bool = False,
    detach: bool = False,
) -> tuple[str | None, subprocess.Popen]:
    profile_path = str(ensure_chrome_profile_dir(profile_dir))
    use_runtime_profile = use_runtime_chrome_profile()
    runtime_profile = (
        copy_profile_to_temp(profile_path, runtime_temp_dir, prefix=runtime_profile_prefix)
        if use_runtime_profile
        else None
    )
    user_data_dir = runtime_profile if use_runtime_profile else profile_path
    if not use_runtime_profile:
        clean_stale_chrome_locks(user_data_dir)
    chrome_args = build_chrome_args(
        user_data_dir,
        debug_port,
        target_url,
        new_window=new_window,
    )
    popen_kwargs: dict[str, object] = {}
    if detach:
        popen_kwargs.update(
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )

    if Path(chrome_bin).exists():
        browser_process = subprocess.Popen([chrome_bin, *chrome_args], **popen_kwargs)
    else:
        browser_process = subprocess.Popen(
            ["open", "-na", "Google Chrome", "--args", *chrome_args],
            **popen_kwargs,
        )
    return runtime_profile, browser_process
